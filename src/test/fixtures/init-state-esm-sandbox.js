/**
 * init-state ESM 沙箱夹具 —— 在 Node 里直连加载 `src/client/store/init-state.js`
 * 并真实执行 `initState()`。
 *
 * 为什么需要它：init-state.js 的 import 都不带 `.js` 扩展名（bundler 会解析，
 * Node 不会），且它的 import 闭包里有两处 Node 原生加载不了的形态：
 * - `constants.js` 顶层 import 三张 PNG（`@electerm/electerm-resource/res/imgs/…`），
 *   Node 对 .png 报 `ERR_UNKNOWN_FILE_EXTENSION` → `rewriteSpecifiers` 把资源
 *   导入统一改指向沙箱内的 `ea-asset-stub` 桩（桩由 `writeAssetStub` 写出，
 *   与 agent 沙箱共用一份实现）；
 * - `terminal-theme.js` import 的 `download` 实际落在 `download.jsx`（walkGraph
 *   只走 .js），且 React 组件链不是本夹具要测的 → 覆盖为同名 .js 桩。
 *
 * 机制与 agent-esm-sandbox.js 相同：import 闭包整体拷到仓库内
 * `node_modules/.cache/`（裸包名 `manate` 要靠逐级向上的 node_modules 解析，
 * 拷到 /tmp 会断；`.cache/` 对 git 不可见），相对 specifier 补 `.js`，代码
 * 逐字节同源（只改 specifier 与两处桩指向），行为即源码行为。每次调用都从
 * 当前盘上源码重建，源码一改测试自动跟上。
 *
 * 调用方职责：import 前先装好 `global.window` 桩（init-state.js 顶层就有
 * `const e = window.translate`），跑完记得还原。
 */

const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { rewriteSpecifiers, walkGraph, cleanupSandbox, writeAssetStub } = require('./agent-esm-sandbox')

// PNG 资源桩由 `agent-esm-sandbox` 的 `writeAssetStub` 统一写（`rewriteSpecifiers`
// 已经把资源导入改指向它）—— 这里不再自己拼一份，否则两处桩会各自漂。
// download 桩：initSettingItem 的闭包需要 import 解析成功，行为不被 initState 触达
const DOWNLOAD_STUB = 'export default function stubDownload () {}\n'

/**
 * 把 init-state.js 的 import 闭包拷到临时目录，返回可动态 import 的 URL。
 * @param {string} [entry] 入口文件绝对路径，默认 init-state.js
 * @returns {{url: string, dir: string, cleanup: Function}}
 */
function buildInitStateSandbox (entry) {
  const entryFile = entry || path.resolve(__dirname, '../../client/store/init-state.js')
  const repoRoot = path.resolve(__dirname, '../..')
  const files = walkGraph(entryFile)
  const cacheRoot = path.join(repoRoot, 'node_modules', '.cache')
  fs.mkdirSync(cacheRoot, { recursive: true })
  const tmpRoot = fs.mkdtempSync(path.join(cacheRoot, 'init-state-esm-sandbox-'))
  const created = []
  for (const file of files) {
    const rel = path.relative(repoRoot, file)
    const target = path.join(tmpRoot, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const source = rewriteSpecifiers(fs.readFileSync(file, 'utf8'))
    fs.writeFileSync(target, source)
    created.push(target)
  }
  writeAssetStub(tmpRoot, created)
  const stubs = [
    ['client/common/download.js', DOWNLOAD_STUB]
  ]
  for (const [rel, source] of stubs) {
    const target = path.join(tmpRoot, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, source)
    created.push(target)
  }
  const relEntry = path.relative(repoRoot, entryFile)
  return {
    url: pathToFileURL(path.join(tmpRoot, relEntry)).href,
    dir: tmpRoot,
    cleanup: () => cleanupSandbox(tmpRoot, created)
  }
}

module.exports = { buildInitStateSandbox }
