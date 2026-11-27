const iconv = require('iconv-lite')
const log = require('../common/log')
const { pick } = require('../lib/lodash')
const { TerminalBase } = require('./session-base')
const { commonExtends } = require('./session-common')
const globalState = require('./global-state')
const { SshTunnelManager } = require('./ssh-tunnel-manager')
const { connectFirst } = require('./session-ssh/connect')
const { connectHops, firstHopOptions } = require('./session-ssh/hops')
const { InteractivePrompts } = require('./session-ssh/prompts')
const { prepareX11 } = require('./x11')

const utf8Aliases = new Set(['utf-8', 'utf8', 'utf-8-strict'])

class TerminalSsh extends TerminalBase {
  constructor (options, ws, isTest) {
    super(firstHopOptions(options), ws, isTest)
    this.prompts = new InteractivePrompts(this)
    // Bookmark/runtime-panel ids differ from the manager's generated ids. Keep
    // one bridge so both tunnel UIs address the same manager entries.
    this.tunnelIds = new Map()
    this.tunnelResults = []
  }

  async init () {
    const { initOptions } = this
    try {
      if (initOptions.x11 === true) await prepareX11(this)
      this.conn = await connectFirst(this)
      if (initOptions.connectionHoppings?.length) {
        await connectHops(this, initOptions.connectionHoppings)
      }
      if (this.isTest) {
        this.kill()
        return
      }
      if (initOptions.enableSsh !== false) {
        await this.startTunnels()
        await this.openShell()
      }
      globalState.setSession(this.pid, this)
      return this
    } catch (err) {
      this.kill()
      throw err
    }
  }

  async startTunnels () {
    this.tunnelManager = new SshTunnelManager(this.conn)
    this.conn.once('close', () => this.syncTunnelResults())
    const sshTunnels = this.initOptions.sshTunnels || []
    // The form gives every entry an id; older bookmarks and deeplinks use their
    // position. Only the manager knows whether a configured tunnel is alive.
    for (let i = 0; i < sshTunnels.length; i++) {
      const sshTunnel = sshTunnels[i]
      if (!sshTunnel?.sshTunnel || !this.tunnelListenPort(sshTunnel)) continue
      const before = new Set(this.tunnelManager.list().map(entry => entry.id))
      await this.tunnelManager.add(sshTunnel, false)
      const entry = this.tunnelManager.list().find(item => !before.has(item.id))
      if (entry) this.tunnelIds.set(sshTunnel.id || `tunnel-${i}`, entry.id)
    }
    this.syncTunnelResults()
  }

  /**
   * The port a tunnel must have to exist at all: a remote dynamic forward only
   * listens on the server side, every other type listens on ours.
   */
  tunnelListenPort (sshTunnel) {
    return sshTunnel.sshTunnel === 'remoteDynamicForward'
      ? sshTunnel.sshTunnelRemotePort
      : sshTunnel.sshTunnelLocalPort
  }

  getTunnelSpec (id) {
    const tunnels = Array.isArray(this.initOptions?.sshTunnels)
      ? this.initOptions.sshTunnels
      : []
    const configured = tunnels.find((tunnel, i) => {
      return tunnel && (tunnel.id || `tunnel-${i}`) === id
    })
    if (configured) return configured
    return this.tunnelResults.find(row => row && row.id === id)?.sshTunnel
  }

  tunnelRow (entry) {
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

  syncTunnelResults (push = true) {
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

  async manageTunnel ({ command, tunnelId, tunnel }) {
    if (!this.tunnelManager || !this.conn) throw new Error('SSH session disconnected')
    let managerId = tunnelId
    if (command === 'add') {
      if (!tunnel || typeof tunnel.sshTunnel !== 'string') throw new Error('Invalid SSH tunnel')
      await this.tunnelManager.add(tunnel, true)
    } else if (command === 'start' || command === 'stop') {
      managerId = this.tunnelIds.get(tunnelId) || tunnelId
      await this.tunnelManager.change(command, managerId)
    } else if (command === 'remove') {
      managerId = this.tunnelIds.get(tunnelId) || tunnelId
      await this.tunnelManager.remove(managerId)
      if (!this.tunnelManager.list().some(entry => entry.id === managerId)) {
        for (const [id, mappedId] of this.tunnelIds) {
          if (mappedId === managerId) this.tunnelIds.delete(id)
        }
      }
    } else if (command !== 'list') {
      throw new Error('Unknown tunnel command')
    }
    return this.syncTunnelResults(false)
  }

  pushTunnelResults () {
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
  async tunnelOp (op, id) {
    if (op === 'stop') {
      return this.stopTunnel(id)
    }
    if (op === 'start') {
      return this.startTunnel(id)
    }
    throw new Error(`unknown tunnel op: ${op}`)
  }

  async stopTunnel (id) {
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

  async startTunnel (id) {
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

  closeTunnels () {
    if (!this.tunnelManager) return
    // Start every stop together: a remote cancellation that never answers must
    // not prevent local listeners later in the list from being released.
    for (const { id } of this.tunnelManager.list()) {
      this.tunnelManager.remove(id).catch(err => {
        log.error('error closing ssh tunnel', err)
      })
    }
  }

  shell (conn, window, options) {
    return new Promise((resolve, reject) => {
      conn.shell(window, options, (err, channel) => {
        if (err) reject(err)
        else resolve(channel)
      })
    })
  }

  async openShell () {
    const { conn, initOptions } = this
    const window = pick(initOptions, ['rows', 'cols', 'term'])
    const options = {
      env: this.getEnv(),
      x11: initOptions.x11 === true ? { cookie: this.x11Cookie } : undefined
    }
    try {
      this.channel = await this.shell(conn, window, options)
    } catch (err) {
      // ssh2 rejects the entire shell when the server refuses agent forwarding.
      if (err.message !== 'Unable to request agent forwarding' || !conn.config?.allowAgentFwd) throw err
      conn.config.allowAgentFwd = false
      this.channel = await this.shell(conn, window, options)
    }
    this.setNoDelay(true)
  }

  resize (cols, rows) {
    this.channel?.setWindow(rows, cols)
  }

  get outputStreams () {
    return [this.channel, this.channel?.stderr]
  }

  on (event, cb) {
    if (!this.channel) {
      log.warn('Cannot attach SSH terminal listener without an open shell', this.pid, event)
      return
    }
    for (const stream of this.outputStreams) stream?.on(event, cb)
  }

  off (event, cb) {
    for (const stream of this.outputStreams) stream?.removeListener(event, cb)
  }

  write (data) {
    const encode = this.connectOptions?.encode || this.initOptions?.encode
    if (encode && !utf8Aliases.has(encode.toLowerCase()) && typeof data === 'string') {
      try {
        data = iconv.encode(data, encode)
      } catch (e) {
        log.warn('iconv encode failed, falling back to raw write:', e.message)
      }
    }
    this.channel?.write(data)
  }

  setNoDelay (noDelay = true) {
    try {
      this.conn?.setNoDelay?.(noDelay)
    } catch (e) {
      log.warn('failed to set ssh noDelay', e)
    }
  }

  kill () {
    this.prompts.abort()
    this.channel?.end()
    delete this.channel
    // Release tunnel listeners before the connection goes: a session killed
    // while the transport's close event never arrives must not keep local ports.
    this.closeTunnels()
    for (const conn of new Set([this.conn, ...(this.conns || []), this.nextConn])) {
      conn?.end()
    }
    this.proxyCommandDispose?.()
    this.sessionLogger?.destroy()
    delete this.sessionLogger
    this._vtTerm?.dispose()
    delete this._vtTerm
    // A failed attempt can have the same pid as a working session.
    if (globalState.getSession(this.pid) === this) this.onEndConn()
    delete this.ws
    this.conn = null
    this.conns = null
    this.nextConn = null
    this.proxyCommandDispose = null
    this.initOptions = null
    this.connectOptions = null
  }
}

commonExtends(TerminalSsh)

exports.session = (options, ws) => new TerminalSsh(options, ws).init()

exports.test = async (options, ws) => {
  try {
    await new TerminalSsh(options, ws, true).init()
    return true
  } catch (err) {
    log.error('test ssh error', err)
    return false
  }
}
