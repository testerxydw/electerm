import { compileKeywords } from '../../common/keyword-compile.js'
import { activeKeywords } from '../../common/keyword-groups.js'
import { buildScan, collectMatches, applyCoverageGate } from '../../common/keyword-scan.js'
import { resolveHighlightOptions } from '../../common/keyword-limits.js'

// 单遍扫描 + 家族 rank 裁决（V3：最左起点 → rank 小者胜 → 同 rank 取更长）已抽到
// common/keyword-scan.js，终端与网格共用同一套实现；
// 行级覆盖率闸（V2 §7.3）也在那一层，两端同实现。

const ESC_CHAR = '\u001b'
const BEL_CHAR = '\u0007'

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
    // 所有限制开关与阈值统一从 common/keyword-limits.js 读（SSOT），两端不再各自硬编码。
    // 保留实例字段名：契约探针（keyword-compile.spec / highlight-equivalence.spec）会读写它们。
    const limits = resolveHighlightOptions(opts)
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
  }

  escape = str => {
    return str.replace(/\\x1B/g, '\\x1B')
      .replace(/\033/g, '\\033')
  }

  highlightKeywords = (text) => {
    // Early exit if no patterns
    if (this.compiledPatterns.length === 0) {
      return text
    }

    // Split text into segments: ANSI/OSC sequences vs plain text
    // Match OSC sequences (ESC ] ... BEL or ESC ] ... ESC \) and CSI sequences (ESC [ ... letter)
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

    const globalHits = []
    for (const seg of plainSegments) {
      const matches = collectMatches(seg.content, this.compiledPatterns, this._scan, this.maxMatchesPerSegment)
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
    const keptBySeg = new Map()
    for (const h of kept) {
      if (!keptBySeg.has(h.seg)) {
        keptBySeg.set(h.seg, [])
      }
      keptBySeg.get(h.seg).push(h)
    }

    return segments.map(seg => {
      if (seg.type === 'ansi') {
        return seg.content
      }
      const hits = keptBySeg.get(seg)
      if (!hits || hits.length === 0) {
        return seg.content
      }
      let highlighted = ''
      let pos = 0
      for (const h of hits) {
        highlighted += seg.content.slice(pos, h.localStart)
        highlighted += h.colorCode + h.text + '\u001b[0m'
        pos = h.localEnd
      }
      highlighted += seg.content.slice(pos)
      return highlighted
    }).join('')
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
      return text
    }
    if (text.length > this.maxHighlightChunkLength) {
      return text
    }
    if (text.length <= this.maxHighlightLength) {
      return this.highlightKeywords(text)
    }
    const points = plainNewlineIndexes(text)
    if (points.length === 0) {
      // 没有序列外换行：整段就是一段超长行，沿用「超长单段原样跳过」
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
      return part.length > this.maxHighlightLength
        ? part
        : this.highlightKeywords(part)
    }).join('\n')
  }

  activate (terminal) {
    this.terminal = terminal
    // Store the original write method properly bound to terminal. Also stash it
    // on the terminal for legacy callers; the carry-aware last-resort channel is
    // __writeRaw (see below) — direct __originalWrite skips the carry merge.
    this.originalWrite = terminal.write.bind(terminal)
    terminal.__originalWrite = this.originalWrite
    const self = this
    // 末位兜底通道：attach addon 在包装层连续抛错后会走它。必须先把 _escCarry
    // 拼进本次数据再原样写出——直接调 __originalWrite 会跳过暂存合并，先前暂存
    // 的半截序列被推迟写出，与前后字节乱序。本通道不染色（兜底语义）。
    terminal.__writeRaw = (data, cb) => {
      if (typeof data !== 'string') {
        return self.originalWrite(data, cb)
      }
      let text = data
      if (self._escCarry) {
        text = self._escCarry + data
        self._escCarry = ''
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
        return self.originalWrite(data, cb)
      }
      // displayRaw applies to every write regardless of size: raw mode shows
      // escape sequences as text, so skipping escape() for large chunks would
      // let raw ESC bytes be interpreted by xterm instead of displayed.
      if (terminal.displayRaw) {
        try {
          return self.originalWrite(self.escape(data), cb)
        } catch (e) {
          return self.originalWrite(data, cb)
        }
      }
      const carryBefore = self._escCarry
      let out = data
      try {
        out = self.highlightChunk(data)
      } catch (e) {
        // 高亮层抛错：放弃本帧染色（旧行为），并回滚暂存（highlightChunk
        // 可能已消费旧暂存）；attach 重试时重新拼出完整输入。
        self._escCarry = carryBefore
        out = data
      }
      try {
        return self.originalWrite(out, cb)
      } catch (e) {
        self._escCarry = carryBefore
        throw e
      }
    }
  }

  dispose () {
    // Restore the original write method when disposing the addon
    this._escCarry = ''
    if (this.terminal) {
      delete this.terminal.__writeRaw
      delete this.terminal.__originalWrite
      this.terminal.write = this.originalWrite
    }
    this.originalWrite = null
    this.terminal = null
  }
}
