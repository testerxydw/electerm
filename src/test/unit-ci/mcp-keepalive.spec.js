/**
 * Unit tests for the MCP set_electerm_terminal_keepalive tool.
 *
 * HTTP-level wiring only — a real express server with a mocked electron +
 * renderer bridge, same pattern as mcp-exec.spec.js. The two halves of the
 * mechanism itself are covered elsewhere:
 *   - the client actually sends the keepalive frame when idle ->
 *     attach-addon-custom.spec.js ("session keepalive")
 *   - end-to-end against a live app -> src/test/integration/mcp.spec.js
 */

const { test, describe, before, after } = require('node:test')
const assert = require('assert/strict')
const axios = require('axios')
const Module = require('module')
const fs = require('node:fs')
const path = require('node:path')

let capturedIpcHandler = null
const mockIpcMain = {
  on (channel, fn) {
    if (channel === 'mcp-response') capturedIpcHandler = fn
  },
  removeListener (channel, fn) {
    if (channel === 'mcp-response') capturedIpcHandler = null
  }
}

// Echo the request back so passthrough of `enabled` is actually asserted
// rather than assumed.
const mockWin = {
  webContents: {
    send (channel, payload) {
      if (channel !== 'mcp-request' || !capturedIpcHandler) return
      const { enabled, tabId } = payload.data.args
      setImmediate(() => {
        capturedIpcHandler({}, {
          requestId: payload.requestId,
          result: { success: true, tabId, keepalive: enabled }
        })
      })
    }
  }
}

const mockGlobState = {
  get (key) { return key === 'win' ? mockWin : null },
  set () {}
}

const originalLoad = Module._load.bind(Module)
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return { ipcMain: mockIpcMain }
  if (request.includes('glob-state')) return mockGlobState
  return originalLoad(request, parent, isMain)
}

const { widgetRun } = require('../../../src/app/widgets/widget-mcp-server')

Module._load = originalLoad

function parseSseBody (body) {
  if (body && typeof body === 'object') return body
  if (typeof body !== 'string') return null
  const dataLine = body.split('\n').find(l => l.startsWith('data: '))
  if (dataLine) return JSON.parse(dataLine.slice(6))
  try {
    return JSON.parse(body)
  } catch (e) {
    return null
  }
}

// The server refuses to run without an API key (see widget-mcp-server.js), so
// every instance here gets one and every request carries it.
const TEST_API_KEY = 'test-api-key'

async function mcpPost (port, body, sid) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${TEST_API_KEY}`
  }
  if (sid) headers['mcp-session-id'] = sid
  // proxy:false — never route localhost through an env proxy; reused
  // proxy keep-alive sockets get reset and break the tests.
  const res = await axios.post(`http://127.0.0.1:${port}/mcp`, body, { headers, proxy: false })
  return { status: res.status, headers: res.headers, data: parseSseBody(res.data) }
}

async function initSession (port) {
  const res = await mcpPost(port, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } }
  })
  return res.headers['mcp-session-id']
}

async function callTool (port, sid, toolName, args) {
  return mcpPost(port, {
    jsonrpc: '2.0',
    id: 99,
    method: 'tools/call',
    params: { name: toolName, arguments: args }
  }, sid)
}

async function listTools (port) {
  const sid = await initSession(port)
  const res = await mcpPost(port, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, sid)
  return res.data.result.tools
}

// Capture the next mcp-request payload the widget sends to the renderer.
async function captureRendererCall (fn) {
  let captured = null
  const origSend = mockWin.webContents.send.bind(mockWin.webContents)
  mockWin.webContents.send = (channel, payload) => {
    if (channel === 'mcp-request') captured = payload
    origSend(channel, payload)
  }
  try {
    await fn()
  } finally {
    mockWin.webContents.send = origSend
  }
  return captured
}

describe('set_electerm_terminal_keepalive – tool surface & wiring', () => {
  // 固定端口必须全仓唯一：unit-ci 按文件并行跑，两个 spec 抢同一个端口时后到的
  // 那个在 before hook 里 bind 失败 → 整组子测试被标 cancelledByParent，
  // 表现为「fail 0 但一堆 cancelled」且随调度随机出现（2026-12-02 实测：同一个
  // 478 文件清单跑三次拿到 cancelled 18 / 27 / 27）。
  //
  // 教训（两次都栽在同一件事上）：**只按大写 `PORT = ` 做唯一性检查是不够的**。
  // mcp-exec.spec.js 的 widget SSE 用例把小写 `port` 常量指向 30866，
  // 第一次修撞车时 grep 漏了它，改到 30866 后又把那条用例打红（它 2s 超时 →
  // "widget stop ends an open MCP SSE stream"）。所以本文件尾部的
  // `unit-ci 固定端口唯一性` 组大小写全扫 30000 段做互斥断言（扫描前先剥注释，
  // 否则这段说明文字自己就会被算成一次"占用"）。
  //
  // 30000 段当前占用（改端口前先看尾部那条唯一性断言，它会直接告诉你空位）：
  // 30852–30854（mcp-exec）、30862–30863（mcp-tasks）、30864–30865
  // （mcp-command-rules）、30866（mcp-exec 的小写 port 常量）、30975–30980
  // （free-port.spec.js 断言这段必须空闲，谁 bind 谁打红）、31000
  // （mcp-launch-config 的 mock 配置，不监听）。本文件用 30867。
  const PORT = 30867
  let instance = null

  before(async () => {
    instance = widgetRun({ host: '127.0.0.1', port: PORT, apiKey: TEST_API_KEY })
    await instance.start()
  })

  after(async () => {
    if (instance) await instance.stop()
  })

  test('tools/list registers the tool with a required boolean `enabled`', async () => {
    const tools = await listTools(PORT)
    const tool = tools.find(t => t.name === 'set_electerm_terminal_keepalive')
    assert.ok(tool, 'set_electerm_terminal_keepalive must be registered')

    const props = tool.inputSchema.properties
    assert.equal(props.enabled.type, 'boolean')
    assert.equal(props.tabId.type, 'string')
    assert.deepEqual(tool.inputSchema.required, ['enabled'],
      'enabled must be required, tabId optional')

    assert.match(tool.description, /keepalive/i)
    assert.match(tool.description, /sftp/i,
      'description should point at the long-transfer use case')
  })

  test('enabled=true and tabId reach the renderer bridge', async () => {
    const sid = await initSession(PORT)
    let res = null
    const captured = await captureRendererCall(async () => {
      res = await callTool(PORT, sid, 'set_electerm_terminal_keepalive', {
        enabled: true,
        tabId: 'tab-42'
      })
    })

    assert.ok(captured, 'request must reach the renderer bridge')
    assert.equal(captured.data.toolName, 'set_terminal_keepalive')
    assert.equal(captured.data.args.enabled, true)
    assert.equal(captured.data.args.tabId, 'tab-42')

    const payload = JSON.parse(res.data.result.content[0].text)
    assert.equal(payload.success, true)
    assert.equal(payload.keepalive, true)
  })

  test('enabled=false is forwarded unchanged (not coerced to a toggle)', async () => {
    const sid = await initSession(PORT)
    let res = null
    const captured = await captureRendererCall(async () => {
      res = await callTool(PORT, sid, 'set_electerm_terminal_keepalive', { enabled: false })
    })

    assert.equal(captured.data.args.enabled, false)
    assert.equal(captured.data.args.tabId, undefined,
      'omitted tabId must stay omitted so the renderer resolves the active tab')

    const payload = JSON.parse(res.data.result.content[0].text)
    assert.equal(payload.keepalive, false)
  })

  test('get_electerm_terminal_status description advertises keepalive', async () => {
    const tools = await listTools(PORT)
    const tool = tools.find(t => t.name === 'get_electerm_terminal_status')
    assert.ok(tool.description.includes('keepalive'),
      'status tool description should mention the keepalive field')
  })
})

describe('unit-ci 固定端口唯一性（按文件并行跑，同端口必 bind 失败）', () => {
  // 为什么这条断言要存在：同一份 481 个 spec 的清单，只要有两个文件把监听端口
  // 写死成同一个数，后到的那个在 before hook 里 bind 失败 → 整组子测试被标
  // cancelledByParent。汇总里 `fail` 不涨、`cancelled` 涨，而且随调度随机出现，
  // 表现为"这次跑 18、下次 27"的幽灵红。两次撞车（30854、30866）都是靠翻日志
  // 才定位到的，成本远高于这条断言。
  //
  // 只扫 30000–39999：这一段是 unit-ci 自己分配的监听端口段；2222/3389/5900
  // 这类是协议默认端口，出现在 mock 配置里但从不 bind，按文件去重会全是误报。
  const PORT_FLOOR = 30000
  const PORT_CEIL = 39999

  // 剥注释再扫：本文件抬头就写着"308xx 段被谁占了"，不剥的话说明文字自己就会
  // 被算成一次占用。这里只需要一个足够好的启发式（端口赋值不会出现在注释里）。
  function stripComments (src) {
    return String(src)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '')
  }

  test('30000 段的固定端口不得跨 spec 文件重复', () => {
    const dir = __dirname
    const owners = new Map()
    for (const name of fs.readdirSync(dir).filter(n => n.endsWith('.spec.js'))) {
      const src = stripComments(fs.readFileSync(path.join(dir, name), 'utf8'))
      const re = /\b[Pp][Oo][Rr][Tt]\s*[:=]\s*(\d{4,5})\b/g
      let m
      while ((m = re.exec(src)) !== null) {
        const port = Number(m[1])
        if (port < PORT_FLOOR || port > PORT_CEIL) {
          continue
        }
        if (!owners.has(port)) {
          owners.set(port, new Set())
        }
        owners.get(port).add(name)
      }
    }
    const dupes = [...owners.entries()]
      .filter(([, files]) => files.size > 1)
      .map(([port, files]) => `${port}: ${[...files].sort().join(' + ')}`)
    assert.deepEqual(
      dupes,
      [],
      '以下固定端口被多个 spec 共用，并行跑会 bind 失败并让整组子测试变 cancelled：\n' +
        dupes.join('\n')
    )
  })
})
