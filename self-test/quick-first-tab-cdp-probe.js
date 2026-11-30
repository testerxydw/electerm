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
const { spawn } = require('node:child_process')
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
  snapshotSqlite(path.join(SOURCE_PROFILE, 'electerm.db'), mainPath)
  fs.chmodSync(mainPath, 0o600)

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
