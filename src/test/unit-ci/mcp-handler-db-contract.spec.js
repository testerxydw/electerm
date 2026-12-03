/**
 * mcp-handler DB 只读 API 外提契约（P2 批次2）：mcp-handler.js 与
 * mcp-handler-db-local.js 的解耦锁。
 *
 * 判据（docs/ fork-upstream-decouple roadmap · P2 批次2）：
 * - A 类纯追加 276 行外提：尾部「Database (read-only) APIs」整段（11 个
 *   Store.prototype.mcpDb 与 mcpRedis 系列只读工具挂载 + 段内辅助 const，
 *   上游基线不存在）+ 5 个 local:mount 哨兵 import 块 + sql-dialects import。
 *   新文件 mcp-handler-db-local.js 导出 extendMcpDbApis(Store)，宿主 installer
 *   函数体内原尾部段位置一行调用——挂载时机与外提前一致（同一次 installer
 *   调用内完成 prototype 赋值）。
 * - **路径勘误（如实报）**：派工单写 src/app/lib/mcp-handler.js，实际文件在
 *   src/client/store/mcp-handler.js（+276/-2 结构吻合），新文件随实际位置落
 *   src/client/store/。
 * - B 类仅 2 hunk 逐字留宿主：store.addItem→store.addBookmark（撞名报错）与
 *   store.editItem→store.editBookmark。
 * - 哨兵归宿（guard 实际判定，P1-8 先例）：宿主→本地模块的挂载关系随外提
 *   消除，5 条 mcp-db-* mounts 条目消除（sync-mounts 22→17）；**哨兵注释
 *   本身不得迁入新文件**——unregistered 闭合判据不允许无主哨兵（P1-8 教训），
 *   只保留 import 语句。
 * - 归一化约定：外提段在宿主 installer 函数体内 2 空格缩进，在 -local 的
 *   extendMcpDbApis 函数体内同为 2 空格——**零缩进差，逐行直接比对**。
 */

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8')

const HOST = read('src/client/store/mcp-handler.js')
const LOCAL = read('src/client/store/mcp-handler-db-local.js')
const SNAPSHOT = JSON.parse(read('src/build/decouple/mcp-handler-db-snapshot.json'))

/**
 * 断言 needle 序列逐项逐序作为连续子序列出现在 haystack 序列里。
 * @param {string[]} needle 快照 trim 行
 * @param {string[]} haystack 模块 trim 行
 * @param {string} name 失败消息用块名
 * @returns {void}
 */
function assertContiguousSubsequence (needle, haystack, name) {
  for (let i = 0; i <= haystack.length - needle.length; i++) {
    let ok = true
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        ok = false
        break
      }
    }
    if (ok) return
  }
  assert.fail(`快照块 ${name} 未在 mcp-handler-db-local.js 里逐行逐序出现（内容或顺序被改）`)
}

// 外提段消费的本地模块 import 语句（快照哨兵块过滤哨兵注释行后的 import 行）
const LOCAL_IMPORT_LINES = SNAPSHOT.blocks.sentinelImportBlock
  .filter(l => !l.startsWith('//'))

describe('P1-批次2 契约①：外提段逐字等价', () => {
  test('快照基线完整', () => {
    assert.equal(SNAPSHOT.schemaVersion, 1)
    for (const key of ['sentinelImportBlock', 'dialectImportLine', 'tailDbApiBlock', 'bookmarkAddBBlock']) {
      assert.ok(Array.isArray(SNAPSHOT.blocks[key]) && SNAPSHOT.blocks[key].length > 0, `快照缺块 ${key}`)
    }
    assert.equal(SNAPSHOT.blocks.tailDbApiBlock.length, 224, 'DB API 段应锁 224 行')
  })

  test('DB API 段逐行逐序在 extendMcpDbApis 函数体内（含注释，零缩进差）', () => {
    const block = SNAPSHOT.blocks.tailDbApiBlock
    const localLines = LOCAL.split('\n').map(l => l.trim())
    assertContiguousSubsequence(block, localLines, 'tailDbApiBlock')
    // extendMcpDbApis 是唯一导出且段体不得溢出函数（宿主闭合 } 不许被带入）；
    // ^}$ 只算"独占一行的 }"——多行 import 的 `} from '...'` 结尾不算
    assert.match(LOCAL, /export function extendMcpDbApis \(Store\) \{/)
    assert.equal((LOCAL.match(/^}\s*$/gm) || []).length, 1, '文件顶层应恰有一个独占行的闭合 }（extend 函数体）')
  })

  test('11 个 Store.prototype 挂载与段头注释随段迁入', () => {
    for (const m of ['mcpResolveDbTab', 'mcpDbGetContext', 'mcpDbListTables', 'mcpDbDescribeTable', 'mcpDbReadResult', 'mcpDbInsertSql', 'mcpRedisScanKeys', 'mcpRedisGetKey', 'mcpRedisInfo', 'mcpRedisSlowlog', 'mcpDbStructureDiff']) {
      assert.match(LOCAL, new RegExp(`Store\\.prototype\\.${m} = (async )?function`), `缺 ${m}`)
    }
    assert.ok(LOCAL.includes('==================== Database (read-only) APIs ===================='), '段头注释不在')
    assert.ok(LOCAL.includes('设计 §5.5'), '只读设计注释不在')
  })

  test('5 条本地 import 随块迁入（import 语句逐行逐序），哨兵注释不得随迁', () => {
    assertContiguousSubsequence(
      LOCAL_IMPORT_LINES,
      LOCAL.split('\n').map(l => l.trim()),
      'sentinelImportBlock(imports)'
    )
    assert.equal(SNAPSHOT.blocks.dialectImportLine[0], "import { dialectIdOf } from '../common/sql-dialects.js'")
    assert.ok(LOCAL.includes(SNAPSHOT.blocks.dialectImportLine[0]), 'sql-dialects import 不在新文件')
    // unregistered 闭合判据：无主哨兵（有哨兵没登记）不允许存在
    assert.doesNotMatch(LOCAL, /^\/\/ (>>>|<<<) local:mount/m, '新文件不许留无主哨兵注释')
    for (const mod of ["'../common/db-agent-tools'", "'../common/db-agent-redis.js'", "'../common/db-structure-diff.js'", "'../common/db-sql-ai-target'", "'../common/db-sql-ai'"]) {
      assert.doesNotMatch(HOST, new RegExp(`from '${mod.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`), `宿主还 import ${mod}`)
    }
  })
})

describe('P2-批次2 契约②：宿主一行挂载 + 宿主净化', () => {
  test('extendMcpDbApis(Store) 恰 1 次，在 installer 函数体内（import 之后、文件末尾）', () => {
    const n = HOST.split('extendMcpDbApis(Store)').length - 1
    assert.equal(n, 1, `挂载调用应恰 1 次，实际 ${n}`)
    const iImport = HOST.indexOf("import { extendMcpDbApis } from './mcp-handler-db-local.js'")
    const iCall = HOST.indexOf('  extendMcpDbApis(Store)')
    const iInstaller = HOST.indexOf('export default Store => {')
    assert.ok(iImport > 0, '宿主缺接线 import')
    assert.ok(iInstaller > iImport, '接线 import 必须在 installer 声明前（import/first）')
    assert.ok(iCall > iInstaller, '挂载调用必须在 installer 函数体内')
    assert.match(HOST, /^}/m, 'installer 函数体闭合 } 不在（外提时不得把宿主闭合带入新文件）')
    assert.equal(HOST.split('extendMcpDbApis').length - 1, 2, '宿主只允许 1 条 import + 1 处调用出现该名字')
  })

  test('宿主不再含 mcpDb*/mcpRedis*/DB API 段字样', () => {
    assert.doesNotMatch(HOST, /Store\.prototype\.mcp(Db|Redis)/, '宿主还有 DB 工具挂载残留')
    assert.doesNotMatch(HOST, /Database \(read-only\) APIs/, '宿主还有段头注释残留')
    assert.doesNotMatch(HOST, /requireSqlDbTab|requireRedisDbTab|redisReadOptions/, '宿主还有段内辅助 const 残留')
    assert.doesNotMatch(HOST, /local:mount mcp-db/, '宿主还有已消除的哨兵注释')
  })
})

describe('P2-批次2 契约③：B 类 2 hunk 逐字留宿主', () => {
  test('addBookmark 撞名报错块逐字逐序在宿主', () => {
    assertContiguousSubsequence(
      SNAPSHOT.blocks.bookmarkAddBBlock,
      HOST.split('\n').map(l => l.trim()),
      'bookmarkAddBBlock'
    )
    // 上游 10cb7399f：MCP 更新书签先过 savedSshAuthFields（savedUpdates→updated），
    // 写入路径仍是 store.editBookmark，判重报错块逐字不变
    assert.ok(HOST.includes('store.editBookmark(id, updated)'), 'editBookmark B hunk 不在')
    assert.match(HOST, /Update would make this bookmark duplicate another one/, 'editBookmark 撞名报错不在')
    assert.doesNotMatch(HOST, /store\.addItem\(/, 'store.addItem 回潮')
    assert.doesNotMatch(HOST, /store\.editItem\(/, 'store.editItem 回潮')
  })
})

describe('P2-批次2 契约④：新文件依赖检查', () => {
  test('import 全部相对本地模块，禁 electron / 反依赖 store.js 与宿主', () => {
    // 多行 import（db-agent-tools / db-agent-redis）的 opener 行没有 from 子句，
    // 不能按行判定——取完整 import 语句（到 from '...' 行为止）再做断言
    const stmts = []
    let cur = null
    for (const line of LOCAL.split('\n')) {
      const t = line.trim()
      if (t.startsWith('import ')) {
        cur = t
        if (t.includes("from '")) {
          stmts.push(cur)
          cur = null
        }
      } else if (cur !== null && t !== '') {
        cur += ' ' + t
        if (t.startsWith('} from ') || t.startsWith('}from ')) {
          stmts.push(cur)
          cur = null
        }
      }
    }
    assert.equal(cur, null, 'import 语句解析有悬挂 opener（多行 import 未闭合）')
    assert.equal(stmts.length, 6, `新文件应恰 6 条 import（5 哨兵块合并 + sql-dialects），实际 ${stmts.length}`)
    for (const stmt of stmts) {
      assert.match(stmt, /from '\.\.\//, `新文件 import 了非相对模块：${stmt}`)
    }
    for (const banned of ["from 'electron'", "from './store'", "from './mcp-handler'", "from './mcp-handler-db-local'"]) {
      assert.ok(!LOCAL.includes(banned), `新文件依赖了 ${banned}`)
    }
    assert.doesNotMatch(LOCAL, /require\(/, '新文件不许用 require（ESM 一致性）')
    // window 全局访问是段内原有形态（window.store / window.pre），保持不重构
    assert.match(LOCAL, /window\.store\.mcpResolveDbTab/, 'window.store 访问形态漂移')
    assert.match(LOCAL, /window\.pre\.runGlobalAsync/, 'window.pre 访问形态漂移')
  })
})
