#!/usr/bin/env node
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const {
  Cdp, getJson, findPageTarget, sleep, waitFor, makeChecker
} = require('./db-ui-helpers')

const ROOT = path.join(__dirname, '..')
const DISPLAY = process.env.QD_DISPLAY || ':159'
const PORT = process.env.QD_PORT || '9390'
const IPORT = process.env.QD_IPORT || '9391'
const SHOT_DIR = path.join(__dirname, '2026-11-24-history-highlight-shots')
const DECO = process.env.QA_DECO === '1'
const INTEGRATION = process.env.QA_INTEGRATION === '1'
const RENDERER = process.env.QA_RENDERER || 'dom'
const HISTORY_COUNT = Number(process.env.QA_HISTORY_COUNT || 3)
const { check, results } = makeChecker()
const RUN = fs.mkdtempSync(path.join(os.tmpdir(), 'electerm-history-highlight-'))

let xvfb
let app
let page

const esc = value => JSON.stringify(value).replace(/\u001b/g, '\\x1b') // eslint-disable-line no-control-regex

async function stopChild (child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise(resolve => child.once('exit', resolve))
  try {
    process.kill(-child.pid, 'SIGTERM')
  } catch (err) {
    if (err.code === 'ESRCH') return
    throw err
  }
  if (await Promise.race([exited.then(() => false), sleep(5000).then(() => true)])) {
    try { process.kill(-child.pid, 'SIGKILL') } catch (err) {}
  }
}

async function cleanup () {
  if (page) page.ws.close()
  for (const child of [app, xvfb]) {
    try { await stopChild(child) } catch (err) {}
  }
  fs.rmSync(RUN, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
}

async function connect (port, pageTarget) {
  for (let i = 0; i < 90; i++) {
    const targets = await getJson('http://127.0.0.1:' + port + '/json/list').catch(() => null)
    const target = pageTarget
      ? findPageTarget(targets || [])
      : (targets || []).find(t => t.webSocketDebuggerUrl)
    if (target) {
      const cdp = new Cdp(target.webSocketDebuggerUrl)
      await cdp.ready
      await cdp.call('Runtime.enable', {})
      if (pageTarget) {
        await cdp.call('Page.enable', {})
        await cdp.call('Page.bringToFront', {})
      }
      return cdp
    }
    await sleep(500)
  }
  throw new Error('CDP target timeout on port ' + port)
}

const INSTALL_TRACE = `(() => {
  const inst = window.refs.get('term-' + window.__hh.id)
  const addon = inst && inst.highlightAddon
  if (!addon || addon.__historyTrace) return !!addon
  addon.__historyTrace = true
  window.__hh.raw = []
  window.__hh.transformed = []
  window.__hh.addon = addon
  inst.attachAddon.addDataTap(data => {
    if (typeof data === 'string') window.__hh.raw.push(data)
  })
  const original = addon.highlightChunk
  addon.highlightChunk = function (data) {
    const before = { fg: this._fgParams, unknown: this._fgUnknown }
    const out = original.call(this, data)
    window.__hh.transformed.push({
      input: data,
      output: out,
      before,
      after: { fg: this._fgParams, unknown: this._fgUnknown },
      stats: { ...this._stats }
    })
    return out
  }
  return true
})()`

const SNAPSHOT = `(() => {
  const inst = window.refs.get('term-' + window.__hh.id)
  const addon = inst.highlightAddon
  const term = inst.term
  const buffer = term.buffer.active
  const resolveFg = cell => {
    if (!cell || cell.isFgDefault()) return { css: term.options.theme.foreground, mode: 'default' }
    const color = cell.getFgColor()
    const mode = cell.getFgColorMode()
    if (mode === 0x3000000) {
      return { css: '#' + color.toString(16).padStart(6, '0'), mode: 'rgb' }
    }
    if (mode === 0x2000000) return { css: '256:' + color, mode: 'p256' }
    return { css: 'p16:' + color, mode: 'p16' }
  }
  const lines = []
  for (let y = Math.max(0, buffer.length - 35); y < buffer.length; y++) {
    const line = buffer.getLine(y)
    if (!line) continue
    const text = line.translateToString(true)
    if (!text) continue
    const runs = []
    let run = null
    for (let x = 0; x < line.length; x++) {
      const cell = line.getCell(x)
      const char = cell && cell.getChars()
      if (!char) continue
      const fg = resolveFg(cell)
      if (run && run.css === fg.css && run.mode === fg.mode) {
        run.text += char
      } else {
        run = { text: char, ...fg }
        runs.push(run)
      }
    }
    lines.push({ text: text.trimEnd(), runs })
  }
  return {
    nonempty: Array.from({ length: buffer.length }, (_, y) => {
      const line = buffer.getLine(y)
      const text = line ? line.translateToString(true) : ''
      return text ? { y, text } : null
    }).filter(Boolean).slice(-30),
    track: addon && addon._decoration ? 'decoration' : 'stream',
    activeRules: addon && addon.compiledPatterns ? addon.compiledPatterns.length : -1,
    state: addon ? { fg: addon._fgParams, unknown: addon._fgUnknown, stats: { ...addon._stats } } : null,
    raw: window.__hh.raw.slice(),
    transformed: window.__hh.transformed.slice(),
    lines,
    theme: {
      foreground: term.options.theme.foreground,
      blue: term.options.theme.blue,
      brightBlack: term.options.theme.brightBlack
    }
  }
})()`

const sgrSequences = data => {
  const out = []
  // eslint-disable-next-line no-control-regex
  const re = /\x1b\[([0-9;:]*)m/g
  let match
  while ((match = re.exec(data))) out.push(match[1] || '0')
  return out
}

const colorRuns = data => {
  // eslint-disable-next-line no-control-regex
  const re = /\x1b\[([0-9;]*)m/g
  const runs = []
  let pos = 0
  let fg = 'default'
  let match
  while ((match = re.exec(data))) {
    if (match.index > pos && /[^\s]/.test(data.slice(pos, match.index))) {
      runs.push({ fg, text: data.slice(pos, match.index) })
    }
    const params = (match[1] || '0').split(';').map(Number)
    if (params[0] === 38 && params[1] === 2) fg = 'rgb:' + params.slice(2, 5).join(',')
    else if (params[0] === 38 && params[1] === 5) fg = '256:' + params[2]
    else if (params[0] === 39 || params[0] === 0) fg = 'default'
    else if (params[0] >= 30 && params[0] <= 37) fg = 'sgr:' + params[0]
    pos = match.index + match[0].length
  }
  if (pos < data.length && /[^\s]/.test(data.slice(pos))) runs.push({ fg, text: data.slice(pos) })
  return runs
}

async function main () {
  const { keywordPresets } = await import('../src/client/common/keyword-presets.js')
  const rules = keywordPresets.flatMap(preset => preset.keywords.map(rule => ({
    ...rule,
    source: 'preset',
    group: preset.name,
    off: false
  })))
  const targets = await getJson('http://127.0.0.1:' + PORT + '/json/list').catch(() => null)
  const mainTargets = await getJson('http://127.0.0.1:' + IPORT + '/json/list').catch(() => null)
  if (targets || mainTargets) throw new Error('CDP port already in use')

  const home = path.join(RUN, 'home')
  const tmp = path.join(RUN, 'tmp')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(tmp, { recursive: true })
  fs.writeFileSync(path.join(home, '.bashrc'), [
    "export PS1='\\[\\033[01;32m\\]\\u@\\h\\[\\033[00m\\]:\\[\\033[01;34m\\]\\w\\[\\033[00m\\]\\$ '",
    'unset PROMPT_COMMAND',
    'export HISTFILE=/dev/null',
    'export HISTCONTROL=',
    ''
  ].join('\n'))
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NODE_OPTIONS
  Object.assign(env, {
    DISPLAY,
    HOME: home,
    TMPDIR: tmp,
    XDG_CONFIG_HOME: path.join(RUN, 'config'),
    DATA_PATH: path.join(RUN, 'data'),
    DISABLE_GPU: '1'
  })
  xvfb = spawn('Xvfb', [DISPLAY, '-screen', '0', '1600x1000x24'], {
    env, stdio: 'ignore', detached: true
  })
  await sleep(800)
  if (xvfb.exitCode !== null) throw new Error('Xvfb failed to start')
  const appPath = process.env.QA_APP || path.join(ROOT, 'node_modules/electron/dist/electron')
  const appArgs = process.env.QA_APP
    ? []
    : ['work/app/app.js']
  app = spawn(appPath, [
    ...appArgs,
    '--inspect=127.0.0.1:' + IPORT,
    '--remote-debugging-port=' + PORT,
    '--no-sandbox', '--disable-gpu', '--window-size=1600,1000'
  ], { cwd: ROOT, env, stdio: 'ignore', detached: true })
  page = await connect(PORT, true)
  const booted = await waitFor(page,
    '!!(window.store && window.store.configLoaded && window.pre && window.translate)',
    'app boot', 40000)
  check('隔离环境启动', booted)
  if (!booted) throw new Error('renderer boot timeout')

  await page.eval(`(() => {
    window.store.setConfig({
      keywords: ${JSON.stringify(rules)},
      terminalDecorationHighlight: ${DECO},
      rendererType: ${JSON.stringify(RENDERER)},
      execLinux: '/bin/bash',
      initDefaultTabOnStart: false,
      checkUpdateOnStart: false
    })
    window.store.addTab({ type: 'local', title: 'history-highlight-probe', batch: 0 })
    const id = window.store.tabs[window.store.tabs.length - 1].id
    window.__hh = { id }
    window.store.changeActiveTabId(id)
    return id
  })()`)
  const patched = await waitFor(page, `(() => {
    const inst = window.refs.get('term-' + window.__hh.id)
    const queue = inst && inst.startupQueue
    if (!queue || queue.__historyProbe) return !!queue
    queue.__historyProbe = true
    queue.canInjectShellIntegration = () => false
    return true
  })()`, 'startup queue probe hook', 10000)
  check('禁用探针实例的 shell 注入', patched)
  if (!patched) throw new Error('startup queue hook timeout')
  const ready = await waitFor(page, `(() => {
    const inst = window.refs.get('term-' + window.__hh.id)
    return !!(inst && inst.highlightAddon && inst.attachAddon &&
      inst.attachAddon._socket && inst.attachAddon._socket.readyState === 1)
  })()`, 'terminal ready', 30000)
  check('本地终端就绪', ready)
  if (!ready) throw new Error('terminal not ready')
  await page.eval(INSTALL_TRACE)
  const settled = await page.eval(`(() => {
    const queue = window.refs.get('term-' + window.__hh.id).startupQueue
    return queue.running === false && queue.queue.length === 0
  })()`)
  check('shell 初始化探针隔离就绪', settled)
  if (!settled) throw new Error('shell initialization timeout')
  if (INTEGRATION) {
    const { getShellIntegrationCommand } = await import('../src/client/components/terminal/shell.js')
    const command = getShellIntegrationCommand('bash', { nonce: 'history-probe' })
    await page.eval(`window.refs.get('term-' + window.__hh.id).attachAddon.sendToServer(${esc(command + '\n')})`)
    await sleep(1000)
  }

  const setupCommands = [
    'unset PROMPT_COMMAND',
    'history -c',
    ...Array.from({ length: HISTORY_COUNT }, (_, i) => {
      const commands = [
        "history -s 'systemctl status huawei-speaker-mute.service --no-pager'",
        "history -s 'echo 499 10.0.0.1 /tmp/history.log'",
        "history -s 'journalctl -u huawei-speaker-mute.service'"
      ]
      return commands[i % commands.length]
    })
  ]
  for (const command of setupCommands) {
    await page.eval(`window.refs.get('term-' + window.__hh.id).attachAddon.sendToServer(${esc(command + '\n')})`)
    await sleep(300)
  }
  await page.eval(`(() => {
    window.__hh.raw.length = 0
    window.__hh.transformed.length = 0
    window.refs.get('term-' + window.__hh.id).attachAddon.sendToServer('history\\n')
    return 'sent'
  })()`)
  await sleep(1800)
  const on = await page.eval(SNAPSHOT)
  check('全部内置规则生效', on.activeRules === rules.length, {
    expected: rules.length,
    actual: on.activeRules
  })
  const onHistory = on.lines.filter(line => /systemctl status|journalctl|echo 499/.test(line.text))
  check('history 输出已采集', onHistory.length >= 3, { lines: onHistory.length })
  check('标准提示符复位后前景状态为默认', on.state.fg === null && on.state.unknown === false, on.state)
  const plainRuns = onHistory.flatMap(line => line.runs).filter(run =>
    run.text.includes('systemctl status ') || run.text.includes('journalctl ') || run.text.includes('echo ')
  )
  check('history 未命中文本保持默认前景', plainRuns.length >= 3 && plainRuns.every(run => run.mode === 'default'), plainRuns)
  fs.mkdirSync(SHOT_DIR, { recursive: true })
  const shot = await page.call('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(path.join(SHOT_DIR, 'history-highlight-on.png'), Buffer.from(shot.result.data, 'base64'))

  console.log('THEME ' + JSON.stringify(on.theme))
  console.log('NONEMPTY_ON ' + JSON.stringify(on.nonempty))
  console.log('STATE_ON ' + JSON.stringify(on.state))
  console.log('RAW_CHUNKS ' + JSON.stringify(on.raw.map((data, index) => ({
    index,
    length: data.length,
    sgr: sgrSequences(data),
    preview: data.slice(0, 240)
  }))))
  console.log('TRANSFORMED ' + JSON.stringify(on.transformed.map((entry, index) => ({
    index,
    equal: entry.input === entry.output,
    inputLength: entry.input.length,
    outputLength: entry.output.length,
    inputSgr: sgrSequences(entry.input),
    outputSgr: sgrSequences(entry.output),
    before: entry.before,
    after: entry.after,
    inputPreview: entry.input.slice(0, 180),
    outputPreview: entry.output.slice(0, 180),
    runs: colorRuns(entry.output).filter(run => run.text.length > 3).slice(0, 30)
  }))))
  console.log('LINES_ON ' + JSON.stringify(onHistory))

  await page.eval('window.store.setConfig({ keywords: [] })')
  await waitFor(page, `(() => {
    const addon = window.refs.get('term-' + window.__hh.id).highlightAddon
    return addon && addon.compiledPatterns.length === 0
  })()`, 'highlight off', 10000)
  await page.eval(`(() => {
    const inst = window.refs.get('term-' + window.__hh.id)
    inst.term.clear()
    window.__hh.raw.length = 0
    window.__hh.transformed.length = 0
    inst.attachAddon.sendToServer('history\\n')
    return 'sent'
  })()`)
  await sleep(1200)
  const off = await page.eval(SNAPSHOT)
  const offHistory = off.lines.filter(line => /systemctl status|journalctl|echo 499/.test(line.text))
  console.log('STATE_OFF ' + JSON.stringify(off.state))
  console.log('NONEMPTY_OFF ' + JSON.stringify(off.nonempty))
  console.log('RAW_OFF ' + JSON.stringify(off.raw))
  console.log('LINES_OFF ' + JSON.stringify(offHistory))
  check('关闭高亮后同样命令为默认前景', offHistory.length >= 3 && offHistory.every(line =>
    line.runs.filter(run => run.text.trim()).every(run => run.mode === 'default')
  ), offHistory)
  const shotOff = await page.call('Page.captureScreenshot', { format: 'png' })
  fs.writeFileSync(path.join(SHOT_DIR, 'history-highlight-off.png'), Buffer.from(shotOff.result.data, 'base64'))

  const failed = results.filter(result => !result.ok).length
  console.log('RESULT ' + JSON.stringify({ passed: results.length - failed, failed, results }))
  if (failed) process.exitCode = 1
}

main().catch(err => {
  console.error((err && err.stack) || err)
  process.exitCode = 2
}).finally(cleanup)
