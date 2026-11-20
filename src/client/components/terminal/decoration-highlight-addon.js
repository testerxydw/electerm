/**
 * 关键字高亮「渲染期装饰」PoC addon —— 与流式 KeywordHighlighterAddon 双轨。
 *
 * 原则（WindTerm 同路）：表现层只读。本 addon 不包装 term.write，字节流只进
 * 解析器一次；写入解析完成后（onWriteParsed）对受影响的 buffer 行增量跑
 * SSOT 扫描（keyword-buffer-scan.js → keyword-scan.js），逐命中注册 xterm
 * decoration（registerDecoration + registerMarker）。行被 trim 时 marker
 * 自动失效 → 装饰自动回收；复制/回放/序列化天然不混入 SGR。
 *
 * 已知限制（PoC 范围）：
 *   - 增量扫描按「buffer 总行数差」推进，scrollback 裁剪导致的行号平移不做
 *     精确补偿（trim 行的装饰由 marker 自动回收，重扫以行号键控去重）；
 *   - resize 后 reflow 的行号变化不做补偿，靠下一次 write 的增量扫描收敛；
 *   - 命名色经 getThemeColor（默认 window.store.getThemeConfig()）取当前
 *     主题真值，取不到则跳过该命中的前景色。
 */
import { compileKeywords } from '../../common/keyword-compile.js'
import { buildScan } from '../../common/keyword-scan.js'
import { resolveHighlightOptions } from '../../common/keyword-limits.js'
import { scanLogicalLine } from '../../common/keyword-buffer-scan.js'

function defaultGetThemeColor () {
  try {
    return window.store && window.store.getThemeConfig && window.store.getThemeConfig()
  } catch (e) {
    return null
  }
}

export class DecorationHighlightAddon {
  constructor (keywords, opts = {}) {
    this.keywords = keywords
    this._opts = resolveHighlightOptions(opts)
    this.getThemeColor = opts.getThemeColor || defaultGetThemeColor
    this.terminal = null
    this._disposables = []
    // buffer 行号 → { marker, decos: [decoration] }；行 trim 时 xterm 自动
    // dispose marker，这里的条目随之失效，重扫键控去重不重复注册。
    this._decoRows = new Map()
    this._lastTotalRows = 0
    this._updatePatterns(keywords)
  }

  _updatePatterns (keywords) {
    this.compiledPatterns = compileKeywords(keywords)
    this._scan = buildScan(this.compiledPatterns)
  }

  // 兼容 terminal.jsx 热更新（this.highlightAddon.update(curKw)）。
  // 换规则后全量重扫：装饰按行号键控，先清全部再重建。
  update (keywords) {
    this.keywords = keywords
    this._updatePatterns(keywords)
    this._clearDecorations()
    this._lastTotalRows = 0
    if (this.terminal) {
      this._scanRange(0, this.terminal.buffer.active.length)
    }
  }

  // 不包装 write —— 字节流只进解析器一次。
  activate (terminal) {
    this.terminal = terminal
    this._disposables.push(terminal.onWriteParsed(() => this._scanIncremental()))
  }

  _scanIncremental () {
    const buffer = this.terminal && this.terminal.buffer && this.terminal.buffer.active
    if (!buffer) {
      return
    }
    const total = buffer.length
    // buffer 总行数回退（scrollback 裁剪/切换 buffer）：从头重扫，键控去重
    const from = this._lastTotalRows > total ? 0 : this._lastTotalRows
    this._scanRange(from, total)
    this._lastTotalRows = total
  }

  _scanRange (from, to) {
    const buffer = this.terminal && this.terminal.buffer && this.terminal.buffer.active
    if (!buffer || to <= from) {
      return
    }
    for (let row = from; row < to;) {
      const line = buffer.getLine(row)
      if (!line) {
        break
      }
      // 逻辑行：先合并后续 isWrapped 物理行，再整行扫描
      let text = line.translateToString(true)
      let end = row + 1
      while (end < to) {
        const next = buffer.getLine(end)
        if (!next || !next.isWrapped) {
          break
        }
        text += next.translateToString(true)
        end++
      }
      this._decorateRow(row, text)
      row = end
    }
  }

  _decorateRow (row, text) {
    if (!text || !this.compiledPatterns.length) {
      return
    }
    const hits = scanLogicalLine(text, this.compiledPatterns, this._scan, {
      maxHits: this._opts.maxHits,
      coverageGate: this._opts.coverageGate,
      coverageThreshold: this._opts.coverageThreshold
    })
    if (!hits.length) {
      return
    }
    // 同一逻辑行所有命中共享一个 marker（锚逻辑行首），避免多命中泄漏 marker
    const cursorRow = this.terminal.buffer.active.cursorY
    const offset = row - cursorRow
    const marker = this.terminal.registerMarker(offset)
    if (!marker) {
      return
    }
    for (const hit of hits) {
      const fg = this._resolveForeground(hit)
      const deco = this.terminal.registerDecoration({
        marker,
        x: hit.col,
        width: hit.width,
        foregroundColor: fg || undefined,
        layer: 'top'
      })
      if (!deco) {
        continue
      }
      let entry = this._decoRows.get(row)
      if (!entry) {
        entry = { marker, decos: [] }
        this._decoRows.set(row, entry)
      }
      entry.decos.push(deco)
      // fork 的 DOM renderer（BufferDecorationRenderer）只画几何（x/width/top），
      // 颜色经 onRender 把元素交给调用方涂色（addon-search 同款做法）。
      // 命中文字用规则前景色；onRender 每帧重画都会 fire，重复赋值幂等。
      if (fg && typeof deco.onRender === 'function') {
        entry.decos.push(deco.onRender(el => {
          el.style.color = fg
        }))
      }
    }
  }

  // 真彩色规则直接用 #RRGGBB；命名色查当前终端主题（与 db-highlight.jsx 同法）。
  _resolveForeground (hit) {
    const color = hit.color
    if (!color) {
      return null
    }
    if (color.startsWith('#')) {
      return color
    }
    const themeConfig = this.getThemeColor()
    return (themeConfig && themeConfig[color]) || null
  }

  _clearDecorations () {
    for (const entry of this._decoRows.values()) {
      for (const deco of entry.decos) {
        if (deco && typeof deco.dispose === 'function') {
          deco.dispose()
        }
      }
      if (entry.marker && typeof entry.marker.dispose === 'function') {
        entry.marker.dispose()
      }
    }
    this._decoRows.clear()
  }

  dispose () {
    for (const d of this._disposables) {
      if (d && typeof d.dispose === 'function') {
        d.dispose()
      }
    }
    this._disposables = []
    this._clearDecorations()
    this.terminal = null
  }
}
