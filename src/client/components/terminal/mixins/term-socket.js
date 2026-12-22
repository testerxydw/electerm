import { pick } from 'lodash-es'
import clone from '../../../common/to-simple-obj.js'
import deepCopy from 'json-deep-copy'
import {
  statusMap,
  typeMap,
  isWin,
  isMac,
  terminalSerialType
} from '../../../common/constants.js'
import getProxy from '../../../common/get-proxy.js'
import { credentialsFromProvider, connectedToProvider } from '../../../common/credential-provider.jsx'
import { credentialOptions } from '../../../common/credential-provider-utils.js'
import { refs, sharedSshRequests } from '../../common/ref.js'
import { createTerm, resizeTerm } from '../terminal-apis.js'
import { ZmodemClient } from '../zmodem-client.js'
import { TrzszClient } from '../trzsz-client.js'
import { XmodemClient } from '../xmodem-client.js'
import { loadAttachAddon, loadWebLinksAddon } from '../xterm-loader.js'
import { isTerminalReport } from '../attach-addon-custom.js'
import { openTerminalSocket, releaseSession } from '../terminal-transport.js'
import {
  createHighlightOpts,
  createHighlightAddon
} from '../highlight-track-controller.js'
import { activeKeywords } from '../../../common/keyword-groups.js'
import { focusTerminalUnlessSearching } from '../terminal-render-recovery.mjs'
import {
  createTerminalReloadState,
  getAlternateBufferSnapshot,
  shouldCaptureTerminalReloadState
} from '../ssh-reload-state.js'
import {
  needsInteractiveInput,
  clearNeedsInteractiveInput
} from '../interactive-prompt-state.js'
import { decideSessionEnd } from '../session-end.js'
import { openBookmarkSession } from '../../../common/bookmark-password.js'
import getSourceBookmark from '../../../common/get-source-bookmark.js'
import { serialEncoding } from '../../bookmark-form/common/encodes.js'

function isPassiveMouseMotion (data) {
  // Motion without buttons is 35 plus Shift, Alt or Ctrl. The default
  // binary encoding adds 32 to each byte, SGR sends decimal parameters.
  if (data instanceof Uint8Array) {
    return data.length === 6 && data[0] === 27 && data[1] === 91 && data[2] === 77 &&
      ((data[3] - 32) & ~28) === 35
  }
  if (typeof data !== 'string' || !data.startsWith('\x1b[<')) return false
  const match = /^(\d+);\d+;\d+M$/.exec(data.slice(3))
  return match && (Number(match[1]) & ~28) === 35
}

// Expands \n \t \r \\ and \xHH hex byte escapes, used to let users type
// control bytes (e.g. \x01 = Ctrl+A) in the serial "closeSequence" field.
function expandCloseSequence (text) {
  let result = ''
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && i + 1 < text.length) {
      const next = text[i + 1]
      if (next === 'n') {
        result += '\n'
        i++
      } else if (next === 't') {
        result += '\t'
        i++
      } else if (next === 'r') {
        result += '\r'
        i++
      } else if (next === '\\') {
        result += '\\'
        i++
      } else if (next === 'x' && /^[0-9a-fA-F]{2}$/.test(text.slice(i + 2, i + 4))) {
        result += String.fromCharCode(parseInt(text.slice(i + 2, i + 4), 16))
        i += 3
      } else {
        result += text[i]
      }
    } else {
      result += text[i]
    }
  }
  return result
}

/**
 * Session lifecycle: opening the pty/ssh session over its websocket, error
 * and reconnect handling, input broadcast, and the screen snapshot used to
 * restore a shell session (ssh, local, telnet, serial) after a reload.
 */
export const socketMixin = {
  buildWsUrl (port) {
    const { host, tokenElecterm } = this.props.config
    const { id } = this.props.tab
    if (window.et.buildWsUrl) {
      return window.et.buildWsUrl(
        host,
        port,
        tokenElecterm,
        id
      )
    }
    return `ws://${host}:${port}/terminals/${id}?token=${tokenElecterm}`
  },

  async remoteInit (term = this.term) {
    this.fileSessionLifetime?.abort()
    this.remoteInitAttempt = (this.remoteInitAttempt || 0) + 1
    const attempt = this.remoteInitAttempt
    const isCurrent = () => !this.onClose && this.remoteInitAttempt === attempt
    this.oscTitleStopped = false
    this.setState({
      loading: true,
      terminalError: null,
      sessionStopped: false
    })
    const { cols, rows } = term
    const { config } = this.props
    const { logName } = this.props
    const tab = window.store.applyProfileToTabs(deepCopy(this.props.tab || {}))
    const {
      srcId, from = 'bookmarks',
      type,
      term: terminalType,
      displayRaw,
      id
    } = tab
    const termType = type
    const extra = this.props.sessionOptions
    // A fresh attempt: any "needs input" mark belongs to the previous one.
    clearNeedsInteractiveInput(id)
    // Determine if this is a local terminal (no host)
    const isLocalType = !tab.host
    // Build exec settings: only for local type, prefer tab settings over config
    let execOpts = {}
    let execPropName = 'execLinux'
    if (isWin) {
      execPropName = 'execWindows'
    } else if (isMac) {
      execPropName = 'execMac'
    }
    if (isLocalType) {
      // Check flat properties on tab first (bookmark data), then fall back to config
      if (tab[execPropName]) {
        // Use bookmark's exec setting directly
        execOpts = {
          [execPropName]: tab[execPropName],
          [`${execPropName}Args`]: tab[`${execPropName}Args`] || []
        }
      } else if (config[execPropName]) {
        // Use global config exec settings
        execOpts = {
          [execPropName]: config[execPropName],
          [`${execPropName}Args`]: config[`${execPropName}Args`] || []
        }
      }
    }
    const keepaliveInterval = tab.keepaliveInterval || config.keepaliveInterval
    // Remember which executable this session actually spawned (profile- and
    // bookmark-applied). `cd()` in term-attach needs the same answer to pick
    // CMD vs PowerShell syntax; the global setting alone is not enough.
    this.localShell = execOpts[execPropName] || ''
    const opts = clone({
      cols,
      rows,
      term: terminalType || config.terminalType,
      saveTerminalLogToFile: config.saveTerminalLogToFile,
      ...tab,
      ...extra,
      ...execOpts,
      logName,
      sessionLogPath: this.state.logPath,
      ...pick(config, [
        'addTimeStampToTermLog',
        'keepaliveCountMax',
        'keyword2FA',
        'debug'
      ]),
      keepaliveInterval,
      tabId: id,
      uid: id,
      srcTabId: tab.id,
      termType,
      readyTimeout: config.sshReadyTimeout,
      proxy: getProxy(tab, config),
      type: tab.host
        ? typeMap.remote
        : typeMap.local
    })
    // Renderer-only state can contain a large serialized screen and must not
    // cross the process boundary as part of the SSH connection options.
    delete opts._reloadState
    delete opts.runScripts
    if (termType === terminalSerialType) {
      opts.encode = serialEncoding(this.props.tab.encode)
    }
    if (isLocalType) {
      // The local pty is spawned in this directory (server/session-local.js),
      // so the bookmark value - and, when the bookmark has none, the global
      // "start directory: local" setting - has to reach the server (#4737).
      opts.startDirectoryLocal = tab.startDirectoryLocal ||
        config.startDirectoryLocal ||
        ''
    }
    // upstream 新增：SSH 连接复用（shareFrom）
    const liveTab = window.store.tabs.find(t => t.id === id)
    const source = sharedSshRequests.get(liveTab)
    sharedSshRequests.delete(liveTab)
    this.sshShareToken = null
    // Only the explicit tab menu action can request a shared connection.
    delete opts.shareFrom
    if (source) {
      opts.shareFrom = source
    } else {
      // HEAD: 无共享请求时走凭据提供者获取密码
      this.credentials = await credentialsFromProvider(tab)
      if (!isCurrent()) return
      Object.assign(opts, credentialOptions(this.credentials, tab.type))
    }
    const isAutoReconnect = !source && !!(tab.autoReConnect && this.props.config.autoReconnectTerminal)
    const desktop = !!window.et.openSessionSocket
    // Port output can follow the open acknowledgement immediately. Have
    // xterm's lazy attach dependency ready before starting the session.
    if (desktop && opts.enableSsh !== false) await loadAttachAddon()
    if (!isCurrent()) return
    const openSocket = session => openTerminalSocket(session, window.et, port => this.buildWsUrl(port))
    if (desktop && opts.enableSsh === false) this.fileSessionLifetime = new AbortController()
    const r = await openBookmarkSession(opts, window.store, () => createTerm(opts, this.fileSessionLifetime?.signal))
      .catch(err => {
        // HEAD: isCurrent 守卫防止过期连接错误覆盖新连接；upstream: sharedOpenFailed 标记供共享连接场景使用
        if (!isAutoReconnect) {
          this.sharedOpenFailed = !!source
          if (isCurrent()) {
            const text = err.message
            this.handleError({ message: text, from, srcId })
          }
        }
      })
    // Guard: a newer attempt or unmount won while createTerm was pending.
    // The child process is already running; connect briefly to trigger its cleanup.
    if (!isCurrent()) {
      if (r?.attachToken) {
        releaseSession(r)
      } else if (r?.port) {
        try {
          const tmpSock = openSocket(r)
          tmpSock.onopen = () => tmpSock.close()
        } catch (_e) {}
      }
      return
    }
    if (typeof r === 'string' && r.includes('fail')) {
      return this.promote()
    }
    if (!r) {
      this.setState({ loading: false })
      if (isAutoReconnect && !needsInteractiveInput(id)) {
        this.scheduleAutoReconnect(3000)
        return
      }
      this.setStatus(statusMap.error)
      // The pane is dead even though the socket never opened. The notice itself
      // stays hidden while `terminalError` is set - the error alert is already
      // the message.
      this.setState({ sessionStopped: true })
      return
    }
    this.supportsLocalCwd = r.supportsLocalCwd === true
    this.port = r.port
    this.sessionEndpoint = r
    this.sshShareToken = r.shareToken
    if (!source) connectedToProvider(tab, this.credentials)
    refs.get('sftp-' + id)?.initData(id, r.port, r)
    term.pid = id
    this.pid = id
    if (opts.enableSsh === false) {
      this.setState({ loading: false })
      this.setStatus(statusMap.success)
      if (desktop) return
    }
    // A reused component (reload / auto reconnect) must not decide on the
    // previous session's exit status or the previous session's input line.
    this.clearUserTypeExit()
    this.resetTypedLine()
    this.sessionExit = null
    term.displayRaw = displayRaw
    // 本地双轨高亮：stream 轨的构造整体推迟到下方 createHighlightAddon
    // （重读最新 config + token 防串），此处不再提前挂 KeywordHighlighterAddon，
    // 否则同一次 init 会挂两份高亮。
    const socket = openSocket(r)
    socket.onclose = this.oncloseSocket
    socket.onerror = this.onerrorSocket
    this.socket = socket
    this.initSocketEvents()
    this.trackSessionExit(socket)
    this.term = term
    if (desktop) {
      socket.addEventListener('reattaching', () => {
        if (isCurrent() && this.socket === socket) this.setState({ reattaching: true })
      })
      socket.addEventListener('reattached', () => {
        if (isCurrent() && this.socket === socket) {
          this.setState({ reattaching: false })
          if (this.supportsLocalCwd) this.setLocalCwdFollow(this.props.sftpPathFollowSsh)
        }
      })
    }
    socket.onopen = async () => {
      // attach addon is a dynamic import too — report a failed chunk fetch
      // instead of leaving an unhandled rejection behind
      try {
        await this.initAttachAddon()
        if (!isCurrent() || this.socket !== socket || socket.readyState !== WebSocket.OPEN) return
        if (this.supportsLocalCwd && this.props.sftpPathFollowSsh) this.setLocalCwdFollow(true)
        this.startupQueue.runInitScript(opts[execPropName])
        if (opts.enableSsh !== false) {
          this.setStatus(statusMap.success)
          // First focus follows the React commit that enables xterm input.
          this.setState({ loading: false }, () => {
            // A settings field may have taken focus while the connection opened.
            if (!window.store.showModal && this.isActiveTerminal() && socket.readyState === WebSocket.OPEN) {
              focusTerminalUnlessSearching(term)
            }
          })
        }
      } catch (e) {
        if (!isCurrent() || this.socket !== socket || socket.readyState !== WebSocket.OPEN) return
        console.error(e)
        this.handleError({ message: e.message })
        socket.close()
      }
    }
    // term.onRrefresh(this.onRefresh)
    term.onResize(this.onResizeTerminal)
    // xterm 6.x exposes buffer change as a public event (IBufferNamespace.onBufferChange).
    // Previously this reached into the private _onBufferChange._listeners array.
    term.buffer.onBufferChange(this.onBufferChange)
    this.zmodemClient = new ZmodemClient(this)
    this.zmodemClient.init(socket)
    this.trzszClient = new TrzszClient(this)
    this.trzszClient.init(socket)
    this.xmodemClient = new XmodemClient(this)
    this.xmodemClient.init(socket)
    const WebLinksAddon = await loadWebLinksAddon()
    if (!isCurrent() || this.term !== term) return
    term.loadAddon(new WebLinksAddon(this.webLinkHandler))
    await this.initLocalPathLinks(term)
    if (!isCurrent() || this.term !== term) return
    // 仅在可见时 fit，隐藏标签跳过，避免 0 列损坏提示符。
    if (this.isElementVisible()) {
      this.fitAddon.fit()
    }
    // Force-send the current size now that `this.pid` is finally valid.
    // A resize may already have fired earlier (e.g. from the tab-becomes-
    // visible fit in componentDidUpdate, which can run before createTerm()
    // resolves) while this.pid was still undefined - the backend silently
    // drops resize calls for an unknown pid. If that earlier call already
    // updated term.cols/rows locally, xterm's resize() no-ops on the next
    // fit() (dims unchanged) and never fires onResize again, so the
    // backend pty would otherwise be stuck at its initial (possibly wrong)
    // size forever. Sending explicitly here, keyed off the real pid,
    // guarantees the remote pty/ssh channel is told the true current size.
    resizeTerm(this.pid, term.cols, term.rows)
    term.displayRaw = displayRaw
    // 双轨开关：默认走流式（default-setting.js 里 terminalDecorationHighlight: false，
    // 旧 config 无此键也视为 stream），显式 true 走渲染期 DecorationHighlightAddon。
    // 依据与实测见 doc/highlight-testing-log.md（deco 持续/满缓冲成本显著更高）。
    // 命中裁决同源（keyword-scan SSOT），两轨可随时切换。
    // 构造逻辑收口到 highlight-track-controller.js（SSOT）：componentDidUpdate
    // 里运行中切轨复用同一份，避免两处各写一份构造参数。
    // 建轨时刻重新读 props.config：上面捕获的 config 在 createTerm / WebSocket /
    // 动态 import 这两个 await 期间可能已变（用户这段时间切了轨或改了关键字），
    // 首轨必须落在最新配置上——否则 componentDidUpdate 那时还没有 highlightAddon，
    // 切轨分支会跳过，用户得再改一次才生效。
    // 关键字跳过被取消勾选的规则（off，见 keyword-groups.js）。
    const trackConfig = this.props.config
    const keywords = activeKeywords(trackConfig.keywords)
    // highlightOpts 从局部变量提升为实例字段，供后续切轨继续使用。
    this.highlightOpts = createHighlightOpts()
    // 保留同一个 tokenRef 对象并递增：若上一次会话还有在途切轨（异步 import 未回），
    // 让它过期，绝不把旧会话的 addon 挂到新会话的 term 上。
    if (!this.highlightSwitchTokenRef) {
      this.highlightSwitchTokenRef = { value: 0 }
    }
    this.highlightSwitchTokenRef.value++
    const highlightToken = this.highlightSwitchTokenRef.value
    // 新会话接管：在途切轨已因 token 递增作废，pending 由本会话复位
    this.highlightPending = false
    const highlightAddon = await createHighlightAddon(trackConfig, keywords, this.highlightOpts)
    if (!isCurrent() || this.term !== term || this.highlightSwitchTokenRef.value !== highlightToken) {
      highlightAddon?.dispose?.()
      return
    }
    this.highlightAddon = highlightAddon
    // 上游 per-session 高亮开关：createHighlightAddon 的 stream 轨走兼容签名
    // （不传第二参数），这里补上禁用回调，保证 config.disableKeywordHighlight 生效。
    if (highlightAddon) {
      highlightAddon.isHighlightDisabled = () => this.props.config.disableKeywordHighlight
    }
    term.loadAddon(highlightAddon)
  },

  handleError ({ message: errorMessage, from, srcId }) {
    this.setState({
      loading: false,
      terminalError: {
        message: errorMessage || 'Failed to create terminal session',
        from,
        srcId
      }
    })
  },

  handleEditBookmarkFromError () {
    const item = getSourceBookmark(this.state.terminalError, window.store)
    if (!item) {
      return
    }
    window.store.openBookmarkEdit(item)
  },

  // 合并口径（上游 629f73fa9 e676665f2 的 socket.send 包装 vs 本地 attach-addon-local
  // 单点扇出）：sendControl 取原生的 send（serial 控制命令直达设备，与上游一致）；
  // 输入镜像不在这里做 —— 本地广播扇出收敛在 attach-addon-local.js 的
  // sendToServer→_mirrorBroadcast（带密码期/OSC 应答/防环闸门），包装 socket.send
  // 会绕过这些闸门并把镜像打两次（addon onData 已发一份）。
  // Alt+V 粘贴图片的失效钩子照收：sendControl 之外的所有写入（含批量输入）
  // 都会改变输入行，焦点/光标上报除外。
  initSocketEvents () {
    const originalSend = this.socket.send
    this.sendControl = originalSend.bind(this.socket)
    this.socket.send = (data) => {
      // Call original send first
      const sent = originalSend.call(this.socket, data)
      if (sent === false) return
      // Keyboard input, quick commands and broadcast writes can all change
      // the line while SFTP is busy. Focus and cursor reports do not.
      if (this.invalidateImagePaste && data.length !== 0 && !isTerminalReport(data) && !isPassiveMouseMotion(data)) {
        this.invalidateImagePaste()
      }
      return sent
    }
  },

  setLocalCwdFollow (enabled) {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ action: 'follow-local-cwd', enabled }))
    }
  },

  /**
   * Capture the backend exit status before the socket closes, and apply the
   * upstream local-cwd follow messages (merged into the handler below).
   */
  trackSessionExit (socket) {
    socket.addEventListener('message', (ev) => {
      if (typeof ev.data !== 'string') {
        return
      }
      let msg
      try {
        msg = JSON.parse(ev.data)
      } catch (_e) {
        return
      }
      if (msg?.action === 'local-cwd') {
        if (this.socket === socket && this.supportsLocalCwd && this.props.sftpPathFollowSsh &&
            typeof msg.cwd === 'string' && msg.cwd.startsWith('/')) {
          this.setCwd(msg.cwd)
        }
        return
      }
      if (!msg || msg.action !== 'session-exit') {
        return
      }
      this.sessionExit = {
        known: msg.known === true,
        code: typeof msg.code === 'number' ? msg.code : null,
        signal: msg.signal || null
      }
    })
  },

  /**
   * Should this pane close now that its socket is gone?
   * Exit status is the authority for local ptys, where it describes the
   * process. An SSH server returns 0 for its own idle timeout too, so there
   * the submitted line has to explain the close as well - see
   * `session-end.js`.
   * @returns {{ close: boolean, reason: string }}
   */
  sessionEndDecision () {
    return decideSessionEnd({
      exitStatus: this.sessionExit,
      isSsh: this.isSsh(),
      userTypeExit: this.isUserTypeExit()
    })
  },

  onerrorSocket (err) {
    console.error('onerrorSocket', err)
  },

  oncloseSocket () {
    if (this.onClose || this.props.tab.enableSsh === false) {
      return
    }
    // The stopped pane may stay open, but its process status is no longer live.
    this.oscTitleStopped = true
    this.onOscTitleChange?.cancel()
    window.store.updateTab(this.props.tab.id, { oscTitle: undefined })
    this.setStatus(
      statusMap.error
    )
    if (this.sessionEndDecision().close) {
      return this.props.delTab(this.props.tab.id)
    }
    this.setState({ sessionStopped: true, viewPaused: false, loading: false, reattaching: false })
    const { autoReconnectTerminal } = this.props.config
    // A session that ended waiting for an interactive prompt can not come back
    // by itself: the retry would ask for the code again and time out again,
    // forever, stacking dead prompts over the window (#4634).
    if (autoReconnectTerminal && !needsInteractiveInput(this.props.tab.id)) {
      this.scheduleAutoReconnect(3000)
    }
  },

  scheduleAutoReconnect (delay = 3000) {
    clearTimeout(this.timers.reconnectTimer)
    clearInterval(this.timers.reconnectCountdown)
    const seconds = Math.round(delay / 1000)
    this.setState({ reconnectCountdown: seconds })
    let remaining = seconds
    this.timers.reconnectCountdown = setInterval(() => {
      remaining -= 1
      if (remaining <= 0) {
        clearInterval(this.timers.reconnectCountdown)
        this.timers.reconnectCountdown = null
      }
      this.setState({ reconnectCountdown: remaining <= 0 ? null : remaining })
    }, 1000)
    this.timers.reconnectTimer = setTimeout(() => {
      clearInterval(this.timers.reconnectCountdown)
      this.timers.reconnectCountdown = null
      this.setState({ reconnectCountdown: null })
      if (
        this.onClose ||
        !this.props.config.autoReconnectTerminal ||
        // re-checked here: the prompt may have been taken back while the
        // countdown was running, and its message races the socket close
        needsInteractiveInput(this.props.tab.id)
      ) {
        return
      }
      const reconnectCount = (this.props.tab.autoReConnect || 0) + 1
      this.props.reloadTab({ ...this.props.tab, autoReConnect: reconnectCount })
    }, delay)
  },

  handleCancelAutoReconnect () {
    clearTimeout(this.timers.reconnectTimer)
    clearInterval(this.timers.reconnectCountdown)
    this.timers.reconnectTimer = null
    this.timers.reconnectCountdown = null
    this.setState({ reconnectCountdown: null })
  },

  handleCancel () {
    const { id } = this.props.tab
    this.props.delTab(id)
  },

  /**
   * The two buttons on session-status-overlay. The shortcut versions in
   * shortcut-control.jsx act on the *active* tab; these act on this pane's own
   * tab, so a click can never hit a neighbour, and they go through the same
   * store calls (reloadTab captures the buffer for replay, delTab removes the
   * tab) as the shortcuts.
   */
  handleReloadStoppedSession () {
    this.handleCancelAutoReconnect()
    this.props.reloadTab(this.props.tab)
  },

  handleCloseStoppedSession () {
    this.props.delTab(this.props.tab.id)
  },

  /**
   * Manually triggered from the "exit gracefully" control in
   * session-control.jsx (serial tabs only). Writes the configured key
   * sequence (default \x01ky = Ctrl+A, k, y to kill a GNU screen window) to
   * the socket, waits a bit so the remote end (e.g. a Bluetooth console
   * adapter) can release cleanly, then closes the tab.
   */
  async exitGracefully () {
    const { tab } = this.props
    if (tab.type !== terminalSerialType) {
      return
    }
    if (!this.onClose && this.attachAddon?._sendData) {
      try {
        const data = expandCloseSequence(tab.closeSequence || '\\x01ky')
        if (data) {
          this.attachAddon._sendData(data)
        }
      } catch (err) {
        console.error('send close sequence failed', err)
      }
      const delay = Number(tab.closeSequenceDelay)
      await new Promise(resolve => setTimeout(resolve, Number.isFinite(delay) && delay >= 0 ? delay : 500))
    }
    this.props.delTab(tab.id)
  },

  getReloadState () {
    if (!shouldCaptureTerminalReloadState(this.props.tab, this.props.config)) {
      return undefined
    }
    let screen = ''
    try {
      screen = this.serializeAddon?.serialize({
        scrollback: this.term?.options.scrollback,
        excludeAltBuffer: true,
        excludeModes: true
      }) || ''
      // Full-screen programs use the alternate buffer. Replaying that buffer
      // as a terminal mode would trap the fresh shell in stale mouse/cursor
      // state, so preserve its visible text as a safe normal-buffer snapshot.
      const alternateScreen = getAlternateBufferSnapshot(this.term?.buffer.active)
      if (alternateScreen) {
        screen += `${screen ? '\r\n' : ''}${alternateScreen}`
      }
    } catch (e) {
      console.warn('Failed to serialize terminal before reload', e)
    }
    const cwd = this.cmdAddon?.getCwd() || this.props.tab._reloadState?.cwd || ''
    return createTerminalReloadState({ cwd, screen })
  },

  restoreReloadScreen (term) {
    const screen = this.props.tab._reloadState?.screen
    if (!screen) {
      return Promise.resolve()
    }
    return new Promise(resolve => {
      term.write(screen, () => {
        // The framebuffer has been replayed; do not keep a potentially large
        // duplicate string on the live tab. A later reload serializes afresh.
        delete this.props.tab._reloadState.screen
        resolve()
      })
    })
  }
}
