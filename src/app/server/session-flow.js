/**
 * session-server 的零丢弃输出链路（A 类，P1-6）。
 *
 * 从 session-server.js 的 attachTerminal 外提出来，判据：整条链路（无损归档、
 * credit 流控、发送队列、背压水位、兜底 timer、归档信息上报、ack 处理、
 * 一次性收尾）在上游基线（6f0ec43c）里全部不存在，且只被终端会话的
 * attachTerminal 消费 —— 外提后宿主只剩一行创建 + 逐点位接线。
 *
 * 依赖收敛：`path` / `TerminalOutputArchive` / `ARCHIVE_SUBDIR` /
 * `term-flow-protocol.json` / `term-flow-control` 五个 require 全部搬进本文件，
 * 宿主不再 require（本文件禁 require electron / glob-state / db / ipc ——
 * 它是纯会话内逻辑，任何全局态依赖都会让它在 worker 里变成第二个真相）。
 * `log` 走参数注入（与 ipc-local-ops 的依赖注入同一纪律：跟随调用方传入，
 * 不自己引第二份单例）。
 *
 * 位置语义（宿主契约 spec 锁死）：
 * - `archive.write(data)` 必须在 onTermData 的第一现场（任何 early-return /
 *   协议接管之前）—— 数据离开会话的第一字节就落盘，这是「零丢弃」的根基；
 * - `dispose()` 只能在连接收尾时调用一次，返回归档统计对象供宿主打日志。
 */

const path = require('path')
const { TerminalOutputArchive } = require('./terminal-output-archive')
const { ARCHIVE_SUBDIR } = require('../lib/lossless-archive')
const flowProtocol = require('../common/term-flow-protocol.json')
const flowControl = require('../common/term-flow-control')

// ws 发送端背压水位：Node 侧 ws 发送队列堆积时暂存字节（不进 credit 记账），
// 等队列回落再发；与 credit 窗口（渲染层消费背压）互为两层，不能互替。
const WS_HIGH_WATER = 16 * 1024 * 1024
const WS_LOW_WATER = 4 * 1024 * 1024

/**
 * 为一条终端会话创建零丢弃输出链路。
 * @param {object} opts
 * @param {object} opts.ws 终端 WebSocket（发送 / readyState / bufferedAmount）
 * @param {object} opts.term 终端实例（pauseOutput / resumeOutput / initOptions）
 * @param {string} opts.pid 终端 id
 * @param {object} opts.log 日志单例（由宿主注入）
 * @returns {{trySend: Function, drainOutQueue: Function, setPaused: Function,
 *   onAck: Function, archive: object, dispose: Function, actions: object}}
 */
function createSessionFlow ({ ws, term, pid, log }) {
  // 无损归档：数据离开会话的第一现场就逐字节落盘，任何后续分支
  // （10ms 合批、协议接管、credit 暂停发货、连接关闭）都不可能再丢字节。
  const sessionLogDir = term.initOptions && term.initOptions.sessionLogPath
  const archive = new TerminalOutputArchive({
    pid,
    // 与 .log 同源的 `标题_主机_tabId`：文件名里带标签，才能在归档目录里
    // 一眼认出是哪个终端产出的；缺失时退回 pid（tabId）。
    label: term.initOptions && term.initOptions.logName,
    dir: sessionLogDir ? path.join(sessionLogDir, ARCHIVE_SUBDIR) : undefined,
    onError: (msg) => {
      // 归档降级立刻通知渲染层，避免"看起来成功实则有空洞"。
      try {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ action: 'output-archive-error', message: msg }))
        }
      } catch (_) {}
    }
  })
  const canPause = () => typeof term.outputSources === 'function' && term.outputSources().length > 0
  let credit = flowControl.createCreditState()
  const outQueue = []

  const setPaused = (paused) => {
    if (credit.paused === paused || !canPause()) {
      return
    }
    credit = flowControl.markPause(credit, paused)
    if (paused) {
      term.pauseOutput()
    } else {
      term.resumeOutput()
    }
  }

  const trySend = (buf) => {
    if (credit.paused) {
      // 只暂存，绝不丢；resume 后按序发出。
      outQueue.push(buf)
      return
    }
    // Node 侧 ws 发送队列堆积：字节留在 outQueue，等 drain（不进 credit 记账）。
    if (ws.readyState === 1 && ws.bufferedAmount != null && ws.bufferedAmount > WS_HIGH_WATER) {
      outQueue.push(buf)
      return
    }
    if (ws.readyState !== 1) {
      // 连接已断：字节已在无损归档，不重发也不丢；重连按归档回放。
      return
    }
    try {
      ws.send(buf)
      credit = flowControl.applySend(credit, buf.length)
      if (flowControl.shouldPause(credit)) {
        setPaused(true)
      }
    } catch (e) {
      // 发送失败（背压 / 异常）：回 outQueue 暂存，绝不放弃，连接恢复后重发。
      outQueue.push(buf)
      log.warn('ws.send failed, output kept queued:', e.message)
    }
  }

  const drainOutQueue = () => {
    while (outQueue.length && !credit.paused) {
      trySend(outQueue.shift())
    }
  }

  // ACK 丢失 / 渲染层卡住时的兜底：shouldPause 自带超时，宁可让队列
  // 暂时超过窗口也不能让会话看起来死机；归档仍逐字节收。
  // 同时把因 ws 发送队列堆积而暂存的字节，在水位回落时周期性发出。
  const flowTimer = setInterval(() => {
    if (credit.paused) {
      if (!flowControl.shouldPause(credit)) {
        setPaused(false)
        drainOutQueue()
      }
      return
    }
    if (outQueue.length && ws.readyState === 1 &&
        (ws.bufferedAmount == null || ws.bufferedAmount <= WS_LOW_WATER)) {
      drainOutQueue()
    }
  }, 200)

  // 把归档文件位置告知渲染层，供「完整输出」入口与逐字节对账使用。
  try {
    const info = archive.stats()
    ws.send(JSON.stringify({
      action: flowProtocol.actions.archive,
      path: info.parts[0] || info.dir,
      dir: info.dir,
      parts: info.parts
    }))
  } catch (e) {
    log.error('ws archive info failed', e)
  }

  return {
    archive,
    // 渲染层 ack 动作名透出，宿主消息分发处用它匹配，不写死字符串
    actions: flowProtocol.actions,
    trySend,
    drainOutQueue,
    setPaused,
    // 渲染层 ack：推进窗口，窗口回落后恢复发货并清队列
    onAck: (n) => {
      credit = flowControl.applyAck(credit, n)
      if (credit.paused && !flowControl.shouldPause(credit)) {
        setPaused(false)
        drainOutQueue()
      }
    },
    /**
     * 连接收尾的一次性清理：清发送队列、停兜底 timer、必要时恢复 pty 输出、
     * 关闭归档。outQueue 里未发出的字节不是「丢弃」：onTermData 一进来就已
     * 写进无损归档，这里清队列只回收内存。
     * @returns {object} archive.close() 的统计对象（bytes/producedBytes/
     *   lostBytes/parts/sha256/error），宿主据此打收尾日志
     */
    dispose: () => {
      outQueue.length = 0
      clearInterval(flowTimer)
      if (credit.paused && canPause()) {
        term.resumeOutput()
      }
      return archive.close()
    }
  }
}

module.exports = {
  createSessionFlow,
  WS_HIGH_WATER,
  WS_LOW_WATER
}
