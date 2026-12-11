#!/usr/bin/env node
/**
 * 书签表单"数据库"页签回归探针（formItemLayout is not defined）
 *
 * 背景：上游合并把 renderFormItem 内的自定义渲染抽成 renderCustomItem(item, form, ctxProps)，
 * 但 dbFilePicker/dbCaFilePicker 分支仍引用外层 formItemLayout，新函数没接住 →
 * 新建书签切到「数据库」页签即抛 ReferenceError。
 *
 * 判据：
 *   1) 打开新建书签表单，切到「数据库」类型/页签，页面无未捕获异常（formItemLayout is not defined 消失）
 *   2) 数据库字段渲染出来：主机/端口/用户名/密码 表单项可见
 *   3) 类型切换联动（ssh → database）不抛错
 *
 * 用法：
 *   1) npm run compile（探针加载 work/app 产物）
 *   2) Xvfb <display> 起好（默认 :153）
 *   3) node self-test/bookmark-db-tab-cdp-probe.js [display] [port] [shotDir]
 *
 * 凭据：无 —— 临时 HOME + 临时 DATA_PATH 的自建实例，不发起真实连接。
 */
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const { spawn } = require('node:child_process')
const { getJson, Cdp, sleep, waitFor, findPageTarget, makeChecker } = require('./db-ui-helpers')

const ROOT = path.join(__dirname, '..')
const DISPLAY = process.argv[2] || ':153'
const PORT = process.argv[3] || '9251'
const SHOT_DIR = path.join(ROOT, process.argv[4] || 'self-test/2026-12-11-bookmark-db-tab-shots')

const RUN = fs.mkdtempSync(path.join(os.tmpdir(), 'electerm-bkdb-'))
const HOME = path.join(RUN, 'home')
const DATA = path.join(RUN, 'data')
const LOG_FILE = path.join(RUN, 'app.log')
let childPid = null

const J = v => JSON.stringify(v)

function launch () {
  fs.mkdirSync(HOME, { recursive: true })
  fs.mkdirSync(path.join(RUN, 'tmp'), { recursive: true })
  const env = {
    ...process.env,
    DISPLAY,
    HOME,
    XDG_CONFIG_HOME: path.join(RUN, 'config'),
    TMPDIR: path.join(RUN, 'tmp'),
    DATA_PATH: DATA
  }
  const out = fs.openSync(LOG_FILE, 'a')
  const child = spawn('dbus-run-session', [
    '--',
    path.join(ROOT, 'node_modules/electron/dist/electron'),
    'work/app/app.js',
    '--remote-debugging-port=' + PORT,
    '--no-sandbox',
    '--window-size=1600,1000'
  ], { cwd: ROOT, env, detached: true, stdio: ['ignore', out, out] })
  fs.closeSync(out)
  child.unref()
  childPid = child.pid
  return child
}

function die (why) {
  try {
    if (childPid) process.kill(-childPid, 'SIGTERM')
  } catch (e) { /* 已没了 */ }
  console.error('FATAL ' + why)
  try {
    const tail = fs.readFileSync(LOG_FILE, 'utf8').split('\n')
    console.error('主进程日志尾巴：\n' + tail.slice(-25).join('\n'))
  } catch (e) { /* 日志读不出 */ }
  if (process.env.KEEP_TMP) {
    console.error('临时目录保留以便排查：' + RUN)
  } else {
    try {
      fs.rmSync(RUN, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
    } catch (e) { /* 已没 */ }
  }
  process.exit(1)
}

async function targets () {
  return getJson('http://127.0.0.1:' + PORT + '/json/list').catch(() => null)
}

async function waitCdp (tries = 90) {
  for (let i = 0; i < tries; i++) {
    const list = await targets()
    const page = list && findPageTarget(list)
    if (page) {
      const cdp = new Cdp(page.webSocketDebuggerUrl)
      await cdp.ready
      await cdp.call('Page.enable', {})
      await cdp.call('Runtime.enable', {})
      await cdp.call('Log.enable', {})
      cdp.events.length = 0
      await cdp.call('Emulation.setDeviceMetricsOverride', {
        width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false
      })
      return cdp
    }
    await sleep(1000)
  }
  throw new Error('端口 ' + PORT + ' 上没有 CDP 页面目标')
}

const HELPERS = `(() => {
  window.__hidden = el => {
    let n = el
    while (n && n !== document.body) {
      const s = getComputedStyle(n)
      if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return true
      n = n.parentElement
    }
    return false
  }
  window.__rendered = el => {
    let n = el
    while (n && n !== document.body) {
      const s = getComputedStyle(n)
      if (s.display === 'none' || s.visibility === 'hidden') return false
      n = n.parentElement
    }
    return !!el.getBoundingClientRect().width
  }
  window.__flat = s => String(s == null ? '' : s).replace(/\\s/g, '').toLowerCase()
  window.__items = () => [...document.querySelectorAll('.ant-form-item')].filter(window.__rendered)
  window.__itemByLabel = cands => {
    const list = cands.map(window.__flat)
    return window.__items().find(i => {
      const lab = i.querySelector('.ant-form-item-label label')
      return lab && list.some(c => window.__flat(lab.innerText).indexOf(c) >= 0)
    }) || null
  }
  // 书签类型切换：类型按钮组里按文案点（ssh / 数据库 / database …）
  window.__typeBtn = cands => {
    const list = cands.map(window.__flat)
    return [...document.querySelectorAll('button, .ant-radio-button-wrapper, [role="radio"], .bf-pills [role="radio"]')]
      .find(x => x.offsetParent !== null && list.some(c => window.__flat(x.innerText) === c || window.__flat(x.innerText).indexOf(c) >= 0)) || null
  }
  window.__typeBtnXY = cands => {
    const b = window.__typeBtn(cands)
    if (!b) return null
    b.scrollIntoView({ block: 'center', inline: 'nearest' })
    const r = b.getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
  }
  window.__fieldCount = () => window.__items().length
  return 1
})()`

async function main () {
  fs.mkdirSync(SHOT_DIR, { recursive: true })
  const child = launch()
  const cdp = await waitCdp()
  const readyExpr = `(() => {
    const s = window.store
    return !!(s && s.bookmarks && window.translate && typeof s.openBookmarkEdit === 'function')
  })()`
  const booted = await waitFor(cdp, readyExpr, '应用未就绪', 60000)
  if (!booted) {
    await cdp.call('Page.reload', { ignoreCache: true })
    if (!await waitFor(cdp, readyExpr, '重载后仍未就绪', 60000)) {
      throw new Error('重载后应用未就绪：' + JSON.stringify(cdp.tail(6)))
    }
  }
  await sleep(1500)
  await cdp.eval(HELPERS)
  const { check, results } = makeChecker()

  const click = async (p, ms = 500) => {
    if (!p) throw new Error('点击目标不存在')
    await cdp.move(p.x, p.y)
    await sleep(120)
    await cdp.click(p.x, p.y)
    await sleep(ms)
  }
  const shot = name => cdp.shot(path.join(SHOT_DIR, name))
  // Cdp 类已内置 events：收集 Runtime.exceptionThrown / console.error / Log.entryAdded(error)
  const pageErrors = () => cdp.events

  // 打开新建书签表单（等价于点侧栏「新建书签」）
  await cdp.eval('window.store.openBookmarkEdit({ id: "new-bookmark:" + Date.now(), title: "" })')
  if (!await waitFor(cdp, 'window.__fieldCount() > 0', '新建书签表单没出来', 12000)) {
    throw new Error('openBookmarkEdit 后等不到表单项：' + JSON.stringify(cdp.tail(5)))
  }
  await sleep(800)

  // 切到「数据库」类型（先试中文再试英文）
  const typeCands = [['数据库'], ['database'], ['ssh']]
  let clickedType = false
  for (const cands of typeCands) {
    const xy = await cdp.eval('window.__typeBtnXY(' + J(cands) + ')')
    if (xy) {
      await click(xy, 900)
      clickedType = true
      break
    }
  }
  check('书签类型按钮可点击（ssh/数据库 按钮组渲染）', clickedType, '类型按钮坐标')

  // 页面无 formItemLayout is not defined（也可能出现在先崩溃后的错误列表里）
  await sleep(800)
  const errText = pageErrors().join('\n')
  check('页面无 formItemLayout is not defined 异常',
    !/formItemLayout is not defined/.test(errText), pageErrors().slice(0, 5))

  // 数据库字段渲染出来：主机 / 端口 / 用户名 / 密码
  const fields = JSON.parse(await cdp.eval(`JSON.stringify(
    [['主机', 'host'], ['端口', 'port'], ['用户名', 'username'], ['密码', 'password']]
      .map(c => c.some(w => !!window.__itemByLabel([w])) ? 1 : 0)
  )`))
  check('数据库页签字段渲染（主机/端口/用户名/密码）', fields.every(Boolean), fields)

  // 切回 ssh 再切回 database，确认来回切换不抛错（联动路径也走 renderFormItem）
  const dbXY = await cdp.eval('window.__typeBtnXY(' + J(['数据库', 'database']) + ')')
  const sshXY = await cdp.eval('window.__typeBtnXY(' + J(['ssh']) + ')')
  let switched = true
  if (sshXY && dbXY) {
    await click(sshXY, 600)
    await click(dbXY, 900)
  } else {
    switched = false
  }
  check('类型来回切换不抛错', switched && !/formItemLayout is not defined/.test(pageErrors().join('\n')),
    pageErrors().slice(0, 5))

  await shot('database-tab.png')

  const fails = results.filter(r => !r.ok)
  console.log('\n==== bookmark-db-tab probe 结果 ====')
  for (const r of results) {
    console.log((r.ok ? 'PASS' : 'FAIL') + '  ' + r.name + (r.detail ? '  →  ' + JSON.stringify(r.detail).slice(0, 200) : ''))
  }
  console.log('----')
  console.log('页面异常收集：' + (pageErrors().length ? '\n  ' + pageErrors().join('\n  ') : '（无）'))
  console.log('----')
  console.log('total=' + results.length + ' pass=' + (results.length - fails.length) + ' fail=' + fails.length)

  try {
    if (childPid) process.kill(-childPid, 'SIGTERM')
  } catch (e) { /* 已没了 */ }
  if (process.env.KEEP_TMP) {
    console.error('临时目录保留以便排查：' + RUN)
  } else {
    try {
      fs.rmSync(RUN, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
    } catch (e) { /* 已没 */ }
  }
  process.exit(fails.length ? 1 : 0)
}

main().catch(e => die(e && e.stack || String(e)))
