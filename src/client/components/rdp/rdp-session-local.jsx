import { PureComponent, createRef } from 'react'
import { createTerm } from '../terminal/terminal-apis'
import { graphicsTarget } from '../terminal/terminal-transport.js'
import deepCopy from 'json-deep-copy'
import { pick } from 'lodash-es'
import clone from '../../common/to-simple-obj'
import { handleErr } from '../../common/fetch'
import {
  statusMap
} from '../../common/constants'
import {
  EditOutlined,
  UploadOutlined,
  DownloadOutlined
} from '@ant-design/icons'
import {
  Select,
  Tooltip
} from 'antd'
import SwitchLabel from '../common/switch'
import RemoteSuspendSelect from '../common/remote-suspend-select'
import * as ls from '../../common/safe-local-storage'
import { isMac } from '../../common/platform'
import { getScancode } from './code-scan'
import { getRDCleanPathDetails, rdCleanPathText, negotiationText } from './rdp-errors'
import { logonSettings } from './rdp-logon'
import resolutions from './resolutions'
import { readClipboardAsync } from '../../common/clipboard'
import SessionShell from '../common/session-shell'
import { eventToRemotePos } from '../common/remote-pointer'
import {
  FALLBACK_DESKTOP,
  clampManualSize,
  isAutoRes,
  isNumericSize,
  resolveInitialSize,
  resolveScaleViewport
} from '../../common/remote-adapt'
import RemoteSuspend, { isTabActive } from '../../common/remote-suspend'
import HelpIcon from '../common/help-icon'
import Modal from '../common/modal'
import RdpCredForm from './rdp-cred-form'
import { credentialsFromProvider, connectedToProvider } from '../../common/credential-provider.jsx'
import { credentialOptions } from '../../common/credential-provider-utils.js'
import { FileTransferManager, createFileLogger } from './file-transfer'
import message from '../common/message'
import { showErrorModal } from '../common/error-modal'
import FileTransferPanel from './file-transfer-panel'
import './rdp.styl'

const { Option } = Select

// Whether the server paints the mouse cursor into the bitmap stream.
// false: the cursor is drawn locally (a CSS cursor on the canvas), so it moves
// at local input rate instead of waiting for pointer updates to come back
// through the graphics pipeline - which is the first thing that looks frozen
// on a busy remote desktop. The cost is that the cursor no longer changes
// shape per context (I-beam over text, resize handles, ...).
const ENABLE_SERVER_POINTER = false

// remembered per host, like the resolution and scale-viewport switches
const swapCtrlCmdLsKey = host => `rdp-swap-ctrl-cmd-${host}`

async function loadWasmModule () {
  if (window.ironRdp) return
  console.debug('[RDP-CLIENT] Loading IronRDP WASM module...')
  const mod = await import('ironrdp-wasm')
  window.ironRdp = {
    wasmInit: mod.default,
    wasmSetup: mod.setup,
    SessionBuilder: mod.SessionBuilder,
    DesktopSize: mod.DesktopSize,
    InputTransaction: mod.InputTransaction,
    DeviceEvent: mod.DeviceEvent,
    Extension: mod.Extension,
    ClipboardData: mod.ClipboardData
  }
  await window.ironRdp.wasmInit()
  window.ironRdp.wasmSetup('info')
  console.debug('[RDP-CLIENT] IronRDP WASM module loaded and initialized')
}

export default class RdpSession extends PureComponent {
  constructor (props) {
    const id = `rdp-reso-${props.tab.host}`
    // 三态读取：null = 从未设置过。从未设置（或历史存到了 res-auto 这种非数值
    // 值）一律走"自动（跟随窗口）"，用户显式选过的数值尺寸继续尊重
    const resObj = ls.getItemJSON(id, null)
    const autoRes = !isNumericSize(resObj)
    const initSize = autoRes
      ? FALLBACK_DESKTOP
      : clampManualSize(resObj)
    const scaleViewportId = `rdp-scale-view-${props.tab.host}`
    // 优先级（R3）：本机逐 host 记忆 > 书签字段（含 profile 合并）> 默认开
    const scaleViewport = resolveScaleViewport(
      ls.getItemJSON(scaleViewportId, null),
      window.store.applyProfile(deepCopy(props.tab || {})).scaleViewport
    )
    const swapCtrlCmd = ls.getItemJSON(swapCtrlCmdLsKey(props.tab.host), false)
    super(props)
    this.canvasRef = createRef()
    this.state = {
      loading: false,
      scaleViewport,
      swapCtrlCmd,
      autoRes,
      id: autoRes ? 'res-auto' : resObj.id,
      width: initSize.width,
      height: initSize.height,
      hasRemoteFiles: false,
      downloadCount: 0,
      uploadReady: false,
      transfer: null,
      transferOpen: false,
      showCredPrompt: false
    }
    // SessionShell 实测到的视口，首连尺寸由它决定。子组件先于父组件挂载，
    // 所以这里拿到的是 null —— 连接要等视口量到之后再发起（见 componentDidMount）
    this.viewSize = null
    this.session = null
    this.fileTransfer = null
    this.log = createFileLogger()
    // what the main process currently believes; see syncMenuShortcuts
    this._menuShortcutsIgnored = false
    this._suspendGuard = new RemoteSuspend({
      onSuspend: () => this._suspendRemote(),
      onResume: () => this._resumeRemote()
    })
  }

  componentDidMount () {
    // React 先跑子组件的 componentDidMount，SessionShell 的实测回调在父组件那一轮
    // 才发生（同一提交阶段内、同步）。挂到微任务等它跑完，首连位图尺寸才拿得到真实
    // 视口；直接同步调用会永远退化成 FALLBACK_DESKTOP，"跟随窗口"名存实亡。
    Promise.resolve().then(() => {
      if (this._unmounting) {
        return
      }
      this.remoteInit()
    })
    this._suspendGuard.update(isTabActive(this.props))
  }

  // 隐藏的 tab 只是 display:none，组件不卸载：RDP 的 WASM 解码循环与整帧位图
  // 会一直为看不见的画面付费。切走超过宽限期就断掉（服务器端 ws close 会
  // 收掉子进程），回切时按 handleReInit 同口径重连。
  _suspendRemote = () => {
    this.cleanup()
    this._releaseCanvas()
  }

  _resumeRemote = () => {
    if (this._unmounting || this.session) {
      return
    }
    this.remoteInit()
  }

  componentWillUnmount () {
    // 主动卸载时不再把会话结束误判为连接失败
    this._unmounting = true
    this._suspendGuard.stop()
    this.cleanup()
    this._releaseCanvas()
  }

  // RDP 的帧缓冲直接画在这张 canvas 上；脱离文档后 backing store 要等 GC 才
  // 归还，显式归零可以把显存/位图立刻还给系统。卸载与原地重连共用这一份，
  // 否则每重连一次就多滞留一帧位图。
  _releaseCanvas = () => {
    const canvas = this._canvasEl
    if (canvas && canvas.width && canvas.height) {
      canvas.width = 0
      canvas.height = 0
    }
    this._canvasEl = null
  }

  cleanup = () => {
    this.channelLifetime?.abort()
    // a closed/reloaded tab must not leave the app menu ignoring its shortcuts
    this.setMenuShortcutsIgnored(false)
    if (this.session) {
      try {
        this.session.shutdown()
      } catch (e) {
        this.log(`session.shutdown() error: ${e.message}`, 'error')
      }
      // 注意：不能在这里 free()。Rust 侧 run() 的 future 还在借用该会话，
      // 提前释放会 use-after-free；free 统一放在 run() 结束后的 finally 里
      this.session = null
    }
    if (this.fileTransfer) {
      this.fileTransfer.cleanup()
      this.fileTransfer = null
    }
  }

  runInitScript = () => { }

  // fullscreen always fills the screen, the per tab setting only applies
  // windowed; the switch is not reachable in fullscreen anyway
  getFit = () => {
    return !!this.props.fullscreen || !!this.state.scaleViewport
  }

  // 视口实测回调。本批次只把它用作"首连位图尺寸"的依据：
  // 已连上时不去改 canvas 属性（写 canvas.width 会重分配 backing store 并清屏，
  // 画面会白一下），运行中重谈分辨率属于批次 C。
  handleViewportResize = (width, height) => {
    this.viewSize = { width, height }
    if (this.session || !this.state.autoRes) {
      return
    }
    const size = resolveInitialSize({
      measured: this.viewSize,
      manual: null
    })
    if (size.width !== this.state.width || size.height !== this.state.height) {
      this.setState({
        width: size.width,
        height: size.height
      })
    }
  }

  // 首连尺寸：手选数值尺寸优先，否则取实测视口（夹到上限），都量不到时用占位值
  resolveConnectSize = () => {
    const { autoRes, width, height } = this.state
    return resolveInitialSize({
      measured: this.viewSize,
      manual: autoRes ? null : { width, height }
    })
  }

  setStatus = status => {
    const id = this.props.tab?.id
    this.props.editTab(id, {
      status
    })
  }

  buildWsUrl = (port, type = 'rdp', extra = '') => {
    const { host, tokenElecterm } = this.props.config
    const { id } = this.props.tab
    if (window.et.buildWsUrl) {
      return window.et.buildWsUrl(
        host,
        port,
        tokenElecterm,
        id,
        type,
        extra
      )
    }
    return `ws://${host}:${port}/${type}/${id}?token=${tokenElecterm}${extra}`
  }

  /**
   * @param {object} [credOverride] user name and password from the form
   */
  remoteInit = async (credOverride) => {
    this.channelLifetime?.abort()
    const lifetime = this.channelLifetime = new AbortController()
    this.setState({
      loading: true
    })
    const { config } = this.props
    const { id } = this.props
    const tab = {
      ...window.store.applyProfileToTabs(deepCopy(this.props.tab || {})),
      ...credOverride
    }
    // a bookmark that asks a password manager for its password, when it has
    // none saved (without NLA only the user name is used, see rdp-logon.js)
    if (!credOverride) {
      this.credentials = await credentialsFromProvider(tab)
      if (lifetime.signal.aborted) return
      Object.assign(tab, credentialOptions(this.credentials, 'rdp'))
    }
    // keep resolved credentials for the connect-time prompt
    this.tab = tab
    // a new entry: ask for user name and password first
    if (!tab.username || (!credOverride && this.credentials?.newEntry)) {
      this.setState({
        loading: false,
        showCredPrompt: true
      })
      return
    }
    const {
      type,
      term: terminalType
    } = tab
    const opts = clone({
      term: terminalType || config.terminalType,
      tabId: id,
      uid: tab.id,
      srcTabId: tab.id,
      termType: type,
      ...tab
    })

    if (lifetime.signal.aborted) return
    const r = await createTerm(opts, lifetime.signal)
      .catch(err => {
        if (!lifetime.signal.aborted) handleErr({ message: err.message })
      })
    if (lifetime.signal.aborted) return
    if (!r) {
      this.setState({ loading: false })
      this.setStatus(statusMap.error)
      return
    }
    // 关闭 tab 发生在 createTerm 的异步窗口里：componentWillUnmount 已跑过，
    // 这里继续建连只会留下无人关闭的连接（子进程没有 ws 时由 noConnectionTimer 兜底）
    if (this._unmounting) {
      return
    }

    const {
      pid, port
    } = r
    this.pid = pid

    const { width, height } = this.resolveConnectSize()

    try {
      await loadWasmModule()
    } catch (e) {
      if (lifetime.signal.aborted) return
      lifetime.abort()
      this.log(`Failed to load WASM module: ${e.message}`, 'error')
      this.setState({ loading: false })
      this.setStatus(statusMap.error)
      return
    }
    if (this._unmounting) {
      return
    }

    if (lifetime.signal.aborted) return
    const proxyAddress = graphicsTarget(r, 'rdp', { width, height },
      () => this.buildWsUrl(port, 'rdp', `&width=${width}&height=${height}`))
    this.setStatus(statusMap.success)

    const mode = logonSettings(tab)

    try {
      const canvas = this.canvasRef.current
      if (!canvas) {
        this.log('Canvas ref not available', 'error')
        this.setState({ loading: false })
        return
      }
      this._canvasEl = canvas

      const rdpHost = tab.host
      const rdpPort = tab.port || 3389
      const destination = `${rdpHost}:${rdpPort}`
      const username = tab.username || ''
      const { password } = mode

      const desktopSize = new window.ironRdp.DesktopSize(width, height)
      // NLA only when the bookmark asks for it; without it the server is not
      // authenticated, so logonSettings drops the password (rdp-logon.js)
      this.nla = mode.nla
      const enableCredsspExt = new window.ironRdp.Extension('enable_credssp', mode.nla)
      // Unknown extensions are ignored by older wasm builds, so this is safe to
      // pass unconditionally.
      const pointerExt = new window.ironRdp.Extension('enable_server_pointer', ENABLE_SERVER_POINTER)

      const builder = new window.ironRdp.SessionBuilder()
      builder.username(username)
      builder.password(password)
      if (tab.domain) {
        builder.serverDomain(tab.domain)
      }
      builder.destination(destination)
      builder.proxyAddress(proxyAddress)
      builder.authToken('none')
      builder.desktopSize(desktopSize)
      builder.renderCanvas(canvas)
      builder.extension(enableCredsspExt)
      builder.extension(pointerExt)

      this.fileTransfer = new FileTransferManager(
        () => this.session,
        this.log,
        (transfer) => {
          const files = transfer.downloads.filter(f =>
            f.status === 'ready' || f.status === 'error'
          )
          this.setState({
            transfer,
            hasRemoteFiles: files.length > 0,
            downloadCount: files.length,
            uploadReady: transfer.uploads.some(f =>
              f.status === 'offering' || f.status === 'ready' || f.status === 'active'
            )
          })
        },
        readClipboardAsync
      )

      const fileTransferExtensions = this.fileTransfer.createExtensions()
      fileTransferExtensions.forEach((ext) => {
        builder.extension(ext)
      })

      builder.remoteClipboardChangedCallback((clipboardData) => {
        try {
          if (!lifetime.signal.aborted) this.fileTransfer?.remoteClipboardChanged(clipboardData)
        } catch (e) {
          this.log(`Clipboard error: ${e.message}`, 'error')
        }
      })

      builder.forceClipboardUpdateCallback(() => {
        if (!lifetime.signal.aborted) this.syncLocalToRemote(true)
      })

      builder.setCursorStyleCallbackContext(canvas)
      builder.setCursorStyleCallback(function (style) {
        canvas.style.cursor = style || 'default'
      })

      const connectedSession = await builder.connect()
      if (lifetime.signal.aborted || this._unmounting || this.channelLifetime !== lifetime) {
        this.fileTransfer?.cleanup()
        this.fileTransfer = null
        connectedSession.shutdown()
        try {
          await connectedSession.run()
        } catch (_) {}
        try {
          connectedSession.free()
        } catch (e) {
          this.log(`session.free() error: ${e.message}`, 'error')
        }
        return
      }
      this.session = connectedSession
      // logged on with a password typed in the form: save or offer it; only
      // NLA proves it, without NLA it is not even sent
      if (credOverride?.password && mode.nla) {
        connectedToProvider(tab, this.credentials, {
          username: tab.username,
          password: credOverride.password
        })
      }

      const ds = this.session.desktopSize()

      canvas.width = ds.width
      canvas.height = ds.height

      this.setState({
        loading: false,
        // 自动模式下把画布属性对齐到服务端实际给出的尺寸，
        // 否则 render 里的 width/height 与真位图不一致，指针落点会偏
        width: ds.width,
        height: ds.height
      })

      canvas.focus()

      const session = this.session
      session.run().then((info) => {
        this.log(`Session ended: ${info.reason()}`, 'info')
        this.onSessionEnd(session)
      }).catch((e) => {
        // 原地重连（handleReInit / onCredSubmit）会 shutdown 旧会话，旧 run()
        // 迟到的 reject 不是新连接的失败，弹错误窗会把用户误导成"连不上"
        if (this._unmounting || this.session !== session) {
          return
        }
        this.showError(e)
        this.onSessionEnd(session)
      }).finally(() => {
        // run() 结束（正常结束或被 shutdown 打断）后才能安全释放 Rust 侧会话内存，
        // 否则 close 后这段 WASM 堆要等 GC 的 FinalizationRegistry 才还
        try {
          session.free()
        } catch (e) {
          this.log(`session.free() error: ${e.message}`, 'error')
        }
      })
    } catch (e) {
      if (lifetime.signal.aborted) return
      lifetime.abort()
      this.showError(e)
      this.setState({
        loading: false,
        // let the user retry with different credentials on auth failure
        showCredPrompt: this.isAuthError(e) ? true : this.state.showCredPrompt
      })
      this.setStatus(statusMap.error)
    }
  }

  formatError = (e) => {
    if (e && typeof e === 'object' && '__wbg_ptr' in e) {
      try {
        const kindNames = {
          0: 'General',
          1: 'WrongPassword',
          2: 'LogonFailure',
          3: 'AccessDenied',
          4: 'RDCleanPath',
          5: 'ProxyConnect',
          6: 'NegotiationFailure'
        }
        const kind = e.kind ? e.kind() : 'Unknown'
        const bt = e.backtrace ? e.backtrace() : ''
        return `[${kindNames[kind] || kind}] ${bt}`
      } catch (_) { }
    }
    return e?.message || e?.toString() || String(e)
  }

  // WrongPassword(1) / LogonFailure(2)
  isAuthError = (err) => {
    if (err && typeof err === 'object' && '__wbg_ptr' in err && err.kind) {
      try {
        const kind = err.kind()
        return kind === 1 || kind === 2
      } catch (_) { }
    }
    return false
  }

  // map known IronErrorKind codes to a user-friendly message
  errText = (err) => {
    if (this.isAuthError(err)) {
      return window.translate('loginFail') + ` (${this.formatError(err)})`
    }
    const { host, port = 3389 } = this.props.tab || {}
    return rdCleanPathText(getRDCleanPathDetails(err), host, port) ||
      negotiationText(err, this.nla !== false) ||
      this.formatError(err)
  }

  // stays until closed: a connect can fail after a 20s timeout, when
  // nobody looks at a toast any more
  showError = (err) => {
    const text = this.errText(err)
    this.log(`Connection failed: ${this.formatError(err)}`, 'error')
    // 连接失败含堆栈/凭据错误详情，走统一错误弹窗（带一键复制）而非瞬态 toast；
    // 上游 rdp-errors 的诊断文本已合入 errText，本弹窗即其展示载体
    showErrorModal({ error: text })
  }

  onCredSubmit = (res) => {
    this.setState({
      showCredPrompt: false
    })
    // tear down the failed attempt before reconnecting
    this.cleanup()
    // reconnect with the provided credentials, not persisted to the bookmark
    this.remoteInit(res)
  }

  onCredCancel = () => {
    this.setState({
      showCredPrompt: false
    })
    this.setStatus(statusMap.error)
  }

  renderCredPrompt = () => {
    const {
      showCredPrompt
    } = this.state
    if (!showCredPrompt) {
      return null
    }
    const confirmProps = {
      title: window.translate('credentialsRequired'),
      footer: null,
      open: true,
      onCancel: this.onCredCancel
    }
    return (
      <Modal
        {...confirmProps}
      >
        <RdpCredForm
          initialValues={pick(this.tab, ['username', 'password'])}
          handleFinish={this.onCredSubmit}
        />
      </Modal>
    )
  }

  syncLocalToRemote = (initial = false) => {
    return this.fileTransfer?.syncClipboard(initial).catch(e => {
      this.log(`Local clipboard sync error: ${e.message}`, 'error')
    })
  }

  onSessionEnd = (session) => {
    // 忽略两类误报：
    // ① 卸载时主动 session.shutdown() 触发的结束；
    // ② 旧会话实例的迟到结束事件（重连已建新会话，连接实际仍活着）。
    // 二者都会让实际未断开的会话被标记 error，从而在 tab 上冒出重连按钮。
    if (this._unmounting) return
    if (session && this.session !== session) return
    this.session = null
    if (this.fileTransfer) {
      this.fileTransfer.cleanup()
      this.fileTransfer = null
    }
    this.setState({
      transfer: null,
      transferOpen: false,
      hasRemoteFiles: false,
      downloadCount: 0,
      uploadReady: false
    })
    this.setStatus(statusMap.error)
  }

  setupInputHandlers = () => {
    const canvas = this.canvasRef.current
    if (!canvas || this._inputHandlersSetup) return
    this._inputHandlersSetup = true

    canvas.addEventListener('keydown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      if (!this.session) return
      const scancode = this.getScancode(e.code)
      if (scancode === null) return
      try {
        const event = window.ironRdp.DeviceEvent.keyPressed(scancode)
        const tx = new window.ironRdp.InputTransaction()
        tx.addEvent(event)
        this.session.applyInputs(tx)
      } catch (err) {
        this.log(`Key press error: ${err.message}`, 'error')
      }
    })

    canvas.addEventListener('keyup', (e) => {
      e.preventDefault()
      e.stopPropagation()
      if (!this.session) return
      const scancode = this.getScancode(e.code)
      if (scancode === null) return
      try {
        const event = window.ironRdp.DeviceEvent.keyReleased(scancode)
        const tx = new window.ironRdp.InputTransaction()
        tx.addEvent(event)
        this.session.applyInputs(tx)
      } catch (err) {
        this.log(`Key release error: ${err.message}`, 'error')
      }
    })

    // Coalesce mouse moves to at most one per animation frame. A high polling
    // rate mouse otherwise produces far more input transactions than the
    // session loop can drain, and every one of them competes with the frames
    // coming back from the server.
    let pendingMousePos = null
    let mouseRafId = null

    const flushMouseMove = () => {
      mouseRafId = null
      const pos = pendingMousePos
      pendingMousePos = null
      if (!pos || !this.session) return
      try {
        const event = window.ironRdp.DeviceEvent.mouseMove(pos.x, pos.y)
        const tx = new window.ironRdp.InputTransaction()
        tx.addEvent(event)
        this.session.applyInputs(tx)
      } catch (err) {
        // suppress frequent mouse errors
      }
    }

    // A click must land where the user actually is, not at the last frame's
    // position.
    const flushMouseMoveNow = () => {
      if (mouseRafId !== null) {
        window.cancelAnimationFrame(mouseRafId)
        flushMouseMove()
      }
    }

    canvas.addEventListener('mousemove', (e) => {
      if (!this.session) return
      // the canvas is rendered with object-fit: contain, so the pointer has
      // to be mapped through the real surface rect (see remote-pointer.js)
      pendingMousePos = eventToRemotePos(
        e,
        canvas,
        canvas.width,
        canvas.height
      )
      if (mouseRafId === null) {
        mouseRafId = window.requestAnimationFrame(flushMouseMove)
      }
    })

    canvas.addEventListener('mousedown', (e) => {
      e.preventDefault()
      canvas.focus()
      flushMouseMoveNow()
      if (!this.session) return
      try {
        const event = window.ironRdp.DeviceEvent.mouseButtonPressed(e.button)
        const tx = new window.ironRdp.InputTransaction()
        tx.addEvent(event)
        this.session.applyInputs(tx)
      } catch (err) {
        this.log(`Mouse down error: ${err.message}`, 'error')
      }
    })

    canvas.addEventListener('mouseup', (e) => {
      e.preventDefault()
      flushMouseMoveNow()
      if (!this.session) return
      try {
        const event = window.ironRdp.DeviceEvent.mouseButtonReleased(e.button)
        const tx = new window.ironRdp.InputTransaction()
        tx.addEvent(event)
        this.session.applyInputs(tx)
      } catch (err) {
        this.log(`Mouse up error: ${err.message}`, 'error')
      }
    })

    canvas.addEventListener('wheel', (e) => {
      e.preventDefault()
      if (!this.session) return
      try {
        if (e.deltaY !== 0) {
          const amount = e.deltaY > 0 ? -1 : 1
          const event = window.ironRdp.DeviceEvent.wheelRotations(true, amount, 1)
          const tx = new window.ironRdp.InputTransaction()
          tx.addEvent(event)
          this.session.applyInputs(tx)
        }
        if (e.deltaX !== 0) {
          const amount = e.deltaX > 0 ? -1 : 1
          const event = window.ironRdp.DeviceEvent.wheelRotations(false, amount, 1)
          const tx = new window.ironRdp.InputTransaction()
          tx.addEvent(event)
          this.session.applyInputs(tx)
        }
      } catch (err) {
        this.log(`Wheel error: ${err.message}`, 'error')
      }
    }, { passive: false })

    canvas.addEventListener('contextmenu', (e) => e.preventDefault())

    canvas.addEventListener('focus', () => {
      this.syncMenuShortcuts()
      this.syncLocalToRemote()
    })

    canvas.addEventListener('blur', () => {
      this.syncMenuShortcuts()
    })
  }

  getScancode = (code) => {
    const sc = getScancode(code, this.state.swapCtrlCmd)
    return sc !== undefined ? sc : null
  }

  // A registered menu accelerator is consumed by AppKit before the page ever
  // sees the keydown, so with the swap on Cmd+C/V/A/Z/X would still run the
  // local Edit menu instead of reaching the remote as Ctrl+C/V/A/Z/X. While -
  // and only while - the swapped canvas holds focus, tell the main process to
  // stop honouring the app menu's shortcuts.
  setMenuShortcutsIgnored = (active) => {
    if (active === this._menuShortcutsIgnored) return
    this._menuShortcutsIgnored = active
    try {
      // the web client has no app menu, and older bridges do not know the call
      window.pre.runGlobalAsync('setRdpSwapCtrlCmd', active).catch(() => {})
    } catch (e) { }
  }

  syncMenuShortcuts = () => {
    const canvas = this.canvasRef.current
    this.setMenuShortcutsIgnored(
      isMac &&
      !!this.state.swapCtrlCmd &&
      !!canvas &&
      document.activeElement === canvas
    )
  }

  handleSwapCtrlCmdChange = (v) => {
    ls.setItemJSON(swapCtrlCmdLsKey(this.props.tab.host), v)
    this.setState({ swapCtrlCmd: v }, () => {
      // clicking the switch took focus away from the canvas; give it back so
      // the swap is usable immediately
      this.canvasRef.current?.focus()
      this.syncMenuShortcuts()
    })
  }

  handleEditResolutions = () => {
    window.store.toggleResolutionEdit()
  }

  handleReInit = () => {
    // 对齐 VNC：原地断开重连。reloadTab 会重建整个 tab（丢掉会话上下文），
    // 而改分辨率/改缩放并不需要重来一次
    this.cleanup()
    // 与卸载同口径归零旧位图；重连后 desktopSize() 会重新写 canvas.width/height
    this._releaseCanvas()
    this.remoteInit()
  }

  handleReload = () => {
    this.props.reloadTab(
      this.props.tab
    )
  }

  getAllRes = () => {
    // res-auto 不再被 slice(1) 排除在外：它是"自动（跟随窗口）"的入口，
    // 排在第一位；非数值宽高在 handleResChange / 构造函数里统一按自动处理
    const auto = resolutions.filter(isAutoRes)
    const fixed = resolutions.filter(d => !isAutoRes(d))
    return [
      ...auto,
      ...this.props.resolutions,
      ...fixed
    ]
  }

  handleResChange = (v) => {
    const res = this.getAllRes().find(d => d.id === v)
    const id = `rdp-reso-${this.props.tab.host}`
    ls.setItemJSON(id, res)
    const autoRes = isAutoRes(res)
    const size = resolveInitialSize({
      measured: this.viewSize,
      manual: autoRes ? null : res
    })
    this.setState({
      autoRes,
      id: res.id,
      width: size.width,
      height: size.height
    }, this.handleReInit)
  }

  handleScaleViewChange = (v) => {
    const scaleViewportId = `rdp-scale-view-${this.props.tab.host}`
    ls.setItemJSON(scaleViewportId, v)
    this.setState({
      scaleViewport: v
    })
  }

  sendShortcut = (codes) => {
    if (!this.session) return
    try {
      const { DeviceEvent, InputTransaction } = window.ironRdp
      const tx = new InputTransaction()
      for (const code of codes) tx.addEvent(DeviceEvent.keyPressed(code))
      for (const code of [...codes].reverse()) tx.addEvent(DeviceEvent.keyReleased(code))
      this.session.applyInputs(tx)
    } catch (err) {
      this.log(`Failed to send shortcut: ${err.message}`, 'error')
    }
  }

  handleSendCtrlAltDel = () => this.sendShortcut([0x1D, 0x38, 0x53])

  handlePasteOnRemote = () => {
    this.canvasRef.current?.focus()
    this.sendShortcut([0x1D, 0x2F]) // Ctrl+V in the active remote window
  }

  handleToggleTransfer = () => {
    this.setState(({ transferOpen }) => ({ transferOpen: !transferOpen }), () => {
      if (!this.state.transferOpen) this.canvasRef.current?.focus()
    })
  }

  handleUploadButtonClick = () => {
    this.handleToggleTransfer()
  }

  handleStageFiles = (files) => {
    try {
      if (this.fileTransfer?.uploadFiles(Array.from(files))) {
        this.setState({ transferOpen: true }, () => this.canvasRef.current?.focus())
      }
    } catch (err) {
      message.error(this.formatError(err))
    }
  }

  handleFileDrop = (event) => {
    event.preventDefault()
    const data = event.dataTransfer || event.clipboardData
    if (!data.files.length) {
      message.info('Copy files in your file manager, then paste them here.')
      return
    }
    if (this.state.transfer?.downloading) {
      message.info('Wait for the download to finish or cancel it first.')
      return
    }
    if (Array.from(data.items).some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
      message.warning('Choose individual files to transfer over RDP.')
      return
    }
    this.handleStageFiles(data.files)
  }

  // CLIPRDR only learns about remote files when the remote OS puts them on its
  // clipboard, so a greyed download icon is "not yet", not "broken". Say so on
  // click instead of letting the request die in a console line.
  downloadHint = () => {
    return window.translate('rdpDownloadNeedsCopy') ||
      'Nothing to download yet - copy a file on the remote desktop, then click here'
  }

  handleDownloadButtonClick = () => {
    if (!this.fileTransfer) {
      return
    }
    const files = this.fileTransfer.downloads.filter(f =>
      f.status === 'ready' || f.status === 'error'
    )
    if (!files.length) {
      message.info(this.downloadHint(), 6)
      return
    }
    this.fileTransfer.downloadFiles()
  }

  handlePasteEvent = async (event) => {
    event.preventDefault()
    const transfer = this.fileTransfer
    if (transfer?.uploads.some(file => file.status === 'offering')) return
    if (transfer?.pending) {
      // An Edit > Paste accelerator can consume the key before the canvas.
      if (!transfer.uploading) await this.syncLocalToRemote()
      if (transfer !== this.fileTransfer) return
      this.handlePasteOnRemote()
    } else if (event.clipboardData.files.length) {
      this.handleFileDrop(event)
    } else {
      this.syncLocalToRemote()
    }
  }

  handleDownload = async (index) => {
    try {
      await this.fileTransfer.downloadFiles(index)
    } catch (err) {
      message.error(this.formatError(err))
    }
  }

  componentDidUpdate (prevProps) {
    this.setupInputHandlers()
    if (prevProps.currentBatchTabId !== this.props.currentBatchTabId) {
      this._suspendGuard.update(isTabActive(this.props))
    }
  }

  // 栏内条目（N3 契约里的 displayItems），顺序按「先让画面回到正轨，再传数据」：
  // 分辨率 + 编辑 → 缩放 → ctrl⇄cmd → 上传 / 下载 / help。文件传输走 ms-rdpefs
  // 通道、作用在远端磁盘上，所以属 B 组而不是右端那组窗口动作；help 只是它的
  // 解释入口，跟着它排。间距由栏的 column-gap 给，条目不再带外边距。
  // 显示控件全部留在顶栏，用户一眼看得见，不必先开 ⋮（2026-11-03 决定）。
  renderDisplayItems = () => {
    const {
      id,
      hasRemoteFiles,
      downloadCount,
      uploadReady,
      swapCtrlCmd
    } = this.state
    const uploadTitle = window.translate('upload') || 'Upload files to remote'
    // hover has to answer the same "why is it grey" that the click answers
    const countTpl = window.translate('rdpDownloadCount') || 'Download {n} file(s) copied on the remote'
    const downloadTitle = hasRemoteFiles
      ? countTpl.replace('{n}', String(downloadCount))
      : this.downloadHint()
    return (
      <>
        <Select
          size='small'
          value={id}
          onChange={this.handleResChange}
          popupMatchSelectWidth={false}
        >
          {this.getAllRes().map(d => {
            const v = d.id
            // res-auto 的宽高是 'auto' 字符串，不能当成 "auto x auto" 渲染
            const label = isAutoRes(d)
              ? window.translate('resolutionAuto')
              : `${d.width}x${d.height}`
            return (
              <Option
                key={v}
                value={v}
              >
                {label}
              </Option>
            )
          })}
        </Select>
        <EditOutlined
          onClick={this.handleEditResolutions}
          className='pointer'
        />
        <SwitchLabel
          size='small'
          label={window.translate('scaleViewport')}
          checked={this.getFit()}
          onChange={this.handleScaleViewChange}
        />
        {
          // macOS only: swapping Ctrl/Command is meaningless on a Mac host, and the
          // remote has to be Windows for the Win key to be the other half of the swap.
          // The label is a literal glyph pair, not a translated string: "ctrl <-> cmd"
          // reads the same in every language and needs no locale slot.
          isMac
            ? (
              <SwitchLabel
                size='small'
                label='ctrl ⇄ cmd'
                checked={!!swapCtrlCmd}
                onChange={this.handleSwapCtrlCmdChange}
              />
              )
            : null
        }
        <Tooltip title={uploadTitle}>
          <UploadOutlined
            onClick={this.handleUploadButtonClick}
            className={`pointer rdp-file-transfer-btn${uploadReady ? ' rdp-download-flash' : ''}`}
          />
        </Tooltip>
        <Tooltip title={downloadTitle}>
          <DownloadOutlined
            onClick={this.handleDownloadButtonClick}
            className={`pointer rdp-file-transfer-btn${hasRemoteFiles ? ' rdp-download-flash' : ' rdp-download-disabled'}`}
          />
        </Tooltip>
        <HelpIcon
          link='https://github.com/electerm/electerm/wiki/RDP-File-Transfer'
        />
        <RemoteSuspendSelect />
      </>
    )
  }

  renderTransferPanel = () => {
    if (!this.state.transferOpen || !this.session) return null
    return (
      <FileTransferPanel
        transfer={this.state.transfer}
        onFiles={this.handleStageFiles}
        onDrop={this.handleFileDrop}
        onPasteRemote={this.handlePasteOnRemote}
        onDownload={this.handleDownload}
        onCancel={() => this.fileTransfer?.cancelDownload()}
        onClear={() => this.fileTransfer?.clear()}
        onClose={this.handleToggleTransfer}
      />
    )
  }

  render () {
    const { width, height, loading } = this.state
    const {
      host,
      port,
      username
    } = this.props.tab || {}
    return (
      <SessionShell
        loading={loading}
        fit={this.getFit()}
        wrapClassName='rdp-session-wrap'
        onViewportResize={this.handleViewportResize}
        onReconnect={this.handleReInit}
        displayItems={this.renderDisplayItems()}
        info={{ username, host, port }}
        fullscreen={this.props.fullscreen}
        fullscreenIcon={this.props.fullscreenIcon}
        onSendCtrlAltDel={this.handleSendCtrlAltDel}
        onFileTransfer={this.session ? this.handleToggleTransfer : null}
        overlay={this.renderCredPrompt() || this.renderTransferPanel()}
      >
        <canvas
          className='rdp-canvas'
          width={width}
          height={height}
          tabIndex={0}
          onPaste={this.handlePasteEvent}
          onDragOver={event => event.preventDefault()}
          onDrop={this.handleFileDrop}
          ref={this.canvasRef}
        />
      </SessionShell>
    )
  }
}
