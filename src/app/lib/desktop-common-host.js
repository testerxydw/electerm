const { randomUUID } = require('node:crypto')

// The backend is a Node fork. Only common RPC envelopes pass through main;
// terminal and file session data have their own connections.
function createDesktopCommonHost (backend, documents) {
  const channels = new Map()
  const documentChannels = new Map()
  const pending = new Map()

  function refreshDocumentChannel (documentId) {
    let current
    for (const [id, channel] of channels) {
      if (channel.documentId === documentId && channel.ready) current = id
    }
    if (current) documentChannels.set(documentId, current)
    else documentChannels.delete(documentId)
  }

  function send (message) {
    if (!backend.connected) return false
    try {
      backend.send({ type: 'desktop-common', ...message }, err => {
        if (err) close(message.id, 'Backend disconnected')
      })
      return true
    } catch {
      close(message.id, 'Backend disconnected')
      return false
    }
  }
  function failPending (id, reason) {
    const requests = pending.get(id)
    if (!requests) return
    pending.delete(id)
    for (const { reject } of requests.values()) {
      reject(new Error(reason))
    }
  }
  function close (id, reason) {
    const channel = channels.get(id)
    if (!channel) return
    channels.delete(id)
    refreshDocumentChannel(channel.documentId)
    failPending(id, reason || 'Common channel closed')
    if (reason) {
      try {
        channel.port.postMessage({ action: 'close', error: reason })
      } catch {}
    }
    try {
      channel.port.close()
    } catch {}
    send({ id, action: 'close' })
  }
  function onBackend (msg) {
    if (msg?.type !== 'desktop-common') return
    const channel = channels.get(msg.id)
    if (!channel) return
    if (msg.action === 'close') {
      close(msg.id, msg.data)
    } else if (msg.action === 'open') {
      channel.ready = true
      refreshDocumentChannel(channel.documentId)
      channel.port.postMessage({ action: msg.action, data: msg.data })
    } else if (msg.action === 'message') {
      const reply = msg.data
      const request = pending.get(msg.id)?.get(reply?.id)
      if (request) {
        const requests = pending.get(msg.id)
        requests.delete(reply.id)
        if (!requests.size) pending.delete(msg.id)
        if (reply.error) {
          request.reject(new Error(reply.error.message || reply.error))
        } else {
          request.resolve(reply.data)
        }
        return
      }
      channel.port.postMessage({ action: msg.action, data: msg.data })
    } else {
      channel.port.postMessage({ action: msg.action, data: msg.data })
    }
  }
  function revoke (documentId) {
    for (const [id, channel] of channels) {
      if (channel.documentId === documentId) close(id, 'Document closed')
    }
  }
  documents.on('revoke', revoke)
  backend.on('message', onBackend)
  backend.once('disconnect', () => {
    backend.removeListener('message', onBackend)
    documents.removeListener('revoke', revoke)
    for (const id of channels.keys()) close(id, 'Backend disconnected')
  })

  function open (owner, port, token) {
    const id = randomUUID()
    const documentId = documents.current(owner)
    channels.set(id, { port, documentId, ready: false })
    port.once('close', () => close(id))
    port.on('message', event => {
      if (channels.has(id)) send({ id, action: 'message', data: event.data })
    })
    port.start()
    if (!send({ id, action: 'open', data: token, documentId })) close(id, 'Backend disconnected')
  }

  // Main-initiated RPCs share the renderer's already-authorized peer. Opening a
  // second desktop-common peer here would steal currentSessionPeer and misroute
  // SSH prompts. Replies are paired by their own id and settle on channel loss.
  function request (owner, documentId, payload) {
    return new Promise((resolve, reject) => {
      const id = documentChannels.get(documentId)
      const channel = channels.get(id)
      if (!channel?.ready || channel.documentId !== documentId ||
          documents.owner(documentId) !== owner || !documents.isAuthorized(documentId)) {
        reject(new Error('Desktop common channel unavailable'))
        return
      }
      if (!payload || typeof payload !== 'object') {
        reject(new Error('Invalid common request'))
        return
      }
      const requestId = randomUUID()
      const requests = pending.get(id) || new Map()
      pending.set(id, requests)
      requests.set(requestId, { resolve, reject })
      if (!send({ id, action: 'message', data: { ...payload, id: requestId } })) {
        failPending(id, 'Backend disconnected')
      }
    })
  }

  return {
    open,
    request,
    documentIds: () => [...documentChannels.keys()].filter(id => channels.get(id)?.ready)
  }
}

module.exports = { createDesktopCommonHost }
