/**
 * file section
 */

import { createRef } from 'react'
import { Component } from 'manate/react/class-components'
import { refs, refsTabs } from '../common/ref'
import {
  CloseOutlined,
  Loading3QuartersOutlined,
  BorderlessTableOutlined,
  LockOutlined,
  PushpinFilled,
  LoadingOutlined,
  BorderOutlined,
  BellFilled
} from '@ant-design/icons'
import {
  Tooltip,
  Dropdown
} from 'antd'
import message from '../common/message'
import classnames from 'classnames'
import { pick } from 'lodash-es'
import Input from '../common/input-auto-focus'
import formatSshTunnel, { sshTunnelStatusText } from '../../common/format-ssh-tunnel'
import { statusMap } from '../../common/constants'
// >>> local:mount tab-db-constants
import { terminalDatabaseType, dbTypeLabelMap } from '../../common/db-constants'
// <<< local:mount tab-db-constants
import createName, { createTitleTag } from '../../common/create-title'
import { getOscTitle } from '../../common/osc-title.js'
import { addClass, removeClass } from '../../common/class'
import isDark from '../../common/is-color-dark'
import { action } from 'manate'
import iconsMap from '../sys-menu/icons-map.jsx'
import { shortcutDescExtend } from '../shortcuts/shortcut-handler.js'
import { isDropAfterHalf } from '../../common/drop-position'
// >>> local:mount tab-engine-mark
import { DbEngineMark, isDbSession } from '../../common/db-engine-mark'
// <<< local:mount tab-engine-mark
// >>> local:mount tab-db-file
import { dbConnTarget, isDbFileType } from '../../common/db-file'
// <<< local:mount tab-db-file
import getSourceBookmark from '../../common/get-source-bookmark'
// P2 批次3：本地菜单层外提到 ./tab-menu-local.jsx（handler 安装器 + 菜单项构造）
import {
  defaultTabColor,
  extendTabMenuLocalApis,
  insertTabMenuLocalItems
} from './tab-menu-local.jsx'
// 上游 #4899/#4897：终端响铃（BEL）与未读输出两个 tab 注意力指示器
import { terminalBellMode, terminalBellModes } from '../../common/tab-bell'
import { showOutputIcon } from '../../common/tab-attention'

const e = window.translate
const onDragCls = 'ondrag-tab'
const onDragOverCls = 'dragover-tab'
const onDragOverAfterCls = 'dragover-tab-after'

class Tab extends Component {
  constructor (props) {
    super(props)
    this.state = {
      colorCardOpen: false,
      colorAnchor: null
    }
    this.id = 'tab-' + this.props.tab.id
    refsTabs.add(this.id, this)
  }

  tabRef = createRef()

  componentWillUnmount () {
    refsTabs.remove(this.id)
    this.handlePressEnd()
  }

  // shouldComponentUpdate (nextProps) {
  //   return this.shouldUpdate(this.props, nextProps)
  // }

  // shouldUpdate = (prevProps, nextProps) => {
  //   // todo activeTabId still need improve
  //   const pickKeys = [
  //     'activeTabId',
  //     'height',
  //     'isLast',
  //     'isMaximized',
  //     'config',
  //     'tab',
  //     'width',
  //     'openContextMenu',
  //     'contextFunc'
  //   ]

  //   // compare only the relevant props
  //   return !isEqual(pick(prevProps, pickKeys), pick(nextProps, pickKeys))
  // }

  clearCls = () => {
    document.querySelectorAll('.' + onDragOverCls).forEach((d) => {
      removeClass(d, onDragOverCls)
    })
    document.querySelectorAll('.' + onDragOverAfterCls).forEach((d) => {
      removeClass(d, onDragOverAfterCls)
    })
  }

  handleClick = (e) => {
    window.store.clickTab(this.props.tab.id, this.props.batch)
  }

  handleDoubleClick = () => {
    const action = this.props.config?.tabDoubleClickAction
    if (action === 'close') {
      this.handleClose()
    } else if (action !== 'none') {
      this.handleDup()
    }
  }

  handlePressEnd = () => {
    clearTimeout(this.pressTimer)
    this.pressStart = null
  }

  handleTouchStart = e => {
    this.handlePressEnd()
    if (e.touches.length !== 1) return
    const { clientX, clientY } = e.touches[0]
    const title = e.currentTarget
    this.pressStart = { clientX, clientY }
    this.pressTimer = setTimeout(() => {
      title.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY
      }))
    }, 450)
  }

  handleTouchMove = e => {
    if (!this.pressStart) return
    const { clientX, clientY } = e.touches[0]
    if (Math.hypot(clientX - this.pressStart.clientX, clientY - this.pressStart.clientY) > 12) {
      this.handlePressEnd()
    }
  }

  handleContextMenuCapture = e => {
    if (!this.pressStart) return
    clearTimeout(this.pressTimer)
    // WebKit's host can also synthesize contextmenu when the finger lifts.
    if (this.pressOpenedMenu) {
      e.preventDefault()
      e.stopPropagation()
    }
    this.pressOpenedMenu = true
  }

  handlePointerDown = () => {
    this.pressOpenedMenu = false
  }

  handleClickCapture = e => {
    if (this.pressOpenedMenu && e.detail) {
      e.stopPropagation()
      e.preventDefault()
      this.pressOpenedMenu = false
    }
  }

  onMouseEnter = () => {
    const {
      tab,
      batch,
      currentBatchTabId
    } = this.props
    if (document.querySelector('.' + onDragCls)) {
      return
    }
    if (tab.id === currentBatchTabId) {
      return
    }
    window.store.clickTab(tab.id, batch)
  }

  onDrag = () => {
    addClass(this.tabRef.current, onDragCls)
  }

  onDragEnter = (e) => {
    this.applyDragOverCls(e)
  }

  onDragExit = () => {
    // debug('ondragexit')
    // let {target} = e
    // removeClass(target, 'sftp-dragover')
  }

  onDragLeave = e => {
    // debug('ondragleave')
    const { target } = e
    removeClass(target, onDragOverCls)
    removeClass(target, onDragOverAfterCls)
  }

  // Pick the before/after indicator based on which half of the tab
  // the pointer is in, so the drop line shows where it will actually go.
  applyDragOverCls = e => {
    this.clearCls()
    const insertAfter = isDropAfterHalf(e, this.tabRef.current, true)
    addClass(this.tabRef.current, insertAfter ? onDragOverAfterCls : onDragOverCls)
  }

  onDragOver = e => {
    // debug('ondragover')
    // debug(e.target)
    e.preventDefault()
    this.applyDragOverCls(e)
  }

  onDragStart = e => {
    // debug('ondragstart')
    // debug(e.target)
    e.dataTransfer.setData('fromFile', JSON.stringify(this.props.tab))
    // e.effectAllowed = 'copyMove'
  }

  onDrop = e => {
    e.preventDefault()
    const { target } = e
    if (!target) {
      return
    }

    const fromTab = JSON.parse(e.dataTransfer.getData('fromFile'))
    let onDropTab = target
    while (onDropTab) {
      if (onDropTab.classList && onDropTab.classList.contains('tab')) {
        break
      }
      onDropTab = onDropTab.parentElement
    }
    if (!onDropTab || !fromTab) {
      return
    }

    const dropId = onDropTab.getAttribute('data-id')
    if (!dropId || dropId === fromTab.id) {
      return
    }

    const { id } = fromTab
    const storeTabs = window.store.tabs
    const indexFrom = storeTabs.findIndex(t => t.id === id)
    const indexDrop = storeTabs.findIndex(t => t.id === dropId)
    // tabs are laid out horizontally: right half of the target => insert after
    const insertAfter = isDropAfterHalf(e, onDropTab, true)

    if (indexFrom >= 0 && indexDrop >= 0) {
      const targetTab = storeTabs[indexDrop]
      const fromBatch = fromTab.batch

      // Handle currentTab change if needed
      if (window.store[`activeTabId${fromBatch}`] === id && fromBatch !== targetTab.batch) {
        // Find next tab in the same batch
        const nextTab = storeTabs.find((t, i) =>
          i !== indexFrom && t.batch === fromBatch
        )
        window.store[`activeTabId${fromBatch}`] = nextTab ? nextTab.id : ''
      }

      // Reorder tabs and update batch
      action(function () {
        const [tab] = storeTabs.splice(indexFrom, 1)
        tab.batch = targetTab.batch // Update the batch to match target tab's batch
        // insertAfter lets a tab land after the target, so the last tab
        // can receive a drop (insertIndex can reach storeTabs.length).
        let insertIndex = insertAfter ? indexDrop + 1 : indexDrop
        if (indexFrom < insertIndex) {
          insertIndex = insertIndex - 1
        }
        storeTabs.splice(insertIndex, 0, tab)
      })()
      // 拖到别的窗格的 tab 上：原窗格被搬空则自动收起（配置开关 autoCloseEmptyPane）
      window.store.autoClosePaneIfEmpty(Number(fromBatch))
      window.store.focus()
    }
  }

  handleReloadTab = async (e) => {
    // stop propagation so the parent tab-title click doesn't re-activate
    // this tab by its now-stale (removed) id after reloadTab replaces it
    e && e.stopPropagation()
    const { tab, batch } = this.props
    const newTab = window.store.reloadTab(tab.id)
    if (newTab) {
      window.store.clickTab(newTab.id, batch)
    }
  }

  handleReloadAll = () => {
    window.store.reloadAllTabs()
  }

  onDragEnd = e => {
    removeClass(this.tabRef.current, onDragCls)
    removeClass(this.tabRef.current, onDragOverAfterCls)
    this.clearCls()
    e && e.dataTransfer && e.dataTransfer.clearData()
  }

  handleClose = () => {
    window.store.delTab(this.props.tab.id)
  }

  handleDup = () => {
    window.store.duplicateTab(
      this.props.tab.id
    )
  }

  newTabOnSameConnection = () => {
    window.store.duplicateTab(this.props.tab.id, true)
  }

  cloneToNextLayout = () => {
    window.store.cloneToNextLayout(this.props.tab)
  }

  newTab = () => {
    if (window.store.hasNodePty) {
      this.props.addTab()
    } else {
      window.store.onNewSsh()
    }
  }

  doRename = () => {
    const { tab } = this.props
    tab.titleTemp = tab.title || ''
    tab.isEditting = true
  }

  handleBlur = () => {
    const { tab } = this.props
    const { titleTemp, title, host } = tab
    if (!titleTemp && !host) {
      return message.warning(e('titleEmptyWarn'))
    }
    delete tab.isEditting
    if (title === titleTemp) {
      delete tab.titleTemp
    } else {
      // only a real rename makes the title user-set, not an unchanged confirm
      delete tab.autoTitle
    }
    tab.title = titleTemp
  }

  handleChange = e => {
    const { tab } = this.props
    const titleTemp = e.target.value
    tab.titleTemp = titleTemp
  }

  closeOther = () => {
    window.store.closeOtherTabs(this.props.tab.id)
  }

  closeTabsRight = () => {
    window.store.closeTabsRight(this.props.tab.id)
  }

  stopQuickCommand = () => {
    window.store.stopQuickCommand(this.props.tab.id)
  }

  togglePin = () => {
    const { tab } = this.props
    window.store.pinTab(tab.id, !tab.isPinned)
  }

  editBookmark = () => {
    const item = getSourceBookmark(this.props.tab, window.store)
    if (!item) {
      return
    }
    window.store.openBookmarkEdit(item)
  }

  renderContext = () => {
    const { tabs, tabIndex, tab } = this.props
    const len = tabs.length
    const index = tabIndex
    const noRight = index >= len - 1
    const reloadShortcut = this.getShortcut('app_reloadCurrentTab')
    const closeShortcut = this.getShortcut('app_closeCurrentTab')
    const cloneToNextShortcut = this.getShortcut('app_cloneToNextLayout')
    const duplicateShortcut = this.getShortcut('app_duplicateTab')
    const reloadAllShortcut = this.getShortcut('app_reloadAll')
    const qmRunning = !!window.store.runningQuickCommands[tab.id]
    const hasSourceBookmark = !!getSourceBookmark(tab, window.store)

    const x = [
      qmRunning && {
        key: 'stopQuickCommand',
        icon: <BorderOutlined />,
        label: e('stopQuickCommand'),
        extra: this.getShortcut('app_stopQuickCommand'),
        danger: true
      },
      {
        key: 'handleClose',
        icon: <iconsMap.CloseCircleOutlined />,
        label: e('close'),
        extra: closeShortcut
      },
      {
        key: 'closeOther',
        icon: <iconsMap.CloseCircleOutlined />,
        label: e('closeOtherTabs')
      },
      !noRight && {
        key: 'closeTabsRight',
        icon: <iconsMap.CloseCircleOutlined />,
        label: e('closeTabRight')
      },
      {
        key: 'newTab',
        icon: <iconsMap.CodeOutlined />,
        label: e('newTab')
      },
      {
        key: 'handleDup',
        icon: <iconsMap.CopyOutlined />,
        label: e('duplicate'),
        extra: duplicateShortcut
      },
      tab.status === statusMap.success && refs.get(`term-${tab.id}`)?.sshShareToken && {
        key: 'newTabOnSameConnection',
        icon: <iconsMap.CodeOutlined />,
        label: e('newTabOnSameConnection')
      },
      {
        key: 'cloneToNextLayout',
        icon: <iconsMap.CopyOutlined />,
        label: e('cloneToNextLayout'),
        extra: cloneToNextShortcut
      },
      {
        key: 'doRename',
        icon: <iconsMap.EditOutlined />,
        label: e('rename')
      },
      hasSourceBookmark && {
        key: 'editBookmark',
        icon: <iconsMap.ContainerOutlined />,
        label: e('edit') + ' ' + e('bookmarks')
      },
      !window.store.isMobile && {
        key: 'togglePin',
        icon: tab.isPinned
          ? <iconsMap.PushpinFilled />
          : <iconsMap.PushpinOutlined />,
        label: tab.isPinned ? e('unpin') : e('pin')
      },
      {
        key: 'handleReloadTab',
        icon: <iconsMap.ReloadOutlined />,
        label: e('reload'),
        extra: reloadShortcut
      },
      {
        key: 'handleReloadAll',
        icon: <iconsMap.ReloadOutlined />,
        label: e('reloadAll'),
        extra: reloadAllShortcut
      }
    ].filter(Boolean)
    // 本地菜单项（分屏/迁移窗格/关闭左侧与全部/重开已关页签/选色/清除选色）：
    // 构造与定位统一在 tab-menu-local.jsx（P2 批次3 A 类外提），按上游相邻项插入
    insertTabMenuLocalItems(x, {
      tab,
      index,
      getShortcut: key => this.getShortcut(key),
      onSwatchRef: el => { this.colorSwatchEl = el }
    })
    return x
  }

  onContextMenu = ({ key }) => {
    if (key.startsWith('moveToPane-')) {
      return window.store.moveTabToPane(this.props.tab.id, Number(key.split('-')[1]))
    }
    // 菜单项的 key 就是方法名。哪天加了一项只有 key、组件上没有同名方法，
    // 这里不兜住就是一发未捕获 TypeError（实机那轮踩过）
    const handler = this[key]
    if (typeof handler !== 'function') {
      return
    }
    handler.call(this)
  }

  handleContextMenu = () => {
    const rect = this.tabRef.current.getBoundingClientRect()
    const items = this.renderContext()
    window.store.openContextMenu({
      items,
      pos: {
        left: rect.left,
        top: rect.top + 20
      },
      id: this.props.tab.id
    })
  }

  renderEditting (tab, cls) {
    const {
      titleTemp
    } = tab
    return (
      <div className={cls + ' pd1x'}>
        <Input
          value={titleTemp}
          onChange={this.handleChange}
          onBlur={this.handleBlur}
          onPressEnter={this.handleBlur}
        />
      </div>
    )
  }

  renderTitle = (sshTunnelResults, title) => {
    const list = sshTunnelResults.map(({ id, sshTunnel, status, error }, i) => {
      const statusText = sshTunnelStatusText(status)
      return (
        <div key={id || i} className='ssh-tunnel-item'>
          {sshTunnel.name && `[${sshTunnel.name}] `}{formatSshTunnel(sshTunnel)}
          {statusText && ` · ${statusText}`}{error && ` · ${error}`}
        </div>
      )
    })
    return (
      <>
        <div>{title}</div>
        <div className='ssh-tunnel-list-wrapper'>
          {list}
        </div>
      </>
    )
  }

  // 数据库会话：tooltip 展示「连接要点」（引擎 / 位置 / 库 / 用户），
  // 而不是把被截断的 tab 标题再原样重复一遍。
  // 位置只出一行：网络引擎是 host:port，本地文件引擎是库文件全路径
  // （dbConnTarget 按引擎判，切换引擎留下的残留 host 不会串味）
  renderDbTitle (tab, title) {
    const isFile = isDbFileType(tab.dbType)
    const rows = [
      [e('dbType'), dbTypeLabelMap[tab.dbType] || tab.dbType],
      [isFile ? e('dbFile') : e('host'), dbConnTarget(tab, true)],
      [e('dbName'), tab.dbName],
      [e('username'), tab.dbUser],
      // readOnly 缺省即只读（与书签/主进程判定一致）
      [e('readOnly'), tab.readOnly === false ? e('no') : e('yes')]
    ].filter(d => d[1])
    return (
      <>
        <div className='db-tip-title'>{title}</div>
        <div className='db-tip-list'>
          {
            rows.map(([label, value]) => (
              <div className='db-tip-row' key={label}>
                <span className='db-tip-key'>{label}</span>
                <span className='db-tip-val'>{value}</span>
              </div>
            ))
          }
        </div>
      </>
    )
  }

  renderCloseIcon () {
    return (
      <span className='tab-close pointer' onClick={this.handleClose}>
        <CloseOutlined />
      </span>
    )
  }

  render () {
    const {
      isMobile,
      isLast,
      tab,
      currentBatchTabId,
      config
    } = this.props
    const {
      id,
      isEditting,
      status,
      isTransporting,
      sshTunnelResults
    } = tab
    const terminalOnData = window.store.tabActivity.get(id)?.type
    const dragEnabled = !isMobile && !window.store.isTouchDevice
    const active = id === currentBatchTabId
    const bellIcon = !active && window.store.ringingTabIds.has(id) &&
      terminalBellMode(config?.terminalBell) !== terminalBellModes.off
    const outputIcon = showOutputIcon({
      mode: config?.unseenTabOutput,
      terminalOnData,
      unseen: !active && window.store.unseenTabIds.has(id)
    })
    const activeAll = id === window.store.activeTabId
    const cls = classnames(
      `tab-${id}`,
      'tab',
      { active },
      { 'active-all': activeAll },
      {
        'tab-last': isLast
      },
      status
    )
    const title = createName(tab)
    const oscTitle = getOscTitle(tab, config?.useTerminalControlledTitle, config?.hideIP)
    const tooltipLabel = oscTitle
      ? <><div className='tab-osc-tooltip'><bdi>{oscTitle}</bdi></div>{title}</>
      : title
    let tooltipTitle = tooltipLabel
    if (status === statusMap.success && sshTunnelResults?.length) {
      tooltipTitle = this.renderTitle(sshTunnelResults, tooltipLabel)
    } else if (tab.type === terminalDatabaseType) {
      tooltipTitle = this.renderDbTitle(tab, title)
    }
    if (isEditting) {
      return this.renderEditting(tab, cls)
    }
    const dropdownProps = {
      menu: {
        items: this.renderContext(),
        onClick: this.onContextMenu
      },
      trigger: ['contextMenu']
    }
    const { tabCount, color = defaultTabColor } = tab
    const runningQm = window.store.runningQuickCommands[id]
    const styleTag = color
      ? {
          background: color,
          color: isDark(color) ? '#fff' : '#000'
        }
      : {}
    return (
      <Tooltip
        title={tooltipTitle}
        placement='top'
      >
        <div
          className={cls}
          draggable={dragEnabled}
          ref={this.tabRef}
          data-id={id}
          onMouseEnter={config?.switchTabOnHover ? this.onMouseEnter : undefined}
          {...dragEnabled && pick(this, [
            'onDrag',
            'onDragEnter',
            'onDragExit',
            'onDragLeave',
            'onDragOver',
            'onDragStart',
            'onDrop',
            'onDragEnd'
          ])}
        >
          {/* 状态点绝对定位左上角（对齐上游 .tab-status），不占行内宽度 */}
          <div className={'tab-status ' + status} />
          <Dropdown {...dropdownProps}>
            <div
              className='tab-title elli'
              onPointerDownCapture={this.handlePointerDown}
              onTouchStart={this.handleTouchStart}
              onTouchMove={this.handleTouchMove}
              onTouchCancel={this.handlePressEnd}
              onTouchEnd={this.handlePressEnd}
              onContextMenuCapture={this.handleContextMenuCapture}
              onClickCapture={this.handleClickCapture}
              onClick={this.handleClick}
              onDoubleClick={this.handleDoubleClick}
            >
              {
                status === 'error' && (
                  <Loading3QuartersOutlined
                    className='pointer tab-reload mg1r'
                    onClick={this.handleReloadTab}
                    title={e('reload')}
                  />
                )
              }
              <span className='tab-title'>
                {!(config && config.disableTabIndex)
                  ? (
                    <span className='iblock mg1r tab-count' style={styleTag}>{tabCount}</span>
                    )
                  : null}
                {tab.isPinned && <PushpinFilled className='tab-pin' />}
                {tab.icon && createTitleTag(tab)}
                {isDbSession(tab) && <DbEngineMark dbType={tab.dbType} />}
                {
                  runningQm && (
                    <LoadingOutlined
                      className='tab-qm-running mg1r'
                      title={runningQm.name}
                    />
                  )
                }
                <span className='mg1r tab-title-labels'>
                  {oscTitle && (
                    <>
                      <bdi className='tab-osc-title'>{oscTitle}</bdi>
                      <span className='tab-osc-sep'>·</span>
                    </>
                  )}
                  <span className='tab-title-text'>{title}</span>
                </span>
              </span>
            </div>
          </Dropdown>
          {isTransporting && <div className='tab-traffic' />}
          {outputIcon && <BorderlessTableOutlined className='tab-terminal-feed' />}
          {terminalOnData === 'password' && <LockOutlined className='tab-terminal-feed password' />}
          {bellIcon && <BellFilled className='tab-bell-icon' />}
          {
            this.renderCloseIcon()
          }
          {this.renderColorCard()}
        </div>
      </Tooltip>
    )
  }
}

// 本地菜单 handler / 色卡方法（A 类）外提在 tab-menu-local.jsx，安装器挂原型
extendTabMenuLocalApis(Tab)

export default shortcutDescExtend(Tab)
