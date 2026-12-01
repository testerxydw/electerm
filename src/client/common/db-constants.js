/**
 * 数据库常量的单一真源。
 *
 * 为什么单独一个文件：`constants.js` 是上游 12 个月内被改 54 次的热点文件，
 * 本地往里面塞的每一行都会在下次合并上游时成为冲突 hunk。所以 DB 定义全部搬到
 * 这里，`constants.js` 的本地足迹只保留 `connectionMap` 里的 `'database'` 一项
 * （上游的会话类型枚举本地必须扩展，外提不了）。
 *
 * 约束：
 * 1. 本文件必须零上游依赖 —— 只允许 `./db-file.js`（纯数据/纯函数）。
 *    `constants.js` 顶层依赖浏览器全局与图片资源，node 单测进不去，
 *    所以这里既不 import 它、也不复用它内部的 `buildConst`。
 * 2. 禁止再往 `constants.js` 里加 DB 相关定义，也禁止在 `constants.js` 留 re-export
 *    （留 re-export 等于把洞留着，改 import 点只是一次性成本）。
 *
 * 背景与验收判据见 docs/fork-upstream-isolation-design.md §4。
 */

// 数据库引擎（P0 mysql/redis；P1 postgres；P2 tidb/oceanbase 兼容 mysql 协议；
// P3 sqlite 本地文件；P4 kingbase 兼容 postgres 协议，默认端口 54321）
// 不用 constants.js 的 buildConst，保持本文件零上游依赖（node 单测可直接 import）
export const dbTypeMap = {
  mysql: 'mysql',
  redis: 'redis',
  postgres: 'postgres',
  tidb: 'tidb',
  oceanbase: 'oceanbase',
  sqlite: 'sqlite',
  kingbase: 'kingbase'
}

// 各引擎默认端口
export const dbDefaultPortMap = {
  mysql: 3306,
  redis: 6379,
  postgres: 5432,
  tidb: 4000,
  oceanbase: 2881,
  kingbase: 54321
}

// 本地文件引擎：没有 host/port/user/password，连接表单据此隐藏网络字段，
// 引擎下拉也据此跳过"联动默认端口"，页签/错误卡片把连接目标改成库文件（H8a）。
// 集合本体在 db-file.js —— 那份需要能被 node 单测 import，
// 这里原样再导出，保持 `from 'db-constants'` 的引用点统一（不必再分别记两条路径）。
export { dbFileTypes } from './db-file.js'

// 引擎显示名（书签表单下拉 + tab 标题前缀 / tooltip 共用，避免多处字面量不一致）
export const dbTypeLabelMap = {
  [dbTypeMap.mysql]: 'MySQL',
  [dbTypeMap.redis]: 'Redis',
  [dbTypeMap.postgres]: 'PostgreSQL',
  [dbTypeMap.tidb]: 'TiDB',
  [dbTypeMap.oceanbase]: 'OceanBase',
  [dbTypeMap.kingbase]: 'KingbaseES',
  [dbTypeMap.sqlite]: 'SQLite'
}

export const terminalDatabaseType = 'database'
