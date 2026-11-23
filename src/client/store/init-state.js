/**
 * init static state
 */
import {
  settingMap,
  defaultBookmarkGroupId,
  fileOperationsMap,
  syncTypes,
  infoTabs,
  openedSidebarKey,
  sidebarPinnedKey,
  leftSideBarOpenKey,
  pinnedQuickCommandBarKey,
  sftpDefaultSortSettingKey,
  batchInputLsKey,
  expandedKeysLsKey,
  checkedKeysLsKey,
  localAddrBookmarkLsKey,
  leftSidePanelWidthKey,
  rightSidebarWidthKey,
  rightPanelPinnedKey,
  cmdHistoryInRightPanelKey,
  quickCommandsInRightPanelKey,
  addPanelWidthLsKey,
  qmSortByFrequencyKey,
  qmGroupByLabelKey,
  qmCollapsedLabelsKey,
  resolutionsLsKey,
  syncServerDataKey,
  splitMap,
  lastAiChatSessionIdKey,
  aiAutoCompressLsKey,
  mobileBreakpoint
} from '../common/constants'
import * as ls from '../common/safe-local-storage'
import { exclude } from 'manate'
import initSettingItem from '../common/init-setting-item'

const e = window.translate

function getDefaultBookmarkGroups (bookmarks) {
  return [
    JSON.stringify({
      title: e(defaultBookmarkGroupId),
      id: defaultBookmarkGroupId,
      bookmarkIds: bookmarks.map(d => d.id),
      color: '#0088cc'
    })
  ]
}

export default () => {
  const layout = ls.getItem('layout') || splitMap.c1
  // 分屏分界线比例 (S2-4 / #4549)：按布局各存一份，切换布局后各自的拖拽结果还在
  const splitRatios = ls.getItemJSON('splitRatios', {})
  // far-left icon bar is open by default; once the user toggles it, honor the
  // saved preference ('true'/'false') from localStorage.
  const storedSideBarOpen = ls.getItem(leftSideBarOpenKey)
  const leftSideBarOpen = storedSideBarOpen === '' ? true : storedSideBarOpen === 'true'
  return {
    // common
    wsInited: false,
    configLoaded: false,
    initLoadingData: false,
    loadTime: 0,
    lastDataUpdateTime: 0,
    tabs: [],
    // 关掉的 tab 快照栈（右键"重新打开已关闭的页签"弹栈重开）。只存可重建的
    // 连接字段，运行时字段在关那一刻就被剪掉；栈顶封顶，防止连关/批量关膨胀。
    closedTabs: [],
    activeTabId: '',
    history: [],
    sshConfigs: [],
    bookmarks: [],
    bookmarksMap: new Map(),
    sidebarPanelTab: 'bookmarks',
    profiles: [],
    bookmarkGroups: getDefaultBookmarkGroups([]),
    _config: {},
    // config 快照缓存版本：任何配置写入都必须 +1（setConfig / initApp）
    _configVersion: 0,
    terminalThemes: [],
    itermThemes: exclude([]),
    currentBookmarkGroupId: defaultBookmarkGroupId,
    splitRatios,
    expandedKeys: ls.getItemJSON(expandedKeysLsKey, [
      defaultBookmarkGroupId
    ]),
    bookmarkSelectMode: false,
    checkedKeys: ls.getItemJSON(checkedKeysLsKey, []),
    addressBookmarks: [],
    addressBookmarksLocal: ls.getItemJSON(localAddrBookmarkLsKey, []),
    openResolutionEdit: false,
    resolutions: ls.getItemJSON(resolutionsLsKey, []),
    // terminalCommandHistory: [{ id, cmd, count, lastUseTime }]
    // Loaded from DB in initData
    terminalCommandHistory: [],

    // workspaces
    workspaces: [],
    workspaceSaveModalVisible: false,

    // init session control
    selectedSessions: [],
    sessionModalVisible: false,

    // 会话顶栏数据 (key=tabId): ssh2 算法 / shell 信息 / 流量等, 见 common/session-bar-data.js
    sessionInfoMap: {},

    // 会话录制状态 (key=tabId): { path, startTime, width, height }, 见 store/session.js toggleSessionRecord
    recState: {},

    // batch input selected tab ids
    _batchInputSelectedTabIds: new Set(),
    // G1 广播输入（设计 §14.2）：同一时刻只有一个主控，targets 为快照
    // { on, sourceTabId, targets: [{tabId,title,host,isProduction}], blocked }
    broadcast: {
      on: false,
      sourceTabId: '',
      targets: [],
      blocked: null
    },
    broadcastPickerOpen: false,
    // 打开广播弹层时的默认档：continuous（顶栏/右键/快捷键） / once（底栏入口）
    broadcastPickerMode: 'continuous',
    aiChatHistory: [],
    agentRunning: false,
    // SEC-13（T04）：本次 run 读过外部工具结果后置 true，面板渲染常驻提示条；
    // run 结束（settle/stop）归 false，不跨轮。server/tool 取最近一次外部
    // 结果的来源，供提示条展示；aiMcpTaintLog 是对象字段审计日志（截断在
    // agent.js 写入侧），断言对象字段（runId/server/tool），不做文本包含断言
    agentTainted: false,
    agentTaintedServer: '',
    agentTaintedTool: '',
    aiMcpTaintLog: [],
    // 外部 MCP 工具（设计 P0-1）。工具集与反查元数据都缓存在这里：
    // - mcpExternalTools：已并入 runTools 的 openaiTools（前缀 mcp__）
    // - mcpExternalToolMeta：alias → { serverId, originalName, annotations,
    //   needsApproval, degraded, degradationNotes }，供审批与徽章读取
    // - mcpServerStates：每台 server 的状态徽章
    // （曾有 mcpToolsFetchedAt 时间戳，是只写不读的死字段，随 T03/F6 三点同删；
    // 门面没有 stale 缓存语义，不要在没有读取方之前把它加回来）
    mcpExternalTools: [],
    mcpExternalToolMeta: {},
    mcpServerStates: [],
    // ask turns and the agent loop compact their conversation when the window
    // gets full; persisted here so the toggle survives a reload
    // (see components/ai/ai-compress.js)
    aiAutoCompress: ls.getItem(aiAutoCompressLsKey) === 'true',
    // live context accounting while an agent loop is running: the agent
    // carries tool schemas and tool results that the session history does
    // not, so it publishes its own figure here (see components/ai/agent.js)
    aiContextInfo: null,
    // 外部（终端 / 数据库页）递交给 AI 面板的一句话：{ text, autoSubmit, source, nonce }
    // 面板消费后置空，见 store/common.js 的 setPendingAiPrompt
    pendingAiPrompt: null,
    currentChatSessionId: window.localStorage.getItem(lastAiChatSessionIdKey) || '',
    showChatSessions: false,

    // sftp
    fileOperation: fileOperationsMap.cp, // cp or mv
    pauseAllTransfer: false,
    transferTab: 'transfer',
    transferHistory: [],
    fileTransfers: [],
    transferToConfirm: {},
    sftpSortSetting: ls.getItemJSON(sftpDefaultSortSettingKey, {
      local: {
        prop: 'modifyTime',
        direction: 'desc'
      },
      remote: {
        prop: 'modifyTime',
        direction: 'desc'
      }
    }),
    layout,
    prevLayout: layout,
    currentLayoutBatch: 0,
    activeTabId0: '',
    activeTabId1: '',
    activeTabId2: '',
    activeTabId3: '',
    terminalInfoProps: {},
    // 右侧面板启动时默认收起（用户手动打开后由交互控制）
    rightPanelVisible: false,
    // 对齐重设计草图：右面板默认 AI 页
    rightPanelTab: 'ai',
    // 右面板「监控」页的资源采集：默认关闭，用户手动开启后才采集
    rightPanelMonitor: false,
    // 对齐重设计草图：右面板默认**停靠(dock)**，内容区（终端/控制条）据此让位。
    // 若是浮层(overlay)，内容区仍按全宽布局，右侧控制条图标会被面板盖住（实测 .term-controls 落在面板区域内）。
    rightPanelPinned: ls.getItem(rightPanelPinnedKey) === null
      ? true
      : ls.getItem(rightPanelPinnedKey) === 'true',
    cmdHistoryInRightPanel: ls.getItem(cmdHistoryInRightPanelKey) === 'true',
    quickCommandsInRightPanel: ls.getItem(quickCommandsInRightPanelKey) === 'true',
    _rightPanelWidth: parseInt(ls.getItem(rightSidebarWidthKey), 10) || 308,
    showAIConfigModal: false,

    // for settings related
    settingItem: initSettingItem([], settingMap.bookmarks),
    settingTab: settingMap.bookmarks, // setting tab
    bookmarkId: undefined,
    showModal: 0,
    // mobile settings view: 'menu' (left col list, default) or 'content' (right col)
    settingMobileView: 'menu',

    // setting sync related
    autoSyncReady: false,
    isSyncingSetting: false,
    isSyncUpload: false,
    isSyncDownload: false,
    syncType: syncTypes.github,
    // syncServerData: {},
    syncServerStatus: ls.getItemJSON(syncServerDataKey, {}),

    // term search
    termSearchOpen: false,
    termSearch: '',
    termSearchMatchCount: 0,
    termSearchMatchIndex: 0,
    _termSearchOptions: {
      caseSensitive: false,
      wholeWord: false,
      regex: false,
      decorations: {
        activeMatchColorOverviewRuler: 'yellow'
      }
    },

    // quick commands
    quickCommands: [],
    // quick commands running longer than a moment, by tab id:
    // { name, index, total, waitFor, asking, count }
    runningQuickCommands: {},
    // id of the quick command waiting in the "run in terminals" picker
    qmRunInTabsId: '',
    // the tab being recorded into a quick command: { tabId, count }
    qmRecording: null,
    // recorded steps waiting in the save form
    qmRecordedSteps: null,
    // prompt steps waiting for an answer:
    // { id, name, label, hidden, multi, shared, tabTitle }
    qmPrompts: [],
    quickCommandId: '',
    openQuickCommandBar: false,
    pinnedQuickCommandBar: ls.getItem(pinnedQuickCommandBarKey) === 'y',
    qmSortByFrequency: ls.getItem(qmSortByFrequencyKey) === 'yes',
    // label headings are opt-in: they make the panel taller, so off by default
    qmGroupByLabel: ls.getItem(qmGroupByLabelKey) === 'yes',
    // label headings the user folded, '' is the "No label" group
    qmCollapsedLabels: ls.getItemJSON(qmCollapsedLabelsKey, []),

    // declarative auto triggers (global; bookmark/session ones live on the tab)
    triggers: [],
    triggerSessionOpen: false,

    // touch-only shortcut bar (see components/terminal/shortcut-bar-entry.jsx)
    shortcutBarVisible: false,
    // px the bar is lifted above a page-overlaying system input panel
    // (iOS / HarmonyOS) — see shortcut-bar.jsx
    shortcutBarKbOffset: 0,

    // sidebar
    // 左侧会话面板启动时默认收起（手动开/关经 setOpenedSideBar 持久化）
    openedSideBar: ls.getItem(openedSidebarKey) || '',
    _leftSidePanelWidth: parseInt(ls.getItem(leftSidePanelWidthKey), 10) || 236,
    // whether the far-left icon bar is open (hide/show works on every platform)
    _leftSideBarOpen: leftSideBarOpen,
    addPanelWidth: parseInt(ls.getItem(addPanelWidthLsKey), 10) || 300,
    menuOpened: false,
    pinned: ls.getItem(sidebarPinnedKey) === 'true',

    // info/help modal
    showInfoModal: false,
    infoModalTab: infoTabs.info,
    commandLineHelp: '',

    // editor
    showEditor: false,
    // set to true to mount the text editor component,
    // so its code is only loaded when user really needs it
    textEditorRequested: false,

    // file/info modal
    showFileModal: false,

    // update
    upgradeInfo: {},

    // serial list related
    serials: [],
    loaddingSerials: false,

    appPath: '',
    exePath: '',
    isPortable: false,
    installSrc: '',
    // where running widgets write their logs, from the main process
    widgetLogPath: '',
    showSshConfigModal: false,
    showWindtermImportModal: false,
    // pending bookmark export request from the AI agent: { filter, ids,
    // requestedAt }, rendered by components/bookmark-export. Null when the
    // panel is closed.
    bookmarkExport: null,

    // batch inputs
    batchInputs: ls.getItemJSON(batchInputLsKey, []),

    // ui
    innerWidth: window.innerWidth,
    height: 500,
    isMaximized: window.pre.runSync('isMaximized'),
    hasNodePty: window.pre.runSync('nodePtyCheck'),
    isMobile: window.innerWidth <= mobileBreakpoint,
    // reflects the input device actually in use, not screen capability — a
    // capability probe only proves the screen can be touched, not whether the
    // user operates it by touch. Seeded false and left to main.jsx, which sets
    // mouse → false / touch → true on the first real pointer event.
    isTouchDevice: false,
    fullscreen: false,
    tabsHeight: 36,

    // widgets
    widgets: [],
    widgetInstances: [],
    autoRunWidgets: [],
    // name of the installed password manager widget, '' without one (the
    // bookmark form shows "Ignore password manager" with one)
    credentialProviderName: '',
    // move item
    openMoveModal: false,
    moveItem: null,
    moveItemIsGroup: false,
    // 多选批量移动: 非空且 length>1 时 move modal 按批量处理
    moveItemIds: []
  }
}
