/**
 * P2 批次5 实机回归：session-ssh 隧道运行时（tunnel-runtime.js）真 ssh2 链路
 *
 * 为什么需要它：批次5 把 9 个隧道方法从 session-ssh.js 下沉到
 * src/app/server/session-ssh/tunnel-runtime.js 原型安装器，而现有单测
 * （session-ssh-tunnel-runtime-extract.spec.js / -tunnel-op.spec.js）里的
 * tunnelManager 全是假的 —— 它们只证明"方法被调用了"，不证明"真能转发"。
 * 本 spec 用**真** @electerm/ssh2 客户端 + 仓库自带的进程内 ssh2 服务端
 * （src/test/integration/lib/ssh-test-server.js，支持 direct-tcpip）+ 真 TCP
 * 回环目标，跑完整条链路：
 *
 *   session() 建连 → startTunnels 起本地监听 → 本机 TCP 客户端经隧道
 *   → direct-tcpip 通道 → 127.0.0.1 上的 echo 服务，字节原样回来
 *
 *   tunnelOp('stop') → 监听释放；tunnelOp('start') → 重新监听且仍能通
 *   kill() → 监听释放（closeTunnels 是 kill() 里插入的调用）
 *
 * 隔离：只听 127.0.0.1 的临时端口；临时目录建在 os.tmpdir()，结束后
 * fs.rmSync 直删（AGENTS.md §1/§2）。每步都带超时，绝不无限等。
 *
 * 用法（Node 24 绝对路径，AGENTS.md §10）：
 *   /home/dp25/.local/opt/node-v24.22.3/bin/node --test \
 *     self-test/qa-tunnel-runtime-real.spec.js
 */

process.env.NODE_ENV = 'development'

const { test, describe, before, after } = require('node:test')
const assert = require('node:assert/strict')
const net = require('node:net')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const { session } = require('../src/app/server/session-ssh')
const {
  startTestSshServer,
  stopTestSshServer,
  TEST_USERNAME,
  TEST_PASSWORD
} = require('../src/test/integration/lib/ssh-test-server')

const SSH_PORT = 22122 // 只用一次，避开 e2e 夹具的 22022
const BANNER = 'QA-TUNNEL-ECHO\n'
const STEP_TIMEOUT = 15000

let sshServer = null
let echoServer = null
let echoPort = 0
let tmpDir = ''

/** 所有等待都套一层超时，任何一步卡住都要变成"可读的失败"而不是挂死 */
function withTimeout (promise, ms, what) {
  let timer
  const guard = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms: ${what}`)), ms)
  })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 真 TCP 回环目标：连上先吐 banner，之后原样回显 */
function startEchoTarget () {
  return new Promise(resolve => {
    const server = net.createServer(sock => {
      sock.on('error', () => {})
      sock.write(BANNER)
      sock.on('data', d => sock.write(d))
    })
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

function freePort () {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

/** 某个端口此刻能不能连上（监听是否还在） */
function isListening (port) {
  return new Promise(resolve => {
    const sock = net.connect(port, '127.0.0.1')
    let done = false
    const finish = ok => {
      if (done) return
      done = true
      sock.destroy()
      resolve(ok)
    }
    sock.once('connect', () => finish(true))
    sock.once('error', () => finish(false))
    sock.setTimeout(800, () => finish(false))
  })
}

async function waitGone (port, ms = 5000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (!(await isListening(port))) return true
    await sleep(100)
  }
  return false
}

async function waitUp (port, ms = 8000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (await isListening(port)) return true
    await sleep(100)
  }
  return false
}

/** 经本地转发端口做一次完整往返：banner → 写 → 读回 */
function roundTrip (port, payload) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1')
    let buf = ''
    const timer = setTimeout(() => {
      sock.destroy()
      reject(new Error(`round trip timeout on ${port}: got ${JSON.stringify(buf)}`))
    }, STEP_TIMEOUT)
    sock.on('error', err => {
      clearTimeout(timer)
      reject(err)
    })
    let wrote = false
    sock.on('data', chunk => {
      buf += chunk.toString()
      if (!wrote) {
        // 只在这里判 banner：once('data') 与 on('data') 会同时收到第一块，
        // 之前两个监听都往 buf 里追加，banner 被算了两遍（夹具 bug，不是产品 bug）
        if (!buf.startsWith(BANNER)) {
          clearTimeout(timer)
          sock.destroy()
          reject(new Error(`unexpected banner: ${JSON.stringify(buf.slice(0, 40))}`))
          return
        }
        wrote = true
        sock.write(payload)
        return
      }
      if (buf.length >= BANNER.length + payload.length) {
        clearTimeout(timer)
        sock.destroy()
        resolve(buf)
      }
    })
  })
}

/** 与单测同一口径的 ws 夹具：确认类提示一律点"信任" */
function makeWs () {
  return {
    sent: [],
    s (payload) {
      if (payload && payload.action) this.sent.push(payload)
    },
    once (handler) {
      queueMicrotask(() => handler({ results: ['trust'] }))
      return () => {}
    },
    close () {}
  }
}

describe('P2 批次5 · tunnel-runtime 真 ssh2 链路', () => {
  let localPort = 0
  let term = null
  const tunnels = []

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'electerm-qa-tunnel-'))
    echoServer = await startEchoTarget()
    echoPort = echoServer.address().port
    sshServer = await startTestSshServer({ port: SSH_PORT })
    localPort = await freePort()
  })

  after(async () => {
    try { term && term.kill() } catch (e) { /* 已关 */ }
    if (sshServer) await stopTestSshServer(sshServer)
    if (echoServer) await withTimeout(
      new Promise(resolve => echoServer.close(resolve)), 5000, 'close echo target'
    ).catch(() => {})
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  test('配置了本地转发：建连后自动监听，字节真的穿过 direct-tcpip 到达目标', async () => {
    term = await withTimeout(session({
      host: '127.0.0.1',
      port: SSH_PORT,
      username: TEST_USERNAME,
      password: TEST_PASSWORD,
      useSshAgent: false,
      // 必须为 true：session-ssh 的 init() 只在 enableSsh !== false 时才
      // 调 startTunnels()（源码 session-ssh.js:41-44）
      enableSsh: true,
      tabId: 'qa-tunnel',
      readyTimeout: 10000,
      sshTunnels: [{
        id: 'qa-t1',
        sshTunnel: 'forwardLocalToRemote',
        sshTunnelLocalPort: localPort,
        sshTunnelLocalHost: '127.0.0.1',
        sshTunnelRemotePort: echoPort,
        sshTunnelRemoteHost: '127.0.0.1'
      }]
    }, makeWs()), STEP_TIMEOUT, 'ssh session + startTunnels')
    assert.ok(term, 'session 应返回实例')

    assert.ok(await waitUp(localPort), `本地转发端口 ${localPort} 应在建连后开始监听`)

    const payload = 'ping-through-tunnel'
    const got = await roundTrip(localPort, payload)
    assert.equal(got, BANNER + payload,
      '经隧道回来的字节必须与回显目标一致（banner + 原样回显）')

    tunnels.push(...term.tunnelManager.list())
    assert.equal(tunnels.length, 1, '应有一条隧道记录')
    assert.equal(tunnels[0].status, 'running')
  })

  test('tunnelOp stop 释放监听，start 重新监听且仍能通（原型方法真被调用）', async () => {
    assert.ok(term && term.tunnelManager, '前置：会话仍在')

    await withTimeout(term.tunnelOp('stop', 'qa-t1'), STEP_TIMEOUT, 'tunnelOp stop')
    assert.ok(await waitGone(localPort), 'stop 之后本地监听必须释放')

    await withTimeout(term.tunnelOp('start', 'qa-t1'), STEP_TIMEOUT, 'tunnelOp start')
    assert.ok(await waitUp(localPort), 'start 之后本地监听必须重新出现')
    const got = await roundTrip(localPort, 'again')
    assert.equal(got, BANNER + 'again', '重新 start 后转发仍然可用')
  })

  test('kill() 走 closeTunnels：会话关闭后端口一定释放', async () => {
    assert.ok(await isListening(localPort), '前置：kill 之前监听应在')
    term.kill()
    const gone = await waitGone(localPort, 8000)
    assert.ok(gone, 'kill 之后本地监听必须释放（closeTunnels 在 kill 里被调用）')
    term = null
    // 交叉验证：ss 里该端口也必须消失（TCP connect 失败 + ss 为空，两条独立证据）
    const ss = execFileSync('ss', ['-ltn'], { encoding: 'utf8' })
    assert.ok(!new RegExp(':' + localPort + '\\b').test(ss),
      `ss -ltn 里不应该还有 ${localPort}：\n${ss}`)
    console.log(`[qa-tunnel] ss -ltn 中已无 ${localPort}`)
  })
})
