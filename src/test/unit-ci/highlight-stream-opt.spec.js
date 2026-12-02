/**
 * stream 轨渲染开关（STREAM_OPT_FLAGS）的行为与正确性护栏。
 *
 * 两个用途：
 *   1. **保真修复（B-lite，默认开启）**：`singleReset` 现在是「命中后恢复应用
 *      当时的前景色」——已知则按原始 SGR 参数串重放，未知则退回 ESC[39m，
 *      从不发 full reset。它修的是现状缺陷：每命中一次 ESC[0m 会把应用自己设的
 *      bold/underline/背景色/前景色一起清掉。关掉它 = 回滚到旧行为。
 *      断言 id：A7（历史背景见 doc/highlight-stream-opt-ab-report.md §4.2）。
 *   2. **A/B 实验开关**（mergeRuns / lineCache / noEscFastPath / prefilter）
 *      的硬判据，默认全关：
 *        A. 去掉 SGR 后的纯文本逐字节相等；
 *        B. 命中覆盖（命中数、起止列）与旧实现一致；
 *        C. 默认（显式全 false）与改造前逐字节相同 —— 固化 HEAD 基线。
 *
 * 判据 B 的提取口径见 colorSpans()：把输出切成「连续同色可见文本段」，
 * 逐段比较颜色 + 起止可见列（相邻同色段会先合并，因此 mergeRuns 的合法
 * 合并不会造成差异）。
 *
 * 保真修复会**故意**改变命中之后的颜色（恢复成应用原来的前景色），所以对
 * singleReset 不能用「spans 完全相同」当判据，改用：
 *   - 纯文本逐字节相等；
 *   - **染色段数不增加**（成本驱动量，见报告的 530–630µs/span）；
 *   - 应用属性/前景色确实被保住（@xterm/headless 真解析器读 cell）。
 */

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')

const loadAddon = () => import('../../client/components/terminal/highlight-addon-local.js')

const RED = '\u001b[31m'
const GREEN = '\u001b[32m'
const CYAN = '\u001b[36m'
const RESET = '\u001b[0m'
// singleReset 的降级恢复序列：只动前景色
const RESTORE_FG = '\u001b[39m'

// eslint-disable-next-line no-control-regex
const SGR_RE = /\u001b\[[0-9;]*m/g
const stripSgr = s => s.replace(SGR_RE, '')

// 命中跨度：连续同色可见文本段（颜色 + 起止可见列）
const colorSpans = (out) => {
  const spans = []
  let col = 0
  let cur = null
  let i = 0
  const sgrLen = (k) => {
    if (out[k] !== '\u001b' || out[k + 1] !== '[') return 0
    let j = k + 2
    while (j < out.length && /[0-9;]/.test(out[j])) j++
    return out[j] === 'm' ? j - k + 1 : 0
  }
  while (i < out.length) {
    const n = sgrLen(i)
    if (n > 0) {
      const code = out.slice(i, i + n)
      cur = (code === RESET || code === RESTORE_FG) ? null : code
      i += n
      continue
    }
    const ch = out[i]
    if (ch === '\r' || ch === '\n') {
      col = 0
      i++
      continue
    }
    if (cur) {
      const last = spans[spans.length - 1]
      if (last && last.color === cur && last.end === col) {
        last.end = col + 1
      } else {
        spans.push({ color: cur, start: col, end: col + 1 })
      }
    }
    col++
    i++
  }
  return spans
}

const corpus = () => {
  const out = []
  for (let i = 0; i < 6; i++) {
    const head = 'ERROR S1 ' + i + ' host 10.1.2.3 WARN sustained '
    out.push(head + 'abcdefghij'.repeat(8).slice(0, Math.max(0, 60 - head.length)) + '\r\n')
  }
  out.push(
    'ERROR10.1.2.3WARN', // 相邻命中（不同色）
    'ERRORERRORERROR', // 相邻命中（同色 → mergeRuns 的机会）
    'nothing to see here', // 无命中行（预筛 / 负缓存的机会）
    '\u001b[1;4;44mERROR bold underline blue-bg tail\r\n', // 应用自带 SGR
    '\u001b[32mgreen text ERROR 10.1.2.3\u001b[0m\r\n',
    '\u001b]0;title with ERROR\u0007ERROR after osc\r\n',
    '\u009b31m C1 csi ERROR\u009b0m\r\n',
    '\u001b7\u001b[0;24r\u001b8\u001b[1A\u001b[J',
    '中文行 ERROR 结束',
    'ERROR ' + 'ERROR '.repeat(40)
  )
  return out
}

const RULES = [
  { keyword: 'ERROR', color: 'red', on: true },
  { keyword: '10\\.1\\.2\\.3', color: 'cyan', on: true },
  { keyword: 'WARN', color: 'green', on: true }
]

// HEAD 基线（改造前的输出，用来固化「显式全关 == 旧行为」）
const ALL_OFF = {
  mergeRuns: false,
  singleReset: false,
  lineCache: false,
  noEscFastPath: false,
  prefilter: false
}

// 交付的默认值：只有保真修复打开
const DEFAULT_FLAGS = { ...ALL_OFF, singleReset: true }

// A/B 单开关：singleReset 必须显式关掉，才能把「这个开关自身的效果」与保真修复分开
const FLAG_SETS = {
  mergeRuns: { ...ALL_OFF, mergeRuns: true },
  lineCache: { ...ALL_OFF, lineCache: true },
  noEscFastPath: { ...ALL_OFF, noEscFastPath: true },
  prefilter: { ...ALL_OFF, prefilter: true },
  allOn: {
    mergeRuns: true,
    singleReset: false,
    lineCache: true,
    noEscFastPath: true,
    prefilter: true
  }
}

// 可控的假终端：验证写包装（回滚、__writeRaw、displayRaw）而不依赖 xterm
const fakeTerminal = (opts = {}) => {
  const term = {
    written: [],
    displayRaw: !!opts.displayRaw,
    failNext: false,
    write (data, cb) {
      if (term.failNext) {
        term.failNext = false
        throw new Error('fake write failure')
      }
      term.written.push(data)
      if (typeof cb === 'function') {
        cb()
      }
    }
  }
  return term
}

describe('默认值与回滚开关', () => {
  test('STREAM_OPT_FLAGS 默认：只有 singleReset（保真修复）打开', async () => {
    const { STREAM_OPT_FLAGS } = await loadAddon()
    assert.deepEqual({ ...STREAM_OPT_FLAGS }, DEFAULT_FLAGS)
  })

  test('不传 streamOptFlags 时行为与显式 singleReset:true 一致', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const a = new KeywordHighlighterAddon(RULES)
    const b = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS })
    for (const text of corpus()) {
      assert.equal(a.highlightChunk(text), b.highlightChunk(text))
    }
    assert.deepEqual({ ...a._opt }, DEFAULT_FLAGS)
  })

  test('显式 singleReset:false = 回滚到 HEAD 行为（每命中 colorCode+text+ESC[0m）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: ALL_OFF })
    const out = addon.highlightChunk('ERROR S1 0 host 10.1.2.3 WARN')
    assert.equal(
      out,
      RED + 'ERROR' + RESET +
      ' S1 0 host ' +
      CYAN + '10.1.2.3' + RESET +
      ' ' +
      GREEN + 'WARN' + RESET
    )
  })

  test('默认输出：命中之间改发 ESC[39m，不再有 full reset', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES)
    const out = addon.highlightChunk('ERROR S1 0 host 10.1.2.3 WARN')
    assert.equal(
      out,
      RED + 'ERROR' + RESTORE_FG +
      ' S1 0 host ' +
      CYAN + '10.1.2.3' + RESTORE_FG +
      ' ' +
      GREEN + 'WARN' + RESTORE_FG
    )
    assert.equal(out.includes(RESET), false)
  })

  test('globalThis.__STREAM_OPT_FLAGS__ 可作为探针注入点，显式 false 压过默认值', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    globalThis.__STREAM_OPT_FLAGS__ = { noEscFastPath: true, singleReset: false }
    try {
      const addon = new KeywordHighlighterAddon(RULES)
      assert.equal(addon._opt.noEscFastPath, true)
      assert.equal(addon._opt.singleReset, false)
      assert.equal(addon._opt.mergeRuns, false)
      // 显式关掉保真修复 ⇒ 输出回到旧行为
      assert.equal(addon.highlightChunk('ERROR tail'), RED + 'ERROR' + RESET + ' tail')
    } finally {
      delete globalThis.__STREAM_OPT_FLAGS__
    }
  })
})

describe('A/B 开关：正确性硬判据（对照 HEAD 基线）', () => {
  for (const [name, flags] of Object.entries(FLAG_SETS)) {
    test(`${name}: 去掉 SGR 后纯文本逐字节相等`, async () => {
      const { KeywordHighlighterAddon } = await loadAddon()
      const base = new KeywordHighlighterAddon(RULES, { streamOptFlags: ALL_OFF })
      const opt = new KeywordHighlighterAddon(RULES, { streamOptFlags: flags })
      for (const text of corpus()) {
        assert.equal(stripSgr(opt.highlightChunk(text)), stripSgr(base.highlightChunk(text)))
      }
    })

    test(`${name}: 命中覆盖（颜色 + 起止列）与旧实现一致`, async () => {
      const { KeywordHighlighterAddon } = await loadAddon()
      const base = new KeywordHighlighterAddon(RULES, { streamOptFlags: ALL_OFF })
      const opt = new KeywordHighlighterAddon(RULES, { streamOptFlags: flags })
      for (const text of corpus()) {
        assert.deepEqual(colorSpans(opt.highlightChunk(text)), colorSpans(base.highlightChunk(text)))
      }
    })

    test(`${name}: 分批喂入（随机切点）后纯文本守恒`, async () => {
      const { KeywordHighlighterAddon } = await loadAddon()
      const text = corpus().join('')
      const opt = new KeywordHighlighterAddon(RULES, { streamOptFlags: flags })
      let outOpt = ''
      let pos = 0
      let step = 7
      while (pos < text.length) {
        const cut = Math.min(text.length, pos + step)
        outOpt += opt.highlightChunk(text.slice(pos, cut))
        pos = cut
        step = (step * 3 + 11) % 97 + 1
      }
      const base = new KeywordHighlighterAddon(RULES, { streamOptFlags: ALL_OFF })
      assert.equal(stripSgr(outOpt), stripSgr(base.highlightChunk(text)))
    })
  }
})

describe('singleReset（B-lite）：命中后恢复应用前景色', () => {
  test('应用没有设过前景色：恢复序列是 ESC[39m（起始态不可知 → 记一次降级）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS })
    assert.equal(addon.highlightChunk('ERROR tail'), RED + 'ERROR' + RESTORE_FG + ' tail')
    assert.equal(addon._stats.fgRestores, 0)
    assert.equal(addon._stats.fgRestoreFallbacks, 1)
  })

  test('看清过 ESC[0m 之后，恢复序列仍是 ESC[39m，且不再计降级', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS })
    addon.highlightChunk('\u001b[0m') // 应用明确把前景色复位成默认
    assert.equal(addon._fgUnknown, false)
    assert.equal(addon.highlightChunk('ERROR tail'), RED + 'ERROR' + RESTORE_FG + ' tail')
    assert.equal(addon._stats.fgRestores, 0)
    assert.equal(addon._stats.fgRestoreFallbacks, 0)
  })

  test('应用设了命名色前景：按原始参数串重放（\u001b[32m）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS })
    const out = addon.highlightChunk('\u001b[32mERROR tail-green')
    assert.equal(out, GREEN + RED + 'ERROR' + GREEN + ' tail-green')
    assert.equal(addon._stats.fgRestores, 1)
    assert.equal(addon._stats.fgRestoreFallbacks, 0)
  })

  test('应用设了 256 色前景：重放 38;5;n（不是量化后的颜色）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS })
    const out = addon.highlightChunk('\u001b[38;5;196mERROR tail-256')
    assert.ok(out.endsWith('\u001b[38;5;196m tail-256'), out)
  })

  test('应用设了真彩色前景：重放 38;2;r;g;b 原样参数串', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS })
    const out = addon.highlightChunk('\u001b[38;2;10;200;30mERROR tail-truecolor')
    assert.ok(out.endsWith('\u001b[38;2;10;200;30m tail-truecolor'), out)
  })

  test('前景色被 ESC[0m 清空后不再重放旧的色值', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS })
    addon.highlightChunk('\u001b[32m')
    addon.highlightChunk('\u001b[0m')
    const out = addon.highlightChunk('ERROR tail')
    assert.equal(out, RED + 'ERROR' + RESTORE_FG + ' tail')
  })

  test('ESC[39m / RIS(ESC c) / DECSTR(ESC[!p) 都把前景色归为默认', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    for (const resetSeq of ['\u001b[39m', '\u001bc', '\u001b[!p']) {
      const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS })
      addon.highlightChunk('\u001b[35m')
      addon.highlightChunk(resetSeq)
      const out = addon.highlightChunk('ERROR tail')
      assert.equal(out, RED + 'ERROR' + RESTORE_FG + ' tail', resetSeq)
    }
  })

  test('DECSC/DECRC 之后状态置为不可知：退回 ESC[39m 并记降级计数', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS })
    addon.highlightChunk('\u001b[32m')
    assert.equal(addon._fgParams, '32')
    addon.highlightChunk('\u001b7') // 保存光标/属性
    assert.equal(addon._fgUnknown, true)
    const out = addon.highlightChunk('ERROR tail')
    assert.equal(out, RED + 'ERROR' + RESTORE_FG + ' tail')
    assert.equal(addon._stats.fgRestoreFallbacks, 1)
  })

  test('默认启动态是「不可知」（attach 中段 replay 看不到历史）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS })
    assert.equal(addon._fgUnknown, true)
    const out = addon.highlightChunk('ERROR tail')
    assert.equal(out, RED + 'ERROR' + RESTORE_FG + ' tail')
    assert.equal(addon._stats.fgRestoreFallbacks, 1)
  })

  test('相邻命中不重复发恢复序列（下一个色码直接覆盖）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS })
    const out = addon.highlightChunk('ERRORWARN')
    assert.equal(out, RED + 'ERROR' + GREEN + 'WARN' + RESTORE_FG)
  })

  test('SGR 数量：有间隔时省不掉（仍 6 个），相邻命中才省（4 → 3）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const base = new KeywordHighlighterAddon(RULES, { streamOptFlags: ALL_OFF })
    const opt = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS })
    const count = s => (s.match(SGR_RE) || []).length
    assert.equal(count(base.highlightChunk('ERROR S1 0 host 10.1.2.3 WARN')), 6)
    assert.equal(count(opt.highlightChunk('ERROR S1 0 host 10.1.2.3 WARN')), 6)
    assert.equal(count(base.highlightChunk('ERRORWARN')), 4)
    assert.equal(count(opt.highlightChunk('ERRORWARN')), 3)
  })

  test('前景色状态跨 write 持续（第一条只设色、第二条才出命中）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const term = fakeTerminal()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS })
    addon.activate(term)
    term.write('\u001b[32m')
    term.write('ERROR tail')
    assert.equal(term.written[1], RED + 'ERROR' + GREEN + ' tail')
    addon.dispose()
  })

  test('__writeRaw 通道虽然不染色，但必须同步前景色状态', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const term = fakeTerminal()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS })
    addon.activate(term)
    term.write('\u001b[35m')
    term.__writeRaw('\u001b[36m') // 兜底通道：xterm 会解释其中的 SGR
    term.write('ERROR tail')
    assert.equal(term.written[2], RED + 'ERROR' + CYAN + ' tail')
    addon.dispose()
  })

  test('displayRaw 模式不更新状态（ESC 被转成可见字符，xterm 不解释）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const term = fakeTerminal({ displayRaw: true })
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS })
    addon.activate(term)
    term.write('\u001b[32mERROR')
    assert.equal(addon._fgUnknown, true)
    assert.equal(addon._fgParams, null)
    term.displayRaw = false
    term.write('ERROR tail')
    assert.equal(term.written[1], RED + 'ERROR' + RESTORE_FG + ' tail')
    addon.dispose()
  })

  test('写出失败时前景色状态与暂存一起回滚（attach FIFO 会重发同一份 data）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const term = fakeTerminal()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS })
    addon.activate(term)
    term.write('\u001b[32m')
    assert.equal(addon._fgParams, '32')
    term.failNext = true
    assert.throws(() => term.write('\u001b[35m'), /fake write failure/)
    // 回滚：仍然是 32，不是 35
    assert.equal(addon._fgParams, '32')
    term.write('ERROR tail')
    assert.equal(term.written[1], RED + 'ERROR' + GREEN + ' tail')
    addon.dispose()
  })

  test('非字符串写入（二进制）把状态置为不可知', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const term = fakeTerminal()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS })
    addon.activate(term)
    term.write('\u001b[32m')
    addon.terminal.write(new Uint8Array([27, 91, 51, 53, 109]))
    assert.equal(addon._fgUnknown, true)
    addon.dispose()
  })

  test('lineCache 与保真修复不共存（缓存会跳过状态推进）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const withFix = new KeywordHighlighterAddon(RULES, { streamOptFlags: { lineCache: true } })
    assert.equal(withFix._lineCache, null)
    const rollback = new KeywordHighlighterAddon(RULES, {
      streamOptFlags: { lineCache: true, singleReset: false }
    })
    assert.ok(rollback._lineCache instanceof Map)
  })

  test('A7 回归：应用的 bold/underline/背景色在命中后全部保住', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    let Headless
    try {
      Headless = await import('@xterm/headless')
    } catch (e) {
      return // 解析器不可用时不阻塞套件
    }
    const Terminal = Headless.Terminal || (Headless.default && Headless.default.Terminal)
    const cellOf = async (text, col) => {
      const term = new Terminal({ cols: 90, rows: 3, scrollback: 10, allowProposedApi: true })
      await new Promise(resolve => term.write(text, resolve))
      const cell = term.buffer.active.getLine(0).getCell(col)
      return {
        bold: !!cell.isBold(),
        underline: !!cell.isUnderline(),
        bgDefault: cell.isBgDefault(),
        fgDefault: cell.isFgDefault(),
        fg: cell.getFgColor()
      }
    }
    const line = '\u001b[1;4;44mERROR bold-underline-bluebg tail'
    const baseOut = new KeywordHighlighterAddon(RULES, { streamOptFlags: ALL_OFF }).highlightChunk(line)
    const optOut = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS }).highlightChunk(line)

    // 旧行为：full reset 把应用设置的 bold/underline/背景色全清掉（A7b 之前的状态）
    assert.deepEqual(await cellOf(baseOut, 30), {
      bold: false, underline: false, bgDefault: true, fgDefault: true, fg: -1
    })
    // B-lite：三个属性都保住（前景色本行未设，仍是默认）
    assert.deepEqual(await cellOf(optOut, 30), {
      bold: true, underline: true, bgDefault: false, fgDefault: true, fg: -1
    })
  })

  test('A7 回归：应用的前景色在命中之后仍是它设的颜色（旧行为会掉回默认）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    let Headless
    try {
      Headless = await import('@xterm/headless')
    } catch (e) {
      return
    }
    const Terminal = Headless.Terminal || (Headless.default && Headless.default.Terminal)
    const fgOf = async (text, col) => {
      const term = new Terminal({ cols: 90, rows: 3, scrollback: 10, allowProposedApi: true })
      await new Promise(resolve => term.write(text, resolve))
      const cell = term.buffer.active.getLine(0).getCell(col)
      return { fgDefault: cell.isFgDefault(), fg: cell.getFgColor() }
    }
    const line = '\u001b[36mERROR tail-cyan'
    const baseOut = new KeywordHighlighterAddon(RULES, { streamOptFlags: ALL_OFF }).highlightChunk(line)
    const optOut = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS }).highlightChunk(line)

    // 旧行为：命中之后的文本掉回默认前景色
    assert.deepEqual(await fgOf(baseOut, 9), { fgDefault: true, fg: -1 })
    // B-lite：仍然是应用设的 cyan(6)
    assert.deepEqual(await fgOf(optOut, 9), { fgDefault: false, fg: 6 })
    // 命中本身仍是关键字色（红）
    assert.equal((await fgOf(optOut, 1)).fg, 1)
  })
})

describe('硬判据：保真修复的染色段成本', () => {
  /**
   * 结论（实测，务必读懂再改判据）：
   *   - 应用没设前景色的行（S1 性能语料就是这类）：span 数**严格不变**；
   *   - 应用设了非默认前景色、且命中之后还有文本的行：**每处「命中后带尾文本」
   *     增加 1 个染色段**。这不是浪费：旧实现用 ESC[0m 把尾文本压成默认色，
   *     修复后尾文本恢复成应用本来的颜色，本来就是一个染色段。
   * 所以判据拆成两条：无色语料严格相等；有色语料增量 ≤ 命中数，且逐格颜色
   * 与应用意图一致（见 A7 回归用例）。
   */
  const PLAIN = [
    'ERROR S1 0 host 10.1.2.3 WARN sustained aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\r\n',
    'ERROR tail-plain\r\n',
    'nothing to see here\r\n'
  ]
  const COLORED = [
    '\u001b[32mERROR green-line tail \u001b[0m\r\n',
    '\u001b[38;2;10;200;30mERROR truecolor tail\u001b[0m\r\n',
    '\u001b[01;34mdir\u001b[0m  \u001b[01;32mscript.sh\u001b[0m  ERROR\u001b[0m\r\n',
    '\u001b[36m10.1.2.3 link ERROR\u001b[0m\r\n'
  ]

  test('无色语料：span 数与旧实现严格相等（S1 性能口径不受影响）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    for (const line of PLAIN) {
      const base = new KeywordHighlighterAddon(RULES, { streamOptFlags: ALL_OFF }).highlightChunk(line)
      const opt = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS }).highlightChunk(line)
      assert.equal(stripSgr(opt), stripSgr(base), line)
      assert.equal(colorSpans(opt).length, colorSpans(base).length, line)
    }
  })

  test('有色语料：span 增量 ≤ 命中数（增量是「把尾文本还原成应用颜色」的代价）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    for (const line of COLORED) {
      const base = new KeywordHighlighterAddon(RULES, { streamOptFlags: ALL_OFF }).highlightChunk(line)
      const opt = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS }).highlightChunk(line)
      assert.equal(stripSgr(opt), stripSgr(base), line)
      const nb = colorSpans(base).length
      const no = colorSpans(opt).length
      const hits = colorSpans(base).filter(s => s.color === RED || s.color === CYAN || s.color === GREEN).length
      assert.ok(no - nb <= hits, line + ' 增量 ' + (no - nb) + ' > 命中数 ' + hits)
    }
  })

  test('已知代价：命中之后带尾文本时 +1 段（旧实现把尾文本压成默认色）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const line = '\u001b[32mERROR tail-green\r\n'
    const base = new KeywordHighlighterAddon(RULES, { streamOptFlags: ALL_OFF }).highlightChunk(line)
    const opt = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS }).highlightChunk(line)
    assert.equal(colorSpans(base).length, 1) // 只有红色命中；尾文本被 0m 压成默认色
    assert.equal(colorSpans(opt).length, 2) // 红色命中 + 应用本来的绿色尾文本
    assert.deepEqual(colorSpans(opt).map(s => s.color), [RED, GREEN])
  })

  test('命中之后没有尾文本时不增加段数', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const line = '\u001b[32mERROR\u001b[0m\r\n'
    const base = new KeywordHighlighterAddon(RULES, { streamOptFlags: ALL_OFF }).highlightChunk(line)
    const opt = new KeywordHighlighterAddon(RULES, { streamOptFlags: DEFAULT_FLAGS }).highlightChunk(line)
    assert.equal(colorSpans(opt).length, colorSpans(base).length)
  })
})

describe('mergeRuns：同色相邻命中合并成一段', () => {
  test('连续同色命中只发一个色码，视觉覆盖不变', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { ...ALL_OFF, mergeRuns: true } })
    const out = addon.highlightChunk('ERRORERRORERROR')
    assert.equal(out, RED + 'ERRORERRORERROR' + RESET)
    assert.equal(colorSpans(out).length, 1)
    assert.deepEqual(colorSpans(out)[0], { color: RED, start: 0, end: 15 })
  })

  test('间隔文本仍是默认色（合并不会跨间隔）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { ...ALL_OFF, mergeRuns: true } })
    const out = addon.highlightChunk('ERROR ERROR')
    assert.equal(out, RED + 'ERROR' + RESET + ' ' + RED + 'ERROR' + RESET)
  })

  test('不同色相邻命中不会被合并（颜色不同）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { ...ALL_OFF, mergeRuns: true } })
    const out = addon.highlightChunk('ERRORWARN')
    assert.deepEqual(colorSpans(out).map(s => s.color), [RED, GREEN])
  })
})

describe('lineCache：行级内容缓存', () => {
  test('同一条重复行命中缓存且输出一致；无命中行也走负缓存', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { ...ALL_OFF, lineCache: true } })
    const line = 'ERROR S1 0 host 10.1.2.3 WARN'
    const plain = 'nothing to see here'
    const first = addon.highlightChunk(line)
    const second = addon.highlightChunk(line)
    assert.equal(first, second)
    assert.equal(addon.highlightChunk(plain), plain)
    assert.equal(addon.highlightChunk(plain), plain)
    assert.equal(addon._stats.cacheHits, 2)
    assert.equal(addon._stats.cacheMisses, 2)
  })

  test('跨行片段不进缓存（可能有跨 \\n 的命中）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { ...ALL_OFF, lineCache: true } })
    addon.highlightChunk('ERROR a\r\nWARN b\r\n')
    addon.highlightChunk('ERROR a\r\nWARN b\r\n')
    assert.equal(addon._stats.cacheHits, 0)
    assert.equal(addon._lineCache.size, 0)
  })

  test('update(新规则) 后缓存作废，不会回放旧染色', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { ...ALL_OFF, lineCache: true } })
    const line = 'ERROR plain'
    assert.equal(addon.highlightChunk(line), RED + 'ERROR' + RESET + ' plain')
    addon.update([{ keyword: 'plain', color: 'green', on: true }])
    assert.equal(addon.highlightChunk(line), 'ERROR ' + GREEN + 'plain' + RESET)
  })

  test('LRU 上限 2000 条', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { ...ALL_OFF, lineCache: true } })
    for (let i = 0; i < 2100; i++) {
      addon.highlightChunk('ERROR line ' + i)
    }
    assert.equal(addon._lineCache.size, 2000)
    assert.equal(addon._lineCache.has(addon._lineCacheKey('ERROR line 2099')), true)
    assert.equal(addon._lineCache.has(addon._lineCacheKey('ERROR line 0')), false)
  })

  test('超长行（> 1024 字符）不进缓存', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { ...ALL_OFF, lineCache: true } })
    addon.highlightChunk('ERROR ' + 'x'.repeat(2000))
    assert.equal(addon._lineCache.size, 0)
  })
})

describe('noEscFastPath：无 ESC 时跳过切分正则', () => {
  test('纯文本走快路径，输出与旧实现一致', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const base = new KeywordHighlighterAddon(RULES, { streamOptFlags: ALL_OFF })
    const opt = new KeywordHighlighterAddon(RULES, { streamOptFlags: { ...ALL_OFF, noEscFastPath: true } })
    const line = 'ERROR S1 0 host 10.1.2.3 WARN'
    assert.equal(opt.highlightChunk(line), base.highlightChunk(line))
    assert.equal(opt._stats.fastPath, 1)
  })

  test('含 ESC / C1 控制符时不走快路径', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const opt = new KeywordHighlighterAddon(RULES, { streamOptFlags: { ...ALL_OFF, noEscFastPath: true } })
    opt.highlightChunk('\u001b[32mERROR\u001b[0m')
    opt.highlightChunk('\u009b31mERROR')
    assert.equal(opt._stats.fastPath, 0)
  })

  test('OSC 负载里的关键字仍不被染色（切分语义不变）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const opt = new KeywordHighlighterAddon(RULES, { streamOptFlags: { ...ALL_OFF, noEscFastPath: true } })
    assert.equal(opt.highlightChunk('\u001b]0;ERROR title\u0007'), '\u001b]0;ERROR title\u0007')
  })
})

describe('prefilter：首字符预筛', () => {
  test('无命中行跳过扫描，输出不变', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { ...ALL_OFF, prefilter: true } })
    const line = 'xyz only; abc'
    assert.equal(addon.highlightChunk(line), line)
    assert.equal(addon._stats.prefilterSkips, 1)
  })

  test('有小写命中字符的行不会被误跳过（i 标志同口径）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const base = new KeywordHighlighterAddon(RULES, { streamOptFlags: ALL_OFF })
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { ...ALL_OFF, prefilter: true } })
    for (const line of ['error lower', 'warn lower', '10.1.2.3 ip', 'no hit']) {
      assert.equal(addon.highlightChunk(line), base.highlightChunk(line))
    }
  })

  test('规则首字符不确定时预筛自动关闭（\\d / \\w / 分组开头）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(
      [{ keyword: '\\d+%', color: 'cyan', on: true }],
      { streamOptFlags: { ...ALL_OFF, prefilter: true } }
    )
    assert.equal(addon._firstChars, null)
    assert.equal(addon.highlightChunk('load 87% ok'), 'load ' + CYAN + '87%' + RESET + ' ok')
  })

  test('字面量首字符的规则可用预筛，且命中一个不漏', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { ...ALL_OFF, prefilter: true } })
    assert.equal(addon._firstChars instanceof Set, true)
    const out = addon.highlightChunk('ERROR 10.1.2.3 WARN')
    assert.deepEqual(colorSpans(out).map(s => s.start), [0, 6, 15])
  })
})

describe('覆盖率闸与开关共存', () => {
  test('coverageGate 仍按物理行裁决（开闸后与旧实现一致）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const rules = [
      { keyword: 'ERROR', color: '#ff5555', on: true },
      { keyword: '[a-z]+/[a-z]+/[a-z]+', color: 'cyan', on: true, tier: 'structure' }
    ]
    const line = 'abc/def/ghi jkl/mno/pqr stu/vwx/yz1 ERROR'
    const base = new KeywordHighlighterAddon(rules, { coverageGate: true, streamOptFlags: ALL_OFF })
    const opt = new KeywordHighlighterAddon(rules, { coverageGate: true, streamOptFlags: FLAG_SETS.allOn })
    const a = base.highlightChunk(line)
    const b = opt.highlightChunk(line)
    assert.deepEqual(colorSpans(b), colorSpans(a))
    assert.equal(stripSgr(b), stripSgr(a))
  })

  test('开闸 + 保真修复：纯文本与命中跨度不变，span 增量 ≤ 命中数', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const rules = [
      { keyword: 'ERROR', color: '#ff5555', on: true },
      { keyword: '[a-z]+/[a-z]+/[a-z]+', color: 'cyan', on: true, tier: 'structure' }
    ]
    const line = '\u001b[33mabc/def/ghi jkl/mno/pqr stu/vwx/yz1 ERROR\u001b[0m'
    const base = new KeywordHighlighterAddon(rules, { coverageGate: true, streamOptFlags: ALL_OFF })
    const opt = new KeywordHighlighterAddon(rules, { coverageGate: true, streamOptFlags: DEFAULT_FLAGS })
    const a = base.highlightChunk(line)
    const b = opt.highlightChunk(line)
    assert.equal(stripSgr(b), stripSgr(a))
    // 命中跨度（只看规则色的段）必须一致；黄底文本段会被保真修复拆开，不参与比较
    const hitSpans = out => colorSpans(out)
      .filter(s => s.color === '\u001b[38;2;255;85;85m' || s.color === CYAN)
      .map(s => [s.start, s.end])
    assert.deepEqual(hitSpans(b), hitSpans(a))
    assert.ok(colorSpans(b).length - colorSpans(a).length <= hitSpans(a).length)
  })
})
