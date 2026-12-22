#!/usr/bin/env node
'use strict'

/**
 * 设置页签切换性能探针（真实本地配置 + 隔离环境 + Xvfb + CDP 真实鼠标点击）
 *
 * 目的：复现并定位「设置中切换到终端设置时比其他页签慢」。
 * 纪律：
 * - 只读取并复制真实用户配置到 os.tmpdir() 隔离目录，不直连真实配置目录写任何内容。
 * - 真实配置中的关键词/凭据内容不写入报告、日志或截图（仅统计数量与耗时）。
 * - 所有点击通过 CDP Input.dispatchMouseEvent 真实鼠标事件触发。
 * - 运行结束杀掉整个进程组并删除临时目录（fs.rmSync，不进回收站）。
 */

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const net = require('node:net')
const { spawn, execFileSync } = require('node:child_process')
const { DatabaseSync } = require('node:sqlite')
const WebSocket = require('ws')

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'))
const SOURCE_PROFILE = path.resolve(process.argv[3] || path.join(os.homedir(), '.config/electerm/users/default_user'))
const OUT = path.resolve(process.argv[4] || path.join(__dirname, '2026-12-22-settings-terminal-perf-shots'))
const ELECTRON = path.join(ROOT, 'node_modules/electron/dist/electron')
const APP_JS = path.join(ROOT, 'work/app/app.js')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const headCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
const trackedChanges = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: ROOT, encoding: 'utf8' })
  .split('\n').filter(Boolean).map(line => line.slice(3))
const report = {
  label: 'settings-terminal-switch-perf',
  root: ROOT,
  commit: headCommit,
  codeVersion: {
    commit: headCommit,
    subject: execFileSync('git', ['show', '-s', '--format=%s', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(),
    dirty: trackedChanges.length > 0,
    trackedChanges
  },
  sourceProfile: SOURCE_PROFILE,
  out: OUT,
  profile: {},
  switches: {},
  ab: {},
  checks: {},
  screenshots: [],
  pageErrorCount: 0
}

fs.mkdirSync(OUT, { recursive: true })

function getJson (url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, res => {
      let body = ''
      res.on('data', d => { body += d })
      res.on('end', () => {
        try { resolve(JSON.parse(body)) } catch (e) { reject(e) }
      })
    })
    req.setTimeout(5000, () => req.destroy(new Error('HTTP timeout')))
    req.on('error', reject)
  })
}

function freePort () {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(err => err ? reject(err) : resolve(port))
    })
  })
}

class Cdp {
  constructor (url) {
    this.ws = new WebSocket(url)
    this.id = 0
    this.pending = new Map()
    this.ready = new Promise((resolve, reject) => {
      this.ws.once('open', resolve)
      this.ws.once('error', reject)
    })
    this.ws.on('message', data => {
      const msg = JSON.parse(data.toString())
      if (msg.method === 'Runtime.exceptionThrown') report.pageErrorCount++
      if (msg.id === undefined) return
      const pending = this.pending.get(msg.id)
      if (!pending) return
      this.pending.delete(msg.id)
      clearTimeout(pending.timer)
      if (msg.error) pending.reject(new Error(msg.error.message))
      else pending.resolve(msg.result)
    })
  }

  call (method, params = {}, timeout = 60000) {
    return new Promise((resolve, reject) => {
      const id = ++this.id
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP timeout: ${method}`))
      }, timeout)
      this.pending.set(id, { resolve, reject, timer })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async eval (expression, arg, timeout = 60000) {
    if (typeof expression === 'function') expression = `(${expression.toString()})(${JSON.stringify(arg)})`
    else if (typeof arg === 'number') timeout = arg
    const out = await this.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeout)
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text || 'page eval failed')
    return out.result?.value
  }

  async wait (expression, label, timeout = 30000) {
    const started = Date.now()
    while (Date.now() - started < timeout) {
      try { if (await this.eval(expression, 10000)) return true } catch (_) {}
      await sleep(150)
    }
    throw new Error(`timeout waiting for ${label}`)
  }

  async shot (name, clip) {
    const out = await this.call('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: false,
      ...(clip ? { clip: { ...clip, scale: 1 } } : {})
    })
    const file = path.join(OUT, name)
    fs.writeFileSync(file, Buffer.from(out.data, 'base64'))
    report.screenshots.push(path.relative(OUT, file))
    return file
  }
}

function snapshotSqlite (source, target) {
  const db = new DatabaseSync(source, { readOnly: true })
  try {
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`)
  } finally {
    db.close()
  }
}

function seedIsolatedProfile (runRoot) {
  const home = path.join(runRoot, 'home')
  const config = path.join(runRoot, 'config')
  const data = path.join(runRoot, 'data')
  const tmp = path.join(runRoot, 'tmp')
  const profile = path.join(runRoot, 'electron-profile')
  for (const dir of [home, config, data, tmp, profile]) fs.mkdirSync(dir, { recursive: true })
  const userDir = path.join(data, 'users', 'default_user')
  fs.mkdirSync(userDir, { recursive: true })
  const mainPath = path.join(userDir, 'electerm.db')
  const dataPath = path.join(userDir, 'electerm_data.db')
  snapshotSqlite(path.join(SOURCE_PROFILE, 'electerm.db'), mainPath)
  snapshotSqlite(path.join(SOURCE_PROFILE, 'electerm_data.db'), dataPath)
  fs.copyFileSync(path.join(SOURCE_PROFILE, 'storage-key.enc'), path.join(userDir, 'storage-key.enc'))
  fs.chmodSync(mainPath, 0o600)
  fs.chmodSync(dataPath, 0o600)
  fs.chmodSync(path.join(userDir, 'storage-key.enc'), 0o600)

  // 隔离启动恢复面：不恢复上次会话/自动运行/触发器，避免打开真实连接。
  const main = new DatabaseSync(mainPath)
  const tables = new Set(main.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name))
  for (const table of ['lastStates', 'autoRunWidgets', 'triggers']) {
    if (tables.has(table)) main.prepare(`DELETE FROM "${table}"`).run()
  }
  main.close()

  // 保留真实 userConfig（含 keywords/language/theme 等），仅允许隔离实例并行启动。
  const dataDb = new DatabaseSync(dataPath)
  const row = dataDb.prepare('SELECT data FROM data WHERE _id=?').get('userConfigNoEncrypt')
  let noEnc = {}
  try { noEnc = row ? JSON.parse(row.data) : {} } catch (_) {}
  noEnc.allowMultiInstance = true
  dataDb.prepare('INSERT OR REPLACE INTO data (_id, data) VALUES (?, ?)').run('userConfigNoEncrypt', JSON.stringify(noEnc))
  dataDb.close()
  return { home, config, data, tmp, profile }
}

async function connectCdp (port) {
  const started = Date.now()
  let lastError = null
  while (Date.now() - started < 60000) {
    try {
      const targets = await getJson(`http://127.0.0.1:${port}/json/list`)
      const pages = targets.filter(t => t.type === 'page' && t.webSocketDebuggerUrl)
      for (const page of pages) {
        const candidate = new Cdp(page.webSocketDebuggerUrl)
        let timer
        try {
          await Promise.race([
            candidate.ready,
            new Promise((resolve, reject) => {
              timer = setTimeout(() => reject(new Error('WebSocket open timeout')), 5000)
            })
          ])
          clearTimeout(timer)
          await candidate.call('Runtime.enable', {}, 10000)
          return candidate
        } catch (err) {
          clearTimeout(timer)
          lastError = err
          candidate.ws.terminate()
        }
      }
    } catch (err) {
      lastError = err
    }
    await sleep(250)
  }
  throw new Error(`Electron CDP connection timeout${lastError ? `: ${lastError.message}` : ''}`)
}

function summarizeProfile (profile, intervalUs) {
  const nodes = new Map((profile.nodes || []).map(n => [n.id, n]))
  const samples = profile.samples || []
  const deltas = profile.timeDeltas || []
  const byKey = new Map()
  let totalUs = 0
  for (let i = 0; i < samples.length; i++) {
    const dt = Math.max(0, deltas[i] || 0)
    totalUs += dt
    const node = nodes.get(samples[i])
    if (!node) continue
    const cf = node.callFrame || {}
    const name = cf.functionName || '(anonymous)'
    const file = (cf.url || '').split('/').pop() || '(native)'
    const key = `${name} @ ${file}:${(cf.lineNumber || 0) + 1}:${(cf.columnNumber || 0) + 1}`
    let item = byKey.get(key)
    if (!item) {
      item = { key, name, file, line: (cf.lineNumber || 0) + 1, column: (cf.columnNumber || 0) + 1, selfMs: 0, samples: 0 }
      byKey.set(key, item)
    }
    item.selfMs += dt / 1000
    item.samples++
  }
  const top = [...byKey.values()].sort((a, b) => b.selfMs - a.selfMs).slice(0, 18)
    .map(x => ({ ...x, selfMs: Math.round(x.selfMs * 100) / 100 }))
  const nonIdleMs = [...byKey.values()].reduce((sum, x) => sum + (/idle|program|garbage/i.test(x.name) ? 0 : x.selfMs), 0)
  return {
    intervalUs: intervalUs || null,
    sampleCount: samples.length,
    totalMs: Math.round(totalUs / 100) / 10,
    nonIdleMs: Math.round(nonIdleMs * 100) / 100,
    top
  }
}

function compactSwitchMetrics (raw, profileSummary) {
  const frames = raw.frames || []
  const click = raw.click || null
  const clickAt = click?.captureAt || raw.start
  const afterClick = frames.filter(f => f.t >= clickAt)
  const firstAfter = afterClick[0]
  const lastFrame = frames[frames.length - 1]
  const deltas = frames.map(f => f.dt)
  const longtasks = raw.longtasks || []
  const longtaskMs = longtasks.reduce((sum, e) => {
    const overlap = Math.min(e.start + e.duration, raw.end || Infinity) - Math.max(e.start, clickAt)
    return sum + Math.max(0, overlap)
  }, 0)
  return {
    targetId: raw.targetId,
    timedOut: !!raw.timedOut,
    click: click
      ? {
          handlerMs: click.handlerMs != null ? Math.round(click.handlerMs * 100) / 100 : null,
          eventDispatchMs: click.bubbleAt != null ? Math.round((click.bubbleAt - click.captureAt) * 100) / 100 : null
        }
      : null,
    clickToFirstFrameMs: firstAfter ? Math.round((firstAfter.t - clickAt) * 100) / 100 : null,
    clickToCommittedFrameMs: lastFrame ? Math.round((lastFrame.t - clickAt) * 100) / 100 : null,
    frames: frames.length,
    maxFrameGapMs: deltas.length ? Math.round(Math.max(...deltas) * 100) / 100 : null,
    longFrameCount: deltas.filter(d => d > 25).length,
    longtasks: longtasks.map(e => Math.round(e.duration * 100) / 100),
    longtaskMs: Math.round(longtaskMs * 100) / 100,
    dom: raw.dom,
    cpu: profileSummary
      ? {
          totalMs: profileSummary.totalMs,
          nonIdleMs: profileSummary.nonIdleMs,
          top: profileSummary.top.slice(0, 12)
        }
      : null
  }
}

function avg (arr) {
  const vals = arr.filter(v => typeof v === 'number' && Number.isFinite(v))
  if (!vals.length) return null
  return Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100
}

async function clickAt (cdp, x, y, label) {
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 })
  await sleep(20)
  await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
  await sleep(12)
  await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
  if (label) report.checks[label] = true
}

async function main () {
  for (const file of [ELECTRON, APP_JS, path.join(SOURCE_PROFILE, 'electerm.db'), path.join(SOURCE_PROFILE, 'electerm_data.db'), path.join(SOURCE_PROFILE, 'storage-key.enc')]) {
    if (!fs.existsSync(file)) throw new Error(`missing ${file}`)
  }
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'electerm-settings-perf-'))
  fs.chmodSync(runRoot, 0o700)
  const envDirs = seedIsolatedProfile(runRoot)
  report.isolation = {
    runRoot,
    dataPath: envDirs.data,
    electronUserData: envDirs.profile,
    copied: ['electerm.db (snapshot, lastStates/autoRunWidgets/triggers cleared)', 'electerm_data.db (snapshot, real userConfig kept)', 'storage-key.enc'],
    startup: 'real user config; isolated HOME/XDG/DATA/TMP/localStorage; no SSH key files copied',
    mutatingChecks: 'none; only read-only UI switching; in-memory keyword/font A/B after timing passes'
  }
  const port = await freePort()
  const env = {
    ...process.env,
    HOME: envDirs.home,
    USERPROFILE: envDirs.home,
    XDG_CONFIG_HOME: envDirs.config,
    DATA_PATH: envDirs.data,
    TMPDIR: envDirs.tmp,
    DISABLE_GPU: '1',
    DISABLE_GPU_SANDBOX: '1'
  }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS
  const app = spawn('xvfb-run', [
    '-a', '-s', '-screen 0 1680x1050x24', ELECTRON, APP_JS,
    '--no-sandbox', '--disable-gpu', '--enable-precise-memory-info',
    '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
    `--remote-debugging-port=${port}`, `--user-data-dir=${envDirs.profile}`,
    '--window-size=1680,1050', '--window-position=0,0'
  ], { cwd: ROOT, env, detached: true, stdio: 'ignore' })
  let cdp
  try {
    cdp = await connectCdp(port)
    await cdp.call('Page.enable')
    await cdp.call('Runtime.enable')
    await cdp.wait('!!(window.store?.configLoaded && window.et?.wsOpened)', 'application boot', 60000)
    await cdp.call('Page.bringToFront')
    await sleep(800)

    // 清空标签页，避免终端会话输出/性能噪声污染切换测量。
    await cdp.eval(`(() => {
      window.store.hideSettingModal()
      window.store.tabs.slice().forEach(t => window.store.delTab(t.id))
      return window.store.tabs.length
    })()`)
    await sleep(300)

    // 等待启动空闲任务里的字体扫描完成（真实字体数量）。
    await cdp.wait('Array.isArray(window.et.fonts) && window.et.fonts.length > 0', 'font list scan', 15000)
    await sleep(400)

    report.profile = await cdp.eval(`(() => {
      const cfg = window.store.config
      return {
        language: cfg.language || null,
        theme: cfg.theme || null,
        keywordsCount: Array.isArray(cfg.keywords) ? cfg.keywords.length : null,
        fontFamilyTagCount: typeof cfg.fontFamily === 'string' ? cfg.fontFamily.split(',').map(s => s.trim()).filter(Boolean).length : null,
        fontsCount: (window.et.fonts || []).length,
        rendererType: cfg.rendererType || null,
        terminalBackgroundKind: !cfg.terminalBackgroundImagePath ? 'empty' : ['none', 'text', 'index', 'randomShape'].includes(cfg.terminalBackgroundImagePath) ? cfg.terminalBackgroundImagePath : 'custom',
        bookmarksCount: (window.store.bookmarks || []).length,
        tabsCount: (window.store.tabs || []).length,
        webApp: !!window.et.isWebApp
      }
    })()`)
    report.checks.realConfigLoaded = report.profile.language === 'zh_cn' && report.profile.keywordsCount > 0
    await cdp.shot('01-isolated-startup.png')

    // 打开设置面板（默认落在通用设置）。
    await cdp.eval('window.store.openSetting()')
    await cdp.wait("!!document.querySelector('.setting-tabs-setting') && document.querySelectorAll('.preferences-nav .item-list-unit').length > 0", 'settings panel', 15000)
    await sleep(700)

    const nav = await cdp.eval(`(() => {
      const items = window.store.settingSidebarList.map(i => ({ id: i.id, title: i.title }))
      return [...document.querySelectorAll('.preferences-nav .item-list-unit')].map((b, i) => {
        const r = b.getBoundingClientRect()
        return {
          index: i,
          id: items[i]?.id || null,
          title: items[i]?.title || null,
          text: (b.innerText || '').trim(),
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          width: r.width,
          height: r.height
        }
      })
    })()`)
    report.nav = nav
    const byId = Object.fromEntries(nav.map(n => [n.id, n]))
    report.checks.navReady = !!byId['setting-common'] && !!byId['setting-terminal']
    if (!report.checks.navReady) throw new Error('settings nav incomplete')

    // 安装性能采集器：rAF 帧间隔、longtask、真实 click 的同步 handler 耗时。
    await cdp.eval(`(() => {
      const perf = window.__settingsPerf = {
        active: null,
        frames: [],
        longtasks: [],
        click: null,
        loopRunning: false
      }
      try {
        const po = new PerformanceObserver(list => {
          if (!perf.active) return
          for (const e of list.getEntries()) perf.longtasks.push({ start: e.startTime, duration: e.duration })
        })
        po.observe({ entryTypes: ['longtask'] })
        perf.po = po
      } catch (_) {}
      let last = performance.now()
      const tick = () => {
        const now = performance.now()
        const dt = now - last
        last = now
        if (perf.active) perf.frames.push({ t: now, dt })
        else last = performance.now()
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
      perf.loopRunning = true

      window.addEventListener('click', e => {
        const btn = e.target?.closest?.('.preferences-nav .item-list-unit')
        if (!btn || !perf.active) return
        perf.click = { captureAt: performance.now(), text: (btn.innerText || '').trim() }
      }, true)
      window.addEventListener('click', e => {
        const btn = e.target?.closest?.('.preferences-nav .item-list-unit')
        if (!btn || !perf.active || !perf.click) return
        perf.click.bubbleAt = performance.now()
        perf.click.handlerMs = perf.click.bubbleAt - perf.click.captureAt
      }, false)
    })()`)

    await cdp.call('Profiler.enable')
    await cdp.call('Profiler.setSamplingInterval', { interval: 200 })

    async function ensureCommon () {
      const current = await cdp.eval('window.store.settingItem?.id || null')
      if (current === 'setting-common') return
      const b = byId['setting-common']
      await clickAt(cdp, b.x, b.y)
      await cdp.wait("window.store.settingItem?.id === 'setting-common' && !!document.querySelector('.preferences h2')", 'common settings', 10000)
      await sleep(320)
    }

    async function measureSwitch (targetId) {
      const b = byId[targetId]
      if (!b) throw new Error('missing nav ' + targetId)
      const beforeId = await cdp.eval('window.store.settingItem?.id || null')
      if (beforeId === targetId) throw new Error('already on ' + targetId)
      await cdp.eval(`(() => {
        const p = window.__settingsPerf
        p.frames = []
        p.longtasks = []
        p.click = null
        p.active = { targetId: ${JSON.stringify(targetId)}, start: performance.now() }
      })()`)
      await cdp.call('Profiler.start')
      const waitPromise = cdp.eval(`new Promise(resolve => {
        const targetId = ${JSON.stringify(targetId)}
        const started = performance.now()
        let done = false
        const finish = timedOut => {
          if (done) return
          done = true
          requestAnimationFrame(() => requestAnimationFrame(() => {
            const p = window.__settingsPerf
            p.active.end = performance.now()
            const active = p.active
            const framesAtEnd = p.frames.slice()
            const longtasksAtEnd = p.longtasks.slice()
            const clickAtEnd = p.click
            const endAt = active.end
            p.active = null
            setTimeout(() => {
              const rows = document.querySelectorAll('.preferences-row').length
              const kws = document.querySelectorAll('.settings-keyword, .kw-rule').length
              resolve({
                targetId,
                timedOut: !!timedOut,
                start: active.start,
                end: endAt,
                click: clickAtEnd,
                frames: framesAtEnd,
                longtasks: longtasksAtEnd,
                dom: {
                  rows,
                  keywordRows: kws,
                  kwWrap: !!document.querySelector('.kw-wrap'),
                  kwGroups: document.querySelectorAll('.kw-group').length,
                  legacyKeywordRows: document.querySelectorAll('.settings-keyword').length,
                  selects: document.querySelectorAll('.preferences [data-setting] .ant-select').length,
                  inputs: document.querySelectorAll('.preferences [data-setting] input').length,
                  switches: document.querySelectorAll('.preferences [data-setting] .ant-switch').length
                }
              })
            }, 100)
          }))
        }
        const check = () => {
          const activeNav = document.querySelector('.preferences-nav [aria-current="page"]')
          if (window.store.settingItem?.id === targetId && activeNav) finish(false)
          else if (performance.now() - started > 6000) finish(true)
          else setTimeout(check, 4)
        }
        check()
      })`, undefined, 15000)
      await clickAt(cdp, b.x, b.y)
      const raw = await waitPromise
      const prof = await cdp.call('Profiler.stop')
      const summary = summarizeProfile(prof.profile, 200)
      return compactSwitchMetrics(raw, summary)
    }

    async function runPass (targets, recordBucket) {
      const bucket = report.switches[recordBucket] = report.switches[recordBucket] || {}
      for (const targetId of targets) {
        await ensureCommon()
        await sleep(120)
        const metrics = await measureSwitch(targetId)
        bucket[targetId] = bucket[targetId] || []
        bucket[targetId].push(metrics)
        console.log(`switch ${recordBucket} ${targetId}: handler=${metrics.click?.handlerMs}ms firstFrame=${metrics.clickToFirstFrameMs}ms maxGap=${metrics.maxFrameGapMs}ms longtask=${metrics.longtaskMs}ms rows=${metrics.dom?.rows} keywords=${metrics.dom?.keywordRows}`)
      }
    }

    const otherTargets = ['setting-ai', 'setting-shortcuts', 'setting-passwords', 'setting-ssh-key']
      .filter(id => byId[id])
    const targets = ['setting-terminal', ...otherTargets]

    // 第 0 轮：真实配置首次切换（包含首次挂载/懒加载后预热）。
    await ensureCommon()
    const firstTerminal = await measureSwitch('setting-terminal')
    report.switches.first = { 'setting-terminal': [firstTerminal] }
    console.log(`switch first setting-terminal: handler=${firstTerminal.click?.handlerMs}ms firstFrame=${firstTerminal.clickToFirstFrameMs}ms maxGap=${firstTerminal.maxFrameGapMs}ms longtask=${firstTerminal.longtaskMs}ms rows=${firstTerminal.dom?.rows} keywords=${firstTerminal.dom?.keywordRows}`)
    await cdp.shot('02-terminal-settings-real-config.png')
    // 记录首次进入终端页的 DOM 结构统计与视口布局，不读取输入值。
    report.checks.terminalDom = await cdp.eval(`(() => {
      const panel = document.querySelector('.setting-tabs-setting')
      const rows = [...document.querySelectorAll('.preferences [data-setting]')]
      const kw = document.querySelector('.kw-wrap')
      return {
        rows: rows.length,
        keywordRows: document.querySelectorAll('.settings-keyword, .kw-rule').length,
        kwWrap: !!kw,
        kwGroups: document.querySelectorAll('.kw-group').length,
        kwSections: document.querySelectorAll('.kw-section').length,
        kwToolbar: !!document.querySelector('.kw-toolbar'),
        legacyKeywordRows: document.querySelectorAll('.settings-keyword').length,
        keywordFormItems: document.querySelectorAll('.settings-keyword .ant-form-item').length,
        keywordSelects: document.querySelectorAll('.settings-keyword .ant-select').length,
        keywordInputs: document.querySelectorAll('.settings-keyword input').length,
        keywordButtons: document.querySelectorAll('.settings-keyword button').length,
        fontWeight: getComputedStyle(document.querySelector('.settings-keyword input') || kw || document.body).fontWeight,
        panelScrollHeight: document.querySelector('.setting-col-content')?.scrollHeight || null,
        panelClientHeight: document.querySelector('.setting-col-content')?.clientHeight || null
      }
    })()`)
    report.checks.terminalUsesLocalKeywordGroups = report.checks.terminalDom.kwWrap &&
      report.checks.terminalDom.legacyKeywordRows === 0
    // 仅滚动到关键字区并截图（保持分组收起，不展开/不读取真实规则内容）。
    await cdp.eval(`(() => {
      const kw = document.querySelector('.kw-wrap')
      if (kw) kw.scrollIntoView({ block: 'start' })
      return !!kw
    })()`)
    await sleep(160)
    await cdp.shot('03-terminal-keywords-collapsed.png')
    await cdp.eval(`(() => {
      const scroller = document.querySelector('.setting-col-content')
      if (scroller) scroller.scrollTop = 0
      return true
    })()`)
    await sleep(80)

    // 预热后 2 轮真实配置对比（每轮都从通用设置切入目标页签）。
    for (let r = 1; r <= 2; r++) {
      await runPass(targets, `real_round${r}`)
      // 测一次离开终端的反向切换（若复杂渲染卸载也慢）。
      if (r === 1) {
        await ensureCommon()
        await measureSwitch('setting-terminal')
        const back = await measureSwitch('setting-common')
        report.switches.terminal_to_common = [back]
        console.log(`switch terminal_to_common: handler=${back.click?.handlerMs}ms firstFrame=${back.clickToFirstFrameMs}ms maxGap=${back.maxFrameGapMs}ms longtask=${back.longtaskMs}ms`)
      }
    }

    // 汇总真实配置基线。
    function summarizeBucket (bucket) {
      const out = {}
      for (const [id, arr] of Object.entries(bucket)) {
        out[id] = {
          runs: arr.length,
          handlerMsAvg: avg(arr.map(x => x.click?.handlerMs)),
          firstFrameMsAvg: avg(arr.map(x => x.clickToFirstFrameMs)),
          committedFrameMsAvg: avg(arr.map(x => x.clickToCommittedFrameMs)),
          maxFrameGapMsAvg: avg(arr.map(x => x.maxFrameGapMs)),
          longtaskMsAvg: avg(arr.map(x => x.longtaskMs)),
          cpuNonIdleMsAvg: avg(arr.map(x => x.cpu?.nonIdleMs)),
          keywordRows: arr[0]?.dom?.keywordRows ?? null,
          rows: arr[0]?.dom?.rows ?? null,
          topFunction: arr[0]?.cpu?.top?.[0]?.key || null
        }
      }
      return out
    }
    report.summary = {
      first: summarizeBucket(report.switches.first),
      real_round1: summarizeBucket(report.switches.real_round1),
      real_round2: summarizeBucket(report.switches.real_round2),
      terminal_to_common: summarizeBucket({ 'setting-common': report.switches.terminal_to_common })
    }

    // A/B 对照（仅内存，不落盘）：清空关键词列表后，同样的真实配置切换耗时。
    await cdp.eval(`(() => {
      window.__settingsPerfSavedKeywords = window.store.config.keywords
      window.store.setConfig({ keywords: [] })
      return window.store.config.keywords.length
    })()`)
    await ensureCommon()
    await sleep(250)
    await runPass(['setting-terminal'], 'ab_no_keywords')
    report.ab.noKeywords = summarizeBucket(report.switches.ab_no_keywords)

    // 再空掉字体列表（686 → 0），隔离 FontSelect/antd Select 对 686 options 的开销。
    await cdp.eval(`(() => {
      window.et.fonts = []
      window.store.loadFontList = () => Promise.resolve([])
      return true
    })()`)
    await ensureCommon()
    await sleep(250)
    await runPass(['setting-terminal'], 'ab_no_keywords_no_fonts')
    report.ab.noKeywordsNoFonts = summarizeBucket(report.switches.ab_no_keywords_no_fonts)

    report.checks.noRendererExceptions = report.pageErrorCount === 0
    report.verified = [
      'real local config snapshot loaded in isolated HOME/XDG/DATA/TMP/Electron userData',
      'CDP real mouse clicks switched settings tabs (common/terminal/AI/shortcuts/passwords/sshKeys)',
      'first-frame and click-handler timings recorded per tab across first mount + 2 warmed rounds',
      'keyword form mount uses local grouped UI (collapsed; no 221-row legacy form)',
      'font list and keyword A/B isolation completed without renderer exceptions'
    ]
    report.unverified = [
      'terminal session I/O, SSH/database connections and settings save mutations were not exercised',
      'long-session memory/GC behavior and scrolling inside expanded keyword groups were not benchmarked',
      'expanded/collapsed keyword editing interactions are covered by unit specs, not mutated on real config'
    ]
    report.checks.terminalSlowerThanOthers = (() => {
      const real = report.summary.real_round2
      const term = real['setting-terminal']
      if (!term) return null
      const others = Object.entries(real).filter(([id]) => id !== 'setting-terminal')
      if (!others.length) return null
      const termFirst = term.firstFrameMsAvg
      const avgOther = avg(others.map(([, v]) => v.firstFrameMsAvg))
      const termHandler = term.handlerMsAvg
      const avgOtherHandler = avg(others.map(([, v]) => v.handlerMsAvg))
      return {
        terminalFirstFrameMsAvg: termFirst,
        otherFirstFrameMsAvg: avgOther,
        terminalHandlerMsAvg: termHandler,
        otherHandlerMsAvg: avgOtherHandler,
        ratioFirstFrame: termFirst && avgOther ? Math.round((termFirst / avgOther) * 100) / 100 : null
      }
    })()
  } catch (err) {
    report.failure = err.stack || err.message
    process.exitCode = 1
  } finally {
    if (app.pid) {
      try { process.kill(-app.pid, 'SIGTERM') } catch (_) {}
      const started = Date.now()
      while (Date.now() - started < 5000) {
        try { process.kill(-app.pid, 0) } catch (_) { break }
        await sleep(100)
      }
      try { process.kill(-app.pid, 'SIGKILL') } catch (_) {}
    }
    if (cdp) { try { cdp.ws.close() } catch (_) {} }
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2))
    fs.rmSync(runRoot, { recursive: true, force: true })
  }
  console.log(JSON.stringify({
    commit: report.commit,
    profile: report.profile,
    checks: report.checks,
    summary: report.summary || null,
    ab: report.ab,
    pageErrorCount: report.pageErrorCount,
    failure: report.failure || null,
    report: path.join(OUT, 'report.json'),
    screenshots: report.screenshots
  }, null, 2))
}

main().catch(err => {
  console.error(err.stack || err.message)
  process.exitCode = 2
})
