/**
 * session-ssh.js 的隧道运行时方法（P2 批次5，A 类下沉；不做整文件 fork）。
 *
 * 为什么是"下沉"而不是 fork：session-ssh.js 是本地上游交织的核心文件，10 个单测
 * 文件直接 require 它（session-ssh*.spec / session-ssh-tunnel-op / ssh-proxy-command
 * / log-debug-level …），fork 会把 10 处 require 全改成新路径、并且上游每次改
 * 这个文件都要两边对账。这里只把**上游基线不存在的本地方法**挂到原型上，
 * require 路径与实例形态完全不变，行为零变更。
 *
 * 迁出（A 类，上游 6f0ec43c 里没有这些方法）：
 * - tunnelListenPort / getTunnelSpec / tunnelRow / syncTunnelResults /
 *   pushTunnelResults —— 面板 id ↔ manager id 的桥接与结果快照；
 * - tunnelOp / stopTunnel / startTunnel —— 运行时面板的单条启停；
 * - closeTunnels —— kill() 里释放本地监听。
 *
 * 留宿主（B 类，对上游代码的就地改写）：构造函数里的 tunnelIds/tunnelResults 字段、
 * startTunnels 的重写、manageTunnel 的 id 映射与结果广播、kill() 里插入的
 * closeTunnels() 调用。
 *
 * 形态约定：
 * - 方法体与外提前逐字一致（class 体内 2 空格 ↔ 本文件 extendTunnelRuntimeApis
 *   函数体内 2 空格，body 缩进一致，零 diff）。
 * - 只依赖 `this` 上的实例字段（tunnelIds / tunnelResults / tunnelManager / conn /
 *   ws / initOptions）+ 本文件 import 的 log，不反依赖 session-ssh.js（无环）。
 */
const log = require('../../common/log')

/**
 * 把隧道运行时方法挂到 TerminalSsh 原型（宿主在 class 定义之后一行调用）。
 * @param {class} TerminalSsh 宿主类（src/app/server/session-ssh.js）
 * @returns {void}
 */
function extendTunnelRuntimeApis (TerminalSsh) {
  /**
   * The port a tunnel must have to exist at all: a remote dynamic forward only
   * listens on the server side, every other type listens on ours.
   */
  TerminalSsh.prototype.tunnelListenPort = function (sshTunnel) {
    return sshTunnel.sshTunnel === 'remoteDynamicForward'
      ? sshTunnel.sshTunnelRemotePort
      : sshTunnel.sshTunnelLocalPort
  }

  TerminalSsh.prototype.getTunnelSpec = function (id) {
    const tunnels = Array.isArray(this.initOptions?.sshTunnels)
      ? this.initOptions.sshTunnels
      : []
    const configured = tunnels.find((tunnel, i) => {
      return tunnel && (tunnel.id || `tunnel-${i}`) === id
    })
    if (configured) return configured
    return this.tunnelResults.find(row => row && row.id === id)?.sshTunnel
  }

  TerminalSsh.prototype.tunnelRow = function (entry) {
    const { id: managerId, sshTunnel: managedTunnel, ...state } = entry
    let id = managerId
    let sshTunnel = managedTunnel
    for (const [panelId, mappedId] of this.tunnelIds) {
      if (mappedId !== managerId) continue
      id = panelId
      const configured = this.getTunnelSpec(panelId)
      if (configured) sshTunnel = { ...configured, ...managedTunnel }
      break
    }
    const row = { id, sshTunnel, ...state }
    // The runtime panel predates the manager and reads stopped/error; the newer
    // control reads status. Supplying both keeps either UI on the same truth.
    if (state.status !== 'running') row.stopped = true
    return row
  }

  TerminalSsh.prototype.syncTunnelResults = function (push = true) {
    const entries = this.tunnelManager ? this.tunnelManager.list() : []
    const activeIds = new Set(entries.map(entry => entry.id))
    this.tunnelResults = entries.map(entry => this.tunnelRow(entry))
    // The manager clears its entries when the transport closes. Keep configured
    // rows visible as stopped instead of making the panel invent live state.
    for (const [id, managerId] of this.tunnelIds) {
      if (activeIds.has(managerId)) continue
      const sshTunnel = this.getTunnelSpec(id)
      if (sshTunnel) {
        this.tunnelResults.push({ id, sshTunnel, status: 'stopped', stopped: true })
      }
    }
    if (!this.ws) {
      this.sshTunnelResults = this.tunnelResults
    } else if (push) {
      this.pushTunnelResults()
    }
    return this.tunnelResults
  }

  TerminalSsh.prototype.pushTunnelResults = function () {
    if (!this.ws) {
      return
    }
    this.ws.s({
      update: {
        sshTunnelResults: this.tunnelResults
      },
      action: 'ssh-tunnel-result',
      tabId: this.initOptions?.srcTabId
    })
  }

  /**
   * Start or stop one tunnel of a live session, for the runtime panel.
   * Only ids this session registered can be addressed, and only specs it was
   * opened with can be started - a message from a tab must not be able to ask
   * for a forward the user never configured.
   */
  TerminalSsh.prototype.tunnelOp = async function (op, id) {
    if (op === 'stop') {
      return this.stopTunnel(id)
    }
    if (op === 'start') {
      return this.startTunnel(id)
    }
    throw new Error(`unknown tunnel op: ${op}`)
  }

  TerminalSsh.prototype.stopTunnel = async function (id) {
    const managerId = this.tunnelIds.get(id)
    const entry = managerId && this.tunnelManager
      ? this.tunnelManager.list().find(item => item.id === managerId)
      : null
    if (!entry || entry.status !== 'running') {
      throw new Error(`tunnel is not running: ${id}`)
    }
    await this.tunnelManager.change('stop', managerId)
    return this.syncTunnelResults()
  }

  TerminalSsh.prototype.startTunnel = async function (id) {
    const sshTunnel = this.getTunnelSpec(id)
    if (!sshTunnel) {
      throw new Error(`tunnel is not configured for this session: ${id}`)
    }
    if (!this.tunnelListenPort(sshTunnel)) {
      throw new Error(`tunnel has no listen port: ${id}`)
    }
    if (!this.tunnelManager || !this.conn) {
      throw new Error('ssh connection is closed')
    }
    let managerId = this.tunnelIds.get(id)
    if (managerId) {
      const entry = this.tunnelManager.list().find(item => item.id === managerId)
      if (!entry) throw new Error('ssh connection is closed')
      // Starting what already runs would bind the same port twice.
      if (entry.status === 'running' || entry.status === 'starting' || entry.status === 'stopping') {
        return this.syncTunnelResults(false)
      }
      await this.tunnelManager.change('start', managerId)
    } else {
      await this.tunnelManager.add(sshTunnel, false)
      const entries = this.tunnelManager.list()
      managerId = entries[entries.length - 1]?.id
      if (managerId) this.tunnelIds.set(id, managerId)
    }
    return this.syncTunnelResults()
  }

  TerminalSsh.prototype.closeTunnels = function () {
    if (!this.tunnelManager) return
    // Start every stop together: a remote cancellation that never answers must
    // not prevent local listeners later in the list from being released.
    for (const { id } of this.tunnelManager.list()) {
      this.tunnelManager.remove(id).catch(err => {
        log.error('error closing ssh tunnel', err)
      })
    }
  }
}

module.exports = { extendTunnelRuntimeApis }
