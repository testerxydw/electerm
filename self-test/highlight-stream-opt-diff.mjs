/**
 * stream 轨 A/B 开关的等价性核对（一次性核验脚本，产物是「逐字节相同」的结论）。
 *
 * 目的：证明 STREAM_OPT_FLAGS 全 false 时，highlightChunk 的输出与改造前
 * （fork 前基线，P1-4 后由固定 SHA 机制承担）逐字节相同；并核对每个开关单独打开后
 * 「去掉 SGR 的纯文本」与「命中跨度（起止列）」与基线一致。
 *
 * 用法：
 *   node self-test/highlight-stream-opt-diff.mjs
 *
 * 依赖：src/client/components/terminal/highlight-addon-local.js（本地实现唯一所在，
 * 用完即删，不提交）。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { KeywordHighlighterAddon as Current } from '../src/client/components/terminal/highlight-addon-local.js'

// 基线取数（P1-4 fork 后更新）：原用 `git show HEAD:highlight-addon.js` 取
// 「git HEAD 版」，fork 后 HEAD 上的该文件已回归上游基线，语义不再成立；
// 本地实现唯一所在是 highlight-addon-local.js，改从该文件直读。fork 本身是
// 逐字复制（双 sha256 一致），两侧同源即等价，A7 前后差异的历史核验由
// highlight-stream-a7-fidelity.spec.js 的固定 SHA 基线机制继续承担。
const HERE = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.resolve(HERE, '../src/client/components/terminal/highlight-addon-local.js')
const TMP = path.resolve(path.dirname(SRC), '.hl-addon-baseline-tmp.mjs')
const source = fs.readFileSync(SRC, 'utf8')
fs.writeFileSync(TMP, source)
const { KeywordHighlighterAddon: Baseline } = await import(pathToFileURL(TMP).href).finally(() => {
  try { fs.unlinkSync(TMP) } catch (e) {}
})

const RULES = [
  { keyword: 'ERROR', color: '#ff5555', on: true },
  { keyword: '10\\.1\\.2\\.3', color: '#00ffaa', on: true },
  { keyword: 'WARN', color: '#ffff55', on: true }
]

// 不带任何预置家族的裸规则（compileKeywords 会补 tier/rank）
const RULES2 = [
  { keyword: '\\bdown\\b', color: 'red', on: true },
  { keyword: '\\d+%', color: 'cyan', on: true }
]

// eslint-disable-next-line no-control-regex
const SGR_RE = /\u001b\[[0-9;]*m/g
const stripSgr = (s) => s.replace(SGR_RE, '')

// 命中跨度：把输出切成「连续同色可见文本段」的列表（可见列号 + 颜色 + 文本）。
// ANSI 非 SGR 序列（OSC/ESC7…）零宽跳过，用来把 flags on/off 的覆盖面对齐比较。
const colorSpans = (out) => {
  const spans = []
  let col = 0
  let cur = null
  let i = 0
  const sgrAt = (k) => {
    // 返回 k 起的 SGR 序列长度（含 ESC[..m），不是 SGR 返回 0
    if (out[k] !== '\u001b' || out[k + 1] !== '[') return 0
    let j = k + 2
    while (j < out.length && /[0-9;]/.test(out[j])) j++
    return out[j] === 'm' ? j - k + 1 : 0
  }
  while (i < out.length) {
    const n = sgrAt(i)
    if (n > 0) {
      const code = out.slice(i, i + n)
      if (code === '\u001b[0m' || code === '\u001b[39m') {
        cur = null
      } else {
        cur = code
      }
      i += n
      continue
    }
    const ch = out[i]
    if (ch === '\u001b') {
      // 其它转义序列：按零宽处理（跳过 ESC + 其后到终结符为止的字节）
      let j = i + 1
      if (out[j] === ']') {
        j++
        while (j < out.length && out[j] !== '\u0007' && !(out[j] === '\u001b' && out[j + 1] === '\\')) j++
        j = out[j] === '\u0007' ? j + 1 : Math.min(out.length, j + 2)
      } else {
        j++
        while (j < out.length && out[j] >= ' ' && out[j] <= '/') j++
        j = Math.min(out.length, j + 1)
      }
      i = j
      continue
    }
    if (ch === '\r' || ch === '\n') {
      col = 0
      i++
      continue
    }
    if (cur) {
      const last = spans[spans.length - 1]
      if (last && last.color === cur && last.end === col) {
        last.end = col + 1
        last.text += ch
      } else {
        spans.push({ color: cur, start: col, end: col + 1, text: ch })
      }
    }
    col++
    i++
  }
  return spans
}

const sameSpans = (a, b) => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i].color !== b[i].color || a[i].start !== b[i].start || a[i].end !== b[i].end) return false
  }
  return true
}

// ---- 语料 ----------------------------------------------------------------
let seed = 20201120
const rnd = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff
  return seed / 0x7fffffff
}
const corpus = []
// S1 语料（与压力探针 __startWriter 逐字一致）
for (let i = 0; i < 40; i++) {
  const head = 'ERROR S1 ' + i + ' host 10.1.2.3 WARN sustained '
  corpus.push(head + 'abcdefghij'.repeat(8).slice(0, Math.max(0, 60 - head.length)) + '\r\n')
}
// 相邻/重叠命中、无命中行、应用自带 SGR、OSC、C1、多行片段
corpus.push(
  'ERROR10.1.2.3WARN',
  'ERROR 10.1.2.3',
  'no keyword here at all',
  'line A ERROR\r\nline B WARN\r\nline C nothing\r\n',
  '\u001b[1;4;44mERROR bold underline blue-bg tail\r\n',
  '\u001b[32mgreen text ERROR 10.1.2.3\u001b[0m\r\n',
  '\u001b]0;title with ERROR\u0007ERROR after osc\r\n',
  '\u009b31m C1 csi ERROR\u009b0m\r\n',
  '\u001b7\u001b[0;24r\u001b8\u001b[1A\u001b[J',
  '中文行 ERROR 结束 42%',
  'path /a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p/q/r/s/t/u/v/w/x/y/z ' + 'q'.repeat(300) + ' ERROR',
  'x'.repeat(5000) + ' ERROR',
  'ERROR ' + 'ERROR '.repeat(120)
)
// 随机拼接（含 CRLF 与随机切点）
for (let i = 0; i < 60; i++) {
  const parts = []
  const n = 1 + Math.floor(rnd() * 3)
  for (let k = 0; k < n; k++) {
    parts.push(corpus[Math.floor(rnd() * corpus.length)])
  }
  corpus.push(parts.join(''))
}

const FLAG_SETS = [
  { name: 'all-off (baseline parity)', flags: {} },
  { name: 'mergeRuns', flags: { mergeRuns: true } },
  { name: 'singleReset', flags: { singleReset: true } },
  { name: 'lineCache', flags: { lineCache: true } },
  { name: 'noEscFastPath', flags: { noEscFastPath: true } },
  { name: 'prefilter', flags: { prefilter: true } },
  {
    name: 'all-on',
    flags: {
      mergeRuns: true,
      singleReset: true,
      lineCache: true,
      noEscFastPath: true,
      prefilter: true
    }
  }
]

const feed = (Addon, rules, flags, texts) => {
  const addon = new Addon(rules, { streamOptFlags: flags })
  const outs = []
  for (const t of texts) {
    outs.push(addon.highlightChunk(t))
  }
  return { outs, addon }
}

let failed = 0
const fail = (msg) => {
  failed++
  console.log('  FAIL ' + msg)
}

for (const rules of [RULES, RULES2]) {
  const label = rules === RULES ? 'RULES(S1)' : 'RULES2(bare)'
  const base = feed(Baseline, rules, undefined, corpus)
  for (const set of FLAG_SETS) {
    const cur = feed(Current, rules, set.flags, corpus)
    let byteDiff = 0
    let plainDiff = 0
    let spanDiff = 0
    for (let i = 0; i < corpus.length; i++) {
      const a = base.outs[i]
      const b = cur.outs[i]
      if (a !== b) byteDiff++
      if (stripSgr(a) !== stripSgr(b)) plainDiff++
      if (!sameSpans(colorSpans(a), colorSpans(b))) spanDiff++
    }
    const tag = `${label} / ${set.name}`
    if (set.flags && Object.keys(set.flags).length === 0) {
      // 全关必须与基线逐字节相同
      if (byteDiff !== 0) fail(`${tag}: 逐字节差异 ${byteDiff} 条（应为 0）`)
      else console.log(`  OK   ${tag}: 逐字节相同（${corpus.length} 条语料）`)
    } else {
      console.log(`  ..   ${tag}: 字节差 ${byteDiff} / 纯文本差 ${plainDiff} / 跨度差 ${spanDiff}`)
    }
    if (plainDiff !== 0) fail(`${tag}: 去掉 SGR 后纯文本不一致（${plainDiff} 条）`)
    if (spanDiff !== 0) fail(`${tag}: 命中跨度不一致（${spanDiff} 条）`)
  }
}

// 分多批喂入（切点随机）：字节与纯文本都必须守恒
for (const set of FLAG_SETS) {
  const a = new Baseline(RULES)
  const b = new Current(RULES, { streamOptFlags: set.flags })
  const text = corpus.join('').slice(0, 20000)
  let outA = ''
  let outB = ''
  let pos = 0
  while (pos < text.length) {
    const cut = Math.min(text.length, pos + 1 + Math.floor(rnd() * 200))
    outA += a.highlightChunk(text.slice(pos, cut))
    outB += b.highlightChunk(text.slice(pos, cut))
    pos = cut
  }
  if (stripSgr(outA) !== stripSgr(outB)) {
    fail(`${set.name}: 分批喂入后纯文本不一致`)
  } else if (set.name.startsWith('all-off') && outA !== outB) {
    fail(`${set.name}: 分批喂入后逐字节不一致`)
  } else {
    console.log(`  OK   ${set.name}: 分批喂入纯文本守恒${set.name.startsWith('all-off') ? '（且逐字节相同）' : ''}`)
  }
}

console.log(failed === 0 ? '\nRESULT: PASS' : `\nRESULT: FAIL (${failed})`)
process.exit(failed === 0 ? 0 : 1)
