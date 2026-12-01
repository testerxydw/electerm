/**
 * 「本地依赖解析 + 双端归属判定」的唯一实现。
 *
 * 为什么必须单独一个模块：这套判据（解析相对 import → 判目标归属 → 判域）同时被
 * `decouple-guard.js` 的 `--mounts` / `--direction` / `--sync-mounts` 和
 * `db-isolation-contract.spec.js` 需要。写两份就是两份真相 —— 一份修好、另一份
 * 继续错，是这类护栏最难查的失效方式。
 *
 * 核心规则（docs/fork-upstream-isolation-design.md §3.2）：
 *
 *   **`db-` 前缀 ≠ 本地数据库模块。**
 *
 * 上游自己也有一批 `db-` 前缀的文件，语义完全不同：
 *   · `src/client/common/db-fix.js`     修的是**书签数据结构**（proxy/sshTunnels
 *                                        字段迁移），db 在这里是 "database
 *                                        migration of bookmark shape"；
 *   · `src/client/store/db-upgrade.js`  store 的**版本升级**，同理。
 * 这两个文件本地一行没改。因此：
 *
 *   一处 local:mount 成立 ⟺ 宿主文件 ∈ 上游  ∧  被挂模块 ∉ 上游
 *
 * 只按文件名前缀判「本地 DB 模块」，会把 `store.js → ./db-upgrade`、
 * `bookmark-upload.js → db-fix`、`sync.js → db-fix` 这三处**上游→上游**的
 * import 也当成挂载点。给它们加哨兵的代价不是"多写了注释"，而是：
 * 上游下次动这几行（加一行、调顺序、换引号）时，哨兵正卡在中间 ——
 * 为了"覆盖完整"给自己造出三个假冲突点，恰好是这套机制要消除的东西。
 */

const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const ROOT = path.join(__dirname, '../../..')

/** 仓库根目录的绝对路径。 */
function repoRoot () {
  return ROOT
}

/**
 * 相对 import 说明符 → 仓库相对路径；解析不到或非相对说明符返回 null。
 *
 * 解析不到必须返回 null 而不是猜：调用方把它变成明确错误，绝不能让
 * `slice(start, -1)` 那类静默空串一路传下去。
 * @param {string} fromRel 发起 import 的文件（仓库相对）
 * @param {string} spec import 说明符原文
 * @returns {string|null} 目标文件的仓库相对路径（`/` 分隔）
 */
function resolveModule (fromRel, spec) {
  if (!spec || !spec.startsWith('.')) return null
  const base = path.resolve(ROOT, path.dirname(fromRel), spec)
  const cands = [
    base,
    base + '.js',
    base + '.jsx',
    path.join(base, 'index.js'),
    path.join(base, 'index.jsx')
  ]
  for (const cand of cands) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      return path.relative(ROOT, cand).split(path.sep).join('/')
    }
  }
  return null
}

/**
 * 是否落在 DB 域：`src/client/components/database/**` 或 `src/client/common/db-*`。
 *
 * 这是**域**判定，不是「本地」判定 —— 名字里带 `local` 是历史包袱，
 * 域内的文件完全可以同时存在于上游（如 db-fix.js）。判本地与否一律走
 * `loadUpstreamSourceFiles()` 的成员关系。
 * @param {string} rel 仓库相对路径
 * @returns {boolean}
 */
function isDbDomainPath (rel) {
  if (!rel || !rel.startsWith('src/client/')) return false
  if (rel.startsWith('src/client/components/database/')) return true
  return /^db-[\w-]+\.jsx?$/.test(path.basename(rel))
}

/**
 * 上游基线里的 src/client 源码文件集。
 *
 * git 不可用（无 .git、浅克隆、sandbox 禁子进程）时返回 null，**不返回空集**：
 * 空集会让「目标不在上游」恒真，等于把闸门悄悄打开。调用方必须显式降级并在
 * 报告里留下痕迹。
 * @param {string} base git ref
 * @returns {Set<string>|null}
 */
function loadUpstreamSourceFiles (base) {
  if (!base) return null
  try {
    const out = execFileSync('git', ['ls-tree', '-r', '--name-only', base], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024
    })
    return new Set(
      out.split('\n')
        .map(l => l.trim())
        .filter(f => /^src\/client\/.*\.(js|jsx)$/.test(f))
    )
  } catch (e) {
    return null
  }
}

/**
 * 递归收集源码文件（跳过 node_modules）。
 * @param {string} dir 绝对路径
 * @param {string[]} [acc]
 * @returns {string[]} 仓库相对路径
 */
function walkSources (dir, acc = []) {
  if (!fs.existsSync(dir)) return acc
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue
      walkSources(full, acc)
    } else if (/\.(js|jsx)$/.test(entry.name)) {
      acc.push(path.relative(ROOT, full).split(path.sep).join('/'))
    }
  }
  return acc
}

/**
 * DB 域文件清单：`components/database/**` ∪ `common/db-*`。
 * @returns {string[]} 字典序
 */
function dbDomainFiles () {
  return [
    ...walkSources(path.join(ROOT, 'src/client/components/database')),
    ...fs.readdirSync(path.join(ROOT, 'src/client/common'))
      .filter(n => /^db-[\w-]+\.(js|jsx)$/.test(n))
      .map(n => 'src/client/common/' + n)
  ].sort()
}

/**
 * 把「一组文件的外来相对依赖」按**双端归属**分成两类。
 *
 *   upstreamDeps   目标是上游文件 → 这才是隔离闸门，新增即红
 *   localSiblings  目标是本地新增文件 → 零暴露，自动归类，不进白名单
 *
 * 混在一起会让闸门失去意义：本地文件那 12 条永远不可能被上游动到，
 * 却占了 23 条里的一半，把真正暴露的 11 条稀释掉；而且
 * `derived == whitelisted` 会变得很容易满足，因为两边大半是同一批本地文件。
 *
 * @param {string[]} files 发起依赖的文件（仓库相对）
 * @param {(fromRel: string, spec: string) => string|null} resolve 解析器
 * @param {(src: string) => Object[]} importsIn import 提取器
 * @param {Set<string>|null} upstream 上游文件集；null 时 classified=false
 * @param {(rel: string) => boolean} [inDomain] 域内目标剔除判据
 * @returns {{classified: boolean, upstreamDeps: Object[], localSiblings: Object[], all: Object[]}}
 */
function classifyExternalDeps (files, { resolve, importsIn, upstream, inDomain }) {
  const byTarget = new Map()
  for (const file of files) {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8')
    for (const imp of importsIn(src)) {
      const target = resolve(file, imp.spec)
      if (!target) continue
      if (inDomain && inDomain(target)) continue
      if (!byTarget.has(target)) {
        byTarget.set(target, { file: target, usedBy: new Set(), symbols: new Set() })
      }
      const row = byTarget.get(target)
      row.usedBy.add(file)
      imp.symbols.forEach(s => row.symbols.add(s))
    }
  }
  const all = [...byTarget.values()]
    .map(r => ({ file: r.file, usedBy: r.usedBy.size, symbols: [...r.symbols].sort() }))
    .sort((a, b) => b.usedBy - a.usedBy || a.file.localeCompare(b.file))
  if (!upstream) {
    return { classified: false, upstreamDeps: [], localSiblings: [], all }
  }
  return {
    classified: true,
    upstreamDeps: all.filter(d => upstream.has(d.file)),
    localSiblings: all.filter(d => !upstream.has(d.file)),
    all
  }
}

module.exports = {
  ROOT,
  repoRoot,
  resolveModule,
  isDbDomainPath,
  loadUpstreamSourceFiles,
  walkSources,
  dbDomainFiles,
  classifyExternalDeps
}
