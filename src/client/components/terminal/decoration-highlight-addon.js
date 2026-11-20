/**
 * 关键字高亮「渲染期装饰」addon v2 —— 与流式 KeywordHighlighterAddon 双轨。
 *
 * 重设计（doc/highlight-decoration-redesign.md）修的四类问题：
 *   1. 卡：onWriteParsed / onScroll 只置脏标记，rAF 16ms 合帧；视口+尾部窗口扫描；
 *      单行/单帧/全局三档预算 + LRU 淘汰；主题色按 themeId 缓存（零 deepCopy）；
 *   2. scrollback 写满后停扫：不再用 buffer.length 差值判新行，每次都扫「视口 ± padding
 *      ∪ 光标尾部 tailRows」，环缓冲长度恒定也能覆盖新行；
 *   3. 上滚错位：registerMarker 偏移基准改为 buffer.baseY + buffer.cursorY；
 *   4. 染色差：唯一染色通道是 registerDecoration({foregroundColor:'#RRGGBB'})，它经
 *      DecorationService → DOM/WebGL row renderer 写到真实文字；fork 的 BufferDecoration
 *      Renderer 交出的空 div 上设 style.color 无效，故彻底删除 onRender 订阅。
 *
 * 表现层只读：不包装 term.write，字节流只进解析器一次；命中裁决继续复用
 * keyword-scan.js 的 SSOT，复制/回放天然不混入 SGR。
 */
import { compileKeywords, normalizeHexColor } from '../../common/keyword-compile.js'
import { buildScan } from '../../common/keyword-scan.js'
import { resolveHighlightOptions } from '../../common/keyword-limits.js'
import {
  scanLogicalLine,
  readLogicalRow,
  logicalRowSignature
} from '../../common/keyword-buffer-scan.js'

function defaultGetThemeColor () {
  try {
    return window.store && window.store.getThemeConfig && window.store.getThemeConfig()
  } catch (e) {
    return null
  }
}

// 直接读字段，不走 store.config getter（后者每次 deepCopy 整个 config）。
function defaultGetThemeId () {
  try {
    const store = typeof window !== 'undefined' ? window.store : null
    return (store && store._config && store._config.theme) || ''
  } catch (e) {
    return ''
  }
}

// 无 window / 无 rAF 的环境（node 单测）用 setTimeout(16) 兜底。
function requestFrame (fn) {
  if (typeof globalThis.requestAnimationFrame === 'function') {
    const id = globalThis.requestAnimationFrame(fn)
    return {
      id,
      cancel: () => {
        if (typeof globalThis.cancelAnimationFrame === 'function') {
          globalThis.cancelAnimationFrame(id)
        }
      }
    }
  }
  const id = setTimeout(fn, 16)
  return { id, cancel: () => clearTimeout(id) }
}

function isDisposed (marker) {
  return !marker || marker.isDisposed === true || marker.disposed === true
}

export class DecorationHighlightAddon {
  /**
   * @param {Array} keywords 关键字规则（与流式轨同源的 config.keywords）
   * @param {object} opts resolveHighlightOptions 的解析结果或覆盖项；可选：
   *   getThemeColor(), getThemeId() 测试注入点（默认读 window.store）
   */
  constructor (keywords, opts = {}) {
    this.keywords = keywords
    this.opts = resolveHighlightOptions(opts)
    this.getThemeColor = opts.getThemeColor || defaultGetThemeColor
    this._getThemeId = opts.getThemeId || defaultGetThemeId
    this.terminal = null
    this._disposables = []
    // marker → { marker, row, signature, decos, lastSeen }；marker 随 trim 被 xterm
    // dispose，本表顺手回收，避免旧装饰覆盖新装饰。
    this.entries = new Map()
    this.pending = false
    this.rafId = null
    this.generation = 0
    this.bufferType = null
    this.palette = null
    this.disposed = false
    this._updatePatterns(keywords)
  }

  _updatePatterns (keywords) {
    this.compiledPatterns = compileKeywords(keywords)
    this._scan = buildScan(this.compiledPatterns)
  }

  // terminal.jsx:327 热更新依赖：全清 → 重编译 → 下一帧全量重建（签名缓存已清空）。
  update (keywords) {
    this.keywords = keywords
    this._updatePatterns(keywords)
    this._clearDecorations()
    this._schedule()
  }

  // 不包装 write —— 字节流只进解析器一次。
  activate (terminal) {
    if (this.disposed) {
      return
    }
    this.terminal = terminal
    if (typeof terminal.onWriteParsed === 'function') {
      this._disposables.push(terminal.onWriteParsed(() => this._schedule()))
    }
    if (typeof terminal.onScroll === 'function') {
      this._disposables.push(terminal.onScroll(() => this._schedule()))
    }
    // 实时切轨时终端往往已经静止（历史行在切轨前就写完了）：onWriteParsed /
    // onScroll 不会再触发，若不主动排一帧，切到 deco 后当前视口会一直没颜色。
    // _schedule 在 constructor 完成后才被调用（opts/compiledPatterns/_scan 已就绪），
    // 且 dispose 后由 guarded callback + disposed 标志双重挡住，不会复活已卸载实例。
    this._schedule()
  }

  // 同帧 N 次事件只 flush 一次；帧句柄也进 _disposables，dispose 无条件清。
  _schedule () {
    if (this.pending || this.disposed) {
      return
    }
    this.pending = true
    const entry = {
      cancel: null,
      dispose: () => {
        if (typeof entry.cancel === 'function') {
          entry.cancel()
          entry.cancel = null
        }
        const i = this._disposables.indexOf(entry)
        if (i >= 0) {
          this._disposables.splice(i, 1)
        }
      }
    }
    // 先入表再请求帧：即便测试替身同步触发回调，也能正确摘掉自己。
    this._disposables.push(entry)
    const handle = requestFrame(() => {
      entry.dispose()
      if (this.disposed) {
        return
      }
      this.pending = false
      this._flush()
    })
    entry.cancel = handle.cancel
    this.rafId = handle.id
  }

  _flush () {
    const terminal = this.terminal
    const buffer = terminal && terminal.buffer && terminal.buffer.active
    if (!buffer) {
      return
    }
    // alt-screen / normal buffer 切换：旧行的 marker 已失效，整体重建。
    if (buffer.type !== this.bufferType) {
      this._clearDecorations()
      this.bufferType = buffer.type
    }
    this.generation++
    this.palette = this._ensurePalette()

    // 1) 存活行索引：marker 被 trim 自动 dispose（或 line 已被 trim 成负数）→ 连同
    //    entry 一起回收，绝不用 -1 之类的无效行号当 live 的 key。
    const live = new Map()
    for (const [marker, entry] of this.entries) {
      const row = isDisposed(marker) ? null : this._entryRow(marker, entry)
      if (row === null) {
        this._disposeEntry(entry)
        this.entries.delete(marker)
        continue
      }
      live.set(row, entry)
    }

    // 2) 只扫两段有界区间（修 N1：scrollback 满时长度恒定，靠窗口覆盖新行）。
    const win = this._computeWindow(buffer)
    const lineAt = (r) => {
      const line = buffer.getLine(r)
      if (!line) {
        return null
      }
      return {
        text: line.translateToString(true),
        isWrapped: !!line.isWrapped
      }
    }
    let budget = this.opts.decoFlushBudget
    let hasMore = false
    // segments 已由 _computeWindow 去重：常态 tail ⊆ view 时合并成一段单趟升序扫；
    // 只有上滚导致两段真分离时才 [tail, view] 两段扫、尾部优先。
    // 段间共享单帧预算（总工作量仍有 256 上界）。
    for (const [start, end] of win.segments) {
      for (let row = start; row < end;) {
        const { text, endRow } = readLogicalRow(lineAt, row, end)
        const nextRow = endRow > row ? endRow : row + 1
        const existing = live.get(row)

        // 同签名：完全复用，零 registerDecoration（去重关键）。
        const signature = logicalRowSignature(text)
        if (existing && existing.signature === signature && existing.signature !== '') {
          existing.lastSeen = this.generation
          existing.row = row
          row = nextRow
          continue
        }
        // 内容变了：marker 仍可复用（锚点没变），只回收旧 decoration。
        const marker = existing ? existing.marker : null

        // 空行 / 超长行 / 无规则：不装饰（超长闸沿用 SSOT maxLength）。
        if (!text || text.length > this.opts.maxLength || !this.compiledPatterns.length) {
          if (existing) {
            this._disposeEntry(existing)
            this.entries.delete(existing.marker)
            live.delete(row)
          }
          row = nextRow
          continue
        }
        // 帧预算耗尽：本帧跳过，末尾再排一帧续做，不做无限扫描。
        if (budget <= 0) {
          hasMore = true
          row = nextRow
          continue
        }

        const anchor = marker || this._makeMarker(buffer, row)
        if (!anchor) {
          row = nextRow
          continue
        }
        if (existing) {
          this._disposeDecos(existing)
          live.delete(row)
        }
        const canSpend = () => budget > 0
        const spend = () => { budget-- }
        this._decorateRow(anchor, row, text, signature, canSpend, spend)
        // 回填 live：两段重叠时（未上滚的常态）视口段复用尾部段刚建的 entry，
        // 不重复注册——与合并成一段的旧行为等价。
        live.set(row, this.entries.get(anchor))
        row = nextRow
      }
    }

    this._evict(win)
    // 预算耗尽且有未完成的窗口行：下一帧继续；预算本身非法(<=0)时不重复排帧。
    if (hasMore && this.opts.decoFlushBudget > 0) {
      this._schedule()
    }
  }

  /**
   * 扫描窗口：视口 ± padding ∪ 光标尾部 tailRows，两段**独立**的闭开区间
   * （全部是缓冲区相对行号：viewportY / baseY + cursorY 与 buffer.length 同一坐标域，
   * 也是 buffer.getLine(row) 与 marker.line 的坐标域，见 _entryRow 的说明）。
   *
   * 上滚时 baseY>0、viewportY 远离 cursorLine，两段可能完全不相交。旧实现用
   * min(top,tailTop) / max(bottom,cursorLine+1) 把它们合并成单一大区间：
   * _flush 从 start 顺序扫，低行号先占满 decoMaxEntries=300 配额，尾部新行
   * 永远轮不到（QA X08b），且每帧白扫中间几百行、LRU 反复 churn（CPU 暴涨）。
   * 两段语义始终保留（供 evict），但扫描段按相交与否去重，不引入新常量。
   *
   * segments 是真正要扫的区间：两段相交/相邻时合并成单段（每帧只做一趟升序扫描），
   * 只有真分离（上滚）才保留 [tail, view] 两段、尾部优先。常态下 tail 往往 ⊆ view，
   * 若照扫两段则重叠行会被 readLogicalRow / translateToString 白扫一遍，且按
   * 「高行号→低行号→高行号」的顺序注册 marker 会让 xterm 的 marker 链表反复重排
   * ——C06 实测单这一项就让 Task 从 ~800ms 涨到 ~1600ms。
   * view/tail 仍各自保留语义区间，供 _evict 判断「窗口外」与尾部保底。
   *
   * @returns {{view: [number, number], tail: [number, number], segments: Array<[number, number]>}}
   *   各区间为 [start, end)
   */
  _computeWindow (buffer) {
    const viewportY = Number.isFinite(buffer.viewportY) ? buffer.viewportY : 0
    const baseY = Number.isFinite(buffer.baseY) ? buffer.baseY : 0
    const cursorY = Number.isFinite(buffer.cursorY) ? buffer.cursorY : 0
    const rows = Number.isFinite(this.terminal.rows) ? this.terminal.rows : 0
    const cursorLine = baseY + cursorY
    const length = Number.isFinite(buffer.length) ? buffer.length : 0
    const view = [
      Math.max(0, viewportY - this.opts.decoViewPadding),
      Math.min(length, viewportY + rows + this.opts.decoViewPadding)
    ]
    const tail = [
      Math.max(0, cursorLine - this.opts.decoTailRows),
      Math.min(length, cursorLine + 1)
    ]
    const parts = []
    if (tail[1] > tail[0]) {
      parts.push(tail)
    }
    if (view[1] > view[0]) {
      parts.push(view)
    }
    let segments = parts
    if (parts.length === 2) {
      const lo = parts[0][0] <= parts[1][0] ? parts[0] : parts[1]
      const hi = parts[0][0] <= parts[1][0] ? parts[1] : parts[0]
      segments = lo[1] >= hi[0]
        ? [[lo[0], Math.max(lo[1], hi[1])]]
        : [tail, view]
    }
    return { view, tail, segments }
  }

  // 修 N2：xterm 的 marker.line = baseY + y + offset。
  _makeMarker (buffer, row) {
    if (typeof this.terminal.registerMarker !== 'function') {
      return null
    }
    const baseY = Number.isFinite(buffer.baseY) ? buffer.baseY : 0
    const cursorY = Number.isFinite(buffer.cursorY) ? buffer.cursorY : 0
    const offset = row - (baseY + cursorY)
    try {
      return this.terminal.registerMarker(offset) || null
    } catch (e) {
      return null
    }
  }

  /**
   * 扫描一条逻辑行并注册装饰；只走 foregroundColor，零 onRender 订阅。
   * 单行 64 个上限是纯渲染预算，不改 scanLogicalLine 的 SSOT 命中裁决。
   * 若因帧预算提前退出，签名留空，下一帧重扫该行补齐（不会误判为已复用）。
   */
  _decorateRow (marker, row, text, signature, canSpend, spend) {
    const hits = scanLogicalLine(text, this.compiledPatterns, this._scan, {
      maxHits: this.opts.maxHits,
      coverageGate: this.opts.coverageGate,
      coverageThreshold: this.opts.coverageThreshold
    })
    const cap = this.opts.decoPerRowCap
    const wanted = Math.min(hits.length, cap)
    const decos = []
    let attempted = 0
    for (const hit of hits) {
      if (attempted >= cap || !canSpend()) {
        break
      }
      attempted++
      const fg = this._resolveForeground(hit)
      let deco = null
      try {
        deco = this.terminal.registerDecoration({
          marker,
          x: hit.col,
          width: hit.width,
          foregroundColor: fg,
          layer: 'top'
        })
      } catch (e) {
        deco = null
      }
      if (!deco) {
        continue
      }
      decos.push(deco)
      spend()
    }
    this.entries.set(marker, {
      marker,
      row,
      // 注册失败也算尝试完成，避免坏规则导致每帧重试；预算中断才留空。
      signature: attempted === wanted ? signature : '',
      decos,
      lastSeen: this.generation
    })
  }

  // 主题 id 未变时零 getThemeColor() 调用（消灭每命中 deepCopy）。
  _ensurePalette () {
    const themeId = this._themeId()
    if (this.palette && this.palette.themeId === themeId) {
      return this.palette
    }
    let byName = null
    try {
      byName = this.getThemeColor() || null
    } catch (e) {
      byName = null
    }
    this.palette = { themeId, byName }
    return this.palette
  }

  _themeId () {
    try {
      return this._getThemeId() || ''
    } catch (e) {
      return ''
    }
  }

  // 真彩色经 normalizeHexColor 统一 #RRGGBB；命名色查缓存的主题调色板。
  _resolveForeground (hit) {
    const color = hit && hit.color
    if (!color || typeof color !== 'string') {
      return undefined
    }
    if (color.startsWith('#')) {
      return normalizeHexColor(color)
    }
    const byName = this.palette && this.palette.byName
    return byName ? byName[color] : undefined
  }

  /**
   * 存活 entry 的行号 —— **缓冲区相对行号**，与 `buffer.getLine(row)` 的 row 同域。
   *
   * xterm 的 marker.line = `buffer.ybase + buffer.y + offset`，而 `buffer.baseY` 就是
   * ybase、`buffer.length` = ybase + rows（写满 scrollback 后 ybase 饱和在 scrollback，
   * length = scrollback + rows）。行被 trim 时 ybase 与所有 marker.line **同步 -1**，
   * 所以 marker.line 的取值区间恒为 0..length-1，与 getLine 的相对行号天然同域。
   *
   * ⚠️ 因此**绝不能**在这里减 baseY：减出来的是 0..rows 级的 key，去查 10000 级的 row
   * 必然永不命中 —— 每帧会把窗口内全部行当成新行重建 marker + decoration（这正是
   * 「满缓冲后 DOM Task 217→1008ms」那一类 churn 的成因，见
   * highlight-decoration-scrollback.spec.js 的回归断言）。
   *
   * @param {object} marker xterm marker（真实实现带 line 字段）
   * @param {object} entry 本表记录的 entry（老测试替身没有 line 时退回 entry.row）
   * @returns {number|null} null = 该 marker 已不可用（已 dispose，或 line 被 trim 成
   *   负数代表它在缓冲区里已没有对应行），调用方应连同 entry 一起回收，
   *   绝不用负数当 live 的 key。
   */
  _entryRow (marker, entry) {
    if (Number.isInteger(marker.line)) {
      return marker.line >= 0 ? marker.line : null
    }
    const row = entry && entry.row
    return Number.isInteger(row) && row >= 0 ? row : null
  }

  // 淘汰 disposed / 两段窗口并集之外超过两代未见的 entry，再按 lastSeen 做 LRU。
  // 保底：本帧刚刷新的尾部行排到最后淘汰，绝不被视口老行挤掉。
  _evict (win) {
    const max = this.opts.decoMaxEntries
    const staleBefore = this.generation - 2
    const inWindow = (row) =>
      (row >= win.view[0] && row < win.view[1]) ||
      (row >= win.tail[0] && row < win.tail[1])
    const tailFresh = (entry, row) =>
      entry.lastSeen === this.generation &&
      row >= win.tail[0] && row < win.tail[1]
    const candidates = []
    for (const [marker, entry] of this.entries) {
      const row = isDisposed(marker) ? null : this._entryRow(marker, entry)
      if (row === null) {
        this._disposeEntry(entry)
        this.entries.delete(marker)
        continue
      }
      const outside = !inWindow(row)
      if (outside && entry.lastSeen < staleBefore) {
        this._disposeEntry(entry)
        this.entries.delete(marker)
        continue
      }
      candidates.push({ marker, entry, protectedTail: tailFresh(entry, row) })
    }
    if (this.entries.size <= max) {
      return
    }
    // 非保底项先淘汰；同组内仍按 lastSeen 升序（旧的先走）。
    candidates.sort((a, b) => {
      if (a.protectedTail !== b.protectedTail) {
        return a.protectedTail ? 1 : -1
      }
      return a.entry.lastSeen - b.entry.lastSeen
    })
    for (const { marker, entry } of candidates) {
      if (this.entries.size <= max) {
        break
      }
      this._disposeEntry(entry)
      this.entries.delete(marker)
    }
  }

  _disposeDecos (entry) {
    for (const deco of entry.decos || []) {
      if (deco && typeof deco.dispose === 'function') {
        deco.dispose()
      }
    }
    entry.decos = []
  }

  _disposeEntry (entry) {
    this._disposeDecos(entry)
    const marker = entry.marker
    if (marker && typeof marker.dispose === 'function' && !isDisposed(marker)) {
      marker.dispose()
    }
  }

  _clearDecorations () {
    for (const entry of this.entries.values()) {
      this._disposeEntry(entry)
    }
    this.entries.clear()
  }

  dispose () {
    if (this.disposed) {
      return
    }
    this.disposed = true
    this.pending = false
    for (const d of this._disposables.slice()) {
      if (d && typeof d.dispose === 'function') {
        d.dispose()
      }
    }
    this._disposables = []
    this.rafId = null
    this._clearDecorations()
    this.palette = null
    this.terminal = null
  }
}
