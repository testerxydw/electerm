const { describe, test, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')

// DecorationHighlightAddon v2 —— **scrollback 写满后**的索引自洽性回归。
//
// 背景（QA 压测 S4）：满 10000 行缓冲再追加 2000 行时，deco 轨 DOM Task 远高于
// 未满缓冲与 stream 基线；当时怀疑 _flush 用 marker.line（被当成「绝对行号」）
// 当 live 的 key 去查 buffer.getLine 的「相对行号」，导致每帧整窗重建 marker +
// decoration。真实 xterm 语义（本轮逐行核对 + headless 实测）是：
//
//   BufferApiView.baseY   = buffer.ybase          （写满后饱和在 scrollback）
//   BufferApiView.length  = buffer.lines.length   （= ybase + rows）
//   BufferApiView.getLine = buffer.lines.get(y)   （CircularList 环槽，0..length-1）
//   addMarker(y)          = ybase + y + offset    （CoreBrowserTerminal.registerMarker）
//   trim 一行             → ybase 与所有 marker.line 同步 -1
//
// 所以 marker.line 的取值域与 getLine(row) **本来相同**，两者都随 trim 一起左移。
// 本文件用「严格复刻上述五条语义」的替身把这一点钉死：
//   1) baseY ≈ 10000 时，内容不变的第二帧**不得**新增 marker / decoration；
//   2) baseY > 0 时 _evict 不得把仍在窗口内的 entry 判成窗口外（数量稳定）；
//   3) baseY === 0 的既有行为不回归；
//   4) marker 被 trim 回收（disposed 或 line < 0）时 entry 一并回收，不泄漏；
// 若有人给 _entryRow 加上 `- baseY`，第 1、2 组会立刻变红（每帧 40 行整窗重建）。
const loadDecoAddon = () => import('../../client/components/terminal/decoration-highlight-addon.js')

// 假 rAF：pump 一次只消费当前批次（预算耗尽时 addon 内部再排的帧留到下次）。
function installFakeRaf () {
  const queue = new Map()
  let seq = 0
  let rafCalls = 0
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancel = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame = fn => {
    const id = ++seq
    queue.set(id, fn)
    rafCalls++
    return id
  }
  globalThis.cancelAnimationFrame = id => { queue.delete(id) }
  return {
    pump () {
      const batch = Array.from(queue.values())
      queue.clear()
      for (const fn of batch) fn()
      return batch.length
    },
    pending: () => queue.size,
    rafCalls: () => rafCalls,
    restore () {
      if (prevRaf === undefined) delete globalThis.requestAnimationFrame
      else globalThis.requestAnimationFrame = prevRaf
      if (prevCancel === undefined) delete globalThis.cancelAnimationFrame
      else globalThis.cancelAnimationFrame = prevCancel
    }
  }
}

const mkLine = (text, isWrapped = false) => ({
  isWrapped,
  translateToString: () => text
})

/**
 * 满缓冲替身：buffer 的三个行号语义与真实 xterm 完全一致（见文件头注释）。
 *
 * @param {object} opts rows / scrollback / lines（初始内容）/ cursorY 覆盖
 * @returns {{term: object, state: object, buffer: object, append: Function,
 *   header: Function, trimmedMarkers: Function}}
 */
function mkXtermLikeTerm (opts = {}) {
  const rows = opts.rows || 24
  const scrollback = Number.isFinite(opts.scrollback) ? opts.scrollback : 10000
  const state = {
    lines: (opts.lines || []).slice(),
    markers: [],
    decos: [],
    parsedFns: [],
    scrollFns: [],
    trims: 0
  }
  const maxLength = rows + scrollback

  const buffer = {
    type: opts.type || 'normal',
    get length () { return state.lines.length },
    // 写满后饱和在 scrollback（不是「历史总行数」）。
    get baseY () { return Math.max(0, state.lines.length - rows) },
    get cursorY () {
      return Number.isFinite(opts.cursorY)
        ? opts.cursorY
        : Math.max(0, Math.min(rows, state.lines.length) - 1)
    },
    // 贴底视口：viewportY === baseY，与 xterm 贴底时一致。
    get viewportY () { return this.baseY },
    getLine (row) {
      if (!Number.isInteger(row) || row < 0 || row >= state.lines.length) {
        return null
      }
      return state.lines[row]
    }
  }

  // trim 一行：与 xterm Buffer.addMarker 的 onTrim 监听同一套动作。
  const trimOne = () => {
    state.trims++
    for (const marker of state.markers) {
      if (marker.isDisposed) {
        continue
      }
      marker.line -= 1
      if (marker.line < 0) {
        marker.dispose()
      }
    }
  }

  const term = {
    rows,
    buffer: { active: buffer },
    registerMarker: offset => {
      // xterm: addMarker(this.buffer.ybase + this.buffer.y + cursorYOffset)
      const marker = {
        offset,
        line: buffer.baseY + buffer.cursorY + offset,
        isDisposed: false,
        dispose () {
          this.isDisposed = true
          this.line = -1
        }
      }
      state.markers.push(marker)
      return marker
    },
    registerDecoration: decoOpts => {
      const deco = {
        opts: decoOpts,
        disposed: false,
        dispose () { this.disposed = true }
      }
      state.decos.push(deco)
      return deco
    },
    onWriteParsed: fn => {
      state.parsedFns.push(fn)
      return {
        dispose () {
          const i = state.parsedFns.indexOf(fn)
          if (i >= 0) state.parsedFns.splice(i, 1)
        }
      }
    },
    onScroll: fn => {
      state.scrollFns.push(fn)
      return {
        dispose () {
          const i = state.scrollFns.indexOf(fn)
          if (i >= 0) state.scrollFns.splice(i, 1)
        }
      }
    },
    write () {}
  }

  // 追加 n 行（环缓冲写满后按行 trim，marker.line 同步左移）。
  const append = texts => {
    for (const text of texts) {
      state.lines.push(mkLine(text))
      if (state.lines.length > maxLength) {
        state.lines.shift()
        trimOne()
      }
    }
  }

  const header = () => ({
    length: buffer.length,
    baseY: buffer.baseY,
    cursorY: buffer.cursorY,
    viewportY: buffer.viewportY
  })

  return { term, state, buffer, append, header, trimmedMarkers: () => state.markers.filter(m => m.isDisposed) }
}

// 与既有 spec 同源的 3 条规则（QA 压测用的也是 3 条，装饰密度 ≈1.7/行）。
const RULES = [
  { name: 'err', keyword: 'ERROR', color: 'red' },
  { name: 'ip', keyword: '10\\.1\\.2\\.3', color: '#00ff00' },
  { name: 'warn', keyword: 'WARN', color: '#ffcc00' }
]

const mkAddon = async (extras = {}) => {
  const { DecorationHighlightAddon } = await loadDecoAddon()
  const addon = new DecorationHighlightAddon(RULES, {
    getThemeId: () => 'dark-theme',
    getThemeColor: () => ({ red: '#cd3131' }),
    ...extras
  })
  return addon
}

// 「满 10000 行」：scrollback 10000 + rows 24 → length 10024、baseY 10000。
function fullBufferLines (opts = {}) {
  const rows = opts.rows || 24
  const scrollback = Number.isFinite(opts.scrollback) ? opts.scrollback : 10000
  const total = rows + scrollback
  const lines = []
  for (let i = 0; i < total; i++) {
    // 关键行放在尾部窗口与视口里（每行 3 条命中），其余为普通行
    lines.push(mkLine(i >= total - 12 ? `WARN ERROR tail ${i} 10.1.2.3` : `filler ${i}`))
  }
  return lines
}

const countLive = state => state.decos.filter(d => !d.disposed).length
const countMarkers = state => state.markers.length

describe('DecorationHighlightAddon v2: full-scrollback row indexing', () => {
  let raf
  beforeEach(() => { raf = installFakeRaf() })
  afterEach(() => { raf.restore() })

  test('baseY > 0: unchanged content registers zero new marker/decoration on re-flush', async () => {
    const addon = await mkAddon()
    const { term, state, header } = mkXtermLikeTerm({ lines: fullBufferLines() })
    const buf = header()
    assert.equal(buf.baseY, 10000, '替身确实处于满缓冲状态')
    assert.equal(buf.length, 10024, 'length = baseY + rows')

    addon.activate(term)
    state.parsedFns[0]()
    raf.pump()
    const firstMarkers = countMarkers(state)
    const firstDecos = state.decos.length
    const firstEntries = addon.entries.size
    // 窗口 [baseY-padding, baseY+rows+padding) 与 length 取交 → 32 行；每行一条 entry
    // （无命中行也建 marker，签名去重靠它），末 12 行各 3 条命中。
    const windowRows = Math.min(buf.length, buf.baseY + term.rows + addon.opts.decoViewPadding) -
      Math.max(0, buf.baseY - addon.opts.decoViewPadding)
    assert.equal(windowRows, 32)
    assert.equal(firstMarkers, windowRows, '单帧只为扫描窗口建 marker')
    assert.equal(firstDecos, 12 * 3, '只有 12 条关键字行注册 decoration（每行 3 条）')
    assert.equal(firstEntries, windowRows)

    // 内容不变，再连刷三帧：绝对不得新增（本 bug 的直接回归断言）。
    for (let f = 0; f < 3; f++) {
      state.parsedFns[0]()
      raf.pump()
    }
    assert.equal(countMarkers(state), firstMarkers, 'baseY=10000 时不得每帧重建 marker')
    assert.equal(state.decos.length, firstDecos, 'baseY=10000 时不得每帧重建 decoration')
    assert.equal(addon.entries.size, firstEntries, 'entry 数量稳定')
    assert.ok(
      [...addon.entries.keys()].every(m => m.line >= 0 && m.line < buf.length),
      'entry 的 marker.line 必须落在 0..length-1（与 getLine 的 row 同域）'
    )
    addon.dispose()
  })

  test('baseY > 0: _evict keeps in-window entries instead of reading them as outside', async () => {
    const addon = await mkAddon()
    const { term, state } = mkXtermLikeTerm({ lines: fullBufferLines() })
    addon.activate(term)
    state.parsedFns[0]()
    raf.pump()

    const snapshot = [...addon.entries.keys()]
    const decosBefore = countLive(state)
    assert.ok(snapshot.length > 0)
    for (let f = 0; f < 6; f++) {
      state.parsedFns[0]()
      raf.pump()
    }
    assert.equal(addon.entries.size, snapshot.length, '窗口内 entry 不得被误判窗口外而清除')
    assert.deepEqual([...addon.entries.keys()], snapshot, 'marker 对象逐个复用，无替换')
    assert.ok(snapshot.every(m => !m.isDisposed), '仍存活')
    assert.equal(countLive(state), decosBefore, 'decoration 跟着复用，不重建')
    addon.dispose()
  })

  test('baseY === 0: dedup behaviour is unchanged (no regression on the short-buffer path)', async () => {
    const addon = await mkAddon()
    const lines = Array.from({ length: 20 }, (_, i) => mkLine(i === 19 ? 'ERROR short 10.1.2.3' : `s${i}`))
    const { term, state, header } = mkXtermLikeTerm({ lines, rows: 24 })
    assert.equal(header().baseY, 0, '20 行 < rows，未写满 scrollback')
    addon.activate(term)
    state.parsedFns[0]()
    raf.pump()
    const markers = countMarkers(state)
    const decos = state.decos.length
    assert.equal(markers, 20, 'short-buffer 下窗口覆盖全部 20 行')
    assert.equal(decos, 2, '只有末行命中（ERROR + IP 两条）')
    for (let f = 0; f < 3; f++) {
      state.parsedFns[0]()
      raf.pump()
    }
    assert.equal(countMarkers(state), markers, 'baseY=0 下的去重语义保持不变')
    assert.equal(state.decos.length, decos)
    addon.dispose()
  })

  test('trimmed markers are recycled with their entries and never leak', async () => {
    const addon = await mkAddon()
    const { term, state, append } = mkXtermLikeTerm({ lines: fullBufferLines() })
    addon.activate(term)
    state.parsedFns[0]()
    raf.pump()
    const firstMarkers = countMarkers(state)

    // 满缓冲下追加 2000 行（每次 100 行 → 一帧），行会连续 trim。
    const sizes = []
    for (let chunk = 0; chunk < 20; chunk++) {
      const texts = Array.from({ length: 100 }, (_, i) => `ERROR append ${chunk}-${i} WARN`)
      append(texts)
      state.parsedFns[0]()
      raf.pump()
      sizes.push(addon.entries.size)
    }
    assert.ok(state.trims >= 2000, `确实触发了 trim（${state.trims} 次）`)
    assert.ok(firstMarkers > 0)
    // 1) 任何时刻 entries 里都不允许留下已 dispose 的 marker
    assert.ok([...addon.entries.keys()].every(m => !m.isDisposed), '已 dispose 的 marker 全部摘除')
    // 2) 常驻 entry 数量必须与「追加了多少行」无关（只与扫描窗口相关，上界 300 是 SSOT 兜底）
    const max = Math.max(...sizes)
    assert.ok(max <= 300, `常驻 entry 不被追加行数拖大（峰值 ${max}）`)
    assert.ok(
      sizes[sizes.length - 1] <= max && sizes.every(n => n !== 0),
      `entry 数量收敛不归零、不单调增长：${sizes.join(',')}`
    )
    // 3) 存活 decoration 数量同样有界（每 entry 3 条）
    assert.ok(countLive(state) <= max * 3, '存活 decoration 有界')
    addon.dispose()
    assert.equal(countLive(state), 0, 'dispose 后装饰清零')
  })

  test('marker whose line went negative is recycled immediately (no negative live key)', async () => {
    const addon = await mkAddon()
    const { term, state } = mkXtermLikeTerm({ lines: fullBufferLines() })
    addon.activate(term)
    state.parsedFns[0]()
    raf.pump()

    const victim = [...addon.entries.keys()][0]
    assert.ok(victim, '有可回收的 entry')
    const victimDecos = addon.entries.get(victim).decos
    // 复现「line 已被 trim 成负数但 dispose 尚未被观察到」的时序。
    victim.line = -1
    state.parsedFns[0]()
    raf.pump()

    assert.equal(addon.entries.has(victim), false, 'line < 0 的 entry 立即回收')
    assert.ok(victimDecos.every(d => d.disposed), '其 decoration 一并 dispose')
    assert.ok([...addon.entries.keys()].every(m => m.line >= 0), 'entry 表里不留无效行号')
    addon.dispose()
  })

  test('marker count stays proportional to the scan window, not to buffer size', async () => {
    const addon = await mkAddon()
    const { term, state } = mkXtermLikeTerm({ lines: fullBufferLines() })
    addon.activate(term)
    state.parsedFns[0]()
    raf.pump()
    const markers = countMarkers(state)
    // 窗口 = 视口±padding（24 + 2*8 = 40 行）∪ 尾部 16 行，取并集后仍 <= 40 行。
    const windowRows = term.rows + addon.opts.decoViewPadding * 2
    assert.ok(
      markers <= windowRows,
      `单帧注册的 marker 数（${markers}）不超过扫描窗口行数（${windowRows}）`
    )
    addon.dispose()
  })
})
