const { describe, test } = require('node:test')
const assert = require('node:assert/strict')

const loadAddon = () => import('../../client/components/terminal/highlight-addon-local.js')
// 上游 6.6.6（41e2502ca）给宿主加了 paced writer（flowControlled 第三参）。
// 本地 runtime 走 highlight-track-controller 双轨，从不传 flowControlled，
// highlight-addon-local.js 保持无 pacing 行为（这是合法的 fork 分叉，不是缺失）。
// paced-writer 用例锁的是上游宿主的行为——与 attach-addon-custom.spec 的
// _drainOutput 先例一致：实现专属用例指向宿主加载器。
const loadUpstreamAddon = () => import('../../client/components/terminal/highlight-addon.js')

const RED = '\u001b[31m'
const GREEN = '\u001b[32m'
const RESET = '\u001b[39m'
// 命中后恢复应用前景色（默认行为，A7 保真修复）：应用没设过前景色时是 ESC[39m
const RESTORE_FG = '\u001b[39m'
// 恢复序列的形态：39 / 30-37 / 90-97 / 38;5;n / 38;2;r;g;b（重放应用原始参数串）
// eslint-disable-next-line no-control-regex
const RESTORE_RE = /^\u001b\[(?:39|3[0-7]|9[0-7]|38;(?:5;\d+|2;\d+;\d+;\d+))m/

function fakeTerminal () {
  const written = []
  return {
    written,
    displayRaw: false,
    write (data) { written.push(data) }
  }
}

describe('keyword highlight addon', () => {
  test('applies Networking, edits and removal to an open writer without reattaching', async t => {
    const { KeywordHighlighterAddon } = await loadUpstreamAddon()
    const { keywordPresets } = await import('../../client/common/keyword-presets.js')
    const { keywords } = keywordPresets.find(preset => preset.name === 'Networking')
    const line = 'connected 192.168.1.166 link up 0 errors'
    const cyan = '\x1b[36m'
    t.mock.method(performance, 'now', () => 0)
    for (const flow of [false, true]) {
      const term = fakeTerminal()
      const addon = new KeywordHighlighterAddon([], undefined, flow)
      addon.activate(term)
      const { write, resize } = term
      const compile = t.mock.method(addon, 'compilePatterns')
      write(line)
      assert.equal(term.written.at(-1), line)
      addon.setKeywords(keywords)
      write(line)
      assert.equal(term.written.at(-1), GREEN + 'connected' + RESET + ' ' +
        cyan + '192.168.1.166' + RESET + ' ' + GREEN + 'link up' + RESET + ' 0 ' + RED + 'errors' + RESET)
      addon.setKeywords(keywords.map(rule => ({ ...rule })))
      write(line)
      assert.equal(compile.mock.callCount(), 1)
      addon.setKeywords([{ keyword: 'errors', color: 'green' }])
      write('errors')
      assert.equal(term.written.at(-1), GREEN + 'errors' + RESET)
      addon.setKeywords([])
      write(line)
      assert.equal(term.written.at(-1), line)
      assert.equal(term.write, write)
      assert.equal(term.resize, resize)
    }
  })

  test('tracks colors and split payloads while the keyword list is empty', async () => {
    const { KeywordHighlighterAddon } = await loadUpstreamAddon()
    for (const flow of [false, true]) {
      const term = fakeTerminal()
      const rules = [{ keyword: 'error|32' }]
      const addon = new KeywordHighlighterAddon([], undefined, flow)
      addon.activate(term)
      term.write(GREEN + '\x1b]0;')
      addon.setKeywords(rules)
      term.write('error\x07error')
      assert.equal(term.written.at(-1), 'error\x07' + RED + 'error' + GREEN)
      term.write('\x1b[')
      addon.setKeywords([])
      term.write('0merror')
      addon.setKeywords(rules)
      term.write('error')
      assert.equal(term.written.at(-1), RED + 'error' + RESET)
    }
  })

  test('skips the full control scan for inactive colored logs and keeps the last foreground', async t => {
    const { KeywordHighlighterAddon } = await loadUpstreamAddon()
    const addon = new KeywordHighlighterAddon([])
    const scan = t.mock.method(addon, 'trackControl')
    const log = ('\x1b[?25l' + RED + 'error' + RESET + '\x1b[K\r\n').repeat(20000) +
      GREEN + '\x1b[44m\x1b[K\x1b[?25h'
    assert.equal(addon.highlightChunk(log), log)
    assert.equal(scan.mock.callCount(), 0)
    assert.equal(addon.highlightChunk('\x1b[1;'), '\x1b[1;')
    const split = '34m' + log + '\x1b[?2004l' + log + '\x1b[3'
    assert.equal(addon.highlightChunk(split), split)
    assert.equal(addon.highlightChunk('2m'), '2m')
    assert.equal(scan.mock.callCount(), 3)
    const rules = [{ keyword: 'error' }]
    addon.setKeywords(rules)
    assert.equal(addon.highlightChunk('error'), RED + 'error' + GREEN)
    addon.setKeywords([])
    addon.highlightChunk('\x1b[33mtext\x1b[44m')
    addon.highlightChunk('\x1b[1m\x1b[44m')
    addon.setKeywords(rules)
    assert.equal(addon.highlightChunk('error'), RED + 'error\x1b[33m')
  })

  test('forwards the post-parse callback on every write path', async t => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const pending = []
    const term = { write: (data, callback) => pending.push(callback) }
    let disabled = false
    const addon = new KeywordHighlighterAddon([{ keyword: 'down' }], () => disabled)
    addon.activate(term)
    const afterParse = t.mock.fn()
    term.write('down', afterParse)
    disabled = true
    term.write('plain', afterParse)
    term.displayRaw = true
    term.write('raw', afterParse)
    term.write('\x1bPdata\x1b\\', afterParse)
    term.write(Uint8Array.of(65), afterParse)
    assert.equal(pending.length, 5)
    for (const done of pending) done()
    assert.equal(afterParse.mock.callCount(), 5)
  })

  test('highlights writes larger than the per-line limit line by line', async t => {
    t.mock.method(performance, 'now', () => 0)
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon([{ keyword: '\\bdown\\b', color: 'red' }])
    const term = fakeTerminal()
    addon.activate(term)

    // a coalesced `show running-config`-sized write: many short lines, > 4096 chars
    const lines = Array.from({ length: 400 }, (_, i) => `interface Gi1/0/${i} status down`)
    const chunk = lines.join('\r\n')
    assert.ok(chunk.length > addon.maxHighlightLength)
    term.write(chunk)

    const out = term.written.join('')
    // 本地 fork 命中后恢复应用前景色（默认 fg 时为 ESC[39m），上游发 full reset
    assert.ok(
      out.includes(`${RED}down${RESTORE_FG}`) || out.includes(`${RED}down${RESET}`),
      'expected each match wrapped in color + restore sequence'
    )
    assert.equal(out.split(`${RED}down`).length - 1, 400)
  })

  test('unpaced terminals forward output during resize even with a pending write', async t => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const term = fakeTerminal()
    const resize = term.resize = t.mock.fn()
    const addon = new KeywordHighlighterAddon([])
    addon.activate(term)
    const chunk = 'x'.repeat(65536)
    term.write(chunk)
    term.resize(81, 24)
    term.write('tail')
    assert.equal(resize.mock.callCount(), 1)
    assert.deepEqual(term.written, [chunk, 'tail'])
    addon.dispose()
    assert.equal(term.resize, resize)
  })

  test('splits large formatted writes without splitting Unicode or firing the callback early', async t => {
    const { KeywordHighlighterAddon } = await loadUpstreamAddon()
    const chunks = []
    const term = { write: (data, done) => chunks.push({ data, done }) }
    const addon = new KeywordHighlighterAddon([], undefined, true)
    addon.activate(term)
    const text = 'a'.repeat(8191) + '😀' + '\r\n'.repeat(20000)
    const afterParse = t.mock.fn()
    term.write(text, afterParse)
    assert.ok(chunks.length > 1)
    assert.equal(chunks.map(c => c.data).join(''), text)
    assert.ok(chunks.every(c => c.data.length <= 8192 && c.data.isWellFormed()))
    assert.ok(chunks.slice(0, -1).every(c => !c.done))
    chunks.at(-1).done()
    assert.equal(afterParse.mock.callCount(), 1)
  })

  test('paced writes skip long ANSI lines but track their unfinished controls', async () => {
    const { KeywordHighlighterAddon } = await loadUpstreamAddon()
    const addon = new KeywordHighlighterAddon([{ keyword: 'down' }], undefined, true)
    const term = fakeTerminal()
    addon.activate(term)
    const line = 'down\x1b[32m'.repeat(7000)
    term.write('down\n' + line + '\x1b]0;')
    term.write('down\x07down')
    assert.equal(term.written.join(''), RED + 'down' + RESET + '\n' + line + '\x1b]0;down\x07' + RED + 'down' + GREEN)
  })

  test('protects control payloads across every possible drain boundary and resumes highlighting', async () => {
    const { KeywordHighlighterAddon } = await loadUpstreamAddon()
    const addon = new KeywordHighlighterAddon([{ keyword: 'server|31|m' }], undefined, true)
    const term = fakeTerminal()
    addon.activate(term)
    for (const control of ['\x1b]0;server\x07', '\x1b]0;server\x1b\\', '\x1bPqserver\x1b\\', '\x1b[31m']) {
      for (let i = 1; i < control.length; i++) {
        term.written.length = 0
        term.write(control.slice(0, i))
        term.write(control.slice(i))
        term.write('server')
        const color = control === RED ? RED : RESET
        assert.deepEqual(term.written, [control.slice(0, i), control.slice(i), RED + 'server' + color])
      }
    }
  })

  test('a resize between parser slices does not replay completed lines', async t => {
    const { Terminal } = require('@xterm/xterm')
    const { KeywordHighlighterAddon } = await loadUpstreamAddon()
    const term = new Terminal({ scrollback: 10000 })
    t.after(() => term.dispose())
    term.loadAddon(new KeywordHighlighterAddon([], undefined, true))
    // Force xterm's time budget to expire after the first slice on any CPU.
    let now = 0
    t.mock.method(performance, 'now', () => { now += 20; return now })
    const firstSlice = new Promise(resolve => {
      const listener = term.onWriteParsed(() => {
        listener.dispose()
        resolve()
      })
    })
    const parsed = t.mock.fn()
    term.write('ab\r\n'.repeat(5000), parsed)
    await firstSlice
    assert.equal(parsed.mock.callCount(), 0)
    const resized = new Promise(resolve => term.onResize(resolve))
    term.resize(81, 24)
    await resized
    assert.equal(parsed.mock.callCount(), 1)
    assert.equal(term.buffer.active.baseY + term.buffer.active.cursorY, 5000)
  })

  test('resizing around an async image leaves later writes and acknowledgements ordered', async t => {
    const { Terminal } = require('@xterm/xterm')
    const { KeywordHighlighterAddon } = await loadUpstreamAddon()
    const term = new Terminal({ allowProposedApi: true })
    t.after(() => term.dispose())
    term.loadAddon(new KeywordHighlighterAddon([], undefined, true))
    const events = []
    term.parser.registerOscHandler(1337, async () => true)
    term.onResize(({ cols }) => events.push(cols))
    term.write('\x1b]1337;img\x07' + 'a'.repeat(12000), () => events.push('image'))
    term.resize(81, 24)
    term.resize(82, 24)
    term.write('tail', () => events.push('tail'))
    await new Promise(resolve => term.write(new Uint8Array(0), resolve))
    assert.deepEqual(events, ['image', 82, 'tail'])
  })

  test('leaves a single over-long line unhighlighted but still highlights its neighbours', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon([{ keyword: 'up', color: 'green' }])
    const longLine = 'up ' + 'x'.repeat(addon.maxHighlightLength + 10)
    const out = addon.highlightChunk(`link up\n${longLine}\nlink up`)
    const [first, middle, last] = out.split('\n')

    assert.equal(first, `link ${GREEN}up${RESTORE_FG}`)
    assert.equal(middle, longLine)
    assert.equal(last, `link ${GREEN}up${RESTORE_FG}`)
  })

  test('skips writes over the chunk cap entirely', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon([{ keyword: 'down', color: 'red' }])
    const flood = 'down\n'.repeat(Math.ceil(addon.maxHighlightChunkLength / 5) + 1)
    assert.equal(addon.highlightChunk(flood), flood)
  })

  test('small writes behave as before', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon([{ keyword: 'down', color: 'red' }])
    assert.equal(addon.highlightChunk('link down'), `link ${RED}down${RESTORE_FG}`)
  })

  test('裸 ESC 两字节序列（ESC 7 / ESC 8 DECSC/DECRC）不被关键字染色破坏', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    // 数字规则命中 "7"/"8"，正是 2026-11-20 清屏事故的触发条件
    const addon = new KeywordHighlighterAddon([{ keyword: '\\d+', color: 'red' }])
    assert.equal(addon.highlightChunk('\u001b7'), '\u001b7')
    assert.equal(addon.highlightChunk('\u001b8'), '\u001b8')
    // 真实 dpkg 进度条收尾帧必须逐字节原样通过
    const frame = '\r\n\u001b7\u001b[0;62r\u001b8\u001b[1A\u001b[J'
    assert.equal(addon.highlightChunk(frame), frame)
    // 普通文本照常染色
    assert.equal(addon.highlightChunk('port 22'), `port ${RED}22${RESTORE_FG}`)
  })

  test('跨批被切开的半截 ESC 序列暂存到下一批，拼回后不被染色', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon([{ keyword: '\\d+', color: 'red' }])
    // "\x1b" | "7" 两批：第一批暂存返回空，第二批拼回原样
    assert.equal(addon.highlightChunk('\u001b'), '')
    assert.equal(addon.highlightChunk('7'), '\u001b7')
    // CSI 中途切开同理
    assert.equal(addon.highlightChunk('x\u001b[0;6'), 'x')
    assert.equal(addon.highlightChunk('2r\u001b8'), '\u001b[0;62r\u001b8')
    // 暂存清空后恢复正常路径
    assert.equal(addon.highlightChunk('a1'), `a${RED}1${RESTORE_FG}`)
  })

  test('DCS 被批次切开：拼接后复查并整段放行，负载不被染色', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon([{ keyword: '\\d+', color: 'red' }])
    // ESC 在上一批末尾，P 负载在下一批：拼接后含 ESC P，必须原样放行
    assert.equal(addon.highlightChunk('x\u001b'), 'x')
    const payload = 'P1;2;111111111111\u001b\\'
    assert.equal(addon.highlightChunk(payload), '\u001b' + payload)
  })

  // 染色不变式（2026-11-20 事故的回归护栏）：
  // 输出 = 输入 + 仅插入文本段的 SGR；控制序列逐字节不变。
  // 判据用「按插入点成对剥除 SGR 后与输入逐字节相等」——输入本身可含 ESC[0m，
  // 不能简单 replace。
  const ESC_SEQ_CORPUS = [
    '\u001b7\u001b[0;24r\u001b8\u001b[1A\u001b[J',
    '\u001b[38;5;196mred 42\u001b[0m',
    '\u001b]633;E;echo 777\u0007',
    '\u001b]0;title 99\u001b\\',
    '\u001bP+q544e\u001b\\',
    '\u001b_tag=9\u001b\\',
    '\u001b[?2004h',
    '\u001bM', '\u001bc', '\u001b(0', '\u001b#8', '\u001bD',
    '\u009b31m'
  ]

  // 恢复序列的长度：ESC[0m 旧行为，或 A7 之后的各种「恢复应用前景色」
  const restoreLenAt = (output, i) => {
    if (output.startsWith(RESET, i)) {
      return RESET.length
    }
    const m = output.slice(i, i + 24).match(RESTORE_RE)
    return m ? m[0].length : 0
  }

  const makeStripper = (colorCode) => (output) => {
    let out = ''
    let i = 0
    let pending = 0
    while (i < output.length) {
      if (output.startsWith(colorCode, i)) {
        i += colorCode.length
        pending++
        continue
      }
      if (pending > 0) {
        const len = restoreLenAt(output, i)
        if (len > 0) {
          i += len
          pending--
          continue
        }
      }
      out += output[i]
      i++
    }
    return out
  }

  test('不变式①：控制序列原子喂入时，插入的 SGR 之外与输入完全一致', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    for (const item of ESC_SEQ_CORPUS) {
      const addon = new KeywordHighlighterAddon([{ keyword: '\\d+', color: 'red' }])
      const out = addon.highlightChunk(item)
      assert.equal(makeStripper(RED)(out), item, `应无损: ${JSON.stringify(item)}`)
    }
  })

  test('不变式②：任意位置切开后分多批喂入，拼回仍与输入一致', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    for (const item of ESC_SEQ_CORPUS) {
      for (let cut = 1; cut < item.length; cut++) {
        const addon = new KeywordHighlighterAddon([{ keyword: '\\d+', color: 'red' }])
        const out = addon.highlightChunk(item.slice(0, cut)) + addon.highlightChunk(item.slice(cut))
        assert.equal(makeStripper(RED)(out), item, `切点 ${cut} 处应无损: ${JSON.stringify(item)}`)
      }
    }
  })

  test('不变式③：未终结的 OSC/C1 字符串跨批暂存，负载不被染色', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const a = new KeywordHighlighterAddon([{ keyword: '\\d+', color: 'red' }])
    // 未终结 OSC：整段暂存不染色，终结后后续普通文本按规则染色
    assert.equal(a.highlightChunk('\u001b]0;999'), '')
    assert.equal(a.highlightChunk('\u0007tail 123'), `\u001b]0;999\u0007tail ${RED}123${RESTORE_FG}`)
    // C1 OSC（U+009D）同样暂存；终结后 42 属普通文本，正常染色
    const b = new KeywordHighlighterAddon([{ keyword: '\\d+', color: 'red' }])
    assert.equal(b.highlightChunk('\u009d0;99'), '')
    assert.equal(b.highlightChunk('\u009c42'), `\u009d0;99\u009c${RED}42${RESTORE_FG}`)
    // 超过暂存上限的畸形未终结 OSC：按原文整段放行，负载不被染色
    const big = new KeywordHighlighterAddon([{ keyword: '\\d+', color: 'red' }])
    const flood = '\u001b]0;' + '9'.repeat(big.maxEscCarryLength + 10)
    assert.equal(big.highlightChunk(flood), flood)
  })

  test('不变式④：随机拼接 + 随机切分后，可见屏幕与原始输入一致（真解析器回放）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    let Headless
    try {
      Headless = await import('@xterm/headless')
    } catch (e) {
      // 解析器不可用时不阻塞套件（交给 CI 环境保证依赖）
      return
    }
    // CJS 互操作：@xterm/headless 的 ESM 入口只有 default，Terminal 在其上
    const HeadlessTerminal = Headless.Terminal || (Headless.default && Headless.default.Terminal)
    const GREEN = '\u001b[32m'
    const build = () => new HeadlessTerminal({ cols: 80, rows: 24, scrollback: 1000 })
    const textOf = (term) => {
      const b = term.buffer.active
      const out = []
      for (let i = 0; i < b.length; i++) {
        const l = b.getLine(i)
        if (l) out.push(l.translateToString(true))
      }
      return out.join('\n')
    }
    const writeAsync = (term, s) => new Promise(resolve => term.write(s, resolve))

    let seed = 20201120
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed / 0x7fffffff
    }
    const PLAIN = ['alpha 12 beta\r\n', 'ALERT ok 7 ', '中文行 42 结束\r\n', 'x\r\n']

    const addon = new KeywordHighlighterAddon([
      { keyword: '\\d+', color: 'green' },
      { keyword: 'ALERT', color: 'green' }
    ])
    const term = fakeTerminal()
    addon.activate(term)

    for (let iter = 0; iter < 20; iter++) {
      let input = ''
      const n = 6 + Math.floor(rnd() * 10)
      for (let i = 0; i < n; i++) {
        input += rnd() < 0.5
          ? ESC_SEQ_CORPUS[Math.floor(rnd() * ESC_SEQ_CORPUS.length)]
          : PLAIN[Math.floor(rnd() * PLAIN.length)]
      }
      // 保证输入末尾完整（不留半截序列，便于比较）
      input += 'END'

      term.written.length = 0
      let pos = 0
      while (pos < input.length) {
        const size = 1 + Math.floor(rnd() * 7)
        term.write(input.slice(pos, pos + size))
        pos += size
      }
      const output = term.written.join('')

      // ① 结构不变式：去掉插入的 SGR 后与输入逐字节相等
      assert.equal(
        makeStripper(GREEN)(output),
        input,
        `第 ${iter} 轮：输出剥掉插入 SGR 后应与输入一致`
      )
      // ② 语义不变式：真解析器回放，最终屏幕文本一致
      const t1 = build()
      const t2 = build()
      await writeAsync(t1, input)
      await writeAsync(t2, output)
      assert.equal(textOf(t2), textOf(t1), `第 ${iter} 轮：染色前后屏幕应一致`)
      t1.dispose()
      t2.dispose()
    }
  })

  test('热更新 update() 会替换规则数组，后续写入立刻用上新规则', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon([{ keyword: '\\bERROR\\b', color: 'red' }])
    const term = fakeTerminal()
    addon.activate(term)

    // 初始化时：只有 ERROR 规则，WARN 不应被染色
    term.write('WARN something')
    assert.equal(term.written[0], 'WARN something', '初始只有 ERROR 规则时 WARN 应无色')

    // 热更新：加上 WARN 规则
    addon.update([
      { keyword: '\\bERROR\\b', color: 'red' },
      { keyword: '\\bWARN(?:ING)?\\b', color: 'yellow' }
    ])

    // 后续写入：WARN 被染色
    term.write('WARN warning again')
    const yellow = '\u001b[33m'
    assert.ok(
      term.written[1].includes(`${yellow}WARN${RESTORE_FG}`),
      `热更新后 WARN 应被染色，实际: ${JSON.stringify(term.written[1])}`
    )
  })

  test('热更新到空数组 → compiledPatterns 清空 → highlightChunk 秒回不扫描', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon([{ keyword: 'down', color: 'red' }])
    assert.equal(addon.highlightChunk('down'), `${RED}down${RESTORE_FG}`)
    addon.update([])
    assert.equal(addon.compiledPatterns.length, 0)
    assert.equal(addon.highlightChunk('down'), 'down', '空规则应直接原样返回')
  })

  test('> 4096 且 OSC 负载内含字面 \\n：序列完整、字节逐字节保留、闸仍按物理行裁决', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const rules = [
      { keyword: '\\bERROR\\b', color: 'red' },
      { keyword: '\\b\\d{1,3}(?:\\.\\d{1,3}){3}\\b', color: 'blue', tier: 'structure' }
    ]
    // 产品默认关闸（SSOT），本用例验的是「闸仍按物理行裁决」，必须显式开闸；
    // 对照用的 noGate 保持关闸，两者阈值都取 SSOT 默认值。
    const addon = new KeywordHighlighterAddon(rules, { coverageGate: true })
    const blue = '\u001b[34m'
    const osc = '\u001b]0;ERROR 10.1.2.3\nmore ERROR 10.1.2.4\u0007'
    const oscLine = 'osc ' + osc + ' ERROR ' + 'q'.repeat(80)
    const dirtyLine = Array.from({ length: 12 }, (_, i) => '10.1.2.' + (i + 1)).join(' ')
    const cleanLine = 'host 10.1.2.99 ' + 'z'.repeat(120)
    const filler = Array.from({ length: 200 }, (_, i) => 'plain line ' + i + ' ERROR').join('\n')
    const chunk = [filler, oscLine, dirtyLine, cleanLine].join('\n')

    assert.ok(chunk.length > addon.maxHighlightLength, 'fixture 必须走大写入切分路径')
    assert.ok(chunk.length < addon.maxHighlightChunkLength, 'fixture 不能触发整体绕过')

    // 自检：规则集确实生效（关闸时脏行的 structure 命中会被染色），否则
    // 「structure 命中 0」可能只是空规则集造成的假阳性。
    const noGate = new KeywordHighlighterAddon(rules, { coverageGate: false })
    assert.ok(noGate.highlightKeywords(dirtyLine).includes(blue + '10.1.2.1'))

    const out = addon.highlightChunk(chunk)
    // ① 完整 OSC 留在同一段，负载内部不得插入 ANSI 染色码
    assert.ok(out.includes(osc), 'OSC 序列必须完整，不能被 \\n 切成两半')
    // eslint-disable-next-line no-control-regex
    assert.equal(/\]0;[^\u0007]*\u001b\[[0-9;]*m/.test(out), false,
      'OSC 负载内部不得被当作纯文本染色')
    // ② 除新增 SGR 外，所有原始字节（含 OSC 内的 \\n / BEL / ESC）逐字节保留
    // eslint-disable-next-line no-control-regex
    const stripSgr = s => s.replace(/\u001b\[[0-9;]*m/g, '')
    assert.equal(stripSgr(out), chunk)
    // ③ 覆盖率闸仍按物理行裁决：超阈值行削掉最胖 structure（保留小命中）、干净行保留、signal 永存
    const blueCount = s => s.split(blue).length - 1
    assert.ok(blueCount(out) < blueCount(noGate.highlightChunk(chunk)),
      '超阈值行应削掉部分 structure 命中（保留小命中，不再整行素色）')
    assert.ok(out.includes(blue + '10.1.2.99' + RESTORE_FG), '干净行的 IP 应保留染色')
    assert.ok(out.includes(RED + 'ERROR' + RESTORE_FG), 'signal 命中不受闸影响')
  })

  test('不含 OSC 的普通长写入仍按 \\n 逐行高亮（既有行为不变）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon([{ keyword: '\\bdown\\b', color: 'red' }])
    const lines = Array.from({ length: 400 }, (_, i) => `interface Gi1/0/${i} status down`)
    const chunk = lines.join('\n')
    assert.ok(chunk.length > addon.maxHighlightLength)
    const expected = lines.map(l => l.replace(/\bdown\b/, `${RED}down${RESTORE_FG}`)).join('\n')
    assert.equal(addon.highlightChunk(chunk), expected)
    assert.equal(addon.highlightChunk(chunk).split('\n').length, lines.length)

    // 单段超过 maxHighlightLength 仍原样跳过，邻居行照常染色
    const longLine = 'down ' + 'x'.repeat(addon.maxHighlightLength + 10)
    const mixed = [lines[0], lines[1], longLine, lines[2]].join('\n')
    const out = addon.highlightChunk(mixed)
    assert.ok(out.includes(longLine), '超长单行原样跳过')
    assert.equal(out.split(`${RED}down${RESTORE_FG}`).length - 1, 3, '其余 3 行照常染色')
  })

  test('OSC 切分修复不破坏 containsDcsSequence 早退 / displayRaw / dispose 链路', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon([{ keyword: '\\bdown\\b', color: 'red' }])
    const term = fakeTerminal()
    addon.activate(term)

    const osc = '\u001b]0;title\ndown\u0007'
    term.write('link ' + osc + ' down')
    assert.ok(term.written[0].includes(osc))
    assert.ok(term.written[0].includes(`${RED}down${RESTORE_FG}`))

    // DCS：整段原样写出，不进 highlightChunk
    const dcs = '\u001bP+q544e' + 'x'.repeat(addon.maxHighlightLength + 100) + '\u001b\\'
    term.write(dcs)
    assert.equal(term.written[1], dcs)

    // displayRaw：所有写入（无论大小）走 escape()，不做高亮
    term.displayRaw = true
    const raw = 'down ' + 'y'.repeat(addon.maxHighlightLength + 100)
    term.write(raw)
    assert.equal(term.written[2], addon.escape(raw))
    assert.equal(term.written[2].includes(RED), false)

    // dispose：恢复原始 write
    addon.dispose()
    term.write('plain down')
    assert.equal(term.written[3], 'plain down')
  })
})

// attach addon 在包装层连续抛错后走 __writeRaw 末位兜底通道。该通道必须先合并
// _escCarry 再原样写出：直接调 __originalWrite 会跳过暂存合并，先前暂存的半截
// 转义序列被推迟写出，与前后字节乱序。
describe('__writeRaw last-resort channel', () => {
  test('merges the stashed _escCarry before the raw write and clears it', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const written = []
    const term = { displayRaw: false, write (data, cb) { written.push(data); cb && cb() } }
    const addon = new KeywordHighlighterAddon([])
    addon.activate(term)

    addon._escCarry = '\u001b[3'
    let done = false
    term.__writeRaw('2mok', () => { done = true })
    assert.deepEqual(written, ['\u001b[32mok'], '暂存的半截序列拼进本次数据')
    assert.equal(addon._escCarry, '', '写出后暂存清空')
    assert.equal(done, true, '回调透传')
  })

  test('passes data through untouched when the carry is empty', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const written = []
    const term = { displayRaw: false, write (data, cb) { written.push(data); cb && cb() } }
    const addon = new KeywordHighlighterAddon([])
    addon.activate(term)

    term.__writeRaw('plain text')
    assert.deepEqual(written, ['plain text'])
    assert.equal(addon._escCarry, '')
  })

  test('non-string data bypasses the carry merge entirely', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const written = []
    const term = {
      displayRaw: false,
      write (data, cb) { written.push(data); cb && cb() }
    }
    const addon = new KeywordHighlighterAddon([])
    addon.activate(term)

    addon._escCarry = '\u001b['
    const buf = { binary: true }
    term.__writeRaw(buf)
    assert.deepEqual(written, [buf], '非字符串直接透传, 不拼暂存')
    assert.equal(addon._escCarry, '\u001b[', '暂存保留给下一批字符串数据')
  })

  test('dispose removes the channel', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const term = { displayRaw: false, write () {} }
    const addon = new KeywordHighlighterAddon([])
    addon.activate(term)
    assert.equal(typeof term.__writeRaw, 'function')
    assert.equal(typeof term.__originalWrite, 'function')
    addon.dispose()
    assert.equal(term.__writeRaw, undefined)
    assert.equal(term.__originalWrite, undefined)
    assert.equal(addon._escCarry, '')
  })
})

// 包装层写失败（xterm 未消费任何字节）时必须回滚暂存：highlightChunk 已把
// _escCarry 消费清空，不回滚则 attach 层重试重发 data 时暂存字节永久丢失。
describe('write wrapper rolls back the carry on write failure', () => {
  const makeTerm = () => {
    const written = []
    let fail = true
    const term = { displayRaw: false }
    term.write = (data, cb) => {
      if (fail) { throw new Error('write boom') }
      written.push(data)
      cb && cb()
    }
    return { term, written, setFail: v => { fail = v } }
  }

  test('failed write restores the carry; the retry re-merges it', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const { term, written, setFail } = makeTerm()
    const addon = new KeywordHighlighterAddon([])
    addon.activate(term)

    addon._escCarry = '\u001b[3'
    assert.throws(() => term.write('2mok'), /write boom/, '写失败向上抛给 attach FIFO')
    assert.equal(addon._escCarry, '\u001b[3', '写失败后暂存回滚')

    setFail(false)
    term.write('2mok') // attach 重试重发同一批
    assert.deepEqual(written, ['\u001b[32mok'], '重试重新拼出完整输入')
    assert.equal(addon._escCarry, '')
  })

  test('highlightChunk throwing keeps the carry for the retry', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const { term, written, setFail } = makeTerm()
    setFail(false) // 原始 write 正常，只有高亮层抛错
    const addon = new KeywordHighlighterAddon([])
    addon.activate(term)

    const orig = addon.highlightChunk
    addon._escCarry = '\u001b]0;'
    addon.highlightChunk = () => { throw new Error('highlight boom') }
    term.write('title\u0007rest') // 高亮抛错 → 原始数据兜底写出, 暂存保留
    assert.equal(addon._escCarry, '\u001b]0;', '高亮失败不吞暂存')
    assert.deepEqual(written, ['title\u0007rest'], '高亮失败按原始数据写出')
    addon.highlightChunk = orig
  })

  test('keeps the colors of the program around a keyword', async () => {
    const { KeywordHighlighterAddon } = await loadUpstreamAddon()
    const cases = [
      ['\x1b[1;33mwarn: error here', '33'],
      ['\x1b[44merror here', '39'],
      ['\x1b[38;5;208;48;5;31merror here', '38;5;208'],
      ['\x1b[38;2;30;0;97merror here', '38;2;30;0;97'],
      ['\x1b[38;2;125;123;145;48;2;220;230;240merror here', '38;2;125;123;145'],
      ['\x1b[38:2::125:123:145;48:2::220:230:240merror here', '38:2::125:123:145'],
      ['\x1b[38;2;125;123;145;48;2;220;230;240;32merror here', '32'],
      ['\x1b[38:5:208merror here', '38:5:208'],
      ['\x1b[33m\x1b[merror here', '39'],
      ['\x1b[33m\x1b7\x1b[0m\x1b8error here', '33']
    ]
    for (const flowControlled of [false, true]) {
      for (const [input, color] of cases) {
        const addon = new KeywordHighlighterAddon([{ keyword: 'error' }], undefined, flowControlled)
        assert.equal(
          addon.highlightChunk(input),
          input.replace('error', `${RED}error\x1b[${color}m`)
        )
      }
    }
  })

  test('remembers the color between writes, also when it is not highlighting', async () => {
    const { KeywordHighlighterAddon } = await loadUpstreamAddon()
    for (const flowControlled of [false, true]) {
      let disabled = false
      const addon = new KeywordHighlighterAddon([{ keyword: 'error' }], () => disabled, flowControlled)
      const term = fakeTerminal()
      term.resize = () => {}
      addon.activate(term)
      const last = data => {
        term.write(data)
        return term.written.at(-1)
      }
      // a sequence cut in two
      last('\x1b[3')
      assert.equal(last('3merror'), `3m${RED}error\x1b[33m`)
      disabled = true
      last('\x1b[32m')
      disabled = false
      assert.equal(last('error'), `${RED}error${GREEN}`)
      last('\x1b[35m' + 'x'.repeat(addon.maxHighlightLength))
      assert.equal(last('error'), `${RED}error\x1b[35m`)
    }
  })

  test('tracks cursor and screen colors across split controls in both write modes', async t => {
    const { Terminal } = require('@xterm/headless')
    const { KeywordHighlighterAddon } = await loadUpstreamAddon()
    const cases = [
      ['\x1b[?1049h\x1b[32m\x1b7\x1b[?1049l', RESET],
      ['\x1b[32m\x1b[?1048h\x1b[0m\x1b[?1048l', GREEN],
      ['\x1b[s\x1b[32m\x1b[u', RESET],
      ['\x1b[32m\x1b7\x1b[!p\x1b8', RESET],
      ['\x1b[32m\x9b0m', RESET],
      ['\x1b[3\x9b32m', GREEN],
      ['\x1b]0;title\x9b32m', GREEN],
      ['\x1b[32m\x1b[1:0s\x1b[34m\x1b[1:0u', GREEN],
      ['\x1b[32m\x1b[?' + '0;'.repeat(32) + '1048h\x1b[0m\x1b[?1048l', RESET],
      ['\x1b[32m\x1b[0!p', RESET],
      ['\x1b[3\x002m', GREEN],
      ['\x1b[\ufeff32m', GREEN],
      ['\x1b\x00[3\x7f2m', GREEN],
      ['\x1b[48;5:208;32m', GREEN],
      ['\x1b[38;2:0:10:20:30m', '\x1b[38;2:0:10:20:30m'],
      ['\x1b[48;05;32m', RESET],
      ['\x1b[32m\x1b[38m', GREEN],
      ['\x1b[32m\x1b[48;1;0;2;3;35m', GREEN],
      ['\x1b[32m\x1b[48;0;0;2;3;35;33m', GREEN],
      ['\x1b[38;02;45;33;12m', '\x1b[38;02;45;33;12m']
    ]
    for (const flow of [false, true]) {
      for (const [control, restore] of cases) {
        const addon = new KeywordHighlighterAddon([{ keyword: 'error|\\d+|m' }], undefined, flow)
        const chunks = Array.from(control, c => addon.highlightChunk(c))
        assert.equal(chunks.join(''), control)
        assert.equal(addon.highlightChunk('error tail'), RED + 'error' + restore + ' tail')
      }

      const render = async keywords => {
        const term = new Terminal({ allowProposedApi: true })
        t.after(() => term.dispose())
        term.loadAddon(new KeywordHighlighterAddon(keywords, undefined, flow))
        const input = '\x1b[?1049h\x1b[32m\x1b[?1049lerror tail\x1b[38:5:208m!error done'
        await new Promise(resolve => term.write(input, resolve))
        const row = term.buffer.active.getLine(0)
        return Array.from({ length: 21 }, (_, i) => row.getCell(i).getFgColor())
      }
      const expected = await render([])
      expected.fill(1, 0, 5).fill(1, 11, 16)
      assert.deepEqual(await render([{ keyword: 'error|208' }]), expected)
    }
  })

  test('preserves xterm repeat counts after a keyword, including split REP', async t => {
    const { Terminal } = require('@xterm/headless')
    const { KeywordHighlighterAddon } = await loadUpstreamAddon()
    for (const flow of [false, true]) {
      const term = new Terminal({ allowProposedApi: true })
      t.after(() => term.dispose())
      let disabled = false
      term.loadAddon(new KeywordHighlighterAddon([{ keyword: '^error' }], () => disabled, flow))
      const write = data => new Promise(resolve => term.write(data, resolve))
      await write('\x1b[38:5:208merror')
      await write('\x1b[5')
      disabled = true
      await write('b!\r\n')
      disabled = false
      await write('error\x1b[b\x1b[2b!')
      const row = term.buffer.active.getLine(0)
      assert.equal(row.translateToString(true), 'errorrrrrr!')
      assert.equal(row.getCell(4).getFgColor(), 1)
      assert.equal(row.getCell(5).getFgColor(), 208)
      assert.equal(term.buffer.active.getLine(1).translateToString(true), 'errorr!')
      await write('\r\n')
      await write('error')
      await write(Uint8Array.of(65))
      await write('\x1b[2b!\r\n')
      await write('error')
      await write(new Uint8Array(0))
      await write('\ufeff\x1b[2b!')
      assert.equal(term.buffer.active.getLine(2).translateToString(true), 'errorAAA!')
      assert.equal(term.buffer.active.getLine(3).translateToString(true), 'errorrr!')
    }
  })

  test('preserves joined accents and repeats the last terminal cell', async t => {
    const { Terminal } = require('@xterm/headless')
    const { KeywordHighlighterAddon } = await loadUpstreamAddon()
    const render = async keywords => {
      const term = new Terminal({ allowProposedApi: true })
      t.after(() => term.dispose())
      term.loadAddon(new KeywordHighlighterAddon(keywords))
      const input = 'e\u0301!\rX\r\ne\u0301\x1b[2b!\r\nका\x1b[b!\r\nerror\ufeff\x1b[2b!\r\nerror\u00ad\x1b[2b!'
      await new Promise(resolve => term.write(input, resolve))
      return Array.from({ length: 5 }, (_, y) => term.buffer.active.getLine(y).translateToString(true))
    }
    assert.deepEqual(await render([{ keyword: 'error|का|e' }]), await render([]))
  })

  test('never inserts SGR inside a surrogate pair', async () => {
    const { KeywordHighlighterAddon } = await loadUpstreamAddon()
    const addon = new KeywordHighlighterAddon([{ keyword: '.' }])
    const expected = RED + 'a' + RESET + '😀' + RED + 'b' + RESET
    assert.equal(addon.highlightChunk('a😀b'), expected)
    assert.equal(addon.highlightChunk('a\ud83d') + addon.highlightChunk('\ude00b'), expected)
    const emoji = new KeywordHighlighterAddon([{ keyword: '😀' }])
    assert.equal(emoji.highlightChunk('😀'), RED + '😀' + RESET)
  })

  test('a busy write stops matching but forwards all data and tracks the final color', async t => {
    const { KeywordHighlighterAddon } = await loadUpstreamAddon()
    const addon = new KeywordHighlighterAddon([{ keyword: 'error' }])
    let time = 0
    t.mock.method(performance, 'now', () => time++)
    const input = 'error\n'.repeat(1500) + GREEN
    const out = addon.highlightChunk(input)
    assert.ok(out.startsWith(RED + 'error' + RESET))
    assert.ok(out.endsWith('error\n' + GREEN))
    assert.equal(out.replaceAll(RED + 'error' + RESET, 'error'), input)
    assert.equal(addon.highlightChunk('error'), RED + 'error' + GREEN)
  })

  test('switches to one control scan when a burst contains no printable text', async t => {
    const { KeywordHighlighterAddon } = await loadUpstreamAddon()
    const input = '\x1b[K\n'.repeat(65000) + GREEN + '\n'
    for (const flow of [false, true]) {
      const addon = new KeywordHighlighterAddon([{ keyword: 'error' }], undefined, flow)
      const scan = t.mock.method(addon, 'highlightStream')
      const clock = t.mock.method(performance, 'now', () => scan.mock.callCount() * 10)
      assert.equal(addon.highlightChunk(input), input)
      assert.equal(scan.mock.callCount(), 2)
      assert.equal(scan.mock.calls[1].arguments[1], false)
      clock.mock.restore()
      assert.equal(addon.highlightChunk('error'), RED + 'error' + GREEN)
    }
  })

  test('checks the budget between expensive misses even with a single rule', async t => {
    const { KeywordHighlighterAddon } = await loadUpstreamAddon()
    const addon = new KeywordHighlighterAddon([{ keyword: 'end' }])
    const exec = t.mock.method(addon.compiledPatterns[0].regex, 'exec')
    t.mock.method(performance, 'now', () => exec.mock.callCount() * 20)
    const text = ('x'.repeat(4096) + '\n').repeat(30)
    assert.equal(addon.highlightChunk(text), text)
    assert.equal(exec.mock.callCount(), 1)
  })

  test('bounds dense matches and split control storage even with a coarse clock', async t => {
    const { KeywordHighlighterAddon } = await loadUpstreamAddon()
    t.mock.method(performance, 'now', () => 0)
    const addon = new KeywordHighlighterAddon([{ keyword: '.' }])
    const text = '0'.repeat(4096)
    assert.equal(addon.highlightChunk(text), text)
    addon.highlightChunk(GREEN)
    assert.equal(addon.highlightChunk('\x1b[' + text), '\x1b[' + text)
    assert.ok(addon.controlPrefix.length < 4096)
    assert.equal(addon.highlightChunk('m!'), 'm' + RED + '!' + RESET)
    addon.highlightChunk(GREEN + '\x1b[' + ';'.repeat(769))
    assert.equal(addon.highlightChunk('32m!'), '32m' + RED + '!' + RESET)

    const padded = '\x1b[38;5;' + '0'.repeat(700) + '18m'
    assert.equal(addon.highlightChunk(padded + '!'), padded + RED + '!\x1b[38;5;18m')
    const dense = 'x'.repeat(2000)
    assert.equal(addon.highlightChunk(dense), dense)
  })

  test('only the keyword itself looks different on screen', async t => {
    const { Terminal } = require('@xterm/headless')
    const { KeywordHighlighterAddon } = await loadUpstreamAddon()
    const render = async (keywords, line) => {
      const term = new Terminal({ allowProposedApi: true })
      t.after(() => term.dispose())
      term.loadAddon(new KeywordHighlighterAddon(keywords))
      await new Promise(resolve => term.write(line, resolve))
      const row = term.buffer.active.getLine(0)
      return Array.from({ length: 24 }, (_, x) => {
        const cell = row.getCell(x)
        return [cell.getChars(), cell.getFgColor(), cell.getBgColor(), cell.isBold(), cell.isInverse()]
      })
    }
    const line = '\x1b[1;7;33;44mwarn: error in line 3   \x1b[0m'
    const plain = await render([], line)
    const colored = await render([{ keyword: 'error', color: 'red' }], line)
    const expected = plain.map((cell, x) => x >= 6 && x < 11 ? cell.with(1, 1) : cell)
    assert.deepEqual(colored, expected)
  })
})
