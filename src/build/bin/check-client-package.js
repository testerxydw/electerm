const { readdirSync } = require('node:fs')
const { dirname, isAbsolute, relative, resolve, sep } = require('node:path')

// 上游基线死文件（P2 批次1 L3 fork 的产物），**从构建入口里排除**（路径相对 clientDir）。
//
// 这三个 *-session.jsx 是"逐字节 = 上游基线"的页面：本地全部实现都在同名的
// *-session-local.jsx，消费者只引用后者。上游原文 import 的是 S0 清扫之前的旧
// 文件名（`src/client/components/common/` 下那颗 S0 前的 shell 组件，现名
// session-shell.jsx，见 t1-sweep-guard.spec.js 的 S0 组）—— 旧相对路径在本地
// 解析不到，把它们当构建入口必然 UNRESOLVED_IMPORT（2026-12-02 实测：
// client-package.spec 红）。本注释不写旧名：S0 的"src 里不许再有旧名残留"
// 扫描会把注释一并算作残留。
//
// 三个可选做法里选"跳过"，理由：
// - 新建一颗 S0 前的旧名 shell 垫片 → 违反 S0 契约（旧文件必须不存在，
//   t1-sweep-guard.spec.js 的 S0 组会红）；
// - 删这 3 个文件 → 上游每次改动都变成 delete/modify 冲突，与解耦目标相反；
// - 改它们的 import → 就不再是"逐字节上游基线"，上游合并时会打起来。
//
// 排除的代价 = 这 3 个文件不再被构建校验，所以由 client-package.spec.js 四条断言
// 兜住：列表不许变长、每个被排除的文件必须有存在的受检 -local 替代者、且它们确实
// 还是上游原文（import 仍是旧名）。同一个清单也被 t1-sweep-guard.spec.js 的
// FORKED_UPSTREAM_PAGES 使用（那边的用途是"旧名扫描跳过"），两处口径一致。
const UPSTREAM_BASELINE_PAGES = [
  'components/rdp/rdp-session.jsx',
  'components/spice/spice-session.jsx',
  'components/vnc/vnc-session.jsx'
]

const normalize = p => String(p).replaceAll('\\', '/')

/**
 * 按"发布源码树"的口径构建一遍 client 目录，任何跨树 import / 未解析 import 都算失败。
 * @param {string} clientDir 待检查的 client 目录（src/client 或其拷贝）
 * @returns {Promise<void>}
 */
async function checkClientPackage (clientDir) {
  const { build } = await import('vite')
  const input = readdirSync(clientDir, { recursive: true })
    .filter(file => /\.(?:[cm]?js|jsx)$/.test(file))
    .filter(file => !UPSTREAM_BASELINE_PAGES.includes(normalize(file)))
    .map(file => resolve(clientDir, file))

  await build({
    configFile: false,
    root: clientDir,
    publicDir: false,
    logLevel: 'error',
    build: {
      write: false,
      minify: false,
      rolldownOptions: {
        input,
        external (id, importer) {
          if (!importer) return false
          if (/^\/?src\/app\//.test(id)) {
            throw new Error(`${importer} imports server source: ${id}`)
          }
          if (!id.startsWith('.') && !isAbsolute(id)) return true
          const target = relative(clientDir, resolve(dirname(importer), id))
          if (target === '..' || target.startsWith('..' + sep) || isAbsolute(target)) {
            throw new Error(`${importer} imports outside the published client directory: ${id}`)
          }
          return false
        }
      }
    }
  })
}

module.exports = checkClientPackage
// 供契约 spec 断言"排除清单没变长 / 每个被排除的文件都有受检的替代者"（SSOT：
// 清单只在本文件定义，spec 读这份导出而不是自己抄一份）
module.exports.UPSTREAM_BASELINE_PAGES = UPSTREAM_BASELINE_PAGES
