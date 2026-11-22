#!/usr/bin/env node
/**
 * 高亮双轨（stream 流式改写 SGR / deco 渲染期 registerDecoration）压力场景 CDP 探针
 *
 * 场景（矩阵见 doc/highlight-track-stress-matrix.md）：
 *   S1 持续输出 200 行/s × 60s + 续跑 20s（长跑稳态，不是突发 flood）
 *   S2 10MB 大输出流，30% / 70% 各切一次轨，逐行字节校验
 *   S3 5 tab × 10000 行，轮转 20 次；非活动 tab 的 deco 不得持续扫描
 *   S4 scrollback=10000 满缓冲：回顶 / 往返滚动 20 次 / 满缓冲追加 2000 行
 *   S5 sqlite 50000×12 大表：打开 / 跨页滚动 500 行 / 排序 / 过滤（高亮开 vs 关；DB 单通道）
 *   S6 20 行 × 200KB 大字段：Layout/RecalcStyle/帧/堆（高亮开 vs 关）
 *
 * 采集口径（与既有 benchmark 探针一致，便于横向对照）：
 *   CPU   - CDP Performance.getMetrics 的 Task/Script/Layout/RecalcStyle 增量
 *           + PerformanceObserver longtask（>50ms）次数 / 累计 / 最长
 *   内存  - performance.memory.usedJSHeapSize + DOM 节点数 + buffer.length
 *           + deco entries.size / deco DOM 数
 *   流畅度 - 页面内 rAF 帧间隔 p50/p95/p99 + 掉帧(>32ms)
 *   轨内   - deco：打桩 _flush（次数/耗时）与 _computeWindow（单帧扫描行数/段数）
 *           stream：打桩 highlightChunk（次数/耗时/行数）
 *
 * 进程树口径（proc-tree-sampler.js）：
 *   上面的 CPU 全是**渲染进程主线程**的账。WebGL（SwiftShader）的栅格化在
 *   gpu-process、合成在 viz 线程，页内指标完全看不到 —— 只看页内会把「成本搬到
 *   别的进程」误读成「成本下降」。因此另起 node 侧采样器（1s，timer 不在页内，
 *   主线程饱和也不会失真）按 PGID 扫 /proc，采整棵树：
 *     CPU  = Σ(utime+stime) 的窗口增量（tick × 1000/CLK_TCK），按进程类型分桶
 *     RSS  = VmRSS / VmHWM，按进程类型给峰值
 *   PGID 由启动器回传（argv[6] 或 QA_PGID），覆盖 Xvfb + electron 全部子进程。
 *
 * 用法：node self-test/highlight-track-stress-cdp-probe.js <port> <shot-dir> <dom|webgl> <full|quick> [pgid]
 * 环境变量：QA_SCENARIOS=S1,S3（默认 S1,S2,S3,S4,S5,S6）
 *           QA_TRACKS=deco,stream,off（默认三档；off = 无高亮基线）
 *           QA_S1_SCROLLBACK=5000（覆盖 S1 的 scrollback，默认 10000）
 * 退出码：0 = 全部正确性判据 PASS；1 = 有 FAIL；2 = 探针异常
 */
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')
const WebSocket = require('ws')
// node:sqlite 是 Node 22 内置（实验性 API），只用于造本轮隔离临时目录里的夹具库。
// 该机默认 node 可能是 v20（无 node:sqlite）：守卫导入，缺失时 S5 跳过而不是
// 整组探针启动即崩（非 sqlite 的 S1/S2/S3/S4/S6 仍可跑，覆盖高亮主路径）。
let DatabaseSync = null
try {
  ({ DatabaseSync } = require('node:sqlite'))
} catch (_) {}
// 进程树级 CPU/RSS 采样（见文件头「进程树口径」）：必须跑在 node 侧。
const { ProcTreeSampler } = require('./proc-tree-sampler')

const PORT = process.argv[2] || '9340'
const SHOT_DIR = process.argv[3] || path.join(__dirname, '2026-11-20-highlight-stress-shots')
const RENDERER = process.argv[4] || 'dom'
const MODE = process.argv[5] || 'full'
// 进程树采样的 PGID（启动器 setsid 的进程组）——由启动器回传，探针不自己猜。
const PGID = Number(process.argv[6] || process.env.QA_PGID || 0) || 0
const QUICK = MODE === 'quick'
const WARMUP_MS = QUICK ? 500 : 3000
const SCENARIOS = (process.env.QA_SCENARIOS || 'S1,S2,S3,S4,S5,S6')
  .split(',').map(s => s.trim()).filter(Boolean)
// 轨道集合：deco / stream 两条产品轨 + off（无高亮基线：keywords=[] 且把 addon
// dispose 掉，页内自证 track=none）。off 只跑「同一 driver 同一语料」，用于把
// 「终端 + 写驱动」的共性成本从「高亮成本」里拆出来。
const TRACKS = (process.env.QA_TRACKS || 'deco,stream,off')
  .split(',').map(s => s.trim()).filter(Boolean)

// 流轨 A/B 开关（只用于「stream 轨还能省多少」的对比实验，默认不注入）。
// QA_STREAM_OPTS='{"mergeRuns":true}' 会把开关写进页内 globalThis.__STREAM_OPT_FLAGS__，
// stream 轨的 addon 在构造时读取；off/deco 轨不受影响。窗口内实际生效值会回读进报告
// （data.streamOpts），避免「以为开了其实没开」。
const STREAM_OPTS = (() => {
  const raw = process.env.QA_STREAM_OPTS
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch (e) {
    console.error('BAD QA_STREAM_OPTS: ' + raw)
    process.exit(2)
  }
})()

// 场景规模（quick 只用于冒烟通路，数字不可当 full 结论）
const SIZE = {
  s1: {
    // 用户口径是「最大回滚 10000 行」：持续输出把缓冲打满（200×60=12000 > 10000），
    // 60s 采样里 50s 之后进入满缓冲稳态。
    // QA_S1_SCROLLBACK 可覆盖（只用于补 5000 行的口径对照，默认仍按用户口径 10000）。
    scrollback: Number(process.env.QA_S1_SCROLLBACK || 0) || (QUICK ? 1000 : 10000),
    rate: 200,
    durationMs: QUICK ? 10000 : 60000,
    tailMs: QUICK ? 4000 : 20000,
    points: QUICK ? [0, 5000, 10000] : [0, 10000, 20000, 40000, 60000],
    tailPoints: QUICK ? [0, 2000, 4000] : [0, 5000, 10000, 15000, 20000]
  },
  s2: {
    scrollback: QUICK ? 2000 : 10000,
    total: QUICK ? 5000 : 102771, // 行长 100 + CRLF 2 = 102 字节 → 102771 行 ≈ 10.0 MiB
    chunk: 500
  },
  s3: {
    tabs: QUICK ? 3 : 5,
    lines: QUICK ? 2000 : 10000,
    scrollback: QUICK ? 3000 : 10000,
    rotations: QUICK ? 6 : 20,
    chunk: 500
  },
  s4: {
    scrollback: QUICK ? 3000 : 10000,
    fill: QUICK ? 4000 : 12000,
    append: QUICK ? 500 : 2000,
    roundTrips: QUICK ? 6 : 20,
    chunk: 500
  },
  s5: {
    rows: QUICK ? 5000 : 50000,
    pageSize: 200
  },
  s6: {
    rows: QUICK ? 5 : 20,
    fieldBytes: 200 * 1024
  }
}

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

  async jeval (expression) {
    const v = await this.eval(expression)
    return typeof v === 'string' ? JSON.parse(v) : v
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

// ---------------- 像素级着色证据（WebGL 轮专用） ----------------
// addon-webgl 把字形画进 canvas，DOM 里没有 .xterm-rows span → computed color 读不到。
// 这里改走「截图 → 解 PNG → 数目标色像素」：Chrome 截图是 8bit、非隔行，RGBA/RGB
// 两种 colorType 都可能出现（xvfb 下实测为 RGB），用 zlib.inflateSync + 逐行反滤波解。
const decodePng = buf => {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not png')
  let off = 8
  let w = 0
  let h = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  const idat = []
  while (off < buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.toString('ascii', off + 4, off + 8)
    const chunk = buf.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') {
      w = chunk.readUInt32BE(0)
      h = chunk.readUInt32BE(4)
      bitDepth = chunk[8]
      colorType = chunk[9]
      interlace = chunk[12]
    } else if (type === 'IDAT') {
      idat.push(chunk)
    } else if (type === 'IEND') {
      break
    }
    off += 12 + len
  }
  if (bitDepth !== 8 || interlace !== 0) {
    throw new Error(`unsupported png bitDepth=${bitDepth} interlace=${interlace}`)
  }
  const ch = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : -1
  if (ch < 0) throw new Error('unsupported colorType ' + colorType)
  const raw = zlib.inflateSync(Buffer.concat(idat))
  const stride = w * ch
  const out = Buffer.alloc(stride * h)
  let prev = Buffer.alloc(stride)
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)]
    const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride)
    const cur = out.subarray(y * stride, (y + 1) * stride)
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0
      const b = prev[x]
      const c = x >= ch ? prev[x - ch] : 0
      let v = line[x]
      if (ft === 1) v += a
      else if (ft === 2) v += b
      else if (ft === 3) v += (a + b) >> 1
      else if (ft === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c)
      }
      cur[x] = v & 0xff
    }
    prev = cur
  }
  return { w, h, ch, data: out }
}

// 主题高亮色（RULES 里的 color）→ RGB。像素容差 24：抗锯齿会把边缘拉向背景色，
// 只数「接近纯色」的中心像素即可，命中量级是百/千级，容差内不会误判。
const PX_TARGETS = {
  error: [255, 85, 85],
  ip: [0, 255, 170],
  warn: [255, 255, 85]
}
const countColors = (file, tol = 24) => {
  const img = decodePng(fs.readFileSync(file))
  const counts = { error: 0, ip: 0, warn: 0 }
  for (let i = 0; i < img.w * img.h; i++) {
    const r = img.data[i * img.ch]
    const g = img.data[i * img.ch + 1]
    const b = img.data[i * img.ch + 2]
    for (const k of Object.keys(PX_TARGETS)) {
      const t = PX_TARGETS[k]
      if (Math.abs(r - t[0]) <= tol && Math.abs(g - t[1]) <= tol && Math.abs(b - t[2]) <= tol) counts[k]++
    }
  }
  return { w: img.w, h: img.h, ch: img.ch, ...counts }
}

// 只截活动终端的 .xterm-screen 区域（CSS 像素，DPR=1 下等价于设备像素）
const termClip = async cdp => {
  const r = await cdp.jeval(`(() => {
    const el = document.querySelector('.term-wrap:not(.terminal-not-active) .xterm-screen')
    if (!el) return JSON.stringify({ ok: false })
    const b = el.getBoundingClientRect()
    return JSON.stringify({
      ok: b.width > 50 && b.height > 50,
      x: Math.round(b.x), y: Math.round(b.y),
      width: Math.round(b.width), height: Math.round(b.height),
      dpr: window.devicePixelRatio || 1
    })
  })()`)
  return r
}
const shotPixels = async (cdp, file) => {
  const clip = await termClip(cdp)
  if (!clip || !clip.ok) return { ok: false, why: 'no-clip', clip }
  const r = await cdp.call('Page.captureScreenshot', {
    format: 'png',
    clip: { x: clip.x, y: clip.y, width: clip.width, height: clip.height, scale: 1 }
  })
  const buf = Buffer.from((r.result && r.result.data) || '', 'base64')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, buf)
  try {
    return { ok: true, clip, ...countColors(file) }
  } catch (e) {
    return { ok: false, why: 'decode-failed: ' + String(e && e.message), clip }
  }
}

// ---------------- 结果收集 ----------------
const results = []
const data = {}

// ---------------- 进程树采样（整棵 electron 树，node 侧 1s timer） ----------------
// 所有窗口都靠 mark() 强制补采对齐；未拿到 PGID 时全部退化为 no-op（报告里写明原因）。
const sampler = new ProcTreeSampler({ pgid: PGID, intervalMs: 1000 })
const mark = name => sampler.mark(name)

// Chromium 自家账本（SystemInfo.getProcessInfo）——只做交叉校验，不做主口径：
// 它给 cpuTime(秒)/每进程 type，但没有 RSS/HWM，且不含 Xvfb。
const browserProcInfo = async () => {
  try {
    const ver = await getJson(`http://127.0.0.1:${PORT}/json/version`)
    const wsUrl = ver && ver.webSocketDebuggerUrl
    if (!wsUrl) return { ok: false, why: 'no browser target ws' }
    const bc = new Cdp(wsUrl)
    await bc.ready
    const r = await bc.call('SystemInfo.getProcessInfo', {})
    try { bc.ws.close() } catch (e) {}
    const list = (r && r.result && r.result.processInfo) || null
    if (!list) return { ok: false, why: 'SystemInfo.getProcessInfo 不可用: ' + JSON.stringify(r && r.error) }
    // 实测返回值：'browser' / 'renderer' / 'GPU'（注意是大写）/ 'network.mojom.NetworkService'
    const norm = t => {
      const s = String(t || '')
      if (/^gpu$/i.test(s)) return 'gpu-process'
      if (/mojom|utility|network\./i.test(s)) return 'utility'
      if (/^browser$/i.test(s)) return 'browser'
      if (/^renderer$/i.test(s)) return 'renderer'
      if (/zygote/i.test(s)) return 'zygote'
      return s || 'unknown'
    }
    const byType = {}
    for (const p of list) {
      const t = norm(p.type)
      byType[t] = (byType[t] || 0) + (Number(p.cpuTime) || 0)
    }
    return { ok: true, byType, n: list.length }
  } catch (e) {
    return { ok: false, why: String(e && e.message).slice(0, 200) }
  }
}

const procInfoDelta = (a, b) => {
  if (!a || !b || !a.ok || !b.ok) return { ok: false, why: (a && a.why) || (b && b.why) }
  const out = {}
  for (const k of Object.keys(b.byType)) out[k] = round((b.byType[k] || 0) - (a.byType[k] || 0), 3)
  return { ok: true, byType: out, total: round(Object.values(out).reduce((s, v) => s + v, 0), 3) }
}

const check = (id, name, ok, detail) => {
  results.push({ id, name, ok: !!ok, detail })
  console.log((ok ? 'PASS  ' : 'FAIL  ') + id + ' ' + name +
    (detail === undefined ? '' : ' :: ' + JSON.stringify(detail).slice(0, 600)))
}
const skip = (id, name, reason) => {
  results.push({ id, name, ok: null, skip: true, detail: reason })
  console.log('SKIP  ' + id + ' ' + name + ' :: ' + reason)
}

// ---------------- 页内 helper（一次安装，全场景复用） ----------------
const HELPERS = `(() => {
  window.__st = window.__st || {}
  const refs = window.refs
  const store = () => window.store
  window.__t = () => {
    const inst = refs.get('term-' + (window.__k && window.__k.id))
    return inst && inst.attachAddon && inst.attachAddon.term
  }
  window.__inst = () => refs.get('term-' + (window.__k && window.__k.id))
  window.__buf = () => { const t = window.__t(); return t ? t.buffer.active : null }
  window.__bufLen = () => { const b = window.__buf(); return b ? b.length : -1 }
  window.__heap = () => (performance && performance.memory ? performance.memory.usedJSHeapSize : -1)
  window.__domN = () => document.getElementsByTagName('*').length
  window.__rowsN = () => document.querySelectorAll('.xterm-rows > div').length
  window.__rafWait = n => new Promise(resolve => {
    let c = 0
    const step = () => { if (++c >= n) resolve(); else requestAnimationFrame(step) }
    requestAnimationFrame(step)
  })
  window.__drain = () => new Promise(resolve => {
    const t = window.__t()
    if (!t) return resolve('no-term')
    t.write('', () => resolve('drained'))
  })

  // ---- 观测器：帧间隔（带时间戳）+ longtask ----
  window.__p = window.__p || { longtasks: [], frames: [], last: 0 }
  window.__resetObs = () => {
    window.__p.longtasks.length = 0
    window.__p.frames.length = 0
    window.__p.last = 0
    return 'reset'
  }
  if (!window.__pObs) {
    try {
      window.__pObs = new PerformanceObserver(list => {
        for (const e of list.getEntries()) window.__p.longtasks.push({ start: e.startTime, dur: e.duration })
      })
      window.__pObs.observe({ entryTypes: ['longtask'] })
    } catch (e) { window.__pObs = null }
  }
  if (!window.__pRaf) {
    const tick = t => {
      window.__p.frames.push({ t, d: window.__p.last ? t - window.__p.last : 0 })
      window.__p.last = t
      if (window.__p.frames.length > 20000) window.__p.frames.splice(0, 8000)
      window.__pRaf = requestAnimationFrame(tick)
    }
    window.__pRaf = requestAnimationFrame(tick)
  }

  const q = (a, p) => {
    if (!a.length) return -1
    const s = a.slice().sort((x, y) => x - y)
    return s[Math.min(s.length - 1, Math.floor(p * s.length))]
  }
  window.__obs = (ts0, ts1) => {
    const t1 = ts1 || performance.now()
    const p = window.__p
    const fr = p.frames.filter(x => x.t >= ts0 && x.t <= t1).map(x => x.d).filter(d => d > 0)
    const lt = p.longtasks.filter(x => x.start + x.dur >= ts0 && x.start <= t1)
    return JSON.stringify({
      frames: fr.length,
      frameP50: q(fr, 0.5),
      frameP95: q(fr, 0.95),
      frameP99: q(fr, 0.99),
      drops: fr.filter(d => d > 32).length,
      lt: lt.length,
      ltMs: lt.reduce((a, x) => a + x.dur, 0),
      ltMax: lt.reduce((a, x) => Math.max(a, x.dur), 0)
    })
  }

  window.__mem = () => {
    const b = window.__buf()
    const inst = window.__inst()
    const a = inst && inst.highlightAddon
    const isDeco = !!(a && a.entries instanceof Map)
    return JSON.stringify({
      heap: window.__heap(),
      dom: window.__domN(),
      rows: window.__rowsN(),
      bufLen: b ? b.length : -1,
      baseY: b ? b.baseY : -1,
      viewportY: b ? b.viewportY : -1,
      cols: window.__t() ? window.__t().cols : -1,
      entries: isDeco ? a.entries.size : -1,
      decoDom: document.querySelectorAll('.xterm-decoration-container .xterm-decoration').length,
      track: a ? (isDeco ? 'deco' : (typeof a.highlightChunk === 'function' ? 'stream' : 'none')) : 'none'
    })
  }

  // ---- 轨内打桩：deco 的 _flush / _computeWindow，stream 的 highlightChunk ----
  window.__patchTrack = () => {
    const inst = window.__inst()
    const a = inst && inst.highlightAddon
    if (!a) return 'no-addon'
    if (a.__stPatched) {
      if (a.__stFlushes) a.__stFlushes.length = 0
      if (a.__stWins) a.__stWins.length = 0
      if (a.__stWrites) a.__stWrites.length = 0
      return 'reset'
    }
    if (a.entries instanceof Map) {
      a.__stFlushes = []
      a.__stWins = []
      a.__stOrigFlush = a._flush.bind(a)
      a._flush = function () {
        const t0 = performance.now()
        const r = a.__stOrigFlush()
        a.__stFlushes.push({ t: t0, d: performance.now() - t0 })
        if (a.__stFlushes.length > 6000) a.__stFlushes.splice(0, 3000)
        return r
      }
      a.__stOrigWin = a._computeWindow.bind(a)
      a._computeWindow = function (b) {
        const w = a.__stOrigWin(b)
        const rows = w.segments.reduce((s, g) => s + Math.max(0, g[1] - g[0]), 0)
        a.__stWins.push({ t: performance.now(), rows, nseg: w.segments.length })
        if (a.__stWins.length > 6000) a.__stWins.splice(0, 3000)
        return w
      }
      a.__stPatched = true
      return 'deco'
    }
    if (typeof a.highlightChunk === 'function') {
      a.__stWrites = []
      const orig = a.highlightChunk.bind(a)
      a.highlightChunk = function (text) {
        const t0 = performance.now()
        const out = orig(text)
        const lines = (String(text).match(/\\n/g) || []).length
        a.__stWrites.push({ t: t0, d: performance.now() - t0, lines })
        if (a.__stWrites.length > 12000) a.__stWrites.splice(0, 6000)
        return out
      }
      a.__stPatched = true
      return 'stream'
    }
    return 'unknown'
  }

  window.__trackStats = (ts0, ts1) => {
    const t1 = ts1 || performance.now()
    const inst = window.__inst()
    const a = inst && inst.highlightAddon
    if (!a) return JSON.stringify({ none: true })
    const med = arr => {
      if (!arr.length) return -1
      const s = arr.slice().sort((x, y) => x - y)
      return s[Math.floor(s.length / 2)]
    }
    const sum = arr => arr.reduce((s, x) => s + x, 0)
    const max = arr => arr.reduce((s, x) => Math.max(s, x), 0)
    if (a.entries instanceof Map) {
      const f = (a.__stFlushes || []).filter(x => x.t >= ts0 && x.t <= t1)
      const w = (a.__stWins || []).filter(x => x.t >= ts0 && x.t <= t1)
      return JSON.stringify({
        kind: 'deco',
        patched: !!a.__stPatched,
        flushes: f.length,
        flushMsMed: med(f.map(x => x.d)),
        flushMsSum: sum(f.map(x => x.d)),
        flushMsMax: max(f.map(x => x.d)),
        scanRowsMed: med(w.map(x => x.rows)),
        scanRowsSum: sum(w.map(x => x.rows)),
        scanRowsMax: max(w.map(x => x.rows)),
        segsMed: med(w.map(x => x.nseg)),
        entries: a.entries.size
      })
    }
    const w = (a.__stWrites || []).filter(x => x.t >= ts0 && x.t <= t1)
    return JSON.stringify({
      kind: 'stream',
      patched: !!a.__stPatched,
      writes: w.length,
      writeMsMed: med(w.map(x => x.d)),
      writeMsSum: sum(w.map(x => x.d)),
      writeMsMax: max(w.map(x => x.d)),
      linesSum: sum(w.map(x => x.lines)),
      linesMed: med(w.map(x => x.lines))
    })
  }

  // ---- 确定性语料（Node 侧 __genLineNode 必须逐字相同） ----
  window.__genLine = (tag, i) => {
    if (tag === 's2') {
      const head = 'S2 ' + i + ' ERROR host 10.1.2.3 WARN '
      return head + 'x'.repeat(Math.max(0, 100 - head.length))
    }
    if (tag === 's4fill' || tag === 's4app') {
      const head = 'ERROR ' + tag + ' ' + i + ' host 10.1.2.3 WARN payload '
      return head + 'z'.repeat(Math.max(0, 110 - head.length))
    }
    const head = 'ERROR s3 ' + i + ' host 10.1.2.3 WARN tabdata '
    return head + 'w'.repeat(Math.max(0, 100 - head.length))
  }

  // ---- 批量写入驱动（按帧分片，便于两轨同速率） ----
  window.__writeRange = async (from, to, chunk, tag, maxMs) => {
    const t = window.__t()
    const t0 = performance.now()
    let n = from
    while (n < to) {
      const end = Math.min(to, n + chunk)
      for (let i = n; i < end; i++) t.write(window.__genLine(tag, i) + '\\r\\n')
      n = end
      await window.__rafWait(1)
      if (performance.now() - t0 > (maxMs || 180000)) break
    }
    return JSON.stringify({ from, to: n, ms: performance.now() - t0 })
  }

  // S1 定速写入：按时间片补齐速率，DOM 60fps / WebGL ~20fps 输入速率一致
  window.__startWriter = opts => {
    const t = window.__t()
    const st = { written: 0, running: true, t0: performance.now(), opts }
    window.__st.w = st
    const tick = () => {
      if (!st.running) return
      const el = performance.now() - st.t0
      const want = Math.min(opts.total, Math.floor(el / 1000 * opts.rate))
      let guard = 0
      while (st.written < want && guard++ < 2000) {
        const i = st.written + (opts.startIndex || 0)
        const head = 'ERROR S1 ' + i + ' host 10.1.2.3 WARN sustained '
        t.write(head + 'abcdefghij'.repeat(8).slice(0, Math.max(0, opts.lineLen - head.length)) + '\\r\\n')
        st.written++
      }
      if (el >= opts.durationMs || st.written >= opts.total) { st.running = false; st.endAt = performance.now(); return }
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
    return 'started'
  }
  window.__writerState = () => {
    const st = window.__st.w || {}
    return JSON.stringify({
      written: st.written || 0,
      running: !!st.running,
      elapsed: st.t0 ? performance.now() - st.t0 : -1,
      bufLen: window.__bufLen()
    })
  }

  // ---- 切轨（页内等轨到位，毫秒级） ----
  window.__switchTo = async want => {
    const t0 = performance.now()
    window.store.updateConfig({ terminalDecorationHighlight: want === 'deco' })
    for (let i = 0; i < 900; i++) {
      const a = window.__inst() && window.__inst().highlightAddon
      const ok = a && (want === 'deco' ? (a.entries instanceof Map) : (typeof a.highlightChunk === 'function'))
      if (ok) return JSON.stringify({ ok: true, ms: performance.now() - t0, frames: i })
      await window.__rafWait(1)
    }
    return JSON.stringify({ ok: false, ms: performance.now() - t0 })
  }

  // 当前页所有 tab
  window.__tabList = () => window.store.tabs.map(t => ({
    id: t.id,
    title: t.title,
    type: t.type,
    mounted: !!window.refs.get('term-' + t.id)
  }))

  // 每个 tab 的 deco flush 计数（无 deco 轨记 -1）
  window.__flushCounts = () => {
    const out = {}
    for (const tab of window.store.tabs) {
      const inst = window.refs.get('term-' + tab.id)
      const a = inst && inst.highlightAddon
      out[tab.id] = a && a.__stFlushes ? a.__stFlushes.length : (a && a.entries instanceof Map ? -2 : -1)
    }
    return JSON.stringify(out)
  }
  window.__patchAllTabs = () => {
    const out = {}
    for (const tab of window.store.tabs) {
      const inst = window.refs.get('term-' + tab.id)
      const a = inst && inst.highlightAddon
      if (!a) { out[tab.id] = 'no-addon'; continue }
      const savedK = window.__k
      window.__k = { id: tab.id }
      out[tab.id] = window.__patchTrack()
      window.__k = savedK
    }
    return JSON.stringify(out)
  }

  // 活动 tab 的真实文字 span 颜色（分组后取 computed color）
  window.__activeSpans = () => {
    const wrap = document.querySelector('.term-wrap:not(.terminal-not-active)')
    if (!wrap) return JSON.stringify({ ok: false, why: 'no-active-wrap' })
    const rows = Array.from(wrap.querySelectorAll('.xterm-rows > div'))
    const segs = []
    rows.forEach((row, ri) => {
      let cur = null
      for (const sp of Array.from(row.children)) {
        if (sp.tagName !== 'SPAN') continue
        const txt = sp.textContent || ''
        if (!txt) continue
        const c = getComputedStyle(sp).color
        if (cur && cur.color === c) cur.text += txt
        else { cur = { text: txt, color: c, row: ri }; segs.push(cur) }
      }
    })
    const has = (text, color) => segs.some(s => s.text === text && s.color === color)
    return JSON.stringify({
      ok: true,
      spanCount: wrap.querySelectorAll('.xterm-rows span').length,
      error: has('ERROR', 'rgb(255, 85, 85)'),
      ip: has('10.1.2.3', 'rgb(0, 255, 170)'),
      warn: has('WARN', 'rgb(255, 255, 85)'),
      activeRows: rows.length
    })
  }
  // 活动 tab「已出画面」判据：DOM 渲染器看 .xterm-rows > div；WebGL 看 canvas
  // （WebGL 层根本没有文字 div，用 rows 数会永远 0 → 切换轮询空转 120 帧）。
  window.__isWebgl = () => !!document.querySelector('.xterm-screen canvas')
  window.__activeGridRows = () => {
    const wrap = document.querySelector('.term-wrap:not(.terminal-not-active)')
    if (!wrap) return -1
    return window.__isWebgl()
      ? wrap.querySelectorAll('canvas').length
      : wrap.querySelectorAll('.xterm-rows > div').length
  }
  // 轨内证据：WebGL 层没有文字 span，改看 deco entries / stream 已扫描行数
  window.__trackEvidence = () => {
    const inst = window.__inst()
    const a = inst && inst.highlightAddon
    if (!a) return JSON.stringify({ kind: 'none' })
    if (a.entries instanceof Map) return JSON.stringify({ kind: 'deco', entries: a.entries.size })
    return JSON.stringify({ kind: 'stream', writes: (a.__stWrites || []).length, lines: (a.__stWrites || []).reduce((s, x) => s + x.lines, 0) })
  }

  // 切 tab 并在页内等 React 提交（旧 wrap 摘掉 terminal-not-active、新 wrap 有行），
  // 避免 Node 侧 30ms 轮询把切换耗时算成轮询间隔。
  window.__activate = async id => {
    const t0 = performance.now()
    window.store.changeActiveTabId(id)
    let frames = 0
    for (let i = 0; i < 120; i++) {
      await window.__rafWait(1)
      frames++
      const wraps = document.querySelectorAll('.term-wrap:not(.terminal-not-active)')
      if (wraps.length === 1 && window.store.activeTabId === id && window.__activeGridRows() > 0) break
    }
    return JSON.stringify({ ms: performance.now() - t0, frames })
  }

  // 向指定 tab 写入（非活动 tab 也能写；用于「活动 tab 计数器有效性」自证）
  window.__writeToTab = async (id, n, tag) => {
    const inst = window.refs.get('term-' + id)
    const t = inst && inst.attachAddon && inst.attachAddon.term
    if (!t) return 'no-term'
    for (let i = 0; i < n; i++) t.write('ERROR ' + tag + ' ' + i + ' host 10.1.2.3 WARN\\r\\n')
    await window.__rafWait(4)
    return 'written'
  }
  return 'helpers'
})()`

// ---------------- 通用页内片段 ----------------
const RULES = [
  { keyword: 'ERROR', color: '#ff5555', on: true },
  { keyword: '10\\.1\\.2\\.3', color: '#00ffaa', on: true },
  { keyword: 'WARN', color: '#ffff55', on: true }
]

const setUp = (track, scrollback, extra) => `(() => {
  globalThis.__STREAM_OPT_FLAGS__ = ${JSON.stringify(STREAM_OPTS)}
  window.store.updateConfig(Object.assign({
    terminalDecorationHighlight: ${track !== 'stream'},
    rendererType: ${JSON.stringify(RENDERER === 'webgl' ? 'webGL' : 'dom')},
    scrollback: ${scrollback},
    keywords: ${JSON.stringify(track === 'off' ? [] : RULES)}
  }, ${JSON.stringify(extra || {})}))
  return 'config-applied'
})()`

// off 基线：把 addon 整个摘掉（不只是 keywords=[]），页内自证 track=none。
// 只动运行期实例字段，不改产品源码；dispose 会恢复 term.write / 退订渲染回调，
// 因此这条基线覆盖「终端 + 写驱动 + 渲染」的纯共性成本。
const disposeAddon = `(() => {
  const inst = window.__inst()
  if (!inst) return 'no-inst'
  const a = inst.highlightAddon
  if (a) {
    try { a.dispose() } catch (e) {}
    inst.highlightAddon = null
  }
  return inst.highlightAddon ? 'still-there' : 'off'
})()`
const openTermTab = title => `(() => {
  const store = window.store
  store.tabs.slice().forEach(t => store.delTab(t.id))
  store.addTab({ type: 'local', title: ${JSON.stringify(title)} })
  const id = store.tabs[store.tabs.length - 1].id
  window.__k = { id }
  store.changeActiveTabId(id)
  return id
})()`

const addTermTab = title => `(() => {
  const store = window.store
  store.addTab({ type: 'local', title: ${JSON.stringify(title)} })
  const id = store.tabs[store.tabs.length - 1].id
  window.__k = { id }
  store.changeActiveTabId(id)
  return id
})()`

const termReady = `(() => {
  const inst = window.refs.get('term-' + (window.__k && window.__k.id))
  const addon = inst && inst.attachAddon
  return !!(addon && !addon.disposed && addon.term && addon._socket && addon._socket.readyState === 1)
})()`

const inspectTrack = `(() => {
  const inst = window.refs.get('term-' + (window.__k && window.__k.id))
  const addon = inst && inst.highlightAddon
  const isDeco = !!(addon && addon.entries instanceof Map)
  return JSON.stringify({
    track: addon ? (isDeco ? 'deco' : (typeof addon.highlightChunk === 'function' ? 'stream' : 'none')) : 'none',
    entries: isDeco ? addon.entries.size : -1
  })
})()`

const waitTrack = want => `(() => {
  const inst = window.refs.get('term-' + (window.__k && window.__k.id))
  const addon = inst && inst.highlightAddon
  if (!addon) return false
  return ${want === 'deco'} ? addon.entries instanceof Map : typeof addon.highlightChunk === 'function'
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

const PERF_KEYS = ['TaskDuration', 'ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration']
const perfSnapshot = async cdp => {
  const r = await cdp.call('Performance.getMetrics')
  const out = {}
  for (const m of ((r.result && r.result.metrics) || [])) out[m.name] = m.value
  return out
}
const perfDelta = (before, after) => {
  const d = {}
  for (const k of PERF_KEYS) d[k] = round(((after[k] || 0) - (before[k] || 0)) * 1000, 1)
  return d
}

const waitPageElapsed = async (cdp, t0, target) => {
  for (;;) {
    const el = (await cdp.eval('performance.now()')) - t0
    if (el >= target - 40) return el
    await sleep(Math.min(400, Math.max(60, target - el)))
  }
}

// 建一个干净的单终端 tab 并等轨到位
const freshTerm = async (cdp, track, scrollback, title, extra) => {
  await cdp.eval(setUp(track, scrollback, extra))
  await cdp.eval(openTermTab(title))
  const ready = await waitFor(cdp, termReady, `${title} term ready`, 40000)
  if (!ready) return { ok: false, why: 'term-not-ready' }
  if (track === 'off') {
    // 基线：不建高亮轨（config 已给空关键字，这里再把 addon dispose 掉）
    const r = await cdp.eval(disposeAddon)
    const mem0 = await cdp.jeval('window.__mem()')
    if (r !== 'off' || mem0.track !== 'none') {
      return { ok: false, why: 'off-baseline-not-clean', r, track: mem0.track }
    }
  } else {
    const got = await waitFor(cdp, waitTrack(track), `${title} track ${track}`, 20000)
    if (!got) return { ok: false, why: 'track-not-applied', track: await cdp.jeval(inspectTrack) }
  }
  const trackPatch = await cdp.eval('window.__patchTrack()')
  const mem = await cdp.jeval('window.__mem()')
  // 回读窗口内实际生效的 A/B 开关（null = 未注入，走默认全 false）
  const streamOpts = await cdp.jeval(`
    (() => {
      const inst = window.__inst()
      const a = inst && inst.highlightAddon
      return JSON.stringify(a && a._opt ? { ...a._opt } : null)
    })()
  `)
  return { ok: true, trackPatch, mem, streamOpts }
}

// ---------------- S1 持续输出 ----------------
const runS1 = async (cdp, track) => {
  const key = `S1/${track}`
  const cfg = SIZE.s1
  const out = { config: cfg, phases: [], tail: [], track }
  const t = await freshTerm(cdp, track, cfg.scrollback, `s1-${track}`)
  if (!t.ok) { skip('C1-0', `S1 就绪 (${track})`, JSON.stringify(t)); return null }
  out.trackPatch = t.trackPatch
  out.streamOpts = t.streamOpts
  out.cols = t.mem.cols
  if (t.mem.cols < 120) console.log('  WARN cols=' + t.mem.cols + '（长行可能换行）')

  // 预热：写 100 行 + 静置
  await cdp.eval('(async () => { const t = window.__t(); for (let i = 0; i < 100; i++) t.write(\'ERROR warmup \' + i + \'\\r\\n\'); return \'ok\' })()')
  await sleep(WARMUP_MS)
  await cdp.eval('window.__resetObs()')
  await cdp.eval('window.__patchTrack()')

  const total1 = Math.floor(cfg.rate * cfg.durationMs / 1000)
  mark(`s1:${track}:write-begin`)
  const t0 = await cdp.eval('performance.now()')
  await cdp.eval(`window.__startWriter(${JSON.stringify({
    rate: cfg.rate, total: total1, durationMs: cfg.durationMs, lineLen: 60, startIndex: 0
  })})`)

  let prevSnap = await perfSnapshot(cdp)
  let prevTs = t0
  for (const p of cfg.points) {
    await waitPageElapsed(cdp, t0, p)
    const snap = await perfSnapshot(cdp)
    const now = await cdp.eval('performance.now()')
    const mem = await cdp.jeval('window.__mem()')
    const obs = await cdp.jeval(`window.__obs(${prevTs}, ${now})`)
    const st = await cdp.jeval(`window.__trackStats(${prevTs}, ${now})`)
    const ws = await cdp.jeval('window.__writerState()')
    out.phases.push({
      at: p,
      wall: round(now - t0, 0),
      written: ws.written,
      cpuMs: perfDelta(prevSnap, snap),
      mem,
      obs,
      trackStats: st
    })
    prevSnap = snap
    prevTs = now
  }
  mark(`s1:${track}:write-end`)
  const endWrite = await cdp.jeval('window.__writerState()')
  out.writePhase = { requested: total1, ...endWrite }
  await cdp.eval('window.__drain()')
  await sleep(1000)
  out.afterFirst = await cdp.jeval('window.__mem()')
  await cdp.shot(path.join(SHOT_DIR, `${RENDERER}-${track}-s1-60s.png`))

  // 判据 C1-1 的第一半：60s 内是否把 scrollback 打满（capExpected = min(scrollback+1, 总行数+1)）
  const lens = out.phases.map(x => x.mem.bufLen)
  const capExpected = Math.min(cfg.scrollback + 1, total1 + 1)
  const capReached = lens.length > 0 && lens[lens.length - 1] >= capExpected - 1
  out.capExpected = capExpected
  out.capReached = capReached

  // 续跑 20s
  mark(`s1:${track}:tail-begin`)
  const tailStart = await cdp.eval('performance.now()')
  const total2 = Math.floor(cfg.rate * cfg.tailMs / 1000)
  await cdp.eval(`window.__startWriter(${JSON.stringify({
    rate: cfg.rate, total: total2, durationMs: cfg.tailMs, lineLen: 60, startIndex: total1
  })})`)
  let pSnap = await perfSnapshot(cdp)
  let pTs = tailStart
  for (const p of cfg.tailPoints) {
    await waitPageElapsed(cdp, tailStart, p)
    const snap = await perfSnapshot(cdp)
    const now = await cdp.eval('performance.now()')
    // 续跑期每次采样前强制 GC：usedJSHeapSize 是会话累计值，不 GC 无法区分
    // 「未回收的临时垃圾」与「真增长」；GC 后堆才是有意义的稳态口径。
    await cdp.call('HeapProfiler.collectGarbage').catch(() => {})
    out.tail.push({
      at: p,
      wall: round(now - tailStart, 0),
      cpuMs: perfDelta(pSnap, snap),
      mem: await cdp.jeval('window.__mem()'),
      obs: await cdp.jeval(`window.__obs(${pTs}, ${now})`),
      trackStats: await cdp.jeval(`window.__trackStats(${pTs}, ${now})`)
    })
    pSnap = snap
    pTs = now
  }
  await cdp.eval('window.__drain()')
  await sleep(800)
  out.afterTail = await cdp.jeval('window.__mem()')
  mark(`s1:${track}:tail-end`)

  // 判据 C1-1：60s 内打满 scrollback，且触顶后的续跑期长度恒定（末两点相等）
  const tailLens = out.tail.map(x => x.mem.bufLen)
  const tailStable = tailLens.length >= 2 &&
    tailLens[tailLens.length - 1] === tailLens[tailLens.length - 2] &&
    tailLens[tailLens.length - 1] > 0
  out.tailLens = tailLens
  check('C1-1', `S1 ${track}: 60s 内 buffer 触顶，续跑 20s 长度恒定`,
    capReached && tailStable,
    { bufLenSeries: lens, tailLens, capExpected, capReached, tailStable, scrollback: cfg.scrollback })

  // 判据 C1-2：续跑期堆不单调增长（末两点差 ≤ 5MB）
  const tailHeaps = out.tail.map(x => x.mem.heap)
  const deltaTail = tailHeaps.length >= 2
    ? round((tailHeaps[tailHeaps.length - 1] - tailHeaps[tailHeaps.length - 2]) / 1048576)
    : -1
  check('C1-2', `S1 ${track}: 触顶续跑堆不单调增长（末两点差 ≤ 5MB）`,
    deltaTail <= 5, { tailHeapsMB: tailHeaps.map(h => round(h / 1048576)), deltaMB: deltaTail })
  check('C1-3', `S1 ${track}: 无未捕获异常`, cdp.exceptions.length === 0, { exceptions: cdp.exceptions.length })

  data[key] = out
  return out
}

// ---------------- S2 10MB 中途双切 ----------------
const runS2 = async (cdp, fromTrack) => {
  const key = `S2/${fromTrack}`
  const cfg = SIZE.s2
  const out = { config: cfg, fromTrack, switches: [], windows: [] }
  const t = await freshTerm(cdp, fromTrack, cfg.scrollback, `s2-${fromTrack}`)
  if (!t.ok) { skip('C2-0', `S2 就绪 (${fromTrack})`, JSON.stringify(t)); return null }
  out.cols = t.mem.cols
  if (t.mem.cols < 120) {
    skip('C2-0b', `S2 ${fromTrack}: 终端列数足够（防长行换行破坏逐行校验）`, `cols=${t.mem.cols} < 120`)
    return null
  }
  await cdp.eval('(async () => { const t = window.__t(); for (let i = 0; i < 100; i++) t.write(\'ERROR warmup \' + i + \'\\r\\n\'); return \'ok\' })()')
  await sleep(WARMUP_MS)
  await cdp.eval('window.__resetObs()')
  await cdp.eval('window.__patchTrack()')

  const N = cfg.total
  const p30 = Math.floor(N * 0.3)
  const p70 = Math.floor(N * 0.7)
  const chunk = cfg.chunk
  const win = async (label, fn) => {
    const snap0 = await perfSnapshot(cdp)
    const ts0 = await cdp.eval('performance.now()')
    const r = await fn()
    const ts1 = await cdp.eval('performance.now()')
    const snap1 = await perfSnapshot(cdp)
    const obs = await cdp.jeval(`window.__obs(${ts0}, ${ts1})`)
    out.windows.push({ label, wall: round(ts1 - ts0, 0), cpuMs: perfDelta(snap0, snap1), obs, result: r })
    return r
  }

  // 30% 切到「另一条轨」，70% 切回来：fromTrack=deco 时第一次真切 deco→stream。
  const mid = fromTrack === 'deco' ? 'stream' : 'deco'
  await win('write-0-30%', async () => cdp.jeval(`window.__writeRange(0, ${p30}, ${chunk}, 's2')`))
  out.switches.push(await win(`switch-${fromTrack}->${mid}`, async () => {
    const r = await cdp.jeval(`window.__switchTo('${mid}')`)
    await cdp.eval('window.__patchTrack()')
    return r
  }))
  await win('write-30-70%', async () => cdp.jeval(`window.__writeRange(${p30}, ${p70}, ${chunk}, 's2')`))
  out.switches.push(await win(`switch-${mid}->${fromTrack}`, async () => {
    const r = await cdp.jeval(`window.__switchTo('${fromTrack}')`)
    await cdp.eval('window.__patchTrack()')
    return r
  }))
  await win('write-70-100%', async () => cdp.jeval(`window.__writeRange(${p70}, ${N}, ${chunk}, 's2')`))
  await win('drain', async () => ({ drain: await cdp.eval('window.__drain()') }))
  await sleep(1500)

  const verify = await cdp.jeval(`(() => {
    const b = window.__buf()
    if (!b) return JSON.stringify({ ok: false })
    const idx = []
    let bad = 0
    let firstBad = null
    let gaps = 0
    let prev = -1
    for (let y = 0; y < b.length; y++) {
      const l = b.getLine(y)
      if (!l) continue
      const s = l.translateToString(true)
      const m = /^S2 (\\d+) /.exec(s)
      if (!m) continue
      const i = Number(m[1])
      if (prev >= 0 && i !== prev + 1) gaps++
      prev = i
      idx.push(i)
      const exp = window.__genLine('s2', i)
      if (s !== exp) { bad++; if (!firstBad) firstBad = { i, got: s.slice(0, 60), exp: exp.slice(0, 60) } }
    }
    return JSON.stringify({
      ok: true,
      n: idx.length,
      first: idx[0],
      last: idx[idx.length - 1],
      gaps,
      bad,
      firstBad,
      bytesRetained: idx.reduce((a, i) => a + window.__genLine('s2', i).length + 2, 0),
      bufLen: b.length,
      expectedTotalBytes: ${N} * (100 + 2)
    })
  })()`)
  out.verify = verify
  out.after = await cdp.jeval('window.__mem()')
  await cdp.shot(path.join(SHOT_DIR, `${RENDERER}-${fromTrack}-s2-done.png`))

  const expectedRetained = Math.min(N, cfg.scrollback)
  check('C2-1', `S2 ${fromTrack}: 保留窗口内逐行字节完全一致（无损坏行）`,
    verify.ok && verify.bad === 0 && verify.n >= expectedRetained * 0.98,
    { n: verify.n, expectedRetained, bad: verify.bad, firstBad: verify.firstBad })
  check('C2-2', `S2 ${fromTrack}: 保留行号连续（无丢行/重行）`,
    verify.ok && verify.gaps === 0 && verify.last === N - 1,
    { first: verify.first, last: verify.last, gaps: verify.gaps, expectedLast: N - 1 })
  check('C2-4', `S2 ${fromTrack}: 两次切轨均到达目标轨`,
    out.switches.length === 2 && out.switches.every(s => s && s.ok),
    out.switches.map(s => ({ ms: s && s.ms, ok: s && s.ok })))
  check('C2-3', `S2 ${fromTrack}: 全程无未捕获异常`, cdp.exceptions.length === 0,
    { exceptions: cdp.exceptions.length })
  data[key] = out
  return out
}

// ---------------- S3 5 tab 轮转 ----------------
const runS3 = async (cdp, track) => {
  const key = `S3/${track}`
  const cfg = SIZE.s3
  const out = { config: cfg, switches: [], idle: null }
  // 清掉上一个场景（S2）留下的 tab：否则 5 tab 的内存/DOM 汇总会把它算进来
  await resetTabs(cdp)
  await sleep(600)
  await cdp.eval(setUp(track, cfg.scrollback))
  // 建 N 个 tab，各写 lines 行
  out.tabs = []
  for (let k = 0; k < cfg.tabs; k++) {
    const id = await cdp.eval(addTermTab(`s3-${track}-${k}`))
    const ready = await waitFor(cdp, termReady, `s3 tab${k} ready`, 40000)
    if (!ready) { skip('C3-0', `S3 ${track}: tab${k} 就绪`, 'term-not-ready'); return null }
    if (track === 'off') {
      await cdp.eval(disposeAddon)
    } else {
      await waitFor(cdp, waitTrack(track), `s3 tab${k} track`, 20000)
    }
    const w = await cdp.jeval(`window.__writeRange(0, ${cfg.lines}, ${cfg.chunk}, 's3')`)
    out.tabs.push({ id, title: `s3-${track}-${k}`, write: w })
  }
  // 打桩所有 tab
  out.patch = await cdp.jeval('window.__patchAllTabs()')
  await sleep(1200)
  const tabIds = out.tabs.map(t => t.id)
  const before = await cdp.jeval('window.__flushCounts()')
  const heapBefore = (await cdp.jeval('window.__mem()')).heap
  const tsRotate = await cdp.eval('performance.now()')
  const snapStart = await perfSnapshot(cdp)

  // 轮转 rotations 次
  for (let i = 0; i < cfg.rotations; i++) {
    const id = tabIds[i % tabIds.length]
    const r = await cdp.jeval(`window.__activate(${JSON.stringify(id)})`)
    const rows = await cdp.eval('window.__activeGridRows()')
    out.switches.push({ i, id, ms: r.ms, frames: r.frames, rows, renderOk: rows > 0 })
  }
  const snapEnd = await perfSnapshot(cdp)
  out.rotateCpu = perfDelta(snapStart, snapEnd)
  out.rotateObs = await cdp.jeval(`window.__obs(${tsRotate}, performance.now())`)
  out.before = before

  // 停到 tab0，静置 3s 看非活动 tab 是否还在 flush
  await cdp.eval(`window.store.changeActiveTabId(${JSON.stringify(tabIds[0])})`)
  await sleep(1200)
  const c1 = await cdp.jeval('window.__flushCounts()')
  const tsIdle = await cdp.eval('performance.now()')
  const snapIdle = await perfSnapshot(cdp)
  await sleep(3000)
  const c2 = await cdp.jeval('window.__flushCounts()')
  const snapIdle2 = await perfSnapshot(cdp)
  const idleCpu = perfDelta(snapIdle, snapIdle2)
  const idleObs = await cdp.jeval(`window.__obs(${tsIdle}, performance.now())`)
  const deltas = {}
  for (const id of Object.keys(c2)) {
    const a = c1[id] === undefined ? 0 : c1[id]
    deltas[id] = a >= 0 && c2[id] >= 0 ? c2[id] - a : null
  }
  out.idle = { before: c1, after: c2, deltas, cpu: idleCpu, obs: idleObs, activeId: tabIds[0] }

  // 向活动 tab 写 200 行，验证计数器有效（deco 轨必须涨）
  await cdp.eval(`window.__writeToTab(${JSON.stringify(tabIds[0])}, 200, 'idle-probe')`)
  await sleep(700)
  const c3 = await cdp.jeval('window.__flushCounts()')
  out.idle.afterWrite = c3
  out.idle.activeDeltaAfterWrite = (c3[tabIds[0]] >= 0 && c2[tabIds[0]] >= 0)
    ? c3[tabIds[0]] - c2[tabIds[0]]
    : null

  // 汇总
  const memAll = await cdp.jeval(`(() => {
    const t = window.store.tabs.map(tb => {
      const inst = window.refs.get('term-' + tb.id)
      const term = inst && inst.attachAddon && inst.attachAddon.term
      const addon = inst && inst.highlightAddon
      return {
        title: tb.title,
        bufLen: term ? term.buffer.active.length : -1,
        decoEntries: addon && addon.entries instanceof Map ? addon.entries.size : -1,
        decoDom: inst && inst.el ? inst.el.querySelectorAll('.xterm-decoration').length : -1
      }
    })
    return JSON.stringify({ heap: window.__heap(), dom: window.__domN(), tabs: t })
  })()`)
  out.memAll = memAll
  out.heapDeltaMB = round((memAll.heap - heapBefore) / 1048576)
  const span = await cdp.jeval('window.__activeSpans()')
  out.activeSpans = span
  await cdp.shot(path.join(SHOT_DIR, `${RENDERER}-${track}-s3-tab0.png`))

  const switchMs = out.switches.map(s => s.ms)
  out.switchMs = { med: round(median(switchMs)), p95: round(pct(switchMs, 0.95)), max: round(Math.max(...switchMs)) }

  // 判据
  check('C3-3', `S3 ${track}: 20 次轮转无未捕获异常`, cdp.exceptions.length === 0,
    { exceptions: cdp.exceptions.length })
  // WebGL：canvas 渲染层没有文字 span，computed color 读不到 → 用轨内证据替代，
  // 并在判据名与 detail 里写明（不把「没测」说成「测过」）。
  await cdp.eval(`window.__k = { id: ${JSON.stringify(tabIds[0])} }`)
  const evidence = await cdp.jeval('window.__trackEvidence()')
  out.evidence = evidence
  out.pixels = null
  if (track === 'off') {
    skip('C3-1', `S3 ${track}: 切回活动 tab 后高亮着色`, 'off 基线无高亮通道（只采切 tab 成本/内存）')
  } else if (RENDERER === 'webgl') {
    // WebGL 层没有文字 span → 换成 canvas 像素采样（截 .xterm-screen 数主题色像素）
    const px = await shotPixels(cdp, path.join(SHOT_DIR, `${RENDERER}-${track}-s3-pixels.png`))
    out.pixels = px
    const mechOk = evidence.kind === track && (track === 'deco' ? evidence.entries > 0 : evidence.writes > 0)
    if (!px.ok) {
      skip('C3-1', `S3 ${track}: 切回活动 tab 后高亮着色（WebGL 像素采样）`,
        `SKIP: WebGL 像素级着色未验证（${px.why}；DOM span 不可用）`)
    } else {
      check('C3-1', `S3 ${track}: 切回活动 tab 后高亮着色（WebGL canvas 像素采样，非 span）`,
        mechOk && px.error > 0 && px.ip > 0 && px.warn > 0,
        { evidence, px: { error: px.error, ip: px.ip, warn: px.warn }, activeRows: span.activeRows })
    }
  } else {
    const px = await shotPixels(cdp, path.join(SHOT_DIR, `${RENDERER}-${track}-s3-pixels.png`))
    out.pixels = px
    check('C3-1', `S3 ${track}: 切回活动 tab 后真实文字 span 颜色正确（DOM，附像素交叉验证）`,
      span.ok && span.error && span.ip && span.warn &&
      (!px.ok || (px.error > 0 && px.ip > 0 && px.warn > 0)),
      { spans: span, px: px.ok ? { error: px.error, ip: px.ip, warn: px.warn } : px.why })
  }
  if (track === 'off') {
    skip('C3-2', `S3 ${track}: 非活动 tab 静置不扫描`, 'off 基线无 addon，无 flush 计数器可观测')
  } else if (track === 'deco') {
    const inactive = Object.entries(deltas).filter(([id]) => id !== tabIds[0])
    const maxIdleDelta = inactive.reduce((m, [, v]) => v === null ? m : Math.max(m, v), 0)
    check('C3-2', 'S3 deco: 非活动 tab 静置 3s 的 flush 增量为 0（不持续扫描）',
      inactive.length > 0 && inactive.every(([, v]) => v === 0) &&
      out.idle.activeDeltaAfterWrite > 0,
      { deltas, activeDeltaAfterWrite: out.idle.activeDeltaAfterWrite, maxIdleDelta })
  } else {
    skip('C3-2', `S3 ${track}: 非活动 tab 静默判据（deco 专有）`,
      'stream 无 flush 计数器；以 idle CPU 观测代替（见 data）')
  }
  data[key] = out
  return out
}

// ---------------- S4 10000 行回滚 ----------------
const runS4 = async (cdp, track) => {
  const key = `S4/${track}`
  const cfg = SIZE.s4
  const out = { config: cfg, appendFull: null, appendEarly: null }
  const t = await freshTerm(cdp, track, cfg.scrollback, `s4-${track}`)
  if (!t.ok) { skip('C4-0', `S4 就绪 (${track})`, JSON.stringify(t)); return null }
  out.cols = t.mem.cols
  // 先量「未满缓冲」下追加 2000 行（作为 (c) 的对照）
  await cdp.eval('(async () => { const t = window.__t(); for (let i = 0; i < 100; i++) t.write(\'ERROR warmup \' + i + \'\\r\\n\'); return \'ok\' })()')
  await sleep(WARMUP_MS)
  await cdp.eval('window.__patchTrack()')
  {
    mark(`s4:${track}:early-begin`)
    const snap0 = await perfSnapshot(cdp)
    const ts0 = await cdp.eval('performance.now()')
    const w = await cdp.jeval(`window.__writeRange(0, ${cfg.append}, ${cfg.chunk}, 's4app')`)
    await cdp.eval('window.__drain()')
    // 与「满缓冲追加」用同一 settle（1.2s）：CPU 窗口长度必须一致，否则 C4-3 不公平
    await sleep(1200)
    const ts1 = await cdp.eval('performance.now()')
    const snap1 = await perfSnapshot(cdp)
    mark(`s4:${track}:early-end`)
    out.appendEarly = {
      write: w,
      cpuMs: perfDelta(snap0, snap1),
      obs: await cdp.jeval(`window.__obs(${ts0}, ${ts1})`),
      trackStats: await cdp.jeval(`window.__trackStats(${ts0}, ${ts1})`),
      mem: await cdp.jeval('window.__mem()')
    }
  }
  // 灌满到 fill 行（触顶）
  const fillFrom = cfg.append
  const w = await cdp.jeval(`window.__writeRange(${fillFrom}, ${cfg.fill}, ${cfg.chunk}, 's4fill')`)
  await cdp.eval('window.__drain()')
  await sleep(1200)
  out.fill = { write: w, mem: await cdp.jeval('window.__mem()') }
  await cdp.eval('window.__patchTrack()')

  // (a) 底部 → 顶部
  {
    const snap0 = await perfSnapshot(cdp)
    const ts0 = await cdp.eval('performance.now()')
    const r = await cdp.jeval(`(async () => {
      const t = window.__t()
      t.scrollToBottom()
      await window.__rafWait(2)
      const t0 = performance.now()
      t.scrollToTop()
      await window.__rafWait(2)
      const b = window.__buf()
      return JSON.stringify({ ms: performance.now() - t0, viewportY: b.viewportY, baseY: b.baseY })
    })()`)
    const ts1 = await cdp.eval('performance.now()')
    const snap1 = await perfSnapshot(cdp)
    out.toTop = {
      ...r,
      cpuMs: perfDelta(snap0, snap1),
      obs: await cdp.jeval(`window.__obs(${ts0}, ${ts1})`),
      trackStats: await cdp.jeval(`window.__trackStats(${ts0}, ${ts1})`)
    }
    await cdp.shot(path.join(SHOT_DIR, `${RENDERER}-${track}-s4-top.png`))
  }
  // (b) 顶部↔底部往返
  {
    const snap0 = await perfSnapshot(cdp)
    const ts0 = await cdp.eval('performance.now()')
    await cdp.eval(`(async () => {
      const t = window.__t()
      for (let i = 0; i < ${cfg.roundTrips}; i++) {
        t.scrollToTop(); await window.__rafWait(1)
        t.scrollToBottom(); await window.__rafWait(1)
      }
      return 'ok'
    })()`)
    const ts1 = await cdp.eval('performance.now()')
    const snap1 = await perfSnapshot(cdp)
    out.roundTrips = {
      n: cfg.roundTrips,
      cpuMs: perfDelta(snap0, snap1),
      obs: await cdp.jeval(`window.__obs(${ts0}, ${ts1})`),
      trackStats: await cdp.jeval(`window.__trackStats(${ts0}, ${ts1})`)
    }
  }
  // (c) 满缓冲追加
  {
    mark(`s4:${track}:full-begin`)
    const lenBefore = await cdp.eval('window.__bufLen()')
    const snap0 = await perfSnapshot(cdp)
    const ts0 = await cdp.eval('performance.now()')
    const w2 = await cdp.jeval(`window.__writeRange(0, ${cfg.append}, ${cfg.chunk}, 's4app')`)
    await cdp.eval('window.__drain()')
    await sleep(1200)
    const ts1 = await cdp.eval('performance.now()')
    const snap1 = await perfSnapshot(cdp)
    mark(`s4:${track}:full-end`)
    const mem = await cdp.jeval('window.__mem()')
    const cover = await cdp.jeval(`(() => {
      const inst = window.__inst()
      const a = inst && inst.highlightAddon
      const b = window.__buf()
      if (!a) return JSON.stringify({ kind: 'none' })
      if (!(a.entries instanceof Map)) return JSON.stringify({ kind: 'stream' })
      const rows = []
      for (const [m, e] of a.entries) rows.push(Number.isInteger(m.line) ? m.line : e.row)
      const tail = rows.filter(r => r >= b.length - 40)
      return JSON.stringify({ kind: 'deco', entries: a.entries.size, tailEntries: tail.length, bufLen: b.length, maxRow: rows.reduce((m, r) => Math.max(m, r), -1) })
    })()`)
    const spans = await cdp.jeval('window.__activeSpans()')
    out.appendFull = {
      lenBefore,
      lenAfter: mem.bufLen,
      write: w2,
      cpuMs: perfDelta(snap0, snap1),
      obs: await cdp.jeval(`window.__obs(${ts0}, ${ts1})`),
      trackStats: await cdp.jeval(`window.__trackStats(${ts0}, ${ts1})`),
      mem,
      cover,
      spans
    }
    await cdp.shot(path.join(SHOT_DIR, `${RENDERER}-${track}-s4-full-append.png`))

    // C4-1 分 renderer 两条证据链（不改判据强度，只换不可用通道的等价证据）：
    //  - DOM：真实文字 span 的 computed color（强证据，保留）
    //  - WebGL：canvas 像素采样（截 .xterm-screen → 解 PNG → 数主题高亮色像素）
    //  - off  ：基线没有高亮通道，只采 CPU/内存，着色判据记 SKIP
    out.appendFull.pixels = null
    if (track === 'off') {
      skip('C4-1', `S4 ${track}: 满缓冲追加后尾部新行着色`, 'off 基线无高亮通道（只采 CPU/内存/帧）')
    } else if (RENDERER === 'webgl') {
      const px = await shotPixels(cdp, path.join(SHOT_DIR, `${RENDERER}-${track}-s4-pixels.png`))
      out.appendFull.pixels = px
      const mechOk = track === 'deco'
        ? (cover.kind === 'deco' && cover.tailEntries > 0)
        : ((out.appendFull.trackStats.linesSum || 0) >= cfg.append)
      if (!px.ok) {
        skip('C4-1', `S4 ${track}: 满缓冲追加后尾部新行着色（WebGL 像素采样）`,
          `SKIP: WebGL 像素级着色未验证（${px.why}；DOM span 不可用）`)
      } else {
        check('C4-1', `S4 ${track}: 满缓冲追加后尾部新行着色（WebGL canvas 像素采样，非 span）`,
          mechOk && px.error > 0 && px.ip > 0 && px.warn > 0,
          { cover, px: { error: px.error, ip: px.ip, warn: px.warn, clip: px.clip }, mechOk })
      }
    } else {
      const mechOk = track === 'deco'
        ? (cover.kind === 'deco' && cover.tailEntries > 0)
        : ((out.appendFull.trackStats.linesSum || 0) >= cfg.append)
      const px = await shotPixels(cdp, path.join(SHOT_DIR, `${RENDERER}-${track}-s4-pixels.png`))
      out.appendFull.pixels = px
      check('C4-1', `S4 ${track}: 满缓冲追加后尾部新行着色（DOM span + 像素交叉验证）`,
        mechOk && !!(spans.ok && spans.error && spans.ip && spans.warn) &&
        (!px.ok || (px.error > 0 && px.ip > 0 && px.warn > 0)),
        {
          cover,
          spans: { spanCount: spans.spanCount, error: spans.error, ip: spans.ip, warn: spans.warn, activeRows: spans.activeRows },
          px: px.ok ? { error: px.error, ip: px.ip, warn: px.warn } : px.why
        })
    }
    const cpuFull = out.appendFull.cpuMs.TaskDuration
    const cpuEarly = out.appendEarly.cpuMs.TaskDuration
    check('C4-3', `S4 ${track}: 满缓冲追加的 TaskDuration ≤ 未满缓冲同操作 2×`,
      cpuFull <= Math.max(cpuEarly * 2, cpuEarly + 200),
      { cpuFull, cpuEarly })
  }
  check('C4-2', `S4 ${track}: 回滚/追加全程无未捕获异常`, cdp.exceptions.length === 0,
    { exceptions: cdp.exceptions.length })
  data[key] = out
  return out
}

// ---------------- S5 DB 大表 ----------------
const DB_HELPERS = `(() => {
  window.__db = {
    treeNodes: () => [...document.querySelectorAll('.db-tree .ant-tree-treenode')].map(n => {
      const c = n.querySelector('.ant-tree-node-content-wrapper')
      return { text: c ? (c.innerText || '').trim() : '', open: !!n.querySelector('.ant-tree-switcher_open') }
    }),
    toggle: text => {
      const rows = [...document.querySelectorAll('.db-tree .ant-tree-treenode')]
      const row = rows.find(n => {
        const c = n.querySelector('.ant-tree-node-content-wrapper')
        return c && (c.innerText || '').trim().indexOf(text) >= 0
      })
      if (!row) return 'not-found'
      const sw = row.querySelector('.ant-tree-switcher')
      if (!sw) return 'no-switcher'
      sw.click()
      return 'toggled'
    },
    toggleFirst: () => {
      const sw = document.querySelector('.db-tree .ant-tree-treenode .ant-tree-switcher')
      if (!sw) return 'none'
      sw.click()
      return 'toggled'
    },
    click: text => {
      const rows = [...document.querySelectorAll('.db-tree .ant-tree-treenode')]
      const row = rows.find(n => {
        const c = n.querySelector('.ant-tree-node-content-wrapper')
        return c && (c.innerText || '').trim().indexOf(text) >= 0
      })
      if (!row) return 'not-found'
      const c = row.querySelector('.ant-tree-node-content-wrapper')
      c.scrollIntoView({ block: 'center' })
      c.click()
      return 'clicked'
    },
    gridRows: () => document.querySelectorAll('.db-grid-table .ant-table-row').length,
    headCols: () => [...document.querySelectorAll('.db-grid-table .ant-table-thead th')].map(th => (th.innerText || '').trim()),
    // 虚拟表格的单元格可能是 <td> 也可能是 <div class="ant-table-cell">（antd 6 虚拟行），
    // 一律按「行内第一个单元格」取，不写死标签。
    rowCells: () => {
      const r = document.querySelector('.db-grid-table .ant-table-row')
      if (!r) return []
      return [...r.querySelectorAll('td, .ant-table-cell')]
    },
    firstCell: () => {
      // 第一格是行选择 checkbox（textContent 为空），取第一个非空单元格的文本
      const cells = window.__db.rowCells()
      for (const c of cells) {
        const t = (c.textContent || '').trim()
        if (t) return t.slice(0, 120)
      }
      return ''
    },
    firstRowText: () => {
      const cells = window.__db.rowCells()
      return cells.map(c => (c.textContent || '').trim()).join(' | ').slice(0, 200)
    },
    cellCount: () => window.__db.rowCells().length,
    dumpRow: () => {
      const r = document.querySelector('.db-grid-table .ant-table-row')
      return r ? r.outerHTML.slice(0, 1200) : ''
    },
    scrollBox: () => {
      const cands = [...document.querySelectorAll('.db-grid-table *')]
        .filter(e => e.scrollHeight > e.clientHeight + 50 && e.clientHeight > 100)
      const el = cands[0]
      if (!el) return null
      return { cls: el.className, sh: el.scrollHeight, ch: el.clientHeight }
    },
    scroll: async (steps) => {
      const cands = [...document.querySelectorAll('.db-grid-table *')]
        .filter(e => e.scrollHeight > e.clientHeight + 50 && e.clientHeight > 100)
      const el = cands[0]
      // 20 行 × 200KB 的表装得下视口时没有滚动条：记 noScroll 而不是失败
      if (!el) return JSON.stringify({ ok: true, noScroll: true })
      const t0 = performance.now()
      for (let i = 0; i < steps; i++) {
        el.scrollTop = el.scrollHeight
        await window.__rafWait(2)
        el.scrollTop = 0
        await window.__rafWait(2)
      }
      return JSON.stringify({ ok: true, ms: performance.now() - t0, cls: el.className, sh: el.scrollHeight, ch: el.clientHeight })
    },
    nextPage: () => {
      const btns = [...document.querySelectorAll('.db-grid-pager button')]
      if (btns.length < 2) return 'no-pager'
      if (btns[1].disabled) return 'disabled'
      btns[1].click()
      return 'clicked'
    },
    pagerText: () => {
      const el = document.querySelector('.db-grid-page-no')
      return el ? (el.innerText || '').trim() : ''
    },
    // 服务端给的近似总行数 / 本页行数文案（db-session.jsx:2697-2725 的 .db-grid-total）。
    // 这里只做原样留证，解析交给 totalRows。
    totalText: () => {
      const el = document.querySelector('.db-grid-total')
      return el ? (el.innerText || '').replace(/\\s+/g, ' ').trim() : ''
    },
    // 「本页 N 行」之外的总数：取文案里最后一个数字（页行数在前、总数在后）。
    // 过滤/翻页后这个数字不变 → 没有重新 COUNT，说明过滤是页内前端过滤。
    totalRows: () => {
      const nums = (window.__db.totalText() || '').match(/\\d+/g) || []
      return nums.length ? Number(nums[nums.length - 1]) : -1
    },
    // 分页器上的页码标签（服务端估算总页数派生的窗口：1 2 3 … 末页）
    pageTags: () => [...document.querySelectorAll('.db-grid-pager button')]
      .map(b => (b.innerText || '').trim()).filter(Boolean),
    // 「精确」按钮：走 COUNT(*)，是这一屏唯一能拿到「服务端真实总行数」的入口
    // （sqlite 适配器不回 totalRows，所以近似总数文案不出现，db-session.jsx:2742）。
    clickExact: () => {
      const b = document.querySelector('.db-exact-btn')
      if (!b) return 'no-btn'
      b.click()
      return 'clicked'
    },
    // 真正的数据行：第一格是数字 id 的行（虚拟表格里还有表头/测量行，
    // 它们的首格是 "id" 或空串，不能算进"当前渲染了几行数据"）。
    dataRowEls: () => [...document.querySelectorAll('.db-grid-table .ant-table-row')].filter(r => {
      const cells = [...r.querySelectorAll('td, .ant-table-cell')].map(c => (c.textContent || '').trim())
      const first = cells.find(t => t)
      return !!first && /^\\d+$/.test(first)
    }),
    dataRows: () => window.__db.dataRowEls().length,
    // 当前实际渲染在 DOM 里的数据行文本（过滤后行数会下降）
    rowTexts: () => window.__db.dataRowEls().map(r => (r.textContent || '').trim().slice(0, 160)),
    sortBy: idx => {
      const ths = [...document.querySelectorAll('.db-grid-table .ant-table-thead th')]
      if (!ths[idx]) return 'no-th'
      const th = ths[idx]
      const deep = th.querySelector('.ant-table-column-sorters, .db-col-head, div') || th
      deep.click()
      return 'clicked:' + (deep.className || deep.tagName)
    },
    filter: v => {
      const el = document.querySelector('input.db-page-filter') ||
        document.querySelector('.db-page-filter input')
      if (!el) return 'no-input'
      const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      set.call(el, v)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      return 'set'
    },
    filterCount: () => {
      const el = document.querySelector('.db-page-filter-count')
      return el ? (el.innerText || '').trim() : ''
    },
    clickPayloadCell: prefix => {
      const cells = [...document.querySelectorAll('.db-grid-table .ant-table-row td, .db-grid-table .ant-table-row .ant-table-cell')]
      const cell = cells.find(x => (x.textContent || '').trim().indexOf(prefix) === 0)
      if (!cell) return 'not-found'
      cell.scrollIntoView({ block: 'center' })
      cell.click()
      return 'clicked'
    },
    valuePane: () => {
      const p = document.querySelector('.db-value-pane')
      if (!p) return JSON.stringify({ open: false })
      const pre = p.querySelector('.db-value-pane-pre')
      const txt = pre ? pre.textContent || '' : ''
      return JSON.stringify({
        open: true,
        len: txt.length,
        kwSpans: p.querySelectorAll('.db-kw').length,
        head: txt.slice(0, 40)
      })
    },
    cellStats: prefix => {
      const cells = [...document.querySelectorAll('.db-grid-table .ant-table-row td, .db-grid-table .ant-table-row .ant-table-cell')]
      const cell = cells.find(x => (x.textContent || '').trim().indexOf(prefix) === 0)
      if (!cell) return JSON.stringify({ found: false, cells: cells.length })
      return JSON.stringify({
        found: true,
        len: (cell.textContent || '').length,
        kwSpans: cell.querySelectorAll('.db-kw').length,
        children: cell.children.length
      })
    },
    gridBox: () => {
      const el = document.querySelector('.db-grid-table')
      if (!el) return JSON.stringify({ found: false })
      const r = el.getBoundingClientRect()
      return JSON.stringify({ found: true, w: Math.round(r.width), h: Math.round(r.height) })
    }
  }
  return 'db-helpers'
})()`

const buildDb = (file, opts) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  try { fs.rmSync(file, { force: true }) } catch (e) {}
  const db = new DatabaseSync(file)
  if (opts.kind === 'big') {
    const cols = ['n1', 'n2', 'n3', 'n4'].map(c => `${c} integer`).join(', ')
    const txt = ['s1', 's2', 's3', 's4'].map(c => `${c} text`).join(', ')
    db.exec(`CREATE TABLE bench_big (id integer primary key, ${cols}, ${txt}, t1 text, t2 text, t3 text, t4 text)`)
    const ins = db.prepare(`INSERT INTO bench_big (id, n1, n2, n3, n4, s1, s2, s3, s4, t1, t2, t3, t4)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    db.exec('BEGIN')
    const tags = ['ERROR', 'WARN', 'INFO', 'DEBUG']
    for (let i = 1; i <= opts.rows; i++) {
      ins.run(i, (i * 7919) % 100000, (i * 104729) % 100000, (i * 1299709) % 100000, (i * 15485863) % 100000,
        'svc-' + (i % 97), 'host-' + (i % 53), 'region-' + (i % 11), 'env-' + (i % 3),
        `${tags[i % 4]} event ${i} host 10.1.2.${i % 255} code ${i % 500}`,
        `${tags[(i + 1) % 4]} detail ${i} retry ${i % 7} path /api/v1/items/${i}`,
        `${tags[(i + 2) % 4]} trace ${i} span ${i % 1000} dur ${i % 500}ms`,
        `payload ${i} ${'k'.repeat(40)} ${tags[i % 4]} done`)
    }
    db.exec('COMMIT')
  } else {
    db.exec('CREATE TABLE bench_blob (id integer primary key, name text, payload text, note text)')
    const ins = db.prepare('INSERT INTO bench_blob (id, name, payload, note) VALUES (?, ?, ?, ?)')
    db.exec('BEGIN')
    for (let i = 1; i <= opts.rows; i++) {
      const head = `PAYLOAD-${i} ERROR host 10.1.2.${i} WARN `
      const body = head + ('lorem-ipsum-dolor-sit-amet ').repeat(Math.ceil((opts.fieldBytes - head.length) / 27))
      ins.run(i, 'blob-' + i, body.slice(0, opts.fieldBytes), 'ERROR note ' + i)
    }
    db.exec('COMMIT')
  }
  db.close()
}

const resetTabs = cdp => cdp.eval(`(() => {
  const s = window.store
  s.tabs.slice().forEach(t => s.delTab(t.id))
  return s.tabs.length
})()`)

const openDbTab = async (cdp, dbFile, title) => {
  return cdp.eval(`(() => {
    const store = window.store
    store.updateConfig({ dbPageSize: ${SIZE.s5.pageSize} })
    store.addTab(Object.assign({
      type: 'database',
      from: 'quick-connect',
      batch: store.currentLayoutBatch
    }, ${JSON.stringify({ title, dbType: 'sqlite', dbFile, readOnly: false, production: false })}))
    const t = store.tabs[store.tabs.length - 1]
    store.changeActiveTabId(t.id)
    return t.id
  })()`)
}

const openDbTable = async (cdp, table, label) => {
  const ready = await waitFor(cdp,
    'document.querySelectorAll(\'.db-tree .ant-tree-treenode\').length > 0 || !!document.querySelector(\'.db-session-error\')',
    `${label} tree`, 60000)
  if (!ready) return { ok: false, stage: 'no-tree' }
  const err = await cdp.eval('!!document.querySelector(\'.db-session-error\')')
  if (err) return { ok: false, stage: 'conn-error', err: await cdp.eval('(document.querySelector(\'.db-session-error\')||{}).innerText') }
  // 展开根节点（sqlite db 节点；文本可能是文件名，直接点第一个 switcher）
  await cdp.eval('window.__db.toggleFirst()')
  await sleep(800)
  if (!(await cdp.eval(`window.__db.treeNodes().some(n => n.text.indexOf(${JSON.stringify(table)}) >= 0)`))) {
    await cdp.eval('window.__db.toggleFirst()')
    await sleep(800)
  }
  const clicked = await cdp.eval(`window.__db.click(${JSON.stringify(table)})`)
  if (clicked !== 'clicked') return { ok: false, stage: 'click:' + clicked, nodes: await cdp.jeval('window.__db.treeNodes()') }
  const grid = await waitFor(cdp, 'window.__db.gridRows() > 0', `${label} grid rows`, 60000, 300)
  if (!grid) return { ok: false, stage: 'grid-not-ready', rows: await cdp.eval('window.__db.gridRows()') }
  await sleep(800)
  return { ok: true }
}

// 点「精确」按钮拿服务端 COUNT(*)：sqlite 适配器不回 grid.totalRows，这是这一屏
// 唯一能拿到「服务端真实总行数」的入口（db-session.jsx:2742 只在该值缺失时渲染按钮）。
const exactTotal = async (cdp, expect, timeout = 40000) => {
  const clicked = await cdp.eval('window.__db.clickExact()')
  if (clicked !== 'clicked') {
    return { clicked, ok: false, value: await cdp.eval('window.__db.totalRows()') }
  }
  const ok = await waitFor(cdp, `window.__db.totalRows() === ${expect}`, `exact count ${expect}`, timeout, 300)
  return {
    clicked,
    ok,
    value: await cdp.eval('window.__db.totalRows()'),
    text: await cdp.eval('window.__db.totalText()')
  }
}

const runS5 = async (cdp) => {
  if (!DatabaseSync) {
    skip('S5', 'S5 sqlite 大表高亮', 'node:sqlite 不可用（需 Node>=22）——跳过')
    return
  }
  const cfg = SIZE.s5
  const dbFile = path.join(process.env.TMPDIR || os.tmpdir(), `electerm-stress-big-${process.pid}.sqlite`)
  const t0 = Date.now()
  buildDb(dbFile, { kind: 'big', rows: cfg.rows })
  const buildMs = Date.now() - t0
  const out = { config: cfg, dbFile: path.basename(dbFile), buildMs, modes: {} }

  for (const mode of ['off', 'on']) {
    const key = `S5/hl-${mode}`
    // 每个模式前清空页签：多棵 db 树同时挂载时 .db-tree 查询会串到别的会话
    await resetTabs(cdp)
    await sleep(600)
    await cdp.eval(`window.store.updateConfig({ keywords: ${JSON.stringify(mode === 'on' ? RULES : [])} })`)
    const openT0 = Date.now()
    const id = await openDbTab(cdp, dbFile, `s5-${mode}`)
    const opened = await openDbTable(cdp, 'bench_big', `S5 ${mode}`)
    if (!opened.ok) {
      skip('C5-1', `S5 hl-${mode}: 打开表`, JSON.stringify(opened))
      data[key] = { openFailed: opened }
      continue
    }
    const openMs = Date.now() - openT0
    const headCols = await cdp.jeval('window.__db.headCols()')
    const dumpRow = await cdp.eval('window.__db.dumpRow()')
    const cells = await cdp.eval('window.__db.cellCount()')
    const rowsPerPage = await cdp.eval('window.__db.gridRows()')
    const dataRows = await cdp.eval('window.__db.dataRows()')
    const serverTotal = await cdp.eval('window.__db.totalRows()')
    const totalTextRaw = await cdp.eval('window.__db.totalText()')
    const ex1 = await exactTotal(cdp, cfg.rows)
    const pagesExpected = Math.ceil(cfg.rows / cfg.pageSize)
    const memAfterOpen = await cdp.jeval('window.__mem()')
    // 5 万行的证据不是「页内 22 行」，而是「服务端 COUNT(*) = 50000」（点"精确"按钮）。
    check('C5-1', `S5 hl-${mode}: 打开 ${cfg.rows}×13（id + 12 业务列）表，服务端 COUNT(*) 匹配`,
      headCols.length >= 12 && cells > 0 && dataRows > 0 && ex1.ok && ex1.value === cfg.rows,
      {
        openMs,
        headCols: headCols.length,
        cells,
        rowsPerPage,
        dataRows,
        exactCount: ex1.value,
        exactText: ex1.text,
        pagesExpected,
        serverTotal,
        totalTextRaw,
        buildMsNotCounted: out.buildMs
      })

    // ② 跨页滚动 500 行（200 + 200 + 100）
    const scrollSnap0 = await perfSnapshot(cdp)
    const scrollTs0 = await cdp.eval('performance.now()')
    const pages = []
    for (let p = 0; p < 3; p++) {
      const s = await cdp.jeval('window.__db.scroll(2)')
      pages.push({
        page: p + 1,
        scroll: s,
        first: await cdp.eval('window.__db.firstCell()'),
        rowText: await cdp.eval('window.__db.firstRowText()'),
        pager: await cdp.eval('window.__db.pagerText()')
      })
      if (p < 2) {
        await cdp.eval('window.__db.nextPage()')
        await sleep(1200)
        pages[pages.length - 1].nextPageRows = await cdp.eval('window.__db.gridRows()')
      }
    }
    const scrollTs1 = await cdp.eval('performance.now()')
    const scrollSnap1 = await perfSnapshot(cdp)
    const scrollCpu = perfDelta(scrollSnap0, scrollSnap1)
    const scrollObs = await cdp.jeval(`window.__obs(${scrollTs0}, ${scrollTs1})`)

    // ③ 排序
    const firstBefore = await cdp.eval('window.__db.firstCell()')
    const sortTs0 = await cdp.eval('performance.now()')
    const sortSnap0 = await perfSnapshot(cdp)
    const sortClick = await cdp.eval('window.__db.sortBy(1)')
    let sorted = false
    for (let i = 0; i < 20; i++) {
      await sleep(400)
      const fc = await cdp.eval('window.__db.firstCell()')
      if (fc !== firstBefore) { sorted = true; break }
    }
    if (!sorted) {
      // 兜底：直接点 th 本体（虚拟表格列头可能把事件挂在 th 上）
      await cdp.eval(`(() => {
        const ths = [...document.querySelectorAll('.db-grid-table .ant-table-thead th')]
        if (ths[1]) ths[1].click()
        return 'th-clicked'
      })()`)
      for (let i = 0; i < 15; i++) {
        await sleep(400)
        const fc = await cdp.eval('window.__db.firstCell()')
        if (fc !== firstBefore) { sorted = true; break }
      }
    }
    const sortTs1 = await cdp.eval('performance.now()')
    const sortSnap1 = await perfSnapshot(cdp)
    const sortCpu = perfDelta(sortSnap0, sortSnap1)
    const sortObs = await cdp.jeval(`window.__obs(${sortTs0}, ${sortTs1})`)
    const firstAfterSort = await cdp.eval('window.__db.firstCell()')

    // ④ 过滤
    // 口径说明（源码 db-session.jsx:304-330 / 2770）：数据页过滤是「本页前端过滤」，
    // 命中计数 = `${filteredRows.length} / ${grid.rows.length}`（本页命中 / 本页行数），
    // 不发新 SQL、不改 server 总数。所以判据要证明的是「过滤真的缩小了显示集」，
    // 而不是「服务端 WHERE 生效」；后者不存在，不能靠一个 22 行页大小糊过去。
    const rowsBeforeFilter = await cdp.eval('window.__db.dataRows()')
    const pagerBefore = await cdp.eval('window.__db.pagerText()')
    const filterTs0 = await cdp.eval('performance.now()')
    const filterSnap0 = await perfSnapshot(cdp)
    const fset = await cdp.eval('window.__db.filter("ERROR")')
    await sleep(700)
    const rowsAfterFilter = await cdp.eval('window.__db.dataRows()')
    const filterCount = await cdp.eval('window.__db.filterCount()')
    const kwSpans = await cdp.eval('document.querySelectorAll(\'.db-grid-table .db-kw\').length')
    const broadTexts = await cdp.jeval('window.__db.rowTexts()')
    const broadAllMatch = broadTexts.length > 0 && broadTexts.every(t => t.toUpperCase().indexOf('ERROR') >= 0)
    // 窄词过滤：只命中少数行（s1 = 'svc-' + i%97）。用来证明「命中数随关键字变化」，
    // 且渲染行数 = 命中数（不是虚拟表格恒定的 ~22 行）。
    const rareTry = []
    let rare = null
    for (const kw of ['svc-13', 'host-7', 'region-10', 'env-2']) {
      await cdp.eval(`window.__db.filter(${JSON.stringify(kw)})`)
      await sleep(500)
      const cnt = await cdp.eval('window.__db.filterCount()')
      const rows = await cdp.eval('window.__db.dataRows()')
      const texts = await cdp.jeval('window.__db.rowTexts()')
      const entry = { kw, count: cnt, renderedRows: rows, sampled: texts.slice(0, 2) }
      rareTry.push(entry)
      if (rows > 0 && rows <= 40) { rare = entry; break }
    }
    const rareTexts = await cdp.jeval('window.__db.rowTexts()')
    const rareAllMatch = rare ? rareTexts.every(t => t.toLowerCase().indexOf(rare.kw.toLowerCase()) >= 0) : false
    const kwSpansRare = await cdp.eval('document.querySelectorAll(\'.db-grid-table .db-kw\').length')
    // 过滤后再点一次「精确」：服务端 COUNT(*) 若仍是 50000，说明过滤没有下发 WHERE。
    const ex2 = await exactTotal(cdp, cfg.rows)
    const totalTextAfter = await cdp.eval('window.__db.totalText()')
    const pagerAfter = await cdp.eval('window.__db.pagerText()')
    const filterTs1 = await cdp.eval('performance.now()')
    const filterSnap1 = await perfSnapshot(cdp)
    const filterCpu = perfDelta(filterSnap0, filterSnap1)
    const filterObs = await cdp.jeval(`window.__obs(${filterTs0}, ${filterTs1})`)

    await cdp.shot(path.join(SHOT_DIR, `${RENDERER}-s5-${mode}.png`))
    check('C5-2', `S5 hl-${mode}: 排序后首行值变化（服务端 ORDER BY 生效）`,
      sorted, { firstBefore, firstAfterSort })
    const fcMatch = /^(\d+)\s*\/\s*(\d+)/.exec(filterCount || '')
    const fcHit = fcMatch ? Number(fcMatch[1]) : -1
    const fcTotal = fcMatch ? Number(fcMatch[2]) : -1
    const rareHit = rare ? Number((/^(\d+)/.exec(rare.count) || [])[1]) : -1
    check('C5-3', `S5 hl-${mode}: 页内过滤真的缩小显示集（命中随关键字变化、渲染行=命中数、服务端 COUNT 不变）且高亮与开关一致`,
      fset === 'set' && fcHit > 0 && fcTotal > 0 && fcHit < fcTotal && rowsAfterFilter > 0 &&
      broadAllMatch && !!rare && rareHit > 0 && rareHit < fcHit && rare.renderedRows === rareHit &&
      rareAllMatch && ex2.ok && ex2.value === ex1.value && ex1.value === cfg.rows &&
      (mode === 'on' ? (kwSpans > 0 && kwSpansRare > 0) : (kwSpans === 0 && kwSpansRare === 0)),
      {
        rowsBeforeFilter,
        rowsAfterFilter,
        filterCount,
        fcHit,
        fcTotal,
        broadAllMatch,
        rare,
        rareHit,
        rareAllMatch,
        rareTry,
        kwSpans,
        kwSpansRare,
        exactBefore: ex1.value,
        exactAfter: ex2.value,
        exactTextAfter: totalTextAfter,
        pagerBefore,
        pagerAfter,
        fset
      })

    out.modes[mode] = {
      tabId: id,
      openMs,
      dumpRow,
      memAfterOpen,
      headCols: headCols.length,
      cells,
      dataRows,
      exactCount: ex1.value,
      pagesExpected,
      serverTotal,
      totalTextRaw,
      pages,
      scroll: { cpuMs: scrollCpu, obs: scrollObs },
      sort: { cpuMs: sortCpu, obs: sortObs, sorted, sortClick, firstBefore, firstAfterSort, ms: round(sortTs1 - sortTs0) },
      filter: {
        cpuMs: filterCpu,
        obs: filterObs,
        rowsBeforeFilter,
        rowsAfterFilter,
        filterCount,
        fcHit,
        fcTotal,
        broadAllMatch,
        rare,
        rareTry,
        rareAllMatch,
        kwSpans,
        kwSpansRare,
        exactBefore: ex1.value,
        exactAfter: ex2.value,
        pagerBefore,
        pagerAfter,
        ms: round(filterTs1 - filterTs0)
      }
    }
    data[key] = out.modes[mode]
  }

  // 叠加：前台 DB 大表 + 后台 10000 行终端（stream / deco / off 各一遍）
  if (out.modes.on && out.modes.on.tabId) {
    const dbTabId = out.modes.on.tabId
    out.stacked = {}
    // 控制窗口：前台只有 DB 大表、没有后台终端。叠加工况的「空闲 CPU」减去这个
    // 控制值，才是后台 addon 自己的空闲增量（否则两者混在一个数里说不清）。
    await cdp.eval(`window.store.changeActiveTabId(${JSON.stringify(dbTabId)})`)
    await sleep(1500)
    {
      const s0 = await perfSnapshot(cdp)
      const t0 = await cdp.eval('performance.now()')
      await sleep(5000)
      const s1 = await perfSnapshot(cdp)
      const t1 = await cdp.eval('performance.now()')
      out.stackedControl = {
        cpuMs: perfDelta(s0, s1),
        obs: await cdp.jeval(`window.__obs(${t0}, ${t1})`),
        wall: round(t1 - t0, 0),
        note: 'DB 大表在前台、无后台终端'
      }
    }
    const sub = (a, b) => ({
      TaskDuration: round((a.TaskDuration || 0) - (b.TaskDuration || 0), 1),
      ScriptDuration: round((a.ScriptDuration || 0) - (b.ScriptDuration || 0), 1),
      LayoutDuration: round((a.LayoutDuration || 0) - (b.LayoutDuration || 0), 1),
      RecalcStyleDuration: round((a.RecalcStyleDuration || 0) - (b.RecalcStyleDuration || 0), 1)
    })
    for (const track of TRACKS) {
      await cdp.eval(setUp(track, SIZE.s3.scrollback))
      await cdp.eval(addTermTab(`stacked-${track}`))
      const ready = await waitFor(cdp, termReady, `stacked ${track} ready`, 40000)
      if (!ready) { skip('C5-4', `S5 叠加 ${track}: 终端就绪`, 'term-not-ready'); continue }
      if (track === 'off') {
        await cdp.eval(disposeAddon)
      } else {
        await waitFor(cdp, waitTrack(track), `stacked ${track} track`, 20000)
      }
      await cdp.eval(`window.__writeRange(0, ${SIZE.s3.lines}, ${SIZE.s3.chunk}, 's3')`)
      await cdp.eval('window.__drain()')
      await cdp.eval('window.__patchTrack()')
      // 回到 DB tab（终端变为非活动）
      await cdp.eval(`window.store.changeActiveTabId(${JSON.stringify(dbTabId)})`)
      await sleep(1500)
      const snap0 = await perfSnapshot(cdp)
      const ts0 = await cdp.eval('performance.now()')
      const c0 = await cdp.jeval('window.__flushCounts()')
      await sleep(5000)
      const snap1 = await perfSnapshot(cdp)
      const ts1 = await cdp.eval('performance.now()')
      const c1 = await cdp.jeval('window.__flushCounts()')
      const idleCpu = perfDelta(snap0, snap1)
      const idle = {
        cpuMs: idleCpu,
        addonDeltaMs: sub(idleCpu, out.stackedControl.cpuMs),
        obs: await cdp.jeval(`window.__obs(${ts0}, ${ts1})`),
        flushDelta: Object.fromEntries(Object.keys(c1).map(k => [k, (c1[k] >= 0 && c0[k] >= 0) ? c1[k] - c0[k] : null]))
      }
      // 后台继续输出 100 行/s × 3s（找到该终端的 refs id）
      const termTabId = await cdp.eval(`(() => {
        const t = window.store.tabs.find(x => String(x.title).indexOf('stacked-${track}') === 0)
        return t ? t.id : ''
      })()`)
      let activeCost = null
      if (termTabId) {
        const s0 = await perfSnapshot(cdp)
        const b0 = await cdp.eval('performance.now()')
        await cdp.eval(`(async () => {
          const inst = window.refs.get('term-' + ${JSON.stringify(termTabId)})
          const t = inst.attachAddon.term
          for (let i = 0; i < 30; i++) {
            for (let j = 0; j < 10; j++) t.write('ERROR bg ' + i + '-' + j + ' host 10.1.2.3 WARN\\r\\n')
            await new Promise(r => setTimeout(r, 100))
          }
          return 'ok'
        })()`)
        const b1 = await cdp.eval('performance.now()')
        const s1 = await perfSnapshot(cdp)
        const cpu = perfDelta(s0, s1)
        activeCost = {
          cpuMs: cpu,
          addonDeltaMs: sub(cpu, out.stackedControl.cpuMs),
          obs: await cdp.jeval(`window.__obs(${b0}, ${b1})`)
        }
      }
      out.stacked[track] = { idle, activeCost, termTabId }
    }
    check('C5-4', 'S5 叠加：后台终端静置 5s 的 deco flush 增量为 0（后台不持续扫描）',
      !out.stacked.deco || Object.values(out.stacked.deco.idle.flushDelta).every(v => v === null || v === 0),
      out.stacked.deco && out.stacked.deco.idle.flushDelta)
  }
  data['S5/summary'] = out
  return out
}

// ---------------- S6 大字段 ----------------
const runS6 = async (cdp) => {
  const cfg = SIZE.s6
  const dbFile = path.join(process.env.TMPDIR || os.tmpdir(), `electerm-stress-blob-${process.pid}.sqlite`)
  buildDb(dbFile, { kind: 'blob', rows: cfg.rows, fieldBytes: cfg.fieldBytes })
  const out = { config: cfg, modes: {} }
  for (const mode of ['off', 'on']) {
    const key = `S6/hl-${mode}`
    await resetTabs(cdp)
    await sleep(600)
    await cdp.eval(`window.store.updateConfig({ keywords: ${JSON.stringify(mode === 'on' ? RULES : [])}, dbPageSize: 200 })`)
    await openDbTab(cdp, dbFile, `s6-${mode}`)
    const opened = await openDbTable(cdp, 'bench_blob', `S6 ${mode}`)
    if (!opened.ok) {
      skip('C6-1', `S6 hl-${mode}: 打开表`, JSON.stringify(opened))
      data[key] = { openFailed: opened }
      continue
    }
    const snap0 = await perfSnapshot(cdp)
    const ts0 = await cdp.eval('performance.now()')
    const cellStats = await cdp.jeval('window.__db.cellStats("PAYLOAD-1")')
    const gridBox = await cdp.jeval('window.__db.gridBox()')
    // 滚动
    const scroll = await cdp.jeval('window.__db.scroll(2)')
    // 点开大字段 → 值预览
    const click = await cdp.eval('window.__db.clickPayloadCell("PAYLOAD-1")')
    const paneOpen = await waitFor(cdp, 'window.__db.valuePane().indexOf(\'"open":true\') >= 0', 'value pane', 8000, 150)
    await sleep(800)
    const pane = await cdp.jeval('window.__db.valuePane()')
    const ts1 = await cdp.eval('performance.now()')
    const snap1 = await perfSnapshot(cdp)
    const mem = await cdp.jeval('window.__mem()')
    const obs = await cdp.jeval(`window.__obs(${ts0}, ${ts1})`)
    await cdp.shot(path.join(SHOT_DIR, `${RENDERER}-s6-${mode}.png`))
    const cpu = perfDelta(snap0, snap1)

    check('C6-1', `S6 hl-${mode}: 打开 20×200KB 表并可展开大字段预览`,
      opened.ok && scroll.ok && paneOpen, { click, pane: { open: pane.open, len: pane.len }, scrollOk: scroll.ok })
    check('C6-2', `S6 hl-${mode}: 200KB 单元格按 maxHighlightLength 跳过扫描（无 .db-kw，文本未丢）`,
      cellStats.found && cellStats.len >= cfg.fieldBytes * 0.95 && cellStats.kwSpans === 0,
      { cellStats, fieldBytes: cfg.fieldBytes })
    out.modes[mode] = { cellStats, gridBox, scroll, pane, cpuMs: cpu, obs, mem }
    data[key] = out.modes[mode]
  }
  // C6-3：两档 DOM 结构一致（同一跳过策略）
  if (out.modes.on && out.modes.off) {
    check('C6-3', 'S6: 高亮开/关两档单元格 DOM 一致（同一跳过策略，成本与高亮通道无关）',
      out.modes.on.cellStats.kwSpans === out.modes.off.cellStats.kwSpans &&
      out.modes.on.cellStats.children === out.modes.off.cellStats.children,
      { on: out.modes.on.cellStats, off: out.modes.off.cellStats })
  }
  data['S6/summary'] = out
  return out
}

// ---------------- S7：SGR / 染色 run 的成本斜率 ----------------
// 目的：把 stream 轨的「高亮增量」拆到「每行多出几个染色 run / 几个 SGR」这一层。
// 做法：卸载高亮 addon（off 基线态），由探针自己写**已经带色**的行，只改两件事：
//   k  = 一行里有几个染色 run（xterm 侧 = 一行被切成几段属性相间的 cell）
//   sgr= 每个 run 后面跟什么（ESC[0m / ESC[39m / 什么都不跟）
// 可见文本长度恒为 60 字符，行数、速率、scrollback 与 S1 一致（200 行/s）。
const S7_HELPERS = `(() => {
  // 固定可见宽度 60；k 个 9 字符的 run（'abcd' + 5 字符色块）
  window.__s7Line = (v, i) => {
    const head = 'S7 ' + i + ' '
    let out = head
    let visible = head.length
    const seq = v.seq || ''
    const close = v.close || ''
    for (let r = 0; r < v.k; r++) {
      if (v.contig && r > 0) {
        out += seq + 'ERROR'
      } else {
        out += 'abcd' + seq + 'ERROR' + close
      }
      visible += 9
    }
    if (v.k > 0 && v.contig) {
      out += v.finalClose || ''
    }
    out += 'x'.repeat(Math.max(0, 60 - visible))
    return out
  }
  window.__s7Write = (v, lines) => new Promise(resolve => {
    const t = window.__t()
    let n = 0
    const t0 = performance.now()
    const tick = () => {
      const want = Math.min(lines, Math.floor((performance.now() - t0) / 1000 * 200))
      let guard = 0
      while (n < want && guard++ < 2000) {
        t.write(window.__s7Line(v, n) + '\\r\\n')
        n++
      }
      if (n >= lines) return resolve(JSON.stringify({ lines: n, ms: performance.now() - t0 }))
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  return 's7-helpers'
})()`

const S7_VARIANTS = (t = {}) => [
  { label: 'k0 无色', k: 0 },
  { label: 'k1 = 2 SGR', k: 1, seq: t.red, close: t.reset },
  { label: 'k3 = 6 SGR（当前 stream 形态）', k: 3, seq: t.red, close: t.reset },
  { label: 'k3 = 6 SGR（39 恢复 = singleReset 形态）', k: 3, seq: t.red, close: t.fg39 },
  { label: 'k3 连排 = 4 SGR（省掉 run 间恢复）', k: 3, seq: t.red, contig: true, finalClose: t.fg39 },
  { label: 'k3 连排同色 = 2 SGR（mergeRuns 最理想）', k: 3, seq: t.red, contig: true, finalClose: t.reset },
  { label: 'k6 = 12 SGR', k: 6, seq: t.red, close: t.reset },
  { label: 'k6 连排 = 7 SGR', k: 6, seq: t.red, contig: true, finalClose: t.fg39 },
  { label: 'k0 无色（复测漂移）', k: 0 }
]

const runS7 = async (cdp, track) => {
  // 3 轮交错复测（第 2 轮倒序），每轮每个变体 3s / 600 行；取跨轮中位。
  // 单轮 3s 窗口的噪声 ≥ 5%（首尾同变体漂移实测 174µs/行），不交错复测无法分辨
  // 5% 级别的差异。
  const out = { variants: [], rounds: 4, lines: 600, rate: 200 }
  // scrollback 取 S1 的 2 倍：27 个变体 × 600 行 = 16200 行，必须全程不触发 trim，
  // 否则「后半轮成本更高」会把斜率算进缓冲淘汰（实测同一变体漂移 12.8%）。
  const s7Scrollback = SIZE.s1.scrollback * 2
  const t = await freshTerm(cdp, 'off', s7Scrollback, 'S7-sgr-cost')
  if (!t.ok) {
    skip('C7-0', 'S7 就绪（off 基线态）', JSON.stringify(t))
    return null
  }
  out.trackPatch = t.trackPatch
  out.scrollback = s7Scrollback
  await cdp.eval(S7_HELPERS)
  const variants = S7_VARIANTS({
    red: '\u001b[38;2;255;85;85m',
    reset: '\u001b[0m',
    fg39: '\u001b[39m'
  })
  // 预热：400 行无色 + 一次 drain
  await cdp.eval(`window.__s7Write(${JSON.stringify({ k: 0 })}, 200)`)
  await cdp.eval('window.__drain()')
  await sleep(1200)
  const raw = []
  const runRound = async (ri, record) => {
    const reversed = ri % 2 === 1
    const order = reversed ? variants.slice().reverse() : variants
    for (let p = 0; p < order.length; p++) {
      const v = order[p]
      await cdp.eval('window.__resetObs()')
      const before = await perfSnapshot(cdp)
      const w = await cdp.jeval(`window.__s7Write(${JSON.stringify(v)}, ${out.lines})`)
      await cdp.eval('window.__drain()')
      const after = await perfSnapshot(cdp)
      const cpu = perfDelta(before, after)
      if (record) {
        raw.push({
          round: ri,
          pos: p,
          reversed,
          label: v.label,
          lines: w.lines,
          cpuMs: cpu,
          perLineTaskUs: round(cpu.TaskDuration / w.lines * 1000, 1),
          perLineLayoutUs: round(cpu.LayoutDuration / w.lines * 1000, 1),
          perLineRecalcUs: round(cpu.RecalcStyleDuration / w.lines * 1000, 1),
          perLineScriptUs: round(cpu.ScriptDuration / w.lines * 1000, 1)
        })
      }
      await sleep(400)
    }
  }
  // 预热一轮（不记录）：首轮的解析/渲染代码路径是冷的，实测首轮比后续轮贵 40%
  await runRound(0, false)
  for (let ri = 0; ri < out.rounds; ri++) {
    await runRound(ri, true)
  }
  const medOf = arr => {
    const a = arr.slice().sort((x, y) => x - y)
    return a.length ? a[Math.floor(a.length / 2)] : -1
  }
  // 轮内线性漂移归一：同一轮里「k0 无色」与「k0 无色（复测）」是同一内容，
  // 两点的差就是这一轮的缓慢漂移（堆增长 / 缓冲变长），按位置线性插值后从
  // 每个变体里扣掉。否则斜率会被卷积进漂移（实测未归一前同一变体跨轮极差 33.6%）。
  const DRIFT_A = 'k0 无色'
  const DRIFT_B = 'k0 无色（复测漂移）'
  for (const row of raw) {
    const peers = raw.filter(r => r.round === row.round)
    const a = peers.find(r => r.label === DRIFT_A)
    const b = peers.find(r => r.label === DRIFT_B)
    if (!a || !b || a.pos === b.pos) {
      row.taskNorm = row.perLineTaskUs
      continue
    }
    const perStep = (b.perLineTaskUs - a.perLineTaskUs) / (b.pos - a.pos)
    row.driftPerStep = round(perStep, 1)
    row.taskNorm = round(row.perLineTaskUs - perStep * (row.pos - a.pos), 1)
  }
  out.variants = variants.map(v => {
    const rows = raw.filter(r => r.label === v.label)
    return {
      label: v.label,
      k: v.k,
      sgrPerLine: (v.seq ? v.k : 0) + (v.finalClose ? 1 : v.close ? v.k : 0),
      samples: rows.map(r => r.perLineTaskUs),
      samplesNorm: rows.map(r => r.taskNorm),
      perLineTaskUs: round(medOf(rows.map(r => r.taskNorm)), 1),
      perLineLayoutUs: round(medOf(rows.map(r => r.perLineLayoutUs)), 1),
      perLineRecalcUs: round(medOf(rows.map(r => r.perLineRecalcUs)), 1),
      perLineScriptUs: round(medOf(rows.map(r => r.perLineScriptUs)), 1)
    }
  })
  console.log('  （跨轮中位，µs/行）')
  for (const v of out.variants) {
    console.log(`  ${v.label}: Task ${v.perLineTaskUs} · Layout ${v.perLineLayoutUs} · Recalc ${v.perLineRecalcUs} · Script ${v.perLineScriptUs}`)
  }
  out.raw = raw
  out.mem = await cdp.jeval('window.__mem()')

  const pick = label => out.variants.find(v => v.label === label)
  const k0 = pick('k0 无色')
  const k1 = pick('k1 = 2 SGR')
  const k3 = pick('k3 = 6 SGR（当前 stream 形态）')
  const k3c = pick('k3 连排 = 4 SGR（省掉 run 间恢复）')
  const k6 = pick('k6 = 12 SGR')
  const k6c = pick('k6 连排 = 7 SGR')
  // 斜率：每多一个染色 run 的边际成本 / 每多一个 SGR 的边际成本
  out.slope = {
    taskUsPerRun: k3 && k0 ? round((k3.perLineTaskUs - k0.perLineTaskUs) / 3, 1) : null,
    taskUsPerSgr: k3 && k0 ? round((k3.perLineTaskUs - k0.perLineTaskUs) / 6, 1) : null,
    taskUsPerRun6: k6 && k0 ? round((k6.perLineTaskUs - k0.perLineTaskUs) / 6, 1) : null,
    layoutUsPerRun: k3 && k0 ? round((k3.perLineLayoutUs - k0.perLineLayoutUs) / 3, 1) : null,
    recalcUsPerRun: k3 && k0 ? round((k3.perLineRecalcUs - k0.perLineRecalcUs) / 3, 1) : null,
    k0: k0 ? k0.perLineTaskUs : null,
    k1: k1 ? k1.perLineTaskUs : null,
    k3: k3 ? k3.perLineTaskUs : null,
    k3contig: k3c ? k3c.perLineTaskUs : null,
    k6: k6 ? k6.perLineTaskUs : null,
    k6contig: k6c ? k6c.perLineTaskUs : null
  }
  // C7-1：成本随染色 run 数单调上升（0 < 3 < 6）
  const mono = !!k0 && !!k3 && !!k6 &&
    k0.perLineTaskUs < k3.perLineTaskUs &&
    k3.perLineTaskUs < k6.perLineTaskUs
  check('C7-1', 'S7: 每行成本随染色 run 数单调上升（0 < 3 < 6 runs）', mono, out.slope)
  // C7-2：三个 k0 样本的跨轮极差 ≤ 5%（复测一致性；否则斜率不可信）
  const k0rows = out.raw.filter(r => r.label === 'k0 无色').map(r => r.taskNorm)
  const spread = k0rows.length
    ? round((Math.max(...k0rows) - Math.min(...k0rows)) / Math.max(...k0rows) * 100, 1)
    : null
  out.k0SpreadPct = spread
  check('C7-2', 'S7: 同一变体跨轮极差 ≤ 5%', spread !== null && spread <= 5, { k0Samples: k0rows, spreadPct: spread })
  data['S7/summary'] = out
  return out
}

// ---------------- S8：同一个实例内的 A/B 交错对比 ----------------
// 为什么需要它：S1 的「stream − off」是两次独立 80s 窗口做差，实测同一配置连跑两轮
// 的增量能差 10s（off 基线本身在 21.9–30.3s 之间漂），根本分辨不了 5% 级的优化。
// S8 在**同一个终端实例**里交替切换开关（A,B,A,B,A,B），窗口 6s / 200 行每秒，
// 逐窗口算「Task µs/行」，取同臂多窗口中位后做差 —— 系统漂移被交替结构抵消。
const S8_HELPERS = `(() => {
  window.__s8Apply = flags => {
    const inst = window.__inst()
    const a = inst && inst.highlightAddon
    if (!a || !a._opt) return 'no-addon'
    Object.assign(a._opt, {
      mergeRuns: false, singleReset: false, lineCache: false, noEscFastPath: false, prefilter: false
    }, flags || {})
    a._lineCache = a._opt.lineCache ? new Map() : null
    // update() 会按新开关重建首字符预筛并清空缓存（等价于「用这套开关新建一个 addon」）
    a.update(window.store.config.keywords || [])
    return JSON.stringify({ ...a._opt })
  }
  return 's8-helpers'
})()`

const S8_PAIRS = [
  ['全开 vs 全关', { mergeRuns: true, singleReset: true, lineCache: true, noEscFastPath: true, prefilter: true }],
  ['singleReset', { singleReset: true }],
  ['mergeRuns', { mergeRuns: true }],
  ['lineCache', { lineCache: true }],
  ['noEscFastPath', { noEscFastPath: true }],
  ['prefilter', { prefilter: true }]
]

const runS8 = async (cdp) => {
  const WINDOW_MS = 6000
  const RATE = 200
  const ARMS = 6
  const out = { windowMs: WINDOW_MS, rate: RATE, arms: ARMS, pairs: [] }
  // scrollback 要装下 6 对 × 6 窗 × 1200 行 = 43200 行，避免 trim 混进对比
  const t = await freshTerm(cdp, 'stream', 60000, 'S8-ab')
  if (!t.ok) {
    skip('C8-0', 'S8 就绪（stream 轨）', JSON.stringify(t))
    return null
  }
  out.streamOptsAtStart = t.streamOpts
  await cdp.eval(S8_HELPERS)
  // 预热
  await cdp.eval('window.__s8Apply({})')
  await cdp.eval(`window.__startWriter(${JSON.stringify({ rate: RATE, total: RATE * 4, durationMs: 4000, lineLen: 60, startIndex: 0 })})`)
  await waitPageElapsed(cdp, await cdp.eval('performance.now()'), 4200)
  await cdp.eval('window.__drain()')
  await sleep(800)

  let lineBase = 100000
  for (const [name, flags] of S8_PAIRS) {
    const arms = []
    for (let arm = 0; arm < ARMS; arm++) {
      const on = arm % 2 === 1 // A,B,A,B,A,B → 奇数臂 = 开
      const applied = await cdp.jeval(`window.__s8Apply(${JSON.stringify(on ? flags : {})})`)
      await sleep(350)
      const before = await perfSnapshot(cdp)
      const written0 = lineBase
      await cdp.eval(`window.__startWriter(${JSON.stringify({
        rate: RATE, total: RATE * WINDOW_MS / 1000, durationMs: WINDOW_MS, lineLen: 60, startIndex: written0
      })})`)
      // 等写手跑完（外加 300ms 让最后一帧落地）
      for (;;) {
        const ws = await cdp.jeval('window.__writerState()')
        if (!ws.running) break
        await sleep(120)
      }
      await sleep(300)
      await cdp.eval('window.__drain()')
      const after = await perfSnapshot(cdp)
      const w = await cdp.jeval('window.__writerState()')
      lineBase += w.written
      const cpu = perfDelta(before, after)
      arms.push({
        arm,
        on,
        lines: w.written,
        applied: applied && applied.noEscFastPath !== undefined ? applied : null,
        taskUsPerLine: round(cpu.TaskDuration / w.written * 1000, 1),
        layoutUsPerLine: round(cpu.LayoutDuration / w.written * 1000, 1),
        recalcUsPerLine: round(cpu.RecalcStyleDuration / w.written * 1000, 1),
        scriptUsPerLine: round(cpu.ScriptDuration / w.written * 1000, 1)
      })
      await sleep(250)
    }
    const medOf = arr => {
      const a = arr.slice().sort((x, y) => x - y)
      return a.length ? a[Math.floor(a.length / 2)] : -1
    }
    const offArms = arms.filter(a => !a.on)
    const onArms = arms.filter(a => a.on)
    const rec = {
      name,
      offTaskUsPerLine: round(medOf(offArms.map(a => a.taskUsPerLine)), 1),
      onTaskUsPerLine: round(medOf(onArms.map(a => a.taskUsPerLine)), 1),
      offLayoutUsPerLine: round(medOf(offArms.map(a => a.layoutUsPerLine)), 1),
      onLayoutUsPerLine: round(medOf(onArms.map(a => a.layoutUsPerLine)), 1),
      offRecalcUsPerLine: round(medOf(offArms.map(a => a.recalcUsPerLine)), 1),
      onRecalcUsPerLine: round(medOf(onArms.map(a => a.recalcUsPerLine)), 1),
      offScriptUsPerLine: round(medOf(offArms.map(a => a.scriptUsPerLine)), 1),
      onScriptUsPerLine: round(medOf(onArms.map(a => a.scriptUsPerLine)), 1),
      offSamples: offArms.map(a => a.taskUsPerLine),
      onSamples: onArms.map(a => a.taskUsPerLine),
      arms
    }
    rec.deltaTaskUsPerLine = round(rec.onTaskUsPerLine - rec.offTaskUsPerLine, 1)
    rec.deltaPct = round((rec.onTaskUsPerLine / rec.offTaskUsPerLine - 1) * 100, 1)
    out.pairs.push(rec)
    console.log(`  ${name}: off ${rec.offTaskUsPerLine} / on ${rec.onTaskUsPerLine} µs/行 → ${rec.deltaTaskUsPerLine > 0 ? '+' : ''}${rec.deltaTaskUsPerLine} (${rec.deltaPct > 0 ? '+' : ''}${rec.deltaPct}%)`)
  }
  out.mem = await cdp.jeval('window.__mem()')
  // C8-1：同一对的 off 臂之间极差 ≤ 8%（否则交替结构也没压住噪声，结论不可用）
  const spreads = out.pairs.map(p => {
    const a = p.offSamples
    return round((Math.max(...a) - Math.min(...a)) / Math.max(...a) * 100, 1)
  })
  out.offSpreadPct = spreads
  check('C8-1', 'S8: 每对 off 臂（3 次）极差 ≤ 8%', spreads.every(x => x <= 8), { spreads })
  data['S8/summary'] = out
  return out
}

// bundle 溯源：结论必须能追溯到「哪个 bundle 跑出来的」。
// 本项目历史上出现过「拿 18:16 的 bundle 的数字讨论 22:24 的修复」这种情况，
// 所以把产物 mtime 写进 meta，并与参照 commit（a1e74154，deco 行号域修复）比较。
const REF_COMMIT = { id: 'a1e74154', time: '2026-11-20 22:24:00 +0800', timeMs: Date.parse('2026-11-20T22:24:00+08:00') }
const bundleInfo = () => {
  const root = path.join(__dirname, '..', 'work', 'app')
  const pick = rel => {
    try {
      const st = fs.statSync(path.join(root, rel))
      return { file: `work/app/${rel}`, mtime: st.mtime.toISOString(), mtimeMs: st.mtimeMs }
    } catch (e) {
      return null
    }
  }
  let newestJs = null
  try {
    const dir = path.join(root, 'assets', 'js')
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.js'))
    // 优先取主 bundle（electerm-*.js）；拿不到再退回「最新改动的 js」。
    // 只按 mtime 取最大会选到 worker/split chunk，溯源意义变弱。
    const main = files.find(f => /^electerm-.*\.js$/.test(f))
    const cands = main ? [main] : files
    for (const f of cands) {
      const st = fs.statSync(path.join(dir, f))
      if (!newestJs || st.mtimeMs > newestJs.mtimeMs) {
        newestJs = { file: `work/app/assets/js/${f}`, mtime: st.mtime.toISOString(), mtimeMs: st.mtimeMs, isMainBundle: !!main }
      }
    }
  } catch (e) {}
  const main = pick('app.js')
  const anchor = newestJs || main
  return {
    appJs: main,
    newestBundleJs: newestJs,
    refCommit: REF_COMMIT,
    bundleAfterRef: !!(anchor && anchor.mtimeMs > REF_COMMIT.timeMs),
    note: 'newestBundleJs 才是前端代码的实际产物时间；app.js 是 Electron 主进程入口，不随前端改动更新'
  }
}

// 采样自检闸：3s 内必须证明「进程树采样真的生效」，否则整轮判无效。
// 目的：绝不产出「看起来正常、但 procTree 其实是空壳」的 JSON。
const samplerSelfCheck = async () => {
  await sleep(3000)
  mark('selfcheck')
  const w = sampler.window('probe-attach', 'selfcheck')
  const types = (w && w.types) || []
  const pidCount = w && w.ok ? Object.keys(w.pids || {}).length : 0
  const hasRenderer = types.includes('renderer')
  const hasBrowser = types.includes('browser')
  const hasGpu = types.includes('gpu-process')
  const problems = []
  if (!sampler.enabled) problems.push('sampler 未启用（没拿到 PGID）')
  if (!w || !w.ok) problems.push('窗口 ok!==true')
  if (!w || !(w.samples > 0)) problems.push('samples===0')
  if (pidCount < 2) problems.push(`进程数 ${pidCount} < 2`)
  if (!hasBrowser) problems.push('缺 browser 进程')
  if (!hasRenderer) problems.push('缺 renderer 进程')
  // WebGL 轮必须有 gpu-process；DOM 轮（--disable-gpu）允许没有，但要在报告里写明
  if (RENDERER === 'webgl' && !hasGpu) problems.push('WebGL 轮缺 gpu-process')
  return {
    ok: problems.length === 0,
    enabled: sampler.enabled,
    pgid: PGID,
    windowOk: !!(w && w.ok),
    samples: w ? w.samples : 0,
    pidCount,
    types,
    hasBrowser,
    hasRenderer,
    hasGpuProcess: hasGpu,
    gpuProcessNote: hasGpu ? null : '该轮窗口内没有 gpu-process（DOM/--disable-gpu 下可能不存在），gpu 列记 n/a',
    problems
  }
}

// ---------------- main ----------------
const main = async () => {
  fs.mkdirSync(SHOT_DIR, { recursive: true })
  // 采样器要早开：它只读 /proc，不依赖页面；先开才能覆盖到每个场景的窗口边界
  const samplerOn = sampler.start()
  mark('probe-attach')
  // 采样自检闸：不通过就整轮无效退出（非 0），不产出空壳 procTree 的 JSON
  const selfCheck = await samplerSelfCheck()
  if (!selfCheck.ok) {
    const badFile = path.join(SHOT_DIR, `stress-${RENDERER}-${MODE}${process.env.QA_REPORT_SUFFIX || ''}.json`)
    fs.writeFileSync(badFile, JSON.stringify({
      meta: {
        date: new Date().toISOString(),
        port: PORT,
        rendererRequested: RENDERER,
        mode: MODE,
        pgid: PGID,
        bundle: bundleInfo()
      },
      invalid: true,
      invalidReason: 'sampler-selfcheck-failed',
      selfCheck,
      summary: { total: 0, passed: 0, failed: 0, skipped: 0, invalid: true }
    }, null, 2))
    console.error('PROBE INVALID: 进程树采样自检未通过 —— 本轮判无效，不产出场景数据')
    console.error('  problems: ' + JSON.stringify(selfCheck.problems))
    console.error('  selfCheck: ' + JSON.stringify(selfCheck))
    sampler.stop()
    process.exit(3)
  }
  const procInfoStart = await browserProcInfo()
  const targets = await getJson(`http://127.0.0.1:${PORT}/json`)
  const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl)
  if (!page) throw new Error('no page target')
  const cdp = new Cdp(page.webSocketDebuggerUrl)
  await cdp.ready
  await cdp.call('Runtime.enable').catch(() => {})
  await cdp.call('Page.enable').catch(() => {})
  await cdp.call('Performance.enable').catch(() => {})
  await sleep(1500)
  const helpers = await cdp.eval(HELPERS)
  const dbHelpers = await cdp.eval(DB_HELPERS)
  const meta = {
    date: new Date().toISOString(),
    port: PORT,
    rendererRequested: RENDERER,
    mode: MODE,
    scenarios: SCENARIOS,
    size: SIZE,
    node: process.version,
    helpers,
    dbHelpers,
    streamOptsRequested: STREAM_OPTS,
    pgid: PGID,
    procTreeSampler: samplerOn,
    samplerSelfCheck: selfCheck,
    bundle: bundleInfo(),
    flags: RENDERER === 'webgl'
      ? 'swiftshader/angle + --enable-precise-memory-info'
      : '--disable-gpu + --enable-precise-memory-info'
  }

  const run = async (id, fn, ...args) => {
    if (!SCENARIOS.includes(id)) return
    const tag = id + (typeof args[0] === 'string' ? ':' + args[0] : '')
    console.log(`\n=== ${id} (${RENDERER}/${MODE}) ===`)
    mark('scn:' + tag + ':begin')
    try {
      await fn(cdp, ...args)
    } catch (e) {
      skip('X-' + id, `${id} 执行异常`, String(e && e.message).slice(0, 400))
      console.log(e && e.stack)
    }
    mark('scn:' + tag + ':end')
  }

  for (const track of TRACKS) {
    await run('S1', runS1, track)
    // S2 是「两轨互切」场景：off 没有切轨语义，不跑
    if (track !== 'off') await run('S2', runS2, track)
    await run('S3', runS3, track)
    await run('S4', runS4, track)
  }
  await run('S5', runS5)
  await run('S6', runS6)
  await run('S7', runS7)
  await run('S8', runS8)

  // 基线拆解：off 轨 = 终端 + 写驱动 + 渲染的共性成本；deco/stream − off = 高亮成本。
  // 只做算术，不改判据。S1 用 60s 窗口内 Task/Script/Recalc 的累计（末点减首点前快照不好拿，
  // 这里用各采样段之和），S4 用 (c) 满缓冲追加 / 早期追加两段的对照。
  const sumCpu = list => ['TaskDuration', 'ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration']
    .reduce((o, k) => {
      o[k] = round(list.reduce((s, x) => s + ((x && x.cpuMs && x.cpuMs[k]) || 0), 0), 1)
      return o
    }, {})
  {
    const dec = { s1: {}, s4: {} }
    const off1 = data['S1/off']
    const off1Sum = off1 ? sumCpu(off1.phases) : null
    for (const track of TRACKS) {
      const d = data[`S1/${track}`]
      if (!d) continue
      const sum = sumCpu(d.phases)
      dec.s1[track] = {
        sum60s: sum,
        deltaVsOff: off1Sum
          ? Object.fromEntries(Object.keys(sum).map(k => [k, round(sum[k] - off1Sum[k], 1)]))
          : null,
        frames: d.phases.reduce((s, x) => s + (x.obs.frames || 0), 0),
        drops: d.phases.reduce((s, x) => s + (x.obs.drops || 0), 0),
        frameP95: pct(d.phases.map(x => x.obs.frameP95).filter(v => v > 0), 0.95),
        longtasks: d.phases.reduce((s, x) => s + (x.obs.lt || 0), 0)
      }
    }
    for (const track of TRACKS) {
      const d = data[`S4/${track}`]
      if (!d || !d.appendEarly || !d.appendFull) continue
      const early = d.appendEarly.cpuMs.TaskDuration
      const full = d.appendFull.cpuMs.TaskDuration
      dec.s4[track] = {
        taskEarly: early,
        taskFull: full,
        ratio: early > 0 ? round(full / early, 2) : -1,
        deltaFullVsEarly: round(full - early, 1)
      }
    }
    // deco 独有部分 = (deco 满 − off 满) / (deco 早期 − off 早期)
    const o = dec.s4.off
    const dc = dec.s4.deco
    const st = dec.s4.stream
    if (o && dc) {
      const num = dc.taskFull - o.taskFull
      const den = dc.taskEarly - o.taskEarly
      dec.s4.decoOnly = {
        highlightCostEarly: round(den, 1),
        highlightCostFull: round(num, 1),
        highlightGrowth: den !== 0 ? round(num / den, 2) : -1,
        driverGrowthOff: o.ratio,
        streamGrowth: st ? st.ratio : null
      }
    }
    data.decomposition = dec
  }

  // ---------------- 进程树口径：全树 CPU-seconds / 峰值 RSS ----------------
  // 上面所有 cpuMs 都是**渲染进程主线程**的账（CDP Performance.getMetrics）。
  // 这里补上「全进程树」的账：WebGL 的栅格化在 gpu-process、合成在 viz 线程，
  // 只看渲染进程会把「成本搬到别的进程」误读成「成本下降」。
  const procInfoEnd = await browserProcInfo()
  mark('probe-end')
  const procReport = sampler.stop()
  const procWindows = {}
  const pwin = (name, a, b) => {
    procWindows[name] = sampler.window(a, b)
    return procWindows[name]
  }
  pwin('launch', 'probe-attach', 'probe-end')
  for (const track of TRACKS) {
    pwin(`s1:${track}:write`, `s1:${track}:write-begin`, `s1:${track}:write-end`)
    pwin(`s1:${track}:tail`, `s1:${track}:tail-begin`, `s1:${track}:tail-end`)
    pwin(`s4:${track}:early`, `s4:${track}:early-begin`, `s4:${track}:early-end`)
    pwin(`s4:${track}:full`, `s4:${track}:full-begin`, `s4:${track}:full-end`)
  }
  for (const track of TRACKS) {
    const s1 = data[`S1/${track}`]
    if (s1) {
      s1.procTree = {
        write: procWindows[`s1:${track}:write`],
        tail: procWindows[`s1:${track}:tail`]
      }
    }
    const s4 = data[`S4/${track}`]
    if (s4) {
      s4.procTree = {
        early: procWindows[`s4:${track}:early`],
        full: procWindows[`s4:${track}:full`]
      }
      // deco 退化是否成立，用**全树 CPU** 再算一遍（旧报告用的是页内 Task）
      const r = (a, b) => (a && b && a > 0 ? round(b / a, 2) : -1)
      s4.procTreeGrowth = {
        taskPageRatio: s4.appendEarly && s4.appendFull
          ? r(s4.appendEarly.cpuMs.TaskDuration, s4.appendFull.cpuMs.TaskDuration)
          : -1,
        treeCpuRatio: r(
          procWindows[`s4:${track}:early`] && procWindows[`s4:${track}:early`].cpuSeconds.total,
          procWindows[`s4:${track}:full`] && procWindows[`s4:${track}:full`].cpuSeconds.total
        )
      }
    }
  }
  data.procTree = {
    ...procReport,
    // 窗口摘要（series 原始点也留着，便于事后复核）
    windows: procWindows,
    // Chromium 自家账本（SystemInfo.getProcessInfo）同口径交叉校验；不可用则 ok=false
    chromCross: procInfoDelta(procInfoStart, procInfoEnd),
    chromCrossRaw: { start: procInfoStart, end: procInfoEnd }
  }
  // 终端表：renderer × track 的进程树 CPU-seconds 与峰值 RSS
  console.log('\n=== 进程树 CPU（CPU-seconds，按进程类型）/ 峰值 RSS（MB） ===')
  for (const track of TRACKS) {
    for (const win of ['write', 'tail']) {
      const w = procWindows[`s1:${track}:${win}`]
      if (!w || !w.ok) continue
      const c = w.cpuSeconds.byType
      console.log(`  S1/${RENDERER}/${track}/${win} ${w.durS}s: total ${w.cpuSeconds.total}` +
        ` (browser ${c.browser || 0} · gpu ${c['gpu-process'] === undefined ? 'n/a' : c['gpu-process']}` +
        ` · renderer ${c.renderer || 0} · utility ${c.utility || 0} · app-node ${c['app-node'] || 0}` +
        ` · pty-shell ${c['pty-shell'] || 0} · xvfb ${c.xvfb || 0})` +
        // 两套汇总：electron 树（不含 Xvfb/pty-shell，用于做对比）/ 含 Xvfb 全树（绝对占用参考）
        ` [electron树 ${w.cpuSeconds.electron} · 含Xvfb全树 ${w.cpuSeconds.total}]` +
        ` | RSS峰值 ${w.rssPeakTotalMB}MB (gpu ${w.rssPeakMB['gpu-process'] || 0} · renderer ${w.rssPeakMB.renderer || 0})`)
    }
    for (const win of ['early', 'full']) {
      const w = procWindows[`s4:${track}:${win}`]
      if (!w || !w.ok) continue
      const c = w.cpuSeconds.byType
      console.log(`  S4/${RENDERER}/${track}/${win} ${w.durS}s: total ${w.cpuSeconds.total}` +
        ` (browser ${c.browser || 0} · gpu ${c['gpu-process'] === undefined ? 'n/a' : c['gpu-process']}` +
        ` · renderer ${c.renderer || 0} · utility ${c.utility || 0} · app-node ${c['app-node'] || 0}` +
        ` · pty-shell ${c['pty-shell'] || 0} · xvfb ${c.xvfb || 0})` +
        // 两套汇总：electron 树（不含 Xvfb/pty-shell，用于做对比）/ 含 Xvfb 全树（绝对占用参考）
        ` [electron树 ${w.cpuSeconds.electron} · 含Xvfb全树 ${w.cpuSeconds.total}]` +
        ` | RSS峰值 ${w.rssPeakTotalMB}MB`)
    }
  }
  console.log(`  交叉校验 SystemInfo.getProcessInfo: ${JSON.stringify(procInfoDelta(procInfoStart, procInfoEnd))}`)
  console.log(`  采样器自身开销: 单次扫描中位 ${procReport.scanMs.median}ms / 最大 ${procReport.scanMs.max}ms，` +
    `共 ${procReport.samples} 拍`)

  const failed = results.filter(r => r.ok === false)
  const skipped = results.filter(r => r.skip)
  const report = {
    meta,
    summary: {
      total: results.length,
      passed: results.filter(r => r.ok === true).length,
      failed: failed.length,
      skipped: skipped.length
    },
    data,
    results,
    exceptions: cdp.exceptions.slice(0, 20)
  }
  const suffix = process.env.QA_REPORT_SUFFIX || ''
  const file = path.join(SHOT_DIR, `stress-${RENDERER}-${MODE}${suffix}.json`)
  fs.writeFileSync(file, JSON.stringify(report, null, 2))
  console.log('---')
  console.log(`renderer=${RENDERER} total=${results.length} pass=${report.summary.passed} fail=${failed.length} skip=${skipped.length} report=${file}`)
  cdp.ws.close()
  process.exit(failed.length ? 1 : 0)
}

main().catch(e => {
  console.error('PROBE ERROR', e)
  process.exit(2)
})
