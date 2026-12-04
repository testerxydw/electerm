/**
 * T5-4f 会话录制 UI 契约测试（顶栏三态 / 右键归并）。
 * jsx 不能在 Node 环境直接 import，按源码正则校验调用形式与结构。
 */
const assert = require('node:assert/strict')
const { it } = require('node:test')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')

const ROOT = join(__dirname, '../../')
const read = p => readFileSync(join(ROOT, p), 'utf8')

// 批次 6（A 类外提）：录制三态图标 `renderRecordIcon` 的实现已搬到 session-bar-local.jsx。
// 下面那条「顶栏三态」读的就是它 —— 从宿主搬走后，宿主里只剩 `{renderRecordIcon(barCtx)}`
// 调用和 props 解构，**读宿主会让这条断言变成空转**（`recPaused` / `toggleSessionRecordPause`
// 在宿主 props 解构里各出现一次，即使 renderer 写坏了也照样匹配）。
// 所以读取目标是实现文件；三个符号各自的承重已逐条用「故意改坏 -local」验过（见 commit body）。
const recordIconJsx = read('client/components/session/session-bar-local.jsx')
const sessionJsx = read('client/components/session/session.jsx')
const indicatorJsx = read('client/components/common/session-rec-indicator.jsx')
const baseJsx = read('client/components/terminal-info/base.jsx')
const settingTerminalJsx = read('client/components/setting-panel/setting-terminal.jsx')
const localesExtra = require('../../app/common/locales-extra')
const termLogJs = read('client/components/terminal/mixins/term-log.jsx')
const contextMenuJs = read('client/components/terminal/mixins/term-context-menu.jsx')

it('T5-4f 顶栏三态: 未录 Play 开始 / 录制中 Stop+Pause / 暂停中 Stop+Play', () => {
  assert.match(recordIconJsx, /PauseCircleFilled\b/)
  assert.match(recordIconJsx, /recPaused\b/)
  assert.match(recordIconJsx, /toggleSessionRecordPause\b/, '暂停/继续必须走 store 单一入口')
  assert.match(
    recordIconJsx,
    /recPaused\s*\n\s*\?[\s\S]*?PlayCircleFilled[\s\S]*?:[\s\S]*?PauseCircleFilled/,
    '暂停态必须显示继续图标'
  )
  assert.match(sessionJsx, /recPaused=\{!!rec\?\.paused\}/)
  assert.match(
    sessionJsx,
    /toggleSessionRecordPause=\{\(\) => window\.store\.toggleSessionRecordPause\(this\.props\.tab\.id\)\}/
  )
  // 浮层暂停态显示「已暂停」时长（文案走 translate，随语言切换）
  assert.match(indicatorJsx, /paused \? `\$\{e\('paused'\)\} \$\{formatDuration\(now - startTime\)\}` : 'REC'/)
  assert.match(indicatorJsx, /\(paused \? ' paused' : ''\)/)
})

it('T5-4f 录制区文案走 translate: 中英文词条齐备, 页面不留裸英文', () => {
  const keys = [
    'openLogDir',
    'sessionRecording',
    'notRecording',
    'recording',
    'paused',
    'recordInput',
    'recordStripOsc',
    'recordAvoidPassword'
  ]
  for (const k of keys) {
    assert.ok(localesExtra.en[k], `en 缺少 ${k}`)
    assert.ok(localesExtra.zh_cn[k], `zh_cn 缺少 ${k}`)
  }
  // 终端日志页与设置页的录制选项必须走 e(key)，不得直接写英文
  for (const key of keys.slice(1)) {
    assert.match(baseJsx, new RegExp(`e\\('${key}'\\)`), `终端日志页未翻译 ${key}`)
  }
  // 设置页改用 upstream ee8f16af 的函数式配置数组：字符串 key + 能力位声明。
  // 「可编辑」= key 出现在终端设置组 rows 里，且 terminalSettingToggles 声明了它
  // （page-settings 只对声明过的 key 生成 bool 字段，否则渲染器不认）。
  const settingOptionsJs = read('client/common/setting-options.js')
  const terminalToggleBlock = settingOptionsJs.match(/terminalSettingToggles = \[([\s\S]*?)\]/)
  assert.ok(terminalToggleBlock, 'terminalSettingToggles 必须存在')
  for (const key of ['recordInput', 'recordStripOsc', 'recordAvoidPassword']) {
    assert.match(settingTerminalJsx, new RegExp(`'${key}'`), `设置页终端区缺少 ${key}`)
    assert.match(terminalToggleBlock[1], new RegExp(`'${key}'`), `terminalSettingToggles 未声明 ${key}`)
  }
  // 本地 fork 新增的通用开关同理：rows 引用了就必须在 commonSettingToggles 里。
  // 2026-12-04 实测：restoreLastSession/autoCloseEmptyPane 只写进 rows 没写进 catalog，
  // settings-page 的 resolveField(undefined) 抛错 -> LazyBoundary 兜底 -> 整页空白。
  const commonToggleBlock = settingOptionsJs.match(/commonSettingToggles = \[([\s\S]*?)\]/)
  assert.ok(commonToggleBlock, 'commonSettingToggles 必须存在')
  const settingCommonJsx = read('client/components/setting-panel/setting-common.jsx')
  for (const key of ['restoreLastSession', 'autoCloseEmptyPane']) {
    assert.match(settingCommonJsx, new RegExp(`'${key}'`), `设置页通用区缺少 ${key}`)
    assert.match(commonToggleBlock[1], new RegExp(`'${key}'`), `commonSettingToggles 未声明 ${key}`)
  }
})

it('T5-4f 右键归并: onRecord 打开终端日志页, 不再直接弹保存框', () => {
  assert.match(termLogJs, /onRecord \(\) \{\s*\n\s*window\.store\.openInfoPanel\(\)/)
  assert.doesNotMatch(termLogJs, /openLogSaveDialog\('record'\)/, '右键不得再直接开保存框')
  assert.doesNotMatch(termLogJs, /onStopRecord/, '停止入口收敛到页面/顶栏')
  // onSaveTerminalLog 保持不动（导出当前缓冲区仍走保存框）
  assert.match(
    termLogJs,
    /async onSaveTerminalLog \(\) \{\s*\n\s*const filePath = await this\.openLogSaveDialog\('saveTerminalLogToFile'\)/
  )
  // 菜单项固定 onRecord, 不再按旧 term-log 状态切换
  assert.match(
    contextMenuJs,
    /key: 'onRecord',\s*\n\s*icon: <iconsMap\.PlayCircleFilled \/>,\s*\n\s*label: e\('record'\)/
  )
  assert.doesNotMatch(contextMenuJs, /onStopRecord/)
})
