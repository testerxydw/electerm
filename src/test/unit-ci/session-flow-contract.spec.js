/**
 * session-server 零丢弃链路外提契约（P1-6）：session-server.js 与 session-flow.js 的解耦锁。
 *
 * 判据（docs/ fork-upstream-decouple roadmap · P1-6）：
 * - A 类：attachTerminal 的零丢弃闭包（无损归档 / credit 流控 / 发送队列 /
 *   背压水位 / 200ms 兜底 timer / 归档信息上报 / ack 处理 / 一次性收尾）外提
 *   到 session-flow.js 的 createSessionFlow({ ws, term, pid, log })；
 *   path / TerminalOutputArchive / ARCHIVE_SUBDIR / term-flow-protocol.json /
 *   term-flow-control 五个 require 与 WS_HIGH_WATER / WS_LOW_WATER 一并移入。
 * - B 类逐字留在宿主：tunnelOp 解构与路由、vnc 解构签名、spice start 注释与
 *   多通道 close 块（留宿主的理由：spice 是图形会话进程生命周期管理，与终端
 *   零丢弃输出链路无关，且它依赖宿主 cleanup 闭包——外提只会增加接线）、
 *   keepalive DSR 改写（#4628）、markConnected ×2。
 * - 接线语义锁死：flow.archive.write 必须在 onTermData 第一现场（任何
 *   early-return / 协议接管之前）——数据离开会话的第一字节就落盘。
 * - spice close 块取舍结论：留宿主（上面 B 类项已说明理由）。
 */

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const { maskLiterals, balancedBlockEnd } = require('../../build/decouple/code-scan.js')

const ROOT = path.join(__dirname, '../../..')
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8')

const SERVER = read('src/app/server/session-server.js')
const FLOW = read('src/app/server/session-flow.js')
const SNAPSHOT = JSON.parse(read('src/build/decouple/session-flow-snapshot.json'))

/**
 * 从源码提取 function createSessionFlow 的完整函数体源码。
 * @param {string} src
 * @returns {string}
 */
function extractFactoryFn (src) {
  const clean = maskLiterals(src)
  const at = clean.indexOf('function createSessionFlow (')
  assert.ok(at >= 0, '找不到 function createSessionFlow')
  const paramOpen = clean.indexOf('{', at)
  const paramClose = balancedBlockEnd(src, paramOpen)
  const bodyOpen = clean.indexOf('{', paramClose)
  const bodyClose = balancedBlockEnd(src, bodyOpen)
  assert.ok(bodyClose > bodyOpen, 'createSessionFlow 大括号不配对')
  return src.slice(at, bodyClose + 1)
}

/**
 * 归一化：掩掉注释/字符串字面量后去掉全部空白（逐字比对用，
 * 与快照侧同款处理）。
 * @param {string} src
 * @returns {string}
 */
function normalize (src) {
  return maskLiterals(src).replace(/\s+/g, '')
}

describe('P1-6 契约①：工厂与快照逐字等价（sha256 锁整文件）', () => {
  test('session-flow.js 整文件 sha256 与快照一致', () => {
    const crypto = require('node:crypto')
    const sha = crypto.createHash('sha256').update(FLOW).digest('hex')
    assert.equal(sha, SNAPSHOT.sourceSha256, 'session-flow.js 内容与快照漂移')
  })

  test('createSessionFlow 函数体与快照逐字等价（去注释/折叠空白）', () => {
    const current = normalize(extractFactoryFn(FLOW))
    const pinned = normalize(SNAPSHOT.createSessionFlowSource)
    assert.equal(current, pinned, 'createSessionFlow 源码与快照不一致（闭包被改动）')
  })

  test('工厂函数关键结构齐全（归档/流控/队列/水位/兜底/ack/收尾）', () => {
    const fn = SNAPSHOT.createSessionFlowSource
    for (const token of [
      'new TerminalOutputArchive',
      'createCreditState',
      'const outQueue',
      'const trySend',
      'const drainOutQueue',
      'const setPaused',
      'setInterval',
      'WS_HIGH_WATER',
      'WS_LOW_WATER',
      'onAck:',
      'dispose: () =>',
      'archive.close()',
      'flowProtocol.actions.archive'
    ]) {
      assert.ok(fn.includes(token), `工厂闭包缺 ${token}`)
    }
  })

  test('五个依赖 require 全在工厂，宿主不再 require', () => {
    for (const dep of SNAPSHOT.deps) {
      const esc = dep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      assert.match(FLOW, new RegExp(`require\\('${esc}'\\)`), `工厂缺 require ${dep}`)
      assert.doesNotMatch(SERVER, new RegExp(`require\\('${esc}'\\)`), `宿主还留着 require ${dep}`)
    }
  })

  test('水位常量表达式与快照一致，且只在工厂', () => {
    for (const [name, expr] of Object.entries(SNAPSHOT.waterMarks)) {
      const re = new RegExp(`const ${name} = ${expr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
      assert.match(FLOW, re, `工厂缺 ${name}`)
      assert.doesNotMatch(SERVER, new RegExp(`\\b${name}\\b`), `宿主还残留 ${name}`)
    }
  })
})

describe('P1-6 契约②：宿主接线完整且位置语义锁死', () => {
  test('createSessionFlow 恰创建一次，签名与设计一致', () => {
    const count = (SERVER.match(/createSessionFlow\(/g) || []).length
    assert.equal(count, 1, `宿主应只创建 1 次 flow，实际 ${count}`)
    assert.match(SERVER, /const flow = createSessionFlow\(\{ ws, term, pid, log \}\)/, '工厂签名/注入不一致')
    assert.match(SERVER, /require\('\.\/session-flow'\)/, '宿主没 require 工厂')
  })

  test('flow.archive.write 在 onTermData 第一现场（任何 early-return 之前）', () => {
    const anchor = SERVER.indexOf('const onTermData = function (data) {')
    assert.ok(anchor >= 0, '找不到 onTermData')
    const zmodemAt = SERVER.indexOf('zmodemManager.isActive(pid)', anchor)
    assert.ok(zmodemAt > anchor, '找不到 zmodem 接管点')
    const seg = SERVER.slice(anchor, zmodemAt)
    assert.match(seg, /flow\.archive\.write\(data\)/, 'onTermData 没有 flow.archive.write')
    // write 之前只允许注释与函数开括号（数据不许在归档前流进任何分支）
    const beforeWrite = seg.split('flow.archive.write')[0]
    const codeOnly = maskLiterals(beforeWrite).replace(/\s+/g, '')
    assert.equal(codeOnly, 'constonTermData=function(data){', 'archive.write 前出现了别的代码（位置语义被破坏）')
  })

  test('两处发送改写为 flow.trySend（合批 flush 与大 chunk 直发）', () => {
    assert.match(SERVER, /flow\.trySend\(combinedData\)/, '合批 flush 没走 trySend')
    assert.match(SERVER, /flow\.trySend\(chunk\)/, '大 chunk 直发没走 trySend')
    assert.equal((SERVER.match(/flow\.trySend\(/g) || []).length, 2, 'trySend 接线应恰两处')
    // 两个输出点位内不许有绕过链路的裸 ws.send（onUiData / ws.s 的上游行为不在两处之内）
    for (const [name, marker] of [
      ['flushBufferedData', 'const flushBufferedData = () =>'],
      ['大 chunk 直发', 'if (chunk.length > 16384) {']
    ]) {
      const open = SERVER.indexOf('{', SERVER.indexOf(marker))
      const close = balancedBlockEnd(SERVER, open)
      assert.ok(close > open, `找不到 ${name} 块`)
      const seg = SERVER.slice(open, close + 1)
      assert.doesNotMatch(seg, /(?<!\.)\bws\.send\(/, `${name} 里出现绕过 flow 的 ws.send`)
    }
  })

  test('ack 接线：动作名走 flow.actions，处理走 flow.onAck', () => {
    assert.match(SERVER, /parsed\.action === flow\.actions\.ack/, 'ack 匹配没走 flow.actions')
    assert.match(SERVER, /flow\.onAck\(parsed\.n\)/, 'ack 处理没走 flow.onAck')
    assert.doesNotMatch(SERVER, /applyAck|drainOutQueue/, '宿主不该残留流控原语（应在工厂内）')
  })

  test('收尾接线：flow.dispose() 一行 + 统计日志字段齐全', () => {
    assert.match(SERVER, /const archived = flow\.dispose\(\)/, '收尾没走 flow.dispose')
    const logLine = (SERVER.match(/log\.debug\(`lossless output archived[^\n]*/) || [''])[0]
    for (const field of ['lostBytes', 'parts', 'sha256', 'error']) {
      assert.ok(logLine.includes(field), `收尾统计日志缺字段 ${field}`)
    }
    assert.doesNotMatch(SERVER, /clearInterval\(flowTimer\)|outQueue\.length = 0|resumeOutput/, '收尾原语不该留在宿主（应在 dispose 内）')
  })
})

describe('P1-6 契约③：B 类逐字留在宿主', () => {
  test('keepalive DSR 改写（#4628）逐字保留', () => {
    assert.match(SERVER, /ws\.s\(\{ action: 'keepalive-probe', pid \}\)/, 'keepalive-probe 不在')
    assert.match(SERVER, /#4628: this used to write/, 'DSR 决策注释头不在')
    assert.doesNotMatch(SERVER, /const wake =|term\.writeRaw\(/, '旧版往 PTY 写字节的实现不许回潮（注释提及历史不受限）')
    assert.doesNotMatch(FLOW, /keepalive/, 'keepalive 是宿主消息分发职责，不该进工厂')
  })

  test('tunnelOp 解构追加与路由逐字保留', () => {
    assert.match(SERVER, /^\s*tunnelOp,/m, '解构追加行不在')
    assert.match(SERVER, /action === 'tunnel-op'/, '路由分支不在')
    assert.match(SERVER, /promise = tunnelOp\(body\)/, '路由接线不在')
  })

  test('vnc 解构签名与 spice 多通道 close 块逐字保留（spice close 留宿主的取舍见文件头）', () => {
    assert.match(SERVER, /route\('vnc', function \(ws, pid, \{ width, height \}\) \{/, 'vnc 签名不在')
    assert.match(SERVER, /term\.wsMap && term\.wsMap\.size === 0/, 'spice 多通道判断不在')
    assert.match(SERVER, /session-spice 的 onCleanup 先把 wsMap 删空/, 'spice 决策注释不在')
    // spice close 块不该进工厂（进程生命周期管理 ≠ 终端输出链路）
    assert.doesNotMatch(FLOW, /wsMap/, 'spice 生命周期逻辑渗进工厂了')
  })

  test('markConnected 两条路由逐字保留（120s 兜底防误杀）', () => {
    const sftpSeg = SERVER.slice(SERVER.indexOf("route('sftp'"), SERVER.indexOf("route('transfer'"))
    const transferSeg = SERVER.slice(SERVER.indexOf("route('transfer'"), SERVER.indexOf("route('transfer'") + 400)
    assert.match(sftpSeg, /markConnected\(\)/, 'sftp 路由缺 markConnected')
    assert.match(transferSeg, /markConnected\(\)/, 'transfer 路由缺 markConnected')
  })
})

describe('P1-6 契约④：工厂依赖纪律', () => {
  test('工厂禁 require electron / glob-state / db / ipc（文档注释里的约束词不算）', () => {
    const forbidden = [
      /require\(\s*['"]electron[^'"]*['"]\s*\)/,
      /require\(\s*['"][^'"]*glob-state[^'"]*['"]\s*\)/,
      /require\(\s*['"][^'"]*\/db\/[^'"]*['"]\s*\)/,
      /require\(\s*['"][^'"]*\/ipc(\.js)?['"]\s*\)/
    ]
    for (const re of forbidden) {
      assert.doesNotMatch(FLOW, re, `工厂出现了被禁止的 require：${re}`)
    }
  })

  test('归档决策注释随闭包迁移（丢注释 = 下一个人读不懂第一现场为什么在这）', () => {
    for (const marker of [
      '无损归档：数据离开会话的第一现场就逐字节落盘',
      'ws 发送端背压水位',
      'ACK 丢失 / 渲染层卡住时的兜底',
      '把归档文件位置告知渲染层'
    ]) {
      assert.ok(FLOW.includes(marker), `工厂缺注释标记：${marker}`)
    }
    assert.ok(!SERVER.includes('无损归档：数据离开会话的第一现场'), '第一现场注释还留在宿主（应随闭包迁移）')
  })
})
