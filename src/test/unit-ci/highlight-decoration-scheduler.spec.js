const { describe, test, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')

// DecorationHighlightAddon v2 调度/预算单测（§9.3）。
// 与契约 spec 不同，这里盯的是「同一帧只 flush 一次 / 主题色缓存 / 三档预算 /
// dispose 退订干净」——这些只有把 rAF 与 store 换成可控替身才证伪得了。
const loadDecoAddon = () => import('../../client/components/terminal/decoration-highlight-addon.js')

// 假 rAF：每次 pump 只消费当前批次；_flush 预算耗尽时内部再排的帧留到下次 pump。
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

// 假 xterm：registerMarker 按 xterm 语义算 line，registerDecoration 记账。
function mkTerm (lines, opts = {}) {
  const cursorY = opts.cursorY || 0
  const baseY = opts.baseY || 0
  const viewportY = opts.viewportY || 0
  const state = { decos: [], parsedFns: [], scrollFns: [], markers: [] }
  const active = {
    type: 'normal',
    length: Number.isFinite(opts.length) ? opts.length : lines.length,
    baseY,
    cursorY,
    viewportY,
    getLine: y => lines[y] || null
  }
  const term = {
    rows: opts.rows || 24,
    buffer: { active },
    registerMarker: offset => {
      const marker = {
        offset,
        line: baseY + cursorY + offset,
        disposed: false,
        dispose () { this.disposed = true }
      }
      state.markers.push(marker)
      return marker
    },
    registerDecoration: decoOpts => {
      const deco = { opts: decoOpts, disposed: false, dispose () { this.disposed = true } }
      state.decos.push(deco)
      return deco
    },
    onWriteParsed: fn => {
      state.parsedFns.push(fn)
      return { dispose () { const i = state.parsedFns.indexOf(fn); if (i >= 0) state.parsedFns.splice(i, 1) } }
    },
    onScroll: fn => {
      state.scrollFns.push(fn)
      return { dispose () { const i = state.scrollFns.indexOf(fn); if (i >= 0) state.scrollFns.splice(i, 1) } }
    },
    write () {}
  }
  return { term, state, active }
}

const line = text => ({ isWrapped: false, translateToString: () => text })

// 命名色 red 走 palette；themeId 固定，测「不变时零 getThemeColor」。
const RULES = [{ name: 'err', keyword: 'ERROR', color: 'red' }]

const mkAddon = async (extras = {}) => {
  const { DecorationHighlightAddon } = await loadDecoAddon()
  let themeCalls = 0
  const opts = {
    getThemeId: () => 'dark-theme',
    getThemeColor: () => { themeCalls++; return { red: '#cd3131' } },
    ...extras
  }
  const addon = new DecorationHighlightAddon(RULES, opts)
  return { addon, themeCalls: () => themeCalls }
}

describe('DecorationHighlightAddon v2 scheduling and budgets', () => {
  let raf
  beforeEach(() => { raf = installFakeRaf() })
  afterEach(() => { raf.restore() })

  test('10 writes in one frame coalesce into exactly one _flush', async () => {
    const { addon } = await mkAddon()
    const { term, state } = mkTerm([line('ERROR at once')])
    let flushes = 0
    const realFlush = addon._flush.bind(addon)
    addon._flush = () => { flushes++; realFlush() }
    addon.activate(term)

    for (let i = 0; i < 10; i++) state.parsedFns[0]()
    assert.equal(raf.rafCalls(), 1, '10 次事件只排 1 帧')
    assert.equal(raf.pending(), 1)
    assert.equal(addon.pending, true)
    assert.equal(flushes, 0, '同步阶段没有 flush')

    raf.pump()
    assert.equal(flushes, 1, '一帧只 flush 一次')
    assert.equal(addon.generation, 1)
    assert.equal(raf.pending(), 0)
    addon.dispose()
  })

  test('100 hits with unchanged themeId call getThemeColor at most once', async () => {
    const { addon, themeCalls } = await mkAddon()
    const hotLine = 'ERROR '.repeat(100) // 100 命中，单行 cap 会截到 64，但缓存与命中数无关
    const { term, state } = mkTerm([line(hotLine)])
    addon.activate(term)

    state.parsedFns[0]()
    raf.pump()
    assert.equal(themeCalls(), 1, '首帧读一次主题调色板')
    // 内容不变，连续再 flush 两帧
    for (let i = 0; i < 2; i++) { state.parsedFns[0](); raf.pump() }
    assert.ok(themeCalls() <= 1, `themeId 未变时零重复调用（实际 ${themeCalls()}）`)
    assert.equal(addon.palette.themeId, 'dark-theme')
    addon.dispose()
  })

  test('theme switch invalidates palette (getThemeColor called again)', async () => {
    let id = 'dark-theme'
    const { addon, themeCalls } = await mkAddon({ getThemeId: () => id })
    const { term, state } = mkTerm([line('ERROR here')])
    addon.activate(term)
    state.parsedFns[0](); raf.pump()
    assert.equal(themeCalls(), 1)
    id = 'light-theme'
    state.parsedFns[0](); raf.pump()
    assert.equal(themeCalls(), 2, 'themeId 变化才重算')
    assert.equal(addon.palette.themeId, 'light-theme')
    addon.dispose()
  })

  test('per-row cap 64 limits one hot row regardless of hit count', async () => {
    const { addon } = await mkAddon()
    assert.equal(addon.opts.decoPerRowCap, 64, 'cap 来自 SSOT 常量')
    const { term, state } = mkTerm([line('ERROR '.repeat(100))])
    addon.activate(term)
    state.parsedFns[0]()
    raf.pump()
    assert.equal(state.decos.length, 64, '100 命中只注册 64 个 decoration')
    const entry = [...addon.entries.values()][0]
    assert.equal(entry.decos.length, 64, 'entry 内也只留 64 个')
    addon.dispose()
  })

  test('frame budget 256 is spread across frames, never exceeded in one', async () => {
    const { addon } = await mkAddon()
    assert.equal(addon.opts.decoFlushBudget, 256, '预算来自 SSOT 常量')
    // 10 行 × 100 命中，每行 cap 64 → 理论 640 个；单帧不得超 256
    const lines = Array.from({ length: 10 }, () => line('ERROR '.repeat(100)))
    const { term, state } = mkTerm(lines, { cursorY: 9, viewportY: 0 })
    addon.activate(term)
    state.parsedFns[0]()

    const perFrame = []
    let prev = 0
    for (let f = 0; f < 10 && raf.pending() > 0; f++) {
      raf.pump()
      perFrame.push(state.decos.length - prev)
      prev = state.decos.length
    }
    assert.ok(perFrame.length >= 2, '预算耗尽确实跨了多帧')
    assert.ok(perFrame.every(n => n <= 256), `单帧注册不超 256：${perFrame.join(',')}`)
    assert.equal(raf.pending(), 0, '多帧后收敛')
    assert.equal(state.decos.length, 640, '最终 10 行 × 64 全部补齐')
    addon.dispose()
  })

  test('global entry cap 300 evicts LRU beyond the window', async () => {
    const { addon } = await mkAddon()
    assert.equal(addon.opts.decoMaxEntries, 300, '全局上限来自 SSOT 常量')
    // 400 行各 1 命中，视口覆盖全部 400 行（rows=400）
    const lines = Array.from({ length: 400 }, (_, i) => line(`ERROR row ${i}`))
    const { term, state } = mkTerm(lines, { rows: 400, cursorY: 399, viewportY: 0 })
    addon.activate(term)
    state.parsedFns[0]()

    for (let f = 0; f < 20 && raf.pending() > 0; f++) raf.pump()
    assert.ok(addon.entries.size <= 300, `常驻 entry 不超 300（实际 ${addon.entries.size}）`)
    assert.equal(addon.entries.size, 300, 'LRU 淘汰到上限而非更少')
    assert.ok([...addon.entries.keys()].every(m => !m.disposed), '存活 entry 的 marker 均有效')
    addon.dispose()
  })

  test('dispose unsubscribes write/scroll, cancels frame and clears all', async () => {
    const { addon } = await mkAddon()
    const { term, state } = mkTerm([line('ERROR here')])
    addon.activate(term)
    assert.equal(state.parsedFns.length, 1)
    assert.equal(state.scrollFns.length, 1)

    state.parsedFns[0](); raf.pump() // 先建几条装饰
    assert.equal(state.decos.length, 1)
    state.parsedFns[0]() // 再排一帧但未 pump
    assert.equal(raf.pending(), 1)

    addon.dispose()
    assert.equal(state.parsedFns.length, 0, 'onWriteParsed 已退订')
    assert.equal(state.scrollFns.length, 0, 'onScroll 已退订')
    assert.equal(addon._disposables.length, 0, '无残留订阅/帧句柄')
    assert.equal(raf.pending(), 0, '待执行帧已取消')
    assert.equal(addon.entries.size, 0, 'entry 表清空')
    assert.equal(addon.pending, false)
    assert.equal(state.decos.every(d => d.disposed), true, '全部 decoration 已 dispose')

    const flushes = addon.generation
    raf.pump()
    assert.equal(addon.generation, flushes, 'dispose 后 pump 不再 flush')
  })

  test('onScroll subscription schedules a flush just like writes', async () => {
    const { addon } = await mkAddon()
    const { term, state } = mkTerm([line('ERROR here')])
    addon.activate(term)
    assert.equal(state.scrollFns.length, 1, 'onScroll 已订阅')
    state.scrollFns[0]()
    assert.equal(raf.rafCalls(), 1)
    assert.equal(addon.pending, true)
    raf.pump()
    assert.equal(addon.generation, 1)
    addon.dispose()
  })
})
