/**
 * init-state 本地键外提契约（P1-7）：init-state.js 与 init-state-local.js 的解耦锁。
 *
 * 判据（docs/ fork-upstream-decouple roadmap · P1-7）：
 * - A 类（纯追加键，上游基线 6f0ec43c 不存在）20 个外提到 init-state-local.js，
 *   init-state.js 末尾（moveItemIsGroup 之后）一次 spread 引入；
 * - B 类（对上游已有键的值篡改）5 处逐字留在 init-state.js，不许被顺手搬走；
 * - 键集合与外提前快照（init-state-snapshot.json，149 键）相等：
 *   顺序可变（已验证 src/client 无依赖 init-state 键序的消费方），但无增无删无重复；
 * - A 类初始化表达式与快照逐字全等（含 broadcast 的多行对象字面量）；
 * - stub window + ESM 沙箱真实执行一次 initState()（fixtures/init-state-esm-sandbox.js，
 *   代码逐字节同源，只改 specifier），断键集合与 A 类默认值类型。
 *
 * 基线变更记录（不是放宽断言，断言仍是「集合精确相等」）：
 * - 2026-12-02：新增 A 类键 showAuditCenter（G8 审计中心开关的初值）。它在上游
 *   基线里同样不存在，属纯追加；148→149 键、19→20 个 A 类键。加它是因为状态形状
 *   要有唯一真源 —— 此前该键只由 openAuditCenter 首次写入时动态产生。
 */

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const { maskLiterals, objectEntriesAt } = require('../../build/decouple/code-scan.js')
const { buildInitStateSandbox } = require('../fixtures/init-state-esm-sandbox')

const ROOT = path.join(__dirname, '../../..')
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8')

const STATE = read('src/client/store/init-state.js')
const LOCAL = read('src/client/store/init-state-local.js')
const SNAPSHOT = JSON.parse(read('src/build/decouple/init-state-snapshot.json'))
const LOCAL_KEYS = SNAPSHOT.localKeys

/**
 * 解析 init-state.js 的 `return {` 对象条目（对象里应恰有一个 spread）。
 * @param {string} src
 * @returns {{keys: string[], entries: {key: string|null, value: string}[]}}
 */
function stateEntries (src) {
  const clean = maskLiterals(src)
  const ret = clean.indexOf('return {')
  assert.ok(ret >= 0, '找不到 return {')
  return objectEntriesAt(src, clean.indexOf('{', ret))
}

/**
 * 解析 init-state-local.js 的 `return {` 对象条目。
 * @param {string} src
 * @returns {{keys: string[], entries: {key: string|null, value: string}[]}}
 */
function localEntries (src) {
  const clean = maskLiterals(src)
  const ret = clean.indexOf('return {')
  assert.ok(ret >= 0, 'init-state-local.js 找不到 return {')
  return objectEntriesAt(src, clean.indexOf('{', ret))
}

describe('P1-7 契约①：键集合与外提前快照相等（顺序可变，无增无删无重复）', () => {
  const state = stateEntries(STATE)
  const local = localEntries(LOCAL)
  const stateKeys = state.entries.filter(e => e.key).map(e => e.key)
  const localKeys = local.keys
  const combined = [...stateKeys, ...localKeys].sort()
  const expected = [...SNAPSHOT.keys].sort()

  test('快照基线完整（schemaVersion / 键数 / A 类清单）', () => {
    assert.equal(SNAPSHOT.schemaVersion, 1, '快照 schemaVersion 不是 1')
    assert.equal(SNAPSHOT.keys.length, SNAPSHOT.keyCount, '快照键数与 keyCount 不一致')
    assert.equal(SNAPSHOT.keys.length, 150, '外提前基线应为 150 键（上游 03de9d86a 新增 termSearchFocusPending）')
    assert.equal(LOCAL_KEYS.length, 20, 'A 类纯追加键应为 20 个')
    for (const k of LOCAL_KEYS) {
      assert.ok(SNAPSHOT.keys.includes(k), `A 类键 ${k} 不在快照基线里`)
    }
  })

  test('重构后键集合 = 快照键集合', () => {
    assert.deepEqual(combined, expected, '键集合与快照不相等（多了或少了键）')
  })

  test('无重复键：每个快照键在两个文件里恰好出现一次（A 类没删干净 / B 类被误搬都算重复）', () => {
    const counts = new Map()
    for (const k of combined) counts.set(k, (counts.get(k) || 0) + 1)
    const dups = [...counts.entries()].filter(([, n]) => n > 1).map(([k]) => k)
    assert.deepEqual(dups, [], `重复键：${dups.join(', ')}`)
  })

  test('init-state.js 恰有一个 spread，且就是 getLocalInitState(ls)', () => {
    const spreads = state.entries.filter(e => e.key === null)
    assert.equal(spreads.length, 1, `init-state.js 应只有 1 个 spread，实际 ${spreads.length}`)
    assert.equal(spreads[0].value, '...getLocalInitState(ls)', 'spread 不是 ...getLocalInitState(ls)')
  })
})

describe('P1-7 契约②：A 类键与表达式逐字在 init-state-local.js', () => {
  const local = localEntries(LOCAL)
  const valueOf = (key) => {
    const entry = local.entries.find(e => e.key === key)
    assert.ok(entry, `local 的 return 对象里找不到键 ${key}`)
    return entry.value
  }

  test('20 个 A 类键全部只在 local，init-state.js 里不再有任何 A 类键字面量', () => {
    for (const key of LOCAL_KEYS) {
      assert.match(LOCAL, new RegExp(`^\\s*${key}\\s*[,:]`, 'm'), `local 里没有 ${key}`)
      assert.doesNotMatch(STATE, new RegExp(`^\\s*${key}\\s*[,:]`, 'm'), `init-state.js 还残留 ${key}`)
      assert.ok(local.keys.includes(key), `local 的 return 对象里没有 ${key}`)
    }
  })

  test('A 类初始化表达式与快照逐字全等（含 broadcast 多行对象字面量）', () => {
    for (const key of LOCAL_KEYS) {
      const expected = SNAPSHOT.entries.find(e => e.key === key).value
      assert.equal(valueOf(key), expected, `A 类键 ${key} 的表达式与快照不一致`)
    }
  })

  test('splitRatios 的顶层 const 定义与注释一起搬了', () => {
    assert.match(LOCAL, /const splitRatios = ls\.getItemJSON\('splitRatios', \{\}\)/, 'const splitRatios 定义不在 local')
    assert.match(LOCAL, /分屏分界线比例 \(S2-4 \/ #4549\)/, 'splitRatios 的中文注释丢了')
    assert.match(LOCAL, /export default \(ls\) => \{/, 'local 不是 getLocalInitState(ls) 签名')
    assert.doesNotMatch(LOCAL, /^import\s/m, 'local 应零 import（ls 走参数注入，不引第二份 safe-local-storage）')
  })

  test('关键中文注释随键一起搬（搬键丢注释 = 下一个人读不懂默认值为什么长这样）', () => {
    for (const marker of [
      '关掉的 tab 快照栈',
      'config 快照缓存版本',
      '会话顶栏数据',
      '会话录制状态',
      'G1 广播输入（设计 §14.2）',
      'SEC-13（T04）',
      '外部 MCP 工具（设计 P0-1）',
      '递交给 AI 面板的一句话',
      '右面板「监控」页的资源采集',
      '多选批量移动'
    ]) {
      assert.ok(LOCAL.includes(marker), `local 缺注释标记：${marker}`)
    }
  })
})

describe('P1-7 契约③：B 类 5 处值篡改逐字留在 init-state.js，不进 local', () => {
  // 只看 local 的**代码区**：模块文档里刻意记录了「B 类不进本文件」的清单，
  // 对整文件做 doesNotMatch 会误伤文档本身
  const localCode = LOCAL.slice(LOCAL.indexOf('export default (ls)'))

  test('resizeTrigger 删除仍在（上游有、本地删 = B 类，不许搬去 local）', () => {
    assert.doesNotMatch(STATE, /resizeTrigger/, 'init-state.js 出现了 resizeTrigger（B 类删除被破坏）')
    assert.doesNotMatch(localCode, /resizeTrigger/, 'local 代码区不该出现 resizeTrigger')
  })

  test('rightPanelTab 默认 AI 页仍在 init-state.js', () => {
    assert.match(STATE, /rightPanelTab: 'ai'/, "rightPanelTab: 'ai' 不在 init-state.js")
    assert.doesNotMatch(localCode, /rightPanelTab\s*:/, 'rightPanelTab 被搬进 local 了')
  })

  test('rightPanelPinned 三元改写逐字仍在 init-state.js', () => {
    assert.match(
      STATE,
      /rightPanelPinned: ls\.getItem\(rightPanelPinnedKey\) === null\s*\n\s*\? true\s*\n\s*: ls\.getItem\(rightPanelPinnedKey\) === 'true'/,
      'rightPanelPinned 三元改写不在 init-state.js'
    )
    assert.doesNotMatch(localCode, /rightPanelPinned/, 'rightPanelPinned 被搬进 local 了')
  })

  test('两个面板宽度默认值篡改逐字仍在 init-state.js', () => {
    assert.match(STATE, /_rightPanelWidth: parseInt\(ls\.getItem\(rightSidebarWidthKey\), 10\) \|\| 308/, '_rightPanelWidth 308 不在')
    assert.match(STATE, /_leftSidePanelWidth: parseInt\(ls\.getItem\(leftSidePanelWidthKey\), 10\) \|\| 236/, '_leftSidePanelWidth 236 不在')
    assert.doesNotMatch(localCode, /_rightPanelWidth|_leftSidePanelWidth/, '面板宽度键被搬进 local 了')
  })

  test('B 类中文注释也留在 init-state.js（注释和它解释的篡改不能分家）', () => {
    for (const marker of [
      '右侧面板启动时默认收起',
      '对齐重设计草图：右面板默认 AI 页',
      '对齐重设计草图：右面板默认**停靠(dock)**',
      '左侧会话面板启动时默认收起'
    ]) {
      assert.ok(STATE.includes(marker), `init-state.js 缺 B 类注释：${marker}`)
    }
  })
})

describe('P1-7 契约④：接线与真实执行（ESM 沙箱，代码逐字节同源）', () => {
  test('init-state.js 的接线三件套：import、末尾 spread、快照文件在仓库里', () => {
    assert.match(STATE, /import getLocalInitState from '\.\/init-state-local'/, '没有 import getLocalInitState')
    const tail = STATE.slice(STATE.indexOf('moveItemIsGroup: false'))
    assert.match(tail, /\.\.\.getLocalInitState\(ls\)/, 'spread 不在 moveItemIsGroup 之后（对象末尾）')
    assert.match(tail, /\.\.\.getLocalInitState\(ls\)\s*\n\s*\}/, 'spread 之后还插了别的键（A 类必须统一在末尾）')
  })

  test('stub window 执行 initState()：键集合与快照相等，A 类默认值类型正确', async () => {
    const prevWindow = global.window
    const sb = buildInitStateSandbox()
    global.window = {
      translate: s => s,
      innerWidth: 1280,
      localStorage: { getItem: () => null, setItem () {}, removeItem () {} },
      et: { packInfo: {}, isWebApp: false },
      pre: { runSync: () => false, packInfo: {} },
      navigator: {}
    }
    try {
      const mod = await import(sb.url)
      const state = mod.default()
      // 键集合与快照相等（真实执行结果，不只静态文本）
      assert.deepEqual(Object.keys(state).sort(), [...SNAPSHOT.keys].sort(), '执行结果的键集合与快照不等')
      // A 类默认值类型
      assert.deepEqual(state.closedTabs, [])
      assert.deepEqual(state.broadcast, { on: false, sourceTabId: '', targets: [], blocked: null })
      assert.equal(state.broadcastPickerOpen, false)
      assert.equal(state.broadcastPickerMode, 'continuous')
      assert.equal(state.agentTainted, false)
      assert.equal(state.agentTaintedServer, '')
      assert.equal(state.agentTaintedTool, '')
      assert.deepEqual(state.aiMcpTaintLog, [])
      assert.deepEqual(state.mcpExternalTools, [])
      assert.deepEqual(state.mcpExternalToolMeta, {})
      assert.deepEqual(state.mcpServerStates, [])
      assert.equal(state.pendingAiPrompt, null)
      assert.equal(state.rightPanelMonitor, false)
      // G8 审计中心开关：初值必须是显式 false（不是 undefined）。
      // 它同时是 local-boot-registry 的 LocalModals 用 auto 追踪的键，
      // 「声明过」才谈得上状态形状有唯一真源。
      assert.equal(state.showAuditCenter, false, 'showAuditCenter 的初值应为 false')
      assert.equal(state.showWindtermImportModal, false)
      assert.deepEqual(state.moveItemIds, [])
      assert.deepEqual(state.sessionInfoMap, {})
      assert.deepEqual(state.recState, {})
      assert.equal(state._configVersion, 0)
      assert.equal(typeof state.splitRatios, 'object')
      assert.ok(!Array.isArray(state.splitRatios), 'splitRatios 应是普通对象')
      // B 类篡改在执行结果里仍然生效
      assert.equal(state.rightPanelTab, 'ai')
      // 注意：safe-local-storage 的 getItem 是 `window.localStorage.getItem(id) || ''`，
      // 永远不返回 null —— 三元的 `=== null` 分支不可达，无存储时默认走 `=== 'true'`
      // → false。这是执行出来的真实语义（执行前预设 true 是错的，以执行为准）
      assert.equal(state.rightPanelPinned, false, 'rightPanelPinned 无存储时应默认 false（ls.getItem 不返回 null）')
      assert.equal(state._rightPanelWidth, 308)
      assert.equal(state._leftSidePanelWidth, 236)
      assert.ok(!('resizeTrigger' in state), 'resizeTrigger 应已删除')
      // A 类值来自 spread：改 local 模块的产出能反映到执行结果（间接验证接线）
      assert.deepEqual(state.moveItemIds, [])
    } finally {
      if (prevWindow === undefined) delete global.window
      else global.window = prevWindow
      sb.cleanup()
    }
  })
})
