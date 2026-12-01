/**
 * ipc main
 */

const {
  ipcMain,
  app,
  BrowserWindow,
  dialog,
  powerMonitor,
  globalShortcut,
  shell,
  webContents
} = require('electron')
const fs = require('fs')
const { join } = require('path')
const globalState = require('./glob-state')
const { isSameOrigin } = require('./nav-guard')
const log = require('../common/log')
const ipcSyncFuncs = require('./ipc-sync')
const { dbAction: databaseAction, tables } = require('./db')
const { dbAction, saveAIChatImageTurn } = require('./ai-chat-files').withChatFiles(databaseAction)
const { createLoadInitData } = require('./init-data')
// The upgrade module owns the "a brand new db has to be seeded before anyone
// reads it" rule, so the batched read asks it first. Called (not required)
// lazily: `upgrade` is a getter for the default-data modules, which stay off
// the pre-window startup path until the renderer actually asks for data.
const loadInitData = createLoadInitData(dbAction, tables, () => upgrade().ensureDbInit())
const { listItermThemes } = require('./iterm-theme')
const installSrc = require('./install-src')
const { getConfig } = require('./get-config')
const loadSshConfig = require('./ssh-config')
const {
  listWidgets,
  listWidgetInstances,
  clientAssetEvents,
  runWidget,
  stopWidget,
  runWidgetFunc,
  callWidgetFunc,
  importWidget,
  importWidgetFromSource,
  importWidgetFromRegistry,
  deleteWidget
} = require('../widgets/load-widget')
const widgetLog = require('../widgets/instance-log')
const cssBus = require('../widgets/css-bus')
const { getUserWidgetDir } = require('../widgets/paths')
const {
  checkMigrate,
  migrate
} = require('../migrate/migrate-1-to-2')
const {
  setPassword,
  initPassword,
  getPasswordState,
  checkPassword
} = require('./auth')
const initServer = require('./init-server')
const {
  getLang,
  loadLocales
} = require('./locales')
const { saveUserConfig } = require('./user-config-controller')
const { changeHotkeyReg, initShortCut } = require('./shortcut')
const lastStateManager = require('./last-state')
const { checkHost } = require('./check-host')
const { createDialogLastDir } = require('./dialog-last-dir')
const {
  registerDeepLink,
  unregisterDeepLink,
  checkProtocolRegistration,
  getPendingDeepLink
} = require('./deep-link')
const { getPendingVvFile } = require('./vv-file-open')
const {
  packInfo,
  appPath,
  isDev,
  isMac,
  exePath,
  isPortable,
  sshKeysPath
} = require('../common/app-props')
const {
  getScreenSize,
  maximize,
  unmaximize
} = require('./window-control')
const { openFileWithEditor } = require('./open-file-with-editor')
const { launchNativeRdp } = require('./native-rdp-win')
const { loadFontList } = require('./font-list')
// `../upgrade` pulls in the whole default-data set (db-defaults,
// default-local-bookmarks, init-db, version-upgrade). Not needed to open the
// window: first use is the renderer's startup db read (loadInitData awaits its
// ensureDbInit so a fresh db is seeded before the tables are read), later ones
// are the upgrade calls. Require it lazily so it stays off the pre-window path.
let upgradeMod
const upgrade = () => (upgradeMod || (upgradeMod = require('../upgrade')))
const { listSerialPorts } = require('./serial-port')
const initApp = require('./init-app')
const { encryptAsync, decryptAsync } = require('./enc')
const { safeEncrypt, safeDecrypt } = require('./safe-storage')
const { initCommandLine, prepareMcpLaunch, startPendingMcp, relaunch } = require('./command-line')
const {
  getCommandStatus,
  installCommand,
  uninstallCommand
} = require('./install-command')
const { watchFile, unwatchFile } = require('./watch-file')
const lookup = require('../common/lookup')
const {
  AIchat,
  AIchatWithTools,
  AIlistModels,
  getStreamContent,
  stopStream,
  abortAIRequest
} = require('./ai')
// 外部 MCP client 门面（设计 P0-1）。这里只 require 门面，不 require 传输层：
// 门面内部懒加载，未配置 server 时不会 spawn 任何进程。
const mcpClient = require('../mcp/client')

// Security: whitelist of safe environment variables for Linux/Mac/Windows
const SAFE_ENV_KEYS = [
  'SHELL', 'TERM', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION', 'COLORTERM',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_TERMINAL', 'LC_TERMINAL_VERSION',
  'HOME', 'USER', 'LOGNAME', 'USERNAME',
  'PATH', 'PATHEXT',
  'TMPDIR', 'TMP', 'TEMP',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_SESSION_TYPE', 'XDG_RUNTIME_DIR',
  'XDG_DATA_DIRS', 'XDG_CONFIG_DIRS', 'XDG_CURRENT_DESKTOP', 'XDG_SEAT', 'XDG_VTNR',
  'SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'SSH_CLIENT', 'SSH_CONNECTION', 'SSH_TTY',
  'NODE_PATH', 'NODE_ENV', 'NVM_DIR', 'NVM_BIN',
  'NPM_CONFIG_PREFIX', 'NPM_CONFIG_CACHE',
  'GIT_EDITOR', 'GIT_PAGER', 'GIT_TERMINAL_PROMPT',
  'EDITOR', 'VISUAL', 'PAGER',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'CommonProgramFiles',
  'ComSpec', 'SystemRoot', 'SystemDrive', 'USERPROFILE', 'USERDOMAIN',
  'COMPUTERNAME', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
  'Apple_PubSub_Socket_Render',
  'DBUS_SESSION_BUS_ADDRESS', 'DESKTOP_SESSION', 'GNOME_DESKTOP_SESSION_ID', 'KDE_FULL_SESSION',
  'CI', 'DOCKER_HOST', 'CONTAINER'
]

// Security: the dynamic IPC bridges (runGlobalAsync / runSync) only dispatch to
// functions that are explicitly wired into the dispatch object as own properties.
// Checking `hasOwnProperty` (instead of a hand-maintained name list) means the
// allowlist can never drift from the real exports, and it blocks prototype-chain
// pivots like 'constructor', 'toString', '__proto__', 'hasOwnProperty' (CWE-863 / CWE-749).
function isExportedIpcFunc (obj, name) {
  return Object.prototype.hasOwnProperty.call(obj, name) && typeof obj[name] === 'function'
}

// Only the main app window's own document may use the dynamic IPC bridges. This blocks
// any other renderer frame (webviews, popups, or an attacker page that navigated the
// window) from reaching runGlobalAsync / runSync (CWE-863 / CWE-749).
//
// The webContents identity alone is not enough: a navigated window keeps both
// that object and the preload bridge, so the sender frame's origin has to
// still be ours (./nav-guard.js enforces the same thing at the navigation).
// `event.senderFrame` is null once the frame is gone (reload/crash race).
function isTrustedIpcSender (event) {
  const win = globalState.get('win')
  if (!win || win.isDestroyed()) {
    return false
  }
  return event.sender === win.webContents &&
    !!event.senderFrame &&
    isSameOrigin(event.senderFrame.url, globalState.get('appOrigin'))
}

// Electron 43 made file dialogs default to Downloads and stopped the OS from
// restoring the last used directory, so we keep that memory ourselves. See
// ./dialog-last-dir.js.
const dialogLastDir = createDialogLastDir({
  get: (key) => lastStateManager.get(key),
  set: (key, value) => lastStateManager.set(key, value),
  log: console
})

async function initAppServer () {
  const {
    credentials, config
  } = await getConfig(globalState.get('serverInited'))
  // must happen before the server child is forked: it opens its own log level
  // from the inherited ELECTERM_DEBUG (see ../server/child-process.js)
  log.setDebugMode(!!config.debug)
  const {
    langs,
    langMap,
    sysLocale
  } = await loadLocales()
  const language = getLang(config, sysLocale, langs)
  config.language = language
  globalState.set('langMap', langMap)
  if (!globalState.get('serverInited')) {
    await initPassword(credentials)
    const child = await initServer(config, {
      ...process.env,
      widgetRoot: getUserWidgetDir(),
      widgetAppOrigin: `http://127.0.0.1:${isDev ? process.env.devPort || 5570 : config.port}`,
      appPath,
      sshKeysPath
    }, sysLocale)
    child.on('message', (m) => {
      if (m && m.showFileInFolder) {
        if (!isMac) {
          shell.showItemInFolder(m.showFileInFolder)
        }
      }
    })
    globalState.set('serverInited', true)
  }
  globalState.set('config', config)
}

// The app renderer is a plain window on http://127.0.0.1:<port>; devtools, the
// widget iframes (electerm-widget://) and about:blank are webContents too, and
// styling any of those would be pointless or wrong.
const NON_APP_SCHEME = /^(devtools|electerm-widget|chrome|chrome-extension|about|data):/i

function appWindows () {
  return webContents.getAllWebContents().filter(wc => (
    !wc.isDestroyed() &&
    wc.getType() === 'window' &&
    !NON_APP_SCHEME.test(wc.getURL() || '')
  ))
}

// Each window applies widget changes locally and reads a snapshot on reload.
function broadcastWidgetEvent (event, payload) {
  for (const wc of appWindows()) {
    try {
      wc.send(event, payload)
    } catch (e) {}
  }
}

function initIpc () {
  // Widget stylesheets are applied in the renderer (see
  // client/common/widget-style-host.js), so a widget's css travels as an ipc
  // event to every app window. Same code path on desktop and in the web app:
  // only this transport differs.
  cssBus.configure(payload => broadcastWidgetEvent('widget-css', payload))
  clientAssetEvents.on('change', payload => broadcastWidgetEvent('widget-assets', payload))
  powerMonitor.on('resume', () => {
    globalState.get('win').webContents.send('power-resume', null)
  })
  async function init (documents, documentId) {
    const {
      langs,
      langMap
    } = await loadLocales()
    const config = globalState.get('config')
    const { required: locked, recoveryFile } = getPasswordState()
    if (!locked && !documents.authorize(documentId)) throw new Error('Desktop document unavailable')
    const globs = {
      passwordRecoveryFile: recoveryFile,
      config: { ...config, requireAuth: locked, tokenElecterm: documentId },
      langs,
      langMap,
      installSrc,
      appPath,
      exePath,
      isPortable,
      // where running widgets write their logs; the widget manager reads them
      // straight off disk (see widgets/instance-log.js)
      widgetLogPath: widgetLog.getLogDir()
    }
    initApp(langMap, config)
    initShortCut(globalShortcut, globalState.get('win'), config)
    return globs
  }

  ipcMain.on('open-common-channel', (event, token) => {
    const [port] = event.ports
    if (!port) return
    const common = globalState.get('desktopCommon')
    if (!isTrustedIpcSender(event) || event.senderFrame !== event.sender.mainFrame || !common) {
      port.postMessage({ action: 'close', error: 'Common channel unavailable' })
      port.close()
      return
    }
    common.open(event.sender, port, token)
  })

  function sessionHost (event) {
    const host = globalState.get('desktopSessions')
    if (!isTrustedIpcSender(event) || event.senderFrame !== event.sender.mainFrame || !host) {
      throw new Error('Desktop session unavailable')
    }
    return host
  }
  ipcMain.handle('attach-session-port', (event, request) => sessionHost(event).attach(event, request))
  ipcMain.handle('release-session', (event, request) => sessionHost(event).release(event, request))

  ipcMain.on('sync-func', (event, { name, args }) => {
    if (!isTrustedIpcSender(event) || !isExportedIpcFunc(ipcSyncFuncs, name)) {
      console.error('[security] blocked IPC call: ' + name)
      return
    }
    const result = ipcSyncFuncs[name](...args)
    // Electron 44 made the clipboard module async: clipboard.readText() now
    // returns a Promise. A Promise cannot be structured-cloned into a sync IPC
    // reply, so assigning one to event.returnValue throws "An object could not
    // be cloned." and the renderer's sendSync fails with "reply was never sent".
    // Settling it here keeps window.pre.readClipboard() synchronous, which the
    // client depends on -- hasFileInClipboardText() is called during render.
    // Assigning event.returnValue asynchronously is supported: the renderer
    // blocks until it is set.
    if (result && typeof result.then === 'function') {
      result.then(
        (value) => {
          event.returnValue = value
        },
        (err) => {
          // Must always reply, or the renderer's sendSync blocks forever.
          console.error('[ipc] sync-func ' + name + ' failed:', err)
          event.returnValue = null
        }
      )
    } else {
      event.returnValue = result
    }
  })
  // 会话录制 (T5-4): 渲染层攒缓冲, 主进程只负责建文件与追加。
  // recRecordFiles 白名单校验 append 目标, 防渲染层传任意路径写文件。
  const recRecordFiles = new Set()
  // 会话日志统一目录 (T5-4f): 文本日志与 cast 录制同处一处,
  // 默认值与渲染层 default-log-path.js 保持一致。
  const getSessionLogDir = () => {
    const config = globalState.get('config') || {}
    return config.sessionLogPath || join(app.getPath('appData'), 'electerm', 'session_logs')
  }
  // AI 图片磁盘层 (S2-2): 目录固定, 渲染层只递 id——路径拼接留在主进程,
  // 免得 runGlobalAsync 变成一个任意路径读写器。
  const getAiImageDir = () => join(app.getPath('appData'), 'electerm', 'ai_images')
  const createRecordFile = async () => {
    const dir = getSessionLogDir()
    fs.mkdirSync(dir, { recursive: true })
    const d = new Date()
    const pad = n => String(n).padStart(2, '0')
    const base = `electerm-rec-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
    let path = join(dir, base + '.cast')
    let i = 1
    while (fs.existsSync(path)) {
      path = join(dir, `${base}-${i++}.cast`)
    }
    await fs.promises.writeFile(path, '')
    recRecordFiles.add(path)
    return path
  }
  const appendRecFile = async (path, content) => {
    if (!recRecordFiles.has(path)) {
      throw new Error('appendRecFile: path not created by createRecordFile')
    }
    await fs.promises.appendFile(path, content)
  }
  // 打开日志目录（终端日志页的「打开日志目录」入口）:
  // 目录缺失时先建, 由 OS 文件管理器打开; 失败只记日志不弹错。
  const openSessionLogDir = async () => {
    const dir = getSessionLogDir()
    fs.mkdirSync(dir, { recursive: true })
    const err = await shell.openPath(dir)
    if (err) {
      log.error('[session-log] open dir failed', dir, err)
    }
    return dir
  }
  // G2 回放: 列目录/读文件/探测/删除/定位都限定在会话日志目录内的 .cast,
  // 渲染层只递裸文件名, 越界由 session-recordings.js 的 resolveInDir 拒掉。
  const listRecordings = async () => require('./session-recordings').listRecordings(getSessionLogDir())
  const readRecording = async (name) => require('./session-recordings').readRecording(getSessionLogDir(), name)
  const probeRecordings = async (names) => require('./session-recordings').probeRecordings(getSessionLogDir(), names)
  const deleteRecording = async (name) => require('./session-recordings').deleteRecording(getSessionLogDir(), name)
  const showRecordingInFolder = async (name) => shell.showItemInFolder(require('./session-recordings').resolveInDir(getSessionLogDir(), name))
  // 完整输出归档（lossless_output）: 目录常量 / 统计 / 清理全在主进程，
  // 渲染层只递裸文件名与保留天数；越界由 lossless-archive → resolveInDir 拒掉。
  const losslessArchive = require('./lossless-archive')
  const getLosslessArchiveDir = () => losslessArchive.archiveDir(getSessionLogDir())
  const openLosslessArchiveDir = async () => {
    const dir = getLosslessArchiveDir()
    fs.mkdirSync(dir, { recursive: true })
    const err = await shell.openPath(dir)
    if (err) {
      log.error('[lossless-archive] open dir failed', dir, err)
    }
    return dir
  }
  const revealLosslessArchive = async (name) => {
    shell.showItemInFolder(losslessArchive.resolveArchive(getLosslessArchiveDir(), name))
    return true
  }
  const losslessArchiveInfo = async () => ({
    ...losslessArchive.listArchive(getLosslessArchiveDir()),
    keepDaysDefault: losslessArchive.DEFAULT_KEEP_DAYS
  })
  const cleanLosslessArchive = async (opts) => losslessArchive.cleanArchive(getLosslessArchiveDir(), opts)
  // 回放归档打印：按名读回原始字节（只读），渲染层只递裸文件名，
  // 越界仍由 resolveArchive 唯一闸拒掉。分片读取，避免整量塞进渲染内存。
  const readLosslessArchive = async (name, { offset = 0, size = 0 } = {}) => {
    const file = losslessArchive.resolveArchive(getLosslessArchiveDir(), name)
    const st = fs.statSync(file)
    const total = st.size
    const from = Math.max(0, Number(offset) || 0)
    const chunk = size > 0 ? Math.min(size, Math.max(0, total - from)) : Math.max(0, total - from)
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(chunk)
      fs.readSync(fd, buf, 0, chunk, from)
      return { bytes: buf, total, offset: from }
    } finally {
      fs.closeSync(fd)
    }
  }
  const asyncGlobals = {
    startDesktopUpdate: options => require('./desktop-update').startDesktopUpdate(options),
    cancelDesktopUpdate: () => require('./desktop-update').cancelDesktopUpdate(),
    confirmExit: () => {
      globalState.set('confirmExit', true)
    },
    // G6 主密码 Vault：DEK 只在主进程内存，渲染层只能报动作（status/unlock/…），
    // 既拿不到 DEK 也拿不到恢复码原文；口令走 IPC 但不进日志，见 ./vault.js。
    vaultOp: async (action, arg) => require('./vault-instance').vaultOp(action, arg),
    // WindTerm 凭据导入：主密码只在这里进主进程一次，解密 + Vault 封存都在
    // ./windterm-credential；返回值无主密码、无 DEK，失败项只有枚举 reason。
    windtermOp: async (action, arg) => require('./windterm-credential').windtermOp(action, arg),
    // S2-2 AI 图片本体的磁盘层：渲染层只报 id 与 dataUrl，配额/保留期/回收都在主进程，
    // 目录也不交给渲染层拼（它会变成任意路径读写）。
    aiImageOp: async (action, arg) => {
      const dir = getAiImageDir()
      const s = require('./ai-image-store')
      if (action === 'put') {
        return s.putImage(dir, arg || {})
      }
      if (action === 'get') {
        return s.readImage(dir, (arg && arg.id) || arg)
      }
      if (action === 'list') {
        return s.listImages(dir)
      }
      if (action === 'drop') {
        return { ok: s.deleteImage(dir, (arg && arg.id) || arg) }
      }
      if (action === 'clear') {
        return s.clearImages(dir)
      }
      if (action === 'sweep') {
        return s.sweep(dir, arg || {})
      }
      if (action === 'dir') {
        return dir
      }
      throw new Error('unknown aiImageOp action: ' + action)
    },
    // SQL 执行历史走主进程固定文件（userData），不进渲染层 localStorage：
    // UI server 动态端口导致 origin 漂移，localStorage 跨启动互相隔离
    dbSqlHistoryOp: async (action, arg) => {
      const file = join(app.getPath('userData'), 'db-sql-history.json')
      const h = require('./db-sql-history')
      if (action === 'list') {
        return h.listSqlHistory(file)
      }
      if (action === 'append') {
        return h.appendSqlHistory(arg, file)
      }
      if (action === 'remove') {
        return h.removeSqlHistory(arg, file)
      }
      if (action === 'clear') {
        return h.clearSqlHistory(file)
      }
      if (action === 'exportFile') {
        const a = arg || {}
        return h.exportSqlHistory(a.items, a.filePath)
      }
      throw new Error('unknown dbSqlHistoryOp action: ' + action)
    },
    // 数据修改历史（N12c）：与 SQL 历史同一套主进程固定文件策略
    // （userData/db-edit-history.json）。写路径留痕（参数化 op 成功后登记），
    // 查询不进来；语义是流水不去重，见 src/app/lib/db-edit-history.js 头注释
    dbEditHistoryOp: async (action, arg) => {
      const file = join(app.getPath('userData'), 'db-edit-history.json')
      const h = require('./db-edit-history')
      if (action === 'list') {
        return h.listEditHistory(file)
      }
      if (action === 'append') {
        return h.appendEditHistory(arg, file)
      }
      if (action === 'remove') {
        return h.removeEditHistory(arg, file)
      }
      if (action === 'clear') {
        return h.clearEditHistory(file)
      }
      if (action === 'exportFile') {
        const a = arg || {}
        return h.exportEditHistory(a.items, a.filePath)
      }
      throw new Error('unknown dbEditHistoryOp action: ' + action)
    },
    // SQL 查询收藏（B 批）：与历史同一套主进程固定文件策略（userData/db-sql-favorites.json）。
    // 导入导出走文件路径：路径由渲染层经既有 openDialog/saveDialog 拿到，
    // 文件读写必须在主进程（渲染层不碰 fs）；导入在主进程做 id upsert 合并
    dbSqlFavoriteOp: async (action, arg) => {
      const file = join(app.getPath('userData'), 'db-sql-favorites.json')
      // 空分组登记表：分组除从收藏条目推导外，空分组也要可持久化可见
      const gfile = join(app.getPath('userData'), 'db-sql-fav-groups.json')
      const f = require('./db-sql-favorites')
      const a = arg || {}
      if (action === 'list') {
        return f.listFavorites(file)
      }
      if (action === 'save') {
        return f.saveFavorite(a, file)
      }
      if (action === 'remove') {
        return f.removeFavorite(a.id, file)
      }
      if (action === 'listGroups') {
        return f.listGroups(file, gfile)
      }
      if (action === 'createGroup') {
        return f.createGroup(a.name, gfile)
      }
      if (action === 'renameGroup') {
        return f.renameGroup(a.old, a.next, file, gfile)
      }
      if (action === 'deleteGroup') {
        return f.deleteGroup(a.name, file, gfile)
      }
      if (action === 'exportFile') {
        return f.exportFavorites(a.items, a.filePath)
      }
      if (action === 'importFile') {
        const items = f.readImportFile(a.filePath)
        if (!items) {
          throw new Error('invalid favorites file: ' + a.filePath)
        }
        return f.importFavorites(items, file)
      }
      throw new Error('unknown dbSqlFavoriteOp action: ' + action)
    },
    // 结果集视角配置走同一套主进程固定文件策略（userData/db-grid-views.json）：
    // 同因——UI server 动态端口导致 origin 漂移，localStorage 跨启动互相隔离
    dbGridViewOp: async (action, arg) => {
      const file = join(app.getPath('userData'), 'db-grid-views.json')
      const g = require('./db-grid-views')
      // 通道可被直接调用（arg 缺省），解构前先兜住；键缺失按"没有这个视角"处理
      const a = arg || {}
      if (action === 'list') {
        return g.listGridViews(file)
      }
      if (action === 'get') {
        return g.getGridView(a.key, file)
      }
      if (action === 'save') {
        return g.saveGridView(a.key, a.view, file)
      }
      if (action === 'remove') {
        return g.removeGridView(a.key, file)
      }
      throw new Error('unknown dbGridViewOp action: ' + action)
    },
    // G7 SSH 密钥与 known_hosts 面板：所有路径都在主进程算，渲染层只递
    // 类型/名字/口令这类不含路径的分量——`~/.ssh` 由 os.homedir() 决定，
    // 交给渲染层等于开一条任意文件读写通道。
    sshKeyOp: async (action, arg) => {
      const k = require('../server/ssh-keygen')
      const h = require('../server/ssh-known-hosts')
      const a = arg || {}
      if (action === 'generate') {
        return k.generateSshKey({
          type: a.type,
          name: a.name,
          passphrase: a.passphrase
        })
      }
      if (action === 'listKnownHosts') {
        return h.listKnownHosts()
      }
      if (action === 'deleteKnownHost') {
        return h.removeKnownHostLine({ lineNo: a.lineNo, fingerprint: a.fingerprint })
      }
      if (action === 'readPublicKey') {
        return k.readPublicKey({ publicKeyPath: a.publicKeyPath })
      }
      throw new Error('unknown sshKeyOp action: ' + action)
    },
    // G8 审计中心：只给"看"的能力——列会话日志目录、读某个 .log 的尾部、在文件管理器里定位。
    // 不删不改（删录制另有 G2 的入口），渲染层永远只递裸文件名，路径由主进程拼。
    auditOp: async (action, arg) => {
      const a = require('./audit-files')
      const dir = getSessionLogDir()
      const a2 = arg || {}
      if (action === 'list') {
        return a.listAuditFiles(dir)
      }
      if (action === 'readTail') {
        return a.readLogTail(dir, a2.name, a2.lines)
      }
      if (action === 'show') {
        shell.showItemInFolder(a.resolveAny(dir, a2.name))
        return true
      }
      throw new Error('unknown auditOp action: ' + action)
    },
    lookup,
    loadSshConfig,
    listSerialPorts,
    loadFontList,
    createRecordFile,
    appendRecFile,
    openSessionLogDir,
    listRecordings,
    readRecording,
    probeRecordings,
    deleteRecording,
    showRecordingInFolder,
    openLosslessArchiveDir,
    revealLosslessArchive,
    losslessArchiveInfo,
    cleanLosslessArchive,
    readLosslessArchive,
    doUpgrade: (...args) => upgrade().doUpgrade(...args),
    checkDbUpgrade: (...args) => upgrade().checkDbUpgrade(...args),
    checkMigrate,
    migrate,
    checkHost,
    getExitStatus: () => globalState.get('exitStatus'),
    setExitStatus: (status) => {
      globalState.set('exitStatus', status)
    },
    encryptAsync,
    decryptAsync,
    safeEncrypt: (str) => safeEncrypt(str),
    safeDecrypt: (str) => safeDecrypt(str),
    dbAction,
    loadInitData,
    getScreenSize,
    closeApp: (closeAction = '') => {
      globalState.set('closeAction', closeAction)
      const win = globalState.get('win')
      win && win.close()
    },
    exit: () => {
      const win = globalState.get('win')
      win && win.close()
    },
    restart: (closeAction = '') => {
      globalState.set('closeAction', '')
      globalState.get('win').close()
      relaunch()
    },
    setCloseAction: (closeAction = '') => {
      globalState.set('closeAction', closeAction)
    },
    minimize: () => {
      globalState.get('win').minimize()
    },
    listItermThemes,
    maximize,
    unmaximize,
    openDevTools: () => {
      globalState.get('win').webContents.openDevTools()
    },
    setWindowSize: (update) => {
      lastStateManager.set('windowSize', update)
    },
    saveUserConfig,
    saveAIChatImageTurn,
    AIchat,
    AIchatWithTools,
    AIlistModels,
    getStreamContent,
    stopStream,
    abortAIRequest,
    // 外部 MCP client（设计 P0-1 §3.4）。五个门面函数都是 total function：
    // 返回结构化结果、永不 throw，渲染层拿到的就是可以直接渲染的对象。
    mcpClientGetTools: mcpClient.mcpClientGetTools,
    mcpClientCallTool: mcpClient.mcpClientCallTool,
    mcpClientGetState: mcpClient.mcpClientGetState,
    mcpClientRestart: mcpClient.mcpClientRestart,
    mcpClientOnConfigChange: mcpClient.mcpClientOnConfigChange,
    // M30：agent stop 时按 runId 收敛挂起的外部工具调用
    mcpClientCancelRun: mcpClient.mcpClientCancelRun,
    setTitle: (title) => {
      const win = globalState.get('win')
      win && win.setTitle(packInfo.name + ' - ' + title)
    },
    setBackgroundColor: (color = '#33333300') => {
      const win = globalState.get('win')
      win && win.setBackgroundColor(color)
    },
    // Windows + system title bar only (window controls overlay)
    setTitleBarOverlay: (opts = {}) => {
      const win = globalState.get('win')
      if (win && process.platform === 'win32' && globalState.get('systemTitleBar')) {
        win.setTitleBarOverlay(opts)
      }
    },
    changeHotkey: changeHotkeyReg(globalShortcut, globalState.get('win')),
    initCommandLine,
    // No renderer-supplied options: the main process owns platform/execPath.
    // `packaged` is the guard against a dev run, where execPath is Electron.
    getElectermCommandStatus: () =>
      getCommandStatus({ packaged: app.isPackaged }),
    installElectermCommand: () =>
      installCommand({ packaged: app.isPackaged }),
    uninstallElectermCommand: () =>
      uninstallCommand({ packaged: app.isPackaged }),
    watchFile,
    unwatchFile,
    openFileWithEditor,
    // open an RDP bookmark with the local Windows client, see ./native-rdp-win.js
    launchNativeRdp,
    listWidgets,
    // user widgets: main-process functions their own UI calls, install and
    // uninstall of a widget folder
    callWidgetFunc,
    importWidget,
    importWidgetFromSource,
    importWidgetFromRegistry,
    deleteWidget,
    registerDeepLink,
    unregisterDeepLink,
    checkProtocolRegistration,
    getPendingDeepLink,
    getPendingVvFile,
    // macOS RDP with Control/Command swapped: the renderer sends Cmd as Ctrl,
    // but a registered app-menu accelerator (Cmd+C/V/A/Z/X) is consumed by
    // AppKit before the page sees the keydown, so those keys would never reach
    // the remote. The renderer scopes this to "the swapped canvas has focus".
    setRdpSwapCtrlCmd: (active) => {
      const win = globalState.get('win')
      if (win && !win.isDestroyed()) {
        win.webContents.setIgnoreMenuShortcuts(!!active)
      }
    },
    getEnv: (key) => {
      if (key) {
        return SAFE_ENV_KEYS.includes(key) ? process.env[key] : ''
      }
      return Object.fromEntries(
        SAFE_ENV_KEYS
          .filter(k => process.env[k] !== undefined)
          .map(k => [k, process.env[k]])
      )
    }
  }
  // Widget results can contain credentials, including the full MCP URL.
  const authorizedWidgetAction = action => (documents, id, ...args) => {
    if (!documents.isAuthorized(id)) throw new Error('auth required')
    return action(...args)
  }
  const documentGlobals = {
    init,
    listWidgetInstances: authorizedWidgetAction(listWidgetInstances),
    runWidget: authorizedWidgetAction(runWidget),
    stopWidget: authorizedWidgetAction(stopWidget),
    runWidgetFunc: authorizedWidgetAction(runWidgetFunc),
    prepareMcpLaunch: authorizedWidgetAction(prepareMcpLaunch),
    startPendingMcp: authorizedWidgetAction(key => startPendingMcp(key, runWidget)),
    checkPassword: (documents, id, password) => checkPassword(password) && documents.authorize(id),
    setPassword: (documents, id, password) => {
      if (!documents.isAuthorized(id)) return false
      return setPassword(password)
    }
  }
  // DB RPCs keep the renderer-facing signatures, but main resolves the current
  // document before forwarding. The backend receives only the owner and its
  // opaque document id over the existing authorized common channel.
  const documentDbGlobals = {
    testDbConnection: (documents, id, ...args) => require('./db-client-remote').testDbConnection(documents.owner(id), id, ...args),
    openDbTab: (documents, id, ...args) => require('./db-client-remote').openDbTab(documents.owner(id), id, ...args),
    dbClientOp: (documents, id, ...args) => require('./db-client-remote').dbClientOp(documents.owner(id), id, ...args),
    setDbReadOnly: (documents, id, ...args) => require('./db-client-remote').setDbReadOnly(documents.owner(id), id, ...args),
    closeDbTab: (documents, id, ...args) => require('./db-client-remote').closeDbTab(documents.owner(id), id, ...args),
    closeAllDbTabs: (documents, id, ...args) => require('./db-client-remote').closeAllDbTabs(documents.owner(id), id, ...args),
    dbExportOp: (documents, id, ...args) => require('./db-client-remote').dbExportOp(documents.owner(id), id, ...args),
    dbImportOp: (documents, id, ...args) => require('./db-client-remote').dbImportOp(documents.owner(id), id, ...args)
  }
  ipcMain.handle('async', (event, { name, args }) => {
    if (isTrustedIpcSender(event)) {
      if (isExportedIpcFunc(asyncGlobals, name)) return asyncGlobals[name](...args)
      if (event.senderFrame === event.sender.mainFrame) {
        const documents = globalState.get('desktopDocuments')
        if (!documents) throw new Error('Desktop backend unavailable')
        const documentId = documents.current(event.sender)
        if (isExportedIpcFunc(documentDbGlobals, name)) {
          if (!documents.isAuthorized(documentId) || documents.owner(documentId) !== event.sender) {
            throw new Error('Desktop document unauthorized')
          }
          return documentDbGlobals[name](documents, documentId, ...args)
        }
        if (isExportedIpcFunc(documentGlobals, name)) {
          return documentGlobals[name](documents, documentId, ...args)
        }
      }
    }
    console.error('[security] blocked IPC call: ' + name)
  })
  ipcMain.handle('show-open-dialog-sync', async (event, ...args) => {
    if (!isTrustedIpcSender(event)) {
      console.error('[security] blocked IPC call: show-open-dialog-sync')
      return
    }
    const win = BrowserWindow.fromWebContents(event.sender)
    const opts = args[0] && typeof args[0] === 'object' ? args[0] : {}
    const res = dialog.showOpenDialogSync(
      win,
      ...await dialogLastDir.withDefaultPath(args, 'open')
    )
    dialogLastDir.rememberOpenResult(opts, res)
    return res
  })
  ipcMain.handle('show-save-dialog', async (event, ...args) => {
    if (!isTrustedIpcSender(event)) {
      console.error('[security] blocked IPC call: show-save-dialog')
      return
    }
    const win = BrowserWindow.fromWebContents(event.sender)
    const res = await dialog.showSaveDialog(
      win,
      ...await dialogLastDir.withDefaultPath(args, 'save')
    )
    dialogLastDir.rememberSaveResult(res)
    return res
  })

  // M9：外部 MCP server 的子进程不能活过 app。这里不能 await（will-quit 的
  // 回调不参与事件循环收尾），所以 shutdownMcpClients 进入函数体后先同步
  // killAllNow() 发 SIGTERM，再走异步优雅收尸；异步那半段被丢弃也无所谓。
  app.on('will-quit', () => {
    const pending = mcpClient.shutdownMcpClients()
    if (pending && typeof pending.catch === 'function') {
      pending.catch(() => {})
    }
  })
}

exports.initIpc = initIpc
exports.initAppServer = initAppServer
