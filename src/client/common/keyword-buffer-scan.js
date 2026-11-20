/**
 * 关键字高亮「渲染期装饰（decoration）」路线的行级纯逻辑。
 *
 * 流式方案（highlight-addon.js）在 term.write 包装层改写字节流，命中的坐标
 * 是 UTF-16 偏移；decoration 方案对 xterm buffer 行（SGR 已被解析器消费，
 * 剩纯文本）注册装饰，xterm 的 IDecorationOptions.x/width 用的是 cell 列
 * （宽字符占 2 列）。本模块负责：
 *   1. textToCells：UTF-16 文本 → cell 列宽映射（两方案坐标互转的唯一真源）；
 *   2. scanLogicalLine：对单条逻辑行跑 keyword-scan.js 的 SSOT 扫描
 *      （collectMatches / applyCoverageGate），产出 cell 坐标的命中列表。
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
