/**
 * 完整输出归档（lossless_output）设置页入口契约。
 *
 * 背景（2026-12-22 修复）：设置页「清理超过 N 天的归档」是本地 fork 功能
 * （fb747667e 引入，实现于 setting-terminal.jsx 旧版 renderArchiveControl）。
 * 上游 435a8b044「Redesign General and Terminal settings」整体重写
 * setting-terminal.jsx 后，本地合并时该行被冲掉——后端 IPC（ipc-local-ops 的
 * losslessArchiveInfo / cleanLosslessArchive）与 lossless-archive.js 都还在，
 * 只有 UI 接线丢了。本次按 §12 A 类外提恢复：实现进 archive-config-local.jsx，
 * 宿主只留 import + 一行 rows 接线。
 *
 * 本 spec 锁三件事，防止下次上游重构再丢：
 *   1. 实现文件存在且走主进程 IPC（渲染层不自己拼路径）；
 *   2. 宿主 rows 里有 losslessArchive 行且 render 指向 -local 文件；
 *   3. 词条仍在 locales-extra（丢词条 = 按钮变裸 key）。
 */
const assert = require('node:assert/strict')
const { it } = require('node:test')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')

const ROOT = join(__dirname, '../../')
const read = p => readFileSync(join(ROOT, p), 'utf8')

const localJsx = read('client/components/setting-panel/archive-config-local.jsx')
const hostJsx = read('client/components/setting-panel/setting-terminal.jsx')
const locales = require('../../app/common/locales-extra')
const ipcOps = read('app/lib/ipc-local-ops.js')

it('archive-config-local: 清理走主进程 cleanLosslessArchive，天数参数透传', () => {
  assert.match(localJsx, /runGlobalAsync\('cleanLosslessArchive',\s*\{\s*days:/,
    '清理必须走主进程 IPC，且按保留天数过滤')
  assert.match(localJsx, /runGlobalAsync\('losslessArchiveInfo'\)/,
    '占用统计必须走主进程 IPC')
  assert.match(localJsx, /runGlobalAsync\('openLosslessArchiveDir'\)/,
    '打开归档目录必须走主进程 IPC')
  assert.doesNotMatch(localJsx, /require\('electron'\)|require\("electron"\)/,
    '渲染层组件不得直接 require electron')
})

it('archive-config-local: 清理结果反馈 removed/freedBytes 且带刷新', () => {
  assert.match(localJsx, /res\.removed/)
  assert.match(localJsx, /res\.freedBytes/)
  assert.match(localJsx, /loadInfo\(\)/, '清理后必须刷新占用统计')
})

it('setting-terminal 宿主：归档行在「会话日志」组且 render 指向 -local', () => {
  assert.match(hostJsx, /import ArchiveConfigLocal from '\.\/archive-config-local'/,
    '宿主必须 import -local 文件（§12 L2 接线）')
  assert.match(hostJsx, /key: 'losslessArchive'[\s\S]{0,200}?render: \(\) => <ArchiveConfigLocal \/>/,
    '宿主 rows 必须有归档行，render 接到 -local 组件')
  // 行必须落在「会话日志」组内（sessionLogPath 所在的 group）
  const logGroup = hostJsx.match(/\{\s*title: e\('settingsSessionLogs'\),[\s\S]*?\n {4}\}/)
  assert.ok(logGroup, 'settingsSessionLogs 组必须存在')
  assert.match(logGroup[0], /losslessArchive/, '归档行必须挂在「会话日志」组里')
})

it('locales-extra：归档/清理词条双语言齐全（丢词条 = 按钮变裸 key）', () => {
  for (const key of [
    'losslessArchive', 'losslessArchiveUsage', 'openArchiveDir',
    'cleanArchive', 'cleanArchiveTitle', 'cleanArchiveKeepDays',
    'cleanArchiveDone', 'cleanArchiveEmpty'
  ]) {
    assert.ok(locales.en && locales.en[key], `en 词条缺失: ${key}`)
    assert.ok(locales.zh_cn && locales.zh_cn[key], `zh_cn 词条缺失: ${key}`)
  }
})

it('后端接线仍在：ipc-local-ops 导出四个归档动作（防宿主丢失后的静默残废）', () => {
  for (const fn of [
    'openLosslessArchiveDir', 'revealLosslessArchive',
    'losslessArchiveInfo', 'cleanLosslessArchive'
  ]) {
    assert.match(ipcOps, new RegExp(`^\\s{4}${fn},$`, 'm'), `asyncGlobals 导出缺失: ${fn}`)
  }
})
