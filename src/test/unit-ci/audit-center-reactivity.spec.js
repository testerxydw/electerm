/**
 * G8 审计中心「开关秒级延迟」的响应式契约（防回归）。
 *
 * 背景（实测，见 self-test/audit-center-latency-probe.js）：
 * 用户报「审计中心打开约 10 秒、关闭也 10 秒」。实测根因不是 IPC（`auditOp list`
 * 1–2ms）、也不是首屏表格（挂载后 30–53ms 行数落地），而是**读的人没被追踪**：
 * manate 的 `auto` 只统计「被包装组件自身函数体执行期间」的读取
 * （node_modules/manate/dist/esm/react/index.js → run() → capture()），父组件
 * main.jsx 的 auto 不替子组件记账。`local-boot-registry.jsx` 的 LocalModals
 * 原本是裸函数组件，它读 `store.showAuditCenter` 时没有任何 capture 在进行，
 * 读日志被丢弃 ⇒ 写这个键不触发任何重渲染 ⇒ 弹层要等 main 因别的原因偶然
 * 重渲染才出现（闲置实例实测 3/3 次 20 秒内都没出现；补一次 main 追踪的写
 * 就 154ms 出现、关闭 123ms）。
 *
 * 为什么下面这些静态断言能防回归：
 * - 「导出是 auto(…)」+「开关位的读取落在该 auto 组件体内」两条合起来才等于
 *   「读发生在一个会被记账的组件里」。只锁前者，把 `auto(...)` 里换成读别的键
 *   也照样绿；只锁后者，退回裸组件也照样绿 —— 必须同时锁，且锁的是**同一段
 *   源码区间**（从 auto 导出到下一个导出之间）。
 * - 「init-state-local 声明 showAuditCenter」锁的是状态形状的唯一真源；缺了它
 *   这个键就只由 openAuditCenter 首次写入时动态产生。
 * - 「main.jsx 不读 showAuditCenter」锁的是本仓解耦纪律：fork 本地键的追踪
 *   必须由本地文件自持，不许靠上游文件顺手读一个本地键来兜底（那会让本地
 *   逻辑漏回 main.jsx，也在上游合并时被顺手删掉）。
 * - 「rightPanelTab 的追踪由 main.jsx 的解构承担」是**反向**保护：B9 实测右面板
 *   页签切换只有 24–101ms（main.jsx:169 `const { … rightPanelTab … } = store`
 *   把读记在了 main 名下），所以本块不需要 auto。一旦那行解构消失，这条断言
 *   先红，提醒改回给 LocalRightPanelContent 包 auto —— 而不是等到用户再报
 *   「切监控页要等几秒」。
 */

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8')

const REGISTRY = read('src/client/components/main/local-boot-registry.jsx')
const MAIN = read('src/client/components/main/main.jsx')
const INIT_STATE = read('src/client/store/init-state.js')
const INIT_LOCAL = read('src/client/store/init-state-local.js')
const SNAPSHOT = JSON.parse(read('src/build/decouple/init-state-snapshot.json'))
const SYSTEM_MENU = read('src/client/store/system-menu.js')

const AUTO_HEAD = 'export const LocalModals = auto(function LocalModals'
const RIGHT_PANEL_HEAD = 'export function LocalRightPanelContent'

/**
 * LocalModals 的 auto 组件体源码区间（从 auto 导出到下一个导出之间）。
 * 判据都在这段文本上做，而不是对整文件做包含判断 —— 否则「注释里写了 auto」
 * 这种假绿也能通过。
 * @returns {string}
 */
function modalsBody () {
  const start = REGISTRY.indexOf(AUTO_HEAD)
  assert.ok(start >= 0, 'local-boot-registry 里找不到 `' + AUTO_HEAD + '`：LocalModals 退回了裸函数组件')
  const end = REGISTRY.indexOf(RIGHT_PANEL_HEAD, start)
  assert.ok(end > start, '找不到 LocalRightPanelContent 导出，无法切出 LocalModals 的组件体区间')
  return REGISTRY.slice(start, end)
}

describe('G8 响应式契约①：LocalModals 的开关读取必须发生在 auto 组件体内', () => {
  test('导出形式是 auto(function LocalModals …)，且隐式 import 了 manate/react 的 auto', () => {
    assert.match(REGISTRY, /import \{ auto \} from 'manate\/react'/, 'local-boot-registry 缺 `import { auto } from \'manate/react\'`')
    assert.match(REGISTRY, /export const LocalModals = auto\(function LocalModals \(\{ store \}\) \{/, 'LocalModals 不是 auto 包装的导出')
    assert.doesNotMatch(REGISTRY, /^export function LocalModals/m, 'LocalModals 退回了裸函数组件导出（读日志会被丢弃）')
  })

  test('auto 组件体闭合：auto( 用 `})` 收口（不是裸组件的 `}`）', () => {
    const body = modalsBody()
    assert.match(body, /\n\}\)\n/, 'LocalModals 的 auto( 没有正确收口（组件体末尾应是 `})`）')
  })

  test('审计中心开关的读取与条件渲染都在 auto 组件体内', () => {
    const body = modalsBody()
    assert.match(body, /\{store\.showAuditCenter && \(/, 'auto 组件体里没有 `{store.showAuditCenter && (` 条件块')
    assert.match(body, /open=\{store\.showAuditCenter\}/, 'auto 组件体里没有 `open={store.showAuditCenter}`')
    assert.match(body, /onClose=\{\(\) => store\.closeAuditCenter\(\)\}/, 'auto 组件体里没有 onClose 接线')
  })

  test('同类缺陷同批覆盖：WindtermImportModal 的开关位也在 auto 组件体内', () => {
    // 它和审计中心是同一个机制：该键只被 LocalModals 读过，main.jsx 不读
    const body = modalsBody()
    assert.match(body, /<WindtermImportModal showWindtermImportModal=\{store\.showWindtermImportModal\} \/>/,
      'auto 组件体里没有 WindtermImportModal 的开关 props（同类未追踪读会复发）')
  })
})

describe('G8 响应式契约②：追踪由本地文件自持，不靠上游 main.jsx 兜底', () => {
  test('main.jsx 不读 store.showAuditCenter（本地键的追踪不许漏回上游文件）', () => {
    assert.doesNotMatch(MAIN, /store\.showAuditCenter/, 'main.jsx 出现了 store.showAuditCenter：本地弹层开关应只由 local-boot-registry 自持追踪')
  })

  test('main.jsx 仍挂载两处本地接线（追踪改由 registry 自持后，接线不许少）', () => {
    assert.equal((MAIN.match(/<LocalModals store=\{store\} \/>/g) || []).length, 1, 'LocalModals 应恰挂载一次')
    assert.equal((MAIN.match(/<LocalRightPanelContent store=\{store\} \/>/g) || []).length, 1, 'LocalRightPanelContent 应恰挂载一次')
  })

  test('对照：rightPanelTab 的追踪由 main.jsx 的 store 解构承担（那行消失就必须改回 auto）', () => {
    // 实测依据：切换 transfer↔monitor 24–101ms，不慢 —— 因为 main 自己读过这个键。
    // 若这条红了：说明 main.jsx 不再解构 rightPanelTab，LocalRightPanelContent
    // 会变成未追踪读，必须给它也包一层 auto，并同步本 spec。
    assert.match(MAIN, /const \{[^}]*rightPanelTab[^}]*\} = store/, 'main.jsx 不再从 store 解构 rightPanelTab：右面板页签切换会退化成未追踪读')
    assert.match(REGISTRY, /store\.rightPanelTab === 'transfer' && \(/, 'LocalRightPanelContent 的 transfer 条件块不见了')
    assert.match(REGISTRY, /store\.rightPanelTab === 'monitor' && \(/, 'LocalRightPanelContent 的 monitor 条件块不见了')
  })
})

describe('G8 响应式契约③：init-state 的键声明（状态形状唯一真源）', () => {
  test('init-state-local 声明 showAuditCenter: false', () => {
    assert.match(INIT_LOCAL, /^\s*showAuditCenter: false,$/m, 'init-state-local 没有声明 showAuditCenter: false')
  })

  test('init-state.js 不重复声明（A 类键只在 local，靠末尾 spread 引入）', () => {
    assert.doesNotMatch(INIT_STATE, /^\s*showAuditCenter\s*[,:]/m, 'init-state.js 也声明了 showAuditCenter（键重复）')
  })

  test('外提前基线把 showAuditCenter 记为本地 A 类键（键集合契约与实现同步）', () => {
    assert.ok(SNAPSHOT.localKeys.includes('showAuditCenter'), '快照 localKeys 缺 showAuditCenter')
    assert.ok(SNAPSHOT.keys.includes('showAuditCenter'), '快照 keys 缺 showAuditCenter')
    const entry = SNAPSHOT.entries.find(e => e.key === 'showAuditCenter')
    assert.ok(entry, '快照 entries 缺 showAuditCenter')
    assert.equal(entry.value, 'false', 'showAuditCenter 的初始化表达式应为 false')
  })

  test('写入口仍是「只翻标志位」：数据加载留在组件里，不进 store', () => {
    assert.match(SYSTEM_MENU, /Store\.prototype\.openAuditCenter = function \(\) \{\s*\n\s*window\.store\.showAuditCenter = true/, 'openAuditCenter 不再只写标志位')
    assert.match(SYSTEM_MENU, /Store\.prototype\.closeAuditCenter = function \(\) \{\s*\n\s*window\.store\.showAuditCenter = false/, 'closeAuditCenter 不再只写标志位')
  })
})
