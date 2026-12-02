/**
 * stream 轨 addon 侧成本分解（Node 微基准，不含浏览器）。
 *
 * 回答「stream 的高亮增量里 addon 自己占多少、占在哪一步」：
 *   splitter（ANSI 切分）/ 扫描（collectMatches）/ 覆盖率闸 / 字符串拼接
 * 各占多少 µs，以及 5 个候选优化各自能把这部分压到多少。
 *
 * 语料与压力探针 S1 的 __startWriter 逐字一致（60 可见字符、3 个命中，行号递增
 * 所以每行内容唯一 —— 这一点很关键：lineCache 在「每行都不同」的日志上没有命中率，
 * 只增加查表与淘汰成本，所以另附一组「只有 8 种重复行」的语料做对照）。
 *
 * 与浏览器实测的分工：本文件只量化 addon 里的 JS 成本；「xterm 解析 + DOM 渲染」
 * 的成本由探针 S7（染色 run 斜率）测，两侧相加才是完整的高亮增量。
 *
 * 用法：node self-test/highlight-stream-opt-microbench.mjs [轮数] [每轮写次数]
 */

import { KeywordHighlighterAddon } from '../src/client/components/terminal/highlight-addon-local.js'
import { compileKeywords } from '../src/client/common/keyword-compile.js'
import { activeKeywords } from '../src/client/common/keyword-groups.js'
import { applyCoverageGate, buildScan, collectMatches } from '../src/client/common/keyword-scan.js'

const ROUNDS = Number(process.argv[2] || 7)
const N = Number(process.argv[3] || 20000)

const RULES = [
  { keyword: 'ERROR', color: '#ff5555', on: true },
  { keyword: '10\\.1\\.2\\.3', color: '#00ffaa', on: true },
  { keyword: 'WARN', color: '#ffff55', on: true }
]

// 与探针 __startWriter 一致
const s1Line = (i) => {
  const head = 'ERROR S1 ' + i + ' host 10.1.2.3 WARN sustained '
  return head + 'abcdefghij'.repeat(8).slice(0, Math.max(0, 60 - head.length))
}
// 无命中行（预筛 / 负缓存的目标语料，长度同为 60）
const plainLine = (i) => {
  const head = 'GET /api/v2/items/' + i + ' 200 12ms '
  return head + 'abcdefghij'.repeat(8).slice(0, Math.max(0, 60 - head.length))
}

const med = (arr) => {
  const a = arr.slice().sort((x, y) => x - y)
  return a[Math.floor(a.length / 2)]
}
const round = (n, d = 3) => Number(Number(n).toFixed(d))

// 跑 n 次 fn，返回「每次」耗时（µs）的跨轮中位
const bench = (fn, rounds = ROUNDS, n = N) => {
  const perRound = []
  for (let r = 0; r < rounds; r++) {
    const t0 = process.hrtime.bigint()
    for (let i = 0; i < n; i++) {
      fn(i)
    }
    perRound.push(Number(process.hrtime.bigint() - t0) / 1000 / n)
  }
  return med(perRound)
}

// 单调递增的行号：保证跨轮也是「新行」，lineCache 不会被上一轮喂热
let uid = 0

const FLAG_SETS = [
  ['全关（当前实现）', {}],
  ['mergeRuns', { mergeRuns: true }],
  ['singleReset', { singleReset: true }],
  ['lineCache', { lineCache: true }],
  ['noEscFastPath', { noEscFastPath: true }],
  ['prefilter', { prefilter: true }],
  [
    '全开',
    {
      mergeRuns: true,
      singleReset: true,
      lineCache: true,
      noEscFastPath: true,
      prefilter: true
    }
  ]
]

const patterns = compileKeywords(activeKeywords(RULES))
const scan = buildScan(patterns)

// ---- 单步成本（与开关无关的实现步骤，全部在「全关」实例上测）-------------
const stepCost = {}
{
  const addon = new KeywordHighlighterAddon(RULES)
  const sample = Array.from({ length: 200 }, (_, i) => s1Line(i))
  stepCost['splitter（ANSI 切分）'] = bench(i => addon._splitSegments(sample[i % 200]))
  stepCost['collectMatches（扫描）'] = bench(i => collectMatches(sample[i % 200], patterns, scan, 512))

  const hitsPerLine = sample.map(line => collectMatches(line, patterns, scan, 512).map(x => ({
    localStart: x.start,
    localEnd: x.end,
    colorCode: x.colorCode,
    text: x.text,
    tier: x.tier
  })))
  // 覆盖率闸默认关：生产路径就是这次调用（enabled:false 立刻 return）
  stepCost['applyCoverageGate（默认关）'] = bench(i => {
    const k = i % 200
    applyCoverageGate(sample[k], hitsPerLine[k], { enabled: false, threshold: 0.6 })
  })
  stepCost['_emitHits（拼装 SGR）'] = bench(i => {
    const k = i % 200
    addon._emitHits(sample[k], hitsPerLine[k], { mergeRuns: false, singleReset: false })
  })
  stepCost['_mayMatch（首字符预筛）'] = bench(i => addon._mayMatch(sample[i % 200]))
}

// ---- 端到端：每个开关组合的 highlightChunk 成本 ---------------------------
const endToEnd = []
const runCorpus = (label, gen) => {
  for (const [name, flags] of FLAG_SETS) {
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: flags })
    for (let i = 0; i < 8000; i++) {
      addon.highlightChunk(gen())
    }
    const us = bench(() => addon.highlightChunk(gen()))
    endToEnd.push({ corpus: label, name, usPerWrite: round(us) })
  }
}
// 每行都不同（S1 实际语料）
runCorpus('S1 语料（行行不同）', () => s1Line(uid++))
// 只有 8 种重复行（真实日志的心跳/路由表输出）
{
  const uniq = Array.from({ length: 8 }, (_, i) => s1Line(i))
  for (const [name, flags] of FLAG_SETS) {
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: flags })
    for (let i = 0; i < 8000; i++) addon.highlightChunk(uniq[i % 8])
    const us = bench(i => addon.highlightChunk(uniq[i % 8]))
    endToEnd.push({ corpus: '8 种重复行', name, usPerWrite: round(us) })
  }
}
// 无命中行（行行不同）：预筛 / 负缓存的目标
runCorpus('无命中行（行行不同）', () => plainLine(uid++))

// ---- 输出 ---------------------------------------------------------------
console.log('== 语料 ==')
console.log('  命中行：  ' + JSON.stringify(s1Line(123)))
console.log('  无命中行：' + JSON.stringify(plainLine(123)))
console.log(`\n== 单步成本（µs/次，跨 ${ROUNDS} 轮中位，每轮 ${N} 次迭代）==`)
const stepEntries = Object.entries(stepCost)
const stepSum = stepEntries.reduce((s, [, v]) => s + v, 0)
for (const [k, v] of stepEntries) {
  console.log('  ' + k.padEnd(26) + round(v).toString().padStart(8) + ' µs')
}
console.log('  ' + '（这些都是每次写都要跑的步骤）'.padEnd(24) + stepSum.toFixed(3).padStart(8) + ' µs 合计')

console.log('\n== 端到端 highlightChunk（µs/次写，每次 1 行）==')
const corpora = [...new Set(endToEnd.map(r => r.corpus))]
for (const c of corpora) {
  console.log('\n  语料：' + c)
  const base = endToEnd.find(r => r.corpus === c && r.name.startsWith('全关'))
  for (const r of endToEnd.filter(x => x.corpus === c)) {
    const delta = round(r.usPerWrite - base.usPerWrite)
    const pct = round((r.usPerWrite / base.usPerWrite - 1) * 100, 1)
    const tail = r === base
      ? '（基准）'
      : `（${delta > 0 ? '+' : ''}${delta} µs, ${pct > 0 ? '+' : ''}${pct}%）`
    console.log('    ' + r.name.padEnd(22) + r.usPerWrite.toString().padStart(8) + ' µs ' + tail)
  }
}

// ---- 输出形态：SGR 数 / 染色 run 数 / 字节数（确定性，与机器无关） -------
// S7 实测「每多一个染色 run ≈ +630µs/行」（DOM）「SGR 数的内容（0m vs 39m）无差别」，
// 所以这一节直接给出每个开关在 S1 语料上把「run 数 / SGR 数 / 字节数」改成了多少，
// 用来判断某个开关在 S1 上到底有没有机会。
// eslint-disable-next-line no-control-regex
const SGR_RE = /\u001b\[[0-9;]*m/g
const shapeOf = (flags, corpus) => {
  const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: flags })
  let sgr = 0
  let bytes = 0
  let spans = 0
  for (const line of corpus) {
    const out = addon.highlightChunk(line)
    sgr += (out.match(SGR_RE) || []).length
    bytes += out.length
    // 染色 span：按「非默认色的连续可见字符段」计数
    let inRun = false
    let i = 0
    while (i < out.length) {
      if (out[i] === '\u001b' && out[i + 1] === '[') {
        let j = i + 2
        while (j < out.length && /[0-9;]/.test(out[j])) j++
        if (out[j] === 'm') {
          const code = out.slice(i, j + 1)
          inRun = !(code === '\u001b[0m' || code === '\u001b[39m')
          i = j + 1
          if (inRun) spans++
          continue
        }
      }
      i++
    }
  }
  const n = corpus.length
  return { sgrPerLine: round(sgr / n, 2), spansPerLine: round(spans / n, 2), bytesPerLine: round(bytes / n, 1) }
}
const s1Corpus = Array.from({ length: 500 }, (_, i) => s1Line(i))
const plainCorpus = Array.from({ length: 500 }, (_, i) => plainLine(i))
console.log('\n== 输出形态（S1 语料 500 行，确定性）==')
console.log('  variant'.padEnd(24) + 'SGR/行'.padStart(9) + '染色span/行'.padStart(13) + '字节/行'.padStart(10) + '  | 无命中行：SGR/行')
const plainShape = {}
for (const [name, flags] of FLAG_SETS) {
  const a = shapeOf(flags, s1Corpus)
  const b = shapeOf(flags, plainCorpus)
  plainShape[name] = b
  console.log('  ' + name.padEnd(22) +
    String(a.sgrPerLine).padStart(9) + String(a.spansPerLine).padStart(13) + String(a.bytesPerLine).padStart(10) +
    '  | ' + b.sgrPerLine)
}

console.log('\n== 每命中成本（S1 语料 3 命中/行）==')
const hitBase = endToEnd.find(r => r.corpus === 'S1 语料（行行不同）' && r.name.startsWith('全关'))
console.log(`  全关：${hitBase.usPerWrite} µs/写 = ${round(hitBase.usPerWrite / 3)} µs/命中`)
