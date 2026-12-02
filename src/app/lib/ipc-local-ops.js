/**
 * ipc.js 的**本地增量** IPC 操作（P1-1 外提）。
 *
 * 为什么单独一个文件：`src/app/lib/ipc.js` 相对上游基线 `6f0ec43c` 有
 * `+338/-2`，其中 325 行是本模块的内容。ipc.js 是 M 面文件（上游也在改），
 * 每多一行本地代码就是下一次合并的一个冲突 hunk。外提之后 ipc.js 只剩
 * 「require + 一次工厂调用 + 三处 spread」，本地逻辑集中在这里，上游改
 * ipc.js 时不再撞车。
 *
 * 分发键集合 = 渲染层可调用面，错一个就静默失效（不是报错）。所以：
 *   1. 键名与函数源码在 src/build/decouple/ipc-ops-snapshot.json 里有快照；
 *   2. src/test/unit-ci/ipc-local-ops-contract.spec.js 逐字校验集合与顺序；
 *   3. 三组 spread 的位置必须保持原顺序（vaultAndStorage → recording → mcp），
 *      它们原本交错在 ipc.js 的 asyncGlobals 里，合并成一组会改变键序。
 *
 * 依赖注入边界：
 *   · `app` / `globalState` / `shell` / `log` 是**共享单例**，必须由 ipc.js
 *     注入。本模块若自己 require 一遍 glob-state 或 electron，就会有两份真相
 *     （win/config 的状态读的是不同对象），这类 bug 不会报错、只会行为漂移。
 *   · `fs` / `path` 是 Node 内建无状态模块，`../mcp/client` 是本地门面且外提后
 *     只有本模块持有它 —— 这两类不存在"第二份真相"，在这里 require 是安全的。
 *     mcp/client 顶层会 require glob-state，所以 spec 不能 require 本模块；
 *     contract spec 全部按源码文本解析，不加载产品模块。
 */

const fs = require('fs')
const { join } = require('path')
const mcpClient = require('../mcp/client')

/**
 * 构造本地 IPC 操作。
 *
 * @param {Object} deps 由 ipc.js 注入的共享单例
 * @param {Object} deps.app Electron app（will-quit 钩子）
 * @param {Object} deps.globalState 全局状态单例（win / config / exitStatus / ...）
 * @param {Object} deps.shell Electron shell（openPath / showItemInFolder）
 * @param {Object} deps.log 日志单例
 * @returns {{vaultAndStorage: Object, recording: Object, mcp: Object, documentDbGlobals: Object}}
 */
function createLocalOps ({ app, globalState, shell, log }) {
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

  // 原本插在 asyncGlobals 的 confirmExit 之后。
  const vaultAndStorage = {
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
    }
  }

  // 原本插在 asyncGlobals 的 loadFontList 之后、doUpgrade 之前。
  const recording = {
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
    readLosslessArchive
  }

  // 原本插在 asyncGlobals 的 abortAIRequest 之后、setTitle 之前。
  const mcp = {
    // 外部 MCP client（设计 P0-1 §3.4）。五个门面函数都是 total function：
    // 返回结构化结果、永不 throw，渲染层拿到的就是可以直接渲染的对象。
    mcpClientGetTools: mcpClient.mcpClientGetTools,
    mcpClientCallTool: mcpClient.mcpClientCallTool,
    mcpClientGetState: mcpClient.mcpClientGetState,
    mcpClientRestart: mcpClient.mcpClientRestart,
    mcpClientOnConfigChange: mcpClient.mcpClientOnConfigChange,
    // M30：agent stop 时按 runId 收敛挂起的外部工具调用
    mcpClientCancelRun: mcpClient.mcpClientCancelRun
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

  // M9：外部 MCP server 的子进程不能活过 app。这里不能 await（will-quit 的
  // 回调不参与事件循环收尾），所以 shutdownMcpClients 进入函数体后先同步
  // killAllNow() 发 SIGTERM，再走异步优雅收尸；异步那半段被丢弃也无所谓。
  app.on('will-quit', () => {
    const pending = mcpClient.shutdownMcpClients()
    if (pending && typeof pending.catch === 'function') {
      pending.catch(() => {})
    }
  })

  return { vaultAndStorage, recording, mcp, documentDbGlobals }
}

module.exports = { createLocalOps }
