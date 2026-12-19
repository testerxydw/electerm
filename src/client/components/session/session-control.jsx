/**
 * Session control bar — pane tabs and action icons.
 * On mobile a menu icon is shown; clicking it toggles the control icons.
 */
import { useEffect, useState } from 'react'
import {
  PaperClipOutlined,
  ApartmentOutlined,
  MoreOutlined,
  MenuOutlined,
  LogoutOutlined,
  PlusOutlined,
  MinusOutlined
} from '@ant-design/icons'
import { Popover, Tooltip } from 'antd'
import { auto } from 'manate/react'
import classnames from 'classnames'
import {
  paneMap,
  connectionMap,
  statusMap,
  terminalSerialType
} from '../../common/constants'
import SessionMenuSettings from './session-menu-settings'
import { SplitViewIcon } from '../icons/split-view'
import { HeartbeatIcon } from '../icons/heartbeat'
import { rightClickBehaviors } from '../../common/right-click-behavior'
import TermSearch from '../terminal/term-search-local'
import TerminalArchiveMenu from '../terminal/terminal-archive-menu'
// 批次 6（A 类外提）：5 个顶栏 renderer 的实现搬到 session-bar-local.jsx。
// 它们仍是**在下面这个 render 里被直接调用的普通函数** —— 不是组件，见该文件头。
import {
  renderConnInfo,
  renderRecordIcon,
  renderWrapIcon,
  renderBarActions,
  renderBarStatus
} from './session-bar-local'
import SshTunnelControl from './ssh-tunnel-control'
import SerialControl from './serial-control'
import './session-control.styl'

const e = window.translate

export default auto(function SessionControl (props) {
  const {
    tab,
    isActive,
    isMobile,
    isTouchDevice,
    isDisabled,
    isSshDisabled,
    isNotTerminalType,
    canSplitView,
    split,
    updateSplit,
    sftpPathFollowSsh,
    keepaliveEnabled,
    broadcastInput,
    broadcastCount,
    wrapDisabled,
    recording,
    recPaused,
    config,
    terminalOverrides,
    onTerminalSettingChange,
    rightClickBehavior,
    onChangePane,
    toggleCheckSftpPathFollowSsh,
    onSshSftpSplitView,
    toggleKeepalive,
    toggleBroadcastInput,
    toggleWrap,
    toggleSessionRecord,
    toggleSessionRecordPause,
    onFullscreen,
    searchOpen,
    onOpenSearch,
    onOpenContextMenu,
    onExitGracefully,
    onZoomFontSize
  } = props

  const [menuOpen, setMenuOpen] = useState(false)

  useEffect(() => {
    if (!isActive) setMenuOpen(false)
  }, [isActive])

  const isTelnet = tab.type === connectionMap.telnet
  if (isNotTerminalType && !isTelnet) {
    return null
  }

  const isSsh = !isTelnet && !!tab.authType
  const isLocal = !isSsh && (tab.type === connectionMap.local || !tab.type)
  const showSshFeatures = isSsh || isLocal

  // 外提到 session-bar-local.jsx 的 5 个 renderer 只吃这一个 ctx：由宿主注入，
  // -local 那边不自建状态、也不回流。刻意只放它们真正读到的东西 —— 放进来的
  // 每一项都是"宿主的 render 读的字段"，所以 manate 的追踪点仍然在 SessionControl
  // 头上（这正是它们必须保持"普通函数"而不是组件的原因）。
  const barCtx = {
    tab,
    recording,
    recPaused,
    wrapDisabled,
    searchOpen,
    toggleSessionRecord,
    toggleSessionRecordPause,
    toggleWrap,
    // 上游 9e0510a7b：点查找先收起「更多」菜单，免得面板盖住查找条；
    // 在共享动作组件的入口处做，三页仍共用同一个 SessionBarActions。
    onOpenSearch: () => {
      setMenuOpen(false)
      onOpenSearch()
    },
    onFullscreen
  }

  // ---- sub-renderers ----

  function renderPaneControl () {
    if (isDisabled || isTelnet) {
      return null
    }
    const { sshSftpSplitView, pane } = tab
    if (sshSftpSplitView && canSplitView) {
      return null
    }
    const types = [
      paneMap.terminal,
      paneMap.fileManager
    ]
    const controls = [
      isSsh ? paneMap.ssh : paneMap.terminal
    ]
    if (isSsh || isLocal) {
      controls.push(isSsh ? paneMap.sftp : paneMap.fileManager)
    }
    return (
      <div className='term-sftp-tabs fleft'>
        {
          controls.map((type, i) => {
            const cls = classnames(
              'type-tab',
              type,
              {
                active: types[i] === pane
              }
            )
            return (
              <span
                className={cls}
                key={type + '_' + i}
                onClick={() => onChangePane(types[i])}
              >
                <span className='type-tab-txt'>
                  {e(type)}
                  <span className='type-tab-line' />
                </span>
              </span>
            )
          })
        }
      </div>
    )
  }

  function renderSftpPathFollowControl () {
    if (isDisabled) {
      return null
    }
    const { enableSsh } = tab
    const checkTxt = e('sftpPathFollowSsh')
    const checkProps = {
      onClick: toggleCheckSftpPathFollowSsh,
      className: classnames(
        'sftp-follow-ssh-icon sess-icon pointer',
        {
          active: sftpPathFollowSsh
        }
      )
    }
    return (
      <>
        {
          (isSsh && enableSsh) || isLocal
            ? (
              <Tooltip title={checkTxt}>
                <span {...checkProps}>
                  <PaperClipOutlined />
                </span>
              </Tooltip>
              )
            : null
        }
      </>
    )
  }

  function renderSplitToggle () {
    if (isMobile) {
      return null
    }
    if (!canSplitView || isNotTerminalType || !showSshFeatures) {
      return null
    }
    const title = e('sshSftpSplitView')
    const { sshSftpSplitView } = tab
    const cls = classnames(
      'pointer sess-icon split-view-toggle',
      {
        active: sshSftpSplitView
      }
    )
    return (
      <Tooltip title={title} placement='bottomLeft'>
        <span
          className={cls}
          onClick={onSshSftpSplitView}
        >
          <SplitViewIcon />
        </span>
      </Tooltip>
    )
  }

  function renderKeepaliveIcon () {
    if (isSshDisabled || !showSshFeatures) {
      return null
    }
    const title = e('keepalive')
    const iconProps = {
      className: classnames('sess-icon pointer keepalive-icon', {
        active: keepaliveEnabled
      }),
      onClick: toggleKeepalive
    }
    return (
      <Tooltip title={title}>
        <HeartbeatIcon {...iconProps} />
      </Tooltip>
    )
  }

  function renderBroadcastIcon () {
    if (isSshDisabled || !showSshFeatures) {
      return null
    }
    const title = broadcastInput
      ? `${e('broadcastInput')} (${broadcastCount || 0})`
      : e('broadcastInput')
    const iconProps = {
      className: classnames('sess-icon pointer broadcast-icon', {
        active: broadcastInput
      }),
      onClick: toggleBroadcastInput
    }
    return (
      <Tooltip title={title}>
        <ApartmentOutlined {...iconProps} />
      </Tooltip>
    )
  }

  function renderExitGracefullyIcon () {
    if (tab.type !== terminalSerialType) {
      return null
    }
    const title = e('exitGracefully')
    return (
      <Tooltip title={title}>
        <LogoutOutlined
          className='sess-icon pointer exit-gracefully-icon'
          onClick={onExitGracefully}
        />
      </Tooltip>
    )
  }

  // 录制三态开关 / 换行开关 / 查找全屏动作 / 会话信息段 / 连接信息：实现见
  // session-bar-local.jsx（批次 6 A 类外提）。它们仍是普通函数，不是组件。

  function renderSshTunnelControl () {
    const isSshTab = tab.host && (!tab.type || tab.type === connectionMap.ssh)
    if (!isSshTab || isSshDisabled || tab.status !== statusMap.success) return null
    return <SshTunnelControl key={tab.id} tabId={tab.id} results={tab.sshTunnelResults} compact={isMobile} />
  }

  // serial: control lines, received data view and raw send, see serial-control.jsx.
  // mobile has one icon that opens a panel: the toolbar is too narrow for
  // the row of controls
  function renderSerialControl () {
    if (tab.type !== terminalSerialType) {
      return null
    }
    return <SerialControl tabId={tab.id} encode={tab.encode} compact={isMobile} />
  }

  // 上游把查找/全屏图标另写了一份；本仓已统一走 SessionBarActions（SSOT），
  // 这里只吸收上游「点查找时先收起移动端菜单」的行为，不重复造图标实现。
  function renderFontSizeIcons () {
    // touch screens have no ctrl +/- shortcut to resize the terminal font,
    // so the icons only show there — driven by store.isTouchDevice, which
    // follows the input the user is actually using (see main.jsx).
    if (!isTouchDevice) {
      return null
    }
    const cls = 'mg1r icon-info iblock pointer spliter font-size-control-icon'
    return (
      <>
        <MinusOutlined
          className={cls}
          onClick={() => onZoomFontSize(-1)}
        />
        <PlusOutlined
          className={cls}
          onClick={() => onZoomFontSize(1)}
        />
      </>
    )
  }

  /**
   * Touch devices have no right click, so the terminal's context menu needs a
   * visible way in: this icon, next to the fullscreen icon on the desktop
   * toolbar and next to the three-dot toggle in the mobile one (see below).
   * Hidden when there is no menu to open — right click behaviour 'paste' and
   * 'passthrough' both drop the menu (see right-click-behavior.js), and the
   * setting only ever acts on the terminal pane.
   */
  function renderContextMenuIcon (inMobileBar) {
    if (
      !isTouchDevice ||
      rightClickBehavior !== rightClickBehaviors.context ||
      tab.pane !== paneMap.terminal
    ) {
      return null
    }
    const cls = classnames(
      'iblock pointer spliter context-menu-control-icon',
      inMobileBar ? 'mobile-context-menu-toggle' : 'mg1r icon-info'
    )
    return (
      <MenuOutlined
        className={cls}
        onClick={onOpenContextMenu}
      />
    )
  }

  function renderTermControls (skipContextMenuIcon) {
    const { pane } = tab
    if (pane !== paneMap.terminal) {
      return null
    }
    return (
      <div className='fright term-controls'>
        {/* 统一查找条：顶栏内联展开，位于查找按钮左侧（与数据库页同形态） */}
        <TermSearch tab={tab} />
        {renderFontSizeIcons()}
        {skipContextMenuIcon ? null : renderContextMenuIcon()}
        <TerminalArchiveMenu tab={tab} />
        {renderBarActions(barCtx)}
      </div>
    )
  }

  function renderMoreMenu () {
    const showSettings = !isSshDisabled && (tab.pane === paneMap.terminal || (canSplitView && tab.sshSftpSplitView))
    if (!isMobile && !showSettings) return null
    const extraIcons = isActive && isMobile && (
      <div className='mobile-control-icons'>
        {renderSftpPathFollowControl()}
        {renderKeepaliveIcon()}
        {renderBroadcastIcon()}
        {renderRecordIcon(barCtx)}
        {renderWrapIcon(barCtx)}
        {renderExitGracefullyIcon()}
        {renderSerialControl()}
        {renderSshTunnelControl()}
        {renderTermControls(true)}
      </div>
    )
    const settings = isActive && showSettings && (
      <SessionMenuSettings
        split={!isNotTerminalType && canSplitView && tab.sshSftpSplitView ? split : null}
        hasRemote={!!tab.host && tab.type !== terminalSerialType}
        updateSplit={updateSplit}
        config={config}
        overrides={terminalOverrides}
        wrapDisabled={wrapDisabled}
        toggleWrap={() => {
          setMenuOpen(false)
          toggleWrap()
        }}
        onChange={(name, value) => {
          setMenuOpen(false)
          onTerminalSettingChange(name, value)
        }}
      />
    )
    return (
      <Popover
        fresh
        content={<>{extraIcons}{settings}</>}
        trigger='click'
        placement={isMobile ? 'bottomRight' : 'bottomLeft'}
        open={isActive && menuOpen}
        onOpenChange={setMenuOpen}
      >
        <button
          type='button'
          className={classnames('session-more-toggle pointer', isMobile ? 'mobile-control-toggle' : 'sess-icon')}
          aria-label={e('settings')}
          aria-expanded={isActive && menuOpen}
          title={e('settings')}
        >
          <MoreOutlined />
        </button>
      </Popover>
    )
  }

  // ---- mobile ----
  if (isMobile) {
    return (
      <div className='terminal-control mobile-session-control'>
        {renderPaneControl()}
        {renderContextMenuIcon(true)}
        {renderMoreMenu()}
      </div>
    )
  }

  // ---- desktop ----
  return (
    <div className='terminal-control fix'>
      {renderConnInfo(barCtx)}
      {renderPaneControl()}
      {renderBarStatus(barCtx)}
      {renderSftpPathFollowControl()}
      {renderSplitToggle()}
      {renderKeepaliveIcon()}
      {renderBroadcastIcon()}
      {renderRecordIcon(barCtx)}
      {renderWrapIcon(barCtx)}
      {renderMoreMenu()}
      {renderExitGracefullyIcon()}
      {renderSerialControl()}
      {renderSshTunnelControl()}
      {renderTermControls()}
    </div>
  )
})
