/**
 * 会话栏 A 类外提（批次 6）：`session-bar-local.jsx` 的 5 个 renderer 必须保持
 * **"宿主 render 期间被调用的普通函数"**，绝不许变成独立 React 组件。
 *
 * 为什么这条要单独一个 spec、而且必须先于代码存在
 * ==============================================
 *
 * 宿主 `session-control.jsx` 是 `auto(function SessionControl (props) {...})` ——
 * `auto`（manate）的追踪机制是：在**那一个**组件的 render 期间读取的字段会被记录下来，
 * 之后字段变了就重渲那个组件。
 *
 * 那些 renderer 现在是在 `SessionControl` 的 render 栈里被**直接调用**的，
 * 所以它们读的 `tab.status` / `recording` / `recPaused` / `wrapDisabled` 全部
 * 记在 `SessionControl` 头上 —— 值一变，会话栏就刷新。
 *
 * 一旦有人把它们改成组件（`<RenderConnInfo tab={tab} />`），就是**另一种东西**了：
 *   - 每个 icon 变成独立的组件边界，读字段发生在**子组件自己的** render 里；
 *   - `auto` 只包了 `SessionControl`，子组件不在追踪范围内；
 *   - 于是 `tab.status` 从 connecting 变 success 时，**icon 不会重渲** ——
 *     会话栏看起来"卡住了"，但所有单测仍然全绿（因为单测读的是源码文本、
 *     跑的是纯函数，没有一次真的渲染）。
 *
 * 这和审计中心那次 `LocalModals` 是同一个坑：**"看起来是函数调用，实际被当组件用"
 * 是静默的**，编译器不报、ESLint 不报、单测不报。所以只能靠结构断言钉住：
 *
 *   ① 5 个导出都是 `typeof === 'function'`（不是 class / 不是 memo 包过的对象）；
 *   ② `-local` 里不许出现 `auto(` / 任何 hook —— 一旦出现，说明有人把它当组件写；
 *   ③ 宿主里对这 5 个名字的**每一处提及都必须是调用**（`renderX(`），
 *      不许 `<RenderX` / `jsx(RenderX` / `createElement(RenderX`；
 *   ④ 宿主不再自己定义这 5 个函数（定义必须只在 `-local` 里有一份）。
 *
 * ③ 是这条约束唯一能被机械检查的形态：JSX 组件用法在源码文本里必然长成
 * `<RenderX` 或 `jsx(RenderX`，而普通调用必然长成 `renderX(`。把"每一处提及
 * 都紧跟一个左括号"作为判据，就没有第三种写法能漏过去。
 *
 * 附：写断言时的四条自证清单（后来者请照做，来源是批次 6 的两个真实踩坑）
 * ==================================================================
 * 断言"能通过"不等于"能失败"。这一轮有两条判据在写完时是绿的，喂错误版本才发现
 * 它根本不会红；两次都不是笔误，而是两类结构性问题：
 *
 *   1. **正向断言必须喂过错误版本**。写完后注入一份"实现被改坏"的副本，确认它会红。
 *      不红的判据等于没有判据 —— 而它看起来和真判据一模一样。
 *
 *   2. **反向断言（`doesNotMatch` / `!includes`）必须配一条正向断言**，否则指错文件
 *      时它不会红，只会**静默通过**（关键词退役断言就是这么失效的）。
 *      注意：给反向断言的正则加 `\b` 是**反方向**的改动 —— 它让模式匹配更少，
 *      反而更宽松。收紧只对正向断言成立。
 *
 *   3. **正则用标识符收尾时必须加 `\b`**。`/onClick: toggleSessionRecord/` 对
 *      `toggleSessionRecordBroken` 不红（旧串是新串的前缀）。凡是模式最后一个 token
 *      是标识符、后面又没有 `(` `,` `}` 这类字面定界符的，一律 `\b` 收尾。
 *
 *   4. **注意"被注释满足"**。匹配串自己不能出现在被测文件的注释里 ——
 *      `/Import_leak_wo_local/` 曾被同一个文件的头注释满足（那段注释正是在解释这个
 *      指标），于是把输出行改坏时断言照样绿。钉住代码形态时要连上下文变量一起钉
 *      （例如模板字面量 + 取值表达式），不要只钉一个裸名字。
 */

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const LOCAL = path.join(ROOT, 'src/client/components/session/session-bar-local.jsx')
const HOST = path.join(ROOT, 'src/client/components/session/session-control.jsx')

const RENDERERS = [
  'renderConnInfo',
  'renderRecordIcon',
  'renderWrapIcon',
  'renderBarActions',
  'renderBarStatus'
]

const read = p => fs.readFileSync(p, 'utf8')

/** 剥掉行注释与块注释：注释里可以随便提旧写法，只看代码。 */
function code (src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter(line => !/^\s*\/\//.test(line))
    .join('\n')
}

/** 剥掉文件顶部的 import 块（那里的名字不是"调用"）。 */
function withoutImports (src) {
  return src.replace(/^import[\s\S]*?from\s+'[^']+'\n/gm, '').replace(/^import\s+'[^']+'\n/gm, '')
}

describe('批次6：session-bar-local.jsx 必须是"被调用的普通函数"，不是 React 组件', () => {
  test('文件存在，5 个 renderer 都以 `export function` 的形态导出', () => {
    assert.ok(fs.existsSync(LOCAL), `${LOCAL} 不存在 —— A 类外提还没做`)
    const src = code(read(LOCAL))
    for (const name of RENDERERS) {
      assert.match(
        src,
        new RegExp(`export function ${name} \\(`),
        `${name} 必须以 \`export function ${name} (\` 的形态导出。` +
        '写成 `export const ' + name + ' = (ctx) => ...` 也可以跑，但本 spec 靠函数名定位，' +
        '所以统一用声明式写法（与 tab-menu-local.jsx 同规）'
      )
    }
  })

  test('-local 里不许有任何 hook / auto 包装（那是"当组件写"的标志）', () => {
    const src = code(read(LOCAL))
    for (const forbidden of ['useState(', 'useEffect(', 'useRef(', 'useMemo(', 'useCallback(']) {
      assert.ok(
        !src.includes(forbidden),
        `session-bar-local.jsx 里出现了 ${forbidden}：\n` +
        'hook 只能在组件里调用。这些 renderer 是在宿主 render 栈里被直接调用的，' +
        '在这里调 hook 会把状态挂到宿主组件上，语义和"独立组件"又不一样了。' +
        '需要状态的（如菜单开合）留在宿主，用 ctx 传进来。'
      )
    }
    assert.ok(
      !/auto\s*\(\s*function/.test(src),
      'session-bar-local.jsx 里不许再包一层 auto()：追踪只该发生在宿主那一处，' +
      '多包一层 = 多一个组件边界，字段读不到时整个会话栏不刷新'
    )
  })

  test('每个 renderer 的入参只有 ctx 一个，且真的返回内容（不是空壳）', () => {
    const src = code(read(LOCAL))
    for (const name of RENDERERS) {
      const start = src.indexOf(`export function ${name} (`)
      assert.ok(start >= 0, `找不到 ${name}`)
      const head = src.slice(start, src.indexOf(')', start) + 1)
      assert.match(head, /^export function render\w+ \(ctx\)$/, `${name} 的签名必须是 (ctx)：${head}`)
      const bodyEnd = src.indexOf('\n}\n', start)
      const body = src.slice(start, bodyEnd > 0 ? bodyEnd : src.length)
      assert.match(body, /return\s*\(/, `${name} 必须是"直接返回 JSX"的普通函数`)
    }
  })

  test('宿主里这 5 个名字的每一处提及都必须是调用（没有第三种写法能漏过去）', () => {
    const src = withoutImports(code(read(HOST)))
    for (const name of RENDERERS) {
      const mentions = (src.match(new RegExp(`\\b${name}\\b`, 'g')) || []).length
      const calls = (src.match(new RegExp(`\\b${name}\\s*\\(`, 'g')) || []).length
      assert.ok(mentions > 0, `宿主里没有 ${name} —— 外提之后必须仍然被调用`)
      assert.equal(
        mentions,
        calls,
        `宿主里 ${name} 出现 ${mentions} 次，但只有 ${calls} 次是调用形态。\n` +
        '不允许的写法包括 <' + name + ' .../> / jsx(' + name + ' / createElement(' + name + '。\n' +
        '原因：一旦它被当组件渲染，读字段就发生在子组件的 render 里，而 ' +
        '`auto` 只包了 SessionControl —— 字段变了 icon 不重渲，' +
        '会话栏看着卡住，而所有单测仍然全绿。'
      )
    }
  })

  test('宿主里不许再用这些名字做 JSX 组件 / 工厂调用', () => {
    const src = code(read(HOST))
    for (const name of RENDERERS) {
      for (const bad of [`<${name}`, `jsx(${name}`, `createElement(${name}`]) {
        assert.ok(!src.includes(bad), `宿主里出现了 \`${bad}\`：这会把普通函数当组件用`)
      }
    }
  })

  test('宿主不再自己定义这 5 个函数（定义只在 -local 里有一份）', () => {
    const src = code(read(HOST))
    for (const name of RENDERERS) {
      assert.ok(
        !new RegExp(`function ${name} \\(`).test(src),
        `宿主里还有 \`function ${name} (\` 的定义：外提没做干净，会留下两份实现，` +
        '改一处不生效是最难查的那种 bug'
      )
    }
  })
})
