/**
 * mergeRuns 在「同关键字密集/连续命中」语料上到底能把 span 降多少（确定性，无需浏览器）。
 *
 * 用途：回答「mergeRuns 是否值得作为『高频报错行』的定向优化保留」。
 * 结论口径：染色 span 数（= xterm 一行里属性相间的段数）是唯一成本驱动量
 * （S7 实测：Task +530～630µs/span/行，其中 Layout+Recalc +236µs/span/行）。
 * 所以「span 降了几」直接可以换算成收益区间。
 *
 * 用法：node self-test/highlight-stream-opt-merge-cases.mjs
 */

import { KeywordHighlighterAddon } from '../src/client/components/terminal/highlight-addon-local.js'

const RULES = [
  { keyword: 'ERROR', color: 'red', on: true },
  { keyword: 'error', color: 'red', on: true },
  { keyword: '10\\.1\\.2\\.3', color: 'cyan', on: true },
  { keyword: 'fail', color: 'yellow', on: true }
]

// 可见段/span 统计：连续同色可见字符 = 1 个 span（与 xterm row factory 的口径一致）
const shape = (out) => {
  let spans = 0
  let sgr = 0
  let i = 0
  while (i < out.length) {
    if (out[i] === '\u001b' && out[i + 1] === '[') {
      let j = i + 2
      while (j < out.length && /[0-9;]/.test(out[j])) j++
      if (out[j] === 'm') {
        const code = out.slice(i, j + 1)
        sgr++
        const closes = code === '\u001b[0m' || code === '\u001b[39m'
        if (!closes) spans++
        i = j + 1
        continue
      }
    }
    // 换行/回车不落地成 cell，遇到默认色字符时 run 自然结束（由 close 决定）
    i++
  }
  return { spans, sgr }
}

const CASES = [
  ['3 个连续（同色、零间隔）：ERRORERRORERROR', 'ERRORERRORERROR'],
  ['3 个空格分隔：ERROR ERROR ERROR', 'ERROR ERROR ERROR'],
  ['6 个连续：ERROR×6', 'ERROR'.repeat(6)],
  ['10 个空格分隔：ERROR×10', Array(10).fill('ERROR').join(' ')],
  ['逗号分隔：error,error,error,error', 'error,error,error,error'],
  ['冒号+空格：fail: fail: fail: fail: fail:', 'fail: fail: fail: fail: fail:'],
  ['冒号无空格：fail:fail:fail:fail:fail:', 'fail:fail:fail:fail:fail:'],
  ['真实报错行（短语重复，有空格）', 'ERROR connection refused: connection refused: connection refused'],
  ['连续不同色：ERROR10.1.2.3ERROR', 'ERROR10.1.2.3ERROR'],
  ['连续同色 IP：10.1.2.310.1.2.3', '10.1.2.310.1.2.3'],
  ['tqdm 风格 \r 覆盖行', 'ERRORERRORERROR\r'],
  ['JSON 数组（不同色、标点分隔）', '{"a":"ERROR","b":"10.1.2.3","c":"ERROR"}'],
  ['IP:端口（不同家族）', '10.1.2.3:8080'],
  ['连续命中混排：ERROR10.1.2.3WARNfail', 'ERROR10.1.2.3WARNfail']
]

const VARIANTS = [
  ['全关', {}],
  ['mergeRuns', { mergeRuns: true }],
  ['singleReset', { singleReset: true }],
  ['mergeRuns+singleReset', { mergeRuns: true, singleReset: true }]
]

// S7 实测斜率（dom/full，清窗那轮）：Task 每 span +530～630µs/行，其中 Layout+Recalc +236µs
const US_PER_SPAN = { taskLo: 530, taskHi: 630, layoutRecalc: 236 }

const rows = []
for (const [label, text] of CASES) {
  const rec = { label, text, variants: {} }
  for (const [vname, flags] of VARIANTS) {
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: flags })
    const out = addon.highlightChunk(text)
    rec.variants[vname] = { ...shape(out), bytes: out.length }
  }
  rows.push(rec)
}

console.log('== mergeRuns 在各语料上的 span / SGR（确定性，单行）==\n')
const pad = (s, n) => String(s).padEnd(n)
console.log('  ' + pad('语料', 40) + pad('全关 span/SGR', 16) + pad('mergeRuns', 14) + pad('singleReset', 14) + '两者')
console.log('  ' + '-'.repeat(96))
for (const r of rows) {
  const v = r.variants
  const fmt = x => `${x.spans} span / ${x.sgr} SGR`
  console.log('  ' + pad(r.label, 40) +
    pad(fmt(v['全关']), 16) +
    pad(fmt(v.mergeRuns), 14) +
    pad(fmt(v.singleReset), 14) +
    fmt(v['mergeRuns+singleReset']))
}

console.log('\n== 换算成收益（按 S7 斜率，每行）==')
console.log('  ' + pad('语料', 40) + pad('span 降', 10) + pad('Task 降（µs/行）', 20) + 'Layout+Recalc 降')
for (const r of rows) {
  const d = r.variants['全关'].spans - r.variants['mergeRuns+singleReset'].spans
  if (d === 0) {
    console.log('  ' + pad(r.label, 40) + pad('0', 10) + pad('0（无可合并）', 20) + '0')
    continue
  }
  console.log('  ' + pad(r.label, 40) + pad(String(d), 10) +
    pad(`${d * US_PER_SPAN.taskLo}～${d * US_PER_SPAN.taskHi}`, 20) +
    String(d * US_PER_SPAN.layoutRecalc))
}

// 汇总：有多少真实形态的语料能合并
const mergeable = rows.filter(r => r.variants.mergeRuns.spans < r.variants['全关'].spans)
console.log(`\n小结：${rows.length} 条语料里，mergeRuns 只在 **${mergeable.length}** 条上生效：` +
  mergeable.map(r => `「${r.label}」`).join('、'))
console.log('生效条件：两个命中在纯文本里**零间隔**（不允许跨过任何默认色字符，否则会把间隔染上色）。')
