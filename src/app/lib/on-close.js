/**
 * on close app
 */

const { dbAction } = require('./db')
const log = require('../common/log')
const globalState = require('./glob-state')

let quitting = false

exports.getExitStatus = async () => {
  const res = await dbAction('data', 'findOne', {
    _id: 'exitStatus'
  })
  return res && res.value ? res.value : ''
}

exports.onBeforeQuit = function (e) {
  if (quitting) {
    return
  }
  e.preventDefault()
  quitting = true
  const app = globalState.get('app')
  const finish = async () => {
    let timer
    const timeout = new Promise(resolve => {
      timer = setTimeout(resolve, 5000)
    })
    try {
      // No renderer context at quit: the transport resolves a live authorized
      // document/common channel, never a static server token.
      await Promise.race([
        Promise.resolve().then(() => require('./db-client-remote').closeAllDbTabs()),
        timeout
      ])
    } catch (_) {
    } finally {
      clearTimeout(timer)
      const childPid = globalState.get('childPid')
      if (childPid) {
        try {
          process.kill(childPid)
        } catch (_) {}
        globalState.set('childPid', null)
      }
      globalState.set('serverInited', false)
    }
    log.debug('Closing app')
    app?.quit()
  }
  finish().catch(() => app?.exit(1))
}

exports.onClose = function (e) {
  if (quitting) {
    return
  }
  const config = globalState.get('config')
  if (config.confirmBeforeExit && globalState.get('closeAction')) {
    const win = globalState.get('win')
    win?.webContents.send(
      'confirm-exit',
      globalState.get('closeAction')
    )
    globalState.set('closeAction', '')
    return e.preventDefault()
  }
  globalState.get('app')?.quit()
}
