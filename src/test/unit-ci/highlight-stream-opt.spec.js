/**
 * stream 轨 A/B 开关（STREAM_OPT_FLAGS）的行为与正确性护栏。
 *
 * 背景：doc/highlight-stream-opt-ab-report.md 要对 5 个候选优化做 A/B，
 * 每个候选都必须先过这里的硬判据，否则该优化作废（不进组合）：
 *   A. 去掉 SGR 后的纯文本逐字节相等；
 *   B. 命中覆盖（命中数、起止列）与当前实现一致；
 *   C. 应用自带的 SGR 状态（bold/underline/背景色）不被破坏；
 *   D. 默认（全 false）与改造前逐字节相同 —— 固化基线，保证默认行为不变。
 *
 * 判据 B 的提取口径见 colorSpans()：把输出切成「连续同色可见文本段」，
 * 逐段比较颜色 + 起止可见列（相邻同色段会先合并，因此 mergeRuns 的合法
 * 合并不会造成差异）。
 */

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')

const loadAddon = () => import('../../client/components/terminal/highlight-addon.js')

const RED = '\u001b[31m'
const GREEN = '\u001b[32m'
const CYAN = '\u001b[36m'
const RESET = '\u001b[0m'
// singleReset 的恢复序列：只动前景色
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

const FLAG_SETS = {
  mergeRuns: { mergeRuns: true },
  singleReset: { singleReset: true },
  lineCache: { lineCache: true },
  noEscFastPath: { noEscFastPath: true },
  prefilter: { prefilter: true },
  allOn: {
    mergeRuns: true,
    singleReset: true,
    lineCache: true,
    noEscFastPath: true,
    prefilter: true
  }
}

const ALL_OFF = {
  mergeRuns: false,
  singleReset: false,
  lineCache: false,
  noEscFastPath: false,
  prefilter: false
}

describe('stream 轨 A/B 开关：默认行为不变', () => {
  test('STREAM_OPT_FLAGS 默认全 false（A/B 专用，不改变默认行为）', async () => {
    const { STREAM_OPT_FLAGS } = await loadAddon()
    assert.deepEqual({ ...STREAM_OPT_FLAGS }, ALL_OFF)
  })

  test('不传 streamOptFlags 时行为与显式全 false 一致', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const a = new KeywordHighlighterAddon(RULES)
    const b = new KeywordHighlighterAddon(RULES, { streamOptFlags: ALL_OFF })
    for (const text of corpus()) {
      assert.equal(a.highlightChunk(text), b.highlightChunk(text))
    }
    assert.deepEqual({ ...a._opt }, ALL_OFF)
  })

  test('S1 行：默认输出仍是「每命中 colorCode+text+ESC[0m」', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES)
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

  test('globalThis.__STREAM_OPT_FLAGS__ 可作为探针注入点', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    globalThis.__STREAM_OPT_FLAGS__ = { noEscFastPath: true }
    try {
      const addon = new KeywordHighlighterAddon(RULES)
      assert.equal(addon._opt.noEscFastPath, true)
      assert.equal(addon._opt.mergeRuns, false)
    } finally {
      delete globalThis.__STREAM_OPT_FLAGS__
    }
  })
})

describe('stream 轨 A/B 开关：正确性硬判据', () => {
  for (const [name, flags] of Object.entries(FLAG_SETS)) {
    test(`${name}: 去掉 SGR 后纯文本逐字节相等`, async () => {
      const { KeywordHighlighterAddon } = await loadAddon()
      const base = new KeywordHighlighterAddon(RULES, { streamOptFlags: ALL_OFF })
      const opt = new KeywordHighlighterAddon(RULES, { streamOptFlags: flags })
      for (const text of corpus()) {
        assert.equal(stripSgr(opt.highlightChunk(text)), stripSgr(base.highlightChunk(text)))
      }
    })

    test(`${name}: 命中覆盖（颜色 + 起止列）与默认实现一致`, async () => {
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

describe('mergeRuns：同色相邻命中合并成一段', () => {
  test('连续同色命中只发一个色码，视觉覆盖不变', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { mergeRuns: true } })
    const out = addon.highlightChunk('ERRORERRORERROR')
    assert.equal(out, RED + 'ERRORERRORERROR' + RESET)
    assert.equal(colorSpans(out).length, 1)
    assert.deepEqual(colorSpans(out)[0], { color: RED, start: 0, end: 15 })
  })

  test('间隔文本仍是默认色（合并不会跨间隔）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { mergeRuns: true } })
    const out = addon.highlightChunk('ERROR ERROR')
    assert.equal(out, RED + 'ERROR' + RESET + ' ' + RED + 'ERROR' + RESET)
  })

  test('不同色相邻命中不会被合并（颜色不同）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { mergeRuns: true } })
    const out = addon.highlightChunk('ERRORWARN')
    assert.deepEqual(colorSpans(out).map(s => s.color), [RED, GREEN])
  })
})

describe('singleReset：不再发 full reset', () => {
  test('间隔处只恢复前景色（ESC[39m），不再是 ESC[0m', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { singleReset: true } })
    const out = addon.highlightChunk('ERROR tail')
    assert.equal(out, RED + 'ERROR' + RESTORE_FG + ' tail')
    assert.equal(out.includes(RESET), false)
  })

  test('相邻命中不重复发恢复序列（下一个色码直接覆盖）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { singleReset: true } })
    const out = addon.highlightChunk('ERRORWARN')
    assert.equal(out, RED + 'ERROR' + GREEN + 'WARN' + RESTORE_FG)
  })

  test('SGR 数量：有间隔时省不掉（仍 6 个），相邻命中才省（4 → 3）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const base = new KeywordHighlighterAddon(RULES, { streamOptFlags: ALL_OFF })
    const opt = new KeywordHighlighterAddon(RULES, { streamOptFlags: { singleReset: true } })
    const count = s => (s.match(SGR_RE) || []).length
    // 有间隔的命中之间必须恢复前景色，所以 singleReset 在 S1 这类语料上没有收益
    assert.equal(count(base.highlightChunk('ERROR S1 0 host 10.1.2.3 WARN')), 6)
    assert.equal(count(opt.highlightChunk('ERROR S1 0 host 10.1.2.3 WARN')), 6)
    // 相邻命中才省一次恢复
    assert.equal(count(base.highlightChunk('ERRORWARN')), 4)
    assert.equal(count(opt.highlightChunk('ERRORWARN')), 3)
  })

  test('应用自带的 bold/underline/背景色在命中后保留（默认实现会清掉 = 保真缺陷）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    let Headless
    try {
      Headless = await import('@xterm/headless')
    } catch (e) {
      return // 解析器不可用时不阻塞套件
    }
    const Terminal = Headless.Terminal || (Headless.default && Headless.default.Terminal)
    const attrsOf = async (text) => {
      const term = new Terminal({ cols: 60, rows: 3, scrollback: 10, allowProposedApi: true })
      await new Promise(resolve => term.write(text, resolve))
      const cell = term.buffer.active.getLine(0).getCell(20) // 命中之后的 tail 文本
      return {
        bold: !!cell.isBold(),
        underline: !!cell.isUnderline(),
        bgDefault: cell.isBgDefault()
      }
    }
    const line = '\u001b[1;4;44mERROR bold-underline-bluebg tail'
    const baseOut = new KeywordHighlighterAddon(RULES, { streamOptFlags: ALL_OFF }).highlightChunk(line)
    const optOut = new KeywordHighlighterAddon(RULES, { streamOptFlags: { singleReset: true } }).highlightChunk(line)

    const baseAttrs = await attrsOf(baseOut)
    const optAttrs = await attrsOf(optOut)
    // 默认实现：full reset 把应用设置的三个属性全清掉（这就是要修的保真缺陷）
    assert.deepEqual(baseAttrs, { bold: false, underline: false, bgDefault: true })
    // singleReset：只动前景色，三个属性都保住
    assert.deepEqual(optAttrs, { bold: true, underline: true, bgDefault: false })
  })
})

describe('lineCache：行级内容缓存', () => {
  test('同一条重复行命中缓存且输出一致；无命中行也走负缓存', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { lineCache: true } })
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
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { lineCache: true } })
    addon.highlightChunk('ERROR a\r\nWARN b\r\n')
    addon.highlightChunk('ERROR a\r\nWARN b\r\n')
    assert.equal(addon._stats.cacheHits, 0)
    assert.equal(addon._lineCache.size, 0)
  })

  test('update(新规则) 后缓存作废，不会回放旧染色', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { lineCache: true } })
    const line = 'ERROR plain'
    assert.equal(addon.highlightChunk(line), RED + 'ERROR' + RESET + ' plain')
    addon.update([{ keyword: 'plain', color: 'green', on: true }])
    assert.equal(addon.highlightChunk(line), 'ERROR ' + GREEN + 'plain' + RESET)
  })

  test('LRU 上限 2000 条', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { lineCache: true } })
    for (let i = 0; i < 2100; i++) {
      addon.highlightChunk('ERROR line ' + i)
    }
    assert.equal(addon._lineCache.size, 2000)
    // 最近写入的仍在缓存里，最早的已被淘汰
    assert.equal(addon._lineCache.has(addon._lineCacheKey('ERROR line 2099')), true)
    assert.equal(addon._lineCache.has(addon._lineCacheKey('ERROR line 0')), false)
  })

  test('超长行（> 1024 字符）不进缓存', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { lineCache: true } })
    addon.highlightChunk('ERROR ' + 'x'.repeat(2000))
    assert.equal(addon._lineCache.size, 0)
  })
})

describe('noEscFastPath：无 ESC 时跳过切分正则', () => {
  test('纯文本走快路径，输出与默认一致', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const base = new KeywordHighlighterAddon(RULES, { streamOptFlags: ALL_OFF })
    const opt = new KeywordHighlighterAddon(RULES, { streamOptFlags: { noEscFastPath: true } })
    const line = 'ERROR S1 0 host 10.1.2.3 WARN'
    assert.equal(opt.highlightChunk(line), base.highlightChunk(line))
    assert.equal(opt._stats.fastPath, 1)
  })

  test('含 ESC / C1 控制符时不走快路径', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const opt = new KeywordHighlighterAddon(RULES, { streamOptFlags: { noEscFastPath: true } })
    opt.highlightChunk('\u001b[32mERROR\u001b[0m')
    opt.highlightChunk('\u009b31mERROR')
    assert.equal(opt._stats.fastPath, 0)
  })

  test('OSC 负载里的关键字仍不被染色（切分语义不变）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const opt = new KeywordHighlighterAddon(RULES, { streamOptFlags: { noEscFastPath: true } })
    assert.equal(opt.highlightChunk('\u001b]0;ERROR title\u0007'), '\u001b]0;ERROR title\u0007')
  })
})

describe('prefilter：首字符预筛', () => {
  test('无命中行跳过扫描，输出不变', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { prefilter: true } })
    // 不含 E/1/W（大小写）的行：预筛必须整段跳过
    const line = 'xyz only; abc'
    assert.equal(addon.highlightChunk(line), line)
    assert.equal(addon._stats.prefilterSkips, 1)
  })

  test('有小写命中字符的行不会被误跳过（i 标志同口径）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const base = new KeywordHighlighterAddon(RULES, { streamOptFlags: ALL_OFF })
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { prefilter: true } })
    for (const line of ['error lower', 'warn lower', '10.1.2.3 ip', 'no hit']) {
      assert.equal(addon.highlightChunk(line), base.highlightChunk(line))
    }
  })

  test('规则首字符不确定时预筛自动关闭（\\d / \\w / 分组开头）', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(
      [{ keyword: '\\d+%', color: 'cyan', on: true }],
      { streamOptFlags: { prefilter: true } }
    )
    assert.equal(addon._firstChars, null)
    assert.equal(addon.highlightChunk('load 87% ok'), 'load ' + CYAN + '87%' + RESET + ' ok')
  })

  test('字面量首字符的规则可用预筛，且命中一个不漏', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: { prefilter: true } })
    assert.equal(addon._firstChars instanceof Set, true)
    const out = addon.highlightChunk('ERROR 10.1.2.3 WARN')
    assert.deepEqual(colorSpans(out).map(s => s.start), [0, 6, 15])
  })
})

describe('覆盖率闸与开关共存', () => {
  test('coverageGate 仍按物理行裁决（开闸后与默认实现一致）', async () => {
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
})
