import { compileKeywords } from '../../common/keyword-compile.js'
import { activeKeywords } from '../../common/keyword-groups.js'
import { buildScan, collectMatches, applyCoverageGate } from '../../common/keyword-scan.js'
import { resolveHighlightOptions } from '../../common/keyword-limits.js'

// 单遍扫描 + 家族 rank 裁决（V3：最左起点 → rank 小者胜 → 同 rank 取更长）已抽到
// common/keyword-scan.js，终端与网格共用同一套实现；
// 行级覆盖率闸（V2 §7.3）也在那一层，两端同实现。

const ESC_CHAR = '\u001b'
const BEL_CHAR = '\u0007'

/**
 * stream 轨渲染开关。
 *
 * 前五个是「stream 轨还有多少资源可省」的量化实验开关（见
 * doc/highlight-stream-opt-ab-report.md），默认全 false：两组各自的压力场景
 * 只用同一份语料对比 Task/Script/Layout/Recalc 增量。
 *
 * `singleReset` 例外：**默认 true，且已升级为保真修复（B-lite）**。
 * 它原来只是「每命中不再发 ESC[0m，改发 ESC[39m」的 A/B 变体；实测发现
 * full reset 会把应用自己设的行内属性（bold/underline/背景色，以及前景色）
 * 一起清掉 —— 那是现状缺陷，不是优化项。现在它的语义是：
 *   命中结束时**恢复应用当时的前景色**（已知时按原始参数串重放，
 *   未知时退回 ESC[39m），从不发 full reset。
 * 关闭它 = 回滚到旧行为（每命中 ESC[0m），用于线上出问题时的第一动作。
 *
 * 取值来源（优先级从高到低）：
 *   1. 构造参数 opts.streamOptFlags（单测用）；
 *   2. globalThis.__STREAM_OPT_FLAGS__（压力探针在建 tab 前注入）；
 *   3. 本对象的默认值。
 * 显式传入的布尔值优先于默认值（`{ singleReset: false }` 一定生效），
 * 不参与 resolveHighlightOptions 的对外语义，也不出现在用户配置里。
 */
export const STREAM_OPT_FLAGS = Object.freeze({
  // 1. 同色且相邻（无间隔）的命中合并成一段，只发一次 fg 色码
  mergeRuns: false,
  // 2. 命中后只恢复前景色（B-lite，默认开启 = 修保真缺陷）：
  //    已知应用 fg 时重放其原始 SGR 参数串，未知时发 ESC[39m；
  //    相邻命中直接由下一个色码覆盖。关闭 = 回滚到每命中 ESC[0m 的旧行为。
  singleReset: true,
  // 3. 单行内容缓存：lineSignature → 已染色字符串，LRU 2000 条（含负缓存）
  lineCache: false,
  // 4. 无 ESC/C1 的 chunk 不走 ANSI 切分正则，直接当一段纯文本扫描
  noEscFastPath: false,
  // 5. 纯文本段先按「规则首字面量字符集」预筛，命中率为 0 时跳过 collectMatches
  prefilter: false
})

const STREAM_OPT_KEYS = Object.keys(STREAM_OPT_FLAGS)

// 行内属性恢复：只还原前景色。full reset（ESC[0m）会把应用设置的 bold / underline /
// 背景色一起清掉；ESC[39m 只动前景色，而**我们自己也只发前景色**（见
// common/keyword-compile.js 的 colorToCode：命名色 30-37 或 38;2/38;5），
// 所以背景色/字重/下划线从来不需要重放。
const RESTORE_FG = '\u001b[39m'
const FULL_RESET = '\u001b[0m'
// 重放应用前景色时的前缀（参数串原样接在后面）
const SGR_PREFIX = '\u001b['
// 「文本段之外还有别的字节」的快速判据：ESC 与 8 位 C1 控制符。没有它们就不必跑切分正则。
// 注意 C1 段覆盖 0x80-0x9f，与 _ansiPattern 的末分支同口径。
// eslint-disable-next-line no-control-regex
const NON_TEXT_RE = /[\u001b\u0080-\u009f]/

// 行级缓存的默认预算（见 STREAM_OPT_FLAGS.lineCache）
const LINE_CACHE_MAX = 2000
// 超过这个长度的「行」不进缓存（超长行本身命中率低、一条就能吃掉多半预算）
const LINE_CACHE_MAX_LEN = 1024

// 取一条规则的「首字面量字符」：只有每条规则都有确定的字面量首字符时，预筛才可靠。
// 返回 null 表示该规则无法参与首字符预筛（\d / \w / ^ 后面跟类 / 分组等）。
const literalFirstChar = (source) => {
  if (typeof source !== 'string' || source.length === 0) {
    return null
  }
  let i = 0
  if (source.startsWith('(?:')) {
    i = 3
  }
  // 零宽前缀：\b \B 与行首锚 ^ 之后才是真正的首字符
  for (;;) {
    if (source.startsWith('\\b', i) || source.startsWith('\\B', i)) {
      i += 2
      continue
    }
    if (source[i] === '^') {
      i++
      continue
    }
    break
  }
  if (i >= source.length) {
    return null
  }
  const ch = source[i]
  if (ch === '\\') {
    const next = source[i + 1]
    // \d \w \s 这类字符类、\uXXXX / \xNN / \p{..} 这类转义都无法归纳为单一字面量
    if (!next || 'dDwWsSbBnrtfv0123456789xupPkK'.includes(next)) {
      return null
    }
    return next
  }
  // 分组 / 字符类 / 量词 / 锚点开头：都无法确定首字符
  if ('^$.*+?()[]{}|/'.includes(ch)) {
    return null
  }
  return ch
}

// 首字符预筛表：char → true。只有全部规则都能确定字面量首字符时可用；
// 非 ASCII 首字符一律放弃（toLowerCase 的长度/码位映射不保证可逆，宁可不用预筛）。
const buildFirstCharTable = (patterns) => {
  const table = new Set()
  for (const p of patterns) {
    const ch = literalFirstChar(p.re && p.re.source)
    if (ch === null || ch.charCodeAt(0) > 127) {
      return null
    }
    // 规则统一以 i 标志编译（见 keyword-scan.buildScan），预筛按小写比较
    table.add(ch.toLowerCase())
  }
  return table.size === 0 ? null : table
}

// 开关取值归一：显式布尔值优先，其余用 STREAM_OPT_FLAGS 的默认值。
// 显式 false 必须生效（A/B 与回滚都靠它），所以不能用 `!!source[k]`。
const resolveStreamOptFlags = (source) => {
  const out = {}
  for (const k of STREAM_OPT_KEYS) {
    out[k] = (source && typeof source[k] === 'boolean')
      ? source[k]
      : STREAM_OPT_FLAGS[k]
  }
  return out
}

// CSI 参数字节：'0'-'9' 与 ';'；终结字节：A-Z / a-z
const isParamByte = (code) => (code >= 48 && code <= 57) || code === 59
const isFinalByte = (code) => (code >= 65 && code <= 90) || (code >= 97 && code <= 122)

/**
 * 收集所有位于控制序列之外的换行下标。
 *
 * highlightKeywords 把 OSC（ESC ] ... BEL / ESC \）与 CSI（ESC [ ... letter）视作零宽
 * 段；一次写入超过 maxHighlightLength 时，highlightChunk 会把它按行拆开逐段扫描。
 * 朴素的 split('\n') 不认识控制序列：OSC 负载里带字面 \n 时，一条完整序列被切成
 * 两个半截序列分别送进 highlightKeywords，负载字节被当纯文本染色（ANSI 码插进
 * OSC 内部、序列被破坏），覆盖率闸也被压成「半行」窗口。
 *
 * 这里用轻量状态机跳过 OSC / CSI / 其它两字节 ESC 序列，只在序列之外记录 \n；
 * 序列内部的 \n 原样留在同一段里，由 highlightKeywords 一次看到完整 OSC，并对
 * 拼接后的整段 plain 只跑一次 applyCoverageGate（不退化成逐片段裁决）。
 * 未闭合的 OSC（写入被截断，缺 BEL / ESC \）一路保护到文本末尾，同样不切。
 *
 * @param {string} text 一次写入
 * @returns {number[]} 可安全切分的 \n 下标（升序）
 */
const plainNewlineIndexes = (text) => {
  const points = []
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === ESC_CHAR) {
      const next = text[i + 1]
      if (next === ']') {
        // OSC：直到 BEL 或 ESC \ 结束；未闭合则保护到末尾
        i += 2
        while (i < text.length) {
          if (text[i] === BEL_CHAR) {
            i++
            break
          }
          if (text[i] === ESC_CHAR && text[i + 1] === '\\') {
            i += 2
            break
          }
          i++
        }
        continue
      }
      if (next === '[') {
        // CSI：ESC [ 可选 '?' + 参数字节 + 一个终结字母
        let j = i + 2
        if (text[j] === '?') {
          j++
        }
        while (j < text.length && isParamByte(text.charCodeAt(j))) {
          j++
        }
        if (j < text.length && isFinalByte(text.charCodeAt(j))) {
          j++
        }
        i = j
        continue
      }
      // 其它两字节 ESC 序列（ESC c / ESC 7 / ESC P ...）：整体跳过。
      // DCS 已在 activate 里由 containsDcsSequence 早退，直接调 highlightChunk
      // 时保持与旧实现一致（负载按普通文本处理），不改变既有行为。
      i += 2
      continue
    }
    if (ch === '\n') {
      points.push(i)
    }
    i++
  }
  return points
}

const C1_ST = 0x9c
// 8 位 C1 形式的「字符串」引导符：DCS/SOS/OSC/PM/APC
const isC1StringStart = (code) => (
  code === 0x90 || code === 0x98 || code === 0x9d || code === 0x9e || code === 0x9f
)

// 从 j 起扫到 ST（U+009C 或 ESC \）：返回终结后的下标；未终结返回 -1。
const scanStringToSt = (text, j) => {
  while (j < text.length) {
    const code = text.charCodeAt(j)
    if (code === C1_ST) {
      return j + 1
    }
    if (code === 0x1b && text[j + 1] === '\\') {
      return j + 2
    }
    j++
  }
  return -1
}

/**
 * 文本末尾若停在一个未完结的转义序列里，返回这段半截序列；否则返回空串。
 *
 * 「未完结」覆盖全部控制序列形态：ESC、CSI、OSC、DCS/SOS/PM/APC（ESC P/X/^/_
 * 与 8 位 C1 同类引导符）、以及 ESC+中间字节。跨 write 批次的半截序列若留给
 * 下一批单独过染色，终结字节会被当普通文本匹配关键字（数字档会命中 ESC 7/ESC 8
 * 的 "7"/"8"，也会命中 OSC/DCS 负载里的数字），色码插进序列内部把它毁掉。
 * 整段暂存、拼到下一批再处理即可。
 */
const trailingPartialEscape = (text) => {
  // 快路径：没有任何 ESC 与 8 位 C1 控制引导符时不可能停在序列中间
  if (text.indexOf(ESC_CHAR) === -1 && !/[\u0090\u0098\u009b\u009d\u009e\u009f]/.test(text)) {
    return ''
  }
  let i = 0
  let partial = ''
  while (i < text.length) {
    const code = text.charCodeAt(i)
    if (code === 0x1b) {
      const next = text[i + 1]
      if (next === undefined) {
        partial = text.slice(i)
        break
      }
      if (next === '[') {
        let j = i + 2
        while (j < text.length && text[j] >= '0' && text[j] <= '?') j++
        while (j < text.length && text[j] >= ' ' && text[j] <= '/') j++
        if (j >= text.length) {
          partial = text.slice(i)
          break
        }
        const fin = text.charCodeAt(j)
        if (fin < 0x40 || fin > 0x7e) {
          i = j
          continue
        }
        i = j + 1
        continue
      }
      if (next === ']') {
        let j = i + 2
        let done = false
        while (j < text.length) {
          const c = text.charCodeAt(j)
          if (c === 0x07 || c === C1_ST) { j++; done = true; break }
          if (c === 0x1b && text[j + 1] === '\\') { j += 2; done = true; break }
          j++
        }
        if (!done) {
          partial = text.slice(i)
          break
        }
        i = j
        continue
      }
      if (next === 'P' || next === 'X' || next === '^' || next === '_') {
        const end = scanStringToSt(text, i + 2)
        if (end < 0) {
          partial = text.slice(i)
          break
        }
        i = end
        continue
      }
      let j = i + 1
      while (j < text.length && text[j] >= '\u0020' && text[j] <= '\u002f') j++
      if (j >= text.length) {
        partial = text.slice(i)
        break
      }
      const fin = text.charCodeAt(j)
      if (fin < 0x30 || fin > 0x7e) {
        i = j
        continue
      }
      i = j + 1
      continue
    }
    if (isC1StringStart(code)) {
      const end = scanStringToSt(text, i + 1)
      if (end < 0) {
        partial = text.slice(i)
        break
      }
      i = end
      continue
    }
    if (code === 0x9b) {
      // 8 位 CSI：与 ESC [ 同构
      let j = i + 1
      while (j < text.length && text[j] >= '0' && text[j] <= '?') j++
      while (j < text.length && text[j] >= ' ' && text[j] <= '/') j++
      if (j >= text.length) {
        partial = text.slice(i)
        break
      }
      const fin = text.charCodeAt(j)
      if (fin < 0x40 || fin > 0x7e) {
        i = j
        continue
      }
      i = j + 1
      continue
    }
    i++
  }
  return partial
}

export class KeywordHighlighterAddon {
  constructor (keywords, opts = {}) {
    // 兼容上游的 (keywords, isHighlightDisabled) 签名：第二个参数为函数时
    // 视为 per-session 高亮禁用回调，限制项仍走下面的 SSOT 默认值。
    if (typeof opts === 'function') {
      opts = { isHighlightDisabled: opts }
    }
    // 所有限制开关与阈值统一从 common/keyword-limits.js 读（SSOT），两端不再各自硬编码。
    // 保留实例字段名：契约探针（keyword-compile.spec / highlight-equivalence.spec）会读写它们。
    const limits = resolveHighlightOptions(opts)
    this.isHighlightDisabled = typeof opts.isHighlightDisabled === 'function'
      ? opts.isHighlightDisabled
      : () => false
    this.coverageGate = limits.coverageGate
    this.coverageThreshold = limits.coverageThreshold
    // 编译走进程级共享缓存（keyword-compile.js）：同一份配置开 N 个页签、
    // 断线重连 N 次都只编译一次，不再每个终端常驻一套 RegExp。
    // 缓存按内容摘要命中，所以这里不必保留 keywords 数组。
    this.compiledPatterns = compileKeywords(keywords)
    // 单遍扫描结构（同样按共享数组身份只建一次）
    this._scan = buildScan(this.compiledPatterns)
    // Lines longer than this are written without highlighting. Write coalescing
    // in the attach addon merges ordinary command output (e.g. `show running-config`)
    // into chunks well over this size, so large writes are highlighted line by
    // line instead of being skipped whole; only single huge lines are skipped.
    this.maxHighlightLength = limits.maxLength
    // Writes larger than this bypass keyword highlighting entirely: a command
    // flood or download progress, where scanning every byte (and rebuilding the
    // result string) is pure overhead. 默认值见 keyword-limits.js。
    this.maxHighlightChunkLength = limits.maxChunkLength
    // Upper bound on match objects collected per text segment. A flooded line
    // ("error error error...") otherwise allocates one record per hit; with the
    // DB grid the same rule of thumb (see db-highlight.jsx), hits past the cap
    // are simply not coloured.
    this.maxMatchesPerSegment = limits.maxHits
    // 跨批暂存的半截转义序列上限：正常 OSC 标题/cwd 远小于此；畸形流（永不终结
    // 的 ESC] 负载）超限后按原文放行，避免在内存里无限攒。
    this.maxEscCarryLength = 65536
    // A/B 实验开关（默认全 false，见 STREAM_OPT_FLAGS）。来源优先级：
    // 构造参数 streamOptFlags > globalThis.__STREAM_OPT_FLAGS__（压测探针注入）> 默认。
    const flagSource = (opts && opts.streamOptFlags) ||
      (typeof globalThis !== 'undefined' ? globalThis.__STREAM_OPT_FLAGS__ : null)
    this._opt = resolveStreamOptFlags(flagSource)
    // 首字符预筛表（prefilter）：null = 不可用（有规则首字符不确定），此时预筛退化为直通
    this._firstChars = this._opt.prefilter ? buildFirstCharTable(this.compiledPatterns) : null
    // 行级缓存（lineCache）：Map 插入序即 LRU 序（命中后 delete+set 移到队尾）
    // singleReset 需要逐段读取「应用当前前景色」，而缓存会跳过整段扫描（状态就不再推进），
    // 两者不能共存：保真优先，开 singleReset 时停用缓存。lineCache 本来就是默认关的实验项。
    this._lineCache = (this._opt.lineCache && !this._opt.singleReset) ? new Map() : null
    // 规则热更新后旧缓存里的染色结果作废，用版本号把 key 隔开（不逐个清）
    this._cacheVersion = 0
    // 应用当前**前景色**状态（singleReset / B-lite 用）：
    //   _fgParams: null = 默认前景色；字符串 = 原始 SGR 参数串（'32' / '38;5;196' / '38;2;r;g;b'）
    //   _fgUnknown: true = 状态不可知（DECSC/DECRC、被绕过的直通写、超大块放行…）
    // 不可知时命中后只能发 ESC[39m（退化到「属性不丢、fg 可能丢」，但绝不破坏字节流）。
    // 起始为不可知：attach 从 buffer 中段 replay 时，我们看不到屏幕之前的历史状态。
    this._fgParams = null
    this._fgUnknown = true
    // 命中统计（只供压测/单测核对开关是否真的生效，不参与行为）
    this._stats = {
      writes: 0,
      fastPath: 0,
      cacheHits: 0,
      cacheMisses: 0,
      prefilterSkips: 0,
      hits: 0,
      sgrEmitted: 0,
      // 下面两个按「含命中的文本段」计次（不是按每个 SGR），只用于判断保真修复
      // 是否真的生效、降级有多频繁。
      // 命中的文本段里按原始参数串重放了应用前景色
      fgRestores: 0,
      // 状态不可知、只能退回 ESC[39m 的文本段数（探针可读）
      fgRestoreFallbacks: 0
    }
    // Compile the ANSI/OSC splitter once instead of allocating a new RegExp on
    // every write (this was the #1 allocation in the hot path under load).
    const ESC = String.fromCharCode(27) // \x1b
    const BEL = String.fromCharCode(7) // \x07
    // eslint-disable-next-line no-control-regex
    this._ansiPattern = new RegExp(
      '(' +
      ESC + '\\][^' + BEL + ESC + ']*(?:' + BEL + '|' + ESC + '\\\\|$)|' + // OSC（未终结时保护到末尾）
      '[\\u0090\\u0098\\u009d\\u009e\\u009f][^\\u009c]*(?:\\u009c|$)|' + // 8 位 C1 字符串
      ESC + '\\[[0-?]*[ -/]*[@-~]|' + // CSI
      '\\u009b[0-?]*[ -/]*[@-~]|' + // 8 位 CSI（C1 U+009B）
      ESC + '(?!\\[|\\])[\\x20-\\x2f]*[\\x30-\\x7e]|' + // 其它 ESC 序列（含 ESC 7/8）
      '[\\u0080-\\u009f]' + // 单个 C1 控制字符
      ')', 'g'
    )
    // 尾部半截转义序列（跨 write 批次被切开，如 "\x1b" | "7"）：暂存并拼到下一批
    // 再处理。否则下一批的首字节会被当普通文本扫描 —— 若命中关键字（数字档最
    // 容易命中 ESC 7/ESC 8 的 "7"/"8"），SGR 色码会被插进 ESC 与其终结字节之间，
    // 破坏 DECSC/DECRC：光标没保存/恢复，dpkg 进度条的
    // `ESC7 CSI 0;62r ESC8 CSI 1A ESC[J` 就会从第 0 行整屏擦除（2026-11-20 事故）。
    this._escCarry = ''
  }

  // 字符串型控制序列（DCS=ESC P / SOS=ESC X / PM=ESC ^ / APC=ESC _，以及 8 位
  // C1 引入的同类二进制序列）负载可能是二进制（图片、六直字、私有协议）：整段
  // 原样放行，绝不参与染色。OSC（ESC ] 与 8 位 U+009D）按「整条字符串保护、
  // 负载不染色」处理（见 _ansiPattern 的字符串分支），不在此列。
  containsDcsSequence = (text) => {
    const ESC = String.fromCharCode(27)
    return text.includes(ESC + 'P') ||
      text.includes(ESC + 'X') ||
      text.includes(ESC + '^') ||
      text.includes(ESC + '_') ||
      /[\u0090\u0098\u009e\u009f]/.test(text)
  }

  // 热更新规则：设置面板勾/取消预设后，config.keywords 变化不会触发
  // Terminal 重新 mount（Term 是 react.Component 不是 manate，订阅不到 store），
  // 所以调用方在 componentDidUpdate 里 diff 后调这里；重新 compile + rebuild scan，
  // terminal.write 包装指向 this.highlightChunk → 自动读到新 patterns
  update (keywords) {
    const active = activeKeywords(keywords)
    this.compiledPatterns = compileKeywords(active)
    this._scan = buildScan(this.compiledPatterns)
    this._firstChars = this._opt.prefilter ? buildFirstCharTable(this.compiledPatterns) : null
    if (this._lineCache) {
      this._lineCache.clear()
    }
    this._cacheVersion++
    // 规则热更新后从「不可知」起步（保守）：宁可少恢复一次应用前景色，
    // 也不要拿一份可能已经错位的历史状态去重放。
    this.resetSgrState()
  }

  escape = str => {
    return str.replace(/\\x1B/g, '\\x1B')
      .replace(/\033/g, '\\033')
  }

  // ---- 行级缓存（STREAM_OPT_FLAGS.lineCache）----------------------------------
  // 日志体里重复行的比例很高（同一个心跳/同一条路由表行反复输出），把
  // 「原文 → 已染色成品串」缓存起来可以整段跳过切分、扫描、覆盖率闸与拼接。
  // 只缓存不含换行的片段：跨行片段可能存在跨 \n 的命中，逐行回放与整段
  // 裁决不等价（覆盖率闸按物理行算，命中跨行时两行都要计入）。
  _lineCacheKey (text) {
    return this._cacheVersion + '\u0001' + text
  }

  _lineCacheGet (key) {
    const cache = this._lineCache
    if (!cache || !cache.has(key)) {
      return undefined
    }
    const hit = cache.get(key)
    // Map 插入序 = LRU 序：命中后移到队尾
    cache.delete(key)
    cache.set(key, hit)
    this._stats.cacheHits++
    return hit
  }

  _lineCachePut (key, value) {
    const cache = this._lineCache
    if (!cache) {
      return
    }
    cache.set(key, value)
    while (cache.size > LINE_CACHE_MAX) {
      cache.delete(cache.keys().next().value)
    }
  }

  // ---- 首字符预筛（STREAM_OPT_FLAGS.prefilter）------------------------------
  // 命中必然以某条规则的首字符开头，所以「整段没有任何一个字符属于首字符集」
  // ⇒ 不可能有命中 ⇒ 可以整段跳过 collectMatches（省掉合并大正则的一轮 exec）。
  // 规则首字符不确定（\d、\w、分组开头…）时 _firstChars 为 null，预筛直通。
  _mayMatch (content) {
    const table = this._firstChars
    if (!table) {
      return true
    }
    for (let i = 0; i < content.length; i++) {
      let ch = content[i]
      const code = content.charCodeAt(i)
      if (code > 127) {
        ch = ch.toLowerCase()
      } else if (code >= 65 && code <= 90) {
        ch = String.fromCharCode(code + 32)
      }
      if (table.has(ch)) {
        return true
      }
    }
    return false
  }

  // ---- 应用前景色状态（singleReset / B-lite，默认开启）-----------------------
  // 只跟踪**前景色**：我们自己只插前景色序列（colorToCode 只产 30-37 / 38;5;n /
  // 38;2;r;g;b），bold/underline/背景色从不被我们修改，因此无需跟踪、也无需重放。
  // 重放必须用**原始参数串**（'38;2;10;200;30'），不能用 getFgColor() 反编码 ——
  // 256 色/调色板会被量化，反编码等于把「丢色」换成「改色」。

  /**
   * 把前景色状态置为「不可知」。
   *
   * 用于：attach 从 buffer 中段 replay、规则热更新、dispose、以及任何把数据原样
   * 放行（xterm 会解释其中的 SGR 而我们的 walk 看不到）的路径。不可知时命中后
   * 退回 ESC[39m —— 属性仍然不丢，只是不保证恢复应用前景色。
   */
  resetSgrState () {
    this._fgParams = null
    this._fgUnknown = true
  }

  // 明确的「默认前景色」：ESC[0m / ESC[39m / RIS / DECSTR 之后
  _clearFg () {
    this._fgParams = null
    this._fgUnknown = false
  }

  _markFgUnknown () {
    this._fgUnknown = true
    this._fgParams = null
  }

  // 解析一条 SGR 参数串（不含 ESC[ 与终结字节 m），更新前景色状态
  _applySgrParams (params) {
    if (params === '') {
      this._clearFg()
      return
    }
    const parts = params.split(';')
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]
      if (p === '' || Number(p) === 0) {
        // 空参数等价 0（full reset）：后续参数可能重新设色，继续往下读
        this._clearFg()
        continue
      }
      if (Number(p) === 39) {
        this._clearFg()
        continue
      }
      // 冒号子参数形式（38:2::r:g:b / 38:5:n）：整段原样保存
      if (p.indexOf(':') !== -1) {
        if (p.startsWith('38:')) {
          this._fgParams = p
          this._fgUnknown = false
        }
        continue
      }
      const n = Number(p)
      if (!Number.isInteger(n)) {
        this._markFgUnknown()
        continue
      }
      // 30-37 基本前景色 / 90-97 亮前景色
      if ((n >= 30 && n <= 37) || (n >= 90 && n <= 97)) {
        this._fgParams = String(n)
        this._fgUnknown = false
        continue
      }
      if (n !== 38) {
        // 其它属性（bold/underline/背景色…）与前景色无关，忽略
        continue
      }
      // 扩展前景色：38;5;n 或 38;2;r;g;b
      const kind = parts[i + 1]
      if (kind === '5' && i + 2 < parts.length) {
        this._fgParams = '38;5;' + parts[i + 2]
        this._fgUnknown = false
        i += 2
        continue
      }
      if (kind === '2' && i + 4 < parts.length) {
        this._fgParams = '38;2;' + parts.slice(i + 2, i + 5).join(';')
        this._fgUnknown = false
        i += 4
        continue
      }
      // 畸形扩展色（缺子参数）：无法确定最终颜色
      this._markFgUnknown()
    }
  }

  // 解析一条控制序列，只在它会改变前景色状态时更新
  _applySgr (seq) {
    const first = seq.charCodeAt(0)
    let start
    if (first === 0x9b) {
      // 8 位 CSI：ESC[ 的等价形式
      start = 1
    } else if (first === 0x1b) {
      const second = seq.charCodeAt(1)
      if (second === 0x63) {
        // ESC c（RIS）：完全复位
        this._clearFg()
        return
      }
      if (second === 0x37 || second === 0x38) {
        // ESC 7 / ESC 8（DECSC/DECRC）：保存/恢复光标与属性，我们没跟这份快照
        this._markFgUnknown()
        return
      }
      if (second !== 0x5b) {
        // OSC / 其它 ESC 序列：不影响前景色
        return
      }
      start = 2
    } else {
      // 其它 8 位 C1 控制符
      return
    }
    const body = seq.slice(start)
    if (body === '') {
      return
    }
    const final = body[body.length - 1]
    if (final === 'p' && body[0] === '!') {
      // ESC[!p（DECSTR 软复位）：属性回默认
      this._clearFg()
      return
    }
    if (final !== 'm') {
      return
    }
    this._applySgrParams(body.slice(0, -1))
  }

  /**
   * 按顺序走一遍切分结果：ANSI 段推进前景色状态，文本段记下「进入本段时的状态」。
   *
   * 文本段内部不含控制序列（切分的定义如此），所以整段的命中看到的是同一份状态。
   */
  _walkFgState (segments) {
    for (const seg of segments) {
      if (seg.type === 'ansi') {
        this._applySgr(seg.content)
        continue
      }
      seg.fgParams = this._fgParams
      seg.fgUnknown = this._fgUnknown
    }
  }

  /**
   * 只扫描 SGR、不改写内容：给「原样放行但仍被 xterm 解释」的通道用（__writeRaw）。
   *
   * 这些路径不染色，但如果不同步状态，下一次染色会重放一个过期颜色。
   */
  _scanSgrText (text) {
    const ansiPattern = this._ansiPattern
    ansiPattern.lastIndex = 0
    let match
    while ((match = ansiPattern.exec(text)) !== null) {
      this._applySgr(match[0])
    }
    ansiPattern.lastIndex = 0
  }

  // 命中结束时用于恢复前景色的序列：已知应用 fg 就重放它，否则退回 ESC[39m
  _restoreSequence (seg) {
    if (seg.fgUnknown) {
      this._stats.fgRestoreFallbacks++
      return RESTORE_FG
    }
    if (seg.fgParams === null) {
      // 应用本来就是默认前景色：39m 正是「恢复默认」，不算降级
      return RESTORE_FG
    }
    this._stats.fgRestores++
    return SGR_PREFIX + seg.fgParams + 'm'
  }

  /**
   * 把一段文本里的命中渲染成「原文 + 插入的 SGR」。
   *
   * 开关全关（含 singleReset=false，即旧行为）时与改造前逐字节相同
   * （每个命中 colorCode + text + ESC[0m）。三个开关只影响**插入的 SGR**，
   * 不改变可见文本与命中跨度：
   *   - mergeRuns：同色且首尾相接的两个命中合并成一段，共用一次 fg 色码；
   *   - singleReset：命中之间不再发 full reset，改为恢复应用前景色
   *     （restore 由调用方按该文本段进入时的状态算出，见 _restoreSequence）。
   *     无间隔时干脆不发——下一个命中的 fg 色码会直接覆盖。
   */
  _emitHits (content, hits, opt, restore) {
    const useSingle = opt.singleReset
    const restoreSeq = useSingle ? restore : FULL_RESET
    let out = ''
    let pos = 0
    let openColor = null
    for (const h of hits) {
      const gap = content.slice(pos, h.localStart)
      const sameOpen = openColor !== null && openColor === h.colorCode
      // 无间隔时不必先恢复：下一个色码会把前景色覆盖掉（singleReset 的核心收益）
      const skipRestore = openColor !== null && gap === '' &&
        (useSingle || (opt.mergeRuns && sameOpen))
      // 同色且无间隔：连色码都不用重发，续写即可（合并成一段）
      const skipColor = openColor !== null && gap === '' && opt.mergeRuns && sameOpen
      if (openColor !== null && !skipRestore) {
        out += restoreSeq
        this._stats.sgrEmitted++
        openColor = null
      }
      if (gap !== '') {
        out += gap
      }
      if (!skipColor) {
        out += h.colorCode
        this._stats.sgrEmitted++
      }
      out += h.text
      openColor = h.colorCode
      pos = h.localEnd
    }
    if (openColor !== null) {
      out += restoreSeq
      this._stats.sgrEmitted++
    }
    out += content.slice(pos)
    return out
  }

  highlightKeywords = (text) => {
    // Early exit if no patterns
    if (this.compiledPatterns.length === 0) {
      return text
    }
    const opt = this._opt
    this._stats.writes++
    // 行级缓存：只缓存单行片段（见 _lineCacheKey 说明）
    const cacheable = !!this._lineCache && text.length > 0 &&
      text.length <= LINE_CACHE_MAX_LEN && text.indexOf('\n') === -1
    let cacheKey = null
    if (cacheable) {
      cacheKey = this._lineCacheKey(text)
      const cached = this._lineCacheGet(cacheKey)
      if (cached !== undefined) {
        return cached
      }
      this._stats.cacheMisses++
    }
    const out = this._highlightSegments(text, opt)
    if (cacheable) {
      this._lineCachePut(cacheKey, out)
    }
    return out
  }

  // 切分 ANSI/OSC 与纯文本（拼装见 _assemble）
  _splitSegments (text) {
    const ansiPattern = this._ansiPattern
    ansiPattern.lastIndex = 0

    const segments = []
    let lastIndex = 0
    let match

    while ((match = ansiPattern.exec(text)) !== null) {
      // Add plain text before this sequence
      if (match.index > lastIndex) {
        segments.push({ type: 'text', content: text.slice(lastIndex, match.index) })
      }
      // Add the ANSI sequence (don't highlight)
      segments.push({ type: 'ansi', content: match[0] })
      lastIndex = ansiPattern.lastIndex
    }

    // Add remaining plain text
    if (lastIndex < text.length) {
      segments.push({ type: 'text', content: text.slice(lastIndex) })
    }
    return segments
  }

  // 切分 → 扫描 → 覆盖率闸 → 拼回
  _highlightSegments (text, opt) {
    let segments
    if (opt.noEscFastPath && !NON_TEXT_RE.test(text)) {
      // 无 ESC / C1 控制符：整块就是一段纯文本，跳过切分正则
      this._stats.fastPath++
      segments = [{ type: 'text', content: text }]
    } else {
      segments = this._splitSegments(text)
    }
    // 前景色状态必须**整块按顺序**推进（含下面会提前 return 的路径：数据照样写给
    // xterm，里面的 SGR 照样生效）。只在需要恢复时才付这份成本。
    if (opt.singleReset) {
      this._walkFgState(segments)
    }

    // V2 §7.3：覆盖率闸必须按「物理行」算，不能按写入片段算。ANSI/OSC 序列在
    // 终端里不占可见列，却会把一条物理行切成多个 text segment —— 若逐段独立跑闸，
    // 一段 88% + 一段 7% 的行会被当成两行，脏段被误丢或净段被误伤（QA 实证）。
    // 做法：先把所有纯文本段按序拼成 plain（ANSI 视作零宽），记录每段在 plain 里的
    // 偏移；逐段扫描后把命中平移到 plain 坐标系统一裁决；最后按段回写 ANSI。
    // 这样既保持原有「逐段扫描 + 每段命中上限」的语义，又让闸看到完整物理行。
    let plain = ''
    const plainSegments = []
    for (const seg of segments) {
      if (seg.type === 'ansi') {
        continue
      }
      seg.plainOffset = plain.length
      plain += seg.content
      plainSegments.push(seg)
    }
    if (plain.length === 0) {
      return text
    }
    return this._assemble(text, segments, plain, plainSegments, opt)
  }

  // 扫描 + 裁决 + 回写
  _assemble (text, segments, plain, plainSegments, opt) {
    const globalHits = []
    const cap = this.maxMatchesPerSegment
    for (const seg of plainSegments) {
      // 首字符预筛：整段没有任何一个可能的起始字符 ⇒ 必无命中，跳过扫描
      if (this._firstChars && !this._mayMatch(seg.content)) {
        this._stats.prefilterSkips++
        continue
      }
      const matches = collectMatches(seg.content, this.compiledPatterns, this._scan, cap)
      if (matches.length === 0) {
        continue
      }
      // collectMatches 已经按家族 rank 裁决过去重叠（见 common/keyword-scan.js
      // selectByRank），这里只做坐标平移，不再重复排一遍——重复的「同起点取最短」
      // 会把 rank 裁决的结果按长度改回去。
      for (const m of matches) {
        globalHits.push({
          start: seg.plainOffset + m.start,
          end: seg.plainOffset + m.end,
          tier: m.tier,
          colorCode: m.colorCode,
          text: m.text,
          seg,
          localStart: m.start,
          localEnd: m.end
        })
      }
    }
    if (globalHits.length === 0) {
      return text
    }
    globalHits.sort((a, b) => a.start - b.start || a.end - b.end)
    const ordered = [globalHits[0]]
    for (let i = 1; i < globalHits.length; i++) {
      if (globalHits[i].start >= ordered[ordered.length - 1].end) {
        ordered.push(globalHits[i])
      }
    }
    // 一次裁决：按 plain 的 \n 逐行算占比，超阈值行只保留 signal 命中
    const kept = applyCoverageGate(plain, ordered, {
      enabled: this.coverageGate,
      threshold: this.coverageThreshold
    })
    if (kept.length === 0) {
      return text
    }
    this._stats.hits += kept.length
    const keptBySeg = new Map()
    for (const h of kept) {
      if (!keptBySeg.has(h.seg)) {
        keptBySeg.set(h.seg, [])
      }
      keptBySeg.get(h.seg).push(h)
    }

    let out = ''
    for (const seg of segments) {
      if (seg.type === 'ansi') {
        out += seg.content
        continue
      }
      const hits = keptBySeg.get(seg)
      if (!hits || hits.length === 0) {
        out += seg.content
        continue
      }
      // 恢复序列按「进入本段时的应用前景色」算（段内不含控制序列，状态不变）
      out += this._emitHits(
        seg.content,
        hits,
        opt,
        opt.singleReset ? this._restoreSequence(seg) : FULL_RESET
      )
    }
    return out
  }

  // Highlight a write of any size: small writes in one pass, larger ones line
  // by line so a long line can't make the whole chunk skip highlighting.
  // 切分只在「控制序列之外」的 \n 处进行（见 plainNewlineIndexes）：OSC 负载里的
  // 字面 \n 不再是切点，一条跨行 OSC 完整留给同一次 highlightKeywords 处理。
  highlightChunk = (text) => {
    // 拼接上一批暂存下来的半截转义序列（见构造函数 _escCarry 说明）
    if (this._escCarry) {
      text = this._escCarry + text
      this._escCarry = ''
    }
    if (this.compiledPatterns.length === 0) {
      return text
    }
    // 末尾若是未完结的转义序列（被 write 批次从中间切开），先摘出来暂存，
    // 让终结字节和 ESC 在同一批里处理，避免被当普通文本染色。暂存设上限：
    // 持续未终结的畸形流不能把半截序列无限攒在内存里，超限就按原文放行。
    // 注意顺序：暂存必须在「二进制字符串放行」之前，否则未终结的 C1 字符串
    // 会被整段直接放行，下一批的负载再被单独染色。
    if (text.length <= this.maxHighlightChunkLength) {
      const tail = trailingPartialEscape(text)
      if (tail && tail.length <= this.maxEscCarryLength) {
        this._escCarry = tail
        text = text.slice(0, -tail.length)
        if (!text) {
          return ''
        }
      }
    }
    // DCS/SOS/PM/APC 负载可能是图片/二进制：拼接暂存后也要复查一次
    // （write 包装只检查了单帧原文，引入符被切开时那一帧里没有）。整段原样
    // 放行，不参与染色，避免色码插进负载。
    if (this.containsDcsSequence(text)) {
      // 原样放行 = xterm 会照常解释其中的 SGR，而我们的状态 walk 没走过这段
      if (this._opt.singleReset) {
        this._markFgUnknown()
      }
      return text
    }
    if (text.length > this.maxHighlightChunkLength) {
      // 整块放行（洪泛/下载进度）：状态不再可信
      if (this._opt.singleReset) {
        this._markFgUnknown()
      }
      return text
    }
    if (text.length <= this.maxHighlightLength) {
      return this.highlightKeywords(text)
    }
    const points = plainNewlineIndexes(text)
    if (points.length === 0) {
      // 没有序列外换行：整段就是一段超长行，沿用「超长单段原样跳过」
      if (this._opt.singleReset) {
        this._markFgUnknown()
      }
      return text
    }
    const parts = []
    let start = 0
    for (const p of points) {
      parts.push(text.slice(start, p))
      start = p + 1
    }
    parts.push(text.slice(start))
    return parts.map(part => {
      if (part.length > this.maxHighlightLength) {
        // 这一段放行：它里面的 SGR 我们没跟踪，后续重放必须降级
        if (this._opt.singleReset) {
          this._markFgUnknown()
        }
        return part
      }
      return this.highlightKeywords(part)
    }).join('\n')
  }

  activate (terminal) {
    this.terminal = terminal
    // attach 时 buffer 里可能已有历史内容（重连 replay），我们看不到那些字节里的
    // SGR：前景色状态从「不可知」起步，等第一次看到明确的设置再转为已知。
    this.resetSgrState()
    // Store the original write method properly bound to terminal. Also stash it
    // on the terminal for legacy callers; the carry-aware last-resort channel is
    // __writeRaw (see below) — direct __originalWrite skips the carry merge.
    this.originalWrite = terminal.write.bind(terminal)
    terminal.__originalWrite = this.originalWrite
    const self = this
    // 末位兜底通道：attach addon 在包装层连续抛错后会走它。必须先把 _escCarry
    // 拼进本次数据再原样写出——直接调 __originalWrite 会跳过暂存合并，先前暂存
    // 的半截序列被推迟写出，与前后字节乱序。本通道不染色（兜底语义），但
    // **里面的 SGR 仍会被 xterm 解释**，所以前景色状态必须同步扫描，否则下一次
    // 命中会重放一个过期颜色。
    terminal.__writeRaw = (data, cb) => {
      if (typeof data !== 'string') {
        if (self._opt.singleReset) {
          self._markFgUnknown()
        }
        return self.originalWrite(data, cb)
      }
      let text = data
      if (self._escCarry) {
        text = self._escCarry + data
        self._escCarry = ''
      }
      if (self._opt.singleReset) {
        const fgBefore = self._fgParams
        const unknownBefore = self._fgUnknown
        try {
          self._scanSgrText(text)
          return self.originalWrite(text, cb)
        } catch (e) {
          // 写出失败：xterm 未消费任何字节，调用方会重试同一份 data，
          // 状态跟着回滚，重试时重新扫一遍即可。
          self._fgParams = fgBefore
          self._fgUnknown = unknownBefore
          throw e
        }
      }
      return self.originalWrite(text, cb)
    }
    // CRITICAL: forward the second argument (the write-completion callback).
    // The attach addon's lossless FIFO advances and ACKs only from this
    // callback; dropping it freezes the whole terminal after the first batch.
    //
    // 暂存（_escCarry）异常路径回滚：highlightChunk 会消费暂存并可能暂存新尾巴；
    // 一旦 originalWrite 抛错（xterm 未消费任何字节，attach FIFO 会重试/降级），
    // 必须把暂存恢复到调用前状态——attach 重试重发 data 时 highlightChunk 会重新
    // 拼出同样的输入，字节不丢、顺序不乱。不回滚则已消费的暂存字节永久丢失。
    terminal.write = function (data, cb) {
      if (typeof data !== 'string') {
        if (self._opt.singleReset) {
          // 非字符串写入（Uint8Array 等）由 xterm 自己解码，我们看不到其中的 SGR
          self._markFgUnknown()
        }
        return self.originalWrite(data, cb)
      }
      // displayRaw applies to every write regardless of size: raw mode shows
      // escape sequences as text, so skipping escape() for large chunks would
      // let raw ESC bytes be interpreted by xterm instead of displayed.
      if (terminal.displayRaw) {
        // 转义被 escape() 变成可见字符，xterm 不再解释其中的 SGR ⇒ 状态**不变**
        try {
          return self.originalWrite(self.escape(data), cb)
        } catch (e) {
          return self.originalWrite(data, cb)
        }
      }
      // 上游 per-session 开关：禁用时整帧原样写出（不染色、不推进暂存）。
      // 先合并可能残留的半截转义暂存，避免重新启用后与后续字节乱序；原始字节
      // 里的 SGR 会被 xterm 解释，前景色状态标记为不可知。
      if (self.isHighlightDisabled()) {
        const carryBefore = self._escCarry
        const fgBefore = self._fgParams
        const fgUnknownBefore = self._fgUnknown
        let raw = data
        if (carryBefore) {
          raw = carryBefore + data
          self._escCarry = ''
        }
        if (self._opt.singleReset) {
          self._markFgUnknown()
        }
        try {
          return self.originalWrite(raw, cb)
        } catch (e) {
          // 写出失败：attach FIFO 会重发同一份 data，暂存与状态必须回滚，
          // 否则半截转义序列会永久丢失。
          self._escCarry = carryBefore
          self._fgParams = fgBefore
          self._fgUnknown = fgUnknownBefore
          throw e
        }
      }
      const carryBefore = self._escCarry
      // 前景色状态与暂存同命运：highlightChunk 会推进它；一旦写出失败，
      // attach FIFO 会重发同一份 data，状态必须回到调用前，否则会重复推进。
      const fgBefore = self._fgParams
      const fgUnknownBefore = self._fgUnknown
      let out = data
      try {
        out = self.highlightChunk(data)
      } catch (e) {
        // 高亮层抛错：放弃本帧染色（旧行为），并回滚暂存（highlightChunk
        // 可能已消费旧暂存）；attach 重试时重新拼出完整输入。
        self._escCarry = carryBefore
        self._fgParams = fgBefore
        self._fgUnknown = fgUnknownBefore
        out = data
      }
      try {
        return self.originalWrite(out, cb)
      } catch (e) {
        self._escCarry = carryBefore
        self._fgParams = fgBefore
        self._fgUnknown = fgUnknownBefore
        throw e
      }
    }
  }

  dispose () {
    // Restore the original write method when disposing the addon
    this._escCarry = ''
    this.resetSgrState()
    if (this.terminal) {
      delete this.terminal.__writeRaw
      delete this.terminal.__originalWrite
      this.terminal.write = this.originalWrite
    }
    this.originalWrite = null
    this.terminal = null
  }
}
