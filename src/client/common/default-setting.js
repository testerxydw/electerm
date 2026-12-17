/**
 * default setting
 */

import { defaultLeftSideBarIcons } from './left-sidebar-icon-defs.js'

export default {
  hotkey: 'Control+2',
  sshReadyTimeout: 50000,
  scrollback: 3000,
  scrollOnEraseInDisplay: false,
  restoreSessionOnStart: false,
  onStartSessions: [],
  fontSize: 16,
  fontFamily: 'Maple Mono, mono, courier-new, courier, monospace',
  execWindows: 'System32/WindowsPowerShell/v1.0/powershell.exe',
  execMac: 'zsh',
  execLinux: 'bash',
  execWindowsArgs: [],
  execMacArgs: [],
  execLinuxArgs: [],
  enableGlobalProxy: false,
  disableConnectionHistory: false,
  disableTransferHistory: false,
  terminalBackgroundImagePath: '',
  terminalBackgroundCoverMode: false,
  terminalBackgroundFilterOpacity: 1,
  terminalBackgroundFilterBlur: 0,
  terminalBackgroundFilterBrightness: 1,
  terminalBackgroundFilterGrayscale: 0,
  terminalBackgroundFilterContrast: 1,
  terminalBackgroundText: '',
  terminalBackgroundTextSize: 48,
  terminalBackgroundTextColor: '#ffffff',
  terminalBackgroundTextFontFamily: 'Maple Mono',
  rendererType: 'dom',
  terminalType: 'xterm-256color',
  keepaliveCountMax: 10,
  keyword2FA: 'verification code,otp,one-time,two-factor,2fa,totp,authenticator,duo,yubikey,security code,mfa,passcode',
  saveTerminalLogToFile: false,
  checkUpdateOnStart: true,
  cursorBlink: false,
  cursorStyle: 'block',
  useSystemTitleBar: false,
  opacity: 1,
  defaultEditor: '',
  terminalWordSeparator: './\\()"\'-:,.;<>~!@#$%^&*|+=[]{}`~ ?',
  confirmBeforeExit: false,
  // 终端关键字高亮渲染模式：false = stream（默认，改写字节流但已过保真修复，
  // 实测高亮成本贴 DOM 地板）；true = decoration（渲染期装饰，字节零污染，但
  // 持续输出/满缓冲场景高亮成本显著更高，作为可选轨）。依据与实测见
  // doc/highlight-testing-log.md / doc/highlight-route-decision.md。
  terminalDecorationHighlight: false,
  initDefaultTabOnStart: true,
  screenReaderMode: false,
  autoRefreshWhenSwitchToSftp: false,
  addTimeStampToTermLog: false,
  sftpPathFollowSsh: false,
  keepaliveInterval: 10000,
  backspaceMode: '^?',
  shiftEnterMode: '\\n',
  showHiddenFilesOnSftpStart: true,
  terminalInfos: [
    'uptime',
    'cpu',
    'mem',
    'activities',
    'network',
    'disks'
  ],
  remoteMonitorBarEnabled: false,
  remoteMonitorBarItems: [
    'hostname',
    'cpu',
    'cpuHistory',
    'memory',
    'upload',
    'download',
    'uptime',
    'users',
    'disks'
  ],
  filePropsEnabled: [
    'name',
    'size',
    'modifyTime'
  ],
  hideIP: false,
  dataSyncSelected: 'all',
  sessionLogPath: '',
  // 会话录制 (T5-4f): 输出+键盘输入 / 剥离 shell 集成序列 / 密码提示自动避录
  recordInput: false,
  recordStripOsc: true,
  recordAvoidPassword: true,
  sshSftpSplitView: false,
  showCmdSuggestions: false,
  autoReconnectTerminal: false,
  restoreTerminalSessionOnReload: false,
  startDirectoryLocal: '',
  terminalDownloadDirectory: '',
  allowMultiInstance: false,
  disableDeveloperTool: false,
  dragDropBehavior: 'ask',
  switchTabOnHover: false,
  disableTabIndex: false,
  onlyShowTitleInTab: false,
  useTerminalControlledTitle: false,
  disableShortcutBar: false,
  autoDistributeTabsWhenLayoutChange: false,
  // 关掉某窗格最后一个 tab 后自动收起该空窗格（布局降级 + 窗格重排）
  autoCloseEmptyPane: false,
  disableConfirmForLargeClipboardContent: false,
  doubleClickToOpenBookmark: false,
  // 启动时恢复上次退出前的 tab 页 (退出前自动保存快照)
  restoreLastSession: true,
  // 左栏图标默认列表单一来源: left-sidebar-icon-defs (勿在此手写副本)
  leftSideBarIcons: defaultLeftSideBarIcons
}
