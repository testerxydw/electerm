/**
 * terminal.jsx 观察与高亮热更新外提契约（P1-2）：terminal.jsx 与
 * term-box-observer.js / term-highlight-track.js 的解耦锁。
 *
 * 判据（docs/ fork-upstream-decouple roadmap · P1-2 部分范围）：
 * - 组 1（termBox 观察链路：ResizeObserver 实测容器 + #4216 可见性/焦点补
 *   fit）外提到 term-box-observer.js，5 个纯函数 + 实例参数，不做 mixin；
 *   实例字段声明（termBoxObserver/termBoxEl/termBoxSize）与转发类字段留宿主
 *   （removeEventListener 配对与 mixins/term-resize.js、term-init.js 调用点
 *   需要实例方法形态 + 引用稳定）。
 * - 组 2（高亮轨热更新：componentDidUpdate 的 keywords/deco diff 切轨状态机
 *   + 卸载收尾）外提到 term-highlight-track.js，`switchHighlightAddon`
 *   import 随块迁入，宿主不再引用。
 * - B 类（对上游已有代码的改动：recording 状态删除、width/height/left/top
 *   pick 比较删除、remoteInitAttempt/sendControl、render() 全部改动：
 *   fullscreen 解构收敛 + inset 铺满 + backgroundColor 长写 + inert 加
 *   reattaching + barProps 去 height、enableSsh 分支）逐字留在 terminal.jsx。
 * - 快照 term-decouple-snapshot.json 存外提前（74962d6b1）两组块的源码文本
 *   （逐行 trim 保序）。归一化约定（机械重写的逆变换，两条规则）：
 *   ① `this.` → `term.`（纯函数 + 实例参数的机械改写）；
 *   ② 已知 5 个外提函数名的 `(fn)(term)` 调用 ↔ `term.fn()`（类方法自调用
 *      与模块互调的形态差）；函数声明行 `export function fn (term) {` 归一
 *      成快照里的类字段声明行 `fn = () => {`。
 */

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8')

const HOST = read('src/client/components/terminal/terminal.jsx')
const OBS = read('src/client/components/terminal/term-box-observer.js')
const HL = read('src/client/components/terminal/term-highlight-track.js')
const SNAPSHOT = JSON.parse(read('src/build/decouple/term-decouple-snapshot.json'))

// 外提的 5 个函数名（归一化规则 ② 的作用域，防止误伤其他 term.xxx() 调用）
const FN_NAMES = [
  'observeTermBox',
  'unobserveTermBox',
  'onWindowBack',
  'onTermBoxResize',
  'fitToContainer'
]
const FN_RE = FN_NAMES.join('|')

/**
 * 宿主类字段声明行归一：模块函数声明行 → 快照里的类字段声明行。
 * @param {string} l 已 trim 的模块行
 * @returns {string}
 */
function normModuleLine (l) {
  let s = l.trim()
  s = s.replace(/^export function (\w+) \(term\) \{$/, '$1 = () => {')
  s = s.replace(/\bthis\./g, 'term.')
  s = s.replace(new RegExp(`\\b(${FN_RE})\\(term\\)`, 'g'), 'term.$1()')
  return s
}

/**
 * 快照体块行归一：仅规则 ①（体块内没有跨形态的互调）。
 * @param {string} l 已 trim 的快照行
 * @returns {string}
 */
function normSnapBodyLine (l) {
  return l.trim().replace(/\bthis\./g, 'term.')
}

/**
 * 快照接线行归一：规则 ① + ② 反向（`this.fn()` → `fn(this)`，宿主接线
 * 形态），仅对接线块使用。
 * @param {string} l 已 trim 的快照行
 * @returns {string}
 */
function normSnapWireLine (l) {
  let s = l.trim().replace(/\bthis\./g, 'term.')
  s = s.replace(new RegExp(`\\bterm\\.(${FN_RE})\\(\\)`, 'g'), '$1(this)')
  return s
}

/**
 * 从辅助模块源码里按声明行 + 花括号平衡取出整个函数（含内联注释），返回
 * trim 行数组。
 * @param {string} src 模块源码
 * @param {string} name 函数名
 * @returns {string[]}
 */
function extractFunctionLines (src, name) {
  const lines = src.split('\n')
  // handleHighlightTrackUpdate 带 prevProps 第二参
  const declRe = new RegExp(`^export function ${name} \\(term(, prevProps)?\\) \\{$`)
  const idx = lines.findIndex(l => declRe.test(l.trim()))
  assert.ok(idx >= 0, `辅助模块缺函数 ${name}`)
  let depth = 0
  const out = []
  for (let i = idx; i < lines.length; i++) {
    out.push(lines[i])
    for (const ch of lines[i]) {
      if (ch === '{') depth++
      else if (ch === '}') depth--
    }
    if (depth === 0) break
  }
  assert.ok(depth === 0, `函数 ${name} 花括号不平衡`)
  return out.map(l => l.trim())
}

/**
 * 滤掉空行与整行注释，留代码行（归一化后比对用）。
 * @param {string[]} lines trim 行
 * @returns {string[]}
 */
function codeLinesOf (lines) {
  return lines.filter(l => l && !l.startsWith('//'))
}

/**
 * 断言 needle 序列逐项逐序作为连续子序列出现在 haystack 序列里。
 * @param {string[]} needle 快照归一化代码行
 * @param {string[]} haystack 模块归一化代码行
 * @param {string} name 失败消息用块名
 * @returns {void}
 */
function assertContiguousSubsequence (needle, haystack, name) {
  for (let i = 0; i <= haystack.length - needle.length; i++) {
    let ok = true
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        ok = false
        break
      }
    }
    if (ok) return
  }
  assert.fail(`快照块 ${name} 的代码行未在辅助模块里逐行逐序出现（内容或顺序被改）`)
}

/**
 * 断言快照块里每条注释的内容（归一化后）都出现在模块源码（归一化后）里。
 * 外提时注释从类内联 // 重排成了 JSDoc：换行位置变，且续行带 `*` 前缀
 * （`*` 非空白，去空白后残留会截断包含判断，故一并剔除）；模块注释里的
 * `this.` 合法地改写成了 `term.`，比对前同样归一。去空白比对只锁内容
 * 不锁换行。
 * @param {string[]} snapLines 快照 trim 行
 * @param {string} moduleSrc 模块源码
 * @param {string} name 失败消息用块名
 * @returns {void}
 */
function assertCommentsInModule (snapLines, moduleSrc, name) {
  const flat = moduleSrc.replace(/[\s*]+/g, '')
  for (const line of snapLines) {
    if (!line.startsWith('//')) continue
    const text = line.slice(2).replace(/\bthis\./g, 'term.').replace(/[\s*]+/g, '')
    assert.ok(
      flat.includes(text),
      `快照块 ${name} 的注释内容丢失：${line.slice(2).trim().slice(0, 30)}…`
    )
  }
}

describe('P1-2 契约①：辅助模块纯逻辑化 + import 归属', () => {
  test('term-box-observer.js 零 import（只用浏览器全局 API）', () => {
    assert.doesNotMatch(OBS, /^import /m, 'term-box-observer.js 不该有任何 import')
  })

  test('term-highlight-track.js 只 import isEqual 与 switchHighlightAddon', () => {
    assert.match(HL, /import \{ isEqual \} from 'lodash-es'/, '缺 isEqual import')
    assert.match(
      HL,
      /import \{ switchHighlightAddon \} from '\.\/highlight-track-controller\.js'/,
      '缺 switchHighlightAddon import（应随块迁入）'
    )
    const importLines = HL.split('\n').filter(l => l.trim().startsWith('import '))
    assert.equal(importLines.length, 2, `term-highlight-track.js 只许 2 条 import，实际 ${importLines.length}`)
  })

  test('两个辅助模块禁 import react/electron/store（纯逻辑，不碰框架与全局态）', () => {
    for (const [name, src] of [['term-box-observer.js', OBS], ['term-highlight-track.js', HL]]) {
      assert.doesNotMatch(src, /from '(react|react-dom)'/, `${name} import 了 react`)
      assert.doesNotMatch(src, /from '(electron|@electron\/[^']*)'/, `${name} import 了 electron`)
      assert.doesNotMatch(src, /from '[^']*store[^']*'/, `${name} import 了 store`)
    }
  })

  test('宿主不再含 switchHighlightAddon / ResizeObserver 字样', () => {
    assert.doesNotMatch(HOST, /switchHighlightAddon/, '宿主还引用 switchHighlightAddon')
    assert.doesNotMatch(HOST, /ResizeObserver/, '宿主还直接用 ResizeObserver')
  })

  test('宿主接线 import 恰两条，来自两个辅助模块', () => {
    assert.match(
      HOST,
      /import \{ observeTermBox, unobserveTermBox, onWindowBack, onTermBoxResize, fitToContainer \} from '\.\/term-box-observer\.js'/
    )
    assert.match(
      HOST,
      /import \{ handleHighlightTrackUpdate, disposeHighlightTrack \} from '\.\/term-highlight-track\.js'/
    )
  })

  test('isEqual 留宿主（themeConfig 比较仍用），pick 不回潮（宿主与两个辅助模块）', () => {
    assert.match(HOST, /import \{ isEqual \} from 'lodash-es'/, '宿主 isEqual import 不在')
    // themeConfig 比较是 isEqual 的唯一消费点。旧写法 `const themeChanged =
    // !isEqual(...)` 已被上游 547e7151f（widget onThemeApply）收成内联 if，
    // 上游 6aa28ec0→9fdfa9c51 的宿主也是同一形态。
    assert.match(HOST, /isEqual\(this\.props\.themeConfig, prevProps\.themeConfig\)/,
      '宿主 isEqual 的消费点不在')
    for (const [name, src] of [['terminal.jsx', HOST], ['term-box-observer.js', OBS], ['term-highlight-track.js', HL]]) {
      assert.doesNotMatch(src, /\bpick\b/, `${name} 出现 pick（lodash pick 治理不许回潮）`)
    }
  })
})

describe('P1-2 契约②：四处接线恰各 1 次，位置在正确的生命周期里', () => {
  const iDidMount = HOST.indexOf('componentDidMount () {')
  const iDidUpdate = HOST.indexOf('componentDidUpdate (prevProps, prevState) {')
  const iWillUnmount = HOST.indexOf('componentWillUnmount () {')

  test('三个生命周期方法都在宿主', () => {
    assert.ok(iDidMount > 0 && iDidUpdate > iDidMount && iWillUnmount > iDidUpdate, '生命周期顺序异常')
  })

  test('observeTermBox(this) 恰 1 次，在 componentDidMount 内', () => {
    // \b 防止 unobserveTermBox(this) 被子串误计
    const n = (HOST.match(/\bobserveTermBox\(this\)/g) || []).length
    assert.equal(n, 1, `observeTermBox(this) 应恰 1 次，实际 ${n}`)
    const i = HOST.indexOf('observeTermBox(this)')
    assert.ok(i > iDidMount && i < iDidUpdate, 'observeTermBox(this) 不在 componentDidMount 内')
  })

  test('enableSsh 分支逐字留在 componentDidMount', () => {
    assert.match(
      HOST,
      /if \(this\.props\.tab\.enableSsh === false\) \{\s*\n\s*this\.props\.tab\.pane = paneMap\.fileManager\s*\n\s*\}/,
      'enableSsh 分支不在（本地路由功能，不许外提或删除）'
    )
  })

  test('handleHighlightTrackUpdate(this, prevProps) 恰 1 次，在 componentDidUpdate 内', () => {
    const n = (HOST.match(/\bhandleHighlightTrackUpdate\(this, prevProps\)/g) || []).length
    assert.equal(n, 1, `handleHighlightTrackUpdate(this, prevProps) 应恰 1 次，实际 ${n}`)
    const i = HOST.indexOf('handleHighlightTrackUpdate(this, prevProps)')
    assert.ok(i > iDidUpdate && i < iWillUnmount, '高亮热更新接线不在 componentDidUpdate 内')
  })

  test('unobserveTermBox(this) 与 disposeHighlightTrack(this) 恰各 1 次，在 componentWillUnmount 内', () => {
    for (const call of ['unobserveTermBox(this)', 'disposeHighlightTrack(this)']) {
      const n = (HOST.match(new RegExp('\\b' + call.replace(/\(/g, '\\(').replace(/\)/g, '\\)'), 'g')) || []).length
      assert.equal(n, 1, `${call} 应恰 1 次，实际 ${n}`)
      const i = HOST.indexOf(call)
      assert.ok(i > iWillUnmount, `${call} 不在 componentWillUnmount 内`)
    }
  })

  test('三个引用稳定转发类字段留宿主（listener 配对 + mixin 调用点需要实例方法形态）', () => {
    // observeTermBox/unobserveTermBox 不需要转发：只被宿主生命周期各调用一次
    for (const fn of ['onWindowBack', 'onTermBoxResize', 'fitToContainer']) {
      assert.match(
        HOST,
        new RegExp(`${fn} = \\(\\) => ${fn}\\(this\\)`),
        `宿主缺转发类字段 ${fn}`
      )
    }
  })
})

describe('P1-2 契约③：B 类改动逐字留在宿主', () => {
  test('componentWillUnmount 的 remoteInitAttempt 与 sendControl', () => {
    assert.match(
      HOST,
      /this\.remoteInitAttempt = \(this\.remoteInitAttempt \|\| 0\) \+ 1/,
      'remoteInitAttempt 自增不在'
    )
    assert.match(HOST, /this\.sendControl = null/, 'sendControl 清空不在')
  })

  test('recording 状态删除不回潮（宿主与辅助模块都不许再有）', () => {
    for (const [name, src] of [['terminal.jsx', HOST], ['term-box-observer.js', OBS], ['term-highlight-track.js', HL]]) {
      assert.doesNotMatch(src, /recording: false/, `${name} 出现 recording 状态`)
      assert.doesNotMatch(src, /recordingFilePath/, `${name} 出现 recordingFilePath`)
    }
  })

  test('width/height/left/top pick 比较删除不回潮', () => {
    assert.doesNotMatch(HOST, /const names = \[/, 'pick 比较的 names 数组回来了')
    assert.doesNotMatch(HOST, /pick\(\s*this\.props/, 'pick 比较回来了')
  })

  test('render() inset 铺满 + backgroundColor 长写 + inert reattaching 逐字在宿主', () => {
    assert.match(HOST, /const \{ fullscreen \} = this\.props/, 'render 解构收敛不在')
    assert.match(HOST, /left: 0,\s*\n\s*top: 0,\s*\n\s*right: 0,\s*\n\s*bottom: 0/, 'inset 铺满四边不在')
    assert.match(
      HOST,
      /backgroundColor: this\.getTerminalBackgroundOverride\(\) \|\| undefined/,
      'backgroundColor 长写不在'
    )
    assert.match(HOST, /#4539/, '#4539 注释不在')
    assert.match(
      HOST,
      /inert: this\.state\.viewPaused \|\| loading \|\| this\.state\.reattaching/,
      'inert 的 reattaching 追加不在'
    )
    assert.match(HOST, /totalLines: this\.state\.totalLines\s*\n\s*\}/, 'barProps 去 height 不在')
  })
})

/**
 * 白名单插入容忍断言：优先要求 needle 逐项逐序连续出现在 haystack 里；
 * 连续失败时降级为有序遍历——haystack 里跳过的行必须全部属于白名单
 * absorbable（外提时随组 1 收进模块的 #4216 监听挂/卸 4 行），否则视为
 * 内容或顺序被改。
 * @param {string[]} needle 快照归一化代码行（单函数段）
 * @param {string[]} haystack 模块函数归一化代码行
 * @param {string} name 失败消息用段名
 * @returns {void}
 */
function assertSegmentInFunction (needle, haystack, name) {
  for (let i = 0; i <= haystack.length - needle.length; i++) {
    let ok = true
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        ok = false
        break
      }
    }
    if (ok) return
  }
  // 降级：有序 + 跳行白名单
  let h = 0
  for (const want of needle) {
    while (h < haystack.length && haystack[h] !== want) {
      if (!ABSORBABLE.has(haystack[h])) {
        assert.fail(
          `快照段 ${name} 在模块里出现非白名单插入或顺序错乱：${haystack[h].slice(0, 50)}`
        )
      }
      h++
    }
    assert.ok(h < haystack.length, `快照段 ${name} 缺行：${want.slice(0, 50)}`)
    h++
  }
}

// 外提时的合法吸收行：#4216 监听挂载（didMountAttach）与卸载
// （willUnmountDetach）的 4 行随组 1 收进了 observeTermBox / unobserveTermBox
const ABSORBABLE = new Set(
  SNAPSHOT.blocks.didMountAttach
    .concat(SNAPSHOT.blocks.willUnmountDetach)
    .filter(l => !l.startsWith('//'))
    .map(normSnapWireLine)
)

describe('P1-2 契约④：快照锁——外提块逐行逐序等价（归一化后）', () => {
  test('快照基线完整', () => {
    assert.equal(SNAPSHOT.schemaVersion, 1)
    for (const key of [
      'highlightUpdateBlock',
      'highlightDisposeBlock',
      'termBoxMethods',
      'didMountAttach',
      'willUnmountDetach'
    ]) {
      assert.ok(Array.isArray(SNAPSHOT.blocks[key]) && SNAPSHOT.blocks[key].length > 0, `快照缺块 ${key}`)
    }
  })

  test('高亮热更新块代码行逐行逐序在 handleHighlightTrackUpdate 里', () => {
    const block = SNAPSHOT.blocks.highlightUpdateBlock
    const fnLines = extractFunctionLines(HL, 'handleHighlightTrackUpdate').map(normModuleLine)
    assertContiguousSubsequence(codeLinesOf(block.map(normSnapBodyLine)), codeLinesOf(fnLines), 'highlightUpdateBlock')
    assertCommentsInModule(block, HL, 'highlightUpdateBlock')
  })

  test('高亮卸载收尾块代码行逐行逐序在 disposeHighlightTrack 里', () => {
    const block = SNAPSHOT.blocks.highlightDisposeBlock
    const fnLines = extractFunctionLines(HL, 'disposeHighlightTrack').map(normModuleLine)
    assertContiguousSubsequence(codeLinesOf(block.map(normSnapBodyLine)), codeLinesOf(fnLines), 'highlightDisposeBlock')
    assertCommentsInModule(block, HL, 'highlightDisposeBlock')
  })

  test('termBox 观察块代码行逐行逐序在 term-box-observer.js 的 5 个函数里（按函数分段连续）', () => {
    const block = SNAPSHOT.blocks.termBoxMethods
    // 外提时 observeTermBox 多吃了 2 行（#4216 监听器挂载随组 1 收进模块），
    // 快照块与模块不再整体逐行对齐 → 按快照内的函数声明行切段，每段与
    // 对应模块函数做连续子序列比对（段内顺序与内容锁死，段间由 fnOrder 锁序）。
    const fnOrder = ['onWindowBack', 'observeTermBox', 'unobserveTermBox', 'onTermBoxResize', 'fitToContainer']
    const snapNorm = block.map(normSnapBodyLine)
    const segs = []
    for (const l of snapNorm) {
      const m = /^(\w+) = \(\) => \{$/.exec(l)
      if (m) {
        assert.ok(fnOrder[segs.length] === m[1], `快照函数顺序漂移：期望 ${fnOrder[segs.length]}，遇到 ${m[1]}`)
        segs.push({ fn: m[1], lines: [] })
      }
      if (segs.length) segs[segs.length - 1].lines.push(l)
    }
    assert.equal(segs.length, fnOrder.length, `快照块应含 ${fnOrder.length} 个函数段，实际 ${segs.length}`)
    for (const seg of segs) {
      const fnLines = extractFunctionLines(OBS, seg.fn).map(normModuleLine)
      assertSegmentInFunction(codeLinesOf(seg.lines), codeLinesOf(fnLines), seg.fn)
    }
    assertCommentsInModule(block, OBS, 'termBoxMethods')
    // 外提时 unobserveTermBox 多吃了两行（#4216 监听器的移除随 1 行卸载接线
    // 收进模块），这两行必须确实在：与 willUnmountDetach 块呼应
    assert.match(OBS, /document\.removeEventListener\('visibilitychange', term\.onWindowBack\)/)
    assert.match(OBS, /window\.removeEventListener\('focus', term\.onWindowBack\)/)
  })

  test('didMountAttach / willUnmountDetach 逐行落在宿主接线或模块内部', () => {
    const hostLines = new Set(HOST.split('\n').map(l => l.trim()))
    const obsLines = new Set(OBS.split('\n').map(l => l.trim()))
    const hlLines = new Set(HL.split('\n').map(l => l.trim()))
    const flatObs = OBS.replace(/[\s*]+/g, '')
    const flatHl = HL.replace(/[\s*]+/g, '')
    for (const [blockName, flat] of [['didMountAttach', flatObs], ['willUnmountDetach', flatObs]]) {
      for (const line of SNAPSHOT.blocks[blockName]) {
        const wire = normSnapWireLine(line)
        const inHost = hostLines.has(wire)
        const inModule = obsLines.has(wire) || hlLines.has(wire)
        if (line.startsWith('//')) {
          // 注释行：内容（去空白）落在模块里即可
          const text = line.slice(2).replace(/\s+/g, '')
          assert.ok(flat.includes(text) || flatHl.includes(text), `${blockName} 注释丢失：${line.slice(2).slice(0, 30)}…`)
          continue
        }
        assert.ok(
          inHost || inModule,
          `${blockName} 行既不在宿主也不在辅助模块：${line.slice(0, 40)}…（归一化为 ${wire.slice(0, 40)}…）`
        )
      }
    }
  })
})
