#!/usr/bin/env node
/**
 * 关键字高亮「渲染期 decoration」双轨 / v2 预算实机 CDP 探针
 *
 * 钉的是：config.terminalDecorationHighlight === true 时新终端真挂
 * DecorationHighlightAddon v2（不包装 term.write、字节流只进解析器一次），
 * 每帧有界地把 buffer 命中注册成 xterm decoration，并真实染到**文字 span**
 * 上（不是空 div 的继承色），且 buffer 文本与流式轨逐字节一致。
 *
 * 判据（退出码即结论）：
 *   P1/P2 两轨 terminal ready
 *   D1a/D1b 轨位正确：decoration 轨 addon 有 entries:Map；流式轨有 highlightChunk
 *   D2a/D2b 不包装 write：decoration 轨无 __writeRaw/__originalWrite；流式轨有
 *   D3      写入语料后 addon.entries 覆盖 ≥2 行
 *   D4a/D4b DOM 出现 decoration 元素、宽度映射到 cell 列
 *   D4c     **真文字 span 染色**：.xterm-rows 下把相邻同色 span 拼回文本，
 *           'ERROR'/'10.1.2.3'/'WARN' 的 computed color === 规则色（不是渲染器默认色）
 *   D5/D5b 两轨 buffer 文本逐字节一致、无 SGR 残留
 *   P3 flood：≥2000 行关键字日志，记录耗时 / .xterm-decoration DOM 峰值 /
 *           addon.entries.size，断言有界（不随命中线性膨胀）
 *   P4 capped-scrollback：灌满 scrollback 后再写关键字新行，断言新行仍出现装饰（锁 N1）
 *   P5 scrolled-viewport：baseY > 0 时写关键字，断言 marker.line === entry.row（锁 N2）
 *
 * 用法（先起 app，见 run-keyword-decoration-cdp.sh）：
 *   node self-test/keyword-decoration-cdp-probe.js 9340 [shotDir]
 */
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const WebSocket = require('ws')

const PORT = process.argv[2] || '9340'
const SHOT_DIR = process.argv[3] || path.join(__dirname, '2026-11-20-kw-decoration-v2-shots')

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
    this.ready = new Promise((resolve, reject) => {
      this.ws.on('open', resolve)
      this.ws.on('error', reject)
    })
    this.ws.on('message', d => {
      const m = JSON.parse(d.toString())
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
    const r = await this.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    const details = r.result && r.result.exceptionDetails
    if (details) throw new Error('eval failed: ' + (details.exception && details.exception.description))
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

const results = []
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail })
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)))
}

// 探针规则：全 hex 色（规则色可精确断言，不依赖主题命名色映射）；IP 需转义点。
// 三条规则色 = ERROR #ff5555 / IP #00ffaa / WARN #ffff55
const RULES = [
  { keyword: 'ERROR', color: '#ff5555', on: true },
  { keyword: '10\\.1\\.2\\.3', color: '#00ffaa', on: true },
  { keyword: 'WARN', color: '#ffff55', on: true }
]
const COLOR_ERROR = 'rgb(255, 85, 85)'
const COLOR_IP = 'rgb(0, 255, 170)'
const COLOR_WARN = 'rgb(255, 255, 85)'

const setUpConfig = `(() => {
  window.store.updateConfig({
    terminalDecorationHighlight: true,
    scrollback: 500,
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

const termReady = `(() => {
  const inst = window.refs.get('term-' + window.__k.id)
  const addon = inst && inst.attachAddon
  return !!(addon && !addon.disposed && addon.term && addon._socket && addon._socket.readyState === 1)
})()`

// 语料：两帧写入（模拟流式到达），第二行含两个命中
const writeCorpus = mode => `(() => {
  const inst = window.refs.get('term-' + window.__k.id)
  const term = inst.attachAddon.term
  window.__mode = ${JSON.stringify(mode)}
  term.write('ERROR at 10.1.2.3 plain tail\\r\\n')
  term.write('WARN lines: 40, host 10.1.2.3\\r\\n')
  term.write('probe done\\r\\n')
  return 'written'
})()`

// D1/D2 轨位与包装检查（decoration 轨与流式轨同一段代码，mode 区分）。
// 生产构建类名被 vite 混淆，不能用 constructor.name 判轨；改用两 addon 独有字段：
// v2 decoration 独有 entries:Map（marker→RowEntry）；流式独有 highlightChunk。
const inspectTrack = `(() => {
  const inst = window.refs.get('term-' + window.__k.id)
  const term = inst.attachAddon.term
  const addon = inst.highlightAddon
  return JSON.stringify({
    isDecoAddon: !!(addon && addon.entries instanceof Map),
    isStreamAddon: !!(addon && typeof addon.highlightChunk === 'function'),
    hasWriteRaw: term.__writeRaw !== undefined,
    hasOriginalWrite: term.__originalWrite !== undefined,
    entries: addon && addon.entries ? addon.entries.size : -1
  })
})()`

// D4a/D4b DOM 渲染：decoration 容器元素数量与几何样式（空 div 层仅证「注册+几何」）。
const inspectDom = `(() => {
  const containers = document.querySelectorAll('.xterm-decoration-container')
  const decos = document.querySelectorAll('.xterm-decoration-container .xterm-decoration')
  const styles = Array.from(decos).map(d => ({
    left: d.style.left, top: d.style.top, width: d.style.width, height: d.style.height
  }))
  return JSON.stringify({ containers: containers.length, decos: decos.length, styles })
})()`

// D4c 真判据：.xterm-rows 下逐行把**相邻同 computed color 的 span 拼回文本**。
// fork 的 DOM renderer 对「被 decoration 覆盖的 cell」禁用了 span 合并（isDecorated），
// 所以 'ERROR' 会是 5 个各自带 color:#ff5555 的 span；按色分组后还原为 'ERROR'。
// 读真实文字 span 的 color，而不是空 div 的继承色（旧 D4c 的假绿）。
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

// D5 buffer 文本（无 SGR；与另一轨逐字节比对）
const bufferText = `(() => {
  const inst = window.refs.get('term-' + window.__k.id)
  const buf = inst.attachAddon.term.buffer.active
  const lines = []
  for (let y = 0; y < Math.min(buf.length, 12); y++) {
    const l = buf.getLine(y)
    lines.push(l ? l.translateToString(true) : '')
  }
  return JSON.stringify(lines)
})()`

const waitFor = async (cdp, expr, label, timeout = 30000) => {
  const t0 = Date.now()
  let last
  while (Date.now() - t0 < timeout) {
    last = await cdp.eval(expr)
    if (last) return true
    await sleep(200)
  }
  console.log('TIMEOUT waiting for ' + label + ' last=' + JSON.stringify(last))
  return false
}

const entriesReady = `(() => {
  const inst = window.refs.get('term-' + window.__k.id)
  return inst && inst.highlightAddon && inst.highlightAddon.entries
    ? inst.highlightAddon.entries.size : -1
})()`
const waitForEntries = async (cdp, label, min = 2, timeout = 15000) => {
  const t0 = Date.now()
  let size = -1
  while (Date.now() - t0 < timeout) {
    size = await cdp.eval(entriesReady)
    if (size >= min) return true
    await sleep(200)
  }
  console.log('TIMEOUT waiting for ' + label + ' entries=' + size)
  return false
}

const main = async () => {
  const targets = await getJson(`http://127.0.0.1:${PORT}/json`)
  const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl)
  if (!page) throw new Error('no page target')
  const cdp = new Cdp(page.webSocketDebuggerUrl)
  await cdp.ready
  await cdp.call('Page.enable').catch(() => {})

  // ===== decoration 轨（基础契约）=====
  await cdp.eval(setUpConfig)
  await cdp.eval(openTab('deco-probe'))
  check('P1 terminal ready (decoration track)', await waitFor(cdp, termReady, 'term ready'))

  const track1 = JSON.parse(await cdp.eval(inspectTrack))
  check('D1a addon is decoration track', track1.isDecoAddon && !track1.isStreamAddon, track1)
  check('D2a term.write not wrapped', !track1.hasWriteRaw && !track1.hasOriginalWrite, track1)

  await cdp.eval(writeCorpus('decoration'))
  await waitForEntries(cdp, 'deco entries', 2)
  const track1b = JSON.parse(await cdp.eval(inspectTrack))
  check('D3 entries cover >= 2 rows', track1b.entries >= 2, track1b)

  // 语料 4 个命中：行1 ERROR+IP、行2 WARN+IP
  const dom1 = JSON.parse(await cdp.eval(inspectDom))
  check('D4a 4 decorations rendered in DOM', dom1.decos >= 4, { decos: dom1.decos, containers: dom1.containers })
  const withWidth = dom1.styles.filter(s => s.width && s.width !== '0px' && parseInt(s.width) > 0)
  check('D4b widths map to cell columns', withWidth.length >= 4, dom1.styles.map(s => s.width))

  // D4c：真实文字 span 的 computed color 必须等于规则色（不是空 div 的继承色）
  const spans1 = JSON.parse(await cdp.eval(inspectTextSpans))
  const run = (text, color) => spans1.segs.some(s => s.text === text && s.color === color)
  check('D4c ERROR text span carries rule color', run('ERROR', COLOR_ERROR),
    { want: COLOR_ERROR, got: spans1.segs.filter(s => s.text === 'ERROR').map(s => s.color) })
  check('D4c IP text span carries rule color', run('10.1.2.3', COLOR_IP),
    { want: COLOR_IP, got: spans1.segs.filter(s => s.text === '10.1.2.3').map(s => s.color) })
  check('D4c WARN text span carries rule color', run('WARN', COLOR_WARN),
    { want: COLOR_WARN, got: spans1.segs.filter(s => s.text === 'WARN').map(s => s.color) })
  check('D4c rule color is not renderer default',
    !spans1.segs.some(s => s.text === 'ERROR' && s.color === 'rgba(221, 221, 221, 0.85)'),
    spans1.segs.filter(s => s.text === 'ERROR').map(s => s.color))

  const buf1 = await cdp.eval(bufferText)
  fs.mkdirSync(SHOT_DIR, { recursive: true })
  fs.writeFileSync(path.join(SHOT_DIR, 'deco-track-buffer.json'), buf1)
  await cdp.shot(path.join(SHOT_DIR, '01-decoration-track.png'))

  // ===== P3 flood / P4 capped-scrollback / P5 scrolled-viewport（新标签，隔离语料）=====
  await cdp.eval(openTab('flood-probe'))
  check('P3a flood tab ready', await waitFor(cdp, termReady, 'flood term ready'))

  // P3：2000 行关键字日志。term.write 只是入队，xterm 解析是异步分块的，
  // 所以要等「buffer.length 顶到 scrollback 容量」再量测，否则会量到刚入队的几行。
  await cdp.eval(`(() => {
    const term = window.refs.get('term-' + window.__k.id).attachAddon.term
    window.__floodT0 = performance.now()
    for (let i = 0; i < 2000; i++) term.write('ERROR flood line ' + i + ' host 10.0.0.1\\r\\n')
    window.__floodQueued = performance.now()
    return 'queued'
  })()`)
  // 等解析灌满 scrollback（环缓冲 length 恒定在容量）+ 最后一帧 rAF flush 收敛
  const saturated = await waitFor(cdp, `(() => {
    const term = window.refs.get('term-' + window.__k.id).attachAddon.term
    return term.buffer.active.length >= term.options.scrollback
  })()`, 'scrollback saturated', 30000)
  await sleep(1200)
  const floodInfo = JSON.parse(await cdp.eval(`(() => {
    const inst = window.refs.get('term-' + window.__k.id)
    const term = inst.attachAddon.term
    const addon = inst.highlightAddon
    const o = addon.opts || {}
    return JSON.stringify({
      settleMs: performance.now() - window.__floodT0,
      queueMs: window.__floodQueued - window.__floodT0,
      scrollback: term.options.scrollback,
      length: term.buffer.active.length,
      decoDom: document.querySelectorAll('.xterm-decoration-container .xterm-decoration').length,
      entries: addon.entries ? addon.entries.size : -1,
      budget: o.decoFlushBudget, maxEntries: o.decoMaxEntries, perRow: o.decoPerRowCap
    })
  })()`))
  const domCeiling = floodInfo.maxEntries * floodInfo.perRow
  check('P3 flood bounded (time / DOM / entries)',
    Number.isFinite(floodInfo.settleMs) && floodInfo.settleMs < 30000 &&
    floodInfo.decoDom <= domCeiling && floodInfo.entries <= floodInfo.maxEntries,
    {
      settleMs: Math.round(floodInfo.settleMs),
      queueMs: Math.round(floodInfo.queueMs),
      decoDom: floodInfo.decoDom,
      entries: floodInfo.entries,
      limits: {
        budget: floodInfo.budget,
        maxEntries: floodInfo.maxEntries,
        perRow: floodInfo.perRow,
        domCeiling
      }
    })
  await cdp.shot(path.join(SHOT_DIR, '03-flood-bounded.png'))

  // P4：scrollback 已写满（length 恒定在容量），再写唯一关键字新行，必须有新装饰
  check('P4 scrollback is saturated', saturated && floodInfo.length >= floodInfo.scrollback,
    { scrollback: floodInfo.scrollback, length: floodInfo.length })
  await cdp.eval(`(() => {
    const term = window.refs.get('term-' + window.__k.id).attachAddon.term
    term.write('ERROR p4-capped-tail marker\\r\\n')
    return 'written'
  })()`)
  const p4ok = await waitFor(cdp, `(() => {
    const addon = window.refs.get('term-' + window.__k.id).highlightAddon
    return addon && addon.entries && Array.from(addon.entries.values())
      .some(e => (e.signature || '').indexOf('p4-capped-tail') >= 0)
  })()`, 'p4 new row decoration', 15000)
  check('P4 new keyword row decorated after scrollback full', p4ok)

  // P5：灌行后上滚让 baseY>0，再写关键字；断言所有 marker.line === entry.row（N2）
  await cdp.eval(`(() => {
    const term = window.refs.get('term-' + window.__k.id).attachAddon.term
    term.scrollToLine(10)
    return 'scrolled'
  })()`)
  await cdp.eval(`(() => {
    const term = window.refs.get('term-' + window.__k.id).attachAddon.term
    term.write('ERROR p5-scrolled-tail\\r\\n')
    return 'written'
  })()`)
  await waitFor(cdp, `(() => {
    const addon = window.refs.get('term-' + window.__k.id).highlightAddon
    return addon && addon.entries && Array.from(addon.entries.values())
      .some(e => (e.signature || '').indexOf('p5-scrolled-tail') >= 0)
  })()`, 'p5 new row', 15000)
  const p5 = JSON.parse(await cdp.eval(`(() => {
    const inst = window.refs.get('term-' + window.__k.id)
    const addon = inst.highlightAddon
    const buf = inst.attachAddon.term.buffer.active
    const entries = Array.from(addon.entries.entries())
    return JSON.stringify({
      baseY: buf.baseY,
      total: entries.length,
      anchored: entries.filter(([m, e]) => m.line === e.row).length,
      p5Seen: entries.some(([, e]) => (e.signature || '').indexOf('p5-scrolled-tail') >= 0)
    })
  })()`))
  check('P5 scrolled viewport anchors markers correctly',
    p5.baseY > 0 && p5.total > 0 && p5.anchored === p5.total && p5.p5Seen,
    p5)
  await cdp.shot(path.join(SHOT_DIR, '04-scrolled-viewport.png'))

  // ===== 流式对照轨 =====
  await cdp.eval('(() => { window.store.updateConfig({ terminalDecorationHighlight: false }) })()')
  await cdp.eval(openTab('stream-probe'))
  check('P2 terminal ready (streaming track)', await waitFor(cdp, termReady, 'term ready 2'))

  const track2 = JSON.parse(await cdp.eval(inspectTrack))
  check('D1b streaming track keeps streaming addon', track2.isStreamAddon && !track2.isDecoAddon, track2)
  check('D2b streaming track wraps write', track2.hasWriteRaw && track2.hasOriginalWrite, track2)

  await cdp.eval(writeCorpus('streaming'))
  await sleep(1200)

  const buf2 = await cdp.eval(bufferText)
  fs.writeFileSync(path.join(SHOT_DIR, 'stream-track-buffer.json'), buf2)
  await cdp.shot(path.join(SHOT_DIR, '02-streaming-track.png'))

  // D5：两轨 buffer 文本逐字节一致（染色不进 buffer）。
  // shell 提示符异步到达、且可能与第一条语料同处一行，属环境噪声而非高亮管线产物：
  // 只取我们写入的三条语料行，并剥掉可能的 prompt 前缀后再逐字节比对。
  const corpusKeys = ['ERROR at 10.1.2.3', 'WARN lines: 40', 'probe done']
  const ours = buf => JSON.parse(buf)
    .filter(s => corpusKeys.some(k => s.includes(k)))
    .map(s => s.replace(/^.*?[$#]\s+/, ''))
  const lines1 = ours(buf1)
  const lines2 = ours(buf2)
  check('D5 buffer text identical across tracks',
    lines1.length === 3 && JSON.stringify(lines1) === JSON.stringify(lines2), {
      deco: lines1, stream: lines2
    })
  const sgrLeak = JSON.parse(buf1).some(l => l.includes('\u001b'))
  check('D5b no SGR residue in buffer', !sgrLeak)

  // 报告
  const failed = results.filter(r => !r.ok)
  const report = {
    date: new Date().toISOString(),
    port: PORT,
    shotDir: SHOT_DIR,
    results,
    flood: floodInfo,
    summary: { total: results.length, failed: failed.length }
  }
  fs.writeFileSync(path.join(SHOT_DIR, 'decoration-cdp-report.json'), JSON.stringify(report, null, 2))
  console.log('---')
  console.log('total: ' + results.length + ', failed: ' + failed.length)
  process.exit(failed.length ? 1 : 0)
}

main().catch(e => {
  console.error('PROBE ERROR', e)
  process.exit(2)
})
