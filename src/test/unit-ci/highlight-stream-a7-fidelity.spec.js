/**
 * A7 保真复核：stream 轨「命中后恢复应用前景色」的独立验收用例
 *
 * 这份用例是**独立复核**用的，判据不是从实现里抄的，而是从需求反推的一个与实现无关的
 * 预言机（oracle）：
 *
 *   同一个字节流喂两台终端 ——
 *     A（参照）：原样喂，不经过高亮 addon → 这就是「应用本来要的渲染结果」；
 *     B（被测）：先过 addon.highlightChunk()，再喂 → 这是用户实际看到的结果。
 *   然后逐 cell 比对属性：
 *     - **命中范围之外**（tail）必须与参照**完全一致**（fg 的色域+取值、bg、bold、underline）；
 *     - **命中范围之内**只允许 fg 变成高亮色，其余三个属性必须与参照一致。
 *
 * 为什么不用「比对输出的 SGR 字符串」做判据：那等于把实现的编码方式当成需求。
 * 用 cell 属性做判据，实现怎么拼 SGR 都可以，只要屏幕上对。
 *
 * 属性口径（都是 xterm 的 Cell API，与 addon 内部表示无关）：
 *   fg/bg = `default` | `pal:<0-255>` | `rgb:<打包值>`（rgb 解包见 rgb()）
 *   bold/underline = 布尔
 * 注意 `pal:6` 与 `rgb:*` 是**不同色域**：把 truecolor 写成最接近的调色板色也算错，
 * 因为应用要的是原值，屏幕上是另一个颜色。
 *
 * 红→绿纪律：本文件在「修复前」的 addon 上应当**红**（HEAD 每命中发 ESC[0m，
 * 会把 fg/bold/underline/bg 全清掉），在「修复后」的 addon 上应当**绿**。
 * 用环境变量切换被测模块：
 *   A7_ADDON_MODULE=<绝对路径或相对本文件的路径>   默认 = 工作区实现
 *   A7_BASELINE_MODULE=<绝对路径>                  可选，修复前实现，用于 span 数对比
 *
 * 运行：
 *   node src/build/bin/test-unit-ci.js src/test/unit-ci/highlight-stream-a7-fidelity.spec.js
 *   A7_ADDON_MODULE=/tmp/a7-baseline/highlight-addon-head.mjs \
 *     node src/build/bin/test-unit-ci.js src/test/unit-ci/highlight-stream-a7-fidelity.spec.js
 *
 * 修复前模块的物化方式（A7-7 与 A7-R 依赖它，缺省时这两条会显式 skip 而不是假绿）：
 *   A7_BASELINE_MODULE 已设置时直接用；
 *   否则 spec 会自动从 git 物化（见下方 ensureBaseline），git 不可用（浅克隆/非仓库）才 skip。
 * 手动物化（与 ensureBaseline 等价）：
 *   mkdir -p /tmp/a7-baseline
 *   git show <A7_BASELINE_SHA>:src/client/components/terminal/highlight-addon.js \
 *     | sed "s#'\\\.\\\./\\\./common/#'$(pwd)/src/client/common/#g" \
 *     > /tmp/a7-baseline/highlight-addon-pre-a7.mjs
 */
const { describe, test } = require('node:test')
const assert = require('node:assert/strict')

const ADDON_MODULE = process.env.A7_ADDON_MODULE || '../../client/components/terminal/highlight-addon-local.js'
const loadAddon = () => import(ADDON_MODULE)

// 修复前（每命中发 ESC[0m）的 addon 钉死在这个提交上。
// ★ 抬这个 sha 必须先确认新 sha 确实是「修复前」实现，并重跑 A7-R 用真基线复核，
//   否则 A7-7/A7-R 会退化成「修后实现跟自己比」的空断言。
const A7_BASELINE_SHA = '5ea16b3a'

// 自动物化修复前实现：git show 钉死的 sha → 把 '../../common/' 相对导入改写成绝对路径 →
// 写入 os.tmpdir() 独立目录。失败（非仓库/浅克隆/sha 不存在）返回 null，由调用方显式 skip。
let _baselineModule = null
let _baselineTried = false
const ensureBaseline = async () => {
  if (process.env.A7_BASELINE_MODULE) return process.env.A7_BASELINE_MODULE
  if (_baselineTried) return _baselineModule
  _baselineTried = true
  try {
    const { execFileSync } = require('node:child_process')
    const os = require('node:os')
    const path = require('node:path')
    const fs = require('node:fs')
    const here = path.dirname(__filename)
    const root = path.resolve(here, '../../..')
    const clientCommon = path.join(root, 'src/client/common')
    const src = execFileSync('git', ['-C', root, 'show', `${A7_BASELINE_SHA}:src/client/components/terminal/highlight-addon.js`], { encoding: 'utf8' })
    const out = src.replaceAll("'../../common/", `'${clientCommon}/`)
    const dir = path.join(os.tmpdir(), 'a7-baseline-' + A7_BASELINE_SHA)
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'highlight-addon-pre-a7.mjs')
    fs.writeFileSync(file, out)
    _baselineModule = file
  } catch (e) {
    _baselineModule = null
  }
  return _baselineModule
}

// 规则集合：命中 "ERROR"（红）/ "WARN"（黄）。故意不带反斜杠、不依赖其它档位。
const RULES = [
  { keyword: 'ERROR', color: 'red' },
  { keyword: 'WARN', color: 'yellow' }
]

// 高亮色在调色板里的索引（red→1、yellow→3），是从「屏幕颜色」侧确认命中范围用的
const HILITE_PALETTE = new Set([1, 3])

const RGB = (r, g, b) => ((r << 16) | (g << 8) | b)

let Terminal = null
const getTerminal = async () => {
  if (Terminal) return Terminal
  const H = await import('@xterm/headless')
  Terminal = H.Terminal || (H.default && H.default.Terminal)
  return Terminal
}

const colorOf = (cell, which) => {
  const isDefault = which === 'fg' ? cell.isFgDefault() : cell.isBgDefault()
  if (isDefault) return 'default'
  const isRGB = which === 'fg' ? cell.isFgRGB() : cell.isBgRGB()
  const v = which === 'fg' ? cell.getFgColor() : cell.getBgColor()
  return (isRGB ? 'rgb:' : 'pal:') + v
}

const attrOf = cell => ({
  fg: colorOf(cell, 'fg'),
  bg: colorOf(cell, 'bg'),
  bold: !!cell.isBold(),
  underline: !!cell.isUnderline()
})

/** 把一串字节渲染出来，返回每列的属性快照（只看第一行可见区） */
const renderRow = async (text, cols = 60) => {
  const T = await getTerminal()
  const term = new T({ cols, rows: 2, scrollback: 5, allowProposedApi: true })
  await new Promise(resolve => term.write(text, resolve))
  const line = term.buffer.active.getLine(0)
  const out = []
  for (let x = 0; x < cols; x++) out.push(attrOf(line.getCell(x)))
  return out
}

/** 可见文本（去掉 SGR）——用来定位「命中之后」的列区间 */
// eslint-disable-next-line no-control-regex
const visible = s => s.replace(/\u001b\[[0-9;]*m/g, '')

const highlight = (text, flags = {}, Addon) => new Addon(RULES, { streamOptFlags: flags }).highlightChunk(text)

/** 参照（未高亮）与被测（高亮后）逐列比对 tail 区间 */
const assertTailMatchesReference = async ({ raw, tailFrom, message, extraFg }) => {
  const { KeywordHighlighterAddon } = await loadAddon()
  const out = highlight(raw, {}, KeywordHighlighterAddon)
  const ref = await renderRow(raw)
  const act = await renderRow(out)
  const refTail = ref.slice(tailFrom)
  const actTail = act.slice(tailFrom)
  if (extraFg) {
    // 允许「文档化降级」的用例：fg 可以退化为默认，但不许出现第三种值
    const allowed = new Set([refTail[0].fg, 'default'])
    for (const cell of actTail) assert.ok(allowed.has(cell.fg), `${message}: fg=${cell.fg} 既不是应用色也不是默认色`)
    const stripFg = list => list.map(c => ({ ...c, fg: 'ignored' }))
    assert.deepEqual(stripFg(actTail), stripFg(refTail), `${message}: 非 fg 属性漂移`)
    return { out, ref, act }
  }
  assert.deepEqual(actTail, refTail, `${message}: 命中之后的状态与参照不一致（out=${JSON.stringify(out)}）`)
  return { out, ref, act }
}

describe('A7-1 命中后应用自带的 fg/bold/underline/bg 必须原样保留', () => {
  const LINE = 'ERROR ab tail' // 可见列：命中 0..4，tail 从 6 开始
  const raw = '\u001b[1;4;44;31m' + LINE

  test('4 个属性在命中后与参照一致（fg 必须是应用设的 31→pal:1）', async () => {
    const { act } = await assertTailMatchesReference({ raw, tailFrom: 6, message: 'A7-1' })
    for (let x = 6; x <= 12; x++) {
      assert.equal(act[x].fg, 'pal:1', `col ${x} 前景色应恢复为应用色`)
      assert.equal(act[x].bold, true, `col ${x} 丢了 bold`)
      assert.equal(act[x].underline, true, `col ${x} 丢了 underline`)
      assert.equal(act[x].bg, 'pal:4', `col ${x} 丢了背景色`)
    }
  })
})

describe('A7-2 真彩色必须回到同一组原始参数（不许调色板近似）', () => {
  test('38;2;12;200;77 → tail 仍是 rgb(12,200,77)，且色域是 RGB', async () => {
    const raw = '\u001b[38;2;12;200;77mERROR p tail'
    await assertTailMatchesReference({ raw, tailFrom: 6, message: 'A7-2' })
    const { KeywordHighlighterAddon } = await loadAddon()
    const act = await renderRow(highlight(raw, {}, KeywordHighlighterAddon))
    // tail 的第一个字符在 col 6（"ERROR " 后）
    assert.equal(act[7].fg, 'rgb:' + RGB(12, 200, 77), '真彩色参数必须逐值还原（不许换成近似调色板色）')
  })
})

describe('A7-3 四种前景色起点', () => {
  test('256 色 38;5;196', async () => {
    const raw = '\u001b[38;5;196mERROR p tail'
    const { KeywordHighlighterAddon } = await loadAddon()
    const act = await renderRow(highlight(raw, {}, KeywordHighlighterAddon))
    assert.equal(act[7].fg, 'pal:196')
    await assertTailMatchesReference({ raw, tailFrom: 6, message: 'A7-3/256' })
  })

  test('命名色 36（cyan → pal:6）', async () => {
    const raw = '\u001b[36mERROR p tail'
    const { KeywordHighlighterAddon } = await loadAddon()
    const act = await renderRow(highlight(raw, {}, KeywordHighlighterAddon))
    assert.equal(act[7].fg, 'pal:6')
    await assertTailMatchesReference({ raw, tailFrom: 6, message: 'A7-3/named' })
  })

  test('未设前景色（默认）', async () => {
    const raw = 'ERROR p tail'
    const { KeywordHighlighterAddon } = await loadAddon()
    const act = await renderRow(highlight(raw, {}, KeywordHighlighterAddon))
    assert.equal(act[7].fg, 'default')
    await assertTailMatchesReference({ raw, tailFrom: 6, message: 'A7-3/default' })
  })

  test('命中范围之内只允许 fg 变高亮色，bg/bold/underline 保持', async () => {
    const raw = '\u001b[1;4;44;31mERROR ab tail'
    const { KeywordHighlighterAddon } = await loadAddon()
    const act = await renderRow(highlight(raw, {}, KeywordHighlighterAddon))
    for (let x = 0; x <= 4; x++) {
      assert.ok(HILITE_PALETTE.has(Number(String(act[x].fg).replace('pal:', ''))), `col ${x} 应是高亮色，实际 ${act[x].fg}`)
      assert.equal(act[x].bold, true, `命中内部 col ${x} 不该丢 bold`)
      assert.equal(act[x].underline, true, `命中内部 col ${x} 不该丢 underline`)
      assert.equal(act[x].bg, 'pal:4', `命中内部 col ${x} 不该丢背景色`)
    }
  })
})

describe('A7-4 各类重置/保存恢复序列之后命中', () => {
  test('0m 之后命中 → tail 回到默认前景色', async () => {
    const raw = '\u001b[31m\u001b[0mERROR p tail'
    const { KeywordHighlighterAddon } = await loadAddon()
    const act = await renderRow(highlight(raw, {}, KeywordHighlighterAddon))
    assert.equal(act[7].fg, 'default')
    await assertTailMatchesReference({ raw, tailFrom: 6, message: 'A7-4/0m' })
  })

  test('00m 之后命中 → tail 回到默认前景色', async () => {
    const raw = '\u001b[01;34m\u001b[00mERROR p tail'
    const { KeywordHighlighterAddon } = await loadAddon()
    const act = await renderRow(highlight(raw, {}, KeywordHighlighterAddon))
    assert.equal(act[7].fg, 'default')
    await assertTailMatchesReference({ raw, tailFrom: 6, message: 'A7-4/00m' })
  })

  test('39m 之后命中 → tail 回到默认前景色', async () => {
    const raw = '\u001b[31m\u001b[39mERROR p tail'
    const { KeywordHighlighterAddon } = await loadAddon()
    const act = await renderRow(highlight(raw, {}, KeywordHighlighterAddon))
    assert.equal(act[7].fg, 'default')
    await assertTailMatchesReference({ raw, tailFrom: 6, message: 'A7-4/39m' })
  })

  test('RIS（ESC c）之后命中 → tail 回到默认前景色', async () => {
    const raw = '\u001b[31m\u001bcERROR p tail'
    const { KeywordHighlighterAddon } = await loadAddon()
    const act = await renderRow(highlight(raw, {}, KeywordHighlighterAddon))
    assert.equal(act[7].fg, 'default')
  })

  test('DECSTR（ESC[!p）之后命中 → tail 回到默认前景色', async () => {
    const raw = '\u001b[31m\u001b[!pERROR p tail'
    const { KeywordHighlighterAddon } = await loadAddon()
    const act = await renderRow(highlight(raw, {}, KeywordHighlighterAddon))
    assert.equal(act[7].fg, 'default')
  })

  test('DECSC/DECRC 之后命中 → 允许 fg 降级为默认，但不许破坏其它属性（文档化降级）', async () => {
    // ESC 7 保存、ESC 8 恢复：xterm 会把 fg 恢复成保存时的值，而 addon 无法跟踪这对序列，
    // 所以约定是「属性不丢，fg 可能丢」。这里锁住这个约定本身，不允许退化成「属性也丢」。
    const raw = '\u001b[1;4;44;31m\u001b7\u001b8ERROR p tail'
    await assertTailMatchesReference({ raw, tailFrom: 6, message: 'A7-4/DECSC+DECRC', extraFg: true })
  })
})

describe('A7-5 跨 write 切分不得让状态漂移', () => {
  // 只收「命中词本身不跨边界」的切法：命中词被切开是**另一个**已知限制（见 A7-5b），
  // 与本条要验的「属性状态漂移」是两件事，混在一起会让红灯指向错误的原因。
  const CASES = [
    // 半截转义被切开（ESC[38;5;1 + 96m）——恢复时必须重放拼回来的 38;5;196
    { name: '切在 SGR 参数中间', chunks: ['\u001b[38;5;1', '96mERROR p tail'] },
    // 切在命中词之后、tail 之前
    { name: '切在 tail 之前', chunks: ['ERROR ', 'p tail'] },
    // 三段，含半截 ESC（ESC[31 | m | 正文）
    { name: '三段含半截 ESC', chunks: ['\u001b[31', 'm', 'ERROR p tail'] }
  ]

  for (const c of CASES) {
    test(c.name + ' → 结果必须与一次性喂入完全相同', async () => {
      const { KeywordHighlighterAddon } = await loadAddon()
      const full = c.chunks.join('')
      const once = highlight(full, {}, KeywordHighlighterAddon)
      // 分批复用同一个 addon 实例（模拟真实 write 批次）
      const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: {} })
      const split = c.chunks.map(x => addon.highlightChunk(x)).join('')
      const a = await renderRow(once)
      const b = await renderRow(split)
      assert.deepEqual(b, a, `${c.name}: 分批与一次性的渲染结果不一致`)
      // 且 tail 必须与「未高亮参照」一致
      await assertTailMatchesReference({ raw: full, tailFrom: 6, message: 'A7-5/' + c.name })
    })
  }
})

describe('A7-5b 已知限制：命中词被 write 边界切开时整行不命中', () => {
  test('切开后不高亮，但属性状态必须与参照一致（不得破坏），且现状被显式固化', async () => {
    // 现状：扫描以「一个 write 批次」为单位，关键词跨批次被切开就不再命中。
    //
    // ★ 这是既有扫描粒度限制，不是 A7 修复引入（修复前的 HEAD 上行为完全相同）。
    //   本条把它固化成显式断言，而不是让它以「没人知道」的方式存在。
    //   将来做跨批半词暂存时此用例应转红，提醒同步文档与成本预期。
    //   scope 判定：out of scope for A7 —— 本用例只保证「切开时属性状态不破」，
    //   不要求「切开也能命中」。
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: {} })
    const split = ['ERR', 'OR p tail'].map(x => addon.highlightChunk(x)).join('')
    const row = await renderRow(split)
    for (let x = 0; x <= 4; x++) {
      assert.equal(row[x].fg, 'default', `col ${x}: 现状是「切开后不命中」，不该出现高亮`)
    }
    // 但状态必须干净：与未高亮参照逐列一致（这正是 A7 要保证的部分）
    const ref = await renderRow('ERROR p tail')
    assert.deepEqual(row, ref, '命中词被切开时虽然不高亮，但属性状态不得与参照不同')
  })
})

describe('A7-6 同一份 data 被处理两次（回滚/attach 重试）不得错乱', () => {
  test('显式设色的行：第二次处理与第一次逐列相同', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: {} })
    const raw = '\u001b[1;4;44;31mERROR ab tail'
    const first = addon.highlightChunk(raw)
    const second = addon.highlightChunk(raw)
    assert.deepEqual(await renderRow(second), await renderRow(first), '第二次处理的渲染结果漂移')
  })

  test('未显式设色（依赖先前状态）的行：从第二次起必须收敛且属性不破', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const raw = 'ERROR ab tail'
    // 第一次：新实例，fg 状态未知 → 允许退化为默认
    const addon = new KeywordHighlighterAddon(RULES, { streamOptFlags: {} })
    const p1 = addon.highlightChunk(raw)
    const r1 = await renderRow(p1)
    // 第二次、第三次：状态已确定，输出必须稳定（收敛），且 tail 属性与参照一致
    const p2 = addon.highlightChunk(raw)
    const p3 = addon.highlightChunk(raw)
    assert.deepEqual(await renderRow(p3), await renderRow(p2), '重复处理不收敛（状态在漂移）')
    const ref = await renderRow(raw)
    assert.deepEqual(r1.slice(6).map(c => ({ ...c, fg: 'ignored' })), ref.slice(6).map(c => ({ ...c, fg: 'ignored' })),
      '第一次处理的 tail 非 fg 属性就应正确（未知 state 只允许影响 fg）')
  })
})

describe('A7-7 染色段数不得增加（唯一被证实的成本驱动量）', () => {
  // 用「屏幕上连续同色可见段」计段数：这是与实现无关的成本代理量。
  const countRuns = row => {
    let runs = 0
    let prev = null
    for (const cell of row) {
      const isHit = String(cell.fg).startsWith('pal:') && HILITE_PALETTE.has(Number(String(cell.fg).slice(4)))
      if (isHit && prev !== true) runs++
      prev = isHit
    }
    return runs
  }

  const CORPORA = [
    'ERROR ab tail',
    '\u001b[31mERROR ab tail',
    '\u001b[1;4;44;31mERROR WARN tail',
    'WARN a ERROR b WARN c ERROR d',
    '\u001b[38;2;12;200;77mERROR x WARN y tail'
  ]

  test('5 条典型语料的段数与修复前实现相比不增加', async t => {
    const baseModule = await ensureBaseline()
    if (!baseModule) {
      // 没取得基线模块时无法对比：必须报 skip（而不是 return 装作通过），
      // 否则「没验证」和「验证通过」在报告里长得一样。
      t.skip('未设置 A7_BASELINE_MODULE 且自动物化失败（非 git 仓库/浅克隆/sha 缺失），无法与修复前实现对比段数')
      return
    }
    const fixed = (await loadAddon()).KeywordHighlighterAddon
    const base = (await import(baseModule)).KeywordHighlighterAddon
    for (const raw of CORPORA) {
      const fixedRow = await renderRow(highlight(raw, {}, fixed))
      const baseRow = await renderRow(highlight(raw, {}, base))
      const fr = countRuns(fixedRow)
      const br = countRuns(baseRow)
      assert.ok(fr <= br, `语料 ${JSON.stringify(visible(raw))}: 段数 ${fr} > 修复前 ${br}`)
    }
  })
})

/**
 * A7-R 临时回滚语义（singleReset:false）
 *
 * ★ 这一条描述的是**回滚路径，不是产品行为**。
 *
 * 为什么单列一个 suite，而不是并进 A7-1：
 *   A7-1 断言「修复后，命中之后 tail 必须保持应用自带的 fg/bold/underline/bg」；
 *   A7-R 断言「关掉开关必须逐字节等于修复前（每命中发 ESC[0m，属性全清）」。
 *   两者对同一份输入期望**相反**。混在一个 describe 里，红灯就无法指认是
 *   「保真坏了」还是「回滚路径坏了」，而这两种坏法的处置完全不同。
 *
 * 为什么必须逐字节相等（而不是「渲染效果差不多」）：
 *   singleReset:false 是当前唯一的回滚路径。如果它不等于旧行为，
 *   那「翻开关」得到的就不是回滚，而是第三个变体 —— 既有缺陷没退回去，
 *   又多了个没人验证过的输出形态。回滚路径的唯一契约就是「和原来一模一样」。
 *
 * 判据用**字节**（不是 cell 属性）：这正是本文件其它用例刻意避开的口径，
 * 但对回滚路径是唯一正确的口径 —— 回滚的语义就是字节级复现。
 */
describe('A7-R 临时回滚语义：singleReset:false 必须逐字节等于修复前（非产品行为）', () => {
  // 回滚口径：显式关掉保真修复，其余 4 个开关保持默认 false（与 HEAD 默认值一致）
  const ROLLBACK_FLAGS = { singleReset: false }
  // 产品口径：用实现自己的默认值
  const PRODUCT_FLAGS = {}

  // 回滚对比的语料：覆盖「无命中 / 单命中 / 多命中 / 相邻命中 / 各种色域 /
  // 各种重置 / 命中贴边界 / 空串」——目的是让任何字节差异都有落点
  const SINGLE = [
    '',
    'no hits at all',
    'ERROR',
    'ERROR at end',
    '\u001b[31mERROR ab tail',
    '\u001b[1;4;44;31mERROR WARN tail',
    'WARN a ERROR b WARN c ERROR d',
    '\u001b[38;2;12;200;77mERROR x WARN y tail',
    '\u001b[38;5;196mERROR p tail',
    '\u001b[31m\u001b[0mERROR p tail',
    '\u001b[31m\u001b[39mERROR p tail',
    // 相邻命中（中间无间隔文本）：mergeRuns 关闭时必须是两个独立段
    '\u001b[31mERRORWARN tail'
  ]

  // 多批次序列：回滚路径同样要保证「状态推进不改变字节」
  const SEQUENCE = [
    '\u001b[1;4;44;31mERROR ab',
    ' tail\r\nWARN next line',
    '\u001b[0mERROR after reset',
    'plain ERROR end'
  ]

  // 单个 chunk 内多行
  const MULTILINE = '\u001b[1;31mERROR a\r\nWARN b\r\nERROR c\r\nplain\r\nERROR'

  const show = s => JSON.stringify(s).replace(/\\u001b/g, '<ESC>')

  const runChunks = (Addon, chunks, flags) => {
    const addon = new Addon(RULES, { streamOptFlags: flags })
    return chunks.map(c => addon.highlightChunk(c)).join('')
  }

  const loadBaseline = async t => {
    const base = await ensureBaseline()
    if (!base) {
      // 报 skip 而不是 return 装作通过：缺基线时「没验证」必须与「验证通过」区分开
      t.skip('未设置 A7_BASELINE_MODULE 且自动物化失败（非 git 仓库/浅克隆/sha 缺失），回滚语义不可验证')
      return null
    }
    return (await import(base)).KeywordHighlighterAddon
  }

  test('单行语料：关掉开关后输出逐字节等于修复前', async t => {
    const base = await loadBaseline(t)
    if (!base) return
    const { KeywordHighlighterAddon } = await loadAddon()
    for (const raw of SINGLE) {
      const expected = runChunks(base, [raw], {})
      const actual = runChunks(KeywordHighlighterAddon, [raw], ROLLBACK_FLAGS)
      assert.equal(show(actual), show(expected),
        `回滚路径与修复前不一致（输入 ${show(raw)}）`)
    }
  })

  test('多批次序列：关掉开关后逐字节等于修复前（状态推进不改变字节）', async t => {
    const base = await loadBaseline(t)
    if (!base) return
    const { KeywordHighlighterAddon } = await loadAddon()
    const expected = runChunks(base, SEQUENCE, {})
    const actual = runChunks(KeywordHighlighterAddon, SEQUENCE, ROLLBACK_FLAGS)
    assert.equal(show(actual), show(expected), '多批次回滚路径与修复前不一致')
  })

  test('多行 chunk：关掉开关后逐字节等于修复前', async t => {
    const base = await loadBaseline(t)
    if (!base) return
    const { KeywordHighlighterAddon } = await loadAddon()
    const expected = runChunks(base, [MULTILINE], {})
    const actual = runChunks(KeywordHighlighterAddon, [MULTILINE], ROLLBACK_FLAGS)
    assert.equal(show(actual), show(expected), '多行 chunk 回滚路径与修复前不一致')
  })

  test('区分力自检：开关打开时必须与修复前不同，否则上面三条是空断言', async t => {
    // 如果「产品口径」的输出也等于修复前，说明缺陷没被修，
    // 那么 A7-R 的逐字节相等会自动满足 —— 那种「绿」毫无意义。
    // 这条用一条必然受影响的语料反向锁住区分力。
    const base = await loadBaseline(t)
    if (!base) return
    const { KeywordHighlighterAddon } = await loadAddon()
    const raw = '\u001b[1;4;44;31mERROR ab tail'
    const expected = runChunks(base, [raw], {})
    const product = runChunks(KeywordHighlighterAddon, [raw], PRODUCT_FLAGS)
    assert.notEqual(product, expected,
      '产品口径的输出与修复前逐字节相同 —— 保真缺陷未被修复，或默认开关没生效')
  })

  test('回滚输出必须仍带 ESC[0m（旧编码的特征字节，确认回滚是真的退回旧行为）', async t => {
    // 与上一条互补：上一条证明「产品口径已变」，这条证明「回滚口径没变」的特征位。
    // 只用一条最小语料，避免把新编码写死成契约（回滚路径本来就是要写死旧编码）。
    const base = await loadBaseline(t)
    if (!base) return
    const { KeywordHighlighterAddon } = await loadAddon()
    const raw = '\u001b[31mERROR ab'
    const actual = runChunks(KeywordHighlighterAddon, [raw], ROLLBACK_FLAGS)
    assert.ok(actual.includes('\u001b[0m'), `回滚输出里没有 full reset，实际 ${show(actual)}`)
    assert.ok(!actual.includes('\u001b[39m'), `回滚输出里出现了 ESC[39m（新编码），实际 ${show(actual)}`)
  })
})
