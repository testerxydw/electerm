/**
 * db-client main-process transport.
 *
 * The renderer-facing methods keep their original signatures. Main resolves
 * the current authorized document and sends RPC envelopes through that
 * document's existing desktop-common channel; no static token, authentication
 * request or second WebSocket peer is created. Pools, transactions and import/export
 * task state remain in the backend child.
 */

const { dialog } = require('electron')
const globalState = require('./glob-state')
// Only dialogFilters is needed here. The importer itself stays in the child.
const { dialogFilters } = require('./db-import/parsers')

function rpc (owner, documentId, op, args) {
  const documents = globalState.get('desktopDocuments')
  const common = globalState.get('desktopCommon')
  if (!documents || !common || documents.owner(documentId) !== owner || !documents.isAuthorized(documentId)) {
    return Promise.reject(new Error('Desktop common channel unavailable'))
  }
  return common.request(owner, documentId, { action: 'db-client', op, args })
}

// App shutdown has no renderer event. Use one live authorized channel; child
// termination remains the caller's final fallback when no document is active.
function shutdownContext () {
  const documents = globalState.get('desktopDocuments')
  const common = globalState.get('desktopCommon')
  if (!documents || !common) throw new Error('Desktop common channel unavailable')
  for (const documentId of common.documentIds()) {
    const owner = documents.owner(documentId)
    if (owner && documents.isAuthorized(documentId)) return { owner, documentId }
  }
  throw new Error('Desktop common channel unavailable')
}

const remote = {}
for (const action of [
  'testDbConnection',
  'openDbTab',
  'dbClientOp',
  'setDbReadOnly',
  'closeDbTab'
]) {
  remote[action] = (owner, documentId, ...args) => rpc(owner, documentId, action, args)
}

remote.closeAllDbTabs = (owner, documentId, ...args) => {
  const context = owner || documentId ? { owner, documentId } : shutdownContext()
  return rpc(context.owner, context.documentId, 'closeAllDbTabs', args)
}

remote.dbExportOp = (owner, documentId, action, arg) => {
  return rpc(owner, documentId, 'dbExportOp', [action, arg])
}

// openFile must use Electron's main-process dialog. The selected path is sent
// as a preview RPC; every other import operation is forwarded unchanged.
remote.dbImportOp = (owner, documentId, action, arg) => {
  if (action === 'openFile') {
    const res = dialog.showOpenDialogSync({
      title: '选择要导入的文件',
      properties: ['openFile'],
      filters: dialogFilters()
    })
    if (!res || !res.length) {
      return Promise.resolve({ filePath: null })
    }
    return rpc(owner, documentId, 'dbImportOp', ['preview', { ...(arg || {}), filePath: res[0] }])
  }
  return rpc(owner, documentId, 'dbImportOp', [action, arg])
}

module.exports = remote
