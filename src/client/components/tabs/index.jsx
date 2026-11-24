/**
 * session tabs component
 */

import { Component } from 'manate/react/class-components'
import React from 'react'
import runIdle from '../../common/run-idle'
import { throttle } from 'lodash-es'
import TabTitle from './tab-title'
import {
  DownOutlined,
  LeftOutlined,
  RightOutlined
} from '@ant-design/icons'
import { Dropdown } from 'antd'
import Tab from './tab'
import LayoutMenu from './layout-menu'
import './tabs.styl'
import {
  tabWidth,
  tabMargin,
  extraTabWidth,
  windowControlWidth,
  getWindowControlsOverlayWidth,
  isMacJs,
  splitConfig
} from '../../common/constants'
import WindowControl from './window-control'
import AddBtn from './add-btn'
import AppDrag from './app-drag'
import NoSession from './no-session'
import classNames from 'classnames'

export default class Tabs extends Component {
  constructor (props) {
    super(props)
    this.tabsRef = React.createRef()
    this.domRef = React.createRef()
    this.state = {
      overflow: false,
      // tabs-wrapper 总宽（不含 extraTabWidth）：commit 后实测写入，
      // 未测前为 null，render 用保守估算兜底（见 getTabsWidthAll）
      wrapWidth: null
    }
    // 上次测量时的布局输入快照：只在真正影响标签宽度的输入变化时重测
    this.measuredLayoutKey = ''
  }

  componentDidMount () {
    const {
      tabsRef
    } = this
    tabsRef.current.addEventListener('wheel', this.handleWheelEvent, {
      passive: false
    })
    this.measureWrapWidth()
    // Tab widths follow their titles, so they can change without a tab being
    // added or removed, such as on rename. Watch them to keep the wrapper width
    // and the overflow state in step with the tabs.
    this.resizeObserver = new ResizeObserver(this.handleTabsResize)
    this.observeTabs()
  }

  componentDidUpdate (prevProps) {
    // 标签标题变化由 ResizeObserver 驱动重测；这里只在数量/布局/面板/窗口
    // 变化时测量，避免每次父组件重渲染都做 querySelectorAll + 强制布局
    const { store } = window
    const layoutKey = [
      window.innerWidth,
      store.leftSideBarWidth,
      store.leftSidePanelWidth,
      store.openedSideBar ? 1 : 0,
      store.rightPanelVisible ? 1 : 0,
      store.rightPanelWidth,
      (this.props.tabs || []).length,
      this.props.isMobile ? 1 : 0,
      this.props.batch,
      this.props.width
    ].join('|')
    if (layoutKey !== this.measuredLayoutKey) {
      // 测量未就绪（移动端/首帧 DOM 未挂）时不记快照，下次 update 再试
      if (this.measureWrapWidth()) {
        this.measuredLayoutKey = layoutKey
      }
    }
    if (
      prevProps.currentBatchTabId !== this.props.currentBatchTabId ||
      prevProps.width !== this.props.width ||
      (prevProps.tabs || []).length !== (this.props.tabs || []).length
    ) {
      this.adjustScroll()
    }
    this.observeTabs()
  }

  componentWillUnmount () {
    this.resizeObserver.disconnect()
  }

  observeTabs = () => {
    const { resizeObserver, domRef } = this
    resizeObserver.disconnect()
    if (!domRef.current) {
      return
    }
    domRef.current.querySelectorAll('.tab').forEach(el => {
      resizeObserver.observe(el)
    })
  }

  // render reads the tab widths from the DOM before React commits the new
  // titles, so render again once the measured widths differ
  handleTabsResize = () => {
    if (this.tabsWidth() !== this.renderedTabsWidth) {
      this.setState({
        overflow: this.isOverflow()
      })
      // 本项目另有 wrapWidth 实测缓存（getTabsWidthAll 的数据源）：tab 宽度
      // 变化时一并重测。否则 overflow 恰好没变时 React 会 bail out 掉上面那次
      // setState，componentDidUpdate 不再跑，wrapper 宽度停留在旧值
      this.measureWrapWidth()
    }
  }

  modifier = (...args) => {
    runIdle(() => this.setState(...args))
  }

  handleNewTab = () => {
    window.store.addTab(undefined, undefined, this.props.batch)
  }

  handleNewSsh = () => {
    window.store.onNewSsh()
  }

  tabsWidth = () => {
    const { batch } = this.props
    return Array.from(
      document.querySelectorAll(`.v${batch + 1} .tab`)
    ).reduce((prev, c) => {
      return prev + c.clientWidth
    }, 0)
  }

  // commit 后实测 tabs-wrapper 总宽并写入 state；render 期间读 DOM 拿的是
  // 提交前的旧值——分屏挂载新格子时 .tab 尚未入 DOM（测到 0），wrapper 被
  // 写成 134px 的窄宽度导致 tab 换行、胶囊冒出标签条，直到下一次无关
  // 重渲染才自愈。只在 commit 后（componentDidMount/Update）测量可根治
  measureWrapWidth = () => {
    if (this.props.isMobile || !this.domRef.current) {
      return false
    }
    const len = (this.props.tabs || []).length
    const w = tabMargin * len + 10 + this.tabsWidth()
    if (w !== this.state.wrapWidth) {
      this.setState({ wrapWidth: w })
    }
    return true
  }

  // render 用：优先实测值；未测前按 tab 标称上限保守估算（偏大不换行）
  getTabsWidthAll = () => {
    if (this.state.wrapWidth !== null) {
      return this.state.wrapWidth
    }
    const len = (this.props.tabs || []).length
    return tabMargin * len + 10 + len * (tabWidth + 40)
  }

  isOverflow = () => {
    if (this.props.isMobile || !this.domRef.current) {
      return false
    }
    const { tabs = [] } = this.props
    const len = tabs.length
    const addBtnWidth = 22
    const tabsWidth = this.tabsWidth() + tabMargin * len + addBtnWidth
    const tabsInnerWidth = this.getInnerWidth()
    return tabsWidth > tabsInnerWidth
  }

  getInnerWidth = () => {
    const { batch } = this.props
    const cls = `.v${batch + 1} .tabs-inner`
    const inner = document.querySelector(cls)
    return inner ? inner.clientWidth : 0
  }

  handleAdd = e => {
    if (!e.target.className.includes('tabs-wrapper')) {
      return
    }
    window.store.addTab(
      undefined, undefined,
      this.props.batch
    )
  }

  handleTabAdd = () => {
    if (!window.store.hasNodePty) {
      window.store.onNewSsh()
      return
    }
    window.store.addTab(
      undefined, undefined,
      this.props.batch
    )
  }

  // desktop tabs bar renders pinned tabs first: stable partition that keeps
  // the original relative order inside the pinned and unpinned groups.
  // store.tabs order itself is untouched by pinning.
  getSortedTabs = () => {
    const { tabs = [] } = this.props
    return [
      ...tabs.filter(t => t.isPinned),
      ...tabs.filter(t => !t.isPinned)
    ]
  }

  adjustScroll = () => {
    if (this.props.isMobile || !this.domRef.current) {
      return
    }
    const { currentBatchTabId, batch } = this.props
    const tabs = this.getSortedTabs()
    const index = tabs.findIndex(t => t.id === currentBatchTabId)
    const tabsDomWith = Array.from(
      document.querySelectorAll(`.v${batch + 1} .tab`)
    ).slice(0, index + 2).reduce((prev, c) => {
      return prev + c.clientWidth
    }, 0)
    const w = (index + 1) * tabMargin + tabsDomWith
    const tabsInnerWidth = this.getInnerWidth()
    const scrollLeft = w > tabsInnerWidth
      ? w - tabsInnerWidth
      : 0
    this.domRef.current.scrollTo({ left: scrollLeft, behavior: 'smooth' })
    this.setState({
      overflow: this.isOverflow()
    })
  }

  handleScrollLeft = () => {
    if (!this.domRef.current) {
      return
    }
    let { scrollLeft } = this.domRef.current
    scrollLeft = scrollLeft - tabMargin - tabWidth
    if (scrollLeft < 0) {
      scrollLeft = 0
    }
    this.domRef.current.scrollTo({ left: scrollLeft, behavior: 'smooth' })
  }

  handleScrollRight = () => {
    if (!this.domRef.current) {
      return
    }
    let { scrollLeft } = this.domRef.current
    scrollLeft = scrollLeft + tabMargin + tabWidth
    if (scrollLeft < 0) {
      scrollLeft = 0
    }
    this.domRef.current.scrollTo({ left: scrollLeft, behavior: 'smooth' })
  }

  handleWheelEvent = throttle((e) => {
    if (this.isOverflow()) {
      if (e.deltaY < 0) {
        this.handleScrollLeft()
      } else {
        this.handleScrollRight()
      }
    }
  }, 100, { leading: true, trailing: true })

  handleClickMenu = ({ key }) => {
    const id = key.split('##')[1]
    window.store['activeTabId' + this.props.batch] = id
  }

  renderAddBtn = () => {
    const cls = classNames(
      'pointer tabs-add-btn font16',
      {
        empty: !this.props.tabs?.length
      }
    )
    return (
      <AddBtn
        className={cls}
        empty={!this.props.tabs?.length}
        batch={this.props.batch}
        addPanelWidth={this.props.addPanelWidth}
      />
    )
  }

  getTabsExtraStyle = () => {
    if (this.props.isMobile || !window.store.rightPanelVisible) {
      return null
    }
    const isSinglePane = (splitConfig[this.props.layout]?.children || 1) === 1
    return {
      right: isSinglePane ? window.store.rightPanelWidth : 0
    }
  }

  renderNoExtra () {
    return (
      <div className='tabs-extra pd1x' style={this.getTabsExtraStyle()}>
        {this.renderLayoutMenu()}
      </div>
    )
  }

  renderExtra () {
    const items = this.getSortedTabs().map((t, i) => {
      return {
        key: i + '##' + t.id,
        label: (
          <span><TabTitle tab={t} config={this.props.config} /></span>
        ),
        onClick: () => this.handleClickMenu({ key: i + '##' + t.id })
      }
    })
    const dropProps = {
      className: 'tabs-add-btn font16',
      menu: {
        items
      },
      placement: 'bottomRight'
    }
    return (
      <div className='tabs-extra pd1x' style={this.getTabsExtraStyle()}>
        {this.renderAddBtn()}
        <LeftOutlined
          className='mg1l iblock pointer font12 tab-scroll-icon'
          onClick={this.handleScrollLeft}
        />
        <RightOutlined
          className='mg1x iblock pointer font12 tab-scroll-icon'
          onClick={this.handleScrollRight}
        />
        <Dropdown
          {...dropProps}
        >
          <DownOutlined className='tabs-dd-icon' />
        </Dropdown>
        {
          this.renderLayoutMenu()
        }
      </div>
    )
  }

  renderContent () {
    if (window.store.hasNativeTitleStrip) {
      return this.renderContentInner()
    }
    return (
      <AppDrag>
        {this.renderContentInner()}
      </AppDrag>
    )
  }

  renderContentInner () {
    const { width } = this.props
    const tabs = this.getSortedTabs()
    const len = tabs.length
    // 上游 #4623：render 期间记录本次渲染所依据的 tab 实测宽，供 ResizeObserver
    // 判断"宽度是否真的变了"；总宽仍走本项目的 getTabsWidthAll()（实测缓存，
    // 未测前按标称上限保守估算，避免分屏新格子首帧 wrapper 过窄导致换行）
    this.renderedTabsWidth = this.tabsWidth()
    const tabsWidthAll = this.getTabsWidthAll()
    const { overflow } = this.state
    const left = overflow
      ? '100%'
      : tabsWidthAll
    // 右栏可见时，标签可用宽已扣除右栏，窗口三键由 .tabs-corner 单独覆盖在
    // 右栏上方；其余控件退到右栏左缘，不再重复预留三键宽度。
    const isPrimary = this.shouldRenderWindowControl()
    const reserveWindowControls = isPrimary && !window.store.rightPanelVisible
    const w1 = reserveWindowControls
      ? (isMacJs && (window.store.isSystemTitleBar || window.et.isWebApp) ? 30 : this.getExtraTabWidth())
      : 0
    const style = {
      width: Math.max(0, width - w1 - 166)
    }
    return (
      <div
        className='tabs-inner'
        ref={this.domRef}
        style={style}
      >
        <div
          style={{
            left
          }}
        />
        <div
          className='tabs-wrapper relative'
          style={{
            width: tabsWidthAll + extraTabWidth + 10
          }}
          onDoubleClick={this.handleAdd}
        >
          {
            tabs.map((tab, i) => {
              const isLast = i === len - 1
              const tabProps = {
                ...this.props,
                tab,
                isLast,
                addTab: this.handleTabAdd,
                tabIndex: i
              }
              return (
                <Tab
                  {...tabProps}
                  key={tab.id}
                />
              )
            })
          }
          {
            overflow
              ? null
              : this.renderAddBtn()
          }
        </div>
      </div>
    )
  }

  renderLayoutMenu = () => {
    return (
      <LayoutMenu
        layout={this.props.layout}
        visible={this.shouldRenderWindowControl()}
      />
    )
  }

  // 只有窗口三键允许覆盖右栏；布局菜单留在 tabs-extra，随左右侧栏避让。
  renderCornerControls = () => {
    if (window.store.hasNativeTitleStrip || !this.shouldRenderWindowControl()) {
      return null
    }
    return (
      <div className='tabs-corner'>
        <WindowControl
          store={window.store}
        />
      </div>
    )
  }

  shouldRenderWindowControl = () => {
    const { layout, batch } = this.props
    const batchToRender = {
      c1: 0,
      c2: 1,
      c3: 2,
      r2: 0,
      r3: 0,
      c2x2: 1,
      c1r2: 1,
      r1c2: 0
    }
    return batch === batchToRender[layout]
  }

  // 右栏可见时，无论是否固定都独占右侧列；原生三键由右栏顶部承载，
  // 标签操作区只需退到右栏左缘，不再预留 caption strip。
  wcoBarNeedsClearance = () => {
    const {
      isMobile,
      isWindowControlsOverlay,
      rightPanelVisible
    } = window.store
    if (!isWindowControlsOverlay || !this.shouldRenderWindowControl()) {
      return false
    }
    return !(!isMobile && rightPanelVisible)
  }

  getExtraTabWidth = () => {
    if (!this.shouldRenderWindowControl()) {
      return 0
    }
    // 自绘三键固定在窗口右上角；右栏可见时由 tabs-extra 整体退让，不重复扣减。
    if (!window.store.isWindowControlsOverlay) {
      return windowControlWidth
    }
    return this.wcoBarNeedsClearance()
      ? getWindowControlsOverlayWidth()
      : 0
  }

  // 自绘三键所在格子固定为 .has-corner；右栏可见时 tabs-extra 通过内联
  // right 退到右栏左缘，其余格子保持在自身标签栏右缘。
  tabsClassName = (extra) => {
    return classNames('tabs', extra, {
      'wco-bar': this.wcoBarNeedsClearance(),
      'has-corner': !this.props.isMobile &&
        !window.store.hasNativeTitleStrip &&
        this.shouldRenderWindowControl()
    })
  }

  renderWindowControl = () => {
    if (this.shouldRenderWindowControl()) {
      return (
        <WindowControl
          store={window.store}
        />
      )
    }
    return null
  }

  renderMobileTabsDropdown (items) {
    return (
      <Dropdown
        menu={{ items }}
        placement='bottomRight'
        trigger={['click']}
      >
        <DownOutlined className='tabs-dd-icon' />
      </Dropdown>
    )
  }

  renderMobileTabsExtra (items) {
    return (
      <div className='mobile-tabs-extra'>
        {this.renderAddBtn()}
        {
          items && items.length
            ? this.renderMobileTabsDropdown(items)
            : null
        }
      </div>
    )
  }

  renderMobileTabsInner (currentTabEl) {
    const inner = (
      <div className='tabs-inner mobile-tabs-inner'>
        {currentTabEl}
      </div>
    )
    if (window.store.hasNativeTitleStrip) {
      return inner
    }
    return (
      <AppDrag>
        {inner}
      </AppDrag>
    )
  }

  renderMobileTabs () {
    const { tabs = [], currentBatchTabId } = this.props
    const currentTab = tabs.find(t => t.id === currentBatchTabId)
    const items = tabs.map((t, i) => {
      return {
        key: i + '##' + t.id,
        label: (
          <span><TabTitle tab={t} config={this.props.config} /></span>
        ),
        onClick: () => this.handleClickMenu({ key: i + '##' + t.id })
      }
    })
    const tabProps = {
      ...this.props,
      tab: currentTab,
      isLast: true,
      addTab: this.handleTabAdd,
      tabIndex: 0
    }
    const currentTabEl = currentTab
      ? <Tab {...tabProps} key={currentTab.id} />
      : null
    return (
      <div className={this.tabsClassName('mobile-tabs')} ref={this.tabsRef}>
        {this.renderMobileTabsInner(currentTabEl)}
        {this.renderMobileTabsExtra(items)}
        {this.renderWindowControl()}
      </div>
    )
  }

  renderTabs () {
    const { overflow } = this.state
    if (this.props.isMobile) {
      return this.renderMobileTabs()
    }
    return (
      <div className={this.tabsClassName()} ref={this.tabsRef}>
        {this.renderContent()}
        {this.renderCornerControls()}
        {
          overflow
            ? this.renderExtra()
            : this.renderNoExtra()
        }
      </div>
    )
  }

  renderNoSession = () => {
    const { layout, batch } = this.props
    // 走到这里说明本窗格没有 tab；单窗格布局下没有"关闭此窗格"的概念
    const multiPane = ((splitConfig[layout] && splitConfig[layout].children) || 1) > 1
    return (
      <NoSession
        height={this.props.height}
        onNewTab={this.handleNewTab}
        onNewSsh={this.handleNewSsh}
        batch={batch}
        onClosePane={multiPane ? () => window.store.closePane(batch) : undefined}
      />
    )
  }

  render () {
    const {
      tabs
    } = this.props
    if (!tabs || !tabs.length) {
      return (
        <div className='tabs-outer'>
          {this.renderTabs()}
          {this.renderNoSession()}
        </div>
      )
    }
    return this.renderTabs()
  }
}
