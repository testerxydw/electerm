import { isWin, webAppHiddenSettings, settingMap, noTerminalBgValue, textTerminalBgValue } from './constants'

export const commonSettingToggles = [
  'autoRefreshWhenSwitchToSftp',
  'showHiddenFilesOnSftpStart',
  'moveLocalFilesToTrash',
  'screenReaderMode',
  'disableConnectionHistory',
  'disableTransferHistory',
  'checkUpdateOnStart',
  'useSystemTitleBar',
  'confirmBeforeExit',
  'hideIP',
  'allowMultiInstance',
  'disableDeveloperTool',
  'switchTabOnHover',
  'doubleClickToOpenBookmark',
  'disableTabIndex',
  'onlyShowTitleInTab',
  'disableShortcutBar',
  'autoDistributeTabsWhenLayoutChange',
  // 本地 fork 新增（设置页 rows 引用这两个 key，必须在 catalog 里有定义，
  // 否则 settings-page 的 resolveField(undefined) 会抛错并让整页渲染为空）
  'restoreLastSession',
  'autoCloseEmptyPane',
  'debug'
]

export const terminalSettingToggles = [
  'cursorBlink',
  'scrollOnEraseInDisplay',
  'rightClickSelectsWord',
  'mouseEventsRequireAlt',
  'copyWhenSelect',
  'disableConfirmForLargeClipboardContent',
  'ctrlOrMetaOpenTerminalLink',
  'sftpPathFollowSsh',
  'sshSftpSplitView',
  'showCmdSuggestions',
  'autoReconnectTerminal',
  'restoreTerminalSessionOnReload',
  // 本地 fork 会话录制三键（default-setting 双处已定义，这里声明成可编辑 toggle）
  'recordInput',
  'recordStripOsc',
  'recordAvoidPassword',
  'useTerminalControlledTitle'
]

export function isSettingAvailable (name) {
  return !(window.et.isWebApp && webAppHiddenSettings.includes(name)) &&
    !(isWin && name === 'useSystemTitleBar')
}

export function uiThemes (store) {
  return store.getSidebarList(settingMap.terminalThemes).filter(d => d.id && d.name && d.uiThemeConfig)
}

export const cursorStyles = [
  { id: 'block', title: '▊' },
  { id: 'underline', title: '_' },
  { id: 'bar', title: '|' }
]
export const backspaceModes = ['^?', '^H']
export const keywordColors = ['red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']

export function backgroundOptions (e, isGlobal) {
  const options = [
    { value: '', desc: e('default') },
    { value: noTerminalBgValue, desc: e('noTerminalBg') },
    { value: textTerminalBgValue, desc: `📝 ${e('editWithTextEditor')}` }
  ]
  if (isGlobal) {
    options.push(
      { value: 'index', desc: e('tabNumber') },
      { value: 'randomShape', desc: `🎨 ${e('randomShape')}` }
    )
  }
  return options
}

export const syncIntervalOptions = e => [
  { value: 0, label: e('autoSyncOnChange') },
  { value: 5, label: '5 ' + e('minutes') },
  { value: 10, label: '10 ' + e('minutes') },
  { value: 15, label: '15 ' + e('minutes') },
  { value: 30, label: '30 ' + e('minutes') },
  { value: 60, label: '1 ' + e('hours') },
  { value: 120, label: '2 ' + e('hours') },
  { value: 360, label: '6 ' + e('hours') },
  { value: 720, label: '12 ' + e('hours') },
  { value: 1440, label: '24 ' + e('hours') }
]

export const syncDirectionOptions = e => [
  { value: 'upload', label: e('uploadSettings') },
  { value: 'download', label: e('downloadSettings') }
]
