#!/usr/bin/env node
'use strict'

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
const OUT = path.resolve(process.argv[4] || path.join(__dirname, '2026-11-30-upstream-real-config-shots'))
const ELECTRON = path.join(ROOT, 'node_modules/electron/dist/electron')
const APP_JS = path.join(ROOT, 'work/app/app.js')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const report = {
  label: 'upstream-real-config',
  root: ROOT,
  commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(),
  sourceProfile: SOURCE_PROFILE,
  out: OUT,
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
  for (const dir of [home, config, data, tmp, profile]) fs.mkdirSync(dir, { recursive: true })
  const userDir = path.join(data, 'users', 'default_user')
  fs.mkdirSync(userDir, { recursive: true })
  const mainPath = path.join(userDir, 'electerm.db')
  snapshotSqlite(path.join(SOURCE_PROFILE, 'electerm.db'), mainPath)
  fs.copyFileSync(path.join(SOURCE_PROFILE, 'storage-key.enc'), path.join(userDir, 'storage-key.enc'))
  fs.chmodSync(mainPath, 0o600)
  fs.chmodSync(path.join(userDir, 'storage-key.enc'), 0o600)

  const main = new DatabaseSync(mainPath)
  const tables = new Set(main.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name))
  for (const table of ['lastStates', 'autoRunWidgets', 'triggers']) {
    if (tables.has(table)) main.prepare(`DELETE FROM "${table}"`).run()
  }
  main.close()

  const dataDb = new DatabaseSync(path.join(userDir, 'electerm_data.db'))
  dataDb.exec('CREATE TABLE IF NOT EXISTS data (_id TEXT PRIMARY KEY, data TEXT)')
  const put = (id, value) => dataDb.prepare('INSERT OR REPLACE INTO data (_id, data) VALUES (?, ?)').run(id, JSON.stringify(value))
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
  const realSshDir = path.join(os.homedir(), '.ssh')
  const knownHosts = path.join(realSshDir, 'known_hosts')
  if (fs.existsSync(knownHosts)) {
    fs.copyFileSync(knownHosts, path.join(sshDir, 'known_hosts'))
    fs.chmodSync(path.join(sshDir, 'known_hosts'), 0o600)
  }
  // 真实 SSH 往返需要真实身份：复制私钥/公钥与 config 到隔离 HOME。
  // 只复制文件、不读取内容、不写入报告/日志（§9 纪律）。
  const copiedSsh = []
  if (fs.existsSync(realSshDir)) {
    for (const name of fs.readdirSync(realSshDir)) {
      if (!/^(id_.+|config)$/.test(name)) continue
      const src = path.join(realSshDir, name)
      if (!fs.statSync(src).isFile()) continue
      const dst = path.join(sshDir, name)
      fs.copyFileSync(src, dst)
      fs.chmodSync(dst, name === 'config' ? 0o600 : (name.endsWith('.pub') ? 0o644 : 0o600))
      copiedSsh.push(name)
    }
  }
  return { home, config, data, tmp, profile, copiedSsh }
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

async function main () {
  for (const file of [ELECTRON, APP_JS, path.join(SOURCE_PROFILE, 'electerm.db'), path.join(SOURCE_PROFILE, 'storage-key.enc')]) {
    if (!fs.existsSync(file)) throw new Error(`missing ${file}`)
  }
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'electerm-upstream-real-config-'))
  fs.chmodSync(runRoot, 0o700)
  const envDirs = seedIsolatedProfile(runRoot)
  console.log('isolated real profile ready')
  report.isolation = {
    runRoot,
    dataPath: envDirs.data,
    electronUserData: envDirs.profile,
    copied: ['electerm.db', 'storage-key.enc', '.ssh/known_hosts (public host keys only)',
      ...(envDirs.copiedSsh.length ? [`.ssh 身份文件（${envDirs.copiedSsh.length} 个，仅复制不读取）`] : [])],
    sshAgent: process.env.SSH_AUTH_SOCK ? 'inherited (socket only, no key material)' : 'none',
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
  // SSH_AUTH_SOCK 保留：agent 认证需要它（只借用 socket，不读取密钥内容）
  const app = spawn('xvfb-run', [
    '-a', '-s', '-screen 0 1680x1050x24', ELECTRON, APP_JS,
    '--no-sandbox', '--disable-gpu', '--enable-precise-memory-info',
    `--remote-debugging-port=${port}`, `--user-data-dir=${envDirs.profile}`,
    '--window-size=1680,1050', '--window-position=0,0'
  ], { cwd: ROOT, env, detached: true, stdio: 'ignore' })
  console.log('upstream electron spawned; connecting CDP')
  let cdp
  try {
    cdp = await connectCdp(port)
    console.log('CDP connected')
    await cdp.call('Page.enable')
    await cdp.wait('!!(window.store?.configLoaded && window.et?.wsOpened)', 'application boot', 60000)
    console.log('application boot ready')
    await sleep(1200)
    await cdp.shot('01-upstream-real-profile-startup.png')

    const inventory = await cdp.eval(`(() => {
      const byType = {}
      const byDbType = {}
      for (const b of window.store.bookmarks || []) {
        byType[b.type] = (byType[b.type] || 0) + 1
        if (b.type === 'database') byDbType[b.dbType || 'unknown'] = (byDbType[b.dbType || 'unknown'] || 0) + 1
      }
      return {
        bookmarks: (window.store.bookmarks || []).length,
        groups: (window.store.bookmarkGroups || []).length,
        quickCommands: (window.store.quickCommands || []).length,
        themes: (window.store.terminalThemes || []).length,
        byType,
        byDbType
      }
    })()`)
    report.checks.realProfileInventory = inventory
    report.checks.realProfileLoaded = inventory.bookmarks > 0 && inventory.groups > 0 && inventory.quickCommands > 0

    const selected = await cdp.eval(`(() => {
      const bookmarks = window.store.bookmarks || []
      const hasKey = b => !!(b.privateKey || b.privateKeyPath || b.identityFile)
      // 连得上优先：password > 私钥/identityFile > agent/其它
      const score = b => {
        if (b.authType === 'password') return 0
        if (hasKey(b)) return 1
        return 2
      }
      const sshCandidates = bookmarks.filter(b => b.type === 'ssh')
      sshCandidates.sort((a, b) => score(a) - score(b))
      const ssh = sshCandidates[0]
      const sqlTypes = ['mysql', 'mariadb', 'postgresql', 'sqlite']
      const databases = bookmarks.filter(b => b.type === 'database')
      const db = databases.find(b => sqlTypes.includes(b.dbType)) || databases[0]
      window.__upstreamRealProbe = { ssh, db }
      window.store.tabs.slice().forEach(t => window.store.delTab(t.id))
      if (ssh) {
        window.store.addTab({ ...ssh, type: 'ssh' })
        window.__upstreamRealSshId = window.store.tabs[window.store.tabs.length - 1].id
        window.store.changeActiveTabId(window.__upstreamRealSshId)
      }
      return {
        sshSelected: !!ssh,
        // 脱敏：只报告布尔与类型，绝不写 password / 私钥 / 主机凭据内容（§9）
        ssh: ssh
          ? { id: ssh.id, authType: ssh.authType || null, hasPassword: !!ssh.password, hasKey: hasKey(ssh) }
          : null,
        databaseSelected: !!db,
        databaseType: db?.dbType || null,
        sqlCapable: !!db && sqlTypes.includes(db.dbType)
      }
    })()`)
    report.checks.selectedBookmarks = selected
    const hasDatabaseClient = fs.existsSync(path.join(ROOT, 'src/app/lib/db-client/index.js')) &&
      fs.existsSync(path.join(ROOT, 'src/client/components/database/db-session.jsx'))
    report.checks.databaseClientAvailable = hasDatabaseClient
    await cdp.wait('document.querySelectorAll(\'.tab\').length >= 1', 'real bookmark tabs', 15000)
    await sleep(1000)

    const geometry = await cdp.eval(`(() => {
      const pick = selector => {
        const el = document.querySelector(selector)
        if (!el) return null
        const cs = getComputedStyle(el)
        return {
          rect: (() => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom } })(),
          position: cs.position,
          zIndex: cs.zIndex,
          display: cs.display,
          overflow: cs.overflow
        }
      }
      const tabs = pick('.tabs')
      const sidebar = pick('.sidebar')
      const menu = pick('.menu-control')
      const firstTab = pick('.tab')
      const tabsInner = pick('.tabs-inner')
      const layoutWrap = pick('.layout-wrap')
      const firstPane = pick('.layout-item.v1')
      const overlap = (a, b) => {
        if (!a || !b) return 0
        const width = Math.max(0, Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.x, b.rect.x))
        const height = Math.max(0, Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.y, b.rect.y))
        return width * height
      }
      const points = []
      const ys = [4, 12, 20, 30, tabs ? tabs.rect.bottom - 2 : 38, tabs ? tabs.rect.bottom + 2 : 42, tabs ? tabs.rect.bottom + 12 : 52]
      for (const y of ys) {
        for (const x of [0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 52, 56, 60, 64]) {
          const el = document.elementFromPoint(x, y)
          const semantic = el?.closest?.('.tab, .menu-control, .sidebar, .sidebar-bar, .tabs, .tabs-inner, .layout-wrap') || el
          points.push({
            x,
            y,
            tag: semantic?.tagName?.toLowerCase() || null,
            className: semantic?.className || null,
            insideFirstTab: !!semantic?.closest?.('.tab'),
            insideSidebar: !!semantic?.closest?.('.sidebar'),
            insideMenu: !!semantic?.closest?.('.menu-control')
          })
        }
      }
      return {
        tabs,
        tabsInner,
        firstTab,
        sidebar,
        menu,
        layoutWrap,
        firstPane,
        tabCount: document.querySelectorAll('.tab').length,
        firstTabVsSidebarOverlap: overlap(firstTab, sidebar),
        firstTabVsMenuOverlap: overlap(firstTab, menu),
        tabsVsSidebarOverlap: overlap(tabs, sidebar),
        // 首格外溢判据：单格布局用 margin-left 负值把标签栏拉到窗口左缘，
        // 容器一旦丢失 position absolute，首格 rect 会变成负 x，第一个 tab 被窗口裁掉
        firstTabOffscreenLeft: firstTab ? Math.max(0, -firstTab.rect.x) : null,
        tabsOffscreenLeft: tabs ? Math.max(0, -tabs.rect.x) : null,
        topLeftHitTests: points
      }
    })()`)
    report.checks.layoutGeometry = geometry
    report.checks.tabAvoidsSidebar = geometry.firstTabVsSidebarOverlap === 0 && geometry.firstTabVsMenuOverlap === 0 && geometry.tabsVsSidebarOverlap === 0
    report.checks.firstTabFullyVisible = geometry.firstTabOffscreenLeft === 0 && geometry.tabsOffscreenLeft === 0
    await cdp.shot('02-upstream-tab-sidebar-clearance.png')
    await cdp.shot('03-upstream-top-left-detail.png', { x: 0, y: 0, width: 920, height: 260 })

    let sshVerified = false
    if (selected.sshSelected) {
      try {
        await cdp.wait('(() => { const a = window.refs.get(\'term-\' + window.__upstreamRealSshId)?.attachAddon; return !!(a?.term && a._socket && a._socket.readyState === 1 && typeof a._sendData === \'function\') })()', 'real SSH terminal', 60000)
        await cdp.eval('window.refs.get(\'term-\' + window.__upstreamRealSshId).attachAddon.sendToServer("clear\\r")')
        await sleep(300)
        await cdp.eval('window.refs.get(\'term-\' + window.__upstreamRealSshId).attachAddon.sendToServer("printf \'UPSTREAM_REAL_BOOKMARK_OK\\\\n\'\\r")')
        await cdp.wait(`(() => {
          const b = window.refs.get('term-' + window.__upstreamRealSshId)?.term?.buffer?.active
          if (!b) return false
          for (let i = Math.max(0, b.length - 100); i < b.length; i++) {
            if ((b.getLine(i)?.translateToString(true) || '').includes('UPSTREAM_REAL_BOOKMARK_OK')) return true
          }
          return false
        })()`, 'real SSH marker', 30000)
        await sleep(400)
        await cdp.shot('04-upstream-real-ssh-cleared.png')
        sshVerified = true
      } catch (_) {
        // 失败时采集结构化诊断（终端尾部/连接状态），不输出凭据
        let diag = null
        try {
          diag = await cdp.eval(`(() => {
            const ref = window.refs.get('term-' + window.__upstreamRealSshId)
            const a = ref?.attachAddon
            const b = ref?.term?.buffer?.active
            const tail = []
            if (b) {
              for (let i = Math.max(0, b.length - 12); i < b.length; i++) {
                tail.push(b.getLine(i)?.translateToString(true) || '')
              }
            }
            const tab = (window.store.tabs || []).find(t => t.id === window.__upstreamRealSshId)
            return {
              hasRef: !!ref,
              hasAddon: !!a,
              hasTerm: !!a?.term,
              hasSocket: !!a?._socket,
              socketState: a?._socket?.readyState ?? null,
              hasSendData: typeof a?._sendData === 'function',
              tabStatus: tab?.status ?? null,
              tabError: tab?.error ?? null,
              tail: tail.join('\\n').slice(-1500)
            }
          })()`)
        } catch (_) {}
        report.checks.sshVerification = 'not verified: real bookmark did not reach a ready terminal'
        report.checks.sshDiagnostics = diag
      }
    }
    report.checks.realSshRoundTrip = sshVerified

    let dbVerified = false
    if (!hasDatabaseClient) {
      report.checks.realDatabaseReadonlyQuery = 'not run: target build has no database client'
    } else if (selected.databaseSelected) {
      try {
        await cdp.eval(`(() => {
          const { db } = window.__upstreamRealProbe
          window.store.addTab({ ...db, type: 'database' })
          window.__upstreamRealDbId = window.store.tabs[window.store.tabs.length - 1].id
          window.store.changeActiveTabId(window.__upstreamRealDbId)
        })()`)
        if (selected.sqlCapable) {
          const dbResult = await cdp.eval(async () => {
            const { db } = window.__upstreamRealProbe
            const tabId = window.__upstreamRealDbId
            await window.pre.runGlobalAsync('openDbTab', { ...db, id: tabId }, null)
            const out = await window.pre.runGlobalAsync('dbClientOp', tabId, 'executeSql', {
              sql: 'SELECT 1 AS upstream_probe',
              database: db.database || db.dbName || undefined
            })
            return { ok: !!out, resultCount: Array.isArray(out?.results) ? out.results.length : 0 }
          }, undefined, 60000)
          report.checks.realDatabaseReadonlyQuery = dbResult
          dbVerified = dbResult.ok
        } else {
          report.checks.realDatabaseReadonlyQuery = 'not run: selected bookmark has no SQL executeSql path'
        }
        await sleep(1000)
        await cdp.shot('05-upstream-real-database-readonly.png')
      } catch (_) {
        report.checks.realDatabaseReadonlyQuery = 'not verified: real database bookmark query failed'
      }
    }
    report.checks.realDatabaseRoundTrip = dbVerified

    // 设置页渲染：上游 ee8f16af 把设置页重写为函数式配置数组后新增的回归面。
    // rows 引用的 key 若不在 catalog 里，resolveField(undefined) 会抛错并被
    // LazyBoundary 兜底成 null —— 表现就是「设置页打开是空的」，页面无异常日志。
    try {
      await cdp.eval('window.store.openSetting()')
      await cdp.wait("!!document.querySelector('.setting-tabs-setting')", 'settings panel', 15000)
      const settingsInfo = await cdp.eval(`(() => {
        const panel = document.querySelector('.setting-tabs-setting')
        const navs = Array.from(document.querySelectorAll('.preferences-nav .item-list-unit'))
        const terminalNav = navs.find(b => (b.innerText || '').trim() === window.translate('terminal'))
        if (terminalNav) terminalNav.click()
        return {
          panelTextLen: panel ? (panel.innerText || '').length : 0,
          navCount: navs.length,
          terminalClicked: !!terminalNav
        }
      })()`)
      await sleep(900)
      const recordToggles = await cdp.eval(`
        document.querySelectorAll('#setting-recordInput, #setting-recordStripOsc, #setting-recordAvoidPassword').length
      `)
      await cdp.shot('06-upstream-real-settings-panel.png')
      report.checks.settingsPanel = {
        ...settingsInfo,
        recordToggles,
        rendered: settingsInfo.panelTextLen > 100 && settingsInfo.navCount > 0
      }
      report.checks.settingsPanelRendered = report.checks.settingsPanel.rendered && recordToggles === 3
      await cdp.eval('window.store.hideSettingModal()')
    } catch (_) {
      report.checks.settingsPanelRendered = false
    }
    report.checks.noRendererExceptions = report.pageErrorCount === 0
  } catch (err) {
    report.failure = err.message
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
    realProfileLoaded: report.checks.realProfileLoaded,
    tabAvoidsSidebar: report.checks.tabAvoidsSidebar,
    firstTabFullyVisible: report.checks.firstTabFullyVisible,
    realSshRoundTrip: report.checks.realSshRoundTrip,
    sshDiagnostics: report.checks.sshDiagnostics || null,
    databaseClientAvailable: report.checks.databaseClientAvailable,
    realDatabaseRoundTrip: report.checks.realDatabaseRoundTrip,
    realDatabaseReadonlyQuery: report.checks.realDatabaseReadonlyQuery,
    settingsPanelRendered: report.checks.settingsPanelRendered,
    settingsPanel: report.checks.settingsPanel || null,
    pageErrorCount: report.pageErrorCount,
    failure: report.failure || null,
    screenshots: report.screenshots
  }, null, 2))
}

main().catch(err => {
  console.error(err.message)
  process.exitCode = 2
})
