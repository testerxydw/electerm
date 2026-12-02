// P2 批次5：session-ssh.js 的隧道运行时方法下沉契约（tunnel-runtime.js）。
//
// 这个文件是"下沉"不是 fork：session-ssh.js 的 require 路径与实例形态不变，10 个
// 单测文件直接 require 它。所以本 spec 只钉三件事：
// 1) 接线：宿主 require 安装器并在 class 定义之后立刻调用（批次 2/3 的真实破损就是
//    "方法搬走了、安装器没人调用"，运行时方法为 undefined 而 spec 全绿）；
// 2) 唯一性 + 分类：9 个 A 类方法只允许在 -runtime 里有一份定义；B 类（startTunnels /
//    manageTunnel / kill 里的调用）必须逐字留宿主；
// 3) 行为：直接 require -runtime（它只依赖 `this` 与 app/common/log），用假 this 跑
//    真函数，锁端口选择、面板 id 桥接、stopped 行补齐、启停的拒绝分支与关闭时的
//    错误吞掉。
//
// 注意：这里不 require session-ssh.js 本体——它拉 terminal-base/iconv 一条链，
// 行为已由 session-ssh-tunnel-op.spec.js 用真实例覆盖，重复拉只会变慢。
const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8')

const HOST = read('src/app/server/session-ssh.js')
const RUNTIME = read('src/app/server/session-ssh/tunnel-runtime.js')
const UNIT = HOST + '\n' + RUNTIME

// -runtime 只 require 了 app/common/log，而 log 经 runtime-constants 读
// `../package.json`（打包时由 webpack 提供，node 下不存在）——所以在这里替掉它。
// 顺带记录 error 调用，用来断言 closeTunnels 确实把失败吞进日志而不是抛出去。
const logCalls = []
const Module = require('node:module')
const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === '../common/log' || request.endsWith('/common/log') || request.endsWith('common/log.js')) {
    const record = level => (...args) => logCalls.push({ level, args })
    return { error: record('error'), warn: record('warn'), info: record('info'), debug: record('debug'), log: record('log') }
  }
  return originalLoad.call(this, request, parent, isMain)
}
const { extendTunnelRuntimeApis } = require('../../../src/app/server/session-ssh/tunnel-runtime')
Module._load = originalLoad

const EXTRACTED = [
  'tunnelListenPort',
  'getTunnelSpec',
  'tunnelRow',
  'syncTunnelResults',
  'pushTunnelResults',
  'tunnelOp',
  'stopTunnel',
  'startTunnel',
  'closeTunnels'
]

/**
 * 造一个挂好隧道方法的一次性实例（不需要真终端）。
 * @param {object} fields 实例字段
 * @returns {object} 带原型方法的假 this
 */
function makeTerm (fields) {
  class FakeTerminal {}
  extendTunnelRuntimeApis(FakeTerminal)
  return Object.assign(Object.create(FakeTerminal.prototype), fields)
}

describe('P2 批次5 下沉：session-ssh.js → session-ssh/tunnel-runtime.js', () => {
  test('宿主 require 安装器，并在 class 定义之后、commonExtends 之前调用', () => {
    assert.match(
      HOST,
      /const \{ extendTunnelRuntimeApis \} = require\('\.\/session-ssh\/tunnel-runtime'\)/,
      '宿主没 require 安装器'
    )
    assert.match(
      HOST,
      /extendTunnelRuntimeApis\(TerminalSsh\)\n\ncommonExtends\(TerminalSsh\)/,
      '安装器必须在 class 之后立刻调用（晚于 exports.session 的实例化就晚了）'
    )
    const at = HOST.indexOf('extendTunnelRuntimeApis(TerminalSsh)')
    const classEnd = HOST.indexOf('\n}\n\n', HOST.indexOf('class TerminalSsh'))
    assert.ok(classEnd > 0 && at > classEnd, '调用点应在 class 右括号之后')
    assert.ok(at < HOST.indexOf('exports.session = '), '必须早于 exports.session 的实例化')
  })

  test('9 个 A 类方法在逻辑单元里只有一份定义，且全部在 -runtime', () => {
    EXTRACTED.forEach(name => {
      const inRuntime = RUNTIME.split(`TerminalSsh.prototype.${name} =`).length - 1
      assert.equal(inRuntime, 1, `${name} 在 -runtime 里的定义数应为 1，实际 ${inRuntime}`)
      const total = UNIT.split(`TerminalSsh.prototype.${name} =`).length - 1
      assert.equal(total, 1, `${name} 在宿主 + -runtime 里共 ${total} 份定义`)
      assert.ok(
        !new RegExp(`^ {2}${name} \\(`, 'm').test(HOST),
        `${name} 在宿主里还有同类方法定义（下沉只做了一半）`
      )
    })
  })

  test('B 类逐字留宿主：startTunnels / manageTunnel 在宿主，kill 里仍调用 closeTunnels', () => {
    assert.match(HOST, /^ {2}async startTunnels \(\) \{/m, 'startTunnels 应在宿主（B 类改写）')
    assert.match(HOST, /^ {2}async manageTunnel \(\{ command, tunnelId, tunnel \}\)/m,
      'manageTunnel 应在宿主（B 类改写）')
    assert.match(HOST, /this\.closeTunnels\(\)/, 'kill() 里的隧道释放调用丢了')
    assert.match(HOST, /this\.tunnelListenPort\(sshTunnel\)/, 'startTunnels 仍在调下沉后的方法')
    assert.match(HOST, /this\.syncTunnelResults\(/, 'B 类调用点应继续用下沉后的方法')
    // 下沉的方法只碰 this 与本文件的 log：不许 require 回宿主（防环）
    assert.ok(!/require\('\.\.\/session-ssh'\)/.test(RUNTIME), 'tunnel-runtime 反依赖了宿主')
  })
})

describe('P2 批次5 下沉后的行为（真函数 + 假 this）', () => {
  test('tunnelListenPort：remoteDynamicForward 看远端端口，其余看本地端口', () => {
    const term = makeTerm({})
    assert.equal(
      term.tunnelListenPort({ sshTunnel: 'remoteDynamicForward', sshTunnelRemotePort: 9000, sshTunnelLocalPort: 1 }),
      9000
    )
    assert.equal(
      term.tunnelListenPort({ sshTunnel: 'localForward', sshTunnelRemotePort: 9000, sshTunnelLocalPort: 8080 }),
      8080
    )
    assert.equal(term.tunnelListenPort({ sshTunnel: 'remoteForward', sshTunnelLocalPort: 2222 }), 2222)
  })

  test('getTunnelSpec：先按配置里的 id / tunnel-序号，再退回结果行的快照', () => {
    const term = makeTerm({
      initOptions: { sshTunnels: [{ sshTunnel: 'localForward', sshTunnelLocalPort: 1 }, { id: 'named', sshTunnel: 'localForward' }] },
      tunnelResults: [{ id: 'ghost', sshTunnel: { sshTunnel: 'remoteForward' } }]
    })
    assert.equal(term.getTunnelSpec('tunnel-0').sshTunnelLocalPort, 1, '没 id 的配置应能按 tunnel-序号取到')
    assert.equal(term.getTunnelSpec('named').id, 'named')
    assert.equal(term.getTunnelSpec('ghost').sshTunnel, 'remoteForward', '配置里没有时应退回结果行')
    assert.equal(term.getTunnelSpec('nope'), undefined)
  })

  test('tunnelRow：manager id 换回面板 id，配置字段打底、manager 字段覆盖', () => {
    const term = makeTerm({
      initOptions: {
        sshTunnels: [{ id: 'panel-1', sshTunnel: 'localForward', sshTunnelLocalPort: 8080, label: 'kept' }]
      },
      tunnelIds: new Map([['panel-1', 'm-1']]),
      tunnelResults: []
    })
    const row = term.tunnelRow({
      id: 'm-1',
      status: 'running',
      sshTunnel: { sshTunnel: 'localForward', sshTunnelLocalPort: 9090 }
    })
    assert.equal(row.id, 'panel-1', '面板收到的应是配置 id，不是 manager 生成的 id')
    assert.equal(row.sshTunnel.sshTunnelLocalPort, 9090, 'manager 的实际端口应覆盖配置')
    assert.equal(row.sshTunnel.label, 'kept', '配置里 manager 不认识的字段要保留')
    assert.equal(row.stopped, undefined, 'running 行不该带 stopped')

    const stopped = term.tunnelRow({ id: 'm-1', status: 'error', sshTunnel: { sshTunnel: 'localForward' } })
    assert.equal(stopped.stopped, true, '非 running 行必须补 stopped（老面板读这个字段）')
  })

  test('syncTunnelResults：无 ws 时写 sshTunnelResults，配置里没起来的补 stopped 行', () => {
    const term = makeTerm({
      tunnelManager: {
        list: () => [{ id: 'm-1', status: 'running', sshTunnel: { sshTunnel: 'localForward' } }]
      },
      tunnelIds: new Map([['panel-1', 'm-1'], ['panel-2', 'm-2']]),
      tunnelResults: [],
      initOptions: {
        sshTunnels: [
          { id: 'panel-1', sshTunnel: 'localForward' },
          { id: 'panel-2', sshTunnel: 'localForward' }
        ]
      },
      ws: null
    })
    const rows = term.syncTunnelResults()
    assert.deepEqual(rows.map(row => row.id), ['panel-1', 'panel-2'], '运行行在前，补的 stopped 行在后')
    assert.equal(rows[0].status, 'running')
    assert.equal(rows[1].status, 'stopped')
    assert.equal(rows[1].stopped, true)
    assert.equal(term.sshTunnelResults, rows, '没有 ws 时必须落到实例字段（测试/无窗口场景）')
  })

  test('syncTunnelResults：有 ws 时按 push 决定是否广播（manageTunnel 传 false 不推）', () => {
    const sent = []
    const term = makeTerm({
      tunnelManager: { list: () => [] },
      tunnelIds: new Map(),
      tunnelResults: [],
      initOptions: { srcTabId: 'tab-1', sshTunnels: [] },
      ws: { s: payload => sent.push(payload) }
    })
    term.syncTunnelResults(false)
    assert.deepEqual(sent, [], 'push=false 不该广播')
    term.syncTunnelResults()
    assert.equal(sent.length, 1)
    assert.equal(sent[0].action, 'ssh-tunnel-result')
    assert.equal(sent[0].tabId, 'tab-1')
    assert.deepEqual(sent[0].update.sshTunnelResults, [])
  })

  test('tunnelOp / stopTunnel / startTunnel 的拒绝分支', async () => {
    const term = makeTerm({
      tunnelManager: {
        list: () => [{ id: 'm-1', status: 'stopped', sshTunnel: { sshTunnel: 'localForward' } }],
        change: async () => { throw new Error('change should not be called') }
      },
      tunnelIds: new Map([['panel-1', 'm-1']]),
      tunnelResults: [],
      initOptions: { sshTunnels: [{ id: 'panel-1', sshTunnel: 'localForward' }] },
      ws: null
    })
    await assert.rejects(term.tunnelOp('restart', 'panel-1'), /unknown tunnel op/)
    await assert.rejects(term.tunnelOp('stop', 'panel-1'), /not running/,
      '没在 running 的隧道不该走 change(stop)')
    await assert.rejects(term.tunnelOp('start', 'ghost'), /not configured/)
    const noPort = makeTerm({
      tunnelManager: { list: () => [], change: async () => {} },
      tunnelIds: new Map(),
      tunnelResults: [],
      initOptions: { sshTunnels: [{ id: 'no-port', sshTunnel: 'localForward' }] },
      ws: null
    })
    await assert.rejects(noPort.tunnelOp('start', 'no-port'), /no listen port/,
      '没有监听端口的配置不该被启动（会绑 0 号口或直接抛底层错）')
  })

  test('startTunnel：已在 running 的隧道不重复 change(start)，避免二次绑端口', async () => {
    const changes = []
    const term = makeTerm({
      conn: { end: () => {} },
      tunnelManager: {
        list: () => [{ id: 'm-1', status: 'running', sshTunnel: { sshTunnel: 'localForward' } }],
        change: async (...args) => changes.push(args)
      },
      tunnelIds: new Map([['panel-1', 'm-1']]),
      tunnelResults: [],
      initOptions: { sshTunnels: [{ id: 'panel-1', sshTunnel: 'localForward', sshTunnelLocalPort: 8080 }] },
      ws: null
    })
    const rows = await term.tunnelOp('start', 'panel-1')
    assert.deepEqual(changes, [], '已在运行时不该再发 change(start)')
    assert.equal(rows[0].id, 'panel-1')
  })

  test('closeTunnels：逐条 remove，且单条失败不阻断其余、不产生未处理拒绝', async () => {
    const removed = []
    const term = makeTerm({
      tunnelManager: {
        list: () => [{ id: 'a' }, { id: 'b' }],
        remove: id => {
          removed.push(id)
          return id === 'a' ? Promise.reject(new Error('remote cancel timed out')) : Promise.resolve()
        }
      }
    })
    term.closeTunnels()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(removed, ['a', 'b'], '第一条失败后第二条仍要被释放')
    assert.ok(
      logCalls.some(call => call.level === 'error'),
      '失败应记进日志（吞掉的是异常，不是证据）'
    )
  })

  test('没有 tunnelManager 时 closeTunnels 直接返回（未开隧道的会话）', () => {
    const term = makeTerm({})
    assert.doesNotThrow(() => term.closeTunnels())
  })
})
