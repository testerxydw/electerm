const iconv = require('iconv-lite')
const log = require('../common/log')
const { pick } = require('../lib/lodash')
const { TerminalBase } = require('./session-base')
const { commonExtends } = require('./session-common')
const globalState = require('./global-state')
const { SshTunnelManager } = require('./ssh-tunnel-manager')
const { createSessionChannels } = require('./session-ssh/session-channels')
const { connectFirst } = require('./session-ssh/connect')
const { connectHops, firstHopOptions } = require('./session-ssh/hops')
const { InteractivePrompts } = require('./session-ssh/prompts')
// P2 批次5 A 类下沉：隧道运行时方法（tunnelListenPort / getTunnelSpec / tunnelRow /
// syncTunnelResults / pushTunnelResults / tunnelOp / stopTunnel / startTunnel /
// closeTunnels）在 ./session-ssh/tunnel-runtime.js，类定义之后一行挂到原型
const { extendTunnelRuntimeApis } = require('./session-ssh/tunnel-runtime')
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
        this.sharedTransport = {
          tabs: new Set([this]),
          connections: new Set([this.conn, ...(this.conns || [])]),
          dispose: this.proxyCommandDispose
        }
      }
      globalState.setSession(this.pid, this)
      return this
    } catch (err) {
      this.kill()
      throw err
    }
  }

  async openSharedShell (options, ws) {
    if (!this.conn || !this.channel || this.channel.destroyed ||
        globalState.getSession(options.uid)) throw new Error('SSH shell unavailable')
    const tab = new TerminalSsh(options, ws)
    // Acquire before opening the channel: the source tab may close while the
    // server is deciding whether to accept another session.
    tab.sharedTransport = this.sharedTransport
    tab.sharedTransport.tabs.add(tab)
    tab.conn = this.conn
    tab.x11Cookie = this.x11Cookie
    tab.tunnelManager = this.tunnelManager
    try {
      await tab.openShell(options.readyTimeout > 0 ? Number(options.readyTimeout) : 15000)
      globalState.setSession(tab.pid, tab)
      ws?.s({ action: 'ssh-tunnel-result', tabId: tab.pid, update: { sshTunnelResults: tab.tunnelManager.list() } })
      return tab
    } catch (err) {
      tab.kill()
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

  async manageTunnel ({ command, tunnelId, tunnel }) {
    if (!this.tunnelManager || !this.conn) throw new Error('SSH session disconnected')
    let managerId = tunnelId
    const transport = this.sharedTransport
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
    // HEAD: 更新内部 tunnelResults（不立即 push），upstream: 跨 tab 广播隧道变更
    const results = this.syncTunnelResults(false)
    if (command !== 'list' && transport) {
      for (const tab of transport.tabs) {
        if (tab !== this) tab.ws?.s({ action: 'ssh-tunnel-result', tabId: tab.pid, update: { sshTunnelResults: results } })
      }
    }
    return results
  }

  shell (conn, window, options, timeout) {
    let timer
    return new Promise((resolve, reject) => {
      if (timeout) timer = setTimeout(() => reject(new Error('SSH shell request timed out')), timeout)
      conn.shell(window, options, (err, channel) => {
        if (err) return reject(err)
        if (process.parentPort && channel.stderr) {
          // Desktop shells display and log one byte stream. ssh2 pushes
          // extended data to a separate Readable, which would reorder it
          // across stdout on resume. Feed both into the same queue before
          // the first shell packet and return its backpressure to ssh2.
          // Each stream still receives its own EOF from the library.
          const push = channel.stderr.push.bind(channel.stderr)
          channel.stderr.push = (data, encoding) => data === null
            ? push(null)
            : channel.push(data, encoding)
        }
        resolve(channel)
      })
    }).finally(() => clearTimeout(timer))
  }

  async openShell (timeout) {
    this.sessionChannels = createSessionChannels(this.conn)
    const { client: conn } = this.sessionChannels
    const { initOptions } = this
    const window = pick(initOptions, ['rows', 'cols', 'term'])
    const options = {
      env: this.getEnv(),
      x11: initOptions.x11 === true ? { cookie: this.x11Cookie } : undefined
    }
    try {
      this.channel = await this.shell(conn, window, options, timeout)
    } catch (err) {
      // ssh2 rejects the entire shell when the server refuses agent forwarding.
      if (err.message !== 'Unable to request agent forwarding' || !conn.config?.allowAgentFwd) throw err
      conn.config.allowAgentFwd = false
      this.channel = await this.shell(conn, window, options, timeout)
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
    this.sessionChannels?.close()
    delete this.channel
    // HEAD: 释放隧道本地监听端口（会话被杀时 close 事件可能永远不触发）
    this.closeTunnels()
    // upstream: 共享连接场景下，只在最后一个 tab 才 end 连接
    const transport = this.sharedTransport
    transport?.tabs.delete(this)
    if (!transport?.tabs.size) {
      const connections = transport?.connections || new Set([this.conn, ...(this.conns || []), this.nextConn])
      for (const conn of connections) conn?.end()
      const dispose = transport ? transport.dispose : this.proxyCommandDispose
      dispose?.()
    }
    this.sharedTransport = null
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

// 隧道运行时方法（A 类）挂在 ./session-ssh/tunnel-runtime.js：必须在任何实例化
// （下面的 exports.session / exports.test）之前完成，这也正是"类定义之后立刻挂载"
// 的位置。require 路径与实例形态不变，10 个直接 require 本文件的 spec 无需改指向。
extendTunnelRuntimeApis(TerminalSsh)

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
