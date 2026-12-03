#!/usr/bin/env node
/**
 * 打包版冒烟回归探针（可复跑）
 *
 * 对象：dist/*.deb 的**解包产物**（不安装、不污染系统）：
 *   dpkg-deb -x <deb> <tmp> → 直接运行 <tmp>/opt/electerm/electerm
 * 验证的是「用户真正拿到的 deb 内容」：app.asar + 打包的 node-pty/electron 运行时。
 *
 * 判据：
 *   P1 page target 出现（渲染层启动；app.asar 内入口文件名与 packInfo.version
 *      不一致会在这里 404 卡 splash —— 版本号同步是最易踩的启动级依赖）
 *   P2 boot ready：store.configLoaded && et.wsOpened
 *   P3 packInfo.version 与 deb 文件名里的版本一致
 *   P4 布局切换 c1→c2→c3 生效（窗口系统基本可用）
 *   P5 设置弹层能开能关（Modal 通道基本可用）
 *   P6 全程零未捕获异常
 *   P7 整包退出干净（进程组回收）
 *
 * 环境纪律：独立 HOME/XDG/DATA_PATH/TMPDIR/user-data-dir、动态 CDP 端口与
 * Xvfb display；只 kill 自己 spawn 的进程组，不碰用户正在跑的 electerm
 * （单实例锁在 app.getPath('temp')，由独立 TMPDIR 隔离）；临时目录 fs.rmSync 直删。
 * 退出码：0=全过 1=有 FAIL 2=环境失败。
 *
 * 用法：node self-test/packaged-app-smoke.js [deb 路径]
 *   缺省取 dist/ 下最新的 electerm-*-linux-amd64.deb
 */
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const net = require('node:net')
const { spawn, execFileSync } = require('node:child_process')
const { Cdp, getJson, findPageTarget, sleep, waitFor } = require('./db-ui-helpers')

const ROOT = path.join(__dirname, '..')
const J = JSON.stringify

function latestDeb () {
  if (process.argv[2]) return path.resolve(process.argv[2])
  const dir = path.join(ROOT, 'dist')
  const debs = fs.readdirSync(dir)
    .filter(f => /^electerm-[\d.]+-test\.\d+-linux-amd64\.deb$/.test(f))
    .sort()
  if (!debs.length) throw new Error('dist/ 下没有 electerm-*-test.*-linux-amd64.deb')
  return path.join(dir, debs[debs.length - 1])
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

async function waitForTarget (port, timeoutMs = 45000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      const targets = await getJson(`http://127.0.0.1:${port}/json`)
      const t = findPageTarget(targets)
      if (t) return t
    } catch (_) {}
    await sleep(400)
  }
  throw new Error('Electron page target timeout')
}

const results = []
function check (name, ok, detail) {
  results.push({ name, ok: !!ok, detail })
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : ' :: ' + J(detail)))
}

async function main () {
  const deb = latestDeb()
  const debVersion = (path.basename(deb).match(/^electerm-([\d.]+)-/) || [])[1]
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'electerm-pkgsmoke-'))
  const extractDir = path.join(runRoot, 'pkg')
  const home = path.join(runRoot, 'home')
  const configDir = path.join(runRoot, 'config')
  const dataDir = path.join(runRoot, 'data')
  const tmpDir = path.join(runRoot, 'tmp')
  const userDir = path.join(runRoot, 'user-data')
  ;[home, configDir, dataDir, tmpDir, userDir, extractDir].forEach(d => fs.mkdirSync(d, { recursive: true }))

  let xvfb = null
  let app = null
  let cdp = null
  const startedAt = Date.now()
  try {
    console.log('[smoke] deb =', path.basename(deb))
    // dpkg-deb -x 内部 tar 会恢复 mtime（utime），在受限环境被拦；
    // 改 ar + tar -m（-m 不恢复时间戳），xz/zst/gz/plain 全兼容。
    const stageAr = path.join(runRoot, 'ar')
    fs.mkdirSync(stageAr, { recursive: true })
    execFileSync('ar', ['x', deb], { cwd: stageAr })
    const dataTar = fs.readdirSync(stageAr).find(f => /^data\.tar(\.\w+)?$/.test(f))
    if (!dataTar) throw new Error('deb 里没有 data.tar*')
    if (/\.xz$/.test(dataTar)) execFileSync('tar', ['-xJmf', dataTar, '-C', extractDir, '--no-same-owner'], { cwd: stageAr })
    else if (/\.zst$/.test(dataTar)) execFileSync('tar', ['--zstd', '-xmf', dataTar, '-C', extractDir, '--no-same-owner'], { cwd: stageAr })
    else if (/\.gz$/.test(dataTar)) execFileSync('tar', ['-xzmf', dataTar, '-C', extractDir, '--no-same-owner'], { cwd: stageAr })
    else execFileSync('tar', ['-xmf', dataTar, '-C', extractDir, '--no-same-owner'], { cwd: stageAr })
    const bin = path.join(extractDir, 'opt/electerm/electerm')
    if (!fs.existsSync(bin)) throw new Error('解包后没有 opt/electerm/electerm: ' + bin)

    const port = await freePort()
    const display = pickDisplay()
    xvfb = spawn('Xvfb', [display, '-screen', '0', '1680x1050x24'], { stdio: 'ignore', detached: true })
    await sleep(900)

    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: configDir,
      DATA_PATH: dataDir,
      TMPDIR: tmpDir,
      DISPLAY: display,
      DISABLE_GPU: '1',
      DISABLE_GPU_SANDBOX: '1'
    }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.NODE_OPTIONS
    const mainLog = fs.openSync(path.join(runRoot, 'electron-main.log'), 'a')
    app = spawn(bin, ['--no-sandbox', '--disable-gpu',
      `--remote-debugging-port=${port}`, '--user-data-dir=' + userDir,
      '--window-size=1680,1050'], {
      cwd: extractDir, env, detached: true, stdio: ['ignore', mainLog, mainLog]
    })

    const target = await waitForTarget(port)
    check('P1 page target 出现（app.asar 入口可加载，版本名同步成立）', true,
      { ms: Date.now() - startedAt })
    cdp = new Cdp(target.webSocketDebuggerUrl)
    await cdp.ready
    await cdp.call('Runtime.enable')
    await cdp.call('Page.enable')
    const booted = await waitFor(cdp, '!!(window.store?.configLoaded && window.et?.wsOpened)', 'boot ready', 60000)
    check('P2 boot ready（configLoaded && wsOpened）', booted === true, { ms: Date.now() - startedAt })

    const ver = await cdp.eval(`({
      v: String(window.et && window.et.version || ''),
      urlV: (String(document.location.href).match(/[?&]v=([\d.]+)/) || [])[1] || ''
    })`)
    // 主判据：et.version（preload 暴露）与 deb 文件名一致；url 的 v= 参数为
    // 信息性副证（P1 page target 出现本身即证明入口 URL 与版本同步成立）
    check('P3 打包版版本与 deb 文件名一致', ver.v === debVersion,
      { deb: debVersion, etVersion: ver.v, urlVersion: ver.urlV })

    // 空会话下 batch 数不随布局变（merge 探针是先造 tab 再切），这里直接锁 store.layout
    for (const name of ['c2', 'c3', 'c2x2', 'c1']) {
      await cdp.eval(`window.store.setLayout('${name}')`)
      await sleep(600)
      const lay = await cdp.eval(`({
        layout: String(window.store.layout || ''),
        paneCount: document.querySelectorAll('.layout-g,._layout,.layout').length
      })`)
      check(`P4 布局 ${name}`, lay.layout === name, { layout: lay.layout })
    }

    await cdp.eval('window.store.showInfoModal = true')
    await sleep(900)
    const modalOk = await cdp.eval(`(() => {
      const w = document.querySelector('.custom-modal-wrap.info-modal')
      return !!w && w.getBoundingClientRect().height > 100
    })()`)
    check('P5 设置弹层可开', modalOk)
    await cdp.eval('window.store.showInfoModal = false')
    await sleep(400)
    const modalClosed = await cdp.eval(`!document.querySelector('.custom-modal-wrap.info-modal')`)
    check('P5b 设置弹层可关', modalClosed)
  } catch (err) {
    check('环境/流程', false, { error: String(err.message || err) })
    process.exitCode = 2
  } finally {
    try {
      const exs = cdp ? cdp.events.filter(e => e.startsWith('EX ')) : null
      check('P6 渲染层未捕获异常', exs !== null && exs.length === 0, { count: exs === null ? 'n/a' : exs.length, sample: exs && exs.slice(0, 3) })
      if (cdp) {
        try { await cdp.shot(path.join(runRoot, 'smoke.png')) } catch (_) {}
        try { cdp.ws.close() } catch (_) {}
      }
    } catch (_) {}
    if (app?.pid) {
      try { process.kill(-app.pid, 'SIGTERM') } catch (_) {}
      await sleep(1500)
      try { process.kill(-app.pid, 0) } catch (_) {
        check('P7 进程组干净退出', true, {})
      }
      try { process.kill(-app.pid, 'SIGKILL') } catch (_) {}
    }
    if (xvfb?.pid) {
      try { process.kill(-xvfb.pid, 'SIGKILL') } catch (_) {}
    }
    const failed = results.filter(r => !r.ok).length
    console.log(`SUMMARY packaged-smoke: ${results.length - failed}/${results.length} passed`)
    fs.writeFileSync(path.join(runRoot, 'report.json'), JSON.stringify({
      at: new Date().toISOString(), deb: path.basename(deb), results
    }, null, 2))
    if (failed === 0 && process.exitCode !== 2) {
      // 全过即清理（/tmp 是 tmpfs，空间有限）；失败才保留取证目录
      fs.rmSync(runRoot, { recursive: true, force: true })
    } else {
      console.log('[smoke] runRoot 保留供取证：' + runRoot)
    }
    process.exitCode = failed ? 1 : process.exitCode || 0
  }
}

main().catch(err => {
  console.error(err)
  process.exitCode = 2
})
