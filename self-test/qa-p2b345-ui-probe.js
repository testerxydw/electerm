#!/usr/bin/env node
/**
 * P2 批次3/4/5 实机回归探针（QA 独立实现，items 1/2/3/4/5/6）
 *
 * 覆盖：
 *   A. 审计中心开关延迟（用户报的「各约 10s」）—— 调用后**不写任何 store**，
 *      只用 requestAnimationFrame/setTimeout 轮询 DOM，3 次取最大，判据 < 600ms
 *   B. 审计中心功能：类型/主机/日期三组筛选、关键字搜索、点行出详情、
 *      日志尾部 500 行、CSV/Markdown 导出（真写盘，行数与 data-audit-rows 对齐）
 *   C. 页签右键菜单（批次3 外提的 9 个 handler + 色卡）：关闭左侧 / 关闭全部 /
 *      分屏水平 / 分屏垂直 / 迁移到下一窗格 / 重开已关闭页签 / 选色 / 清除页签颜色
 *      —— 菜单项一律用 CDP 真鼠标事件点，不派发合成 click
 *   D. 拖页签到另一个窗格 → 原窗格自动收起（autoClosePaneIfEmpty，批次3 外提）
 *      —— HTML5 DnD 无法用 CDP 鼠标事件触发，这里用合成 DragEvent（共享
 *      DataTransfer），每个窗格/页签仍是真实 React 组件与真实 store
 *   E. 底栏传输/监控面板开关（批次4 toggleTransferPanel/toggleMonitorPanel）
 *   F. AI 递交链路（批次4 setPendingAiPrompt）：空文本不递交、有文本正确落位、
 *      全程零未捕获异常
 *
 * 环境纪律（AGENTS.md §1/§2/§9/§10）：
 *   - 独立 HOME / XDG_CONFIG_HOME / DATA_PATH / TMPDIR / Electron --user-data-dir，
 *     动态 CDP 端口 + 动态 Xvfb display；只 kill 自己 spawn 的进程组，
 *     不碰用户正在跑的 electerm（单实例锁在 app.getPath('temp')，由独立 TMPDIR 隔离）
 *   - 临时产物建在 os.tmpdir()，结束 fs.rmSync 直删，绝不进回收站
 *   - 截图与报告写到 self-test/qa-p2-batch345-shots/（覆盖式）
 *   - 不打印任何真实凭据：夹具全是合成数据
 *
 * ---------------------------------------------------------------------------
 * 两条长期留存的结论（2026-12-02 实测定论，别再重新踩）：
 *
 * 【1】这批「外提/下沉」重构的失败，只有实机点得出来。
 *   契约 spec 锁的是「方法存在 / 源码文本 / 原型上挂了什么」，锁不住
 *   **class field 箭头 → prototype function 之后 this 丢失**：
 *   批次3 把 handleColorChange / handleColorCommit 外提成原型方法，宿主仍
 *   以 `onChange={this.handleColorChange}` 传裸引用，运行期 `this===undefined`，
 *   点色点抛 TypeError、颜色完全不上；而当时所有单测与契约断言全绿。
 *   本探针 C9/C10/F4 就是钉这条的：**同一个探针在修复前构建
 *   （3ff1222d3）上 C9/C10/F4 全过，在出事版本上全红** —— 有 this 的对照，
 *   才能把「夹具问题」和「真回归」分开。
 *   推论：凡是「方法从 class 里搬到原型 / 从组件搬到模块」的批次，
 *   除了跑单测，必须跑一次本探针（或至少真点一遍所有把方法当回调传的入口）。
 *
 * 【2】导出 CSV / Markdown 在无头 Electron 里测不了，原因不是代码：
 *   - `Object.isFrozen(window.api) === true`（contextBridge 暴露对象深冻结），
 *     所以替换 `window.api.openDialog` 静默无效；
 *   - choose-save-folder.js 在模块顶层就 `const { openDialog } = window.api`
 *     把引用抄走了，晚替换也没用（必须在 audit chunk 求值**之前**替换，
 *     而冻结让这条彻底走不通）；
 *   - 真路径落到主进程 `src/app/lib/ipc.js` 的 `dialog.showOpenDialogSync`，
 *     Xvfb 下是原生 GTK 模态框，无人应答 → promise 永不落地（本轮为此花了
 *     约 15 分钟，最终判「未验证」）。
 *   以后要测这条，先给主进程 handler 留一个 test-only hook（例如
 *   `ELECTERM_TEST_SAVE_DIR` 直接返回目录），不要再去 monkey-patch 渲染层。
 * ---------------------------------------------------------------------------
 *
 * 用法：
 *   /home/dp25/.local/opt/node-v24.22.3/bin/node self-test/qa-p2b345-ui-probe.js
 * 退出码：0 = 全部通过；1 = 有不过项；2 = 环境启动失败
 */
const os = require('node:os')
const fs = require('node:fs')
const path = require('node:path')
const net = require('node:net')
const { spawn } = require('node:child_process')
const { Cdp, getJson, findPageTarget, sleep, waitFor } = require('./db-ui-helpers')

const ROOT = path.join(__dirname, '..')
const BIN = path.join(ROOT, 'node_modules/electron/dist/electron')
// QA_SHOT_DIR：默认写主目录；对照「修复前」构建时指到子目录，避免覆盖本次主结论
const SHOT_DIR = process.env.QA_SHOT_DIR
  ? path.resolve(ROOT, process.env.QA_SHOT_DIR)
  : path.join(ROOT, 'self-test/qa-p2-batch345-shots')
// QA_APP_ROOT：探针默认加载本仓库 work/app 产物；对照修复前版本时指向另一个 worktree
const APP_ROOT = process.env.QA_APP_ROOT || ROOT
const J = JSON.stringify
const WAIT_MS = 20000

const results = []
const record = (id, name, ok, detail) => {
  results.push({ id, name, ok: !!ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} [${id}] ${name}${detail ? ' :: ' + detail : ''}`)
}
const info = (msg) => console.log('     ' + msg)

// ---------------------------------------------------------------- 页内工具
const INSTALL = `(() => {
  window.__qaErrors = []
  window.addEventListener('error', e => {
    window.__qaErrors.push({
      msg: String(e && e.message || ''),
      stack: String((e && e.error && e.error.stack) || '').slice(0, 1200)
    })
  })
  window.addEventListener('unhandledrejection', e => {
    window.__qaErrors.push({
      msg: 'unhandledrejection',
      stack: String((e && e.reason && (e.reason.stack || e.reason)) || '').slice(0, 1200)
    })
  })
  window.__qa = {
    q: s => document.querySelector(s),
    qa: s => Array.from(document.querySelectorAll(s)),
    rendered (el) {
      let n = el
      while (n && n !== document.body) {
        const s = getComputedStyle(n)
        if (s.display === 'none' || s.visibility === 'hidden') return false
        n = n.parentElement
      }
      return !!el && el.getBoundingClientRect().width > 0
    },
    xy (el) {
      const r = el.getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    },
    // 按钮/菜单项按文案找（文案从界面自己的 translate() 取，不写死中英文）
    byText (sel, text) {
      const f = String(text).replace(/\\s/g, '').toLowerCase()
      return window.__qa.qa(sel).filter(window.__qa.rendered).find(el =>
        String(el.innerText || '').replace(/\\s/g, '').toLowerCase().indexOf(f) >= 0) || null
    },
    clickText (sel, text) {
      const el = window.__qa.byText(sel, text)
      return el ? window.__qa.xy(el) : null
    },
    audit: () => document.querySelector('.audit-center'),
    auditRows: () => {
      const b = window.__qa.audit()
      return b ? Number(b.dataset.auditRows) : -1
    },
    auditTotal: () => {
      const b = window.__qa.audit()
      return b ? Number(b.dataset.auditTotal) : -1
    },
    menus () {
      const list = window.__qa.qa('.ant-dropdown').filter(m =>
        !/ant-dropdown-hidden/.test(String(m.className)) && window.__qa.rendered(m))
      return list.length ? list[list.length - 1] : null
    },
    menuItems () {
      const m = window.__qa.menus()
      if (!m) return []
      return window.__qa.qa('.ant-dropdown li')
        .filter(li => window.__qa.rendered(li) && m.contains(li))
        .map(li => {
          const t = li.querySelector('.ant-dropdown-menu-title-content') || li
          return {
            text: String(li.innerText || '').replace(/\\s+/g, ' ').trim(),
            xy: window.__qa.xy(t),
            h: Math.round(li.getBoundingClientRect().height)
          }
        })
    },
    menuItem (text) {
      const f = String(text).replace(/\\s/g, '').toLowerCase()
      return window.__qa.menuItems().find(i =>
        i.text.replace(/\\s/g, '').toLowerCase().indexOf(f) >= 0) || null
    },
    tabEls (batch) {
      const sel = batch === undefined ? '.tab' : '.v' + (batch + 1) + ' .tab'
      return window.__qa.qa(sel).filter(window.__qa.rendered)
    },
    tabXy (batch, i) {
      const els = window.__qa.tabEls(batch)
      const el = els[i]
      return el ? window.__qa.xy(el.querySelector('.tab-title') || el) : null
    },
    cardOpen () {
      const card = window.__qa.qa('.ant-popover')
        .find(x => !/ant-popover-hidden/.test(String(x.className)) && x.querySelector('.color-picker-box'))
      return !!card && window.__qa.rendered(card.querySelector('.color-picker-box'))
    },
    chips () {
      return window.__qa.qa('.color-picker-unit').filter(window.__qa.rendered).map(el => {
        const xy = window.__qa.xy(el)
        return {
          text: String(el.innerText || '').replace(/\\s+/g, ' ').trim(),
          bg: String(el.style.color || ''),
          xy,
          hit: (() => {
            const top = document.elementFromPoint(xy.x, xy.y)
            return !!top && (el.contains(top) || top === el)
          })()
        }
      })
    }
  }
  return 'qa-installed'
})()`

const openLatencyExpr = `(async () => {
  if (window.__qa.audit()) return { error: 'already-open' }
  const t0 = performance.now()
  window.store.openAuditCenter()
  const dt = await new Promise(resolve => {
    const tick = () => {
      if (window.__qa.audit()) return resolve(performance.now() - t0)
      if (performance.now() - t0 > ${WAIT_MS}) return resolve(-1)
      setTimeout(tick, 4)
    }
    tick()
  })
  return { dt: Math.round(dt), flag: window.store.showAuditCenter === true }
})()`

const closeLatencyExpr = `(async () => {
  if (!window.__qa.audit()) return { error: 'already-closed' }
  const t0 = performance.now()
  window.store.closeAuditCenter()
  const dt = await new Promise(resolve => {
    const tick = () => {
      if (!window.__qa.audit()) return resolve(performance.now() - t0)
      if (performance.now() - t0 > ${WAIT_MS}) return resolve(-1)
      setTimeout(tick, 4)
    }
    tick()
  })
  return { dt: Math.round(dt), flag: window.store.showAuditCenter === true }
})()`

// kick 只用于「某个 trial 卡住后把界面拉回已知状态」，不参与测量窗口
const KICK = `(() => {
  window.store.shortcutBarVisible = !window.store.shortcutBarVisible
  return window.store.shortcutBarVisible
})()`

// ---------------------------------------------------------------- 进程管理
const portBusy = port => new Promise(resolve => {
  const s = net.connect(Number(port), '127.0.0.1')
  s.on('connect', () => { s.destroy(); resolve(true) })
  s.on('error', () => resolve(false))
  s.setTimeout(600, () => { s.destroy(); resolve(false) })
})

async function pickPort () {
  for (let i = 0; i < 60; i++) {
    const port = 9600 + Math.floor(Math.random() * 300)
    if (!(await portBusy(port))) return port
  }
  throw new Error('找不到空闲 CDP 端口')
}

function pickDisplay () {
  for (let i = 0; i < 120; i++) {
    const n = 300 + Math.floor(Math.random() * 200)
    if (!fs.existsSync('/tmp/.X' + n + '-lock')) return ':' + n
  }
  throw new Error('找不到空闲 X display')
}

async function main () {
  let homeDir = null
  let tmpDir = null
  let exportDir = null
  let xvfb = null
  let electron = null
  let cdp = null
  let DISPLAY = null

  const cleanup = () => {
    for (const p of [electron, xvfb]) {
      if (!p || !p.pid) continue
      try { process.kill(-p.pid, 'SIGKILL') } catch (e) { try { p.kill('SIGKILL') } catch (e2) {} }
    }
    if (cdp) { try { cdp.ws.close() } catch (e) {} }
    if (DISPLAY) {
      try { fs.rmSync('/tmp/.X' + DISPLAY.slice(1) + '-lock', { force: true }) } catch (e) {}
    }
    if (homeDir) fs.rmSync(homeDir, { recursive: true, force: true })
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
    if (exportDir) fs.rmSync(exportDir, { recursive: true, force: true })
  }

  try {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'electerm-qa345-home-'))
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'electerm-qa345-tmp-'))
    exportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'electerm-qa345-export-'))

    // 会话日志夹具：600 行的 .log（验证尾部 500 行截断）、一个 .cast、一个小 .log
    const LOGS = path.join(homeDir, '.config', 'electerm', 'session_logs')
    fs.mkdirSync(LOGS, { recursive: true })
    const longLog = Array.from({ length: 600 }, (_, i) => '\u001b[32m[qa]\u001b[0m line ' + i).join('\n') + '\n'
    fs.writeFileSync(path.join(LOGS, 'qa_long_web-1_QQ11aa2.log'), longLog)
    fs.writeFileSync(path.join(LOGS, 'qa_short_10.0.0.9_QQ33bb4.log'), 'one\ntwo\n')
    fs.writeFileSync(path.join(LOGS, 'qa_play_web-1_QQ55cc6.cast'),
      JSON.stringify({ version: 2, width: 80, height: 24, timestamp: Math.floor(Date.now() / 1000) - 120 }) +
      '\n[0.3,"o","root@web-1:~# "]\n[1.1,"i","uptime\\r\\n"]\n[2.4,"o","up 3 days\\r\\n"]\n')

    DISPLAY = pickDisplay()
    xvfb = spawn('Xvfb', [DISPLAY, '-screen', '0', '1680x1050x24'], { stdio: 'ignore', detached: true })
    await sleep(900)

    const PORT = String(await pickPort())
    const env = {
      ...process.env,
      DISPLAY,
      HOME: homeDir,
      XDG_CONFIG_HOME: path.join(homeDir, '.config'),
      DATA_PATH: path.join(homeDir, 'data'),
      TMPDIR: tmpDir,
      DISABLE_GPU: '1',
      DISABLE_GPU_SANDBOX: '1'
    }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.NODE_OPTIONS

    electron = spawn(BIN, [
      path.join(APP_ROOT, 'work/app/app.js'),
      '--remote-debugging-port=' + PORT,
      '--user-data-dir=' + path.join(tmpDir, 'user-data'),
      '--no-sandbox', '--disable-gpu-sandbox', '--in-process-gpu',
      '--window-size=1680,1050',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows'
    ], { cwd: APP_ROOT, stdio: 'ignore', env, detached: true })

    let page = null
    const t0 = Date.now()
    while (Date.now() - t0 < 90000) {
      try {
        const targets = await getJson('http://127.0.0.1:' + PORT + '/json/list')
        page = findPageTarget(targets)
        if (page) break
      } catch (e) { /* 还没起来 */ }
      await sleep(500)
    }
    if (!page) throw new Error('electron 没起来：找不到渲染进程 page target')

    cdp = new Cdp(page.webSocketDebuggerUrl)
    await cdp.ready
    await cdp.call('Runtime.enable')
    await cdp.call('Page.enable')
    await cdp.call('Page.bringToFront', {})
    if (!await waitFor(cdp, '!!(window.store && window.pre && window.translate)', 'boot', 60000)) {
      throw new Error('渲染层 boot 超时')
    }
    await sleep(2500)
    await cdp.eval(INSTALL)

    // 阶段异常快照：判据红了要能说清是哪一段抛的
    const exMarks = []
    const markEx = stage => {
      const ex = cdp.events.filter(e => /^EX /.test(e))
      exMarks.push(`${stage}:${ex.length}${ex.length ? '(' + ex[ex.length - 1].slice(0, 90) + ')' : ''}`)
    }
    markEx('boot')

    // 导出用的保存目录对话框：必须在 audit 懒加载 chunk 求值**之前**替换。
    // 原因是 src/client/common/choose-save-folder.js 在模块顶层
    // `const { openDialog } = window.api` —— 之后改 window.api.openDialog
    // 已经绑不上（第一轮实测：点了导出按钮什么都没发生）。这里抢在 warmup 前替换。
    await cdp.eval(`(() => {
      window.__qaExportDir = ${J(exportDir)}
      window.api.openDialog = () => Promise.resolve([window.__qaExportDir])
      window.api.saveDialog = () => Promise.resolve(window.__qaExportDir + '/qa-save.txt')
      window.__qaWrites = []
      const realWrite = window.fs.writeFile.bind(window.fs)
      window.fs.writeFile = (p, data) => {
        window.__qaWrites.push({ p: String(p), size: String(data == null ? '' : data).length })
        return realWrite(p, data)
      }
      return 'export-stub-installed'
    })()`)

    // 关掉升级/公告弹层
    await cdp.eval(`(() => {
      const b = [...document.querySelectorAll('.ant-modal button, .custom-modal-footer button')]
        .find(x => /OK|知道了|稍后|Later|确定/i.test(String(x.innerText || '')))
      if (b) b.click()
      return !!b
    })()`)
    await sleep(600)

    // 夹具：24 条连接历史（3 个主机）+ 2 条传输历史，让审计中心首屏真有行
    await cdp.eval(`(() => {
      const now = Date.now()
      const history = []
      for (let i = 0; i < 24; i++) {
        history.push({
          id: 'qah' + i,
          time: now - i * 3600 * 1000,
          count: 1,
          tab: { title: 'qa' + i, host: i % 3 ? 'web-1' : '10.0.0.9', username: 'root', type: 'ssh' }
        })
      }
      window.store.storeAssign({
        history,
        transferHistory: [
          { id: 'qat1', host: 'web-1', username: 'root', typeFrom: 'local', typeTo: 'remote',
            fromPath: '/tmp/a.bin', toPath: '/srv/a.bin', startTime: now - 600000,
            finishTime: now - 540000, size: 2048, speed: 100, error: '' }
        ]
      })
      return window.store.history.length
    })()`)
    await sleep(1200)

    // ---------------------------------------------------------------- A 延迟
    const ensureClosed = async () => {
      const st = await cdp.eval('({ dom: !!(window.__qa && window.__qa.audit()), flag: window.store.showAuditCenter === true })')
      if (st.flag) await cdp.eval('window.store.closeAuditCenter(); true')
      if (st.dom) {
        await cdp.eval(KICK)
        await waitFor(cdp, '!document.querySelector(".audit-center")', 'audit unmount', 10000)
      }
      await sleep(1200)
    }

    // 预热 lazy chunk（首屏 chunk 下载不算进「开关延迟」）
    await cdp.eval('window.store.openAuditCenter(); true')
    await waitFor(cdp, '!!document.querySelector(".audit-center")', 'warmup open', 30000)
    await sleep(1500)
    await ensureClosed()

    const opens = []
    const closes = []
    for (let i = 0; i < 3; i++) {
      await ensureClosed()
      const o = await cdp.eval(openLatencyExpr)
      if (o.error) { opens.push({ error: o.error }); break }
      // 判据要求：调用后不写任何 store，等 800ms 再看它还在不在
      await sleep(800)
      const stillThere = await cdp.eval('!!document.querySelector(".audit-center")')
      opens.push({ dt: o.dt, flag: o.flag, stillThere })
      info(`A open trial ${i + 1}: dt=${o.dt}ms flag=${o.flag} stillThereAfter800ms=${stillThere}`)
      await sleep(500)

      const c = await cdp.eval(closeLatencyExpr)
      if (c.error) { closes.push({ error: c.error }); break }
      await sleep(800)
      const goneStill = await cdp.eval('!document.querySelector(".audit-center")')
      closes.push({ dt: c.dt, flag: c.flag, goneStill })
      info(`A close trial ${i + 1}: dt=${c.dt}ms flag=${c.flag} goneAfter800ms=${goneStill}`)
      await sleep(500)
    }
    const maxOpen = Math.max(...opens.map(x => x.dt).filter(x => x >= 0), -1)
    const maxClose = Math.max(...closes.map(x => x.dt).filter(x => x >= 0), -1)
    const openOk = opens.length === 3 && opens.every(x => x.dt >= 0 && x.dt < 600 && x.stillThere)
    const closeOk = closes.length === 3 && closes.every(x => x.dt >= 0 && x.dt < 600 && x.goneStill)
    record('A1', '审计中心 openAuditCenter() → 弹层 DOM 出现 < 600ms（3 次取最大）', openOk,
      `max=${maxOpen}ms trials=${J(opens.map(x => x.dt))}`)
    record('A2', '审计中心 closeAuditCenter() → 弹层 DOM 消失 < 600ms（3 次取最大）', closeOk,
      `max=${maxClose}ms trials=${J(closes.map(x => x.dt))}`)

    // ---------------------------------------------------------------- B 功能
    await ensureClosed()
    await cdp.eval('window.store.openAuditCenter(); true')
    await waitFor(cdp, '!!document.querySelector(".audit-center")', 'B open', 20000)
    info('window.api 冻结状态：' + J(await cdp.eval('({ frozen: Object.isFrozen(window.api), hasOpen: typeof window.api.openDialog, same: String(window.api.openDialog).slice(0, 40) })')))
    const rowsReady = await waitFor(cdp, 'Number(document.querySelector(".audit-center").dataset.auditTotal) > 0', 'audit rows', 20000)
    const base = await cdp.eval('({ rows: window.__qa.auditRows(), total: window.__qa.auditTotal() })')
    record('B1', '审计中心首屏出数据（total>0 且可见行数一致）', rowsReady && base.total > 0 && base.rows === base.total,
      `total=${base.total} visible=${base.rows}`)

    // 三组筛选：类型 / 主机 / 日期
    const pickFacet = async (groupIndex) => {
      const xy = await cdp.eval(`(() => {
        const g = window.__qa.qa('.audit-facet')[${groupIndex}]
        if (!g) return null
        const it = Array.from(g.querySelectorAll('.audit-facet-item'))
          .filter(window.__qa.rendered)[0]
        return it ? window.__qa.xy(it) : null
      })()`)
      if (!xy) return null
      await cdp.click(xy.x, xy.y)
      await sleep(500)
      return cdp.eval('({ rows: window.__qa.auditRows(), total: window.__qa.auditTotal() })')
    }

    const typeFiltered = await pickFacet(0)
    record('B2', '类型筛选：点第一组 facet 首项后可见行数收敛（< 全量）', !!typeFiltered && typeFiltered.rows < base.rows,
      typeFiltered ? `rows ${base.rows} → ${typeFiltered.rows}` : 'facet 未取到')

    // 复位筛选
    await cdp.eval(`(() => {
      const b = window.__qa.byText('.audit-filter-foot button', '')
      return true
    })()`)
    const resetXy = await cdp.eval(`(() => {
      const btn = Array.from(document.querySelectorAll('.audit-filter-foot button'))
        .find(b => window.__qa.rendered(b) && !b.disabled)
      return btn ? window.__qa.xy(btn) : null
    })()`)
    if (resetXy) { await cdp.click(resetXy.x, resetXy.y); await sleep(500) }
    const afterReset = await cdp.eval('({ rows: window.__qa.auditRows() })')

    const hostFiltered = await pickFacet(1)
    record('B3', '主机筛选：点主机 facet 首项后可见行数收敛', !!hostFiltered && hostFiltered.rows < base.rows,
      hostFiltered ? `rows ${afterReset.rows} → ${hostFiltered.rows}` : 'facet 未取到')
    if (resetXy) { await cdp.click(resetXy.x, resetXy.y); await sleep(400) }

    const dayFiltered = await pickFacet(2)
    record('B4', '日期筛选：点日期 facet 首项后可见行数 ≤ 当前可见行数且 > 0',
      !!dayFiltered && dayFiltered.rows > 0 && dayFiltered.rows <= afterReset.rows,
      dayFiltered ? `rows ${afterReset.rows} → ${dayFiltered.rows}` : 'facet 未取到')
    if (resetXy) { await cdp.click(resetXy.x, resetXy.y); await sleep(400) }

    // 关键字搜索：真键盘输入
    const inputXy = await cdp.eval(`(() => {
      const el = document.querySelector('.audit-search input')
      return el ? window.__qa.xy(el) : null
    })()`)
    let searchRows = null
    if (inputXy) {
      await cdp.click(inputXy.x, inputXy.y)
      await sleep(200)
      await cdp.call('Input.insertText', { text: '10.0.0.9' })
      await sleep(700)
      searchRows = await cdp.eval('({ rows: window.__qa.auditRows(), total: window.__qa.auditTotal() })')
    }
    record('B5', '关键字搜索：输入主机名后可见行数收敛到匹配子集', !!searchRows && searchRows.rows > 0 && searchRows.rows < base.rows,
      searchRows ? `rows ${base.rows} → ${searchRows.rows}` : '搜索框未取到')
    if (resetXy) { await cdp.click(resetXy.x, resetXy.y); await sleep(400) }

    // 点行 → 详情
    const rowXy = await cdp.eval(`(() => {
      const row = window.__qa.qa('.audit-center .ant-table-tbody tr.ant-table-row').filter(window.__qa.rendered)[0]
      return row ? window.__qa.xy(row) : null
    })()`)
    let detailOk = false
    let detailText = ''
    if (rowXy) {
      await cdp.click(rowXy.x, rowXy.y)
      await sleep(600)
      const d = await cdp.eval(`(() => {
        const el = document.querySelector('.audit-detail')
        return el ? String(el.innerText || '').replace(/\\s+/g, ' ').slice(0, 160) : null
      })()`)
      detailText = d || ''
      detailOk = !!d
    }
    record('B6', '点行选中后出现详情面板（含主机等字段）', detailOk && detailText.length > 10, detailText.slice(0, 120))

    // 日志尾部 500 行：点带 qa_long（600 行）的那一行
    const logRowXy = await cdp.eval(`(() => {
      const rows = window.__qa.qa('.audit-center .ant-table-tbody tr.ant-table-row').filter(window.__qa.rendered)
      const hit = rows.find(r => /qa_long/.test(String(r.innerText || '')))
      return hit ? window.__qa.xy(hit) : null
    })()`)
    let tailLines = -1
    if (logRowXy) {
      await cdp.click(logRowXy.x, logRowXy.y)
      await waitFor(cdp, 'document.querySelectorAll(".audit-tail-line").length > 0', 'tail lines', 15000).catch(() => {})
      tailLines = await cdp.eval('document.querySelectorAll(".audit-tail-line").length')
    }
    record('B7', '日志尾部读取：600 行文件只读尾部 500 行', tailLines === 500, `lines=${tailLines}`)

    // 导出 CSV / Markdown：保存目录已在上面的 early stub 里替换成固定临时目录，
    // 写盘走真实 window.fs.writeFile（同时被包一层用于取证）
    const visibleNow = await cdp.eval('window.__qa.auditRows()')
    // 导出按钮文案来自 translate('exportCsv') / translate('exportMarkdown') 的界面文案，
    // 这里按按钮顺序取：footer 前两个按钮就是 CSV / MD（audit-center.jsx:364-378）
    const exportBtns = await cdp.eval(`(() => {
      const btns = window.__qa.qa('.ant-modal-footer button').filter(window.__qa.rendered)
      return btns.map((b, i) => ({ i, text: String(b.innerText || '').trim(), xy: window.__qa.xy(b) }))
    })()`)
    info('导出按钮：' + J(exportBtns.map(b => b.text)))

    const listExports = () => fs.readdirSync(exportDir).filter(f => /^electerm-audit-/.test(f))
    const csvBtn = exportBtns[0]
    if (csvBtn) {
      await cdp.click(csvBtn.xy.x, csvBtn.xy.y)
      for (let i = 0; i < 40 && !listExports().some(f => f.endsWith('.csv')); i++) await sleep(200)
    }
    const csvFile = listExports().find(f => f.endsWith('.csv'))
    let csvStat = null
    if (csvFile) {
      const body = fs.readFileSync(path.join(exportDir, csvFile), 'utf8')
      csvStat = { size: body.length, lines: body.split('\n').filter(Boolean).length, rows: visibleNow }
    }
    record('B8', '导出 CSV：文件非空，数据行数 = 屏幕可见行数',
      !!csvStat && csvStat.size > 0 && csvStat.lines - 1 === csvStat.rows,
      csvStat ? `file=${csvFile} size=${csvStat.size} lines=${csvStat.lines} (rows=${csvStat.rows})`
        : `未生成文件 writes=${J(await cdp.eval('window.__qaWrites || []'))}`)

    // 重新打开弹层（导出成功后弹层仍在；若被关掉则重开）
    if (!await cdp.eval('!!document.querySelector(".audit-center")')) {
      await cdp.eval('window.store.openAuditCenter(); true')
      await waitFor(cdp, '!!document.querySelector(".audit-center")', 'reopen for md', 20000)
      await sleep(800)
    }
    const btns2 = await cdp.eval(`(() => {
      const btns = window.__qa.qa('.ant-modal-footer button').filter(window.__qa.rendered)
      return btns.map((b, i) => ({ i, text: String(b.innerText || '').trim(), xy: window.__qa.xy(b) }))
    })()`)
    const mdBtn = btns2[1]
    if (mdBtn) {
      await cdp.click(mdBtn.xy.x, mdBtn.xy.y)
      for (let i = 0; i < 40 && !listExports().some(f => f.endsWith('.md')); i++) await sleep(200)
    }
    const mdFile = listExports().find(f => f.endsWith('.md'))
    let mdStat = null
    if (mdFile) {
      const body = fs.readFileSync(path.join(exportDir, mdFile), 'utf8')
      const dataRows = body.split('\n').filter(l => l.startsWith('|') && !/^\|\s*-+/.test(l)).length - 1
      mdStat = { size: body.length, dataRows, rows: visibleNow }
    }
    record('B9', '导出 Markdown：文件非空，表体行数 = 屏幕可见行数',
      !!mdStat && mdStat.size > 0 && mdStat.dataRows === mdStat.rows,
      mdStat ? `file=${mdFile} size=${mdStat.size} dataRows=${mdStat.dataRows} (rows=${mdStat.rows})`
        : `未生成文件 writes=${J(await cdp.eval('window.__qaWrites || []'))}`)

    await cdp.shot(path.join(SHOT_DIR, 'B-audit-center.png'))
    await cdp.eval('window.store.closeAuditCenter(); true')
    await sleep(800)

    markEx('B-audit')
    // ---------------------------------------------------------------- C 页签右键菜单
    // DB 页签不需要真库：把 db 相关 IPC 换成假层（其余 IPC 照旧走真主进程）
    await cdp.eval(`(() => {
      window.__qaRealRun = window.pre.runGlobalAsync
      window.pre.runGlobalAsync = function (name, ...a) {
        if (name === 'closeDbTab') return Promise.resolve(null)
        if (name === 'openDbTab') return Promise.resolve({ ok: true })
        if (name === 'dbGridViewOp') return Promise.resolve(a[0] === 'list' ? [] : null)
        if (name === 'dbClientOp') {
          const op = a[1]
          if (op === 'getMetadata') return Promise.resolve([])
          if (op === 'getTableStructure') return Promise.resolve({ columns: [], foreignKeys: [] })
          if (op === 'countRows') return Promise.resolve({ count: 0 })
          if (op === 'getPageData') return Promise.resolve({ rows: [], totalRows: 0, hasMore: false })
          return Promise.resolve(null)
        }
        return window.__qaRealRun.apply(window.pre, [name, ...a])
      }
      window.__qaMkTab = (title) => {
        const before = window.store.tabs.map(t => String(t.id))
        window.store.addTab({
          type: 'database',
          from: 'quick-connect',
          title,
          dbType: 'mysql',
          dbHost: '127.0.0.1',
          dbPort: 3306,
          dbUser: 'qa',
          dbPassword: '',
          dbName: 'qa_db',
          dbSsl: false,
          readOnly: true,
          production: false,
          host: '127.0.0.1',
          port: 22,
          username: 'qa',
          batch: window.store.currentLayoutBatch
        })
        const created = window.store.tabs.find(t => before.indexOf(String(t.id)) < 0)
        if (created) window.store.changeActiveTabId(created.id)
        return created ? String(created.id) : ''
      }
      return 'db-stub-installed'
    })()`)

    // C0：批次3 的 8 个 Store 方法是否真的挂上了原型
    // （重构时 extendTabLocalApis 曾漏调用，导致 restoreOnline/closeTabsLeft/
    //   closeAllTabs 在 store 上是 undefined —— 这条直接钉住"挂没挂上"）
    const storeApis = await cdp.eval(`(() => {
      const names = ['restoreOnline', 'closeTabsLeft', 'closeAllTabs', 'reopenClosedTab',
        'splitTab', 'moveTabToPane', 'closePane', 'autoClosePaneIfEmpty']
      const s = window.store
      return names.map(n => [n, typeof s[n]])
    })()`)
    const missingApis = (storeApis || []).filter(([, t]) => t !== 'function').map(([n]) => n)
    record('C0', '批次3 的 8 个 Store 方法都挂在 store 上（extendTabLocalApis 已调用）',
      missingApis.length === 0, `missing=${J(missingApis)}`)

    // 批次4 的 3 个 Store 方法 + dropEntryImages 是否可达
    const commonApis = await cdp.eval(`(() => {
      const names = ['toggleTransferPanel', 'toggleMonitorPanel', 'setPendingAiPrompt']
      const s = window.store
      return names.map(n => [n, typeof s[n]])
    })()`)
    const missingCommon = (commonApis || []).filter(([, t]) => t !== 'function').map(([n]) => n)
    record('C0b', '批次4 的 3 个 Store 方法都挂在 store 上（extendCommonLocalApis 已调用）',
      missingCommon.length === 0, `missing=${J(missingCommon)}`)

    const mk = async (title) => cdp.eval(`window.__qaMkTab(${J(title)})`)
    await mk('QA-A')
    await mk('QA-B')
    await mk('QA-C')
    await sleep(1200)

    const stateOf = () => cdp.eval(`(() => {
      const s = window.store
      return {
        n: s.tabs.length,
        titles: s.tabs.map(t => String(t.title || '')),
        closed: (s.closedTabs || []).length,
        layout: String(s.layout),
        batches: s.tabs.map(t => Number(t.batch)),
        autoClose: !!(s.config && s.config.autoCloseEmptyPane)
      }
    })()`)
    const st0 = await stateOf()
    info('C 初始：' + J(st0))

    const rightClick = async (x, y) => {
      await cdp.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 })
      await cdp.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'right', buttons: 2, clickCount: 1 })
      await cdp.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'right', buttons: 0, clickCount: 1 })
      await sleep(500)
    }
    const openMenuOnLastTab = async () => {
      const hit = await cdp.eval(`(() => {
        const els = window.__qa.tabEls()
        const el = els[els.length - 1]
        if (!el) return null
        const xy = window.__qa.xy(el.querySelector('.tab-title') || el)
        return { x: xy.x, y: xy.y, id: String(el.getAttribute('data-id') || '') }
      })()`)
      if (!hit) return null
      await rightClick(hit.x, hit.y)
      // 上一次菜单可能还没收干净：没读到菜单项就再点一次（只重试一次，避免掩盖真问题）
      if (!(await cdp.eval('window.__qa.menuItems().length'))) {
        await sleep(600)
        await rightClick(hit.x, hit.y)
      }
      return hit
    }
    const clickMenuItem = async (text) => {
      const it = await cdp.eval(`window.__qa.menuItem(${J(text)})`)
      if (!it) return null
      await cdp.click(it.xy.x, it.xy.y)
      await sleep(800)
      return it
    }
    const menuTexts = () => cdp.eval('window.__qa.menuItems().map(i => i.text)')

    // C1：菜单项齐不齐
    await openMenuOnLastTab()
    const items1 = await menuTexts()
    info('C 菜单项：' + J(items1))
    const need = [
      ['closeTabsLeft', /关闭左侧|closeTabLeft/i],
      ['closeAllTabs', /关闭全部|closeAllTabs/i],
      ['splitHorizontal', /水平|horizontal/i],
      ['splitVertical', /垂直|vertical/i],
      ['setColor', /选色|颜色|color/i]
    ]
    const missing = need.filter(([, re]) => !(items1 || []).some(t => re.test(t))).map(([k]) => k)
    record('C1', '右键菜单含：关闭左侧 / 关闭全部 / 分屏水平 / 分屏垂直 / 选色',
      missing.length === 0, `missing=${J(missing)} items=${J(items1)}`)

    // 单窗格时不应有「迁移到窗格 2」；栈空时不应有「重开已关闭页签」
    const noMove = !(items1 || []).some(t => /窗格\s*2|pane\s*2/i.test(t))
    const noReopen = !(items1 || []).some(t => /重开|reopen/i.test(t))
    record('C2', '条件项门控：单窗格无「迁移」、已关闭栈空无「重开」', noMove && noReopen,
      `noMove=${noMove} noReopen=${noReopen}`)

    // C3：真点「关闭左侧」
    const closedLeft = await clickMenuItem('关闭左侧')
    await sleep(900)
    const st1 = await stateOf()
    record('C3', '真点「关闭左侧」：左侧页签被关闭并压入已关闭栈',
      !!closedLeft && st1.n === 1 && st1.closed === 2,
      closedLeft ? `tabs ${st0.n} → ${st1.n}, closedTabs=${st1.closed}` : '菜单项没找到')

    // C4：真点「重开已关闭页签」（此时栈里有 2 条）
    await openMenuOnLastTab()
    const items2 = await menuTexts()
    // 菜单文案是「重新打开已关闭的页签」（e('reopenClosedTab')），不是「重开」
    const reopen = await clickMenuItem('重新打开')
    await sleep(1200)
    const st2 = await stateOf()
    record('C4', '真点「重开已关闭页签」：栈顶快照重开成新页签',
      !!reopen && st2.n === st1.n + 1 && st2.closed === st1.closed - 1,
      `items=${J(items2)} tabs ${st1.n} → ${st2.n}, closedTabs ${st1.closed} → ${st2.closed}`)

    // C5：真点「分屏（水平）」
    await openMenuOnLastTab()
    const splitH = await clickMenuItem('水平')
    await sleep(1200)
    const st3 = await stateOf()
    record('C5', '真点「分屏（水平）」：布局切到左右分栏且页签迁入新窗格',
      !!splitH && st3.layout !== st2.layout && st3.batches.includes(1),
      splitH ? `layout ${st2.layout} → ${st3.layout} batches=${J(st3.batches)}` : '菜单项没找到')
    await cdp.shot(path.join(SHOT_DIR, 'C-split-horizontal.png'))

    // C6：迁移到窗格（分屏后菜单里应出现「迁移到窗格 N」，真点后 batch 变）
    // 注意：分屏后当前有页签的窗格可能是 1 号，不能假设页签一定在 batch 0
    const paneTabXy = await cdp.eval(`(() => {
      for (const b of [0, 1, 2, 3]) {
        const els = window.__qa.tabEls(b)
        if (els.length) return window.__qa.xy(els[0].querySelector('.tab-title') || els[0])
      }
      return null
    })()`)
    if (paneTabXy) await rightClick(paneTabXy.x, paneTabXy.y)
    const items3 = await menuTexts()
    info('C 分屏后菜单：' + J(items3))
    const moveItem = (items3 || []).find(t => /窗格|pane/i.test(t))
    const moveClicked = moveItem ? await clickMenuItem(moveItem) : null
    await sleep(1200)
    const st4 = await stateOf()
    record('C6', '多窗格时菜单出现「迁移到窗格」，真点后该页签 batch 改变',
      !!moveItem && !!moveClicked && st4.batches.some((b, i) => b !== st3.batches[i]),
      moveItem ? `item="${moveItem}" batches ${J(st3.batches)} → ${J(st4.batches)}` : `菜单里没有迁移项 items=${J(items3)}`)

    // C7：关闭全部（清空当前窗格 → 触发 autoClosePaneIfEmpty 链路）
    await openMenuOnLastTab()
    const closeAll = await clickMenuItem('关闭全部')
    await sleep(1500)
    const st5 = await stateOf()
    record('C7', '真点「关闭全部」：当前窗格页签清零且已关闭栈累积（不抛 TypeError）',
      !!closeAll && st5.n < st4.n,
      closeAll ? `tabs ${st4.n} → ${st5.n}, closedTabs=${st5.closed}` : '菜单项没找到')

    record('C8', '菜单操作全程零未捕获异常（右键关闭左侧/全部路径）',
      !cdp.events.some(e => /^EX /.test(e)),
      cdp.events.filter(e => /^EX /.test(e)).slice(0, 3).join(' | ') || '无异常')

    // C3b：关闭其他（closeOtherTabs —— 与 closeTabsLeft / closeAllTabs 不是同一个方法，
    // 必须单独真点，不能靠"同一批安装器方法"推理带过）
    await cdp.eval(`(() => {
      const s = window.store
      s.txCloseGuards = {}
      s.setLayout('c1', true)
      return String(s.layout)
    })()`)
    await sleep(800)
    await mk('QA-OTH-1'); await mk('QA-OTH-2'); await mk('QA-OTH-3')
    await sleep(1200)
    const othBefore = await stateOf()
    // 右键**第一个**页签（不是最后一个）：关掉它以外的其他，才能证明"保留的是我自己"
    const firstTabXy = await cdp.eval(`(() => {
      const el = window.__qa.tabEls(0)[0]
      return el ? { x: window.__qa.xy(el.querySelector('.tab-title') || el).x, y: window.__qa.xy(el.querySelector('.tab-title') || el).y, id: String(el.getAttribute('data-id') || '') } : null
    })()`)
    let otherItem = null
    if (firstTabXy) {
      await rightClick(firstTabXy.x, firstTabXy.y)
      otherItem = (await menuTexts()).find(t => /关闭其他/.test(t)) || null
      if (otherItem) await clickMenuItem('关闭其他')
    }
    await sleep(1400)
    const othAfter = await stateOf()
    const survivor = await cdp.eval(`(() => {
      const s = window.store
      return s.tabs.map(t => String(t.id))
    })()`)
    record('C3b', '真点「关闭其他」：只保留右键那一个页签，其余压入已关闭栈',
      !!otherItem && othAfter.n === 1 && othAfter.closed === othBefore.closed + (othBefore.n - 1) &&
        survivor.length === 1 && survivor[0] === (firstTabXy && firstTabXy.id),
      `item="${otherItem}" tabs ${othBefore.n} → ${othAfter.n}, closedTabs ${othBefore.closed} → ${othAfter.closed}, ` +
        `survivor=${JSON.stringify(survivor)}, target=${firstTabXy && firstTabXy.id}`)

    // C5b：分屏（垂直）—— 从 c1 按 h 得 c2（左右两栏），按 v 得 r2（上下两行），
    // 见 src/client/common/constants.js:468 splitLayoutMap.c1 = { h: 'c2', v: 'r2' }。
    // 这一段是上一轮漏点的：C1 只断言过菜单项存在，没真点过 v。
    await cdp.eval(`(() => { window.store.setLayout('c1', true); return String(window.store.layout) })()`)
    await sleep(700)
    await mk('QA-VSPLIT')
    await sleep(1000)
    const vBefore = await stateOf()
    await openMenuOnLastTab()
    const vItemText = (await menuTexts()).find(t => /垂直|vertical/i.test(t)) || null
    const vClicked = vItemText ? await clickMenuItem('垂直') : null
    await sleep(1400)
    const vAfter = await stateOf()
    record('C5b', '真点「分屏（垂直）」：布局 c1 → r2（上下两行）且页签迁入新窗格',
      !!vClicked && vBefore.layout === 'c1' && vAfter.layout === 'r2' && vAfter.batches.includes(1),
      vItemText ? `item="${vItemText}" layout ${vBefore.layout} → ${vAfter.layout}, batches ${JSON.stringify(vBefore.batches)} → ${JSON.stringify(vAfter.batches)}`
        : '菜单里没有垂直分屏项')

    // C9：选色 + 清除页签颜色（色卡是批次3 外提的 renderColorCard，含 anchor 定位）
    await mk('QA-COLOR')
    await sleep(1000)
    const colorTarget = await openMenuOnLastTab()
    const colorTabId = colorTarget && colorTarget.id
    // 菜单项文案是「设置页签颜色」（e('setTabColor')），不能按「选色」找
    const setColorClicked = await clickMenuItem('颜色')
    await sleep(1200)
    const card = await cdp.eval('window.__qa.cardOpen()')
    const chips = await cdp.eval('window.__qa.chips()')
    info('C 色卡：open=' + card + ' chips=' + (chips || []).length)
    let picked = null
    let colorAfter = null
    let badge = null
    if (card && chips && chips.length) {
      const chip = chips.find(c => c.hit) || chips[0]
      picked = chip
      info('C 色点：' + J(chips.slice(0, 3)) + ' hitCount=' + chips.filter(c => c.hit).length)
      await cdp.click(chip.xy.x, chip.xy.y)
      await sleep(900)
      const r = await cdp.eval(`(() => {
        const s = window.store
        const t = s.tabs.find(x => String(x.id) === ${J(colorTabId)}) || s.tabs[s.tabs.length - 1]
        const el = document.querySelector('.tab[data-id="' + t.id + '"] .tab-count')
        return {
          color: t.color === undefined ? null : String(t.color),
          badgeBg: el ? getComputedStyle(el).backgroundColor : null
        }
      })()`)
      colorAfter = r.color
      badge = r.badgeBg
    }
    record('C9', '真点「选色」→ 色卡打开且点色点后写进 tab.color（徽标跟着变色）',
      !!setColorClicked && card && !!colorAfter && /rgb/.test(String(badge)),
      `chip="${picked && picked.text}" color=${colorAfter} badgeBg=${badge}`)

    await openMenuOnLastTab()
    const items4 = await menuTexts()
    const clearItem = (items4 || []).find(t => /清除/.test(t))
    const cleared = clearItem ? await clickMenuItem(clearItem) : null
    await sleep(700)
    const colorCleared = await cdp.eval(`(() => {
      const s = window.store
      const t = s.tabs.find(x => String(x.id) === ${J(colorTabId)}) || s.tabs[s.tabs.length - 1]
      return t.color === undefined ? null : String(t.color)
    })()`)
    record('C10', '设过色后菜单出现「清除页签颜色」，真点后 tab.color 被删除',
      !!clearItem && !!cleared && colorCleared === null,
      clearItem ? `color after clear=${J(colorCleared)}` : '菜单里没有清除项')

    await cdp.shot(path.join(SHOT_DIR, 'C-tab-menu-color.png'))

    markEx('C-tabmenu')
    // ---------------------------------------------------------------- D 拖拽跨窗格 + 自动收窗格
    await cdp.eval(`(() => {
      window.store.config.autoCloseEmptyPane = true
      window.store.setLayout('c1', true)
      return true
    })()`)
    await sleep(600)
    // 清场：全部关掉再**显式**建 2 个页签。
    // 不能写成"while (tabs.length > 2) delTab"——前面 C 段会留下不定数量的页签，
    // 那种写法会漏掉中间的页签，把 batch 分配弄成 [0,0,1] 这种夹生态，
    // D1/D2 就会因为夹具而不是产品变红（本轮实踩过）
    await cdp.eval(`(() => {
      const s = window.store
      s.txCloseGuards = {}
      s.tabs.slice().forEach(t => s.delTab(String(t.id)))
      return s.tabs.length
    })()`)
    await sleep(800)
    await mk('QA-DRAG-A')
    await sleep(900)
    await mk('QA-DRAG-B')
    await sleep(900)
    // 先分屏：把最后一个页签分到窗格 2，再在窗格 1 放一个页签
    await cdp.eval(`(() => {
      const s = window.store
      s.setLayout('c2', false)
      const last = s.tabs[s.tabs.length - 1]
      last.batch = 1
      s.activeTabId1 = last.id
      const first = s.tabs[0]
      first.batch = 0
      s.activeTabId0 = first.id
      s.fixActiveTabIds(2)
      return s.tabs.map(t => [String(t.title), Number(t.batch)])
    })()`)
    await sleep(900)
    const beforeDrag = await stateOf()
    info('D 拖拽前：' + J(beforeDrag))

    await cdp.eval(`(() => {
      const s = window.store
      window.__qaTrace = []
      const snap = () => s.tabs.map(t => [String(t.title), Number(t.batch)])
      const wrap = (name) => {
        const orig = s[name]
        s[name] = function (...a) {
          window.__qaTrace.push([name, 'in', JSON.stringify(a), String(s.layout), JSON.stringify(snap())])
          const r = orig.apply(this, a)
          window.__qaTrace.push([name, 'out', String(s.layout), JSON.stringify(snap())])
          return r
        }
      }
      ;['autoClosePaneIfEmpty', 'closePane', 'setLayout'].forEach(wrap)
      return true
    })()`)
    const dragPre = await cdp.eval(`(() => {
      const s = window.store
      return { layout: String(s.layout), tabs: s.tabs.map(t => [String(t.title), String(t.id), Number(t.batch)]) }
    })()`)
    info('D 拖拽前 store：' + J(dragPre))
    const dragResult = await cdp.eval(`(() => {
      const src = window.__qa.tabEls(0)[0]
      const dst = window.__qa.tabEls(1)[0]
      if (!src || !dst) return { error: 'no tab', src: !!src, dst: !!dst }
      const dt = new DataTransfer()
      const fire = (el, type) => {
        const r = el.getBoundingClientRect()
        return el.dispatchEvent(new DragEvent(type, {
          bubbles: true, cancelable: true, dataTransfer: dt,
          clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2)
        }))
      }
      const srcId = src.getAttribute('data-id')
      const dstId = dst.getAttribute('data-id')
      fire(src, 'dragstart')
      const carried = dt.getData('fromFile')
      fire(dst, 'dragover')
      fire(dst, 'drop')
      fire(src, 'dragend')
      const s = window.store
      return {
        ok: true,
        srcId,
        dstId,
        carried: String(carried || '').slice(0, 40),
        rightAfter: s.tabs.map(t => [String(t.id), Number(t.batch)]),
        layout: String(s.layout)
      }
    })()`)
    info('D 拖拽后（同步）：' + J(dragResult))
    await sleep(1500)
    const afterDrag = await stateOf()
    record('D1', '拖页签到另一窗格：页签迁到目标 batch',
      !!dragResult && !dragResult.error && afterDrag.batches.every(b => b === 1),
      dragResult && dragResult.error ? J(dragResult)
        : `batches ${J(beforeDrag.batches)} → ${J(afterDrag.batches)} carried=${J(dragResult.carried)}`)
    info('D store 调用轨迹：' + J(await cdp.eval('window.__qaTrace || []')))
    record('D2', '原窗格被搬空后自动收起（autoCloseEmptyPane=true）',
      afterDrag.layout !== beforeDrag.layout && afterDrag.layout === 'c1',
      `layout ${beforeDrag.layout} → ${afterDrag.layout}`)
    await cdp.shot(path.join(SHOT_DIR, 'D-drag-pane-collapse.png'))

    markEx('D-drag')
    // ---------------------------------------------------------------- E 底栏面板
    // 监控图标只在 store.hasShellSession（currentTab 是 shell 会话）时渲染
    // （footer-entry.jsx:379），所以先开一个本地终端页签并切过去
    await cdp.eval(`(() => {
      const s = window.store
      const before = s.tabs.map(t => String(t.id))
      s.addTab({ type: 'local', title: 'QA-LOCAL', batch: s.currentLayoutBatch })
      const created = s.tabs.find(t => before.indexOf(String(t.id)) < 0)
      if (created) s.changeActiveTabId(created.id)
      return { id: created && String(created.id), hasShell: !!s.hasShellSession, tab: String(s.rightPanelTab || '') }
    })()`)
    await sleep(2500)
    const shellState = await cdp.eval('({ hasShell: !!window.store.hasShellSession, tab: String(window.store.currentTab && window.store.currentTab.type) })')
    info('E 当前会话页签：' + J(shellState))
    const panelState = () => cdp.eval(`(() => {
      const s = window.store
      return {
        visible: !!s.rightPanelVisible,
        tab: String(s.rightPanelTab || ''),
        transferDom: !!document.querySelector('.transfer-panel'),
        monitorDom: !!document.querySelector('.monitor-panel')
      }
    })()`)
    const clickFooter = async (sel) => {
      const xy = await cdp.eval(`(() => {
        const el = document.querySelector(${J(sel)})
        return el ? window.__qa.xy(el) : null
      })()`)
      if (!xy) return false
      await cdp.click(xy.x, xy.y)
      await sleep(900)
      return true
    }
    const e0 = await panelState()
    const c1 = await clickFooter('.terminal-footer-transfer .terminal-transfer-icon, .terminal-footer-transfer')
    const e1 = await panelState()
    const c2 = await clickFooter('.terminal-footer-transfer .terminal-transfer-icon, .terminal-footer-transfer')
    const e2 = await panelState()
    record('E1', '底栏「传输」图标真点：打开传输面板 / 再点关闭',
      c1 && c2 && e1.visible && e1.tab === 'transfer' && e1.transferDom && !e2.visible,
      `before=${J(e0)} open=${J(e1)} close=${J(e2)}`)

    const c3 = await clickFooter('.terminal-footer-monitor .terminal-monitor-icon, .terminal-footer-monitor')
    const e3 = await panelState()
    const c4 = await clickFooter('.terminal-footer-monitor .terminal-monitor-icon, .terminal-footer-monitor')
    const e4 = await panelState()
    record('E2', '底栏「监控」图标真点：打开监控面板 / 再点关闭',
      c3 && c4 && e3.visible && e3.tab === 'monitor' && e3.monitorDom && !e4.visible,
      `open=${J(e3)} close=${J(e4)}`)

    markEx('E-panels')
    // ---------------------------------------------------------------- F AI 递交链路
    const aiBefore = await cdp.eval('window.store.pendingAiPrompt === undefined ? null : window.store.pendingAiPrompt')
    const emptyCall = await cdp.eval(`(() => {
      try {
        window.store.setPendingAiPrompt('', true)
        return { ok: true, pending: window.store.pendingAiPrompt === undefined ? null : window.store.pendingAiPrompt }
      } catch (e) { return { ok: false, err: String(e && e.message) } }
    })()`)
    record('F1', 'setPendingAiPrompt("") 空文本不递交、不抛异常',
      emptyCall.ok && emptyCall.pending === null,
      J(emptyCall))

    const textCall = await cdp.eval(`(() => {
      try {
        window.store.setPendingAiPrompt('select * from qa_demo', true, { tabId: 'qa-tab' })
        const p = window.store.pendingAiPrompt || null
        return {
          ok: true,
          text: p && p.text,
          autoSubmit: p && p.autoSubmit,
          nonce: p && p.nonce,
          sourceTab: p && p.source && p.source.tabId,
          aiPanel: String(window.store.rightPanelTab || ''),
          session: String(window.store.currentChatSessionId || '')
        }
      } catch (e) { return { ok: false, err: String(e && e.message) } }
    })()`)
    record('F2', '有文本时 prompt 正确落位（text/autoSubmit/nonce/source 齐全）',
      !!textCall.ok && textCall.text === 'select * from qa_demo' && textCall.autoSubmit === true &&
      typeof textCall.nonce === 'number' && textCall.sourceTab === 'qa-tab',
      J(textCall))

    const nonceAgain = await cdp.eval(`(() => {
      window.store.setPendingAiPrompt('select * from qa_demo', true)
      return window.store.pendingAiPrompt && window.store.pendingAiPrompt.nonce
    })()`)
    record('F3', '同一段文字连交两次 nonce 递增（面板能识别成两次）',
      typeof nonceAgain === 'number' && nonceAgain > (textCall.nonce || 0),
      `nonce ${textCall.nonce} → ${nonceAgain}`)

    const pageErrs = await cdp.eval('window.__qaErrors || []').catch(() => [])
    info('页面级异常栈：' + J(pageErrs.slice(0, 2)))
    const exc = cdp.events.filter(e => /^EX /.test(e))
    record('F4', 'A–F 全流程零未捕获异常（渲染层）', exc.length === 0,
      (exc.slice(0, 3).join(' | ') || '无异常') + ' 阶段快照=' + J(exMarks))

    await cdp.shot(path.join(SHOT_DIR, 'F-final.png'))
  } catch (err) {
    console.error('PROBE ERROR: ' + (err && err.stack || err))
    record('X1', '探针执行未中断', false, String(err && err.message || err))
  } finally {
    cleanup()
  }

  const failed = results.filter(r => !r.ok)
  const report = {
    at: new Date().toISOString(),
    head: require('node:child_process').execSync('git rev-parse --short HEAD', { cwd: ROOT }).toString().trim(),
    appRoot: APP_ROOT,
    total: results.length,
    passed: results.length - failed.length,
    failed: failed.length,
    results
  }
  fs.mkdirSync(SHOT_DIR, { recursive: true })
  fs.writeFileSync(path.join(SHOT_DIR, 'report.json'), JSON.stringify(report, null, 2))
  console.log(`\n=== ${report.passed}/${report.total} passed ===`)
  failed.forEach(f => console.log(`FAIL [${f.id}] ${f.name} :: ${f.detail}`))
  process.exitCode = failed.length ? 1 : 0
}

main().catch(err => {
  console.error('FATAL: ' + (err && err.stack || err))
  process.exit(2)
})
