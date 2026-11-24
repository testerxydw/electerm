#!/usr/bin/env node
// 用法：npm run compile && node self-test/quick-command-dedup-cdp-probe.js
// 退出码：0 全通过；1 产品判据失败；2 环境启动失败。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const {
  Cdp, getJson, findPageTarget, sleep, waitFor, makeChecker
} = require('./db-ui-helpers')

const ROOT = path.join(__dirname, '..')
const DISPLAY = process.env.QD_DISPLAY || ':158'
const PORT = process.env.QD_PORT || '9380'
const IPORT = process.env.QD_IPORT || '9381'
const SHOT_DIR = path.join(__dirname, '2026-11-24-quick-command-dedup-shots')
const J = JSON.stringify
const { check, results } = makeChecker()
const RUN = fs.mkdtempSync(path.join(os.tmpdir(), 'electerm-qm-dedup-'))

const initial = [
  { id: 'keep-a1', name: 'Deploy', commands: [{ command: 'make', delay: 100 }] },
  { id: 'drop-a2', name: ' deploy ', commands: [{ command: 'MAKE', delay: 900 }] },
  { id: 'keep-a3', name: 'Deploy', commands: [{ command: 'make clean' }] },
  { id: 'keep-b1', name: 'Input', commands: [{ command: 'whoami', enter: false }] },
  { id: 'keep-b2', name: 'Input', commands: [{ command: 'whoami', enter: true }] },
  { id: 'keep-c1', name: '', commands: [{ command: 'pwd' }] },
  { id: 'keep-c2', name: '', commands: [{ command: 'pwd' }] }
]
const imported = [
  { id: 'new-1', name: 'Imported', commands: [{ command: 'echo one', enter: true }] },
  { id: 'new-2', name: ' imported ', commands: [{ command: 'ECHO ONE', enter: true, delay: 500 }] },
  { id: 'keep-a1', name: 'Changed', commands: [{ command: 'other' }] },
  { id: 'new-3', name: 'Deploy', commands: [{ command: 'make', enter: true }] },
  { id: 'new-4', name: 'Fresh', commands: [{ command: 'pwd' }] }
]
const importFile = path.join(RUN, 'quick-commands.json')
fs.writeFileSync(importFile, J(imported))

const MAIN_STUB = `
(() => {
  const req = process.mainModule && process.mainModule.require
    ? process.mainModule.require
    : require
  const { dialog } = req('electron')
  if (dialog.__qdStub) return 'already'
  dialog.__qdStub = true
  global.__qdQueue = global.__qdQueue || []
  const orig = dialog.showOpenDialogSync.bind(dialog)
  dialog.showOpenDialogSync = function (...args) {
    const file = global.__qdQueue.shift()
    return file ? [file] : orig(...args)
  }
  return 'stub-installed'
})()`

const PROBE = `
(() => {
  const vis = el => !!el && el.getClientRects().length > 0 &&
    getComputedStyle(el).visibility !== 'hidden'
  const text = el => String((el && el.innerText) || '').replace(/\\s+/g, ' ').trim()
  const point = el => {
    if (!vis(el)) return null
    el.scrollIntoView({ block: 'center', inline: 'center' })
    const r = el.getBoundingClientRect()
    return {
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      w: Math.round(r.width),
      h: Math.round(r.height)
    }
  }
  const root = () => [...document.querySelectorAll('.setting-tabs-quick-commands')].find(vis)
  const modal = () => [...document.querySelectorAll('.dup-quick-commands-modal')].find(vis)
  const button = (scope, pred) => [...scope.querySelectorAll('button')].find(el => vis(el) && pred(el))
  const info = el => {
    const s = getComputedStyle(el)
    return {
      sh: el.scrollHeight,
      ch: el.clientHeight,
      st: el.scrollTop,
      oy: s.overflowY,
      width: Math.round(el.getBoundingClientRect().width),
      top: Math.round(el.getBoundingClientRect().top),
      bottom: Math.round(el.getBoundingClientRect().bottom)
    }
  }
  window.__qd = {
    root,
    modal,
    seed: items => window.store.setItems('quickCommands', items),
    open: () => window.store.handleOpenQuickCommandsSetting(),
    ids: () => (window.store.quickCommands || []).map(item => item.id),
    entry: () => point((root() || document).querySelector('.dup-quick-commands-entry')),
    upload: () => point((root() || document).querySelector('.upload-bookmark-icon button')),
    checkbox: i => {
      const m = modal()
      return point(m && m.querySelectorAll('.dup-row .ant-checkbox-wrapper')[i])
    },
    delete: () => point(modal() && modal().querySelector('.dup-modal-del')),
    close: () => point(modal() && (modal().querySelector('.dup-modal-foot button:not(.dup-modal-del)') || modal().querySelector('.ant-modal-close'))),
    state: () => {
      const m = modal()
      if (!m) return null
      const body = m.querySelector('.ant-modal-body')
      const footer = m.querySelector('.ant-modal-footer')
      const header = m.querySelector('.ant-modal-header')
      return {
        title: text(m.querySelector('.ant-modal-title')),
        groups: m.querySelectorAll('.dup-group').length,
        rows: [...m.querySelectorAll('.dup-row')].map(row => ({
          id: row.getAttribute('data-qm-id'),
          name: text(row.querySelector('.dup-row-name')),
          checked: !!row.querySelector('.ant-checkbox-checked')
        })),
        empty: text(m.querySelector('.ant-empty')),
        deleteText: text(m.querySelector('.dup-modal-del')),
        body: info(body),
        footer: info(footer),
        header: info(header),
        docTop: document.scrollingElement ? document.scrollingElement.scrollTop : -1,
        viewport: { w: window.innerWidth, h: window.innerHeight }
      }
    },
    messages: () => [...document.querySelectorAll('.message-item')].filter(vis).map(text)
  }
  return 'qd-probe-installed'
})()`

let xvfb = null
let app = null
let page = null
let mainCdp = null

async function stopChild (child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise(resolve => child.once('exit', resolve))
  try {
    process.kill(-child.pid, 'SIGTERM')
  } catch (err) {
    if (err.code === 'ESRCH') return
    throw err
  }
  if (await Promise.race([exited.then(() => false), sleep(5000).then(() => true)])) {
    try { process.kill(-child.pid, 'SIGKILL') } catch (err) {}
  }
}

async function cleanup () {
  if (page) page.ws.close()
  if (mainCdp) mainCdp.ws.close()
  for (const child of [app, xvfb]) {
    try { await stopChild(child) } catch (err) {}
  }
  fs.rmSync(RUN, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
}

async function connect (port, pageTarget) {
  for (let i = 0; i < 90; i++) {
    const targets = await getJson('http://127.0.0.1:' + port + '/json/list').catch(() => null)
    const target = pageTarget ? findPageTarget(targets || []) : (targets || []).find(t => t.webSocketDebuggerUrl)
    if (target) {
      const cdp = new Cdp(target.webSocketDebuggerUrl)
      await cdp.ready
      await cdp.call('Runtime.enable', {})
      if (pageTarget) {
        await cdp.call('Page.enable', {})
        await cdp.call('Log.enable', {})
        await cdp.call('Page.bringToFront', {})
      }
      return cdp
    }
    await sleep(500)
  }
  throw new Error('CDP target timeout on port ' + port)
}

async function clickPoint (cdp, value, label) {
  if (!value || !(value.w > 2 && value.h > 2)) {
    throw new Error('No clickable point: ' + label + ' ' + J(value))
  }
  await cdp.click(value.x, value.y)
  await sleep(250)
}

async function main () {
  const targets = await getJson('http://127.0.0.1:' + PORT + '/json/list').catch(() => null)
  const mainTargets = await getJson('http://127.0.0.1:' + IPORT + '/json/list').catch(() => null)
  if (targets || mainTargets) throw new Error('CDP port already in use')

  const home = path.join(RUN, 'home')
  const tmp = path.join(RUN, 'tmp')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(tmp, { recursive: true })
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS
  Object.assign(env, {
    DISPLAY,
    HOME: home,
    TMPDIR: tmp,
    XDG_CONFIG_HOME: path.join(RUN, 'config'),
    DATA_PATH: path.join(RUN, 'data'),
    DISABLE_GPU: '1'
  })

  xvfb = spawn('Xvfb', [DISPLAY, '-screen', '0', '1600x1000x24'], {
    env, stdio: 'ignore', detached: true
  })
  await sleep(800)
  if (xvfb.exitCode !== null) throw new Error('Xvfb failed to start')
  app = spawn(path.join(ROOT, 'node_modules/electron/dist/electron'), [
    'work/app/app.js',
    '--inspect=127.0.0.1:' + IPORT,
    '--remote-debugging-port=' + PORT,
    '--no-sandbox', '--disable-gpu', '--window-size=1600,1000'
  ], { cwd: ROOT, env, stdio: 'ignore', detached: true })

  mainCdp = await connect(IPORT, false)
  page = await connect(PORT, true)
  const booted = await waitFor(page, '!!(window.store && window.pre && window.translate)', 'boot', 40000)
  check('环境：Electron 渲染进程就绪', booted)
  if (!booted) throw new Error('renderer boot timeout')
  await sleep(1200)
  check('主进程文件对话框桩就位', await mainCdp.eval(MAIN_STUB) === 'stub-installed')
  await page.eval(PROBE)
  await page.eval('window.store.showModal = 0; window.store.showInfoModal = false')
  await page.eval('window.__qd.seed(' + J(initial) + '); window.__qd.open()')
  const listReady = await waitFor(page,
    '!!window.__qd.root() && !!window.__qd.entry() && window.__qd.ids().length === 7',
    'quick command settings', 20000)
  check('夹具：快速命令设置页与 7 条合成数据就绪', listReady)
  if (!listReady) throw new Error('quick command settings not ready')

  await clickPoint(page, await page.eval('window.__qd.entry()'), 'duplicate entry')
  const opened = await waitFor(page, '!!window.__qd.modal()', 'duplicate modal', 10000)
  check('存量清理：真实点击入口打开重复清单', opened)
  if (!opened) throw new Error('duplicate modal did not open')
  await sleep(500)
  const before = await page.eval('window.__qd.state()')
  check('存量清理：只列出 name+完整序列重复组', before.groups === 1 && before.rows.length === 2, before)
  check('存量清理：默认保留第一条、勾选其余', before.rows[0].checked === false && before.rows[1].checked === true, before.rows)
  check('存量清理：删除按钮默认统计 1 条', /(^|\D)1(\D|$)/.test(before.deleteText), before.deleteText)
  check('存量清理：正文可见且不产生全页滚动', before.body.ch > 0 && before.docTop === 0 &&
    before.body.width <= before.viewport.w, before)
  await page.shot(path.join(SHOT_DIR, 'duplicate-list.png'))

  await clickPoint(page, await page.eval('window.__qd.delete()'), 'delete selected')
  const deleted = await waitFor(page,
    '!window.__qd.modal() && !window.__qd.ids().includes("drop-a2")',
    'delete duplicate', 10000)
  const idsAfterDelete = await page.eval('window.__qd.ids()')
  check('存量清理：真实删除只移除勾选副本', deleted &&
    idsAfterDelete.length === 6 && idsAfterDelete.includes('keep-a1') && idsAfterDelete.includes('keep-a3'),
  idsAfterDelete)

  await clickPoint(page, await page.eval('window.__qd.entry()'), 'reopen duplicate entry')
  const empty = await waitFor(page, '!!window.__qd.modal() && window.__qd.state().empty.length > 0', 'empty state', 10000)
  check('存量清理：清理后显示无重复空态', empty)
  await clickPoint(page, await page.eval('window.__qd.close()'), 'close empty modal')

  await mainCdp.eval('global.__qdQueue.push(' + J(importFile) + ')')
  await clickPoint(page, await page.eval('window.__qd.upload()'), 'generic import')
  const importDone = await waitFor(page,
    'window.__qd.ids().length === 8 && window.__qd.ids().includes("new-1") && window.__qd.ids().includes("new-4")',
    'generic import completion', 15000)
  const idsAfterImport = await page.eval('window.__qd.ids()')
  check('通用导入：真实文件导入仅写入 2 条新命令', importDone && idsAfterImport.length === 8, idsAfterImport)
  check('通用导入：剔除批内语义重复、存量语义重复与同 ID 项',
    !idsAfterImport.includes('new-2') && !idsAfterImport.includes('new-3') &&
    idsAfterImport.filter(id => id === 'keep-a1').length === 1, idsAfterImport)
  const keepSnapshot = await page.eval('window.store.quickCommands.map(item => ({ id: item.id, name: item.name, commands: item.commands, command: item.command, hasCommands: Object.prototype.hasOwnProperty.call(item, "commands"), commandJson: JSON.stringify(item.commands) }))')
  const keep = keepSnapshot.find(item => item.id === 'keep-a1')
  const keepCommand = keep && keep.commandJson ? JSON.parse(keep.commandJson)[0] : null
  check('通用导入：同 ID 项不覆盖存量内容', keep && keep.name === 'Deploy' &&
    keepCommand && keepCommand.command === 'make', {
    name: keep && keep.name, command: keepCommand && keepCommand.command, snapshot: keep
  })
  const notice = await waitFor(page,
    'window.__qd.messages().some(text => /3/.test(text) && /duplicate|重复/i.test(text))',
    'skip notice', 5000)
  check('通用导入：显示跳过 3 条重复的提示', notice, await page.eval('window.__qd.messages()'))
  await page.shot(path.join(SHOT_DIR, 'after-import.png'))

  await clickPoint(page, await page.eval('window.__qd.entry()'), 'post-import duplicate entry')
  const stillEmpty = await waitFor(page,
    '!!window.__qd.modal() && window.__qd.state().empty.length > 0', 'post-import empty state', 10000)
  check('通用导入：导入后没有新增重复项', stillEmpty)
  await clickPoint(page, await page.eval('window.__qd.close()'), 'close post-import modal')

  const errors = page.tail(12).filter(line => /EX |Uncaught|TypeError|ReferenceError/i.test(line))
  check('运行期无未捕获前端异常', errors.length === 0, errors)
}

main().then(() => {
  const failed = results.filter(r => !r.ok)
  console.log('\nRESULT total=' + results.length + ' pass=' + (results.length - failed.length) + ' fail=' + failed.length)
  return cleanup().then(() => process.exit(failed.length ? 1 : 0))
}).catch(async err => {
  console.error('PROBE ERROR: ' + (err.stack || err.message))
  if (page) {
    try { console.error('console tail: ' + J(page.tail(12))) } catch (e) {}
  }
  await cleanup()
  process.exit(2)
})
