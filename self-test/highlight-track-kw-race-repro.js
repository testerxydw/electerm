#!/usr/bin/env node
/**
 * 验证 terminal.jsx 的「切轨 await 窗口内关键字变化漏 update」竞态是否修复。
 * QA 独立验证，不改产品源码。
 *
 * 方法：加载真实的 highlight-track-controller.js，用逐行对齐 terminal.jsx:328-370
 * 的 componentDidUpdate 分支替身（因 .jsx 无法在 node:test 里直接 import），并在
 * switchHighlightAddon 调用前注入可配置延迟，模拟动态 import 的 await 窗口，
 * 从而把 T2（关键字 K1→K2）精确放进窗口内。
 *
 * 【回归纪律】分支替身随产品源码同步更新（旧版 highlightAddon=null 守卫 → 新版
 * highlightPending/onReady 方案），但 T3 判据**始终不变**：config.keywords 已是 K2
 * 时，最终轨必须编译 K2、不得仍停留 K1。只更新替身不代表放宽判据；若判据被放宽
 * 才是假绿，这里没有。
 *
 * 期望（正确行为）：切轨完成后新轨应编译 K2（config 的最新关键字）。
 * 若实测新轨仍编译 K1 → K2 永久丢失 → 产品 bug 复现。
 *
 * 用法：node self-test/highlight-track-kw-race-repro.js [delayMs]
 * 退出码：0 = 未复现（K2 正确生效）；1 = 复现成功（K2 丢失，产品 bug）；2 = 脚本异常。
 */
const loadController = () => import('../src/client/components/terminal/highlight-track-controller.js')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sameKw = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || [])

// 同时满足两轨最小契约的 xterm 替身。
function makeFakeTerm () {
  const written = []
  const state = { parsed: [], scroll: [], decos: [], markers: [], loaded: [] }
  const active = {
    type: 'normal',
    length: 2,
    baseY: 0,
    cursorY: 0,
    viewportY: 0,
    getLine: y => ({
      isWrapped: false,
      translateToString: () => (y === 0 ? 'K1_MARKER' : 'K2_MARKER')
    })
  }
  return {
    rows: 24,
    written,
    state,
    displayRaw: false,
    write (data, cb) {
      written.push(data)
      if (typeof cb === 'function') cb()
      return data
    },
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
      const m = { offset, line: offset, dispose () {} }
      state.markers.push(m)
      return m
    },
    registerDecoration (opts) {
      const d = { opts, dispose () {} }
      state.decos.push(d)
      return d
    },
    loadAddon (addon) {
      state.loaded.push(addon)
      addon.activate(this)
    }
  }
}

/**
 * 逐行对齐 terminal.jsx:328-370 的分支替身（含修复后的 highlightPending/onReady）。
 * delayMs 只在「进第一个 if 之后、switchHighlightAddon 真正执行之前」生效，
 * 等价于 controller 内部 `await createHighlightAddon(...)` 的等待窗口；
 * switchKeywords/config 快照在 T1 当时取，onReady 里读的 latestKw 是 T2 后的最新值。
 */
function makeComponent (term, controller, delayMs) {
  const inst = {
    term,
    highlightAddon: null,
    highlightPending: false,
    highlightSwitchTokenRef: { value: 0 },
    highlightOpts: { getThemeColor: () => ({ red: '#ff0000' }), getThemeId: () => 'qa' },
    props: { config: null },
    onClose: false,
    commit (prevProps, curProps) {
      this.props = curProps
      // ---- terminal.jsx:328-333 ----
      const prevKw = prevProps.config?.keywords || []
      const curKw = curProps.config?.keywords || []
      const prevDeco = prevProps.config?.terminalDecorationHighlight !== false
      const curDeco = curProps.config?.terminalDecorationHighlight !== false
      const trackChanged = prevDeco !== curDeco
      const pending = !!this.highlightPending
      // ---- terminal.jsx:334 ----
      if (trackChanged && this.term && (this.highlightAddon || pending)) {
        const current = this.highlightAddon
        // ---- terminal.jsx:338-341 ----
        this.highlightAddon = null
        this.highlightPending = true
        const switchKeywords = this.props.config?.keywords || []
        const capturedConfig = this.props.config
        const self = this
        return (async () => {
          if (delayMs > 0) await sleep(delayMs) // 模拟动态 import / await 窗口
          return controller.switchHighlightAddon({
            term: self.term,
            current,
            config: capturedConfig,
            keywords: switchKeywords,
            opts: self.highlightOpts,
            tokenRef: self.highlightSwitchTokenRef,
            // ---- terminal.jsx:351-363（修复点：onReady 同步段补最新 keywords）----
            onReady: (addon, token) => {
              if (token !== self.highlightSwitchTokenRef.value || self.onClose) return
              const latestKw = self.props.config?.keywords || []
              if (!sameKw(latestKw, switchKeywords)) addon.update(latestKw)
              self.highlightAddon = addon
              self.highlightPending = false
            }
          })
        })().catch(error => {
          // ---- terminal.jsx:364-367 ----
          self.highlightPending = false
          console.error(error)
        })
      } else if (!sameKw(prevKw, curKw) && this.highlightAddon && !pending) {
        // ---- terminal.jsx:368-370 ----
        return Promise.resolve(this.highlightAddon.update(curKw))
      }
      return Promise.resolve()
    }
  }
  return inst
}

const main = async () => {
  const delayMs = Number(process.argv[2] || 80)
  const controller = await loadController()
  const K1 = [{ keyword: 'K1_MARKER', color: '#ff0000', on: true }]
  const K2 = [{ keyword: 'K2_MARKER', color: '#00ff00', on: true }]
  const cfgDeco = { terminalDecorationHighlight: true, keywords: K1 }
  const cfgStreamK1 = { terminalDecorationHighlight: false, keywords: K1 }
  const cfgStreamK2 = { terminalDecorationHighlight: false, keywords: K2 }

  // 初始：deco 轨 + K1
  const term = makeFakeTerm()
  const inst = makeComponent(term, controller, delayMs)
  inst.props = { config: cfgDeco }
  inst.highlightAddon = await controller.createHighlightAddon(cfgDeco, K1, inst.highlightOpts)
  term.loadAddon(inst.highlightAddon)
  console.log('setup  : addon=' + inst.highlightAddon.constructor.name + ' keywords=K1')

  // T1：deco→stream，componentDidUpdate 进第一个 if，置 null，keywords 快照 K1
  const prev1 = inst.props
  const pending = inst.commit(prev1, { config: cfgStreamK1 })
  console.log('T1     : switch started, highlightAddon=' + inst.highlightAddon +
    ', captured keywords=K1')
  if (inst.highlightAddon !== null) {
    console.log('PRECONDITION FAILED: T1 未把 highlightAddon 置 null')
    process.exit(2)
  }

  // T2：await 窗口内关键字 K1→K2，轨道配置已不再变化 → 走 else if，但 highlightAddon 为 null
  await inst.commit({ config: cfgStreamK1 }, { config: cfgStreamK2 })
  console.log('T2     : keyword changed K1→K2 during await; config.keywords=' +
    JSON.stringify(inst.props.config.keywords.map(k => k.keyword)) +
    ', highlightAddon=' + inst.highlightAddon)

  // T3：切轨完成，新轨按 K1 构造
  await pending
  const addon = inst.highlightAddon
  const cfgKeywords = inst.props.config.keywords.map(k => k.keyword)
  const hitsKeyword = word => addon.compiledPatterns.some(p => {
    p.re.lastIndex = 0
    return p.re.test(word)
  })
  const hitK1 = hitsKeyword('K1_MARKER')
  const hitK2 = hitsKeyword('K2_MARKER')
  console.log('T3     : final addon=' + addon.constructor.name +
    ', config.keywords=' + JSON.stringify(cfgKeywords) +
    ', addon hits K1=' + hitK1 + ', K2=' + hitK2)

  const lost = !hitK2 && hitK1 && cfgKeywords[0] === 'K2_MARKER'
  if (lost) {
    console.log('RESULT : BUG REPRODUCED — 切轨 await 窗口内的关键字 K2 被永久丢弃')
    // T4 对照：切轨已结束后再改关键字 → else if 分支正常执行，证明缺口只在 null 守卫窗口
    const K3 = [{ keyword: 'K3_MARKER', color: '#0000ff', on: true }]
    await inst.commit({ config: cfgStreamK2 }, { config: { terminalDecorationHighlight: false, keywords: K3 } })
    const hitK3 = addon.compiledPatterns.some(p => {
      p.re.lastIndex = 0
      return p.re.test('K3_MARKER')
    })
    console.log('T4(ctrl): 切轨后再改关键字 K2→K3 → 新轨命中 K3=' + hitK3 +
      '（证明 update 通路本身正常，仅 await 窗口被跳过）')
    console.log('FIXHINT: 在 then 里 reconcile：addon.update(this.props.config.keywords)，' +
      '或用 pending dirty 标记后补一次 update')
    // 演示候选修复可行：对最终 addon 补一次 update(K2) 后应命中 K2
    addon.update(K2)
    const fixed = addon.compiledPatterns.some(p => p.re.test('K2_MARKER'))
    console.log('FIXCHK : candidate fix (then 里 update 最新 keywords) → K2 hit=' + fixed)
    process.exit(1)
  }
  console.log('RESULT : NOT REPRODUCED — K2 已正确生效')
  process.exit(0)
}

main().catch(e => {
  console.error('REPRO ERROR', e)
  process.exit(2)
})
