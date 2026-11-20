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

    // 1) 存活行索引：marker 被 trim 自动 dispose → 连同 entry 一起回收。
    const live = new Map()
    for (const [marker, entry] of this.entries) {
      if (isDisposed(marker)) {
        this._disposeEntry(entry)
        this.entries.delete(marker)
        continue
      }
      live.set(this._entryRow(marker, entry), entry)
    }

    // 2) 只扫有界窗口（修 N1：scrollback 满时长度恒定，靠窗口覆盖新行）。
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
    for (let row = win.start; row < win.end;) {
      const { text, endRow } = readLogicalRow(lineAt, row, win.end)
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
      row = nextRow
    }

    this._evict(win)
    // 预算耗尽且有未完成的窗口行：下一帧继续；预算本身非法(<=0)时不重复排帧。
    if (hasMore && this.opts.decoFlushBudget > 0) {
      this._schedule()
    }
  }

  /**
   * 扫描窗口：视口 ± padding ∪ 光标尾部 tailRows（全部以绝对行号计）。
   * @returns {{start: number, end: number}} 闭开区间
   */
  _computeWindow (buffer) {
    const viewportY = Number.isFinite(buffer.viewportY) ? buffer.viewportY : 0
    const baseY = Number.isFinite(buffer.baseY) ? buffer.baseY : 0
    const cursorY = Number.isFinite(buffer.cursorY) ? buffer.cursorY : 0
    const rows = Number.isFinite(this.terminal.rows) ? this.terminal.rows : 0
    const cursorLine = baseY + cursorY
    const top = Math.max(0, viewportY - this.opts.decoViewPadding)
    const bottom = Math.min(
      buffer.length,
      viewportY + rows + this.opts.decoViewPadding
    )
    const tailTop = Math.max(0, cursorLine - this.opts.decoTailRows)
    return {
      start: Math.min(top, tailTop),
      end: Math.min(
        buffer.length,
        Math.max(bottom, cursorLine + 1)
      )
    }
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

  // marker.line 是 xterm 的绝对行号；老测试替身没有该字段时退回建条目的 row。
  _entryRow (marker, entry) {
    return Number.isInteger(marker.line) ? marker.line : entry.row
  }

  // 淘汰 disposed / 窗口外超过两代未见的 entry，再按 lastSeen 做 LRU 到上限。
  _evict (win) {
    const max = this.opts.decoMaxEntries
    const staleBefore = this.generation - 2
    const candidates = []
    for (const [marker, entry] of this.entries) {
      const row = this._entryRow(marker, entry)
      const outside = row < win.start || row >= win.end
      if (isDisposed(marker) || (outside && entry.lastSeen < staleBefore)) {
        this._disposeEntry(entry)
        this.entries.delete(marker)
        continue
      }
      candidates.push({ marker, entry })
    }
    if (this.entries.size <= max) {
      return
    }
    candidates.sort((a, b) => a.entry.lastSeen - b.entry.lastSeen)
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
