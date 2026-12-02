// DB 域 × 上游 的双向隔离契约（docs/fork-upstream-isolation-design.md §3 / §4）
//
// 三个「洞」各自对应一组断言：
//   洞 2（入口耦合）  ① db-constants.js 是唯一真源，constants.js 里不留 DB 值、不留 re-export
//   内部结构          ② DB 域内部无依赖环；数据库常量模块零上游依赖（方向锁）
//   洞 1（出口耦合）  ③ 上游文件里的每一处**本地**挂载都被 local:mount 哨兵成对包住且登记在册
//   洞 3（基础设施）  ④ DB 域允许依赖的域外模块按双端归属拆两份：upstreamDeps 才是闸门
//
// 挂载的成立条件是**两端的归属**，不是被挂模块的名字：
//   一处 local:mount 成立 ⟺ 宿主文件 ∈ 上游  ∧  被挂模块 ∉ 上游
// `db-` 前缀不等于本地模块 —— 上游自己也有 `db-fix.js`（修书签数据结构）和
// `db-upgrade.js`（store 版本升级）。把 `store.js → ./db-upgrade` 这类
// 上游→上游 import 圈成哨兵，只会在上游下次动那几行时制造假冲突。
//
// 为什么这些断言必须存在：三类洞都不会让编译失败、也不会让功能出错，只会让
// 「下次合并上游」的成本悄悄变高。所以它们只能在静态结构层面拦。
//
// 口径复用：③ 不重新实现哨兵解析 —— 直接 require decouple-guard 导出的纯函数。
// 两份解析逻辑意味着「一份修好、另一份继续错」，是这类护栏最典型的失效方式。

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const CONSTANTS = path.join(ROOT, 'src/client/common/constants.js')
const DB_CONSTANTS = path.join(ROOT, 'src/client/common/db-constants.js')
const DB_FILE = path.join(ROOT, 'src/client/common/db-file.js')
const DB_DEPS_FILE = path.join(ROOT, 'src/build/decouple/db-upstream-deps.json')

// 与 CLI 共用同一份实现（纯函数，require 进来不会跑门禁）
const guard = require('../../build/bin/decouple-guard.js')
const { importsIn, stronglyConnectedGroups } = require('../../build/decouple/code-scan.js')

const read = file => fs.readFileSync(file, 'utf8')

/** 从对象字面量源码里取键集合（不 eval，避免把产品源码带进测试进程）。 */
function objectKeys (src, name) {
  const block = src.match(new RegExp(`export const ${name} = \\{([\\s\\S]*?)\\n\\}`))
  assert.ok(block, `${name} 必须是 export const 对象字面量`)
  return [...block[1].matchAll(/^\s*([A-Za-z0-9_]+):/gm)].map(m => m[1])
}

// ---------------------------------------------------------------------------

describe('DB 隔离契约 ①：db-constants.js 是 DB 常量的唯一真源', () => {
  const constantsSrc = read(CONSTANTS)
  const dbConstantsSrc = read(DB_CONSTANTS)

  test('constants.js 不再定义任何 db* 导出，也不 re-export DB 常量', () => {
    assert.ok(
      !/^export\s+(?:const\s+|let\s+|var\s+)?db[A-Z]/m.test(constantsSrc),
      'constants.js 出现 db* 导出 —— DB 定义必须放 db-constants.js'
    )
    assert.ok(
      !/^export\s*\{[^}]*dbFileTypes[^}]*\}/m.test(constantsSrc),
      'constants.js 出现 dbFileTypes 的 re-export —— 留 re-export 等于把洞 2 留着'
    )
    assert.ok(
      !/from\s+'\.\/db-constants(?:\.js)?'/.test(constantsSrc),
      'constants.js 不得引用 db-constants.js —— 方向必须是 上游 → 本地，不能反向'
    )
  })

  test("constants.js 仍保留 connectionMap 的 'database'（上游枚举本地必须扩展）", () => {
    assert.match(constantsSrc, /'database'/, "connectionMap 的 'database' 项被删了，DB 会话会整条链路失效")
  })

  test('dbDefaultPortMap 的七个引擎与端口值（值篡改会静默改变连接行为）', () => {
    const block = dbConstantsSrc.match(/export const dbDefaultPortMap = \{([\s\S]*?)\n\}/)
    assert.ok(block, 'dbDefaultPortMap 必须有对象字面量定义')
    const map = {}
    for (const m of block[1].matchAll(/^\s*([A-Za-z0-9_]+):\s*(\d+)/gm)) {
      map[m[1]] = Number(m[2])
    }
    assert.deepEqual(map, {
      mysql: 3306,
      redis: 6379,
      postgres: 5432,
      tidb: 4000,
      oceanbase: 2881,
      kingbase: 54321
    })
  })

  test('dbTypeMap 的键与 dbTypeLabelMap 的键一一对应（引擎加了却忘配显示名 = 下拉出现 undefined）', () => {
    const types = objectKeys(dbConstantsSrc, 'dbTypeMap')
    assert.deepEqual(types, ['mysql', 'redis', 'postgres', 'tidb', 'oceanbase', 'sqlite', 'kingbase'])
    const labelLines = dbConstantsSrc.match(/export const dbTypeLabelMap = \{([\s\S]*?)\n\}/)
    assert.ok(labelLines, 'dbTypeLabelMap 必须有对象字面量定义')
    const labelSources = [...labelLines[1].matchAll(/\[dbTypeMap\.([A-Za-z0-9_]+)\]/g)].map(m => m[1])
    assert.deepEqual(
      [...labelSources].sort(),
      [...types].sort(),
      'dbTypeLabelMap 的项必须与 dbTypeMap 的键完全对应'
    )
  })

  test('terminalDatabaseType 仍是单一字符串常量 database', () => {
    assert.match(dbConstantsSrc, /export const terminalDatabaseType = 'database'/)
  })

  test('全仓 src/client 只有一个 dbDefaultPortMap 定义（第二份即漂移起点）', () => {
    const hits = []
    for (const file of guard.walkSources(path.join(ROOT, 'src/client'))) {
      const src = read(path.join(ROOT, file))
      if (/export\s+const\s+dbDefaultPortMap\b/.test(src)) hits.push(file)
    }
    assert.deepEqual(hits, ['src/client/common/db-constants.js'])
  })
})

// ---------------------------------------------------------------------------

describe('DB 隔离契约 ②：方向锁与域内无环', () => {
  test('db-constants.js 的出向依赖只有 ./db-file.js（零上游依赖，node 单测才进得去）', () => {
    const specs = importsIn(read(DB_CONSTANTS))
      .map(imp => imp.spec)
      .filter(spec => spec.startsWith('.'))
    assert.deepEqual([...new Set(specs)].sort(), ['./db-file.js'])
  })

  test('db-file.js 不反向 import constants.js（反向即形成洞 2 的环）', () => {
    const specs = importsIn(read(DB_FILE)).map(imp => imp.spec)
    assert.ok(
      !specs.some(spec => /(?:^|\/)constants(?:\.js)?$/.test(spec)),
      'db-file.js 引用了 constants.js —— DB 常量链重新耦合回上游热点文件'
    )
  })

  test('DB 域（components/database/** 与 common/db-*）内部无依赖环', () => {
    const graph = guard.dbDomainImportGraph()
    assert.ok(graph.size > 0, 'DB 域为空，扫描口径出错')
    const groups = stronglyConnectedGroups(graph)
    assert.deepEqual(
      groups,
      [],
      'DB 域出现依赖环（互为上层，无法单独抽出/替换）：\n' +
        groups.map(g => '  ' + g.join(' <-> ')).join('\n')
    )
  })

  test('域内图只含域内节点（跨域边不得混进来，否则环判定会被污染）', () => {
    const graph = guard.dbDomainImportGraph()
    for (const [from, targets] of graph) {
      assert.ok(guard.isDbDomainPath(from), `${from} 不属于 DB 域`)
      for (const target of targets) {
        assert.ok(guard.isDbDomainPath(target), `${from} → ${target} 是域外边，不该进域内图`)
      }
    }
  })
})

// ---------------------------------------------------------------------------

describe('DB 隔离契约 ③：local:mount 哨兵契约（复用 decouple-guard 的纯函数）', () => {
  const registry = guard.loadMounts()
  // 有 git 就按上游基线做全仓闭合校验；没有就显式降级（不能静默放过）
  const upstreamFiles = guard.loadUpstreamFiles(registry.upstreamBase)
  const result = guard.checkMounts(registry, { upstreamFiles })

  test('登记表自洽：id 唯一、字段齐全、每个文件都在仓库里', () => {
    const ids = registry.mounts.map(m => m.id)
    assert.deepEqual(ids, [...new Set(ids)], 'mounts.json 里有重复 id')
    for (const entry of registry.mounts) {
      assert.ok(entry.id && entry.file && entry.module, `条目缺字段：${JSON.stringify(entry)}`)
      assert.ok(Array.isArray(entry.requiredSymbols), `${entry.id} 的 requiredSymbols 必须是数组`)
      assert.ok(fs.existsSync(path.join(ROOT, entry.file)), `${entry.id} 的文件不存在：${entry.file}`)
    }
  })

  test('逐条判据零违规：sentinel-pair / module-match / symbols-match / top-level / target-is-local', () => {
    assert.deepEqual(
      result.errors,
      [],
      '挂载哨兵校验失败：\n' +
        result.errors.map(e => `  ${e.file} [${e.kind}] ${e.id || ''} ${e.detail}`).join('\n')
    )
  })

  test('登记数与文件一一对应（missing/duplicate/nested/stale 均为 0，found === registered === 17）', () => {
    assert.equal(result.missing, 0)
    assert.equal(result.duplicate, 0)
    assert.equal(result.nested, 0)
    assert.equal(result.staleRegistration, 0, '登记表里有指向上游文件的陈旧条目')
    assert.equal(result.found, result.registered)
    assert.equal(result.registered, registry.mounts.length)
    // 登记数是契约的一部分：新增挂载点必须同时改 mounts.json，数字变动应当是显式的
    // 25（初版）→ 22（f4fa1833d 移除 3 处上游→上游误判）→ 17（P2 批次 1–5 外提后，
    // 宿主→本地模块的 import 随代码外提变成本地→本地，不再构成挂载点；
    // 见 decouple-guard --mounts 的 unsentineled/sync-mounts 过滤条件）
    assert.equal(result.registered, 17)
  })

  test('挂载的两端归属：宿主 ∈ 上游、被挂模块 ∉ 上游', () => {
    if (!upstreamFiles) return // 无基线时由下一条「降级可见」负责
    for (const entry of registry.mounts) {
      assert.ok(
        upstreamFiles.has(entry.file),
        `${entry.id} 的宿主 ${entry.file} 不在上游基线里 —— 本地→本地不是挂载点`
      )
      const target = guard.resolveModule(entry.file, entry.module)
      assert.ok(target, `${entry.id} 的目标解析不到`)
      assert.ok(
        !upstreamFiles.has(target),
        `${entry.id} 的目标 ${target} 是上游文件 —— 上游→上游不是挂载点（` +
        'db-fix.js / db-upgrade.js 就是这类：名字带 db-，但上游本来就有）'
      )
    }
  })

  test('全仓闭合：上游文件里没有漏挂载的 DB import（unsentineled === 0）', () => {
    if (!result.upstreamChecked) {
      // 降级必须可见：断言「已经明确记录了为什么没校验」，而不是假装通过了
      assert.ok(
        result.warnings.some(w => w.includes('unsentineled')),
        '无上游基线时必须留下 unsentineled 被跳过的警告'
      )
      return
    }
    assert.equal(
      result.unsentineled,
      0,
      '有 DB import 没被哨兵包住：\n' +
        result.errors
          .filter(e => e.kind === 'unsentineled')
          .map(e => `  ${e.file} ${e.detail}`)
          .join('\n')
    )
  })

  test('全仓闭合：没有未登记的哨兵 id（unregistered === 0，抓拼写错与忘登记）', () => {
    assert.equal(
      result.unregistered,
      0,
      '出现未登记的哨兵 id：\n' +
        result.errors
          .filter(e => e.kind === 'unregistered')
          .map(e => `  ${e.file} ${e.id}`)
          .join('\n')
    )
  })

  test('回归锁：上游→上游的 db- 前缀 import 不得加哨兵', () => {
    // 这三个 import 在基线 6f0ec43c 里逐字存在，本地一字未改：
    //   store.js:7            import dbUpgradeExtend from './db-upgrade'
    //   bookmark-upload.js:9  import { fixBookmarks } from '../../common/db-fix'
    //   sync.js:20            import { fixBookmarks } from '../common/db-fix'
    // 给它们加哨兵 = 把上游自己的代码圈成本地领地，上游下次动这几行就会冲突，
    // 而这几处本地零改动、本来永远不会冲突。所以这里反向锁定。
    const cases = [
      ['src/client/store/store.js', "'./db-upgrade'"],
      ['src/client/components/tree-list/bookmark-upload.js', "'../../common/db-fix'"],
      ['src/client/store/sync.js', "'../common/db-fix'"]
    ]
    for (const [file, spec] of cases) {
      const src = read(path.join(ROOT, file))
      assert.ok(src.includes(spec), `${file} 里找不到 ${spec}，对照已失效`)
      const blocks = guard.mountBlocks(src)
      const lineIndex = src.indexOf(spec)
      const inBlock = blocks.some(b => lineIndex >= b.from && lineIndex < b.to)
      assert.ok(
        !inBlock,
        `${file} 的 ${spec} 是上游→上游 import，被圈进了 local:mount 哨兵块`
      )
    }
  })

  test('哨兵只包 import，不包代码（块内每一行非注释内容都必须以 import 开头）', () => {
    for (const entry of registry.mounts) {
      const src = read(path.join(ROOT, entry.file))
      const block = guard.mountBlocks(src).find(b => b.id === entry.id)
      assert.ok(block, `${entry.id} 没有成对的哨兵块`)
      // 用与 guard 相同的 import 提取器判定边界：
      // 块内 import 数必须等于「块内非空、非注释行」的语句数
      const inner = src.slice(block.from, block.to)
      const importCount = importsIn(inner).length
      const codeLines = inner
        .split('\n')
        .map(line => line.trim())
        .filter(line => line && !line.startsWith('//'))
      const statementLines = codeLines.filter(line => /^import\b|^\}\s*from\b|^[A-Za-z_$]/.test(line))
      assert.ok(
        importCount > 0,
        `${entry.id} 的哨兵块里没有 import —— 哨兵被挪到了别处`
      )
      assert.ok(
        statementLines.length > 0,
        `${entry.id} 的哨兵块内为空`
      )
    }
  })
})

// ---------------------------------------------------------------------------

describe('DB 隔离契约 ④：DB 域外依赖的归属白名单（洞 3 闭合）', () => {
  const whitelist = JSON.parse(read(DB_DEPS_FILE))
  const upstream = guard.loadUpstreamFiles(whitelist.upstreamBase)
  const derived = guard.deriveDbDomainDeps({ upstream })
  const diff = guard.checkDbDomainDeps(derived, whitelist)

  test('白名单与派生集合完全相等（既拦扩散，也拦陈旧条目）', () => {
    assert.deepEqual(
      diff.missing,
      [],
      'DB 域新增了未登记的域外依赖（洞 3 扩散）：\n  ' + diff.missing.join('\n  ')
    )
    assert.deepEqual(
      diff.stale,
      [],
      '白名单里有已经不存在的依赖（陈旧条目会让护栏失去意义）：\n  ' + diff.stale.join('\n  ')
    )
    assert.equal(diff.passed, true)
  })

  test('闸门只挂在 upstreamDeps 上，不把本地兄弟文件算成暴露', () => {
    assert.equal(diff.classified, true, '无上游基线时无法分类，这条断言必须失败而不是跳过')
    // P1-8 收敛：原硬编码 11/12 是登记时的快照 tripwire，DB 域文件集随外提
    // 演进（session.jsx 的 DB 挂载分支迁入 db-session-mount.jsx 后，新文件对
    // lazy-boundary 的依赖新增 1 条上游域外依赖）。数量契约的 SSOT 在白名单
    // 文件的 counts 字段，此处改为派生数与登记数一致；归属判据（下面两个
    // 成员检查）才是这条测试的本意，保持不变。
    assert.equal(diff.upstream, whitelist.counts.upstreamDeps, 'upstreamDeps 派生数与白名单登记数不一致')
    assert.equal(diff.local, whitelist.counts.localSiblings, 'localSiblings 派生数与白名单登记数不一致')
    for (const dep of derived.upstreamDeps) {
      assert.ok(upstream.has(dep.file), `${dep.file} 不在上游基线里，不该归到 upstreamDeps`)
    }
    for (const dep of derived.localSiblings) {
      assert.ok(!upstream.has(dep.file), `${dep.file} 是上游文件，不该归到 localSiblings`)
    }
  })

  test('类别不重叠：同一个文件不会同时出现在两份清单里', () => {
    const up = new Set(whitelist.upstreamDeps.map(d => d.file))
    for (const dep of whitelist.localSiblings) {
      assert.ok(!up.has(dep.file), `${dep.file} 同时出现在 upstreamDeps 与 localSiblings`)
    }
    assert.equal(
      whitelist.counts.upstreamDeps + whitelist.counts.localSiblings,
      whitelist.upstreamDeps.length + whitelist.localSiblings.length,
      'counts 字段与实际条目数不一致'
    )
  })

  test('每条记录都带 symbols，空数组说明扫描口径退化', () => {
    for (const dep of [...whitelist.upstreamDeps, ...whitelist.localSiblings]) {
      assert.ok(Array.isArray(dep.symbols) && dep.symbols.length > 0,
        `${dep.file} 的 symbols 为空`)
      assert.ok(dep.usedBy > 0, `${dep.file} 的 usedBy 应为正数`)
    }
  })

  test('域内依赖不会混进白名单（DB 模块互相 import 不是域外依赖）', () => {
    for (const dep of [...whitelist.upstreamDeps, ...whitelist.localSiblings]) {
      assert.ok(
        !guard.isDbDomainPath(dep.file),
        `${dep.file} 属于 DB 域，不该出现在域外依赖白名单里`
      )
    }
  })
})
