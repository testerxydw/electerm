/**
 * main.jsx 本地挂载外提契约（P1-3）：main.jsx 与 local-boot-registry.jsx 的解耦锁。
 *
 * 判据（docs/ fork-upstream-decouple roadmap · P1-3）：
 * - A 类挂载（6 个弹层 + 右面板 2 个条件块）外提到 local-boot-registry.jsx，
 *   main.jsx 只留两处一行接线；相关 import（含 AuditCenter 的 lazy 声明）一并移入。
 * - **DOM 顺序判定结论（动手前已完成）**：6 个弹层全部是浮层形态 ——
 *   file-preview / remote-archive / dir-mirror / windterm-import / audit-center
 *   五个走 antd Modal（打开时 portal 到 body）；command-palette 关闭时 return
 *   null、打开时根节点 `position: fixed; z-index 3000`（同一父容器下 fixed
 *   不受兄弟顺序影响）。6/6 无一依赖 DOM 兄弟顺序 → 允许合并进一个插入点；
 *   但组件内部相对顺序与外提前一致（快照锁行序）。
 * - B 类（对上游已有代码的值篡改：onResize/online/beforeunload/浅拷贝族/
 *   guiRemoteTab/bottomStack 三变量/rightPanelProps 4 字段/aiChatProps 5 字段等）
 *   逐字留在 main.jsx，不许被顺手搬走或改写。
 * - 快照 main-boot-snapshot.json 存外提前挂载块的源码文本（逐行 trim 保序），
 *   断言这些行序列在 registry 里逐行逐序出现（缩进允许变，内容与顺序不许变）。
 */

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8')

const MAIN = read('src/client/components/main/main.jsx')
const REGISTRY = read('src/client/components/main/local-boot-registry.jsx')
const SNAPSHOT = JSON.parse(read('src/build/decouple/main-boot-snapshot.json'))

// 6 个弹层组件的模块 specifier（main.jsx 不得再 import，registry 必须齐）
const MODAL_SPECS = [
  ['FilePreviewModal', '../sftp/file-preview-modal'],
  ['RemoteArchiveModal', '../sftp/remote-archive-modal'],
  ['DirMirrorModal', '../sftp/dir-mirror-modal'],
  ['WindtermImportModal', '../windterm-import/windterm-import-modal'],
  ['CommandPalette', '../command-palette'],
  ['AuditCenter', '../terminal/audit-center.jsx']
]

/**
 * 断言 blocks（trim 行数组）逐行逐序作为连续子序列出现在 registry 里。
 * @param {string[]} lines 快照块的 trim 行
 * @param {string} name 块名（失败消息用）
 * @returns {void}
 */
function assertBlockInRegistry (lines, name) {
  const registryLines = REGISTRY.split('\n').map(l => l.trim())
  for (let i = 0; i <= registryLines.length - lines.length; i++) {
    let ok = true
    for (let j = 0; j < lines.length; j++) {
      if (registryLines[i + j] !== lines[j]) {
        ok = false
        break
      }
    }
    if (ok) return
  }
  assert.fail(`快照块 ${name} 未在 local-boot-registry.jsx 里逐行逐序出现（内容或顺序被改）`)
}

describe('P1-3 契约①：registry 与外提前快照逐行逐序等价', () => {
  test('快照基线完整', () => {
    assert.equal(SNAPSHOT.schemaVersion, 1)
    for (const key of [
      'sftpPreviewGroup',
      'auditCenter',
      'rightPanelContent',
      'windtermImport',
      'commandPalette',
      'auditCenterLazy'
    ]) {
      assert.ok(Array.isArray(SNAPSHOT.blocks[key]) && SNAPSHOT.blocks[key].length > 0, `快照缺块 ${key}`)
    }
  })

  test('三个 sftp 弹层挂载行逐字在 registry（顺序不变）', () => {
    assertBlockInRegistry(SNAPSHOT.blocks.sftpPreviewGroup, 'sftpPreviewGroup')
  })

  test('审计中心条件 lazy 块逐字在 registry（注释、props、包裹结构都不变）', () => {
    assertBlockInRegistry(SNAPSHOT.blocks.auditCenter, 'auditCenter')
  })

  test('AuditCenter 的 lazy 声明移入 registry，main.jsx 不再有', () => {
    assertBlockInRegistry(SNAPSHOT.blocks.auditCenterLazy, 'auditCenterLazy')
    assert.doesNotMatch(MAIN, /const AuditCenter = lazy/, 'main.jsx 还留着 AuditCenter lazy 声明')
    assert.match(REGISTRY, /const AuditCenter = lazy\(\(\) => import\('\.\.\/terminal\/audit-center\.jsx'\)\)/)
  })

  test('右面板 2 个条件块逐字在 registry（包括 bare { } 包裹行）', () => {
    assertBlockInRegistry(SNAPSHOT.blocks.rightPanelContent, 'rightPanelContent')
  })

  test('WindtermImportModal 与 CommandPalette 挂载行逐字在 registry', () => {
    assertBlockInRegistry(SNAPSHOT.blocks.windtermImport, 'windtermImport')
    assertBlockInRegistry(SNAPSHOT.blocks.commandPalette, 'commandPalette')
  })
})

describe('P1-3 契约②：import 归属——6 个组件模块只在 registry，main.jsx 两处接线', () => {
  test('main.jsx 不再 import 6 个弹层组件模块', () => {
    for (const [, spec] of MODAL_SPECS) {
      const re = new RegExp(`import\\s+\\w+\\s+from\\s+'[^']*${spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`)
      assert.doesNotMatch(MAIN, re, `main.jsx 还在 import ${spec}`)
    }
  })

  test('registry import 齐全（6 个组件 + LazyBoundary + react 的 lazy/Suspense）', () => {
    for (const [name, spec] of MODAL_SPECS.slice(0, 5)) {
      const re = new RegExp(`import ${name} from '${spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`)
      assert.match(REGISTRY, re, `registry 缺 import ${name}`)
    }
    assert.match(REGISTRY, /import \{ lazy, Suspense \} from 'react'/, 'registry 缺 react lazy/Suspense')
    assert.match(REGISTRY, /import LazyBoundary from '\.\.\/common\/lazy-boundary'/, 'registry 缺 LazyBoundary')
    assert.match(REGISTRY, /import TransferPanel from '\.\.\/file-transfer\/transfer-panel'/, 'registry 缺 TransferPanel')
    assert.match(REGISTRY, /import MonitorPanel from '\.\.\/remote-monitor\/monitor-panel'/, 'registry 缺 MonitorPanel')
  })

  test('main.jsx 恰有两处接线，位置正确（弹层组在 RightSidePanel 之前、内容块在其 children 内）', () => {
    assert.match(MAIN, /import \{ LocalModals, LocalRightPanelContent \} from '\.\/local-boot-registry'/, 'main.jsx 没接 registry')
    assert.equal((MAIN.match(/<LocalModals store=\{store\} \/>/g) || []).length, 1, 'LocalModals 应恰挂载一次')
    assert.equal((MAIN.match(/<LocalRightPanelContent store=\{store\} \/>/g) || []).length, 1, 'LocalRightPanelContent 应恰挂载一次')
    const iModals = MAIN.indexOf('<LocalModals store={store} />')
    const iPanel = MAIN.indexOf('<RightSidePanel')
    const iClose = MAIN.indexOf('</RightSidePanel>')
    const iContent = MAIN.indexOf('<LocalRightPanelContent store={store} />')
    assert.ok(iModals >= 0 && iModals < iPanel, '弹层组应挂在 RightSidePanel 之前')
    assert.ok(iContent > iPanel && iContent < iClose, '右面板内容块必须在 RightSidePanel 的 children 内')
    // 内容块占位顺序与外提前一致：AIChat 之后、TerminalInfo 之前
    const iAiChat = MAIN.indexOf('{!isAIDisabled() && <AIChat')
    const iTerminalInfo = MAIN.indexOf('<TerminalInfo')
    assert.ok(iContent > iAiChat && iContent < iTerminalInfo, '内容块顺序漂移（应 AIChat 后 TerminalInfo 前）')
  })
})

describe('P1-3 契约③：B 类逐字留在 main.jsx（关键 token 抽查）', () => {
  test('useEffect 生命线：onResize 校准 + online 复位 + onbeforeunload 改写', () => {
    assert.match(MAIN, /setTimeout\(store\.onResize, 200\)/, 'onResize 200ms 校准不在')
    assert.match(MAIN, /window\.addEventListener\('online', store\.restoreOnline\)/, 'online 复位不在')
    assert.match(MAIN, /store\.saveLastWorkspace\(\)/, 'onbeforeunload 的快照保存不在')
    assert.match(MAIN, /if \(window\.et\.isWebApp\) \{\s*\n\s*store\.beforeExit\(evt\)/, 'webapp 分支不在')
    assert.doesNotMatch(MAIN, /triggerResize/, '已退役的 triggerResize 不许回潮')
  })

  test('浅拷贝族 + 底栏派生 + guiRemoteTab', () => {
    assert.match(MAIN, /const upgradeInfo = \{ \.\.\.store\.upgradeInfo \}/, 'upgradeInfo 浅拷贝不在')
    assert.match(MAIN, /const copiedTransfer = fileTransfers\.map\(t => \(\{ \.\.\.t \}\)\)/, 'copiedTransfer 浅拷贝不在')
    // copiedHistory 随上游 0f1761df9 退役：传输历史弹窗改写为 auto 组件直读
    // window.store.transferHistory（自带追踪），Sidebar 不再经 sidebarProps 收历史，
    // main.jsx 的浅拷贝历史通道整个消失。这里锁「退役后不许再出现双通道」。
    assert.doesNotMatch(MAIN, /copiedHistory/, 'copiedHistory 已随上游 0f1761df9 退役，不许回潮')
    assert.match(MAIN, /const fileTransferChanged = copiedTransfer/, '变更键派生不在')
    assert.match(MAIN, /const guiRemoteTab = \[/, 'guiRemoteTab 派生不在')
    // 上游 0f1761df9：文件管理器页全屏时有传输（进行中或历史）才保留底栏；
    // 本地 #4539 系口径 rdp/vnc/spice 全屏仍不保留（!guiRemoteTab）
    assert.match(MAIN, /'fs-with-footer': fullscreen && \(store\.inActiveFileManager/, 'fs-with-footer 改写不在')
    assert.match(MAIN, /: store\.inActiveTerminal && !guiRemoteTab/, 'rdp/vnc/spice 全屏不保留底栏的本地口径不在')
    assert.match(MAIN, /const bottomStack = resolveBottomStack\(/, 'bottomStack 派生不在')
    for (const v of ['--below-footer-h', '--below-monitor-h', '--bottom-reserved-h']) {
      assert.ok(MAIN.includes(`'${v}'`), `CSS 变量 ${v} 不在`)
    }
    assert.match(MAIN, /resolutions: store\.resolutions\.slice\(\)/, 'resolutions 浅拷贝不在')
    assert.match(MAIN, /leftSideBarIcons: normalizeLeftSideBarIcons\(config\.leftSideBarIcons\)/, '图标 normalize 不在')
  })

  test('rightPanelProps 4 个追加字段 + aiChatProps 5 个追加字段', () => {
    for (const k of ['inTerminalTab', 'hasShellSession', 'cmdHistoryInRightPanel', 'quickCommandsInRightPanel']) {
      assert.match(MAIN, new RegExp(`${k}: store\\.${k}`), `rightPanelProps 缺 ${k}`)
    }
    for (const k of ['agentTainted', 'agentTaintedServer', 'agentTaintedTool', 'pendingAiPrompt']) {
      assert.match(MAIN, new RegExp(`${k}: store\\.${k}`), `aiChatProps 缺 ${k}`)
    }
    // B 类篡改不许被搬进 registry
    for (const token of ['agentTainted:', 'pendingAiPrompt:', 'saveLastWorkspace', 'resolveBottomStack']) {
      assert.doesNotMatch(REGISTRY, new RegExp(token.replace(':', '\\s*:')), `B 类内容 ${token} 不该出现在 registry`)
    }
  })

  test('deepCopy 不回潮：main.jsx 与 registry 都不许出现', () => {
    assert.doesNotMatch(MAIN, /deepCopy/, 'main.jsx 出现 deepCopy（浅拷贝治理被破坏）')
    assert.doesNotMatch(REGISTRY, /deepCopy/, 'registry 出现 deepCopy')
  })
})
