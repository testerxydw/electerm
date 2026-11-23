const { describe, test, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')

// 高亮轨道实时切换的契约测试：用假 term 验证两轨的 dispose/activate 可逆性，
// 以及 highlight-track-controller.js 的切轨编排（先 dispose 后 loadAddon、token 防竞态、
// 最新关键字透传、大输出流中途切换字节不丢）。
const loadController = () => import('../../client/components/terminal/highlight-track-controller.js')

const RULES = [{ keyword: 'ERROR', color: 'red' }]
const COLOR = '\u001b[31m'
// 命中后恢复应用前景色（A7 保真修复）：应用没设过前景色时是 ESC[39m
const RESTORE_FG = '\u001b[39m'
// 去掉插入的 SGR：命中色（31）与命中后的恢复序列（旧 ESC[0m / A7 的 ESC[39m）
// eslint-disable-next-line no-control-regex
const stripSgr = (s) => s.replace(/\u001b\[31m/g, '').replace(/\u001b\[(?:0|39)m/g, '')

// 可控 rAF：activate 补的第一帧和后续 onWriteParsed/onScroll 的帧都先进队列，
// pump() 才真正 flush；dispose 时 cancel 会把队列里的帧摘掉。
function installFakeRaf () {
  const queue = new Map()
  let seq = 0
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancel = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame = fn => {
    const id = ++seq
    queue.set(id, fn)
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
    restore () {
      if (prevRaf === undefined) delete globalThis.requestAnimationFrame
      else globalThis.requestAnimationFrame = prevRaf
      if (prevCancel === undefined) delete globalThis.cancelAnimationFrame
      else globalThis.cancelAnimationFrame = prevCancel
    }
  }
}

// 同时满足 stream（write / __writeRaw）与 deco（buffer / 订阅 / marker / decoration）
// 两轨的最小 xterm 替身；listeners 计数用于验证残留订阅。
function makeFakeTerm (lines = [], bufOpts = {}) {
  const written = []
  const state = { decos: [], parsed: [], scroll: [], markers: [], loaded: [] }
  const originalWrite = (data, cb) => {
    written.push(data)
    if (typeof cb === 'function') cb()
    return data
  }
  const active = {
    type: bufOpts.type || 'normal',
    length: Number.isFinite(bufOpts.length) ? bufOpts.length : lines.length,
    baseY: bufOpts.baseY || 0,
    cursorY: bufOpts.cursorY || 0,
    viewportY: bufOpts.viewportY || 0,
    getLine: y => lines[y] || null
  }
  const term = {
    rows: bufOpts.rows || 24,
    written,
    state,
    displayRaw: false,
    write: originalWrite,
    buffer: { active },
    onWriteParsed (fn) {
      state.parsed.push(fn)
      return {
        dispose () {
          const i = state.parsed.indexOf(fn)
          if (i >= 0) state.parsed.splice(i, 1)
        }
      }
    },
    onScroll (fn) {
      state.scroll.push(fn)
      return {
        dispose () {
          const i = state.scroll.indexOf(fn)
          if (i >= 0) state.scroll.splice(i, 1)
        }
      }
    },
    registerMarker (offset) {
      const marker = {
        offset,
        line: active.baseY + active.cursorY + offset,
        disposed: false,
        dispose () { this.disposed = true }
      }
      state.markers.push(marker)
      return marker
    },
    registerDecoration (opts) {
      const deco = { opts, disposed: false, dispose () { this.disposed = true } }
      state.decos.push(deco)
      return deco
    },
    // 复刻 xterm loadAddon：调 addon.activate(term)，无官方 unload。
    loadAddon (addon) {
      state.loaded.push(addon)
      addon.activate(this)
    }
  }
  return term
}

const line = text => ({ isWrapped: false, translateToString: () => text })
const opts = () => ({ getThemeColor: () => ({ red: '#ff0000' }), getThemeId: () => 'test-theme' })

describe('highlight track switch', () => {
  let raf
  beforeEach(() => { raf = installFakeRaf() })
  afterEach(() => { raf.restore() })

  test('stream: activate 包装 write，dispose 后恢复原 write 且删掉两个标记字段', async () => {
    const { createHighlightAddon } = await loadController()
    const term = makeFakeTerm()
    const addon = await createHighlightAddon({ terminalDecorationHighlight: false }, RULES, opts())
    assert.equal(addon.constructor.name, 'KeywordHighlighterAddon')
    assert.equal(typeof term.write, 'function')

    term.loadAddon(addon)
    assert.notEqual(term.write, undefined, 'activate 后 write 仍在')
    assert.equal(typeof term.__writeRaw, 'function', '包装后提供 __writeRaw 兜底通道')
    assert.equal(typeof term.__originalWrite, 'function')
    const boundWrite = addon.originalWrite
    assert.notEqual(term.write, boundWrite, 'activate 用包装函数替换了 write')
    assert.equal(term.write('ERROR'), COLOR + 'ERROR' + RESTORE_FG, '包装写入口会染色')

    addon.dispose()
    // 源码里 originalWrite = terminal.write.bind(terminal)，故恢复的是绑定后的原函数
    assert.equal(term.write, boundWrite, 'dispose 恢复 activate 时保存的原始 write')
    assert.equal('__writeRaw' in term, false, '标记字段已删')
    assert.equal('__originalWrite' in term, false)
    assert.equal(term.write('ERROR'), 'ERROR', '恢复后不再染色，也没有包装残留')
  })

  test('无键/默认 config 走 stream（默认轨），显式 true 才走 deco', async () => {
    const { createHighlightAddon, isDecorationTrack } = await loadController()
    // 决策 doc/highlight-route-decision.md：stream 默认；只有显式 true 才 deco
    assert.equal(isDecorationTrack({}), false, '旧 config 无此键 → stream')
    assert.equal(isDecorationTrack(undefined), false)
    assert.equal(isDecorationTrack({ terminalDecorationHighlight: true }), true)
    assert.equal(isDecorationTrack({ terminalDecorationHighlight: false }), false)
    const addon = await createHighlightAddon({}, RULES, opts())
    assert.equal(addon.constructor.name, 'KeywordHighlighterAddon', '无键默认构造 stream 轨')
  })

  test('deco: activate 订阅两事件且首次排一帧 flush，dispose 退订并清装饰', async () => {
    const { createHighlightAddon } = await loadController()
    const term = makeFakeTerm([line('ERROR here')])
    const addon = await createHighlightAddon({ terminalDecorationHighlight: true }, RULES, opts())
    assert.equal(addon.constructor.name, 'DecorationHighlightAddon')

    term.loadAddon(addon)
    assert.equal(term.state.parsed.length, 1, '订阅 onWriteParsed')
    assert.equal(term.state.scroll.length, 1, '订阅 onScroll')
    assert.equal(raf.pending(), 1, 'activate 立即排一帧：静止终端也能补着色')
    assert.equal(term.state.decos.length, 0, 'rAF 合帧，同步阶段尚未注册')
    raf.pump()
    assert.equal(term.state.decos.length, 1, '首帧就给已有历史行注册了装饰')

    addon.dispose()
    assert.equal(term.state.parsed.length, 0, 'onWriteParsed 已退订')
    assert.equal(term.state.scroll.length, 0, 'onScroll 已退订')
    assert.equal(addon._disposables.length, 0, '无残留订阅/帧句柄')
    assert.equal(raf.pending(), 0, '待执行帧已取消')
    assert.equal(term.state.decos.every(d => d.disposed), true, '全部 decoration 已 dispose')
  })

  test('连续切换 3 次（stream→deco→stream→deco）：无包装叠加、无残留订阅', async () => {
    const { createHighlightAddon, switchHighlightAddon } = await loadController()
    const term = makeFakeTerm([line('ERROR here')])
    const tokenRef = { value: 0 }
    const cfgDeco = { terminalDecorationHighlight: true }
    const cfgStream = { terminalDecorationHighlight: false }

    let addon = await createHighlightAddon(cfgStream, RULES, opts())
    term.loadAddon(addon)
    assert.equal(term.state.loaded.length, 1)

    const steps = [cfgDeco, cfgStream, cfgDeco]
    for (let i = 0; i < steps.length; i++) {
      const useDeco = i % 2 === 0
      const r = await switchHighlightAddon({
        term,
        current: addon,
        config: steps[i],
        keywords: RULES,
        opts: opts(),
        tokenRef
      })
      assert.equal(r.stale, false)
      assert.equal(r.switched, true)
      addon = r.addon
      assert.equal(term.state.loaded.length, i + 2, '每次只 loadAddon 一个新轨')

      if (useDeco) {
        assert.equal(term.write('ERROR'), 'ERROR', 'deco 不包装 write')
        assert.equal(term.state.parsed.length, 1, '恰好一条 onWriteParsed 订阅')
        assert.equal(term.state.scroll.length, 1, '恰好一条 onScroll 订阅')
        raf.pump()
      } else {
        assert.equal('__writeRaw' in term, true, 'stream 重新包装 write')
        assert.equal(term.state.parsed.length, 0, '切回 stream 后无残留 parsed 订阅')
        assert.equal(term.state.scroll.length, 0, '切回 stream 后无残留 scroll 订阅')
        // 包装只叠一层：一次写入只插入一组 SGR，而不是嵌套多组
        assert.equal(term.write('ERROR'), COLOR + 'ERROR' + RESTORE_FG)
      }
    }
    addon.dispose()
  })

  test('切轨后新轨拿到最新关键字（同一次 commit 关键字+轨道都变）', async () => {
    const { createHighlightAddon, switchHighlightAddon } = await loadController()
    const term = makeFakeTerm()
    const tokenRef = { value: 0 }
    let addon = await createHighlightAddon(
      { terminalDecorationHighlight: false },
      [{ keyword: 'OLDWORD', color: 'red' }],
      opts()
    )
    term.loadAddon(addon)

    const fresh = [{ keyword: 'NEWWORD', color: 'red' }]
    const r = await switchHighlightAddon({
      term,
      current: addon,
      config: { terminalDecorationHighlight: false },
      keywords: fresh,
      opts: opts(),
      tokenRef
    })
    addon = r.addon
    assert.equal(addon.compiledPatterns.length, 1)
    assert.ok(addon.compiledPatterns[0].re.test('NEWWORD'), '新轨编译的是最新关键字')
    assert.equal(addon.compiledPatterns[0].re.test('OLDWORD'), false, '旧关键字不再命中')
    addon.dispose()
  })

  test('大输出流中途切换：所有 write 入参拼回后与原字节序列逐字相等', async () => {
    const { createHighlightAddon, switchHighlightAddon } = await loadController()
    const term = makeFakeTerm()
    const tokenRef = { value: 0 }
    const before = Array.from({ length: 200 }, (_, i) => `before ${i} ERROR`).join('\n') + '\n'
    const after = Array.from({ length: 50 }, (_, i) => `after ${i} ERROR`).join('\n') + '\n'

    let addon = await createHighlightAddon({ terminalDecorationHighlight: false }, RULES, opts())
    term.loadAddon(addon)
    term.write(before)
    assert.equal(stripSgr(term.written.join('')), before, '切换前写入完整')

    const r = await switchHighlightAddon({
      term,
      current: addon,
      config: { terminalDecorationHighlight: true },
      keywords: RULES,
      opts: opts(),
      tokenRef
    })
    addon = r.addon
    raf.pump()
    term.write(after)

    const all = stripSgr(term.written.join(''))
    assert.equal(all, before + after, '切换瞬间没有丢字节 / 乱序（QA 直播探针契约前置）')
    addon.dispose()
  })

  test('token 竞态：在途切轨被后来者顶掉时，先到的结果作废且不覆盖新轨', async () => {
    const { createHighlightAddon, switchHighlightAddon } = await loadController()
    const term = makeFakeTerm()
    const tokenRef = { value: 0 }
    const addon = await createHighlightAddon({ terminalDecorationHighlight: false }, RULES, opts())
    term.loadAddon(addon)
    const loadedBefore = term.state.loaded.length

    // 先发起一次切轨，await 期间模拟「用户又点了一次」把 token 顶高
    const slow = switchHighlightAddon({
      term,
      current: addon,
      config: { terminalDecorationHighlight: true },
      keywords: RULES,
      opts: opts(),
      tokenRef
    })
    tokenRef.value++
    const r = await slow
    assert.equal(r.stale, true, '先到的请求被判过期')
    assert.equal(r.addon, null, '过期 addon 不返回给调用方')
    assert.equal(term.state.loaded.length, loadedBefore, '过期请求没有 loadAddon')
  })

  test('P1 上滚：视口与光标尾部两段独立扫描，尾部新行仍进入 entries', async () => {
    const { createHighlightAddon } = await loadController()
    // 621 行（0..620）；视口停在 20，baseY=580 / cursorY=40 → 尾部 604..620
    const lines = Array.from({ length: 621 }, () => line('plain line'))
    for (let i = 604; i <= 620; i++) {
      lines[i] = line(`TAILMARK row ${i}`)
    }
    const term = makeFakeTerm(lines, {
      baseY: 580, cursorY: 40, viewportY: 20, rows: 24
    })
    const addon = await createHighlightAddon(
      { terminalDecorationHighlight: true },
      [{ keyword: 'TAILMARK', color: 'red' }],
      opts()
    )
    term.loadAddon(addon)

    const win = addon._computeWindow(term.buffer.active)
    assert.deepEqual(win.view, [12, 52], '视口段只覆盖 viewport ± padding')
    assert.deepEqual(win.tail, [604, 621], '尾部段只覆盖 cursorLine ± tailRows')
    assert.ok(win.view[1] < win.tail[0], '两段不相交（旧实现会合并成大区间）')
    assert.equal(win.segments.length, 2, '真分离时保持两段')
    assert.deepEqual(win.segments[0], win.tail, '尾部段优先扫描')
    assert.deepEqual(win.segments[1], win.view, '视口段在后')

    raf.pump()
    // 每个被扫到的行都会留下签名缓存 entry；真正着色的是 decos 非空的那些。
    const decoratedRows = [...addon.entries.values()]
      .filter(e => e.decos.length > 0)
      .map(e => e.row)
      .sort((a, b) => a - b)
    assert.ok(decoratedRows.length > 0)
    assert.ok(decoratedRows.every(r => r >= 604), '着色只落在尾部新行，未被视口老行占满配额')
    assert.ok(decoratedRows.includes(604) && decoratedRows.includes(620), '尾部首尾行都被扫到')
    assert.ok(term.state.decos.length > 0, '尾部行 registerDecoration 被调用')
    addon.dispose()
  })

  test('P1 常态 tail ⊆ view：合并为单段，重叠行只扫一遍', async () => {
    const { createHighlightAddon } = await loadController()
    const term = makeFakeTerm([line('ERROR once')])
    // 统计 readLogicalRow 经由 lineAt 触发的 buffer.getLine 次数
    let lineReads = 0
    const origGetLine = term.buffer.active.getLine
    term.buffer.active.getLine = (y) => {
      lineReads++
      return origGetLine(y)
    }
    const addon = await createHighlightAddon(
      { terminalDecorationHighlight: true },
      RULES,
      opts()
    )
    term.loadAddon(addon)
    const win = addon._computeWindow(term.buffer.active)
    assert.deepEqual(win.view, [0, 1])
    assert.deepEqual(win.tail, [0, 1])
    assert.equal(win.segments.length, 1, 'tail ⊆ view 时合并成单段')
    assert.deepEqual(win.segments[0], [0, 1])

    raf.pump()
    assert.equal(lineReads, 1, '同一行只读一次（不双扫重叠区）')
    assert.equal(term.state.decos.length, 1, '只注册一组装饰')
    addon.dispose()
  })

  test('P1 LRU：尾部本帧新行不被同帧视口老行挤掉', async () => {
    const { createHighlightAddon } = await loadController()
    const lines = Array.from({ length: 621 }, () => line('plain line'))
    lines[20] = line('VIEWKEY old row')
    lines[610] = line('TAILMARK fresh row')
    const term = makeFakeTerm(lines, {
      baseY: 580, cursorY: 40, viewportY: 20, rows: 24
    })
    const rules = [
      { keyword: 'VIEWKEY', color: 'red' },
      { keyword: 'TAILMARK', color: 'red' }
    ]
    // 强制 LRU 压力：只留 1 条，视口老行与尾部新行同帧 lastSeen 相同
    const addon = await createHighlightAddon(
      { terminalDecorationHighlight: true },
      rules,
      { ...opts(), decoMaxEntries: 1 }
    )
    term.loadAddon(addon)
    raf.pump()

    const rows = [...addon.entries.values()].map(e => e.row)
    assert.equal(rows.length, 1)
    // 无保底时按插入顺序淘汰会留下视口最后一行（51）；有保底则必留尾部行。
    assert.ok(rows[0] >= 604, 'LRU 保底留下的是尾部行，视口老行先被淘汰')
    addon.dispose()
  })

  test('P2 onReady 与 loadAddon 同一同步 tick，过期请求不落轨', async () => {
    const { createHighlightAddon, switchHighlightAddon } = await loadController()
    const term = makeFakeTerm()
    const tokenRef = { value: 0 }
    let readyCalls = []
    const addon = await createHighlightAddon({ terminalDecorationHighlight: false }, RULES, opts())
    term.loadAddon(addon)

    const r1 = await switchHighlightAddon({
      term,
      current: addon,
      config: { terminalDecorationHighlight: true },
      keywords: RULES,
      opts: opts(),
      tokenRef,
      onReady: (a, t) => readyCalls.push([a, t])
    })
    assert.equal(readyCalls.length, 1)
    assert.equal(readyCalls[0][0], r1.addon, '同步回调拿到的就是落轨实例')
    assert.equal(readyCalls[0][1], 1, 'token 随回调传出')
    assert.equal(term.state.loaded[term.state.loaded.length - 1], r1.addon)

    // 第二次切轨：await 期间 token 被顶高 → 不 loadAddon、不 onReady
    readyCalls = []
    const loadedBefore = term.state.loaded.length
    const slow = switchHighlightAddon({
      term,
      current: r1.addon,
      config: { terminalDecorationHighlight: false },
      keywords: RULES,
      opts: opts(),
      tokenRef,
      onReady: (a, t) => readyCalls.push([a, t])
    })
    tokenRef.value++
    const r2 = await slow
    assert.equal(r2.stale, true)
    assert.equal(readyCalls.length, 0, '过期请求不触发 onReady')
    assert.equal(term.state.loaded.length, loadedBefore, '过期请求不 loadAddon')
  })

  test('P2 切轨 await 期间关键字变更：onReady 用最新值补 update', async () => {
    const { createHighlightAddon, switchHighlightAddon } = await loadController()
    const term = makeFakeTerm()
    const tokenRef = { value: 0 }
    const addon = await createHighlightAddon({ terminalDecorationHighlight: false }, RULES, opts())
    term.loadAddon(addon)

    const switchKw = RULES
    let latestKw = RULES
    let patched = null
    const pending = switchHighlightAddon({
      term,
      current: addon,
      config: { terminalDecorationHighlight: true },
      keywords: switchKw,
      opts: opts(),
      tokenRef,
      onReady: (next) => {
        // 模拟 componentDidUpdate：await 期间 props.config.keywords 已改成 K2
        if (latestKw !== switchKw) {
          next.update(latestKw)
          patched = latestKw
        }
      }
    })
    // 同步段结束、await 尚未恢复时修改最新值
    const K2 = [{ keyword: 'LATESTWORD', color: 'red' }]
    latestKw = K2
    const r = await pending
    assert.equal(patched, K2, 'onReady 读到 await 期间的最新关键字')
    assert.equal(r.addon.compiledPatterns.length, 1)
    assert.ok(r.addon.compiledPatterns[0].re.test('LATESTWORD'), '最终轨以 K2 收敛')
  })
})

// 文案标注 ↔ 实际默认值一致性：设置面板的「（默认）」必须标在真正默认的那条轨上。
// 依据：default-setting.js 的 terminalDecorationHighlight: false（stream 默认），
// 曾出现过「stream 默认却把（默认）标在 decoration」的漂移，故锁死。
describe('高亮渲染模式文案标注与默认值一致', () => {
  const fs = require('node:fs')
  const path = require('node:path')
  const ROOT = path.join(__dirname, '../../..')
  const extra = require(path.join(ROOT, 'src/app/common/locales-extra.js'))
  // 客户端 ESM 不可直接 require（constants.js 顶层读 window），按源码字符串锁默认值
  const defaultSetting = fs.readFileSync(
    path.join(ROOT, 'src/client/common/default-setting.js'), 'utf8'
  )

  test('实际默认轨是 stream（terminalDecorationHighlight: false）', () => {
    assert.match(defaultSetting, /terminalDecorationHighlight:\s*false\b/)
  })

  for (const [lang, words] of Object.entries({ en: extra.en, zh_cn: extra.zh_cn })) {
    test(`${lang} 的（默认）标注只出现在 stream 选项`, () => {
      const mark = lang === 'en' ? /\(default\)/i : /（默认）/
      assert.match(words.renderModeStreaming, mark)
      assert.doesNotMatch(words.renderModeDecoration, mark)
    })
  }
})
