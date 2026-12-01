import { Component, createRef } from 'react'
import { isEqual } from 'lodash-es'
import {
  Spin,
  Dropdown,
  Button
} from 'antd'
import classnames from 'classnames'
import './terminal.styl'
import {
  paneMap,
  connectionMap
} from '../../common/constants.js'
import {
  AimOutlined
} from '@ant-design/icons'
import { refs } from '../common/ref.js'
import NormalBuffer from './normal-buffer.jsx'
import createDefaultLogPath from '../../common/default-log-path.js'
import SearchResultBar from './terminal-search-bar'
import RemoteFloatControl from '../common/remote-float-control'
import SessionStatusOverlay from './session-status-overlay.jsx'
import TerminalErrorHandle from './terminal-error-handle.jsx'
import DropFileModal from './drop-file-modal.jsx'
import TerminalSelectText from './terminal-select-text.jsx'
import { StartupQueue } from './startup-queue.js'
import { detectRemoteShell } from './shell-detect.js'
import { shortcutExtend, shortcutDescExtend } from '../shortcuts/shortcut-handler.js'
import { applyMixins } from './mixins/index.js'
import { switchHighlightAddon } from './highlight-track-controller.js'
import { initMixin } from './mixins/term-init.js'
import { resizeMixin } from './mixins/term-resize.js'
import { themeMixin } from './mixins/term-theme.js'
import { attachMixin } from './mixins/term-attach.js'
import { socketMixin } from './mixins/term-socket.js'
import { clearNeedsInteractiveInput } from './interactive-prompt-state.js'
import { configMixin } from './mixins/term-config.jsx'
import { contextMenuMixin } from './mixins/term-context-menu.jsx'
import { viewPauseMixin } from './mixins/term-view-pause.js'
import { contentMixin } from './mixins/term-content.js'
import { logMixin } from './mixins/term-log.jsx'
import { touchMixin } from './mixins/term-touch.js'
import { fileDropMixin } from './mixins/term-file-drop.js'
import { suggestionsMixin } from './mixins/term-suggestions.js'
import { shouldOpenContextMenu } from '../../common/right-click-behavior.js'
import { logTerminalRender } from './terminal-render-diagnostics.mjs'
import {
  getWebglCircuitSnapshot,
  subscribeWebglCircuit
} from './terminal-webgl-circuit-breaker.mjs'

const e = window.translate

// The terminal behaviour, grouped by concern - see ./mixins/index.js
const mixins = [
  initMixin,
  resizeMixin,
  themeMixin,
  attachMixin,
  socketMixin,
  configMixin,
  contextMenuMixin,
  contentMixin,
  viewPauseMixin,
  logMixin,
  touchMixin,
  fileDropMixin,
  suggestionsMixin
]

class Term extends Component {
  constructor (props) {
    super(props)
    applyMixins(this, mixins)
    this.state = {
      loading: true,
      reattaching: false,
      hasSelection: false,
      viewPaused: false,
      saveTerminalLogToFile: !!this.props.config.saveTerminalLogToFile,
      addTimeStampToTermLog: !!this.props.config.addTimeStampToTermLog,
      logPath: this.props.config.sessionLogPath || createDefaultLogPath(),
      logFileName: '',
      passType: 'password',
      lines: [],
      searchResults: [],
      matchIndex: -1,
      totalLines: 0,
      reconnectCountdown: null,
      // True once this pane has no live session (socket closed, or the session
      // failed to start). Not derivable from tab.status: store.updateTab mutates
      // the tab in place, and nothing in this component's ancestor chain reads
      // tab.status during render, so a status change does not re-render the
      // pane. Setting it here is also what triggers that render.
      sessionStopped: false,
      terminalError: null,
      dropFileModalVisible: false,
      droppedFiles: [],
      fontSizeChanged: false,
      // touch-only: the buffer snapshot shown by the select-text overlay
      selectTextVisible: false,
      selectTextContent: ''
    }
    this.id = `term-${this.props.tab.id}`
    refs.add(this.id, this)
    this.currentInput = ''
    // Owns the shell integration injection + cd + runScripts sequence.
    this.startupQueue = new StartupQueue(this, { detectRemoteShell })
  }

  domRef = createRef()

  // xterm 挂载点（.term-wrap-2）的实测尺寸：fit 的触发源。
  // 布局尺寸以前靠 width/height 传参，全屏/分屏/面板开合时传参与实际容器
  // 并不同步；实测值才是 fit 该用的口径。
  termBoxObserver = null
  termBoxEl = null
  termBoxSize = null

  timers = {}

  // Config keys that cannot be applied by a re-render - they are pushed into
  // the live xterm options instead.
  terminalConfigProps = [
    {
      name: 'rightClickSelectsWord',
      type: 'glob'
    },
    {
      name: 'mouseEventsRequireAlt',
      type: 'glob'
    },
    {
      name: 'fontSize',
      type: 'glob_local'
    },
    {
      name: 'fontFamily',
      type: 'glob_local'
    }
  ]

  // ---- Mobile touch support (behaviour lives in mixins/term-touch.js) ----
  // Only used while store.isTouchDevice is true, so a mouse-driven desktop
  // never touches any of it. Per-instance state has to stay a class field
  // here — a mixin may only export functions, see ./mixins/index.js.
  longPressTimer = null
  touchStartPos = null
  longPressFired = false
  longPressThreshold = 500 // ms
  // a finger drifts further than a mouse while holding still, so the tolerance
  // is looser than the old 10px to stop long presses being read as scrolls
  longPressMoveTolerance = 12 // px
  // { anchor: {col, absRow}, moved, clientX, clientY, target } while a
  // long-press selection is being dragged out
  dragSelect = null
  lastDragTouch = null
  autoScrollDir = 0
  dragFrame = 0
  tapCount = 0
  lastTapTime = 0
  lastTapPos = null
  // the read-only textarea of the select-text overlay
  selectTextRef = createRef()

  terminalColorQueryDisposables = []

  // ---- Renderer (DOM / WebGL) lifecycle (behaviour lives in
  // mixins/term-theme.js). The controller instance owns renderer selection; the
  // plain fields below are the owner-side mirror the diagnostics module reads,
  // so they must stay in sync through setupRendererLifecycle().
  rendererLifecycle = null
  rendererState = 'DOM'
  rendererGeneration = 0
  rendererLifecycleReady = false
  webglCircuitDisposable = null
  webglCircuitState = 'HEALTHY'
  // Set to true when activation fails (dynamic import / addon constructor /
  // loadAddon threw). Blocks later WebGL target selection together with the
  // breaker; reset only on an explicit DOM -> WebGL config switch.
  webglActivationFailed = false

  componentDidMount () {
    // The subscription has to be the first thing established: the breaker can
    // trip during initialisation. The callback only mirrors state and asks for
    // a reconcile, it never touches the socket/term lifecycle.
    this.webglCircuitState = getWebglCircuitSnapshot().state
    this.webglCircuitDisposable = subscribeWebglCircuit(event => {
      this.webglCircuitState = event.snapshot.state
      // 'tripped' and 'reset' must carry different reasons: a reset is the
      // user switching DOM -> WebGL in the settings, a successful action, and
      // recording it as 'circuit tripped' would pollute the very log this
      // feature is read from. Both strings are in the diagnostics allow list
      // (allowedReasons in terminal-render-diagnostics.mjs); anything outside
      // it is dropped silently by the fail-closed check.
      const reason = event.type === 'tripped' ? 'circuit tripped' : 'circuit reset'
      if (event.type === 'tripped') {
        logTerminalRender(this, 'webgl-circuit-tripped', { reason })
      }
      // A failed release in the controller is thrown through the promise, so
      // this call has to settle its own errors.
      this.reconcileRenderer(reason)
        .catch(error => console.error('renderer reconcile failed', error))
    })
    // Attached before the terminal exists: the guard bails out on a missing
    // `term`, and a right click during the (async) xterm bootstrap has nothing
    // to report to yet either. See mixins/term-context-menu.jsx.
    this.attachRightClickGuard()
    // xterm and every addon are dynamic imports: a failed chunk fetch would
    // otherwise end as a silent unhandled rejection with a permanently blank
    // terminal pane
    this.initTerminal().catch(e => {
      console.error(e)
      this.handleError({ message: e.message })
    })
    this.observeTermBox()
    // #4216：最小化后恢复，容器像素尺寸没变 → ResizeObserver 不触发，
    // xterm 重绘器留白。补可见性/焦点通道，恢复可见时强制一次 fit + refresh。
    document.addEventListener('visibilitychange', this.onWindowBack)
    window.addEventListener('focus', this.onWindowBack)
    if (this.props.tab.enableSsh === false) {
      this.props.tab.pane = paneMap.fileManager
    }
  }

  // 隐藏态（最小化/切到后台）不处理：真正回到前台那一次才重绘。
  // 用 rAF 等浏览器完成恢复后的布局，fitAndRefresh 内部会跳过 display:none
  // 的隐藏标签，不会算出 0 列。
  onWindowBack = () => {
    if (this.onClose || document.visibilityState !== 'visible') {
      return
    }
    requestAnimationFrame(() => {
      if (!this.onClose) {
        this.fitAndRefresh()
      }
    })
  }

  observeTermBox = () => {
    const el = this.domRef.current
    if (!el || el === this.termBoxEl) {
      return
    }
    this.unobserveTermBox()
    this.termBoxEl = el
    this.termBoxObserver = new ResizeObserver(this.onTermBoxResize)
    this.termBoxObserver.observe(el)
    this.onTermBoxResize()
  }

  unobserveTermBox = () => {
    this.termBoxObserver?.disconnect()
    this.termBoxObserver = null
    this.termBoxEl = null
    this.termBoxSize = null
  }

  // 容器尺寸变化 → 一次 fit。隐藏标签（display:none）的实测尺寸为 0，
  // fitAndRefresh 里的 isElementVisible 守卫会跳过 —— 0 列 fit 会把 shell
  // 提示符逐字符折行，这是历史 bug 的根因，不能靠 RO 绕开。
  onTermBoxResize = () => {
    const el = this.domRef.current
    if (!el) {
      return
    }
    const width = el.clientWidth
    const height = el.clientHeight
    const prev = this.termBoxSize
    if (prev && prev.width === width && prev.height === height) {
      return
    }
    this.termBoxSize = { width, height }
    this.fitToContainer()
  }

  // 字体/连字异步加载完成后单元格尺寸会变（xterm 重测并触发
  // onDimensionsChange），容器尺寸却没变 —— 只靠 RO 会留下"少几列"的空带。
  // 用 proposeDimensions 判等，只在不一致时补一次 fit，避免自己 fit 出来的
  // 尺寸再触发一轮。
  fitToContainer = () => {
    if (!this.term || !this.fitAddon) {
      return
    }
    const dims = this.fitAddon.proposeDimensions()
    if (!dims || (dims.cols === this.term.cols && dims.rows === this.term.rows)) {
      return
    }
    this.fitAndRefresh()
  }

  componentDidUpdate (prevProps, prevState) {
    if (prevState.viewPaused !== this.state.viewPaused) {
      this.onViewPausedChange?.()
    }
    const shouldChange = (
      prevProps.currentBatchTabId !== this.props.currentBatchTabId &&
      this.props.tab.id === this.props.currentBatchTabId &&
      this.props.pane === paneMap.terminal
    ) || (
      this.props.pane !== prevProps.pane &&
      this.props.pane === paneMap.terminal
    )
    if (shouldChange && this.term) {
      // The terminal just became visible. Revalidate its GPU glyph textures as
      // well as its layout; fit/refresh alone cannot recover a silently lost
      // WebGL atlas texture whose CPU-side version is unchanged.
      this.onWindowFocus(true, 'tab-visible')
    }
    this.checkConfigChange(
      prevProps,
      this.props
    )
    if (
      prevProps.tab?.triggers !== this.props.tab?.triggers &&
      this.triggerManager
    ) {
      this.refreshTriggers()
    }
    const themeChanged = !isEqual(
      this.props.themeConfig,
      prevProps.themeConfig
    )
    // Also detect theme ID changes. Two different themes might share the
    // same terminal colour config but have different UI colours (--main),
    // which means the WebGL background needs to change even though
    // themeConfig (terminal colours) is identical.
    const themeIdChanged = prevProps.config?.theme !== this.props.config?.theme
    if ((themeChanged || themeIdChanged) && this.term) {
      this.registerTerminalColorQueryHandlers(this.term, this.props.themeConfig)
      this.applyTerminalTheme(true)
    }
    // 设置面板勾/取消预设 → config.keywords 变了 → addon 热更新规则，
    // 免去关掉重开 tab 才能看到高亮的麻烦；Term 是 react.Component 不订阅 store，
    // 所以靠 componentDidUpdate diff 触发。
    // 同一个下拉还能切 deco/stream 轨（terminalDecorationHighlight），也要即时生效：
    // 先 dispose 旧轨（流式轨恢复 term.write），再 loadAddon 新轨；新轨直接拿最新
    // keywords，所以同一次 commit 里关键字也变了时不走下面的 update 旧轨分支。
    const prevKw = prevProps.config?.keywords || []
    const curKw = this.props.config?.keywords || []
    const prevDeco = prevProps.config?.terminalDecorationHighlight === true
    const curDeco = this.props.config?.terminalDecorationHighlight === true
    const trackChanged = prevDeco !== curDeco
    const pending = !!this.highlightPending
    if (trackChanged && this.term && (this.highlightAddon || pending)) {
      // 用显式的 pending 标志识别「切轨中」，而不是靠 highlightAddon 为 null：
      // lazy import 未回时用户再改配置（轨或关键字），这里必须重新发起一次切轨，
      // tokenRef 递增会让在途请求作废，最终收敛到 this.props.config 最新值。
      const current = this.highlightAddon
      this.highlightAddon = null
      this.highlightPending = true
      const switchKeywords = this.props.config?.keywords || []
      switchHighlightAddon({
        term: this.term,
        current,
        config: this.props.config,
        keywords: switchKeywords,
        opts: this.highlightOpts,
        tokenRef: this.highlightSwitchTokenRef,
        // 与 loadAddon 同一同步 tick 落轨：若放到 Promise.then 的微任务里，
        // 第二次配置变更可能插在「已 loadAddon、尚未登记新轨」之间造成叠包装。
        onReady: (addon, token) => {
          if (token !== this.highlightSwitchTokenRef.value || this.onClose) {
            return
          }
          // await 期间关键字也可能变了：新轨补一次 update，
          // 否则切轨发起时的 K1 快照会把 K2 永久覆盖掉。
          const latestKw = this.props.config?.keywords || []
          if (!isEqual(latestKw, switchKeywords)) {
            addon.update(latestKw)
          }
          this.highlightAddon = addon
          this.highlightPending = false
        }
      }).catch(error => {
        this.highlightPending = false
        console.error('highlight track switch failed', error)
      })
    } else if (!isEqual(prevKw, curKw) && this.highlightAddon && !pending) {
      this.highlightAddon.update(curKw)
    }
    // Reconcile visibility after every React commit, unconditionally: a tab
    // that just got hidden must release WebGL here even when shouldChange is
    // false (that branch above only covers the terminal that just became
    // visible), because its clientWidth/clientHeight dropped to 0.
    // reconcileRenderer returns safely when the terminal is not ready yet.
    this.reconcileRenderer('component update')
      .catch(error => console.error('renderer reconcile failed', error))
  }

  componentWillUnmount () {
    this.fileSessionLifetime?.abort()
    this.remoteInitAttempt = (this.remoteInitAttempt || 0) + 1
    this._openSuggestionsDebounced?.cancel()
    // Renderer lifecycle first: it must stop reacting (and stop holding the
    // GPU context) before the terminal and socket it only borrows go away.
    // Only renderer resources are released here: socket.close() and
    // term.dispose() stay in the existing cleanup below.
    this.onClose = true
    this.disposePausedView()
    this.rendererLifecycleReady = false
    this.webglCircuitDisposable?.dispose?.()
    this.webglCircuitDisposable = null
    this.rendererLifecycle?.dispose('unmount')
      ?.catch?.(error => console.error('renderer dispose failed', error))
    this.rendererLifecycle = null
    this.unobserveTermBox()
    document.removeEventListener('visibilitychange', this.onWindowBack)
    window.removeEventListener('focus', this.onWindowBack)
    refs.remove(this.id)
    this.detachRightClickGuard()
    // this tab id will never be connected again (reload mints a new one)
    clearNeedsInteractiveInput(this.props.tab.id)
    window.cancelAnimationFrame(this.timers.focusRefreshRaf)
    this.timers.focusRefreshRaf = null
    clearTimeout(this.longPressTimer)
    this.longPressTimer = null
    this.touchStartPos = null
    this.stopAutoScroll()
    window.cancelAnimationFrame(this.dragFrame)
    this.dragFrame = 0
    this.dragSelect = null
    this.lastDragTouch = null
    this.lastTapPos = null
    if (window.store.activeTerminalId === this.props.tab.id) {
      window.store.activeTerminalId = ''
    }
    if (this.term) {
      this.term.parent = null
    }
    this.disposeTerminalColorQueryHandlers()
    this.startupQueue?.dispose()
    try {
      this._notifyOnDataDebounced?.cancel?.()
    } catch (_) {}
    this._notifyOnDataDebounced = null
    window.cancelAnimationFrame(this.timers.themeRaf)
    this.timers.themeRaf = null
    Object.keys(this.timers).forEach(k => {
      clearTimeout(this.timers[k])
      clearInterval(this.timers[k])
      this.timers[k] = null
    })
    this.onClose = true
    if (this.socket) {
      this.socket.close()
      this.socket = null
    }
    this.sendControl = null
    if (this.attachAddon) {
      try {
        this.attachAddon.dispose?.()
      } catch (_) {}
      this.attachAddon = null
    }
    // 高亮轨：先作废在途切轨（异步 import 回来后不再 loadAddon），再卸载当前轨
    if (this.highlightSwitchTokenRef) {
      this.highlightSwitchTokenRef.value++
    }
    this.highlightPending = false
    if (this.highlightAddon) {
      this.highlightAddon.dispose?.()
      this.highlightAddon = null
    }
    this.termDimensionsDisposable?.dispose?.()
    this.termDimensionsDisposable = null
    if (this.term) {
      this.term.dispose()
      this.term = null
    }
    this.disposeTriggerManager?.()
    this.fitAddon = null
    this.zmodemClient = null
    this.trzszClient = null
    this.xmodemClient = null
    this.searchAddon = null
    this.fitAddon = null
    this.cmdAddon = null
    this.serializeAddon = null
    this.imageAddon = null
    this.webglAddon = null
    this.webglContextLossDisposable = null
  }

  // ---- small helpers other mixins build on ----

  getDomId () {
    return `term-${this.props.tab.id}`
  }

  isActiveTerminal () {
    return this.props.tab.id === this.props.activeTabId &&
    this.props.tab.pane === paneMap.terminal
  }

  isRemote () {
    return this.props.tab?.host
  }

  isSsh () {
    const { host, type } = this.props.tab
    return host && (type === 'ssh' || type === undefined)
  }

  isLocal () {
    const { host, type } = this.props.tab
    return !host &&
      (type === 'local' || type === undefined)
  }

  isTelnet () {
    return this.props.tab?.type === connectionMap.telnet
  }

  isSerial () {
    return this.props.tab?.type === connectionMap.serial
  }

  isShellTerminal () {
    const { type } = this.props.tab || {}
    if (!type) {
      return true
    }
    return (
      type === connectionMap.ssh ||
      type === connectionMap.local ||
      type === connectionMap.telnet ||
      type === connectionMap.serial
    )
  }

  setStatus = status => {
    const id = this.props.tab?.id
    this.props.editTab(id, {
      status
    })
  }

  renderResetFontSizeButton () {
    if (!this.state.fontSizeChanged) {
      return null
    }
    const txt = `${e('reset')} ${e('fontSize')}`
    return (
      <Button
        className='terminal-fontsize-reset'
        onClick={this.handleResetFontSize}
        type='default'
        size='small'
        title={txt}
        icon={<AimOutlined />}
      />
    )
  }

  render () {
    const { loading } = this.state
    const { fullscreen } = this.props
    const { id } = this.props.tab
    const isActive = this.isActiveTerminal()
    const cls = classnames(
      'term-wrap',
      'tw-' + id,
      {
        'terminal-not-active': !isActive
      }
    )
    // 铺满 .terms-box：尺寸由外层 flex 分配，fit 只看实测容器
    // backgroundColor 用长写：只换掉 terminal.styl 那层 background 的底色分量，
    // 右上角氛围光（background-image）留在样式表里，#4539
    const prps1 = {
      className: cls,
      style: {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
        zIndex: 10,
        backgroundColor: this.getTerminalBackgroundOverride() || undefined
      },
      onDrop: this.onDrop,
      onContextMenu: this.onContextMenuInner,
      onTouchStart: this.onTouchStart,
      onTouchMove: this.onTouchMove,
      onTouchEnd: this.onTouchEnd
    }
    // const fileProps = {
    //   type: 'file',
    //   multiple: true,
    //   id: `${id}-file-sel`,
    //   className: 'hide'
    // }
    const prps3 = {
      id: this.getDomId(),
      ref: this.domRef,
      inert: this.state.viewPaused || loading || this.state.reattaching,
      className: classnames('absolute term-wrap-2', { 'terminal-view-paused': this.state.viewPaused }),
      style: {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0
      }
    }
    const dropdownProps = {
      menu: {
        items: this.renderContextMenu(),
        onClick: this.onContextMenu
      },
      // only 'context' opens the menu; 'paste' and 'passthrough' are handled
      // by onContextMenuInner (see term-context-menu.jsx)
      trigger: shouldOpenContextMenu(this.props.config) ? ['contextMenu'] : []
    }
    const barProps = {
      matchIndex: this.state.matchIndex,
      matches: this.state.searchResults,
      totalLines: this.state.totalLines
    }
    const spin = loading || this.state.reattaching ? <Spin className='loading-wrapper' /> : null
    return (
      <Dropdown {...dropdownProps}>
        <div
          {...prps1}
        >
          <div
            {...prps3}
          />
          {this.state.viewPaused && (
            <div
              ref={this.mountPausedView}
              className='terminal-paused-view'
            />
          )}
          <NormalBuffer
            lines={this.state.lines}
            close={this.closeNormalBuffer}
          />
          <SearchResultBar {...barProps} />
          <RemoteFloatControl
            isFullScreen={fullscreen}
          />
          <TerminalErrorHandle
            errorMessage={this.state.terminalError?.message}
            showEditBookmarkButton={this.state.terminalError?.from === 'bookmarks' && !!this.state.terminalError?.srcId}
            onEditBookmark={this.handleEditBookmarkFromError}
          />
          <SessionStatusOverlay
            // Shown for a failed start too, not just a broken one: the error
            // alert says what went wrong, these are the way out of it. The two
            // do not stack - the alert is pinned to the top of the pane and
            // this one is centred, so the message stays readable.
            active={isActive}
            terminalInput={this.term?.textarea}
            stopped={this.state.sessionStopped}
            countdown={this.state.reconnectCountdown}
            reloadShortcut={this.getShortcut('app_reloadCurrentTab')}
            closeShortcut={this.getShortcut('app_closeCurrentTab')}
            onReload={this.handleReloadStoppedSession}
            onClose={this.handleCloseStoppedSession}
          />
          {this.renderResetFontSizeButton()}
          {this.state.dropFileModalVisible && (
            <DropFileModal
              files={this.state.droppedFiles}
              isSerial={this.props.tab?.type === connectionMap.serial}
              onSelect={this.handleDropFileAction}
              onCancel={this.handleDropFileModalCancel}
            />
          )}
          {spin}
          <TerminalSelectText
            visible={this.state.selectTextVisible}
            text={this.state.selectTextContent}
            textareaRef={this.selectTextRef}
            onSelectAll={this.handleSelectTextAll}
            onCopy={this.handleSelectTextCopy}
            onClose={this.handleSelectTextClose}
          />
        </div>
      </Dropdown>
    )
  }
}

export default shortcutDescExtend(shortcutExtend(Term))
