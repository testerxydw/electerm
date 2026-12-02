/**
 * ai-chat.jsx 来源条与审批注册外提契约（P1-9 G3+G4）：ai-chat.jsx 与
 * ai-source-bar.jsx / ai-approval-registration.js 的解耦锁。
 *
 * 判据（docs/ fork-upstream-decouple roadmap · P1-9 用户拍板保守方案，只做
 * G3+G4 两组）：
 * - G3（会话来源提示条）：aiSource 计算 + renderSourceBar 整体外提为独立
 *   组件 AiSourceBar（props 注入，不自建 store 访问）；递交侧 `entry.source`
 *   快照写入与 handleSubmit 交织，留宿主不动。
 * - G4（T04 审批注册）：window.mcpConfirmExternalTool 赋值块 + 相关 import
 *   外提为导出函数 registerMcpConfirmExternalTool；宿主在模块顶层装配段
 *   （全部 import 之后）一行调用，副作用时机与外提前一致。
 * - G1（图片附件通道 ~300 行）与 G2（外部递交 ~60 行）明确不做：关键锚点
 *   逐字留在宿主。
 * - 快照 ai-chat-decouple-snapshot.json 存外提前两块源码文本（逐行 trim
 *   保序）。归一化约定：
 *   ① sourceBarBlock：`props.activeTabId` → `activeTabId`、
 *      `props.showChatSessions` → `showChatSessions`（props 解构注入）；
 *      `function renderSourceBar () {` 声明行溶解为组件签名（不在 needle）；
 *      `const e = window.translate` 是新文件补的取值行（不在快照）。
 *   ② approvalMountIf：if 块随导出函数收缩，`export function ...` 声明行
 *      不在快照；装配注释逐字、import 行逐字。原 import 区注释第 4-5 行
 *      （「注入点注册见文件尾…」）是宿主视角的指引，语义由新文件头注释的
 *      「全部 import 之后」承接，不再逐字搬运。
 */

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8')

const HOST = read('src/client/components/ai/ai-chat.jsx')
const SOURCE_BAR = read('src/client/components/ai/ai-source-bar.jsx')
const REGISTRATION = read('src/client/components/ai/ai-approval-registration.js')
const SNAPSHOT = JSON.parse(read('src/build/decouple/ai-chat-decouple-snapshot.json'))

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
  assert.fail(`快照块 ${name} 未在外提文件里逐行逐序出现（内容或顺序被改）`)
}

describe('P1-9 契约①：快照锁——G3/G4 外提块逐行逐序等价', () => {
  test('快照基线完整', () => {
    assert.equal(SNAPSHOT.schemaVersion, 1)
    for (const key of [
      'sourceBarBlock',
      'approvalImportComment',
      'approvalImportLine',
      'approvalMountComment',
      'approvalMountIf'
    ]) {
      assert.ok(Array.isArray(SNAPSHOT.blocks[key]) && SNAPSHOT.blocks[key].length > 0, `快照缺块 ${key}`)
    }
  })

  test('G3 来源条块经归一化逐行逐序在 AiSourceBar 里', () => {
    const block = SNAPSHOT.blocks.sourceBarBlock
    const norm = l => l
      .replace('props.activeTabId', 'activeTabId')
      .replace('props.showChatSessions', 'showChatSessions')
    // 函数声明行溶解为组件签名，不进 needle；注释行单独逐字锁
    const needle = block
      .filter(l => l && !l.startsWith('//') && l !== 'function renderSourceBar () {')
      .map(norm)
    const hay = SOURCE_BAR.split('\n')
      .map(l => l.trim())
      .filter(l => l && !l.startsWith('//') && !l.startsWith('*') && !l.startsWith('/*'))
    assertContiguousSubsequence(needle, hay, 'sourceBarBlock')
    for (const line of block) {
      if (line.startsWith('//')) {
        assert.ok(SOURCE_BAR.includes(line), `来源条注释丢失：${line.slice(0, 30)}…`)
      }
    }
  })

  test('G4 装配注释 6 行逐字 + if 块逐行逐序在 registerMcpConfirmExternalTool 里', () => {
    const regLines = REGISTRATION.split('\n').map(l => l.trim())
    assertContiguousSubsequence(
      SNAPSHOT.blocks.approvalMountComment,
      regLines,
      'approvalMountComment'
    )
    assertContiguousSubsequence(
      SNAPSHOT.blocks.approvalMountIf,
      regLines,
      'approvalMountIf'
    )
    assert.equal(
      SNAPSHOT.blocks.approvalImportLine[0],
      "import confirmExternalToolApproval from '../common/mcp-tool-approval.jsx'"
    )
    assert.ok(regLines.includes(SNAPSHOT.blocks.approvalImportLine[0]), '新文件缺审批弹窗 import 行')
    // 原 import 区注释的第 4-5 行（宿主视角指引）由头注释承接时机语义
    assert.match(REGISTRATION, /全部 import 之后/, '副作用时机契约说明丢失')
    // import/first：import 必须在注释块与函数之前
    const iImport = regLines.indexOf(SNAPSHOT.blocks.approvalImportLine[0])
    const iFn = regLines.findIndex(l => l.startsWith('export function registerMcpConfirmExternalTool'))
    assert.ok(iImport < iFn, 'import 必须在导出函数之前（import/first）')
  })
})

describe('P1-9 契约②：宿主两处接线恰各 1 次 + 宿主净化', () => {
  test('来源条接线恰 1 次，import 归属正确', () => {
    const wire = '<AiSourceBar sessionHistory={sessionHistory} currentChatSessionId={currentChatSessionId} activeTabId={props.activeTabId} showChatSessions={props.showChatSessions} />'
    assert.equal(HOST.split(wire).length - 1, 1, '来源条接线应恰 1 次')
    assert.match(HOST, /import AiSourceBar from '\.\/ai-source-bar\.jsx'/, '宿主缺 AiSourceBar import')
    assert.doesNotMatch(HOST, /renderSourceBar/, '宿主还留 renderSourceBar')
    assert.doesNotMatch(HOST, /ai-source-context/, '宿主还 import ai-source-context（应随块迁入）')
    assert.doesNotMatch(HOST, /\blatestAiSource\b|\bformatAiSource\b|\bisAiSourceStale\b/, '宿主还有来源计算残留')
  })

  test('审批注册接线恰 1 次，在模块顶层装配段（不在组件体内）', () => {
    assert.equal(HOST.split('registerMcpConfirmExternalTool()').length - 1, 1, '审批注册调用应恰 1 次')
    assert.match(HOST, /import \{ registerMcpConfirmExternalTool \} from '\.\/ai-approval-registration\.js'/, '宿主缺注册函数 import')
    assert.doesNotMatch(HOST, /mcpConfirmExternalTool =/, '宿主还直接赋值 window.mcpConfirmExternalTool')
    assert.doesNotMatch(HOST, /confirmExternalToolApproval/, '宿主还 import 审批弹窗')
    const iCall = HOST.indexOf('registerMcpConfirmExternalTool()')
    const iComponent = HOST.indexOf('export default function AIChat')
    const lastImport = HOST.lastIndexOf('\nimport ')
    assert.ok(iCall > lastImport && iCall < iComponent, '注册调用必须在模块顶层装配段（import 之后、组件之前）')
  })
})

describe('P1-9 契约③：G1/G2 关键锚点逐字留在宿主（明确不做清单）', () => {
  test('G1 图片附件通道锚点', () => {
    assert.match(HOST, /const FILE_ACCEPT = \[/, 'FILE_ACCEPT 不在')
    assert.match(HOST, /function handleFiles \(files\)/, 'handleFiles 不在')
    assert.match(HOST, /MAX_IMAGES_PER_MESSAGE/, '图片预算锚点不在')
    assert.match(HOST, /dropImage|forgetImage/, 'MAX_HISTORY 驱逐的图片清理锚点不在')
    assert.match(HOST, /\.\.\.getAIHistoryConfig\(requestConfig\)/, '图片能力配置消费锚点不在')
  })

  test('G2 外部递交锚点', () => {
    assert.match(HOST, /props\.pendingAiPrompt/, '外部递交消费锚点不在')
    assert.match(HOST, /handleSubmit\(p\.text,\s*p\.source\)/, '递交来源透传锚点不在')
    assert.match(HOST, /window\.store\.pendingAiPrompt = null/, '消费即清锚点不在')
    assert.match(HOST, /agentTainted/, 'agent 污染条锚点不在')
    assert.match(HOST, /evt\.nativeEvent\.isComposing \|\| evt\.keyCode === 229/, 'IME 守卫锚点不在')
    assert.match(HOST, /const MAX_HISTORY = 500/, 'MAX_HISTORY 不在')
  })
})

describe('P1-9 契约④：新文件依赖检查（只 import 本地模块，不自建 store 访问）', () => {
  test('ai-source-bar.jsx 只 import 本地模块', () => {
    const importLines = SOURCE_BAR.split('\n').filter(l => l.trim().startsWith('import '))
    assert.equal(importLines.length, 1, `ai-source-bar.jsx 应恰 1 条 import，实际 ${importLines.length}`)
    assert.match(importLines[0], /from '\.\/ai-source-context'/, '来源条应只依赖 ai-source-context')
    for (const banned of ['electron', '@electron/', 'manate', 'antd', 'window.store']) {
      assert.doesNotMatch(SOURCE_BAR, new RegExp(banned.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `来源条出现 ${banned}`)
    }
  })

  test('ai-approval-registration.js 只 import 本地模块', () => {
    const importLines = REGISTRATION.split('\n').filter(l => l.trim().startsWith('import '))
    assert.equal(importLines.length, 1, `ai-approval-registration.js 应恰 1 条 import，实际 ${importLines.length}`)
    assert.match(importLines[0], /from '\.\.\/common\/mcp-tool-approval\.jsx'/, '注册模块应只依赖审批弹窗')
    assert.doesNotMatch(REGISTRATION, /window\.store/, '注册模块不许访问 store')
  })
})
