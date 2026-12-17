const { describe, test } = require('node:test')
const { setImmediate: nextTurn } = require('node:timers/promises')
const assert = require('node:assert/strict')
const expectedPowerShellCd = require('./powershell-cd-expected')

global.window = global.window || {}
global.window.store = {}
global.window.initFolder = ''

const loadModule = () => import('../../client/components/terminal/startup-queue.js')

const tick = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms))

const makeAddon = ({ holdInitialData = false, autoEndSuppression = true } = {}) => {
  const sent = []
  const addon = {
    sent,
    disposed: false,
    outputSuppressed: false,
    pendingInitialData: null,
    _sendData: (d) => sent.push(d),
    setInjectionEcho: () => {},
    onInitialData: (cb) => {
      if (holdInitialData) {
        addon.pendingInitialData = cb
        return
      }
      cb()
    },
    startOutputSuppression: (timeout, onEnd) => {
      addon.outputSuppressed = true
      addon.endSuppression = () => {
        addon.outputSuppressed = false
        if (onEnd) {
          // autoEndSuppression simulates the shell confirming via OSC 633
          onEnd(true)
        }
      }
      if (autoEndSuppression) {
        setTimeout(() => addon.endSuppression(), 0)
      }
    },
    stopOutputSuppression: () => {
      addon.outputSuppressed = false
    },
    waitForOutputIdle: () => Promise.resolve(true)
  }
  return addon
}

const makeHost = (addon, { runScripts = [], config = {}, sftpPathFollowSsh = false, isSsh = false } = {}) => {
  return {
    attachAddon: addon,
    cmdAddon: null,
    onClose: false,
    pid: 'pid-1',
    props: {
      tab: { runScripts },
      config: { execMac: '/bin/zsh', execLinux: '/bin/bash', ...config },
      sftpPathFollowSsh
    },
    isSsh: () => isSsh,
    isLocal: () => !isSsh
  }
}

const makeQueue = async (options) => {
  const { StartupQueue } = await loadModule()
  const addon = makeAddon(options)
  const host = makeHost(addon, options)
  const queue = new StartupQueue(host)
  // These tests are about what gets typed and in which order; the "wait until
  // the shell has drawn a prompt" gate has its own spec
  // (startup-queue-injection.spec.js), with a clock to test against.
  queue.waitForFirstPrompt = () => Promise.resolve(true)
  return { queue, addon, host }
}

// 默认注入（命令历史为基础功能）后, 队列首条是 bash 集成命令
const getIntegrationCmd = async () => {
  const { getShellIntegrationCommand } = await import('../../client/components/terminal/shell.js')
  return getShellIntegrationCommand('bash')
}

describe('startup queue', () => {
  test('an invalid Expect stops its command group and later steps with a numbered warning', async () => {
    const { queue, addon } = await makeQueue({
      isSsh: true,
      runScripts: [
        { script: 'first' },
        { script: 'login' },
        { type: 'expect', prompt: 'One', response: 'a' },
        { type: 'expect', prompt: 'private', response: '' },
        { script: 'last' }
      ]
    })
    const warnings = []
    queue.warn = text => warnings.push(text)
    queue.runInitScript()
    await tick()
    assert.deepEqual(addon.sent, ['first\r'])
    assert.deepEqual(warnings, ['Invalid response in Expect step 4. Startup stopped.'])
    assert.equal(queue.queue.length, 0)
    queue.dispose()
  })

  test('an invalid first prompt stops startup before any later command', async () => {
    const { queue, addon } = await makeQueue({
      isSsh: true,
      runScripts: [
        { type: 'expect', prompt: '  ', response: 'private' },
        { script: 'last' }
      ]
    })
    const warnings = []
    queue.warn = text => warnings.push(text)
    queue.runInitScript()
    await tick()
    assert.deepEqual(addon.sent, [])
    assert.deepEqual(warnings, ['Invalid prompt in Expect step 1. Startup stopped.'])
    queue.dispose()
  })

  test('a prompt timeout warns once and stops subsequent commands', async () => {
    const { queue, addon } = await makeQueue({
      isSsh: true,
      runScripts: [
        { script: 'login' },
        { type: 'expect', prompt: 'private', response: 'private' },
        { script: 'last' }
      ]
    })
    const warnings = []
    queue.warn = text => warnings.push(text)
    queue.expectTimeoutMs = 1
    queue.runInitScript()
    await tick()
    assert.deepEqual(addon.sent, ['login\r'])
    assert.deepEqual(warnings, ['Startup Expect timed out at step 2. Remaining startup steps were stopped.'])
    queue.dispose()
  })

  test('restores a saved directory in local pwsh on a non-Windows host', async () => {
    const { queue, addon, host } = await makeQueue({
      config: { restoreTerminalSessionOnReload: true }
    })
    const cwd = '/tmp/O’Brien [資料]'
    host.localShell = '/usr/bin/pwsh'
    host.props.tab._reloadState = { cwd }
    queue.runInitScript()
    await tick()
    assert.equal(addon.sent.at(-1), expectedPowerShellCd(cwd) + '\r')
    queue.dispose()
  })

  test('runs every script once, in order', async () => {
    const { queue, addon } = await makeQueue({
      runScripts: [
        { script: 'one', delay: 0 },
        { script: 'two', delay: 0 },
        { script: 'three', delay: 0 }
      ]
    })

    queue.runInitScript()
    await tick()

    assert.deepEqual(addon.sent, [await getIntegrationCmd(), 'one\r', 'two\r', 'three\r'])
  })

  test('each command waits for its own delay, including the last one', async t => {
    const { queue, addon } = await makeQueue({
      runScripts: [{ script: 'one', delay: 100 }, { script: 'two', delay: 250 }]
    })
    t.after(() => queue.dispose())
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const settle = async () => {
      // 注入走动态 import + 多层微任务，反复 drain 让队列走到停稳
      for (let i = 0; i < 10; i++) {
        await nextTurn()
      }
    }
    const advance = async ms => {
      t.mock.timers.tick(ms)
      await settle()
    }
    // 本地 fork 默认注入 shell integration（命令历史为基础功能）。
    // mock 时钟下注入确认走一个 setTimeout(0)：settle 后 intro 已发出且确认
    // 定时器待触发，tick(0) 让确认落地并把首个脚本的 delay 定在 t=0。
    const intro = await getIntegrationCmd()
    queue.runInitScript()
    await settle()
    await advance(0)
    assert.deepEqual(addon.sent, [intro])
    await advance(99)
    assert.deepEqual(addon.sent, [intro])
    await advance(1)
    assert.deepEqual(addon.sent, [intro, 'one\r'])
    await advance(249)
    assert.deepEqual(addon.sent, [intro, 'one\r'])
    await advance(1)
    assert.deepEqual(addon.sent, [intro, 'one\r', 'two\r'])
  })

  test('the command delay runs before sending, without delaying a matching Expect reply', async t => {
    const { queue, addon } = await makeQueue({
      isSsh: true,
      runScripts: [
        { script: 'start', delay: 500 },
        { type: 'expect', prompt: 'Continue?', response: 'yes' }
      ]
    })
    t.after(() => queue.dispose())
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
    addon.matchesExpectPrompt = () => true
    // 桩 detectRemoteShell 默认报 'sh'，且未开 sftp 跟随/会话恢复：sh 不注入
    // （#4610 口径，本地与上游一致），所以这条时间线里没有注入命令。
    const settle = async () => {
      for (let i = 0; i < 10; i++) await nextTurn()
    }
    queue.runInitScript()
    await settle()
    assert.deepEqual(addon.sent, [])
    assert.equal(queue.expect, null)
    t.mock.timers.tick(500)
    await settle()
    assert.deepEqual(addon.sent, ['start\r'])
    queue.onExpectOutput(addon, 9)
    await settle()
    assert.deepEqual(addon.sent, ['start\r', 'yes\r'])
  })

  test('a password prompt during a single command delay pauses the send until the shell returns', async t => {
    const { queue, addon } = await makeQueue({ runScripts: [{ script: 'one', delay: 500 }] })
    t.after(() => queue.dispose())
    t.mock.timers.enable({ apis: ['setTimeout'] })
    // 本地 fork：注入命令先发出；tick(0) 落地注入确认，one 的 delay 定在 t=0。
    // 密码提示在 delay 等待期间出现，暂停的是脚本本身，不是注入。
    const intro = await getIntegrationCmd()
    const settle = async () => {
      for (let i = 0; i < 10; i++) await nextTurn()
    }
    queue.runInitScript()
    await settle()
    t.mock.timers.tick(0)
    await settle()
    addon._passwordPromptDetected = true
    t.mock.timers.tick(500)
    await settle()
    assert.deepEqual(addon.sent, [intro])
    addon._passwordPromptDetected = false
    queue.onShellPrompt()
    await settle()
    assert.deepEqual(addon.sent, [intro, 'one\r'])
  })

  test('reconnecting cancels the delay and drops the old command', async t => {
    const { queue, addon, host } = await makeQueue({ runScripts: [{ script: 'old', delay: 500 }] })
    t.after(() => queue.dispose())
    t.mock.timers.enable({ apis: ['setTimeout'] })
    // 本地 fork：每次 runInitScript 都按"新连接"重发注入命令。第二次
    // runInitScript 取消 old 的 delay 定时器并重开注入确认。
    const intro = await getIntegrationCmd()
    const settle = async () => {
      for (let i = 0; i < 10; i++) await nextTurn()
    }
    queue.runInitScript()
    await settle()
    host.props.tab.runScripts = [{ script: 'new' }]
    queue.runInitScript()
    await settle()
    t.mock.timers.tick(0)
    await settle()
    assert.deepEqual(addon.sent, [intro, 'new\r'])
    t.mock.timers.tick(500)
    await settle()
    assert.deepEqual(addon.sent, [intro, 'new\r'])
  })

  test('a new generation replaces the pending one instead of mixing', async () => {
    const { queue, addon, host } = await makeQueue()
    // Hold every settle until `hold` is cleared, so the loop stays parked
    // inside the shell-integration item while the queue is rebuilt underneath.
    let hold = true
    const pending = []
    addon.waitForOutputIdle = () => hold
      ? new Promise(resolve => pending.push(resolve))
      : Promise.resolve(true)
    const unhold = () => {
      hold = false
      pending.splice(0).forEach(resolve => resolve(true))
    }

    host.props.tab.runScripts = [{ script: 'old-1', delay: 0 }, { script: 'old-2', delay: 0 }]
    queue.runInitScript()
    await tick(5)
    // the integration item settles before any script is typed
    assert.deepEqual(addon.sent, [await getIntegrationCmd()])

    // reconnect / rebuild: the stale items must never be typed
    host.props.tab.runScripts = [{ script: 'new-1', delay: 0 }, { script: 'new-2', delay: 0 }]
    queue.runInitScript()

    unhold()
    await tick(30)

    // A new connection is a fresh pty (startup-queue.js resets shellInjected),
    // so the new generation injects shell integration again, then runs the new
    // scripts; the stale generation parked before old-1 was dropped entirely.
    assert.deepEqual(addon.sent, [
      await getIntegrationCmd(),
      await getIntegrationCmd(),
      'new-1\r',
      'new-2\r'
    ])
  })

  test('shell integration is injected before the scripts and only once', async () => {
    const { queue, addon } = await makeQueue({
      sftpPathFollowSsh: true,
      runScripts: [{ script: 'ls', delay: 0 }]
    })

    queue.runInitScript()
    await tick()

    assert.equal(addon.sent.length, 2)
    assert.match(addon.sent[0], /ELECTERM_SHELL_INTEGRATION/)
    assert.equal(addon.sent[1], 'ls\r')
    assert.equal(queue.shellInjected, true)

    // a second request is a no-op
    addon.sent.length = 0
    queue.enqueueShellIntegration(true)
    await tick()
    assert.deepEqual(addon.sent, ['\r'])
  })

  test('scripts still run when the injection never gets initial data', async () => {
    const { queue, addon } = await makeQueue({
      sftpPathFollowSsh: true,
      holdInitialData: true,
      runScripts: [{ script: 'ls', delay: 0 }]
    })

    queue.runInitScript()
    await tick()

    // nothing typed yet: the injection is waiting for the first output
    assert.deepEqual(addon.sent, [])

    // simulate the connection dying
    addon.disposed = true
    addon.pendingInitialData && addon.pendingInitialData()
    await tick()

    assert.deepEqual(addon.sent, ['ls\r'])
  })

  test('never injects into telnet or serial, even with every setting on', async () => {
    // Issue #4610: those are byte pipes to whatever is on the other end (a
    // Huawei VRP switch, a console server, a UART). Nothing can be probed
    // there, so injecting only types a Bourne script into a CLI that cannot
    // run it - the echo pollutes the scrollback and freezes the screen.
    for (const kind of ['telnet', 'serial']) {
      const { StartupQueue } = await loadModule()
      const addon = makeAddon({})
      const host = makeHost(addon, {
        sftpPathFollowSsh: true,
        config: {
          showCmdSuggestions: true,
          restoreTerminalSessionOnReload: true
        },
        runScripts: [{ script: 'ls', delay: 0 }]
      })
      host.isSsh = () => false
      host.isLocal = () => false
      host.isTelnet = () => kind === 'telnet'
      host.isSerial = () => kind === 'serial'
      host.isShellTerminal = () => true

      const queue = new StartupQueue(host)
      assert.equal(queue.canInjectShellIntegration(), false, kind)
      queue.runInitScript()
      await tick()

      assert.deepEqual(addon.sent, ['ls\r'], kind)
    }
  })

  test('does not guess a shell when the probe answers nothing shell-like', async () => {
    const { StartupQueue } = await loadModule()
    const addon = makeAddon({})
    const host = makeHost(addon, {
      isSsh: true,
      sftpPathFollowSsh: true,
      runScripts: [{ script: 'ls', delay: 0 }]
    })
    // What detectRemoteShell returns for a device that rejects the probe.
    const queue = new StartupQueue(host, {
      detectRemoteShell: () => Promise.resolve('')
    })

    queue.runInitScript()
    await tick()

    assert.deepEqual(addon.sent, ['ls\r'])
    assert.equal(queue.shellInjected, false)
  })

  test('dispose stops a pending queue', async () => {
    const { queue, addon } = await makeQueue({
      runScripts: [{ script: 'one', delay: 0 }, { script: 'two', delay: 0 }]
    })
    let release = null
    // hold only the second idle wait (after 'one' is typed, before 'two'), so
    // the dispose guard is exercised between 'one' and 'two'
    let idleCalls = 0
    addon.waitForOutputIdle = () => {
      idleCalls++
      if (idleCalls === 2) {
        return new Promise(resolve => {
          release = resolve
        })
      }
      return Promise.resolve(true)
    }
    queue.runInitScript()

    await tick(5)
    assert.deepEqual(addon.sent, [await getIntegrationCmd(), 'one\r'])

    queue.dispose()
    release(true)
    await tick(30)

    // 'two' must never be typed after dispose
    assert.deepEqual(addon.sent, [await getIntegrationCmd(), 'one\r'])
    assert.equal(queue.running, false)
  })
})
