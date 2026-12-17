/**
 * prepare the files to be packed
 */

const pack = require('../../../package.json')
const os = require('os')
const { resolve } = require('path')
const polyfills = require('./inject-polyfills')
const { version } = pack
const { mkdir, rm, exec, echo, cp } = require('shelljs')
const dir = 'dist/v' + version
const cwd = process.cwd()

const platform = os.platform()
const isWin = platform === 'win32'

pack.main = 'app.js'
delete pack.scripts
delete pack.standard
delete pack.files
delete pack.engines
delete pack.preferGlobal

if (isWin) {
  delete pack.dependencies['node-bash']
} else {
  delete pack.dependencies['node-powershell']
}

echo('start pack prepare')
// echo('install test deps')
// exec(`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm i -D -E playwright@1.28.1 --no-save && npm i -D -E @playwright/test@1.28.1 --no-save`)
const timeStart = +new Date()
rm('-rf', dir)
rm('-rf', 'dist/latest')

mkdir('-p', dir)
mkdir('-p', 'dist/latest')
cp('-r', 'src/app', 'work/')
// Legacy builds (Electron < 25: the 22.3.27 jobs) get their shims injected
// here, into work/app only. Modern builds copy src/app as-is.
polyfills.main()
rm('-rf', 'work/app/user-config.json')
rm('-rf', 'work/app/localstorage.json')
rm('-rf', 'work/app/nohup.out')
rm('-rf', 'work/app/assets/js/index*')
rm('-rf', 'work/app/assets/js/*.txt')
rm('-rf', 'node_modules/cpu-features')

require('fs').writeFileSync(
  resolve(__dirname, '../../../work/app/package.json'),
  JSON.stringify(
    pack, null, 2
  )
)

exec(`cd work/app && npm i --omit=dev && cd ${cwd}`)
rm('-rf', 'work/app/node_modules/.bin')
// node_modules 幂等瘦身：axios 浏览器构建、node-pty 对端平台文件/测试文件等清理清单
// 统一收口到 prune-node-modules.js（build-deb-fast 的增量打包路径共用同一清单）
require('./prune-node-modules').main()

// Remove cpu-features after npm prune to prevent rebuild issues
rm('-rf', 'node_modules/cpu-features')
rm('-rf', 'work/app/node_modules/cpu-features')

// Windows node-pty：ConPTY 预构建归位 + 删旧版兼容外的多余产物。
// 平台 js/测试文件清理已收口在 prune-node-modules.js，这里只做 Windows 特有步骤。
if (isWin) {
  if (polyfills.electronMajorVersion() >= polyfills.LEGACY_MAJOR) {
    require('./prepare-windows-pty')(resolve('work/app/node_modules/node-pty'), process.arch)
  }
}
// yarn auto clean
cp('-r', 'src/build/bin/.yarnclean', 'work/app/')
exec(`cd work/app && yarn generate-lock-entry > yarn.lock && yarn autoclean --force && cd ${cwd}`)
rm('-rf', 'work/app/.yarnclean')
rm('-rf', 'work/app/package-lock.json')
rm('-rf', 'work/app/yarn.lock')
require('./clean-empty-folders').main()

const endTime = +new Date()
echo(`done pack prepare in ${(endTime - timeStart) / 1000} s`)
