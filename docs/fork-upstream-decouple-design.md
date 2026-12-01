# electerm 本地 fork × 上游解耦设计（v2）

> 文档定位：本仓库长期 fork 上游 `electerm/electerm` 的**结构性治理方案**。
> 目标不是"减少某次冲突"，而是**让本地新增能力在结构上不再与上游改动争夺同一批代码行**。
> 状态：设计定稿 v2（未实施）。实施按第 6 章优先级分批进行，每批独立可回滚。

| 项 | 值（v2 实测） |
|---|---|
| 观测基线 | HEAD `8f343e49`（merge commit，父 `126cc1b6` + `6f0ec43c`）；`upstream/master` = `6f0ec43c`；**merge-base(HEAD, upstream/master) = `6f0ec43c`** |
| 分析口径 | `git diff 6f0ec43c HEAD`（上游已全部合入，base 必须用 merge 目标而非旧 merge-base） |
| 合并现场 | `MERGE_HEAD` **已消失**；`ORIG_HEAD` = `126cc1b6`；本次合并已 commit |
| 冲突事实源 | `git merge-tree --write-tree --name-only 126cc1b6 6f0ec43c` → **31 个冲突文件**，全部落在 291 M 面内 |

---

## 修订记录

### v1 错在哪（逐条，附实测反证）

| # | v1 的说法 | 事实 | 性质 |
|---|---|---|---|
| 1 | "MERGE_HEAD 仍在、31 个 UU 未解决、未 commit" | 合并早已 commit 成 `8f343e49`，`MERGE_HEAD` 不存在 | **现场描述作废**。31 这个数字本身是对的（用 merge-tree 重放得到 31），但"未收口"的判断错 |
| 2 | 基线 `126cc1b6` / `d08c11624` | 正确 base 是 `6f0ec43c`；用 `d08c11624` 会把上游新增误算成本地新增（`d08c11624..HEAD` 返回 2073 个文件，比正确口径多 91） | **口径作废** |
| 3 | 核心指标 `Hot_count = M ∩ 上游本次改动 = 68` | 合并后 merge-base 前移，"上游本次改动"集合恒为空 → 护栏实测 `Hot_count 0 / Target_count 0`。指标**自动归零并写进基线**，门禁永久通过 | **指标作废**（且是静默失效，比错更危险） |
| 4 | 靶心 = `Hot ∩ 本地改动 ≥100 行` = 24 个，作为**行动清单** | 用 merge-tree 复核：24 个靶心只覆盖 **15/31 个真实冲突（召回 48.4%）**；漏掉的 16 个全部 <100 行，最小的只改 **1 行**（`bookmark-zod-schemas.js` +1/−0、`bookmark-form/config/ssh.js` +1/−0） | **可行性判据失效**：本地改动 1 行照样冲突，"改动行数"不是冲突的必要条件 |
| 5 | 风险模型 = 单看"本地改动行数" | 单一"本次窗口改动量"与"冲突与否"的 AUC 仅 0.71，且方向不稳；v1 用它排序把 `highlight-addon`（churn 8）排第 1、把 16 个真实冲突排除在清单外 | **风险模型作废** |
| 6 | §4.0 重叠判定"`session-control.jsx` 交集 0" | 实测 import 交集 **13/13**，本地独有 5、上游独有 0 | **数据订正**（结论"伪重叠"不变） |
| 7 | 未区分"改上游已有值"与"新增" | 实测 **5 处值篡改**，其中 `treeEditorRowHeight 32→34` 已让一个**上游原样文件** `tree-list-editor-overlay.jsx` 静默改用 34 | **维度缺失** |

### v2 改了什么

1. **口径重定义**：base 固定为 merge 目标 `6f0ec43c`；新增"合并后必须显式指定 base"的纪律（§10）。
2. **`Hot_count` / `Target_count` 作废**，替换为 **EARC**（期望年重贴成本）+ **DecoupleROI**（§4）。
3. **新增 churn 维度**（上游 12 个月触碰次数）并**明确其边界**：churn 只能估计"被敲门的频率"，**不能**预测"这一次撞不撞"——后者的可达 AUC 上限实测 0.79，v2 不再假装能预测（§4.3）。
4. **新增"改动性质"三分类**：装配型 / 逻辑重写型 / **值篡改型**（§3.5）。
5. **新增值篡改专项**（§7）：探测方法、已实测命中、波及面查询、4 条硬规则。
6. **优先级重排**：从"24 个靶心清单"改为 **ROI 分档 P0–P4 + 白名单**（§6）。
7. **新增护栏指标修订要求**（§8）：给出 `EARC`、`Value_tamper`、`Hot_unavailable` 的精确定义，供改脚本。

### 仍然有效、原样沿用

四型分类学（§3.1）、三个正交切面（§3.2）、C 型契约（§3.3）、三种最贵冲突形态（§3.4）、L0–L4 手段（§4.7）、构建期机制（§4.8）、数据库模块范本（§5）、每阶段纪律（§6.6）、分析口径铁律（§10）。

---

## 修订记录 v2.1（值篡改定级 + 四象限合并）

主理人补充了两批数据后，本次增补：

| 变更 | 内容 |
|---|---|
| **新增 §4.10** | 采纳"churn × 本地改动量"四象限作为**定位地图**，并给出实测冲突率。修正三处：`ipc.js` 按其自身阈值应落 ② 却被写进 ①；② 的定性应是"贵而**稀**"（实测 2/11 = 18.2%，是四格中第二低）；③ 不是"零风险"（实测 5/14 = 35.7%，与 ① 同级） |
| **§7.3 重写** | 值篡改从"6 真 1 伪"改为**按危害分三级**：`error` 3 条 / `warn` 2 条 / `registered` 1 条 / 排除 1 条。判级依据新增两列：**波及的未改动上游文件数**、**是否已有双侧 SSOT 测试** |
| **新增 §7.6** | 4 个尺寸/token 的具体改法，逐个判定"CSS 变量 / 本地派生 / 保留改值+补测"。结论：只有 `borderRadius` 该改成派生，其余三条**保留改值反而正确**（理由见该节），但必须补 spec |
| **§4.5 增补** | 指出 `a+r` 作为"成本轴"会恰好误判 `ipc.js`（全 M 面 `del/a` 最低 0.01） |
| **数据订正** | 主理人表中 `keyword-presets.js` 的 churn 写作 6、`keywords-form.jsx` 写作 6——实测是 **2 和 6，两条被互换**；`useMonitorDetails` 定性为"hook 实现被换"——实测是**追加可选第 4 参数**，向后兼容，不是篡改 |

---

## 1. 结论摘要

**一句话**：291 个原地改写上游的文件里，真正值得投入的不超过 **12 个**；判断标准不是"改了多少行"，而是 **`上游每年敲几次门 × 本地占了多大面积`（EARC）能不能被一次性消掉（ROI）**。

六条核心判断：

1. **新增不冲突，改写才冲突。** 1687 个新增文件零冲突；31 个真实冲突 100% 落在 291 个 M 面内。数据库模块 74 文件约 5 万行，零冲突。
2. **"改得多"与"会冲突"无关。** 本地只改 1 行的 `bookmark-zod-schemas.js`、`bookmark-form/config/ssh.js` 都冲突了；本地改了 1104 行的 `keywords-form.jsx` 也冲突了；而 `ipc.js`（+338）、`constants.js`（+100）、`main.jsx`（+134）这次**都没冲突**。冲突由"上游改动的行是否落进本地改过的区间"决定，与本地改动量只有弱相关。
3. **`churn` 是必要的，但不是排序器。** 在 68 个"上游确实碰过"的候选文件内，用 churn 排序的 AUC 只有 **0.53**（≈随机）；用本地改动量 0.60；用 hunk 数 0.63。**没有任何静态特征能可靠预测下一次谁冲突**（oracle 上限 0.93，可达上限 0.79，基础率仅 10.7%）。所以 v2 放弃"预测冲突"，改度量"可消除的年工作量"。
4. **最高危的类别不是冲突，是"值篡改"。** 本地把上游已有导出的**值**改掉（`sidebarWidth 43→50`、`footerHeight 36→30`、`treeRowHeight 26→30`、`treeEditorRowHeight 32→34`、`keywordPresets` 整体换实现、`uiThemeConfig.token.borderRadius 3→8`）——不报冲突、只报 bug。**已有一个上游原样文件在静默漂移**（`tree-list-editor-overlay.jsx` 行高 32→34）。按危害分四级后：`error` 2 条、`warn` 3 条、`registered` 1 条（`footerHeight` 是全仓唯一做对的样板）、排除 1 条。
5. **优先级 = 象限定位 + ROI 定序。** 象限①`高 churn × 小改动` 只占 9.3% 的文件却装下 32% 的真实冲突（冲突率 37.0%，是"低 churn × 小改动"象限的 6.3 倍），是行动区；但格子内有 27 个文件，必须再用 `EARC / effort` 排序才能开工。**不用任何单一乘法分数。**
6. **治理顺序：值篡改定级归零 → 高 ROI 解耦（9 个文件，M 面 −3821）→ 重叠判定减法 → 白名单停止投入。** 跳过第 1 步去做重构，等于在流沙上盖楼。

---

## 2. 度量基线（v2 实测）

### 2.1 分叉规模

| 指标 | 数值 | 命令 |
|---|---|---|
| 本地新增（A） | **1687** | `git diff --name-status 6f0ec43c HEAD` |
| 本地修改上游（M 面） | **291** | 同上 |
| 删除 / 重命名 | 2 / 2（`R055` `R057`） | 同上 |
| M 面变更行 | **+17810 / −3992**（del 18.3%） | `git diff --numstat 6f0ec43c HEAD` |
| M 面不连续改动块 | **2071 hunks**（中位 3/文件） | `git diff -U0 ... \| grep -c '^@@'` |
| 上游近 12 月提交 / 触及路径 | 1426 / 1448 | `git log --since='12 months ago' 6f0ec43c` |
| 本次合并真实冲突 | **31 文件**（100% 在 M 面内） | `git merge-tree --write-tree --name-only 126cc1b6 6f0ec43c` |

### 2.2 I/A/M/R 分类（base 改为 6f0ec43c 后重算）

| 型 | 规则 | v2 实测 | v1 记录 | 差异 |
|---|---|---|---|---|
| **I 纯追加** | `r == 0` | **50** | 50 | 一致 |
| **A 追加为主** | `del% < 5%` | **134** | 132 | +2（2 个文件因 base 行数变化跨档） |
| **M 交织改写** | `5% ≤ del% < 30%` | **89** | 91 | −2 |
| **R 原位替代** | `del% ≥ 30%` | **18** | 18 | 一致 |

> **订正**：v1 的 I/A/M/R 分布**不能直接沿用**，差 2 个文件。以后每次换 base 都要重跑 `--classify`。

### 2.3 噪声隔离：`self-test/` 必须先从度量里剔出去（v2 新增）

`git diff --numstat 6f0ec43c HEAD` 按目录拆分：

| 目录 | 文件 | 变更行 | 占行数 | 是否计入治理度量 |
|---|---|---|---|---|
| `self-test/` | 912 | **816741** | **78.0%** | ❌ 排除（产物，非产品代码） |
| `src/test/` | 344 | 78442 | 7.5% | ⚠️ 单独计（T 型） |
| `src/client/` | 460 | 77475 | 7.4% | ✅ |
| `doc"` / `doc/` / `docs/` | 109 | 46080 | 4.4% | ❌ 排除 |
| `src/app/` | 110 | 25438 | 2.4% | ✅ |
| `src/build/` | 17 | 1560 | 0.1% | ⚠️ 单独计 |
| 合计 | 1982 | **1046755** | 100% | 与 `--shortstat` 一致（+1042600/−4155） |

**产品代码（client+app+build）= 587 文件 / 104473 行（9.98%）**。
v1 曾写过"936 个 `self-test/` 产物"，实测是 **912 个 / 81.7 万行**——它是行数噪声的绝对主体，任何"治理进度百分比"只要分母含它就没有意义。
（注：主理人给的口径是"产品代码 793 文件 / 156770 行"，与上表不一致，差异应来自是否把 `doc*` 与 `src/test` 计入。本表口径为 `src/client|src/app|src/build`，可复现。）

### 2.4 M 面改动量分档（沿用 v1 结论，数字按新 base 微调）

| 本地改动行（a+r） | 文件数 | 本次冲突数 | 冲突率 | 性质 |
|---|---|---|---|---|
| `r == 0`（纯追加） | 50 | **5** | 10.0% | 挂载/注册钩子 |
| ≤20 | 110 | 3 | 2.7% | 小改，**但照样冲突**（含 2 个 +1/−0） |
| 21–100 | 81 | **9** | 11.1% | 局部增强 |
| 101–300 | 33 | **9** | 27.3% | 函数级重写 |
| >300 | 17 | 5 | 29.4% | 整模块接管（含 lock/测试） |
| 合计 | 291 | 31 | 10.7% | — |

> **关键读数**：`size < 100` 的档里有 **237 个文件 / 16 个冲突（占 31 个冲突的 51.6%）**。v1 用 `≥100 行` 当靶心门槛，正好把一半的真实冲突过滤在清单之外。冲突率随改动量上升（2.7% → 29.4%），说明"改得多更容易撞"确实成立——但**基础率太低（10.7%），单靠它无法做筛查**，详见 §4.3。

---

## 3. 冲突根因分类学

### 3.1 四型主分类（沿用 v1，规则不变）

设 `a`=新增行、`r`=删除行、`b`=该文件在 base 的行数、`del% = r/b`：

| 型 | 规则 | 数量 | 冲突机理 | 单次代价 | 可解耦性 |
|---|---|---|---|---|---|
| **I 纯追加** | `r == 0` | 50 | 只插新行 | 低（1–2 行） | 高：可降为注册表/末尾挂载 |
| **A 追加为主** | `del% < 5%` | 134 | 大块新逻辑插进上游文件 | 中低 | 高：抽 wrapper / 注册表 |
| **M 交织改写** | `5% ≤ del% < 30%` | 89 | 在上游函数体内改语义 | 高（20–50 行/块） | 中：guard 可抽 hook |
| **R 原位替代** | `del% ≥ 30%` | 18 | 上游实现被整段换掉 | 最高 | 低：只有"双份+换消费方"或"回推上游" |

**v2 补充一条铁律**：四型只描述"**解一次冲突有多贵**"，**不描述"会不会撞"**。会不会撞由 §4 的 churn 决定。v1 把两者混为一谈是错误 5 的根源。

### 3.2 三个正交切面（沿用）

| 切面 | 现状（v2 实测） | 策略 |
|---|---|---|
| **S 样式覆盖** `*.styl` | 57 个 M / +1629 行级 | 独立 `*-local.styl` + `css/includes/index.styl` 一处 `@import` |
| **T 测试改写** `src/test/**` | `src/test` 344 文件 / 78442 行 | 上游 spec 不改，差异另立 `*-local.spec.js` |
| **G 全局契约** `common/*` | client 16 + app 6 | 见 3.3 |

### 3.3 C 型（契约文件）：优先级高于 R 型（沿用，数字订正）

R 型影响一个文件；C 型影响全仓——改一处，几十个本地模块**静默行为漂移**。

**判定（满足任一）**：① 被 ≥10 个本地新增文件 import；② 是 schema/默认值/i18n/枚举的单一真源；③ 与上游同名文件同时落在 M 面。

`src/build/decouple/contract-files.json` 现有 7 个，v2 实测：

| 文件 | 本地改动 | churn | hunks | 本次冲突 | 删除行 | 危险信号 |
|---|---|---|---|---|---|---|
| `client/common/constants.js` | +93/−7 | **54** | 14 | 否 | 7 | **值篡改 ×2**（`sidebarWidth`/`footerHeight`） |
| `client/common/bookmark-schemas.js` | +26/−2 | 15 | 4 | **是** | 2 | 与 `bookmark-zod-schemas.js` 重复定义 |
| `app/common/bookmark-zod-schemas.js` | +1/−0 | 17 | 1 | **是** | 0 | **只加 1 行也冲突** |
| `client/common/default-setting.js` | +17/−8 | 35 | 5 | 否 | 8 | 本地 6 个新 key |
| `app/common/default-setting.js` | +18/−1 | 34 | 6 | 否 | 1 | 与 client 侧重叠 4 个 key |
| `client/common/keyword-presets.js` | +612/−187 | 2 | 30 | 否 | **187** | **假 R 型**：上游几乎不动（churn 2），却是最大删除源 |
| `client/common/clipboard.js` | +13/−2 | 1 | 4 | 否 | 2 | 只读依赖安全 |

删除行合计 **207**（v1 记载 207，一致）。

**C 型四步处置（沿用）**：契约外置（`*-extra.js`，先例 `app/common/locales-extra.js` 3127 行）→ 派生而非手抄 → **只加不改** → CI 硬规则。

> **v2 补充**：`keyword-presets.js` 的 churn 只有 2，说明它虽然删除 187 行、外形像 R 型最高危，但上游一年只碰 2 次。**它应该降级**，从 v1 的"双重高危"降为白名单候选（只保 T 型测试）。这条是 churn 维度带来的第一个实质排序变化。

### 3.4 三种最贵的冲突形态（沿用）

| 形态 | 样本 | 为什么贵 |
|---|---|---|
| **函数级替换** | `ai-chat.jsx` 的附件链路 | 上游改同函数即整块对撞 |
| **同语句两边改** | `term-socket.js` 本地换 `isCurrent()`，上游改 `onClose` 原式 | 语义等价但字面不同，git 无法自动合并 |
| **上游代码被删** | `batch-input.jsx`（del 93.5%）、`term-search.jsx`（del 81.1%）、`layout-alg.js`（del 90.4%） | **唯一会随上游演化持续恶化**的形态 |

### 3.5 改动性质三分类（v2 新增，决定"能不能解耦"）

同一份 diff，"性质"不同，解耦路径完全不同。抽样实测：

| 性质 | 判定特征 | 样本（实测） | churn | 本地改动 | 解耦路径 | 本次冲突 |
|---|---|---|---|---|---|---|
| **装配型** | diff 全是 `import` + 挂载调用 + 少量删行，无函数体内语义改写 | `main/main.jsx` | **64** | +119/−15，28 hunks | L2 注册表 → 单点 | 否 |
| 装配型 | 同上 | `terminal/terminal.jsx` | **103** | +160/−26，16 hunks | L2 单点哨兵 | **是** |
| 装配型 | 同上 | `app/lib/ipc.js` | 43 | +338/−2，10 hunks（增量集中在 `initIpc()` 返回对象） | L2 spread → **1 行** | 否 |
| 装配型 | 同上 | `ai/agent-tools.js` | 10 | +387/−11，11 hunks | L2 工具表外置 | **是** |
| **值篡改型** | 改了上游**已有导出/配置的值** | `common/constants.js` | 54 | +93/−7 | **禁止**，见 §7 | 否（不报冲突，报 bug） |
| 值篡改型 | 同上 | `tree-list/tree-list-layout.js` | 2 | +4/−2 | **禁止** | 否（已致 1 个上游文件漂移） |
| **逻辑重写型** | 大块替换，`del%` 高，消费者多在本地 | `terminal/highlight-addon.js` | **8** | +1046/−94，33 hunks | L3 fork out（消费者是本地） | **是** |
| 逻辑重写型 | 同上 | `setting-panel/keywords-form.jsx` | **6** | +620/−107，26 hunks | 消费者是上游 → 放弃投入 | **是** |
| 逻辑重写型 | 同上 | `vnc/vnc-session.jsx` | 20 | +582/−248，82 hunks | L3 fork out | 否 |
| **交织型** | 在上游函数体内改语义 | `session/session.jsx` | 26 | +97/−93，41 hunks | 采用上游结构 + 差异外移 | **是** |
| 交织型 | 同上 | `ai/ai-chat.jsx` | 27 | +496/−58，41 hunks | 支路 1 减法 | **是** |

**读法**：装配型最值得做（高 churn × 低改造工时）；逻辑重写型只有"churn 高 + 消费者在本地"才值得做；**churn 低的逻辑重写型一律白名单**。

---

## 4. 风险模型 v2

### 4.1 为什么 v1 的指标必须扔掉

`Hot_count = |M ∩ 上游本次改动|` 的分母是"上游本次改了什么"。合并 commit 之后 merge-base 前移到 `6f0ec43c`，于是：

```
git diff 6f0ec43c upstream/master  →  0 个文件
Hot_count  = 0        （护栏实测）
Target_count = 0      （并已被写进 baseline.json）
```

指标**不是在报错，是在报 0 并通过门禁**。这比算错更危险。v2 的替代方案必须满足：**不依赖"本次窗口"、不会在合并后自动归零**。

### 4.2 主指标：EARC（Expected Annual Re-pin Cost，期望年重贴成本）

```
EARC(f) = churn12m(f) × coverage(f) × C_unit(f)

churn12m(f)  = 12 个月内上游触碰 f 的提交数（端点用 merge 目标 ref，禁用含未来提交的 ref）
coverage(f)  = min(1, (a + r) / L_base)          # 本地在文件里占的面积
C_unit(f)    = 1.0  装配型    # 单次只需重放上游 delta
               2.0  交织型    # 单次必须逐行读双方意图
               1.5  逻辑重写型 # 单次便宜但需全量核对不丢本地增强
```

**语义**：每年因为 f 这个文件，工程师必须重做几次"把上游改动重新贴回本地代码"的动作。单位是"次/年"。

**为什么这三个乘子**：
- `churn` 决定**被敲门频率**。上游一年碰 103 次的文件（`terminal.jsx`）与碰 2 次的文件（`keyword-presets.js`），维护成本差两个数量级。这是 v1 完全缺失的维度。
- `coverage` 决定**每次敲门时会被撞到的概率**。`highlight-addon` 改动 1104 行 / base 187 行 = 610%（封顶为 1），上游改任何地方都撞；`constants.js` 100 行 / 454 行 = 22%，则只在特定区段撞。
- `C_unit` 决定**撞了以后多贵**。装配型撞了只需重放；交织型撞了要还原双方意图。

**EARC 与"这次冲没冲"无关**——这正是它的优点：单次窗口只有 31 个正例，信噪比过低（见 4.3），任何"预测准确率"指标都会噪声主导；而"每年期望重贴次数"是长周期可估的量。

### 4.3 诚实的验证：v2 的模型**不能预测下一次冲突**（这是结论，不是缺陷）

用 `git merge-tree` 复现上次合并得到 31 个真实冲突文件（正例）/ 260 个未冲突 M 文件（负例）。
**验证时 churn 必须用合并前的上游端点 `d08c11624`**（用 `6f0ec43c` 会把本次窗口内的提交算进去，构成未来信息泄漏；运营时才用 `6f0ec43c` 口径）。

| 排序器 | AUC | R@10 | R@15 | R@24 | R@31 |
|---|---|---|---|---|---|
| v1 实际用的：`Hot ∩ (a+r)≥100` | 0.670 | 4 | 5 | 7 | 10 |
| `churn` 单维（无泄漏口径） | 0.760 | **1** | 5 | **9** | 10 |
| `a+r`（本地改动量）单维 | 0.713 | 4 | 5 | 7 | 10 |
| `churn × (a+r)` | 0.777 | 3 | 5 | 7 | 10 |
| `churn × hunks` | 0.785 | 4 | 5 | 6 | 8 |
| `churn × √(a+r)` | 0.789 | 3 | 4 | 6 | 10 |
| v2 综合分（`EARC × Nature`） | 0.765 | 3 | 5 | 8 | 8 |
| 理想 oracle：本次上游是否触碰该文件 | **0.929** | 3 | 5 | **11** | **13** |

**五条硬读数**：
1. **基础率只有 10.7%（31/291）**，且即使给出"上游这次碰了没碰"的**完整先知**，R@24 也只有 11/31。剩下的 20 个冲突由"上游改的那几行具体落在哪"决定——这对本地不可知。
2. **在 68 个候选（上游确实碰过）内部**，churn 的 AUC 掉到 **0.53**（≈掷硬币），本地改动量 0.60，hunk 数 0.63。所以"冲突概率 ∝ 上游 churn × 本地改动量"在**机制上成立，但在这一份数据上无法证实**（样本 31，AUC 差异 <0.1 属噪声）。本文件不把它当精度承诺。
3. **乘法只抬 AUC、不抬头部**：`churn × (a+r)` / `× hunks` / `× √(a+r)` 的 AUC（0.777–0.789）确实高于 `churn` 单维（0.760），但 **R@24 从 9 掉到 6–7**。这就是"`package-lock` 霸榜、`ipc.js` 被压到第 8"的量化形态：乘积把长尾放大，头部名额被高 churn × 大体量的构建物吃掉。
4. **`churn` 单维的 R@10 = 1**：按 churn 排前 10 名只有 1 个真冲突，因为 `package-lock.json`（churn 386）这类文件必然占据头部。**所以构建物必须从所有度量里剔除**，否则任何以 churn 为基础的排序都会失真。
5. **但 `Hot` 作为"必要条件过滤器"是完美的**：31 个冲突 100% 落在 `M ∩ 上游窗口` 内（召回 100%，精确率 45.6%）。它仍然有用——**用作过滤器，不用作排序器，更不能用作行动清单**。

> **结论**：v2 的 EARC 用于**排 ROI（长周期决策）**，不用于**预测冲突（短周期预测）**。这两件事 v1 混同了，而"单一乘法分数"两件事都做不好（见 §4.10 末段）。

### 4.4 排序指标：DecoupleROI

```
ROI(f) = EARC(f) / effort(f)

effort(f) = 1  移文件 / 改一行 import 就能出 M 面
            2  单点哨兵 + 注册表 / spread 合并
            3  需要改写上游文件结构
            4  不可解耦（消费者是上游 + 文件是上游骨架，或多处强耦合）
```

**P 级别由 ROI 直接决定**，这是 v2 相对 v1 最实质的改变：v1 按"风险"排，v2 按"风险能被多便宜地消掉"排。

### 4.5 实测 ROI 排序（Top 15）

> **注意 `a+r` 不能当成本轴**：本表第 1 行 `ipc.js` 的 `a+r` = 340（比 `terminal.jsx` 的 186 还大），但它是全 M 面 `del/a` 最低的文件（0.01）——纯粹的"对象键追加"，338 行能压成 1 行 spread。用行数当成本会把它误判为"大改动/需重构"。详见 §4.10 修正 1。

| # | 文件 | churn | hunks | +/− | del% | cov | 性质 | 本次冲突 | effort | 收益（EARC 降幅） |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `app/lib/ipc.js` | 43 | **10** | +338/−2 | 0.4 | 67% | 装配 | 否 | **2** | 43→0，**M 面 −338 行，10 hunks→1 行 spread** |
| 2 | `terminal/highlight-addon.js` | 8 | 33 | +1046/−94 | 50.3 | **610%** | 逻辑重写 | **是** | **1** | 8→0，**M 面 −1140 行**；消费者是本地 `highlight-track-controller.js:14`，改 1 行 import |
| 3 | `terminal/attach-addon-custom.js` | 23 | **88** | +703/−323 | 39.5 | 125% | 逻辑重写 | **是** | **1** | 23→0，**M 面 −1026 行**；消费者是上游 `term-attach.js:4`，改 1 行 import |
| 4 | `main/main.jsx` | **64** | 28 | +119/−15 | 3.6 | 32% | 装配 | 否 | 2 | 64→0，M 面 −134 行，28 hunks→1 |
| 5 | `terminal/terminal.jsx` | **103** | 16 | +160/−26 | 4.7 | 34% | 装配 | **是** | 2 | 103→0，M 面 −186 行 |
| 6 | `session/session.jsx` | 26 | 41 | +97/−93 | 13.4 | 27% | 交织 | **是** | 2 | 26→0，M 面净 −1 行但 41 hunks 归零 |
| 7 | `ai/ai-chat.jsx` | 27 | 41 | +496/−58 | 12.1 | 115% | 交织+真重叠 | **是** | 2 | 27→0，**M 面 −554 行**（支路 1 减法） |
| 8 | `common/constants.js` | **54** | 14 | +93/−7 | 1.5 | 22% | **值篡改** | 否 | **2** | 走 §7，不计 ROI：**必须先归零** |
| 9 | `vnc/vnc-session.jsx` | 20 | 82 | +582/−248 | 32.2 | 108% | 逻辑重写 | 否 | 1 | 20→0，M 面 −830 行 |
| 10 | `rdp/rdp-session.jsx` | 27 | 66 | +274/−137 | 14.1 | 42% | 交织 | 否 | 1 | 27→0，M 面 −411 行 |
| 11 | `store/tab.js` | 27 | 32 | +356/−49 | 6.2 | 52% | 装配 | 否 | 2 | 27→0，M 面 −405 行 |
| 12 | `app/server/session-server.js` | 35 | 18 | +164/−18 | 2.0 | 20% | 装配 | **是** | 2 | 35→0，M 面 −182 行 |
| 13 | `ai/agent.js` | 21 | 35 | +292/−34 | 9.1 | 87% | 交织 | **是** | 2 | 21→0，M 面 −326 行 |
| 14 | `session/session-control.jsx` | 12 | 23 | +141/−29 | 6.9 | 40% | 交织（伪重叠） | **是** | 2 | 12→0，M 面 −170 行 |
| 15 | `app/server/session-ssh.js` | **46** | 8 | +171/−15 | 8.3 | **103%** | 逻辑重写 | 否 | **3~4** | 46→0 但 10 个测试文件依赖该路径，fork 成本高 |

**从"优先"降到"白名单"的（主理人判断正确）**：

| 文件 | churn | 本地改动 | 为什么降级 |
|---|---|---|---|
| `setting-panel/keywords-form.jsx` | **6** | +620/−107，del 75.9% | 上游一年只碰 6 次；消费者是上游 `setting-panel` 骨架，fork 不出 M 面；改造工时 4 而 EARC 低 → **ROI≈0** |
| `common/keyword-presets.js` | **2** | +612/−187，del 67.3% | **churn 2**，上游基本不动。v1 判"R+C 双重高危"是只看删除行数的误判 |
| `setting-panel/keywords-transport.jsx` | 7 | +113/−39 | 同上 |
| `terminal/term-search.jsx` | 5 | +120/−210，del 81.1% | 上游 churn 低，但属"上游代码被删"形态 → 只做**组件映射替换**（L3 反形态），不重写 |
| `layout/layout-alg.js`、`footer/batch-input.jsx` | 0 / 3 | del 90.4% / 93.5% | 上游 churn≈0，**接受现状** |
| `terminal/shortcut-bar.styl`、`footer/footer.styl`、`bookmark-form/common/color-picker.*`、`common/remote-float-control.jsx`、`app/lib/on-close.js`、`app/lib/proxy-agent.js`、`build/bin/prepare.js` | 0–8 | del 30–90% | churn 低 + 单文件影响 → 白名单 + 还原脚本重放 |

**必须纠正的两处（主理人给的"未入靶心"判断与源码不符）**：

| 文件 | 主理人判断 | 实测 |
|---|---|---|
| `main/main.jsx` | "未入选、应升最高优先" | **v1 §6 表第 19 行就在靶心里**（+119/−15，134 行 ≥100） |
| `terminal/terminal.jsx` | "未入靶心" | **v1 §6 表第 13 行就在靶心里**（+160/−26，186 行 ≥100） |
| `common/constants.js` | "未入靶心" | **v1 §6 表第 24 行就在靶心里**（+93/−7，100 行 ≥100，标注"C 型"） |

真正被 v1 漏掉的是那 16 个 <100 行的小改动冲突（§6.3），以及 `session-ssh.js`、`store/tab.js`、`vnc/rdp vnc-session.jsx`、`rdp-session.jsx`、`spice-session.jsx` 这批 100–900 行但 churn 20–46 的文件。

### 4.6 前置：重叠判定（沿用 v1 §4.0，v2 复核结果）

**四步流程（口径更新）**

```bash
# 步骤 0｜三方快照（合并后 base == 上游目标，三方退化为两方）
git show 6f0ec43c:<path> > /tmp/up.P     # 上游（= base）
git show HEAD:<path>     > /tmp/local.P  # 本地（禁止用工作区文件）
# 若上游已前进：git show <新 upstream>:<path> > /tmp/up-new.P

# 步骤 1｜符号面比对、步骤 2｜语义面比对、步骤 3｜人工确认（同上）
```

**v2 复核（base 与 upstream 已重合，符号比对是纯"上游 vs 本地"）**

| 文件 | 复核数据（实测） | 判决 | v1 数据 | 变化 |
|---|---|---|---|---|
| `ai/agent-tools.js` | 上游 29 工具名，**交集 29、上游独有 0**，本地独有 10（`db_*`/`redis_*`） | **支路 3 伪重叠** ✅ | 上游 29 / 本地 37 / 交集 27 | 本地增至 39，交集 29（更干净） |
| `ai/ai-chat.jsx` | 上游有 `readAttachment`/`attachmentImageType`/`MAX_IMAGE_TOTAL_SIZE`，**本地全为 0**；本地独有 `addImages`/`addTextFiles`/`reportAttachmentProblems`，**上游全为 0** → 双向互斥 | **支路 1 真重叠** ✅ | 同上结论 | 证据更强：本地把上游附件链路**整段替换**了 |
| `session/session-control.jsx` | import 交集 **13/13**，上游独有 0，本地独有 5（`SessionBarActions`/`SessionBarStatus`/`statusText`/`TerminalArchiveMenu`/`TermSearch`） | **支路 3 伪重叠** ✅ | "交集 0" | **数据订正**：交集是 13 不是 0；结论不变 |
| `terminal/mixins/term-socket.js` | 双方在同一处引入高亮装载 | 支路 2 | 同 | 不变 |
| `session/session.jsx` | base 结构 → 本地 +97/−93（净 −1） | 结构冲突（搬迁非加功能） | 同 | 不变 |

**正面结论（沿用）**：上游新增的 30 个文件中，6 个正好落在本地关注领域（`ai-chat-files.js`、`agent-settings.js`、`setting-options.js`、`session-menu-settings.jsx`、`terminal-key-sequences.js`、`webdav-origin.js`），本地**零成本继承**。

### 4.7 L0–L4 解耦手段（沿用 v1，仅补充 v2 实测判据）

| 层 | 解决哪类 | 关键规则 | v2 实测证据 |
|---|---|---|---|
| **L0 命名空间隔离** | 1687 个新增文件（已达成） | 只能落在上游不存在的路径或本地前缀 | 1687 A / 0 add-add 冲突 |
| **L1 挂载点收敛** | I 型 50 + A 型散弹 | 同一上游文件**不连续新增块 ≤1** + 哨兵 `// >>> local:mount <module>` | 反例 `main.jsx` 28 hunks、`tree-list.jsx` 系 |
| **L2 运行时注册表** | 大块追加进对象字面量/switch | `{ ...upstreamOps, ...require('./ipc-local-ops').ops }` | **最佳靶子 `ipc.js`：10 hunks 全在 `initIpc()` 返回对象内，338 行 → 1 行** |
| **L3 行为分叉隔离** | R 型 + 函数体内语义 | 消费者是本地 → 整体 fork（兼得上游修复）；消费者是上游 → 复制 + 1 行 import + 进回推清单 | **`highlight-addon.js` 唯一运行时消费者 = 本地 `highlight-track-controller.js:14`（已核实：其余 16 处引用全是测试或注释）**；`attach-addon-custom.js` 唯一运行时消费者 = 上游 `mixins/term-attach.js:4` |
| **L4 构建期机制** | 防回潮 | `merge=ours` / 还原脚本 / patch-id 指纹 | 见 4.8 |

### 4.8 构建期机制（沿用 v1 §4.5）

| 机制 | 用途 | 做法 |
|---|---|---|
| **本地接管标记** | 已确认永久接管的上游文件自动取本地版本 | `.gitattributes` `<path> merge=ours` + `git config merge.ours.driver true`。**仅对白名单用** |
| **还原脚本** | 把"上游文件 → base 版本"固化为可重放动作 | `src/build/decouple/restore-upstream.sh`：每次 merge 前先跑，输出本次必须人工处理的最小集合 |
| **指纹守卫** | 检测解冲突时误删上游改动 | merge 前记 `git patch-id`，解冲突后比对 |
| **冲突集重放**（v2 新增） | 事后归因 | `git merge-tree --write-tree --name-only <本地父> <上游父>` 可**无损复现**本次 31 个冲突文件，作为回归判据 |

### 4.9 分层取舍（沿用）

- **不加依赖注入层**：新增→上游的依赖方向安全，DI 收益远小于成本。
- **不加 monorepo/submodule 层**：291 个 M 里 57 个 `.styl`、`src/test` 344 文件，拆包无效。
- **不以构建期 patch 为主轴**：patch 的失效边界是上游重排，而上游 12 个月 1426 次提交，patch 必腐。

### 4.10 四象限（定位）与 ROI（排序）的关系

**结论先说**：主理人的四象限我采纳，作为**沟通与定位地图**；但它不能直接当**执行顺序**，必须叠加 effort。两者分工如下——

```
象限（churn × 本地改动量） → 回答"这块值不值得动"
ROI（EARC / effort）        → 回答"先动哪个"
```

理由：象限①`高churn × 小改动` 在阈值 `churn≥20 / (a+r)>200` 下有 **27 个文件**，不可能同时动；而象限内部 churn 从 103 跨到 20、effort 从 1 跨到 4，不排序就无法开工。

#### 实测象限分布（排除 `package.json` / `package-lock.json`，共 289 文件）

| 象限 | 文件数 | 占 M 面 | 冲突数 | **冲突率** | churn 合计 | 变更行合计 |
|---|---|---|---|---|---|---|
| **① 高 churn × 小改动**（churn≥20 且 ≤200 行） | 27 | 9.3% | **10** | **37.0%** | 898 | 2161 |
| **② 高 churn × 大改动**（churn≥20 且 >200 行） | 11 | 3.8% | 2 | **18.2%** | 283 | 4828 |
| **③ 低 churn × 大改动**（churn<20 且 >200 行） | 14 | 4.8% | 5 | **35.7%** | 85 | 6847 |
| **④ 低 churn × 小改动** | 237 | 82.0% | 14 | **5.9%** | 1162 | 7477 |

**象限①的价值被数据证实**：只占 9.3% 的文件、21% 的变更行，却装下了 **32.3% 的真实冲突**（10/31），冲突率是 ④ 的 6.3 倍。这是四格里唯一"高密度 + 低成本"的组合。

#### 三处必须修正

**修正 1：`ipc.js` 按主理人自己的阈值应落 ②，不是 ①**

主理人在 ① 的例子里写了 `ipc.js`(43/339)，但 339 > 200 阈值 → 按规则它在 ②。这不是笔误的小事，因为 **`ipc.js` 是全 M 面 `del/a` 最低的文件（2/338 = 0.01）**，纯粹的"对象键追加"。用 `(a+r)` 当成本轴，恰好把"最便宜、最高杠杆"的那个推到"需重构"格。

同类被误判的还有（都在 ② 但 `del/a` ≤ 0.03，本质是装配型）：

| 文件 | churn | a+r | del/a | hunks | 真实成本 |
|---|---|---|---|---|---|
| `app/lib/ipc.js` | 43 | 340 | **0.01** | 10 | effort 2 |
| `store/mcp-handler.js` | 26 | 268 | **0.01** | 4 | effort 2 |
| `tree-list/tree-list.jsx` | 24 | 238 | **0.03** | 20 | effort 2 |
| `tabs/tab.jsx` | 23 | 225 | **0.03** | 23 | effort 2 |

→ **建议：象限保持 2×2 的形状，但 x 轴的含义从"(a+r) 行数"改为"effort 1–4"，`a+r` 降级为一列显示值。** 这样上面 4 个文件自动回到"低成本"，与它们"338 行 → 1 行 spread"的真实改造量一致。

**修正 2：② 的定性错了——它是"贵而稀"，不是"贵且频发"**

实测 ② 的冲突率 **18.2%（2/11）**，是四格中**第二低**的。机理也解释得通：本地重写了整个文件 → 上游改动大多落在本地已覆盖的区间 → 但这类文件（`vnc-session`、`rdp-session`、`attach-addon`）上游 churn 只有 20–23，一年就敲几次门。所以 ② 的正确标签是：

> **② 需重构：单次冲突极贵，但发生频率低（18.2%）。** 投入产出比取决于"能不能一次 fork out 掉"——`attach-addon`（effort 1）值得做，`rdp/vnc`（需先确认消费者，effort 3）不值得。

**修正 3：③ 标"白名单"不等于"没有风险"**

实测 ③ 的冲突率 **35.7%（5/14），与 ① 同级**，命中的是 `highlight-addon`(8)、`keywords-form`(6)、`agent-tools`(10)、`ai-context`(5)、`ai-context.spec`(3)。

所以"白名单"的准确含义是：**主动接受每年约 85 次 churn 的敲门成本，换取不投入改造**。这个决定可以下，但必须记账，不能写成"无风险"。例外：`highlight-addon` 虽然落在 ③，但 **effort = 1**（消费者是本地文件），ROI 极高 → 必须提回 P1，这是 ROI 覆盖象限定级的唯一一处。

#### 合成排序：象限定级 + ROI 定序 → Top 10

| # | 文件 | 象限 | churn | a+r | del/a | effort | 为什么在这个位置 |
|---|---|---|---|---|---|---|---|
| 1 | `app/lib/ipc.js` | ①（修正后） | 43 | 340 | 0.01 | 2 | 全 M 面最便宜的 340 行 → 1 行 spread |
| 2 | `terminal/terminal.jsx` | ① | **103** | 186 | 0.16 | 2 | churn 冠军，16 hunks，装配型 |
| 3 | `main/main.jsx` | ① | 64 | 134 | 0.13 | 2 | 28 hunks 收敛到 1 个注册表 |
| 4 | `terminal/highlight-addon.js` | ③→（ROI 提升） | 8 | 1140 | 0.09 | **1** | 一行 import 退出 M 面 −1140 行 |
| 5 | `terminal/attach-addon-custom.js` | ② | 23 | 1026 | 0.46 | **1** | 一行 import 退出 M 面 −1026 行，88 hunks 归零 |
| 6 | `app/server/session-server.js` | ① | 35 | 182 | 0.11 | 2 | 会话钩子注册表 |
| 7 | `store/init-state.js` | ① | 40 | 69 | 0.10 | 2 | 16 hunks / 69 行，高频小改 |
| 8 | `common/constants.js` | ①（但**不按 ROI 排**） | 54 | 100 | 0.08 | — | 值篡改 → **P0 正确性**，与 ROI 无关 |
| 9 | `session/session.jsx` | ① | 26 | 190 | 0.96 | 2 | 41 hunks，结构冲突 |
| 10 | `ai/ai-chat.jsx` | ② | 27 | 554 | 0.12 | 2 | 支路 1 减法 −554 行 |

**与 v1 的差别（一句话）**：v1 的 Top 3 全是"逻辑重写型大文件"（`highlight-addon`、`attach-addon`、`keywords-form`），v2 的 Top 3 全是"高频装配型中/小文件"（`ipc.js`、`terminal.jsx`、`main.jsx`）；v1 把 `ipc.js` 排第 8，v2 排第 1。

#### 为什么"单一乘法分数"确实不能用（为主理人的撤回补一条硬证据）

我用 31 个真实冲突做标签实测过各种乘法组合，**乘积抬 AUC 但压低头部命中**：

| 排序器 | AUC | R@24（头部命中数/24） |
|---|---|---|
| `churn` 单维 | 0.760 | **9** |
| `churn × (a+r)` | 0.777 | **7** |
| `churn × hunks` | 0.785 | **6** |
| `churn × √(a+r)` | 0.789 | **6** |

乘完之后 R@24 反而**下降**（9 → 6~7）。主理人的试算结论（`package-lock` 霸榜、`ipc.js` 被压到第 8）与我的实测方向一致：**乘法把两个不同量纲的排行放大成长尾，长尾项吃掉头部名额**。所以：

> **不要用单一分数排序。用二维象限定位 + ROI 定序，二者都不做乘法合并。**

---

## 5. 数据库模块范本（沿用 v1，结论不变）

| 要素 | 证据 | 为什么有效 |
|---|---|---|
| 新目录整体新建 | `src/client/components/database/` 在 base 中 0 文件 | 无同名文件 → 无 add/add |
| 专属前缀命名 | 47 个 `db-*` 全为 A | 上游新建同名概率趋零 |
| 双端并行目录 | `app/lib/db-client/{mysql,postgres,redis,sqlite}` | 后端能力自成体系 |
| 样式与逻辑同域 | `db-session.styl` 独立文件 | 不往公共 styl 里塞 |

**扇入实测**：74 文件，被上游代码看见的只有 6 个 import 点。功能规模 : 侵入面 = **74 : 6**，这是其余模块的对标基线。

**三个真隐患（沿用）**：① 上游未来新建同名 `db-*` 文件 → add/add（CI 检查"新增路径在上游 base 与 upstream/master 均不存在"）；② 共享常量漂移；③ 公共契约面双写（`production` 字段 3 处手写）。
**v2 补充**：隐患 ② 已经实际发生，见 §7。

---

## 6. 优先级 v2（按 ROI，不按改动行数）

### 6.1 P0：门禁与正确性（必须先做，不产生重构）

| 项 | 动作 | 判据 | 阻塞 |
|---|---|---|---|
| **P0-1 值篡改定级与清理** | 6 处命中按 §7.3 分四级：**`error` 2 条必须立即修**（`treeEditorRowHeight` 波及未改动上游文件、`token.borderRadius` 改 spread 派生）；**`warn` 3 条补 spec**（`sidebarWidth` / `treeRowHeight` / `keywordPresets`，改法见 §7.6）；`registered` 1 条（`footerHeight`）登记不动；`useMonitorDetails` 排除 | `Value_tamper_error = 0`，且每条 `warn` 在 `visual-tokens.json` 里指向一个真实存在的 spec | 无 |
| **P0-2 护栏口径修复** | 按 §8 改 `decouple-guard.js` 指标：废弃 `Hot_count/Target_count`，新增 `EARC`/`Value_tamper`/`Hot_unavailable`；`Import_leak` 排除 `self-test/`、`src/test/` | 脚本 JSON 输出含新字段，且 base 前移时不报 0 | 无 |
| **P0-3 基线重建** | `--update-baseline` 重写 `baseline.json`（当前 `hotCount:0/targetCount:0` 是死指标，必须移除） | 新基线含 `mCount 291 / mDeletedPct 18.3 / contractDel 207 / importLeak(去噪后) / valueTamperError 0（P0-1 完成后）` + 四象限计数 | P0-2 |

> **M 面 −0 行，但不做这一步，后面所有排序都建在错的指标上。**

#### P0-1 执行结果（2026-12-01，已落地）

新增 `src/test/unit-ci/decouple-visual-contract.spec.js`（12 条断言，5 个 suite），**零产品代码改动**，通过 `test-unit-ci` 护栏入口。

| 命中 | 原定级 | 处置 | 新等级 |
|---|---|---|---|
| `treeRowHeight` 26→30 | warn | 断言 JS 常量 = 30、`tree-list.styl` 的 `line-height 30px` ≥3 处、且 `26px` 不得复活；另断言 `rowIndex * treeRowHeight` 存在（证明它不能改 CSS 变量） | **registered** |
| `treeEditorRowHeight` 32→34 | error | **不改回 32，也不改 spread**：34 是本地全局行高重设计的意图。改为断言 overlay 必须继续 `import { treeEditorRowHeight }` 且以 `height: treeEditorRowHeight` 消费——上游若改成内联数值会在此变红 | **registered** |
| `sidebarWidth` 43→50 | warn | 断言 `constants.js = 50` + `sidebar.styl` 的 `var(--left-side-bar-width, 50px)` + 变量由 `main.jsx:241` 注入的链路 | **registered** |
| `token.borderRadius` 3→8 | error | **未改 spread 派生**：查证 `store.js:345-350` 的注释与 `tokens.styl:64,65,68` 的 `--radius-xs/sm/lg` 完全对应，它本就是设计 token 的映射。改为双侧逐值断言 | **registered** |
| `footerHeight` 36→30 | registered | 沿用 `s2-tokens.spec.js` | registered |
| `useMonitorDetails` | 排除 | 向后兼容形参扩展 | 排除 |

**与原计划的两处偏离，理由如下**：

1. **`borderRadius` 不改 spread 派生**。原判据是"对象属性形态就该派生"，但实测它对齐 `--radius-*` 设计 token，属于**有据改值**而非随意改值。改成派生会多一个文件、多一处 load-time 依赖，换来的只是"上游原值 3 保留"——而 3 恰恰是本地不要的。双侧断言已达同等保障。
2. **`treeEditorRowHeight` 不"修回上游值"**。它的 error 定级来自"波及 1 个未改动上游文件"，但那个文件（overlay）本就该跟随本地 34。正确的收口是**把这条依赖显式化**（断言 import 关系），而不是消除依赖。

**防假绿验证**：把 `treeRowHeight` 改回上游 26 后跑 spec → `pass 8 / fail 1`；恢复后 `pass 12 / fail 0`。确认断言真的会红。

**未收口项**：`keywordPresets`（静态数组→派生，属实现改写而非值篡改，暂不设断言）；5 处 `43px` fallback（已在 spec 中锁定"不得扩大"，但未统一为 50——widget 等独立窗口是否依赖 43 尚未验证）。


### 6.2 P1：高 ROI 解耦（9 个文件，预计 M 面变更行 −3821、hunk −约 230）

排序口径 = §4.10「象限定位 + ROI 定序」的 Top-10 去掉 `constants.js`（它归 P0-1，不按 ROI 排）。

| # | 文件 | 象限 | 动作 | effort | 预计收益 | 验证方式 |
|---|---|---|---|---|---|---|
| 1 | `app/lib/ipc.js` | ① | `{ ...upstreamOps, ...require('./ipc-local-ops').ops }` | 1 | **338 行 → 1 行**，10 hunks → 1 | 主进程通道真库回归（SSH/SFTP/DB/MCP 各 1 条 e2e） |
| 2 | `terminal/terminal.jsx` | ① | `switchHighlightAddon` + `observeTermBox` + `termBoxObserver` 收敛到 `term-local-mount.js` 单点 | 2 | 16 hunks → 1，−186 行 | 高亮开关 / 终端 resize 探针 |
| 3 | `main/main.jsx` | ① | 7 个 Modal + `CommandPalette`/`MonitorPanel`/`TransferPanel` 收敛到 `local-boot-registry.js` 单点；`deepCopy` 删除改用 `structuredClone` 判据 | 2 | 28 hunks → 1，−134 行 | 逐 Modal 打开一条 |
| 4 | `terminal/highlight-addon.js` | ③→ROI 提升 | 搬 `highlight-addon-local.js`，`highlight-track-controller.js:14` 改指向，上游文件 `git checkout 6f0ec43c --` 还原 | 1 | **M 面退出**，−1140 行，自动继承上游修复 | `highlight-*.spec.js` 全绿 + 16 处测试引用改路径 |
| 5 | `terminal/attach-addon-custom.js` | ② | 复制为 `attach-addon-local.js`，`mixins/term-attach.js:4` 改 1 行 | 1 | **M 面 −1026 行**，88 hunks 归零 | `attach-addon-*.spec.js`；登记回推清单 |
| 6 | `app/server/session-server.js` | ① | 会话钩子注册表外置 | 2 | 18 hunks → 1，−182 行 | 会话建立/关闭 e2e |
| 7 | `store/init-state.js` | ① | 16 hunks / 69 行的键追加收敛到 `init-state-local.js` | 2 | 16 hunks → 1 | 启动后 store 快照对比 |
| 8 | `session/session.jsx` | ① | 采用上游结构，本地差异外移 | 2 | 41 hunks → 少量 | 会话切换 e2e |
| 9 | `ai/ai-chat.jsx` | ② | **支路 1 减法**：弃用本地附件重写，只保留 `ai-image-cache`/`ai-image-persist`/问题分类上报 | 2 | **−554 行** | 附件上传全链路 + 需 D1 拍板 |

### 6.3 P2：中 ROI（churn 20–46 但 effort 3，需逐个 case）

| 文件 | churn | hunks | 动作要点 |
|---|---|---|---|
| `vnc/vnc-session.jsx` | 20 | 82 | fork out（消费者需先确认；实测本次未冲突） |
| `rdp/rdp-session.jsx` | 27 | 66 | 同上，与 vnc 同一个 `*-session-local.js` 模式 |
| `store/tab.js` | 27 | 32 | 关闭前异步守卫注册表（该模式团队已掌握） |
| `ai/agent.js` | 21 | 35 | 工具表/上下文拼接外移 |
| `store/mcp-handler.js` | 26 | 4 | `del/a=0.01` 纯对象键追加 → 实际是 effort 2，可随时插队做 |
| `tree-list/tree-list.jsx` / `tabs/tab.jsx` | 24 / 23 | 20 / 23 | 同上，`del/a` 0.03，装配型 |
| `session/session-control.jsx` | 12 | 23 | 本地组件挂到 `<LocalSessionBar/>` 单点（伪重叠） |
| `app/server/session-ssh.js` | **46** | 8 | **不做 fork**（10 个测试文件依赖该路径）。上游 base 已有 `app/server/session-ssh/` 子目录，本地只改了 `handshake.js` → 把 171 行增量**沉进子模块**，上游文件收敛为委托 |
| `layout/layout.jsx` / `spice/spice-session.jsx` / `store/common.js` | 12 / 12 / 34 | 24 / 26 / 14 | 与 P1 同类，按 L2 处理 |

### 6.4 P3：批量廉价（51 个 I + A 型小改）

**目标不是减少行数，是减少 hunk 数**。它们单次冲突只要 1–5 行手动，但 51 个 × 每年数次 = 累积工作量可观，且**本次 16 个真实冲突里 14 个落在这一档**。

规则：每个上游文件 ≤1 个不连续新增块 + 哨兵首行。优先 `main.jsx`（已在 P1）、`term-init.js`（14 hunks）、`file-item.jsx`（4 hunks，**+92/−0 纯追加也冲突了**）、`layout-item.jsx`、`on-tab-drop.js`、`preload.js`。

### 6.5 P4：白名单（停止投入，配还原脚本）

`keywords-form.jsx`(6)、`keyword-presets.js`(2)、`keywords-transport.jsx`(7)、`term-search.jsx`(5)、`layout-alg.js`(0)、`batch-input.jsx`(3)、`footer.styl`(8)、`shortcut-bar.styl`(6)、`color-picker.*`(2–5)、`remote-float-control.jsx`(2)、`on-close.js`(1)、`proxy-agent.js`(0)、`prepare.js`(2)、`self-test/`(912 文件)。

判据：**churn ≤8 且（消费者是上游文件 或 del% ≥30%）**。这类文件改造工时 3–4、EARC ≤8，ROI 趋零。

**⚠ 白名单 ≠ 零风险**（v2.1 订正）。实测该象限（低 churn × 大改动）**冲突率 35.7%（5/14），与象限① 同级**，命中的正是 `highlight-addon`、`keywords-form`、`agent-tools`、`ai-context`、`ai-context.spec`。所以"白名单"的准确含义是：

> **主动接受每年约 85 次 churn 的敲门成本，换取不投入改造。** 这个决定可以下，但要记账。

两个必须开的例外：
- **`highlight-addon.js`(churn 8, effort 1) → P1-4**。它落在白名单象限，但唯一运行时消费者是本地文件，一行 import 就能退出 M 面 −1140 行，ROI 全仓最高。这是 ROI 覆盖象限定级的唯一一处。
- **`keywords-form.jsx`(churn 6) 留着**。消费者是上游 `setting-panel` 骨架，fork 不出 M 面，改造成本 4 → 确认为白名单。

### 6.6 每阶段纪律（沿用 v1 §7.4，强制）

1. 一个阶段只做一类形态，不夹带功能改动。
2. 每阶段结束：`npm run test-unit-ci`（Node 24 绝对路径，见 AGENTS.md §10）+ `npm run lint` + 一次实机页面。
3. 一个阶段一个 commit，可 `git revert`。
4. 改客户端源码后先 `npm run compile` 再跑实机探针。
5. 行为零变更：P1-7（`ai-chat` 减法）必须逐项列出"丢失的能力"并经确认。
6. **每个阶段结束后重跑 `git merge-tree` 冲突重放，把冲突数作为回归数字**（v2 新增）。

---

## 7. 值篡改专项（v2 新增，P0）

### 7.1 定义

**值篡改 = 本地把上游既有导出/配置的"值"改掉，而不是新增。**
它与"新增"的区别在于：新增只会让上游看不懂；**改值会让上游代码静默按本地语义运行**——不报冲突、不报错、只报 bug，且 bug 现场离案发点很远。

### 7.2 为什么单列（不能算进 EARC，也不能算进象限）

EARC 度量"冲突重贴成本"。值篡改**不产生冲突**（本次 6 处全部自动合并成功），但产生**全仓静默漂移**。两者正交，必须分开：
- EARC / 象限用于排优先级（P1–P4）；
- `Value_tamper_count` 用作**硬门禁**。

**推论（对 §4.10 的约束）**：`common/constants.js` 落在象限① 是"位置正确、用途错误"——它进 ① 是因为 churn 54 × 100 行，但**修它不是为了减少冲突**（它没冲突过），是为了修正确性。排 ROI 时它必须被移出（见 §4.10 表第 8 行的注记）。

### 7.3 已实测命中：按危害分四级（不是简单的"真/伪"）

上一版按"真/伪"二分，粒度太粗——`footerHeight`（已有双侧 SSOT 测试）与 `treeEditorRowHeight`（已致未改动上游文件漂移）都被打成"真"，但危害差一个量级。v2.1 改为四级：

| 等级 | 判据 | 处置 |
|---|---|---|
| **error** | 波及的未改动上游文件数 > 0，**或** 无任何测试锁定 → 静默漂移无人可挡 | 必须在 P0 修掉或升级为受测契约 |
| **warn** | 波及 = 0 但**无测试锁定** → 今天安全，下次上游加消费方就出事 | 补 spec，可保留改值 |
| **registered** | 波及 = 0 **且**已有双侧 SSOT 测试（CSS token + JS 常量同时断言） | 登记即可，不动代码 |
| **排除** | 向后兼容的签名扩展，不是篡改 | 从计数中剔除 |

| # | 文件 | 标识 | 上游→本地 | churn | 波及未改动上游文件 | 现有 SSOT 测试 | 改动性质 | **等级** |
|---|---|---|---|---|---|---|---|---|
| 1 | `common/constants.js` | `sidebarWidth` | 43 → 50 | 54 | 0（base 消费者 2 个均在 M 面） | ❌ 无 | **修正型**：上游 `sidebar.styl` 硬编码 36px 与常量 43 不一致（注释实测），本地统一为 50 并改为注入 token | **warn** |
| 2 | `common/constants.js` | `footerHeight` | 36 → 30 | 54 | 0（4 个消费者均在 M 面） | ✅ `s2-tokens.spec.js:89` 断言 `--footer-h 30px`、`:95` 断言 `export const footerHeight = 30` | 全局底栏高重设，CSS 与 JS 双侧同步 | **registered** |
| 3 | `tree-list/tree-list-layout.js` | `treeRowHeight` | 26 → 30 | 2 | 0 | ❌ 无 | 全局行高重设计，`.styl` 同步 26→30（实测两侧一致） | **warn** |
| 4 | `tree-list/tree-list-layout.js` | `treeEditorRowHeight` | 32 → 34 | 2 | **1 → `tree-list-editor-overlay.jsx:8,45`** | ❌ 无 | 同上 | **error（已实际漂移）** |
| 5 | `common/keyword-presets.js` | `keywordPresets` | 静态数组 → `keywordPresetsRaw.map(...)` 派生 | **2** | 0 | 🔶 有本地 `keyword-presets.spec.js`，但锁的是本地行为、不锁"上游预设未被改" | 数据实现改写 | **warn** |
| 6 | `store/store.js` | `uiThemeConfig.token.borderRadius` | 3 → 8 | 25 | **全仓 antd 组件**（`token` 是全局主题） | ❌ 无 | 全局视觉偏好 | **error（护栏漏报）** |
| ~~7~~ | `remote-monitor/use-monitor-details.js` | `useMonitorDetails` | `(sessionId, items, enabled)` → `(…, enabled, options = {})` | 1 | 0 | — | **向后兼容扩展**：`enabled && !isLocal` 在未传 `options` 时恒等于上游 `enabled` | **排除** |

**⚠ 数据订正**：主理人补充表把 `keyword-presets.js` 的 churn 写作 6，实测是 **2**；而 `keywords-form.jsx` 才是 **6**。两条被互换——这直接影响定级：`keyword-presets`（churn 2）属于"上游几乎不动"，不该与 `keywords-form` 同一档讨论。

**已确认的实际漂移**（这是"值篡改"从理论变成事实的证据）：

```
$ git show 6f0ec43c:src/client/components/tree-list/tree-list-layout.js | sed -n 3p
export const treeEditorRowHeight = 32
$ git show HEAD:src/client/components/tree-list/tree-list-layout.js | sed -n 5p
export const treeEditorRowHeight = 34

# 该导出被一个本地从未改动的上游文件消费：
$ git diff --name-status 6f0ec43c HEAD -- src/client/components/tree-list/tree-list-editor-overlay.jsx
（空）
$ git grep -n treeEditorRowHeight HEAD -- src/client/components/tree-list/tree-list-editor-overlay.jsx
HEAD:.../tree-list-editor-overlay.jsx:8:import { treeEditorRowHeight } from './tree-list-layout'
HEAD:.../tree-list-editor-overlay.jsx:45:        height: treeEditorRowHeight
```

→ 上游的编辑器 overlay 行高**静默**从 32 变成 34。这是"零冲突 ≠ 零风险"的最直接反例，也是 v1 把 `tree-list-layout.js`（+4/−2，2 行）完全忽略的后果。

**已确认的正面先例**：`footerHeight` 是全仓唯一做对的——`tokens.styl` 里写着 `// 与 JS 侧 footerHeight=30 互为镜像，同由 s2-tokens.spec.js 锁定`，spec 同时断言 CSS 变量与 JS 常量。**§7.6 的全部建议都不是新发明，就是把这一个已成功的模式复制到另外 3 条上。**

### 7.4 系统性找出全部同类（三路并行）

**路 1｜同名 export 既删又加**（护栏已有 `scanValueTamper`）
```bash
git diff 6f0ec43c HEAD --diff-filter=M | \
  awk '/^diff --git/{f=$4} /^[-+]export (const|function|let|class) /{print f"\t"$0}'
# 同名成对出现 → 值或实现被改
```

**路 2｜对象字面量属性值变更**（护栏**尚未覆盖**，本次漏掉 `borderRadius`）
```bash
# 在 M 面文件内，找 "删除行 与 新增行 结构相同、仅字面量不同" 的配对
git diff -U0 6f0ec43c HEAD -- <file> | grep -E '^[-+]\s*[A-Za-z_$][\w$]*\s*:'
# 归一化空白后比对 key 相同、value 不同
```

**路 3｜波及面查询**（判定"真危害"而非"真篡改"）
```bash
# 对每个命中标识符 n：
git grep -l "\b$n\b" 6f0ec43c -- src   # base 消费者
# 减去 M 面集合 = 上游原样文件里仍在消费旧语义的文件
```
**只要路 3 结果非空，该条即为 P0-立即**。本次 `treeEditorRowHeight` 命中 1 个。

### 7.5 四条硬规则

| 规则 | 内容 | 反例 |
|---|---|---|
| **R1 上游既有导出只读** | 本地独有消费方需要不同值 → 本地新名（`localSidebarWidth`）+ **本地消费方改指向**，上游文件不动 | 若 `sidebarWidth` 只有本地消费方才该这么做 |
| **R2 全局视觉参数升级为受测契约**（v2.1 修订） | 消费方含上游文件、且必须在两侧保持一致（如行高）→ **保留改值**，但必须配 `s2-tokens.spec.js` 形态的双侧断言 + 文件头加 `// >>> local:tamper <name>` 哨兵。见 §7.6 对 `treeRowHeight` / `treeEditorRowHeight` 的判定 | `footerHeight` 是正确样板；`treeEditorRowHeight` 缺断言 |
| **R3 主题 token 一律 spread 派生** | `store.js` 只做 `token: { ...upstreamToken, ...localToken }`，禁止原地改值 | `uiThemeConfig.token.borderRadius 3→8` |
| **R4 门禁按四级判** | `error` 必须清零；`registered` 登记后不计入；`排除` 不计入。见 §7.3 判级表 | 现状：error 2（`treeEditorRowHeight`、`borderRadius`）/ warn 3 / registered 1 / 排除 1 |

### 7.6 四个尺寸/token 的具体改法（逐条判断：CSS 变量？本地派生？还是保留改值？）

主理人问的三种方案，**答案不是统一的**——取决于该常量是否参与 JS 运算。判据只有一条：

> **能从 CSS 侧完全控制的 → 走 CSS 变量；必须在 JS 里做算术的 → JS 常量是唯一真源，只能靠 SSOT 测试兜；对象属性形态的 → 改成 spread 派生。**

| 常量 | 消费形态（实测） | CSS 变量可行？ | 结论 |
|---|---|---|---|
| `footerHeight` | JS 算术（`footer: footerHeight`、`footerHeight + monitorHeight`）+ CSS 变量 `--footer-h` | ✅ 已双侧并列 | **已经是正确形态**，登记即可，不动 |
| `sidebarWidth` | JS 三元（`store._leftSideBarOpen ? sidebarWidth : 0`）+ `.styl` 注入 token | ⚠️ 部分 | **补 `--sidebar-w` 并由 spec 双侧锁定**（方向已对，只缺断言） |
| `treeRowHeight` | **纯 JS 算术**：`rowIndex * treeRowHeight`（×2）、`top: rowIndex * treeRowHeight`、`top: (parentIndex+1) * treeRowHeight`、`rowHeight={treeRowHeight}` 传给虚拟滚动器 | ❌ **不可行** | **保留 JS 常量改值**，补 spec 断言与 `.styl` 的 `line-height` 一致 |
| `treeEditorRowHeight` | 只有两处内联 `height: treeEditorRowHeight` | ✅ 理论可行 | **仍保留改值**（理由见下），补 spec |
| `uiThemeConfig.token.borderRadius` | antd 主题 token 对象属性 | ✅（等同 CSS prop） | **改为 spread 派生**，这是唯一一条真该改的 |

#### 逐条方案

**① `footerHeight`（36 → 30）——不动，登记为 `registered`**

已经做对了：`tokens.styl:103` 用 `--footer-h 30px`，`s2-tokens.spec.js:89` 断言 CSS 值、`:95` 断言 JS 常量值。这是全仓唯一的正确模板，后面三条照抄。

**② `sidebarWidth`（43 → 50）——补 `--sidebar-w` + 补 spec，值保留**

证据：`sidebar.styl:26` 的本地注释写着"用注入的宽度 token（原硬编码 36px，与 sidebarWidth=43 不一致 → 底部/面板 left 偏移 7px）"。也就是说**上游本身存在 36 ≠ 43 的不一致，本地顺手统一了**。所以这不是"凭喜好改上游值"，是**修 bug**，方向正确。

缺的是断言。补法（照抄 `s2-tokens.spec.js`）：

```js
// src/test/unit-ci/s2-tokens.spec.js 追加
test('JS 镜像 sidebarWidth（反向：漂移被拦）', () => {
  assert.match(load(CONSTANTS), /export const sidebarWidth = 50/)
  assert.match(load(TOKENS_STYL), /--sidebar-w 50px/)
})
```
同时把 `sidebar.styl` 的宽度改读 `var(--sidebar-w)`，让 CSS/JS 只有一个数值来源。

**③ `treeRowHeight`（26 → 30）——保留改值，补 spec 锁"JS 常量 ↔ .styl line-height"**

**为什么不能用 CSS 变量**：它在 JS 里做算术（`rowIndex * treeRowHeight` 三处 + 作为 `rowHeight` prop 交给虚拟滚动器）。CSS 变量无法参与 JS 乘法，也无法作为 prop 数值。

**为什么"不该改"也错**：`.styl` 侧本地已把 `line-height 26px` 全部改成 `30px`（base 有 26/30 混用，HEAD 全 30）。虚拟滚动按 JS 常量算行位置、CSS 按 `line-height` 渲染——**两侧必须相等**，只改一侧会导致滚动错位。所以改 JS 常量是**必要条件**，不是可选项。

**缺的是断言**（`git grep treeRowHeight -- src/test` 返回空）。补法：

```js
test('treeRowHeight ↔ .tree-item line-height 同源', () => {
  const js = Number(load(LAYOUT).match(/export const treeRowHeight = (\d+)/)[1])
  const styl = load(TREE_STYL).match(/^\s*line-height (\d+)px/m)[1]
  assert.equal(js, Number(styl), '虚拟滚动按 JS 常量算行位置，必须与 CSS line-height 相等')
})
```

**④ `treeEditorRowHeight`（32 → 34）——保留改值，不改成 CSS 变量**

技术上可行（只用于内联 `height:`），但**判定为不该改**：

- 消费方只有两处：本地 `tree-list.jsx`（M 面）和上游 `tree-list-editor-overlay.jsx`（未改动，churn **3**/年）。
- 本地意图是**全局把行高从 26/32 提到 30/34**（与 ③ 配套的重设计），上游任何消费方都应当拿到 34。
- 若改成 CSS 变量，就要动上游 `tree-list-editor-overlay.jsx` 2 行 → **M 面 +1 文件 / +2 hunk**，换来"上游默认值 32 保持原样"——而这个"原样"恰恰是本地不想要的，会造成同一常量两套语义（本地 34、上游 32），overlay 与行高错位 2px。

**代价对比**：改值 = 0 侵入 + 上游重新调参时（churn 3/年）可能撞一次 3 行小文件；改 var = +2 hunk 永久侵入 + 语义分裂。**选改值 + 补 spec**：

```js
test('treeEditorRowHeight 被上游 overlay 消费，值变更需双侧确认', () => {
  assert.match(load(LAYOUT), /export const treeEditorRowHeight = 34/)
  assert.match(load(OVERLAY_JSX), /import \{ treeEditorRowHeight \}/,
    'overlay 仍导入该常量；若上游改为内联数值则本断言失败，需人工复核')
})
```
这条断言的价值在于：**上游一旦把 overlay 改成内联 32，测试立刻红**——把静默漂移转为显式失败。

**⑤ `uiThemeConfig.token.borderRadius`（3 → 8）——唯一一条必须改成派生**

它是对象属性，改造零成本：

```js
// store/store.js
token: { ...upstreamUiToken, ...themeLocalToken }   // themeLocalToken 来自 theme-local.js
```
收益：本地偏好在 `theme-local.js` 一处可见，`store.js` 里不再出现"上游的值被改掉"；护栏的路 2（对象属性值）也能直接扫这个文件。

#### 一句话总结

| 判断 | 结论 |
|---|---|
| 该不该改上游常量？ | **`treeRowHeight` / `treeEditorRowHeight` 该改**（全局重设计，CSS 与 JS 必须同步）；`sidebarWidth` 是修 bug 也该改；`borderRadius` **不该**改，改派生 |
| 用 CSS 变量覆盖？ | **只在能完全离开 JS 的场景可行**。`treeRowHeight` 做算术 → 不可行 |
| 本地派生常量？ | 只适用于**本地独有消费方**。这 4 个常量的消费方都含上游文件，派生会制造语义分裂 |
| 真正的解 | **受测契约**：保留改值 + 用 `s2-tokens.spec.js` 形态双侧锁定。这不是新方案，是把仓库里已跑通的那一个复制 3 份 |

---

## 8. 护栏与度量修订要求

### 8.0.1 实现状态（2026-12-01，实际落地结果）

已完成（`decouple-guard.js` 390 → 922 行，lint 通过，全量运行 2.1s）：

| 项 | 状态 |
|---|---|
| `Hot_count` / `Target_count` 静默失效 | ✅ 上游无待合并改动时输出 `N/A`，基线写 `null` 而非 `0` |
| `Value_tamper` 漏报对象属性 | ✅ 新增属性值变更检测，捕获 `store.js` 的 `borderRadius 3→8` |
| `Value_tamper` 伪报形参追加 | ✅ `useMonitorDetails` 降级到 `valueTamperSoft` |
| `Import_leak` 测试噪声 | ✅ 产品口径 57 / 全量 73 双列 |
| `--risk` EARC | ✅ 一次 `git log` 取 churn，<2.5s，构建物单独列出不计入排序 |
| `--json` 合法性 | ✅ 修复了原先"门禁文本混进 stdout 导致 JSON.parse 必挂"的缺陷 |
| `--base` 非法引用 | ✅ 原先静默全 0 并判通过，现 exit 2 |
| 性能 | ✅ 7.8s → 2.1s（补丁复用 + `git grep` 替代 1687 次 readFileSync + 并行化） |

**尚未实现（已知差异，需在 P0-2 收尾时补）**：

脚本的 `Value_tamper = 57` 是**粗口径**，与本文 §7.3 人工精判的 **6 条** 不是同一集合，差异已查清：

| 构成 | 条数 | 说明 |
|---|---|---|
| `export const` 顶层常量改写 | 5 | 与 §7.3 一致 |
| 对象属性 1:1 值替换 | 42 | **真实存在、本文 §7.3 未覆盖**：如 `_rightPanelWidth`(500→308)、`rightPanelTab`('info'→'ai')、`handle`(3→2) |
| 对象属性基数变化 | 10 | 同一 hunk 内该键出现次数变化（属性增删），边缘情况 |

抽查证实这批属性改写不是误报：`_rightPanelWidth` 上游默认 500 且被 `store/store.js:94`、`common.js:175` 消费；`rightPanelTab` 的 `'ai'` 被上游 `ai-chat.jsx:60` 判断。**所以 57 比 6 更接近真值，6 只是"顶层常量"这一子集。**

缺的是分级：脚本尚未输出 `impactedUpstreamFiles`（波及面），因此无法区分 `treeEditorRowHeight`（已致 overlay 实际漂移）与"只有本地自己在用"的改写。处置口径：

- **当前**：以 57 为存量基线，门禁只拦"新增第 58 处"；
- **后续**：补 `impactedUpstreamFiles` 后按 §7.3 四级重新定级，把 `registered` 的条目移出计数，目标回落到 error 2 + warn 若干。

> 本节只给**要求与定义**，不改脚本源码。现状：`src/build/bin/decouple-guard.js`（390 行，**未入库**，`git status` 为 `??`）。

### 8.0 现状实测（`node src/build/bin/decouple-guard.js --json`）

```
base 6f0ec43c  upstream upstream/master  head 8f343e49
[门禁]  M_count 291 | M_deleted_pct 18.3% | AddAdd 0 | Contract_del 207 | Import_leak 73 | Value_tamper 6
[优先级] Hot_count 0 | Target_count 0        ← 已失效
baseline.json: { base: 6f0ec43c, hotCount: 0, targetCount: 0, valueTamperCount: 6 }
```

### 8.1 废弃与替换

| 现有字段 | 处理 | 替代 | 定义 |
|---|---|---|---|
| `Hot_count` | **废弃** | `Hot_unavailable`（布尔） | base == merge-base(HEAD, upstream) 时上游侧 diff 恒空，输出 `N/A` 而**不是 0**，且不写基线 |
| `Target_count` | **废弃** | `EARC_top_n` | 见 8.2 |
| — | **新增** | `Churn_weighted_risk` | `Σ EARC(f)` over M 面（单位：次/年），趋势指标 |
| — | **新增** | `Value_tamper_count` | 见 8.3，**门禁必须为 0** |
| `Import_leak` | **改口径** | `Import_leak_product` | 排除 `self-test/**` 与 `src/test/**`（现状 73 条含 self-test 噪声） |
| `M_deleted_pct` | 保留 | — | 现状 18.3%，与 v1 记载 18.8% 不同（v1 用了另一个分母），以 18.3% 为准 |

### 8.2 新指标定义（可直接实现）

```
# 1) churn：端点必须是 merge 目标 ref，禁用含未来提交的 ref
churn12m(f) = `git log --since='12 months ago' --name-only --pretty=format: <base> -- <f>` 的行数

# 2) coverage
coverage(f) = min(1, (add(f) + del(f)) / linesAtBase(f))

# 3) C_unit（性质系数，来自 §3.5 三分类）
C_unit = 1.0 if type == 'A' or type == 'I'      # 装配型
       = 2.0 if type == 'M'                      # 交织型
       = 1.5 if type == 'R'                      # 逻辑重写型

# 4) EARC
EARC(f) = churn12m(f) * coverage(f) * C_unit(f)

# 5) 报告字段
Churn_weighted_risk = round(sum(EARC(f) for f in M_face), 1)   # 次/年，趋势用
EARC_top20          = M 面按 EARC 降序前 20（含 path/churn/hunks/+/-/del%/EARC）
```

**上线成本注意**：`churn12m` 需要对每个 M 文件跑一次 `git log`。用**一次** `git log --name-only` 全量统计再查表（291 次调用 → 1 次），实测耗时 <2s。**不要**在 `--classify` 之外默认开启，加 `--risk` 开关。

### 8.3 `Value_tamper` 检测要求（当前实现有 1 漏 1 伪 + 无分级）

现状 `scanValueTamper()` 只匹配 `^[+-]export (const|function|let|class) NAME` 的**同名既删又加**，因此：
- ❌ **漏** `store.js` 的 `uiThemeConfig.token.borderRadius: 3 → 8`（非 export 行）
- ❌ **伪** `use-monitor-details.js` 的 `useMonitorDetails(...)` 追加可选参数（签名向后兼容，不是篡改）
- ❌ **不分级**：`footerHeight`（已有双侧 spec）与 `treeEditorRowHeight`（已致上游文件漂移）都报同一条，告警失去排序能力

要求改为三步判定 + 四级定级：
```
候选 = (路1: 同名 export 既删又加) ∪ (路2: 同一文件内 key 相同、字面量 value 不同的 -/+ 行对)
筛除 = 候选的 HEAD 侧签名是 base 侧的可选参数超集        → 排除，不计数
波及 = |git grep -l <name> <base> -- src| - M面            → 未改动的上游消费方数
有测 = 该标识符是否在 src/test/** 中被断言（含 CSS 侧镜像值）

severity = error       if 波及 > 0 or not 有测
         = registered  if 波及 == 0 and 有测
         = warn        if 波及 == 0 and not 有测 and 该文件在 visual-tokens.json 白名单

报告字段：Value_tamper_error（门禁，必须 0）
          Value_tamper_registered / Value_tamper_warn
          Value_tamper_all（明细，含 波及数 / 有测）
```

**新增白名单文件 `src/build/decouple/visual-tokens.json`**（与 `contract-files.json` 并列）：

```json
{
  "note": "已授权的全局视觉参数覆盖。条目必须附带 spec 路径，否则降级为 error。",
  "tokens": [
    { "file": "src/client/common/constants.js", "name": "footerHeight",
      "spec": "src/test/unit-ci/s2-tokens.spec.js", "reason": "CSS --footer-h 与 JS 常量双侧锁定" },
    { "file": "src/client/common/constants.js", "name": "sidebarWidth",
      "spec": "src/test/unit-ci/s2-tokens.spec.js", "reason": "修正上游 styl 36px 与常量 43 不一致" },
    { "file": "src/client/components/tree-list/tree-list-layout.js", "name": "treeRowHeight",
      "spec": "<待补>", "reason": "虚拟滚动算术，CSS 变量不可行" },
    { "file": "src/client/components/tree-list/tree-list-layout.js", "name": "treeEditorRowHeight",
      "spec": "<待补>", "reason": "全局行高重设计" }
  ]
}
```
白名单条目若 `spec` 为 `<待补>` 或指向不存在的文件 → 仍判 `error`。这样"登记"不是免罪符，是"必须交出测试"。

**基线目标**：`Value_tamper_error = 0`（现状 2 条：`treeEditorRowHeight` 波及 1 个未改动上游文件；`borderRadius` 波及全仓且无测）。P0-1 完成后收紧。

### 8.4 `Import_leak` 口径

现状 73 条中 `self-test/**` 4 条 + 大量测试文件；且 `self-test/` 本就不该进仓库。
要求：`--exclude-glob 'self-test/**' --exclude-glob 'src/test/**'`，只统计产品代码的三条路径（`src/client`、`src/app`、`src/build`）。

### 8.5 新增：四象限与构建物排除（v2.1）

```bash
# 报告追加（--risk 时输出）
[象限]  (churn≥20 | (a+r)>200，排除 package.json / package-lock.json)
  ① 高churn×小改动  27 文件  冲突 10   ← 行动区
  ② 高churn×大改动  11 文件  冲突  2
  ③ 低churn×大改动  14 文件  冲突  5
  ④ 低churn×小改动 237 文件  冲突 14
```
**硬要求**：`package.json` / `package-lock.json` 必须从 `EARC`、`Churn_weighted_risk`、四象限**全部剔除**，单列在报告的 `[构建物]` 段（提示"依赖单独 commit + lock 重生成"）。理由：`package-lock.json` churn 386 / 468 行，在任何含 churn 或含行数的排序里都必然霸榜（实测 `churn` 单维 R@10 只有 1/10 就是它造成的）。

### 8.6 门禁保留项（不变）

`M_count` 不上升 / `M_deleted_pct` 不上升 / `AddAdd_count = 0` / `Contract_del` 不上升（存量 207，随治理收紧）。
**语义仍是"不得较基线上升"**，不是"绝对为 0"。

---

## 9. 开放决策（v2，含 v1 遗留项处置）

| # | 决策 | 选项 | 影响 | v2 建议 |
|---|---|---|---|---|
| **D1** | 弃用 `ai-chat.jsx` 本地重写是否接受丢失本地优化 | (a) 接受，只留缓存+上报；(b) 走支路 2 适配层 | P1-7 是 −554 行还是 −200 行 | (a)。v2 复核显示本地已把上游附件链路**整段替换**（`readAttachment` 本地 0 次），继续维护等于永久双份 |
| **D2** | 是否把通用能力回推上游 | 愿意 / 不愿意 | R 型 18 个的归宿 | 至少回推 schema 扩展、`attach-addon` 写入优化 |
| **D3** | 是否接受部分模块永久双份 | — | §6.5 白名单 | 接受。本次实测 churn≤8 的白名单文件 EARC 总和 < 30 次/年，投入产出比不成立 |
| **D4** | 是否允许改上游文件的"形状"（如给 `initIpc()` 加一行 spread） | — | 决定 `ipc.js` 338 行能否压成 1 行 | 允许。P1-1 是全仓最高杠杆的单点改动 |
| ~~D5~~ | `self-test/` 是否移出仓库 | — | 度量准确性 | **未决，升级为 P0**：912 文件 / 81.7 万行 = 行数噪声 78%，不解决则一切"治理进度%"无意义 |
| ~~D6~~ | 31 个 UU 的收口方式 | — | 施工起点 | **已消解**：合并已 commit（`8f343e49`），无残留 |
| **D7**（新） | 是否把 `git merge-tree` 冲突重放接入 CI | 接入 / 不接入 | 冲突数能否作为回归数字 | 接入。`git merge-tree --write-tree X Y` 秒级、无副作用，可把"每次合并 N 个冲突"变成可观测趋势 |

---

## 10. 分析口径铁律（v2 修订）

1. **base 必须显式给，禁止依赖 `merge-base` 自动推导**。合并 commit 之后 merge-base 前移到上游目标，任何"上游改动集"指标会恒为空并**静默通过门禁**（v1 的 `Hot_count 0` 就是这么来的）。
   - 正确：`git diff 6f0ec43c HEAD`
   - 错误：`git diff $(git merge-base HEAD upstream/master) HEAD`（合并后等价于 `git diff 6f0ec43c HEAD`，看似一样；但在**合并进行中**它是旧 base，会把上游新增误算成本地新增）
   - **判定式**：若 `git diff <base> upstream/master` 为空，说明 base 已经"太新"，此时任何 `M ∩ 上游改动` 指标无效。
2. **`d08c11624` 已经不能用**。`git diff d08c11624 HEAD` 返回 2073 个文件，比正确口径多 91 个——多出来的是上游新增、相对旧 base 显示为 A 的文件。用它会得出"本地新增 1778"的错误结论。
3. **合并期间禁用 `git status` 判断"本地新增"**：工作区混着上游新增文件（相对 HEAD 显示为 A）。
4. **"本地长什么样"只认 `git show HEAD:<path>`**，不看工作区文件。
5. **"上次冲突了什么"只认 `git merge-tree --write-tree --name-only <本地父> <上游父>`**，不认记忆、不认 `git status` 残留。
6. **"这件事有多危险"、不只看本地改动行数**。1 行的 `bookmark-zod-schemas.js` 冲突了，338 行的 `ipc.js` 没冲突。

---

## 11. 可复现命令（v2）

```bash
BASE=6f0ec43c          # 必须是 merge 目标，禁止用 d08c11624
LOCAL_PARENT=126cc1b6  # 本次合并的本地父

# 0) 口径自检：base 是否"太新"（输出应为非空）
git diff --name-only $BASE upstream/master | wc -l

# 1) 分叉规模
git diff --name-status $BASE HEAD | awk '{print $1}' | sort | uniq -c
git diff --numstat    $BASE HEAD | awk -F'\t' '{a+=$1;r+=$2} END{print a,r}'

# 2) M 面逐文件指标（a / r / base 行数 / hunks / del% / churn）
git diff --numstat $BASE HEAD
git diff -U0 --no-color $BASE HEAD | grep -c '^@@'          # 总 hunks
git log --since='12 months ago' --name-only --pretty=format: $BASE \
  | grep -v '^$' | sort | uniq -c | sort -rn               # churn 表（一次调用）

# 3) 真实冲突集（本次合并的无损复现）
git merge-tree --write-tree --name-only $LOCAL_PARENT 6f0ec43c \
  | awk 'NR==1{next} /^$/{exit} {print}'                   # → 31 个文件

# 4) 旧靶心的召回率
#    靶心 = M 面 ∩ (a+r ≥ 100)；对比第 3 步的 31 个文件

# 5) 值篡改三路（见 §7.4）
#    路3 波及面：git grep -l "<name>" $BASE -- src  再减去 M 面

# 6) 重叠判定三方快照（合并后 base==upstream，退化两方）
git show $BASE:src/client/components/ai/agent-tools.js > /tmp/up.P
git show HEAD:src/client/components/ai/agent-tools.js > /tmp/local.P
grep -oE "name: '[a-z_]+'" /tmp/up.P    | sort -u > /tmp/up.n
grep -oE "name: '[a-z_]+'" /tmp/local.P | sort -u > /tmp/local.n
comm -12 /tmp/up.n /tmp/local.n | wc -l   # 交集 29
```

---

## 附录 A：清单

### A.1 本次 31 个真实冲突（ground truth，`git merge-tree` 复现）

`app/common/bookmark-zod-schemas.js`、`app/lib/create-app.js`、`app/server/session-server.js`、`app/widgets/widget-mcp-server.js`、`client/common/bookmark-schemas.js`、`client/components/ai/{agent-tools,ai-attachments,ai-chat-history-item,ai-chat-request,ai-chat,ai-context}.js(x)`、`client/components/bookmark-form/config/ssh.js`、`client/components/session/{session-control,session}.jsx`、`client/components/setting-panel/{keywords-form,setting-common,setting-terminal}.jsx`、`client/components/sftp/{address-bar,file-item,list-table-ui,sftp-entry}.jsx`、`client/components/sftp/sftp.styl`、`client/components/terminal-info/terminal-info.jsx`、`client/components/terminal/{attach-addon-custom.js,highlight-addon.js,mixins/term-init.js,mixins/term-socket.js,shell.js,startup-queue.js,terminal.jsx}`、`test/unit-ci/ai-context.spec.js`

### A.2 v1 靶心 24 个的覆盖情况

| 覆盖 | 数量 | 文件 |
|---|---|---|
| ✅ 覆盖到的真实冲突 | **15** | `terminal.jsx`(churn 103)、`session-server.js`(35)、`ai-chat.jsx`(27)、`session.jsx`(26)、`setting-terminal.jsx`(26)、`attach-addon-custom.js`(23)、`term-socket.js`(20)、`session-control.jsx`(12)、`agent-tools.js`(10)、`startup-queue.js`(10)、`highlight-addon.js`(8)、`sftp.styl`(7)、`keywords-form.jsx`(6)、`ai-context.js`(5)、`ai-context.spec.js`(3) |
| ❌ 靶心内但没冲突 | 9 | 其余（含 `ipc.js`、`main.jsx`、`constants.js`、`vnc-session.jsx`、`agent.js` 等） |
| ⚠️ 真实冲突但**不在**靶心 | **16** | 见 A.3 |
| **召回率** | **48.4%**（15/31） | — |

### A.3 v1 漏掉的 16 个冲突（全部 <100 行）

| churn | +/− | hunks | del% | 文件 |
|---|---|---|---|---|
| 33 | +32/−12 | 4 | 0.8 | `app/widgets/widget-mcp-server.js` |
| 33 | +92/−0 | 4 | 0.0 | `client/components/sftp/file-item.jsx`（**纯追加也冲突**） |
| 32 | +4/−2 | 2 | 0.4 | `client/components/setting-panel/setting-common.jsx`（**本地只改 6 行**） |
| 31 | +24/−31 | 12 | 2.9 | `client/components/sftp/sftp-entry.jsx` |
| 21 | +28/−4 | 5 | 3.3 | `client/components/ai/ai-chat-history-item.jsx` |
| 19 | +9/−0 | 2 | 0.0 | `app/lib/create-app.js` |
| 17 | **+1/−0** | 1 | 0.0 | `app/common/bookmark-zod-schemas.js`（**1 行**） |
| 15 | +26/−2 | 4 | 1.1 | `client/common/bookmark-schemas.js` |
| 11 | +20/−1 | 14 | 0.4 | `client/components/terminal/mixins/term-init.js`（14 hunks 撒弹） |
| 10 | **+1/−0** | 1 | 0.0 | `client/components/bookmark-form/config/ssh.js`（**1 行**） |
| 10 | +16/−4 | 5 | 1.7 | `client/components/terminal/shell.js` |
| 9 | +1/−1 | 1 | 0.5 | `client/components/sftp/address-bar.jsx` |
| 9 | +25/−11 | 6 | 2.7 | `client/components/sftp/list-table-ui.jsx` |
| 4 | +50/−11 | 7 | 14.5 | `client/components/terminal-info/terminal-info.jsx` |
| 3 | +64/−3 | 5 | 3.2 | `client/components/ai/ai-attachments.js` |
| 2 | +41/−7 | 6 | 4.2 | `client/components/ai/ai-chat-request.js` |

> 16 个的 churn 合计 **259**（年均被上游敲门 259 次），但单次代价 1–5 行。**这是"廉价但高频"的典型分布，v1 完全看不见它。**

### A.4 R 型 18 个（全量，含 v2 churn 与判决）

| 文件 | +/− | del% | churn | hunks | 本次冲突 | v2 判决 |
|---|---|---|---|---|---|---|
| `terminal/attach-addon-custom.js` | +703/−323 | 39.5 | 23 | 88 | **是** | **P1-3 L3 fork out** |
| `vnc/vnc-session.jsx` | +582/−248 | 32.2 | 20 | 82 | 否 | P2 L3 fork out |
| `common/keyword-presets.js` | +612/−187 | 67.3 | **2** | 30 | 否 | **P4 白名单**（v1 判"双重高危"，错） |
| `terminal/highlight-addon.js` | +1046/−94 | 50.3 | 8 | 33 | **是** | **P1-2 L3 fork out** |
| `setting-panel/keywords-form.jsx` | +620/−107 | 75.9 | **6** | 26 | **是** | **P4 白名单**（v1 排第 3，错） |
| `setting-panel/keywords-transport.jsx` | +113/−39 | 50.0 | 7 | 15 | 否 | P4 白名单 |
| `terminal/shortcut-bar.styl` | +68/−80 | 34.3 | 6 | 18 | 否 | P4 白名单 + S 型外置 |
| `footer/footer.styl` | +172/−38 | 40.4 | 8 | 12 | 否 | P4 白名单 + S 型外置 |
| `terminal/term-search.jsx` | +120/−210 | 81.1 | 5 | 21 | 否 | P4：只做**组件映射替换**，禁止重写 |
| `bookmark-form/common/color-picker.jsx` | +16/−48 | 63.2 | 5 | 8 | 否 | P4 白名单 |
| `footer/batch-input.jsx` | +25/−174 | 93.5 | 3 | 8 | 否 | P4 白名单 |
| `common/remote-float-control.jsx` | +14/−24 | 30.4 | 2 | 6 | 否 | P4 白名单 |
| `build/bin/prepare.js` | +3/−42 | 36.8 | 2 | 2 | 否 | P4（构建脚本，独立处置） |
| `bookmark-form/common/color-picker.styl` | +3/−19 | 90.5 | 2 | 2 | 否 | P4 白名单 |
| `terminal/term-search.styl` | +14/−8 | 50.0 | 1 | 4 | 否 | P4 + S 型外置 |
| `app/lib/on-close.js` | +44/−32 | 55.2 | 1 | 3 | 否 | P4 白名单 |
| `app/lib/proxy-agent.js` | +30/−11 | 73.3 | 0 | 2 | 否 | P4 白名单 |
| `layout/layout-alg.js` | +266/−235 | 90.4 | 0 | 12 | 否 | P4 白名单 |

**R 型 18 个里，churn ≥20 的只有 4 个（`attach-addon` 23、`vnc` 20、`highlight-addon` 8 除外）。** v1 把 18 个 R 型全部当"最高代价"，实际只有 2–3 个值得投入。

---

## 附录 B：术语

| 术语 | 含义 |
|---|---|
| **M 面** | 本地修改过的上游文件集合（当前 291 个） |
| **I/A/M/R 型** | 按 `del%` 划分的改动形态，只描述"解一次多贵"，**不描述会不会撞** |
| **churn12m** | 12 个月内上游触碰该文件的提交数 |
| **coverage** | `(a+r) / L_base`，本地在文件里占的面积 |
| **EARC** | Expected Annual Re-pin Cost，期望年重贴成本 = `churn × coverage × C_unit`，单位"次/年" |
| **DecoupleROI** | `EARC / effort`，决定 P 级别 |
| **值篡改（Value tamper）** | 本地改掉上游既有导出/配置的**值**（而非新增），不报冲突只报 bug |
| **值篡改四级** | `error`（波及未改动上游文件 或 无测）/ `warn`（波及 0 无测）/ `registered`（波及 0 且有双侧 SSOT 测）/ `排除`（向后兼容签名扩展）。见 §7.3 |
| **effort（改造工时）** | 1 移文件/改一行 import｜2 单点哨兵+注册表｜3 需改上游结构｜4 不可解耦。见 §4.4 |
| **del/a** | 删除行 / 新增行。`≤0.05` 视为纯追加（装配型），`≥0.5` 视为重写 |
| **象限 ①/②/③/④** | `churn≥20` 与否 × `a+r>200` 与否。① 高churn×小改动（行动区，实测冲突率 37.0%）② 高churn×大改动（贵而稀，18.2%）③ 低churn×大改动（白名单，但冲突率 35.7%）④ 其余（5.9%）。见 §4.10 |
| **构建物** | `package.json` / `package-lock.json`。**从 EARC、Churn_weighted_risk、四象限全部剔除**，靠流程解 |
| **冲突重放** | `git merge-tree --write-tree <本地父> <上游父>`，无损复现上次合并的冲突文件集 |
| **靶心** | ❌ **v2 已废弃**。v1 定义为 `Hot ∩ 本地改动≥100 行`，召回 48.4% |
| **热区 / Hot_count** | ❌ **v2 已废弃**。合并后恒为 0 |
| **EARC_top20 / Churn_weighted_risk** | v2 新增护栏指标，见 §8.2 |
| **visual-tokens.json** | v2.1 新增白名单：已授权的全局视觉参数覆盖，条目必须指向真实存在的 spec，否则降级 error。见 §8.3 |
| **哨兵** | `// >>> local:mount <module>` 定位注入点；`// >>> local:tamper <name>` 标记已授权的值覆盖 |
| **支路 1/2/3** | 重叠判定三结论：弃用本地分叉 / 退化适配层 / 技术解耦 |
