/**
 * user-controll.json controll
 */

const { dbAction } = require('./db')
const { userConfigId, userNoEncryptConfigId } = require('../common/constants')
const { getDbConfig } = require('./get-config')
const globalState = require('./glob-state')
const log = require('../common/log')

const configNoEncryptFields = ['allowMultiInstance']

function hasNoEncryptFields (userConfig) {
  for (const f of configNoEncryptFields) {
    if (f in userConfig) {
      return true
    }
  }
  return false
}

exports.saveUserConfig = async (userConfig) => {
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
  globalState.update('config', config)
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
  return dbAction('data', 'update', q, {
    ...q,
    ...conf,
    ...config
  }, {
    upsert: true
  })
}
