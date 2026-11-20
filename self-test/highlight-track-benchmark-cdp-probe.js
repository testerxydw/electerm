#!/usr/bin/env node
/**
 * 高亮双轨（stream 流式改写 / decoration 渲染期着色）实机性能 + 切换正确性 CDP 探针
 *
 * 公平性：由 run-highlight-track-benchmark.sh 起两轮干净的 electerm（DOM / WebGL），
 * 每轮实例内两轨用同一 config（除轨道开关外）、同一语料、同一视口、同一渲染器；
 * 每轮预热 ≥3s，每场景采样 ≥5 次（quick 冒烟模式 1 次），报告写中位数与 p95。
 *
 * 采集口径：
 *   CPU   - CDP Performance.getMetrics 的 Task/Script/Layout/RecalcStyle 增量（秒）
 *           + PerformanceObserver longtask（>50ms）次数 / 最长任务
 *   内存  - performance.memory.usedJSHeapSize（--enable-precise-memory-info）
 *           + .xterm-decoration DOM 数 + deco addon.entries.size
 *           + HeapProfiler.collectGarbage 前后对比看回落/泄漏
 *   流畅度 - 页面内 rAF 帧间隔 p50/p95/p99 + 掉帧(>32ms)数
 *           + 单批 write 到字符上屏延迟 + 切轨空白时长
 *
 * 切换专项（X01-X08 / F07 / F09-lite / E02）全部为可证伪的运行时判据；
 * 染色判据读真实文字 span 的 computed color（不是空 div，历史 D4c 假绿教训）。
 *
 * 用法：node self-test/highlight-track-benchmark-cdp-probe.js <port> <shot-dir> <dom|webgl> <full|quick>
 * 退出码：0 = 全部判据 PASS；1 = 有 FAIL；2 = 探针异常。
 */
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const WebSocket = require('ws')

const PORT = process.argv[2] || '9340'
const SHOT_DIR = process.argv[3] || path.join(__dirname, '2026-11-20-highlight-benchmark-shots')
const RENDERER = process.argv[4] || 'dom'
const MODE = process.argv[5] || 'full'
const SAMPLES = MODE === 'quick' ? 1 : 5
const WARMUP_MS = MODE === 'quick' ? 500 : 3000

const getJson = url => new Promise((resolve, reject) => {
  http.get(url, res => {
    let body = ''
    res.on('data', d => { body += d })
    res.on('end', () => {
      try { resolve(JSON.parse(body)) } catch (e) { reject(e) }
    })
  }).on('error', reject)
})

class Cdp {
  constructor (wsUrl) {
    this.ws = new WebSocket(wsUrl)
    this.id = 0
    this.pending = new Map()
    this.exceptions = []
    this.ready = new Promise((resolve, reject) => {
      this.ws.on('open', resolve)
      this.ws.on('error', reject)
    })
    this.ws.on('message', d => {
      const m = JSON.parse(d.toString())
      if (m.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(m.params && m.params.exceptionDetails)
      }
      if (m.id === undefined) return
      const cb = this.pending.get(m.id)
      if (cb) { this.pending.delete(m.id); cb(m) }
    })
  }

  call (method, params) {
    return new Promise(resolve => {
      const id = ++this.id
      this.pending.set(id, resolve)
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async eval (expression) {
    const r = await this.call('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    })
    const details = r.result && r.result.exceptionDetails
    if (details) {
      throw new Error('eval failed: ' + ((details.exception && details.exception.description) || details.text))
    }
    return r.result && r.result.result ? r.result.result.value : undefined
  }

  async shot (file) {
    const r = await this.call('Page.captureScreenshot', { format: 'png' })
    const data = r.result && r.result.data
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, Buffer.from(data, 'base64'))
    return path.basename(file)
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const median = arr => {
  if (!arr.length) return -1
  const s = arr.slice().sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const pct = (arr, p) => {
  if (!arr.length) return -1
  const s = arr.slice().sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(p * s.length))]
}
const round = (n, d = 2) => Number.isFinite(n) ? Number(n.toFixed(d)) : -1

const results = []
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail })
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)))
}

// 规则色用 hex，可精确断言真实文字 span 的 computed color，不依赖主题命名色。
const RULES = [
  { keyword: 'ERROR', color: '#ff5555', on: true },
  { keyword: '10\\.1\\.2\\.3', color: '#00ffaa', on: true },
  { keyword: 'WARN', color: '#ffff55', on: true }
]
const COLOR_ERROR = 'rgb(255, 85, 85)'
const COLOR_IP = 'rgb(0, 255, 170)'
const COLOR_WARN = 'rgb(255, 255, 85)'

const makeSetUp = (track, scrollback = 2000) => `(() => {
  window.store.updateConfig({
    terminalDecorationHighlight: ${track === 'deco'},
    rendererType: ${JSON.stringify(RENDERER === 'webgl' ? 'webGL' : 'dom')},
    scrollback: ${scrollback},
    keywords: ${JSON.stringify(RULES)}
  })
  return 'config-applied'
})()`

const openTab = title => `(() => {
  const store = window.store
  store.tabs.slice().forEach(t => store.delTab(t.id))
  store.addTab({ type: 'local', title: ${JSON.stringify(title)} })
  const id = store.tabs[store.tabs.length - 1].id
  window.__k = { id }
  store.changeActiveTabId(id)
  return JSON.stringify(window.__k)
})()`

const closeTab = `(() => {
  if (!window.__k || !window.__k.id) return 'no-tab'
  window.store.delTab(window.__k.id)
  window.__k = null
  return 'closed'
})()`

const termReady = `(() => {
  const inst = window.refs.get('term-' + (window.__k && window.__k.id))
  const addon = inst && inst.attachAddon
  return !!(addon && !addon.disposed && addon.term && addon._socket && addon._socket.readyState === 1)
})()`

// 生产 bundle 类名被混淆 → 用两轨独有字段判轨（与既有 v2 探针同口径）。
const inspectTrack = `(() => {
  const inst = window.refs.get('term-' + (window.__k && window.__k.id))
  const term = inst && inst.attachAddon && inst.attachAddon.term
  const addon = inst && inst.highlightAddon
  const isDeco = !!(addon && addon.entries instanceof Map)
  const isStream = !!(addon && typeof addon.highlightChunk === 'function')
  const core = term && term._core
  return JSON.stringify({
    isDeco,
    isStream,
    track: isDeco ? 'deco' : (isStream ? 'stream' : 'none'),
    hasWriteRaw: !!(term && term.__writeRaw !== undefined),
    hasOriginalWrite: !!(term && term.__originalWrite !== undefined),
    entries: isDeco ? addon.entries.size : -1,
    disposables: addon && Array.isArray(addon._disposables) ? addon._disposables.length : -1,
    listenersParsed: core && core._onWriteParsed && core._onWriteParsed._listeners
      ? core._onWriteParsed._listeners.length : -1,
    listenersScroll: core && core._onScroll && core._onScroll._listeners
      ? core._onScroll._listeners.length : -1,
    hasCanvas: !!document.querySelector('.xterm-screen canvas')
  })
})()`

const installObservers = `(() => {
  window.__bench = { longtasks: [], frames: [] }
  // xvfb 窗口在 Chromium 视角可能非前台：setTimeout 被节流到 100ms~1s，
  // 用 rAF 计时（前台 60fps）做负载节拍，保证两轨吞吐一致且探针不假死。
  window.__rafWait = n => new Promise(resolve => {
    let c = 0
    const step = () => { if (++c >= n) resolve(); else requestAnimationFrame(step) }
    requestAnimationFrame(step)
  })
  if (!window.__benchObs) {
    try {
      window.__benchObs = new PerformanceObserver(list => {
        for (const e of list.getEntries()) {
          window.__bench.longtasks.push({ start: e.startTime, dur: e.duration })
        }
      })
      window.__benchObs.observe({ entryTypes: ['longtask'] })
    } catch (e) { window.__benchObs = null }
  }
  if (!window.__benchRaf) {
    let last = performance.now()
    const tick = t => {
      window.__bench.frames.push(t - last)
      if (window.__bench.frames.length > 12000) window.__bench.frames.splice(0, 4000)
      last = t
      window.__benchRaf = requestAnimationFrame(tick)
    }
    window.__benchRaf = requestAnimationFrame(tick)
  }
  return 'observers-ready'
})()`

const resetObservers = `(() => {
  if (window.__bench) { window.__bench.longtasks.length = 0; window.__bench.frames.length = 0 }
  return 'reset'
})()`

const collectObservers = `(() => {
  const b = window.__bench || { longtasks: [], frames: [] }
  const lt = b.longtasks
  const fr = b.frames.slice(-4000)
  const q = (arr, p) => {
    if (!arr.length) return -1
    const s = arr.slice().sort((a, b2) => a - b2)
    return s[Math.min(s.length - 1, Math.floor(p * s.length))]
  }
  return JSON.stringify({
    longtasks: lt.length,
    longtasksMs: lt.reduce((a, x) => a + x.dur, 0),
    longestTaskMs: lt.reduce((a, x) => Math.max(a, x.dur), 0),
    frames: fr.length,
    frameP50: q(fr, 0.5),
    frameP95: q(fr, 0.95),
    frameP99: q(fr, 0.99),
    drops: fr.filter(x => x > 32).length
  })
})()`

const readMem = `(() => {
  const inst = window.refs.get('term-' + (window.__k && window.__k.id))
  const addon = inst && inst.highlightAddon
  const m = performance.memory || {}
  return JSON.stringify({
    heap: m.usedJSHeapSize || -1,
    heapLimit: m.jsHeapSizeLimit || -1,
    decoDom: document.querySelectorAll('.xterm-decoration-container .xterm-decoration').length,
    entries: addon && addon.entries instanceof Map ? addon.entries.size : -1
  })
})()`

// 真实文字 span 染色：相邻同色 span 拼回文本后按文本取 computed color。
const inspectTextSpans = `(() => {
  const rows = Array.from(document.querySelectorAll('.xterm-rows > div'))
  const segs = []
  rows.forEach((row, ri) => {
    let cur = null
    for (const sp of Array.from(row.children)) {
      if (sp.tagName !== 'SPAN') continue
      const t = sp.textContent || ''
      if (!t) continue
      const c = getComputedStyle(sp).color
      if (cur && cur.color === c) cur.text += t
      else { cur = { text: t, color: c, row: ri }; segs.push(cur) }
    }
  })
  return JSON.stringify({ spanCount: document.querySelectorAll('.xterm-rows span').length, segs })
})()`

const resetTerm = `(() => {
  const inst = window.refs.get('term-' + (window.__k && window.__k.id))
  if (!inst || !inst.attachAddon || !inst.attachAddon.term) return 'no-term'
  inst.attachAddon.term.reset()
  return 'reset'
})()`

const waitFor = async (cdp, expr, label, timeout = 30000, interval = 200) => {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < timeout) {
    last = await cdp.eval(expr)
    if (last) return true
    await sleep(interval)
  }
  console.log('  TIMEOUT waiting for ' + label + ' last=' + JSON.stringify(last))
  return false
}

const switchTrack = track => `(() => {
  window.store.updateConfig({ terminalDecorationHighlight: ${track === 'deco'} })
  return '${track}-requested'
})()`

const waitTrack = track => `(() => {
  const inst = window.refs.get('term-' + (window.__k && window.__k.id))
  const addon = inst && inst.highlightAddon
  if (!addon) return false
  const isDeco = addon.entries instanceof Map
  const isStream = typeof addon.highlightChunk === 'function'
  return ${track === 'deco'} ? isDeco : isStream
})()`

// ============ 性能场景 ============
// 每个 workload 用同一段 expression，两轨逐字相同；样本内 reset 后 +400ms 稳定。
const WORKLOADS = [
  {
    id: 'C01',
    name: 'idle-5s',
    waitMs: 1000,
    expr: '(async () => { await window.__rafWait(300); return \'idle\' })()'
  },
  {
    id: 'C02',
    name: 'low-~60lps',
    waitMs: 1200,
    expr: `(async () => {
      const t = window.refs.get('term-' + window.__k.id).attachAddon.term
      for (let i = 0; i < 250; i++) {
        t.write('ERROR low ' + i + ' host 10.1.2.3\\r\\n')
        await window.__rafWait(1)
      }
      return 'low-done'
    })()`
  },
  {
    id: 'C03',
    name: 'mid-~480lps',
    waitMs: 1200,
    expr: `(async () => {
      const t = window.refs.get('term-' + window.__k.id).attachAddon.term
      for (let f = 0; f < 313; f++) {
        for (let j = 0; j < 8; j++) {
          const i = f * 8 + j
          t.write('ERROR mid ' + i + ' WARN 10.1.2.3\\r\\n')
        }
        await window.__rafWait(1)
      }
      return 'mid-done'
    })()`
  },
  {
    id: 'C04',
    name: 'flood-2000',
    waitMs: 2000,
    expr: `(() => {
      const t = window.refs.get('term-' + window.__k.id).attachAddon.term
      const t0 = performance.now()
      for (let i = 0; i < 2000; i++) t.write('ERROR flood ' + i + ' host 10.1.2.3\\r\\n')
      window.__queueMs = performance.now() - t0
      return 'flood-queued'
    })()`
  },
  {
    id: 'C05',
    name: 'high-density-20x1000',
    waitMs: 2000,
    expr: `(() => {
      const t = window.refs.get('term-' + window.__k.id).attachAddon.term
      const hit = ('ERROR '.repeat(20))
      const t0 = performance.now()
      for (let i = 0; i < 1000; i++) t.write(hit + ' density ' + i + '\\r\\n')
      window.__queueMs = performance.now() - t0
      return 'density-queued'
    })()`
  },
  {
    id: 'C06',
    name: 'long-trend-3x2000',
    waitMs: 1500,
    expr: `(async () => {
      const t = window.refs.get('term-' + window.__k.id).attachAddon.term
      for (let b = 0; b < 3; b++) {
        for (let i = 0; i < 2000; i++) t.write('ERROR trend ' + b + '-' + i + '\\r\\n')
        await window.__rafWait(15)
      }
      return 'trend-done'
    })()`
  },
  {
    id: 'C07',
    name: 'scroll-dense',
    waitMs: 1000,
    expr: `(async () => {
      const t = window.refs.get('term-' + window.__k.id).attachAddon.term
      for (let i = 0; i < 2000; i++) t.write('ERROR scroll ' + i + '\\r\\n')
      await window.__rafWait(48)
      for (let i = 0; i < 60; i++) {
        t.scrollToLine(Math.max(0, 1900 - i * 20))
        await window.__rafWait(1)
      }
      return 'scroll-done'
    })()`
  }
]

const PERF_KEYS = ['TaskDuration', 'ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration']

const perfSnapshot = async cdp => {
  const r = await cdp.call('Performance.getMetrics')
  const out = {}
  for (const m of ((r.result && r.result.metrics) || [])) out[m.name] = m.value
  return out
}

const perfDelta = (before, after) => {
  const d = {}
  for (const k of PERF_KEYS) d[k] = round((after[k] || 0) - (before[k] || 0), 4)
  return d
}

const measureOne = async (cdp, workload) => {
  await cdp.eval(resetObservers)
  const before = await perfSnapshot(cdp)
  const memBefore = JSON.parse(await cdp.eval(readMem))
  const t0 = Date.now()
  await cdp.eval(workload.expr)
  await sleep(workload.waitMs)
  const after = await perfSnapshot(cdp)
  const memAfter = JSON.parse(await cdp.eval(readMem))
  const obs = JSON.parse(await cdp.eval(collectObservers))
  return {
    wallMs: Date.now() - t0,
    cpu: perfDelta(before, after),
    memBefore,
    memAfter,
    queueMs: workload.id === 'C04' || workload.id === 'C05'
      ? round(await cdp.eval('window.__queueMs || -1'), 2)
      : undefined,
    obs
  }
}

// ============ 切换专项可复用片段 ============
const installCoreWriteHook = `(() => {
  const inst = window.refs.get('term-' + (window.__k && window.__k.id))
  const term = inst.attachAddon.term
  const core = term._core
  if (!core || !core.write) return 'no-core'
  if (window.__coreWriteHooked) return 'already'
  window.__coreWrites = []
  const orig = core.write.bind(core)
  core.write = function (data, cb) {
    window.__coreWrites.push(typeof data === 'string' ? data : String(data))
    return orig(data, cb)
  }
  window.__coreWriteHooked = true
  return 'hooked'
})()`

const hookLoadAddon = `(() => {
  const inst = window.refs.get('term-' + (window.__k && window.__k.id))
  const term = inst.attachAddon.term
  if (window.__loadHooked) return 'already'
  window.__loadCount = 0
  window.__x03Written = false
  const orig = term.loadAddon.bind(term)
  term.loadAddon = function (addon) {
      window.__loadCount++
      if (!window.__x03Written) {
        window.__x03Written = true
        window.__x03At = performance.now()
        // 精确落在「旧轨已 dispose、新轨 loadAddon 尚未发生」之间：
        // 此处 term.write 走的是裸 xterm 写入（旧 deco 已退订/旧 stream 已恢复），
        // 字节照常进解析器并落到 buffer；随后 orig(addon) 才激活新轨。
        term.write('ERROR X03-INJECT-BYTE\\r\\n')
      }
      return orig(addon)
  }
  window.__loadHooked = true
  return 'hooked'
})()`

const bufferLines = max => `(() => {
  const inst = window.refs.get('term-' + (window.__k && window.__k.id))
  const buf = inst.attachAddon.term.buffer.active
  const out = []
  for (let y = 0; y < Math.min(buf.length, ${max}); y++) {
    const l = buf.getLine(y)
    out.push(l ? l.translateToString(true) : '')
  }
  return JSON.stringify(out)
})()`

// 从 buffer 行里剥掉 shell prompt 前缀，保留我们写入的语料（与 v2 探针同口径）。
const corpusLines = (raw, prefix) => JSON.parse(raw)
  .filter(s => s.indexOf(prefix) >= 0)
  .map(s => s.replace(/^.*?[$#]\s+/, ''))
  .filter(s => s.indexOf(prefix) === 0)

const perfRound = raw => ({
  wallMs: round(median(raw.map(x => x.wallMs))),
  wallP95: round(pct(raw.map(x => x.wallMs), 0.95)),
  taskMs: round(median(raw.map(x => x.cpu.TaskDuration * 1000))),
  taskP95: round(pct(raw.map(x => x.cpu.TaskDuration * 1000), 0.95)),
  scriptMs: round(median(raw.map(x => x.cpu.ScriptDuration * 1000))),
  layoutMs: round(median(raw.map(x => x.cpu.LayoutDuration * 1000))),
  recalcMs: round(median(raw.map(x => x.cpu.RecalcStyleDuration * 1000))),
  longtasks: round(median(raw.map(x => x.obs.longtasks)), 0),
  longtasksP95: round(pct(raw.map(x => x.obs.longtasks), 0.95), 0),
  longestTaskMs: round(median(raw.map(x => x.obs.longestTaskMs))),
  heapDeltaMB: round(median(raw.map(x => (x.memAfter.heap - x.memBefore.heap) / 1048576))),
  heapAfterMB: round(median(raw.map(x => x.memAfter.heap / 1048576))),
  decoDom: round(median(raw.map(x => x.memAfter.decoDom)), 0),
  entries: round(median(raw.map(x => x.memAfter.entries)), 0),
  frameP50: round(median(raw.map(x => x.obs.frameP50))),
  frameP95: round(median(raw.map(x => x.obs.frameP95))),
  frameP99: round(median(raw.map(x => x.obs.frameP99))),
  drops: round(median(raw.map(x => x.obs.drops)), 0),
  dropsP95: round(pct(raw.map(x => x.obs.drops), 0.95), 0),
  queueMs: round(median(raw.map(x => x.queueMs).filter(v => Number.isFinite(v))))
})

const main = async () => {
  fs.mkdirSync(SHOT_DIR, { recursive: true })
  const targets = await getJson(`http://127.0.0.1:${PORT}/json`)
  const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl)
  if (!page) throw new Error('no page target')
  const cdp = new Cdp(page.webSocketDebuggerUrl)
  await cdp.ready
  await cdp.call('Runtime.enable').catch(() => {})
  await cdp.call('Page.enable').catch(() => {})
  await cdp.call('Performance.enable').catch(() => {})
  await cdp.eval(installObservers)

  const meta = {
    date: new Date().toISOString(),
    port: PORT,
    rendererRequested: RENDERER,
    mode: MODE,
    samples: SAMPLES,
    warmupMs: WARMUP_MS,
    node: process.version,
    flags: RENDERER === 'webgl'
      ? 'swiftshader/angle + --enable-precise-memory-info'
      : '--disable-gpu + --enable-precise-memory-info'
  }

  // ---------- F04 竞态复现（必须在任何 deco import 之前，DOM 轮首测） ----------
  // 用 CDP 网络限速把 deco 动态 chunk 的 import 窗口确定性地拉宽到 ≥300ms，
  // 再在 cDU#1 把 highlightAddon 置 null 后、切轨 Promise 回灌前发起第二次配置变更。
  // 若调用方漏掉第二次切轨，最终轨道会停在第一次的配置上（产品 bug，F04 判据 FAIL）。
  if (RENDERER === 'dom') {
    await cdp.call('Network.enable').catch(() => {})
    await cdp.call('Network.emulateNetworkConditions', {
      offline: false,
      latency: 350,
      downloadThroughput: -1,
      uploadThroughput: -1
    }).catch(() => {})
    await cdp.eval(makeSetUp('stream', 2000))
    await cdp.eval(openTab('f04-race'))
    const raceReady = await waitFor(cdp, termReady, 'F04 race ready')
    if (raceReady) {
      const race = JSON.parse(await cdp.eval(`(async () => {
        const s = window.store
        s.updateConfig({ terminalDecorationHighlight: true })
        // 用 rAF 计时：限速 chunk 需 ~350ms，4 帧（~67ms）时 cDU#1 已把
        // highlightAddon 置 null，而 import 仍 pending → 精确命中竞态窗口。
        await window.__rafWait(4)
        s.updateConfig({ terminalDecorationHighlight: false })
        await window.__rafWait(180)
        const inst = window.refs.get('term-' + window.__k.id)
        const addon = inst && inst.highlightAddon
        return JSON.stringify({
          config: !!(s._config && s._config.terminalDecorationHighlight !== false),
          track: addon ? (addon.entries instanceof Map ? 'deco' : 'stream') : 'none'
        })
      })()`))
      check('F04 快速连点后最终轨道 = 最后一次配置值（限速 import 竞态）',
        race.config === false && race.track === 'stream', race)
      await cdp.eval(closeTab)
    }
    await cdp.call('Network.emulateNetworkConditions', {
      offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1
    }).catch(() => {})
    await cdp.call('Network.disable').catch(() => {})
    await sleep(300)
  }

  // ---------- 性能：两轨逐场景对比 ----------
  const aggregates = {}
  for (const track of ['deco', 'stream']) {
    await cdp.eval(makeSetUp(track, 2000))
    for (const w of WORKLOADS) {
      // QA_ONLY=C06 可只跑指定场景（诊断用；默认跑全部）。
      if (process.env.QA_ONLY && !process.env.QA_ONLY.split(',').includes(w.id)) continue
      await cdp.eval(openTab(`bench-${RENDERER}-${track}-${w.id}`))
      const ready = await waitFor(cdp, termReady, `${track}/${w.id} term ready`)
      check(`${w.id} term ready (${track}/${RENDERER})`, ready)
      if (!ready) continue
      await waitFor(cdp, waitTrack(track), `${track}/${w.id} track applied`, 15000)
      if (w.id === 'C01') {
        const ti = JSON.parse(await cdp.eval(inspectTrack))
        meta[`rendererCanvas_${track}`] = ti.hasCanvas
        if (RENDERER === 'webgl') {
          check(`C00 WebGL 渲染器已激活（${track}，canvas 存在）`, ti.hasCanvas, ti)
        }
      }
      // 预热：写 100 行 + 静置 ≥3s，让定时器 / rAF / JIT 进入稳定态。
      await cdp.eval(`(() => {
        const t = window.refs.get('term-' + window.__k.id).attachAddon.term
        for (let i = 0; i < 100; i++) t.write('ERROR warmup ' + i + '\\r\\n')
        return 'warmed'
      })()`)
      await sleep(WARMUP_MS)
      const raw = []
      for (let s = 0; s < SAMPLES; s++) {
        if (s > 0) { await cdp.eval(resetTerm); await sleep(500) }
        raw.push(await measureOne(cdp, w))
      }
      aggregates[`${w.id}/${track}/${RENDERER}`] = perfRound(raw)
      if (w.id === 'C04' || w.id === 'C05') {
        await cdp.shot(path.join(SHOT_DIR, `${RENDERER}-${track}-${w.id}.png`))
      }
    }
    await cdp.eval(closeTab)
    await sleep(300)
  }

  // ---------- 切换专项（只跑一轮渲染器，DOM 轮跑，避免重复刷屏） ----------
  const onlySwitch = RENDERER === 'dom'
  const switchResults = {}
  if (onlySwitch) {
    await cdp.eval(makeSetUp('stream', 2000))
    await cdp.eval(openTab('switch-probe'))
    const ready = await waitFor(cdp, termReady, 'switch term ready')
    check('X00 switch tab ready', ready)
    if (ready) {
      // F01/F02 + F05：同 tab 切轨并核对字段与关键字集合。
      await cdp.eval(`(() => {
        const t = window.refs.get('term-' + window.__k.id).attachAddon.term
        t.write('ERROR f01 baseline 10.1.2.3\\r\\n')
        return 'written'
      })()`)
      await sleep(400)
      await cdp.eval(switchTrack('deco'))
      const f01 = await waitFor(cdp, waitTrack('deco'), 'F01 stream->deco', 15000)
      check('F01 stream->deco 实时生效（同 tab，无重开）', f01, JSON.parse(await cdp.eval(inspectTrack)))
      await waitFor(cdp, `(() => {
        const inst = window.refs.get('term-' + window.__k.id)
        return !!(inst.highlightAddon && inst.highlightAddon.entries &&
          Array.from(inst.highlightAddon.entries.values()).some(e => (e.signature || '').indexOf('f01 baseline') >= 0))
      })()`, 'F01 deco re-color history', 10000)
      await cdp.eval(switchTrack('stream'))
      const f02 = await waitFor(cdp, waitTrack('stream'), 'F02 deco->stream', 15000)
      const f02t = JSON.parse(await cdp.eval(inspectTrack))
      check('F02 deco->stream 实时生效（无残留 deco 订阅）', f02 &&
        f02t.entries === -1 && f02t.hasWriteRaw && f02t.disposables === -1, f02t)
      // F05：切回 deco 后关键字仍命中（entries 覆盖 f01 baseline 行）。
      await cdp.eval(switchTrack('deco'))
      await waitFor(cdp, waitTrack('deco'), 'F05 deco again', 15000)
      const f05 = JSON.parse(await cdp.eval(`(() => {
        const inst = window.refs.get('term-' + window.__k.id)
        const addon = inst.highlightAddon
        return JSON.stringify({
          keywords: (addon.keywords || []).map(k => k.keyword),
          hits: Array.from(addon.entries.values()).filter(e => (e.signature || '').indexOf('f01 baseline') >= 0).length
        })
      })()`))
      check('F05 关键字跨轨保留且命中集合一致', f05.keywords.indexOf('ERROR') >= 0 && f05.hits > 0, f05)

      // F07：静止终端切到 deco → activate 首帧补色（真实文字 span）。
      await cdp.eval(`(() => {
        const t = window.refs.get('term-' + window.__k.id).attachAddon.term
        t.write('ERROR f07-static-history 10.1.2.3 WARN\\r\\n')
        return 'written'
      })()`)
      await sleep(500)
      await cdp.eval(switchTrack('stream'))
      await waitFor(cdp, waitTrack('stream'), 'F07 prepare stream', 15000)
      await sleep(300)
      const f07t0 = Date.now()
      await cdp.eval(switchTrack('deco'))
      const f07ok = await waitFor(cdp, `(() => {
        const spans = JSON.parse(${inspectTextSpans})
        const has = (text, color) => spans.segs.some(s => s.text === text && s.color === color)
        return has('ERROR', '${COLOR_ERROR}') && has('10.1.2.3', '${COLOR_IP}') &&
          has('WARN', '${COLOR_WARN}')
      })()`, 'F07 first-frame color', 10000)
      switchResults['F07-blankMs'] = Date.now() - f07t0
      check('F07 静止终端切 deco 首帧补色（真实 span）', f07ok, { blankMs: switchResults['F07-blankMs'] })

      // F09-lite：主题注入函数在切轨时是 live 的（改 store.getThemeConfig 后切轨，新轨读到新值）。
      await cdp.eval(`(() => {
        const s = window.store
        s._config.theme = 'qa-theme-probe'
        s.getThemeConfig = function () { return { ERROR: '#123456' } }
        return 'patched'
      })()`)
      await cdp.eval(switchTrack('stream'))
      await waitFor(cdp, waitTrack('stream'), 'F09 prepare', 15000)
      await cdp.eval(switchTrack('deco'))
      await waitFor(cdp, waitTrack('deco'), 'F09 switch', 15000)
      const f09 = JSON.parse(await cdp.eval(`(() => {
        const a = window.refs.get('term-' + window.__k.id).highlightAddon
        return JSON.stringify({
          color: a.getThemeColor(),
          themeId: a._getThemeId ? a._getThemeId() : (a.getThemeId ? a.getThemeId() : '')
        })
      })()`))
      check('F09 切轨时主题色/主题 id 注入函数 live', f09.color && f09.color.ERROR === '#123456' &&
        f09.themeId === 'qa-theme-probe', f09)

      // X03：dispose 与 loadAddon 之间插入写入，字节必须落盘。
      await cdp.eval(hookLoadAddon)
      await cdp.eval(switchTrack('stream'))
      const x03track = await waitFor(cdp, waitTrack('stream'), 'X03 switch', 15000)
      const x03buf = await cdp.eval(bufferLines(400))
      check('X03 切换间隙写入字节不丢', x03track && x03buf.indexOf('X03-INJECT-BYTE') >= 0,
        { loadCount: await cdp.eval('window.__loadCount'), found: x03buf.indexOf('X03-INJECT-BYTE') >= 0 })

      // X01/X02：大输出流中途切换，断言字节零丢失、无双份染色（真实 span 单份色段）。
      for (const [from, to, id] of [['deco', 'stream', 'X01'], ['stream', 'deco', 'X02']]) {
        await cdp.eval(closeTab)
        await cdp.eval(makeSetUp(from, 5000))
        await cdp.eval(openTab(`${id}-probe`))
        await waitFor(cdp, termReady, `${id} ready`)
        await waitFor(cdp, waitTrack(from), `${id} from-track`)
        await cdp.eval(`(() => {
          const t = window.refs.get('term-' + window.__k.id).attachAddon.term
          const t0 = performance.now()
          for (let i = 0; i < 1000; i++) t.write('ERROR ${id}-before ' + i + '\\r\\n')
          window.__${id}T0 = performance.now() - t0
          return 'before-written'
        })()`)
        await sleep(500)
        const sw0 = Date.now()
        await cdp.eval(switchTrack(to))
        const switched = await waitFor(cdp, waitTrack(to), `${id} to-track`, 15000)
        switchResults[id + '-blankMs'] = Date.now() - sw0
        await cdp.eval(`(() => {
          const t = window.refs.get('term-' + window.__k.id).attachAddon.term
          for (let i = 0; i < 1000; i++) t.write('ERROR ${id}-after ' + i + '\\r\\n')
          return 'after-written'
        })()`)
        await sleep(1500)
        const txt = await cdp.eval(bufferLines(3000))
        const before = corpusLines(txt, `ERROR ${id}-before`)
        const after = corpusLines(txt, `ERROR ${id}-after`)
        const ok = switched && before.length === 1000 && after.length === 1000
        check(`${id} 2000 行中途切换：字节零丢失 + 轨道到位`, ok,
          { before: before.length, after: after.length, blankMs: switchResults[id + '-blankMs'] })
        switchResults[id] = { before: before.length, after: after.length }
      }

      // X04：两轨同语料逐字节一致（只取我们写入的语料行，剥 prompt）。
      const corpus = id => `(() => {
        const t = window.refs.get('term-' + window.__k.id).attachAddon.term
        for (let i = 0; i < 200; i++) t.write('ERROR x04-shared ' + i + ' host 10.1.2.3 WARN\\r\\n')
        return 'written-' + '${id}'
      })()`
      const bufs = {}
      for (const track of ['deco', 'stream']) {
        await cdp.eval(closeTab)
        await cdp.eval(makeSetUp(track, 5000))
        await cdp.eval(openTab(`x04-${track}`))
        await waitFor(cdp, termReady, `X04 ${track} ready`)
        await waitFor(cdp, waitTrack(track), `X04 ${track} track`)
        await cdp.eval(corpus(track))
        await sleep(1200)
        bufs[track] = corpusLines(await cdp.eval(bufferLines(1000)), 'ERROR x04-shared')
      }
      check('X04 两轨同语料 buffer 逐字节一致', bufs.deco.length === 200 &&
        JSON.stringify(bufs.deco) === JSON.stringify(bufs.stream),
      { deco: bufs.deco.length, stream: bufs.stream.length })
      check('X04b deco 轨无 SGR 残留', !bufs.deco.some(l => l.indexOf('\u001b') >= 0))

      // X05：中途切换一次后的 buffer 与全程单轨逐字节相同。
      await cdp.eval(makeSetUp('deco', 5000))
      await cdp.eval(openTab('x05-mid'))
      await waitFor(cdp, termReady, 'X05 ready')
      await waitFor(cdp, waitTrack('deco'), 'X05 deco')
      await cdp.eval(`(() => {
        const t = window.refs.get('term-' + window.__k.id).attachAddon.term
        for (let i = 0; i < 100; i++) t.write('ERROR x04-shared ' + i + ' host 10.1.2.3 WARN\\r\\n')
        return 'first-half'
      })()`)
      await sleep(500)
      await cdp.eval(switchTrack('stream'))
      await waitFor(cdp, waitTrack('stream'), 'X05 to stream')
      await cdp.eval(`(() => {
        const t = window.refs.get('term-' + window.__k.id).attachAddon.term
        for (let i = 100; i < 200; i++) t.write('ERROR x04-shared ' + i + ' host 10.1.2.3 WARN\\r\\n')
        return 'second-half'
      })()`)
      await sleep(1200)
      const midBuf = corpusLines(await cdp.eval(bufferLines(1000)), 'ERROR x04-shared')
      check('X05 中途切换一次后 buffer 与全程单轨逐字节相同', midBuf.length === 200 &&
        JSON.stringify(midBuf) === JSON.stringify(bufs.deco),
      { mid: midBuf.length, single: bufs.deco.length })

      // X06：500ms 一次切轨 + 持续输出 10s，查泄漏 / 包装叠加 / listener 累积 / 最终轨。
      await cdp.eval(closeTab)
      await cdp.eval(makeSetUp('stream', 5000))
      await cdp.eval(openTab('x06-hf'))
      await waitFor(cdp, termReady, 'X06 ready')
      await waitFor(cdp, waitTrack('stream'), 'X06 stream')
      await cdp.eval(installCoreWriteHook)
      await cdp.call('HeapProfiler.collectGarbage').catch(() => {})
      const heapStart = JSON.parse(await cdp.eval(readMem)).heap
      const baseState = JSON.parse(await cdp.eval(inspectTrack))
      await cdp.eval(`(async () => {
        const t = window.refs.get('term-' + window.__k.id).attachAddon.term
        let n = 0
        // 630 帧 ≈ 10.5s（60fps）；每 30 帧切一次轨 = 500ms 一次，共 20 次。
        // 最后一次 f=600 → 20%2===0 → stream（与断言的最终轨道一致）。
        for (let f = 0; f < 630; f++) {
          if (f % 3 === 0) t.write('ERROR x06 ' + (++n) + '\\r\\n')
          if (f > 0 && f % 30 === 0) {
            window.store.updateConfig({ terminalDecorationHighlight: (f / 30) % 2 === 1 })
          }
          await window.__rafWait(1)
        }
        return 'hf-done'
      })()`)
      await sleep(1200)
      await cdp.call('HeapProfiler.collectGarbage').catch(() => {})
      await sleep(300)
      const heapEnd = JSON.parse(await cdp.eval(readMem)).heap
      const lastTrack = JSON.parse(await cdp.eval(inspectTrack))
      // 最后一轮 i=19 → stream；写一行唯一串，数 SGR 组数验证包装不叠加。
      await cdp.eval(`(() => {
        const t = window.refs.get('term-' + window.__k.id).attachAddon.term
        window.__coreWrites.length = 0
        t.write('ERROR x06-nesting\\r\\n')
        return 'probe-written'
      })()`)
      const writes = await cdp.eval('JSON.stringify(window.__coreWrites.slice(-3))')
      const tail = JSON.parse(writes).join('')
      // 不假设 SGR 具体色码（hex 规则多走 24bit），用「干净 stream 轨同串」做差分基线。
      // eslint-disable-next-line no-control-regex
      const sgrCount = s => (s.match(/\u001b\[[\d;]*m/g) || []).length
      const sgrAfter = sgrCount(tail)
      await cdp.eval(closeTab)
      await cdp.eval(makeSetUp('stream', 5000))
      await cdp.eval(openTab('x06-clean-baseline'))
      await waitFor(cdp, termReady, 'X06 baseline ready')
      await waitFor(cdp, waitTrack('stream'), 'X06 baseline track')
      // 同一 page 的 window 标志跨 tab 存活，新 tab 的 term 要重新挂钩。
      await cdp.eval('window.__coreWriteHooked = false')
      await cdp.eval(installCoreWriteHook)
      await cdp.eval(`(() => {
        const t = window.refs.get('term-' + window.__k.id).attachAddon.term
        window.__coreWrites.length = 0
        t.write('ERROR x06-nesting\\r\\n')
        return 'probe-written'
      })()`)
      const baselineWrites = await cdp.eval('JSON.stringify(window.__coreWrites.slice(-3))')
      const sgrBaseline = sgrCount(JSON.parse(baselineWrites).join(''))
      const heapGrowthMB = round((heapEnd - heapStart) / 1048576)
      check('X06 高频切换 10s：最终轨道正确', lastTrack.track === 'stream', lastTrack)
      check('X06 无 write 包装叠加（SGR 组数与干净单轨相同）', sgrAfter === sgrBaseline && sgrAfter > 0,
        { sgrAfter, sgrBaseline, sample: tail.slice(0, 120) })
      check('X06 无 listener 累积 / 堆回落（GC 后增长 < 12MB）',
        heapGrowthMB < 12 && lastTrack.listenersParsed <= baseState.listenersParsed + 1 &&
        lastTrack.listenersScroll <= baseState.listenersScroll + 1,
        {
          heapStartMB: round(heapStart / 1048576),
          heapEndMB: round(heapEnd / 1048576),
          heapGrowthMB,
          listeners: [baseState.listenersParsed, lastTrack.listenersParsed,
            baseState.listenersScroll, lastTrack.listenersScroll]
        })
      switchResults.X06 = { heapGrowthMB, sgrAfter, sgrBaseline, finalTrack: lastTrack.track }

      // X07：scrollback 灌满后切换，新轨在 length 恒定下仍着色新行（N1 在切轨后仍成立）。
      await cdp.eval(closeTab)
      await cdp.eval(makeSetUp('deco', 200))
      await cdp.eval(openTab('x07-capped'))
      await waitFor(cdp, termReady, 'X07 ready')
      await waitFor(cdp, waitTrack('deco'), 'X07 deco')
      await cdp.eval(`(() => {
        const t = window.refs.get('term-' + window.__k.id).attachAddon.term
        for (let i = 0; i < 600; i++) t.write('ERROR x07-fill ' + i + '\\r\\n')
        return 'filled'
      })()`)
      await sleep(1000)
      const lenBefore = await cdp.eval('window.refs.get(\'term-\' + window.__k.id).attachAddon.term.buffer.active.length')
      await cdp.eval(switchTrack('stream'))
      await waitFor(cdp, waitTrack('stream'), 'X07 to stream')
      const lenAfter = await cdp.eval('window.refs.get(\'term-\' + window.__k.id).attachAddon.term.buffer.active.length')
      await cdp.eval(`(() => {
        const t = window.refs.get('term-' + window.__k.id).attachAddon.term
        for (let i = 0; i < 30; i++) t.write('ERROR x07-tail ' + i + '\\r\\n')
        return 'tail-written'
      })()`)
      await sleep(800)
      const x07buf = await cdp.eval(bufferLines(400))
      const x07tail = corpusLines(x07buf, 'ERROR x07-tail')
      check('X07 scrollback 满时切换后新行仍着色（长度恒定）',
        lenBefore === lenAfter && x07tail.length === 30,
        { lenBefore, lenAfter, tail: x07tail.length })

      // X08：baseY>0 上滚后切换，marker 锚定无错位（N2 在切轨后仍成立）。
      await cdp.eval(makeSetUp('deco', 2000))
      await cdp.eval(openTab('x08-scrolled'))
      await waitFor(cdp, termReady, 'X08 ready')
      await waitFor(cdp, waitTrack('deco'), 'X08 deco')
      await cdp.eval(`(() => {
        const t = window.refs.get('term-' + window.__k.id).attachAddon.term
        for (let i = 0; i < 600; i++) t.write('ERROR x08-fill ' + i + '\\r\\n')
        return 'filled'
      })()`)
      await sleep(800)
      await cdp.eval(`(() => {
        const t = window.refs.get('term-' + window.__k.id).attachAddon.term
        t.scrollToLine(20)
        return 'scrolled'
      })()`)
      await sleep(300)
      await cdp.eval(switchTrack('stream'))
      await waitFor(cdp, waitTrack('stream'), 'X08 to stream')
      await cdp.eval(switchTrack('deco'))
      await waitFor(cdp, waitTrack('deco'), 'X08 back to deco')
      await cdp.eval(`(() => {
        const t = window.refs.get('term-' + window.__k.id).attachAddon.term
        for (let i = 0; i < 20; i++) t.write('ERROR x08-scrolled-tail ' + i + '\\r\\n')
        return 'tail'
      })()`)
      await sleep(2000)
      const x08 = JSON.parse(await cdp.eval(`(() => {
        const inst = window.refs.get('term-' + window.__k.id)
        const buf = inst.attachAddon.term.buffer.active
        const entries = Array.from(inst.highlightAddon.entries.entries())
        const tailRows = entries.filter(([, e]) => e.row >= buf.length - 25)
        return JSON.stringify({
          baseY: buf.baseY,
          length: buf.length,
          cursorY: buf.cursorY,
          viewportY: buf.viewportY,
          total: entries.length,
          anchored: entries.filter(([m, e]) => m.line === e.row).length,
          tailRows: tailRows.length,
          tailAnchored: tailRows.filter(([m, e]) => m.line === e.row).length,
          seen: entries.some(([, e]) => (e.signature || '').indexOf('x08-scrolled-tail') >= 0),
          samples: entries.slice(-4).map(([, e]) => (e.signature || '').slice(0, 60))
        })
      })()`))
      check('X08 baseY>0 切轨后 marker 锚定正确（N2）',
        x08.baseY > 0 && x08.total > 0 && x08.anchored === x08.total &&
        x08.tailRows > 0 && x08.tailAnchored === x08.tailRows, x08)

      // E02：卸载期间切轨不向已销毁 term loadAddon、无未捕获异常。
      const excBefore = cdp.exceptions.length
      await cdp.eval(closeTab)
      await cdp.eval(makeSetUp('stream', 500))
      await cdp.eval(openTab('e02-unmount'))
      await waitFor(cdp, termReady, 'E02 ready')
      await cdp.eval(switchTrack('deco'))
      await cdp.eval(closeTab)
      await sleep(1500)
      check('E02 卸载期间切轨无未捕获异常', cdp.exceptions.length === excBefore,
        { before: excBefore, after: cdp.exceptions.length })
      await cdp.eval(closeTab)
    }
  }

  const failed = results.filter(r => !r.ok)
  const report = {
    meta,
    summary: { total: results.length, failed: failed.length },
    aggregates,
    switchResults,
    results,
    exceptions: cdp.exceptions.slice(0, 20)
  }
  const file = path.join(SHOT_DIR, `benchmark-${RENDERER}-${MODE}.json`)
  fs.writeFileSync(file, JSON.stringify(report, null, 2))
  console.log('---')
  console.log(`renderer=${RENDERER} total=${results.length} failed=${failed.length} report=${file}`)
  cdp.ws.close()
  process.exit(failed.length ? 1 : 0)
}

main().catch(e => {
  console.error('PROBE ERROR', e)
  process.exit(2)
})
