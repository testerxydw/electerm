/**
 * agent ESM 沙箱夹具 —— 在 Node 里直连加载渲染层 ESM 链（agent.js 一族）。
 *
 * 为什么需要它：`agent.js`/`agent-tools.js` 的 import 都不带 `.js` 扩展名
 * （bundler 会解析，Node 不会），直接 `import` 报 `ERR_MODULE_NOT_FOUND`，
 * 于是行为级测试只能靠源码抽取 —— 抽取测不了 run 循环、路由、取消这些
 * **行为**。本夹具把 import 闭包整体拷到 `os.tmpdir()`、给相对 import 补上
 * `.js`，再用 `pathToFileURL` 动态 import：代码逐字节同源（只改了 specifier），
 * 行为即源码行为。每次调用都从**当前盘上源码**重建，源码一改测试自动跟上。
 *
 * teardown：`cleanup()` 用 `rmSync` 删临时目录（模块已加载进内存，删除无碍）。
 * 注意本仓库环境 shell 的 `rm` 被安全垫片拦，夹具内部一律走 `fs.rmSync`。
 */

const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

/**
 * 解析一个相对 specifier（Electron/bundler 语义：无扩展名时依次试 .js/.jsx/index.js）。
 * @param {string} fromFile
 * @param {string} spec
 * @returns {string|null}
 */
function resolveSpec (fromFile, spec) {
  if (!spec.startsWith('.')) {
    return null
  }
  const base = path.resolve(path.dirname(fromFile), spec)
  for (const candidate of [base, base + '.js', base + '.jsx', path.join(base, 'index.js')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate
    }
  }
  return null
}

/**
 * 从入口出发遍历静态 import 闭包（裸包名导入不是相对路径，保持原样）。
 * @param {string} entry
 * @returns {Set<string>}
 */
function walkGraph (entry) {
  const seen = new Set()
  const walk = (file) => {
    if (seen.has(file)) {
      return
    }
    seen.add(file)
    const source = fs.readFileSync(file, 'utf8')
    const re = /(?:import|export)[^'"`]*?from\s*['"]([^'"]+)['"]/g
    let match
    while ((match = re.exec(source)) !== null) {
      const resolved = resolveSpec(file, match[1])
      if (resolved && resolved.endsWith('.js')) {
        walk(resolved)
      }
    }
  }
  walk(entry)
  return seen
}

/**
 * 找出闭包里"**被引用但不是 `.js`**"的模块 —— 也就是 Node 直连加载不了的依赖。
 *
 * 目前全部是 `.jsx`（`walkGraph` 只收 `.js`）：这些文件的 specifier 会被
 * `rewriteSpecifiers` 补成 `.js`，而沙箱里没有对应文件，于是 Node 报
 * `ERR_MODULE_NOT_FOUND: …/xxx.js`。它们必须逐个手工补桩（React 组件链不是
 * 这些用例要测的东西），本函数就是"到底有几个、分别被谁引用"的清单来源。
 *
 * 这份清单**必须被桩覆盖**：`buildAgentSandbox` 建完会自查，缺一个就带着
 * 文件名抛错 —— 否则下一个人看到的是 Node 那句与夹具无关的 MODULE_NOT_FOUND。
 * @param {Set<string>} files walkGraph 的输出
 * @param {string} repoRoot 仓库根绝对路径
 * @returns {Map<string, string>} 需要的桩路径（`.jsx` → `.js`）→ 引用方相对路径
 */
function collectNonJsDeps (files, repoRoot) {
  const out = new Map()
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
    const re = /(?:import|export)[^'"`]*?from\s*['"]([^'"]+)['"]/g
    let match
    while ((match = re.exec(source)) !== null) {
      const resolved = resolveSpec(file, match[1])
      if (!resolved || resolved.endsWith('.js')) {
        continue
      }
      out.set(
        path.relative(repoRoot, resolved).replace(/\.jsx$/, '.js'),
        path.relative(repoRoot, file)
      )
    }
  }
  return out
}

/**
 * bundler-only 资源扩展名。Node 的 ESM loader 不认识它们，直连 import 会在
 * **模块求值阶段**抛 `ERR_UNKNOWN_FILE_EXTENSION`，整条闭包都加载不出来。
 * 沙箱存在的意义就是"绕开 bundler 语义"，所以按 bundler 的做法把资源换成
 * 可求值的桩 —— 而不是去改引入方（`constants.js` 是上游基线，一个字不许动）。
 *
 * 现场：上游 PR #4851 让 `agent-settings.js` import 了 `common/constants`，
 * 后者顶层 import 三张 PNG（2018 年就在）。于是整个 agent 沙箱家族在模块
 * 求值阶段就死，M10-③ / M18 / M19 的字节冻结实际上没人看着。
 */
const ASSET_EXT_RE = /\.(png|jpe?g|gif|svg|webp|avif|ico|bmp|woff2?|ttf|otf|eot)$/i

// 桩用**裸 specifier**引用，落在沙箱自己的 `node_modules/` 下：这样任意深度
// 的文件都能解析到它，不需要按每个文件算相对路径。名字带 `ea-` 前缀，避免
// 与真实依赖撞名。
const ASSET_STUB_SPECIFIER = 'ea-asset-stub'
const ASSET_STUB_SOURCE = "export default ''\n"

/**
 * 改 specifier：资源导入换成桩，相对导入补 `.js`（已带 `.js` 的原样保留）。
 *
 * 必须是**单趟**判断：分两趟做的话，`./a.png` 会先被补成 `./a.png.js`，第二趟
 * 就再也认不出它是资源了 —— 那种"顺序一换就失效"的写法正是这个夹具要避免的。
 * @param {string} source
 * @returns {string}
 */
function rewriteSpecifiers (source) {
  return source.replace(/(from\s+')([^']+)(')/g, (whole, head, spec, tail) => {
    if (ASSET_EXT_RE.test(spec)) {
      return head + ASSET_STUB_SPECIFIER + tail
    }
    // 只补 .js：已带 .js/.jsx/.mjs/.cjs/.json 的不重复补
    if (spec.startsWith('.') && !/\.(js|jsx|mjs|cjs|json)$/.test(spec)) {
      return head + spec + '.js' + tail
    }
    return whole
  })
}

/**
 * 在沙箱里写出资源桩包（`node_modules/ea-asset-stub`）。
 * @param {string} tmpRoot 沙箱根
 * @param {Array<string>} created 需要登记的绝对路径清单（cleanup 用）
 * @returns {void}
 */
function writeAssetStub (tmpRoot, created) {
  const pkgDir = path.join(tmpRoot, 'node_modules', ASSET_STUB_SPECIFIER)
  fs.mkdirSync(pkgDir, { recursive: true })
  // `type: module` 不能省：没有它 Node 会按 CJS 解析 index.js，
  // `export default` 直接语法错。
  const pkgJson = path.join(pkgDir, 'package.json')
  fs.writeFileSync(pkgJson, JSON.stringify({
    name: ASSET_STUB_SPECIFIER,
    version: '0.0.0',
    type: 'module',
    main: 'index.js'
  }, null, 2) + '\n')
  created.push(pkgJson)
  const index = path.join(pkgDir, 'index.js')
  fs.writeFileSync(index, ASSET_STUB_SOURCE)
  created.push(index)
}

/**
 * 删整棵临时树。`fs.rmSync` 在本开发环境被安全垫片拦到回收站，其 trash
 * helper 会握住继承的 stdio 管道 —— 测试管线（管道/后台任务）会被整体挂死。
 * 所以这里**只逐个 unlink 文件**（unlinkSync 不走回收站流程）；目录本身：
 * `CODEBUDDY_SAFE_DELETE_ENABLED` 未设置（即真实 CI / gate 命令 `env -u …`）
 * 时用 rmSync 深删，垫片激活时跳过目录删除 —— 沙箱建在
 * `node_modules/.cache/` 下，空目录对 git 不可见、对构建无影响。
 * @param {string} dir
 * @param {Array<string>} createdFiles 绝对路径清单
 * @returns {void}
 */
function cleanupSandbox (dir, createdFiles) {
  for (const file of createdFiles) {
    try {
      fs.unlinkSync(file)
    } catch (_) {
      // already gone
    }
  }
  if (process.env.CODEBUDDY_SAFE_DELETE_ENABLED) {
    // 垫片激活的开发机：留空目录，不碰 rmSync/rmdir（会挂管线）。
    return
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch (_) {
    // best effort
  }
}

// L3 fork 后的真实入口：本地 agent 循环在 `agent-local.js`，宿主 `agent.js`
// 保持上游基线（上游那份没有 guard/block/taint 这一整套）。默认入口必须指向
// 本地这份 —— 否则沙箱建出来的是**上游闭包**，`common/external-tool-guard.js`
// 与 `common/untrusted-block.js` 根本不会被拷进来。
const AGENT_LOCAL = path.resolve(__dirname, '../../client/components/ai/agent-local.js')

/**
 * 沙箱里用空实现覆盖掉的依赖。
 *
 * 两类：
 * 1. **`.jsx` 依赖**（React 组件链 / 浏览器 API）—— `walkGraph` 只收 `.js`，
 *    它们的 specifier 会被补成 `.js`，沙箱里必须有个同名 `.js` 桩。闭包里这类
 *    依赖由 `collectNonJsDeps` 枚举，`buildAgentSandbox` 建完自查是否全覆盖。
 * 2. 需要浏览器/终端环境、模块求值期就会炸的 `.js` 模块。
 *
 * 桩只实现"求值期与用例会触达的导出"，行为一律取无害值。
 */
const UI_STUBS = [
  // message.jsx：只有 warning() 被用到，不弹提示
  ['client/components/common/message.js', 'export default { warning () {} }\n'],
  // agent-approval.jsx：审批弹窗，默认拒绝（用例自己要断言的就是"不确认就不调"）
  [
    'client/components/ai/agent-approval.js',
    'export function requestAgentApproval () { return Promise.resolve(\'deny\') }\n' +
    'export function AgentApproval () { return null }\n'
  ],
  // ref.js：全局 ref 注册表，用例只读不写
  [
    'client/components/common/ref.js',
    'export const refs = new Map()\n' +
    'export const refsStatic = new Map()\n' +
    'export const refsTransfers = new Map()\n' +
    'export const refsTabs = new Map()\n' +
    'export const filesRef = new Map()\n'
  ],
  // terminal-apis.js：真终端传输在测试里不存在，调用即报错（比静默成功好排查）
  [
    'client/components/terminal/terminal-apis.js',
    'export async function runCmd () { throw new Error("terminal transport unavailable in tests") }\n' +
    'export async function execCmd () { throw new Error("terminal transport unavailable in tests") }\n'
  ],
  // download.jsx：只在 `terminal-theme.js:183` 的函数体里被调用，求值期不触达
  [
    'client/common/download.js',
    'export default async function stubDownload () {}\n'
  ],
  // term-of-use.jsx：`pendingTermOfUse` 返回 '' 就等于"没有待确认的条款"，
  // 正是 `agent-settings.js:57 if (pendingTermOfUse('sync')) return {}` 想走的
  // 无操作分支；`requireTermOfUse` 直接放行。
  [
    'client/common/term-of-use.js',
    'export function pendingTermOfUse () { return \'\' }\n' +
    'export function requireTermOfUse (type, onConfirmed) { onConfirmed && onConfirmed() }\n'
  ],
  // save-language.jsx：`agent-settings.js:103` 只是把函数放进 setting 的 save 位，
  // 用例不真的落盘
  [
    'client/components/setting-panel/save-language.js',
    'export function saveLanguage () {}\n'
  ],
  // upstream agent-bookmarks.js 新增依赖 (2026-12-04 合并 ee8f16af)
  ['client/common/telnet-prompt.mjs', 'export function parseTelnetPrompt () { return null }\n'],
  ['client/common/constants.js', 'export const settingMap = {}; export const isMacJs = false; export const isWin = false; export const webAppHiddenSettings = []; export const noTerminalBgValue = ""; export const textTerminalBgValue = ""\n'],
  ['client/common/bookmark-schemas.js', 'export const bookmarkSchemas = {}\n'],
  ['client/common/web-bookmark-url.js', 'export function parseWebBookmarkUrl () { return null }\nexport const webBookmarkUrlPattern = /^/\n'],
  ['client/components/ai/agent-redaction.js', 'export function credentialMask (s) { return s }\n'],
  ['client/components/ai/agent-creators.js', 'export const stepProperties = {}\nexport function generateStepId () { return "stub" }\n'],
  ['client/components/terminal/automation/key-sequences.js', 'export const keyOptions = {}; export const keySequence = () => ""\n'],
  ['client/components/shortcuts/shortcut-utils.js', 'export function isShortcutTaken () { return false }\nexport function flattenShortcut () { return "" }\n'],
  ['client/components/shortcuts/terminal-key-combo.js', 'export function shortcutAlternatives (s) { return s.split(",") }\nexport const numberedTabCombos = new Map()\n'],
  ['client/components/shortcuts/get-key-char.js', 'export function getKeyCharacter () { return "" }\nexport function normalizeShortcut (s) { return s }\n'],
  ['client/components/shortcuts/native-hotkey.js', 'export function readNativeKeyLayout () { return { altChar: "", ctrlChar: "" } }\nexport function findShortcutOnSystem () { return null }\n'],
  // upstream agent-settings.js 改用 page-settings.js, 后者 import antd locale (v6 ESM 不含扩展名,
  // node loader 不认) → 直接 stub page-settings.js, 不走 antd
  ['client/components/setting-panel/page-settings.js',
    'export function bool () { return {} }\nexport function string () { return {} }\nexport function strings () { return {} }\n' +
    'export function select () { return {} }\nexport function namedOptions () { return {} }\nexport function pageSettings () { return {} }\n' +
    'export function resolveField () { return {} }\nexport function validateValue () { return true }\n' +
    'export const defaultValidationMessages = {}\nexport const validationError = {}\n'
  ],
  // settings-patch.js 被 upstream agent-settings.js 间接引用, 也 stub 掉
  ['client/components/setting-panel/settings-patch.js',
    'export function applySettingsPatch () {}\nexport const fieldKey = ""\nexport const validationError = {}\n'
  ]
]

/**
 * 让**当前**的 `window` 具备沙箱模块图求值期必需的形状。
 *
 * 为什么必须在这里做，而不是各 spec 自己装：上游 PR #4851 让
 * `agent-settings.js` import 了 `common/constants.js`，后者顶层第 9 行
 * `typeof window.et.packInfo === 'undefined' ? window.pre.packInfo : …`、
 * 第 19 行再取 `.version` —— 模块**求值期**就要 `pre.packInfo` 是个对象。
 *
 * 而各 spec 的用法是「先 `buildAgentSandbox()` → `import()` → 再把
 * `globalThis.window` 换成自己那份 `world.window`」，并且**每个用例各建一次
 * 沙箱**（换 URL = 重新求值）。所以到第二个用例时，global 上已经不是最小桩
 * 而是用例自己的 window 了 —— 只靠"模块加载时装一次"必然漏。
 *
 * `buildAgentSandbox()` 恰好是"紧邻 import 之前"的唯一公共入口，在这里补齐。
 * **只加不减**：用例已有的字段一律不动，只补缺的那几个。
 * @returns {object} 补好的 window
 */
function ensureWindowShape () {
  if (typeof globalThis.window === 'undefined' || !globalThis.window) {
    globalThis.window = {
      et: {},
      pre: { packInfo: {} },
      navigator: {},
      innerWidth: 1200
    }
    return globalThis.window
  }
  const w = globalThis.window
  if (!w.et) w.et = {}
  if (!w.pre) w.pre = {}
  if (!w.pre.packInfo) w.pre.packInfo = {}
  return w
}

/**
 * 拷贝 agent-local.js 的 import 闭包到临时目录并返回可 import 的 URL。
 *
 * 沙箱目录必须落在**仓库内**（`node_modules/.cache/` 下）：闭包里有裸包名
 * 导入（`uid.js` → `nanoid`），Node 的 node_modules 解析逐级向上，放到
 * /tmp 就断了；`.cache/` 又保证沙箱对 git 不可见。
 * @param {string} [entry] 入口文件绝对路径，默认 `AGENT_LOCAL`（`agent-local.js`）
 * @returns {{url: string, dir: string, cleanup: Function}}
 */
function buildAgentSandbox (entry) {
  // 紧邻 import 之前补齐 window 形状（见 ensureWindowShape 的说明）——
  // 放在这里而不是各 spec 里，是为了"每个用例各建一次沙箱"的用法不会漏。
  ensureWindowShape()
  const entryFile = entry || AGENT_LOCAL
  const repoRoot = path.resolve(__dirname, '../..')
  const files = walkGraph(entryFile)
  const cacheRoot = path.join(repoRoot, 'node_modules', '.cache')
  fs.mkdirSync(cacheRoot, { recursive: true })
  const tmpRoot = fs.mkdtempSync(path.join(cacheRoot, 'agent-esm-sandbox-'))
  const created = []
  for (const file of files) {
    const rel = path.relative(repoRoot, file)
    const target = path.join(tmpRoot, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, rewriteSpecifiers(fs.readFileSync(file, 'utf8')))
    created.push(target)
  }
  for (const [relativePath, source] of UI_STUBS) {
    const target = path.join(tmpRoot, relativePath)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, source)
    created.push(target)
  }
  writeAssetStub(tmpRoot, created)
  // 自查：闭包里"被引用但不是 .js"的模块是否都被桩覆盖了。缺一个就在这里
  // 点名抛错，而不是把一句 Node 的 MODULE_NOT_FOUND 甩给下一个排查的人。
  const missingStubs = [...collectNonJsDeps(files, repoRoot)]
    .filter(([stubRel]) => !fs.existsSync(path.join(tmpRoot, stubRel)))
  if (missingStubs.length) {
    throw new Error(
      'agent 沙箱缺少 .jsx 依赖的桩（在 UI_STUBS 里补上，别改被引用的产品代码）：\n' +
      missingStubs.map(([stubRel, importer]) => `  ${stubRel}  ← ${importer}`).join('\n')
    )
  }
  const relEntry = path.relative(repoRoot, entryFile)
  return {
    url: pathToFileURL(path.join(tmpRoot, relEntry)).href,
    dir: tmpRoot,
    cleanup: () => cleanupSandbox(tmpRoot, created)
  }
}

module.exports = {
  buildAgentSandbox,
  rewriteSpecifiers,
  walkGraph,
  collectNonJsDeps,
  cleanupSandbox,
  writeAssetStub,
  ensureWindowShape,
  AGENT_LOCAL,
  ASSET_STUB_SPECIFIER,
  ASSET_STUB_SOURCE,
  UI_STUBS
}
