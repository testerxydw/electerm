const express = require('express')
const { Sftp } = require('./session-sftp')
const { instSftpKeys } = require('../common/constants')
const { Ftp } = require('./session-ftp')
const {
  sftp,
  transfer,
  onDestroySftp,
  onDestroyTransfer,
  terminals,
  cleanAllSessions
} = require('./remote-common')
const { Transfer, transferKeys } = require('./transfer')
const { Transfer: FtpTransfer } = require('./ftp-transfer')
const app = express()
const log = require('../common/log')
const appDec = require('./app-wrap')
const {
  createTerm,
  testTerm,
  manageTunnel,
  resize,
  runCmd,
  execCmd,
  tunnelOp,
  toggleTerminalLog,
  toggleTerminalLogTimestamp,
  setTerminalLogPath,
  startTerminalLogFile
} = require('./session-api')
const { normalizeExitStatus } = require('../common/exit-status')
const wsDec = require('./ws-dec')
const { zmodemManager } = require('./zmodem')
const { trzszManager } = require('./trzsz')
const { xmodemManager } = require('./xmodem')
const path = require('path')
const { TerminalOutputArchive } = require('./terminal-output-archive')
const { ARCHIVE_SUBDIR } = require('../lib/lossless-archive')
const flowProtocol = require('../common/term-flow-protocol.json')
const flowControl = require('../common/term-flow-control')

// ws 发送端背压水位：Node 侧 ws 发送队列堆积时暂存字节（不进 credit 记账），
// 等队列回落再发；与 credit 窗口（渲染层消费背压）互为两层，不能互替。
const WS_HIGH_WATER = 16 * 1024 * 1024
const WS_LOW_WATER = 4 * 1024 * 1024

const {
  tokenElecterm,
  electermHost,
  wsPort,
  type
} = process.env

// Track whether any WebSocket has connected to detect orphaned processes
let firstWsConnected = false
function markConnected () {
  firstWsConnected = true
}

function verify (req) {
  const { token: to } = req.query
  if (to !== tokenElecterm) {
    throw new Error('not valid request')
  }
}

// True when the buffered data ends mid-way through a multi-byte UTF-8
// sequence (CJK chars are 3 bytes). Slow SSH servers (embedded router CLIs)
// often deliver one char split across TCP segments; flushing such a buffer
// right away would push a partial char to the client. Only the tail of the
// last buffer is inspected (at most 4 bytes), so this is O(1).
function hasIncompleteTrailingUtf8 (bufs) {
  const last = bufs[bufs.length - 1]
  if (!last) {
    return false
  }
  const buf = Buffer.isBuffer(last) ? last : Buffer.from(last)
  const len = buf.length
  if (!len) {
    return false
  }
  // Count trailing continuation bytes (10xxxxxx), at most 3
  let cont = 0
  while (cont < 3 && cont < len && (buf[len - 1 - cont] & 0xc0) === 0x80) {
    cont++
  }
  const leadIdx = len - 1 - cont
  if (leadIdx < 0) {
    // Whole buffer is continuation bytes; the lead byte was in a chunk that
    // was already flushed, so holding can not reassemble anything.
    return false
  }
  const lead = buf[leadIdx]
  if (lead < 0xc0) {
    // ASCII last byte, or stray continuations after ASCII: nothing to wait for
    return false
  }
  // Expected continuation count for this lead byte:
  // 110xxxxx -> 1, 1110xxxx -> 2, 11110xxx -> 3
  const needed = lead < 0xe0 ? 1 : lead < 0xf0 ? 2 : 3
  return cont < needed
}

appDec(app)

if (type === 'rdp') {
  app.ws('/rdp/:pid', function (ws, req) {
    const { width, height } = req.query
    verify(req)
    markConnected()
    const term = terminals(req.params.pid)
    term.ws = ws
    log.debug('ws: connected to rdp session ->', term.pid, 'width=', width, 'height=', height)
    term.start(width, height)
    ws.on('error', (err) => {
      log.error('rdp ws error:', err)
    })
    ws.on('close', () => {
      log.debug('ws: rdp session ws closed ->', term.pid)
      cleanup()
    })
  })
} else if (type === 'vnc') {
  app.ws('/vnc/:pid', function (ws, req) {
    verify(req)
    markConnected()
    const { pid } = req.params
    const term = terminals(pid)
    term.ws = ws
    // 与 rdp 路由一致：session-vnc 的 start(width, height) 要的是两个值，
    // 之前传整个 query 会把对象当成宽（仅用于记录，VNC 桌面尺寸由 server 定）
    const { width, height } = req.query
    term.start(width, height)
    log.debug('ws: connected to vnc session ->', pid)
    ws.on('error', (err) => {
      log.error(err)
    })
    ws.on('close', () => {
      cleanup()
    })
  })
} else if (type === 'spice') {
  app.ws('/spice/:pid', function (ws, req) {
    const { query } = req
    verify(req)
    markConnected()
    const { pid } = req.params
    const term = terminals(pid)
    // session-spice 的 start(query, ws) 收的是整个 query 对象（与 vnc 不同，别改坏），
    // 尺寸字段它不读：SPICE 的桌面尺寸由 server 下发，客户端的 width/height 仅用于拼 wsUrl
    log.debug('ws: connected to spice session ->', pid)
    term.start(query, ws)
    ws.on('error', (err) => {
      log.error(err)
    })
    // SPICE 一个页面有多条通道 ws（display/inputs/cursor…），单条通道关闭不代表
    // 页面关闭，所以不能像 rdp/vnc 那样直接 cleanup()。只有最后一条通道断开
    // （session-spice 的 onCleanup 先把 wsMap 删空）才结束本进程：否则每关一个
    // SPICE 页面就会留下一个常驻的 session server 子进程。
    ws.on('close', () => {
      if (term.wsMap && term.wsMap.size === 0) {
        log.debug('ws: spice session closed ->', pid)
        cleanup()
      }
    })
  })
} else {
  app.ws('/terminals/:pid', function (ws, req) {
    verify(req)
    markConnected()
    const term = terminals(req.params.pid)
    const { pid } = term
    log.debug('ws: connected to terminal ->', pid)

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

    const dataBuffer = []
    let sendTimeout = null
    // Time of the last actual flush. Lets a chunk arriving after an idle gap
    // (keystroke echo, command result) skip the coalescing delay entirely,
    // so only chunks arriving inside an active burst (floods) pay the 10ms
    // wait. Mirrors the client-side coalescing fast path.
    let lastFlushTime = 0
    const flushIntervalMs = 10

    const flushBufferedData = () => {
      if (!dataBuffer.length) {
        sendTimeout = null
        return
      }
      lastFlushTime = Date.now()
      const combinedData = Buffer.concat(dataBuffer.splice(0).map(d => Buffer.isBuffer(d) ? d : Buffer.from(d)))

      // Write to log (keep this)
      term.writeLog(combinedData)

      // Check for zmodem escape sequence before sending to client
      const zmodemConsumed = zmodemManager.handleData(pid, combinedData, term, ws)
      if (zmodemConsumed) {
        sendTimeout = null
        return
      }

      // Check for trzsz magic key before sending to client
      const trzszConsumed = trzszManager.handleData(pid, combinedData, term, ws)
      if (trzszConsumed) {
        sendTimeout = null
        return
      }

      // Detect XMODEM auto-trigger markers from serial device
      if (term.port) {
        detectXmodemMarker(combinedData.toString('utf8'))
      }

      // Check for xmodem protocol before sending to client
      const xmodemConsumed = xmodemManager.handleData(pid, combinedData, term, ws)
      if (xmodemConsumed) {
        sendTimeout = null
        return
      }

      // Not zmodem, trzsz, or xmodem data, send to WebSocket
      trySend(combinedData)
      sendTimeout = null
    }

    // Create ws.s function for zmodem to send messages to client
    ws.s = (data) => {
      ws.send(JSON.stringify(data))
    }

    // Auto-trigger XMODEM when the serial device sends a marker message.
    // The serial-shell.js sends these markers when the user types tx/rx.
    function detectXmodemMarker (text) {
      const txMatch = text.match(/\[XMODEM:TX:(.+?)\]/)
      if (txMatch) {
        ws.s({
          action: 'xmodem-event',
          event: 'auto-trigger-receive',
          name: txMatch[1]
        })
        return
      }
      const rxMatch = text.match(/\[XMODEM:RX\]/)
      if (rxMatch) {
        ws.s({
          action: 'xmodem-event',
          event: 'auto-trigger-send'
        })
      }
    }

    // Detach listeners from a previous WS connection for the same term.
    // Reconnects create a new WS but reuse the same term instance; without
    // this each reconnect stacks another 'data' handler, duplicating output
    // and pinning closed sockets/buffers in memory.
    if (term._wsDataHandler && typeof term.off === 'function') {
      try {
        term.off('data', term._wsDataHandler)
      } catch (_) {}
    }
    if (term._wsPortDataHandler && term.port) {
      try {
        term.port.removeListener('data', term._wsPortDataHandler)
      } catch (_) {}
    }
    if (term._wsCloseHandler && typeof term.off === 'function') {
      try {
        term.off('close', term._wsCloseHandler)
        term.off('exit', term._wsCloseHandler)
      } catch (_) {}
    }

    const onTermData = function (data) {
      // 无条件逐字节归档：必须在任何 early-return / 协议接管 / 暂停发货之前。
      archive.write(data)
      // Check if zmodem session is active and handle data
      if (zmodemManager.isActive(pid)) {
        // Let zmodem handle the data, but still log it
        term.writeLog(data)
        zmodemManager.handleData(pid, data, term, ws)
        return
      }

      // Check if trzsz session is active and handle data
      if (trzszManager.isActive(pid)) {
        // Let trzsz handle the data, but still log it
        term.writeLog(data)
        trzszManager.handleData(pid, data, term, ws)
        return
      }

      // Detect XMODEM auto-trigger markers from serial device
      if (term.port) {
        const text = Buffer.isBuffer(data) ? data.toString('utf8') : data
        detectXmodemMarker(text)
      }

      // Check if xmodem session is active and handle data.
      // For serial terminals (term.port exists) a raw port listener (registered below)
      // bypasses rxLineEnding transformation and feeds raw bytes to xmodem.
      if (xmodemManager.isActive(pid)) {
        if (!term.port) {
          // Non-serial fallback (should not normally happen)
          term.writeLog(data)
          xmodemManager.handleData(pid, data, term, ws)
        }
        return
      }

      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data)

      // Bypass batching for very large chunks to avoid parser desync.
      if (chunk.length > 16384) {
        if (sendTimeout) {
          clearTimeout(sendTimeout)
          sendTimeout = null
        }
        if (dataBuffer.length) {
          flushBufferedData()
        }
        term.writeLog(chunk)
        const zmodemConsumed = zmodemManager.handleData(pid, chunk, term, ws)
        if (zmodemConsumed) {
          return
        }
        const trzszConsumed = trzszManager.handleData(pid, chunk, term, ws)
        if (trzszConsumed) {
          return
        }
        const xmodemConsumed = xmodemManager.handleData(pid, chunk, term, ws)
        if (xmodemConsumed) {
          return
        }
        trySend(chunk)
        return
      }

      // Buffer incoming data instead of sending immediately for normal text workload
      dataBuffer.push(chunk)

      // Idle fast path: if nothing has been flushed within the coalescing
      // window, this is the start of a new burst (or a lone interactive
      // echo) rather than a continuation of a flood - send it right away
      // instead of paying the fixed delay. Only chunks arriving while a
      // burst is already in flight (elapsed < flushIntervalMs) get batched.
      const elapsed = Date.now() - lastFlushTime
      if (elapsed >= flushIntervalMs) {
        // Never fast-flush a buffer that ends mid-way through a multi-byte
        // UTF-8 char: a slow peer (router CLI) may deliver one char split
        // across TCP segments, and the remaining bytes usually land within a
        // few ms. Hold one coalescing window so they get concatenated first
        // (the completing chunk then flushes immediately via this same fast
        // path). Bounded by the timeout, so it can not stick.
        if (hasIncompleteTrailingUtf8(dataBuffer)) {
          if (!sendTimeout) {
            sendTimeout = setTimeout(flushBufferedData, flushIntervalMs)
          }
          return
        }
        if (sendTimeout) {
          clearTimeout(sendTimeout)
          sendTimeout = null
        }
        flushBufferedData()
        return
      }

      // If no timeout is pending, schedule a batched send
      if (!sendTimeout) {
        sendTimeout = setTimeout(flushBufferedData, flushIntervalMs - elapsed)
      }
    }
    term._wsDataHandler = onTermData
    term.on('data', onTermData)

    // Serial UI output (hex view lines, a view redraw, the byte cursor) is
    // the received bytes drawn another way, not new output: it goes out in
    // order with the data but around the log and the zmodem/xmodem parsers.
    // See TerminalSerial.show().
    const onUiData = function (data) {
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data)
      if (sendTimeout) {
        clearTimeout(sendTimeout)
        sendTimeout = null
      }
      // whatever was received before this goes first
      if (dataBuffer.length) {
        flushBufferedData()
      }
      if (ws.readyState === 1) {
        ws.send(chunk)
      }
    }
    term._wsUiHandler = onUiData

    // For serial terminals, register a raw data listener directly on the port to
    // feed binary XMODEM data to xmodemManager without rxLineEnding transformation.
    if (term.port) {
      const onPortData = function (rawData) {
        if (xmodemManager.isActive(pid)) {
          term.writeLog(rawData)
          xmodemManager.handleData(pid, rawData, term, ws)
        }
      }
      term._wsPortDataHandler = onPortData
      term.port.on('data', onPortData)
    }

    let onCloseCalled = false
    // How the pty / ssh channel ended. `null` until the backend reports it, and
    // it stays null when the connection dies without an exit status, which is
    // the renderer's cue that this was not a clean exit (#4629).
    let exitStatus = null
    function onTermExit (code, signal) {
      exitStatus = normalizeExitStatus(code, signal)
    }
    if (typeof term.on === 'function') {
      try {
        term.on('exit', onTermExit)
      } catch (_) {}
    }

    function onClose () {
      if (onCloseCalled) return
      onCloseCalled = true
      // Report the exit status while the socket can still carry it. The
      // tab decides between "the user ended this session" and "the
      // connection dropped" from this, not from the keystrokes it saw.
      if (typeof ws.s === 'function' && ws.readyState === 1) {
        try {
          clearTimeout(sendTimeout)
          flushBufferedData()
          ws.s(Object.assign({ action: 'session-exit' },
            exitStatus || normalizeExitStatus(null, null)))
        } catch (_) {}
      }
      // Detach this connection's listeners so a reconnect does not stack
      // duplicates on the reused term instance.
      if (typeof term.off === 'function') {
        try {
          term.off('exit', onTermExit)
        } catch (_) {}
      }
      if (term._wsDataHandler && typeof term.off === 'function') {
        try {
          term.off('data', term._wsDataHandler)
        } catch (_) {}
      }
      if (term._wsDataHandler === onTermData) {
        term._wsDataHandler = null
      }
      if (term._wsUiHandler === onUiData) {
        term._wsUiHandler = null
      }
      if (term._wsPortDataHandler && term.port) {
        try {
          term.port.removeListener('data', term._wsPortDataHandler)
        } catch (_) {}
        term._wsPortDataHandler = null
      }
      if (typeof term.off === 'function') {
        try {
          term.off('close', onClose)
          term.off('exit', onClose)
        } catch (_) {}
      }
      if (term._wsCloseHandler === onClose) {
        term._wsCloseHandler = null
      }
      // Cancel any pending batched send
      if (sendTimeout) {
        clearTimeout(sendTimeout)
        sendTimeout = null
      }
      // dataBuffer / outQueue 里未发出的字节不是「丢弃」：onTermData 一进来
      // 就已写进无损归档。连接已关，清队列只回收内存。
      dataBuffer.length = 0
      outQueue.length = 0
      clearInterval(flowTimer)
      if (credit.paused && canPause()) {
        term.resumeOutput()
      }
      const archived = archive.close()
      log.debug(`lossless output archived: ${archived.bytes}/${archived.producedBytes} bytes written/produced, lost=${archived.lostBytes}, parts=${archived.parts.length}, sha256=${archived.sha256}, error=${archived.error || 'none'}`)
      // Clean up zmodem session
      zmodemManager.destroySession(pid)
      // Clean up trzsz session
      trzszManager.destroySession(pid)
      // Clean up xmodem session
      xmodemManager.destroySession(pid)
      term.kill()
      log.debug('Closed terminal ' + pid)
      // Clean things up
      ws.close && ws.close()
      cleanup()
    }

    term._wsCloseHandler = onClose
    // node-pty on unix emits 'close' *before* 'exit', so a local session that
    // also listened to 'close' would report "no exit status" for a clean
    // `exit` and fall back to guessing. The pty's own 'exit' is the
    // authoritative end for a local session - node-pty guarantees it, with a
    // destroy timeout, even when the socket never closes.
    if (term.isLocal) {
      term.on('exit', onClose)
    } else {
      term.on('close', onClose)
    }

    ws.on('message', function (msg) {
      try {
        // Check if message is a zmodem or trzsz control message (JSON)
        if (typeof msg === 'string') {
          try {
            const parsed = JSON.parse(msg)
            if (parsed.action === 'zmodem-event') {
              zmodemManager.handleMessage(pid, parsed, term, ws)
              return
            }
            if (parsed.action === 'trzsz-event') {
              trzszManager.handleMessage(pid, parsed, term, ws)
              return
            }
            if (parsed.action === 'xmodem-event') {
              xmodemManager.handleMessage(pid, parsed, term, ws)
              return
            }
            if (parsed.action === flowProtocol.actions.ack) {
              credit = flowControl.applyAck(credit, parsed.n)
              if (credit.paused && !flowControl.shouldPause(credit)) {
                setPaused(false)
                drainOutQueue()
              }
              return
            }
            if (parsed.action === 'serial-event') {
              if (typeof term.serialEvent === 'function') {
                term.serialEvent(parsed, ws)
                  .catch(err => log.error('serial-event', err))
              }
              return
            }
            if (parsed.action === 'keepalive') {
              // #4628: this used to write '\n\r\x1b[K' into the PTY to wake
              // bash up so TMOUT would not log the user out. That is typing on
              // the user's behalf: the newline submits a half-typed command or
              // answers a `read`/confirmation prompt, and ESC[K survives in the
              // line buffer of any shell without readline (sh, dash, a serial
              // device CLI) to come back with the user's next Enter.
              // Nothing is written to the pty now. The renderer is told to run
              // a DSR round trip instead (attach-addon-custom.js
              // _startDsrProbe), which exercises the session without putting a
              // byte into the shell. Keeping the remote connection alive is
              // ssh2's job - keepaliveInterval is in the connect options
              // (session-ssh.js) - and the trade-off, accepted when fixing
              // #4628, is that a shell with TMOUT set is no longer woken up.
              ws.s({ action: 'keepalive-probe', pid })
              return
            }
          } catch (e) {
            // Not JSON, treat as regular terminal input
          }
        }
        // Let an active zmodem session observe Ctrl-C (transfer abort);
        // the keystroke itself is still written through untouched.
        zmodemManager.handleUserInput(pid, msg)
        term.write(msg)
      } catch (ex) {
        log.error(ex)
      }
    })

    ws.on('error', (err) => {
      log.error(err)
    })

    ws.on('close', onClose)
  })

  // sftp function
  app.ws('/sftp/:id', (ws, req) => {
    verify(req)
    // 独立 SFTP/FTP tab 只开 /sftp、/transfer 两条通道（没有 /terminals/:pid），
    // 这里不置位的话 2 分钟的孤儿兜底定时器会把正在使用的子进程整体 kill
    markConnected()
    wsDec(ws)
    const { id } = req.params
    ws.on('close', () => {
      onDestroySftp(id)
    })
    ws.on('message', (message) => {
      const msg = JSON.parse(message)
      const { action } = msg

      if (action === 'sftp-new') {
        const { id, terminalId, type } = msg
        const Cls = type === 'ftp' ? Ftp : Sftp
        sftp(id, new Cls({
          uid: id,
          terminalId,
          type
        }))
      } else if (action === 'sftp-func') {
        const { id, args, func, uid } = msg
        const inst = sftp(id)
        if (inst) {
          if (!instSftpKeys.includes(func) || typeof inst[func] !== 'function') {
            ws.s({
              id: uid,
              error: {
                message: 'invalid sftp function: ' + func,
                stack: ''
              }
            })
            return
          }
          inst[func](...args)
            .then(data => {
              ws.s({
                id: uid,
                data
              })
            })
            .catch(err => {
              ws.s({
                id: uid,
                error: {
                  message: err.message,
                  stack: err.stack
                }
              })
            })
        }
      } else if (action === 'sftp-destroy') {
        const { id } = msg
        ws.close()
        onDestroySftp(id)
      }
    })
    // end
  })

  // transfer function
  app.ws('/transfer/:id', (ws, req) => {
    verify(req)
    markConnected()
    wsDec(ws)
    const { id } = req.params
    const { sftpId } = req.query

    ws.on('close', () => {
      onDestroyTransfer(id, sftpId)
    })

    ws.on('message', (message) => {
      const msg = JSON.parse(message)
      const { action } = msg

      if (action === 'transfer-new') {
        const { sftpId, id, isFtp } = msg
        const session = sftp(sftpId)
        const encode = session.initOptions?.encode || 'utf8'
        const opts = Object.assign({}, msg, {
          sftp: session.sftp,
          conn: session.client,
          ftpSession: isFtp ? session : null,
          sftpId,
          ws,
          encode
        })
        const Cls = isFtp ? FtpTransfer : Transfer
        transfer(id, sftpId, new Cls(opts))
      } else if (action === 'transfer-func') {
        const { id, func, args, sftpId } = msg
        if (func === 'destroy') {
          return onDestroyTransfer(id, sftpId)
        }
        if (!transferKeys.includes(func)) {
          return
        }
        const tr = transfer(id, sftpId)
        if (!tr || typeof tr[func] !== 'function') {
          return
        }
        tr[func](...args)
      }
    })
    // end
  })
}

// Add a process message handler instead
process.on('message', async (message) => {
  if (message.type === 'common') {
    const msg = message.data
    const { action, id, body } = msg

    let promise

    const ws = {
      s: (data) => {
        process.send({
          type: 'common',
          data
        })
      },
      once: (callack, id) => {
        const func = (arg) => {
          if (id === arg.id) {
            callack(arg)
            process.removeListener('message', func)
          }
        }
        process.on('message', func)
        // a prompt can be taken back before it is answered; without this the
        // listener (and the session object it closes over) would stay forever
        return () => process.removeListener('message', func)
      }
    }

    if (action === 'create-terminal') {
      promise = createTerm(body, ws)
    } else if (action === 'test-terminal') {
      promise = testTerm(body, ws)
    } else if (action === 'manage-ssh-tunnel') {
      promise = manageTunnel(body)
    } else if (action === 'resize-terminal') {
      promise = resize(body)
    } else if (action === 'toggle-terminal-log') {
      promise = toggleTerminalLog(body)
    } else if (action === 'toggle-terminal-log-timestamp') {
      promise = toggleTerminalLogTimestamp(body)
    } else if (action === 'set-terminal-log-path') {
      promise = setTerminalLogPath(body)
    } else if (action === 'start-terminal-log-file') {
      promise = startTerminalLogFile(body)
    } else if (action === 'run-cmd') {
      promise = runCmd(body)
    } else if (action === 'exec-cmd') {
      promise = execCmd(body)
    } else if (action === 'tunnel-op') {
      promise = tunnelOp(body)
    }

    const result = await promise
      .then(r => {
        return {
          id,
          data: r
        }
      })
      .catch(err => {
        log.error('common message error', err)
        return {
          id,
          error: {
            message: err.message,
            stack: err.stack
          }
        }
      })

    // Send the result back to the parent process
    process.send(result)
  }
})

const runServer = function () {
  return new Promise((resolve, reject) => {
    const server = app.listen(wsPort, electermHost, () => {
      log.info('session server', 'runs on', electermHost, wsPort)
      resolve()
    })
    // a listen failure used to become an uncaughtException, leaving the parent
    // process waiting on serverInited forever (the terminal tab just hung).
    // express-ws also re-emits the http server's errors on its WebSocketServer,
    // and an unhandled 'error' there throws before the 'error' listener on the
    // http server runs -- so both need one.
    server.on('error', reject)
    const wss = app.getWss && app.getWss()
    if (wss) {
      wss.on('error', reject)
    }
  })
}

async function main () {
  try {
    await runServer()
  } catch (err) {
    log.error('session server', 'failed to listen on', `${electermHost}:${wsPort}`, err.message)
    try {
      process.send({
        serverInited: false,
        error: { message: err.message, code: err.code }
      })
    } catch (e) {}
    setTimeout(() => process.exit(1), 100)
    return
  }
  process.send({ serverInited: true })
}

main()

let cleanupCalled = false
function cleanup () {
  if (cleanupCalled) return
  cleanupCalled = true
  cleanAllSessions()
  setTimeout(() => {
    process.exit(0)
  }, 2000)
}

// Self-terminate if the parent process IPC channel disconnects (e.g. Electron crashes/restarts)
// Without this, child processes become orphans and accumulate in memory
process.on('disconnect', () => {
  log.warn('session-server: parent IPC disconnected, terminating')
  cleanup()
})

// Self-terminate if no WebSocket connects within 2 minutes of server start
// This handles the case where the frontend unmounts before the WebSocket is established
const noConnectionTimer = setTimeout(() => {
  if (!firstWsConnected) {
    log.warn('session-server: no WS connection within 2min timeout, terminating')
    cleanup()
  }
}, 120000)
if (noConnectionTimer.unref) noConnectionTimer.unref()

process.on('uncaughtException', (err) => {
  log.error('uncaughtException', err)
  cleanup()
})
process.on('unhandledRejection', (err) => {
  log.error('unhandledRejection', err)
  cleanup()
})

process.on('SIGTERM', cleanup)
