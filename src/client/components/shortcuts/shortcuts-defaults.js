import { numberedTabCombos } from './terminal-key-combo.js'
import { isMacJs } from '../../common/platform.js'

const keyLabels = { alt: isMacJs ? '⌥' : 'Alt', ctrl: 'Ctrl', meta: isMacJs ? '⌘' : 'Meta', shift: 'Shift', '1-9': '1–9' }

export default () => {
  return [
    {
      name: 'app_closeCurrentTab',
      shortcut: 'alt+w',
      shortcutMac: 'alt+w'
    },
    {
      name: 'app_mouseWheelDownCloseTab',
      shortcut: 'mouseWheel',
      shortcutMac: 'mouseWheel',
      readonly: true
    },
    {
      name: 'app_reloadCurrentTab',
      shortcut: 'alt+r',
      shortcutMac: 'alt+r'
    },
    {
      name: 'app_reloadAll',
      shortcut: 'alt+y',
      shortcutMac: 'alt+y'
    },
    {
      name: 'app_cloneToNextLayout',
      shortcut: 'alt+/',
      shortcutMac: 'alt+/'
    },
    {
      name: 'app_splitHorizontal',
      shortcut: 'alt+w alt+h',
      shortcutMac: 'alt+w alt+h'
    },
    {
      name: 'app_splitVertical',
      shortcut: 'alt+w alt+v',
      shortcutMac: 'alt+w alt+v'
    },
    {
      name: 'app_duplicateTab',
      shortcut: 'alt+c',
      shortcutMac: 'alt+c'
    },
    {
      // unbound by default, users set it in the shortcut settings
      name: 'app_stopQuickCommand',
      shortcut: '',
      shortcutMac: ''
    },
    {
      name: 'app_newBookmark',
      shortcut: 'ctrl+n',
      shortcutMac: 'meta+n'
    },
    {
      name: 'app_newTab',
      shortcut: 'alt+q',
      shortcutMac: 'alt+q'
    },
    {
      name: 'app_toggleAddBtn',
      shortcut: 'alt+n',
      shortcutMac: 'alt+n'
    },
    {
      name: 'app_togglefullscreen',
      shortcut: 'alt+f',
      shortcutMac: 'alt+f'
    },
    {
      name: 'app_zoomin',
      shortcut: 'ctrl+=',
      shortcutMac: 'meta+='
    },
    {
      name: 'app_zoomout',
      shortcut: 'ctrl+-',
      shortcutMac: 'meta+-'
    },
    {
      name: 'app_prevTab',
      shortcut: 'ctrl+shift+tab',
      shortcutMac: 'ctrl+shift+tab'
    },
    {
      name: 'app_nextTab',
      shortcut: 'ctrl+tab',
      shortcutMac: 'ctrl+tab'
    },
    {
      name: 'terminal_clear',
      shortcut: 'ctrl+l,ctrl+shift+l',
      shortcutMac: 'meta+l'
    },
    // {
    //   name: 'terminal_selectAll',
    //   shortcut: 'ctrl+a,ctrl+shift+a',
    //   shortcutMac: 'meta+a',
    //   skipMac: true,
    //   readonly: true
    // },
    {
      name: 'terminal_copy',
      shortcut: 'ctrl+c,ctrl+shift+c',
      shortcutMac: 'meta+c',
      skipMac: true,
      readonly: true
    },
    {
      name: 'terminal_paste',
      shortcut: 'ctrl+v,ctrl+shift+v',
      shortcutMac: 'meta+v',
      readonly: true
    },
    {
      name: 'terminal_search',
      shortcut: 'ctrl+f',
      shortcutMac: 'meta+f'
    },
    {
      name: 'terminal_pasteSelected',
      shortcut: 'alt+insert',
      shortcutMac: 'alt+insert'
    },
    {
      name: 'terminal_showNormalBuffer',
      shortcut: 'ctrl+ArrowUp',
      shortcutMac: 'meta+↑'
    },
    {
      name: 'terminal_zoominTerminal',
      label: 'zoomin',
      shortcut: 'ctrl+▲',
      shortcutMac: 'meta+▲'
    },
    {
      name: 'terminal_zoomoutTerminal',
      label: 'zoomout',
      shortcut: 'ctrl+▼',
      shortcutMac: 'meta+▼'
    },
    {
      name: 'terminal_syncSftpPath',
      label: 'sftpPathFollowSsh',
      shortcut: 'alt+shift+f11',
      shortcutMac: 'alt+shift+f11'
    },
    {
      // HEAD 本地 fork 功能：终端广播切换 + 会话录制
      name: 'terminal_toggleBroadcast',
      shortcut: 'ctrl+shift+b',
      shortcutMac: 'meta+shift+b'
    },
    {
      name: 'terminal_toggleSessionRecord',
      // Windows/Linux 默认不占键位: Ctrl+R 是 shell 反向搜索, 免冲突;
      // macOS meta+r 与浏览器刷新无冲突且终端内无系统占用
      shortcut: '',
      shortcutMac: 'meta+r'
    },
    // upstream 新功能：按数字键切换标签页
    {
      name: 'app_switchToTab',
      label: 'tabNumber',
      labelSuffix: ' (1–9)',
      shortcut: 'alt+1-9',
      shortcutMac: 'alt+1-9',
      options: [...numberedTabCombos.keys()].map(value => ({
        value,
        label: value.split('+').map(key => keyLabels[key]).join('+')
      })).concat({ value: '', label: 'Not set' })
    }
  ]
}
