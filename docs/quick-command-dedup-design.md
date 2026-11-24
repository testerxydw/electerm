# 快速命令去重 · 设计

> 作者： · 日期：2026-11-23
> 范围：快速命令的**导入去重**与**存量重复清理**统一判重方案。
> 纪律：判重口径 SSOT 集中一处（`src/client/common/quick-command-dedup.js`）；沿用书签 `bookmark-dedup.js` 的既有先例（同名+同连接、list 摊开给人勾选）。

---

## 0. 结论速览（TL;DR）

| 项 | 结论 |
|---|---|
| 判重口径 | **name + 完整命令序列**一致才算同一条；`name` 与命令内容都规范化（空白压平 + 小写）。**delay 不参与判重**（执行参数，不改变"命令是什么"）。 |
| 单一真源 | 新建 `src/client/common/quick-command-dedup.js`：规范化、语义判重、存量分组、导入过滤全部集中一处。`windterm-dedup.js` 的 `normalizeQuickCommand` 提升到此处，windterm 导入复用。 |
| 导入去重 | windterm 导入 + 通用 JSON 导入**共用同一判重**（幂等键优先，缺失时用语义键）。 |
| 存量去重 | 仿书签 `duplicate-bookmarks-modal.jsx`，在快速命令列表工具栏加「查看重复」，摊开给人勾选删除。 |

---

## 1. 现状（源码 file:line）

| 能力 | 现状 | 证据 |
|---|---|---|
| 快速命令字段 | `{ id, name, commands[], labels[], shortcut, inputOnly, clickCount }`；步骤 `{ type, command/value/key/text, enter, delay }` | `quick-command-form-elem.jsx:60-87`；`quick-command-steps.js:35-76` |
| windterm 导入去重 | 幂等键 `importedFrom:windterm + windtermUuid`；无来源标记时用 `name + 第一条 command` 规范化比较 | `windterm-dedup.js:5-32` |
| 通用 JSON 导入去重 | **只按 `id` 去重**（`existing.has(bg.id)`），不判语义重复 | `quick-command-transport-mod.jsx:18-20` |
| 存量重复清理 | **无** | 快速命令无 `dedup` 模块、无重复清单 modal（书签有 `bookmark-dedup.js` + `duplicate-bookmarks-modal.jsx`） |
| labels 关联 | `quickCommandTags` 由 `quickCommands[].labels` **派生**（只读），删除命令无需清理标签引用 | `store.js:254-264` |

---

## 2. 判重口径

### 2.1 核心定义

快速命令没有书签那种"连接键"（host/port/user），判重依据是**语义等价**。沿用书签先例"同名 + 同连接"的对称设计：

> **两条快速命令是"同一条又点了一次" ⇔ 规范化 `name` 相同 且 完整命令步骤序列语义相同。**

- `name` 规范化：空白压平 + 小写（复用现有 `normalizeQuickCommand` 语义）。
- 命令步骤语义：复用 `quickCommandSteps()` 的执行归一化结果，比较每个步骤的 `(type, 载荷, enter)`，忽略 `delay`。
  - `command` 步骤：载荷 = `command`，`enter` 缺省时跟随旧 `inputOnly`
  - `key` 步骤：载荷 = `key` + `repeat`（缺省按执行器口径为 1）
  - `wait` / `prompt` 步骤：载荷 = `text` + `timeout`(wait，缺省 10 秒) / `hidden`(prompt)；prompt 的 `enter` 参与

### 2.2 为什么 `delay` 不参与

`delay` 是执行节奏参数，不改变"这条命令要发什么"。两条命令内容完全一样、只是间隔不同，在导入/重复语境下就是同一条。参与判重会导致"改了下间隔就不算重复"的误放。

### 2.3 为什么不是「仅命令序列」

只比命令序列会误伤"**同命令不同用途**"（如 `ls` 命令挂在 `查看文件` 和 `生产巡检` 两个 name 下）——这在快速命令里是常见排布。必须 `name + 命令` 双条件，与书签 `同名+同连接` 口径对称。

---

## 3. 模块设计

### 3.1 `src/client/common/quick-command-dedup.js`（纯函数，SSOT）

| 函数 | 职责 |
|---|---|
| `normalizeQuickCommand(text)` | 从 `windterm-dedup.js` 提升，SSOT |
| `stepPayloadKey(step)` | 单步骤语义键（type+载荷+enter，忽略 delay） |
| `commandSequenceKey(qm)` | 完整命令序列键（join 各步骤语义键） |
| `quickCommandConnKey(qm)` | 语义键 = `normalize(name) + SEP + sequence`；name 空 → 空串（判不了就放行） |
| `isSameQuickCommand(a,b)` | 两条是否同一条 |
| `findDuplicateQuickCommands(item, list, selfId)` | 存量里和它重复的（排除自己） |
| `groupDuplicateQuickCommands(list)` | 按语义键聚堆，只留 ≥2 条的，仿 `bookmark-dedup.groupDuplicateBookmarks` |
| `describeQuickCommand(qm)` | 给人看的简短描述（name + 首条命令摘要） |
| `isImportedQuickCommand(item, source)` | **通用**导入去重：来源幂等键优先，缺失时语义键 |
| `pickNewQuickCommands(items, existing)` | 通用 JSON 导入过滤：ID 幂等 + 语义键，同时去存量与批内重复 |

### 3.2 判重键的 SEP

复用 `bookmark-dedup.js` 的 `String.fromCharCode(0)` 分隔符（用户敲不进输入框）。

---

## 4. 接入点

| 接入 | 改动 | 现状证据 |
|---|---|---|
| windterm 导入 | `windterm-dedup.js` 复用通用规范化与语义键；计划层按映射后的真实步骤判重，并把已接收项纳入批内判重。WindTerm 专属策略不变：同 UUID 优先，已导入但 UUID 不同不按语义误挡 | `windterm-dedup.js`；`windterm-plan.js` |
| 通用导入 | `quick-command-transport-mod.jsx` 从"仅 id"改为"ID 幂等 + 语义键"，同时去存量与批内重复，并提示跳过条数 | `quick-command-transport-mod.jsx` |
| 存量清理入口 | `quick-commands-list.jsx` 的 `renderTransport` 加「查看重复」按钮 → 新 `duplicate-quick-commands-modal.jsx` | `:172-187` |
| 存量清理 modal | 仿 `duplicate-bookmarks-modal.jsx`：`groupDuplicateQuickCommands` 摊开、默认留第一条删其余、`store.delItem` 删除 | `duplicate-bookmarks-modal.jsx` |

---

## 5. 边界与降级

| 边界 | 行为 |
|---|---|
| `name` 为空 | 判不了 → 放行（不参与去重），仿书签"空标题不参与" |
| 命令步骤为空 / 无 `commands` 且无历史 `command` | 序列键为空 → 放行，不按 name 退化判重 |
| 历史单 `command` 字段 | 兼容（`quick-command-steps.js` 补成命令步骤），旧 `inputOnly` 归一为对应 `enter` |
| 同名同序列、仅 delay 不同 | **算重复**（delay 不参与） |
| 不同名同命令 | 不算重复（防误伤同名不同用途） |
| 来源幂等键冲突 | 通用导入的来源回调优先；WindTerm 同 UUID 优先，已导入但 UUID 不同不按语义误挡 |

---

## 6. AGENTS.md §6 七维度自检（设计阶段取舍）

| 维度 | 取舍 |
|---|---|
| **功能** | 导入（windterm+通用）与存量清理两路都覆盖；name 空 / 无步骤 / 历史单 command / delay 差异 / 来源幂等均有定义；不静默自动删（存量清理只摊开给人勾选）。 |
| **性能** | 快速命令量级通常数百；通用导入与存量分组用 Set/Map 线性处理。WindTerm 为保留专属来源策略逐条比较已接收项，数量级与现有书签导入相同，不额外引入 IO 或主线程长任务。 |
| **可靠性** | 判重失败不删任何数据；存量清理删除走既有 `store.delItem` + labels 派生自动跟随，无孤儿标签。 |
| **资源消耗** | 纯函数零 IO；无临时产物。 |
| **安全** | 命令文本不进日志；modal 只显示 name+摘要，不渲染完整命令（避免敏感命令入屏）。 |
| **可维护性** | 判重口径 SSOT 一处，windterm 与通用导入共用；每函数有 unit-ci 契约。 |
| **兼容性** | 旧数据（无 importedFrom、单 command、无 enter）都能被语义键兼容识别；web 端入口与桌面共用（纯前端逻辑）。 |

---

## 7. 任务分解

- **D1 · 判重纯函数**：新建 `quick-command-dedup.js`（规范/语义键/判重/分组/描述/通用导入），`windterm-dedup.js` 提升 `normalizeQuickCommand`。
- **D2 · 契约测试**：`quick-command-dedup.spec.js`（name+完整序列、delay 忽略、同名不同用途不误伤、历史单 command、幂等键优先、空 name 放行、存量分组）。
- **D3 · 导入接入**：`quick-command-transport-mod.jsx` 改语义去重；`windterm-dedup.js` 复用。
- **D4 · 存量清理入口 + modal**：`quick-commands-list.jsx` 加按钮 + 新建 `duplicate-quick-commands-modal.jsx`。
- **D5 · 回归验证**：单测全绿 + `npm run compile` + i18n 词条补齐。