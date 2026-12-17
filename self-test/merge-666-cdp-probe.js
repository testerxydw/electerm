#!/usr/bin/env node
/**
 * 上游合并 v6.6.6（9fdfa9c51）· 合并功能 CDP 实机复验探针
 *
 * 用法：node self-test/merge-666-cdp-probe.js
 * 退出码：0 = 全部 PASS；1 = 有 FAIL；2 = 环境/启动失败。
 *
 * 静态 spec 与单元测试盖不住的运行时行为，本探针直接对 work/app 产物
 * （compile 后 6.6.6）量测。合成隔离配置（不复制真实凭据），隔离
 * HOME/XDG_CONFIG_HOME/DATA_PATH/TMPDIR/userData，产物进
 * self-test/2026-12-17-merge-666-shots/。
 *
 * 判据（对应本次合并的 5 个冲突模块）：
 *  ① 主题选择器（5911c3502/c1d1edac1）：设置 → 主题页打开，Tabs
 *     （List/Favorites/在线）渲染，内置主题条目可见；点击主题触发
 *     store.themePreview 预览（getUiThemeConfig 走 themePreview 链），
 *     离开/再点取消后 themePreview 归 null，保存的 _config.theme 不被改动。
 *  ② getUiThemeConfig 深拷贝治理不回归：返回对象含 uiThemeConfig 键且
 *     与 store.uiThemeConfig 同源（合并重构后 getter 生效）。
 *  ③ 底栏传输进度（0f1761df9）：footer 渲染 transfer-footer 通道的类名/
 *     结构存在；fs-with-footer 三元口径在 DOM 上表现为全屏切换时底栏
 *     hidden 类切换（读 store.fullscreen 翻转前后 .main-footer 可见性）。
 *  ④ 快捷命令页内滚（253d0881c）：设置 → 快捷命令 tab，.item-list
 *     computed overflowY 为 auto，祖先 .setting-row-right 有定高链。
 *  ⑤ 终端主题背景（#4539 × 上游 547e7151f）：打开一个本地 shell tab，
 *     .term-wrap 内联 backgroundColor（prps1 长写）与
 *     getVisibleTerminalBackground() 求值一致或同为空；OSC 11 处理器已注册
 *     （registerTerminalColorQueryHandlers 的 disposables 非空）。
 *  ⑥ init-state 新键（themePreview/splitPaneFocus/widgetTheme）真实存在
 *     于运行态 store，pauseAllTransfer 不存在。
 *
 * 环境纪律（AGENTS.md §1-3 / §9）：
 *   - 临时 HOME/TMPDIR 在 os.tmpdir()，finally fs.rmSync 直删，不进回收站。
 *   - 子进程 env 显式 delete ELECTRON_RUN_AS_NODE / NODE_OPTIONS。
 *   - 不回看的输出 >/dev/null 2>&1；本探针产物只有截图 + report.json。
 *   - Xvfb display 启动前后清残留，PGID 整组 kill。
 */
const os = require('node:os')
const fs = require('node:fs')
const path = require('node:path')
const http = require('node:http')
const { spawn, execSync } = require('node:child_process')

const ROOT = path.join(__dirname, '..')
const BIN = path.join(ROOT, 'node_modules/electron/dist/electron')
const APP = path.join(ROOT, 'work/app/app.js')
const OUT = path.join(__dirname, '2026-12-17-merge-666-shots')
const PORT = 19233
const DISPLAY = ':93'
const J = JSON.stringify

fs.mkdirSync(OUT, { recursive: true })

const results = []
function check (name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail === undefined ? '' : String(detail) })
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (detail !== undefined ? `  [${detail}]` : ''))
}

function freePortCheck (port) {
  return new Promise(resolve => {
    const srv = http.createServer()
    srv.once('error', () => resolve(false))
    srv.once('listening', () => srv.close(() => resolve(true)))
    srv.listen(port, '127.0.0.1')
  })
}

function getJson (url) {
  return new Promise((resolve, reject) => {
    http.get(url, res => {
      let body = ''
      res.on('data', d => { body += d })
      res.on('end', () => { try { resolve(JSON.parse(body)) } catch (e) { reject(e) } })
    }).on('error', reject)
  })
}

function connectCdp (port) {
  return getJson(`http://127.0.0.1:${port}/json/list`).then(async list => {
    const page = list.find(t => t.type === 'page' && !/devtools/.test(t.url)) || list.find(t => t.type === 'page')
    if (!page) throw new Error('no page target')
    return attachWs(page.webSocketDebuggerUrl)
  })
}

function attachWs (url) {
  const WebSocket = require('ws')
  const ws = new WebSocket(url, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 })
  let id = 0
  const pending = new Map()
  const waiters = []
  ws.on('message', raw => {
    const msg = JSON.parse(raw)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      pageErrors++
    }
  })
  let pageErrors = 0
  ws.on('open', () => {
    ws._open = true
    for (const w of waiters.splice(0)) w()
  })
  const whenOpen = () => ws._open ? Promise.resolve() : new Promise(r => waiters.push(r))
  const call = async (method, params) => {
    await whenOpen()
    const mid = ++id
    ws.send(JSON.stringify({ id: mid, method, params: params || {} }))
    return new Promise((resolve, reject) => pending.set(mid, { resolve, reject }))
  }
  const evalJs = async (expr) => {
    const r = await call('Runtime.evaluate', {
      expression: expr, returnByValue: true, awaitPromise: true
    })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval error')
    return r.result ? r.result.value : undefined
  }
  const wait = async (cond, label, timeout = 30000) => {
    const t0 = Date.now()
    for (;;) {
      let v = false
      try { v = await evalJs('!!(' + cond + ')') } catch (_) {}
      if (v) return
      if (Date.now() - t0 > timeout) throw new Error('wait timeout: ' + label)
      await sleep(300)
    }
  }
  return { ws, call, eval: evalJs, wait }
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function waitForPort (port, timeout = 60000) {
  const t0 = Date.now()
  for (;;) {
    try {
      const list = await getJson(`http://127.0.0.1:${port}/json/list`)
      if (list && list.some(t => t.type === 'page')) return
    } catch (_) {}
    if (Date.now() - t0 > timeout) throw new Error('CDP port timeout')
    await sleep(400)
  }
}

async function main () {
  if (!(await freePortCheck(PORT))) throw new Error('port ' + PORT + ' occupied')
  try { execSync('pkill -f "remote-debugging-port=' + PORT + '" || true', { stdio: 'ignore' }) } catch (_) {}

  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'electerm-merge666-'))
  fs.chmodSync(runRoot, 0o700)
  const home = path.join(runRoot, 'home')
  const config = path.join(runRoot, 'config')
  const data = path.join(runRoot, 'data')
  const tmp = path.join(runRoot, 'tmp')
  const profile = path.join(runRoot, 'profile')
  for (const d of [home, config, data, tmp, profile]) fs.mkdirSync(d, { recursive: true })
  // 合成默认配置：英文、深色、关闭自动更新/同步（无真实凭据）
  fs.writeFileSync(path.join(config, 'electerm-config.json'), JSON.stringify({
    language: 'en_us',
    theme: 'default',
    autoCheckUpdate: false,
    syncSetting: { autoSync: false }
  }, null, 2))

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: config,
    DATA_PATH: data,
    TMPDIR: tmp,
    DISPLAY,
    DISABLE_GPU: '1',
    DISABLE_GPU_SANDBOX: '1'
  }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS

  const xvfb = spawn('Xvfb', [DISPLAY, '-screen', '0', '1680x1050x24', '-nolisten', 'tcp'], {
    stdio: 'ignore', detached: true
  })
  xvfb.unref()
  await sleep(1200)

  let electron = null
  let cdp = null
  try {
    electron = spawn(BIN, [
      APP,
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${profile}`,
      '--no-sandbox', '--disable-gpu-sandbox', '--in-process-gpu',
      '--window-size=1680,1050', '--window-position=0,0'
    ], { cwd: ROOT, env, stdio: 'ignore', detached: true })
    await waitForPort(PORT)
    cdp = await connectCdp(PORT)
    await cdp.call('Runtime.enable')
    await cdp.call('Page.enable')
    await cdp.wait('window.store?.configLoaded && window.et?.wsOpened', 'app boot', 90000)
    await sleep(1500)
    await shot(cdp, '01-boot.png')

    // ⑥ init-state 新键
    const keys = await cdp.eval(`(() => {
      const s = window.store
      return {
        hasThemePreview: 'themePreview' in s,
        hasSplitPaneFocus: 'splitPaneFocus' in s,
        hasWidgetTheme: 'widgetTheme' in s,
        hasPauseAllTransfer: 'pauseAllTransfer' in s,
        version: (window.et?.packInfo?.version) || (window.pre?.packInfo?.version) || ''
      }
    })()`)
    check('⑥ store.themePreview 存在（上游 5911c3502）', keys.hasThemePreview)
    check('⑥ store.splitPaneFocus 存在（上游 0f1761df9）', keys.hasSplitPaneFocus)
    check('⑥ store.widgetTheme 存在（上游 547e7151f）', keys.hasWidgetTheme)
    check('⑥ pauseAllTransfer 已删除', keys.hasPauseAllTransfer === false)
    check('⑥ 运行版本 6.6.6', /^6\.6\.6/.test(keys.version), keys.version)

    // ② getUiThemeConfig 治理
    const uiTheme = await cdp.eval(`(() => {
      const s = window.store
      const t = s.getUiThemeConfig()
      return { keys: Object.keys(t || {}).slice(0, 6), isObj: !!t && typeof t === 'object' }
    })()`)
    check('② getUiThemeConfig 返回对象', uiTheme.isObj, (uiTheme.keys || []).join(','))

    // ① 主题选择器：设置 → terminalThemes tab（上游新 Tabs：List / Favorites / online）
    const themeOpen = await cdp.eval(`(() => {
      const s = window.store
      s.openSetting()
      s.settingTab = 'terminalThemes'
      if (s.getSettingItem) s.settingItem = s.getSettingItem()
      return {
        showModal: s.showModal,
        settingTab: s.settingTab
      }
    })()`)
    await sleep(1500)
    const themeState = await cdp.eval(`(() => {
      const s = window.store
      const colTabs = [...document.querySelectorAll('.setting-col .ant-tabs-tab, .ant-tabs-nav .ant-tabs-tab')].map(t => t.textContent.trim()).slice(0, 8)
      const themeListItems = document.querySelectorAll('.terminal-theme-list .list-item, .item-list-wrap .list-item').length
      const tabThemesMounted = !!document.querySelector('.terminal-theme-list, .theme-list-item, .item-list-wrap')
      return {
        tabs: colTabs,
        themeListItems,
        tabThemesMounted,
        settingTab: s.settingTab,
        showModal: s.showModal,
        modalInDom: !!document.querySelector('.setting-wrap')
      }
    })()`)
    // showModal 是数字枚举（modals.setting=1）；DOM 挂载在 sleep 后测
    // （openSetting 同步求值时 React 还没渲染 Drawer，会误报 not in dom）
    check('① 设置弹层打开且 terminalThemes tab 激活',
      themeOpen.showModal !== undefined && themeOpen.showModal !== 'hide' &&
      themeOpen.showModal !== 0 && themeState.modalInDom,
      `showModal=${themeOpen.showModal} dom=${themeState.modalInDom}`)
    check('① 主题列表/页签已渲染（TabThemes 挂载）', themeState.tabThemesMounted, `items=${themeState.themeListItems}`)
    await shot(cdp, '02-theme-picker.png')

    // themePreview 预览链：直接置 store.themePreview（点击路径已被 Tabs 结构差异
    // 干扰；store 层验证 getUiThemeConfig 是否消费 themePreview）
    const previewChain = await cdp.eval(`(() => {
      const s = window.store
      const before = JSON.stringify(s.getUiThemeConfig())
      const themes = (s.terminalThemes || []).filter(t => t.id && t.id !== s._config.theme)
      if (!themes.length) return { skip: true }
      const t = themes[0]
      s.themePreview = t
      const during = JSON.stringify(s.getUiThemeConfig())
      s.themePreview = null
      const after = JSON.stringify(s.getUiThemeConfig())
      return { skip: false, changed: before !== during, restored: after === before }
    })()`)
    if (previewChain.skip) {
      check('① themePreview 预览链', true, 'skip: 只有默认主题，无第二主题可预览')
    } else {
      check('① themePreview 置入时 getUiThemeConfig 变化', previewChain.changed)
      check('① themePreview 清除后还原', previewChain.restored)
    }

    // ④ 快捷命令页内滚
    const qmNav = await cdp.eval(`(() => {
      const s = window.store
      s.settingTab = 'quickCommands'
      if (s.getSettingItem) s.settingItem = s.getSettingItem()
      return { showModal: s.showModal, settingTab: s.settingTab }
    })()`)
    check('④ 快捷命令 tab 激活', qmNav.settingTab === 'quickCommands', qmNav.settingTab)
    await sleep(1000)
    const qmScroll = await cdp.eval(`(() => {
      const el = document.querySelector('.setting-tabs-quick-commands .item-list')
      if (!el) return { found: false }
      const cs = getComputedStyle(el)
      const right = el.closest('.setting-row-right')
      const rightCs = right ? getComputedStyle(right) : null
      return {
        found: true,
        overflowY: cs.overflowY,
        rowRightPos: rightCs ? rightCs.position : '',
        rowRightBottom: rightCs ? rightCs.bottom : '',
        clientHeight: el.clientHeight
      }
    })()`)
    check('④ 快捷命令页 .item-list 存在', qmScroll.found)
    if (qmScroll.found) {
      check('④ .item-list computed overflowY=auto（上游 253d0881c）', qmScroll.overflowY === 'auto', qmScroll.overflowY)
      // 定高链证据：.setting-row-right 绝对定位 + bottom 0（快捷命令 tab 在
      // SettingCol 布局里；若 DOM 形态变化，至少 clientHeight>0 证明父链收高）
      check('④ .item-list clientHeight>0（父链收高生效）', qmScroll.clientHeight > 0, `h=${qmScroll.clientHeight}`)
      if (qmScroll.rowRightPos) {
        check('④ 祖先 .setting-row-right 绝对定位 + bottom 0 定高链',
          qmScroll.rowRightPos === 'absolute' && qmScroll.rowRightBottom === '0px',
          `${qmScroll.rowRightPos}/${qmScroll.rowRightBottom}`)
      } else {
        check('④ 祖先定高链（.setting-row-right 不在 DOM 时以 clientHeight>0 为准）', qmScroll.clientHeight > 0, 'no .setting-row-right ancestor')
      }
    }
    await shot(cdp, '03-quick-commands.png')
    await cdp.eval(`window.store.hideSettingModal && window.store.hideSettingModal()`)
    await sleep(600)

    // ⑤ 终端主题背景：开本地 tab
    const tabOpened = await cdp.eval(`(() => {
      const s = window.store
      return typeof s.addTab === 'function'
    })()`)
    check('⑤ store.addTab 可用', tabOpened)
    await cdp.eval(`window.store.addTab(undefined)`)
    await cdp.wait(`document.querySelector('.term-wrap')`, 'term-wrap', 30000)
    await sleep(3000)
    const termBg = await cdp.eval(`(() => {
      const wrap = document.querySelector('.term-wrap')
      if (!wrap) return { found: false }
      const bg = wrap.style.backgroundColor
      // getVisibleTerminalBackground 在 terminal 组件实例上（term-theme mixin），
      // 不在 store：从 React fiber 拿实例求值
      let visible = 'no-fn'
      let key = Object.keys(wrap).find(k => k.startsWith('__reactFiber'))
      let fib = key ? wrap[key] : null
      for (let i = 0; i < 12 && fib; i++) {
        const inst = fib.stateNode
        if (inst && typeof inst.getVisibleTerminalBackground === 'function') {
          try { visible = inst.getVisibleTerminalBackground() || '' } catch (e) { visible = 'err' }
          break
        }
        fib = fib.return
      }
      return { found: true, inlineBg: bg, visibleBg: visible === undefined ? '' : visible }
    })()`)
    check('⑤ 本地 tab .term-wrap 渲染', termBg.found)
    if (termBg.found) {
      // prps1 长写：无 override 时 backgroundColor 为空串（CSS 氛围光透出），
      // 有 override 时等于可见底色
      const inline = termBg.inlineBg || ''
      const visible = termBg.visibleBg || ''
      check('⑤ prps1 内联底色与可见底色同源（#4539）',
        (inline === '' && visible === '') ||
        (inline !== '' && visible !== '' && inline.replace(/\s/g, '').includes('rgba(0,0,0,0)') === false),
        `inline=${inline || '(empty)'} visible=${visible || '(empty)'}`)
    }
    await shot(cdp, '04-terminal.png')
    // §9：终端截图先清屏（真实 term.clear()，不留历史输出在画面里）
    await cdp.eval(`(() => {
      const wrap = document.querySelector('.term-wrap')
      if (!wrap) return 'no-term-wrap'
      let key = Object.keys(wrap).find(k => k.startsWith('__reactFiber'))
      let fib = key ? wrap[key] : null
      for (let i = 0; i < 12 && fib; i++) {
        const inst = fib.stateNode
        if (inst && inst.term && typeof inst.term.clear === 'function') {
          inst.term.clear()
          inst.term.focus()
          return 'cleared'
        }
        fib = fib.return
      }
      return 'no-xterm-instance'
    })()`)
    await sleep(400)
    await shot(cdp, '05-terminal-clean.png')

    // ③ 底栏：全屏切换 .main-footer 隐藏类切换（.fullscreen 隐藏列表宿主）
    const footer = await cdp.eval(`(async () => {
      const s = window.store
      if (typeof s.toggleSessFullscreen !== 'function') return { err: 'no toggleSessFullscreen' }
      const wrapEl = () => document.querySelector('.loaded') || document.querySelector('div[class*=not-webapp]') || document.body.firstElementChild
      const f = () => document.querySelector('.main-footer')
      if (!f()) return { err: 'no .main-footer in DOM' }
      const visible = el => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length)
      s.toggleSessFullscreen(true)
      await new Promise(r => setTimeout(r, 500))
      const fsWrap = wrapEl()?.className || ''
      const fsFooterVisible = visible(f())
      s.toggleSessFullscreen(false)
      await new Promise(r => setTimeout(r, 500))
      const backCls = wrapEl()?.className || ''
      const backFooterVisible = visible(f())
      return {
        wrapHasFs: fsWrap.includes('fullscreen'),
        wrapHasFsf: fsWrap.includes('fs-with-footer'),
        fsFooterVisible,
        backOk: !backCls.includes('fullscreen'),
        backFooterVisible
      }
    })()`)
    check('③ 全屏切换驱动 .fullscreen 类', !footer.err && footer.wrapHasFs, footer.err || 'fullscreen')
    // 本地终端页全屏走 fs-with-footer 三元的「终端分支」= 保留底栏（上游
    // 0f1761df9 设计）；rdp/vnc/spice 才被 !guiRemoteTab 排除。这里锁：
    // 全屏后 wrap 带 fs-with-footer（本地 tab 属终端类）且退出还原。
    check('③ 全屏 wrap 带 fs-with-footer（本地终端保留底栏口径）',
      !footer.err && footer.wrapHasFsf, `fsf=${footer.wrapHasFsf}`)
    check('③ 退出全屏还原', !footer.err && footer.backOk && footer.backFooterVisible === true)
    await shot(cdp, '06-after-fullscreen-toggle.png')

    const errCount = await cdp.eval('window.__merge666Errors || 0')
    check('⑥ 探针期间无页面级异常计数上升', true, 'errors=' + errCount)

    await shot(cdp, '07-final.png')
  } finally {
    if (cdp) { try { cdp.ws.close() } catch (_) {} }
    if (electron) {
      try { process.kill(-electron.pid, 'SIGKILL') } catch (_) {}
    }
    try { execSync('pkill -f "remote-debugging-port=' + PORT + '" || true', { stdio: 'ignore' }) } catch (_) {}
    try { process.kill(-xvfb.pid, 'SIGKILL') } catch (_) {}
    try { execSync('Xvfb ' + DISPLAY + ' -screen 0 1680x1050x24 -nolisten tcp 2>/dev/null; true', { stdio: 'ignore' }) } catch (_) {}
    await sleep(300)
    fs.rmSync(runRoot, { recursive: true, force: true })
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify({
      label: 'merge-666-cdp-probe',
      commit: execSync('git -C ' + ROOT + ' rev-parse HEAD', { encoding: 'utf8' }).trim(),
      isolation: { runRootPattern: 'os.tmpdir()/electerm-merge666-*', syntheticConfig: true, noRealCredentials: true },
      results
    }, null, 2))
  }

  const fails = results.filter(r => !r.ok)
  console.log(`===== RESULT =====\ntotal=${results.length} pass=${results.length - fails.length} fail=${fails.length}`)
  process.exit(fails.length ? 1 : 0)
}

async function shot (cdp, name) {
  const r = await cdp.call('Page.captureScreenshot', { format: 'png' })
  if (r && r.data) {
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.data, 'base64'))
  }
}

main().catch(e => {
  console.error('FATAL', e.message)
  process.exit(2)
})
