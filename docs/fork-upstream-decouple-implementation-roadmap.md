# 上游 × 本地 fork 解耦 · 实施路线图（面向执行）

> 文档定位：**从「分析」到「动手」的执行地图**。
> 上游分析见 `docs/fork-upstream-decouple-design.md`（v2，冲突根因/成本模型）、`docs/fork-upstream-isolation-design.md`（v3，接口洞/隔离契约）。
> 本文不复述分析，只回答三件事：**现在到哪一步了、接下来按什么顺序做、每步怎么验收**。
> 状态基线：merge-base `6f0ec43c`，差异 2028 文件 / 本地新增 1700 / 产品代码 M 面 262（原口径）。
> **落地进度（2026-12-03 更新，HEAD `0eb458669`）**：P1 全部落地（9/9）；P2 批次 1–6 + 4 个专项 L3 fork 全部落地；**批次 7 落地 `b0cde4d18`**（term-search / footer-entry / batch-input 三文件 L3 整文件 fork，宿主 numstat 0/0，M 面 −782 行，`upstream-baselines.json` 9→12 条）；**P4 白名单 dry-run 报告落地 `09bc30672`**（11 条存量白名单 + 只读报告脚本 + 11 tests，历史重放 31 冲突白名单零命中）；**P3 批次 1 落地 `0eb458669`**（file-item 4→3 hunks + 地板盘点：剩余高 hunk 文件多为 B 型语义交织已在地板）。全量 unit-ci（Node 24）：**fail 21（全为已知红族 ai-http/i18n/desktop-update/zmodem/ai-role）/ cancelled 0**，与批次 7 前基线逐条一致、零新增。
> **实机回归已补（2026-12-03）**：① modal-scroll 探针 **74/74**；② qa-p2b345 探针 30/33（D1 拖页签 / B8 B9 导出为已知基线，与 12-02 参照报告逐条一致）；③ merge 回归探针 **21/22**（唯一 fail「closing tabs」与 11-30 baseline/current 两份历史报告一致；SSH 终端、SFTP 下载 sha256 对齐、SQLite RPC 全过；探针本身沙箱适配见 `2a85287fc`）；④ **打包版冒烟 11/11**（`d38b09886`：解包 `electerm-6.0.6-test.412-linux-amd64.deb` 直跑 app.asar，et.version 与 deb 版本一致、四布局、弹层、零异常）。剩余未验证：Windows/macOS 打包、真实远端（测试 SSH 服务为自写 REPL，非真实 sshd）。

---

## 1. 现状盘点：哪些已落地，哪些还没做

> 判定以仓库实测为准（2026-12-02 核对），不是文档里的"计划"。

### 1.1 已落地（P0 门禁与正确性）

| 项 | 文件/证据 | 验证 |
|---|---|---|
| DB 常量外提 `db-constants.js` | `src/client/common/db-constants.js`；`constants.js` 已无任何 `db[A-Z]` 导出 | ✅ grep 为空 |
| DB 常量拆分 import 改向 | v3 §11.1 记录 9→13 处，已全部改指向 | ✅ compile 通过 |
| 挂载哨兵注册 `mounts.json` | `src/build/decouple/mounts.json`；`decouple-guard --mounts` 全绿。**条目数演进：22 → 17**（P1-8/P2-2 实证：宿主→本地模块的 import 随代码外提后变本地→本地，不再构成挂载点，条目消除；guard 的 unsentineled/sync-mounts 带 `isDbDomainPath` 过滤，DB 域外宿主不需哨兵） | ✅ 实测通过 |
| 双向隔离护栏 | `src/build/bin/decouple-guard.js` + `code-scan.js` + `dep-resolve.js` + `baseline.json` + `db-upstream-deps.json`（direction 11→12，随 P1-8 新文件依赖重生成） | ✅ 实测 |
| 契约 spec | `db-isolation-contract.spec.js`（防环/防漏/白名单闸门；硬编码 11/12 tripwire 已收敛为「派生数与白名单 counts 一致」）、`decouple-visual-contract.spec.js`（值篡改双侧断言 + `43px fallback 不得扩大`） | ✅ Node 24：35 pass / 0 fail（收口时复核过，期间修掉一条陈旧的登记数 tripwire，见 §2.2 收口记录第五条） |
| 值篡改定级 | 已把 `treeRowHeight`/`treeEditorRowHeight`/`sidebarWidth`/`borderRadius`/`footerHeight`/`useMonitorDetails` 收敛进 `decouple-visual-contract.spec.js` | ✅ |

**结论**：**隔离层（P0）已经成体系并工作**。数据库模块 0 依赖 store、对上仅 6 个低频窄语义上游文件，`constants.js` 的 55 行 DB 常量已外提，挂载哨兵 + 契约守护在位。

### 1.2 落地状态（P1–P4 结构性解耦，2026-12-02 核对）

| 项 | 现状 |
|---|---|
| **P1 高 ROI 解耦（9 文件）** | ✅ **全部落地**（commits `8697aea6b`…`1267e690c`）。13 文件批量总账 4420/1095 → 769/222（−83%）（含 P2 批次 1/2；加批次 3/4/5 后 17 文件 5255/1176 → 1047/307）；highlight-addon 与 attach-addon-custom 整文件 fork 归零回上游基线（sha256 逐字节 = 基线）。逐项结果见 §2.1 |
| **P2 中 ROI** | 🔄 进行中：批次 1（vnc/rdp/spice 三件套 L3 fork，−1414 行）✅ `1d4814c22`；批次 2（mcp-handler DB API 外提，−256 行）✅ `3ff1222d3`；批次 3（tab.jsx + store/tab.js 关联对，add 581→210）✅ `43863dc98`（含 3 处前批次破损修复）；批次 4（store/common.js 外提，add 83→29）✅ `e394f6a0e`；批次 5（session-ssh 隧道运行时下沉，add 171→39）✅ 收口提交；批次 6（session-control 5 个 renderer 外提，add 142→52，变更行 171→82）✅ `674add6e0`；专项批次（`agent.js` 292/34 → **0/0**、`layout.jsx` 123/43 → **0/0**）✅ `41e5d7cdd` / `c219d10b2`，同法另 fork 掉 `keywords-form.jsx`（620/107 → **0/0**）与 `keyword-presets.js`（612/187 → **0/0**）✅ `f91078e7a` / `a40f911aa`，四处宿主 sha256 逐字节 = 基线；tree-list 建议接受不动（归 P3）。逐项见 §2.2 |
| **P3 批量廉价** | 🔄 批次 1 落地 `0eb458669`：`file-item.jsx` 4→3 hunks（getMenu 去 `name` 解构依赖，行为零变更；`remote-archive-ui.spec.js` 字面断言随之放宽为闸语义）。**地板盘点结论（2026-12-03 实测）**：剩余高 hunk 文件多为 B 型语义交织、已在数学地板，不做无效搬迁——`term-init.js`（8 hunks，全是 await 后竞态闸）/ `webview-handler.js`（5，注册/清理/注入点）/ `widget-instance-detail.jsx`（4，UI 语义位）/ `constants.js`（9，上游结构上的值改，非追加）/ `setting-terminal.jsx`、`form-renderer.jsx`、`fields.jsx`（表单项按显示序织入）；`layout-item.jsx` / `on-tab-drop.js` / `preload.js` 已 ≤1 hunk。51 个小改的原清单经 P1/P2 fork 战役后已大量消失，P3 剩余工作 = 逐个核地板 + 个别纯追加文件（见 §6.4 更新） |
| **P4 白名单** | ✅ **落地** `09bc30672`：`src/build/decouple/whitelist.json`（11 条存量，只存身份与理由不存派生值）+ `src/build/bin/whitelist-conflict-report.js`（只读 dry-run：M 面现状 + 重放窗口冲突面 + 最小人工处理集合；no-signal exit 2；stale=已归零该摘牌、missing=路径错，`--gate` 下 exit 1）+ 契约 spec 11 tests（摘牌棘轮：白名单文件 M 面 ≠ 0/0；只读层静态锁：源码禁写文件与变更类 git 子命令）。**实测背书**：历史重放 126cc1b6→6f0ec43c 的 31 个冲突文件里白名单**零命中**（keywords-form 已 fork 摘牌）——"主动接受 churn"的决策拿到了第一份数据 |
| **值篡改 `error` 清零** | `treeEditorRowHeight`/`borderRadius` 已转 `registered`（契约锁定） | ✅ 已解决，确认无 `error` |

---

## 2. 实施顺序（分阶段，每阶段可独立回滚）

> 顺序铁律：**先 P0 确认 → P1 高 ROI → P2 → P3 → P4**。不按行数，按 ROI（`EARC/effort`，见 v2 §4.4）。

### 阶段 0：确认 P0 门禁全绿（前置条件）

```bash
# Node 24 绝对路径（AGENTS.md §10）
/home/dp25/.local/opt/node-v24.22.3/bin/node src/build/bin/decouple-guard.js --mounts
# 期望：全绿（条目数随外提演进，2026-12-02 为 17 registered / 17 found / 0 missing，以 guard 实际输出为准）
/home/dp25/.local/opt/node-v24.22.3/bin/node src/build/bin/decouple-guard.js --json
# 期望：Value_tamper_error = 0
/home/dp25/.local/opt/node-v24.22.3/bin/node --test src/test/unit-ci/db-isolation-contract.spec.js src/test/unit-ci/decouple-visual-contract.spec.js
# 期望：pass 35 / fail 0 / cancelled 0
```
任何一条红 → **停，先修 P0**。P0 不绿就做 P1，等于在流沙上盖楼。

### 阶段 1：P1 高 ROI（9 个文件）——✅ 全部落地

**顺序 = ROI 降序（v2 §6.2）**。每个文件一个 commit，行为零变更。**落地结果列（2026-12-02 实测）**：路线图原验收数字多处不可达（交织型 B 类修改为数学地板），按实际修订。

| # | 文件 | 手段 | 落地结果（commit） |
|---|---|---|---|
| 1 | `app/lib/ipc.js` | L2：`ipc-local-ops.js` 工厂注入（asyncGlobals/documentDbGlobals 36 函数） | ✅ `8697aea6b`：338/2 → **14/2**；键集合 92/8 + 36 函数源码快照逐字锁 |
| 2 | `terminal/terminal.jsx` | A/B 分组外提（termBox 观察器 + 高亮轨热更新 → `term-box-observer.js`/`term-highlight-track.js`） | ✅ `a95b56523`：160/26 → **37/26**（"16 hunks → 1"不可达：B 类 9 + 接线 5 = 14 hunks 数学地板）；render() 交织修改保留 |
| 3 | `main/main.jsx` | A 类弹层挂载收敛 `local-boot-registry.jsx`（LocalModals + LocalRightPanelContent 双导出） | ✅ `af33ce563`：119/15 → **87/15**、18→12 hunks（"28 hunks → 1"不可达）；6/6 弹层 portal/fixed 无 DOM 顺序依赖 |
| 4 | `terminal/highlight-addon.js` | L3：fork `highlight-addon-local.js`（1140 行），controller:14 改指向，终步 checkout base（仅授权路径） | ✅ `1267e690c`：**0/0，M 面 −1140**；双 sha256 证明逐字迁移；spec 改指向 11 + self-test 4 |
| 5 | `terminal/attach-addon-custom.js` | L3：fork `attach-addon-local.js`（1199 行），term-attach.js:4 改指向 | ✅ `633b7050e`：**0/0，M 面 −1026**；whitelist 锚同步 |
| 6 | `app/server/session-server.js` | L2：零丢弃链路工厂注入 `session-flow.js`（createSessionFlow） | ✅ `74962d6b1`：164/18 → **54/18**（"18 hunks → 1"不可达：keepalive DSR/spice/vnc 是 B 类行为 fork）；archive.write 位置语义锁死 |
| 7 | `store/init-state.js` | L1：A 类 19 键外提 `init-state-local.js`（getLocalInitState(ls)） | ✅ `782573161`：63/6 → **15/6**；148 键快照 + 真实执行 initState 验证 |
| 8 | `session/session.jsx` | ~~L3 采用上游结构~~ **实改为 DB 分支外提**：T3 flex 重构使"采用上游结构"不可行，A 类只有 DB 挂载分支 → `db-session-mount.jsx` | ✅ `ef5d36106`：100/92 → **81/92**、19→18 hunks；session-db-lazy 哨兵条目消除（本地→本地不构成挂载） |
| 9 | `ai/ai-chat.jsx` | ~~支路 1 减法~~ **实为 G3+G4 保守外提**（用户拍板）：来源条 → `ai-source-bar.jsx`、T04 审批注册 → `ai-approval-registration.js`；G1 图片通道/G2 外部递交保留 | ✅ `b0707355f`：496/58 → **455/58**（重写交织型，fork 无法归零） |

> **落地经验（后续阶段通用）**：① A/B 分类先行——B 类值篡改/交织重写是残留数学地板，路线图的"hunks → 1/减半"类目标对交织型文件不可达，验收数字以实测 A 类规模为准；② 整文件 fork（L3）是唯一能真正归零的手段，前置条件 = 全部本地内容逐字迁入 -local（双 sha256 证明）；③ mounts 哨兵随代码迁移自动演进（--sync-mounts 唯一写入口），宿主→本地 import 在 DB 域外不需哨兵。

**每阶段纪律（强制）**：
1. 一个阶段只做一类形态，不夹带功能改动。
2. 结束：`npm run test-unit-ci`（Node 24）+ `npm run lint` + 一次实机页面。
3. 一个 commit，可 `git revert`。
4. 改客户端源码后先 `npm run compile` 再跑实机探针。
5. 行为零变更：`ai-chat` 减法必须逐项列"丢失能力"并经确认。
6. 每阶段末重跑 `git merge-tree` 冲突重放，把冲突数作为回归数字。

### 阶段 2：P2 中 ROI——🔄 进行中（批次制执行）

12 文件已由实测评估（2026-12-02，逐文件 numstat/A-B 分类/引用面盘点）重排为批次，按「预期 M 面缩减量 ÷ 风险」降序：

| 批次 | 文件 | 手段 | 预期/实际 | 状态 |
|---|---|---|---|---|
| 1 | vnc/rdp/spice 三件套（582/248、274/137、99/74） | L3 整文件 fork（消费方都是 session.jsx lazy import，共享 spec 集中） | **−1414 ✅** | ✅ `1d4814c22`：三原文件 0/0，sha256 逐字节 = 基线 |
| 2 | `store/mcp-handler.js`（276/2） | A 外提：尾部 DB 只读 API 224 行 → `mcp-handler-db-local.js`（安装器模式） | **−256 ✅** | ✅ `3ff1222d3`：20/2、4 hunks；mounts 22→17 |
| 3 | `tabs/tab.jsx`（225/7）+ `store/tab.js`（356/49） | A 外提关联对：`tab-menu-local.jsx`（246 行：8 个本地菜单项/HANDLER + `insertTabMenuLocalItems`/`extendTabMenuLocalApis` 双安装器 + `defaultTabColor` 单一真源）+ `tab-local.js`（288 行：`extendTabLocalApis(Store)` 安装器 + `pushClosedTab`/`closeTabsBatch` 复用导出） | **−371 ✅** | ✅ 收口提交：`tabs/tab.jsx` 225/7 → **79/4**、`store/tab.js` 356/49 → **131/54**（关联对 M 面变更行 637 → 268，−58%；add 581→210）。3 处前批次破损同批修复，见下方「批次 3 落地记录」 |
| 4 | `store/common.js`（83/10） | A 外提 `common-local.js`（安装器模式 + `dropEntryImages` 具名导出） | **−54 ✅**（预期 −60） | ✅ 收口提交：83/10 → **29/12**（变更行 93 → 41，−56%）。3 个 A 类方法（`toggleTransferPanel`/`toggleMonitorPanel`/`setPendingAiPrompt`）+ 模块级 nonce + `dropEntryImages` 迁出；B 类（`explainWithAi` 换实现、`removeAiHistory`/`deleteChatSession`/`clearChatHistory` 里插调用、`buildAiRole` 换值、底部面板 tab 复位）逐字留宿主。见下方「批次 4 落地记录」 |
| 5 | `app/server/session-ssh.js`（171/15） | A 下沉 `session-ssh/tunnel-runtime.js`（**不做 fork**，10 个测试文件依赖） | **−132 ✅**（预期 −130） | ✅ `ffd925c72`：171/15 → **39/15**（变更行 186 → 54，−71%）。9 个隧道运行时方法下沉、原型安装器在 class 之后立即挂载；B 类（`startTunnels` 重写、`manageTunnel` id 映射、`kill()` 里插 `closeTunnels()`、构造函数两个字段）逐字留宿主，10 个 require 本文件的 spec 一处未改。见下方「批次 5 落地记录」 |
| 6 | `session/session-control.jsx`（142/29） | A 外提 `session-bar-local.jsx`（5 个顶栏 renderer：连接信息 / 录制三态 / 换行 / 查找全屏 / 信息段） | **−90 ✅**（预期 −110） | ✅ `674add6e0`：142/29 → **52/30**（变更行 171 → 82，−52%）。宿主只留 import + `barCtx` + 12 行内联 JSX 与挂载点，5 个 `function renderX (` 定义在宿主归零；`session-bar-local.spec.js` 6 条钉住"必须是宿主 render 期间被调用的普通函数，不是组件"。**为什么没到 −110**：目标按文件总行数估，未计入 ctx 注入的固定成本 —— renderer 拿不到宿主闭包，10 个依赖必须显式注入，`barCtx` 一项就是 12 行；把"搬走 5 个 renderer"这件事的算术下限算出来是 ≈30 行新增，实测 52 已贴着可达区间 |
| 专项 | `ai/agent.js`（292/34）+ `layout/layout.jsx`（123/43） | L3 fork，**同批专项做**：agent.js 有 12 spec（含 2 个 golden 字节锁）+ whitelist 条目，layout.jsx 有 11 spec | **−326 / −166 ✅** | ✅ `41e5d7cdd` / `c219d10b2`：两个宿主都 **0/0**，sha256 逐字节 = `6f0ec43c` 基线（`98ea9d33…` / `107e322a…`；374 行 / 206 行）；本地承载 `agent-local.js` 637 行、`layout-local.jsx` 286 行。agent.js 的 fork 是**特殊形态**：12 个 spec 靠 `agent-esm-sandbox.js` 夹具注入入口，所以夹具的 `AGENT_LOCAL` 默认入口要同步改，2 个 golden 字节锁与 `mcp-builtin-tool-baseline.spec.js` 的 `sandbox.url.replace(...)` 一并改指向 |
| 专项 2 | `setting-panel/keywords-form.jsx`（620/107）+ `common/keyword-presets.js`（612/187） | L3 fork，**潜伏面最大的两处**（§4.2 排名第 1、第 3） | **−727 / −294 ✅** | ✅ `f91078e7a` / `a40f911aa`：宿主 0/0（`38255493…` 141 行 / 278 行）；`keywords-form-local.jsx` 656 行、`keyword-presets-local.js` 703 行。注意 `keyword-presets.js` 不是"只改一个 import"就能收的：本地版比上游**多 6 个导出**（`COLOR_GROUPS`/`FAMILY_COLOR`/`FAMILY_GROUP`/`FAMILY_HOME`/`FAMILY_LAYERS`/`FAMILY_RANK`）、预设 13 vs 9，把 `keywords-form-local.jsx` 指回宿主是**链接期报错**（`does not provide an export named 'FAMILY_COLOR'`）而非静默降级，所以 4 个产品文件 + 6 个 spec 的文件必须整体改指向 |
| 接受 | `tree-list/tree-list.jsx`（230/8） | **不动**：多选特性织入 8+ 个上游方法、锚点 ~15 处，外提风险 > 收益 | 0 | 归 P3 接受 |

> P2 全部做完预期 M 面 **−2500 行左右**（含批次 1/2 已落地的 −1670）。

**批次 3 落地记录（收口提交 `43863dc98` `refactor(decouple): P2 批次3 tab 菜单/store 方法外提收口`）**

外提规模（相对 merge-base `6f0ec43c` 的 M 面 numstat）：

| 文件 | 外提前 | 外提后 | 说明 |
|---|---|---|---|
| `src/client/components/tabs/tab.jsx` | 225/7 | **79/4** | 10 个菜单 handler / 色卡方法（`closeTabsLeft`…`renderColorCard`/`reopenClosedTab`）与本地菜单项构造迁入 `tab-menu-local.jsx`；宿主只留 `insertTabMenuLocalItems(x, ctx)` / `extendTabMenuLocalApis(Tab)` 两处接线与 `defaultTabColor` 的 import |
| `src/client/store/tab.js` | 356/49 | **131/54** | 8 个 Store 方法（`restoreOnline`/`closeTabsLeft`/`closeAllTabs`/`reopenClosedTab`/`splitTab`/`moveTabToPane`/`closePane`/`autoClosePaneIfEmpty`）+ 已关闭栈私有助手（`snapshotClosedTab`/`pushClosedTab`/`closedTabsPrune`/`closedTabsCap`）+ `closeTabsBatch` 迁入 `tab-local.js`；宿主 installer 末尾一行 `extendTabLocalApis(Store)` |
| 合计 | 581/56 | **210/58** | 变更行 637 → 268（−369，−58%）；`del` +2 是 `releaseTabResources` 尾部既有缩进规整 + 接线注释换行，无行为改动 |

**同批修复的 3 处前批次破损**（都是"批次 3 只做了一半"留下的真破损，不是本次外提引入的）：

1. **`store/tab.js` 双定义 + 安装器从未被调用**——`tab-local.js` 已写好 8 个方法，但宿主里同名 5 个方法没删（两份定义），且 `extendTabLocalApis(Store)` 没有调用点。运行时后果：`restoreOnline` / `closeTabsLeft` / `closeAllTabs` 在 store 实例上是 `undefined`（`main.jsx` 的 online 复位监听拿到空回调，右键"关闭左侧/关闭全部"抛 TypeError）。修法：宿主删干净重复定义 + installer 末尾接线 + spec 补 5 条"安装器必须被调用、外提方法在逻辑单元里只允许一份"的断言（`tab-reopen-closed.spec.js` 新增 describe 组）。运行时已用真实例核对 8/8 方法挂在 store 上。
2. **`tab-reopen-closed.spec.js` 6 条红断言的是已迁走的源码位置**——不是源码坏，是断言指向漂移。按语义改指向：A 类（上游基线不存在的本地方法/菜单项）读 `tab-local.js` / `tab-menu-local.jsx`，B 类与接线（对上游已有代码的就地改写、installer 调用）继续读 `tab.js` / `tab.jsx`；断言一条没删、正则一处没放宽（`closeTabsBatchBody()` 改为在 `tab-local.js` 里从 `export async function closeTabsBatch` 切到 `export function extendTabLocalApis`）。头注释登记了这条"哪类读哪个文件"的口径。
3. **`client-package.spec.js` 的 UNRESOLVED_IMPORT**——`vnc/rdp/spice` 三个上游 `*-session.jsx` 仍 import `../common/remote-session-shell`，而本地 S0 契约已把该文件改名为 `session-shell.jsx`。三种做法里选**跳过**（照抄 `t1-sweep-guard.spec.js` 的 `FORKED_UPSTREAM_PAGES` 先例，在 import 解析遍历里排除这 3 个路径）：新建同名垫片会违反 S0 契约（多一个本地文件冒充上游依赖），删这 3 个上游文件会让下一次 merge 变成删除冲突；跳过是唯一"零本地新增 + 零上游改动"的选项，并由 4 条新断言锁死清单不许变长、每个被排除页确有 `-local.jsx` 替代者、被排除页仍 import 旧命名（本地一改动即失效）。

顺带修的两处 spec 指向漂移（同属"外提后断言读错文件"，不动源码）：`move-tab-to-pane.spec.js` 改读 `tab-local.js`；`remote-session-release.spec.js` 的批量关闭组拼接 `tab.js + tab-local.js`。另修 `mcp-keepalive.spec.js` 固定端口与 `mcp-exec.spec.js` 撞车（30854 → 30867，撞端口会让整组子测试变 `cancelledByParent`，表现为"fail 0 但 cancelled 一堆"）；撞了两次的根因是唯一性检查只按大写 `PORT =` 做，`mcp-exec` 把端口写成小写 `port` 常量，所以本批加了一条"30000 段固定端口不得跨 spec 文件重复"的断言（全仓大小写扫描 + 剥注释）。

**批次 3 单测计数**（Node 24，同一份 478 个 spec 清单 = 全目录去掉 3 个需要本地 ssh 服务的 `session-ssh*`；判定看退出码 + cancelled）：

| | tests | pass | fail | cancelled | exit |
|---|---|---|---|---|---|
| before（HEAD `2bc0df344`，`git worktree` 隔离实测） | 7220 | 7152 | 40 | 27 | 1 |
| after（本 commit） | **7232** | **7174** | **39** | **18** | 1 |

- `fail 40 → 39`：唯一 delta 是 `client-package` 的 UNRESOLVED_IMPORT 转绿；其余 39 条与 HEAD 逐条一致（agent 金标/ai-http/zmodem/desktop-update/linux-tar-sandbox/db-isolation/i18n 等既有红原样保留，集合逐条比对相同）。
- `cancelled 27 → 18`：消失的 9 条是 HEAD 上 `mcp-keepalive` 与 `mcp-exec` 抢 30854 导致；剩下的 18 条全部是 3 个 agent/mcp 金标 spec 的既有 cancelled。
- `tests +12`：新增断言（`tab-reopen-closed` +5、`client-package` +4、`db-agent-tools` +2、`mcp-keepalive` +1）；`pass +22` = 新增 12 + `client-package` 1 + 端口修好后转绿的 9。
- 门禁：`npm run lint` exit 0（含修掉批次 2 遗留的 `no-unused-vars`）、`npm run compile` exit 0（`[check-cm6-chunk] OK`）、`decouple-guard --mounts --direction` exit 0（mounts 17/17、direction 24/24、0 missing / 0 stale）。

**批次 4 落地记录（`e394f6a0e` `refactor(decouple): P2 批次4 store/common 本地方法外提`）**

| 文件 | 外提前 | 外提后 | 说明 |
|---|---|---|---|
| `src/client/store/common.js` | 83/10 | **29/12** | A 类 3 方法 + `dropEntryImages` + 模块级 `pendingAiSeq` 迁出；宿主 installer 末尾一行 `extendCommonLocalApis(Store)`；只为外提段服务的 `dropImage`/`forgetImage` import 一并清掉（`clearImages`/`clearPersistedImages` 仍被 B 类插入使用，保留） |
| 新增 `src/client/store/common-local.js` | — | 101 行 | `extendCommonLocalApis(Store)` 安装器 + `dropEntryImages(entry)` 具名导出（宿主两处调用点继续用） |

- 分类先行：A 类 = 纯追加（3 个方法 + 图片释放助手 + nonce）；B 类 = 对上游方法体的就地改写（`explainWithAi` 从 `setTimeout` 猜延时改成写 `pendingAiPrompt`、`removeAiHistory`/`deleteChatSession`/`clearChatHistory` 里插释放调用、`role` 改 `buildAiRole(config, getLangName())`、`moveCmdHistoryToFooter`/`moveQuickCommandsToFooter` 复位 `rightPanelTab = 'ai'`），全部逐字留宿主。
- 断言指向（沿用"两个物理文件 = 一个逻辑单元"口径）：`db-sql-ai-wiring.spec.js` 与 `ai-source-context-wiring.spec.js` 的 `STORE` 改读 `common.js + common-local.js`，正则/断言/函数体切片（`'\n  }'` 收口）一律未改。`db-sql-ai-wiring` 里那段 `new Function('window','pendingAiSeq', body)` 的行为测试在切片搬到 -local 后照常成立。
- 新增契约 spec `common-local-extract.spec.js`（9 条）：① -local 导出安装器与 `dropEntryImages`；② 宿主 import + installer 尾行调用；③ 逻辑单元内每个成员只允许一份定义（`pendingAiSeq` 也只许一处）；④ 宿主清掉只为外提段服务的 import（且不许误删 B 类仍在用的两个）；⑤–⑨ 行为零变更——**真 import -local**（它只依赖 node 可跑的 `ai-image-cache.js`/`ai-image-persist.js`，故 import 说明符带 `.js`，与仓库既有 282 处同类写法一致）跑真函数：toggle 语义与"停在其他页签时不关面板"、`autoSubmit` 布尔化、来源无 `tabId` 时不带、nonce 逐次自增、空文本 no-op、无会话 id 先落定、`dropEntryImages` 只释放本条目图片且三种边界不抛。
- 单测（Node 24，479 spec = 全目录去掉 3 个需本地 ssh 服务的 `session-ssh*`）：tests **7241** / pass **7183** / fail **39** / cancelled **18** / exit 1——fail 集合与批次 3 收口后逐条相同（零新增），cancelled 仍是那 3 个金标 spec 的既有 18 条。
- 门禁：`npm run lint` exit 0、`npm run compile` exit 0、`decouple-guard --mounts --direction` exit 0（mounts 17/17：`common.js → common-local.js` 是宿主→本地，但在 DB 域外不需哨兵，与批次 3 同形）。

**批次 5 落地记录（`ffd925c72` `refactor(decouple): P2 批次5 session-ssh 隧道运行时下沉`）**

| 文件 | 外提前 | 外提后 | 说明 |
|---|---|---|---|
| `src/app/server/session-ssh.js` | 171/15 | **39/15** | 9 个隧道运行时方法下沉；宿主只留 import + `extendTunnelRuntimeApis(TerminalSsh)` 一行调用（位置在 class 定义之后、`commonExtends` 之前，即所有实例化之前） |
| 新增 `src/app/server/session-ssh/tunnel-runtime.js` | — | 176 行 | `extendTunnelRuntimeApis(TerminalSsh)`：`tunnelListenPort`/`getTunnelSpec`/`tunnelRow`/`syncTunnelResults`/`pushTunnelResults`/`tunnelOp`/`stopTunnel`/`startTunnel`/`closeTunnels` |

- 为什么是"下沉"而不是 fork：`session-ssh.js` 被 **10 个单测文件直接 require**（`session-ssh*.spec`、`session-ssh-tunnel-op`、`ssh-proxy-command`、`log-debug-level` 等）。fork 要把 10 处 require 全改指向、且上游每次改这个文件都要两边对账；下沉后 require 路径与实例形态完全不变，spec 一处未改（`session-ssh-tunnel-op.spec.js` 39 条行为断言原样通过）。
- 分类先行：A 类 = 上游基线不存在的 9 个方法（面板 id ↔ manager id 桥接、结果快照、运行时单条启停、关闭释放）；B 类 = `startTunnels` 整段重写、`manageTunnel` 的 id 映射与 `syncTunnelResults(false)`、`kill()` 里插入的 `this.closeTunnels()`、构造函数的 `tunnelIds`/`tunnelResults` 字段——全部逐字留宿主。
- 新增契约 spec `session-ssh-tunnel-runtime-extract.spec.js`（12 条）：① 宿主 require 安装器且调用点"在 class 右括号之后、`exports.session` 之前"（用下标比较而不是只匹配字符串，防"调用点写进注释里也算过"）；② 9 个方法在逻辑单元内各只有一份定义、宿主不再有同名方法；③ B 类仍在宿主、`kill()` 仍调 `closeTunnels()`、`-runtime` 不反依赖宿主（防环）；④–⑫ 行为：`tunnelListenPort` 三种类型、`getTunnelSpec` 的 id/`tunnel-{i}`/结果行三级回退、`tunnelRow` 的 id 桥接与 `stopped` 标记、`syncTunnelResults` 的"运行行在前 + 配置未起来的补 stopped 行 + 无 ws 落实例字段 / 有 ws 按 push 广播"、`tunnelOp` 三个拒绝分支（unknown op / not running / not configured / no listen port）、`startTunnel` 对已 running 不重复 `change(start)`（避免二次绑端口）、`closeTunnels` 单条失败不阻断其余且记 error 日志。
- 单测盲区登记：本 spec **不 require `session-ssh.js` 本体**（它拉 `terminal-base`/`iconv` 一条链，且 `app/common/log` 经 `runtime-constants` 读 `../package.json`，node 下不存在），所以用 `Module._load` 替掉 `../common/log` 后直接 require `-runtime`；真类路径的行为由 `session-ssh-tunnel-op.spec.js` 覆盖。
- 单测（Node 24，480 spec = 全目录去掉 3 个需本地 ssh 服务的 `session-ssh*`）：tests **7253** / pass **7195** / fail **39** / cancelled **18** / exit 1——fail 集合与批次 4 逐条相同（零新增），cancelled 仍是那 3 个金标 spec 的既有 18 条。
- 门禁：`npm run lint` exit 0、`npm run compile` exit 0（`[sync-app] 2 updated`，即新文件已被主进程包收进去）、`decouple-guard --mounts --direction` exit 0（mounts 17/17；`app/server/session-ssh.js → session-ssh/tunnel-runtime.js` 同样不构成挂载点）。

**本轮收口记录（批次 6 + 4 个 L3 fork + 门禁加固，2026-12-02）**

本轮的边界是明确的：**批次 6 落地即收尾**，P3（51 个小改）、P4（白名单 dry-run 报告）、批次 7（`term-search.jsx` / `footer-entry.jsx` / `batch-input.jsx` 等潜伏面前列）留给下一轮。理由是"四个整文件 fork + 六个外提批次"已经把 P2 的高 ROI 面吃完，再往下就是 P3 的廉价小改，性质变了。

一、批次 6：`session/session-control.jsx`

| 文件 | 外提前 | 外提后 | 说明 |
|---|---|---|---|
| `src/client/components/session/session-control.jsx` | 142/29 | **52/30** | 5 个顶栏 renderer（`renderConnInfo` / `renderRecordIcon` / `renderWrapIcon` / `renderBarActions` / `renderBarStatus`）迁出；宿主只留 import、`barCtx` 装配与挂载点 |
| 新增 `src/client/components/session/session-bar-local.jsx` | — | 203 行 | 5 个 `export function renderX (ctx)` + 各自读 `ctx` 的具名解构 |

- **目标 −110 不可达，这是估算口径问题，不是执行不力**：目标按"文件总行数"估（142 行宿主，砍掉 110 行）。但 renderer 拿不到宿主闭包，10 个依赖（`store`/`e`/`isMobile`/`toggleSessionRecord`/`toggleSessionRecordPause`/`wrap`/`setWrap`/`openSearch`/`searchOpen`/`connecting`）必须显式注入，`barCtx` 一项就是 12 行；把"搬走 5 个 renderer"这件事的算术下限算出来是 **≈30 行新增**，实测 52 已贴着可达区间。**结论：以后估外提收益必须先扣掉 ctx 注入的固定成本，别用总行数当预期。**
- **硬约束：它们是"宿主 render 期间被调用的普通函数"，不是独立 React 组件**。`session-bar-local.spec.js` 6 条用"每个 `renderX` 的每一处提及后面必须紧跟 `(`"来判（同时咬住 `<RenderX` 与 `jsx(RenderX` 两种组件化写法）。理由：一旦变成组件，`Component` 基类换成函数组件后读 store 不触发 re-render，症状是速率段切 tab 后消失——就是这个项目已经踩过的坑。
- 断言收紧：本轮的 17 条 `assert.match` 补 `\b`（`dc33f3c67`）里，批次 6 面占 7 条。原因是前缀正则放不过"改名加后缀"：`/onClick: toggleSessionRecord/` 对 `toggleSessionRecordBroken` 仍然命中。**独立复核**：把 `session-bar-local.jsx:116` 的 `onClick: toggleSessionRecord` 改成 `...Broken`，收紧前 fail=0、收紧后红在「onClick 必须走 props 回调」；还原后 6/6 复绿。

二、4 个 L3 整文件 fork（宿主全部归零回基线）

| 宿主 | fork 前 | fork 后 | 基线 sha256（前 16 位） | 本地承载 |
|---|---|---|---|---|
| `client/components/ai/agent.js` | 292/34 | **0/0** | `98ea9d333e10880f`（374 行） | `agent-local.js` 637 行 |
| `client/components/layout/layout.jsx` | 123/43 | **0/0** | `107e322aa284c9d2`（206 行） | `layout-local.jsx` 286 行 |
| `client/components/setting-panel/keywords-form.jsx` | 620/107 | **0/0** | `38255493cdc60977`（141 行） | `keywords-form-local.jsx` 656 行 |
| `client/common/keyword-presets.js` | 612/187 | **0/0** | 上游原文（278 行） | `keyword-presets-local.js` 703 行 |

四个 fork 合计消掉 M 面 **add 1647 / del 371**，且三个"潜伏面最大的文件"（§4.2 排名 1、3、11、12）一次性清零。统一护栏 `src/build/decouple/upstream-baselines.json` + `upstream-baselines.spec.js`（27 条）：9 个宿主逐个锁 sha256，带 `MIN_ENTRIES = 9` 棘轮"只许增"，另设 5 个外提宿主的豁免表（每条断言"必须仍 ≠ 基线"，防豁免变成永久放水），并闭环校验"每个 `src/client/**/*-local.*` 必须出现在清单或豁免表里"。

三、这一轮的三条方法论沉淀（都已写进对应 spec 头注释，不是只写在对话里）

1. **`\b` 方向性**：收紧边界对**正向**断言是"更严"，对 `assert.doesNotMatch` 的**反向**断言恰好是"更宽"（模式匹配更少 → 更不容易红）。所以反向断言不能用 `\b` 收紧，方向相反。
2. **注入必须覆盖同一标识符的所有出现**：只改第一处，测的是"还有没有别的地方"，不是"这条判据咬不咬"。
3. **断言不许被自己的注释满足**：`assert.match(src, /Import_leak_wo_local/)` 这类写法会被 spec 头注释里的同名串满足，必须钉模板字面量 + 变量名。

四、门禁加固（与本轮解耦无直接关系，但都是这一轮踩出来的真故障）

| 故障 | 修法 | 提交 |
|---|---|---|
| `--test-force-exit` 静默丢测试（实测 true=7271 / 带 flag=7264 / 两者=7233） | 显式禁用 + 把四个组合的实测数写进注释 | `13bebf7a5` |
| 3 个 ssh spec 挂死（`ssh-agent -d` 守护进程占住 stdout，`spawnSync` 等 EOF 永不返回；且存在测试间泄漏） | 5 分钟 spawn 兜底（`timedOut && status===0` 判成功）+ pid 台账 + `ssh-agent -k` + SIGTERM 兜底；三个 spec 全绿，`SKIP_SPECS = []` | `72986b1d5` |
| `--update-baseline` 会静默抹掉 `conflict` 段 | 改读-改-写 + `assertConflictKept` 写前写后各一次 | `7667c3d83` |
| `merge-replay` 冲突数 31 → 130 静默膨胀 | `--no-messages` + `LC_ALL=C` + 空白前缀过滤（`Auto-merging`/`自动合并` 也算一行） | `3b44a25a8` |
| agent 测试族自 `8f343e494` 起全死（`constants.js` 顶层 `import *.png` → `ERR_UNKNOWN_FILE_EXTENSION`） | 夹具注入资源桩 + `collectNonJsDeps` 一轮枚举 + `ensureWindowShape` | 夹具改造；29/35 复活，6 条真漂移重新冻结 |

五、收口验证时抓到的一处真破损（不是这一轮引入的，但这一轮才被看见）

`db-isolation-contract.spec.js:190` 的登记数 tripwire 硬编码成了 `22`，而 `mounts.json` 从 P2 批次 2 起就是 **17** 条 —— 也就是说 **P0 门禁实际上一直红着**，而 §1.1 那张表写着"35 pass / 0 fail"。为什么没被发现：`--mounts` 命令本身是绿的（`17 registered / 17 found / 0 missing / 0 stale`，登记表自洽），红的只有 spec 里那个"数字变动必须是显式的"的断言；而批次 2/3/4/5 报的都是"全量 fail 数零新增"，**基线本来就带着这条红，所以 '零新增' 是成立的，'门禁全绿' 是不成立的**——这两句话被混着用了。

- 修法：`22 → 17`，并把 `25 → 22 → 17` 的演进写进注释（哪一次、谁、为什么），保持"显式改数"的原意而不是改成派生值。
- 实证：修前 `fail=22`，修后 `fail=21`，两轮失败集合逐条 diff 只差这一条（leaf + suite rollup 两行）；`node --test db-isolation-contract.spec.js decouple-visual-contract.spec.js` 恢复 **35 pass / 0 fail / cancelled 0**。
- **教训（已记）**：判断"门禁绿不绿"必须看 **`db-isolation-contract` + `decouple-visual-contract` 的 pass/fail**，不能只看 `--mounts` 的 CLI 输出，也不能用"全量 fail 零新增"替代。前者是"数据自洽"，后者是"没有变得更坏"，都不是"契约成立"。

> ⚠ **两个我没有解决、必须记账的遗留**：`includes` 面的 14 处"值/CSS/标签片段"断言没动（`'allowClear'`、`'&.db-kw-cur'`、`'<TermSearch'` 之类，加后缀不构成有意义回归）——这是下一轮统一"断言质量"时唯一的剩余面；`restoreOnline` 没有真实点击路径覆盖，只有 store 实例上的存在性验证。

### 阶段 3：P3 批量廉价（51 个 I/A 型小改）

**目标不是减行数，是减 hunk 数**。规则：每个上游文件 ≤1 个不连续新增块 + 哨兵首行。优先 `main.jsx`（已在 P1）、`term-init.js`、`file-item.jsx`（+92/−0 纯追加也冲突）、`layout-item.jsx`、`on-tab-drop.js`、`preload.js`。

> **2026-12-03 批次 1 落地后的盘点结论**：原 51 个清单经 P1/P2 fork 战役已大量消失；对现存 M 面全量扫描（hunks ≥3）后的分类——
> - **已收敛**：`file-item.jsx` 4→3（`0eb458669`）；`layout-item.jsx` / `on-tab-drop.js` / `preload.js` 已 ≤1 hunk。
> - **B 型地板（不做无效搬迁）**：`term-init.js` 8 hunks（全部是 await 之后的竞态闸，语义位置不可移动）、`webview-handler.js` 5（监听注册/清理/头注入点）、`widget-instance-detail.jsx` 4（UI 语义位）、`session.jsx` / `terminal.jsx` / `term-socket.js`（交织型宿主）。
> - **值改不是追加**：`constants.js` 9 hunks 里多为上游结构上的值改（sidebarWidth/footerHeight/instSftpKeys 插入），纯追加部分与邻近上游常量内聚，不搬。
> - **表单/样式织入**：`setting-terminal.jsx`（8）、`form-renderer.jsx`（12）、`fields.jsx`（6）按显示序织入上游 JSX，合并序即 UI 序，不可集中；`tabs.styl` 23 hunks 含 44 行删除（非纯追加），S 型外置不适用。
> - P3 剩余 = 逐个核地板的工时，而非批量搬迁；后续只在发现"纯追加可集中"的新样本时单点处理。

### 阶段 4：P4 白名单——⚠ 方案已改（用户 2026-11-30 拍板）：dry-run 报告，不做还原

~~建 `src/build/decouple/restore-upstream.sh`~~ → **改为 dry-run 报告脚本** `src/build/decouple/whitelist-conflict-report.js`：

- **原因**：原方案的 `git checkout 6f0ec43c -- <5 文件>` 是数据丢失级操作——5 个白名单文件全部是 M 面（上游被本地修改），合计上千行本地定制（`keyword-presets.js` +612/−187 等），整文件覆盖会全部抹掉。回滚点纪律：还原"某次改动"要回到加改动之前的提交，不是上游基线。
- **新方案**：merge 前跑 dry-run，只输出报告不覆盖工作区——哪些白名单文件会在本次 merge 冲突、冲突 hunk 定位、最小人工处理集合。
- 未实施。

> ⚠ **白名单 ≠ 零风险**（v2.1 订正）：该象限实测冲突率 35.7%。白名单的意思是**主动接受每年约 85 次敲门成本，换不投入改造**，要记账，不能写成"无风险"。

---

## 3. 配套机制（搭好后再动 P1）

### 3.1 冲突重放接入 CI（D7）

```bash
git merge-tree --write-tree --name-only <本地父> <上游父>
```
秒级、无副作用。把它做成 `git merge` 前的预检脚本：输出本次会冲突的文件集，与 `baseline.json` 对比，**冲突数不得较基线上升**。

> **落地记录（2026-12-02，commit `3b44a25a8`）**：①②③ 已全部补齐。
>
> - **脚本**：`src/build/bin/merge-replay.js`（只读，不建 merge commit、不动 ref、不动工作区）。跑 `git merge-tree --write-tree --no-messages --name-only <base> <upstream>`，与基线 `conflict.files` 做差集，分三类打印 `gone` / `persist` / `new`，冲突数 > 基线时 exit 1（`--no-gate` 可关，`--baseline` 可指向临时基线，`--write-baseline` 只写 `conflict` 字段并隐含 `--no-gate`）。
> - **基线**：`baseline.json` 纯追加 `conflict: { count: 31, files: [31 条], base/baseSha, upstream/upstreamSha, replayedAt }`（42 insertions / 0 deletions，M 面与值篡改等既有字段一字未动）。31 条与 §4.1 的表格**逐条一致**，是用脚本独立复算出来的，不是抄的。
> - **退出码**：`0` 正常 / `1` 比基线上升 / `2` **no-signal** / `3` 无法执行。
> - **no-signal 是硬口径**：`upstream == merge-base` 时 `merge-tree` 会老实返回 exit 0 + 零冲突，但那只是因为上游一个字没动。脚本先算 `git rev-list --count base..upstream`，为 0 就打含 `no-signal` 的文案并 **exit 2**，与"退步"的 1 区分开 —— 前者要去换引用，后者要去处理退步。这条是本脚本存在的理由，也写进了运行时文案，防止再被引成"0 冲突 = 解耦成功"。
> - **契约 spec**：`src/test/unit-ci/merge-replay.spec.js`（16 条）锁 count === files.length、31 与 §12 一致、既有字段未动、差集是划分（`gone + persist === 基线数`）、no-signal 不得 exit 0 且文案含 `no-signal`、退步 exit 1、`--write-baseline` 只动 conflict、缺字段 exit 3。
> - **实测**：`--base 126cc1b6 --upstream 6f0ec43c` → 31 个冲突文件、gone=0 / persist=31 / new=0、exit 0（可重复）；默认（`6f0ec43c × upstream/master`）→ no-signal、ahead=0、exit 2。
> - **踩到并修掉的 bug**：`--name-only` 仍会把 `Auto-merging <path>` / `CONFLICT (...)` 打在同一段 stdout 里，中文 locale 下变成 `自动合并 <path>`，按行解析时冲突数从 31 虚增到 130 且**没有任何报错**。双保险：命令带 `--no-messages` + git 子进程强制 `LC_ALL=C`，解析层再按"无空白前缀"过滤一遍，spec 用三种信息行锁死。
>
> **仍未做**：① 未接进 CI 门禁 —— 现在没有可度量的窗口，接进去只会每天报 no-signal；等上游有新提交再谈接线。② `conflict` 目前由 `merge-replay.js --write-baseline` 维护，而 `decouple-guard.js --update-baseline` 会整份重写基线文件（**会丢掉 conflict 字段**）—— 两者谁负责写基线这条边界还没收口，下次执行 `--update-baseline` 前必须先决定：要么让 guard 原样保留 `conflict`，要么把 conflict 挪到独立文件。
> 另注：上游当前没有新提交（`HEAD..upstream/master` = 0），所以"下一次合并会不会冲突"**现在无法度量**；能做的只有"那 31 个历史冲突文件的本地改动面是否缩小"，已记在 §4.1。

### 3.2 值篡改四级门禁（§8.3）

`decouple-guard.js` 已做 57 条粗扫。补 `impactedUpstreamFiles`（波及面）后，按四级定级：
- `Value_tamper_error`（门禁，必须 0）
- `Value_tamper_registered` / `Value_tamper_warn`（明细）

### 3.3 构建物隔离

`package.json` / `package-lock.json` 从 EARC、四象限**全部剔除**，单列 `[构建物]` 段。依赖单独 commit + lock 重生成。

---

## 4. 验收总判据（全做完后）

| 指标 | 目标 | 实测（2026-12-02，HEAD `ffd925c72`） |
|---|---|---|
| M 面文件数 | 262 → <175（P1 −9 + P2 若干 + P3 不减文件数） | 进行中：P1 归零 2（highlight/attach-addon）、P2 批次 1 归零 3（vnc/rdp/spice） |
| M 面变更行 | 产品口径 → 结构性下降 | **P1 9 文件 3189/634 → 743/217；加 P2 批次 1–5，17 文件 5255/1176 → 1047/307（−80%）**；批次 3 关联对单独看 637 → 268（−58%）、批次 4 单独看 93 → 41（−56%）、批次 5 单独看 186 → 54（−71%） |
| 每次合并冲突数 | 不上升（以 `git merge-tree` 重放为准） | **2026-12-02 首次系统重放**（§4.1）：① `merge-tree --name-only HEAD upstream/master` = **0 冲突**——但这是"上游没动"的假象（`upstream/master` 仍是 merge-base `6f0ec43c`，`HEAD..upstream/master` = **0 个提交**，即快进），**不能用它证明解耦有效**；② 上一次真合并 `8f343e494` 的前置重放可复现：`merge-tree --name-only 126cc1b6 6f0ec43c` → **31 个冲突文件 / exit 1**；③ 这 31 个文件的 M 面变更行 **7786 → 3612（−53.6%）**，其中 2 个整文件 fork 归零（未来上游改它们不再冲突）；④ 归因：decouple 提交改过的 6 个文件贡献 **−2487 行（占减少量的 59.6%）**，其余 −1687 来自合并提交与本地特性重放，**不是解耦成果，记账时已单列** |
| `Value_tamper_error` | = 0（P0 已达成，保持） | = 0，保持 |
| `AddAdd_count` | = 0（保持） | = 0，保持 |
| 数据库模块对上依赖 | 仅 6 个白名单文件（保持） | 保持 |
| `self-test/**` 度量 | 不入仓库、不入度量（AGENTS.md §1/§3） | 保持 |

> **未验证项（如实登记）**：P1/P2 全部落地经契约 spec + guard + compile 验证，但**无真实 Electron 实机回归**（SSH/SFTP/DB/MCP 通道、终端渲染交互）；P1-2 改了 terminal.jsx 生命周期接线，实机异常时优先查该处。

### 4.1 冲突重放明细（2026-12-02 首次系统重放）

**重放口径**：`git merge-tree --write-tree --name-only A B`（只算对象，不动工作区、不建 merge commit、不动任何 ref）。

| # | 重放 | 命令 | 结果 |
|---|---|---|---|
| ① | 当前 HEAD × 上游 | `HEAD upstream/master` | **0 冲突 / exit 0**，输出只有 tree OID `99270b513`。原因：`upstream/master` == merge-base `6f0ec43c`，`git rev-list --count HEAD..upstream/master` = **0** → 快进。**结论：这次 0 是"上游没动"，不能当作解耦成果引用** |
| ② | merge-base × 上游 | `6f0ec43c upstream/master` | 同上（同一对提交，互为镜像）|
| ③ | 上一次真合并的前置重放 | `126cc1b6 6f0ec43c` | **31 个冲突文件 / exit 1**，与设计文档 §12 记录的 31 完全一致（复现成功）|

**31 个冲突文件的现状与归因**（M 面 numstat 相对 merge-base `6f0ec43c`；「本次合并时」= 提交 `126cc1b6` 的重放窗口，「当前」= HEAD `ffd925c72`）：

| 冲突文件（相对 `src/`） | 本次合并时 | 当前 | 归因（decouple commit） |
|---|---|---|---|
| `app/common/bookmark-zod-schemas.js` | 1/3 | 1/0 | —（合并/特性重放） |
| `app/lib/create-app.js` | 13/12 | 9/0 | — |
| `app/server/session-server.js` | 164/32 | 54/18 | `74962d6b1`（P1-6） |
| `app/widgets/widget-mcp-server.js` | 32/15 | 32/12 | — |
| `client/common/bookmark-schemas.js` | 26/5 | 26/2 | — |
| `client/components/ai/agent-tools.js` | 387/77 | 387/11 | — |
| `client/components/ai/ai-attachments.js` | 56/32 | 64/3 | — |
| `client/components/ai/ai-chat-history-item.jsx` | 40/32 | 28/4 | — |
| `client/components/ai/ai-chat-request.js` | 51/63 | 41/7 | — |
| `client/components/ai/ai-chat.jsx` | 498/85 | 455/58 | `b0707355f`（P1-9） |
| `client/components/ai/ai-context.js` | 196/34 | 217/21 | —（**反而 +8**）|
| `client/components/bookmark-form/config/ssh.js` | 2/3 | 1/0 | — |
| `client/components/session/session-control.jsx` | 156/90 | **52/30** | `674add6e0`（批次 6：5 个 renderer 外提到 `session-bar-local.jsx`） |
| `client/components/session/session.jsx` | 95/120 | 87/95 | `1d4814c22`（P2-1）+ `ef5d36106`（P1-8） |
| `client/components/setting-panel/keywords-form.jsx` | 620/107 | 620/107 | —（**最大单点冲突面，一行未减**）|
| `client/components/setting-panel/setting-common.jsx` | 55/8 | 4/2 | — |
| `client/components/setting-panel/setting-terminal.jsx` | 150/10 | 116/2 | — |
| `client/components/sftp/address-bar.jsx` | 57/56 | 1/1 | — |
| `client/components/sftp/file-item.jsx` | 249/50 | 92/0 | — |
| `client/components/sftp/list-table-ui.jsx` | 60/39 | 25/11 | — |
| `client/components/sftp/sftp-entry.jsx` | 632/248 | 24/31 | — |
| `client/components/sftp/sftp.styl` | 129/19 | 104/9 | — |
| `client/components/terminal-info/terminal-info.jsx` | 51/15 | 50/11 | — |
| `client/components/terminal/attach-addon-custom.js` | 704/326 | **0/0** | `633b7050e`（P1-5，**整文件 fork 归零**）|
| `client/components/terminal/highlight-addon.js` | 1012/94 | **0/0** | `1267e690c`（P1-4，**整文件 fork 归零**）|
| `client/components/terminal/mixins/term-init.js` | 23/5 | 20/1 | — |
| `client/components/terminal/mixins/term-socket.js` | 61/73 | 69/57 | — |
| `client/components/terminal/shell.js` | 17/17 | 16/4 | — |
| `client/components/terminal/startup-queue.js` | 70/42 | 73/42 | —（**反而 +3**）|
| `client/components/terminal/terminal.jsx` | 160/27 | 37/26 | `a95b56523`（P1-2） |
| `test/unit-ci/ai-context.spec.js` | 251/29 | 253/0 | — |

**读数（必须分开记账的四个结论）**：

1. **解耦真实贡献 = −2487 行**：31 个文件里只有 6 个被 decouple 提交改过（`session-server` −124、`terminal.jsx` −124、`ai-chat.jsx` −70、`session.jsx` −33、`highlight-addon` −1106、`attach-addon-custom` −1030）。
2. **另 −1687 行不是解耦成果**：来自合并提交 `8f343e494` 的冲突消解与本地特性重放（`sftp-entry` 880→55、`file-item` 299→92、`address-bar` 113→2 等）。记账时不能算进 P1/P2 的收益，否则下次会得出"花了三批只换来一点点"的错误结论。
3. **未来"不再冲突"的只有 2 个文件**：`highlight-addon.js` / `attach-addon-custom.js` 现在是 0/0（sha256 逐字节 = 基线），上游改它们时本地侧没有改动可撞。其余 29 个只要上游改到同一区间**照样冲突**——31 → 29 是真实进展，但幅度远小于变更行的 −53.6%。
4. **冲突面的重心没动**：`keywords-form.jsx` 仍是 620/107（727 行，一行未减），`agent-tools.js` 387/11、`ai-context.js` 217/21（还涨了 8 行）。这三个是 P3/专项批次的目标，不是 P1/P2 的目标——路线图里要写清"P2 收口 ≠ 冲突面收口"。

> **重放本身的局限（如实登记）**：`merge-tree` 只能重放"历史上真实发生过的那次合并"。上游当前没有新提交，因此**无法提前度量"下一次上游更新会撞几个文件"**；本节的数字是"那 31 个文件如今的本地改动面"，是冲突的**上界近似**，不等于未来的冲突数。

### 4.2 潜伏冲突面（不在 31 里的本地改动面）

**口径（必须记住的一句话）**：31 是「**两边都碰过**」的交集 —— 只有上游和本地在同一窗口里都改了某个文件，`merge-tree` 才会把它算成冲突。**本地改了、上游还没动的文件不在计数里**，但它们同样是"下一次上游更新就撞"的候选。把 31 当风险指标用，会系统性地低估风险。

按 `git diff --numstat 6f0ec43c HEAD` 扫「上游存在（`git cat-file -e 6f0ec43c:<path>`）× 本地改过 × 不在 31 里」，共 **259 个**（与 31 个不重叠；两者相加≈`mCount` 的近全量）。按改动行取前 12：

| 文件 | 本地改动（+/−） | 相关批次 |
|---|---|---|
| `client/common/keyword-presets.js` | **612/187** | **无批次** —— 潜伏面最大的一处 |
| `test/unit-ci/attach-addon-custom.spec.js` | 685/105 | 配套 P1-5（整文件 fork 的守卫） |
| `test/unit-ci/keyword-presets.spec.js` | 511/44 | 配套关键字面 |
| `client/components/layout/layout-alg.js` | 266/235 | layout 专项 |
| `test/unit-ci/highlight-addon.spec.js` | 439/5 | 配套 P1-4 |
| `client/components/terminal/term-search.jsx` | **0/0**（批次 7 已 fork，`b0cde4d18`） | 宿主回归基线，实现迁 `term-search-local.jsx` |
| `client/components/ai/agent.js` | **292/34** → **0/0**（专项已落地 `41e5d7cdd`） | 宿主回归基线，实现迁 `agent-local.js` |
| `client/components/footer/footer-entry.jsx` | **0/0**（批次 7 已 fork，`b0cde4d18`） | 宿主回归基线，实现迁 `footer-entry-local.jsx` |
| `client/components/tree-list/tree-list.jsx` + `.styl` | 230/8 + 195/18 | 无批次（评估结论：接受不动） |
| `client/store/tab.js` | 131/54 | P2 批次 3（已落地） |
| `client/components/layout/layout.jsx` | **0/0**（专项已落地 `c219d10b2`） | 宿主回归基线，实现迁 `layout-local.jsx` |
| `client/components/footer/batch-input.jsx` | **0/0**（批次 7 已 fork，`b0cde4d18`） | 宿主回归基线，实现迁 `batch-input-local.jsx` |

**三条读数**：

1. **两个专项批次的目标（`agent.js` 292/34、`layout.jsx` 123/43）都在潜伏面里，不在 31 里** —— 也就是说按"冲突计数"看它们像没做事，但上游一旦碰这两个文件就是硬冲突。这正好解释为什么它们值得单独立批。
2. **`keyword-presets.js` 612/187 是潜伏面最大的一处，且不属于任何批次**：上游存在同名文件（703 行）、本地已大幅改写，只因为上游那次没碰它才没进 31。上游改它的那天，它就会变成下一个 `keywords-form.jsx`（620/107、最大冲突面）。
3. **测试文件的潜伏面比想象中大**：`attach-addon-custom.spec.js` 685/105、`keyword-presets.spec.js` 511/44、`highlight-addon.spec.js` 439/5 —— 这些是给整文件 fork 立的守卫，本地几乎重写。上游改对应 spec 时同样会硬冲突，**但没人会去数测试文件的冲突**。

> 使用提醒：本节数字只是"本地改动面"，**不等于冲突数**（上游不改就不冲突）。它的用途是排优先级，不是当门禁。要进门禁得等上游有新提交、跑 `merge-replay.js` 拿到真实 `measured`（见 §3.1）。

> **收口后复核（2026-12-02）**：上面这张表是 fork 前的快照，前排里的四个文件已经全部归零 —— `keyword-presets.js` 612/187 → **0/0**（`a40f911aa`）、`agent.js` 292/34 → **0/0**（`41e5d7cdd`）、`layout.jsx` 123/43 → **0/0**（`c219d10b2`）、`keywords-form.jsx` 620/107 → **0/0**（`f91078e7a`）。也就是说"潜伏面排名前 12 里的 4 个"和"最大的一处"都在这一轮清掉了，`mCount` 仍为 287 而 `M_deleted_pct` 只动了 0.1（删除行 +371 相对全量 M 面太小），**行数指标看不见这种收益，得看这张表的排序变化**。

---

## 5. 一次 merge 的标准流程（把解耦收进日常）

```bash
# 1) 拉上游
git fetch upstream

# 2) 预检：冲突重放 + 解耦门禁
git merge-tree --write-tree --name-only HEAD upstream/master > /tmp/conflicts.txt
node src/build/bin/decouple-guard.js --mounts      # 期望全绿
node src/build/bin/decouple-guard.js --json        # Value_tamper_error = 0

# 3) 冲突重放集若 > 基线 → 逐文件按 P1/P2/P3 处置
# 4) merge
git merge upstream/master

# 5) 收口：跑全量单测 + 实机探针 + run-bdebfast.sh 打测试包（AGENTS.md §7）
# 6) 冲突合并 → 按 AGENTS.md §8 列「冲突点/影响/方案/效果」
```