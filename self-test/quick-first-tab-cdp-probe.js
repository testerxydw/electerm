#!/usr/bin/env node
'use strict'

// 快速方案：首 tab 左侧裁剪体检。
// 不跑 SSH/DB 完整往返，只用真实本地配置开一个真实书签页签 + 展开左栏，
// 量首 tab 的几何与逐 px 命中归属，直接算出“左侧被裁了多少像素”。
// 退出码即结论：0 = 未裁剪，1 = 仍有裁剪或异常。
//
// 用法：
//   <node24> self-test/quick-first-tab-cdp-probe.js [root] [profileDir] [outDir]

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const net = require('node:net')
const { spawn, execFileSync } = require('node:child_process')
const { DatabaseSync } = require('node:sqlite')
const WebSocket = require('ws')

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'))
const SOURCE_PROFILE = path.resolve(
  process.argv[3] || path.join(os.homedir(), '.config/electerm/users/default_user')
)
const OUT = path.resolve(
  process.argv[4] || path.join(__dirname, '2026-11-30-quick-first-tab-shots')
)
const ELECTRON = path.join(ROOT, 'node_modules/electron/dist/electron')
const APP_JS = path.join(ROOT, 'work/app/app.js')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const report = {
  label: 'quick-first-tab',
  root: ROOT,
  commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(),
  sourceProfile: SOURCE_PROFILE,
  out: OUT,
  pageErrorCount: 0,
  checks: {},
  screenshots: []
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
    if (typeof expression === 'function') {
      expression = `(${expression.toString()})(${JSON.stringify(arg)})`
    } else if (typeof arg === 'number') {
      timeout = arg
    }
    const out = await this.call('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    }, timeout)
    if (out.exceptionDetails) {
      throw new Error(
        out.exceptionDetails.exception?.description || out.exceptionDetails.text
      )
    }
    return out.result?.value
  }

  async wait (expression, label, timeout = 30000) {
    const started = Date.now()
    while (Date.now() - started < timeout) {
      try {
        if (await this.eval(expression, 10000)) return true
      } catch (_) {}
      await sleep(200)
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
  for (const dir of [home, config, data, tmp, profile]) {
    fs.mkdirSync(dir, { recursive: true })
  }

  const userDir = path.join(data, 'users', 'default_user')
  fs.mkdirSync(userDir, { recursive: true })
  const mainPath = path.join(userDir, 'electerm.db')
  const keyPath = path.join(userDir, 'storage-key.enc')
  snapshotSqlite(path.join(SOURCE_PROFILE, 'electerm.db'), mainPath)
  fs.copyFileSync(path.join(SOURCE_PROFILE, 'storage-key.enc'), keyPath)
  fs.chmodSync(mainPath, 0o600)
  fs.chmodSync(keyPath, 0o600)

  // 关掉会话还原/自动运行：否则隔离实例自己弹窗会盖住首 tab
  const main = new DatabaseSync(mainPath)
  const tables = new Set(
    main.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map(row => row.name)
  )
  for (const table of ['lastStates', 'autoRunWidgets', 'triggers']) {
    if (tables.has(table)) main.prepare(`DELETE FROM "${table}"`).run()
  }
  main.close()

  const dataDb = new DatabaseSync(path.join(userDir, 'electerm_data.db'))
  dataDb.exec('CREATE TABLE IF NOT EXISTS data (_id TEXT PRIMARY KEY, data TEXT)')
  const put = (id, value) => {
    dataDb.prepare('INSERT OR REPLACE INTO data (_id, data) VALUES (?, ?)')
      .run(id, JSON.stringify(value))
  }
  put('userConfigNoEncrypt', { allowMultiInstance: true })
  put('userConfig', {
    restoreSessionOnStart: false,
    restoreLastSession: false,
    restoreTerminalSessionOnReload: false,
    initDefaultTabOnStart: false,
    checkUpdateOnStart: false,
    rendererType: 'dom',
    scrollback: 5000,
    fontSize: 14,
    theme: 'dark'
  })
  dataDb.close()

  const sshDir = path.join(home, '.ssh')
  fs.mkdirSync(sshDir, { recursive: true })
  const knownHosts = path.join(os.homedir(), '.ssh/known_hosts')
  if (fs.existsSync(knownHosts)) {
    fs.copyFileSync(knownHosts, path.join(sshDir, 'known_hosts'))
    fs.chmodSync(path.join(sshDir, 'known_hosts'), 0o600)
  }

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
              timer = setTimeout(
                () => reject(new Error('WebSocket open timeout')),
                5000
              )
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
  throw new Error(
    `Electron CDP connection timeout${lastError ? `: ${lastError.message}` : ''}`
  )
}

async function main () {
  const requiredFiles = [
    ELECTRON,
    APP_JS,
    path.join(SOURCE_PROFILE, 'electerm.db'),
    path.join(SOURCE_PROFILE, 'storage-key.enc')
  ]
  for (const file of requiredFiles) {
    if (!fs.existsSync(file)) throw new Error(`missing ${file}`)
  }

  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'electerm-quick-first-tab-'))
  fs.chmodSync(runRoot, 0o700)
  let app
  let cdp
  try {
    const envDirs = seedIsolatedProfile(runRoot)
    report.isolation = {
      runRoot,
      dataPath: envDirs.data,
      electronUserData: envDirs.profile,
      copied: ['electerm.db', 'storage-key.enc', '.ssh/known_hosts (public host keys only)'],
      startupConfig: 'isolated synthetic config; restore and auto-run disabled',
      clearedFromCopy: ['lastStates', 'autoRunWidgets', 'triggers']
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
    delete env.SSH_AUTH_SOCK
    app = spawn('xvfb-run', [
      '-a', '-s', '-screen 0 1680x1050x24', ELECTRON, APP_JS,
      '--no-sandbox', '--disable-gpu', '--enable-precise-memory-info',
      `--remote-debugging-port=${port}`, `--user-data-dir=${envDirs.profile}`,
      '--window-size=1680,1050', '--window-position=0,0'
    ], { cwd: ROOT, env, detached: true, stdio: 'ignore' })

    cdp = await connectCdp(port)
    await cdp.call('Page.enable')
    await cdp.wait('!!(window.store?.configLoaded && window.et?.wsOpened)', 'application boot', 60000)
    await sleep(1200)
    await cdp.shot('01-sidebar-startup.png')

    const inventory = await cdp.eval(`(() => {
      const byType = {}
      for (const b of window.store.bookmarks || []) {
        byType[b.type] = (byType[b.type] || 0) + 1
      }
      return {
        bookmarks: (window.store.bookmarks || []).length,
        byType
      }
    })()`)
    report.checks.realProfileInventory = inventory
    report.checks.realProfileLoaded = inventory.bookmarks > 0

    const selected = await cdp.eval(`(() => {
      const bookmarks = window.store.bookmarks || []
      const terminalTypes = new Set(['local', 'ssh', 'telnet', 'serial', 'rlogin'])
      const bookmark = bookmarks.find(b => b.type === 'local') ||
        bookmarks.find(b => b.type === 'ssh') ||
        bookmarks.find(b => terminalTypes.has(b.type)) ||
        bookmarks.find(b => b.type !== 'database')
      if (!bookmark) return { selected: false }
      window.store.tabs.slice().forEach(t => window.store.delTab(t.id))
      window.store.addTab({ ...bookmark, type: bookmark.type })
      const tab = window.store.tabs[window.store.tabs.length - 1]
      window.store.changeActiveTabId(tab.id)
      return {
        selected: true,
        type: bookmark.type,
        tabId: tab.id
      }
    })()`)
    report.checks.selectedBookmark = selected
    await cdp.wait('document.querySelectorAll(\'.tab\').length === 1', 'single real bookmark tab', 15000)
    await cdp.eval(`(() => {
      if (!window.store._leftSideBarOpen) window.store.toggleLeftSideBar()
    })()`)
    await cdp.wait('!!(window.store._leftSideBarOpen && document.querySelector(\'.sidebar:not(.collapsed)\'))', 'open sidebar', 15000)
    await sleep(500)

    const geometry = await cdp.eval(`(() => {
      const pick = selector => {
        const el = document.querySelector(selector)
        if (!el) return null
        const r = el.getBoundingClientRect()
        const cs = getComputedStyle(el)
        return {
          rect: { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom },
          position: cs.position,
          zIndex: cs.zIndex,
          display: cs.display,
          overflow: cs.overflow,
          collapsed: el.classList.contains('collapsed')
        }
      }
      const tabs = pick('.tabs')
      const sidebar = pick('.sidebar')
      const menu = pick('.menu-control')
      const firstTab = pick('.tab')
      const layoutWrap = pick('.layout-wrap')
      const firstPane = pick('.layout-item.v1')
      const overlap = (a, b) => {
        if (!a || !b) return 0
        const width = Math.max(0, Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.x, b.rect.x))
        const height = Math.max(0, Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.y, b.rect.y))
        return width * height
      }
      let firstTabTopLeftHit = false
      if (firstTab) {
        const x = Math.max(0, firstTab.rect.x + Math.min(8, firstTab.rect.width / 2))
        const y = firstTab.rect.y + Math.min(8, firstTab.rect.height / 2)
        const hit = document.elementFromPoint(x, y)
        firstTabTopLeftHit = !!hit?.closest?.('.tab')
      }
      return {
        tabs,
        sidebar,
        menu,
        firstTab,
        layoutWrap,
        firstPane,
        tabCount: document.querySelectorAll('.tab').length,
        firstTabVsSidebarOverlap: overlap(firstTab, sidebar),
        firstTabVsMenuOverlap: overlap(firstTab, menu),
        tabsVsSidebarOverlap: overlap(tabs, sidebar),
        firstTabOffscreenLeft: firstTab ? Math.max(0, -firstTab.rect.x) : null,
        tabsOffscreenLeft: tabs ? Math.max(0, -tabs.rect.x) : null,
        firstTabTopLeftHit
      }
    })()`)
    report.checks.layoutGeometry = geometry
    report.checks.singleRealBookmarkTab = selected.selected === true && geometry.tabCount === 1
    report.checks.sidebarOpen = !!geometry.sidebar && !geometry.sidebar.collapsed && geometry.sidebar.rect.width > 0
    report.checks.tabAvoidsSidebar = geometry.firstTabVsSidebarOverlap === 0 &&
      geometry.firstTabVsMenuOverlap === 0 &&
      geometry.tabsVsSidebarOverlap === 0
    report.checks.firstTabFullyVisible = !!geometry.firstTab &&
      !!geometry.tabs &&
      geometry.firstTabOffscreenLeft === 0 &&
      geometry.tabsOffscreenLeft === 0 &&
      geometry.firstTab.rect.width > 0 &&
      geometry.firstTab.rect.x >= 0 &&
      geometry.firstTabTopLeftHit === true
    await cdp.shot('02-sidebar-open-tab.png')
    await cdp.shot('03-top-left-detail.png', { x: 0, y: 0, width: 920, height: 260 })
    report.checks.noRendererExceptions = report.pageErrorCount === 0
  } catch (err) {
    report.failure = err.message
    process.exitCode = 1
  } finally {
    if (app?.pid) {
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

  const requiredChecks = [
    'realProfileLoaded',
    'singleRealBookmarkTab',
    'sidebarOpen',
    'tabAvoidsSidebar',
    'firstTabFullyVisible',
    'noRendererExceptions'
  ]
  const ok = requiredChecks.every(key => report.checks[key] === true)
  if (!ok && !process.exitCode) process.exitCode = 1
  console.log(JSON.stringify({
    commit: report.commit,
    realProfileLoaded: report.checks.realProfileLoaded,
    singleRealBookmarkTab: report.checks.singleRealBookmarkTab,
    sidebarOpen: report.checks.sidebarOpen,
    tabAvoidsSidebar: report.checks.tabAvoidsSidebar,
    firstTabFullyVisible: report.checks.firstTabFullyVisible,
    pageErrorCount: report.pageErrorCount,
    failure: report.failure || null,
    screenshots: report.screenshots
  }, null, 2))
}

main().catch(err => {
  console.error(err.message)
  process.exitCode = 2
})
