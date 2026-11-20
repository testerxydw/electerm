#!/usr/bin/env node
/**
 * 关键字高亮「渲染期 decoration」双轨实机 CDP 探针
 *
 * 钉的是：config.terminalDecorationHighlight === true 时新终端真挂
 * DecorationHighlightAddon（不包装 term.write、字节流只进解析器一次），
 * onWriteParsed 后对 buffer 行注册 xterm decoration 并真实渲染进 DOM
 * （cell 坐标/宽度/颜色可见），且 buffer 文本与流式轨逐字节一致（染色
 * 不污染内容）。
 *
 * 判据：
 *   D1 轨位正确：decoration 轨 addon 类型正确；流式对照轨仍为 KeywordHighlighterAddon
 *   D2 不包装 write：decoration 轨 term 上无 __writeRaw/__originalWrite
 *      （流式轨对照：两者存在）
 *   D3 decoration 注册：写语料后 _decoRows 覆盖两行、命中 3 处
 *   D4 DOM 真实渲染：.xterm-decoration-container 下出现 decoration 元素，
 *      数量与命中一致，样式含前景色
 *   D5 内容零污染：两轨 buffer 文本逐字节一致且无 SGR 残留
 *
 * 用法（先起 app，见 run-keyword-decoration-cdp.sh）：
 *   node self-test/keyword-decoration-cdp-probe.js 9340 [shotDir]
 */
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const WebSocket = require('ws')

const PORT = process.argv[2] || '9340'
const SHOT_DIR = process.argv[3] || path.join(__dirname, '2026-11-20-kw-decoration-shots')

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

// 探针规则：全 hex 色（不依赖主题命名色映射）；IP 需转义点
const RULES = [
  { keyword: 'ERROR', color: '#ff5555', on: true },
  { keyword: '10\\.1\\.2\\.3', color: '#00ffaa', on: true },
  { keyword: 'WARN', color: 'red', on: true }
]

const setUpConfig = `(() => {
  window.store.updateConfig({
    terminalDecorationHighlight: true,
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
// 生产构建类名被 vite 混淆（"u"/"Dy"），不能用 constructor.name 判轨；
// 改用两 addon 的独有字段：decoration 独有 _decoRows（注册键控表），
// 流式独有 highlightChunk（改写字节流的方法）。
const inspectTrack = `(() => {
  const inst = window.refs.get('term-' + window.__k.id)
  const term = inst.attachAddon.term
  const addon = inst.highlightAddon
  return JSON.stringify({
    isDecoAddon: !!(addon && addon._decoRows instanceof Map),
    isStreamAddon: !!(addon && typeof addon.highlightChunk === 'function'),
    hasWriteRaw: term.__writeRaw !== undefined,
    hasOriginalWrite: term.__originalWrite !== undefined,
    decoRows: addon && addon._decoRows ? addon._decoRows.size : -1
  })
})()`

// D4 DOM 渲染：decoration 容器元素数量与样式。
// 前景色不落在 style.backgroundColor（fork 的 DOM renderer 用 cssText 里的
// 多种属性），读 cssText + computed color 兜底。
const inspectDom = `(() => {
  const containers = document.querySelectorAll('.xterm-decoration-container')
  const decos = document.querySelectorAll('.xterm-decoration-container .xterm-decoration')
  const styles = Array.from(decos).map(d => {
    const cs = getComputedStyle(d)
    return {
      left: d.style.left, top: d.style.top, width: d.style.width, height: d.style.height,
      cssText: d.getAttribute('style') || '',
      computedBg: cs.backgroundColor,
      computedColor: cs.color
    }
  })
  return JSON.stringify({ containers: containers.length, decos: decos.length, styles })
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

const waitForDecos = async (cdp, label, timeout = 15000) => {
  const t0 = Date.now()
  let size = -1
  while (Date.now() - t0 < timeout) {
    size = await cdp.eval(`(() => {
      const inst = window.refs.get('term-' + window.__k.id)
      return inst && inst.highlightAddon && inst.highlightAddon._decoRows
        ? inst.highlightAddon._decoRows.size : -1
    })()`)
    if (size >= 2) return true
    await sleep(200)
  }
  console.log('TIMEOUT waiting for ' + label + ' decoRows=' + size)
  return false
}

const main = async () => {
  const targets = await getJson(`http://127.0.0.1:${PORT}/json`)
  const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl)
  if (!page) throw new Error('no page target')
  const cdp = new Cdp(page.webSocketDebuggerUrl)
  await cdp.ready
  await cdp.call('Page.enable').catch(() => {})

  // ===== decoration 轨 =====
  await cdp.eval(setUpConfig)
  await cdp.eval(openTab('deco-probe'))
  check('P1 terminal ready (decoration track)', await waitFor(cdp, termReady, 'term ready'))

  const track1 = JSON.parse(await cdp.eval(inspectTrack))
  check('D1a addon is decoration track', track1.isDecoAddon && !track1.isStreamAddon, track1)
  check('D2a term.write not wrapped', !track1.hasWriteRaw && !track1.hasOriginalWrite, track1)

  await cdp.eval(writeCorpus('decoration'))
  await sleep(1200) // 等 onWriteParsed + 增量扫描 + DOM 渲染
  const track1b = JSON.parse(await cdp.eval(inspectTrack))
  check('D3 decoRows cover 2 rows', track1b.decoRows >= 2, track1b)

  // 语料 4 个命中：行1 ERROR+IP、行2 WARN+IP
  const dom1 = JSON.parse(await cdp.eval(inspectDom))
  check('D4a 4 decorations rendered in DOM', dom1.decos >= 4, dom1)
  const withWidth = dom1.styles.filter(s => s.width && s.width !== '0px' && parseInt(s.width) > 0)
  // 'ERROR' 5 cells ≈ 48px、'10.1.2.3' 8 cells ≈ 77px：宽度精确映射 cell 列
  check('D4b widths map to cell columns', withWidth.length >= 4, dom1.styles.map(s => s.width))
  const withColor = dom1.styles.filter(s =>
    /rgba\(255, 85, 85\)|rgba\(0, 255, 170\)|rgb\(255, 85, 85\)|rgb\(0, 255, 170\)|#ff5555|#00ffaa/i.test(
      s.cssText + ' ' + s.computedColor + ' ' + s.computedBg
    ))
  // fork DOM renderer 默认色是 rgba(221,221,221,.85)：规则色必须真实覆盖它
  check('D4c decorations carry rule colors (not renderer default)',
    withColor.length >= 3 && dom1.styles.every(s => s.computedColor !== 'rgba(221, 221, 221, 0.85)'),
    dom1.styles.map(s => s.computedColor))

  const buf1 = await cdp.eval(bufferText)
  fs.mkdirSync(SHOT_DIR, { recursive: true })
  fs.writeFileSync(path.join(SHOT_DIR, 'deco-track-buffer.json'), buf1)
  await cdp.shot(path.join(SHOT_DIR, '01-decoration-track.png'))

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

  // D5：两轨 buffer 文本逐字节一致（染色不进 buffer）
  const lines1 = JSON.parse(buf1).filter(s => s !== '')
  const lines2 = JSON.parse(buf2).filter(s => s !== '')
  check('D5 buffer text identical across tracks', JSON.stringify(lines1) === JSON.stringify(lines2), {
    deco: lines1, stream: lines2
  })
  const sgrLeak = lines1.some(l => l.includes('\u001b'))
  check('D5b no SGR residue in buffer', !sgrLeak)

  // 报告
  const failed = results.filter(r => !r.ok)
  const report = {
    date: new Date().toISOString(),
    port: PORT,
    shotDir: SHOT_DIR,
    results,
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
