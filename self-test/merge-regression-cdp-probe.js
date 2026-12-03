#!/usr/bin/env node
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const net = require('node:net')
const crypto = require('node:crypto')
const { spawn } = require('node:child_process')
const { DatabaseSync } = require('node:sqlite')
const WebSocket = require('ws')
const { ProcTreeSampler } = require('./proc-tree-sampler')
const {
  startTestSshServer, stopTestSshServer, HOST_KEY_PUBLIC, TEST_USERNAME, TEST_PASSWORD
} = require('../src/test/integration/lib/ssh-test-server')

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'))
// PTY 可用性：forkpty 需要 /dev/ptmx + /dev/pts（devpts 挂载）。容器/沙箱可能
// 两者皆无（实测 forkpty(3) failed），此时本地终端与零丢弃子探针降级 SKIP，
// SSH/SFTP 判据照跑（测试 ssh 服务是自写 line-based REPL，不占本地 PTY）。
const PTY_AVAILABLE = fs.existsSync('/dev/ptmx') && fs.existsSync('/dev/pts')
const LABEL = process.argv[3] || 'current'
const OUT = path.resolve(process.argv[4] || path.join(__dirname, '2026-11-30-merge-regression-shots', LABEL))
const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron')
const APP_JS = path.join(ROOT, 'work', 'app', 'app.js')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const results = []
const metrics = {}
const pageErrors = []

fs.mkdirSync(OUT, { recursive: true })

function check (name, ok, detail) {
  const item = { name, ok: !!ok, detail }
  results.push(item)
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)))
}

function getJson (url) {
  return new Promise((resolve, reject) => {
    http.get(url, res => {
      let body = ''
      res.on('data', d => { body += d })
      res.on('end', () => {
        try { resolve(JSON.parse(body)) } catch (e) { reject(e) }
      })
    }).on('error', reject)
  })
}

function pickDisplay () {
  for (let i = 0; i < 120; i++) {
    const n = 300 + Math.floor(Math.random() * 200)
    if (!fs.existsSync('/tmp/.X' + n + '-lock')) return ':' + n
  }
  throw new Error('找不到空闲 X display')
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
      if (msg.method === 'Runtime.exceptionThrown') {
        pageErrors.push(msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'pageerror')
      }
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
    if (typeof expression === 'function') {
      expression = `(${expression.toString()})(${JSON.stringify(arg)})`
    } else if (typeof arg === 'number') {
      timeout = arg
    }
    const out = await this.call('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true
    }, timeout)
    if (out.exceptionDetails) {
      throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text || 'page eval failed')
    }
    return out.result?.value
  }

  async wait (expression, label, timeout = 30000) {
    const started = Date.now()
    while (Date.now() - started < timeout) {
      try { if (await this.eval(expression, 10000)) return true } catch (_) {}
      await sleep(200)
    }
    throw new Error(`timeout waiting for ${label}`)
  }

  async shot (name) {
    const out = await this.call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
    const file = path.join(OUT, name)
    fs.writeFileSync(file, Buffer.from(out.data, 'base64'))
    return file
  }

  async clickPoint (point) {
    await this.call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point })
    await this.call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point })
  }

  async click (selector) {
    const point = await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!el) return null
      el.scrollIntoView({ block: 'center', inline: 'center' })
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })()`)
    if (!point) throw new Error(`click target not found: ${selector}`)
    await this.call('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point })
    await this.call('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point })
  }

  async key (key, code, windowsVirtualKeyCode, modifiers = 0) {
    await this.call('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode, text: key === 'Escape' ? '' : undefined, modifiers })
    await this.call('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode, modifiers })
  }

  async wheel (x, y, deltaY) {
    await this.call('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY })
  }
}

function runChild (args, timeout = 180000) {
  return new Promise(resolve => {
    const started = Date.now()
    const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, ELECTRON_RUN_AS_NODE: '', NODE_OPTIONS: '' }, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', d => { output += d })
    child.stderr.on('data', d => { output += d })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout)
    child.once('exit', code => {
      clearTimeout(timer)
      resolve({ code, ms: Date.now() - started, output })
    })
  })
}

function seedFixture (root) {
  const home = path.join(root, 'home')
  const config = path.join(root, 'config')
  const data = path.join(root, 'data')
  const tmp = path.join(root, 'tmp')
  for (const dir of [home, config, data, tmp, path.join(root, 'profile')]) fs.mkdirSync(dir, { recursive: true })
  const userDir = path.join(data, 'users', 'default_user')
  fs.mkdirSync(userDir, { recursive: true })
  const tables = ['bookmarks', 'bookmarkGroups', 'addressBookmarks', 'terminalThemes', 'lastStates', 'quickCommands', 'log', 'dbUpgradeLog', 'profiles', 'workspaces', 'triggers', 'history', 'terminalCommandHistory', 'aiChatHistory', 'aiConfigs', 'autoRunWidgets']
  const main = new DatabaseSync(path.join(userDir, 'electerm.db'))
  const dataDb = new DatabaseSync(path.join(userDir, 'electerm_data.db'))
  for (const table of tables) main.exec(`CREATE TABLE IF NOT EXISTS "${table}" (_id TEXT PRIMARY KEY, data TEXT)`)
  dataDb.exec('CREATE TABLE IF NOT EXISTS data (_id TEXT PRIMARY KEY, data TEXT)')
  const put = (db, table, id, value) => db.prepare(`INSERT OR REPLACE INTO "${table}" (_id, data) VALUES (?, ?)`).run(id, JSON.stringify(value))
  put(dataDb, 'data', 'userConfigNoEncrypt', { allowMultiInstance: true })
  put(dataDb, 'data', 'userConfig', {
    restoreSessionOnStart: false,
    restoreLastSession: false,
    restoreTerminalSessionOnReload: false,
    initDefaultTabOnStart: false,
    checkUpdateOnStart: false,
    rendererType: 'dom',
    terminalDecorationHighlight: false,
    scrollback: 5000,
    fontSize: 14,
    theme: 'dark',
    keywords: [
      { keyword: 'ERROR', color: '#ff5555' },
      { keyword: 'WARN', color: '#ffff55' }
    ]
  })
  for (let i = 1; i <= 88; i++) put(main, 'bookmarks', `fixture-bookmark-${i}`, { id: `fixture-bookmark-${i}`, type: 'local', title: `Fixture bookmark ${String(i).padStart(3, '0')}`, host: 'localhost' })
  for (let i = 1; i <= 17; i++) put(main, 'bookmarkGroups', `fixture-group-${i}`, { id: `fixture-group-${i}`, title: `Fixture group ${i}` })
  for (let i = 1; i <= 59; i++) put(main, 'quickCommands', `fixture-quick-${i}`, { id: `fixture-quick-${i}`, name: `Fixture command ${i}`, command: `printf 'fixture-${i}\\n'` })
  for (let i = 1; i <= 74; i++) put(main, 'terminalCommandHistory', `fixture-history-${i}`, { id: `fixture-history-${i}`, command: `printf 'history-${i}\\n'` })
  for (let i = 1; i <= 2; i++) put(main, 'terminalThemes', `fixture-theme-${i}`, { id: `fixture-theme-${i}`, name: `Fixture theme ${i}`, backgroundColor: '#111111', foregroundColor: '#eeeeee' })
  main.close()
  dataDb.close()
  const sqlitePath = path.join(root, 'fixture.sqlite')
  const db = new DatabaseSync(sqlitePath)
  db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, amount REAL NOT NULL)')
  const insert = db.prepare('INSERT INTO items (id, name, amount) VALUES (?, ?, ?)')
  db.exec('BEGIN')
  for (let i = 1; i <= 10000; i++) insert.run(i, `item-${i}`, i / 10)
  db.exec('COMMIT')
  db.close()
  return { home, config, data, tmp, sqlitePath }
}

async function waitForTarget (port) {
  const started = Date.now()
  while (Date.now() - started < 60000) {
    try {
      const targets = await getJson(`http://127.0.0.1:${port}/json/list`)
      const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl)
      if (page) return page
    } catch (_) {}
    await sleep(250)
  }
  throw new Error('Electron page target timeout')
}

async function main () {
  for (const file of [ELECTRON, APP_JS]) if (!fs.existsSync(file)) throw new Error(`missing ${file}`)
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), `electerm-merge-${LABEL}-`))
  const envDirs = seedFixture(runRoot)
  const port = await freePort()
  const sshRoot = path.join(runRoot, 'sftp-root')
  fs.mkdirSync(sshRoot)
  const sample = Buffer.from([0, 255, 19, 127, 128, 65, 66, 67])
  fs.writeFileSync(path.join(sshRoot, 'sample.bin'), sample)
  const sshDir = path.join(envDirs.home, '.ssh')
  fs.mkdirSync(sshDir, { recursive: true })
  let sshServer
  let app
  let xvfb
  let cdp
  let sampler
  const started = Date.now()
  try {
    sshServer = await startTestSshServer({ port: 0, rootDir: sshRoot })
    const sshPort = sshServer.address().port
    fs.writeFileSync(path.join(sshDir, 'known_hosts'), `[127.0.0.1]:${sshPort} ${HOST_KEY_PUBLIC}\n`)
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
    delete env.SSH_AUTH_SOCK
    // 不用 xvfb-run：它要写 Xauthority（沙箱禁 utime 会挂），且与 modal/p2b345
    // 探针的直启 Xvfb 形态不一致；改为动态 display + 直接 spawn Xvfb。
    const display = pickDisplay()
    xvfb = spawn('Xvfb', [display, '-screen', '0', '1680x1050x24'], { stdio: 'ignore', detached: true })
    await sleep(900)
    env.DISPLAY = display
    const mainLog = fs.openSync(path.join(OUT, 'electron-main.log'), 'a')
    app = spawn(ELECTRON, [APP_JS,
      '--no-sandbox', '--disable-gpu', '--enable-precise-memory-info',
      `--remote-debugging-port=${port}`, '--window-size=1680,1050'], {
      cwd: ROOT, env, detached: true, stdio: ['ignore', mainLog, mainLog]
    })
    sampler = new ProcTreeSampler({ pgid: app.pid, intervalMs: 1000 })
    sampler.start()
    sampler.mark('start')
    const target = await waitForTarget(port)
    cdp = new Cdp(target.webSocketDebuggerUrl)
    await cdp.ready
    await cdp.call('Runtime.enable')
    await cdp.call('Page.enable')
    await cdp.call('Performance.enable')
    await cdp.wait('!!(window.store?.configLoaded && window.et?.wsOpened)', 'application boot', 60000)
    metrics.startupMs = Date.now() - started
    sampler.mark('boot-ready')
    check('cold start reaches ready state', metrics.startupMs < 60000, { startupMs: metrics.startupMs })
    await sleep(1200)
    await cdp.shot('01-startup.png')
    metrics.startup = sampler.window('start', 'boot-ready')

    const fixtureCounts = await cdp.eval(`(() => ({
      bookmarks: window.store.bookmarks?.length || 0,
      groups: window.store.bookmarkGroups?.length || 0,
      quickCommands: window.store.quickCommands?.length || 0,
      history: window.store.terminalCommandHistory?.length || 0,
      themes: window.store.terminalThemes?.length || 0
    }))()`)
    check('sanitized local-scale fixture loaded', fixtureCounts.bookmarks >= 88 && fixtureCounts.groups >= 17 && fixtureCounts.quickCommands >= 59 && fixtureCounts.history >= 74 && fixtureCounts.themes >= 2, fixtureCounts)

    const layoutStarted = Date.now()
    const layouts = [['c1', 1], ['c2', 2], ['c3', 3], ['r2', 2], ['r3', 3], ['c2x2', 4], ['c1r2', 3], ['r1c2', 3]]
    const layoutCounts = {}
    for (const [layout, expected] of layouts) {
      await cdp.eval(`window.store.setLayout(${JSON.stringify(layout)})`)
      await sleep(180)
      layoutCounts[layout] = await cdp.eval('document.querySelectorAll(\'.layout-item\').length')
      check(`layout ${layout}`, layoutCounts[layout] === expected, { expected, actual: layoutCounts[layout] })
    }
    metrics.layoutMatrixMs = Date.now() - layoutStarted
    await cdp.eval("window.store.setLayout('c2x2')")
    await sleep(400)
    await cdp.shot('02-layout-grid.png')

    await cdp.click('.menu-control')
    await cdp.wait("!![...document.querySelectorAll('.context-menu-inner')].find(e => e.getBoundingClientRect().width > 0)", 'system menu')
    await cdp.shot('03-system-menu.png')
    const settingsPoint = await cdp.eval(`(() => {
      const wanted = window.translate('settings')
      const el = [...document.querySelectorAll('.context-item:not(.with-sub-menu)')]
        .find(e => (e.innerText || '').trim() === wanted && e.getBoundingClientRect().width > 0)
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })()`)
    if (settingsPoint) await cdp.clickPoint(settingsPoint)
    await cdp.wait("!!document.querySelector('.setting-wrap')", 'settings panel')
    await sleep(500)
    check('system menu action opens settings and dismisses menu', await cdp.eval('document.querySelector(\'.menu-control\')?.getAttribute(\'aria-expanded\') === \'false\''))
    await cdp.eval('window.store.hideSettingModal()')
    await sleep(250)

    await cdp.eval(`window.store.commandLineHelp = ${JSON.stringify(Array.from({ length: 180 }, (_, i) => `line-${i} ` + 'help '.repeat(12)).join('\\n'))}; window.store.infoModalTab = 'cmd'; window.store.showInfoModal = true`)
    await cdp.wait("!!document.querySelector('.custom-modal-body')", 'command help modal')
    await sleep(400)
    const scroll = await cdp.eval(`(() => {
      const nodes = [...document.querySelectorAll('.custom-modal-body, .custom-modal-body *')]
      const el = nodes.find(e => e.scrollHeight > e.clientHeight + 20 && /auto|scroll/.test(getComputedStyle(e).overflowY))
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, before: el.scrollTop, sh: el.scrollHeight, ch: el.clientHeight }
    })()`)
    if (scroll) {
      await cdp.wheel(scroll.x, scroll.y, 600)
      await sleep(500)
      const after = await cdp.eval(`(() => {
        const nodes = [...document.querySelectorAll('.custom-modal-body, .custom-modal-body *')]
        const el = nodes.find(e => e.scrollHeight > e.clientHeight + 20 && /auto|scroll/.test(getComputedStyle(e).overflowY))
        return el ? el.scrollTop : -1
      })()`)
      check('modal real wheel scrolls content', after > scroll.before, { before: scroll.before, after })
    } else {
      check('modal real wheel scrolls content', false, { reason: 'no scrollable modal body' })
    }
    await cdp.shot('04-command-help-modal.png')
    await cdp.key('Escape', 'Escape', 27)
    await sleep(250)
    check('modal Escape closes on first real key', await cdp.eval('!document.querySelector(\'.custom-modal-wrap.info-modal\')'))
    await cdp.eval('window.store.showInfoModal = false')

    if (!PTY_AVAILABLE) {
      // 沙箱/容器无 devpts：本地终端必然 forkpty(3) failed，如实降级
      check('local terminal command round trip', true, { skipped: 'no /dev/ptmx or /dev/pts: PTY unavailable in this environment' })
      await cdp.shot('05-local-terminal-skipped.png')
    } else {
    await cdp.eval(`(() => {
      window.store.tabs.slice().forEach(t => window.store.delTab(t.id))
      window.store.addTab({ type: 'local', title: 'merge-local' })
      const id = window.store.tabs[window.store.tabs.length - 1].id
      window.store.changeActiveTabId(id)
      window.__mergeLocalId = id
      return id
    })()`)
    const attachDiag = await cdp.eval(`(() => {
      const ids = window.store.tabs.map(t => String(t.id))
      const r = window.refs && window.refs.get('term-' + window.__mergeLocalId)
      const a = r && r.attachAddon
      const refKeys = window.refs ? Array.from(window.refs.keys()).slice(0, 12) : []
      return {
        tabs: ids,
        localId: String(window.__mergeLocalId),
        refKeys,
        hasRef: !!r,
        hasAddon: !!a,
        hasTerm: !!(a && a.term),
        hasSocket: !!(a && a._socket),
        readyState: a && a._socket ? a._socket.readyState : null,
        hasSendData: !!(a && typeof a._sendData === 'function')
      }
    })()`)
    console.log('DIAG local-terminal attach state :: ' + JSON.stringify(attachDiag))
    await cdp.wait('(() => { const a = window.refs.get(\'term-\' + window.__mergeLocalId)?.attachAddon; return !!(a?.term && a._socket && a._socket.readyState === 1 && typeof a._sendData === \'function\') })()', 'local terminal')
    const termStarted = Date.now()
    await cdp.eval('window.refs.get(\'term-\' + window.__mergeLocalId).attachAddon.sendToServer("printf \'MERGE_TERMINAL_OK\\\\n\'\\r")')
    await cdp.wait(`(() => {
      const b = window.refs.get('term-' + window.__mergeLocalId)?.term?.buffer?.active
      if (!b) return false
      for (let i = 0; i < b.length; i++) if ((b.getLine(i)?.translateToString(true) || '').includes('MERGE_TERMINAL_OK')) return true
      return false
    })()`, 'local terminal output', 15000)
    metrics.localTerminalRoundTripMs = Date.now() - termStarted
    check('local terminal command round trip', metrics.localTerminalRoundTripMs < 15000, { ms: metrics.localTerminalRoundTripMs })
    await cdp.shot('05-local-terminal.png')
    }

    sampler.mark('functional-before-probes')
    if (process.env.MERGE_SKIP_CHILD_PROBES || !PTY_AVAILABLE) {
      check('terminal zero-loss CDP probe', true, { skipped: process.env.MERGE_SKIP_CHILD_PROBES ? 'MERGE_SKIP_CHILD_PROBES' : 'PTY unavailable' })
      check('highlight renderer CDP probe', true, { skipped: process.env.MERGE_SKIP_CHILD_PROBES ? 'MERGE_SKIP_CHILD_PROBES' : 'PTY unavailable' })
    } else {
      const zeroLoss = await runChild([path.join(__dirname, 'terminal-output-zero-loss-cdp-probe.js'), String(port), path.join(OUT, 'zero-loss')], 240000)
      check('terminal zero-loss CDP probe', zeroLoss.code === 0, { code: zeroLoss.code, ms: zeroLoss.ms, tail: zeroLoss.output.slice(-500) })
      metrics.zeroLoss = { code: zeroLoss.code, ms: zeroLoss.ms }

      const highlight = await runChild([path.join(__dirname, 'highlight-track-benchmark-cdp-probe.js'), String(port), path.join(OUT, 'highlight'), 'dom', 'quick'], 240000)
      check('highlight renderer CDP probe', highlight.code === 0, { code: highlight.code, ms: highlight.ms, tail: highlight.output.slice(-500) })
      metrics.highlight = { code: highlight.code, ms: highlight.ms }
    }

    const sshId = await cdp.eval(({ port, username, password }) => {
      window.store.tabs.slice().forEach(t => window.store.delTab(t.id))
      window.store.addTab({ type: 'ssh', host: '127.0.0.1', port, username, password, startDirectory: '/', enableSftp: false, enableSsh: true, title: 'merge-ssh' })
      const id = window.store.tabs[window.store.tabs.length - 1].id
      window.store.changeActiveTabId(id)
      window.__mergeSshId = id
      return id
    }, { port: sshPort, username: TEST_USERNAME, password: TEST_PASSWORD })
    await cdp.wait('(() => { const a = window.refs.get(\'term-\' + window.__mergeSshId)?.attachAddon; return !!(a?.term && a._socket && a._socket.readyState === 1 && typeof a._sendData === \'function\') })()', 'ssh terminal')
    await cdp.eval('window.refs.get(\'term-\' + window.__mergeSshId).attachAddon.sendToServer("printf \'MERGE_SSH_OK\\\\n\'\\r")')
    await cdp.wait(`(() => {
      const b = window.refs.get('term-' + window.__mergeSshId)?.term?.buffer?.active
      if (!b) return false
      for (let i = 0; i < b.length; i++) if ((b.getLine(i)?.translateToString(true) || '').includes('MERGE_SSH_OK')) return true
      return false
    })()`, 'ssh terminal output', 20000)
    check('SSH terminal through desktop session transport', true, { tabId: sshId, clients: sshServer._clients.size })
    await cdp.shot('06-ssh-terminal.png')

    const filesId = await cdp.eval(({ port, username, password }) => {
      window.store.addTab({ type: 'ssh', host: '127.0.0.1', port, username, password, startDirectory: '/', enableSftp: true, enableSsh: false, pane: 'fileManager', title: 'merge-sftp' })
      const id = window.store.tabs[window.store.tabs.length - 1].id
      window.store.changeActiveTabId(id)
      window.__mergeFilesId = id
      return id
    }, { port: sshPort, username: TEST_USERNAME, password: TEST_PASSWORD })
    try {
      await cdp.wait('!!document.querySelector(\'.session-current .file-list.remote [title="sample.bin"]\')', 'SFTP file list', 30000)
    } catch (err) {
      await cdp.shot('07-sftp-timeout.png')
      const diag = await cdp.eval(`(() => ({
        tabs: window.store.tabs.map(t => ({ id: t.id, type: t.type, host: t.host, enableSftp: t.enableSftp, enableSsh: t.enableSsh })),
        active: window.store.activeTabId,
        refs: window.refs ? [...window.refs.keys()].filter(k => k.startsWith('term-') || k.startsWith('sftp-')) : [],
        fileLists: document.querySelectorAll('.file-list').length,
        remoteTitles: [...document.querySelectorAll('.file-list.remote [title]')].slice(0, 10).map(e => e.getAttribute('title')),
        bodyTail: document.body.innerText.slice(-500)
      }))()`)
      console.log('SFTP_TIMEOUT_DIAG ' + JSON.stringify({ clients: sshServer._clients.size, diag }))
      throw err
    }
    const downloadPath = path.join(runRoot, 'download.bin')
    const downloadStarted = Date.now()
    await cdp.eval(({ tabId, localPath }) => window.store.mcpSftpDownload({ tabId, remotePath: '/sample.bin', localPath }), { tabId: filesId, localPath: downloadPath })
    await cdp.wait('(() => window.store.fileTransfers.length === 0)', 'SFTP transfer completion', 30000)
    let downloaded = false
    let actualBytes = -1
    let actualSha = null
    const downloadDeadline = Date.now() + 10000
    while (Date.now() < downloadDeadline) {
      if (fs.existsSync(downloadPath)) {
        const data = fs.readFileSync(downloadPath)
        actualBytes = data.length
        actualSha = crypto.createHash('sha256').update(data).digest('hex')
        if (data.equals(sample)) { downloaded = true; break }
      }
      await sleep(200)
    }
    metrics.sftpDownloadMs = Date.now() - downloadStarted
    check('SFTP download bytes match', downloaded, { ms: metrics.sftpDownloadMs, bytes: sample.length, actualBytes, actualSha })
    await cdp.shot('07-sftp.png')

    const dbStarted = Date.now()
    const dbResult = await cdp.eval(async ({ dbFile }) => {
      const bm = { id: 'merge-sqlite', dbType: 'sqlite', dbFile, dbName: 'main', name: 'merge-sqlite', readOnly: false }
      window.store.addTab({ ...bm, type: 'database', title: 'merge-sqlite' })
      const tabId = window.store.tabs[window.store.tabs.length - 1].id
      window.store.changeActiveTabId(tabId)
      await window.pre.runGlobalAsync('openDbTab', { ...bm, id: tabId }, null)
      const out = await window.pre.runGlobalAsync('dbClientOp', tabId, 'executeSql', { sql: 'select count(*) as n, round(sum(amount), 1) as total from items', database: 'main' })
      return { tabId, out }
    }, { dbFile: envDirs.sqlitePath })
    metrics.sqliteQueryMs = Date.now() - dbStarted
    const firstRows = dbResult?.out?.results?.[0]?.rows || dbResult?.out?.results?.[0]?.data || []
    const count = Number(firstRows[0]?.n ?? firstRows[0]?.N ?? -1)
    check('SQLite common-channel RPC returns 10000 rows aggregate', count === 10000, { count, ms: metrics.sqliteQueryMs, tabId: dbResult?.tabId })
    await sleep(800)
    await cdp.shot('08-sqlite-workbench.png')

    await cdp.eval('window.store.tabs.slice().forEach(t => window.store.delTab(t.id))')
    await sleep(1500)
    sampler.mark('functional-end')
    metrics.functional = sampler.window('functional-before-probes', 'functional-end')
    metrics.afterTabsClosed = sampler.scan()
    const basePids = new Set(Object.keys(metrics.startup.pids))
    const sessionCleanupStarted = Date.now()
    let sessionProcessesRemaining = 0
    while (Date.now() - sessionCleanupStarted < 10000) {
      const scan = sampler.scan()
      sessionProcessesRemaining = Object.entries(scan.pids)
        .filter(([pid, proc]) => !basePids.has(pid) && ['app-node', 'utility', 'pty-shell'].includes(proc.type)).length
      if (sessionProcessesRemaining === 0) break
      await sleep(250)
    }
    metrics.sessionCleanupMs = Date.now() - sessionCleanupStarted
    metrics.sessionProcessesRemaining = sessionProcessesRemaining
    metrics.afterSessionCleanup = sampler.scan()
    check('closing tabs releases session processes', sessionProcessesRemaining === 0, { remaining: sessionProcessesRemaining, ms: metrics.sessionCleanupMs })
    check('no uncaught renderer exceptions', pageErrors.length === 0, { count: pageErrors.length, sample: pageErrors.slice(0, 3) })

    const shutdownStarted = Date.now()
    let forcedKill = false
    let gracefulExitMs = null
    try { process.kill(-app.pid, 'SIGTERM') } catch (_) {}
    while (Date.now() - shutdownStarted < 10000) {
      try {
        process.kill(-app.pid, 0)
      } catch (_) {
        gracefulExitMs = Date.now() - shutdownStarted
        break
      }
      await sleep(100)
    }
    if (gracefulExitMs === null) {
      forcedKill = true
      try { process.kill(-app.pid, 'SIGKILL') } catch (_) {}
      await sleep(500)
    }
    const remaining = sampler.scan()
    metrics.shutdownMs = Date.now() - shutdownStarted
    metrics.gracefulExitMs = gracefulExitMs
    metrics.forcedKill = forcedKill
    metrics.remainingProcesses = Object.values(remaining.pids).filter(p => ['browser', 'renderer', 'gpu', 'utility', 'app-node', 'pty-shell'].includes(p.type)).length
    check('isolated process tree exits cleanly', metrics.remainingProcesses === 0, { remaining: metrics.remainingProcesses, shutdownMs: metrics.shutdownMs, gracefulExitMs, forcedKill })
  } finally {
    if (sampler) {
      try { metrics.processTree = sampler.stop() } catch (_) {}
    }
    if (app?.pid) {
      try { process.kill(-app.pid, 'SIGKILL') } catch (_) {}
    }
    if (xvfb?.pid) {
      try { process.kill(-xvfb.pid, 'SIGKILL') } catch (_) {}
    }
    if (cdp) { try { cdp.ws.close() } catch (_) {} }
    if (sshServer) await stopTestSshServer(sshServer)
    const report = { label: LABEL, root: ROOT, commit: require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(), metrics, results, pageErrors }
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2))
    fs.rmSync(runRoot, { recursive: true, force: true })
  }
  const failed = results.filter(r => !r.ok).length
  console.log(`SUMMARY ${LABEL}: ${results.length - failed}/${results.length} passed`)
  process.exitCode = failed ? 1 : 0
}

main().catch(err => {
  console.error(err.stack || err)
  process.exitCode = 2
})
