/**
 * user-controll.json controll
 */

const { dbAction } = require('./db')
const { userConfigId, userNoEncryptConfigId } = require('../common/constants')
const { getDbConfig } = require('./get-config')
const globalState = require('./glob-state')
const log = require('../common/log')
const legacyAIFields = Object.keys(require('../common/ai-config-defaults.json'))

const configNoEncryptFields = ['allowMultiInstance']

function cleanMigratedConfig (config) {
  if ('activeAIConfigId' in config) {
    for (const field of legacyAIFields) {
      delete config[field]
    }
  }
  return config
}

function hasNoEncryptFields (userConfig) {
  for (const f of configNoEncryptFields) {
    if (f in userConfig) {
      return true
    }
  }
  return false
}

async function saveUserConfig (userConfig) {
  const q = {
    _id: userConfigId
  }
  const config = Object.fromEntries(
    Object.entries(userConfig).filter(([, value]) => value !== undefined)
  )
  delete config.host
  delete config.terminalTypes
  delete config.tokenElecterm
  delete config.server
  delete config.port
  globalState.set('config', cleanMigratedConfig({ ...globalState.get('config'), ...config }))
  // `debug` is the one setting that changes the log level itself, and the app
  // is already running when it is flipped -- apply it here so the trace shows
  // up without a restart (the server child picks it up per session, see
  // ../server/session-ssh.js)
  if ('debug' in config) {
    log.setDebugMode(!!config.debug)
  }
  const conf = await getDbConfig()
  if (hasNoEncryptFields(config)) {
    const q1 = {
      _id: userNoEncryptConfigId
    }
    const noEncryptConfig = {}
    for (const f of configNoEncryptFields) {
      if (f in config) {
        noEncryptConfig[f] = config[f]
      }
    }
    await dbAction('data', 'update', q1, noEncryptConfig, {
      upsert: true
    })
  }
  return dbAction('data', 'update', q, cleanMigratedConfig({
    ...q,
    ...conf,
    ...config
  }), {
    upsert: true
  })
}

// Each save reads and merges the last persisted settings. Serialize that
// read/write pair across windows so a stale save cannot undo an AI migration.
let pendingSave = Promise.resolve()

exports.saveUserConfig = userConfig => {
  // Snapshot before joining the queue so caller mutations cannot change a save
  // that is waiting behind another save.
  const input = { ...userConfig }
  const save = pendingSave.then(() => saveUserConfig(input))
  pendingSave = save.catch(() => {})
  return save
}
