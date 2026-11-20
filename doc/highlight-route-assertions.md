# 高亮路线 · 可证伪断言清单

> 2026-11-21。配套 `doc/highlight-route-analysis.md`（下称「路线评估」）。本文只做一件事：
> 把 A–F 每条路线的判断**翻成能被现有探针判死的断言**。
> 每条给出：**断言 / 判别实验 / 判定阈值 / 当前数据能否判定**。
>
> **v2（2026-11-21 00:30 修订）**：工程师的 S1 A/B + S7 数据到位后，A 路线 5 条断言已结案
> （A2/A3 成立、A4 一半被推翻、X3 闭合）、新增 A7（保真缺陷）与 X4（S1 口径噪声 ±5s）、
> 并删除了 H-X3 的排期（已闭合并入 §7）。修订处均标「新增/已判定/已作废」。
>
> 探针：`self-test/highlight-track-stress-cdp-probe.js`（下称「探针」）+ `self-test/run-highlight-track-stress.sh`。
> 场景点名：`QA_SCENARIOS=S1|S2|S3|S4|S7`，轨：`QA_TRACKS=off,stream,deco`，stream A/B 开关：`QA_STREAM_OPTS='{...}'`。
> **本文不新增任何探针代码**；需要新增的指标一律标注「需探针补 N 行（由 qa-cpu 落）」。

---

## 0. 三条对比纪律（所有断言共用，违反即断言作废）

| 代号 | 名称 | 定义 | 允许回答 | 禁止 |
|---|---|---|---|---|
| **P1** | **同轨前后** | **同一 track**、同一场景、同一语料，A/B 两版各跑一遍，同轮内**交替**（奇偶轮换向），取跨轮中位 | 「这个优化/补丁有没有用」 | ❌ 用 P1 的数字去和另一条 track 比（stream-v2 的 12s 不能拿去和 deco 比） |
| **P2** | **轨 − off（同轮三档）** | 同一轮内 `off/stream/deco` 同场景，高亮成本 = 轨 − off | 「高亮本身花多少」 | ❌ 跨轮相减；❌ 用绝对值当高亮成本（S1 里 23s 是共性成本） |
| **P3** | **全进程树 CPU** | `data['S1/<track>'].procTree.write.cpuSeconds.{byType,total}`、`data['S4/<track>'].procTreeGrowth.treeCpuRatio` | **任何跨 renderer（DOM vs WebGL）的结论** | ❌ 用页内 Task 做跨 renderer 比较（`gpu-process` 的栅格化不在页内账上） |

> 纪律来源：压力报告 §1 的口径纪律 + 路线评估 §4.5（`gpu-process` 未计入）。
> **A 路线的一切收益验证只能用 P1**——不能用"stream 比 deco 便宜"来论证"A 的优化有效"。

---

## 1. A · stream 继续优化（6 条）

### H-A1 · 高亮增量的主要成分是 Layout+Recalc，不是 Script
- **断言**：S1（DOM，scrollback 10000，200 行/s × 60s）里 `Layout+Recalc` 占 stream 高亮增量的 **≥ 50%**。
- **实验**：P2。现有 S1 三档，取 `data.decomposition.s1[track].deltaVsOff.{LayoutDuration,RecalcStyleDuration,ScriptDuration,TaskDuration}`。
- **阈值**：`(ΔLayout+ΔRecalc)/ΔTask ≥ 0.50`。
- **当前数据**：**可判定，成立**（(5.55+3.32)/16.49 = 54%）。

### H-A2 · stream 的天花板 = addon 侧可控部分 ≤ 0.30s/60s（**已判定，成立**）
- **断言**：把 addon JS 整体清零，S1 stream 增量也只能降 **≤ 0.30s/60s（1.8%）**。
- **实验**：三证交叉（**P1**：同一 bundle 只改开关）——
  ① 探针内自计时（包 `highlightChunk`，12000 次 write）：**186.6–303.5ms**；
  ② Node 微基准 `highlight-stream-opt-microbench.mjs`：3.3–3.7µs/写 → 40ms（下界）；
  ③ 8 组 A/B（`QA_STREAM_OPTS`）：addon 自计时 159.0–303.5ms。
- **阈值**：三者同量级且 ≤ 0.30s 即成立。
- **当前数据**：**已判定，成立**。⚠️ **我上一版的 `+13.0s（−21%）` 天花板作废**
  （它假设"扫描可降到 0"，而 addon 只占 Script 的 6–9%，其余是 xterm 解析的固有成本）。
  修正后：**+16.49s → ≈ +16.2–16.3s（−1~2%）**。

### H-A3 · 成本驱动量是「染色 span 数」而不是「SGR 数」（**已判定，成立**）
- **断言**：`perLineTask` 对 `span/行` 的系数 ≫ 对 `SGR/行` 的系数（≥3×）。
- **实验**：S7 的 9 变体交叉（`k0/k1/k3-reset/k3-fg39/k3-contig/k6…`），**P1**（同场景变体间比较）。
- **阈值**：span 系数 ≥ 3 × SGR 系数。
- **当前数据**：**已判定，成立（远超阈值）**：同为 6 SGR，`0m`→`39m` 差 **22µs/行**（噪声内）；
  而 span 3→1 便宜 **1246µs/行**。每 span：**Task 530–630µs**（Layout 218 / Recalc 82 / Script 91）。

### H-A4 · reset 形态与 run 合并的影响（**已判定：一半成立、一半被推翻**）
- **H-A4a（成立）**：`\u001b[0m`（reset all）与 `\u001b[39m`（reset fg）在**同为 6 SGR** 时，
  Layout+Recalc 差 < 1%。实测 **22µs/行（3676 vs 3654）**，噪声内。⇒ **"去 reset 省 Layout"是假命题。**
- **H-A4b（我的预测被推翻，实测反例）**：我曾预测"`k3 连排 = 4 SGR` 的 Layout 与 `k3 = 6 SGR` 相同"。
  实测**便宜 1246µs/行** —— 因为连排把 3 个分离染色区**合并成 1 个 span**（span 3→1）。
  即：**我的"连排不改 run 数"假设是错的**；正确的是"连排改的是 run 数，所以它才便宜"。
  这与 H-A3 完全自洽（成本跟 span 走），不构成对地板的否证，但**确实是我预测错了一处，记录在此**。
- **推论**：`mergeRuns` 只有在"相邻同色命中"时才真的减少 span；S1 语料（三色不同 + 有间隔）
  一次合并机会都没有 ⇒ 5 个候选全部无效（实测 span/行 恒为 3）。

### H-A5 · stream 的帧健康度已等于基线（所以 stream 可以当默认轨）
- **断言**：S1 里 `frameP95(stream) ≤ frameP95(off) + 1ms`，且掉帧不出现量级差。
- **实验**：**P2**，`data.decomposition.s1[track].{drops,frameP95,longtasks}`。
- **阈值**：**以 `frameP95` 为主判据**（≤ off+1ms）；掉帧数只作旁证——
  工程师 8 组 A/B 实测掉帧在 **29–91** 之间随机飘（同一配置 80 vs 49），**掉帧计数本身也不稳定**，
  不要把"掉帧 ≤ 40"这种阈值写成硬判据。
- **当前数据**：**已判定，成立**（stream/off frameP95 都是 16.8ms；deco 是 33.4ms，差一个量级）。

### H-A6 · stream 的字节纯净性只在「非 raw 模式」成立
- **断言**：stream 轨在 `displayRaw=true` 与 DCS/OSC 负载下**不注入 SGR**。
- **实验**：现有 S2 的 C2-1（逐行字节完全一致）+ 单测 `src/test/unit-ci/highlight-*.spec.js`。
- **阈值**：C2-1 PASS。
- **当前数据**：**可判定，成立**（C2-1 PASS）。**这是 deco 唯一不可替代的优势，不能退。**

### H-A7 · stream 现状的保真缺陷必须修（**新增，正确性而非性能**）
- **断言**：应用发出 `\x1b[1;4;44m` 后，高亮命中行**后续文本**的 `bold/underline/bg` 保持不变。
- **现状**：**FAIL** —— 默认实现在每个命中后插 `\u001b[0m`（full reset），把应用设置的三个属性
  **全部清掉**（`@xterm/headless` 真解析器读 cell 属性证实：`bold=false / underline=false / bg=默认`）。
- **修法**：改用 `\u001b[39m`（只恢复 fg）。代价：3 字节/行、性能在噪声内（microbench 3.46–3.97µs vs 3.32–3.75µs）。
- **实验**：`src/test/unit-ci/highlight-stream-opt.spec.js` 的保真判据（已存在）+ `@xterm/headless`。
- **阈值**：`bold=true / underline=true / bg=4` 保持。
- **当前数据**：**已判定，FAIL**。**这是"默认 stream"（F 路线）的前置条件，不是可选优化。**

---

## 2. B · 运行时私有补丁（4 条）

### H-B1 · `BufferDecorationRenderer` 实例不可达（否定型断言）
- **断言**：`term._core` 及其可达子对象上**不存在**任何字段值能拿到 decoration 渲染器实例。
- **实验**：页内一次性脚本（不改产品源码）：遍历 `Object.keys(term._core)` 与其 `_renderService`/`_decorationService`/`_instantiationService` 的一层字段，打印所有含 `decoration` 的键与 `typeof`；再尝试从 `.xterm-decoration-container` 反查。
- **阈值**：找不到含 `_decorationElements` / `_container` 的对象即成立。
- **当前数据**：**可判定，成立**（源码级：`CoreBrowserTerminal.ts:617` 的返回值未存字段；两个订阅都是箭头闭包）。

### H-B2 · 影子 `decorations` getter 能把视口外装饰的 style 写入降到 ≤ 20%
- **断言**：打补丁后，5s 静置 + 滚动过程中 `.xterm-decoration` 元素的 `style` 属性变更次数下降 **≥ 80%**。
- **实验**：`MutationObserver(attributeFilter:['style'])` 计数（**需探针补 ~10 行**），A/B = 补丁前/后（**P1**）。
- **阈值**：写入次数下降 ≥ 80%；且 H-B3 必须同时 PASS。
- **当前数据**：**不可判定**（未实现）。

### H-B3 · 补丁不破坏搜索高亮与概览标尺（B 的准入前置）
- **断言**：打开搜索并高亮命中后，`.xterm-find-result-decoration` 数量 == 命中数，且 `.xterm-decoration-overview-ruler` 存在且有标记。
- **实验**：手工 + 页内 `querySelectorAll` 计数（10 行），在搜索关键字命中 > 20 行时执行。
- **阈值**：数量相等、标尺存在。**任一不满足 → B 立即 kill（不是"再修一版"）。**
- **当前数据**：**不可判定**（未实现）。**风险根因已确认**：`addon-search` 的 `DecorationManager` 也走 `registerDecoration` 且带 `overviewRulerOptions`，而 `OverviewRulerRenderer._doRefresh`（`:167`）也遍历 `decorations`。

### H-B4 · B 的 trim 补丁能把 S4 满缓冲 deco 增量压到 ≤ 400ms
- **实验**：P1（同轨 deco，补丁前/后），`QA_SCENARIOS=S4`，取 `data.decomposition.s4.decoOnly.highlightCostFull`。
- **阈值**：≤ 400ms（现 935.1ms）。若 > 700ms（改善 < 25%）→ **B 判定无效，直接转 D**。
- **当前数据**：**不可判定**；且**可能被 H-X2（T0 重跑）直接推翻**。

---

## 3. C · 自绘 overlay（3 条）

### H-C1 · C1 的每帧成本 ≤ 1ms（页内）且全树 CPU 不高于 off 的 1.2×
- **断言**：C1 overlay 绘制 p95 ≤ 1ms/帧；**同时** S1 期间全树 `cpuSeconds.total` ≤ off × 1.2。
- **实验**：`performance.mark` 包住 draw 取 p95（**需探针补 ~6 行**）+ **P3** 全树 CPU。
- **阈值**：两个条件**同时**满足。只满足页内不算过——`fillRect` 的栅格化可能落在 `gpu-process`。
- **当前数据**：**不可判定**（未实现）。

### H-C2 · C1 不遮挡选择、光标、搜索高亮
- **断言**：选中 3 行 + 搜索高亮时，选择区与搜索区像素与 off 轨同状态下**一致**；且 overlay canvas 的 DOM 位置在 `.xterm-rows` **之前**（渲染顺序在下）。
- **实验**：S3 里做一次选中 + 搜索，截图比对（像素差 < 2%）；`screenElement.children` 顺序断言。
- **阈值**：像素差 < 2% 且顺序断言通过。**WebGL 渲染器下这条预期 FAIL → C1 在 WebGL 侧直接不做。**
- **当前数据**：**不可判定**。

### H-C3 · C2（重绘文字）的列漂移必须先过这条才能复活
- **断言**：在 100% 与 125% DPI 下，第 157 列字符左边界与 DOM span 的 `getBoundingClientRect().left` 差 ≤ 1px。
- **实验**：canvas 像素找字形左边界 + DOM 测量比对（真机、两种 DPI）。
- **阈值**：≤ 1px（累积，不是单列）。**未过则 C2 永久不复活。**
- **当前数据**：**不打算做**（路线评估 §2.3 已判 kill）；此条仅作为"若有人要复活，先过这里"的门。

---

## 4. D · fork 补丁（4 条）

### H-D1 · S4 满缓冲的 935ms 里 ≥ 50% 来自 trim 重建 + 装饰 churn
- **断言**：满缓冲窗口内 `registerDecoration` 调用次数 ≈ 追加行数（≈ 2000），且 × 单次成本 ≈ 935ms 的一半以上。
- **实验**：**T1**——包装 `_decorationService.registerDecoration` / `decoration.dispose` 计数（只是计数，不打补丁；**需探针补 ~15 行**），P1 前后。
- **阈值**：churn 次数 ≥ 1000 → 成立（D-3 是主项）；若 **< 100** → 不成立（转 H-D2）。
- **当前数据**：**不可判定**（待 T1）。

### H-D2 · D2（`!isDecorated` 合并）能把 deco 的 span/行 降到 ≤ 6.0，并让 Layout+Recalc 追平 stream
- **断言**：打 D2 后，S1 deco 的 `spanCount/activeRows ≤ 6.0`（现 18.6），且 `deco(ΔLayout+ΔRecalc) ≤ 1.2 × stream(ΔLayout+ΔRecalc)`。
- **实验**：fork 打 D2 → **P1**（同轨 deco 前后）+ 同轮 P2 取 stream 作参照。span 用现成 `__activeSpans()`。
- **阈值**：两个条件同时满足。**只有 span 降了而 Layout 没降 → 说明 span 不是主因，我的核心推断错，必须改文档。**
- **当前数据**：**不可判定**（未实现）。

### H-D3 · D 系列对 WebGL 的收益 ≤ DOM 收益的 1/3（即 D 救不了 WebGL）
- **断言**：同一轮里，deco 在 WebGL 下的改善 ≤ DOM 下改善的 1/3。
- **实验**：**P1 + P3**（必须用全树 CPU，`data['S1/deco'].procTree`），两种 renderer 各跑一轮 S1。
- **阈值**：`improveWebGL ≤ improveDOM / 3`。
- **当前数据**：**不可判定**；见 H-X1——当前 WebGL 绝对值是在 SwiftShader 上测的，**连"改善幅度"都可能失真**。

### H-D4 · D 不改变着色正确性（回归门）
- **断言**：D1/D2 之后，S3 的 C3-1（DOM span 颜色 + WebGL 像素）与 S4 的 C4-1、C4-3 **全部仍 PASS**。
- **实验**：跑现有判据全套（47 条）。
- **阈值**：PASS 数不减少；C4-3 从 FAIL → PASS 是目标。
- **当前数据**：基线已记录（42 PASS / 1 FAIL / 4 SKIP）。

---

## 5. E · 换轨道 / 降级策略（3 条）

### H-E1 · 收紧 deco 预算能让 S1 deco 增量下降 ≥ 40%（**现在就能测，无需改代码**）
- **断言**：`decoMaxEntries 300→60` + `decoPerRowCap 64→8` + `decoTailRows 16→4` 后，S1 deco 增量 ≤ 0.6 × 现值。
- **实验**：P1（同轨 deco，只改 `resolveHighlightOptions` 入参）。
  **落地方式二选一**：① 探针给 `DecorationHighlightAddon` 构造时传 opts（**需补 ~5 行**）；② 直接改 `keyword-limits.js` 的默认值跑一轮再改回来（不推荐，容易忘）。
- **阈值**：`ΔTask(deco) ≤ 22.0s`（现 36.71s）。⚠️ 改善 14.7s ≈ **3× 噪声（±5s）**，刚过可判定线：
  必须 **≥4 轮配对中位**，且同时校验 span/行（H-E2）——**span 是确定性量，优先看它**。
- **当前数据**：**不可判定，但成本极低**——这是全清单里**唯一能当天出结果**的产品级实验，建议第一优先。

### H-E2 · E1 之后 deco 的 **span/行 不变**（证伪我的核心推断）
- **断言**：收紧 entries 上限只减少"存活装饰数"，**不减少"被装饰的单元格数"** ⇒ `spanCount/activeRows` 不变（≈18.6）。
- **理由**：span 数由**视口内被装饰的 cell 数**决定（`!isDecorated` 打断合并），与 entries 上限无关（只要窗口内的装饰还在）。
- **实验**：S1 deco 两次（默认 vs 收紧），取 `__activeSpans()`（现成）。
- **阈值**：相对差 < 10% → 推断成立；**若 span 明显下降 → 我的 §2.0 归因错（span 由 entries 驱动），D2 的收益预期要重算。**
- **当前数据**：**不可判定，但同 H-E1 一样便宜。这两条合起来是"半天内证伪/证实核心机制"的组合。**

### H-E3 · hybrid 切轨无可见闪烁
- **断言**：`switchHighlightAddon` 切轨瞬间前后各取一帧，主题背景色像素占比差 < 5%，且切换期间帧时间 ≤ 50ms。
- **实验**：S2 已有切轨编排（C2-4 只测"到达目标轨"），**需补像素采样 ~10 行**。
- **阈值**：像素差 < 5% 且帧时间 ≤ 50ms；否则 hybrid kill（只保留 E1/E2）。
- **当前数据**：**不可判定**（现有只测到达性 + 30.9–91.2ms 页内耗时）。

---

## 6. F · 接受现状（2 条）

### H-F1 · 「deco 不做默认轨」的决策判据（**改用确定性量，不用 Task**）
- **断言**：若 D1+D2 之后 deco 的**染色 span/行仍 > 6.0**，或**每 span 成本仍 > stream 的 1.2×**，
  则 deco 不应作为默认轨。
- **理由**：`ΔTask 改善 < 25%（8.7s）` 落在 S1 口径 ±5s 噪声的 2× 以内，**不可判定**（见 H-X4）；
  而 span 数是 DOM 计数（精确）、µs/span 可用 S7 短窗口配对（±6%）——这两个才是可判定的判据。
- **实验**：P1（同轨 deco 前后）+ `__activeSpans()` + S7 口径的 µs/span。
- **阈值**：span/行 ≤ 6.0 **且** µs/span ≤ 1.2 × stream ⇒ deco 可转正；否则执行 F。
- **当前数据**：**不可判定**（前置未完成）。

### H-F2 · stream 作为默认轨时，三场景回归判据全绿
- **断言**：`QA_TRACKS=stream` 跑 S1/S2/S3/S4，C1-*/C2-*/C3-*/C4-* 全 PASS 或 SKIP（无 FAIL）。
- **实验**：现有全套判据。
- **阈值**：0 FAIL。
- **当前数据**：**可判定，成立**（42 PASS / 1 FAIL / 4 SKIP，其中唯一 FAIL 是 deco 专属的 C4-3）。

---

## 7. 跨路线（3 条，含 T0）

### H-X1 · 跨 renderer 结论必须用 P3，且当前 WebGL 绝对值不可用
- **断言**：S1 里 `off/stream/deco` 的**页内 Task 排序**与**全树 CPU 排序**可能不一致；只要不一致，就用全树排序。
- **实验**：同轮 S1 三档 × 两 renderer，比较 `data.decomposition.s1[t].sum60s.TaskDuration` 与 `data['S1/'+t].procTree.write.cpuSeconds.total`。
- **阈值**：两者排序一致才允许引用倍数关系；不一致则以全树为准并注明。
- **当前数据**：**不可判定**（`qa-cpu` 的 `ProcTreeSampler` 已就位，等一轮数据）。
- **附**：WebGL 现有全部数字都在 SwiftShader 上（rAF ≈133ms），**绝对值和幅度都不可作为真机结论**。

### H-X2 · T0：`a1e74154` 之前的 deco 数据是否已失真（当前最大的数据陈旧点）
- **断言**：现存的 S4 满缓冲 deco 增量（935.1ms / 7.49×）**测的是 11-20 18:16 的 bundle**，而
  `a1e74154`（`_entryRow` 行号域修复，11-20 22:24）**不在其中**；该修复的源码注释直指
  "满缓冲后每帧把窗口行当新行重建 marker/decoration"这一类 churn。
- **实验**：**P1**——重建 bundle（`npm run build` + 通过 `work/app/app.js` 走已构建产物）前后各跑一次
  `QA_SCENARIOS=S1,S4 QA_TRACKS=deco,stream,off`，同机、同语料、同轮。
- **阈值**：`|Δ(highlightCostFull)| ≥ 200ms` → 旧数据作废，**所有依赖 S4 的结论（B 的收益、D-3 的优先级）必须重算**；
  `< 200ms` → 旧数据仍可引用，但报告里要标注"未含 a1e74154"。
- **当前数据**：**不可判定**。**这是整个清单里排在第一位要做的实验**（40 分钟，不需要写代码）。

### H-X3 · T2 地板实验（**已基本判定，成立**；变体③ 由 A/B 反推）
- **断言（核心推断，路线评估 §2.0）**：DOM 渲染器下高亮的 Layout/Recalc 增量由**染色 span 数**决定，
  与"是谁产生的 span"无关。等价表述：用终端自带 SGR 写 3 个染色区的语料（完全不开高亮），
  其 Layout+Recalc ≈ stream 注入出来的 3 个染色区。
- **实验**：S7 三变体（600 行 × 100 字符、每行 3 个红色区间、`scrollback=2×S1`、200 行/s）：
  ① 纯文本（1 染色区）；② **终端自带 SGR**（3 染色区/6 SGR，= 现有 `k3`）；
  ③ **同一文本经 stream 高亮器**（需 S7 加一个 `via addon` 变体，~15 行）。
- **判定**：①与②之间，成本增量完全由 span 数解释（218/82/91 µs×3）；
  ③ 与 ② 的差 = addon JS 开销 = **0.19–0.30s/60s（1–2%）**。
- **当前数据**：**①②已实测，③ 未直接测但已由 addon 自计时给出上界** →
  **判定"成立"，不必再补测变体③**（除非将来做 E 路线时要精确算"每 span"预算）。
  代价：我原来的判据 2/3 是"③ ≤ 1.15×②"或"③ ≥ 1.5×②"，现在用 1–2% 的上界直接闭合。

### H-X4 · **S1「轨 − off」口径的重复性只有 ±5s（新增，影响所有 S1 Task 判据）**
- **断言**：两个**配置完全相同**的控制档，其 S1 Task 增量差 **≥ 10s**（实测 20.36s vs 10.36s），
  off 基线在 **21.9–30.3s** 之间漂。⇒ 凡以 S1 Task 增量为判据、**阈值 < 10s** 的断言**不可判定**。
- **实验**：同一 bundle 跑两轮控制档（这是工程师 A/B 的副产品，已跑过）。
- **阈值/处置**：受影响的断言（H-A2 的落点验证、H-E1、H-F1、H-D1/D2 的 Task 部分）必须满足其一：
  ① 改善幅度 ≥ 3× 噪声（≥15s）；② 改用确定性量（**染色 span/行**、**µs/span**）；③ **≥4 轮配对中位**。
- **当前数据**：**已判定，成立**（这就是噪声本身的测量）。
- **为什么重要**：`stream − off` 是**两个独立 80s 窗口做差**，两边漂移都会被放大进差值；
  这与"跑久一点就准了"不是一回事 —— 它是**口径缺陷**，不是采样不足。

---

## 8. 执行排序（按"每天能拿到多少确定性"排）

| 顺序 | 做哪个 | 断言 | 成本 | 不需要写产品代码 |
|---|---|---|---|---|
| 1 | **修 H-A7 保真缺陷**（`0m`→`39m`）+ 留 `noEscFastPath` | A7, A6 | 0.5 天 | ❌（改 addon，1 行 + 单测已存在） |
| 2 | **H-X2（T0 重跑）** | X2 | 40 min | ✅ |
| 3 | **H-E1 + H-E2**（只改配置） | E1, E2 | 半天 | ✅（仅探针传参 5 行） |
| 4 | **H-D1（T1 churn 计数）** | D1 | 半天 | ✅（仅探针） |
| 5 | 决定 D1+D2 还是 F（决策点） | F1（改用 span 判据，不用 Task） | — | — |
| 6 | H-D2 / D3 / D4（fork 实现后） | D2, D3, D4 | 3–5 天 | ❌ |
| 7 | H-C1 / C2（若 C1 被产品接受） | C1, C2 | 1–2 天 | ❌ |
| 8 | H-B2 / B3 / B4（仅当决定给 R2 发布前的临时缓解） | B2–B4 | 1 天 | ❌ |
| ~~—~~ | ~~H-X3（T2 地板实验）~~ **已闭合**，无需排期 | X3 | 0 | — |

> 前 4 步里除 A7（一行改动 + 已有单测）之外**都不碰 `src/`**，就能把"要不要动 fork"这个决策做完。
> A 路线（H-A2/A3/A4/A5/X3）已全部结案，不再占排期。

---

## 9. 已知无法用探针判定的（只能真机/只能人眼/只能是产品决策）

| 项 | 为什么 | 只能靠什么 |
|---|---|---|
| WebGL 真实幅度（10.5× 是否成立） | 现测在 SwiftShader 软件 GL（rAF ≈133ms） | 真 GPU 机器 + P3 全树 CPU |
| C1 的视觉可接受度 | "背景带" ≠ 现有 fg 染色 | 产品/用户拍板 + 真机截图 |
| 非整数 DPI（125%/150%）下的 overlay 亚像素错位 | 探针环境固定 DPI | 真机眼看（Windows 缩放） |
| 真实洪水（400+ 行/s、大量 SGR）下的地板是否下移 | 压力负载是 rAF 驱动合成语料 | 真实 `ssh`/`cat` 洪水 |
| R3 在 DOM 下的收益是否等于 stream | 需要先实现 R3 | 实现后按 H-D2 的同构判据测 |

---

## 10. 与路线评估的对应关系（避免两份文档打架）

| 路线评估里的结论 | 本文的断言 | 状态 |
|---|---|---|
| A 天花板「+13.0s / −21%」 | H-A2 / H-A3 / H-X3 | ❌ **已作废**：实测 −1~2%（+16.2s）；H-A3/X3 已成立 |
| A 的「去 reset 省 Layout」 | H-A4a / H-A4b | A4a 成立；**A4b 我的预测被实测推翻**（连排省 1246µs 因 span 3→1） |
| stream 保真缺陷 | H-A7 | **已判定 FAIL，必修**（新增，路线评估 §0/§3.3 已同步） |
| B 核心对象不可达 | H-B1 | **已成立（源码级）** |
| B 收益 ≤400ms「纯推断」 | H-B4 | 待 T0/T1 |
| C2 无条件 kill | H-C3 | 门已设，不做 |
| D 需加 D2 | H-D2 | 待实现（**判据改用 span/行，不用 Task**） |
| D 对 WebGL 基本无效 | H-D3 + H-X1 | 待 P3 |
| E 性价比最高 | H-E1 / H-E2 | **最便宜的证伪机会** |
| F 是当前最优解 | H-F1 / H-F2 | F2 已成立；**F 的前置 = H-A7 先修** |
| 数据陈旧（a1e74154） | H-X2 | **第一位要做的实验** |
| S1 口径噪声 ±5s | H-X4 | **已判定，成立**（新增） |
