/**
 * mcp-handler 的 DB 只读 API（P2 批次2，A 类外提）。
 *
 * 从 src/client/store/mcp-handler.js 尾部「Database (read-only) APIs」整段外提：
 * 11 个 Store.prototype 上的 mcpDb 与 mcpRedis 系列只读工具挂载 + 段内辅助 const，在上游
 * 基线（6f0ec43c）里不存在，只被宿主 installer（export default Store => {...}）
 * 在装配时机调用一次。
 *
 * 形态约定：导出 extendMcpDbApis(Store)，宿主在 installer 函数体内原尾部段位置
 * 一行调用——挂载时机与外提前完全一致（同一次 installer 调用内完成 prototype
 * 赋值）。段内零闭包依赖：全部依赖 = 本文件 import + window 全局 + 段内 const，
 * 不反依赖 store.js（Store 参数注入）。
 * 5 个 local:mount 哨兵 import 块随代码迁入；宿主不再 import 这些本地模块
 * （上游宿主 → 本地文件的挂载关系随外提消除，条目以 guard --sync-mounts 实际判定为准）。
 */

import {
  buildDbContext,
  collectTables,
  resolveDbTab,
  summarizeResultSnapshot,
  summarizeStructure,
  summarizeStructureDiff
} from '../common/db-agent-tools'
import {
  summarizeRedisKeys,
  summarizeRedisKeyDetail,
  summarizeRedisInfo,
  summarizeRedisSlowlog,
  normalizeRedisAgentLimit,
  REDIS_AGENT_SCAN_DEFAULT,
  REDIS_AGENT_SCAN_MAX,
  REDIS_AGENT_KEY_ITEMS_DEFAULT,
  REDIS_AGENT_KEY_ITEMS_MAX,
  REDIS_AGENT_SLOWLOG_DEFAULT,
  REDIS_AGENT_SLOWLOG_MAX
} from '../common/db-agent-redis.js'
import { diffTableStructure } from '../common/db-structure-diff.js'
import { dialectIdOf } from '../common/sql-dialects.js'
import { getSqlTarget, isSqlTargetReady } from '../common/db-sql-ai-target'
import { planSqlInsertion } from '../common/db-sql-ai'

/**
 * 挂载 DB 只读 API 到 Store.prototype（幂等：重复调用只覆盖同一批方法引用）。
 * @param {Function} Store store 类构造器（由宿主 installer 注入）
 * @returns {void}
 */
export function extendMcpDbApis (Store) {
  // ==================== Database (read-only) APIs ====================
  // 设计 §5.5：agent 只拿到"看"的能力——连接上下文、表清单、表结构、屏幕上那份结果集，
  // 外加把 SQL 落进编辑器。这里一个执行入口都没有：跑 SQL 仍由人按运行，
  // 并照旧过 confirmSqlRisk 那道危险语句闸门（agent 若自己能 executeSql，闸门就被绕掉了）。

  // 除 db_get_context 外都要真能问 SQL：redis 页签的 getMetadata 回的是键，
  // 给它表清单只会让模型拿着一堆键名去写 SELECT
  const requireSqlDbTab = (args) => {
    const resolved = window.store.mcpResolveDbTab(args)
    const dbType = String((resolved.tab && resolved.tab.dbType) || '').toLowerCase()
    if (dbType === 'redis') {
      throw new Error(
        `Tab "${resolved.tabId}" is a Redis tab; it has no SQL tables or editor.`
      )
    }
    return resolved
  }

  const requireRedisDbTab = (args) => {
    const resolved = window.store.mcpResolveDbTab(args)
    const dbType = String((resolved.tab && resolved.tab.dbType) || '').toLowerCase()
    if (dbType !== 'redis') {
      throw new Error(
        `Tab "${resolved.tabId}" is not a Redis tab (dbType: ${dbType || 'unknown'}); redis_* tools need a Redis connection.`
      )
    }
    return resolved
  }

  Store.prototype.mcpResolveDbTab = function (args) {
    const { store } = window
    return resolveDbTab({
      tabs: store.tabs,
      activeTabId: store.activeTabId,
      requested: args && args.tabId
    })
  }

  Store.prototype.mcpDbGetContext = function (args) {
    const { tab, tabId } = window.store.mcpResolveDbTab(args)
    const target = getSqlTarget(tabId)
    const context = target && target.getContext ? target.getContext() : null
    return buildDbContext({
      tab,
      tabId,
      context,
      hasSqlEditor: !!target && isSqlTargetReady(tabId)
    })
  }

  Store.prototype.mcpDbListTables = async function (args) {
    const { tab, tabId } = requireSqlDbTab(args)
    const database = (args && args.database) || tab.dbName || tab.dbUser || ''
    const metadata = await window.pre.runGlobalAsync(
      'dbClientOp', tabId, 'getMetadata', { hideSystemSchemas: true }
    )
    return collectTables(metadata, database, {
      limit: (args && args.limit) || undefined
    })
  }

  Store.prototype.mcpDbDescribeTable = async function (args) {
    const { tabId } = requireSqlDbTab(args)
    const table = String((args && args.table) || '').trim()
    if (!table) {
      throw new Error('table is required (see db_list_tables)')
    }
    const context = window.store.mcpDbGetContext({ tabId })
    const payload = {
      database: (args && args.database) || context.database,
      schema: (args && args.schema) || context.schema,
      table
    }
    const structure = await window.pre.runGlobalAsync(
      'dbClientOp', tabId, 'getTableStructure', payload
    )
    return summarizeStructure(structure, payload)
  }

  Store.prototype.mcpDbReadResult = function (args) {
    const { tabId } = requireSqlDbTab(args)
    const target = getSqlTarget(tabId)
    if (!target || typeof target.getResultSnapshot !== 'function') {
      throw new Error(
        `Tab "${tabId}" exposes no result set to read. Run a query in its SQL panel, or select a table in the tree.`
      )
    }
    const snapshot = target.getResultSnapshot()
    if (!snapshot) {
      throw new Error(
        `No result set on screen for tab "${tabId}" yet. Ask the user to run the query, or read structure with db_describe_table.`
      )
    }
    return summarizeResultSnapshot(snapshot, {
      resultIndex: args && args.resultIndex,
      offset: args && args.offset,
      limit: args && args.limit
    })
  }

  Store.prototype.mcpDbInsertSql = function (args) {
    const { tabId } = requireSqlDbTab(args)
    const sql = String((args && args.sql) || '')
    if (!sql.trim()) {
      throw new Error('sql is required')
    }
    if (!isSqlTargetReady(tabId)) {
      throw new Error(
        `Tab "${tabId}" has no ready SQL editor. Switch to that database tab (switch_tab) and open its SQL panel; this tool only writes into the editor.`
      )
    }
    const target = getSqlTarget(tabId)
    // 策略写死 cursor（与对话面板 SQL 代码块那颗按钮同一选择）：AI 不该吃掉用户
    // 已有的选区，更不该有"整篇替换"的入口——清空人写好的 SQL 必须是人的主动行为
    const selection = target.getSelection ? target.getSelection() : null
    const plan = planSqlInsertion({
      text: sql,
      currentText: target.getDocText ? target.getDocText() : '',
      selectionRange: selection && selection.range,
      strategy: 'cursor'
    })
    target.insertSql(plan.text, plan)
    return {
      tabId,
      inserted: true,
      characters: plan.text.length,
      placement: plan.kind,
      executed: false,
      note: 'Written into the SQL editor only. The user runs it (and the danger gate applies then).'
    }
  }

  const redisReadOptions = (args = {}) => {
    const dbIndex = args.dbIndex === undefined ? 0 : args.dbIndex
    if (!Number.isSafeInteger(dbIndex) || dbIndex < 0) {
      throw new Error('dbIndex must be a non-negative integer')
    }
    const cursor = args.cursor === undefined ? '0' : args.cursor
    if (typeof cursor !== 'string' || cursor.length > 128 || !/^\d+(?:-\d+)?$/.test(cursor)) {
      throw new Error('cursor must be a Redis cursor returned by the tool')
    }
    return { dbIndex, cursor }
  }

  Store.prototype.mcpRedisScanKeys = async function (args = {}) {
    const { tabId } = requireRedisDbTab(args)
    const { dbIndex, cursor } = redisReadOptions(args)
    const match = args.match === undefined ? '*' : args.match
    if (typeof match !== 'string' || match.length > 8192 || !/^\d+$/.test(cursor)) {
      throw new Error('match must be a string of at most 8192 characters and SCAN cursor must contain only digits')
    }
    const limit = normalizeRedisAgentLimit(args.limit, REDIS_AGENT_SCAN_DEFAULT, REDIS_AGENT_SCAN_MAX)
    const page = await window.pre.runGlobalAsync(
      'dbClientOp', tabId, 'getPageData', { dbIndex, match, cursor, pageSize: limit, keysOnly: false }
    )
    return summarizeRedisKeys(page, { dbIndex, match, limit })
  }

  Store.prototype.mcpRedisGetKey = async function (args = {}) {
    const { tabId } = requireRedisDbTab(args)
    const { key } = args
    if (typeof key !== 'string') {
      throw new Error('key is required as a string (see redis_scan_keys)')
    }
    if (key.length > 8192) {
      throw new Error('key exceeds the agent preview limit of 8192 characters; inspect it in the Redis UI')
    }
    const { dbIndex, cursor } = redisReadOptions(args)
    const limit = normalizeRedisAgentLimit(args.limit, REDIS_AGENT_KEY_ITEMS_DEFAULT, REDIS_AGENT_KEY_ITEMS_MAX)
    const detail = await window.pre.runGlobalAsync(
      'dbClientOp', tabId, 'getKeyDetail', { dbIndex, key, cursor, pageSize: limit }
    )
    return summarizeRedisKeyDetail(detail, { key, dbIndex, limit })
  }

  Store.prototype.mcpRedisInfo = async function (args = {}) {
    const { tabId } = requireRedisDbTab(args)
    const section = args.section === undefined ? '' : args.section
    if (typeof section !== 'string' || section.length > 200) {
      throw new Error('section must be a string of at most 200 characters')
    }
    const raw = await window.pre.runGlobalAsync('dbClientOp', tabId, 'getRedisInfo', {})
    return summarizeRedisInfo(raw, { section })
  }

  Store.prototype.mcpRedisSlowlog = async function (args = {}) {
    const { tabId } = requireRedisDbTab(args)
    const limit = normalizeRedisAgentLimit(args.limit, REDIS_AGENT_SLOWLOG_DEFAULT, REDIS_AGENT_SLOWLOG_MAX)
    const raw = await window.pre.runGlobalAsync('dbClientOp', tabId, 'getRedisSlowlog', { count: limit })
    return summarizeRedisSlowlog(raw, { limit })
  }

  Store.prototype.mcpDbStructureDiff = async function (args) {
    const { tab, tabId } = requireSqlDbTab(args)
    const baseTable = String((args && args.baseTable) || '').trim()
    const targetTable = String((args && args.targetTable) || '').trim()
    if (!baseTable || !targetTable) {
      throw new Error('baseTable and targetTable are required (see db_list_tables)')
    }
    const context = window.store.mcpDbGetContext({ tabId })
    const dialect = dialectIdOf(tab.dbType)
    // refresh:true 绕过 60s 结构缓存：base 拿了旧快照会让 diff 静默错（与结构对比页同口径）
    const basePayload = {
      database: (args && args.baseDatabase) || context.database,
      schema: (args && args.baseSchema) || context.schema,
      table: baseTable,
      refresh: true
    }
    const targetPayload = {
      database: (args && args.targetDatabase) || context.database,
      schema: (args && args.targetSchema) || context.schema,
      table: targetTable,
      refresh: true
    }
    const base = await window.pre.runGlobalAsync('dbClientOp', tabId, 'getTableStructure', basePayload)
    const target = await window.pre.runGlobalAsync('dbClientOp', tabId, 'getTableStructure', targetPayload)
    const diff = diffTableStructure(base, target, { dialect })
    const label = p => [p.database, p.schema, p.table].filter(Boolean).join('.')
    return summarizeStructureDiff(diff, {
      baseLabel: label(basePayload),
      targetLabel: label(targetPayload),
      dialect
    })
  }
}
