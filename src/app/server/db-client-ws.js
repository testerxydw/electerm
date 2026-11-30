/**
 * db-client runner shared by the authorized desktop common channel and the
 * legacy /dbclient WebSocket. Connection pools, transactions, import/export
 * tasks and their state stay in this backend process.
 */

const log = require('../common/log')
const wsDec = require('./ws-dec')

// Lazy loading keeps the database stack off the backend startup path. The
// returned own properties are the complete RPC allowlist.
const actionsOf = () => {
  const dbClient = require('../lib/db-client')
  return {
    testDbConnection: dbClient.testDbConnection,
    openDbTab: dbClient.openDbTab,
    dbClientOp: dbClient.dbClientOp,
    setDbReadOnly: dbClient.setDbReadOnly,
    closeDbTab: dbClient.closeDbTab,
    closeAllDbTabs: dbClient.closeAllDbTabs,
    dbExportOp: require('../lib/db-exporter').dbExportOp,
    dbImportOp: require('../lib/db-importer').dbImportOp
  }
}

async function runDbClient (op, args) {
  const actions = actionsOf()
  if (!Object.prototype.hasOwnProperty.call(actions, op) || typeof actions[op] !== 'function') {
    throw new Error(`unknown dbclient action: ${op}`)
  }
  const values = args || []
  if (!Array.isArray(values)) throw new Error('invalid dbclient args')
  return actions[op](...values)
}

async function dispatchDbClient (peer, msg) {
  const data = await runDbClient(msg?.op, msg?.args)
  peer.s({ id: msg.id, data })
}

// Kept only for non-document deployments. The caller supplies the same
// verifier as /common/s so this module never depends on dispatch-center (or on
// a second ws-verify implementation).
function registerDbClientWs (app, verify) {
  app.ws('/dbclient', (ws, req) => {
    try {
      verify(req)
    } catch (err) {
      log.error('dbclient ws verify failed:', err.message)
      ws.close(1008, err.message)
      return
    }
    wsDec(ws)
    ws.on('message', async message => {
      let msg
      try {
        msg = JSON.parse(message)
      } catch (err) {
        ws.s({ id: null, error: { message: 'invalid dbclient request' } })
        return
      }
      try {
        // Preserve the original /dbclient wire contract for legacy clients.
        const result = await runDbClient(msg?.action, msg?.args)
        ws.s({ id: msg.id, ok: true, result })
      } catch (err) {
        log.error('dbclient ws op error:', err.message)
        ws.s({ id: msg?.id, ok: false, error: err.message })
      }
    })
  })
}

module.exports = { dispatchDbClient, registerDbClientWs }
