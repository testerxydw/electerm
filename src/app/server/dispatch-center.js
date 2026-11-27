/**
 * communication between webview and app
 * run functions in seprate process, avoid using electron.remote directly
 */

const fs = require('./fs')
const log = require('../common/log')
const fetch = require('./fetch')
const sync = require('./sync')
const {
  createTerm,
  testTerm,
  manageTunnel,
  resize,
  runCmd,
  execCmd,
  tunnelOp,
  toggleTerminalLog,
  toggleTerminalLogTimestamp,
  setTerminalLogPath,
  startTerminalLogFile
} = require('./terminal-api')
const wsDec = require('./ws-dec')
// verify 独立模块：db-client-ws 也用它，留在本文件会成循环依赖环
// （db-client-ws 拿到半成品 exports，verifyWs undefined，见 ws-verify.js 头注）
const verify = require('./ws-verify')
// D2（资源优化 §4.2）：db-client 全家在本子进程运行，/dbclient 是主进程
// 唯一的 WS RPC 入口（主进程侧客户端见 lib/db-client-remote.js）
const dbClientWs = require('./db-client-ws')

const initWs = function (app) {
  // D2：数据库客户端通道（连接池/事务/隧道全在本进程）
  dbClientWs(app)

  // common functions
  app.ws('/common/s', (ws, req) => {
    verify(req)
    wsDec(ws)
    ws.on('message', async (message) => {
      try {
        const msg = JSON.parse(message)
        const { action } = msg
        if (action === 'fetch') {
          fetch(ws, msg)
        } else if (action === 'sync') {
          sync(ws, msg)
        } else if (action === 'fs') {
          fs(ws, msg)
        } else if (action === 'create-terminal') {
          createTerm(ws, msg)
        } else if (action === 'test-terminal') {
          testTerm(ws, msg)
        } else if (action === 'manage-ssh-tunnel') {
          manageTunnel(ws, msg)
        } else if (action === 'resize-terminal') {
          resize(ws, msg)
        } else if (action === 'toggle-terminal-log') {
          toggleTerminalLog(ws, msg)
        } else if (action === 'toggle-terminal-log-timestamp') {
          toggleTerminalLogTimestamp(ws, msg)
        } else if (action === 'set-terminal-log-path') {
          setTerminalLogPath(ws, msg)
        } else if (action === 'start-terminal-log-file') {
          startTerminalLogFile(ws, msg)
        } else if (action === 'run-cmd') {
          runCmd(ws, msg)
        } else if (action === 'exec-cmd') {
          execCmd(ws, msg)
        } else if (action === 'tunnel-op') {
          tunnelOp(ws, msg)
        }
      } catch (err) {
        log.error('common ws error', err)
      }
    })
  })
  // end
}

exports.verifyWs = verify
exports.initWs = initWs
