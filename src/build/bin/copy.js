/**
 * copy static assets into the built app
 *
 * `work/app/assets` is the web root the packaged app serves (src/app/lib/file-server.js),
 * and the file-manager icons are fetched from `icons/` (src/app/common/runtime-constants.js),
 * so this copy is what makes them exist at runtime.
 *
 * The destination is removed first on purpose: shelljs `cp -r` copies *into* an existing
 * directory, so a second `npm run compile` without a `npm run clean` would create
 * `assets/icons/icons` and then fail. Removing it also drops icons deleted upstream.
 */
const { resolve, join, dirname } = require('path')
const fs = require('fs')
const { cp, rm } = require('shelljs')

const rootPack = resolve(__dirname, '../../../package.json')
const appPack = resolve(__dirname, '../../../work/app/package.json')

// vite 产物按根 package.json 的 version 命名（js/electerm-${version}.js），
// 但运行时 basic.js 用 packInfo.version（= work/app/package.json）拼入口 URL。
// 上游升版本后只跑 compile 而不重新 prepare，两边就会错开：html 是新版、
// basic.js 还在请求旧文件，404 卡死启动页（合并 v5.10.1 时踩过）。
// 只 patch version，保留 prepare 写进 work/app 的 testVersion 等字段。
if (fs.existsSync(appPack)) {
  const root = JSON.parse(fs.readFileSync(rootPack, 'utf8'))
  const built = JSON.parse(fs.readFileSync(appPack, 'utf8'))
  if (built.version !== root.version) {
    built.version = root.version
    fs.writeFileSync(appPack, JSON.stringify(built, null, 2) + '\n')
    console.log('[copy] sync work/app version -> ' + root.version)
  }
}

const from = resolve(
  __dirname,
  '../../../node_modules/electerm-icons/icons'
)
const to = resolve(
  __dirname,
  '../../../work/app/assets/icons'
)

rm('-rf', to)
cp('-r', from, to)

/**
 * 主进程源码增量同步 `src/app/**` → `work/app/**`。
 *
 * 为什么需要：`src/app → work/app` 原本只在 `prepare.js` 里 `cp -r src/app work/`，
 * 而 `npm run compile` 只做 vite 产物 + icons。于是"改了 src/app 却只跑 compile"时，
 * work/app 里还是旧副本：i18n 新增 key 查不到 → 界面直接回显驼峰 key，真机验收假红
 * （v5.12.7 的 WindTerm 导入验收就踩过）。
 *
 * 口径：按内容比对，只覆盖内容不同/缺失的文件，幂等（重跑 N=0）；
 * 跳过 `node_modules` 与 `src/app/package.json`（work/app/package.json 的
 * testVersion 由 prepare 写入，不能被源码副本覆盖）。
 */
const syncSrcApp = resolve(__dirname, '../../../src/app')
const syncWorkApp = resolve(__dirname, '../../../work/app')
const SKIP_TOP_DIRS = new Set(['node_modules'])
const SKIP_REL_FILES = new Set(['package.json'])

function syncAppTree (srcDir, dstDir, relBase, counter) {
  let entries = []
  try {
    entries = fs.readdirSync(srcDir, { withFileTypes: true })
  } catch (e) {
    return
  }
  for (const entry of entries) {
    const rel = relBase ? relBase + '/' + entry.name : entry.name
    if (!relBase && SKIP_TOP_DIRS.has(entry.name)) {
      continue
    }
    if (SKIP_REL_FILES.has(rel)) {
      continue
    }
    const src = join(srcDir, entry.name)
    const dst = join(dstDir, entry.name)
    if (entry.isDirectory()) {
      fs.mkdirSync(dst, { recursive: true })
      syncAppTree(src, dst, rel, counter)
      continue
    }
    if (!entry.isFile()) {
      continue
    }
    let same = false
    try {
      same = fs.readFileSync(src).equals(fs.readFileSync(dst))
    } catch (e) {
      same = false
    }
    if (same) {
      continue
    }
    fs.mkdirSync(dirname(dst), { recursive: true })
    fs.copyFileSync(src, dst)
    counter.updated++
  }
}

function syncApp () {
  if (!fs.existsSync(syncSrcApp) || !fs.existsSync(syncWorkApp)) {
    return
  }
  const counter = { updated: 0 }
  syncAppTree(syncSrcApp, syncWorkApp, '', counter)
  console.log('[sync-app] ' + counter.updated + ' updated')
}

syncApp()
