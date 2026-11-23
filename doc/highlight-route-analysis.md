# 终端关键字高亮 · 路线级架构评估（不 fork / 少 fork 的可行性与风险）

> 文档状态：现行 ｜ 现行结论见 doc/highlight.md ｜ 更新 2026-11-23
> 2026-11-21。本文只做**路线决策**，不重复实测数字：数据一律引用
> `doc/highlight-track-stress-report.md`（下称「压力报告」）与
> `doc/highlight-windterm-vs-electerm-route.md`（下称「机制对照」）。
> 本文所有 xterm 侧结论均读自本仓库实际依赖：
> `node_modules/@xterm/xterm` = `@electerm/xterm@6.1.0-beta.292-electerm.4`
> （`package.json:82`），打包产物 `lib/xterm.js`（2026-11-07 构建）。
>
> **路径更正（先说，避免下游引用错）**：`src/common/services/DecorationService.ts` **不存在**。
> 该文件在 fork 里：`node_modules/@xterm/xterm/src/common/services/DecorationService.ts`。
> 本仓库自己的高亮代码只有
> `src/client/components/terminal/{highlight-addon,decoration-highlight-addon,highlight-track-controller}.js`
> 与 `src/client/common/{keyword-scan,keyword-buffer-scan,keyword-limits,keyword-compile}.js`。
>
> **修订记录（按裁决/数据到位顺序）**
> - r2：A 的天花板校正（`+13.0s` → `≈+16.2s`）、共同地板改为**两级口径**、D 改判"不做"、新增 §4.5 全树口径。
> - r3：新增 §4.6「引用他人数据时的读法约定」（5 条）；T0 改标"已完成"。
> - **r5（本次）**：qa-cpu 数据回填——① **bundle 溯源**写进 §4.3-6（r1 23:14 / r2 00:11 均含 `a1e74154`）；
>   ② §4.5 更正「DOM 没有 gpu 成本」的错误说法（**DOM 的 gpu-process 占整树 24.2%/20.3%**，页内看不见 ⇒ 跨 renderer 两边都要全树）；
>   ③ §4.6 扩到 8 条（新增**三档重复性**、**C4-3 仅 DOM 有效**、**探针字段三坑**）；
>   ④ §3.3 判据表去掉单口径陷阱（S1 deco 改**双口径**：页内 ≤+33s / 全树 ≤+22 CPU-s，两者差 1.5×）、
>   C4-3 标 DOM-only、span/6.0 与 S3 标"本轮未复核"、`__hlPatchState()` 改成本轮实际用的 `__mem()/__obs()/__trackStats()`；
>   ⑤ **「整树 11.00×」降级为「≥4×」**（字段 `treeCpuRatio` 实测 4.01，口径待对齐）。
> - **r4**：① 全文凡是「deco 追平 stream」一律锚到 **§2.0「锚点 0.75×」**——
>   机制上界 **≤1.0×** 可写，**`0.75×` 必须带"未实证估算"**，不得当结论；
>   ② deco 降级统一写成「**保留为可选轨，默认不推荐；设置页明示持续输出/满缓冲的风险**」，
>   删掉"已修"意味的表述；③ **A7 已整体修（B-lite）**（禁止单独转正 `39m`），
>   并新增 **§5 A7 修复记录**（设计 + 判据 + 回归清单；已合入 `2008a888`，`doc/highlight-testing-log.md` §5 验证 23/23 全绿）；
>   ④ 默认轨的工程前提写明「**保真修复 + 守卫测试**」，不写"开箱可作默认"；
>   ⑤ 决策树里作废的 `+13s/60s` 地板节点改成 `span 数 × 530–630µs/行`。

---

## 0. 一句话结论

**所有"给部分字符换色"的路线，在 DOM 渲染器下都有一个共同地板：每命中段必须多一个颜色 run
（= 多一个 `<span>`）。这个地板现在已被实测证实，且能写成公式**：

- **地板必须用 Task 全口径：每多一个染色 span，Task +530～630µs/行**（R1 529.6 / R2 629）。
  其中**只有 Layout+Recalc 是"排版本身"**：**236µs/span（R1）/ 300µs/span（R2）**，
  Script 另计 ≈71（R1）/ 91（R2）µs/span，剩下 ≈290–330µs/span 是 paint/composite 与 DOM 记账。
  > ⚠️ **引用纪律**：`236` 只回答「多少比例真的在排版」，**不回答"总成本"**。
  > 只有一个数可用时，用 **530–630**，不要用 236（用 236 会低估 2.2–2.7 倍）。
  > 取 236 而非 300 的理由：236×3 = 0.71ms/行 落在 S1 独立口径 0.74ms/行 的**下沿**
  > （取 300 会得 0.90ms/行，+27%）——**用外部交叉验证选值，不是挑好看的**；
  > 这个 ±27% 不影响「≤+8s 不可达」的判断（差 28 倍）。
- **成本跟 span 数走，不跟 SGR 数走**：同为 6 SGR，`ESC[0m`→`ESC[39m` 只差 **22µs/行**（噪声内）；
  SGR 6→12 只多 +116µs/行；而 span 3→1 省 **610–1246µs/行**（两轮 S7 差异大，方向一致）。
- **决定性对照**：`off 轨道 + 手工写 3 run/行 的 SGR` ≈ 当前 stream（差 8%，噪声内）
  ⇒ **地板来自 span 结构，不是我们的拼串写法。**

stream 已经贴着这个地板（3 染色区/行），deco 站在 3.8× 的远处（18.6 span/行）。因此：

- **A（继续优化 stream）：已封路，不是"快到头"，是"已经到头"。** 5 个候选 + 组合档 A/B 实测：
  addon 侧全部可省空间 = **0.19–0.30s / 60s（1.0–1.8%）**，且**没有一个候选能把「染色区/行」从 3 降下来**
  （确定性统计：全关 / mergeRuns / singleReset / lineCache / noEscFastPath / prefilter / 全开 **全部是 3 个染色区 + 6 SGR/行**）。
  修正后的 A 天花板：**+16.49s → ≈ +16.2–16.3s（−1~2%）**。
  → **决策已定（`doc/highlight-route-decision.md` §4-3）**：删掉 4 个无效 flag（mergeRuns / lineCache /
  noEscFastPath / prefilter）。保真缺陷已由 **A7 整体修（B-lite）** 修复（`2008a888`，`doc/highlight-testing-log.md` §5：23/23 全绿），**禁止把 `39m` 单独转正**——只修属性不修 fg
  是半修，比不修更糟（用户会以为颜色已安全）。设计见 **§5 A7 修复记录**。
- **B（运行时私有补丁）**：**核心对象不可达**（`BufferDecorationRenderer` 实例没有字段引用），只能补到「trim 索引」「每帧遍历范围」两项，补不到最大的两项（span 碎片、每单元格两次查桶）。**不建议做产品路线**；但它的两个补丁是**极便宜的实验装置**，值得先做来验证 D 的假设。
- **C（自绘 overlay）**：C1（背景色带）可行且有独特优势：**零装饰对象、零 trim、零 DOM 重排**。
  关于「DOM 的绘制成本到底在哪」，全树口径的回答是：**高亮增量 100% 落在 renderer 进程**
  （`stream−off`：renderer +20.6 / gpu **−1.4** CPU-s），所以增量与下游 span 渲染完全对得上；
  **但不要读成"DOM 没有 gpu 成本"**——DOM 的绝对 `gpu-process` 占整树 **24.2%（off）/ 20.3%（stream）**，
  页内指标看不见，**跨 renderer 时两边都必须用全树**（只给 WebGL 一侧用全树 = 给 DOM 少算 1/4）。
  不过 C1 **视觉≠现状**（改字色 → 加色块）；C2（重绘文字）**技术上不是"少 fork"，
  而是"把 renderer 重写到 canvas 上"**（选择/光标/搜索/DPR/连字全要自己实现）→ **不做**。
  两者都仍然要读 `term._core._renderService.dimensions` 拿单元格度量，"不依赖私有字段"是假的。
  ⚠️ **WebGL 渲染器下 C1 基本死路**，而且比原先判断的更死：全树口径下本机 WebGL 是 **DOM 的 ≥4.5 倍
  CPU（两轮 4.58–5.19×；gpu-process 独占 98.5–98.7% 的树 CPU）、12fps、98% 掉帧**（SwiftShader；真 GPU 未测）。
- **D（既有 fork 小补丁 R2）**：技术上方向对，但**决策已定：不做**（`doc/highlight-route-decision.md`）。
  定量理由：① 按原范围（只改 `_doRefreshDecorations` + `_handleBufferLinesTrim`）不够，
  最大的一项是 `DomRendererRowFactory` 的 `!isDecorated` 打断 span 合并（`:221/480`）；
  ② 即使补上 D2，**deco 的最好结果也只是「追平 stream」**（共同地板，§2.0）——
  注意这句话必须带锚点：机制上界是 **≤ 1.0× stream**，而「能到 **0.75×**（比 stream 便宜 25%）」
  只是**未实证估算，没有推导链、没有实测**，**不得当结论、不得用于排期或"转正"决策**（§2.0「锚点 0.75×」）；
  ③ `a1e74154` 之后退化仍在（满缓冲页内 266.8→1182.4ms，**净高亮 7.77×**，整树 ≥4×），
  说明要修就得动三处 + 全套 reflow/alt-screen 回归——为一条"可选轨"付这个价 ROI 不成立。
  **本节保留 D1/D2 的分析，作为"若产品坚持 deco 转正"时的最短路径，不再是推荐路线。**
- **E（换轨道/降级策略）**：**唯一能突破共同地板的一类**（减少 run 数而不是减少 run 的成本），且零引擎风险、当天可上。**性价比最高，建议第一个上生产**。
- **F（接受现状）**：**决策已定**——deco **保留为可选轨，默认不推荐；设置页明示「持续输出/满缓冲」的风险**。
  不写"已修"：`a1e74154` 之后满缓冲退化仍在（页内 **4.43×（r1）/ 3.84×（r2）**、净高亮 **7.77×**、整树 **≥4×**），
  数学上要追平 stream 需 **3.2× 净硬件下降**，实测无迹。
  ⚠️ **但 F 有一个前置条件（不是可选优化）**：stream 曾有**正确性缺陷**（已由 A7 整体修复合入 `2008a888`，`doc/highlight-testing-log.md` §5：23/23 全绿）——每命中 `\u001b[0m`（full reset）
  会把应用自己设置的 **bold / underline / bg 全部清掉**（`@xterm/headless` 读 cell 属性证实）。
  换成 `\u001b[39m`（只回默认 fg）能保住这三项，**但应用设的 fg 照样丢**——
  修复前实测输入 `\x1b[36mERROR tail-cyan`，命中后 tail 在**默认实现与 `singleReset` 下都掉回默认色**。
  ⇒ **「只把 `39m` 转正」= 半修，禁止单独发布**（设计教训保留）。
  正解 **A7 整体修（B-lite）已实施**（`2008a888`，`doc/highlight-testing-log.md` §5：23/23 全绿）：只跟踪 **fg**（30–37 / 90–97 / 38;5;n / 38;2;r;g;b，被 39 / 0 清空），
  命中后**只恢复 fg**，不碰 bold/underline/bg；当前 fg 不明时退回 `39m` 并置「降级」标记。
  **修复已合入**：契约「**高亮不得改变应用设置的颜色**」为实施前提，判据与真机回归清单见 **§5 A7 修复记录**。
  ⇒ 已落成 **§5 A7 修复记录**（含判据与回归清单，`2008a888`）。
  **默认轨的工程前提「保真修复 + 守卫测试」已满足（`2008a888` + 守卫 spec），不再是"待修"状态。**
- **真正的治本路线是 R3（cell 属性高亮）**：它同时消掉 span 碎片、每单元格查桶、trim 重建三项。
  但它在 DOM 上的收益上限 = 「deco 追平 stream」，而那个 **0.75× 只是未实证估算**（§2.0 锚点），
  本文只承认 **≤ 1.0×**；「R3 在 WebGL 上收益最大」这句**在本机 SwiftShader 下前提不成立**
  （WebGL 本身就是 DOM 的 ≥4.5 倍 CPU），**只有真 GPU 才谈得上**——
  GPU 相关判断一律引 `doc/highlight-route-decision.md` §1/§4-6，本文不另给结论。

---

## 1. 结论表

| 路线 | 机制一句话 | 预期收益（相对现状） | 工作量 | 风险 | 可逆性 | 一句话判断 |
|---|---|---|---|---|---|---|
| **A** stream 继续优化 | 少做字符串活、少切 SGR | **已实测封路**：addon 侧天花板 **0.19–0.30s/60s（1.0–1.8%）**；5 个开关对「染色区/行」零影响 → S1 +16.49s → ≈+16.2s | 小（A/B 已完成） | 低 | 完全可逆 | **决策：删 4 个无效 flag；保真缺陷已 A7 整体修（`2008a888`，23/23 全绿），禁止只转正 `39m`** |
| **B** 运行时私有补丁 | 影子 getter + 换 `_lineCache` 方法 | 乐观：S1 +36.7→+25s 上下、S4 935→400ms 上下（**推断，无实测**）；**补不到 span 碎片** | 中（~110 LOC + 探针/降级） | **中高**：依赖无字段的实例、依赖字段名、与搜索 addon 抢同一服务 | 好（保存 descriptor 还原） | **不做产品路线；做实验装置** |
| **C1** overlay 只画背景带 | 独立 canvas 画色带，xterm 无感 | 页内高亮 CPU 近零（**估计 ≤0.5ms/帧，全树 CPU 待校正**）；DOM 节点回落到 off 水平 | 中（~250 LOC） | 中：视觉变更需产品拍板；WebGL 下只能半透明叠在文字上 | 好（删 canvas 即还原） | **可选备胎**，等 D 结果再定 |
| **C2** overlay 重绘文字 | 在 canvas 上重画命中文字 | 同 C1，视觉"一致" | **大**（要重实现 selection/cursor/decoration/blink/DPR/字体度量） | **高**：错位、连字、抗锯齿、遮挡选择与搜索高亮 | 中 | **不做**（伪装的 renderer 重写） |
| **D** fork R2（视口刷新+trim） | 每帧 O(存活 N) → O(可见)，trim O(行数) → O(1) | 推断 S1 +36.7 → +22~28s；S4 935 → 200~500ms；**span 碎片仍在 ⇒ 单独做 D 连"追平"都到不了**（"追平"本身也还是估算，见 §2.0 锚点） | 中（~100 LOC 于 fork + 发布） | 中（reflow/alt-screen/DPR 回归面） | 中 | **决策：不做**（ROI；见 §0 D 三条理由）。分析保留作"若坚持转正"的最短路径 |
| **D2** fork：`!isDecorated` 合并 | 同装饰集的连续单元格允许合并 span | **deco span/行 18.6 → ~5，Layout/Recalc 回到 stream 量级**（= 追平；**`0.75×` 是未实证估算**，见 §2.0 锚点，本文只认 **≤1.0×**） | 中（~40 LOC） | **中高**：动最热函数 | 中 | **随 D 一并搁置**。注意「追平」本身也是**未实现前的估算**，不是结论 |
| **E** 换轨道/预算档位 | 少染命中 = 少 run = 少 span | 按 N 线性降（entries 125–327 → ~50，**2–4×**）；hybrid 另算 | **小**（纯配置 + 少量产品逻辑） | 低（视觉降级需告知用户） | 完全可逆 | **第一个上生产** |
| **F** 接受现状 | 默认 stream 不动；deco **保留为可选轨、默认不推荐**，设置页明示持续输出/满缓冲的风险 | 0 | 0 | 0 | — | **当前证据下的默认答案**；**前置「保真修复（A7 整体修，`2008a888`）+ 守卫测试」已满足（23/23 全绿）** |
| **R3**（治本，D 的升级项） | cell.fg 写属性，不再有装饰对象 | 消掉 trim/查桶/span 三项；DOM 下收益上限 = deco 追平 stream（`0.75×` 未实证）；WebGL 下机制上有效，但**本机 SwiftShader 前提不成立，真 GPU 未测** | 大（fork + buffer 语义） | 高 | 中 | **只有"deco 要做默认轨"才值得**（决策文档判「不做」） |

> ⚠️ **本表的 WebGL 列不要单独引用**：本机（SwiftShader 软件 GL）WebGL 是 DOM 的 **≥4.5 倍全树 CPU**、
> 12fps、98% 掉帧，旧口径「WebGL 更省 / WebGL 收益更大」的表述**已全部失效**，
> 一律以 `doc/highlight-route-decision.md` §1（进程树口径）为准，本表不重复其结论。

---

## 2. 逐路线机制分析

### 2.0 先立一块共同地板（后面所有路线都要对着它比）

xterm 的 DOM 渲染器把一行拆成 `<span>`，**只有"与上一个单元格颜色/属性完全一致"才允许合并**
（`src/browser/renderer/dom/DomRendererRowFactory.ts:196-233` 的合并条件链）。所以：

- **stream**：给命中插 SGR → 单元格 fg 变了 → 该处必然断一个 span。一行 3 条命中 = 1+3 个 span。
  压力报告 C3-1 计数：stream 41 行 **201 span（≈4.9/行）**。
- **deco**：`isDecorated` 为真时合并条件直接短路
  （`DomRendererRowFactory.ts:221` 的 `&& !isDecorated`，`:480` 的 join 同样短路）→
  **每个被装饰的单元格各自一个 span**，命中宽度 5–8 字符就是 5–8 个 span。
  压力报告 C3-1 计数：deco 41 行 **761 span（≈18.6/行）= 3.8×**。
- Layout/Recalc 的增量由「span 总数」决定，不由「谁产生的 span」决定：
  stream 增量 **Layout +5.55s / Recalc +3.32s**，deco **+8.91s / +8.83s**（压力报告 §4.1）。

> **推论 1（A 的天花板）**：A 的可控部分（addon JS）只有 **0.19–0.30s/60s**，
> 因为剩余成本是 xterm 解析 + DOM 渲染的固有开销。见 §2.1（**已校正**）。
> **推论 2（D/R3 的天花板）**：任何"给部分字符换色"的方案在 DOM 下的最好情况就是 stream 的
> span 结构（3 run/行）。**deco 的收益上限 = 「追平 stream」= ≤ 1.0×**（**注意：这是锚点，不是结论**，
> 见下方「锚点 0.75×」）。
> **推论 3（E 为什么性价比最高）**：只有减少"命中数量/run 数量"本身，才能低于这块地板。
>
> #### ⚠️ 锚点 `0.75×` —— 「deco 追平 stream」这句话的**唯一合法写法**
>
> 全库（`doc/*.md`）搜 `0.75` 原本**一处都没有**，「deco 追平 stream」在各文档里被写成了两种强度不同的说法，
> 混用会直接读错决策。这里把它钉死：
>
> | 写法 | 内容 | 证据状态 | 允许用途 |
> |---|---|---|---|
> | **① 机制上界** | D2 落地后 deco 的 span 结构 = stream 的结构 ⇒ **deco ≤ 1.0× stream** | **条件性**：D2 未实现、未实测 | 只能说"上限"，不能当排期依据 |
> | **② 乐观估算 `0.75×`** | deco 的每 span 成本只有 stream 的 **3/4**（比 stream 便宜 25%） | ❌ **未实证**：无推导链、无实测 | **只能标注为"未实证估算"**，**禁止当结论**、禁止用于"deco 转正"决策 |
>
> **为什么 `0.75×` 现在站不住**：能想到的唯一机制理由是「deco 不往字节流里插 SGR，省掉 xterm 解析这 6 个 SGR
> 的 Script 分量」。但按 §2.0 的分量反推：Script 只占 **71–91 / 530–630 ≈ 12–17%** ⇒ 最好也只有
> **≈0.83–0.88×**，距 0.75× 还差 8–13% 且**无出处**；同时 deco 侧还有反向项（每单元格 **2 次**查桶，D-4，
> 41×157×2 ≈ 12.9k 次 Map 查/帧）**没有被减掉**。两个方向都没测，所以 `0.75×` 是**净猜测**。
> ⇒ 判别实验见断言 **H-D5**（P1：D2 后的 deco vs 同轮 stream，比 µs/span）。**在该实验跑完之前，
> 所有文档只能写「≤1.0×（上限）」；写 `0.75×` 必须紧跟"未实证估算"四个字。**
>
> ✅ **本节已被实测证实（2026-11-21，工程师 S7）**，且比我的推断更精确：
> - **成本跟 span 数走，不跟 SGR 数走**：同样是 6 个 SGR，`0m` → `39m` 只差 **22µs/行**（噪声内）；
>   而把 3 个分离染色区并成 1 个（span 3→1）便宜 **1246µs/行**。
> - 每多一个染色 span：**Task +530～630µs/行**（Task 全口径，跨两轮稳定）。
>   分量（**必须分轮写，两轮不可混算**）：Layout+Recalc **236µs/span（R1）/ 300（R2）**，
>   Script **71（R1）/ 91（R2）**，其余 paint/composite + DOM 记账 ≈290–330µs/span。
>   （早期草稿把 `218/82/91` 当通用值——那是 **R2 单轮**的分量，与 R1 的 236 不同轮，混用会读乱。）
> - 一行 3 条命中 → DOM 上是 **6 个 span**（3 个染色段 + 3 个间隔段），与 201/41≈4.9 的计数一致。
> - 因此"共同地板"的准确表述有两级：
>   **① Task 全口径：地板 = 染色段数 × 530–630µs/行**（回答"总共多贵"）；
>   **② 其中排版部分：= 染色段数 × 236–300µs/行**（回答"多少比例在排版"）。
>   两者都与高亮器怎么写无关。**要低于它只能减少染色段数（E），不能减少成本本身。**
>
> ⚠️ **本节适用范围**：这条地板是 **DOM 渲染器的机制**（`.xterm-rows > span`）。
> WebGL 下没有 span，成本形态不同（attr run 重建 + 每单元格查桶），**且栅格化落在 `gpu-process`**，
> 页内 Task 完全看不见。因此 **§2.0 的推理不用于任何 DOM 与 WebGL 的横向比较**；
> 涉及两种 renderer 的结论一律等全进程树 CPU（见 §4.5）。

### 2.1 A · stream 继续优化：**已封路**（2026-11-21 实测校正）

**成本结构（三份独立证据一致）**

| 证据 | 结论 |
|---|---|
| 探针内自计时（包 `highlightChunk`，12000 次 write / 60s） | addon JS 合计 **186.6–303.5ms** |
| Node 微基准（同一语料） | `highlightChunk` **3.3–3.7µs/写**（扫描 1.14 / 拼装 ≈2.0 / 插 SGR 0.16 / 切分 0.13） |
| CPU 分项（`Performance.getMetrics`，三条控制档同形） | Layout+Recalc 占增量 **一半以上**；Script 只占 10–25%，**而 Script 里还包含 xterm 解析这 6 个 SGR 的成本** |

**关键换算**：即使把 addon JS **整体清零**，60s 窗口也只省 **0.19–0.30s = 1.0–1.8%**。
（对照：被放弃的目标 `≤ +8s` 需要省 8.5s，**差 28 倍**。）

**5 个候选全部落在噪声带内**，原因不是测不准，而是**结构上没有机会**：

| 候选 | µs/写（微基准，确定性） | 染色 span/行 | 结论 |
|---|---|---:|---|
| `noEscFastPath` | 3.18–3.33（**−0.23~−0.42µs**） | 3 | ❌ 微基准确定性 −3~5ms/60s，但**全树 18.9 CPU-s 面前不可辨**（页内 90.5 vs 93.2）→ **决策删除**（代码洁净 > 3ms） |
| `mergeRuns` | 3.37–4.89 | 3 | ❌ S1 语料 0 次合并机会。**Q5 追加（14 条语料确定性实测）**：合并前提是「两命中之间不允许有任何默认色字符」——真实密集形态 `ERROR ERROR`（空格）、`error,error`（逗号）、`fail:fail:`（冒号）、`ERROR connection refused: …` **全部 0 收益**（span 不变）；只有零间隔紧凑串（`ERRORERRORERROR` 3→1 span）与 `\r` 覆盖式进度行能合并 ⇒ **归类为病理行防御，默认关，不进清单** |
| `singleReset`（`39m`） | 3.46–3.97 | 3 | ⚠️ 性能噪声内，**但保真正确性上是必需项**（见 §0 F 的前提） |
| `lineCache` | 5.78–7.17（**+65%~+92%**） | 3 | ❌ 行行不同的日志上确定变慢；只在"8 种重复行"语料上是 −68~−75%。**决策删除** |
| `prefilter` | 3.30–4.06 | 3 | ❌ 噪声内（S1 每行都有命中，预筛必然命中）。**决策删除** |
| 全开 | 6.29–6.31（**+68%~+92%**） | 3 | ❌ 确定变慢，且组合档增量是最差的一档 |

> **没有任何候选把「染色 span/行」从 3 降下来。** 这就是"封路"的充要证据：
> 成本驱动量没被碰过，所以 Task 不可能动。

**修正后的结论**
- A 的天花板：**+16.49s → ≈ +16.2–16.3s（−1~2%）**。我上一版的 `+13.0s（−21%）` **作废**
  （那个数字假设"扫描成本可降到 0"，实际我们只控制 Script 的 6–9%，其余是 xterm 固有成本）。
- 帧健康度不会改善（也没必要）：帧 p95 = 16.8ms = 基线。
- **"stream 当默认轨"用帧指标回答：现在就可以**；它的短板是 CPU 占用（65.8% 主线程），
  而这个短板**已经无法再优化**——要降只能降染色段数（= E 路线 / 产品级降级）。

> 📌 **方法论警告（比 A 的结论更重要）**：这套 S1 口径的「轨 − off」**重复性约 ±5s**
> （两个完全相同的控制档：20.36s vs 10.36s，差 **10.0s**；off 基线在 21.9–30.3s 之间漂）。
> 原因：`stream − off` 是两个独立 80s 窗口做差，把两边各自的漂移都放大进差值。
> **凡阈值 < 10s 的「S1 Task 增量」判据都不可判定**，必须换成确定性量
> （染色 span/行 + µs/span 系数）或 ≥4 轮配对中位。这条已写进断言清单 H-X4。

### 2.2 B · 运行时私有 API 补丁（不 fork）：可达性实测

逐个对象核实（源码 + 打包产物双查，`lib/xterm.js` 未混淆属性名）：

| 对象 | 路径 | 可达? | 证据 |
|---|---|---|---|
| `_core` | `term._core` | ✅ | `src/browser/public/Terminal.ts:26,35`；产物中 `get onBell(){return this._core.onBell}` 等 86 处 |
| decoration 服务 | `term._core._decorationService` | ✅ | `CoreBrowserTerminal.ts:176` 赋值；产物 `this._decorationService=s` |
| 服务上的行索引 | `..._decorationService._lineCache` | ✅ | `DecorationService.ts:30`；产物 `_lineCache` 8 处 |
| 行索引内部 Map | `..._lineCache._decorationsByLine` | ✅ | `DecorationService.ts:123`；产物 16 处 |
| 渲染服务 / 渲染器实例 | `_core._renderService._renderer.value` | ✅ | `RenderService.ts:28`（`MutableDisposable`） |
| DOM 行工厂 | `..._renderer.value._rowFactory` | ✅ | `DomRenderer.ts:40,96`；产物 `_rowFactory` 5 处 |
| **decoration 渲染器实例** | `BufferDecorationRenderer` | ❌ **本版本不可达** | `CoreBrowserTerminal.ts:617`：`this._register(this._instantiationService.createInstance(BufferDecorationRenderer, this.screenElement))` —— **返回值没有存字段**；它对外的两个接口也都是箭头闭包（`onRenderedViewportChange` 订阅 `:31`、`addRefreshCallback` `:52`），拿不到 `this`。能看到的只有副作用 DOM `.xterm-decoration-container`（`:27-29`）。也未注册为 `_instantiationService` 的 service（只有 `IDecorationService` 被 setService，`:177`） |

**这一条决定了 B 的边界**：任务书里 B 想做的三件事里，只有一件能做——

| B 的子项 | 可行? | 说明 |
|---|---|---|
| 只刷视口行 | ⚠️ **半可行**：不能改 `_doRefreshDecorations`，但可以**在服务实例上影子化 `decorations` getter**，让它的 `for` 循环只拿到要刷的装饰 | `BufferDecorationRenderer.ts:59` 读的就是 `this._decorationService.decorations`；getter 定义在 `DecorationService.prototype`（`:37`），实例上 `defineProperty` 可覆盖 |
| 值未变不写 style | ❌ **不可行**（要实例）。**而且收益接近零**：Chromium 对**写入相同 CSS 值**不产生样式失效，去掉的只是几次 JS 属性赋值 | `_refreshStyle`（`:91-120`）每帧写 `display/width/height/top/lineHeight` |
| trim 改 offset | ✅ **可行**：`cache._handleBufferLinesTrim = fn` 直接替换实例方法 | `attachToBufferLines`（`:150-156`）用箭头闭包 `amount => this._handleBufferLinesTrim(amount)`，运行时按属性名查 → 替换生效 |

**最小补丁形态（估计 ~110 LOC，独立文件 `src/client/components/terminal/xterm-internals-patch.js`）**

1. **标记自己的装饰**：包装 `decorationService.registerDecoration`（实例方法），给本 addon 返回的
   decoration 打 `__hlTag = true`。~15 LOC。**没有这一步就不安全**——见下面"坑 1"。
2. **影子 `decorations` getter**（~30 LOC）：`yield` 规则 =
   - 非本 addon 的装饰（搜索高亮、以后可能有的 shell integration）**永远全量 yield**；
   - 本 addon 的装饰：在视口±padding 内 **或** `decoration.element && element.style.display !== 'none'`
     （必须包含"上一帧还显示着、这一帧滚出视口"的那一批，否则它们不会被执行 `display:none` →
     **残影**）。
3. **替 `_handleBufferLinesTrim`**（~40 LOC）：trim 只累加 `_trimOffset`，读桶时 `line + _trimOffset`；
   另需同步 `_indexedStartLine`（fork 的 `_removeFromLineBuckets` 依赖它，`:179-195`）。
   ⚠️ 与 fork 已有的 `_applyBufferLinesInsert/Delete`（`:262`/`:301`）共用一套 key 空间，
   插入/删除必须换算坐标，**这是 B 里最容易写错的地方**。
4. **探测 + 降级**（~40 LOC）：activate 时按鸭子类型探测（`_decorationService` 有 `registerDecoration`
   与 `_lineCache`、`_lineCache` 有 `getDecorationsOnLine` 与 `_handleBufferLinesTrim`），
   任一不满足 → **不打补丁**，置 `patchState='absent'`，`console.warn` + 打点。
   打完补丁后再做一次**行为自检**：注册一个视口外 1 行的临时装饰 → 强制一帧 → 断言
   `.xterm-decoration-container` 的子节点数**没有增加** → dispose。任一步抛错或断言失败 →
   还原全部 descriptor、清空已注册装饰、置 `patchState='reverted'`。

**B 的坑（按危险度排序）**

1. **坑 1 · 与搜索 addon 抢同一个服务**：`@xterm/addon-search` 的 `DecorationManager` 也用
   `registerDecoration` 做高亮，并**带 `overviewRulerOptions`**（见 `addon-search/lib/addon-search.js`
   的 `_createResultDecorations`）。一旦被我们的视口过滤掉，会出现
   「搜索高亮不刷新」或「概览标尺条丢标记」——**这是会把搜索功能弄坏的那类 bug**（步骤 1 的
   `__hlTag` 就是为此）。
2. **坑 2 · `decorations` getter 还有第二个消费者**：`OverviewRulerRenderer._doRefresh`（`:167`）
   也遍历 `decorations`。只要有任何装饰带 `overviewRulerOptions`（搜索就有），概览标尺渲染器就会被
   创建（`CoreBrowserTerminal.ts:639`）。过滤规则必须放行它们。
3. **坑 3 · 静默半瘫**：补丁生效但行为变了（例如 trim 后残影、可点击区域错位），没有任何断言会报。
   必须把"自检 + 打点 + 可观测状态"作为交付的一部分，不能只交补丁。
4. **坑 4 · xterm 升级即失效**：字段名在产物里确实保留了（`_doRefreshDecorations`、`_lineCache`、
   `_decorationsByLine` 都能 grep 到），但这是**当前构建的巧合**，不是契约。升 `@electerm/xterm`
   必须重跑自检。

**判据（能测）**：B 上线后 S4 满缓冲 deco 页内应为 **1182.4ms → ≤ 400ms**（trim 项占大头），
S1 deco 增量 **+36.71s → +25s 上下**。若 S1 改善 < 15% → **B 判定无效，直接转 D**。

### 2.3 C · 自绘 overlay（不 fork）

**结构可行性（已核实）**：`.xterm-screen` 是 `position: relative`（`css/xterm.css:108-110`），
子节点顺序为 `rows / selection / helpers / decoration-container`（DOM 渲染器 `DomRenderer.ts:99-100`，
helpers 与 decoration 由各自组件 append）。我们自己 append 一个 canvas 即可定位。

| 维度 | C1（只画背景色带） | C2（重绘文字） |
|---|---|---|
| 实现 | 41 行 × 命中数 次 `fillRect` | 每命中再 `fillText`，且**必须先不透明覆盖原文** |
| 每帧成本（估计） | 123 次 `fillRect` ≈ **0.2–0.5ms/帧** | +123 次 `fillText`（10–20µs/次）≈ **1.2–2.5ms/帧** |
| DOM 节点 | 0（不新增） | 0 |
| 视觉 | **≠ 现状**（现在是 fg 染色，这是背景带） | 目标"一致"，实际必然有差（抗锯齿/字重/亚像素） |
| 遮挡冲突 | 必须插在 `.xterm-rows` **之前**（在文字下面）；选择层 `.xterm-selection`、搜索装饰（z-index 6/7）都在上面 → **不冲突** | 必须**盖在上面**且不透明 → **遮挡选择、光标、搜索高亮、decoration 边框**；要"视觉一致"就得自己重画全部 |
| WebGL | **失效**：WebGL 的 canvas 本身不透明，画在下面的 canvas 看不见；画在上面就只能半透明 → 文字被染色（视觉又变了） | 同上，但至少是"覆盖品" |
| 滚动/回滚/reflow | 无状态，每帧按 `viewportY` 重算 → **天然正确**（这是 C1 最大优点） | 同 C1，但重绘内容依赖 cell 文本读取，成本 ×10 |
| 缩放 / DPR | canvas 需 `cssSize × devicePixelRatio`；DPR 变化要重建位图 | 同 C1 + 字形亚像素对齐随 DPR 变，**列漂移会在行尾累积** |
| 选择/搜索高亮 | 不冲突 | 冲突（见上） |
| 单元格度量来源 | **必须读私有** `_core._renderService.dimensions.css.cell`（公共 API 没有）；退化方案是量 `.xterm-rows > div` 高度 + `letterSpacing`，WebGL 下无量可取 | 同 C1，且度量误差直接表现为错位 |
| 连字 | 不受影响（不改文字） | **有影响**：canvas 会按字体默认特性整形，等宽列宽假设失效 |

**结论**
- **C1 是一个合法的"零引擎成本"备胎**，但它是**产品视觉变更**（fg 染色 → 背景带），
  而且 WebGL 下做不到。它不是"改引擎"，是"换视觉语言"，应该按产品决策走，不按性能决策走。
- **C2 不做**。理由不是"风险高"，而是**它的本质是"把 renderer 重写到 canvas 上"**：
  要视觉一致就得自己实现 selection / cursor / blink / decoration 边框 / 搜索高亮 / DPR / 字体度量，
  这些恰好是 renderer 的全部内容。做出来就等于在 addon 里 fork 了一个 renderer，
  却拿不到 fork 的回归保障（我们有压力探针，addon 里没有）。
- **顺带纠正一个可能的误解**：C 的卖点是"不 fork"，但它**仍然依赖私有字段**
  （`_core._renderService.dimensions`）。所以"不 fork"在这里并不等于"不吃私有 API 风险"。

### 2.4 D · 既有 fork 小补丁（R2）：改哪几个函数、为什么必须加 D2

**三个成本项，分别落在三处代码**（这就是"deco 为什么比 stream 贵 2.23×"的完整归因）：

| # | 成本项 | 代码位置 | 现状 | S1 归因（推断） |
|---|---|---|---|---|
| D-1 | 每帧遍历**全部**存活装饰（含视口外），每个都写 5 个 style + fire `onRender` | `BufferDecorationRenderer.ts:58-63` → `_refreshStyle:91-120` | O(N)，N=125–327 | 掉帧 891 的主体；份额未知 |
| D-2 | **span 碎片**：`isDecorated` 打断合并 | `DomRendererRowFactory.ts:171-174`（每 cell 一次查桶）、`:221`、`:480` | 18.6 span/行 vs stream 4.9 | **Layout +3.36s / Recalc +5.51s 的差额来源** |
| D-3 | 每次 trim **整表重建** + 全量 `_indexedStartLine -= amount` | `DecorationService.ts:216-237` | O(索引行 + 装饰数)/trim；满缓冲时**每写一行 trim 一次** | S4 满缓冲 **1182.4ms**（净高亮 7.77×，新测）的主嫌疑 |
| （D-4） | 每单元格 **2 次** `forEachDecorationAtCell`（`isDecorated` + 颜色覆盖） | `DomRendererRowFactory.ts:172,370`；WebGL 在 `addon-webgl` 里 | 41×157×2 ≈ **12.9k 次 Map 查/帧** | Script +7.26s（deco）的一部分 |

**任务书给的 R2 只覆盖 D-1 与 D-3。D-2 不在里面——而 D-2 是 deco 与 stream 差距的主要来源。**
所以 D 必须拆成：

#### D1（= 原 R2，必须做）
1. `BufferDecorationRenderer._doRefreshDecorations()`（`:58-63`）：改为
   `for (let r = ydisp - pad; r < ydisp + rows + pad; r++)` 取该行桶；为空则跳过。
   需要给 `IDecorationService` 加一个 `getDecorationsOnLine(line)`（`_lineCache` 已有，`:146`，
   只是服务没暴露）→ **fork 内 ~25 LOC**。
2. 值未变不写 style（`:91-120`）：在 `Decoration` 上缓存 `_lastRenderKey`
   （line/x/cellW/cellH/altBuffer/display），相同则只 fire `onRender` 不动 style。**~20 LOC**。
   ⚠️ 见 §2.2：同值 CSS 写入本来就不触发样式失效，**这一项收益可能接近 0**，不要为它单独排期，
   但要顺手做（它可以防止 `_refreshXPosition` 在 dimensions 变时漏刷）。
3. `DecorationLineCache._handleBufferLinesTrim`（`:216-237`）：改 `_lineOffset` 增量，
   `getDecorationsOnLine(line)` 里 `line + _lineOffset`；`_applyBufferLinesInsert/Delete` 换算坐标。
   **~40 LOC**（比 B 的同类改动安全，因为在 fork 里可以同时改读侧）。

#### D2（本次评估新增，强烈建议）
4. `DomRendererRowFactory`：把"装饰单元格不可合并"改成"**装饰集相同即可合并**"。
   做法：给每个 cell 算一个轻量签名（该行桶里命中的 `decorationId + x + width` 的最左/最右覆盖，
   或直接累加 hash），合并条件从 `&& !isDecorated` 改成 `&& decoKey === oldDecoKey`；
   `:480` 的 join 同理。**~40 LOC**。
   - 预期：deco span/行 **18.6 → ~4.9**（= stream 水平）→ Layout/Recalc 增量回落到 stream 量级
     → S1 deco 增量从 +36.71s 掉到 **+14~18s**（= span 那一份降到 stream 水平，剩下 D-1/D-3/D-4）。
     这是**唯一"看得见"的量**（span 数可精确计数）；"deco 追平/便宜到 0.75× stream"是**上层估算**，
     按 §2.0「锚点 0.75×」处理：**只承认 ≤1.0×（上限），0.75× 必须带"未实证"**。
   - 风险：**这是全项目最热的函数**（每帧 41 行 × 157 cell）。回归面见下。
5. **D-4（可选，收益中等）**：`forEachDecorationAtCell`（`:100-112`）在
   「本行桶为空」时立刻返回（现在已经如此），但桶非空时对每个 cell 都做 `options` 读。
   可在行级别预计算"命中列区间有序数组 + 二分"，把 per-cell 从 O(bucket) 降到 O(log)。**~30 LOC**。

**回归面（必须逐条过）**：reflow（`__resize` 触发 reflow → 行重建后 `_indexedStartLine` 是否仍对）、
alt-screen 切换（`_altBufferIsActive` 时 decoration 该隐藏）、normal↔alt buffer 切换
（`attachToBufferLines` 重新挂监听，`:48-51`）、resize、DPR 变化（`_queueRefresh` on `onDprChange`，`:36`）、
选择区（`!isDecorated` 的 join 短路去掉后，宽字符/连字/选中态合并是否走样）、
搜索高亮（它是 deck 的另一个消费者，会同时被 D1 的视口循环影响 —— **搜索的视口外标记必须仍被
清理**，见"坑 3"）。

**「效果未知」怎么用现有探针降低不确定性（这是本节的落地部分）**

| 实验 | 怎么做 | 现有资产 | 判读 |
|---|---|---|---|
| ~~**T0（重跑）**~~ ✅ **已完成（由 qa-cpu 在 `a1e74154` 之后重跑）** | 结论：退化仍在且同量级（页内 4.43× / 3.84×，净 7.77×，整树 ≥4×）⇒ **D-3 的嫌疑成立，旧数据方向正确**；但**这恰好也说明 `a1e74154` 不是那个修复**，要修得动真代码 | `self-test/2026-11-20-cpu-budget-shots/` | — |
| **T1（1 小时）** | 统计 S4 满缓冲窗口内的 `registerDecoration` / `decoration.dispose` 次数 | 用 B 的"包装 `registerDecoration`"能力（**不需要打补丁，只是计数**），加到探针里 | 若 ≈ 2000 次/2000 行 → 装饰 churn 是 935ms 的主因（D1-3 有效）；若 ≈ 几十次 → churn 小，935ms 主要来自 span 碎片+重绘（**那 D2 就是唯一有效项**） |
| **T2（1 小时）** | 用终端自带 SGR 写"3 run/行"的语料、**不开高亮**，测 Layout/Recalc | 探针加一个 `track=precolored` 档（只改语料生成器，不改产品源码） | 若 ≈ stream 的 +8.87s → **§2.0 的共同地板成立**，A 的天花板 = +13s 被证实；若明显更低 → 我们的 SGR 注入有额外开销（如每命中 reset），A 还有空间 |
| **T3（半天）** | 把 D1+D2 在 fork 里做成一个可回滚分支，跑 S1/S4/S3 三档 | 现有探针全套（47 条判据） | 判据见 §3 |

### 2.5 E · 换轨道策略（不改引擎）

**为什么 E 值得第一个上**：共同地板由"run 数"决定，而 E 直接改 run 数。

| 子策略 | 机制 | 预期 | 风险 |
|---|---|---|---|
| **E1 收紧 deco 预算**（`decoMaxEntries` 300 → 60、`decoPerRowCap` 64 → 8、`decoTailRows` 16 → 4） | 全是 `keyword-limits.js:31-39` 的**配置项**，无代码改动 | N 125–327 → ~50 ⇒ D-1/D-3/D-4 都按比例降（**2–4×**），但**D-2 的 span 碎片不减**（装饰单元格数变了才减） | 上滚回看会掉色；与既有断言"上滚不掉色"冲突，需 QA 用 X08b 回归 |
| **E2 只染尾部 N 行** | deco 已有 `decoTailRows`/`_computeWindow`（`decoration-highlight-addon.js:280-311`），把 `segments` 限定为尾部 | 同上，且**非视口的历史区完全不注册** → 内存与节点数直接落地 | 用户上滚看不到染色（语义降级，需设置项说明） |
| **E3 按关键字数量分级** | `activeKeywords` 数量 > 阈值时自动降级（只保留 signal 级/signal 色） | run 数直接减半 | 需要产品定义"signal 级" |
| **E4 hybrid（高吞吐自动切 stream、空闲切 deco）** | `highlight-track-controller.js:switchHighlightAddon` 已有完整切轨编排（含 token 防竞态） | 理论上两头好处都拿 | **切轨代价 30.9–91.2ms 页内**（压力报告 §3-B、C2-4）。在 200 行/s 场景每几秒切一次 = 每几秒一次可见 hitch。**只在"事件驱动、极低频"时才可行**（例如 drain 完成后静置 500ms 再切） |
| **E5 用户可选"高亮预算档位"** | 把 E1/E2 暴露成三档（性能优先/均衡/完整） | 把降级决策交给用户，避免我们猜 | 需要 UI + 文档；容易变成"用户永远选完整档" |

**判据（注意：改用确定性量）**：E1+E2 落地后，**deco 的染色段数/行**应随窗口内被装饰单元格数
近似线性下降（这是可精确计数的），而 S1 Task 只能作旁证（噪声 ±5s）。hybrid（E4）的硬门禁：
**切换期间不得出现可见闪烁**（同帧主题色像素差 < 5%），且切换频率上限 1 次/10s。
若做不到 → **hybrid kill**，只保留 E1/E2。

> **决策口径**：`doc/highlight-route-decision.md` 把 E 归为「**待定**（需产品定义可接受的降级）」。
> 本评估的建议不变：**E 是唯一能低于共同地板的路线，且零引擎风险**——只是它的上限由产品决定，
> 不由工程决定。若产品不接受任何视觉降级，那 F 就是终局，E 永不启用。

### 2.6 F · 接受现状

**在什么条件下这是最优解**（写清楚，方便以后复盘）：

1. 产品接受"默认 stream"：stream 的帧健康度已经等于基线（59.3–59.9fps，掉帧 0.98% vs off 0.14%），
   短板只是 CPU 占用（全树 +18.9 CPU-s / 60s = +16.6%，约 0.33 核），而 200 行/s 持续 60s
   已经是压力上限（真实终端里属于洪水）；
2. **deco 保留为可选轨，默认不推荐；设置页明示「持续输出/满缓冲」的风险**
   （具体形态：不做默认轨、不做自动推荐、不给"已修"表述 —— `a1e74154` 之后满缓冲退化仍在，
   页内 4.43×（r1）/ 3.84×（r2）／净 7.77×／整树 ≥4×；**数学上要追平 stream 需 3.2× 净硬件下降，实测无迹**，
   所以文案只能写"风险提示"，不能写"已优化"）；
3. 不再为 deco 投入 fork 工程，直到出现"必须字节零污染"的硬需求（例如用户明确要求
   不往字节流里插 SGR，用于 `tee` 日志或字节级比对）。

**F 的成立还依赖一个前置条件（写死，否则"默认 stream"不成立；现已满足）**：
> **保真修复 + 守卫测试。** 修复前每条命中 `\u001b[0m` 会清掉应用设的 bold/underline/bg，
> 并且（即使换 `39m`）应用设的 fg 仍会丢。这不是"可选优化"，是**会改变用户实际观感的正确性缺陷**。
> 已按 A7 整体修（B-lite）修复合入 `2008a888`（见 **§5 A7 修复记录**，`doc/highlight-testing-log.md` §5：23/23 全绿）——**禁止只把 `39m` 转正**；
> 守卫测试已落地（`@xterm/headless` 读 cell 属性 + 单测锁住 fg/属性断言），
> 否则下次改动会静默退化。**"stream 现在就能当默认"在"帧指标"与"保真"两个维度都已成立（保真侧由 `2008a888` + 守卫 spec 锁定）。**

一旦 (3) 成立，**直接跳 R3**，不要再走 D（因为 D 在 WebGL 下几乎无效，见下）。

### 2.7 D 的升级项 R3：为什么它"治本"但仍受共同地板约束

`cell.fg` 是 32 位字段（`Attributes.CM_RGB | RGB_MASK`），写入 O(1)，渲染器本来就要读它
（`DomRendererRowFactory.ts:351` 的 `cell.getFgColor()`）。所以 R3 消掉的是
**对象图 / trim 索引 / 每帧样式写 / 每单元格查桶**，不是"颜色 run"。

- **DOM**：命中单元格 fg 与默认色不同 → 仍然断 span → span/行 ≈ stream 的 4.9。
  ⇒ **R3 在 DOM 下的 S1 大约等于 stream（+16.2s 量级），不是机制对照里写的 +3s。**
  ⚠️ 旧写法的 `+13~16s` 里的 13 已作废（§2.1 校正后 A 的天花板是 +16.2s）。
  另外「R3 在 DOM 下"等于 stream"」本身也是**估算**（R3 未实现），`0.75×` 更只是**未实证估算**（§2.0 锚点）。
  那一处需要修正：`doc/highlight-windterm-vs-electerm-route.md` §4 R3 的"≤ +3s"只对
  **WebGL / 原生自绘 renderer** 成立。
- **WebGL**：每单元格查桶发生在 `@xterm/addon-webgl`（**上游包，不是我们的 fork**，
  `package.json:81` 是 `0.20.0-beta.291`）⇒ **D 系列对 WebGL 的 D-2/D-4 完全无效**，
  只有 R3 能消掉它。这是"D 值不值得"的一个关键分叉：**如果默认渲染器是 WebGL，D 的收益要打折。**

---

## 3. 推荐路径与决策树

```mermaid
graph TD
  S["现状：默认 stream<br/>deco 2.23× / 7.77×（净）/ 3.2×"] --> T0["T0 已完成（qa-cpu 在 a1e74154 之后重跑）<br/>退化仍在 → 旧数据方向正确"]
  T0 --> Q0{"S4 deco 增量<br/>是否 ≤ 200ms？"}
  Q0 -->|"是（退化已消失）"| E12["E1/E2 收紧 deco 预算<br/>（零引擎风险，1 天）"]
  Q0 -->|"否，仍 ≈ 935ms"| T1["T1 装饰 churn 计数 + T2 同 run 数判别<br/>（1 天，只加探针）"]
  T1 --> Q1{"churn 次数 ≈ 2000？"}
  Q1 -->|"是"| D1["D1：视口刷新 + trim O(1)<br/>（fork ~85 LOC）"]
  Q1 -->|"否（碎片为主）"| D2["D2：!isDecorated 合并<br/>（fork ~40 LOC）"]
  E12 --> M1{"S1 deco 双口径达标？<br/>页内 ≤+33s / 全树 ≤+22 CPU-s<br/>（两口径差 1.5×）<br/>且 S4-C4-3 ≤2×（仅 DOM）"}
  D1 --> M1
  D2 --> M1
  M1 -->|"达标"| SHIP["deco 转正为可选平权项（默认仍 stream）<br/>「追平 / 0.75×」是估算，不是转正理由"]
  M1 -->|"不达标"| Q2{"默认渲染器是 WebGL？"}
  Q2 -->|"是"| R3["R3：cell 属性高亮<br/>（机制上唯一能救 WebGL 的路）<br/>本机 SwiftShader 前提不成立，真 GPU 待测"]
  Q2 -->|"否"| F["F：默认 stream 不动<br/>deco 保留为可选轨、默认不推荐<br/>设置页明示持续输出/满缓冲的风险"]
  F --> E["E1/E2 仍要上（唯一能突破共同地板）"]
  A["A：stream 优化（已封路，1.0–1.8%）"] --> FLOOR["共同地板 = 染色 span 数 × 530–630µs/行<br/>（A 与 deco 的下界；旧「+13s/60s」已作废）"]
  A --> A7["A7 保真缺陷：已整体修（B-lite）<br/>`2008a888`，23/23 全绿（§5）"]
```

### 3.1 顺序与理由

| 步骤 | 做什么 | 为什么排在这 | 成本 |
|---|---|---|---|
| **0（已结束）** | ~~**A** 收尾~~ → **A 已封路**（实测 1.0–1.8% 天花板）。收尾只有两件事：① **删** `noEscFastPath`（曾想保留它的 −3~5ms/60s，在全树 +18.9 CPU-s 面前不可辨 ⇒ 代码洁净优先）；② **A7 保真缺陷已整体修（B-lite）**（`2008a888`，`doc/highlight-testing-log.md` §5：23/23 全绿；**禁止只把 `39m` 转正**）——见 **§5 A7 修复记录** | 5 个候选全部实测完毕，结构上没有机会；A7 是正确性缺陷不是性能项，已按"高亮不得改变应用颜色"契约定级并修复 | **已合入**（原估 1–1.5 天） |
| **1** | **E1/E2**（收紧 deco 预算 + 只染尾部） | 零引擎风险、直接减少染色段数、当天可验证 | 1 天 |
| ~~**2**~~ | ~~**T0 重跑**~~ → ✅ **已由 qa-cpu 覆盖**：`a1e74154` 之后退化仍在（满缓冲页内 266.8→1182.4ms = 4.43×（r2 独立复测 3.84×），**净高亮 7.77×**，整树 ≥4×；同场景 off 0.72×、stream 0.65×）⇒ **旧数据方向正确，S4 数字以新测为准，T0 不必再跑** | — | 已省 40 min |
| **3** | ~~T1/T2 判别~~ → **T2 已闭合**（S7 实测：成本跟 span 数走）；只剩 **T1**（churn 计数）用来决定"D 若做，D1 还是 D2 是主项" | 若不打算做 D，T1 也可省 | 半天 |
| ~~**4**~~ | ~~D1 + D2~~ → **决策不做**（ROI，见 §0 D）。保留分析作备选 | — | — |
| **5** | 若真机 GPU 上 WebGL 表现反转，且要 deco 转正 → **R3** | 本机 WebGL 5× CPU / 12fps，前提不成立；真 GPU 待测 | 2–3 周 |
| **不做** | **B 作为产品路线**（只作为 T1 的实验装置）；**C2**；**E4 hybrid**（除非能证明无闪烁） | 见 §2 | — |

### 3.2 kill criteria（写死，避免"再调一版"）

| 路线 | Kill 条件 | 触发后 |
|---|---|---|
| A | **已触发（2026-11-21）**：5 个候选 + 组合档 A/B 实测全在噪声带内，addon 侧天花板 0.19–0.30s（1.0–1.8%） | **A 收工**：删 4 个无效 flag；保真缺陷已 **A7 整体修（§5，`2008a888`，23/23 全绿）**，**不得单独发布 `39m`**；剩余性能问题转 E |
| B | 探测失败率 > 0（任一次 activate 探不到对象）**或** 自检断言不过 **或** 出现一次搜索/概览标尺回归 | 立即移除 B（还原 descriptor + 删文件），D 照常做 |
| C1 | 产品不接受"背景带"视觉，**或** WebGL 下无法做到不遮挡 | 不做 |
| C2 | **无条件 kill**（需重实现 renderer） | — |
| D1+D2 | 若 S1 deco 增量 > +28s（改善 <25%）**或** S4 仍 > 2× 门禁 | 停 D，评估 R3 或直接 F |
| E1/E2 | 若"上滚回看染色"的回归用例无法在预算内通过 | 只保留 E2（尾部），放弃 E1 的全局限缩 |
| E4 hybrid | 切换出现可见闪烁（同帧主题色像素差 ≥ 5%）或需要 >1 次/10s 切换 | kill hybrid，保留 E1/E2 |
| R3 | 若 reflow/alt-screen 的 cell 属性还原出现任何一次色彩残留（颜色回到不该回的行） | 回滚到 D 分支 |

### 3.3 验收判据（全部可被现有探针测）

> ⚠️ **口径修正（2026-11-21）**：S1 的「轨 − off」Task 增量**重复性差 ±5s**（两个完全相同的
> 控制档差 10.0s，见 §2.1 警告）。因此下表里凡是 S1 Task 增量的判据，**都必须满足以下之一**：
> ① 改善幅度 ≥ 3× 噪声（≥15s）；② 改为确定性量（染色 span/行 + µs/span 系数）；③ ≥4 轮配对中位。
> 否则判据本身不可判定——这不是"跑久一点"能解决的。

| 项 | 判据 | 现状 | 探针 / 判定方式 |
|---|---|---|---|
| S1 deco 高亮增量 | **必须双口径写，不能只写一个数**（两者差 **1.5×**，只写"+20s"会被两种口径读成相反结论）：<br>① **页内 Task**：≤ **+33.0s**（现 +32.4s r1 / +31.9s r2）<br>② **全树 CPU**：≤ **+22.0 CPU-s**（现 +21.3 r1 / +20.9 r2）<br>**且** ≥4 轮配对中位（单轮差异 <10s 一律不可判定，见 H-X4） | +36.71s（页内，旧口径） | `QA_SCENARIOS=S1 QA_TRACKS=deco,stream,off`；字段 `s1_deco_delta_task_s` / `s1_deco_delta_tree_cpu_s` |
| S1 deco 掉帧 | ≤ **100**（基线 3 的 ~30× 以内） | 891 | 同上（帧采样段，确定性计数） |
| S4 满缓冲追加（比值门禁） | C4-3 **PASS**（≤ 未满 2×）。⚠️ **本条只在 DOM 有判别力**：WebGL 上同场景是 **1.99×（压线 PASS）**，gpu 巨量基线把退化淹没了 ⇒ **WebGL 轮给的是假 PASS** | **4.43× FAIL**（DOM；r2 独立复测 3.84×；净高亮 **7.77×**，整树 **≥4×**——口径见 §4.5 注 4） | `QA_SCENARIOS=S4`（**DOM only**）；同场景 off 0.72× / stream 0.65× |
| S4 满缓冲 deco 页内耗时 | ≤ **400ms**（现 1182.4ms，未满 266.8ms） | 1182.4ms（r1）／749.5ms（r2） | 同上（单轮可判定：改善 ≫ 噪声） |
| S3 5tab DOM 节点 | **不增长**（保持 ≤ 5683；D 只降 CPU 不降内存） | 5683 | `QA_SCENARIOS=S3`（确定性计数）。⚠️ **本轮未复核**（qa-cpu 的采样范围只到 S1/S4），现状值来自旧轮 |
| **deco 专属**：染色 span/行 | ≤ **6.0**（现 18.6；stream 恒 3/行） | 18.6 | `__activeSpans()`（**确定性，首选判据**）。
⚠️ 它是 **deco 的判据，不是 stream 的**——stream 侧 5 个开关全不动它（恒 3）；**且本轮未复核**（范围只到 S1/S4） |
| **deco 专属**：每 span 成本 | 与 stream 的 µs/span 系数差 < 20%（用 S7 口径，不看 S1 Task） | stream 530–630µs/span | S7 两档对照（确定性） |
| S2 大流端到端 | deco ≤ **1.5× stream**（现 3.2×），drain ≤ **1s**（现 11.28s） | 16.1s vs 4.96s | `QA_SCENARIOS=S2` |
| 着色正确性 | C3-1/C4-1 三色齐全（DOM span computed color + WebGL 像素）**不得回归** | PASS | 同上 |
| **stream 保真 · 属性**（A7a） | 应用设 `\x1b[1;4;44m` 后，命中行后续文本的 `bold/underline/bg` 保持不变 | **修复前 FAIL**（`0m` 全清）→ **已 PASS**（`2008a888`，测试日志 §5：23/23 全绿） | `@xterm/headless` 读 cell 属性 |
| **stream 保真 · fg**（A7b） | 应用整行设 `\x1b[36m` 后，命中后的 `tail` 字符 **仍是 cyan** | **修复前 FAIL，且 `39m` 也修不了**（fg 回默认）→ **已 PASS**（`2008a888`，23/23 全绿） | 同上（输入 `\x1b[36mERROR tail-cyan`） |
| **A7 发布门（新增）** | **a/b 必须同批交付**：只通过 a 而 b 仍 FAIL 的构建**不得发布**（半修比不修更糟） | **已满足**：两条同时 PASS（`2008a888`） | 两条同时 PASS 才算过 |
| **A7 · 状态不明时降级**（新增） | `__writeRaw` 兜底通道、attach 中途 replay、`ESC 7`/`ESC 8` 之后，**必须**退回 `39m` 并置 `degraded=true`；**不得**用猜的 fg | **已实现**（`2008a888`，测试日志 §5） | 单测 + `__hlSgrState()` 可读 |
| **A7 · 字节尾部不变**（新增，守卫 A6） | 去掉注入的 SGR 后，输出与输入**逐字节相等**（113/113 语料） | **已验证 PASS**（23/23 对拍 + 回滚逐字节相等，`2008a888`） | 现有语料对拍 |
| B 专属 | 自检断言 100% 通过；patch 状态在页内可读；**搜索高亮 + 概览标尺**手工回归 1 次 | — | **本轮实测用的是 `window.__mem()` / `__obs()` / `__trackStats()`**；`__hlPatchState()` 不是本轮口径，**加断言时别混用** |

> ⚠️ **DOM 侧也有 `gpu-process`，而且不小**（qa-cpu 实测，`--disable-gpu` 只关硬件路径、不关该进程）：
> DOM/off **28.27 CPU-s = 整树 24.2%**、DOM/stream **26.85 = 20.3%**。所以：
> 「DOM 的绘制全在 renderer 主线程」**是错的**——页内 Task 看得见 Layout/Recalc，**看不见那 ~1/4 的合成成本**。
> ⇒ **跨 renderer 必须两边都用全树口径**，只给 WebGL 一侧用全树等于给 DOM 少算 1/4。
> （但**增量**方向仍成立：`stream−off` 的整树增量里 renderer +20.6、gpu **−1.4**，即高亮增量 100% 在 renderer。）

> 三档同轮、禁止跨口径相减（压力报告 §1 的纪律）继续适用。
> **全树口径补充（qa-cpu）**：页内 Task 只占整树 CPU 的 **23.8%（off）/ 31.3%（stream）**，
> 所以「页内降 X%」≈「整机降 0.24–0.31X%」；但**增量方向要放大**：
> `stream − off` 页内 +14.9s ↔ 整树 **+19.7 CPU-s（×1.32）**，其中 renderer +20.6、gpu −1.4
> ⇒ **高亮增量 100% 落在 renderer 进程**，与「成本在下游 span 渲染、不在 addon」完全一致。

---

## 4. 不确定性清单（哪些是实测、哪些只是推断）

### 4.1 可以直接当结论用的（有实测支撑）

1. deco 在 S1/S4/S2/S3 四个场景都比 stream 贵（2.23× / 净 7.77×（整树 ≥4×）/ 3.2× / 38× 节点+Task）。
2. `_flush` 自身只占 deco Task 的 1.68%（S1）/ 8.16%（S4 满缓冲）⇒ **扫描算法不是瓶颈**。
3. 非活动 tab 的 deco flush 增量为 0（计数器自证有效）。
4. deco 在满缓冲时唯一变贵（off/stream 同操作反而更便宜）⇒ 与 trim / 装饰 churn 强相关。
5. span 计数：deco 761 / stream 201（41 行）⇒ **deco 的 DOM 结构确实碎得多**。
6. 切轨页内耗时 30.9–91.2ms，两方向都能到达目标轨。
7. **【2026-11-21 新增，工程师 S7】成本驱动量是「染色 span 数」，不是「SGR 数」**：
   同为 6 SGR，`0m`→`39m` 差 22µs/行（噪声内）；把 3 个分离染色区并成 1 个（span 3→1）便宜 1246µs/行。
   每 span 成本 **Task 530–630µs/行**（分量分轮：Layout+Recalc 236µs/span R1 / 300 R2；
   Script 71 / 91；其余 paint+DOM 记账 ≈290–330），**引用总量时用 530–630，不要用 236**。
8. **【2026-11-21 新增】stream 的 addon 侧可控成本 = 0.19–0.30s/60s（1.0–1.8%）**：
   探针自计时（186.6–303.5ms）+ Node 微基准（3.3–3.7µs/写）+ 8 组 A/B 三证一致。
9. **【2026-11-21 新增，已修复】stream 曾有保真缺陷**（已由 A7 整体修复合入 `2008a888`，`doc/highlight-testing-log.md` §5：23/23 全绿）：每命中 `\u001b[0m` 会把应用设置的
   `bold/underline/bg` 清掉（`@xterm/headless` 读 cell 属性证实）；`39m` 可保住这三项、成本噪声内。
   **但 `39m` 保不住 fg**（修复前 `\x1b[36mERROR tail-cyan` 实测：tail 在默认实现与 `singleReset` 下都掉回默认色）
   ⇒ **已整体修（A7，§5，`2008a888`），禁止单独把 `39m` 转正**。

### 4.2 必须在真机（真实 GPU / 真实字体 / 真实 DPI）验证的

1. **WebGL 的真实幅度**：现有 WebGL 全部在 SwiftShader 软件 GL 上（rAF ≈133ms），
   全树口径下它是 **DOM 的 ≥4.5 倍 CPU**（两轮 4.58–5.19×）、12fps、98% 掉帧，`gpu-process` 占树 CPU 的 **98.5–98.7%**。
   ⇒ **本机 WebGL 是被否的**，真机上是否反转**未知**（本机无 GPU，不许外推）。
   要下结论必须在目标机跑 `self-test/run-cpu-budget-matrix.sh`。
2. **字体/DPI 对 C1 的影响**：`letterSpacing` 由 xterm 写在 `.xterm-rows` 上（`DomRenderer.ts:326`），
   非整数 DPI 下 `cell.width` 是小数；overlay 的 `fillRect(x*cellW)` 会与文字基线产生亚像素差
   → 色带左右各错 ≤1px。真机（Windows 125%/150% 缩放）必须眼看。
3. **真实高速输出**：压力报告的 200 行/s 是 rAF 驱动的合成负载。S7 给出的是**每 span 的边际成本**
   （530–630µs），按 span 数线性外推到 400+ 行/s 应成立，但**真实 `ssh`/`cat` 洪水下是否仍线性，
   未测**（行长、换行模式、SGR 密度都可能改变 span 结构）。
4. **B 的字段可达性在"升版后"是否仍成立**：目前只在 `-electerm.4` 这一版验证过（属性名未混淆）。

### 4.3 只能靠推断的（本文明确标注为推断，不要当成数据引用）

1. ~~**§2.0 的共同地板（"Layout/Recalc 由 run 数决定"）**：没有判别实验。~~
   ✅ **已关闭（2026-11-21）**：工程师 S7 用终端自带 SGR 做了 9 变体交叉，结论比推断更精确——
   成本跟 span 数走、不跟 SGR 数走。**本条移入 §4.1 第 7 条。**
   ⚠️ 唯一未直接测的是"经 addon 染色"与"终端自带 SGR"的差异（我的变体③）；
   但 addon 自计时 0.19–0.30s（1–2%）已给出上界，因此**推断成立、无需再测**。
2. **D2 的收益区间（deco span 18.6 → ~4.9）**：机制上必然发生（合并条件从
   `!isDecorated` 放宽到"同装饰集"），但**能降多少 Task 完全没测**。
3. **D1 的收益（S1 +36.7 → +22~28s）**：把"掉帧 891 的主体归给 D-1"是**推断**，
   真实份额需要 T1（churn 计数）或一次 perf profile 才能定。
4. **B 的收益（S4 935 → ≤400ms）**：纯推断，且**可能被 T0 直接推翻**（若 `a1e74154` 已经吃掉这块）。
5. **C1 的每帧成本（0.2–0.5ms）**：按 `fillRect` 量级估的，**未实测**。
6. ~~**`_entryRow` 修复（`a1e74154`）对 S4 的影响**~~ ✅ **已关闭（2026-11-21，两轮 + 溯源）**：
   **bundle 溯源已确定**——`work/app/assets/js/electerm-5.11.8.js` 在 r1 是 **2026-11-20 23:14**、
   r2 是 **2026-11-21 00:11:31**，均晚于 `a1e74154`（22:24），两份都 `bundleAfterRef: true`；
   旁证：23:14 那份里能 grep 到工程师未提交的 `__STREAM_OPT_FLAGS__`，而该改动做在 `f4d43b33`
   （`a1e74154` 的后代）之上。**⇒ 这两轮的 deco 数字是"含 `a1e74154`"的，不是旧的 18:16 bundle。**
   结论：退化**仍在**——页内 **4.43×（r1）/ 3.84×（r2）**、净高亮增量 **7.77×**（旧 7.49×）；
   同场景 off 0.72×、stream 0.65× ⇒ **「满缓冲变慢」只有 deco 有**。
   ⇒ **与 bundle 无关，`a1e74154` 不是性能修复**（其提交信息也没这么说）；T0 已完成，不再列为待办。
   （旧的 `highlight-track-stress-report.md` 里 217.6→1007.7 / 7.49× 那组数字**确实**来自 18:16 的 bundle，
   不含 `a1e74154`——所以"旧报告不含修复"成立，但"r1/r2 不含修复"**不成立**。）
7. **`值未变不写 style` 的收益 ≈ 0**：这是基于"Chromium 对相同 CSS 值不失效"的推断。
   如果实际有收益，说明 `_refreshStyle` 里还有别的失效源（例如 `onRenderEmitter.fire` 的订阅者），
   那反而是个正面发现。

### 4.4 一句话给工程师的提醒

> 不要把力气花在 **`_flush` 扫描**和 **`值未变不写 style`** 上——前者实测只占 1.68%，
> 后者机制上接近零收益。**deco 的钱在 `DomRendererRowFactory` 的 `!isDecorated`（span 碎片）、
> `BufferDecorationRenderer` 的全量遍历（D-1）、`_handleBufferLinesTrim` 的整表重建（D-3）
> 这三处**，而且**在 WebGL 上还要加第四处（`addon-webgl` 的每单元格查桶，那不在我们的 fork 里，
> 只能靠 R3）**。
>
> 第二条提醒（**关于怎么测，比测什么更容易出错**）：S1 的「轨 − off」是**两个独立 80s 窗口做差**，
> 重复性只有 **±5s**（两个相同配置的控制档差 10.0s）。所以：
> **任何"优化后 Task 应该降 X ms"的验证，若 X < 10s，在这套口径下根本测不出来。**
> 能测的是确定性量：**染色 span/行**（DOM 计数，精确）、**µs/span**（S7 短窗口配对，±6%）。
> deco 的 D1/D2 验证同理——优先看 span 数与每 span 成本，Task 只作旁证。

### 4.5 口径修订：`gpu-process` —— **已由 qa-cpu 的进程树采样补上，结论有两条**

本文（以及它引用的压力报告、机制对照）里**所有旧 CPU 数字**都是
**渲染进程主线程**的账（CDP `Performance.getMetrics`）。`gpu-process` 的栅格化、viz 合成此前不在账上。
补上之后（S1，同场景同轮，`self-test/2026-11-20-cpu-budget-shots/`）：

| renderer/track | 页内 Task | **全树 CPU-s** | gpu-process | fps | 掉帧% |
|---|---:|---:|---:|---:|---:|
| DOM / off | 27.6s | 113.7 | 28.3 | 59.9 | 0.14 |
| DOM / stream | 42.5s | **132.6（+18.9，+16.6%）** | 26.9 | 59.3 | 0.98 |
| WebGL / off | 3.5s | **600.6** | **595.3** | 12.4 | 98.1 |
| WebGL / stream | 3.8s | **553.9** | **548.4** | 11.8 | 98.9 |

1. **DOM 侧：地板论证成立，但「DOM 没有 gpu 成本」这个说法是错的。** 高亮**增量** 100% 落在 renderer 进程
   （renderer +20.6 CPU-s、gpu **−1.4**），所以「98% 成本在下游 span 渲染」在全树口径下得到确认，
   §2.0 的 span 地板足以解释整条增量。**但绝对成本里 DOM 也有一块在 gpu-process**：
   DOM/off **28.27 CPU-s = 整树 24.2%**、DOM/stream **26.85 = 20.3%**（`--disable-gpu` 关的是硬件路径，
   不是该进程）⇒ **页内指标看不见这 ~1/4**，跨 renderer 比较**两边都必须用全树**，否则 DOM 侧少算 1/4。
2. **WebGL 侧：旧解读作废。** 本机（SwiftShader 软件 GL）WebGL 是 **DOM 的 ≥4.5 倍全树 CPU**
   （r1 601/116 = 5.19×、r2 502/110 = 4.58×；**只给「≥4.5×」这个量级，不给单轮小数**，
   理由见 §4.6 第 6 条），`gpu-process` 独占 **98.5–98.7%** 的树 CPU（≈9–10 核）、**12.4fps、98.1% 掉帧**。
   「WebGL 下 stream 增量只有 +0.52s」是页内单指标的假象 —— **成本被搬进 gpu-process 并且放大了**。
   ⇒ 本文**任何**涉及「WebGL 更省 / WebGL 收益更大」的推理一律降级为「同 renderer 内比值可用，
   跨 renderer 不可用」；R3「在 WebGL 下收益最大」的前提，**在本机不成立**，真 GPU 待测。
   ⚠️ **真实 GPU 未测（本机无 GPU）**，不许外推。

3. **换算规则（以后引用全树数字时用）**：页内 Task 只占整树 CPU 的 **23.8%（off）/ 31.3%（stream）**。
   说「页内降 X%」时，整机只降 **0.24–0.31X%**；但**增量**方向要放大 **×1.32**。
   **别把页内百分比当整机百分比**，也别把两者的分母混用。
4. **`整树 11.00×` 这个数与字段值对不上，引用时只写「≥4 倍量级」**（待 qa-cpu 对齐口径）：
   我与决策文档都在用「整树 11.00×」，但 qa-cpu 的字段 `data['S4/deco'].procTreeGrowth`
   实测是 `{taskPageRatio: 4.43, treeCpuRatio: 4.01}`。两者差 2.7×，**很可能是不同窗口/不同基线**
   （例如「满缓冲 vs 早期」对比「deco vs off」）。**在口径对齐前，凡写"整树"一律写成「≥4×（4.0–11.0 区间待定）」**，
   不要拿 11.00× 去做除法（例如"3.2× 净硬件下降"这类推算只依赖页内 4.43×，不受影响）。

> 标注约定：**+13.0s 那个数字已作废**（见 §2.1）。现存的「原始推断」标记只剩 §2.4 的 D 收益区间
> 与 §2.3 的 C1 帧成本；其余数字均已换算成实测或已由实测证伪。

### 4.6 引用他人数据时的读法约定（本文与 `highlight-stream-opt-ab-report.md` 交叉引用专用）

本文大量引用工程师的 A/B 报告与 qa-cpu 的整树数据。以下 8 条是**最容易在二次引用时读错**的地方，
按被误读概率排序（1–4 条是工程师提的，5、8 条是我加的，6、7 条是 qa-cpu 提的）：

1. **`mergeRuns` 的收益是"语料相关性"的，不是通用的**。§0/§2.1 里 `1.06–3.15ms/行` 只对
   **零间隔**语料成立（`ERRORERRORERROR`、`\r` 覆盖行）；`ERROR ERROR`（空格）/`error,error`（逗号）/
   `fail:fail:`（冒号）**0 收益**。**任何"给高频报错行做定向优化"的提案都不成立。**
2. **`530–630µs/span` 是量级，不是常数**。它是线性模型的斜率，系数不确定度 ±25%；
   结论只依赖「成本 ∝ 染色段数」这个**序关系**，不依赖具体数值。写 236 时更要小心（那是排版子集）。
3. **WebGL 的撤回不等于「DOM renderer 没问题」**。正确读法：DOM 的增量是真实的
   （页内 +14.9s / 全树 +19.7 CPU-s），被否的只是「换 renderer」这条思路在 SwiftShader 下更差。
4. **两个整树换算系数的方向是相反的**：说「页内降 X%」→ 整机降 **0.24–0.31X%**（缩小）；
   说「增量」→ 要 **×1.32**（放大）。混用会得出「增量只有 1/4」这种错误结论。
5. **S7 的绝对 µs 值可能偏高（撞窗污染），只有斜率可用**：两轮斜率一致（236/300、530/630），
   但单轮绝对值不要当基准。**真机 GPU 未测**这条也一样：不能被二次引用时丢掉。
6. **重复性分三档，只有前两档能判优化**（qa-cpu 同机同参独立两轮，`repeat-r2/`）：

   | 口径 | 同机同参两轮偏差 | 能判什么 |
   |---|---:|---|
   | **确定性量**（染色 span/行） | 0（计数） | **首选**；判 1% 级别差异都行 |
   | **全树 CPU**（累计计数） | **DOM ±6% / WebGL ±17%** | DOM 可判 ~15% 差异；**WebGL 只判量级**（搬家/没搬家），别设 <17% 的阈值 |
   | 页内 Task「两次窗口做差」 | **±50%**（20.36s vs 10.36s） | **不可判任何优化** |

   ⇒ 判优化的优先序：**确定性量 → 全树 CPU（累计）→ 永不用页内两次窗口做差**。
   ⇒ **跨 renderer 只给量级**：写「WebGL ≥4.5× DOM、gpu 占 98%+」，**不要给单轮小数**（±17% 之下小数位没有意义）。
7. **deco 的 C4-3 判据必须留在 DOM**：WebGL 上同场景是 **1.99×（压线 PASS）**，几乎无判别力
   （gpu 的巨量基线把退化淹没了）⇒ **WebGL 轮跑 C4-3 会给出假 PASS**。
8. **探针字段有"缺省 ≠ 0"和"并发自证"两个坑**：`cpuSeconds.byType['gpu-process']` 在无 gpu 时
   **键不存在**（不是 0）⇒ 判据要写「键不存在 = n/a」，**不要 `?? 0`**；
   窗口级 `foreignMax ≠ 0` 表示当轮有并发实例，**该轮数据不可用**。
   还要区分 `.electron`（electron 树，不含 Xvfb/pty-shell）与 `.total`（含），别把两者混着比。

---

## 5. 【已实施】A7 · stream 保真缺陷整体修复记录（B-lite）

> **状态：已修复并合入 `2008a888`（2026-11-21 01:08）。** 验证见 `doc/highlight-testing-log.md` §5：预言机对拍 **23/23 全绿**、回滚逐字节相等、全量 **6641 tests / 0 fail / 0 cancelled**；守卫 spec：`src/test/unit-ci/highlight-stream-a7-fidelity.spec.js`。
> §5.8 的视觉契约已按「高亮不得改变应用设置的颜色」实施，§5.4 的判据已写入单测。
> **明确禁止的中间态（设计教训保留）**：只把 `\u001b[0m` 换成 `\u001b[39m` 就发布。那是半修——
> 属性修好了、**应用设的 fg 照样丢**，而用户/后续维护者会以为颜色已经安全了。
> 若将来回滚，文案只能写「**已知缺陷：命中后应用前景色丢失（需 SGR 状态跟踪）**」，
> 不得写"部分修复"。

### 5.1 问题：一条缺陷，两个面

| 面 | 场景 | 修复前（已由 `2008a888` 修复） | 实测 |
|---|---|---|---|
| **A7a 属性** | 应用发 `\x1b[1;4;44m` | 命中后 `bold/underline/bg` **全被清掉**（`\u001b[0m` full reset） | `@xterm/headless` 读 cell：`bold=false / underline=false / bg=默认` |
| **A7b 前景色** | 应用整行 `\x1b[36m`，行内命中 `ERROR` | 命中后的 `tail` **掉回默认色** | 输入 `\x1b[36mERROR tail-cyan`：tail 的 `fg` 在**默认实现与 `singleReset` 下都是默认色** |

**关键结构性事实（决定了修法，也决定了"整体修"其实比"分两步"更简单）**：
两个面来自**同一个动作**——注入末尾那个 `\u001b[0m`。
`0m` 会清掉全部属性；换成 `39m` 只清 fg —— 于是**属性好了、fg 坏了**，这就是半修。
**正确做法是"根本不发 reset"**：命中处只做 **fg 覆盖**（`\x1b[<hitColor>m`，不动 bold/underline/bg），
命中结束只做 **fg 恢复**（重放应用当前的 fg）。属性从未被清除 ⇒ A7a 自动成立；fg 被正确恢复 ⇒ A7b 成立。
**⇒ A7a 与 A7b 不是两个修法，是一个修法的两个判据。**

### 5.2 设计（B-lite）：只跟踪 fg，只恢复 fg

**跟踪范围（有意做窄）**

| 序列 | 状态迁移 | 备注 |
|---|---|---|
| `30`–`37` | `set("31")` … | 8 个基本色 |
| `90`–`97` | `set("91")` … | 亮色 |
| `38;5;n` / `38:5:n` | `set(原始参数串)` | **按参数消费**：吃 3 个参数 |
| `38;2;r;g;b` / `38:2::r:g:b` | `set(原始参数串)` | 吃 5 个参数；冒号形式要吃 5 或 6 段 |
| `39` | `default` | 回默认前景 |
| `0`（以及 `ESC[m`，等价 `0m`） | `default` | full reset 只影响我们关心的 fg |
| `ESC c`（RIS）、`ESC[!p`（DECSTR） | `default` | 软/硬复位 |
| `ESC 7` / `ESC 8`（DECSC/DECRC） | **`unknown`** | 保存/恢复属性；置 unknown 只损失保真、不破坏字节流 |
| `__writeRaw` 兜底通道、attach 中途 replay | **`unknown`** | 见 §5.3 坑 2 / 坑 5 |
| `displayRaw` 分支 | **不动状态** | 数据被 `escape()` 转义，xterm 不解释 SGR |
| **其余一切**（`1`/`4`/`44`/`49`/制表/光标…） | **忽略** | 我们**不跟踪** bold/underline/bg，也不跟踪 bg |

**三态**：`default`（=39） / `set(原始参数串)` / `unknown`。**新终端初始态是 `default`，不是 `unknown`**
（否则第一行就白降级）；只有"看不到开头"的通道（replay / `__writeRaw`）才以 `unknown` 起步。

**一个 SGR 里的多个参数必须按顺序处理**（上表是"单 code"视角，不能直接套）：
`\x1b[0;36m` 的结果是 `set("36")`（先 reset 再设色），**不是** `default`；
`\x1b[1;4;44m` 对 fg 状态**无影响**（我们只关心 fg 相关 code，bold/underline/bg 一律不跟踪）。

**命中处的插入形态（规格，不是实现）**

```
前： <hitColorCode> + <hitText> + "\u001b[0m"
后： <hitColorCode> + <hitText> + <restore>
     restore = "\u001b[" + state.raw + "m"      当 state = set(...)
     restore = "\u001b[39m"                      当 state = default
     restore = "\u001b[39m" + 置 degraded=true   当 state = unknown
```

**两条硬约束**

1. **重放必须用原始参数串，禁止 `getFgColor()` 反编码**。`38;5;n` / `38;2;r;g;b` 原样存、原样重放；
   用 xterm 的 `getFgColor()` 再编码回去会被调色板量化（256 色近似）——**那是把"丢颜色"换成"改颜色"**，
   是另一个保真缺陷。顺带这也省掉了"颜色等价判断"。
2. **绝不因状态跟踪失败破坏字节流**：状态机只在**注入侧**使用；它出错的最坏结果是"恢复成 `39m`"，
   不可能改变输出文本本身（守卫判据见 §5.4 第 5 条）。

### 5.3 已知坑清单（8 条，每条对应一条单测）

| # | 坑 | 后果 | 处置 |
|---|---|---|---|
| 1 | **回滚点有 2 处**：`highlightChunk` 抛错（`highlight-addon.js:802`）与 `originalWrite` 抛错（`:810`）目前只恢复 `_escCarry`；attach FIFO 重试会**重发同一份 data** | 状态**漂移**（`ESC[0m` 后重设这类组合不是幂等的绝对赋值）；不崩，但错 | 在 `highlightChunk` **入口快照**整个状态，两处回滚一起恢复 |
| 2 | **`__writeRaw` 兜底通道**（`:762-772`）把数据**原样直写**给 xterm：xterm 会解释其中的 SGR，但状态机看不到 | 漂移 | 走这条通道时**置 `unknown`**（这才是"三态"存在的真正理由，不是"罕见私有扩展"） |
| 3 | **`displayRaw` 分支**（`:791`）调 `escape(data)`，ESC 变成可见字符，xterm **不解释** | 顺手更新状态 = 错 | **不动状态** |
| 4 | **reset 类分两档** | 覆盖不全就漂 | 可覆盖：`0`/`39`/`ESC c`/`ESC[!p`；**直接 unknown**：`ESC 7`/`ESC 8` |
| 5 | **生命周期与 replay** | 跨会话残留 | `update()` / `clear()` / `dispose()` 清状态；**attach 从 buffer 中间 replay ⇒ 首行状态未知，以 `unknown` 起步** |
| 6 | **参数消费 + 冒号子参数**：`38;5;n` 吃 3 个参数、`38;2;r;g;b` 吃 5 个；且 xterm 同时支持 `38:5:n` / `38:2::r:g:b` 冒号形式 | 按"逐参数看最后一个 code"实现会**错位解析**（把 `5` 或 `n` 当成独立 SGR） | 按 SGR 参数**序列**解析（`38` 之后按 `5` / `2` 消费固定个数），`;` 与 `:` 两种分隔都要覆盖 |
| 7 | **我们注入的 SGR 不能回灌状态机** | 自激 | 跟踪发生在注入**前**；注入串不经过解析器（结构上已满足，写单测锁住） |
| 8 | **`_splitSegments` 是单次 walk**（`:564`），状态可顺手维护，**不要加第二遍扫描** | 白付一遍扫描成本 | 在同一 walk 里维护；这也是它不增加成本的原因之一 |

### 5.4 判据（全部可测，优先确定性量）

**确定性成本（工程师一次性脚本，`colorSpans()` 同口径，5 条典型形态）**

| 语料 | 现状 span/字节 | `39m`（半修） | **B-lite（已实施）** |
|---|---|---|---|
| 应用整行绿 + 命中红 | 3 / 30 | 3 / 31 | **3 / 31** |
| 应用真彩色 + 命中红 | 3 / 46 | 3 / 47 | **3 / 59** |
| 应用 fg == 命中色（红） | 2 / 28 | 2 / 29 | **1 / 29**（span **反而少 1**） |
| 无应用 fg（默认） | 2 / 25 | 2 / 26 | **2 / 26** |
| 同色命中两次（绿） | 2 / 27 | 2 / 28 | **1 / 28**（span **反而少 1**） |

⇒ **span 数：0 例增加、2 例减少**（应用 fg == 命中色时，尾段与命中段合并成同一染色区）——
**B-lite 不触碰唯一被证实的成本驱动量**，理论上只会更好。
字节：**+1（命名色）～+13（真彩色）每命中**；S1 语料 3 命中/行 × 12000 行 ⇒ **最坏 +468KB / 60s**，
相对 10MB 量级的流可忽略。
⚠️ **不给"性能中性"的定量保证**：「多几个 SGR 的解析成本」**分离不出来**（S7 里 SGR 数与 span 数是交叉设计的，
6 vs 12 SGR 那两档 span 数也不同）。能承诺的只有「不增加 span + 字节增量可忽略」。

**功能判据（已进 CI，`2008a888`）**

| # | 判据 | 现在 | 目标 | 判定方式 |
|---|---|---|---|---|
| 1 | A7a：`\x1b[1;4;44m` 后命中，后续文本 `bold=true/underline=true/bg=4` | **FAIL（修复前）→ PASS（`2008a888`）** | PASS | `@xterm/headless` 读 cell |
| 2 | A7b：`\x1b[36mERROR tail-cyan`，tail 的 `fg=6` | **FAIL（修复前）→ PASS（`2008a888`）** | PASS | 同上 |
| 3 | 命中色本身正确（不得为修 fg 而让命中色变） | PASS | PASS | C3-1 三色齐全不回归 |
| 4 | span/行 不增加（S1 语料 ≡ 3） | 3 | ≤ 3 | `__activeSpans()`（确定性） |
| 5 | **字节尾部不变**：去掉注入 SGR 后与输入逐字节相等（113/113 语料） | PASS | PASS | 现有语料对拍 |
| 6 | **状态不漂**（最强的一条，属性测试）：同一 SGR 流同时喂给 ①我们的跟踪器 ②`@xterm/headless`（不开高亮），在每个命中结束点比对「跟踪器认为的 fg」与「headless 该 cell 的 fg」 | — | 不一致率 **< 0.1%** | 随机 + 手写语料各 1000 行 |
| 7 | 降级路径：`__writeRaw` → 命中 ⇒ 发出 `39m` 且 `degraded=true`，不抛错、字节尾部不变 | — | PASS | 单测 |
| 8 | `displayRaw` 下不更新状态（跑一条带 SGR 的 raw 流，状态保持进入前的值） | — | PASS | 单测 |
| 9 | 生命周期：`clear()` / `dispose()` 后状态回 `default`；attach replay 首行 `unknown` | — | PASS | 单测 |
| 10 | 冒号子参数：`\x1b[38:5:208m` / `\x1b[38:2::255:128:0m` 正确恢复 | — | PASS | 单测 |
| 11 | addon 自计时增量 ≤ **+5%**（现 0.19–0.30s/60s） | — | ≤ 0.315s | 探针自计时（确定性，优于 S1 Task） |

> **禁止**用 S1 Task 增量做本任务的验收：±5s 的噪声面对的增量是毫秒级（见 §2.1 方法论警告）。

### 5.5 回归清单（真机手工，DOM 与 WebGL 各过一遍）

| # | 场景 | 命令 / 做法 | 看什么 |
|---|---|---|---|
| 1 | `ls --color` | `ls --color=always -la`（含目录/可执行/链接/压缩包，且目录名里含关键字） | 命中处颜色是命中色；**命中之后**的文件名仍保持 `ls` 自己的颜色 |
| 2 | `git log --color` | `git log --color=always --oneline --graph -30` | 提交哈希/分支/作者三段色相不串；命中后不回到默认 |
| 3 | `git diff --color` | `git diff --color=always`（增删行 + 命中） | `+`/`-` 行的底色（bg）不被清掉（A7a） |
| 4 | `grep --color` | `grep --color=always -n <kw> file` | 双层染色（grep 的命中红 + 我们的命中色）不互相污染 |
| 5 | 彩色 prompt | `PS1` 带 `\[\e[32m\]`，输出含关键字后回车 | 提示符颜色不丢；**输入行内**含关键字也不影响 prompt |
| 6 | 256 色 / 真彩色 | `printf '\e[38;5;208mX\e[38;2;255;128;0mY\n'` 后接命中 | 恢复后色值与原色**逐像素一致**（这是"禁止反编码"的验收） |
| 7 | 全屏应用 | `top` / `vim` / `less`，进出 alt-screen | 退出后无颜色残留；alt-screen 内命中不错位 |
| 8 | `ESC 7`/`ESC 8` | 应用用 DECSC/DECRC 存恢复属性 | 允许降级到 `39m`，但**不得崩、不得乱码** |
| 9 | 重连 / attach | ssh 断开重连到非空 buffer | 首屏允许 `unknown` 降级；不出现整屏变色 |
| 10 | `displayRaw` 开关 | 设置页切换 raw 模式 | 不注入 SGR；状态不被 raw 内容污染 |
| 11 | 高吞吐 | 200 行/s 持续输出 | 掉帧/帧率不劣化（span 数不变即可预期不变） |

### 5.6 成本与排期

| 项 | 估计 | 说明 |
|---|---|---|
| 代码 | 40–60 行 | 单次 walk 维护状态 + 命中处替换恢复串 + 三处回滚/通道处置 |
| 单测 | **6–8 条**（对应 §5.3 的 8 个坑 + §5.4 的 10/11 条） | `@xterm/headless` 已可用，**不需要新基建** |
| 手工回归 | §5.5 的 11 条 × 2 renderer | 半天 |
| **合计** | **1–1.5 天** | ⚠️ 比"20 行改一下"的直觉高：难的不是代码，是**测试面**（每个坑至少要一条用例） |
| 对照 | 只做 A7a（`39m`）0.5–1 天 | **不做**：做完还会被 A7b 推翻，等于白付 |

### 5.7 Kill / 回滚

| 触发 | 处置 |
|---|---|
| §5.4 第 6 条（状态不漂）不一致率 ≥ 0.1% 且 1 天内无法定位 | **停止，回滚到"不改"**，文案写明「已知缺陷：命中后应用前景色丢失（需 SGR 状态跟踪）」；**不得**退化成"只换 `39m` 就发" |
| §5.4 第 5 条（字节尾部）出现任何一次不相等 | 立即回滚（说明注入了不该注入的东西） |
| 任一真机回归出现颜色串扰且无法解释 | 回滚，转成"已知缺陷" |

**回滚方式**：改动集中在一个分支 + 一个开关（`highlightSgrRestore: false` 走旧 `0m` 路径）；
修复已合入 `2008a888` 并默认开启，回滚时显式置 `false`（逐字节相等已验证，见测试日志 §5）。

### 5.8 视觉契约与后续决策（三条；第 1、3 条已随 `2008a888` 落地）

1. **视觉契约（已按成立实施）**：「**高亮不得改变应用设置的颜色**」——`2008a888` 即以此为实施前提（`doc/highlight-testing-log.md` §5：23/23 全绿）。
   若将来推翻该契约（例如产品接受"命中处破坏应用色"），应回滚并写"已知缺陷"。
2. **降级是否要可见**：状态不明时退回 `39m`，是否需要给用户一个可见提示（页内 hint），还是只打点（`__hlSgrState()` 可读）？
3. **默认值（已切换）**：修复已合入 `2008a888`，`singleReset:true` 默认开启（测试日志 §6）；显式 `false` 走逐字节回滚路径。
