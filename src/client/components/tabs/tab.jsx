/**
 * file section
 */

import { createRef } from 'react'
import { Component } from 'manate/react/class-components'
import { refsTabs } from '../common/ref'
import {
  CloseOutlined,
  Loading3QuartersOutlined,
  BorderlessTableOutlined,
  LockOutlined,
  PushpinFilled,
  LoadingOutlined,
  BorderOutlined,
  BgColorsOutlined
} from '@ant-design/icons'
import {
  Tooltip,
  Dropdown,
  Popover
} from 'antd'
import message from '../common/message'
import { ColorCard } from '../common/color-card.jsx'
import classnames from 'classnames'
import { pick } from 'lodash-es'
import Input from '../common/input-auto-focus'
import createName, { createTitleTag } from '../../common/create-title'
import { addClass, removeClass } from '../../common/class'
import isDark from '../../common/is-color-dark'
import { action } from 'manate'
import iconsMap from '../sys-menu/icons-map.jsx'
import { shortcutDescExtend } from '../shortcuts/shortcut-handler.js'
import { isDropAfterHalf } from '../../common/drop-position'
import { splitConfig, terminalDatabaseType, dbTypeLabelMap } from '../../common/constants'
import { DbEngineMark, isDbSession } from '../../common/db-engine-mark'
import { dbConnTarget, isDbFileType } from '../../common/db-file'
import getSourceBookmark from '../../common/get-source-bookmark'

const e = window.translate
const onDragCls = 'ondrag-tab'
const onDragOverCls = 'dragover-tab'
const onDragOverAfterCls = 'dragover-tab-after'
// 没设过色时徽标用的默认色，也是色卡打开时的初始值
const defaultTabColor = '#0088cc'

class Tab extends Component {
  constructor (props) {
    super(props)
    this.state = {
      terminalOnData: '',
      colorCardOpen: false,
      colorAnchor: null
    }
    this.id = 'tab-' + this.props.tab.id
    refsTabs.add(this.id, this)
  }

  tabRef = createRef()

  componentWillUnmount () {
    refsTabs.remove(this.id)
    clearTimeout(this.timer)
    this.timer = null
  }

  notifyOnData = () => {
    if (this.state.terminalOnData === 'password') {
      return
    }
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.setState({
      terminalOnData: 'feed'
    })
    this.timer = setTimeout(this.clearTerminalOnData, 4000)
  }

  clearTerminalOnData = () => {
    this.setState({
      terminalOnData: ''
    })
  }

  notifyPasswordPrompt = () => {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.setState({
      terminalOnData: 'password'
    })
  }

  clearPasswordPrompt = () => {
    this.setState({
      terminalOnData: ''
    })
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

  closeTabsLeft = () => {
    window.store.closeTabsLeft(this.props.tab.id)
  }

  closeAllTabs = () => {
    window.store.closeAllTabs(this.props.tab.id)
  }

  // 色卡就是书签创建时用的那一张（components/common/color-card.jsx）。
  // 菜单项只负责把卡片弹出来：点色点 / random / 提交 hex 算"选定"（顺手收起），
  // 右上角拖动取色器算"选色中"（卡片留着，让用户连着调）。
  // 落点是行尾那颗色块（.tab-context-color-swatch）：菜单一收它自己也被卸载，
  // 所以点击这一刻把"色块相对页签"的偏移量下来存进 state —— 弹层定位按
  // offsetParent 链量坐标，锚点必须留在页签的绝对定位体系里（改成 fixed 会让
  // 卡片被甩到 -19178,-10778 那种鬼地方，实机抓到过）。
  setColor = () => {
    const swatch = this.colorSwatchEl
    const tabEl = this.tabRef.current
    const s = swatch && swatch.getBoundingClientRect()
    const t = tabEl && tabEl.getBoundingClientRect()
    this.setState({
      colorCardOpen: true,
      colorAnchor: s && t && s.width
        ? { left: Math.round(s.right - t.left) + 6, top: Math.round(s.top - t.top) }
        : null
    })
  }

  handleColorChange = (color) => {
    this.props.tab.color = color
  }

  handleColorCommit = (color) => {
    this.props.tab.color = color
    this.setState({ colorCardOpen: false })
  }

  // 撤色 = 删掉字段，徽标回到渲染时那份默认色（tab.color 的 destructure 默认值）
  clearTabColor = () => {
    delete this.props.tab.color
  }

  // 色卡挂在页签自己身上而不是菜单项里：菜单一点就关，卡片得活下来。
  // 锚点平时是页签左下角一个 0×0、点不到的占位（tabs.styl 的 .tab-color-anchor）；
  // 从菜单那一行打开时（setColor 量到了色块相对页签的偏移）把它挪到色块右缘，
  // 卡片就弹在行旁边，而不是弹回页签底下。
  renderColorCard = () => {
    const { tab } = this.props
    const { colorAnchor } = this.state
    const anchorStyle = colorAnchor
      ? { left: colorAnchor.left + 'px', top: colorAnchor.top + 'px', bottom: 'auto' }
      : null
    return (
      <Popover
        open={this.state.colorCardOpen}
        onOpenChange={(open) => {
          if (!open) {
            this.setState({ colorCardOpen: false, colorAnchor: null })
          }
        }}
        trigger='click'
        placement={colorAnchor ? 'rightTop' : 'bottomLeft'}
        // 每次打开都重新挂一张卡：hex 输入自己存了草稿，留着的话下次打开显示的还是上回那个色
        destroyTooltipOnHide
        content={
          <ColorCard
            value={tab.color || defaultTabColor}
            onChange={this.handleColorChange}
            onCommit={this.handleColorCommit}
          />
        }
      >
        <span className='tab-color-anchor' style={anchorStyle} />
      </Popover>
    )
  }

  reopenClosedTab = () => {
    window.store.reopenClosedTab()
  }

  stopQuickCommand = () => {
    window.store.stopQuickCommand(this.props.tab.id)
  }

  togglePin = () => {
    const { tab } = this.props
    window.store.pinTab(tab.id, !tab.isPinned)
  }

  splitHorizontal = () => {
    window.store.splitTab('h')
  }

  splitVertical = () => {
    window.store.splitTab('v')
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
    const splitHShortcut = this.getShortcut('app_splitHorizontal')
    const splitVShortcut = this.getShortcut('app_splitVertical')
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
      index > 0 && {
        key: 'closeTabsLeft',
        icon: <iconsMap.CloseCircleOutlined />,
        label: e('closeTabLeft')
      },
      {
        key: 'closeAllTabs',
        icon: <iconsMap.CloseCircleOutlined />,
        label: e('closeAllTabs')
      },
      (window.store.closedTabs || []).length > 0 && {
        key: 'reopenClosedTab',
        icon: <iconsMap.HistoryOutlined />,
        label: e('reopenClosedTab')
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
      {
        key: 'splitHorizontal',
        icon: <iconsMap.SwapOutlined />,
        label: e('splitHorizontal'),
        extra: splitHShortcut
      },
      {
        key: 'splitVertical',
        icon: <iconsMap.BorderHorizontalOutlined />,
        label: e('splitVertical'),
        extra: splitVShortcut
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
        key: 'setColor',
        icon: <BgColorsOutlined />,
        // 行尾那颗色块 = 当前生效色（没设过就是徽标那份默认色），也是色卡的弹出锚点
        label: (
          <span className='tab-context-color-item'>
            {e('setTabColor')}
            <span
              className='tab-context-color-swatch'
              ref={el => { this.colorSwatchEl = el }}
              style={{ background: tab.color || defaultTabColor }}
            />
          </span>
        )
      },
      // 设过色才有"清除"：撤掉字段，徽标回到默认色
      tab.color && {
        key: 'clearTabColor',
        icon: <BgColorsOutlined />,
        label: e('clearTabColor')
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
    // 多 pane 时: 迁移当前 tab 到其他 pane (编号按布局位置, 从 1 开始: 左→右, 上→下)
    const paneCount = splitConfig[window.store.layout]?.children || 1
    let insertAt = x.findIndex(item => item.key === 'splitVertical')
    if (insertAt > -1 && paneCount > 1) {
      insertAt += 1
      for (let b = 0; b < paneCount; b++) {
        if (b === tab.batch) {
          continue
        }
        x.splice(insertAt++, 0, {
          key: `moveToPane-${b}`,
          icon: <iconsMap.SendOutlined />,
          label: `${e('moveToPane')} ${b + 1}`
        })
      }
    }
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
    const list = sshTunnelResults.map(({ sshTunnel: obj, error }, i) => {
      const {
        sshTunnelLocalPort,
        sshTunnelRemoteHost = '127.0.0.1',
        sshTunnelRemotePort,
        sshTunnel,
        sshTunnelLocalHost = '127.0.0.1',
        name
      } = obj
      let tunnel
      if (sshTunnel === 'dynamicForward') {
        tunnel = `socks5://${sshTunnelLocalHost}:${sshTunnelLocalPort}`
      } else if (sshTunnel === 'remoteDynamicForward') {
        tunnel = `socks5://${sshTunnelRemoteHost}:${sshTunnelRemotePort} (${e('remote')})`
      } else {
        tunnel = sshTunnel === 'forwardRemoteToLocal'
          ? `-> ${e('remote')}:${sshTunnelRemoteHost}:${sshTunnelRemotePort} -> ${sshTunnelLocalHost}:${sshTunnelLocalPort}`
          : `-> ${e('local')}:${sshTunnelLocalHost}:${sshTunnelLocalPort} -> ${sshTunnelRemoteHost}:${sshTunnelRemotePort}`
      }
      if (error) {
        tunnel = `error: ${tunnel}`
      }
      if (name) {
        tunnel = `[${name}] ${tunnel}`
      }
      return <div key={tunnel + '-' + i} className='ssh-tunnel-item'>{tunnel}</div>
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
    const {
      terminalOnData
    } = this.state
    const active = id === currentBatchTabId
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
    let tooltipTitle = title
    if (sshTunnelResults) {
      tooltipTitle = this.renderTitle(sshTunnelResults, title)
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
          draggable
          ref={this.tabRef}
          data-id={id}
          {...pick(this, [
            'onDrag',
            ...(config && config.switchTabOnHover ? ['onMouseEnter'] : []),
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
              onClick={this.handleClick}
              onDoubleClick={this.handleDup}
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
                {tab.icon && <span className='mg1r'>{createTitleTag(tab)}</span>}
                {isDbSession(tab) && <DbEngineMark dbType={tab.dbType} />}
                {
                  runningQm && (
                    <LoadingOutlined
                      className='tab-qm-running mg1r'
                      title={runningQm.name}
                    />
                  )
                }
                <span className='mg1r tab-title-text'>{title}</span>
              </span>
            </div>
          </Dropdown>
          {isTransporting && <div className='tab-traffic' />}
          {terminalOnData === 'feed' && <BorderlessTableOutlined className='tab-terminal-feed' />}
          {terminalOnData === 'password' && <LockOutlined className='tab-terminal-feed password' />}
          {
            this.renderCloseIcon()
          }
          {this.renderColorCard()}
        </div>
      </Tooltip>
    )
  }
}

export default shortcutDescExtend(Tab)
