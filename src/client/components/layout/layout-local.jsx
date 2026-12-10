import { auto } from 'manate/react'
import Layouts from './layouts'
import TabsWrap from '../tabs/index'
import {
  splitConfig,
  quickCommandBoxHeight,
  footerHeight,
  remoteMonitorBarHeight,
  shortcutBarHeight
} from '../../common/constants'
import layoutAlg from './layout-alg'
import calcSessionSize from './session-size-alg'
import useLayoutResize from './use-layout-resize'
import Footer from '../footer/footer-entry-local'
import RemoteMonitorBar from '../remote-monitor/remote-monitor-bar-entry'
import { isRemoteMonitorBarVisible } from '../remote-monitor/visibility'
import { resolveBottomStack } from '../../common/bottom-stack'
import SessionsWrap from '../session/sessions'
import QuickCommandsFooterBox from '../quick-commands/quick-commands-box'
import pixed from './pixed'
import { pick } from 'lodash-es'
import './layout.styl'

export default auto(function Layout (props) {
  const { store } = props
  const {
    layout
  } = store
  const conf = splitConfig[layout]
  // 分屏分界线比例由上游 store/layout.js 统一管理（layoutSplits，按布局各存一份）
  const splits = store.layoutSplits[layout]
  const {
    onHandlePointerDown,
    onHandleKeyDown,
    onHandleDoubleClick
  } = useLayoutResize()

  const calcLayoutStyle = () => {
    const {
      width,
      height,
      isMobile,
      pinnedQuickCommandBar,
      quickCommandsInRightPanel,
      leftSidePanelWidth,
      leftSideBarWidth,
      openedSideBar,
      rightPanelVisible,
      rightPanelWidth,
      inActiveTerminal,
      shortcutBarVisible,
      shortcutBarKbOffset
    } = props.store
    const monitorHeight = isRemoteMonitorBarVisible(props.store) ? remoteMonitorBarHeight : 0
    // a pin left on while the panel is docked in the right side panel reserves
    // nothing: the footer box is not rendered then (quick-commands-box.jsx)
    const qmPinnedHeight = inActiveTerminal &&
      pinnedQuickCommandBar &&
      !quickCommandsInRightPanel
      ? quickCommandBoxHeight
      : 0
    // 底栏避让唯一和式：session = footer + monitor + qm + shortcut + kbOffset
    const stack = resolveBottomStack({
      footer: footerHeight,
      monitor: monitorHeight,
      qm: qmPinnedHeight,
      shortcut: shortcutBarVisible ? shortcutBarHeight : 0,
      kbOffset: shortcutBarVisible ? shortcutBarKbOffset : 0
    })
    const h = height - stack.session
    // 左面板可见即预留宽度（无论是否停靠）：面板列独占左侧，终端不被遮挡。
    // 停靠(pin)仅保留"点击外部不关闭"的行为差异，不再差遮挡行为
    const l = openedSideBar && !isMobile ? leftSideBarWidth + leftSidePanelWidth : leftSideBarWidth
    // 右面板可见即预留宽度（无论是否固定）：面板列独占右侧，终端始终不被遮挡。
    // 固定与不固定仅差快捷命令寄居位置，不再差遮挡行为
    const r = rightPanelVisible && !isMobile ? rightPanelWidth : 0
    // 面板宽只挤压终端区（.sessions + session 尺寸）；.layout-wrap 仅让位常驻
    // 图标栏并保持全宽 —— 标签栏横贯（面板 top = --tabs-bar-h，与其不重叠），
    // 标题栏不再随面板"避让"变窄
    return {
      height: h,
      top: 0,
      left: leftSideBarWidth,
      width: Math.max(0, width - leftSideBarWidth),
      termLeft: l,
      termRight: r,
      termWidth: Math.max(0, width - l - r)
    }
  }

  const layoutSize = calcLayoutStyle()
  const {
    height,
    termLeft,
    termRight,
    termWidth
  } = layoutSize
  // 格子容器（.layout-wrap）两种定位:
  //  - 单格: 恒全宽（仅让位常驻图标栏），标签栏横贯、标题栏不随面板收缩
  //  - 多格: 容器就是终端列本身，分界线/拖动宽度都以它为准，每格标签栏贴
  //    在自己终端正上方；面板上方的空隙由 .layout-wrap::before 顶部装饰带
  //    补齐(layout.styl)，视觉上标题栏仍横贯
  const paneCount = (splitConfig[layout] && splitConfig[layout].children) || 1
  const isSinglePane = paneCount === 1
  const wrapLeft = isSinglePane ? layoutSize.left : termLeft
  const wrapWidth = isSinglePane ? layoutSize.width : termWidth
  const pixedLayoutStyle = pixed({
    height: layoutSize.height,
    top: layoutSize.top,
    left: wrapLeft,
    width: wrapWidth
  })
  const pixedTermStyle = pixed({
    height: layoutSize.height,
    top: layoutSize.top,
    left: termLeft,
    width: termWidth
  })
  const styles = layoutAlg(layout, wrapWidth, height, splits)
  const layoutProps = {
    layout,
    wrapStyles: styles.wrapStyles,
    handleStyles: styles.handleStyles,
    layoutStyle: {
      ...pixedLayoutStyle,
      '--sidebar-inset': pixedLayoutStyle.left,
      '--session-inset': `${termLeft}px`,
      '--session-right-inset': `${isSinglePane ? 0 : termRight}px`
    },
    splits,
    onHandlePointerDown,
    onHandleKeyDown,
    onHandleDoubleClick
  }
  const sizes = calcSessionSize(layout, termWidth, height, splits)

  function renderSessions (conf, layout) {
    const {
      store
    } = props
    const { tabs } = store
    const tabsBatch = {}
    for (const tab of tabs) {
      let { batch } = tab
      // Guard against tabs with missing/invalid batch (e.g. created by
      // MCP/AI operations before sanitization). Route them to pane 0
      // instead of crashing or disappearing.
      batch = Number(batch)
      if (!Number.isInteger(batch) || batch < 0 || batch >= sizes.length) {
        batch = 0
      }
      if (!tabsBatch[batch]) {
        tabsBatch[batch] = []
      }
      tabsBatch[batch].push(tab)
    }
    return sizes.map((v, i) => {
      const sessProps = {
        batch: i,
        layout,
        currentBatchTabId: store[`activeTabId${i}`],
        ...v,
        tabs: tabsBatch[i] || [],
        ...pick(store, [
          'isMaximized',
          'config',
          'resolutions',
          'fileOperation',
          'pinnedQuickCommandBar',
          'tabsHeight',
          'appPath',
          'addPanelWidth',
          'pinned',
          'isMobile'
        ])
      }
      return (
        <TabsWrap
          key={'sess' + i}
          {...sessProps}
        />
      )
    })
  }

  const footerProps = {
    store
  }
  const qmProps = {
    store
  }
  const sessionsProps = {
    styles: styles.wrapStyles,
    sizes,
    width: termWidth,
    height,
    layoutStyle: pixedTermStyle,
    ...pick(store, [
      'activeTabId',
      'activeTabId0',
      'activeTabId1',
      'activeTabId2',
      'activeTabId3',
      'batch',
      'resolutions',
      'fileOperation',
      'file',
      'pinnedQuickCommandBar',
      'tabsHeight',
      'appPath',
      'pinned',
      'config',
      'fullscreen'
    ]),
    tabs: store.tabs,
    layout
  }
  return [
    <Layouts {...layoutProps} key='layouts'>
      {renderSessions(conf, layout)}
    </Layouts>,
    <SessionsWrap key='SessionsWrap' {...sessionsProps} />,
    <QuickCommandsFooterBox
      key='QuickCommandsFooterBox'
      {...qmProps}
    />,
    <RemoteMonitorBar
      key='RemoteMonitorBar'
      store={store}
      style={{ left: termLeft, width: termWidth, height: remoteMonitorBarHeight }}
    />,
    <Footer
      key='Footer'
      {...footerProps}
    />
  ]
})
