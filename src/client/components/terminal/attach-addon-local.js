import { loadAttachAddon } from './xterm-loader.js'
import { handleSessionControlMessage } from '../../common/session-bar-data.js'
import SessionTrafficTracker from '../../common/session-traffic.js'
import SessionRecorder, { stripShellIntegration } from '../../common/session-recorder.js'
import { FLOW_ACTIONS, bytesOf } from '../../common/term-flow.js'
import {
  registerBroadcastAddon,
  unregisterBroadcastAddon,
  mirrorInput
} from '../../common/term-broadcast.js'

// 零丢弃写入通道（2026-11-12 重新设计）：
// 旧实现在 normal screen 洪流时按 2MB 上限丢最旧数据，alternate screen 只
// 用「直写」打补丁绕过；抑制窗口、200K 缓冲上限、zmodem 早退又各自吞数据。
// 现在只有一条 FIFO：ws 帧解码后入队，一次只把一个批次交给 xterm，
// term.write 的回调（xterm 已解析完该批）回 ACK 驱动下一批并给服务端回补
// credit。没有截断、没有「丢最旧」、没有 truncated 标记，也不再有
// alternate screen 特判 —— 不丢帧，TUI 增量重绘自然不会错乱。
const ESC = String.fromCharCode(27)

// #4628 保活探针。保活过去让服务端往 PTY 写 '\n\r\x1b[K' 去唤醒 bash
// （防 TMOUT 登出），那等于替用户按键：回车会提交半截命令、自动应答
// read/确认提示，ESC[K 在没有 readline 的 sh/dash 里留在行缓冲，用户下次
// 回车才带出隐形字节。现在改成一次 DSR 往返：服务端只把"该探了"这个信号
// 发回渲染层，查询由渲染层自己写进 xterm 的显示流（一个字节都不进 PTY），
// xterm 的应答必须在这里吞掉 —— 它是终端生成的，不是用户敲的，回给服务端
// 就会被写进 PTY。
const DSR_PROBE = ESC + '[5n'
const DSR_REPLY = ESC + '[0n'
// 查询发下去后等应答的窗口；超时只丢掉这次探针，不重试。
const DSR_REPLY_TIMEOUT = 1000
// 上游 0d242f89a 帧机制：抑制窗口内对 OSC 633 的跨 chunk 重组装与确认判据
const OSC633_PREFIX = ESC + ']633;'
const MAX_OSC633_CARRY = 8192
const MAX_SUPPRESSED_CHARS = 200000

// 旧通道的纯函数（ansiSequenceEnd / stripLeadingCursorOps /
// truncateTerminalOutput / startAfterPartialAnsi / findAltBufferSwitch）全部随
// 「丢帧」一起移除：它们存在的唯一理由是「丢了数据之后尽量少错乱」。零丢弃后
// FIFO 天然保序，xterm 自己的 parser 会跨 term.write 调用保持转义序列状态，
// 不需要再手工拼接被 chunk 边界截断的尾巴。

/**
 * 注入窗口回放过滤：只剥掉注入命令自身的回显行，其余字节原样保留。
 * chunks 是抑制窗口内按序缓冲的 {str, bytes}。
 *
 * 定位用「注入行专属双标记」而不是 needle 原文：readline 会再次回显整行，
 * pty 原始回显与编辑器回显可能分属两个 chunk；远端/旧版注入脚本回显形式
 * 与本地原文不一致时（例如脚本版本不同、shell 对引号做了转义）needle 精确
 * 匹配会落空，注入行就会漏到屏幕。双标记（同一行同时含 `eval 'if [[` 与
 * `ELECTERM_SHELL_INTEGRATION`）是注入命令唯一稳定签名，真实用户命令同时
 * 含这两串的概率可以忽略（含指纹串的命令也会被 shell 端 __e_pre 排除）。
 *
 * 当 needle 精确命中时仍优先按 needle 剥（行为与旧版一致，覆盖人为构造的
 * 非注入 echo）；双标记用于 needle 落空的兜底。
 * bytes 全额保留：流控按原 ws 帧 ACK，剥离只影响写屏内容；归档/录制
 * 已在缓冲时收下全量字节，不受影响。
 */
const INJECT_MARK_A = "eval 'if [["
const INJECT_MARK_B = 'ELECTERM_SHELL_INTEGRATION'

// 从 bufferedStr 的 mark 位置向前找行首（\n 之后，或 0）、向后找行尾
// （\n，退化 \r；都没有则到缓冲尾），返回 [行首, 行尾) 剥除区间。
// 行尾的 \r\n 保留在剥除区间之外：注入行被剥掉后，这对换行把注入后画的
// 新 prompt 送到下一行，否则新 prompt 拼在登录 prompt 后面，屏幕上出现
// 两个 prompt（回显行自身是「空行」是可接受的视觉结果）。
function lineRangeAt (str, mark, endOffset) {
  let lineStart = mark
  const nlBefore = str.lastIndexOf('\n', mark - 1)
  if (nlBefore !== -1) {
    lineStart = nlBefore + 1
  }
  const lineEnd = str.indexOf('\n', endOffset)
  let end
  if (lineEnd === -1) {
    const cr = str.indexOf('\r', endOffset)
    end = cr === -1 ? str.length : cr + 1
  } else {
    end = lineEnd > 0 && str[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd
  }
  return [lineStart, end]
}

function stripRanges (chunks, ranges) {
  const total = chunks.map(c => c.str).join('')
  const keeps = []
  let cursor = 0
  for (const [a, b] of ranges) {
    if (a > cursor) {
      keeps.push([cursor, a])
    }
    cursor = Math.max(cursor, b)
  }
  if (cursor < total.length) {
    keeps.push([cursor, total.length])
  }
  const out = []
  let off = 0
  for (const chunk of chunks) {
    const start = off
    off += chunk.str.length
    let visible = ''
    for (const [a, b] of keeps) {
      const s = Math.max(a, start)
      const e = Math.min(b, start + chunk.str.length)
      if (e > s) {
        visible += chunk.str.slice(s - start, e - start)
      }
    }
    out.push({ str: visible, bytes: chunk.bytes })
  }
  return out
}

export function filterSuppressedEcho (chunks, needle) {
  if (!Array.isArray(chunks) || !chunks.length) {
    return chunks
  }
  const total = chunks.map(c => c.str).join('')
  const ranges = []
  if (needle) {
    const idx = total.indexOf(needle)
    if (idx !== -1) {
      // 回显行尾：优先 \n（typed \r 在 pty 里回显为换行），退化 \r，
      // 缓冲里两者都没有时剥到缓冲尾（行尾必然先于首个 OSC 633 到达，
      // 走到这一支说明窗口恰在回显行中途关闭，多剥的只有行尾碎片）
      ranges.push(lineRangeAt(total, idx, idx + needle.length))
    }
  }
  // readline 会把注入行回显两次（pty 原始回显 + 编辑器回显），且 pty 原始
  // 回显行尾是 \n 而 typed 是 \r——needle 精确命中只覆盖一处。第二处回显若与
  // typed 原文逐字节一致会被上面剥掉；不一致（远端/旧版脚本、引号转义差异）
  // 时靠双标记兜底再剥。双标记（同一行同时含 `eval 'if [[` 与
  // `ELECTERM_SHELL_INTEGRATION`）是注入命令唯一稳定签名，真实用户命令同时
  // 含这两串的概率可以忽略。
  const scanFrom = ranges.length
    ? ranges[ranges.length - 1][1]
    : 0
  const mark = total.indexOf(INJECT_MARK_A, scanFrom)
  if (mark !== -1 && total.indexOf(INJECT_MARK_B, mark) !== -1) {
    ranges.push(lineRangeAt(total, mark, mark + INJECT_MARK_A.length))
  }
  if (!ranges.length) {
    return chunks
  }
  return stripRanges(chunks, ranges)
}

export default class AttachAddonCustom {
  constructor (term, socket, isWindowsShell, infoTabId = '') {
    this.term = term
    this.socket = socket
    this.isWindowsShell = isWindowsShell
    // session socket 上报的控制消息 (ssh-handshake-info 等) 归属的 tab
    this.infoTabId = infoTabId
    // 顶栏 ↑↓ 速率计数 (common/session-traffic.js), 全类型 session 一处生效
    this.trafficTracker = infoTabId
      ? new SessionTrafficTracker({ tabId: infoTabId })
      : null
    // 会话录制 (common/session-recorder.js), 状态源 store.recState, dispose 时收尾落盘
    this.recorder = infoTabId ? new SessionRecorder(infoTabId) : null
    this.outputSuppressed = false
    this._replaying = false
    this.suppressedData = []
    this.suppressedChars = 0
    this.suppressTimeout = null
    this.onSuppressionEndCallback = null
    // 注入命令原文（去尾 \r），抑制窗口回放时剥它自己的回显
    this._injectionEcho = null
    // OSC 633 跨 chunk 组装缓冲（新窗口不得继承上一窗口的残帧）
    this._osc633Carry = ''
    this.hasReceivedInitialData = false
    this.onInitialDataCallback = null
    this._bidirectional = true
    this._disposables = []
    this._socket = socket
    // 同步设置 binaryType：@xterm/addon-attach 的构造函数也会设，但它要等
    // loadAttachAddon 动态 import 完成（activate 里的 await）才开始。趁早设好，
    // 避免连接建立到 addon 就绪之间到达的二进制帧（登录 banner）被当成 Blob 丢弃。
    if (socket && typeof socket.binaryType !== 'undefined') {
      try { socket.binaryType = 'arraybuffer' } catch (_) {}
    }
    this.decoder = new TextDecoder('utf-8')
    this._lastDataTime = Date.now()
    this._lastInputTime = Date.now()
    // Set for the lifetime of the connection; every async helper below
    // bails out on it so a disposed addon can never leave a pending promise
    // (and the startup queue waiting on it) hanging.
    this.disposed = false
    this._keepaliveTimer = null
    this._keepaliveInterval = 3000
    // Set while a DSR keepalive probe awaits its answer (see _startDsrProbe).
    this._dsrReplyExpected = false
    this._dsrReplyTimer = null
    // Characters typed on the current command line and not yet submitted.
    // Only a hint: the keepalive decision is made against the terminal buffer
    // (see _lineHasUnsubmittedInput), because escape sequences put text on the
    // line without sending a printable character.
    this._pendingInputLength = 0
    // Set by an escape sequence (cursor keys, history recall, bracketed paste)
    // until the line is submitted or cleared: from then on the byte count above
    // can not be trusted, because Up can recall a whole command.
    this._pendingInputUnknown = false
    // The command line as the shell last drew it with nothing typed on it:
    // { row, length }. Captured after output is parsed, so the keepalive can
    // ask the screen "is there anything past the prompt?" instead of guessing
    // from keystrokes.
    this._lineBaseline = null
    this._lastOutputLine = ''
    this._passwordPromptDetected = false
    this._pendingEchoCheck = null
    this._echoCheckTimer = null
    // 零丢弃 FIFO：ws 帧解码后进队，一次只有一个批次交给 xterm，
    // term.write 的回调（xterm 已解析完该批）回 ACK 并驱动下一批。
    // 无上限截断、无「丢最旧」、无 truncated 标记。credit 窗口由服务端管，
    // 已发未 ACK 的字节有界，因此 xterm 的 50MB 写缓冲永远够不到。
    this._pending = []
    this._pendingBytes = 0
    this._writeInFlight = false
    this._inflightBytes = 0
    this._flushTimer = null
    this._flushScheduled = false
    this._retryTimer = null
    this._flushIntervalMs = 16
    this._lastFlushTime = 0
    // 单批写入上限：远低于 xterm 50MB 写缓冲硬阈值，从源头杜绝
    // "write data discarded, use flow control..." 抛错（该抛错在回调入队前同步
    // 发生，会让 _writeInFlight 永不复位、FIFO 永久停摆）。
    this._maxFlushBytes = 4 * 1024 * 1024
    // 在途批次令牌 + 看门狗：回调丢失时 10s 后把批次回队重发并复位推进位，
    // 避免 FIFO 冻结；迟到的旧回调凭令牌被丢弃，不会双写 / 双 ACK。
    this._inflightToken = 0
    this._inflightBatch = null
    this._retryCount = 0
    this._writeWatchdog = null
    // 逐字节账本：received（ws 帧）/ written（进 xterm）/ acked（解析完）
    // 三者应收敛到同一数值；droppedBytes 只在解码器抛错时增长（诊断计数）。
    this._receivedBytes = 0
    this._writtenBytes = 0
    this._ackedBytes = 0
    this._suppressedBytes = 0
    this._droppedBytes = 0
    this._archivePath = null
    this._archiveParts = []
    // 诊断构建：空闲时把账本落进 main.log（见 _armStatsSnapshot）。是否
    // 真的上报由「本连接是否注册了 __termFlowStats」决定——单元测试里构造的
    // 实例不注册，因此不会往 TAP 输出里插诊断行。
    this._statsTimer = null
    this._lastStats = null
    this._statsHookRegistered = false
    // Automation taps: 解码后的字符串，抑制窗口的输出也会送到（不再静默吞）。
    this._dataTaps = new Set()
    // CDP 探针 / UI 读取逐字节账本的唯一入口。
    if (typeof window !== 'undefined' && infoTabId) {
      window.__termFlowStats = window.__termFlowStats || {}
      window.__termFlowStats[infoTabId] = () => this.getLosslessStats()
      this._statsHookRegistered = true
    }
    // G1 广播输入：>0 表示本次 sendToServer 是别的终端镜像过来的，不再二次扇出
    this._broadcastDepth = 0
  }

  addDataTap = (fn) => {
    this._dataTaps.add(fn)
    return () => {
      this._dataTaps.delete(fn)
    }
  }

  _initBase = async () => {
    await loadAttachAddon()
    if (this.disposed) return
    this._sendData = (data) => {
      if (this.disposed || this._socket?.readyState !== 1) return false
      const sent = this._socket.send(data)
      return sent !== false
    }
  }

  onInitialData = (callback) => {
    if (this.disposed) {
      // Never let a caller wait on a dead connection.
      return
    }
    if (this.hasReceivedInitialData) {
      callback()
    } else {
      this.onInitialDataCallback = callback
    }
  }

  // Timestamp of the last chunk that arrived from the shell, updated even
  // while output is suppressed. This is what "has the terminal gone quiet?"
  // is measured against.
  getLastOutputTime = () => {
    return this._lastDataTime
  }

  /**
   * Resolve once the shell has produced no output for `idleMs`.
   * Used to pace queued startup work (shell integration injection, run
   * scripts) so the next command is never typed into a shell that is still
   * drawing the previous prompt - that race is what made run scripts get
   * dropped when sftp path following was on.
   * Never rejects and never hangs: resolves false on timeout or when the
   * connection is gone.
   */
  waitForOutputIdle = ({ idleMs = 400, timeoutMs = 3000 } = {}) => {
    if (this.disposed || !this.term) {
      return Promise.resolve(false)
    }
    return new Promise((resolve) => {
      let done = false
      const finish = (result) => {
        if (done) {
          return
        }
        done = true
        clearInterval(pollTimer)
        clearTimeout(capTimer)
        resolve(result)
      }
      const step = Math.max(50, Math.min(idleMs, 200))
      const pollTimer = setInterval(() => {
        if (this.disposed || !this.term) {
          return finish(false)
        }
        if (Date.now() - this._lastDataTime >= idleMs) {
          finish(true)
        }
      }, step)
      const capTimer = setTimeout(() => finish(false), Math.max(idleMs, timeoutMs))
    })
  }

  /**
   * 记录本次注入的命令原文（去尾部 \r），供抑制窗口回放时剥掉它自己的
   * 回显。回放优先按原文精确剥；readline 二次回显 / 远端回显形式差异导致
   * 原文落空时，filterSuppressedEcho 的双标记指纹兜底仍能剥掉注入行。
   * 只影响写屏：taps / 录制 / 服务端归档在缓冲时已收下全量字节。
   */
  setInjectionEcho = (cmd) => {
    const s = String(cmd || '')
    this._injectionEcho = s ? s.replace(/\r+$/, '') : null
  }

  /**
   * 输出抑制窗口：只延后显示，不丢字节。注入期间到达的每个字节都进
   * taps / 录制 / 服务端归档，窗口结束时按序补写进 xterm——注入命令
   * 自己的回显行除外（setInjectionEcho + filterSuppressedEcho 只剥这一行，
   * 其余回显照常上屏）；找不到回显时不剥，宁可多显示不误删。
   */
  startOutputSuppression = (timeout = 3000, onEnd = null, discardOnTimeout = false) => {
    if (this.disposed) {
      onEnd?.()
      return
    }
    // A suppression may already be running (e.g. the 500ms keepalive one).
    // Starting another must end it first, otherwise its timer stays armed and
    // fires in the middle of the new window, flushing half-collected output.
    if (this.outputSuppressed) {
      const previous = this.onSuppressionEndCallback
      this.onSuppressionEndCallback = null
      if (this.suppressTimeout) {
        clearTimeout(this.suppressTimeout)
        this.suppressTimeout = null
      }
      this.outputSuppressed = false
      previous?.()
    }
    this.outputSuppressed = true
    this.suppressedData = []
    this.suppressedChars = 0
    this._osc633Carry = ''
    this.onSuppressionEndCallback = onEnd
    this.suppressTimeout = setTimeout(() => {
      this.stopOutputSuppression(discardOnTimeout)
    }, timeout)
  }

  // discard：true 时窗口内字节不回放屏幕（OSC 633 帧收尾 / 超时丢弃——
  // 注入脚本不上屏），字节已进 taps / 录制 / 服务端无损归档，零丢弃口径
  // 不受影响；false（默认，与上游相反——本地零丢弃口径）时按序补写进
  // xterm（giveUp 收尾 / 密码行打断 / dispose 前释放），注入回显行仍被
  // filterSuppressedEcho 剥除。
  // confirmed：只有 OSC 633 Cwd 帧证明 shell integration 活着才为 true；
  // 超时 / 打断 / dispose 一律 false——调用方不得把"窗口结束"读成"注入
  // 成功"（否则失败注入永不重试，SFTP follow 整个会话卡死，上游 0d242f89a）。
  stopOutputSuppression = (discard = false, confirmed = false) => {
    if (this.suppressTimeout) {
      clearTimeout(this.suppressTimeout)
      this.suppressTimeout = null
    }
    this.outputSuppressed = false
    const needle = this._injectionEcho
    this._injectionEcho = null
    const pending = filterSuppressedEcho(this.suppressedData, needle)
    this.suppressedData = []
    this.suppressedChars = 0
    // 按序补写：窗口内每个字节交给 xterm，注入回显行除外——其空片段
    // （str='' + bytes>0）走 _enqueueWrite 的纯 ACK 通道，账目按原帧全额
    // 记，只是不写屏。discard 时跳过写屏；连接已关闭同样不写。
    if (!discard && !this.disposed) {
      for (const item of pending) {
        this._enqueueWrite(item.str, item.bytes)
      }
    }
    if (this.onSuppressionEndCallback) {
      const callback = this.onSuppressionEndCallback
      this.onSuppressionEndCallback = null
      callback(confirmed)
    }
  }

  activate = async (terminal = this.term) => {
    // 消息监听必须在 await loadAttachAddon 之前挂上：动态 import 期间到达的帧
    // 仍能被接收，避免首屏 banner 在监听就绪前丢失。
    this._disposables.push(this.addSocketListener(this._socket, 'message', this.onMsg))
    this._disposables.push(this.addSocketListener(this._socket, 'close', () => this.dispose()))
    this._disposables.push(this.addSocketListener(this._socket, 'error', () => this.dispose()))
    await this._initBase()
    if (this.disposed) return
    // 广播目标按 tab 查找真实连接：注册点在 activate，未连上的 tab 天然收不到
    registerBroadcastAddon(this.infoTabId, this)

    if (this._bidirectional) {
      this._disposables.push(terminal.onData((data) => this.sendToServer(data)))
      this._disposables.push(terminal.onBinary((data) => this.sendToServer(new Uint8Array(data))))
    }
  }

  onMsg = (ev) => {
    this._lastDataTime = Date.now()
    this.trafficTracker?.countDown(ev.data)
    if (typeof ev.data === 'string') {
      try {
        const msg = JSON.parse(ev.data)
        const controlActions = [
          'zmodem-event',
          'trzsz-event',
          'xmodem-event',
          // serial line status, see session/serial-control.jsx
          'serial-event',
          // how the pty ended, consumed by the terminal component
          'session-exit',
          'local-cwd'
        ]
        if (msg.action === 'keepalive-probe') {
          this._startDsrProbe()
          return
        }
        // 串口编码切换回执（session-serial 的 encoding 控制帧应答）：切解码器，
        // 不写屏。必须赶在下一段设备数据之前生效，已在途字节仍由旧解码器消费。
        if (msg.action === 'serial-encoding') {
          this.decoder = new TextDecoder(msg.encode)
          return
        }
        // 服务端告知本会话无损归档文件位置；该消息不是终端输出。
        if (msg.action === FLOW_ACTIONS.archive) {
          this._archivePath = typeof msg.dir === 'string' ? msg.dir : (typeof msg.path === 'string' ? msg.path : null)
          this._archiveParts = Array.isArray(msg.parts) ? msg.parts : (msg.path ? [msg.path] : [])
          return
        }
        // 无损归档降级（磁盘不可用 / 写失败）：已在服务端记账，这里只提示用户，
        // 屏幕输出不受影响。
        if (msg.action === 'output-archive-error') {
          console.warn('[AttachAddon] lossless output archive degraded:', msg.message)
          window.store?.onTerminalArchiveError?.(this.infoTabId, msg.message)
          return
        }
        if (controlActions.includes(msg.action)) {
          return
        }
        // 会话顶栏控制消息 (ssh-handshake-info 等): 交给公共模块写入 store
        if (handleSessionControlMessage(msg, this.infoTabId)) {
          return
        }
      } catch (e) {
        // 控制消息解析失败降级为普通终端写入，属预期兜底；高频路径用 debug 防刷屏
        console.debug('[AttachAddon] session control msg parse fails:', e.message)
      }
    }

    this._lastDataTime = Date.now()
    this.writeToTerminal(ev.data)
  }

  static passwordPromptPatterns = [
    /password\s*[:\]>]\s*$/i,
    /\[sudo\]\s*password\s+for\s+\S+\s*:\s*$/i,
    /enter\s+passphrase/i,
    /enter\s+password/i,
    /密码[：:]\s*$/,
    /パスワード[：:]\s*$/,
    /mot de passe\s*[:\]]\s*$/i,
    /passwort[:\]]\s*$/i,
    /contraseña[:\]]\s*$/i
  ]

  // 上游 _passwordPromptLine 口径：返回命中的提示行原文（taps 用它只放行
  // 提示行本体），pty 甚至能把 "Password" 一词切进两个 chunk——用
  // _lastOutputLine 拼接未完成行（有界尾部，含空白）
  _passwordPromptLine = (str) => {
    // Extract last non-empty line from the output
    const lines = str.split(/\r?\n|\r/)
    lines[0] = this._lastOutputLine + lines[0]
    // The pty can split even the word "Password" between two messages.
    // Keep a bounded tail of the unfinished line, including its whitespace.
    this._lastOutputLine = lines[lines.length - 1].slice(-1024)
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim()
      if (line) {
        return AttachAddonCustom.passwordPromptPatterns.some(p => p.test(line)) ? lines[i] : ''
      }
    }
    return ''
  }

  _onEchoCheckTimeout = () => {
    // No echo received within timeout → confirms password mode
    this._pendingEchoCheck = null
  }

  _handleEchoDetection = (str) => {
    if (this._pendingEchoCheck) {
      // Server sent data back while we were waiting → echo is ON → not password
      if (str.includes(this._pendingEchoCheck.char)) {
        this._passwordPromptDetected = false
        clearTimeout(this._echoCheckTimer)
        this._pendingEchoCheck = null
        this._echoCheckTimer = null
        // 有回显说明不是密码提示: 恢复录制
        this.recorder?.resume()
        // 广播红条同步解除"已暂停"
        window.store?.clearBroadcastBlocked?.()
        // Cancel the password dropdown if it was shown
        this.term?.parent?.onPasswordPromptCancelled?.()
      }
    }
  }

  // Index of the first OSC 633 sequence in the chunk, or -1.
  indexOfShellIntegration = (str) => {
    const ESC = String.fromCharCode(27)
    return str.indexOf(ESC + ']633;')
  }

  // 上游 0d242f89a：pty 在任意字节边界切分输出，OSC 633 帧的前缀/载荷/终结符
  // 可能落在不同 chunk——逐段重组装，完整帧才构成确认。hasCwd 只在载荷
  // `P;Cwd=<非空>` 时为 true；控制字节（ESC/CAN/SUB）会中断未终结的帧。
  _findOsc633Frame = (buf) => {
    let start = -1
    let lastEnd = 0
    let hasCwd = false
    let at = buf.indexOf(OSC633_PREFIX)
    while (at !== -1) {
      const payloadStart = at + OSC633_PREFIX.length
      const limit = Math.min(buf.length, payloadStart + MAX_OSC633_CARRY)
      let end = -1
      for (let i = payloadStart; i < limit; i++) {
        const ch = buf[i]
        if (ch === '\x07') {
          end = i + 1
          break
        }
        if (ch === ESC && buf[i + 1] === '\\') {
          end = i + 2
          break
        }
        // Control bytes aren't path data. In particular, ESC, CAN and SUB
        // interrupt this OSC before a subsequent sequence's terminator.
        if (ch < ' ' || (ch >= '\x7f' && ch <= '\x9f')) break
      }
      if (end !== -1) {
        if (start === -1) start = at
        lastEnd = end
        const payload = buf.slice(payloadStart, end - (buf[end - 1] === '\\' ? 2 : 1))
        if (payload.startsWith('P;Cwd=') && payload.length > 'P;Cwd='.length) {
          hasCwd = true
        }
      }
      at = buf.indexOf(OSC633_PREFIX, at + 1)
    }
    return start === -1 ? null : { start, lastEnd, hasCwd }
  }

  // 下一窗口的组装起点：只保留可能是残帧前缀的尾巴，其余照常处理
  _osc633PartialTail = (buf) => {
    const i = buf.lastIndexOf(OSC633_PREFIX)
    if (i !== -1 && buf.length - i <= MAX_OSC633_CARRY) {
      return buf.slice(i)
    }
    for (let n = Math.min(OSC633_PREFIX.length - 1, buf.length); n > 0; n--) {
      if (buf.endsWith(OSC633_PREFIX.slice(0, n))) {
        return buf.slice(buf.length - n)
      }
    }
    return ''
  }

  /** 解码后的字符串与原始字节一起进完整账本：taps / 录制一个不落。 */
  _notifyDataConsumers = (str) => {
    if (this._dataTaps.size) {
      for (const fn of this._dataTaps) {
        try {
          fn(str)
        } catch (e) {
          console.error('[dataTap]', e)
        }
      }
    }
    this.recorder?.onData(str)
  }

  writeToTerminal = (data) => {
    const bytes = bytesOf(data)
    this._receivedBytes += bytes
    if (this.disposed || !this.term) {
      // 连接已关闭：字节在服务端无损归档里，账本照记，绝不静默吞。
      return
    }
    // term.parent.onZmodem 早退已删除：全仓从未给它赋值，这个死分支
    // 过去会静默吞掉整段输出。

    if (!this.hasReceivedInitialData) {
      this.hasReceivedInitialData = true
      if (this.onInitialDataCallback) {
        const callback = this.onInitialDataCallback
        this.onInitialDataCallback = null
        setTimeout(callback, 0)
      }
    }

    // Decode once, synchronously, in streaming mode: a multi-byte UTF-8 char
    // split across TCP segments must be carried over, not turned into U+FFFD.
    let str = data
    if (typeof data !== 'string') {
      try {
        str = this.decoder.decode(
          data instanceof ArrayBuffer ? data : new Uint8Array(data),
          { stream: true }
        )
      } catch (e) {
        // 解码器抛错：这一帧的字节真的没了（不是分片 held back）。它是唯一
        // 「丢了还照 ACK、服务端察觉不到」的通道，所以必须进账本并留痕。
        str = ''
        this._droppedBytes += bytes
        this._logFlowDiagnostic('decode-error', {
          bytes,
          errorType: e && e.name ? String(e.name) : 'Error'
        })
      }
    }

    // 录制零丢弃：窗口内外每个字节都进录制（密码暂停语义由 recorder 自己处理）。
    // 回显检测只在未抑制时跑（窗口内的脚本回显不构成"有回显"证据）。
    this.recorder?.onData(str)
    if (!this.outputSuppressed) this._handleEchoDetection(str)
    let tapData = str
    const passwordLine = this._passwordPromptLine(str)
    if (passwordLine && !this._passwordPromptDetected) {
      this._passwordPromptDetected = true
      // 上游 e676665f2：SFTP 剪贴板图片粘贴等待期间，任何输出（如密码提示）
      // 都意味着终端已变化，粘贴不能再回放，必须立刻失效。
      this.term?.parent?.invalidateImagePaste?.()
      window.store?.setBroadcastBlocked?.('password')
      if (window.store?.config?.recordAvoidPassword !== false) {
        this.recorder?.pause()
      }
      this.term?.parent?.startupQueue?.pauseForPassword(this)
      setTimeout(() => {
        if (this._passwordPromptDetected) this.term?.parent?.onPasswordPromptDetected?.()
      }, 100)
      if (this.suppressTimeout) {
        // A trigger can answer a split prompt. Give it the complete prompt
        // line while keeping earlier lines of suppressed script echo out.
        if (this.outputSuppressed) tapData = passwordLine
        // 回放缓冲（本地默认不丢弃），让用户看到提示行与此前缓冲
        this.stopOutputSuppression(false)
      }
    }

    // 抑制窗口只「延后显示」，不再丢弃。窗口内每个字节都进 taps / 录制 /
    // 服务端归档，窗口结束（OSC 633 帧或超时）时按序补写进 xterm。
    // 注意以 suppressTimeout（窗口仍 armed）为闸：A 帧可先可视结束窗口、
    // 回调挂起，等后续 chunk 补全 Cwd 帧再确认（上游同口径）。
    if (this.suppressTimeout) {
      // 结束窗口的那个 chunk 不能走下面的原样写屏：pty 可能把注入命令的回显
      // 和首个 OSC 633 合并进同一帧（本地 pty 很快，echo/执行/prompt 常在同一
      // 个 flush 批次），也可能回显跨 chunk 恰好断在这里——原样写屏会漏出回
      // 显。统一进缓冲，由 stop 的回放（filterSuppressedEcho）或 prompt 直写
      // 收口；帧内字节已进 taps / 录制 / 服务端无损归档，零丢弃不受影响。
      const buf = this._osc633Carry + str
      const frame = this._findOsc633Frame(buf)
      this._osc633Carry = this._osc633PartialTail(frame ? buf.slice(frame.lastEnd) : buf)
      const wasHidden = this.outputSuppressed
      if (frame?.hasCwd || (frame && !this.onSuppressionEndCallback)) {
        // Cwd 帧确认注入；无回调的窗口（keepalive 类）见帧即收
        this.stopOutputSuppression(true, frame.hasCwd)
      }
      if (frame && wasHidden) {
        // Show the prompt immediately. Fish writes A before its cwd report,
        // which can arrive in a later chunk within the same deadline.
        // 本地：直写这段帧（含 prompt 标记），回显行在 frame.start 之前，不上屏
        this.outputSuppressed = false
        this.suppressedData = []
        this.suppressedChars = 0
        const tail = '\r\n' + buf.slice(frame.start)
        this._enqueueWrite(tail, bytesOf(tail))
        return
      }
      if (wasHidden) {
        // 抑制期间不写屏；缓冲带上限（上游 MAX_SUPPRESSED_CHARS），超限字节
        // 仍已进录制 / 归档，不算丢弃
        if (this.suppressedChars < MAX_SUPPRESSED_CHARS) {
          this.suppressedChars += str.length
          this.suppressedData.push({ str, bytes })
          this._suppressedBytes += bytes
        }
        return
      }
    }

    // Coalesce the actual write (see _enqueueWrite). Automation taps run on
    // the decoded string before coalescing — and after the suppression
    // early-return above, so suppressed keepalive/shell-integration echo
    // never triggers automations. 密码行打断时 taps 只收提示行本体。
    if (this._dataTaps.size) {
      for (const fn of this._dataTaps) {
        try {
          fn(tapData)
        } catch (e) {
          console.error('[dataTap]', e)
        }
      }
    }
    this._enqueueWrite(str, bytes)
  }

  /**
   * 回放归档打印：把 lossless bin 的原始字节灌入当前终端渲染层，重现当时
   * 屏幕画面。纯显示、不向远端/PTY 发任何命令（用户已确认语义）。
   * 预剥 shell 集成 OSC 133/633（复用 stripShellIntegration，SSOT），否则
   * 渲染层会把它们当注入命令触发抑制窗口、画面被剥缺。分帧喂入复用
   * _enqueueWrite → _pump 的 FIFO/流控/账本，天然零丢弃。
   */
  replayArchive = async (bytes, { onProgress = null } = {}) => {
    if (this.disposed || !this.term || !bytes || !bytes.length) {
      return { ok: false, reason: this.disposed ? 'disposed' : 'empty' }
    }
    if (this._replaying) {
      return { ok: false, reason: 'busy' }
    }
    this._replaying = true
    try {
      let str = typeof bytes === 'string'
        ? bytes
        : this.decoder.decode(
          bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes),
          { stream: false }
        )
      // 剥 OSC 133/633：避免回放字节被注入抑制窗口误判（见类头注释）。
      str = stripShellIntegration(str)
      const total = str.length
      if (!total) {
        return { ok: true, fed: 0, stripped: total }
      }
      // 分帧喂入，走同一 FIFO；进度经 onProgress 回调，不阻塞渲染。
      const FRAME = 32 * 1024
      let fed = 0
      for (let off = 0; off < total; off += FRAME) {
        if (this.disposed) {
          break
        }
        const slice = str.slice(off, off + FRAME)
        const n = slice.length
        // 回放字节同进 received 账本：written/acked 由 _enqueueWrite 管线推进，
        // received 补计保证「received == written == acked」收敛（探针判据）。
        this._receivedBytes += n
        this._enqueueWrite(slice, n)
        fed += n
        onProgress?.({ fed, total })
      }
      return { ok: true, fed, total }
    } finally {
      this._replaying = false
    }
  }

  /**
   * 唯一写入入口。bytes 是 ws 帧原始字节数；解码得到空串（UTF-8 分片被
   * TextDecoder 暂时吞下）时字节不能从账本消失，直接回 ACK —— 该字节已在
   * decoder 里被消费，补齐后会出现在下一个非空 chunk 中。
   */
  _enqueueWrite = (str, bytes = 0) => {
    if (this.disposed) {
      return
    }
    if (!str) {
      if (bytes > 0) {
        this._ackedBytes += bytes
        this._sendAck(bytes)
      }
      return
    }
    this._pending.push({ str, bytes })
    this._pendingBytes += bytes
    this._pump()
  }

  _pump = () => {
    if (this.disposed || this._writeInFlight || !this._pending.length) {
      return
    }
    // 隐藏窗口的定时器被 Chromium 节流，等 16ms 没有意义：直接写，
    // 由 term.write 回调继续驱动，绝不靠丢数据追平。
    if (typeof document !== 'undefined' && document.hidden) {
      this._flushWrites()
      return
    }
    const elapsed = Date.now() - this._lastFlushTime
    if (elapsed >= this._flushIntervalMs) {
      this._flushWrites()
      return
    }
    if (!this._flushScheduled) {
      this._flushScheduled = true
      this._flushTimer = setTimeout(this._flushWrites, this._flushIntervalMs - elapsed)
    }
  }

  _flushWrites = () => {
    this._flushScheduled = false
    clearTimeout(this._flushTimer)
    this._flushTimer = null
    if (this._writeInFlight || !this._pending.length || !this.term) {
      return
    }
    // 取出不超过上限的前缀；其余留队下次发，严格保序，绝不丢。
    let batch
    let bytes
    if (this._pendingBytes > this._maxFlushBytes) {
      batch = []
      let acc = 0
      while (this._pending.length && acc < this._maxFlushBytes) {
        const item = this._pending.shift()
        batch.push(item)
        acc += item.bytes
      }
      this._pendingBytes -= acc
      bytes = acc
    } else {
      batch = this._pending
      this._pending = []
      this._pendingBytes = 0
      bytes = batch.reduce((n, b) => n + b.bytes, 0)
    }
    const data = batch.length === 1 ? batch[0].str : batch.map(b => b.str).join('')
    const { term } = this
    const token = ++this._inflightToken
    this._lastFlushTime = Date.now()
    this._writeInFlight = true
    this._inflightBytes = bytes
    this._writtenBytes += bytes
    this._inflightBatch = { data, bytes, token }
    this._armWriteWatchdog()
    const onDone = () => {
      // 批次已被看门狗接管重发：忽略迟到的旧回调，避免双 ACK / 双推进。
      if (this._inflightToken !== token) {
        return
      }
      this._clearWriteWatchdog()
      this._writeInFlight = false
      this._inflightBytes = 0
      this._inflightBatch = null
      this._retryCount = 0
      // xterm 已解析完这一批 —— 这才是「消费完成」的可靠信号。
      this._recordLineBaseline()
      this._ackedBytes += bytes
      this._sendAck(bytes)
      term?.parent?.notifyOnData?.()
      term?.parent?.onOutputActivity?.(this._lastFlushTime, this._lastInputTime, data.length)
      term?.parent?.onTerminalWrite?.()
      this._pump()
      this._armStatsSnapshot()
    }
    try {
      term.write(data, onDone)
    } catch (e) {
      // xterm 内部写缓冲抛错（理论上已被 _maxFlushBytes 杜绝）：带退避上限重试，绝不丢。
      this._clearWriteWatchdog()
      this._writeInFlight = false
      this._inflightBytes = 0
      this._writtenBytes -= bytes
      this._inflightBatch = null
      this._retryCount += 1
      if (this._retryCount > 100) {
        // 降级：绕过可能出问题的 wrapper，直接交原始 write 尝试写屏，仍不丢批。
        // 优先用高亮 addon 提供的 __writeRaw：它会先合并该 addon 暂存的半截
        // 转义序列再原样写出；直接调 __originalWrite 跳过合并会让字节乱序。
        // 本批不回队：回队批会在 onDone 的 _pump 里被重复写出/重复 ACK
        // （FIFO 账本翻倍，服务端流控错位）。降级写失败才重新入队走常规重试。
        console.error('[AttachAddon] term.write repeatedly failed; last-resort direct write', e)
        this._retryCount = 0
        try {
          (term.__writeRaw || term.__originalWrite || term.write)(data, onDone)
          // 降级写出计入统计（上面 catch 已撤账，onDone 不回补 _writtenBytes）
          this._writtenBytes += bytes
          return
        } catch (_) {}
      }
      this._pending.unshift({ str: data, bytes })
      this._pendingBytes += bytes
      console.error('[AttachAddon] term.write failed, output kept queued:', e)
      clearTimeout(this._retryTimer)
      this._retryTimer = setTimeout(this._pump, 100)
    }
  }

  // 兜底看门狗：正常路径下 term.write 回调毫秒级触发；若某批回调长时间未到
  // （极端回调丢失），10s 后把该批回队重发并复位 _writeInFlight，防止 FIFO 冻结。
  _armWriteWatchdog = () => {
    this._clearWriteWatchdog()
    this._writeWatchdog = setTimeout(() => {
      if (!this._writeInFlight || this.disposed) {
        return
      }
      const stuck = this._inflightBatch
      console.error('[AttachAddon] term.write callback stalled >10s; re-queuing batch', stuck && stuck.bytes)
      this._writeInFlight = false
      this._inflightBytes = 0
      this._writtenBytes -= (stuck ? stuck.bytes : 0)
      if (stuck) {
        this._inflightBatch = null
        this._pending.unshift({ str: stuck.data, bytes: stuck.bytes })
        this._pendingBytes += stuck.bytes
      }
      this._pump()
    }, 10000)
  }

  _clearWriteWatchdog = () => {
    if (this._writeWatchdog) {
      clearTimeout(this._writeWatchdog)
      this._writeWatchdog = null
    }
  }

  _sendAck = (bytes) => {
    const sock = this._socket
    if (bytes <= 0 || !sock || sock.readyState !== 1 /* OPEN */) {
      return
    }
    try {
      sock.send(JSON.stringify({ action: FLOW_ACTIONS.ack, n: bytes }))
    } catch (e) {
      console.debug('[AttachAddon] flow ack failed:', e.message)
    }
  }

  /** 逐字节账本：droppedBytes 恒为 0；CDP 探针据此做零丢弃验收。 */
  getLosslessStats = () => ({
    receivedBytes: this._receivedBytes,
    writtenBytes: this._writtenBytes,
    ackedBytes: this._ackedBytes,
    pendingBytes: this._pendingBytes,
    inflightBytes: this._inflightBytes,
    suppressedBytes: this._suppressedBytes,
    droppedBytes: this._droppedBytes,
    archivePath: this._archivePath,
    archiveParts: this._archiveParts.slice()
  })

  /**
   * 诊断构建的零丢弃证据：把账本写进 console 的 `[terminal-render]` 行，
   * 主进程按前缀转存到 main.log（src/app/lib/render-console-log.js）。
   * 只写计数与归档路径，不写终端内容；与上次快照相同则跳过，避免空闲刷屏。
   */
  _logFlowDiagnostic = (event, extra = {}) => {
    if (!this._statsHookRegistered) {
      return
    }
    try {
      const stats = this.getLosslessStats()
      const key = [stats.receivedBytes, stats.writtenBytes, stats.ackedBytes, stats.droppedBytes].join('/')
      if (event === 'flow-stats' && key === this._lastStats) {
        return
      }
      if (event === 'flow-stats') {
        this._lastStats = key
      }
      console.info('[terminal-render] ' + JSON.stringify({
        schema: 1,
        event,
        time: new Date().toISOString(),
        tab: this.infoTabId || null,
        ...extra,
        ...stats
      }))
    } catch (_) {}
  }

  /** 输出安静 1s 后落一次账本：apt 这类长任务的「结束时刻」正好在这里。 */
  _armStatsSnapshot = () => {
    if (!this._statsHookRegistered) {
      return
    }
    clearTimeout(this._statsTimer)
    this._statsTimer = setTimeout(() => {
      this._statsTimer = null
      if (this.disposed || this._writeInFlight || this._pending.length) {
        return
      }
      this._logFlowDiagnostic('flow-stats')
    }, 1000)
    // Node 里（单元测试）不拖住事件循环；浏览器里没有 unref。
    if (typeof this._statsTimer?.unref === 'function') {
      this._statsTimer.unref()
    }
  }

  // Best-effort bookkeeping of what sits on the current command line. Only
  // answers "could there be input we saw no printable character for?"; whether
  // a newline is safe to send is decided by _lineHasUnsubmittedInput.
  _trackPendingInput = (data) => {
    if (typeof data !== 'string') {
      // Mouse reports in the default (X10) encoding arrive through
      // terminal.onBinary as a Uint8Array. They never type a character, and
      // this runs before _sendData, so throwing here would swallow the click.
      return
    }
    if (data.startsWith(ESC)) {
      // Cursor keys, history recall, bracketed paste: the resulting line
      // content is unknown (Up can put a whole command on the line).
      this._pendingInputUnknown = true
      return
    }
    for (const ch of data) {
      if (ch === '\r' || ch === '\n' || ch === '\x03' || ch === '\x15') {
        this._pendingInputLength = 0
        this._pendingInputUnknown = false
      } else if (ch === '\x7f' || ch === '\b') {
        this._pendingInputLength = Math.max(0, this._pendingInputLength - 1)
        // Backspacing back to an empty line means the content is known again,
        // so a later idle probe is safe to run.
        if (this._pendingInputLength === 0) {
          this._pendingInputUnknown = false
        }
      } else if (ch >= ' ') {
        this._pendingInputLength += 1
      }
    }
  }

  sendToServer = (data) => {
    if (this._isDsrReply(data)) {
      // Terminal-generated answer to our keepalive probe - see _startDsrProbe.
      this._dsrReplyExpected = false
      clearTimeout(this._dsrReplyTimer)
      this._dsrReplyTimer = null
      return
    }
    this._lastInputTime = Date.now()
    this.trafficTracker?.countUp(data)
    // 密码提示状态在本次输入处理中可能被重置（回车结束密码输入），
    // 镜像判定必须用"处理前"的快照，否则提交密码的那个回车会被打到所有目标上。
    const wasPasswordPrompt = this._passwordPromptDetected
    // Track half-typed input so the keepalive probe knows the line is not
    // readable (see _trackPendingInput)
    this._trackPendingInput(data)
    // Start echo detection when password prompt is suspected
    if (this._passwordPromptDetected && !this._pendingEchoCheck && data !== '\r' && data !== '\n' && data !== '\x03') {
      this._pendingEchoCheck = { char: data, time: Date.now() }
      clearTimeout(this._echoCheckTimer)
      this._echoCheckTimer = setTimeout(this._onEchoCheckTimeout, 200)
    }
    // Reset password state on Enter or Ctrl+C
    if (data === '\r' || data === '\n' || data === '\x03') {
      if (this._passwordPromptDetected) {
        this.term?.parent?.onPasswordPromptCancelled?.()
        // 密码输入结束: 恢复录制 (输入密码期间 recorder.pause 避录)
        this.recorder?.resume()
        // 广播红条从"已暂停"恢复（非主控时 store 侧 no-op）
        window.store?.clearBroadcastBlocked?.()
      }
      this._passwordPromptDetected = false
      this._lastOutputLine = ''
      this._pendingEchoCheck = null
      clearTimeout(this._echoCheckTimer)
      this._echoCheckTimer = null
    }
    // 输入录制 (asciinema i 事件): 与输出同源单点挂接, 受 recordInput 配置控制
    if (typeof data === 'string') {
      this.recorder?.onInput(data)
    }
    if (this._sendData(data) === false) return
    this._mirrorBroadcast(data, wasPasswordPrompt)
  }

  // G1 广播输入：在唯一输入汇聚点做扇出。密码期/OSC 应答/防环判定都在
  // term-broadcast.js（纯函数），这里只负责读 store 状态与上报"暂停"。
  _mirrorBroadcast = (data, wasPasswordPrompt) => {
    const store = typeof window === 'undefined' ? null : window.store
    const state = store && store.broadcast
    if (!this.infoTabId || !state || !state.on || state.sourceTabId !== this.infoTabId) {
      return
    }
    if (wasPasswordPrompt) {
      // 主控正在输密码：不镜像（否则 sudo 密码会打到所有目标机）
      // 结束密码的 Enter/Ctrl+C 不再置回 blocked —— sendToServer 已经清掉，
      // 再置回来会让广播永久卡在"已暂停"（后续输入全被闸门拦掉）
      if (data !== '\r' && data !== '\n' && data !== '\x03') {
        store.setBroadcastBlocked?.('password')
      }
      return
    }
    mirrorInput({
      state,
      sourceTabId: this.infoTabId,
      data,
      passwordPrompt: wasPasswordPrompt,
      depth: this._broadcastDepth
    })
  }

  _startKeepalive = () => {
    this._stopKeepalive()
    this._keepaliveTimer = setInterval(this._checkKeepalive, this._keepaliveInterval)
  }

  _stopKeepalive = () => {
    if (this._keepaliveTimer) {
      clearInterval(this._keepaliveTimer)
      this._keepaliveTimer = null
    }
  }

  // The input line as the terminal renders it: absolute buffer row plus text,
  // trailing blanks trimmed. null when there is nothing to read (no terminal,
  // or a full-screen app owns the alternate screen).
  _readInputLine = () => {
    const buf = this.term?.buffer?.active
    if (!buf || buf.type === 'alternate' || typeof buf.getLine !== 'function') {
      return null
    }
    const row = (buf.baseY || 0) + (buf.cursorY || 0)
    const line = buf.getLine(row)
    return line ? { row, text: line.translateToString(true) } : null
  }

  // Sample the input line once xterm has parsed a chunk. While nothing is
  // pending this is a prompt with an empty line - the state a keepalive probe
  // is worth running in - so it becomes the reference to compare against.
  // Skipped while input is pending or of unknown length, so the echo of what
  // the user typed (or a recalled command) never becomes the new reference.
  _recordLineBaseline = () => {
    if (this.disposed || this._pendingInputLength > 0 || this._pendingInputUnknown) {
      return
    }
    const info = this._readInputLine()
    this._lineBaseline = info ? { row: info.row, length: info.text.length } : null
  }

  // Is there anything on the input line we can not account for? The keepalive
  // probe holds off while the answer is yes - a full-screen app owns the escape
  // traffic and may be running its own queries, a hidden prompt can not be read
  // back, and an unexpected line means the screen is not the bare prompt we
  // think it is. Holding off only delays a probe; nothing is ever typed for the
  // user (that was #4628).
  _lineHasUnsubmittedInput = () => {
    // A password prompt hides what it reads, so the screen tells us nothing
    // about the state we would be probing into.
    if (this._passwordPromptDetected) {
      return true
    }
    // Typed characters with no echo back (read -s, a hidden prompt in a nested
    // program): the screen can not show them, only the byte count knows.
    if (this._pendingInputLength > 0) {
      return true
    }
    const buf = this.term?.buffer?.active
    if (buf && buf.type === 'alternate') {
      // vim/less/top own the screen and its escape sequences.
      return true
    }
    const info = this._readInputLine()
    const base = this._lineBaseline
    if (!info || !base) {
      // No readable line yet: fall back to the keystroke tracking alone.
      return this._pendingInputUnknown
    }
    // A longer line than the bare prompt - or a line on a different row, which
    // is what a wrapped or recalled command looks like - means content.
    return info.row !== base.row || info.text.length > base.length
  }

  // The answer to our own query is terminal-generated, so it must never leave
  // the renderer: forwarded, it becomes keystrokes in the PTY (and, worse, an
  // escape sequence that latches _pendingInputUnknown and silences every later
  // keepalive). Only an exact ESC[0n is swallowed, and only while a probe is
  // outstanding: a program that queries the cursor position answers with a
  // different sequence (ESC[<row>;<col>R), so its reply still reaches the
  // reader it belongs to.
  _startDsrProbe = () => {
    if (this.disposed || !this.term || this._dsrReplyExpected) {
      return
    }
    this._dsrReplyExpected = true
    this._dsrReplyTimer = setTimeout(() => {
      this._dsrReplyExpected = false
      this._dsrReplyTimer = null
    }, DSR_REPLY_TIMEOUT)
    // term.write is the display stream: the query never reaches the PTY.
    this.term.write(DSR_PROBE)
  }

  _isDsrReply = (data) => {
    return this._dsrReplyExpected && data === DSR_REPLY
  }

  _checkKeepalive = () => {
    if (this.outputSuppressed) {
      return
    }
    // Don't probe while the screen belongs to someone else: a full-screen app
    // owns the escape traffic, a password prompt can not show us its line, and
    // a half-typed command means we cannot tell an idle prompt from an idle
    // reader. Skipping only delays the probe - nothing is ever typed for the
    // user, which is the whole point of #4628. A pending SFTP clipboard image
    // paste (invalidateImagePaste armed, upstream e676665f2) owns the prompt
    // line too: the keepalive frame would echo a newline into it.
    if (this.term?.parent?.invalidateImagePaste || this._lineHasUnsubmittedInput()) {
      return
    }
    const now = Date.now()
    const idleSinceData = now - this._lastDataTime
    const idleSinceInput = now - this._lastInputTime
    if (idleSinceData >= this._keepaliveInterval && idleSinceInput >= this._keepaliveInterval) {
      // Ask the server whether the session is still there; it answers with a
      // keepalive-probe control message that arms the DSR round trip above.
      // Connection-level keepalive is ssh2's own job (keepaliveInterval in the
      // connect options), so nothing here touches the PTY any more - see
      // session-server.js. The side effect this used to have, an echoed
      // newline and a 500ms window of discarded output, is gone with it; the
      // trade-off is that a shell with TMOUT set will no longer be woken up.
      const sock = this._socket
      if (sock && sock.readyState === 1 /* OPEN */) {
        sock.send(JSON.stringify({ action: 'keepalive' }))
      }
    }
  }

  setKeepalive = (enabled) => {
    if (enabled) {
      this._startKeepalive()
    } else {
      this._stopKeepalive()
    }
  }

  addSocketListener = (socket, type, handler) => {
    socket.addEventListener(type, handler)
    return {
      dispose: () => {
        if (!handler) {
          return
        }
        socket.removeEventListener(type, handler)
      }
    }
  }

  dispose = () => {
    if (this.disposed) {
      return
    }
    this.disposed = true
    // 广播：注销连接并让 store 把该 tab 移出目标（tab 已关闭时 store 侧静默）
    unregisterBroadcastAddon(this.infoTabId, this)
    if (this.infoTabId) {
      window.store?.onBroadcastAddonClosed?.(this.infoTabId)
    }
    this.trafficTracker?.stop()
    this.trafficTracker = null
    // tab 关闭兜底停录: 落盘尾部缓冲
    this.recorder?.stop()
    this.recorder = null
    this._stopKeepalive()
    this._clearWriteWatchdog()
    clearTimeout(this._echoCheckTimer)
    this._echoCheckTimer = null
    // A probe awaiting its answer dies with the connection.
    clearTimeout(this._dsrReplyTimer)
    this._dsrReplyTimer = null
    this._dsrReplyExpected = false
    // End any pending suppression *before* dropping `term`, so the callback
    // (and the promise the startup queue is awaiting) is released instead of
    // hanging forever on a connection that is already gone. 连接已断时窗口内
    // 的字节不再补写屏幕，但服务端无损归档已逐字节收下，不是静默丢弃。
    this.stopOutputSuppression()
    this.onInitialDataCallback = null
    clearTimeout(this._flushTimer)
    this._flushTimer = null
    clearTimeout(this._retryTimer)
    this._retryTimer = null
    this._flushScheduled = false
    clearTimeout(this._statsTimer)
    this._statsTimer = null
    // 连接关闭前的最终账本：队列里还压着多少字节，一眼可见。
    this._logFlowDiagnostic('flow-stats-final')
    if (this._pendingBytes || this._inflightBytes) {
      console.warn(`[AttachAddon] connection closed with ${this._pendingBytes + this._inflightBytes} output bytes still queued; full stream is in the lossless archive: ${this._archivePath || '(path not reported)'}`)
    }
    this._pending = []
    this._pendingBytes = 0
    this._writeInFlight = false
    this._inflightBytes = 0
    this._dataTaps.clear()
    if (typeof window !== 'undefined' && window.__termFlowStats && this.infoTabId) {
      delete window.__termFlowStats[this.infoTabId]
    }
    // Reset the streaming decoder so any partial multi-byte sequence held
    // over from this connection can not leak into a reused instance.
    this.decoder = new TextDecoder('utf-8')
    this.term = null
    this._disposables.forEach(d => d.dispose())
    this._disposables.length = 0
  }
}
