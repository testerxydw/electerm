/**
 * constants
 */
import { isMacJs } from './platform.js'
import { defaultThemeId, defaultThemeLightId } from './theme-defaults.js'
import logoPath1Ref from '@electerm/electerm-resource/res/imgs/electerm-round-128x128.png'
import logoPath2Ref from '@electerm/electerm-resource/res/imgs/electerm.png'
import logoPath3Ref from '@electerm/electerm-resource/res/imgs/electerm-watermark.png'
export const packInfo = typeof window.et.packInfo === 'undefined' ? window.pre.packInfo : window.et.packInfo
const buildConst = (props) => {
  return props.reduce((prev, key) => {
    return {
      ...prev,
      [key]: key
    }
  }, {})
}

export const logoPath1 = logoPath1Ref.replace(/^\//, '') + '?ver=' + packInfo.version
export const logoPath2 = logoPath2Ref.replace(/^\//, '') + '?ver=' + packInfo.version
export const logoPath3 = logoPath3Ref.replace(/^\//, '') + '?ver=' + packInfo.version
export const maxEditFileSize = 1024 * 3000
export const defaultBookmarkGroupId = 'default'
export const newBookmarkIdPrefix = 'new-bookmark'
export const unexpectedPacketErrorDesc = 'Unexpected packet'
export const noTerminalBgValue = '[🚫]'
export const textTerminalBgValue = '[📝]'
export const sftpRetryInterval = 3000
export const maxBookmarkGroupTitleLength = 33
export const termControlHeight = 32
export const maxDragMove = 30
export const splitDraggerWidth = 5
export const minTerminalWidth = 90
export const minTerminalFontSize = 5
export const filePropMinWidth = 1
export const contextMenuHeight = 28
export const contextMenuWidth = 280
export const contextMenuPaddingTop = 10
export const sidebarWidth = 50
export const maxHistory = 50
export const maxTransport = 5
export const maxSftpHistory = 20
export const maxZoom = 8
export const minZoom = 0.5
export const extraTabWidth = 113

export const tabWidth = 160

export const tabMargin = 1

export const fileTypeMap = {
  link: 'l',
  directory: 'd'
}

export const statusMap = buildConst([
  'default',
  'success',
  'error',
  'processing',
  'warning'
])

export const connectionMap = buildConst([
  'ssh',
  'telnet',
  'serial',
  'local',
  'web',
  'rdp',
  'vnc',
  'ftp',
  'spice',
  'database'
])

// 数据库引擎（P0 mysql/redis；P1 postgres；P2 tidb/oceanbase 兼容 mysql 协议；
// P3 sqlite 本地文件；P4 kingbase 兼容 postgres 协议，默认端口 54321）
export const dbTypeMap = buildConst([
  'mysql',
  'redis',
  'postgres',
  'tidb',
  'oceanbase',
  'sqlite',
  'kingbase'
])

// 各引擎默认端口
export const dbDefaultPortMap = {
  mysql: 3306,
  redis: 6379,
  postgres: 5432,
  tidb: 4000,
  oceanbase: 2881,
  kingbase: 54321
}

// 本地文件引擎：没有 host/port/user/password，连接表单据此隐藏网络字段，
// 引擎下拉也据此跳过"联动默认端口"，页签/错误卡片把连接目标改成库文件（H8a）。
// 集合本体在 db-file.js —— 那份需要能被 node 单测 import（constants.js 依赖 window，不能），
// 这里原样再导出，保持既有 `from 'constants'` 的引用点不动。
export { dbFileTypes } from './db-file.js'

// 引擎显示名（书签表单下拉 + tab 标题前缀 / tooltip 共用，避免多处字面量不一致）
export const dbTypeLabelMap = {
  [dbTypeMap.mysql]: 'MySQL',
  [dbTypeMap.redis]: 'Redis',
  [dbTypeMap.postgres]: 'PostgreSQL',
  [dbTypeMap.tidb]: 'TiDB',
  [dbTypeMap.oceanbase]: 'OceanBase',
  [dbTypeMap.kingbase]: 'KingbaseES',
  [dbTypeMap.sqlite]: 'SQLite'
}

export const authTypeMap = buildConst([
  'password',
  'privateKey',
  'profiles'
])

// 底栏三合一：statusbar(26)/app-kbar(30) 已并入 footer 单条，仅保留 footerHeight
// 顶栏已还原 master 式（无独立 title-bar 组件）
export const footerHeight = 30
export const remoteMonitorBarHeight = 28
export const quickCommandBoxHeight = 180
export const shortcutBarHeight = 44
export const shortcutBarLsKey = 'shortcut-bar-buttons'
// 上次会话快照 (退出前自动保存的 workspace 状态, 启动时恢复)
export const lastWorkspaceKey = 'last-workspace'
export { isWin, isMac, isMacJs } from './platform.js'
export const ctrlOrCmd = isMacJs ? 'cmd' : 'ctrl'
export const typeMap = buildConst([
  'remote',
  'local'
])

export const paneMap = buildConst([
  'ssh',
  'sftp',
  'terminal',
  'fileManager'
])

export const settingMap = buildConst([
  'setting',
  'bookmarks',
  'terminalThemes',
  'bookmarkGroups',
  'quickCommands',
  'addressBookmarks',
  'profiles',
  'widgets',
  'aiConfigs',
  'workspaces',
  'triggers'
])

export const staticNewItemTabs = new Set([
  'terminalThemes',
  'aiConfigs',
  'quickCommands',
  'profiles',
  'triggers'
])

export const infoTabs = buildConst([
  'info',
  'deps',
  'env',
  'os',
  'log',
  'cmd'
])

export const transferTypeMap = buildConst([
  'download',
  'upload',
  'remote',
  'local',
  'compressAndDownload',
  'compressAndUpload'
])

export const fileOperationsMap = buildConst([
  'cp',
  'mv'
])

export const terminalSshConfigType = 'ssh-config'
export const terminalWebType = 'web'
export const terminalRdpType = 'rdp'
export const terminalVncType = 'vnc'
export const terminalSerialType = 'serial'
export const terminalTelnetType = 'telnet'
export const terminalLocalType = 'local'
export const terminalFtpType = 'ftp'
export const terminalSpiceType = 'spice'
export const terminalDatabaseType = 'database'
// 拥有真实终端实例（可写入命令/采集监控）的会话类型白名单：ssh/local/telnet/
// serial。rdp/vnc/spice 为 GUI 桌面会话、database/ftp/web 无 shell 终端，
// batchInput/监控等终端级功能仅对此白名单内的类型有意义；旧 ssh 数据 type
// 缺省沿用 visibility.js 同款惯例视为 ssh。store.hasShellSession 与批量输入
// 目标筛选共用此口径，新增终端类型时在此同步维护（禁止再写黑名单枚举）。
export const shellSessionTypeSet = new Set([
  'ssh',
  terminalLocalType,
  terminalTelnetType,
  terminalSerialType
])
export const isShellSessionTab = (tab) => {
  return !!tab && (!tab.type || shellSessionTypeSet.has(tab.type))
}
export const openedSidebarKey = 'opened-sidebar'
export const sidebarPinnedKey = 'sidebar-pinned'
export const leftSideBarOpenKey = 'left-side-bar-open'
export const pinnedQuickCommandBarKey = 'pinned-quick-command-bar'
export const leftSidePanelWidthKey = 'left-sidebar-width'
export const rightSidebarWidthKey = 'right-sidebar-width'
export const rightPanelPinnedKey = 'right-panel-pinned'
export const cmdHistoryInRightPanelKey = 'cmd-history-in-right-panel'
export const quickCommandsInRightPanelKey = 'quick-commands-in-right-panel'
// 底栏快速命令带：当前选中分组标签 (空串=显示全部)
export const quickCmdBarTagKey = 'quick-cmd-bar-tag'
export const addPanelWidthLsKey = 'addPanelWidth'
export const sftpDefaultSortSettingKey = 'sftp-default-sort'
export const qmSortByFrequencyKey = 'qm-sort-by-frequency'
export const qmGroupByLabelKey = 'qm-group-by-label'
export const qmCollapsedLabelsKey = 'qm-collapsed-labels'

export const commonBaudRates = [
  110,
  300,
  1200,
  2400,
  4800,
  9600,
  14400,
  19200,
  38400,
  57600,
  115200
]

export const commonDataBits = [
  8, 7, 6, 5
]

export const commonStopBits = [
  1, 2
]

export const commonParities = [
  'none', 'even', 'mark', 'odd', 'space'
]

export const commonTxLineEndings = [
  { value: '\r', label: 'CR' },
  { value: '\n', label: 'LF' },
  { value: '\r\n', label: 'CR+LF' }
]

export const commonRxLineEndings = [
  { value: 'none', label: 'None' },
  { value: 'lf_to_crlf', label: 'LF→CRLF' },
  { value: 'cr_to_crlf', label: 'CR→CRLF' }
]

// backward compat alias
export const commonLineEndings = commonTxLineEndings

export const maxBatchInput = 30
export const windowControlWidth = 94
// Fallback room for Windows' native min/max/close drawn over the tab bar.
// Used when Electron cannot report the caption inset for the renderer viewport.
export const windowControlsOverlayWidthFallback = 140

// Width the native caption buttons take from the right edge of the tab bar.
// navigator.windowControlsOverlay reports the real titlebar rect, so the
// layout does not have to hardcode it (Chromium's caption buttons are 46 DIP
// each, but the OS can lay them out differently).
export const getWindowControlsOverlayWidth = () => {
  const overlay = window.navigator && window.navigator.windowControlsOverlay
  if (overlay && typeof overlay.getTitlebarAreaRect === 'function') {
    const rect = overlay.getTitlebarAreaRect()
    const width = window.innerWidth - rect.x - rect.width
    // Side-docked DevTools can leave the reported titlebar wider than the
    // renderer. Use the fallback for that case and for an empty rect.
    if (width > 0 && width < window.innerWidth) {
      return width
    }
  }
  return windowControlsOverlayWidthFallback
}
export const mobileBreakpoint = 600
// breakpoint matching the setting panel's `@media (max-width: 800px)` CSS —
// must be kept in sync with setting-wrap.styl
export const settingPanelMobileBreakpoint = 800
export const baseUpdateCheckUrls = [
  packInfo.homepage,
  'https://gitee.com/github-zxdong262/electerm/raw/gh-pages'
]
export const syncTypes = buildConst([
  'github',
  'gitee',
  'custom',
  'cloud',
  'webdav'
])
export const allowedSyncTypes = () => {
  const custom = window.et.syncTypes
  if (!Array.isArray(custom)) {
    return Object.keys(syncTypes)
  }
  const list = custom.filter(type => syncTypes[type])
  return list.length
    ? list
    : Object.keys(syncTypes)
}
export const syncTokenCreateUrls = {
  gitee: 'https://gitee.com/github-zxdong262/electerm/wikis/Create%20personal%20access%20token?sort_id=3028409',
  github: 'https://github.com/electerm/electerm/wiki/Create-personal-access-token',
  custom: 'https://github.com/electerm/electerm/wiki/Custom-sync-server',
  cloud: 'https://sync.electerm.org',
  webdav: 'https://github.com/electerm/electerm/wiki/WebDAV-sync'
}
export const settingSyncId = 'setting-sync'
export const settingTerminalId = 'setting-terminal'
export const settingAIId = 'setting-ai'
export const settingShortcutsId = 'setting-shortcuts'
export const settingCommonId = 'setting-common'
export const settingPasswordsId = 'setting-passwords'
export const settingSshKeyId = 'setting-ssh-key'
export const settingVaultId = 'setting-vault'
// Built in items the user is not allowed to delete: the two settings tabs,
// the default bookmark group and the two built in terminal themes.
// Keep this an explicit id list. A prefix test like `id.startsWith('default')`
// would also cover user facing seeds (default quick commands, default local
// terminal bookmarks) that the user must be able to remove.
export const undeletableIds = new Set([
  settingSyncId,
  settingCommonId,
  defaultBookmarkGroupId,
  defaultThemeId,
  defaultThemeLightId
])
// settings that only apply to the desktop (electron) app,
// hidden when window.et.isWebApp is true
export const webAppHiddenSettings = [
  'hotkey',
  'opacity',
  'useSystemTitleBar',
  'checkUpdateOnStart',
  'allowMultiInstance',
  'disableDeveloperTool'
]
export const defaultEnvLang = 'en_US.UTF-8'
export const fileActions = {
  cancel: 'cancel',
  skip: 'skip',
  skipAll: 'skipAll',
  mergeOrOverwrite: 'mergeOrOverwrite',
  rename: 'rename',
  mergeOrOverwriteAll: 'mergeOrOverwriteAll',
  renameAll: 'renameAll'
}

export const srcsSkipUpgradeCheck = [
  '.appx',
  '.snap',
  'skip-upgrade-check'
]
export { termLSPrefix } from './safe-local-storage.js'
export const batchInputLsKey = 'batch-inputs'
// 终端渲染方式。注意 xterm 6.x 已移除独立的 canvas 渲染器插件，'canvas'
// 与 'dom' 都走 xterm 内置的 DOM 渲染器（行为等价）；'webGL' 额外加载
// @xterm/addon-webgl 走 GPU 渲染（更流畅但更吃显存）。保留 'canvas' 选项
// 仅为设置项完整、向后兼容旧配置，不与 'dom' 产生差异。
export const rendererTypes = {
  dom: 'dom',
  webGL: 'webGL',
  canvas: 'canvas'
}
export const expandedKeysLsKey = 'expanded-keys'
export const startupWorkspaceLsKey = 'startup-workspace'
export const resolutionsLsKey = 'custom-resolution-key'
export const checkedKeysLsKey = 'checked-keys'
export const quickCommandLabelsLsKey = 'quick-command-label'
export const localAddrBookmarkLsKey = 'local-addr-bookmark-keys'
export const treeSortLsKey = 'tree-sort'
export const sshTunnelHelpLink = 'https://github.com/electerm/electerm/wiki/How-to-use-ssh-tunnel'
export const proxyHelpLink = 'https://github.com/electerm/electerm/wiki/proxy-format'
export const regexHelpLink = 'https://github.com/electerm/electerm/wiki/Terminal-keywords-highlight-regular-expression-exmaples'
export const connectionHoppingWikiLink = 'https://github.com/electerm/electerm/wiki/Connection-Hopping-Behavior-Change-in-electerm-since-v1.50.65'
export const aiConfigWikiLink = 'https://github.com/electerm/electerm/wiki/AI-model-config-guide'
export const installCommandHelpLink = 'https://github.com/electerm/electerm/wiki/Install-electerm-command'
export const sshKeyContentOrPathHelpLink = 'https://github.com/electerm/electerm/wiki/SSH-Key-Content-vs-Key-Path'

export const terminalSettingWikiLinks = {
  disableWrap: 'https://github.com/electerm/electerm/wiki/Disable-terminal-wrapping',
  disableKeywordHighlight: regexHelpLink,
  showCmdSuggestions: 'https://github.com/electerm/electerm/wiki/Terminal-command-suggestions',
  backspaceMode: 'https://github.com/electerm/electerm/wiki/Terminal-Backspace-sequence',
  shiftEnterMode: 'https://github.com/electerm/electerm/wiki/Terminal-Shift-Enter-sequence',
  mouseEventsRequireAlt:
    'https://github.com/electerm/electerm/wiki/Mouse-events-require-alt',
  sftpPathFollowSsh:
    'https://github.com/electerm/electerm/wiki/Warning-about-sftp-follow-ssh-path-function'
}
export const aiChatModeLsKey = 'ai-chat-mode'
export const aiAutoCompressLsKey = 'ai-auto-compress'
export const lastAiChatSessionIdKey = 'last-ai-chat-session-id'
export const aiTermOfUseConfirmedLsKey = 'ai-term-of-use-confirmed'
export const syncTermOfUseConfirmedLsKey = 'sync-term-of-use-confirmed'
export const modals = {
  hide: 0,
  setting: 1
}
export const instSftpKeys = [
  'connect',
  'list',
  'download',
  'upload',
  'mkdir',
  'getFolderSize',
  'getHomeDir',
  'rmdir',
  'stat',
  'lstat',
  'chmod',
  'rename',
  'rm',
  'touch',
  'readlink',
  'realpath',
  'mv',
  'cp',
  'archiveCreate',
  'archiveList',
  'archiveExtract',
  'readFile',
  'writeFile',
  'readRemoteFileChunk',
  'statRemoteFile',
  'previewRemoteFile'
]
export const zmodemTransferPackSize = 1024 * 8
export const splitMap = {
  c1: 'c1',
  c2: 'c2',
  c3: 'c3',
  r2: 'r2',
  r3: 'r3',
  c2x2: 'c2x2',
  c1r2: 'c1r2',
  r1c2: 'r1c2'
}
export const splitMapDesc = {
  c1: 'single',
  c2: 'twoColumns',
  c3: 'threeColumns',
  r2: 'twoRows',
  r3: 'threeRows',
  c2x2: 'grid2x2',
  c1r2: 'twoRowsRight',
  r1c2: 'twoColumnsBottom'
}
export const splitConfig = {
  c1: {
    children: 1,
    handle: 0
  },
  c2: {
    children: 2,
    handle: 1
  },
  c3: {
    children: 3,
    handle: 2
  },
  r2: {
    children: 2,
    handle: 1
  },
  r3: {
    children: 3,
    handle: 2
  },
  c2x2: {
    children: 4,
    handle: 2
  },
  c1r2: {
    children: 3,
    handle: 2
  },
  r1c2: {
    children: 3,
    handle: 2
  }
}

// 原地拆分会话: 当前 layout + 方向(h=水平分栏/左右, v=垂直分行/上下) → 目标 layout
// 覆盖常见路径, 未匹配的 layout 返回 undefined → splitTab 提示"无法继续拆分"
export const splitLayoutMap = {
  c1: { h: 'c2', v: 'r2' },
  c2: { h: 'c3', v: 'c1r2' },
  r2: { h: 'r1c2', v: 'r3' },
  c3: { h: 'c2x2', v: 'c2x2' },
  r3: { h: 'c2x2', v: 'c2x2' },
  c1r2: { h: 'c2x2', v: 'c2x2' },
  r1c2: { h: 'c2x2', v: 'c2x2' }
}

export const syncDataMaps = {
  settings: ['config'],
  bookmarks: ['bookmarks', 'bookmarkGroups'],
  terminalThemes: ['terminalThemes'],
  quickCommands: ['quickCommands'],
  profiles: ['profiles'],
  aiConfigs: ['aiConfigs'],
  addressBookmarks: ['addressBookmarks'],
  workspaces: ['workspaces'],
  triggers: ['triggers']
}
export const terminalTypes = [
  'xterm-256color',
  'xterm-new',
  'xterm-color',
  'xterm-vt220',
  'xterm',
  'linux',
  'vt100',
  'ansi',
  'rxvt'
]
export const sshConfigLoadKey = 'ssh-config-loaded'
export const sshConfigKey = 'ignore-ssh-config'
export const connectionHoppingWarnKey = 'connectionHoppingWarnned'
export const syncServerDataKey = 'sync-server-data'
