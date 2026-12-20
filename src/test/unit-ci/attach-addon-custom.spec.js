const { describe, test } = require('node:test')
const { setImmediate: nextTurn } = require('node:timers/promises')
// timers/promises 的 setTimeout 走 timers 模块内建绑定，不受 node:test 对全局
// setTimeout 的 mock 影响 —— 需要"真实时间等一拍"时用它（见 consecutive SSH 用例）。
const { setTimeout: realSetTimeout } = require('node:timers/promises')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const flowProtocol = require('../../app/common/term-flow-protocol.json')

global.window = global.window || { xtermAddons: {} }
global.window.xtermAddons = global.window.xtermAddons || {}
// A hidden document makes _enqueueWrite flush synchronously, so a test can
// hand output to the terminal and read the buffer straight back. Both addon
// implementations (local lossless fork and upstream host) share this path.
global.document = global.document || { hidden: true }

const loadModule = () => import('../../client/components/terminal/attach-addon-local.js')

// A terminal whose write contract mirrors xterm's: the callback fires once the
// data has been "parsed". The lossless FIFO advances and ACKs only from this
// callback, so the mock must invoke it (synchronously, like xterm in practice).
// 上游 Expect/截断用例针对宿主 attach-addon-custom.js；本地零丢弃用例针对 L3 fork
// attach-addon-local.js。两边各自测各自的实现，不互相顶掉。
const loadUpstreamModule = () => import('../../client/components/terminal/attach-addon-custom.js')

async function expectTerminal (t, tab = {}, term = { write (data, done) { done?.() } }) {
  const { default: AttachAddon } = await loadUpstreamModule()
  const { StartupQueue } = await import('../../client/components/terminal/startup-queue.js')
  const sent = []
  const addon = new AttachAddon(term, { readyState: 1, send: data => sent.push(data) })
  const queue = new StartupQueue({
    attachAddon: addon,
    props: { tab: { type: 'ssh', ...tab }, config: {} }
  })
  term.parent = { startupQueue: queue, notifyOnData () {} }
  await addon._initBase()
  t.after(() => { queue.dispose(); addon.dispose() })
  return { queue, addon, sent }
}

test('ConPTY reports leave idle input alone without clearing a history recall', async t => {
  const { addon, sent } = await expectTerminal(t)
  addon._lastInputTime = 42
  const reports = [
    '\x1b[?1;2c', '\x1b[O', '\x1b[1;1R', '\x1b[I', '\x1b[?2;25R',
    '\x1b[?2004;1$y', '\x1b]11;rgb:20/11/1b\x1b\\', '\x1bP1$r0m\x1b\\'
  ]
  for (const report of reports) addon.sendToServer(report)
  assert.deepEqual(sent, reports)
  assert.equal(addon._lastInputTime, 42)
  assert.equal(addon._pendingInputUnknown, false)
  addon.sendToServer('\x1b[A')
  addon.sendToServer('\x1b[2;25R')
  assert.equal(addon._pendingInputUnknown, true)
})

test('Expect finds literal text anywhere in a split, colored prompt', async t => {
  const { queue, addon, sent } = await expectTerminal(t)
  const result = queue.runExpectSteps({ prompt: '[Continue?]', response: 'yes' }, addon, () => {
    addon.writeToTerminal('\x1b[3')
    addon.writeToTerminal('6mDevice\t[Con')
    addon.writeToTerminal('tinue?]\t(yes/no):\x1b[0m ')
  })
  assert.equal(await result, true)
  assert.deepEqual(sent, ['yes\r'])
})

test('Expect ignores old text and case mismatches and stops when the user types', async t => {
  const { queue, addon, sent } = await expectTerminal(t)
  addon.writeToTerminal('Ready?')
  const result = queue.runExpectSteps({ prompt: 'Ready?', response: 'yes' }, addon)
  addon.writeToTerminal('\x1b[0m')
  await Promise.resolve()
  addon.writeToTerminal('\r\nready?')
  await Promise.resolve()
  addon.writeToTerminal('\r\nReady?\x1b[2K')
  await Promise.resolve()
  assert.deepEqual(sent, [])
  addon.sendToServer('x')
  assert.equal(await result, false)
  assert.deepEqual(sent, ['x'])
})

test('Expect rechecks a split control before sending the queued response', async t => {
  const { queue, addon, sent } = await expectTerminal(t)
  const step = { prompt: 'Continue?', response: 'yes' }
  for (const [ending, expected] of [['2K', false], ['0m ', true]]) {
    const result = queue.runExpectSteps(step, addon, () => addon.writeToTerminal('\r\n\x1b[32mContinue?'))
    addon.writeToTerminal('\x1b[')
    await nextTurn()
    assert.deepEqual(sent, [])
    addon.writeToTerminal(ending)
    assert.equal(await result, expected)
  }
  assert.deepEqual(sent, ['yes\r'])
})

test('consecutive SSH Expect steps respond without a timer, even with legacy delays', async t => {
  const { queue, addon, sent } = await expectTerminal(t, {
    runScripts: [
      { type: 'expect', prompt: ']$', response: 'start', delay: 500 },
      { type: 'expect', prompt: '[Continue?]', response: 'yes', delay: 500 }
    ]
  })
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  queue.runInitScript()
  addon.sendToServer('\x1b[I')
  addon.writeToTerminal('\x1b]0;[Continue?]\x07\x1b[?20')
  addon.writeToTerminal('04h\x1b[32m[user@host ~]$\x1b[0m ')
  // 本地 fork 对 ssh 默认注入 shell integration：桩 detectRemoteShell 返回 'sh'，
  // sh-gate 跳过注入；注入项等不到回显（无真实 shell），在 injectionMaxWaitMs
  // (10s) 后放弃，waitForSettle 结束后首个 Expect 才 armed，经 useCurrentPrompt
  // 消费已画好的 prompt。tick 推进 mock 时钟；本套未 mock setInterval，
  // waitForOutputIdle 的真实轮询要在真实时间让一拍（timers/promises 的 setTimeout
  // 不吃 mock）才看得见 mock 时钟已推进；tick 前的 nextTurn 先把注入注册链 drain 干净。
  await nextTurn()
  await t.mock.timers.tick(11600)
  await realSetTimeout(400)
  await nextTurn()
  assert.deepEqual(sent, ['\x1b[I', 'start\r'])
  addon.writeToTerminal('start\r\n\x1b]633;E;start\x07\x1b]633;C\x07[Cont')
  addon.writeToTerminal('inue?] ')
  await nextTurn()
  assert.deepEqual(sent, ['\x1b[I', 'start\r', 'yes\r'])
  assert.equal(queue.running, false)
})

test('Expect ignores hidden payloads, unknown controls and cursor changes', async t => {
  const { queue, addon, sent } = await expectTerminal(t)
  queue.runExpectSteps({ prompt: ']$', response: 'start' }, addon)
  for (const line of [
    '\x1b]0;]$\x07', '\x1b]633;P;Cwd=/]$\x07', '\x1b]633;E;echo ]$\x07',
    ']$\x1b[2K', ']$\x1b[1D',
    '\x1b]99;unknown\x07]$', ']$\x1b]2;unfinished\x1b'
  ]) {
    addon.writeToTerminal('\r\n' + line)
    await nextTurn()
    assert.deepEqual(sent, [])
  }
  addon.writeToTerminal('\\')
  await nextTurn()
  assert.deepEqual(sent, ['start\r'])
})

test('the leading Expect can use a prompt split across startup', async t => {
  const { queue, addon, sent } = await expectTerminal(t, {
    runScripts: [{ type: 'expect', prompt: ']$', response: 'start' }]
  })
  addon.writeToTerminal('[user@host ~]')
  queue.runInitScript()
  addon.writeToTerminal('$ ')
  // 本地 fork：队列头部 shell_integration 项（ssh 默认注入）要先走完
  // （sh-gate 快速返回 + waitForSettle 真实 400ms 静默），首个 Expect 才 armed，
  // 经 useCurrentPrompt 消费横跨 startup 画出的 prompt。
  await realSetTimeout(600)
  await nextTurn()
  assert.deepEqual(sent, ['start\r'])
})

test('Expect checks the buffer after xterm parses a screen switch', async t => {
  const { Terminal } = require('@xterm/headless')
  const term = new Terminal({ allowProposedApi: true })
  t.after(() => term.dispose())
  const { queue, addon, sent } = await expectTerminal(t, {
    runScripts: [{ type: 'expect', prompt: ']$', response: 'start' }]
  }, term)
  const flush = async () => {
    await new Promise(resolve => addon._drainOutput(resolve))
    await nextTurn()
  }
  queue.runInitScript()
  addon.writeToTerminal('\x1b[?1049h\r\n[alternate]$ ')
  // 本地 fork 的 shell_integration 项要先走完（waitForSettle 真实 400ms），
  // Expect 才 armed；进入替屏时 matchesExpectPrompt 因 alternate screen 拒发，
  // 退回 normal 后经 useCurrentPrompt 才补发。
  await realSetTimeout(600)
  await flush()
  assert.equal(term.buffer.active.type, 'alternate')
  assert.deepEqual(sent, [])
  addon.writeToTerminal('\x1b[?1049l\r\n[normal]$ ')
  await realSetTimeout(600)
  await flush()
  assert.equal(term.buffer.active.type, 'normal')
  assert.deepEqual(sent, ['start\r'])
})

test('Expect waits for the newest write when a resize replays older callbacks', async t => {
  const callbacks = []
  const { queue, addon, sent } = await expectTerminal(t, {
    runScripts: [{ type: 'expect', prompt: 'Ready?', response: 'yes' }]
  }, { write: (data, done) => callbacks.push(done) })
  queue.runInitScript()
  addon.writeToTerminal('banner\r\n')
  addon.writeToTerminal('Ready?')
  // 本地 fork 的 shell_integration 项要先走完（waitForSettle 真实 400ms），
  // Expect 才 armed；replay 的旧回调（callbacks[0]）不算"最新一次写"，
  // 等最新回调触发后经 useCurrentPrompt 才补发。
  await realSetTimeout(600)
  await nextTurn()
  assert.deepEqual(sent, [])
  callbacks[1]()
  await nextTurn()
  assert.deepEqual(sent, ['yes\r'])
})

test('xterm replies to device queries without cancelling Expect', async t => {
  const { Terminal } = require('@xterm/headless')
  const term = new Terminal({ allowProposedApi: true })
  t.after(() => term.dispose())
  const { queue, addon, sent } = await expectTerminal(t, {
    runScripts: [{ type: 'expect', prompt: 'Ready?', response: 'yes' }]
  }, term)
  term.onData(addon.sendToServer)
  queue.runInitScript()
  addon.writeToTerminal('\x1b[>c\x1b[5n\x1b[>q\x1b[>0q\x1bP$qm\x1b\\Ready?\x1b[6n')
  // 本地 fork 的 shell_integration 项要先走完（waitForSettle 真实 400ms），
  // Expect 才 armed；设备查询回复与 'yes\r' 都经 useCurrentPrompt 补发。
  await realSetTimeout(600)
  await new Promise(resolve => addon._drainOutput(resolve))
  await nextTurn()
  assert.match(sent[0], /^\u001b\[>\d+;\d+;\d+c$/) // eslint-disable-line no-control-regex
  assert.equal(sent[1], '\x1b[0n')
  assert.ok(sent[2].startsWith('\x1bP>|xterm.js('))
  assert.equal(sent[3], sent[2])
  assert.deepEqual(sent.slice(4), ['\x1bP1$r0m\x1b\\', '\x1b[1;7R', 'yes\r'])
  const result = queue.runExpectSteps({ prompt: 'Again?', response: 'yes' }, addon)
  addon.sendToServer(sent[0] + 'x')
  assert.equal(await result, false)
})

test('a modified F3 cancels Expect even though it looks like a cursor report', async t => {
  const { queue, addon, sent } = await expectTerminal(t)
  const result = queue.runExpectSteps({ prompt: 'Ready?', response: 'yes' }, addon)
  addon.sendToServer('\x1b[1;2R')
  addon.writeToTerminal('Ready?')
  assert.equal(await result, false)
  assert.deepEqual(sent, ['\x1b[1;2R'])

  // The key can also arrive before a queued xterm write finishes parsing.
  const term = addon.term
  const listeners = {}
  let parsed
  term.write = (_, done) => { parsed = done }
  for (const name of ['onKey', 'onData', 'onBinary']) {
    term[name] = fn => {
      listeners[name] = fn
      return { dispose () {} }
    }
  }
  addon.socket.addEventListener = () => {}
  addon.socket.removeEventListener = () => {}
  await addon.activate()
  const pending = queue.runExpectSteps({ prompt: 'Ready?', response: 'yes' }, addon)
  addon.writeToTerminal('\r\nReady?')
  listeners.onKey({ key: '\x1b[1;2R' })
  listeners.onData('\x1b[1;2R')
  parsed()
  assert.equal(await pending, false)
  assert.deepEqual(sent, ['\x1b[1;2R', '\x1b[1;2R'])
})

test('the default empty SSH command does not hide or delay a leading Expect', async t => {
  const { queue, addon, sent } = await expectTerminal(t, {
    runScripts: [
      { delay: 500, script: '' },
      { type: 'expect', prompt: 'Ready?', response: 'yes' }
    ]
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  addon.writeToTerminal('Ready?')
  queue.runInitScript()
  // tick 推过 mock 的 500ms delay 后，shell_integration 项的 waitForSettle
  // 还要真实 400ms 静默（setInterval 不吃 mock），Expect 才 armed。
  await nextTurn()
  await t.mock.timers.tick(500)
  await realSetTimeout(600)
  await nextTurn()
  assert.deepEqual(sent, ['yes\r'])
})

test('Expect sees the prompt drawn during cd, but never reuses it for the next step', async t => {
  const { queue, addon, sent } = await expectTerminal(t, {
    startDirectory: '/tmp',
    runScripts: [
      { type: 'expect', prompt: ']$', response: 'first' },
      { type: 'expect', prompt: ']$', response: 'second' }
    ]
  })
  addon.waitForOutputIdle = async () => true
  queue.runInitScript()
  // 本地 fork：队列头部有 shell_integration 项（ssh 默认注入），cd 在其放弃后才执行；
  // cd 的 \r 会重置 _lastOutputLine，所以"cd 期间画出的 prompt"必须落在 cd 发出之后。
  await realSetTimeout(600)
  addon.writeToTerminal('cd /tmp\r\n\x1b]633;E;cd /tmp\x07\x1b]633;C\x07\x1b]633;D;0\x07')
  addon.writeToTerminal('\x1b]633;P;Cwd=/tmp\x07\x1b]633;A\x07[user@host tmp]$ \x1b]633;B\x07')
  await nextTurn()
  assert.match(sent[0], /cd .*\/tmp/)
  assert.deepEqual(sent.slice(1), ['first\r'])
  addon.writeToTerminal('[user@host tmp]$ ')
  await nextTurn()
  assert.deepEqual(sent.slice(1), ['first\r', 'second\r'])
})

test('Expect sees only the visible prompt after split shell integration confirmation', async t => {
  const { queue, addon, sent } = await expectTerminal(t, {
    runScripts: [{ type: 'expect', prompt: ']$', response: 'start' }]
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  queue.term.props.config.showCmdSuggestions = true
  queue.detectRemoteShell = async () => 'bash'
  queue.waitForFirstPrompt = async () => true
  addon.waitForOutputIdle = async () => true
  addon.writeToTerminal('[user@host ~]$ ')
  queue.runInitScript()
  await nextTurn()
  assert.equal(addon.outputSuppressed, true)
  addon.writeToTerminal('hidden echo\x1b[2K\x1b]633;P;')
  addon.writeToTerminal('Cwd=/tmp\x07\x1b]633;A\x07\x1b[?2004h[user@host ~]$ \x1b]633;B\x07')
  await nextTurn()
  assert.equal(queue.shellInjected, true)
  assert.deepEqual(sent.slice(1), ['start\r'])
})

test('the leading Expect cannot reuse discarded echo or a previous connection', async t => {
  const { queue, addon, sent } = await expectTerminal(t, {
    runScripts: [{ type: 'expect', prompt: ']$', response: 'start' }]
  })
  addon.startOutputSuppression()
  addon.writeToTerminal('hidden ]$')
  addon.stopOutputSuppression(true)
  queue.runInitScript()
  await nextTurn()
  assert.deepEqual(sent, [])
  addon.writeToTerminal('visible ]$')
  queue.term.attachAddon = null
  await nextTurn()
  assert.deepEqual(sent, [])
})

describe('terminal output truncation', () => {
  test('removes cursor operations after safe leading ANSI sequences', async () => {
    const { stripLeadingCursorOps } = await loadUpstreamModule()
    const esc = String.fromCharCode(27)
    const safePrefix = `${esc}[?25l${esc}[31m${esc}[2J`
    const input = `${safePrefix}${esc}[50A${esc}8${esc}[uhello`

    assert.equal(stripLeadingCursorOps(input), `${safePrefix}hello`)
  })

  test('keeps a single oversized chunk within the character cap', async () => {
    const { truncateTerminalOutput } = await loadUpstreamModule()
    const maxChars = 96
    const input = `old line\n${'x'.repeat(300)}`
    const result = truncateTerminalOutput(input, maxChars)

    assert.ok(result.output.length <= maxChars)
    assert.match(result.output, /output truncated/)
    assert.ok(result.output.endsWith('x'.repeat(20)))
    assert.ok(result.dropped > 0)
  })

  test('does not retain a partial multi-byte ESC sequence', async () => {
    const { truncateTerminalOutput } = await loadUpstreamModule()
    const esc = String.fromCharCode(27)
    const maxChars = 80
    const input = `${'x'.repeat(200)}${esc}${'('.repeat(100)}Btail`
    const result = truncateTerminalOutput(input, maxChars)

    assert.ok(result.output.length <= maxChars)
    assert.match(result.output, /output truncated/)
    assert.ok(result.output.endsWith('tail'))
    assert.ok(!result.output.includes('(B'))
  })

  test('does not retain a partial ANSI string control sequence', async () => {
    const { truncateTerminalOutput } = await loadUpstreamModule()
    const esc = String.fromCharCode(27)
    const bel = String.fromCharCode(7)
    const maxChars = 80
    const input = `${'x'.repeat(200)}${esc}]0;${'y'.repeat(100)}${bel}tail`
    const result = truncateTerminalOutput(input, maxChars)

    assert.ok(result.output.length <= maxChars)
    assert.match(result.output, /output truncated/)
    assert.ok(result.output.endsWith('tail'))
    assert.ok(!result.output.includes('y'))
  })

  test('updates the addon buffer to the capped output', async () => {
    const { default: AttachAddonCustom } = await loadUpstreamModule()
    const addon = new AttachAddonCustom({}, {})
    addon._maxBufferChars = 96
    addon._writeBuffer = [`old line\n${'z'.repeat(300)}`]
    addon._bufferChars = addon._writeBuffer[0].length

    addon._dropOldestUntil()

    assert.equal(addon._writeBuffer.length, 1)
    assert.equal(addon._bufferChars, addon._writeBuffer[0].length)
    assert.ok(addon._bufferChars <= addon._maxBufferChars)
    assert.match(addon._writeBuffer[0], /output truncated/)
  })
})

const makeXtermLikeTerm = () => {
  const written = []
  let cbCount = 0
  const term = {
    write: (data, cb) => {
      written.push(data)
      if (cb) {
        cbCount += 1
        cb()
      }
    }
  }
  return { term, written, getCbCount: () => cbCount }
}

test('drain waits for queued writes and exit sends the final coalesced text', async t => {
  // 上游宿主的 _drainOutput 语义；本地零丢弃 fork 走 FIFO（无 drain 通道）
  const { default: AttachAddon } = await loadUpstreamModule()
  const writes = []
  const addon = new AttachAddon({ write: (data, done) => writes.push({ data, done }) }, {})
  const hidden = document.hidden
  t.after(() => { document.hidden = hidden; addon.dispose() })
  document.hidden = false
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  addon.writeToTerminal('first')
  addon.writeToTerminal('second')
  assert.equal(writes.length, 1)
  const parsed = t.mock.fn()
  addon._drainOutput(parsed)
  assert.equal(writes.map(w => w.data).join(''), 'firstsecond')
  assert.equal(parsed.mock.callCount(), 0)
  writes.at(-1).done()
  assert.equal(parsed.mock.callCount(), 1)
  addon.writeToTerminal('last')
  addon.onMsg({ data: '{"action":"session-exit"}' })
  assert.equal(writes.at(-1).data, 'last')
  t.mock.timers.tick(100)
  assert.equal(writes.map(w => w.data).join(''), 'firstsecondlast')
})

test('a drain inside an OSC title does not highlight its continuation as screen text', async t => {
  const { Terminal } = require('@xterm/xterm')
  const { default: AttachAddon } = await loadUpstreamModule()
  const { KeywordHighlighterAddon } = await import('../../client/components/terminal/highlight-addon.js')
  const term = new Terminal()
  term.loadAddon(new KeywordHighlighterAddon([{ keyword: 'server' }], undefined, true))
  const addon = new AttachAddon(term, {})
  t.after(() => { addon.dispose(); term.dispose() })
  const titles = []
  term.onTitleChange(title => titles.push(title))
  addon.writeToTerminal('a'.repeat(32768))
  addon.writeToTerminal('b'.repeat(32759) + '\r\n\x1b]0;my-')
  const drained = new Promise(resolve => addon._drainOutput(resolve))
  addon.writeToTerminal('server\x07ok')
  await drained
  await new Promise(resolve => addon._drainOutput(resolve))
  assert.deepEqual(titles, ['my-server'])
  const b = term.buffer.active
  assert.equal(b.getLine(b.baseY + b.cursorY).translateToString(true), 'ok')
})

test('resizing with a pending drain preserves the acknowledgement and following text', async t => {
  const { Terminal } = require('@xterm/xterm')
  const { default: AttachAddon } = await loadUpstreamModule()
  const term = new Terminal()
  const addon = new AttachAddon(term, {})
  t.after(() => { addon.dispose(); term.dispose() })
  const parsed = t.mock.fn()
  addon.writeToTerminal('before')
  addon._drainOutput(parsed)
  addon.writeToTerminal('after')
  term.resize(term.cols + 1, term.rows)
  assert.equal(parsed.mock.callCount(), 1)
  assert.equal(term.buffer.active.getLine(0).translateToString(true), 'beforeafter')
})

describe('serial encoding replies', () => {
  const makeAddon = async () => {
    const { default: AttachAddonCustom } = await loadModule()
    const written = []
    const addon = new AttachAddonCustom({ write: (s, cb) => { written.push(s); cb && cb() } }, {})
    // 单测同步喂数据：关掉 16ms 合批窗口，产品行为不变。
    addon._flushIntervalMs = 0
    addon._sendData = () => {}
    return { addon, written }
  }

  test('serial encoding replies separate in-flight bytes from newly encoded output', async () => {
    const { addon, written } = await makeAddon()
    addon.decoder = new TextDecoder('gbk')
    addon.onMsg({ data: Uint8Array.of(0xbe) })
    addon.onMsg({ data: Uint8Array.of(0xc9) })
    addon.onMsg({ data: JSON.stringify({ action: 'serial-encoding', encode: 'utf-8' }) })
    addon.onMsg({ data: Buffer.from('新') })
    assert.equal(written.join(''), '旧新')
  })
})

describe('output suppression', () => {
  const makeAddon = async () => {
    const { default: AttachAddonCustom } = await loadModule()
    const written = []
    const addon = new AttachAddonCustom({ write: (s, cb) => { written.push(s); cb && cb() } }, {})
    // 单测同步喂数据：关掉 16ms 合批窗口，产品行为不变。
    addon._flushIntervalMs = 0
    addon._sendData = () => {}
    return { addon, written }
  }

  test('a second suppression replaces the first instead of overlapping', async () => {
    const { addon } = await makeAddon()
    const ended = []
    // keepalive-style short window, then the long shell-integration one
    addon.startOutputSuppression(200, () => ended.push('first'))
    addon.startOutputSuppression(1000, () => ended.push('second'))

    // the replaced window is released right away, the new one is still armed
    assert.deepEqual(ended, ['first'])

    await new Promise(resolve => setTimeout(resolve, 400))

    // the stale 200ms timer must NOT have ended the new window early
    assert.deepEqual(ended, ['first'])
    assert.equal(addon.outputSuppressed, true)

    addon.stopOutputSuppression()
    assert.deepEqual(ended, ['first', 'second'])
  })

  test('suppressed bytes are buffered, never discarded', async () => {
    const { addon, written } = await makeAddon()
    addon.startOutputSuppression(1000)
    addon.writeToTerminal('hidden line one\n')
    addon.writeToTerminal('hidden line two\n')
    // 抑制期间不写屏；零丢弃口径落在录制 / 服务端归档 / 窗口结束回放，
    // automation taps 静默（上游口径：抑制内的脚本回显不触发自动化）
    assert.deepEqual(written, [])
    // 两段各 16 字节（UTF-8 ASCII），补全口径：12 字符 + \n = 16。
    assert.equal(addon._suppressedBytes, 32)
    addon.stopOutputSuppression()
    // 窗口结束按序补写进 xterm，一个不少
    assert.deepEqual(written, ['hidden line one\n', 'hidden line two\n'])
    assert.equal(addon._droppedBytes, 0)
  })

  test('dispose releases a pending suppression callback', async () => {
    const { addon } = await makeAddon()
    let released = false
    addon.startOutputSuppression(10000, () => {
      released = true
    })
    addon.dispose()
    assert.equal(released, true)
    assert.equal(addon.suppressTimeout, null)
    assert.equal(addon.outputSuppressed, false)
  })

  // The startup queue marks the injection successful only when the window
  // ended because OSC 633 proved the integration is live - a timeout must
  // stay distinguishable, or a failed injection is never retried.
  test('the end callback is told when OSC 633 confirmed the window', async () => {
    const { addon } = await makeAddon()
    const endings = []
    addon.startOutputSuppression(10000, confirmed => endings.push(confirmed), true)

    const esc = String.fromCharCode(27)
    const bel = String.fromCharCode(7)
    addon.writeToTerminal(`${esc}]633;P;Cwd=/tmp${bel}`)

    assert.deepEqual(endings, [true])
    assert.equal(addon.outputSuppressed, false)
  })

  test('a timeout ends the window without confirming', async () => {
    const { addon } = await makeAddon()
    const endings = []
    addon.startOutputSuppression(50, confirmed => endings.push(confirmed), true)

    await new Promise(resolve => setTimeout(resolve, 150))

    assert.deepEqual(endings, [false])
    assert.equal(addon.outputSuppressed, false)
  })

  // The pty splits output at arbitrary byte boundaries: the prefix, payload
  // and terminator of an OSC 633 frame can each land in a different chunk.
  // Every split point of a complete cwd frame must still confirm.
  test('recognises a cwd frame split at any byte boundary (BEL and ST)', async () => {
    const esc = String.fromCharCode(27)
    const bel = String.fromCharCode(7)
    const frames = [
      `${esc}]633;P;Cwd=/tmp${bel}`,
      `${esc}]633;P;Cwd=/tmp${esc}\\`
    ]
    for (const frame of frames) {
      for (let k = 1; k < frame.length; k++) {
        const { addon, written } = await makeAddon()
        const endings = []
        addon.startOutputSuppression(10000, c => endings.push(c), true)
        addon.writeToTerminal(frame.slice(0, k))
        assert.equal(addon.outputSuppressed, true, `split ${k}: frame not complete yet`)
        addon.writeToTerminal(frame.slice(k))
        assert.deepEqual(endings, [true], `split ${k}: complete frame confirms`)
        assert.ok(written.join('').includes('633;P;Cwd=/tmp'), `split ${k}: frame reaches the screen`)
      }
    }
  })

  test('recognises a frame split three ways, with echo around it', async () => {
    const { addon, written } = await makeAddon()
    const endings = []
    const esc = String.fromCharCode(27)
    const bel = String.fromCharCode(7)
    addon.startOutputSuppression(10000, c => endings.push(c), true)
    addon.writeToTerminal('echo of the typed script ' + esc + ']6')
    addon.writeToTerminal('33;P;Cw')
    addon.writeToTerminal('d=/home/user' + bel + esc + ']633;A' + bel)
    assert.deepEqual(endings, [true])
    assert.ok(written.join('').includes('633;P;Cwd=/home/user'))
    assert.ok(!written.join('').includes('echo of the typed script'), 'the echo stays hidden')
  })

  test('an unterminated prefix is not a confirmation', async () => {
    const { addon } = await makeAddon()
    const endings = []
    const esc = String.fromCharCode(27)
    addon.startOutputSuppression(10000, c => endings.push(c), true)
    addon.writeToTerminal(`${esc}]633;P;Cwd=/tmp`) // no terminator yet
    assert.deepEqual(endings, [])
    assert.equal(addon.outputSuppressed, true)
    // ... and the terminator arriving later completes the carried frame
    addon.writeToTerminal(String.fromCharCode(7))
    assert.deepEqual(endings, [true])
  })

  test('shows a prompt marker immediately and confirms a later split cwd', async () => {
    const { addon, written } = await makeAddon()
    const endings = []
    const esc = String.fromCharCode(27)
    const bel = String.fromCharCode(7)
    addon.startOutputSuppression(10000, c => endings.push(c), true)
    const start = `${esc}]633;A${bel}`
    const cwd = `${esc}]633;P;Cwd=/home${bel}`
    addon.writeToTerminal('hidden echo' + start + cwd.slice(0, 3))
    assert.deepEqual(endings, [])
    assert.equal(written.join(''), '\r\n' + start + cwd.slice(0, 3))
    assert.equal(addon.outputSuppressed, false)
    addon.writeToTerminal(cwd.slice(3))
    assert.deepEqual(endings, [true])
    assert.equal(written.join(''), '\r\n' + start + cwd)
  })

  test('an empty cwd payload does not confirm', async () => {
    const { addon } = await makeAddon()
    const endings = []
    const esc = String.fromCharCode(27)
    const bel = String.fromCharCode(7)
    addon.startOutputSuppression(50, c => endings.push(c), true)
    addon.writeToTerminal(`${esc}]633;P;Cwd=${bel}`)
    assert.deepEqual(endings, [])
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.deepEqual(endings, [false])
  })

  test('an interrupted cwd cannot borrow the terminator of a title sequence', async () => {
    for (const interrupt of ['\x1b]0;', '\x18', '\x1a']) {
      const { addon } = await makeAddon()
      const endings = []
      addon.startOutputSuppression(10000, c => endings.push(c), true)
      addon.writeToTerminal('\x1b]633;P;Cwd=')
      addon.writeToTerminal(interrupt + 'title\x07')
      assert.deepEqual(endings, [])
      addon.writeToTerminal('\x1b]633;P;Cwd=/real\x07')
      assert.deepEqual(endings, [true])
    }
  })

  test('a new window does not inherit the previous partial frame', async () => {
    const { addon } = await makeAddon()
    const endings = []
    const esc = String.fromCharCode(27)
    addon.startOutputSuppression(10000, c => endings.push(c), true)
    addon.writeToTerminal(`${esc}]633;P;Cwd=/old`)
    addon.stopOutputSuppression(true)
    assert.deepEqual(endings, [false])
    addon.startOutputSuppression(10000, c => endings.push(c), true)
    // completing the OLD frame must not confirm the new window
    addon.writeToTerminal(`x${String.fromCharCode(7)}`)
    assert.deepEqual(endings, [false], 'no new end callback fired')
    assert.equal(addon.outputSuppressed, true)
  })

  // A password prompt arriving inside the injection window used to be
  // swallowed, then "recovered" with a stray Enter - submitting an empty
  // password. It must stay visible and end the window unconfirmed.
  test('a password prompt inside the window is kept visible, unconfirmed', async () => {
    const { addon, written } = await makeAddon()
    const endings = []
    const tap = []
    addon.addDataTap(data => tap.push(data))
    addon.startOutputSuppression(10000, c => endings.push(c), true)
    addon.writeToTerminal('some buffered echo\n')
    addon.writeToTerminal('Pass')
    addon.writeToTerminal('word: ')
    assert.deepEqual(tap, ['Password: '], 'only the released prompt reaches triggers')
    assert.deepEqual(endings, [false], 'no confirmation from a password prompt')
    assert.equal(addon.outputSuppressed, false)
    assert.equal(addon._passwordPromptDetected, true)
    const all = written.join('')
    assert.ok(all.includes('Password: '), 'the prompt reaches the screen')
    assert.ok(all.includes('some buffered echo'), 'buffered output is released, not discarded')
  })

  test('onInitialData does not wait on a disposed addon', async () => {
    const { addon } = await makeAddon()
    let called = false
    addon.dispose()
    addon.onInitialData(() => {
      called = true
    })
    assert.equal(called, false)
  })
})

describe('waitForOutputIdle', () => {
  const makeAddon = async () => {
    const { default: AttachAddonCustom } = await loadModule()
    const addon = new AttachAddonCustom({ write: (s, cb) => cb && cb() }, {})
    addon._flushIntervalMs = 0
    addon._sendData = () => {}
    return { addon }
  }

  test('resolves once output stops', async () => {
    const { addon } = await makeAddon()
    addon._lastDataTime = Date.now()
    const quiet = addon.waitForOutputIdle({ idleMs: 100, timeoutMs: 2000 })
    assert.equal(await quiet, true)
  })

  test('times out instead of hanging while output keeps flowing', async () => {
    const { addon } = await makeAddon()
    const pusher = setInterval(() => { addon._lastDataTime = Date.now() }, 20)
    const result = await addon.waitForOutputIdle({ idleMs: 400, timeoutMs: 300 })
    clearInterval(pusher)
    assert.equal(result, false)
  })

  test('resolves immediately once disposed', async () => {
    const { addon } = await makeAddon()
    const pending = addon.waitForOutputIdle({ idleMs: 500, timeoutMs: 5000 })
    addon.dispose()
    assert.equal(await pending, false)
  })
})

// The client half of session keepalive — the same switch the session
// toolbar heartbeat icon and the MCP set_electerm_terminal_keepalive tool
// drive. The server half (writing \n to the PTY) lives in session-server.js.
describe('session keepalive', () => {
  // Minimal terminal. xterm parses writes asynchronously and exposes the
  // parsed buffer through term.buffer.active, which the keepalive guard reads
  // back to see what is actually on the input line.
  const makeTerm = (text = '') => {
    const state = { text, row: 0, type: 'normal' }
    const term = {
      write: (data, cb) => { cb && cb() },
      buffer: {
        get active () {
          return {
            type: state.type,
            baseY: 0,
            cursorY: state.row,
            getLine: (row) => row === state.row
              ? { translateToString: () => state.text }
              : null
          }
        }
      }
    }
    return { term, state }
  }

  const makeKeepaliveAddon = async ({ line = '' } = {}) => {
    const { default: AttachAddonCustom } = await loadModule()
    const sent = []
    const acks = []
    const socket = {
      readyState: 1 /* OPEN */,
      send: (s) => {
        // 新协议的 output-ack 走同一条 ws，单元测试只关心 keepalive 帧，
        // 把 ACK 分流到 acks，避免污染 sent 断言。
        try {
          const m = JSON.parse(s)
          if (m && m.action === flowProtocol.actions.ack) {
            acks.push(m)
            return
          }
        } catch (_) {}
        sent.push(s)
      }
    }
    const { term, state } = makeTerm(line)
    const addon = new AttachAddonCustom(term, socket)
    addon._flushIntervalMs = 0
    addon._sendData = () => {}
    return { addon, sent, acks, state, term }
  }

  const goIdle = (addon) => {
    const idle = Date.now() - addon._keepaliveInterval - 1000
    addon._lastDataTime = idle
    addon._lastInputTime = idle
  }

  test('setKeepalive arms and disarms the interval, idempotently', async () => {
    const { addon } = await makeKeepaliveAddon()
    try {
      assert.equal(addon._keepaliveTimer, null, 'starts disarmed')
      addon.setKeepalive(true)
      assert.ok(addon._keepaliveTimer, 'enabling must arm the timer')
      addon.setKeepalive(true)
      assert.ok(addon._keepaliveTimer, 'still armed after a repeat enable')
      addon.setKeepalive(false)
      assert.equal(addon._keepaliveTimer, null, 'disabling must clear the timer')
      addon.setKeepalive(false)
      assert.equal(addon._keepaliveTimer, null, 'disabling twice is a no-op')
    } finally {
      addon.dispose()
    }
  })

  test('an idle session sends a keepalive frame over the socket', async () => {
    const { addon, sent } = await makeKeepaliveAddon()
    try {
      goIdle(addon)
      addon._checkKeepalive()
      assert.deepEqual(sent, [JSON.stringify({ action: 'keepalive' })])
    } finally {
      addon.dispose()
    }
  })

  test('keepalive waits for a pending clipboard image paste', async () => {
    const { addon, sent, term } = await makeKeepaliveAddon()
    try {
      goIdle(addon)
      term.parent = { invalidateImagePaste: () => {} }
      addon._checkKeepalive()
      assert.deepEqual(sent, [])
      term.parent.invalidateImagePaste = null
      addon._checkKeepalive()
      assert.deepEqual(sent, [JSON.stringify({ action: 'keepalive' })])
    } finally {
      addon.dispose()
    }
  })

  test('a session that just produced output stays quiet', async () => {
    const { addon, sent } = await makeKeepaliveAddon()
    try {
      addon._lastDataTime = Date.now()
      addon._lastInputTime = Date.now()
      addon._checkKeepalive()
      assert.deepEqual(sent, [], 'recent output must suppress the keepalive')
    } finally {
      addon.dispose()
    }
  })

  test('a typed but unsubmitted command is never submitted by the keepalive', async () => {
    const { addon, sent } = await makeKeepaliveAddon()
    try {
      addon.sendToServer('rm -rf ./bu')
      goIdle(addon)
      addon._checkKeepalive()
      assert.deepEqual(sent, [], 'the probe waits for a provably clean line')
      addon.sendToServer('\r')
      goIdle(addon)
      addon._checkKeepalive()
      assert.deepEqual(sent, [JSON.stringify({ action: 'keepalive' })], 'an empty line is safe again')
    } finally {
      addon.dispose()
    }
  })

  test('an erased or cancelled line lets the keepalive run again', async () => {
    const { addon, sent } = await makeKeepaliveAddon()
    try {
      addon.sendToServer('l')
      addon.sendToServer('\x7f')
      goIdle(addon)
      addon._checkKeepalive()
      assert.equal(sent.length, 1, 'backspaced back to an empty line')
      addon.sendToServer('\x1b[A') // history recall: line content unknown
      goIdle(addon)
      addon._checkKeepalive()
      assert.equal(sent.length, 1, 'a recalled command must not be submitted')
      addon.sendToServer('\x03')
      goIdle(addon)
      addon._checkKeepalive()
      assert.equal(sent.length, 2, 'Ctrl+C clears the line')
    } finally {
      addon.dispose()
    }
  })

  test('a cursor key on an empty prompt does not disable the keepalive', async () => {
    const { addon, sent, state } = await makeKeepaliveAddon({ line: '$ ' })
    try {
      addon.writeToTerminal('$ ') // the shell drew its prompt, nothing typed
      addon.sendToServer('\x1b[D') // Left arrow
      addon.sendToServer('\x7f'.repeat(8)) // and clear whatever might be left
      goIdle(addon)
      addon._checkKeepalive()
      assert.equal(sent.length, 1, 'the line is still empty, a newline is safe')
      assert.equal(state.text, '$ ')
    } finally {
      addon.dispose()
    }
  })

  test('a recalled command stays on the line even though no key typed it', async () => {
    const { addon, sent, state } = await makeKeepaliveAddon({ line: '$ ' })
    try {
      addon.writeToTerminal('$ ')
      addon.sendToServer('\x1b[A') // Up: readline recalls a whole command
      state.text = '$ rm -rf ./build'
      addon.writeToTerminal('rm -rf ./build\n')
      goIdle(addon)
      addon._checkKeepalive()
      assert.deepEqual(sent, [], 'a recalled command must not be submitted')
    } finally {
      addon.dispose()
    }
  })

  test('erasing a recalled command lets the keepalive run again', async () => {
    const { addon, sent, state } = await makeKeepaliveAddon({ line: '$ ' })
    try {
      addon.writeToTerminal('$ ')
      addon.sendToServer('\x1b[A')
      state.text = '$ rm -rf ./build'
      addon.writeToTerminal('\r$ rm -rf ./build')
      state.text = '$ ' // Ctrl+U: readline clears the line
      addon.sendToServer('\x15')
      addon.writeToTerminal('\r$ ')
      goIdle(addon)
      addon._checkKeepalive()
      assert.equal(sent.length, 1, 'the screen shows a bare prompt again')
    } finally {
      addon.dispose()
    }
  })

  test('no keepalive while the command wrapped onto another row', async () => {
    const { addon, sent, state } = await makeKeepaliveAddon({ line: '$ ' })
    try {
      addon.writeToTerminal('$ ')
      addon.sendToServer('echo ' + 'x'.repeat(200))
      state.row = 3
      state.text = 'xxxxxxxx'
      goIdle(addon)
      addon._checkKeepalive()
      assert.deepEqual(sent, [])
    } finally {
      addon.dispose()
    }
  })

  test('no keepalive while a full-screen app owns the alternate screen', async () => {
    const { addon, sent, state } = await makeKeepaliveAddon({ line: '' })
    try {
      state.type = 'alternate' // vim / less / top
      goIdle(addon)
      addon._checkKeepalive()
      assert.deepEqual(sent, [], 'a full-screen app owns the escape traffic')
    } finally {
      addon.dispose()
    }
  })

  test('no keepalive while a password prompt is waiting', async () => {
    const { addon, sent } = await makeKeepaliveAddon({ line: 'Password: ' })
    try {
      addon.writeToTerminal('Password: ')
      assert.equal(addon._passwordPromptDetected, true)
      goIdle(addon)
      addon._checkKeepalive()
      assert.deepEqual(sent, [], 'an unreadable line means no probe')
    } finally {
      addon.dispose()
    }
  })

  test('binary input is forwarded instead of throwing', async () => {
    const { addon } = await makeKeepaliveAddon({ line: '$ ' })
    const forwarded = []
    addon._sendData = (data) => forwarded.push(data)
    try {
      const report = new Uint8Array([27, 91, 77, 32, 33, 33])
      assert.doesNotThrow(() => addon.sendToServer(report))
      assert.equal(forwarded.length, 1, 'the report must still reach the socket')
    } finally {
      addon.dispose()
    }
  })

  test('a session that just received input stays quiet', async () => {
    const { addon, sent } = await makeKeepaliveAddon()
    try {
      const idle = Date.now() - addon._keepaliveInterval - 1000
      addon._lastDataTime = idle
      addon._lastInputTime = Date.now()
      addon._checkKeepalive()
      assert.deepEqual(sent, [], 'recent input must suppress the keepalive')
    } finally {
      addon.dispose()
    }
  })

  test('no keepalive frame while the socket is not open', async () => {
    const { addon, sent } = await makeKeepaliveAddon()
    try {
      addon._socket.readyState = 3 /* CLOSED */
      goIdle(addon)
      addon._checkKeepalive()
      assert.deepEqual(sent, [])
    } finally {
      addon.dispose()
    }
  })

  test('dispose stops the keepalive timer', async () => {
    const { addon } = await makeKeepaliveAddon()
    addon.setKeepalive(true)
    assert.ok(addon._keepaliveTimer)
    addon.dispose()
    assert.equal(addon._keepaliveTimer, null)
  })

  // #4628: the keepalive used to have the server write '\n\r\x1b[K' into the
  // PTY - typing on the user's behalf. It now asks for a DSR round trip that
  // stays on the renderer side, so the bytes below never reach the shell.
  describe('keepalive DSR probe (#4628)', () => {
    const makeProbeAddon = async () => {
      const ctx = await makeKeepaliveAddon({ line: '$ ' })
      const writes = []
      const forwarded = []
      const write = ctx.term.write
      ctx.term.write = (data, cb) => {
        writes.push(data)
        return write(data, cb)
      }
      ctx.addon._sendData = (data) => forwarded.push(data)
      return { ...ctx, writes, forwarded }
    }

    const probeMsg = { data: JSON.stringify({ action: 'keepalive-probe', pid: 'p1' }) }

    test('an idle keepalive no longer hides output for 500ms', async () => {
      const { addon, sent } = await makeProbeAddon()
      try {
        addon.writeToTerminal('$ ')
        goIdle(addon)
        addon._checkKeepalive()
        assert.equal(sent.length, 1, 'the frame is still sent')
        assert.equal(addon.outputSuppressed, false,
          'nothing is echoed any more, so nothing needs hiding')
      } finally {
        addon.dispose()
      }
    })

    test('the probe writes the query into the terminal, not into the socket', async () => {
      const { addon, sent, writes, forwarded } = await makeProbeAddon()
      try {
        addon.onMsg(probeMsg)
        assert.deepEqual(writes, ['\x1b[5n'], 'DSR status query on the display stream')
        assert.equal(sent.length, 0, 'a probe is not user input')
        assert.equal(forwarded.length, 0)
      } finally {
        addon.dispose()
      }
    })

    test('the answer is swallowed and leaves no trace in the input tracking', async () => {
      const { addon, writes, forwarded } = await makeProbeAddon()
      try {
        addon.onMsg(probeMsg)
        const beforeInputTime = addon._lastInputTime
        addon.sendToServer('\x1b[0n')
        assert.equal(forwarded.length, 0, 'the reply must not be forwarded to the pty')
        assert.equal(addon._pendingInputUnknown, false,
          'a swallowed escape reply must not latch the unknown-line guard')
        assert.equal(addon._lastInputTime, beforeInputTime, 'it is not user activity')
        assert.equal(addon._dsrReplyExpected, false, 'one answer per query')
        assert.deepEqual(writes, ['\x1b[5n'], 'no second query for the same answer')
        // the window is closed: the same bytes are ordinary input again
        addon.sendToServer('\x1b[0n')
        assert.equal(forwarded.length, 1)
      } finally {
        addon.dispose()
      }
    })

    test('a reply that never arrives does not keep the swallow armed', async () => {
      const { addon, forwarded } = await makeProbeAddon()
      try {
        addon.onMsg(probeMsg)
        assert.equal(addon._dsrReplyExpected, true)
        await new Promise(resolve => setTimeout(resolve, 1100))
        assert.equal(addon._dsrReplyExpected, false, 'the window times out')
        addon.sendToServer('\x1b[0n')
        assert.equal(forwarded.length, 1, 'an app-private reply stays untouched')
      } finally {
        addon.dispose()
      }
    })

    test('two probes in flight write the query once', async () => {
      const { addon, writes } = await makeProbeAddon()
      try {
        addon.onMsg(probeMsg)
        addon.onMsg(probeMsg)
        assert.deepEqual(writes, ['\x1b[5n'], 'no pile-up while one answer is awaited')
      } finally {
        addon.dispose()
      }
    })

    test('dispose releases a pending probe window', async () => {
      const { addon } = await makeProbeAddon()
      addon.onMsg(probeMsg)
      addon.dispose()
      assert.equal(addon._dsrReplyTimer, null)
      assert.equal(addon._dsrReplyExpected, false)
    })

    test('the server side of the keepalive writes nothing to the pty', () => {
      const src = fs.readFileSync(
        path.join(__dirname, '../../../src/app/server/session-server.js'), 'utf8'
      )
      const handler = /if \(parsed\.action === 'keepalive'\) \{[\s\S]*?\n {14}\}/.exec(src)
      assert.ok(handler, 'keepalive handler exists')
      assert.ok(!src.includes("const wake = '\\n\\r\\x1b[K'"), 'the old wake bytes are gone')
      assert.ok(!/term(\.writeRaw|\.write)\(wake\)/.test(handler[0]), 'no pty write')
      assert.ok(handler[0].includes("action: 'keepalive-probe'"), 'the probe is delegated to the renderer')
    })
  })
})

// TUI apps (vim/htop/Ink) repaint incrementally and assume every byte reaches
// the terminal. The old design dropped frames past a 2MB cap and special-cased
// the alternate screen; the new design funnels everything through one lossless
// FIFO keyed on the term.write completion callback. These tests pin that.
describe('lossless output (FIFO)', () => {
  const makeLosslessAddon = async () => {
    const { default: AttachAddonCustom } = await loadModule()
    const { term, written, getCbCount } = makeXtermLikeTerm()
    const acks = []
    const socket = {
      readyState: 1,
      send: (s) => {
        try {
          const m = JSON.parse(s)
          if (m && m.action === flowProtocol.actions.ack) acks.push(m)
        } catch (_) {}
      }
    }
    const addon = new AttachAddonCustom(term, socket)
    addon._flushIntervalMs = 0
    addon._sendData = () => {}
    return { addon, written, acks, getCbCount }
  }

  test('every byte reaches the terminal, nothing dropped', async () => {
    const { addon, written } = await makeLosslessAddon()
    try {
      const payload = 'line of output\n'.repeat(2000) // ~32KB
      addon.writeToTerminal(payload)
      assert.equal(addon._droppedBytes, 0)
      assert.equal(written.join(''), payload, 'exact byte-for-byte delivery')
      assert.equal(addon._ackedBytes, Buffer.byteLength(payload))
      assert.equal(addon._writeInFlight, false, 'FIFO drains, no stall')
    } finally {
      addon.dispose()
    }
  })

  test('the completion callback is what advances the FIFO (I-1)', async () => {
    const { addon } = await makeLosslessAddon()
    try {
      // 模拟「回调被吞」的最坏场景：term.write 不触发 cb（高亮 wrapper 漏传
      // 第二个参数即此情形）。FIFO 必须在首批后冻结 —— 这正是此前整链停摆的根因。
      let blocked = true
      let capturedCb = null
      const realTerm = {
        write: (data, cb) => {
          if (!blocked) {
            cb && cb()
          } else {
            capturedCb = cb // 把在途批次的完成回调抓出来，稍后手动放行
          }
        }
      }
      addon.term = realTerm
      addon.writeToTerminal('first batch\n')
      assert.equal(addon._writeInFlight, true, 'first batch in flight (cb held back)')
      assert.equal(addon._pending.length, 0)
      // 回调未回 → 后续输出只能积压（冻结的真正表现）
      addon.writeToTerminal('second batch\n')
      assert.ok(addon._pending.length > 0, 'subsequent output queued while stalled')
      // 若回调永远不回（高亮 wrapper 的 bug 复现），FIFO 会在此永久冻结。
      // 放行回调：FIFO 应继续推进并补写积压，一个不少；ackedBytes 收敛到全量。
      blocked = false
      assert.ok(capturedCb, 'the in-flight onDone callback was captured')
      capturedCb()
      assert.equal(addon._writeInFlight, false, 'advances past the stalled batch')
      assert.equal(addon._pending.length, 0, 'queued output fully flushed')
      // 12 字节(first batch\n) + 13 字节(second batch\n) 经回调路径全部消费
      assert.equal(addon._ackedBytes, 25, 'both batches consumed via the completion callback')
    } finally {
      addon.dispose()
    }
  })

  test('the batch cap splits huge flushes but delivers everything (I-3b)', async () => {
    const { addon, written } = await makeLosslessAddon()
    try {
      addon._maxFlushBytes = 100 // 强制分多批
      const payload = 'x'.repeat(2000)
      addon.writeToTerminal(payload)
      assert.equal(addon._droppedBytes, 0)
      assert.equal(written.join(''), payload, 'all 2000 bytes delivered across batches')
      assert.equal(addon._ackedBytes, 2000)
      assert.equal(addon._writeInFlight, false, 'no deadlock')
    } finally {
      addon.dispose()
    }
  })

  test('an empty (decoder held-back) frame still ACKs its bytes', async () => {
    const { addon, acks, written } = await makeLosslessAddon()
    try {
      // 模拟 TextDecoder 暂存了半截多字节字符：解码得到空串但字节已计入。
      addon.writeToTerminal(Buffer.from([0xe4])) // 半个 UTF-8 汉字首字节
      // 空串分支：直接 ACK，不写屏（字节在 decoder 内，下一批补齐）
      assert.equal(addon._ackedBytes, 1)
      assert.equal(written.length, 0)
      assert.deepEqual(acks.map(a => a.n), [1])
    } finally {
      addon.dispose()
    }
  })

  test('dispose with queued output does not throw and clears state', async () => {
    const { addon, written } = await makeLosslessAddon()
    addon.writeToTerminal('a'.repeat(50))
    addon.dispose()
    assert.equal(addon._pending.length, 0)
    assert.equal(addon._writeInFlight, false)
    assert.ok(written.join('').length >= 50)
  })

  test('100 consecutive batches all drain with no stall (I-2)', async () => {
    const { addon, written } = await makeLosslessAddon()
    try {
      const n = 100
      let total = 0
      const expected = []
      for (let i = 0; i < n; i++) {
        const s = `batch ${i}\n`
        expected.push(s)
        total += Buffer.byteLength(s)
        addon.writeToTerminal(s)
      }
      assert.equal(addon._droppedBytes, 0)
      assert.equal(addon._pending.length, 0, 'FIFO fully drained')
      assert.equal(addon._writeInFlight, false, 'no stall')
      assert.equal(addon._ackedBytes, total, 'every batch ACKed')
      assert.equal(written.join(''), expected.join(''), 'exact byte-for-byte delivery')
    } finally {
      addon.dispose()
    }
  })

  test('an 8MB flood is delivered in full, never dropped (I-4)', async () => {
    const { addon, written } = await makeLosslessAddon()
    try {
      const payload = 'x'.repeat(8 * 1024 * 1024)
      addon.writeToTerminal(payload)
      assert.equal(addon._droppedBytes, 0, 'no byte lost under a heavy flood')
      assert.equal(written.join(''), payload, 'all 8MB byte-for-byte')
      assert.equal(addon._ackedBytes, 8 * 1024 * 1024)
      assert.equal(addon._writeInFlight, false)
      assert.equal(addon._pending.length, 0)
    } finally {
      addon.dispose()
    }
  })

  test('a remote-printed JSON string with an action is not swallowed (I-6)', async () => {
    const { default: AttachAddonCustom } = await loadModule()
    const { term, written } = makeXtermLikeTerm()
    const socket = {
      readyState: 1,
      send: () => {}
    }
    // 用 '' 构造（不建 trafficTracker/recorder），事后补 infoTabId 以真正走
    // handleSessionControlMessage 分支，验证「远端打印的 JSON 不被误吞」。
    const addon = new AttachAddonCustom(term, socket)
    addon.infoTabId = 'tab-1'
    addon._flushIntervalMs = 0
    addon._sendData = () => {}
    global.window.store = { sessionInfoMap: {} }
    try {
      // 远端把一段合法 JSON 当普通终端输出打印（不是控制消息）：必须落到屏幕。
      addon.onMsg({ data: JSON.stringify({ action: 'foo', value: 1 }) })
      assert.deepEqual(written, [JSON.stringify({ action: 'foo', value: 1 })],
        'arbitrary-action JSON still displayed, not swallowed')
      // 即使是 ssh-handshake-info，但没有 update 字段，也不是控制消息，照样显示
      written.length = 0
      addon.onMsg({ data: JSON.stringify({ action: 'ssh-handshake-info' }) })
      assert.deepEqual(written, [JSON.stringify({ action: 'ssh-handshake-info' })],
        'handshake-info without update is still ordinary output')
    } finally {
      addon.dispose()
      global.window.store = undefined
    }
  })

  test('a term.write that throws is retried, never dropped (I-7)', async () => {
    const { addon } = await makeLosslessAddon()
    try {
      // 复现 xterm 写缓冲抛错（"write data discarded, use flow control..."）的
      // 最坏情形：首批 term.write 抛错，FIFO 必须把整批原样回队退避重试。
      let calls = 0
      const realTerm = {
        write: (data, cb) => {
          calls += 1
          if (calls === 1) {
            throw new Error('simulated xterm write-buffer discard')
          }
          cb && cb()
        }
      }
      addon.term = realTerm
      addon.writeToTerminal('recover me\n')
      assert.equal(addon._droppedBytes, 0, 'nothing dropped on the throw')
      assert.ok(addon._pending.length > 0 || addon._writeInFlight, 'batch held, not lost')
      // 等退避重发（catch 分支 setTimeout(_pump, 100)）
      await new Promise(resolve => setTimeout(resolve, 250))
      assert.equal(addon._droppedBytes, 0)
      assert.equal(addon._writeInFlight, false, 'recovered and drained')
      assert.equal(addon._pending.length, 0)
      assert.equal(addon._ackedBytes, Buffer.byteLength('recover me\n'), 'recovered batch fully ACKed')
      assert.equal(calls, 2, 'retried exactly once then succeeded')
    } finally {
      addon.dispose()
    }
  })
})

// The KeywordHighlighterAddon wraps term.write. The lossless FIFO relies on the
// write-completion callback to advance and ACK; if the wrapper drops the second
// argument the terminal freezes after the first batch. These tests pin that the
// wrapper forwards the callback (and degrades safely when highlighting throws).
describe('highlight addon forwards the write callback', () => {
  const loadHighlight = () => import('../../client/components/terminal/highlight-addon-local.js')

  const makeMockTerm = () => {
    const written = []
    let cbCount = 0
    const term = { displayRaw: false }
    term.write = (data, cb) => {
      written.push(data)
      if (cb) { cbCount += 1; cb() }
    }
    return { term, written, getCbCount: () => cbCount }
  }

  test('the wrapper forwards the completion callback on every branch (I-1)', async () => {
    const { KeywordHighlighterAddon } = await loadHighlight()
    const { term, getCbCount } = makeMockTerm()
    const addon = new KeywordHighlighterAddon([])
    addon.activate(term)
    // 普通文本、含 DCS、displayRaw、二进制 四条路径都应把 cb 透传。
    term.write('hello world', () => {})
    assert.equal(getCbCount(), 1, 'plain text forwards cb')
    term.displayRaw = true
    term.write('\x1b[31mred\x1b[0m', () => {})
    assert.equal(getCbCount(), 2, 'displayRaw branch forwards cb')
    term.displayRaw = false
    term.write('', () => {})
    assert.equal(getCbCount(), 3, 'empty string still invokes cb')
  })

  test('highlightChunk throwing falls back to raw write with cb (I-3a)', async () => {
    const { KeywordHighlighterAddon } = await loadHighlight()
    const { term, written, getCbCount } = makeMockTerm()
    const addon = new KeywordHighlighterAddon([])
    addon.activate(term)
    // 让 highlightChunk 抛错：必须退回原始写且不吞回调，否则 FIFO 冻结。
    const orig = addon.highlightChunk
    addon.highlightChunk = () => { throw new Error('boom') }
    let cbFired = false
    term.write('payload that must survive', () => { cbFired = true })
    assert.equal(cbFired, true, 'callback still fires on the fallback path')
    assert.equal(getCbCount(), 1)
    // 退回路写的是原始数据，未被高亮改写（高亮失败不应丢字节）
    assert.equal(written[0], 'payload that must survive')
    addon.highlightChunk = orig
  })

  test('a wrapper missing the callback still writes (does not freeze)', async () => {
    const { KeywordHighlighterAddon } = await loadHighlight()
    const { term, written } = makeMockTerm()
    const addon = new KeywordHighlighterAddon([])
    addon.activate(term)
    // 复原一个「吞回调」的坏 wrapper，验证 attach addon 的看门狗/重试能兜底：
    // 这里只验证高亮层不抛、数据能写出；FIFO 层冻结由 attach-addon 用例覆盖。
    term.write = (data) => { written.push(data) } // 无 cb
    let threw = false
    try { addon.highlightChunk = () => data => data; term.write('x') } catch (_) { threw = true }
    assert.equal(threw, false)
    assert.ok(written.length >= 1)
  })
})

describe('broadcast fanout (G1)', () => {
  const loadBroadcast = () => import('../../client/common/term-broadcast.js')

  const makeFanout = async () => {
    const { default: AttachAddonCustom } = await loadModule()
    const { registerBroadcastAddon, resetBroadcastAddons } = await loadBroadcast()
    resetBroadcastAddons()
    const localSent = []
    const targetSent = []
    const blocked = []
    const source = new AttachAddonCustom({ write: () => {} }, {})
    source.infoTabId = 'src'
    source._sendData = d => { localSent.push(d) }
    const target = new AttachAddonCustom({ write: () => {} }, {})
    target.infoTabId = 'dst'
    target._sendData = d => { targetSent.push(d) }
    registerBroadcastAddon('src', source)
    registerBroadcastAddon('dst', target)
    global.window.store = {
      broadcast: {
        on: true,
        sourceTabId: 'src',
        targets: [{ tabId: 'dst', title: 'dst', isProduction: false }],
        blocked: null
      },
      setBroadcastBlocked: k => { blocked.push('set:' + k); global.window.store.broadcast.blocked = k },
      clearBroadcastBlocked: () => { blocked.push('clear'); global.window.store.broadcast.blocked = null }
    }
    return { source, target, localSent, targetSent, blocked }
  }

  test('mirrors normal input to every target once', async () => {
    const { source, localSent, targetSent } = await makeFanout()
    source.sendToServer('l')
    source.sendToServer('s')
    source.sendToServer('\r')
    assert.deepEqual(localSent, ['l', 's', '\r'], '主控本地照常发送')
    assert.deepEqual(targetSent, ['l', 's', '\r'], '目标各收到一份，且无二次扇出')
  })

  test('password input is withheld, and Enter clears the gate', async () => {
    const { source, targetSent, blocked } = await makeFanout()
    source._passwordPromptDetected = true
    try {
      source.sendToServer('s')
      source.sendToServer('e')
      assert.deepEqual(targetSent, [], '密码字符不得离开主控')
      assert.ok(blocked.includes('set:password'), '红条进入"已暂停"')
      source.sendToServer('\r')
      assert.deepEqual(targetSent, [], '提交密码的回车同样不镜像')
      assert.equal(global.window.store.broadcast.blocked, null, '回车后闸门必须解除')
      source.sendToServer('x')
      assert.deepEqual(targetSent, ['x'], '密码结束后镜像恢复')
    } finally {
      source.dispose()
    }
  })

  test('terminal replies (OSC/DCS) are never mirrored', async () => {
    const { source, targetSent } = await makeFanout()
    const esc = String.fromCharCode(27)
    source.sendToServer(`${esc}]10;rgb:0000/0000/0000${String.fromCharCode(7)}`)
    source.sendToServer(`${esc}P1$r0m${esc}\\`)
    assert.deepEqual(targetSent, [], 'OSC/DCS 应答是终端内部协商，不得打到目标机')
  })

  test('a rejected local send is not mirrored to broadcast targets', async () => {
    const { source, targetSent } = await makeFanout()
    await source._initBase()
    source._socket = { readyState: 1, send: () => false }
    source.sendToServer('x')
    assert.deepEqual(targetSent, [], 'detached transport must not leak input to other hosts')
    source._socket.readyState = 3
    source.sendToServer('y')
    assert.deepEqual(targetSent, [], 'closed transport must not leak input to other hosts')
    source.dispose()
  })

  test('a mirrored send does not fan out again (depth guard)', async () => {
    const { target, targetSent } = await makeFanout()
    target._broadcastDepth = 1
    target.sendToServer('z')
    assert.deepEqual(targetSent, ['z'], '目标本地只发一次')
    assert.equal(targetSent.length, 1, '没有回环复制')
  })
})

describe('archive replay', () => {
  const makeReplayAddon = async () => {
    const { default: AttachAddonCustom } = await loadModule()
    const written = []
    const term = {
      write: (data, cb) => {
        written.push(data)
        cb && cb()
      }
    }
    const socket = { readyState: 1, send: () => {}, binaryType: 'arraybuffer' }
    const addon = new AttachAddonCustom(term, socket)
    addon._flushIntervalMs = 0
    if (!addon.decoder) {
      addon.decoder = new TextDecoder('utf-8')
    }
    return { addon, written }
  }

  test('replayArchive writes bytes through the FIFO, stripped and counted', async () => {
    const { addon, written } = await makeReplayAddon()
    const esc = String.fromCharCode(27)
    // 含 shell 集成 OSC 133/633 的输出：回放应剥掉它们，只留可读文本
    const payload = 'hello world\r\n' + esc + ']133;C' + esc + '\\' + 'next line'
    const res = await addon.replayArchive(new TextEncoder().encode(payload))
    assert.equal(res.ok, true)
    const joined = written.join('')
    assert.ok(joined.includes('hello world'), '普通文本保留')
    assert.ok(joined.includes('next line'), 'OSC 后的文本保留')
    assert.ok(!joined.includes(']133;'), 'OSC 133 已被剥离')
    // 账本：received 计入回放字节；OSC 被剥后 fed < 原始字节数
    assert.equal(res.fed, joined.length)
    assert.ok(res.fed < payload.length, 'OSC 序列被剥掉，fed 小于原始长度')
    assert.equal(addon._droppedBytes, 0, '回放不产生解码丢失')
  })

  test('replayArchive is rejected while already replaying', async () => {
    const { addon } = await makeReplayAddon()
    addon._replaying = true
    const res = await addon.replayArchive(new TextEncoder().encode('x'))
    assert.equal(res.ok, false)
    assert.equal(res.reason, 'busy')
  })

  test('replayArchive empty input short-circuits', async () => {
    const { addon } = await makeReplayAddon()
    const res = await addon.replayArchive(new Uint8Array(0))
    assert.equal(res.ok, false)
  })
})

// 降级通道契约：包装层连续抛错 >100 次后，_flushWrites 走 (term.__writeRaw ||
// term.__originalWrite || term.write)。必须优先 __writeRaw——高亮 addon 的暂存
// 合并通道；直接 __originalWrite 会跳过 _escCarry 拼接造成乱序。
describe('last-resort direct write channel (>100 failed retries)', () => {
  const loadHighlight = () => import('../../client/components/terminal/highlight-addon-local.js')

  // term.write 连续抛错 failLeft 次，之后成功并记录写出。包装层写失败只调一次
  // originalWrite（高亮失败/写失败都直接上抛），降级通道 __writeRaw 最终也落到
  // 这份原始 write 上，故默认 failLeft=1：包装层抛 1 次、降级写第 2 次成功。
  const makeFailingTerm = (failLeft0 = 1) => {
    const rawWrites = []
    let failLeft = failLeft0
    const term = { displayRaw: false }
    term.write = (data, cb) => {
      if (failLeft > 0) {
        failLeft--
        throw new Error('write boom')
      }
      rawWrites.push(data)
      if (cb) { cb() }
    }
    return { term, rawWrites }
  }

  const makeAttach = async (term) => {
    const { default: AttachAddonCustom } = await loadModule()
    const addon = new AttachAddonCustom(term, {})
    addon._flushIntervalMs = 0
    addon._sendData = () => {}
    return addon
  }

  test('after 100 failures the degraded write goes through __writeRaw with carry merged', async () => {
    const { KeywordHighlighterAddon } = await loadHighlight()
    const { term, rawWrites } = makeFailingTerm()
    const hl = new KeywordHighlighterAddon([])
    hl.activate(term) // 包装 term.write 并提供 __writeRaw / __originalWrite
    const addon = await makeAttach(term)
    try {
      // 半截 SGR 已被高亮 addon 暂存（模拟上一批被 write 批次切开）；
      // 重试计数预置踩线：本次抛错即 101 > 100，同步进入降级分支。
      hl._escCarry = '\u001b[3'
      addon._retryCount = 100
      addon.writeToTerminal('2mok')
      assert.deepEqual(rawWrites, ['\u001b[32mok'], '降级写恰好一次, 数据带合并后的暂存')
      assert.equal(hl._escCarry, '', '暂存已被合并冲掉')
      assert.equal(addon._retryCount, 0, '降级后重试计数复位')
      // FIFO 不冻结：onDone 透传，账本收敛
      assert.equal(addon._ackedBytes, 4, '"2mok" 4 字节全部 ACK')
      assert.equal(addon._droppedBytes, 0)
    } finally {
      addon.dispose()
      hl.dispose()
    }
  })

  test('falls back to __originalWrite when __writeRaw is missing', async () => {
    const { term, rawWrites } = makeFailingTerm()
    const { KeywordHighlighterAddon } = await loadHighlight()
    const hl = new KeywordHighlighterAddon([])
    hl.activate(term)
    delete term.__writeRaw // 模拟旧版高亮 addon 无合并通道
    const addon = await makeAttach(term)
    try {
      addon._retryCount = 100
      addon.writeToTerminal('recover')
      assert.deepEqual(rawWrites, ['recover'], '降级走 __originalWrite, 数据原样')
      assert.equal(addon._ackedBytes, 7)
    } finally {
      addon.dispose()
      hl.dispose()
    }
  })
})
