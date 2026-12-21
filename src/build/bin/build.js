// Fail the production build before staging a partial renderer.
const { exec, echo } = require('shelljs')

exec('node ./src/build/bin/vite-build.js')
// 懒加载纪律（本地 A-1）：CM6 必须留在异步 chunk。上游 Rolldown 版 build.js
// 只有 3 步；这里把本地 chunk 断言闸插回 vite-build 与 copy 之间，失败即中止
// 构建，避免主入口悄悄变胖 300KB+（§12 A 类外提：宿主逐行保留，本地检查以
// 独立代码块接入，merge 重放时可一眼识别）。
const chunkCheck = exec('node ./src/build/bin/check-cm6-chunk.js')
if (chunkCheck.code !== 0) {
  echo('CM6 chunk split check FAILED')
  process.exit(1)
}
exec('node ./src/build/bin/copy.js')
exec('node ./src/build/bin/pug.js')
