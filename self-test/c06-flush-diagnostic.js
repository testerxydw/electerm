#!/usr/bin/env node
/**
 * 诊断 C06（长会话 3×2000 行）修复后 deco CPU 反而上升的根因。
 * 在真机上给 deco addon 实例打点：_flush 次数、_computeWindow 两段区间、
 * registerMarker / _decorateRow 次数、_schedule 重排次数。
 * 用法：node self-test/c06-flush-diagnostic.js <port>
 */
const http = require('node:http')
const WebSocket = require('ws')

const PORT = process.argv[2] || '9340'
const getJson = url => new Promise((resolve, reject) => {
  http.get(url, res => {
    let b = ''
    res.on('data', d => { b += d })
    res.on('end', () => { try { resolve(JSON.parse(b)) } catch (e) { reject(e) } })
  }).on('error', reject)
})
class Cdp {
  constructor (url) {
    this.ws = new WebSocket(url)
    this.id = 0
    this.pending = new Map()
    this.ready = new Promise((resolve, reject) => {
      this.ws.on('open', resolve)
      this.ws.on('error', reject)
    })
    this.ws.on('message', d => {
      const m = JSON.parse(d.toString())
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
    const d = r.result && r.result.exceptionDetails
    if (d) throw new Error('eval: ' + ((d.exception && d.exception.description) || d.text))
    return r.result && r.result.result ? r.result.result.value : undefined
  }
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const RULES = [
  { keyword: 'ERROR', color: '#ff5555', on: true },
  { keyword: '10\\.1\\.2\\.3', color: '#00ffaa', on: true },
  { keyword: 'WARN', color: '#ffff55', on: true }
]

const main = async () => {
  const targets = await getJson(`http://127.0.0.1:${PORT}/json`)
  const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl)
  const cdp = new Cdp(page.webSocketDebuggerUrl)
  await cdp.ready
  await cdp.call('Performance.enable').catch(() => {})
  await cdp.eval(`(() => {
    window.store.updateConfig({
      terminalDecorationHighlight: true,
      rendererType: 'dom',
      scrollback: 5000,
      keywords: ${JSON.stringify(RULES)}
    })
    window.store.tabs.slice().forEach(t => window.store.delTab(t.id))
    window.store.addTab({ type: 'local', title: 'c06-diag' })
    const id = window.store.tabs[window.store.tabs.length - 1].id
    window.__k = { id }
    window.store.changeActiveTabId(id)
    return 'ok'
  })()`)
  for (let i = 0; i < 100; i++) {
    if (await cdp.eval(`(() => {
      const a = window.refs.get('term-' + window.__k.id)
      return !!(a && a.attachAddon && a.attachAddon.term && a.attachAddon._socket &&
        a.attachAddon._socket.readyState === 1 && a.highlightAddon)
    })()`)) break
    await sleep(200)
  }
  await cdp.eval(`(() => {
    const a = window.refs.get('term-' + window.__k.id).highlightAddon
    window.__diag = { flush: 0, markers: 0, decorateRow: 0, schedule: 0, windows: [] }
    const of = a._flush.bind(a)
    a._flush = function () { window.__diag.flush++; return of() }
    const om = a._makeMarker.bind(a)
    a._makeMarker = function (b, r) {
      window.__diag.markers++
      return om(b, r)
    }
    const od = a._decorateRow.bind(a)
    a._decorateRow = function (...args) {
      window.__diag.decorateRow++
      return od(...args)
    }
    const os = a._schedule.bind(a)
    a._schedule = function () { window.__diag.schedule++; return os() }
    const ow = a._computeWindow.bind(a)
    a._computeWindow = function (b) {
      const w = ow(b)
      window.__diag.windows.push([w.view[0], w.view[1], w.tail[0], w.tail[1]])
      return w
    }
    return 'patched'
  })()`)
  const before = await cdp.call('Performance.getMetrics')
  const bm = {}
  for (const m of (before.result && before.result.metrics) || []) bm[m.name] = m.value
  await cdp.eval(`(async () => {
    const t = window.refs.get('term-' + window.__k.id).attachAddon.term
    for (let b = 0; b < 3; b++) {
      for (let i = 0; i < 2000; i++) t.write('ERROR trend ' + b + '-' + i + '\\r\\n')
      await new Promise(resolve => {
        let c = 0
        const step = () => { if (++c >= 15) resolve(); else requestAnimationFrame(step) }
        requestAnimationFrame(step)
      })
    }
    return 'done'
  })()`)
  await sleep(1500)
  const after = await cdp.call('Performance.getMetrics')
  const am = {}
  for (const m of (after.result && after.result.metrics) || []) am[m.name] = m.value
  const diag = JSON.parse(await cdp.eval(`(() => {
    const d = window.__diag
    const w = d.windows
    const uniq = {}
    for (const x of w) { const k = x.join(','); uniq[k] = (uniq[k] || 0) + 1 }
    return JSON.stringify({
      flush: d.flush,
      markers: d.markers,
      decorateRow: d.decorateRow,
      schedule: d.schedule,
      entries: window.refs.get('term-' + window.__k.id).highlightAddon.entries.size,
      distinctWindows: Object.keys(uniq).length,
      windowSamples: Object.entries(uniq).slice(0, 12)
    })
  })()`))
  console.log('TaskDuration(ms)=' + Math.round((am.TaskDuration - bm.TaskDuration) * 1000))
  console.log('ScriptDuration(ms)=' + Math.round((am.ScriptDuration - bm.ScriptDuration) * 1000))
  console.log(JSON.stringify(diag, null, 2))
  cdp.ws.close()
  process.exit(0)
}
main().catch(e => { console.error('DIAG ERROR', e); process.exit(2) })
