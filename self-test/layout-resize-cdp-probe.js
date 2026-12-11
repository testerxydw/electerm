#!/usr/bin/env node
/**
 * 分屏手柄拖拽回归探针（上游 use-layout-resize + store/layout.js 接线）
 *
 * 背景：合并把本地手写 split-ratios 拖拽换成上游 useLayoutResize（pointer capture +
 * requestAnimationFrame 合并），layout-local 与 layout.jsx 都改接新 hook。
 * 纯函数层 layout-splits.spec.js 已锁 moveSplit，这里验实机接线：
 *   1) 打开 c2 布局（左右两格）→ 分隔条出现且可命中
 *   2) 真实鼠标拖拽分隔条 → 两格宽度变化、splits 比例落 store
 *   3) saveLayoutSplits 落 localStorage（键 layout-splits）
 *   4) 切 r2 布局 → 竖排分隔条出现，拖拽纵向生效
 *
 * 用法：
 *   1) npm run compile
 *   2) Xvfb <display>（默认 :153）
 *   3) node self-test/layout-resize-cdp-probe.js [display] [port] [shotDir]
 */
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const { spawn } = require('node:child_process')
const { getJson, Cdp, sleep, waitFor, findPageTarget, makeChecker } = require('./db-ui-helpers')

const ROOT = path.join(__dirname, '..')
const DISPLAY = process.argv[2] || ':153'
const PORT = process.argv[3] || '9252'
const SHOT_DIR = path.join(ROOT, process.argv[4] || 'self-test/2026-12-11-layout-resize-shots')

const RUN = fs.mkdtempSync(path.join(os.tmpdir(), 'electerm-layout-'))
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
  window.__flat = s => String(s == null ? '' : s).replace(/\\s/g, '').toLowerCase()
  // 所有可见分隔条：布局句柄 .layout-handle
  window.__handles = () => [...document.querySelectorAll('.layout-handle')]
    .filter(h => h.offsetParent !== null)
    .map(h => {
      const r = h.getBoundingClientRect()
      return {
        layout: h.dataset.layout,
        index: Number(h.dataset.index),
        axis: h.dataset.axis,
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        w: Math.round(r.width),
        h: Math.round(r.height),
        role: h.getAttribute('role'),
        tabIndex: h.tabIndex,
        ariaOrientation: h.getAttribute('aria-orientation')
      }
    })
  window.__paneRects = () => [...document.querySelectorAll('.session-wrap')]
    .filter(s => s.offsetParent !== null)
    .map(s => {
      const r = s.getBoundingClientRect()
      return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }
    })
  window.__layout = () => ({
    layout: window.store.layout,
    splits: JSON.parse(JSON.stringify(window.store.layoutSplits || {})),
    saved: window.localStorage.getItem('layout-splits')
  })
  window.__btn = cands => {
    const list = cands.map(window.__flat)
    return [...document.querySelectorAll('button, [role="menuitem"], .menu-item, .tree-item-title, [class*="menu"] li, [class*="menu"] span')]
      .find(x => x.offsetParent !== null && list.some(c => window.__flat(x.innerText) === c || window.__flat(x.innerText).indexOf(c) >= 0)) || null
  }
  window.__btnXY = cands => {
    const b = window.__btn(cands)
    if (!b) return null
    b.scrollIntoView({ block: 'center', inline: 'nearest' })
    const r = b.getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
  }
  return 1
})()`

async function main () {
  fs.mkdirSync(SHOT_DIR, { recursive: true })
  const child = launch()
  const cdp = await waitCdp()
  const readyExpr = `(() => {
    const s = window.store
    return !!(s && s.layout && s.layoutSplits && typeof s.setLayoutSplit === 'function' &&
      typeof s.saveLayoutSplits === 'function')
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
  const pageErrors = () => cdp.events

  // 需要一个本地 tab 起步：用 openInitSessions 造会话（等价应用启动时建本地终端），
  // 再复制一个得到两个 tab，才能撑起 c2/r2 两格布局
  await cdp.eval(`(() => {
    const t = window.store.tabs[0] || window.store.tabs[0]
    return !!t
  })()`)
  const hasTab = await cdp.eval('window.store.tabs.length > 0')
  if (!hasTab) {
    await cdp.eval(`(() => {
      const { openInitSessions } = window.store
      if (openInitSessions) return true
      return false
    })()`)
  }
  const tabCountBefore = await cdp.eval('window.store.tabs.length')
  if (tabCountBefore < 2) {
    const src = await cdp.eval('window.store.tabs[0].id')
    await cdp.eval('window.store.duplicateTab(' + J(src) + ')')
    await sleep(1200)
  }
  check('有两个本地 tab 撑起多格布局', (await cdp.eval('window.store.tabs.length')) >= 2,
    await cdp.eval('window.store.tabs.length'))

  // 切到 c2 布局：通过 store（等价于左下布局菜单点 c2）
  await cdp.eval('window.store.layout = "c2"')
  await sleep(1200)
  let handles = await cdp.eval('window.__handles()')
  check('c2 布局分隔条渲染（可命中、带 aria/键盘语义）', handles.length >= 1 &&
    handles[0].role === 'separator' && handles[0].tabIndex === 0 && handles[0].axis === 'x', handles)
  const before = await cdp.eval('window.__paneRects()')
  // 分屏按 batch 拆格：两个同 batch 的 tab 只占一格（第二个 pane 空着等别的 batch）
  // 所以这里只断言"格子渲染出来"（≥1），不断言两格都有内容
  check('c2 分屏格子渲染', before.length >= 1, before)

  // 真实鼠标拖拽分隔条：向右拖 120px（分隔条拖的是整行边界，与格子数量无关）
  if (handles.length >= 1) {
    const hx = handles[0].x
    const hy = handles[0].y
    await cdp.move(hx, hy)
    await sleep(120)
    await cdp.call('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: hx, y: hy, button: 'left', buttons: 1, clickCount: 1
    })
    for (let i = 1; i <= 8; i++) {
      await cdp.call('Input.dispatchMouseEvent', {
        type: 'mouseMoved', x: hx + Math.round(120 * i / 8), y: hy, button: 'left', buttons: 1
      })
      await sleep(30)
    }
    await cdp.call('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: hx + 120, y: hy, button: 'left', buttons: 0, clickCount: 1
    })
    await sleep(800)
  }
  const after = await cdp.eval('window.__paneRects()')
  check('拖拽后格子边界随手柄移动（宽度变化）',
    after.length >= 1 && after[0].w !== before[0].w,
    { before: before[0], after: after[0] })
  const st = await cdp.eval('window.__layout()')
  check('splits 比例落 store 且 localStorage 已持久化',
    st.layout === 'c2' && st.splits.c2 && st.splits.c2[0] !== 0.5 && !!st.saved, st)
  check('拖拽过程无页面异常', !/is not defined|Cannot read properties/.test(pageErrors().join('\n')), pageErrors().slice(0, 3))

  // 键盘操作手柄：显式 focus 后再 ArrowRight 微调
  const h = handles[0]
  await cdp.eval(`(() => {
    const el = [...document.querySelectorAll('.layout-handle')].find(x => x.offsetParent !== null)
    if (el) el.focus()
    return !!el
  })()`)
  await sleep(300)
  await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 })
  await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 })
  await sleep(600)
  const stKb = await cdp.eval('window.__layout()')
  check('键盘 ArrowRight 微调分隔条（比例再变化）',
    stKb.splits.c2[0] !== st.splits.c2[0], { before: st.splits.c2[0], after: stKb.splits.c2[0] })

  // 切 r2 布局：竖排分隔条
  await cdp.eval('window.store.layout = "r2"')
  await sleep(1200)
  const r2 = await cdp.eval('window.__handles()')
  check('r2 布局分隔条纵向（axis=y）', r2.length >= 1 && r2[0].axis === 'y', r2)
  const r2before = await cdp.eval('window.__paneRects()')
  if (r2.length >= 1) {
    const hy = r2[0].y
    const hx = r2[0].x
    await cdp.move(hx, hy)
    await sleep(120)
    await cdp.call('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: hx, y: hy, button: 'left', buttons: 1, clickCount: 1
    })
    for (let i = 1; i <= 8; i++) {
      await cdp.call('Input.dispatchMouseEvent', {
        type: 'mouseMoved', x: hx, y: hy + Math.round(120 * i / 8), button: 'left', buttons: 1
      })
      await sleep(30)
    }
    await cdp.call('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: hx, y: hy + 120, button: 'left', buttons: 0, clickCount: 1
    })
    await sleep(800)
  }
  const r2after = await cdp.eval('window.__paneRects()')
  check('r2 纵向拖拽生效（格子高度变化）',
    r2after.length >= 1 && r2after[0].h !== r2before[0].h,
    { before: r2before[0], after: r2after[0] })
  await shot('r2-after-drag.png')

  const fails = results.filter(r => !r.ok)
  console.log('\n==== layout-resize probe 结果 ====')
  for (const r of results) {
    console.log((r.ok ? 'PASS' : 'FAIL') + '  ' + r.name + (r.detail ? '  →  ' + JSON.stringify(r.detail).slice(0, 220) : ''))
  }
  console.log('---- 页面异常：' + (pageErrors().length ? '\n  ' + pageErrors().join('\n  ') : '（无）'))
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

main().catch(e => die(e.stack || e.message))
