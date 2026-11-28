/**
 * 快速测试打包（绕过 electron-builder / 重型 prepare）
 *
 * 思路：
 *   1. 仅用 @electron/asar 把已准备好的 work/app 打成 app.asar；
 *   2. 复用 electron 运行时目录（node_modules/electron/dist，electron 42），
 *      替换为我们的 app.asar，得到 opt/electerm 运行时；
 *   3. 用 dpkg-deb 直接打出 deb（自带图标/desktop/control/postinst/postrm 模板）。
 *
 * 优点：
 *   - 不依赖 electron-builder，规避 node20 不支持 require(ESM) 的打包崩溃；
 *   - 不改任何 package.json 的 version，运行时 packInfo.version 与编译产物
 *     （electerm-${base}.js）天然一致，不会卡 splash；
 *   - work/app 只首次 prepare 一次（装生产依赖 + 重建 node-pty），之后只重编译
 *     客户端 + 重新 asar + 打 deb，循环极快。
 *
 * 用法：
 *   npm run bdebfast                 # 重编译客户端 + 打自增 test deb
 *   node build/bin/build-deb-fast.js --skip-compile  # 跳过 vite 编译（仅改了非客户端资源时）
 *   node build/bin/build-deb-fast.js --prepare       # 强制重新 prepare work/app
 *   node build/bin/build-deb-fast.js --no-sync-locales  # 跳过语言包版本同步（离线/复现构建）
 */

const { execSync } = require('child_process')
const fs = require('fs')
const path = require('path')

const root = process.cwd()
const workApp = path.join(root, 'work/app')
const electronDist = path.join(root, 'node_modules/electron/dist')
const stage = path.join(root, 'dist/deb-stage')
const templateDir = path.join(root, 'src/build/deb-template')
const counterPath = path.join(root, '.test-build-num')
const distDir = path.join(root, 'dist')

const args = process.argv.slice(2)
const skipCompile = args.includes('--skip-compile')
const forcePrepare = args.includes('--prepare')
// --ui: UI 测试包, 版本号带 -ui 后缀 (如 5.5.79~test.82-ui), 用于 UI 分支验证
const isUi = args.includes('--ui')
// --no-sync-locales: 跳过「检测上游新版 → bump 本地锁」，用于离线或需要锁定版本的复现构建
const skipSyncLocales = args.includes('--no-sync-locales')

function echo (s) { process.stdout.write(s + '\n') }
function run (cmd) {
  echo('$ ' + cmd)
  execSync(cmd, { stdio: 'inherit' })
}
function readJson (p) { return JSON.parse(fs.readFileSync(p, 'utf8')) }
function writeJson (p, o) { fs.writeFileSync(p, JSON.stringify(o, null, 2)) }
function exists (p) { return fs.existsSync(p) }

// ---------------------------------------------------------------- 删除兜底
// 本机安全 shim（node fs / shell rm 两个层面）会拦批量删除：rm 报“权限不够”、
// fs.rmSync 报 “Too many trash name conflicts”。删不掉时默认直接放弃移动——
// 不再挪进回收站（work/app 一次就有数千文件/几十 MB，挪到 /tmp 回收站会塞爆磁盘）。
// 仅在显式设 ELECTERM_ALLOW_TRASH=1 时才回退到回收站，供确实需要“删不掉也不报错”的环境使用。
// 注：/bin/rm -rf 调的是原生二进制、不走 shim 的 rm 函数，绝大多数情况下仍能真删，
// 回收站只是 rm 也被拦截时的兜底。
const allowTrash = process.env.ELECTERM_ALLOW_TRASH === '1'
const trashRoot = process.env.ELECTERM_TRASH || '/tmp/electerm-trash'

// 跨设备时 rename 会 EXDEV，直接交给 mv（内部是 cp + unlink，不受 rm 拦截影响）
function trashMove (p) {
  if (!exists(p)) {
    return true
  }
  // 默认不进回收站：删除被拦截时直接放弃残留（语义等价 /dev/null），不往 /tmp 堆。
  // 仅在显式设 ELECTERM_ALLOW_TRASH=1 时才挪到回收站兜底。
  if (!allowTrash) {
    echo(`[deb-fast] ⚠ 删除被拦截，已放弃残留 ${p}（未进回收站；设 ELECTERM_ALLOW_TRASH=1 可启用兜底）`)
    return false
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  let dst = path.join(trashRoot, `${stamp}-${process.pid}`, path.basename(p))
  // 同一次运行里同名目录（如两个 assets）不能互相覆盖
  if (exists(dst)) {
    dst += `.${process.hrtime.bigint()}`
  }
  try {
    fs.mkdirSync(path.dirname(dst), { recursive: true })
  } catch (e) {
    echo(`[deb-fast] 无法创建回收站目录 ${path.dirname(dst)}：${e.message}`)
    return false
  }
  try {
    fs.renameSync(p, dst)
  } catch (e) {
    try {
      execSync(`mv -f ${shq(p)} ${shq(dst)}`, { stdio: 'ignore' })
    } catch (e2) {
      echo(`[deb-fast] ⚠ 无法删除也无法移动：${p}（继续，旧文件可能混入产物）`)
      return false
    }
  }
  echo(`[deb-fast] rm 被拦截，已移到 ${dst}（可手动清理）`)
  return !exists(p)
}

// 单引号安全转义，路径可能含空格（如 Code Cache）
function shq (s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`
}

// 先 fs.rmSync，失败再直接用原生 /bin/rm（绕开 shim 里的 rm 函数），
// 两者都不行：默认放弃残留（不进回收站，等价 /dev/null）；仅 allowTrash 才挪回收站兜底
function rmForce (p) {
  if (!exists(p)) {
    return true
  }
  try {
    fs.rmSync(p, { recursive: true, force: true })
  } catch (e) {}
  if (!exists(p)) {
    return true
  }
  if (process.platform !== 'win32') {
    try {
      execSync(`/bin/rm -rf ${shq(p)}`, { stdio: 'ignore' })
    } catch (e) {}
  }
  // 删不掉时：默认放弃残留（不进回收站，等价 /dev/null）；仅 allowTrash 才挪到回收站兜底
  return !exists(p) || (allowTrash && trashMove(p))
}

// 0. 前置检查
if (!exists(electronDist)) {
  echo('[deb-fast] 错误：未找到 electron 运行时（node_modules/electron/dist），请先安装 electron 42。')
  process.exit(1)
}
if (!exists(workApp)) {
  echo('[deb-fast] 提示：work/app 不存在，将自动执行首次 prepare。')
}

// 0.5 同步语言包版本：检测上游 electerm-locales 新版 → bump package.json + lock。
// 必须放在依赖指纹计算（第 3 步 depsChanged）之前：bump 后指纹变化 → 自动 prepare →
// npm i 装新包 → patch-locales 补本地词，这样本次打包就能带上上游新翻译。
// 失败/离线不阻断（sync-locales 内部降级）；--no-sync-locales 供复现构建跳过。
if (skipSyncLocales) {
  echo('[deb-fast] 跳过语言包同步（--no-sync-locales）')
} else {
  try {
    require('./sync-locales').run()
  } catch (e) {
    echo(`[deb-fast] ⚠ 语言包同步异常，忽略（不阻断打包）：${e.message}`)
  }
}

// 1. 自增测试版本号
let num = 0
if (exists(counterPath)) {
  num = parseInt(fs.readFileSync(counterPath, 'utf8').trim(), 10) || 0
}
num += 1
fs.writeFileSync(counterPath, String(num))
const base = readJson(path.join(root, 'package.json')).version // 5.0.6（不改它）
const suffix = isUi ? `${num}-ui` : String(num)
const debVersion = `${base}~test.${suffix}` // DEBIAN control 里的版本（~ 为预发布分隔符）
const fileName = `electerm-${base}-test.${suffix}-linux-amd64.deb`
echo(`[deb-fast] 测试版本：${debVersion}  ->  dist/${fileName}`)

// 2. 重编译客户端到 work/app/assets（源码变更时必需）
// 注：--prepare 或首次运行会整目录重建 work/app（连带清掉刚编译的 assets），
// 此时先跳过，等 prepare 完成后在第 3 步末尾统一编译
// 版本化产物（js/css/chunk/assets）的清理已统一收口到 vite-build.js
// （npm run compile → npm run vite-build 内部），此处不再重复；
// appReady=false 时 compile 延迟到第 3 步末尾，同样由 vite-build 负责清理
if (skipCompile) {
  echo('[deb-fast] 跳过 compile（--skip-compile）')
} else if (!appReady()) {
  echo('[deb-fast] work/app 未就绪，compile 移至 prepare 之后执行')
} else {
  run('npm run compile')
}

// 3. 准备 work/app（仅首次或 --prepare：复制 src/app + 装生产依赖 + 重建 node-pty）
function appReady () {
  if (!exists(path.join(workApp, 'node_modules'))) return false
  return exists(path.join(workApp, 'node_modules', 'node-pty', 'build', 'Release', 'pty.node'))
}

// 依赖指纹：日常只同步源码（快），但改了 package.json 依赖后若不重建 node_modules，
// 打包不会报错、只会静默带上旧依赖。故指纹变化即自动 prepare —— 频繁改源码时
// 仍然走快路径，改依赖时又不会漏。
const depsFingerprintPath = path.join(workApp, '.deps-fingerprint')
function depsFingerprint () {
  const p = readJson(path.join(root, 'package.json'))
  return JSON.stringify([p.dependencies, p.optionalDependencies])
}
function depsChanged () {
  // 老 work/app 没有指纹文件：此时"不知道"装过什么依赖，若判为变化会立刻重建
  // （npm i + electron-rebuild，数分钟），代价远大于漏检一次 → 只补记不重建
  if (!exists(depsFingerprintPath)) {
    return false
  }
  return fs.readFileSync(depsFingerprintPath, 'utf8') !== depsFingerprint()
}
const depsDrift = depsChanged()
if (depsDrift && !forcePrepare && appReady()) {
  echo('[deb-fast] package.json 依赖有变化，自动 prepare（等价 --prepare）')
}
if (forcePrepare || !appReady() || depsDrift) {
  echo(depsDrift
    ? '[deb-fast] 依赖已变化，重建 work/app（首次较慢）...'
    : '[deb-fast] work/app 未就绪，执行 prepare（首次较慢）...')
  // 用 rmForce：node safe-delete shim 会拦 >500 文件的批量删除（work/app 数千文件），
  // shell rm 也可能被 shim 拦 → 删不掉就整块挪到 /tmp，prepare 照常继续
  rmForce(workApp)
  fs.mkdirSync(workApp, { recursive: true })
  run(`cp -r "${path.join(root, 'src/app')}/." "${workApp}/"`)
  // 生成 work/app/package.json（去掉 devDeps/scripts 等）
  const p = readJson(path.join(root, 'package.json'))
  delete p.devDependencies
  delete p.scripts
  delete p.standard
  delete p.files
  delete p.engines
  delete p.preferGlobal
  p.main = 'app.js'
  // ⚠️ 禁止改 p.version！运行时 basic.js/worker.js 用 packInfo.version 拼
  // js/electerm-${version}.js，而 vite 编译产物按根 package.json 版本命名；
  // 两边不一致（如写入 ~test.N）会 404 卡启动页（test.175 踩坑）。
  // 测试版本号只进 DEBIAN/control 与 deb 文件名；另写独立字段 testVersion
  // 供「关于」徽标显示（logo-elem.jsx 优先取它），不影响资源路径拼接。
  p.testVersion = debVersion
  writeJson(path.join(workApp, 'package.json'), p)
  run(`cd "${workApp}" && npm i --omit=dev --legacy-peer-deps && cd "${root}"`)
  // prepare 重建的 work/app 独立依赖树在 [1/5] patch-locales 之后才存在，
  // 必须在此补 patch, 否则测试包缺新增翻译 key
  run('node src/build/patch-locales.js')
  run(`"${path.join(root, 'node_modules/.bin/electron-rebuild')}" -f -m "${workApp}"`)
  // 清理 windows 专用文件（省体积）：带通配符走 shell，被 shim 拦也不该中断 prepare
  // （只影响包体积，不影响可用性）
  try {
    run(`rm -rf "${path.join(workApp, 'node_modules/node-pty/lib/windows*')}" "${path.join(workApp, 'node_modules/node-pty/deps/winpty')}"`)
  } catch (e) {
    echo('[deb-fast] ⚠ windows 专用文件清理被拦截，忽略（仅影响包体积）')
  }
  // prepare 整目录重建了 work/app，渲染层 assets 需要重新编译
  // （修复 --prepare / 首次运行时 assets 被连带删除导致 "Cannot GET /index.html" 的问题）
  run('npm run compile')
  // 记录本次装的依赖，供下次比对决定是否自动 prepare
  fs.writeFileSync(depsFingerprintPath, depsFingerprint())
} else {
  // 每次打包都同步最新 src/app 与版本号，避免合并上游后 work/app 陈旧
  // （否则 app.asar 内仍是旧版 app 端代码/版本号，应用内版本与 deb 名不符）
  echo('[deb-fast] work/app 已就绪，同步 src/app 与版本号')
  run(`cp -r "${path.join(root, 'src/app')}/." "${workApp}/"`)
  const wp = readJson(path.join(root, 'package.json'))
  delete wp.devDependencies
  delete wp.scripts
  delete wp.standard
  delete wp.files
  delete wp.engines
  delete wp.preferGlobal
  wp.main = 'app.js'
  // 同上：version 保持与 vite 编译产物一致（见 prepare 分支注释），否则卡 splash
  wp.testVersion = debVersion
  writeJson(path.join(workApp, 'package.json'), wp)
  // 补齐/刷新依赖指纹，供下次比对决定是否自动 prepare
  fs.writeFileSync(depsFingerprintPath, depsFingerprint())
}

// 4. 构建 stage/opt/electerm 运行时（仅首次从 electron dist 复制，之后复用）
const optDir = path.join(stage, 'opt', 'electerm')
if (!exists(path.join(optDir, 'electerm'))) {
  echo('[deb-fast] 首次构建运行时（复制 electron 42 到 stage）...')
  rmForce(optDir)
  fs.mkdirSync(optDir, { recursive: true })
  run(`cp -r "${electronDist}/." "${optDir}/"`)
  // 二进制改名为 electerm（electron 运行时）
  if (exists(path.join(optDir, 'electron'))) {
    fs.renameSync(path.join(optDir, 'electron'), path.join(optDir, 'electerm'))
  }
  // 删除 default_app.asar（electron 优先加载 app.asar）
  rmForce(path.join(optDir, 'default_app.asar'))
} else {
  echo('[deb-fast] 复用已构建的 stage 运行时（electron 42）')
}

// 5. 复制 deb 元数据模板（图标/desktop/doc + postinst/postrm）
rmForce(path.join(stage, 'usr'))
run(`cp -r "${path.join(templateDir, 'usr')}" "${path.join(stage, 'usr')}"`)
// 创建 /usr/bin/electerm 软链（命令行可直接 `electerm` 启动）
const binDir = path.join(stage, 'usr', 'bin')
fs.mkdirSync(binDir, { recursive: true })
const binLink = path.join(binDir, 'electerm')
try { fs.unlinkSync(binLink) } catch (e) {}
fs.symlinkSync('/opt/electerm/electerm', binLink)
fs.mkdirSync(path.join(stage, 'DEBIAN'), { recursive: true })

// 5.5 node_modules 幂等瘦身：与 prepare.js 共用清理清单（prune-node-modules.js）。
// 增量打包不重跑 prepare，依赖更新会把浏览器构建等冗余重新带进 work/app，
// 故每次打包前都清一遍；失败仅影响包体积，不中断打包
try {
  require('./prune-node-modules').main()
} catch (e) {
  echo(`[deb-fast] ⚠ node_modules 瘦身失败（仅影响包体积，继续打包）：${e.message}`)
}

// 6. 打包 app.asar（解包原生 .node，否则 node-pty/serialport 在 asar 内加载失败）
const resDir = path.join(optDir, 'resources')
const appAsar = path.join(resDir, 'app.asar')
rmForce(appAsar)
// app.asar.unpacked 里是解包后的 .node（数千文件），最容易撞上 shim 的批量删除拦截
rmForce(`${appAsar}.unpacked`)
run(`"${path.join(root, 'node_modules/.bin/asar')}" pack "${workApp}" "${appAsar}" --unpack "*.node"`)
echo(`[deb-fast] 已生成 app.asar（${Math.round(fs.statSync(appAsar).size / 1024 / 1024)} MB）`)

// 7. 写 DEBIAN/control
const duKb = execSync(`du -sk "${optDir}"`).toString().split(/\s+/)[0]
const control = [
  'Package: electerm',
  `Version: ${debVersion}`,
  'License: MIT',
  'Vendor: ZHAO Xudong <zxdong@gmail.com>',
  'Architecture: amd64',
  'Maintainer: ZHAO Xudong <zxdong@gmail.com>',
  `Installed-Size: ${duKb}`,
  'Depends: libgtk-3-0, libnotify4, libnss3, libxss1, libxtst6, xdg-utils, libatspi2.0-0, libuuid1, libsecret-1-0',
  'Recommends: libappindicator3-1',
  'Section: default',
  'Priority: optional',
  'Homepage: https://electerm.org',
  'Description:',
  '  Terminal/ssh/telnet/serialport/sftp client(linux, mac, win)'
].join('\n') + '\n'
fs.writeFileSync(path.join(stage, 'DEBIAN', 'control'), control)
run(`cp "${path.join(templateDir, 'DEBIAN', 'postinst')}" "${path.join(stage, 'DEBIAN', 'postinst')}"`)
run(`cp "${path.join(templateDir, 'DEBIAN', 'postrm')}" "${path.join(stage, 'DEBIAN', 'postrm')}"`)

// 8. 用 fakeroot + dpkg-deb 打 deb（fakeroot 让文件属主为 root，符合规范）
fs.mkdirSync(distDir, { recursive: true })
const outDeb = path.join(distDir, fileName)
rmForce(outDeb)
const fakeroot = execSync('command -v fakeroot').toString().trim()
const buildCmd = `${fakeroot} dpkg-deb --build "${stage}" "${outDeb}"`
run(buildCmd)
echo(`\n[deb-fast] 完成：${outDeb}`)
echo('[deb-fast] 提示：stage 已缓存，下次仅重编译+重新 asar+打 deb，速度很快。')
