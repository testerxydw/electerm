/**
 * session tabs component
 */

import { Component } from 'manate/react/class-components'
import React from 'react'
import runIdle from '../../common/run-idle'
import { throttle } from 'lodash-es'
import SessionList from './session-list'
import { refs } from '../common/ref'
import {
  LeftOutlined,
  RightOutlined
} from '@ant-design/icons'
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
    this.domRef = React.createRef()
    this.rowRef = React.createRef()
    this.state = {
      overflow: false
    }
  }

  componentDidMount () {
    refs.add('tab-bar-' + this.props.batch, this)
    this.resizeObserver = new ResizeObserver(this.updateOverflow)
    this.observeTabBar()
  }

  componentDidUpdate (prevProps) {
    this.observeTabBar()
    if (
      prevProps.currentBatchTabId !== this.props.currentBatchTabId ||
      prevProps.width !== this.props.width ||
      (prevProps.tabs || []).length !== (this.props.tabs || []).length
    ) {
      this.adjustScroll()
    }
  }

  componentWillUnmount () {
    refs.remove('tab-bar-' + this.props.batch)
    this.resizeObserver.disconnect()
    this.scrollByWheel.cancel()
  }

  observeTabBar () {
    const row = this.rowRef.current
    if (row === this.observedRow) return
    this.resizeObserver.disconnect()
    this.observedRow = row
    if (row) {
      this.resizeObserver.observe(row)
      this.resizeObserver.observe(this.domRef.current)
    }
    this.updateOverflow()
  }

  updateOverflow = () => {
    const row = this.rowRef.current
    const overflow = !!(row && this.props.tabs?.length && row.offsetWidth > this.domRef.current.clientWidth)
    if (overflow !== this.state.overflow) {
      this.setState({ overflow })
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

  handleAdd = e => {
    if (e.target !== e.currentTarget) {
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
    if (this.props.isMobile) return tabs
    return [
      ...tabs.filter(t => t.isPinned),
      ...tabs.filter(t => !t.isPinned)
    ]
  }

  adjustScroll = () => {
    if (this.props.isMobile || !this.domRef.current) {
      return
    }
    const { currentBatchTabId } = this.props
    const tabs = this.getSortedTabs()
    const index = tabs.findIndex(t => t.id === currentBatchTabId)
    const tabsDomWith = Array.from(
      this.domRef.current.querySelectorAll('.tab')
    ).slice(0, index + 2).reduce((prev, c) => {
      return prev + c.clientWidth
    }, 0)
    const w = (index + 1) * tabMargin + tabsDomWith
    const tabsInnerWidth = this.domRef.current.clientWidth
    const scrollLeft = w > tabsInnerWidth
      ? w - tabsInnerWidth
      : 0
    this.domRef.current.scrollTo({ left: scrollLeft, behavior: 'smooth' })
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

  handleWheelEvent = e => {
    // React bubbles events from portaled popups through the tab bar. Check
    // containment while currentTarget is still available, before throttling.
    if (!e.currentTarget.contains(e.target)) return
    // Leave horizontal gestures, Shift+wheel and shortcuts to their handlers.
    if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey ||
      Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return
    this.scrollByWheel(e.deltaY)
  }

  scrollByWheel = throttle((deltaY) => {
    if (this.state.overflow) {
      if (deltaY < 0) {
        this.handleScrollLeft()
      } else {
        this.handleScrollRight()
      }
    }
  }, 100, { leading: true, trailing: true })

  renderSessionList (tabs) {
    return (
      <SessionList
        tabs={tabs}
        isMobile={this.props.isMobile}
        config={this.props.config}
        batch={this.props.batch}
      />
    )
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
        {this.renderSessionList(this.getSortedTabs())}
      </div>
    )
  }

  renderContent () {
    const { showLayoutMenu, layout } = this.props
    const content = (
      <>
        {showLayoutMenu && <LayoutMenu key={layout} layout={layout} />}
        {this.renderContentInner()}
      </>
    )
    if (window.store.hasNativeTitleStrip) {
      return content
    }
    return <AppDrag>{content}</AppDrag>
  }

  renderContentInner () {
    const tabs = this.getSortedTabs()
    const len = tabs.length
    const { overflow } = this.state
    // 右栏可见时，标签可用宽已扣除右栏，窗口三键由 .tabs-corner 单独覆盖在
    // 右栏上方；其余控件退到右栏左缘，不再重复预留三键宽度。
    const isPrimary = this.shouldRenderWindowControl()
    const reserveWindowControls = isPrimary && !window.store.rightPanelVisible
    const w1 = reserveWindowControls
      ? (isMacJs && (window.store.isSystemTitleBar || window.et.isWebApp) ? 30 : this.getExtraTabWidth())
      : 0
    const isSinglePane = (splitConfig[this.props.layout]?.children || 1) === 1
    const sidePanelClearance = isSinglePane
      ? (window.store.openedSideBar ? window.store.leftSidePanelWidth : 0) +
        (window.store.rightPanelVisible ? window.store.rightPanelWidth : 0)
      : 0
    const style = {
      width: `max(0px, calc(100% - ${w1 + 166 + sidePanelClearance}px))`
    }
    return (
      <div
        className='tabs-inner'
        ref={this.domRef}
        style={style}
      >
        <div
          className='tabs-wrapper relative'
          style={{ paddingRight: extraTabWidth }}
          onDoubleClick={this.handleAdd}
        >
          <div ref={this.rowRef} className={classNames('tabs-row', { overflow })}>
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

  tabBarProps (extra) {
    const clearsOverlay = this.wcoBarNeedsClearance()
    const ownsTitleBar = this.shouldRenderWindowControl()
    const hasWindowControls = !isMacJs && !window.store.isSystemTitleBar && ownsTitleBar
    const style = { paddingLeft: this.props.tabBarInset }
    if (clearsOverlay) {
      style['--wco-controls-width'] = `${getWindowControlsOverlayWidth()}px`
    } else if (hasWindowControls) {
      style['--tab-controls-width'] = `${windowControlWidth}px`
    }
    return {
      className: classNames('tabs', extra, {
        'wco-bar': clearsOverlay,
        // 本地 has-corner：自绘三键让位；上游 has-drag-area（ff0af34af）：40px 拖拽区
        'has-corner': !this.props.isMobile &&
          !window.store.hasNativeTitleStrip &&
          this.shouldRenderWindowControl(),
        'has-drag-area': ownsTitleBar && !window.et.isWebApp && !window.store.hasNativeTitleStrip,
        'has-layout-menu': this.props.showLayoutMenu && !this.props.isMobile
      }),
      style,
      // React prop instead of a listener on the mount-time node: the tab bar
      // swaps its root DOM node when tabs go from empty to non-empty (the
      // .tabs-outer wrapper), which silently dropped the wheel handler.
      onWheel: this.handleWheelEvent
    }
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

  renderMobileTabsExtra (tabs) {
    return (
      <div className='mobile-tabs-extra'>
        {this.renderAddBtn()}
        {
          tabs.length
            ? this.renderSessionList(tabs)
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
      <div {...this.tabBarProps('mobile-tabs')}>
        {this.renderMobileTabsInner(currentTabEl)}
        {this.renderMobileTabsExtra(tabs)}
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
      <div {...this.tabBarProps()}>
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
