#!/usr/bin/env node
/**
 * G8 审计中心「开关延迟」实测探针（可复跑，before/after 同一把尺子）
 *
 * 用法（Node 24 绝对路径，见 AGENTS.md §10）：
 *   /home/dp25/.local/opt/node-v24.22.3/bin/node self-test/audit-center-latency-probe.js
 * 退出码：0 = 测量跑完；2 = 环境/启动失败。
 *
 * 为什么需要它：用户报「打开约 10 秒、关闭也 10 秒」。静态阅读给不出 10 秒的
 * 量级判断 —— 10 秒要么来自 IPC 读盘，要么来自「弹层根本没重渲染，等下一次
 * 偶然重渲染」。这两种根因的修法完全相反，所以必须先量出来。
 *
 * 判据设计（关键在**对照**，单个数说明不了问题）：
 *   B1  openAuditCenter() → .audit-center 出现耗时（不做任何额外 store 写入）
 *   B2  closeAuditCenter() → .audit-center 消失耗时（同上）
 *   B3/B4 同上，但在调用后 60ms 补一次「主渲染层确实追踪的键」写入（kick）。
 *         B3/B4 ≈ 最短可达耗时（组件挂载 + 懒加载 + 首屏渲染的真实成本）
 *   B5  IPC `auditOp list` 渲染层侧耗时（把「IPC 慢」和「不重渲染」拆开）
 *   B6  IPC `probeRecordings` 耗时
 *   B7  弹层出现 → 时间线行数落地（数据加载，与挂载解耦）
 *   B8  对照组：store.showInfoModal（main.jsx:445 里直接读 → 被 main 的 auto 追踪，
 *       且同样走 LazyBoundary+Suspense+lazy）。它快而 B1 慢 ⇒ 差异只在
 *       「读的人是否被追踪」，因为在同一实例、同一屏、同一个懒加载结构下
 *   B9  对照：rightPanelTab 'transfer' ↔ 'monitor' 切换（main.jsx:169 解构读过
 *       → 被追踪）。用来证伪/证实「右面板也有同类未追踪读」
 *
 * 「调用后 500ms 内不写任何 store」的确定性判据由 B1/B2 直接给出：
 * dt < 600 记 QUICK，dt 超时记 NEVER。
 *
 * 环境纪律（AGENTS.md §1/§2/§9）：
 *   - 独立 HOME / XDG_CONFIG_HOME / DATA_PATH / TMPDIR / --user-data-dir，只碰虚拟界面；
 *   - 临时目录建在 os.tmpdir()，finally 里 fs.rmSync 直删（绝不进回收站）；
 *   - 动态 CDP 端口 + 动态 Xvfb display，只 kill 自己 spawn 的进程组，
 *     不碰用户正在运行的 electerm；
 *   - 探针加载 work/app 产物，改客户端源码后必须先 npm run compile。
 */
const os = require('node:os')
const fs = require('node:fs')
const path = require('node:path')
const net = require('node:net')
const { spawn } = require('node:child_process')
const {
  Cdp, getJson, findPageTarget, sleep, waitFor
} = require('./db-ui-helpers')

const ROOT = path.join(__dirname, '..')
const BIN = path.join(ROOT, 'node_modules/electron/dist/electron')
const J = JSON.stringify
const WAIT_MS = 20000
const KICK_DELAY = 60

// kick 用的键：main.jsx 在渲染体里读过 store.shortcutBarVisible ⇒ 被 main 的
// auto 追踪 ⇒ 写它一定触发 main 重渲染。它是布尔开关，测量结束会还原。
const KICK = `(() => {
  const s = window.store
  s.shortcutBarVisible = !s.shortcutBarVisible
  return s.shortcutBarVisible
})()`

// ---------------------------------------------------------------- 页内工具
// 判据都写在页内：一次 eval 内完成「调用 → 轮询 DOM → 拿到 dt」，
// 免去驱动侧往返把延迟算进结果里。
const INSTALL = `(() => {
  window.__acl = {
    waitFor (fn, timeoutMs) {
      return new Promise(resolve => {
        const t0 = performance.now()
        const tick = () => {
          let hit = false
          try { hit = !!fn() } catch (e) { hit = false }
          if (hit) return resolve(performance.now() - t0)
          if (performance.now() - t0 >= timeoutMs) return resolve(-1)
          setTimeout(tick, 4)
        }
        tick()
      })
    },
    kick () {
      window.store.shortcutBarVisible = !window.store.shortcutBarVisible
      return window.store.shortcutBarVisible
    },
    audit: () => document.querySelector('.audit-center'),
    info: () => document.querySelector('.info-modal'),
    transfer: () => document.querySelector('.transfer-panel'),
    monitor: () => document.querySelector('.monitor-panel')
  }
  return 'installed'
})()`

const openExpr = (kick) => `(async () => {
  if (window.__acl.audit()) return JSON.stringify({ error: 'already-open' })
  const flag0 = window.store.showAuditCenter
  const wait = window.__acl.waitFor(() => window.__acl.audit(), ${WAIT_MS})
  window.store.openAuditCenter()
  ${kick ? `setTimeout(() => { window.__acl.kick() }, ${KICK_DELAY})` : ''}
  const dt = await wait
  return JSON.stringify({ dt, flag0, flag1: window.store.showAuditCenter })
})()`

const closeExpr = (kick) => `(async () => {
  if (!window.__acl.audit()) return JSON.stringify({ error: 'already-closed' })
  const wait = window.__acl.waitFor(() => !window.__acl.audit(), ${WAIT_MS})
  window.store.closeAuditCenter()
  ${kick ? `setTimeout(() => { window.__acl.kick() }, ${KICK_DELAY})` : ''}
  const dt = await wait
  return JSON.stringify({ dt, flag1: window.store.showAuditCenter })
})()`

const infoExpr = `(async () => {
  if (window.__acl.info()) return JSON.stringify({ error: 'already-open' })
  const wait = window.__acl.waitFor(() => window.__acl.info(), ${WAIT_MS})
  window.store.showInfoModal = true
  const dt = await wait
  window.store.showInfoModal = false
  await window.__acl.waitFor(() => !window.__acl.info(), 8000)
  return JSON.stringify({ dt })
})()`

const rowsExpr = `(async () => {
  const dt = await window.__acl.waitFor(() => {
    const b = window.__acl.audit()
    return !!b && Number(b.dataset.auditTotal) > 0
  }, 8000)
  const b = window.__acl.audit()
  return JSON.stringify({ dt, total: b ? Number(b.dataset.auditTotal) : -1,
    rows: b ? Number(b.dataset.auditRows) : -1 })
})()`

/** IPC：渲染层侧计时，直接排除主进程日志/网络噪声 */
const ipcExpr = (method, argSrc) => `(async () => {
  const t0 = performance.now()
  const r = await window.pre.runGlobalAsync(${J(method)}, ${argSrc})
  return JSON.stringify({ dt: performance.now() - t0, r })
})()`

const panelExpr = (tab, sel) => `(async () => {
  const wait = window.__acl.waitFor(() => window.__acl.${sel}(), 8000)
  window.store.rightPanelTab = ${J(tab)}
  const dt = await wait
  return JSON.stringify({ dt })
})()`

// ---------------------------------------------------------------- 进程管理
const portBusy = port => new Promise(resolve => {
  const s = net.connect(Number(port), '127.0.0.1')
  s.on('connect', () => { s.destroy(); resolve(true) })
  s.on('error', () => resolve(false))
  s.setTimeout(600, () => { s.destroy(); resolve(false) })
})

/** 动态挑一个空闲 CDP 端口：不写死端口，避免撞上用户或并行探针 */
async function pickPort () {
  for (let i = 0; i < 40; i++) {
    const port = 9400 + Math.floor(Math.random() * 500)
    if (!(await portBusy(port))) return port
  }
  throw new Error('找不到空闲 CDP 端口')
}

/** 动态挑一个没被占用的 Xvfb display（:200-:299） */
function pickDisplay () {
  for (let i = 0; i < 100; i++) {
    const n = 200 + Math.floor(Math.random() * 100)
    if (!fs.existsSync('/tmp/.X' + n + '-lock')) return ':' + n
  }
  throw new Error('找不到空闲 X display')
}

const avg = xs => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : -1)

// ---------------------------------------------------------------- 主流程
async function main () {
  const metrics = { b1: [], b2: [], b3: [], b4: [], b5: [], b6: [], b7: [], b8: [], b9: [] }
  let homeDir = null
  let tmpDir = null
  let xvfb = null
  let electron = null
  let cdp = null
  let PORT = null
  let DISPLAY = null
  let kickBefore = null

  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'electerm-acl-home-'))
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'electerm-acl-tmp-'))
  // 日志目录夹具：2 个 .log + 1 个 .cast（与 audit-center-demo 同命名式，
  // 主机名解得出来；量级真实但很小 —— 本机用户目录里也只有个位数文件）
  const LOGS = path.join(homeDir, '.config', 'electerm', 'session_logs')
  fs.mkdirSync(LOGS, { recursive: true })
  const longLog = Array.from({ length: 400 }, (_, i) =>
    '\u001b[32m[step]\u001b[0m line ' + i).join('\n') + '\n'
  fs.writeFileSync(path.join(LOGS, 'build_dp_web-1_aB3dEfG.log'), longLog)
  fs.writeFileSync(path.join(LOGS, 'query_10.0.0.9_zZ9yXwV.log'), 'select 1\n1\n')
  fs.writeFileSync(path.join(LOGS, 'play_web-1_mN4bQrT.cast'),
    JSON.stringify({ version: 2, width: 80, height: 24, timestamp: Math.floor(Date.now() / 1000) - 60 }) +
    '\n[0.3,"o","root@web-1:~# "]\n[0.8,"i","uptime\\r\\n"]\n[2.0,"o","up 3 days\\r\\n"]\n')

  const cleanup = () => {
    if (electron && electron.pid) {
      try { process.kill(-electron.pid, 'SIGKILL') } catch (e) { try { electron.kill('SIGKILL') } catch (e2) {} }
    }
    if (xvfb && xvfb.pid) {
      try { process.kill(-xvfb.pid, 'SIGKILL') } catch (e) { try { xvfb.kill('SIGKILL') } catch (e2) {} }
    }
    if (cdp) { try { cdp.ws.close() } catch (e) {} }
    if (DISPLAY) {
      try { fs.rmSync('/tmp/.X' + DISPLAY.slice(1) + '-lock', { force: true }) } catch (e) {}
    }
    // AGENTS.md §1：直删，不走回收站
    if (homeDir) fs.rmSync(homeDir, { recursive: true, force: true })
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  try {
    PORT = String(await pickPort())
    DISPLAY = pickDisplay()
    xvfb = spawn('Xvfb', [DISPLAY, '-screen', '0', '1680x1050x24'],
      { stdio: 'ignore', detached: true })
    await sleep(900)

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
    // 宿主注入的这两个会让 electron 退化成纯 Node（AGENTS/探针纪律）
    delete env.ELECTRON_RUN_AS_NODE
    delete env.NODE_OPTIONS

    electron = spawn(BIN, [
      'work/app/app.js',
      '--remote-debugging-port=' + PORT,
      '--user-data-dir=' + path.join(tmpDir, 'user-data'),
      '--no-sandbox', '--disable-gpu-sandbox', '--in-process-gpu',
      '--window-size=1680,1050',
      // 关掉后台节流：休眠标签页的 rAF/定时器会把「等待」量成假的 10 秒
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows'
    ], { cwd: ROOT, stdio: 'ignore', env, detached: true })

    let targets = null
    const t0 = Date.now()
    while (Date.now() - t0 < 60000) {
      try {
        targets = await getJson('http://127.0.0.1:' + PORT + '/json/list')
        if (findPageTarget(targets)) break
      } catch (e) { /* 还没起来 */ }
      await sleep(500)
    }
    const page = findPageTarget(targets || [])
    if (!page) throw new Error('electron 没起来：找不到渲染进程 page target')
    cdp = new Cdp(page.webSocketDebuggerUrl)
    await cdp.ready
    await cdp.call('Runtime.enable')
    await cdp.call('Page.enable')
    await cdp.call('Page.bringToFront', {})

    const booted = await waitFor(cdp,
      '!!(window.store && window.pre && window.translate)', 'boot', 40000)
    if (!booted) throw new Error('渲染层 boot 超时')
    await sleep(2500)
    await cdp.eval(INSTALL)
    kickBefore = await cdp.eval('window.store.shortcutBarVisible === true')

    // 关掉启动可能的升级提示
    await cdp.eval(`(() => {
      const b = [...document.querySelectorAll('.ant-modal button, .custom-modal-footer button')]
        .find(x => /OK|知道了|稍后|Later|确定/i.test(String(x.innerText || '')))
      if (b) b.click()
      return !!b
    })()`)
    await sleep(600)

    // 夹具：灌 24 条连接历史 + 2 条传输历史（真实量级的一小份，Table 首屏才有行）
    const seeded = await cdp.eval(`(() => {
      const now = Date.now()
      const history = []
      for (let i = 0; i < 24; i++) {
        history.push({
          id: 'h' + i,
          time: now - i * 3600 * 1000,
          count: 1,
          tab: { title: 't' + i, host: i % 3 ? 'web-1' : '10.0.0.9', username: 'root', type: 'ssh' }
        })
      }
      window.store.storeAssign({
        history,
        transferHistory: [
          { id: 't1', host: 'web-1', username: 'root', typeFrom: 'local', typeTo: 'remote',
            fromPath: '/tmp/a.tar', toPath: '/srv/a.tar', startTime: now - 600000,
            finishTime: now - 540000, size: 12345, speed: 1000, error: '' },
          { id: 't2', host: '10.0.0.9', username: 'svc', typeFrom: 'remote', typeTo: 'local',
            fromPath: '/var/log/syslog', toPath: '/tmp/syslog', startTime: now - 2400000,
            finishTime: now - 2340000, size: 998, speed: 20, error: '' }
        ]
      })
      return window.store.history.length
    })()`)
    console.log('SEED history=' + seeded)
    await sleep(1200)

    /** 保证弹层关干净（flag 与 DOM 都回到「不在」），再静置让渲染树稳定 */
    const ensureClosed = async () => {
      const st = JSON.parse(await cdp.eval(
        'JSON.stringify({ dom: !!window.__acl.audit(), flag: window.store.showAuditCenter === true })'))
      if (st.flag) await cdp.eval('window.store.closeAuditCenter(); true')
      if (st.dom) {
        await cdp.eval(KICK)
        await waitFor(cdp, '!window.__acl.audit()', 'audit unmount', 10000)
      }
      await sleep(1500)
    }

    // 预热：两个懒加载 chunk 先各走一遍，避免把「chunk 首次下载」算进延迟
    await cdp.eval(openExpr(true))
    await sleep(1200)
    await cdp.eval(rowsExpr)
    await ensureClosed()
    await cdp.eval(infoExpr)
    await sleep(1000)
    console.log('WARMUP done（两个 lazy chunk 已加载）')

    // ---------------- B5/B6 IPC 本身耗时
    for (let i = 0; i < 3; i++) {
      const r = JSON.parse(await cdp.eval(ipcExpr('auditOp', J('list'))))
      metrics.b5.push({ dt: Math.round(r.dt), files: ((r.r && r.r.files) || []).length })
      await sleep(200)
    }
    const probes = JSON.parse(await cdp.eval(ipcExpr('probeRecordings', J(['play_web-1_mN4bQrT.cast']))))
    metrics.b6.push({ dt: Math.round(probes.dt) })
    console.log('B5 auditOp list: ' + J(metrics.b5))
    console.log('B6 probeRecordings: ' + J(metrics.b6))

    // ---------------- B8 对照组：main 直接读的开关（showInfoModal）
    for (let i = 0; i < 3; i++) {
      const r = JSON.parse(await cdp.eval(infoExpr))
      metrics.b8.push({ dt: Math.round(r.dt) })
      await sleep(900)
    }
    console.log('B8 showInfoModal（被 main 追踪的对照）: ' + J(metrics.b8))

    // ---------------- B1 自然打开（调用后不写任何 store）
    for (let i = 0; i < 3; i++) {
      await ensureClosed()
      const r = JSON.parse(await cdp.eval(openExpr(false)))
      metrics.b1.push({ dt: Math.round(r.dt) })
      console.log('B1 trial ' + (i + 1) + ': ' + J(r))
      if (r.dt < 0) {
        // 20 秒都没出现：用 kick 收场，否则后面无法继续
        await cdp.eval(KICK)
        await waitFor(cdp, '!!window.__acl.audit()', 'audit open by kick', 10000)
      }
      // B7 数据落地：挂载之后的行数加载成本
      const rows = JSON.parse(await cdp.eval(rowsExpr))
      metrics.b7.push({ dt: Math.round(rows.dt), total: rows.total, rows: rows.rows })
      await sleep(1200)
    }

    // ---------------- B2 自然关闭
    for (let i = 0; i < 3; i++) {
      if (!(await cdp.eval('!!window.__acl.audit()'))) {
        await cdp.eval(openExpr(true))
        await waitFor(cdp, '!!window.__acl.audit()', 'audit open', 10000)
      }
      await sleep(1200)
      const r = JSON.parse(await cdp.eval(closeExpr(false)))
      metrics.b2.push({ dt: Math.round(r.dt) })
      console.log('B2 trial ' + (i + 1) + ': ' + J(r))
      if (r.dt < 0) {
        await cdp.eval(KICK)
        await waitFor(cdp, '!window.__acl.audit()', 'audit unmount by kick', 10000)
      }
      await sleep(300)
    }

    // ---------------- B3/B4 kick 版：最短可达耗时
    for (let i = 0; i < 3; i++) {
      await ensureClosed()
      const open = JSON.parse(await cdp.eval(openExpr(true)))
      metrics.b3.push({ dt: Math.round(open.dt) })
      await cdp.eval(rowsExpr)
      await sleep(1000)
      const close = JSON.parse(await cdp.eval(closeExpr(true)))
      metrics.b4.push({ dt: Math.round(close.dt) })
      if (close.dt < 0) {
        await cdp.eval(KICK)
        await waitFor(cdp, '!window.__acl.audit()', 'audit unmount', 10000)
      }
      await sleep(600)
    }
    console.log('B3 open(kick): ' + J(metrics.b3))
    console.log('B4 close(kick): ' + J(metrics.b4))

    // ---------------- B9 对照：右面板页签切换（main 解构读过 rightPanelTab）
    await cdp.eval(`(() => {
      window.store.rightPanelVisible = true
      window.store.rightPanelTab = 'transfer'
      return true
    })()`)
    await sleep(1200)
    for (let i = 0; i < 3; i++) {
      const toMonitor = JSON.parse(await cdp.eval(panelExpr('monitor', 'monitor')))
      await sleep(500)
      const toTransfer = JSON.parse(await cdp.eval(panelExpr('transfer', 'transfer')))
      await sleep(500)
      metrics.b9.push({ monitor: Math.round(toMonitor.dt), transfer: Math.round(toTransfer.dt) })
    }
    console.log('B9 rightPanelTab 切换: ' + J(metrics.b9))

    // 还原 kick 用过的键
    await cdp.eval('window.store.shortcutBarVisible = ' + J(kickBefore) + '; true')

    // ---------------- 汇总
    const col = xs => xs.map(x => x.dt)
    const summary = {
      b1_open_natural_ms: col(metrics.b1),
      b2_close_natural_ms: col(metrics.b2),
      b3_open_kick_ms: col(metrics.b3),
      b4_close_kick_ms: col(metrics.b4),
      b5_ipc_list_ms: col(metrics.b5),
      b6_ipc_probe_ms: col(metrics.b6),
      b7_rows_after_mount_ms: col(metrics.b7),
      b8_info_tracked_ms: col(metrics.b8),
      b1_avg: avg(col(metrics.b1)),
      b2_avg: avg(col(metrics.b2)),
      b3_avg: avg(col(metrics.b3)),
      b4_avg: avg(col(metrics.b4)),
      b8_avg: avg(col(metrics.b8)),
      b1_quick_under_600: metrics.b1.filter(x => x.dt >= 0 && x.dt < 600).length,
      b2_quick_under_600: metrics.b2.filter(x => x.dt >= 0 && x.dt < 600).length,
      b1_never_20s: metrics.b1.filter(x => x.dt < 0).length,
      b2_never_20s: metrics.b2.filter(x => x.dt < 0).length,
      b7_detail: metrics.b7,
      b9_pairs: metrics.b9
    }
    console.log('RESULT ' + J(summary))

    await cdp.call('Runtime.disable').catch(() => {})
    cleanup()
    electron = null; xvfb = null; cdp = null
    process.exit(0)
  } catch (err) {
    console.error('PROBE ERROR: ' + (err.stack || err.message))
    if (cdp) {
      try { console.error('console tail: ' + J(cdp.tail(8))) } catch (e) {}
    }
    cleanup()
    process.exit(2)
  }
}

main()
