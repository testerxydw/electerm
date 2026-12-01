# electerm 本地 fork × 上游双向隔离设计（v3）

> **本文解决什么**：本地改动不侵入上游、上游改动不穿透本地功能（尤其数据库模块）。
> **本文不解决什么**：合并冲突的频次与成本排序 —— 那部分见 `docs/fork-upstream-decouple-design.md`（v2）。
> 两份文档的关系：v2 回答「合并一次要花多少力气」，v3 回答「能不能不花这个力气」。v3 是目标，v2 是执行期的成本表。

- 基线：`6f0ec43c2`（上游）= merge-base，`8f343e494`（本地 HEAD）
- 度量口径：`git diff 6f0ec43c HEAD`（1982 项：A 1687 / M 291 / D 2 / R 2）
- 测量脚本：`/tmp/dep-direction.js`、`/tmp/dep-direction2.js`、`/tmp/m-shape.js`（见 §9 可复现命令）

---

## 1. 结论摘要

### 1.1 一句话

**数据库模块本身已经隔离得几乎完美，真正漏的是三个"接口洞"，不是一个"模块问题"。**

### 1.2 实测隔离度

| 指标 | 实测 | 含义 |
|---|---|---|
| 本地新增产品源码（`src/{client,app}` 下 js/jsx） | **286** 个 | 真实规模，不含 self-test/doc 截图 |
| 其中「数据库域」文件（口径：`components/database/**` ∪ `common/db-*`） | **124** 个 | 占 43%。早先的 156 是把 `bookmark-form/common/db-tunnel-select.jsx` 等相邻模块也算进去的宽口径，**以 124 为准** |
| 本地新增文件 → 上游文件的依赖边 | **143** 条 | 方向一：上游穿透本地 |
| 数据库域 → 上游文件的依赖边 | **≈50** 条，落在 **11** 个上游文件 | 见 §2.2 |
| 本地新增文件依赖 `store/` 的数量 | **0** | 数据库模块完全靠 props，零 store 耦合 |
| 上游被改文件 → 本地新增文件的引用 | **113** 个本地文件被 **85** 个 M 文件引用 | 方向二：本地侵入上游 |
| 上游被改文件中与数据库相关的引用点 | **22 条 import / 12 个文件**（P0-A 后重扫；P0-A 前为 13 条 / 9 个文件，见 §11.1 订正） | 见 §3.1 |

**"0 个文件依赖 store" 是本轮最重要的发现。** 它意味着数据库模块不是"绑在上游骨架上"的功能，而是一个自洽的组件子树。这是解耦的前提条件，而 fork 已经无意中做到了。剩下要做的不是"重构数据库模块"，而是"把它与上游之间那 22 个接触点（13 出口 + 9 入口）变成受契约保护的接口"。

### 1.3 三个洞

| 洞 | 位置 | 现状 | 上游改动后会发生什么 |
|---|---|---|---|
| **洞 1 出口耦合** | 12 个上游文件里的 22 处 `import ... from 'common/db-*|../database/*'` | 裸 import，无标记、无校验 | 上游重构这些文件，merge 时把挂载行吞掉/换位置 → 数据库页签不渲染、引擎图标消失、MCP 的 SQL 能力静默失效。**编译不报错**（import 还在但插错上下文）或报错但没人跑测试 |
| **洞 2 入口耦合** | `src/client/common/constants.js` | 本地往里塞了约 55 行 DB 常量 | 该文件 12 个月被上游改了 **54 次**（全仓 top-2），且本地改动正落在上游高频编辑区（`connectionMap` 数组后）→ 每次合并必然冲突；同时 DB 的 9 个文件依赖它的 5 个符号 → 上游改名/改形状直接打断数据库编译 |
| **洞 3 横向设施** | `message.jsx`(28 依赖) / `clipboard.js`(17) / `app/common/log.js`(10) / `error-modal.jsx`(被 10 个 M 文件引用) | 无契约 | 上游改签名，本地 65 个文件受影响；当前上游对这几个文件 churn 低（1–5/年），**属于"低概率高损失"，不该优先投入** |

### 1.4 优先级（按"治本程度 / 成本"排，不按改动行数）

| 序 | 动作 | 治哪个洞 | 触及文件 | 风险 | 判据 |
|---|---|---|---|---|---|
| **P0-A** | DB 常量从 `constants.js` 外提到 `common/db-constants.js` | 洞 2 | 1 新增 + 10 改（9 处 import + constants.js） | 低（纯搬运，符号不变） | `constants.js` 本地新增行 −55；`git diff 6f0ec43c HEAD -- src/client/common/constants.js` 只剩 `'database'` 一行 + 非 DB 追加 |
| **P0-B** | 22 处挂载改成哨兵块 `// >>> local:mount <id>` + guard 校验 | 洞 1 | 12 个上游文件 | 中（改上游文件的行，但只加注释） | guard 能报出"挂载块缺失/重复/漂移"；人为删掉一处哨兵 → CI 红 |
| **P1-A** | 3 处值篡改决策（`sidebarWidth` 43→50、`footerHeight` 36→30、`sftpControlHeight` 删除） | — | constants.js + 相关 styl | 低 | 已由 `decouple-visual-contract.spec.js` 锁定，待补"上游值变化时告警" |
| **P2** | 洞 3：对 `message`/`clipboard` 建本地门面 + 签名契约 | 洞 3 | 2 新增 + 45 改 | 中 | 收益仅在"上游改签名"时体现，当前 churn 低 → **暂不做**，只登记为已知敞口 |

**为什么 P2 不做**：门面对"符号消失"没有任何保护力（ESM 静态 import 本来就是编译期硬错），它只对"文件搬家/路径变化"有价值，而实测上游 12 个月内几乎不搬文件。给 45 个文件加一层转发，换来一个不会发生的场景的防护，是负收益。**这一条写进文档是为了防止后续反复讨论。**

---

## 2. 度量：依赖方向全图

### 2.1 方向一定义（上游 → 本地）：143 条边的分布

fanIn = 有多少个本地新增文件会被该上游文件的改动波及。

| fanIn | churn(12m) | 本地是否已改 | 上游文件 |
|---|---|---|---|
| 28 | 5 | — | `src/client/components/common/message.jsx` |
| 17 | **54** | **M** | `src/client/common/constants.js` |
| 17 | 1 | **M** | `src/client/common/clipboard.js` |
| 10 | 3 | — | `src/app/common/log.js` |
| 6 | 10 | **M** | `src/client/components/common/modal.jsx` |
| 5 | 3 | — | `src/client/components/remote-monitor/monitor-model.js` |
| 5 | 1 | — | `src/client/components/common/ref.js` |
| 4 | 2 | — | `src/client/common/resolve.js` |
| 3 | 2 | **M** | `src/client/common/keyword-presets.js` |
| 3 | 1 / 0 / 0 | — | `common/time.js` / `common/uid.js` / … |
| 1 | **35** | **M** | `src/client/common/default-setting.js` |
| 1 | **21** | **M** | `src/client/components/ai/ai-presets.js` |
| 1 | **20** | **M** | `src/client/components/bookmark-form/config/common-fields.js` |

**按目录聚类**：`src/client/common` 63 条边 / 19 文件 / churn 合计 127 —— 全部压力集中在 `common/`。

**高危交集（fanIn ≥ 5 且 churn ≥ 6）只有 2 个文件**：
- `common/constants.js`（17 / 54 / M）
- `components/common/modal.jsx`（6 / 10 / M）

### 2.2 方向一，数据库域（124 个文件）专属

数据库模块对上游的全部依赖，只有 **6 个文件**值得关注：

| fanIn | churn | 本地是否已改 | 上游文件 | 用到的符号 |
|---|---|---|---|---|
| 21 | 5 | — | `components/common/message.jsx` | `message` |
| 12 | 1 | **M** | `common/clipboard.js` | `copy` |
| 8 | **54** | **M** | `common/constants.js` | `dbTypeLabelMap`(5)、`dbDefaultPortMap`、`dbTypeMap`、`terminalDatabaseType`、`dbFileTypes` |
| 7 | 3 | — | `app/common/log.js` | `log` |
| 2 | 0 | **M** | `common/form-layout.js` | `formItemLayout` |
| 2 | 0 | — | `common/to-simple-obj.js` | `toSimpleObj` |
| 1×N | — | — | `app/lib/glob-state.js`、`app/server/ws-dec.js`、`common/fs.js`、`modal.jsx`、`ai-guardrails.js`、`remote-float-control.jsx`、`monitor-model.js`、`init-values.js`、`common-fields.js` | 各 1 |

**除 `constants.js` 外，数据库模块的上游依赖都是"低频、语义窄、单符号"的。** 这就是为什么洞 2 是唯一的入口洞。

### 2.3 方向二定义（本地 → 上游）：85 个 M 文件引用 113 个本地新增文件

按被引用次数排（即「多少个上游文件为了挂载它而被改」）：

| 被引用 | 本地新增文件 | 性质 |
|---|---|---|
| 10 | `components/common/error-modal.jsx` | 本地统一错误弹层，替换上游 `errorModal` |
| 8 | `common/ai-role.js` | AI 角色 |
| 6 | `components/ai/ai-image-cache.js` | AI 图片缓存 |
| 5 | `common/keyword-groups.js` | 关键字分组 |
| 4 | `common/bookmark-dedup.js` / `components/layout/split-ratios.js` | 书签去重 / 分栏比例 |
| **3** | **`common/db-file.js`** | **DB 本地文件引擎判定** |
| 3 | `common/remote-adapt.js` / `remote-suspend.js` / `remote-suspend-select.jsx` | RDP/VNC/SPICE |
| 3 | `common/keyword-compile.js` / `ssh-config-import.js` | 关键字编译 / SSH 配置导入 |
| 2 | `db-engine-mark.jsx` / `db-sql-ai.js` / `db-sql-ai-target.js` | DB 页签标记 / AI 写 SQL |
| 2 | `db-fix`（`fixBookmarks`）/ `term-flow-protocol.json` / `lossless-archive` / `db-client-remote` … | |

**数据库只占其中 22 条 import，分布在 12 个上游文件**（明细见 §3.1）。其余 100 条属于 AI / 远程桌面 / 关键字 / 布局功能，不在本文范围（登记在 §8 边界）。

### 2.4 M 面形态分级（232 个源文件）

这一栏是为了回答「洞 1 的 9 个文件有多危险」——它们落在哪一档。

| 档 | 定义 | 文件数 | 引用本地新增的 | 累计改动行 |
|---|---|---|---|---|
| M0 纯追加（≤8 行） | `-0` 且新增极少 | 21 | 3 | 96 |
| M1 纯追加（体量大） | `-0` 但 > 8 行 | 27 | 2 | 1077 |
| M2 轻改（del/add < 0.15） | 少量替换 | 69 | **32** | 8654 |
| M3 交织（del 占比 < 0.3） | 与上游逻辑缠绕 | 48 | **24** | 5206 |
| M4 原位替换（del 占比 ≥ 0.3） | 整段重写 | 67 | **24** | 4144 |

**M0/M1 共 48 个文件、1173 行，其中 43 个完全没有引用任何本地新增文件 —— 这意味着这些功能是"直接长在上游文件里的"，是最应该外提的一类。** 但它们与本轮"数据库隔离"无关，记入 §8 边界。

数据库的 12 个挂载文件全部落在 M2/M3/M4 —— 都是"上游也在频繁动"的区域。这印证了洞 1 的优先级。

---

## 3. 洞 1：出口耦合 —— 挂载点契约

### 3.1 全部 22 个接触点（权威扫描，基线 `0941258a3`）

> **订正记录**：本表经历过三次数字变化，每次都留痕，因为这是洞 1 的全部作战地图。
> ① 初版"13 处 / 9 文件" —— 用单行 grep 生成，漏掉多行 import 块里的 DB 常量；
> ② P0-A 后"22 处 / 12 文件" —— 拆分让藏在 `constants.js` 里的 5 个常量暴露成独立挂载点，但同时把上游原有的 `db-fix.js` / `db-upgrade.js` 误判成本地模块；
> ③ 当前"22 处 / 10 文件" —— 见下方**命名陷阱**。
>
> 三个版本都是 22，但**组成完全不同**。这是本文档里最容易看错的一处。

**命名陷阱：`db-` 前缀 ≠ 本地数据库模块。** 上游自己也有一批 `db-` 前缀文件，语义是"应用数据的 schema 迁移"，与数据库引擎功能无关：

| 文件 | 归属 | 实际语义 |
|---|---|---|
| `src/client/common/db-fix.js` | **上游原有**，本地未改 | `fixBookmarks()`：书签结构迁移（`proxy` / `sshTunnels` 字段） |
| `src/client/store/db-upgrade.js` | **上游原有**，本地未改 | store 版本升级 `export default (Store) => {}` |

因此 `store.js → ./db-upgrade`、`bookmark-upload.js → db-fix`、`sync.js → db-fix` 三处是**上游→上游** import，不是本地挂载点，**不加哨兵、不登记**。判定规则必须叠加 `git ls-tree <base>` 的上游成员检查；只看文件名前缀会把上游→上游的 import 也当成挂载点，那种哨兵纯属制造假冲突。

| # | 上游文件 | 行 | 挂载的本地模块 | 符号 | 语义 |
|---|---|---|---|---|---|
| 1 | `common/create-title.jsx` | 7 | `./db-constants` | `terminalDatabaseType`, `dbTypeLabelMap` | 窗口标题前缀 |
| 2 | `components/ai/ai-output.jsx` | 24 | `../../common/db-sql-ai-target` | `getActiveSqlTarget` | AI 输出 → SQL 目标 |
| 3 | `components/ai/ai-output.jsx` | 27 | `../../common/db-sql-ai` | `planSqlInsertion`, `looksLikeSql` | AI 输出写 SQL |
| 4 | `components/bookmark-form/common/fields.jsx` | 25 | `./db-tunnel-select.jsx` | default | 书签表单：DB 隧道选择器 |
| 5 | `components/bookmark-form/common/fields.jsx` | 28 | `./db-file-field.jsx` | default | 书签表单：库文件选择器 |
| 6 | `components/bookmark-form/common/fields.jsx` | 38 | `../../../common/db-constants.js` | `dbDefaultPortMap`, `dbFileTypes` | 端口联动 / 隐藏网络字段 |
| 7 | `components/bookmark-form/common/fields.jsx` | 41 | `../../../common/db-file.js` | `caFileDialogOptions` | 库文件对话框参数 |
| 8 | `components/bookmark-form/form-renderer.jsx` | 18 | `../../common/db-constants` | `terminalDatabaseType` | 表单按会话类型分流 |
| 9 | `components/bookmark-form/index.jsx` | 20 | `../../common/db-constants` | `terminalDatabaseType` | 新建书签默认类型 |
| 10 | `components/session/session.jsx` | 27 | `../../common/db-constants` | `terminalDatabaseType` | 会话类型分流（同步判定） |
| 11 | `components/session/session.jsx` | 40 | `../database/db-session`（`lazy`） | default | **理想形态：动态、单行、可判空** |
| 12 | `components/tabs/tab.jsx` | 31 | `../../common/db-constants` | `terminalDatabaseType`, `dbTypeLabelMap` | 页签标题与类型判定 |
| 13 | `components/tabs/tab.jsx` | 41 | `../../common/db-engine-mark` | `DbEngineMark`, `isDbSession` | 页签引擎图标 |
| 14 | `components/tabs/tab.jsx` | 44 | `../../common/db-file` | `dbConnTarget`, `isDbFileType` | 页签 tooltip 连接目标 |
| 15 | `components/tree-list/bookmark-toolbar.jsx` | 20 | `../../common/db-uri` | `parseDbUri` | 从 URI 建 DB 书签 |
| 16 | `components/tree-list/bookmark-toolbar.jsx` | 25 | `../../common/db-constants` | `dbTypeLabelMap` | 工具栏引擎名 |
| 17 | `components/tree-list/tree-list-item.jsx` | 8 | `../../common/db-engine-mark` | `DbEngineMark`, `DbEngineBadge`, `isDbSession` | 书签树引擎角标 |
| 18 | `store/mcp-handler.js` | 29 | `../common/db-agent-tools` | — | MCP：DB 工具集 |
| 19 | `store/mcp-handler.js` | 42 | `../common/db-agent-redis.js` | — | MCP：Redis 工具集 |
| 20 | `store/mcp-handler.js` | 48 | `../common/db-structure-diff.js` | `diffTableStructure` | MCP：表结构 diff |
| 21 | `store/mcp-handler.js` | 52 | `../common/db-sql-ai-target` | `getSqlTarget`, `isSqlTargetReady` | MCP：SQL 目标 |
| 22 | `store/mcp-handler.js` | 55 | `../common/db-sql-ai` | `planSqlInsertion` | MCP：SQL 插入 |

**10 个上游文件，22 条 import。** 分布：`mcp-handler` 5、`bookmark-form/common/fields` 4、`tabs` 3、`ai-output` 2、`session` 2、`bookmark-toolbar` 2，其余 4 个文件各 1。

按「一个上游文件 × 一个本地模块」归并成挂载单元，正好 **22 个**；`mounts.json` 按这个粒度登记，与穷举扫描逐条完全对齐（22 ↔ 22，双向无差集）。

第 11 条是范本：`lazy(() => import(...))` 让挂载点退化为**一个表达式**，上游怎么重写 `session.jsx`，只要这个表达式还在，数据库功能就是完整的，且天然不会拖累首屏。

**注意第 10 条与第 11 条同在一个文件**：`session.jsx` 既 import 了 `terminalDatabaseType`（同步、用于分流），又 `lazy` 了 `DbSession`（异步）。这两条要分别登记，不能合并——否则查不出「同步那条被删了但 lazy 还在」这种半残状态。

---

## 4. 洞 2：入口耦合 —— `constants.js` 拆分

### 4.1 现状（`git diff 6f0ec43c HEAD -- src/client/common/constants.js`）

本地往 `constants.js` 加了约 65 行，其中**约 55 行是数据库常量**：

```js
// 全部直接定义在 constants.js 里（反面）
'connectionMap' 数组追加 'database'                       // 1 行
export const dbTypeMap = buildConst([...])               // 12 行
export const dbDefaultPortMap = {...}                    // 10 行
export { dbFileTypes } from './db-file.js'               // 5 行（唯一做对的一处）
export const dbTypeLabelMap = {...}                      // 11 行
export const terminalDatabaseType = 'database'           // 1 行
```

同时还有 3 处值篡改（见 §6）：`sftpControlHeight` 被删、`sidebarWidth 43→50`、`footerHeight 36→30`。

**为什么这是唯一的入口洞**：`constants.js` 12 个月被上游动 54 次（全仓第二），本地又往里塞了 55 行，且塞的位置紧贴 `connectionMap` —— 上游新增连接类型（`rdp`/`vnc`/`spice` 都是这么加的）时必然在同一 hunk 里撞车。**「上游最热 + 本地插足最深」的交集只有这一个文件。**

### 4.2 已存在的正确范式

`constants.js` 里已经有一处做对了，注释写得很清楚：

```js
// 集合本体在 db-file.js —— 那份需要能被 node 单测 import（constants.js 依赖 window，不能），
// 这里原样再导出，保持既有 `from 'constants'` 的引用点不动。
export { dbFileTypes } from './db-file.js'
```

**本次拆分就是把这条范式推广到其余 4 个符号。**

### 4.3 目标形态

新增 `src/client/common/db-constants.js`：

```js
// 数据库常量单一真源。禁止再往 constants.js 里加 DB 相关定义。
// 拆分原因：constants.js 是上游 12 个月改动 54 次的热点文件，
// 本地塞入的每一行都会在合并时成为冲突 hunk。（见 docs/fork-upstream-isolation-design.md §4）

export const dbTypeMap = buildConst([...])
export const dbDefaultPortMap = {...}
export const dbTypeLabelMap = {...}
export const terminalDatabaseType = 'database'
export { dbFileTypes } from './db-file.js'
```

`constants.js` 只保留**一行**（`connectionMap` 里的 `'database'`），**不再 re-export**。理由：re-export 仍然要往 `constants.js` 里加行，等于把洞留着。改 import 点是一次性成本，9 个文件而已。

### 4.4 改动清单（9 处 import）

| 文件 | 行 | 现在 | 改成 |
|---|---|---|---|
| `components/tabs/tab.jsx` | 29 | `import { statusMap, splitConfig, terminalDatabaseType, dbTypeLabelMap } from '../../common/constants'` | 拆成两条：上游符号留原处，DB 符号改到 `../../common/db-constants` |
| `components/tree-list/bookmark-toolbar.jsx` | 22 | `dbTypeLabelMap` | `../../common/db-constants` |
| `components/database/db-sql-fav-panel.jsx` | 27 | `dbTypeLabelMap` | `../../common/db-constants` |
| `components/database/db-conn-error.jsx` | 16 | `dbTypeLabelMap` | 同上 |
| `components/database/db-sql-history-panel.jsx` | 25 | `dbTypeLabelMap` | 同上 |
| `components/database/db-session.jsx` | 119 | `dbTypeLabelMap` | 同上 |
| `components/database/db-session-head-bar.jsx` | 13 | `dbTypeLabelMap` | 同上 |
| `common/db-engine-mark.jsx` | 9 | `terminalDatabaseType` | `./db-constants` |
| `common/db-uri.js` | 7 | `dbDefaultPortMap` | `./db-constants` |

**风险点**：`db-constants.js` 会 `import { buildConst } from './constants'`（`buildConst` 是上游导出）—— 这形成 `db-constants → constants` 单向依赖，没有问题；但 `constants.js` **绝对不能再 import `db-constants`**，否则成环。§7 的护栏要锁这一条。

### 4.5 验收判据（可机器判定）

```bash
git diff 6f0ec43c HEAD -- src/client/common/constants.js | grep -c '^+'
# 拆前 ≈ 70+，拆后应 ≤ 25（仅剩 connectionMap 的 'database' + 3 处值篡改 + 非 DB 追加）
grep -n "db[A-Z]" src/client/common/constants.js
# 应为空（除注释）
node -e "require('./src/client/common/db-constants.js')" 2>&1 | grep -q window && echo FAIL
# db-constants 不得引入 window 依赖（否则 node 单测 import 不了）
```

---

## 5. 洞 1 的延伸：把 `session.jsx` 的范本复制到别处

第 1 个接触点（`session.jsx:40`）之所以是范本，是因为它用了 **动态 import + 组件级 lazy**：

```js
const DbSession = lazy(() => import('../database/db-session'))
```

这带来三个性质：
- 挂载点只有 1 行，上游怎么重写这个文件都只需保留这一行；
- 数据库代码不进首屏 bundle；
- 挂载失败（模块不存在）表现为该会话类型渲染空白，而不是整个应用白屏。

**能不能复制到其他 8 个文件？诚实回答：不能，也不该。**

`tab.jsx` / `tree-list-item.jsx` 挂载的是**纯函数与小图标组件**（`isDbSession`、`dbTypeLabelMap`、`DbEngineMark`），它们被用在渲染主路径的同步判断里，改 lazy 会让每个树节点变成异步，得不偿失。

**所以正确做法是分型**：

| 挂载类型 | 接触点 | 手段 |
|---|---|---|
| **重型页面** | 1（`session.jsx`） | `lazy` 动态挂载（已完成） |
| **纯判定函数 + 小图标** | 2–7、13（6 个文件） | 哨兵块 + `requiredSymbols` 契约 |
| **副作用钩子**（`fixBookmarks`） | 8–9 | 哨兵块 + 契约，且必须能"无 DB 数据时零副作用" |
| **能力注册**（MCP） | 10–12 | **考虑 L2 注册表**：让 `mcp-handler.js` 从一个本地注册表读取 DB 能力，而不是 import 3 组函数 |

`store/mcp-handler.js` 是唯一值得做结构性反转的地方：它一次引入 4 个 DB 函数，且 `store/` 是上游 churn 最高的目录之一。反转方式：

```js
// >>> local:mount mcp-db-ops
import { dbMcpOps } from '../common/db-mcp-ops'   // 1 行，导出 { diffTableStructure, getSqlTarget, isSqlTargetReady, planSqlInsertion }
// <<< local:mount mcp-db-ops
```

把 3 条 import 收敛成 1 条，`mcp-handler.js` 的本地足迹从 6 行降到 2 行。这是**成本最低、收益最直接**的一次收敛，但优先级低于 P0-A/P0-B（因为它只减少冲突行数，不改变隔离性质）。

---

## 6. 值篡改专项（`constants.js` 里剩下的 3 处）

这三处不是"耦合"，是"本地主动改上游语义"，但必须与 §4 分开决策，因为拆不掉。

| 符号 | 上游值 | 本地值 | 消费方（上游未改文件） | 处置 |
|---|---|---|---|---|
| `sidebarWidth` | 43 | **50** | `sidebar.styl` 的 `var(--left-side-bar-width, 50px)` 兜底、`main.jsx:241` 注入 | 已由 `decouple-visual-contract.spec.js` 锁 50 与 CSS 兜底一致 → **保留分叉，契约锁定** |
| `footerHeight` | 36 | **30** | 底栏三合一后布局 | 同上 → **保留分叉，契约锁定** |
| `sftpControlHeight` | `42 + 30` = 72 | **已删除** | — | 全仓搜索确认无消费方 → **删除合理，但需在契约里登记"上游若复活该导出，本地必须重新评估"** |

**规则**：值篡改不许"静默保留"。每一处必须在 `decouple-visual-contract.spec.js` 里有一条断言说明"本地值 = X，上游基线值 = Y，分叉理由 = Z"。上游抬版本后重跑该 spec，若上游值变了会立刻暴露，此时人工决定"跟随上游还是维持分叉"。

---

## 7. 护栏

### 7.1 `decouple-guard.js` 新增 `--mounts`

读 `src/build/decouple/mounts.json`，输出：

```
mounts: 22 registered / 22 found / 0 missing / 0 duplicate / 0 conditional-wrapped
```

四条判据见 §3.2 第 3 条。任一不满足 → 退出码 1。

### 7.2 `decouple-guard.js` 新增 `--direction`

输出两条方向的核心数字，写入 baseline，**变化即报警**（不设阈值，只设"不许变差"）：

```
direction_in:  fanIn>=5 的上游文件数（当前 7）
direction_out: 被上游 M 文件引用的本地新增文件数（当前 113）
db_upstream_deps: 数据库模块依赖的上游文件数（当前 11）
db_mount_points:  数据库挂载点数量（当前 13 / 9 文件）
```

### 7.3 契约 spec：`src/test/unit-ci/db-isolation-contract.spec.js`

锁四件事：

1. `constants.js` 里不出现任何 `db[A-Z]` 开头的导出（§4.5 判据）；
2. `db-constants.js` 不 import `constants.js` 之外的上游文件，且 `constants.js` 不 import `db-constants.js`（防环）；
3. `mounts.json` 登记的 22 个 id 在对应文件里成对存在；
4. 数据库模块对上游的依赖白名单 = §2.2 那 11 个文件，新增依赖必须显式加白名单并附理由。

第 4 条是整个隔离体系的**闸门**：它把"数据库模块又悄悄依赖了一个上游热文件"变成 CI 红。

---

## 8. 明确不做的（避免反复讨论）

| 不做 | 理由 |
|---|---|
| 给 `message.jsx`(28) / `clipboard.js`(17) / `log.js`(10) 建门面 | ESM 静态 import 本身就是编译期检查，门面对"符号消失"零增益；只对"文件搬家"有价值，而上游 12 个月几乎不搬。45 个文件的转发层是负收益 |
| 重构数据库模块"降低耦合" | 它已经 0 依赖 store、只依赖 6 个上游文件。没有可降的空间 |
| 把 48 个 M0/M1 文件的功能外提 | 与本轮目标（数据库隔离）无关，属 AI/远程桌面/关键字域，独立立项 |
| 继续扩充冲突成本度量 | v2 文档已收口，v3 不再投入 |
| 合并 `navicat-ncx.js` / `dbeaver-config.js` 里的 `dbPortFallbackMap` | 现在 `db-constants.js` 已可被 node import，技术上能合并；但 dbeaver 那份只有 mysql/postgres/redis，换成全量 map 会让 tidb/oceanbase/kingbase 的缺省端口从 `undefined` 变成真值 —— **行为风险 > 解耦收益**。且 `dbeaver-config.spec.js:138` 断言了 import 字符串。保留重复表，登记为已知分叉 |

---

## 9. 可复现命令

```bash
# 0) 本地改动清单
git diff --name-status 6f0ec43c HEAD > /tmp/fork-diff.tsv

# 1) 方向一：本地新增 → 上游 的 fanIn 与 churn
node /tmp/dep-direction.js          # 输出 /tmp/dep-direction.json

# 2) 方向二 + 数据库子集 + 符号契约
node /tmp/dep-direction2.js         # 输出 /tmp/dep-direction2.json

# 3) M 面形态分级
node /tmp/m-shape.js                # 输出 /tmp/m-shape.json

# 4) constants.js 本地足迹
git diff 6f0ec43c HEAD -- src/client/common/constants.js

# 5) 数据库挂载点全量
awk '$1=="M"||$1=="R"{print $2}' /tmp/fork-diff.tsv \
  | xargs grep -n "database/db-\|common/db-" | grep import

# 6) 确认数据库模块不依赖 store
awk '$1=="A"{print $2}' /tmp/fork-diff.tsv | grep -E '^src/client/.*\.(js|jsx)$' \
  | xargs grep -l "from '.*store'" | wc -l   # 期望 0
```

> 脚本目前放在 `/tmp`。落地时移入 `src/build/decouple/` 与 `decouple-guard.js` 合并，见 P0-B。

---

## 10. 执行计划

### P0-A：`constants.js` 拆分（本文第 4 节）

1. 新建 `src/client/common/db-constants.js`，内容为 `constants.js` 现有 5 个 DB 符号的**逐字搬运**（`buildConst` 从 `./constants` 引入）。
2. 删掉 `constants.js` 里的这 5 段定义，保留 `connectionMap` 的 `'database'`。
3. 改 9 处 import 指向。
4. 验证：`npm run compile` 通过；`npm run test-unit-ci` 全绿（注意 `# cancelled` 计数与退出码，见项目记忆）；`node self-test/modal-scroll-cdp-probe.js` 不受影响（无弹层改动，可跳过）。
5. 验收：§4.5 三条判据 + `constants.js` 新增行数 ≤ 25。

### P0-B：挂载哨兵（本文第 3 节）

1. 新建 `src/build/decouple/mounts.json`，登记 22 个 id（字段 `id` / `file` / `purpose` / `requiredSymbols`）。
2. 在 12 个上游文件的 22 处挂载点加哨兵注释（**只加注释，不改代码**）。
3. `decouple-guard.js` 加 `--mounts`，四条判据。
4. 新建 `src/test/unit-ci/db-isolation-contract.spec.js`，锁 §7.3 的 4 件事。
5. 验收：人为删一处哨兵 → guard 退出码 1；人为把一处 import 塞进 `if` → guard 退出码 1。

### P1-A：值篡改登记（本文第 6 节）

`decouple-visual-contract.spec.js` 补 3 条断言：本地值 / 上游基线值 / 分叉理由三元组。

### P2（可选，低优先）

`mcp-handler.js` 的 3 条 import 收敛为 1 条（本文第 5 节末）。

---

## 11. 执行记录与已知敞口

### 11.1 P0-A 已落地（2026-12-02）

实测结果与本文原始设计的差异，逐条记录（设计文档的价值在于误差也要留痕）：

| 项 | 设计预期 | 实际 | 说明 |
|---|---|---|---|
| import 改向点 | 9 处 | **13 处** | 原清单用「符号名 + `from '...constants'` 同一行」grep 生成，漏掉 4 处**多行 import 块**：`common/create-title.jsx:5`、`bookmark-form/form-renderer.jsx:11`、`bookmark-form/index.jsx:6`、`session/session.jsx:18`。前三处由 `npm run compile` 的 `[MISSING_EXPORT]` 直接炸出 |
| `constants.js` 新增行 | ≤ 25 | **56** | 原判据把"DB 足迹归零"与"constants.js 总足迹"混成一个指标。56 行 = 54 行非 DB 本地定制（`sidebarWidth`/`footerHeight`/`shellSessionTypeSet`/`splitLayoutMap`/`rendererTypes.canvas`/`instSftpKeys` 等，属 §6 P1-A 范围）+ 1 行指针注释 + diff 头。**DB 相关新增行已归零，才是有意义的判据** |
| `db-constants.js` 是否登记为域文件 | 未提及 | **必须登记** | 拆出来的文件若不进 `defaults-domain-registry-ssot` 的 `domainFiles`，等于给隔离层本身开盲区 —— 这个文件恰恰是最需要护栏盯住的地方。基线 5 个导出从 `constants.js` 平移到 `db-constants.js`，域导出总数不变 |
| 出口挂载点数量 | 13 处 / 9 文件 | **22 处 / 12 文件** | 拆分前 5 个 DB 常量从上游 `common/constants.js` 引入且散在多行 import 块里，扫描不可见；拆分后显式指向本地 `common/db-constants`，暴露成独立挂载点。**耦合总量没变，可见性变了** —— 这反而是 P0-A 的额外收益：原本藏在 constants.js 里的出口耦合现在可以逐个上哨兵 |

**验收判据修正**（原 §4.5 的 grep 不可靠，用多行安全扫描替代）：

```bash
node -e '
const fs=require("fs"),path=require("path")
const S=["dbTypeMap","dbDefaultPortMap","dbTypeLabelMap","terminalDatabaseType","dbFileTypes"]
const bad=[]
;(function w(d){for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name)
 if(e.isDirectory()){if(e.name!=="node_modules")w(p)}
 else if(/\.(js|jsx|mjs)$/.test(e.name)){const s=fs.readFileSync(p,"utf8")
  for(const m of s.matchAll(/import\s*\{([^}]*)\}\s*from\s*([^\n]*?)\n/g)){
   const hit=m[1].split(",").map(x=>x.trim()).filter(x=>S.includes(x))
   if(hit.length&&/constants/.test(m[2])&&!/db-constants/.test(m[2]))bad.push(p+" ["+hit+"] "+m[2])}}}}
)("src/client")
console.log(bad.length?bad.join("\n"):"CLEAN")'
```

### 11.2 已知敞口（不阻塞，登记在案）

| 敞口 | 现状 | 为何暂不处理 |
|---|---|---|
| `test-unit-ci.js` 的 `tapCount()` 读不到 node 24 的计数 | node 24 用 spec reporter 打 `ℹ fail N` / `ℹ cancelled N`，而 `tapCount` 只匹配 TAP 的 `^# fail (\d+)$` → runner 摘要恒报 `fail=0 cancelled=0`。**门禁仍靠退出码变红，没有失守**，但「看 cancelled 计数」这条纪律事实上退化为「只看退出码」 | 属护栏口径修复，独立 commit 处理（已派工） |
| `db-sql-ai-wiring.spec.js` 一条红 | 断言期望 `if (!isOverride) { setPrompt('') ... }` 守卫，源码中确实不存在 —— 判断为**真缺陷，非漂移** | 与解耦无关，独立待办 |
| `navicat-ncx.js` / `dbeaver-config.js` 的 `dbPortFallbackMap` | 重复了一份端口表，拆分后已无存在理由 | 见 §8，行为风险 > 解耦收益 |
| `session-bar-status.spec.js` / `session-record-topbar.spec.js` 在 P0-A 检查中报红 | 二者断言 `src/client/components/session/session-control.jsx`（P0-A 未改动该文件），失败原因是源码里已无 `// ---- desktop ----` 标记 → `match(...)[0]` 取到 null。属上游合并后遗留 | 与隔离无关，独立待办 |
