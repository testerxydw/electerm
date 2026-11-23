#!/usr/bin/env node
/**
 * WindTerm 导入向导 —— 真实 UI 全链路 CDP 探针（2026-11-23 误判修复回归）
 *
 * 背景（用户截图实测）：选完 WindTerm profiles 目录后向导误报「当前配置无法解密凭据，
 * 请手工补填」，且目录路径不回显、主密码框与「生成预览」按钮都不出现。
 * 根因两处：
 *   1) windterm-json.js 的 validateRootArray 旧语义逐行强制 uuid/label/text 齐全，
 *      真实 quickbar.config 有 1 条无 quick.text 的纯按钮行 → 整文件被判非法；
 *   2) 向导只在全部解析成功后才 setPickedDir，失败时用户连"选的是哪个目录"都看不到。
 *
 * 链路每一环都是真的：
 *   真实点击「选择 WindTerm profiles 目录」（CDP Input 坐标）
 *   → window.api.openDialog（contextBridge，页面里改不了）
 *   → 主进程 'show-open-dialog-sync' → dialog.showOpenDialogSync
 *   → 这里唯一的桩：electron 启动加 --inspect，从主进程 CDP 把
 *     dialog.showOpenDialogSync 换成「按队列返回目录路径」，替代真人选目录。
 *   读文件（window.fs 真实 IPC）/ 解析 / 判重 / 预览 / 凭据 IPC 全部走产品真实代码。
 *
 * 凭据阶段（D 组）需要环境变量 WINDTERM_MASTER_PASSWORD（真实主密码）：
 *   - 探针文件里不写死密码，也不把密码打到 stdout / 日志 / 截图；
 *   - 未设置该变量时 D 组标记 SKIP 并明确打印「凭据阶段未验证」，绝不计入通过。
 *   - D0 组不依赖密码：故意用一个合成错密码，验证"凭据分支可达"且不误报格式类错误。
 *
 * 自包含：自己拉起 Xvfb + electron，独立 TMPDIR / HOME / DISPLAY / CDP 端口，
 * 单实例锁靠 TMPDIR 隔离（机器上另有 electerm 实例也不受影响）。
 * 收尾 process.kill(-pid) 连子进程组一起杀，临时树 fs.rmSync 直删（AGENTS §1/§2）。
 *
 * 用法：
 *   1) npm run compile（探针加载 work/app 产物，不是 src/）
 *   2) node self-test/windterm-import-cdp-probe.js
 *   3) 可选：WINDTERM_MASTER_PASSWORD=... node self-test/windterm-import-cdp-probe.js
 *   4) 产物：self-test/2026-11-23-windterm-import-shots/（重跑直接覆盖）
 *
 * 退出码：0 = 全 PASS（SKIP 不算失败）/ 1 = 有 FAIL / 2 = 环境启动失败（不是产品结论）
 */
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawn } = require('node:child_process')
const {
  getJson, buildHelpers, Cdp, sleep, waitFor, findPageTarget, makeChecker
} = require('./db-ui-helpers')

const ROOT = path.join(__dirname, '..')
// 真实样本目录：WindTerm 2.7.0 / Deepin 25，quickbar.config 56 行里有 1 行无 quick.text
const SAMPLE = process.env.WT_SAMPLE || '/home/dp25/.wind/profiles/default.v10'
const DISPLAY = process.env.WT_DISPLAY || ':157'
const PORT = process.env.WT_PORT || '9377'
const IPORT = process.env.WT_IPORT || '9378'
// 证据图目录。默认写 <批次目录>/<runId>/ 子目录（runId = 启动时间戳）：
// 固定文件名只有一个写入点，两个人/两次运行并发就会互相覆盖（2026-11-23 已实际发生过，
// 14:51 与 15:02 两批证据混在一起），验收证据的可追溯性优先。
// 需要"只看最新一张、就地覆盖"时显式设 WT_SHOT_RUNID=0。
const SHOT_BASE = path.join(__dirname, '2026-11-23-windterm-import-shots')
const SHOT_RUNID = process.env.WT_SHOT_RUNID !== '0'
const SHOT_DIR = SHOT_RUNID
  ? path.join(SHOT_BASE, stampRun(Date.now()))
  : SHOT_BASE
function stampRun (t) {
  const d = new Date(t)
  const p = n => String(n).padStart(2, '0')
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
    p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
}
const MASTER_PASSWORD = process.env.WINDTERM_MASTER_PASSWORD || ''
// 真实样本的解析结果（自测时用 node 独立统计过，见报告）：
//   user.sessions 107 行全部可解析（106 SSH + 1 SHELL）；
//   quickbar.config 56 行里 55 行是 Send Text，1 行是无 quick.text 的纯按钮 → skipped=1；
//   onekeys.config 只有 8 条凭据条目，但引用 oneKey 的会话有 106 条（不要混用）
const EXPECT = {
  bookmarks: 107,
  quick: 55,
  skipped: 1,
  credentialEntries: 8,
  sessionsWithOneKey: 106
}

const J = JSON.stringify
const { results, check, skip } = makeChecker()

// 环境问题（Xvfb/electron/CDP 起不来）退出码 2：不能把"没跑成"演成"产品红了"
class EnvError extends Error {}

const RUN = fs.mkdtempSync(path.join(os.tmpdir(), 'electerm-wt-'))
let xvfb = null
let app = null
let page = null
let mainCdp = null

// ---------- 主进程桩：只替代"人在文件对话框里点选目录" ----------
const MAIN_STUB = `
(() => {
  // inspector 的全局 eval 没有 require（CJS 模块级注入），从入口模块借
  const req = process.mainModule && process.mainModule.require
    ? process.mainModule.require
    : require
  const { dialog } = req('electron')
  if (dialog.__wtStub) return 'already'
  dialog.__wtStub = true
  dialog.__wtCalls = 0
  const orig = dialog.showOpenDialogSync.bind(dialog)
  dialog.showOpenDialogSync = function (...a) {
    dialog.__wtCalls++
    const f = (global.__wtQueue || []).shift()
    return f ? [f] : orig(...a)
  }
  global.__wtQueue = global.__wtQueue || []
  return 'stub-installed'
})()`

// ---------- 页内探针：只读快照 + 给按钮/输入框打坐标，动作本身走真实点击 ----------
const PROBE = `
(() => {
  const $ = sel => document.querySelector(sel)
  const txt = el => String((el && el.innerText) || '').replace(/\\s+/g, ' ').trim()
  const rectOf = el => {
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2),
      w: Math.round(r.width), h: Math.round(r.height) }
  }
  const inViewport = p => p.w > 2 && p.h > 2 &&
    p.x > 0 && p.x < window.innerWidth && p.y > 0 && p.y < window.innerHeight

  window.__wt = {}

  window.__wt.open = () => !!document.querySelector('.windterm-import')

  // antd 的 Spin 在 spinning 期间给内容加 pointer-events:none，点按钮会静默失效。
  // 只认向导自己那个 Spin（页面上还有别的 antd Spin）
  window.__wt.busy = () => {
    const root = document.querySelector('.windterm-import')
    const wrap = root && root.closest('.ant-spin-nested-loading')
    return !!(wrap && wrap.querySelector('.ant-spin-spinning'))
  }

  window.__wt.text = () => txt(document.querySelector('.windterm-import'))

  window.__wt.alerts = () => JSON.stringify(
    [...document.querySelectorAll('.windterm-import .ant-alert')]
      .filter(window.__vis)
      .map(a => ({
        type: /ant-alert-error/.test(a.className) ? 'error'
          : /ant-alert-warning/.test(a.className) ? 'warning'
            : /ant-alert-success/.test(a.className) ? 'success' : 'info',
        text: txt(a).slice(0, 220)
      }))
  )

  // 所选目录回显（.windterm-import-dir 只由 pickedDir 渲染）
  window.__wt.dir = () => {
    const el = document.querySelector('.windterm-import .windterm-import-dir')
    return el ? String(el.innerText || '').trim() : ''
  }

  window.__wt.hints = () => JSON.stringify(
    [...document.querySelectorAll('.windterm-import .windterm-import-hint')]
      .filter(window.__vis).map(txt)
  )

  window.__wt.btns = () => JSON.stringify(
    [...document.querySelectorAll('.windterm-import button')].filter(window.__vis)
      .map(b => ({ t: txt(b), cls: String(b.className || ''), disabled: !!b.disabled }))
  )

  // 按钮坐标：文本相等优先，其次包含；滚进视口后再量。
  // 文本比较必须**去掉所有空白**：antd Button 会在两个 CJK 字符之间自动插空格
  // （e('confirm') 渲染成「确 认」），按原样比较会找不到按钮
  const flat = s => String(s == null ? '' : s).replace(/\\s+/g, '')
  window.__wt.btnXY = wanted => {
    const list = [...document.querySelectorAll('.windterm-import button')].filter(window.__vis)
    const exact = list.filter(b => flat(txt(b)) === flat(wanted))
    const loose = list.filter(b => flat(txt(b)).indexOf(flat(wanted)) >= 0)
    const b = exact[0] || loose[0]
    if (!b) return JSON.stringify({ error: 'no-btn:' + wanted, all: list.map(txt) })
    b.scrollIntoView({ block: 'center' })
    const p = rectOf(b)
    return JSON.stringify({
      ...p, disabled: !!b.disabled, text: txt(b), inView: inViewport(p)
    })
  }

  window.__wt.pwd = () => {
    const i = [...document.querySelectorAll('.windterm-import input')]
      .filter(x => x.type === 'password' && window.__vis(x))[0]
    if (!i) return JSON.stringify({ found: 0 })
    i.scrollIntoView({ block: 'center' })
    const p = rectOf(i)
    return JSON.stringify({
      found: 1,
      // 只回长度，绝不把值送回 node
      len: String(i.value || '').length,
      affix: !!(i.closest && i.closest('.ant-input-affix-wrapper')),
      ...p,
      inView: inViewport(p)
    })
  }

  // 两张预览表的结构读数（bookmarks 在前、quickCommands 在后，见 windterm-preview.jsx）
  window.__wt.tables = () => JSON.stringify(
    [...document.querySelectorAll('.windterm-preview .ant-table-wrapper')]
      .filter(window.__vis)
      .map(w => {
        const ths = [...w.querySelectorAll('thead th')].filter(window.__vis)
        const pages = [...w.querySelectorAll('.ant-pagination-item')].filter(window.__vis)
          .map(p => Number(String(p.className || '').replace(/.*ant-pagination-item-(\\d+).*/, '$1')))
          .filter(n => n > 0).sort((a, b) => a - b)
        const cur = [...w.querySelectorAll('.ant-pagination-item-active')].filter(window.__vis)[0]
        return {
          rows: [...w.querySelectorAll('.ant-table-row')].filter(window.__vis).length,
          cols: ths.map(txt),
          pages,
          cur: cur
            ? Number(String(cur.className).replace(/.*ant-pagination-item-(\\d+).*/, '$1'))
            : -1,
          pager: [...w.querySelectorAll('.ant-pagination')]
            .map(p => String(p.innerText || '').replace(/\\s+/g, ' ').trim()).join(' | ')
        }
      })
  )

  window.__wt.tableCount = () => document.querySelectorAll('.windterm-preview .ant-table').length

  // 某一页的翻页按钮坐标
  window.__wt.pageXY = (idx, n) => {
    const ws = [...document.querySelectorAll('.windterm-preview .ant-table-wrapper')].filter(window.__vis)
    const w = ws[idx]
    if (!w) return JSON.stringify({ error: 'no-table:' + idx })
    const items = [...w.querySelectorAll('.ant-pagination-item')].filter(window.__vis)
    const it = items.find(x => Number(String(x.className).replace(/.*ant-pagination-item-(\\d+).*/, '$1')) === n)
    if (!it) return JSON.stringify({ error: 'no-page:' + n, pages: items.length })
    it.scrollIntoView({ block: 'center' })
    const p = rectOf(it)
    return JSON.stringify({ ...p, inView: inViewport(p) })
  }

  // 某一列的整列文本（凭据三态判据用）
  window.__wt.col = (idx, label) => {
    const ws = [...document.querySelectorAll('.windterm-preview .ant-table-wrapper')].filter(window.__vis)
    const w = ws[idx]
    if (!w) return JSON.stringify({ error: 'no-table:' + idx })
    const ths = [...w.querySelectorAll('thead th')].filter(window.__vis)
    const ci = ths.findIndex(t => txt(t) === String(label))
    if (ci < 0) return JSON.stringify({ error: 'no-col:' + label, cols: ths.map(txt) })
    const rows = [...w.querySelectorAll('.ant-table-row')].filter(window.__vis)
    return JSON.stringify({
      n: rows.length,
      texts: rows.map(r => {
        const td = r.children[ci]
        if (!td) return null
        const tag = td.querySelector('.ant-tag')
        return { t: txt(td), color: tag ? String(tag.className || '') : '' }
      })
    })
  }

  // 明文泄漏判据：文档可见文本 + 页内 console 缓存，只回布尔
  window.__wtClog = []
  ;['log', 'info', 'warn', 'error', 'debug'].forEach(k => {
    const orig = console[k] ? console[k].bind(console) : function () {}
    console[k] = function (...a) {
      try {
        if (window.__wtClog.length < 800) {
          window.__wtClog.push(a.map(x => {
            if (typeof x === 'string') return x
            try { return JSON.stringify(x) } catch (e) { return String(x) }
          }).join(' '))
        }
      } catch (e) {}
      return orig(...a)
    }
  })
  window.__wt.leak = needle => {
    const s = String(needle)
    const dom = String(document.body.innerText || '')
    const log = window.__wtClog.join('\\n')
    return JSON.stringify({
      inDom: dom.indexOf(s) >= 0,
      inConsole: log.indexOf(s) >= 0,
      logLines: window.__wtClog.length
    })
  }

  // 分通道泄漏判定（短密码专用）。为什么需要它：主密码可能是单字符（如 "1"），
  // 对 innerText 做子串搜索必然命中「107」「50 / page」「1 2 3」「1 条已跳过」——
  // 那是**数字撞车**，不是泄漏。所以改成只查"能精确比较值"的三条通道：
  //   ① 所有 input/textarea 的 value 是否 **完全等于** 密码（并标出是不是密码框本身）
  //   ② 页内 console 缓存
  //   ③ 渲染层事件日志（page.events，在 node 侧比对，见 D2b）
  // 返回 hits 里只带节点标识，绝不回传 value 本身。
  window.__wt.leakChannels = needle => {
    const s = String(needle)
    const nodes = [...document.querySelectorAll('input, textarea')]
    const hits = []
    nodes.forEach(el => {
      const v = String(el.value == null ? '' : el.value)
      if (v !== s) return
      const inWizard = !!(el.closest && el.closest('.windterm-import'))
      hits.push({
        tag: String(el.tagName || '').toLowerCase(),
        type: String(el.type || ''),
        // 只留类名/占位符这类结构信息，留作定位用
        hint: String(el.getAttribute('placeholder') || el.className || '').slice(0, 60),
        pwdBox: inWizard && String(el.type || '') === 'password'
      })
    })
    const log = window.__wtClog.join('\\n')
    return JSON.stringify({
      inputs: nodes.length,
      hits,
      hitsOutsidePwdBox: hits.filter(h => !h.pwdBox).length,
      inConsole: log.indexOf(s) >= 0,
      logLines: window.__wtClog.length
    })
  }

  // 探针自身的凭据 IPC 观测：只记计数与枚举，不记 password / fingerprint / auth 的值
  window.__wtSpy = []
  const origRun = window.pre.runGlobalAsync
  window.pre.runGlobalAsync = function (name, ...args) {
    const t0 = Date.now()
    const p = origRun.apply(window.pre, [name, ...args])
    if (name !== 'windtermOp') return p
    return Promise.resolve(p).then(res => {
      const arg = args[1] || {}
      window.__wtSpy.push({
        action: args[0],
        // 主进程往返耗时：纯 JS 回退要真跑 100k 次派生，耗时会明显 >1s；
        // 若某天被短路成"立刻返回 kdf-unavailable"，这个数会掉到几十毫秒，能抓出来
        ms: Date.now() - t0,
        ok: !!(res && res.ok),
        // reason 是枚举（wrong-password / kdf-unavailable / …），不是凭据内容
        reason: (res && res.reason) || '',
        messageKey: (res && res.messageKey) || '',
        mode: (res && res.vault && res.vault.mode) || '',
        items: res && Array.isArray(res.items) ? res.items.length : -1,
        totals: res && res.totals ? {
          onekeys: res.totals.onekeys,
          decrypted: res.totals.decrypted,
          failed: res.totals.failed,
          mapped: res.totals.mapped
        } : null,
        // 只回长度与键名，值一律不出页面
        argKeys: Object.keys(arg),
        pwdLen: typeof arg.password === 'string' ? arg.password.length : 0,
        fpLen: typeof arg.fingerprint === 'string' ? arg.fingerprint.length : 0,
        onekeyCount: Array.isArray(arg.onekeys) ? arg.onekeys.length : -1
      })
      return res
    }, err => {
      window.__wtSpy.push({ action: args[0], error: String((err && err.message) || err) })
      throw err
    })
  }

  return 'wt-probe-installed'
})()`

// ---------- 环境 ----------
async function assertPortsIdle () {
  for (const [label, port] of [['页面', PORT], ['主进程', IPORT]]) {
    const v = await getJson('http://127.0.0.1:' + port + '/json/list').catch(() => null)
    if (v) {
      throw new EnvError(label + '端口 ' + port + ' 上已有实例（targets=' + v.length + '）——先清掉再跑')
    }
  }
}

function launch () {
  fs.mkdirSync(path.join(RUN, 'home'), { recursive: true })
  fs.mkdirSync(path.join(RUN, 'tmp'), { recursive: true })
  const env = { ...process.env }
  // 宿主环境（WorkBuddy 沙箱）带 ELECTRON_RUN_AS_NODE=1，不清掉 electron 会当普通 node 跑
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS
  env.DISPLAY = DISPLAY
  env.HOME = path.join(RUN, 'home')
  env.XDG_CONFIG_HOME = path.join(RUN, 'config')
  env.TMPDIR = path.join(RUN, 'tmp')
  env.DATA_PATH = path.join(RUN, 'data')
  // Xvfb 无 GPU：仅 --disable-gpu 不够，GPU 进程照样 FATAL（见 crash-reporter.js:189）
  env.DISABLE_GPU = '1'
  // Xvfb 也要 detached：否则它不在自己的进程组里，process.kill(-pid) 打不到，
  // 而 await exit 会一直等下去（实测挂死 11 分钟才被发现）
  xvfb = spawn('Xvfb', [DISPLAY, '-screen', '0', '1600x1000x24'],
    { stdio: 'ignore', detached: true })
  app = spawn(path.join(ROOT, 'node_modules/electron/dist/electron'), [
    'work/app/app.js',
    '--inspect=127.0.0.1:' + IPORT,
    '--remote-debugging-port=' + PORT,
    '--no-sandbox',
    '--disable-gpu',
    '--window-size=1600,1000'
  ], { cwd: ROOT, env, detached: true, stdio: 'ignore' })
}

// 子进程都是 detached（各自独立进程组），按组杀才不会漏掉 electron 的 renderer/gpu
async function stopChild (child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise(resolve => child.once('exit', resolve))
  try {
    process.kill(-child.pid, 'SIGTERM')
  } catch (err) {
    if (err.code !== 'ESRCH') throw err
    return
  }
  const hung = await Promise.race([exited.then(() => false), sleep(6000).then(() => true)])
  if (!hung) return
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch (err) {
    if (err.code !== 'ESRCH') throw err
  }
  await Promise.race([exited, sleep(4000)])
}

async function cleanup () {
  if (page) page.ws.close()
  if (mainCdp) mainCdp.ws.close()
  for (const child of [app, xvfb]) {
    await stopChild(child)
  }
  fs.rmSync(RUN, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
}

async function waitMainCdp (tries = 60) {
  for (let i = 0; i < tries; i++) {
    const list = await getJson('http://127.0.0.1:' + IPORT + '/json/list').catch(() => null)
    const t = Array.isArray(list) && list.find(x => x.webSocketDebuggerUrl)
    if (t) {
      const cdp = new Cdp(t.webSocketDebuggerUrl)
      await cdp.ready
      await cdp.call('Runtime.enable', {})
      return cdp
    }
    await sleep(1000)
  }
  throw new EnvError('inspect 端口 ' + IPORT + ' 上没有主进程目标')
}

async function waitPageCdp (tries = 90) {
  for (let i = 0; i < tries; i++) {
    const list = await getJson('http://127.0.0.1:' + PORT + '/json/list').catch(() => null)
    const p = list && findPageTarget(list)
    if (p) {
      const cdp = new Cdp(p.webSocketDebuggerUrl)
      await cdp.ready
      await cdp.call('Page.enable', {})
      await cdp.call('Runtime.enable', {})
      await cdp.call('Log.enable', {})
      cdp.events.length = 0
      return cdp
    }
    await sleep(1000)
  }
  throw new EnvError('端口 ' + PORT + ' 上没有 CDP 页面目标')
}

// ---------- 页面动作（全部真实 CDP Input） ----------
const idle = async (ms = 15000) => waitFor(page, '!window.__wt.busy()', 'spin-idle', ms)

async function clickBtn (label) {
  await idle()
  const xy = JSON.parse(await page.eval('window.__wt.btnXY(' + J(label) + ')'))
  if (xy.error) throw new Error('按钮不可点：' + label + ' :: ' + J(xy))
  if (xy.disabled) throw new Error('按钮禁用：' + label)
  if (xy.inView === false) throw new Error('按钮不在视口内：' + label + ' :: ' + J(xy))
  await page.click(xy.x, xy.y)
  await sleep(200)
  return xy
}

async function clickPage (idx, n) {
  await idle()
  const xy = JSON.parse(await page.eval('window.__wt.pageXY(' + idx + ',' + n + ')'))
  if (xy.error) {
    // 翻页点不到也不能崩：判据会按"页数/末页行数"自己判红
    console.log('CLICK-FAIL [page-' + idx + '-' + n + '] ' + J(xy))
    return { error: xy.error }
  }
  await page.click(xy.x, xy.y)
  await sleep(350)
  return xy
}

const alerts = async () => JSON.parse(await page.eval('window.__wt.alerts()'))
const tables = async () => JSON.parse(await page.eval('window.__wt.tables()'))
const dirText = async () => page.eval('window.__wt.dir()')
const hints = async () => JSON.parse(await page.eval('window.__wt.hints()'))
// 产品自身 translate 的结果（启动后由 main() 填充）：既不写死语言，
// 也能顺带验"新 key 有没有译文"（缺译文时 translate 会回吐驼峰 key）
const L = {}

// 目录文案（zh / en 两份都断言，避免只锁一种语言）。
// 注意 en 侧必须用**整句** 'This WindTerm configuration cannot be decrypted'：
// 只写 'cannot be decrypted' 会被诚实降级文案
// （"…so credentials cannot be decrypted here…"）子串命中，造成假红。
// 同类坑：Electron 的 getHashes() 里有 sha384（SHA-384），用 includes('sha3') 过滤会误判为
// "SHA3 存在"，必须用 /^sha3-/ 严格匹配（见报告 P1a 更正）。
const TXT = {
  unsupported: ['当前配置无法解密凭据', 'This WindTerm configuration cannot be decrypted'],
  filesMissing: ['所选目录下没有 user.sessions', 'No user.sessions / quickbar.config'],
  skipZh: /（1 条已跳过）/,
  skipEn: /\(1 skipped\)/
}

const hasAny = (text, needles) => needles.some(n => String(text).indexOf(n) >= 0)
// 文本比较一律去空白：antd Button 会在两个 CJK 字符间自动插空格（「确 认」）
const flatText = s => String(s == null ? '' : s).replace(/\s+/g, '')
const textsEqual = (a, b) => flatText(a) === flatText(b)
// 空文本不参与匹配：预览表的翻页按钮也是 <button> 且文本为空，空标签会误配到它
const findBtn = (list, label) => flatText(label)
  ? (list || []).find(b => textsEqual(b.t, label))
  : undefined

// 点按钮：点不到不要抛崩整套判据（崩了后面的 E 组就没数据了），转成一条 CLICK-FAIL + false
async function tryClick (label, tag) {
  try {
    await clickBtn(label)
    return true
  } catch (e) {
    console.log('CLICK-FAIL [' + (tag || label) + '] ' + String((e && e.message) || e))
    return false
  }
}

async function pressPreview (label) {
  // antd Modal 首帧动画期派发的点击偶发丢失（实测一次 B 组全空）：
  // 补一次真实点击，但"按钮没了/表还是不出来"两次都失败就判红，不掩盖回归
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (!await tryClick(label, 'preview-' + attempt)) {
      return false
    }
    if (await waitFor(page,
      'document.querySelectorAll(".windterm-preview .ant-table-wrapper").length >= 2',
      'preview-tables', 20000)) {
      return true
    }
    const still = !!findBtn(JSON.parse(await page.eval('window.__wt.btns()')), label)
    console.log('RETRY 生成预览未出表（attempt ' + attempt + '，按钮仍在=' + still + '）')
    if (!still) return false
    await sleep(500)
  }
  return false
}

// 选目录：真实点击 → UI → IPC → 主进程原生对话框（桩）。同样带一次补点。
async function pickDir (dirPath) {
  const callsOf = async () => Number(
    await mainCdp.eval('process.mainModule.require("electron").dialog.__wtCalls')
  )
  let lastDelta = 0
  for (let attempt = 1; attempt <= 2; attempt++) {
    const before = await callsOf()
    await mainCdp.eval('global.__wtQueue.push(' + J(dirPath) + ')')
    const clicked = await tryClick(L.windtermSelectProfiles, 'pick-' + attempt)
    const landed = clicked && await waitFor(page, 'window.__wt.dir() === ' + J(dirPath), 'dir-echo', 12000)
    const after = await callsOf()
    lastDelta = after - before
    if (landed && lastDelta >= 1) {
      return { calls: lastDelta, attempt, landings: after }
    }
    console.log('RETRY 选目录未落地（attempt ' + attempt + '，dir=' +
      J(await dirText()) + '，桩调用增量=' + lastDelta + '）')
    await sleep(400)
  }
  return { calls: lastDelta, attempt: 2, landings: lastDelta }
}

async function main () {
  await assertPortsIdle()
  fs.mkdirSync(SHOT_DIR, { recursive: true })
  console.log('INFO 证据图目录 :: ' + path.relative(ROOT, SHOT_DIR) +
    (SHOT_RUNID ? '（runId 模式，并发安全）' : '（固定文件名，并发跑会互相覆盖；WT_SHOT_RUNID=0）'))
  // 反例目录：空目录（没有 user.sessions / quickbar.config）
  const badDir = fs.mkdtempSync(path.join(RUN, 'empty-profiles-'))
  if (!fs.existsSync(SAMPLE)) {
    throw new EnvError('真实样本目录不存在：' + SAMPLE + '（设 WT_SAMPLE 指一个 WindTerm profiles 目录）')
  }

  launch()
  // 主进程先连：桩必须在第一次点击前就位
  mainCdp = await waitMainCdp()
  const stubbed = await mainCdp.eval(MAIN_STUB)
  check('主进程 dialog.showOpenDialogSync 桩就位（只替代"人在对话框里点选目录"）',
    stubbed === 'stub-installed' || stubbed === 'already', stubbed)

  page = await waitPageCdp()
  const readyExpr = '!!(window.store && window.store.tabs && window.translate && window.pre && window.fs)'
  if (!await waitFor(page, readyExpr, 'boot', 60000)) {
    throw new EnvError('实例起来了但渲染层没就绪：' + J(await page.tail(8)))
  }
  await sleep(2000)
  await page.eval(buildHelpers('electerm-wt'))
  const installed = await page.eval(PROBE)
  check('页内探针安装（含 console 缓存与凭据 IPC 观测钩子）',
    installed === 'wt-probe-installed', installed)

  // i18n 文案一律取产品自身 translate 的结果：既不写死语言，也能顺带验"key 有译文"。
  // 本期新增 key 一并纳入。列表必须与源码同步：key 改名后旧名会"自己翻译自己"
  // （translate('windtermKdfUnavailable') === 'windtermKdfUnavailable'），看起来有值其实没译文。
  const I18N_KEYS = ['windtermSelectProfiles', 'windtermPreview', 'windtermBack',
    'windtermCredentialImported', 'windtermCredentialManualFill',
    'windtermCredentialUnavailable', 'windtermCredentialColumn',
    'windtermFilesMissing', 'windtermParseFailed', 'windtermFileTooLarge',
    'windtermNoData', 'windtermLoadedHint', 'windtermLoadedHintNoSkip',
    // P1a/P1b：凭据失败要"诚实降级"，且"算法不可用"要和"配置坏"可区分
    'windtermCredentialKdfUnsupported', 'windtermCredentialUnsupported',
    'windtermWrongMasterPassword', 'windtermSomeCredentialsFailed', 'confirm']
  for (const key of I18N_KEYS) {
    L[key] = String(await page.eval('String(window.translate(' + J(key) + '))'))
  }
  // 收紧后的判据：逐个 key 断言 translate(key) !== key（回吐 key 名 = 没译文），
  // 再兜一层"不像驼峰 key"的形态断言，两道一起，单靠形态会被旧 key 溜过去
  const noTrans = I18N_KEYS.filter(k => !L[k] || L[k] === k)
  check('i18n 每个 key 都有真译文（translate(key) !== key，逐个断言）',
    noTrans.length === 0 && Object.values(L).every(v => !/^windterm[A-Z]/.test(v)),
    { missing: noTrans, sample: { ...L } })
  // 这两条文案不能互为子串，否则"断言 A 不出现"会被 B 命中（子串型假红就是这么来的）
  check('i18n 文案可区分：诚实降级文案 ≠ 「配置无法解密」文案（互不为子串）',
    L.windtermCredentialKdfUnsupported !== L.windtermCredentialUnsupported &&
    L.windtermCredentialKdfUnsupported.indexOf(TXT.unsupported[0]) < 0 &&
    L.windtermCredentialKdfUnsupported.indexOf(TXT.unsupported[1]) < 0,
    { kdf: L.windtermCredentialKdfUnsupported, unsupported: L.windtermCredentialUnsupported })

  // ============ A. 打开向导 ============
  await page.eval('(() => { window.store.showWindtermImportModal = true; return "opened" })()')
  check('A1 向导以真实 antd Modal 打开（.windterm-import 出现）',
    await waitFor(page, 'window.__wt.open()', 'modal', 15000))
  check('A2 Modal 可见（ant-modal-wrap 未被 display:none 隐藏）',
    await page.eval('!!window.__vis(document.querySelector(".ant-modal-wrap"))'))
  const aAlerts = await alerts()
  check('A3 初始态无任何 Alert（未选目录前不该有告警）', aAlerts.length === 0, aAlerts)
  check('A4 初始态无主密码框（未选目录前不应出现）',
    JSON.parse(await page.eval('window.__wt.pwd()')).found === 0)

  // ============ B. 选目录成功路径（核心回归） ============
  const picked = await pickDir(SAMPLE)
  check('B0 真实点击走完 UI→IPC→主进程原生对话框（桩被调 1 次）',
    picked.calls === 1, picked)
  const bHintOk = await waitFor(page,
    // 注意 __wt.hints() 回的是 JSON 字符串，必须 JSON.parse 之后再 some
    'JSON.parse(window.__wt.hints()).some(h => h.indexOf("' + EXPECT.bookmarks + '") >= 0)',
    'loaded-hint', 30000)
  await sleep(500)

  const bText = await page.eval('window.__wt.text()')
  check('B1 页面不出现"无法解密凭据"文案（zh/en 双向断言）',
    !hasAny(bText, TXT.unsupported), TXT.unsupported.filter(n => bText.indexOf(n) >= 0))

  const bDir = await dirText()
  check('B2 所选目录路径回显（pickedDir 生效）', bDir === SAMPLE, { expected: SAMPLE, actual: bDir })

  const bPwd = JSON.parse(await page.eval('window.__wt.pwd()'))
  const bBtns = JSON.parse(await page.eval('window.__wt.btns()'))
  const bPrevBtn = findBtn(bBtns, L.windtermPreview)
  check('B3 主密码框出现（input[type=password] 且带 antd 前后缀容器）',
    bPwd.found === 1 && bPwd.affix === true, bPwd)
  check('B3 生成预览按钮出现且可点',
    !!bPrevBtn && !bPrevBtn.disabled, bPrevBtn)

  const bHints = await hints()
  const bHint = bHints.find(h => h.indexOf(String(EXPECT.bookmarks)) >= 0) || ''
  check('B4 读数回显：出现「已读取 107 条书签、55 条快速命令（1 条已跳过）」',
    bHintOk &&
    bHint.indexOf(String(EXPECT.bookmarks)) >= 0 &&
    bHint.indexOf(String(EXPECT.quick)) >= 0 &&
    (TXT.skipZh.test(bHint) || TXT.skipEn.test(bHint)), { expected: { ...EXPECT }, actual: bHints })

  const bAlerts2 = await alerts()
  check('B5 告警区无 error/warning Alert 残留',
    bAlerts2.filter(a => a.type === 'error' || a.type === 'warning').length === 0, bAlerts2)
  await page.shot(path.join(SHOT_DIR, '01-picked.png'))

  // ============ C. 留空主密码预览 ============
  check('C1 生成预览（主密码留空）弹出两张表', await pressPreview(L.windtermPreview))
  const cTables = await tables()
  check('C1 .windterm-preview 内恰好 2 个 .ant-table',
    await page.eval('window.__wt.tableCount()') === 2 && cTables.length === 2, cTables.length)

  // 表没出来时也要继续往下判（否则一条红会带崩整套判据，E 组就没数据了）
  const EMPTY_TABLE = { rows: 0, pages: [], cur: -1, cols: [], pager: '' }
  const bmTable = async () => ((await tables())[0] || EMPTY_TABLE)
  const qmTable = async () => ((await tables())[1] || EMPTY_TABLE)

  // 书签表：pageSize 50 / 107 条 → 3 页，末页 7 行
  const cBm1 = await bmTable()
  check('C2 书签表第一页 50 行、分页 3 页',
    cBm1.rows === 50 && cBm1.pages.join(',') === '1,2,3',
    { rows: cBm1.rows, pages: cBm1.pages, pager: cBm1.pager })
  await clickPage(0, 3)
  const cT3 = await bmTable()
  const cTotal = (cT3.pages.length ? (cT3.pages.length - 1) * 50 : 0) + cT3.rows
  check('C2 书签表总条数 = 107（页数 × pageSize + 末页行数推出）',
    cTotal === EXPECT.bookmarks && cT3.rows === EXPECT.bookmarks - 100,
    { expected: EXPECT.bookmarks, actual: cTotal, lastRows: cT3.rows })

  // 快速命令表：55 条 → 2 页，末页 5 行
  const cQ1 = await qmTable()
  check('C3 快速命令表第一页 50 行、分页 2 页',
    cQ1.rows === 50 && cQ1.pages.join(',') === '1,2',
    { rows: cQ1.rows, pages: cQ1.pages })
  await clickPage(1, 2)
  const cQ2 = await qmTable()
  const qTotal = cQ2.pages.length ? (cQ2.pages.length - 1) * 50 + cQ2.rows : 0
  check('C3 快速命令表总条数 = 55',
    qTotal === EXPECT.quick, { expected: EXPECT.quick, actual: qTotal, lastRows: cQ2.rows })

  // C4 凭据列：三页全查，必须全部「需手工补填」
  const credCol = []
  for (const n of [1, 2, 3]) {
    await clickPage(0, n)
    const col = JSON.parse(await page.eval('window.__wt.col(0,' + J(L.windtermCredentialColumn) + ')'))
    if (col.error) {
      credCol.push(col)
      break
    }
    credCol.push(col)
  }
  const credCells = credCol.flatMap(c => (c.texts || []).filter(Boolean))
  const manualCount = credCells.filter(c => c.t === L.windtermCredentialManualFill).length
  const importedCount = credCells.filter(c => c.t === L.windtermCredentialImported).length
  check('C4 书签表凭据列 107 格全部「需手工补填」，无「凭据将导入」绿标',
    credCells.length === EXPECT.bookmarks &&
    manualCount === EXPECT.bookmarks && importedCount === 0,
    { cells: credCells.length, manual: manualCount, imported: importedCount })

  const cAlerts = await alerts()
  check('C5 预览态没有任何 Alert 报错', cAlerts.filter(a => a.type === 'error').length === 0, cAlerts)
  await page.shot(path.join(SHOT_DIR, '02-preview-nopwd.png'))

  // ============ D0. 凭据分支可达性（合成错密码，不需要真实主密码） ============
  await clickPage(0, 1)
  await tryClick(L.windtermBack, 'back')
  await idle()
  const d0Pwd = JSON.parse(await page.eval('window.__wt.pwd()'))
  check('D0a 返回上一步后主密码框复现且已被清空', d0Pwd.found === 1 && d0Pwd.len === 0, d0Pwd)
  const bogus = 'probe-wrong-password-' + Date.now()
  await typePassword(d0Pwd, bogus)
  const d0Typed = JSON.parse(await page.eval('window.__wt.pwd()'))
  check('D0b 真实键盘输入进主密码框（只比长度）',
    d0Typed.len === bogus.length, { expected: bogus.length, actual: d0Typed.len })
  // D0c：错密码也要出预览，同时**在解密进行中轮询主进程**，量它有没有被整段堵住。
  // P1a 的纯 JS PBKDF2 是分片 + setImmediate 让出（100k 次 ≈ 4-5s）：
  // 若某天回退退化成同步整段跑，这里会出现一个 ~4000ms 的采样毛刺，判据就能抓住。
  const d0Latency = []
  let d0Done = false
  const d0Preview = pressPreview(L.windtermPreview).then(r => {
    d0Done = true
    return r
  })
  // 轮询写法刻意用 for + 内部 break：d0Done 是在 promise 回调里改的，
  // 放进 while 条件会触发 standard 的 no-unmodified-loop-condition
  for (let i = 0; i < 80; i++) {
    if (d0Done) break
    const t0 = Date.now()
    try {
      await mainCdp.eval('Date.now()')
    } catch (e) { /* 主进程忙到不接 CDP 也算一次采样 */ }
    d0Latency.push(Date.now() - t0)
    await sleep(120)
  }
  check('D0c 错密码也能出预览（不卡在选目录阶段）', await d0Preview)
  const spy = JSON.parse(await page.eval('JSON.stringify(window.__wtSpy)'))
  const dec = spy.filter(s => s.action === 'decryptCredentials').pop()
  check('D0d 凭据 IPC 真的被调用（8 条 onekeys 送达主进程，password 只记长度）',
    !!dec &&
    dec.onekeyCount === EXPECT.credentialEntries &&
    dec.pwdLen === bogus.length &&
    dec.fpLen > 0 &&
    Array.isArray(dec.argKeys) &&
    dec.argKeys.join(',') === 'password,fingerprint,onekeys',
    dec)
  // P1a 真机验证（不依赖真实主密码）：KDF 真的跑起来了 ——
  // ① 往返耗时进入"100k 次派生"的量级；② 8 条真实凭据条目全部被尝试解密且全部 padding 失败
  //    → reason 是 wrong-password 而不是 kdf-unavailable（算法缺）或 bad-config（配置坏）。
  console.log('INFO 凭据解密实测 :: reason=' + (dec && dec.reason) + ' ms=' + (dec && dec.ms) +
    ' mode=' + (dec && dec.mode) + ' totals=' + J(dec && dec.totals))
  check('D0e1 纯 JS KDF 回退真的执行（往返 >= 1000ms，不是短路返回）',
    !!dec && Number(dec.ms) >= 1000, { ms: dec && dec.ms, reason: dec && dec.reason })
  check('D0e2 8 条真实凭据全部尝试解密（totals.onekeys=8），错密码表现为 wrong-password',
    !!dec && dec.totals && dec.totals.onekeys === EXPECT.credentialEntries &&
    dec.reason === 'wrong-password',
    { totals: dec && dec.totals, reason: dec && dec.reason })
  const d0MaxLag = d0Latency.length ? Math.max(...d0Latency) : -1
  check('D0e3 解密期间主进程保持可响应（最坏一次 CDP 往返 < 2000ms，分片让出生效）',
    d0MaxLag > 0 && d0MaxLag < 2000,
    { maxLagMs: d0MaxLag, samples: d0Latency.length, first10: d0Latency.slice(0, 10), ms: dec && dec.ms })
  // P1b 契约：凭据失败必须"诚实降级"——用 warning Alert 把主进程 messageKey 渲染出来，
  // 且不阻断导入。文案随失败原因而变（wrong-password / kdf 不可用），
  // 所以判据锁的是"有可见 warning + 不误报配置坏"，不锁具体是哪一个 key。
  const d0Alerts = await alerts()
  const warnKeys = [L.windtermCredentialKdfUnsupported, L.windtermWrongMasterPassword].filter(Boolean)
  const credAlert = d0Alerts.find(a => a.type === 'warning' &&
    warnKeys.some(k => String(a.text || '').indexOf(k) >= 0))
  check('D0e 凭据失败有可见 warning 提示（messageKey 被渲染，不静默）',
    !!credAlert, { alerts: d0Alerts, acceptableKeys: warnKeys, actualMessageKey: dec && dec.messageKey })
  const d0Text = await page.eval('window.__wt.text()')
  check('D0f 不再误报「配置无法解密」（zh/en 整句双向断言，含翻译原文）',
    !hasAny(d0Text, [...TXT.unsupported, L.windtermCredentialUnsupported]),
    TXT.unsupported.filter(n => d0Text.indexOf(n) >= 0))
  const knownKeys = ['windtermWrongMasterPassword', 'windtermCredentialKdfUnsupported',
    'windtermSomeCredentialsFailed', 'windtermCredentialUnsupported',
    'windtermCredentialNoCredentials', 'windtermVaultLocked',
    'windtermCredentialsSealed', 'windtermCredentialsLegacy']
  check('D0g 凭据结果回的是凭据类 messageKey（不是格式/解析类误报）',
    !!dec && knownKeys.includes(dec.messageKey),
    { reason: dec && dec.reason, messageKey: dec && dec.messageKey, mode: dec && dec.mode })
  const d0Leak = JSON.parse(await page.eval('window.__wt.leak(' + J(bogus) + ')'))
  check('D0h 错密码不落 DOM 也不落 console', !d0Leak.inDom && !d0Leak.inConsole, d0Leak)
  const d0Tables = await tables()
  const d0Confirm = findBtn(JSON.parse(await page.eval('window.__wt.btns()')), L.confirm)
  check('D0i 降级不阻断导入：两张预览表仍在、确认按钮可点（只是密码要手工补填）',
    d0Tables.length === 2 && !!d0Confirm && !d0Confirm.disabled,
    { tables: d0Tables.length, confirm: d0Confirm })
  // 证据图：诚实降级那条 warning（不是红色阻断条），以及满屏「需手工补填」
  await page.shot(path.join(SHOT_DIR, '03-credential-degraded-warning.png'))
  await tryClick(L.windtermBack, 'back')
  await idle()

  // ============ D. 输入主密码后预览（需要 WINDTERM_MASTER_PASSWORD） ============
  if (!MASTER_PASSWORD) {
    skip('D1 凭据列出现「凭据将导入」', '未设置 WINDTERM_MASTER_PASSWORD：凭据阶段未验证')
    skip('D2a 短密码下不做全文本子串判定（避免数字假阳性）', '未设置 WINDTERM_MASTER_PASSWORD：凭据阶段未验证')
    skip('D2b 输入控件/console/事件三通道无密码', '未设置 WINDTERM_MASTER_PASSWORD：凭据阶段未验证')
    skip('D3 主密码框在预览生成后已清空', '未设置 WINDTERM_MASTER_PASSWORD：凭据阶段未验证')
    skip('D4 无驼峰 i18n key 泄漏', '未设置 WINDTERM_MASTER_PASSWORD：凭据阶段未验证')
  } else {
    const dPwd = JSON.parse(await page.eval('window.__wt.pwd()'))
    if (dPwd.found !== 1) {
      check('D1 回到选目录态（主密码框可用）', false, dPwd)
    }
    await typePassword(dPwd, MASTER_PASSWORD)
    const typed = JSON.parse(await page.eval('window.__wt.pwd()'))
    check('D1 真实键盘输入主密码（只比长度）',
      typed.len === MASTER_PASSWORD.length, { expected: MASTER_PASSWORD.length, actual: typed.len })
    check('D1 密码态出预览', await pressPreview(L.windtermPreview))

    let imported = 0
    let unavailable = 0
    let cells = 0
    for (const n of [1, 2, 3]) {
      await clickPage(0, n)
      const col = JSON.parse(await page.eval('window.__wt.col(0,' + J(L.windtermCredentialColumn) + ')'))
      const list = (col.texts || []).filter(Boolean)
      cells += list.length
      imported += list.filter(c => c.t === L.windtermCredentialImported).length
      unavailable += list.filter(c => c.t === L.windtermCredentialUnavailable).length
    }
    check('D1 凭据列出现「凭据将导入」，数量 > 0 且无「不可用」异常',
      cells === EXPECT.bookmarks && imported > 0 && unavailable === 0,
      { cells, imported, unavailable })

    // ---- D2 泄漏判定：分通道 + 长度门控 ----
    // 背景：主密码可能是单字符（"1"）。对 innerText/innerHTML 做子串搜索必然命中
    // 「107」「50 / page」「1 2 3」「1 条已跳过」——数字撞车，不是泄漏（这是探针自身的
    // 假阳性，上一轮就是这么误报的）。所以：
    //   · 全文本子串搜索只在 password.length >= MIN_SUBSTR_LEN 时才做（见 D2a）；
    //   · 无论密码多长，一律查三条能精确比较的通道（见 D2b）；
    // 两条判据都在，短密码不是"跳过"而是"换成等价强度的通道判定"。
    const MIN_SUBSTR_LEN = 6
    const pwdLen = MASTER_PASSWORD.length
    const chan = JSON.parse(await page.eval('window.__wt.leakChannels(' + J(MASTER_PASSWORD) + ')'))
    const inEvents = page.events.some(e => String(e).indexOf(MASTER_PASSWORD) >= 0)
    const chanClean = chan.hitsOutsidePwdBox === 0 && !chan.inConsole && !inEvents
    if (pwdLen >= MIN_SUBSTR_LEN) {
      const leak = JSON.parse(await page.eval('window.__wt.leak(' + J(MASTER_PASSWORD) + ')'))
      check('D2a 长密码（≥' + MIN_SUBSTR_LEN + ' 字符）全文子串判定：密码不落 DOM 可见文本',
        !leak.inDom, { inDom: leak.inDom, inConsole: leak.inConsole, pwdLen, logLines: leak.logLines })
    } else {
      // 短密码：全文搜索不可用（必然假阳性），改由 D2b 的三条精确通道覆盖。
      // 这一条仍然执行断言（断言"确实提取了短密码长度"且通道判定已接管），不是 skip。
      check('D2a 短密码下不做全文本子串判定（避免数字假阳性）',
        pwdLen > 0 && pwdLen < MIN_SUBSTR_LEN && chan.inputs > 0 && chan.logLines >= 0,
        {
          pwdLen,
          reason: '短密码无法用全文搜索验证（"1" 会命中 107 / 50 / 页码 / 1 条已跳过），已用 D2b 三通道替代',
          inputs: chan.inputs,
          logLines: chan.logLines
        })
    }
    check('D2b 输入控件/console/事件三通道无密码',
      chanClean && chan.hitsOutsidePwdBox === 0,
      {
        pwdLen,
        inputs: chan.inputs,
        hits: chan.hits,
        hitsOutsidePwdBox: chan.hitsOutsidePwdBox,
        inConsole: chan.inConsole,
        inEvents
      })

    // D2c 检测器自检：往页面里故意塞一个 value === 密码的 input，
    // 若 D2b 的通道判定抓不到，那 D2b 就是恒真的假绿。抓完立刻移除并复查干净。
    const decoyAdd = await page.eval(
      '(() => { const i = document.createElement("input"); i.type = "text"; i.id = "wt-leak-selfcheck";' +
      ' i.value = ' + J(MASTER_PASSWORD) + '; document.body.appendChild(i); return "added" })()')
    const decoy = JSON.parse(await page.eval('window.__wt.leakChannels(' + J(MASTER_PASSWORD) + ')'))
    await page.eval(
      '(() => { const e = document.getElementById("wt-leak-selfcheck"); if (e) e.remove(); return "removed" })()')
    const afterDecoy = JSON.parse(await page.eval('window.__wt.leakChannels(' + J(MASTER_PASSWORD) + ')'))
    check('D2c 泄漏检测器自检：注入 value=密码 的 input 必须被抓到，移除后复查干净（证明 D2b 非恒真）',
      decoyAdd === 'added' && decoy.hitsOutsidePwdBox === 1 && afterDecoy.hitsOutsidePwdBox === 0,
      {
        injected: decoyAdd,
        caughtHits: decoy.hits,
        caught: decoy.hitsOutsidePwdBox,
        afterRemove: afterDecoy.hitsOutsidePwdBox
      })

    const dText = await page.eval('window.__wt.text()')
    check('D4 页面无驼峰 i18n key 泄漏',
      !/windterm[A-Z][A-Za-z]+/.test(dText), /windterm[A-Z][A-Za-z]+/.exec(dText))
    // 证据图要能看清"首页满屏绿标 + 顶部无告警"：翻回第 1 页并把弹窗滚到顶部再拍
    await clickPage(0, 1)
    await page.eval('(() => { const m = document.querySelector(".windterm-import");' +
      ' const b = (m && m.closest(".ant-modal-body")) || m;' +
      ' if (b) { b.scrollTop = 0 }' +
      ' const ps = document.querySelectorAll(".ant-modal-body");' +
      ' for (const p of ps) { p.scrollTop = 0 }' +
      ' window.scrollTo(0, 0); return "top" })()')
    await sleep(300)
    await page.shot(path.join(SHOT_DIR, '03-preview-withpwd.png'))

    await tryClick(L.windtermBack, 'back')
    await idle()
    const afterPwd = JSON.parse(await page.eval('window.__wt.pwd()'))
    check('D3 主密码框在预览生成后已被清空（setPassword("")）',
      afterPwd.found === 1 && afterPwd.len === 0, afterPwd)
  }

  // ============ E. 失败路径：选了不含 WindTerm 文件的目录 ============
  await idle()
  const ePicked = await pickDir(badDir)
  check('E0 反例目录同样走真实点击链路（桩被调 1 次）', ePicked.calls === 1, ePicked)
  const eAlertsOk = await waitFor(page,
    'JSON.parse(window.__wt.alerts()).some(a => a.text.indexOf("user.sessions") >= 0)',
    'files-missing-alert', 20000)
  await sleep(400)
  const eAlerts = await alerts()
  const eText = await page.eval('window.__wt.text()')
  const eMiss = eAlerts.find(a => hasAny(a.text, TXT.filesMissing))
  check('E1 出现 windtermFilesMissing 文案（不得出现"无法解密凭据"）',
    eAlertsOk && !!eMiss && eMiss.type === 'error' && !hasAny(eText, TXT.unsupported),
    { alerts: eAlerts })
  const eDir = await dirText()
  check('E2 失败路径仍然回显所选目录（pickedDir 生效）',
    eDir === badDir, { expected: badDir, actual: eDir })
  const eTables = await page.eval('document.querySelectorAll(".windterm-preview .ant-table-wrapper").length')
  check('E3 不出现预览表，也没有陈旧读数回显',
    eTables === 0 && !(await hints()).some(h => h.indexOf(String(EXPECT.bookmarks)) >= 0),
    { tables: eTables, hints: await hints() })
  await page.shot(path.join(SHOT_DIR, '04-bad-dir.png'))

  // ============ S. 合成密文夹具：证明"凭据真的解得出来"（不需要真实主密码） ============
  // 手法：用系统 node(OpenSSL) 按 WindTerm 公开参数（PBKDF2-HMAC-SHA3-512/100k/48B →
  // key32+iv16，AES-256-CBC）造一份**自己的** profiles 目录与密文，密码是本次随机生成的；
  // 产品侧用纯 JS(noble) 去解 → 一次跑通两件事：
  //   ① 凭据全链路（KDF → AES → 映射 → 三态绿标 → 密码清空 → 不泄漏）；
  //   ② 两套实现算出的 key/iv 一致（互操作），这比"同一实现自测"强得多。
  // 合成密码只在本进程内存里，绝不打印。
  // 编号用 S1-S5（Synthetic），避开 team-lead 指定的 D2a/D2b 泄漏判据名，防止重名。
  const synth = makeSyntheticProfiles()
  if (!synth.ok) {
    for (const n of ['S1 合成目录解析出 2 书签 / 1 快速命令',
      'S2 正确主密码 → 凭据列全绿「凭据将导入」',
      'S3 明文密码不落 DOM / console',
      'S4 预览后主密码框已清空',
      'S5 页面无驼峰 i18n key 泄漏']) {
      skip(n, synth.reason)
    }
  } else {
    const s2 = await pickDir(synth.dir)
    // 期望文案用产品自己的 NoSkip 模板拼，避免写死中文（顺带验了"无跳过"分支）
    const expectHint = flatText(L.windtermLoadedHintNoSkip
      .replace('{bookmarks}', String(synth.bookmarks))
      .replace('{quick}', String(synth.quick)))
    const s2HintOk = await waitFor(page,
      'JSON.parse(window.__wt.hints()).some(h => h.replace(/\\s+/g, "") === ' + J(expectHint) + ')',
      'synth-loaded-hint', 20000)
    check('S1 合成目录走真实点击链路并被解析（2 书签 / 1 快速命令，走"无跳过"文案）',
      s2.calls >= 1 && s2HintOk, { calls: s2.calls, expectHint, hints: await hints() })
    const s2Pwd = JSON.parse(await page.eval('window.__wt.pwd()'))
    await typePassword(s2Pwd, synth.password)
    const s2Typed = JSON.parse(await page.eval('window.__wt.pwd()'))
    check('S1b 主密码框可用且输入长度匹配',
      s2Pwd.found === 1 && s2Typed.len === synth.password.length,
      { found: s2Pwd.found, expected: synth.password.length, actual: s2Typed.len })
    check('S1c 生成预览成功', await pressPreview(L.windtermPreview))

    const col = JSON.parse(await page.eval('window.__wt.col(0,' + J(L.windtermCredentialColumn) + ')'))
    const cells = (col.texts || []).filter(Boolean)
    const green = cells.filter(c => c.t === L.windtermCredentialImported).length
    const manual = cells.filter(c => c.t === L.windtermCredentialManualFill).length
    const unavail = cells.filter(c => c.t === L.windtermCredentialUnavailable).length
    check('S2 正确主密码 → 凭据列全部「凭据将导入」绿标（无「需手工补填」/「不可用」）',
      cells.length === synth.bookmarks && green === synth.bookmarks && manual === 0 && unavail === 0,
      { cells: cells.length, green, manual, unavail })
    const s2Spy = JSON.parse(await page.eval('JSON.stringify(window.__wtSpy)'))
    const s2Dec = s2Spy.filter(s => s.action === 'decryptCredentials').pop()
    check('S2b 解密真的成功（ok=true、mapped>0），不是"解不出但显示绿标"',
      !!s2Dec && s2Dec.ok === true && s2Dec.totals && s2Dec.totals.mapped === synth.bookmarks,
      s2Dec)
    // P3 回归守卫：成功文案曾被渲染成 warning 告警色（旧 credentialFailureKey 只取 messageKey、不判 ok）。
    // 现行设计是 credentialAlertOf(ok && failed===0) → null，即"一条提示都没有"，
    // 所以这里按"0 个 Alert"断言，而不是"存在 info 提示"——后者会把设计意图放松成更宽的口径。
    const s2Alerts = await alerts()
    check('S2c 全部成功时一条 Alert 都不弹（P3 回归守卫：不打扰，不是"改成 info 色"）',
      s2Alerts.length === 0,
      { alerts: s2Alerts, messageKey: s2Dec && s2Dec.messageKey })

    const s2Leak = JSON.parse(await page.eval('window.__wt.leak(' + J(synth.password) + ')'))
    const s2Events = page.events.some(e => String(e).indexOf(synth.password) >= 0)
    check('S3 明文密码不落 DOM / console / 渲染层错误日志',
      !s2Leak.inDom && !s2Leak.inConsole && !s2Events,
      { inDom: s2Leak.inDom, inConsole: s2Leak.inConsole, inEvents: s2Events })

    const s2Text = await page.eval('window.__wt.text()')
    // {count} 占位符守卫：windtermSomeCredentialsFailed 带 {count}，raise 时没替换就会把
    // 字面量弹给用户。全成功路径本就该一个占位符都没有，这里顺手把"未替换模板"钉住。
    const s2Hints = await hints()
    const placeholder = /\{\s*[A-Za-z_]+\s*\}/.exec(s2Text + ' ' + s2Hints.join(' '))
    check('S2d 文案里没有未替换的 {count} 之类占位符（formatMessage 替换生效）',
      placeholder === null, { found: placeholder && placeholder[0] })
    check('S5 页面无驼峰 i18n key 泄漏（含新加的 kdf/wrong-password 文案）',
      !/windterm[A-Z][A-Za-z]+/.test(s2Text), /windterm[A-Z][A-Za-z]+/.exec(s2Text))
    await page.shot(path.join(SHOT_DIR, '05-synthetic-credential-ok.png'))

    await tryClick(L.windtermBack, 'back')
    await idle()
    const s2After = JSON.parse(await page.eval('window.__wt.pwd()'))
    check('S4 主密码框在预览生成后已被清空（setPassword("")）',
      s2After.found === 1 && s2After.len === 0, s2After)
  }

  // ============ P. 部分失败：P3 的第二个坑（{count} 占位符必须被替换成实际数字）============
  // 合成目录里多塞一条 base64 合法但密文是乱码的 onekey → decrypted=2 / failed=1 / ok=true，
  // 正好命中 credentialAlertOf 的"部分失败"分支：warning + windtermSomeCredentialsFailed + {count}。
  const partial = makeSyntheticProfiles({ corruptOnekey: true })
  if (!partial.ok) {
    for (const n of ['P1 部分失败仍出预览，好凭据照旧绿标',
      'P2 部分失败弹 warning 且 {count} 被替换成实际数字（不是字面量）',
      'P3 部分失败路径同样不泄漏明文密码']) {
      skip(n, partial.reason)
    }
  } else {
    const pPick = await pickDir(partial.dir)
    const pHint = flatText(L.windtermLoadedHintNoSkip
      .replace('{bookmarks}', String(partial.bookmarks))
      .replace('{quick}', String(partial.quick)))
    const pHintOk = await waitFor(page,
      'JSON.parse(window.__wt.hints()).some(h => h.replace(/\\s+/g, "") === ' + J(pHint) + ')',
      'partial-loaded-hint', 20000)
    const pPwd = JSON.parse(await page.eval('window.__wt.pwd()'))
    await typePassword(pPwd, partial.password)
    const pPreview = await pressPreview(L.windtermPreview)
    const pSpy = JSON.parse(await page.eval('JSON.stringify(window.__wtSpy)'))
      .filter(s => s.action === 'decryptCredentials').pop()
    const pCol = JSON.parse(await page.eval('window.__wt.col(0,' + J(L.windtermCredentialColumn) + ')'))
    const pCells = (pCol.texts || []).filter(Boolean)
    const pGreen = pCells.filter(c => c.t === L.windtermCredentialImported).length
    check('P1 部分失败仍出预览，好凭据照旧绿标（坏条目只影响自己那条）',
      pPick.calls >= 1 && pHintOk && pPreview &&
      !!pSpy && pSpy.ok === true && pSpy.totals &&
      pSpy.totals.onekeys === 3 && pSpy.totals.decrypted === 2 && pSpy.totals.failed === 1 &&
      pCells.length === partial.bookmarks && pGreen === partial.bookmarks,
      {
        calls: pPick.calls,
        totals: pSpy && pSpy.totals,
        cells: pCells.length,
        green: pGreen
      })
    // 期望文案用产品自己的模板替换后比对，不写死语言；再反向断言字面量 {count} 没出现在页面上
    const pAlerts = await alerts()
    const expectWarnText = String(L.windtermSomeCredentialsFailed).replace('{count}',
      String((pSpy && pSpy.totals && pSpy.totals.failed) || 0))
    const pWarn = pAlerts.find(a => a.type === 'warning' && textsEqual(a.text, expectWarnText))
    const pText = await page.eval('window.__wt.text()')
    const pLiteral = /\{\s*count\s*\}/.test(pText + ' ' + pAlerts.map(a => a.text).join(' '))
    check('P2 部分失败弹 warning 且 {count} 被替换成实际数字（不是字面量 {count}）',
      !!pWarn && !pLiteral && String(L.windtermSomeCredentialsFailed).indexOf('{count}') >= 0,
      {
        alerts: pAlerts,
        expectWarnText,
        template: L.windtermSomeCredentialsFailed,
        literalLeft: pLiteral
      })
    const pLeak = JSON.parse(await page.eval('window.__wt.leakChannels(' + J(partial.password) + ')'))
    const pEvents = page.events.some(e => String(e).indexOf(partial.password) >= 0)
    check('P3 部分失败路径同样不泄漏明文密码（输入控件/console/事件）',
      pLeak.hitsOutsidePwdBox === 0 && !pLeak.inConsole && !pEvents,
      { hitsOutsidePwdBox: pLeak.hitsOutsidePwdBox, inConsole: pLeak.inConsole, inEvents: pEvents })
    await page.shot(path.join(SHOT_DIR, '06-partial-failure-warning.png'))
    await tryClick(L.windtermBack, 'back')
    await idle()
  }

  const hard = page.events.filter(l => {
    const s = String(l)
    return !/Failed to fetch dynamically imported module|Failed to load resource/.test(s) &&
      /Cannot read|is not a function|TypeError|uncaught/.test(s)
  })
  check('渲染层没有新增硬错误', hard.length === 0, hard.slice(0, 5))

  const fail = results.filter(r => !r.ok)
  const skipped = results.filter(r => r.skipped)
  console.log('\n' + (results.length - fail.length - skipped.length) + ' PASS / ' +
    skipped.length + ' SKIP / ' + fail.length + ' FAIL（共 ' + results.length + ' 条判据）')
  if (skipped.length) console.log('SKIPPED: ' + skipped.map(s => s.name).join(' | '))
  if (fail.length) console.log('FAILED: ' + fail.map(f => f.name).join(' | '))
  return fail.length
}

/**
 * 造一份"自洽的" WindTerm profiles 目录：密文用系统 node(OpenSSL) 按 WindTerm 公开参数算，
 * 密码本次随机生成、只活在内存里（不打印、不落盘）。
 * 产品侧用纯 JS(noble) 解 → 同时验证凭据链路与两套实现的互操作。
 * @returns {{ok:boolean,dir?:string,password?:string,bookmarks?:number,quick?:number,reason?:string}}
 */
function makeSyntheticProfiles (opts) {
  const options = opts || {}
  const crypto = require('node:crypto')
  try {
    // 系统 node 有 OpenSSL 3，sha3-512 可用；探测失败就整组 SKIP（不是产品问题）
    crypto.pbkdf2Sync('probe', 'probe', 1, 48, 'sha3-512')
  } catch (e) {
    return { ok: false, reason: '本机 node 无 sha3-512（' + String((e && e.message) || e) + '），无法生成合成密文夹具' }
  }
  const password = 'synth-' + crypto.randomBytes(12).toString('hex')
  const fingerprint = crypto.randomBytes(66).toString('base64')
  const dir = fs.mkdtempSync(path.join(RUN, 'synthetic-profiles-'))
  fs.mkdirSync(path.join(dir, 'terminal'), { recursive: true })
  const derived = crypto.pbkdf2Sync(
    Buffer.from(password, 'utf8'), Buffer.from(fingerprint, 'utf8'), 100000, 48, 'sha3-512')
  const key = derived.subarray(0, 32)
  const iv = derived.subarray(32, 48)
  const seal = payload => {
    const c = crypto.createCipheriv('aes-256-cbc', key, iv)
    return Buffer.concat([c.update(Buffer.from(JSON.stringify(payload), 'utf8')), c.final()])
      .toString('base64')
  }
  const rows = [
    { uuid: 'probe-onekey-1', user: 'probe-user-1' },
    { uuid: 'probe-onekey-2', user: 'probe-user-2' }
  ]
  const sessions = rows.map((r, i) => ({
    'session.uuid': 'probe-session-' + (i + 1),
    'session.label': 'probe-host-' + (i + 1),
    'session.protocol': 'SSH',
    'session.target': '10.99.0.' + (i + 1),
    'session.port': 22,
    'session.group': 'probe-group',
    'session.oneKey': r.uuid
  }))
  const onekeys = rows.map(r => ({
    uuid: r.uuid,
    auth: seal({
      session: { user: r.user, oneKey: r.uuid },
      Password: 'probe-password-' + r.uuid,
      PasswordEnabled: true
    })
  }))
  if (options.corruptOnekey === true) {
    // base64 形态合法（过半严格校验）但密文随机：AES-CBC 在 final() 上必抛 → decrypt-failed
    onekeys.push({ uuid: 'probe-onekey-corrupt', auth: crypto.randomBytes(20).toString('base64') })
  }
  fs.writeFileSync(path.join(dir, 'user.config'),
    JSON.stringify({ 'application.fingerprint': fingerprint }, null, 2))
  fs.writeFileSync(path.join(dir, 'terminal', 'user.sessions'), JSON.stringify(sessions, null, 2))
  fs.writeFileSync(path.join(dir, 'terminal', 'quickbar.config'), JSON.stringify([{
    'quick.uuid': 'probe-quick-1',
    'quick.label': 'probe-quick-1',
    'quick.text': 'echo probe',
    'quick.type': 'Send Text'
  }], null, 2))
  fs.writeFileSync(path.join(dir, 'terminal', 'onekeys.config'), JSON.stringify(onekeys, null, 2))
  return {
    ok: true,
    dir,
    password,
    bookmarks: sessions.length,
    quick: 1,
    onekeys: onekeys.length,
    corrupt: options.corruptOnekey === true ? 1 : 0
  }
}

// 真实键盘输入：先点进输入框拿到焦点，再整段 Input.insertText（与 Puppeteer 的
// 非按键字符路径一致，React 的 onChange 照常触发）。框不在位就返回 false，不抛崩。
async function typePassword (pwdBox, value) {
  if (!pwdBox || pwdBox.found !== 1) {
    console.log('CLICK-FAIL [password] 主密码框不在位：' + J(pwdBox))
    return false
  }
  await page.click(pwdBox.x, pwdBox.y)
  await sleep(150)
  const focused = await page.eval(
    '(document.activeElement && document.activeElement.type) === "password"'
  )
  if (!focused) {
    // 点前后缀图标时焦点可能落在 wrapper 上，补一次聚焦
    await page.eval(`(() => {
      const i = [...document.querySelectorAll('.windterm-import input')].filter(x => x.type === 'password')[0]
      if (i) i.focus()
      return 'focused'
    })()`)
    await sleep(100)
  }
  await page.call('Input.insertText', { text: value })
  await sleep(200)
  return true
}

main().then(code => {
  process.exitCode = code ? 1 : 0
}, e => {
  console.error((e instanceof EnvError ? '[ENV] ' : '[ERROR] ') + (e && e.stack ? e.stack : e))
  process.exitCode = e instanceof EnvError ? 2 : 1
}).finally(cleanup).catch(e => {
  console.error(e)
  process.exitCode = 1
})
