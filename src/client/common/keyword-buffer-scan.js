/**
 * 关键字高亮「渲染期装饰（decoration）」路线的行级纯逻辑。
 *
 * 流式方案（highlight-addon.js）在 term.write 包装层改写字节流，命中的坐标
 * 是 UTF-16 偏移；decoration 方案对 xterm buffer 行（SGR 已被解析器消费，
 * 剩纯文本）注册装饰，xterm 的 IDecorationOptions.x/width 用的是 cell 列
 * （宽字符占 2 列）。本模块负责：
 *   1. textToCells：UTF-16 文本 → cell 列宽映射（两方案坐标互转的唯一真源）；
 *   2. scanLogicalLine：对单条逻辑行跑 keyword-scan.js 的 SSOT 扫描
 *      （collectMatches / applyCoverageGate），产出 cell 坐标的命中列表；
 *   3. readLogicalRow / logicalRowSignature：逻辑行合并与签名（纯逻辑，零 xterm
 *      依赖），供 decoration addon v2 在渲染期复用并做签名去重。
 *
 * 零 React、零 xterm 依赖；与 db 网格、流式 addon 共用同一套 patterns 产物
 * （keyword-compile.js / keyword-scan.js），保证两路线命中裁决完全一致。
 */
import { collectMatches, applyCoverageGate } from './keyword-scan.js'

// 简版 East Asian Width：覆盖 CJK/全角/emoji 常用段（宽 2），其余按 1 列。
// 不引 wcwidth 依赖；终端 buffer 行是已解析的可见文本，不含控制字符。
const WIDE_RANGES = [
  [0x1100, 0x115f], // Hangul Jamo
  [0x2e80, 0xa4cf], // CJK 部首/符号/日文假名/谚文
  [0xac00, 0xd7a3], // Hangul 音节
  [0xf900, 0xfaff], // CJK 兼容表意
  [0xfe30, 0xfe6f], // CJK 兼容形式
  [0xff00, 0xff60], // 全角形式
  [0xffe0, 0xffe6], // 全角符号
  [0x1f300, 0x1faff], // emoji（常用段）
  [0x20000, 0x3fffd] // CJK 扩展 B-F
]

function isWideCodePoint (cp) {
  for (const [lo, hi] of WIDE_RANGES) {
    if (cp >= lo && cp <= hi) {
      return true
    }
  }
  return false
}

/**
 * UTF-16 文本 → cell 列映射。
 * 返回 colOf[i] = 第 i 个 UTF-16 码元所在 cell 列（代理对两码元同列），
 * totalCols = 行总列宽。
 */
export function textToCells (text) {
  const colOf = new Array(text.length)
  let col = 0
  for (let i = 0; i < text.length;) {
    const cp = text.codePointAt(i)
    const wide = isWideCodePoint(cp)
    const unit = cp > 0xffff ? 2 : 1
    for (let k = 0; k < unit; k++) {
      colOf[i + k] = col
    }
    col += wide ? 2 : 1
    i += unit
  }
  return { colOf, totalCols: col }
}

/**
 * 逻辑行签名：decoration addon 用它判断「这一行内容没变 → 直接复用已有装饰」。
 * 目前直接返回文本本身（纯函数、无哈希对象开销）；保留此函数作为扩展点，
 * 将来若要改成长行摘要 / 规范化比较，只改这里，addon 无需感知。
 *
 * @param {string} text 合并后的逻辑行纯文本
 * @returns {string} 可用于严格相等比较的签名
 */
export function logicalRowSignature (text) {
  return text
}

// 单行文本提取：兼容字符串行与 { text, isWrapped } 行对象（后者承载 xterm 的换行标记）。
function rowText (line) {
  if (line === null || line === undefined) {
    return null
  }
  if (typeof line === 'string') {
    return line
  }
  return typeof line.text === 'string' ? line.text : ''
}

/**
 * 读取一条逻辑行：从 row 开始，把后续 isWrapped 的物理行文本依次拼接。
 * 纯逻辑——lines 可以是行文本数组，也可以是 (row) => line 的取值函数；
 * 不依赖 xterm 的 IBuffer / IBufferLine，便于单测与 addon 共用同一套合并语义。
 *
 * @param {Array<string|{text: string, isWrapped?: boolean}>|Function} lines 行源
 * @param {number} row 起始绝对行号
 * @param {number} [end] 扫描上界（不含），默认数组长度
 * @returns {{text: string, endRow: number}} 合并文本与下一条逻辑行的起始行号
 */
export function readLogicalRow (lines, row, end) {
  const at = typeof lines === 'function' ? lines : (r) => lines[r]
  const limit = Number.isFinite(end)
    ? end
    : (typeof lines === 'function' ? Infinity : (lines ? lines.length : 0))
  const first = rowText(at(row))
  if (first === null) {
    return { text: '', endRow: row + 1 }
  }
  let text = first
  let next = row + 1
  while (next < limit) {
    const line = at(next)
    if (!line || typeof line !== 'object' || !line.isWrapped) {
      break
    }
    const part = rowText(line)
    if (part === null) {
      break
    }
    text += part
    next++
  }
  return { text, endRow: next }
}

/**
 * 扫描单条逻辑行，产出 cell 坐标命中。
 * 与流式方案同源同参：patterns 来自 keyword-compile.js 编译产物，
 * scan 来自 buildScan，闸参数经 resolveHighlightOptions 解析。
 * 返回 [{ col, width, startUtf16, endUtf16, text, color, colorCode, tier }]。
 */
export function scanLogicalLine (line, patterns, scan, opts = {}) {
  if (!line || !patterns || !patterns.length) {
    return []
  }
  const {
    maxHits,
    coverageGate = false,
    coverageThreshold = 0.85
  } = opts
  const hits = applyCoverageGate(
    line,
    collectMatches(line, patterns, scan, maxHits),
    { enabled: coverageGate, threshold: coverageThreshold }
  )
  const { colOf } = textToCells(line)
  return hits.map(m => {
    const col = colOf[m.start]
    const endCol = colOf[m.end - 1]
    return {
      col,
      width: endCol - col + 1,
      startUtf16: m.start,
      endUtf16: m.end,
      text: m.text,
      color: m.color,
      colorCode: m.colorCode,
      tier: m.tier
    }
  })
}
