# 高亮路线决策：stream 的天花板与「不 fork」的可行解

> 文档状态：现行 ｜ 现行结论见 doc/highlight.md ｜ 更新 2026-11-23
> 2026-11-21 00:20。本文是**决策文档**，数字来自 `doc/highlight-stream-opt-ab-report.md`
> （stream 五组 A/B + S7 斜率 + 微基准）与 `self-test/2026-11-20-cpu-budget-shots/cpu-budget-table.json`
> （进程树口径，含 gpu-process）。两份材料都可原样复现。
>
> **本文推翻了此前两份文档里的一个关键解读**：旧报告的 S1「WebGL off 3.89s / stream 4.40s」
> 只计了渲染进程，gpu-process 的栅格化完全没算。补上之后 WebGL 在本机是 **≥4.5× 于 DOM 的总 CPU**，
> 「WebGL 更省」不成立。旧结论已在压力报告顶部标注失效。

---

## 0. 四个问题的直接回答

**Q1 stream 还能继续减少资源并保持效果吗？→ 基本不能，只剩 1.8%。**
stream 的 60s 增量里，addon 自己的 JS 只占 **0.19–0.30s**；剩下 98% 是「每行 3 个颜色 run」
在 DOM 里的成本（Task 全口径 **530–630µs/每 span·行**，268 个 span / 177 行；其中排版部分
Layout+Recalc 是 236–300µs/span·行，只是子集，不要拿它当总成本）。
五个优化里唯一能减 run 的 `mergeRuns` 在真实语料上 **0 次机会**（命中之间隔着空格，不可能相邻同色）；
其余四个只动 JS，天花板就是那 0.19–0.30s。

**Q2 不 fork 还有别的路吗？→ 有两条，但都不解决「保持 fg 染色」这个约束。**
WebGL 路线在本机是 **5× CPU + 11.8fps**（否决）；canvas overlay 若只画背景色带能便宜，但**视觉变了**；
若在 canvas 上重绘命中文字，那不是「少 fork」，是把 renderer 重写一遍。

**Q3 fork 值不值？→ 对 stream 不值，对 deco 也只是「追平」而非「超越」。**
DOM 渲染器下，任何「部分字符换 fg 色」的方案都必须切 span，cell 属性高亮（WindTerm 那套）
在这里同样要切 span——所以 fork 的最好结果是 deco 追平 stream，**不可能低于 stream**
（追平 = 锚 `≤1.0×` 机制上界；坊间流传的 `0.75×` 属未实证估算，分量反推只能到 0.83–0.88×，
判别实验见断言文档 `H-D5`）。
为了把可选轨 deco 从 3.8–4.4× 修到 1×，要动 buffer 语义 + reflow/alt/reset 全套，ROI 不成立。

**Q4 那该怎么办？→ 默认 stream 不动，把 deco 保留为可选轨但默认不推荐，A7 真 bug 已修复合入（`2008a888`，`doc/highlight-testing-log.md` §5：23/23 全绿），再决定要不要产品级降级。**
详见 §4。

---

## 1. 数据修订：进程树口径 vs 旧的「页内 Task」口径

同一场景（S1，200 行/s × 60s，scrollback 10000，DOM/WebGL 各一轮），全进程 CPU-seconds：

| renderer | track | 全树 CPU-s | renderer | gpu-process | 页内 Task | 帧率 |
|---|---|---:|---:|---:|---:|---:|
| DOM | off | 113.7 | 84.0 | 28.3 | 27.6s | 59.9 |
| DOM | stream | **132.6（+18.9，+16.6%）** | 104.6 | 26.9 | 42.5s | 59.3 |
| DOM | stream（重复轮） | 135.8 | — | — | — | — |
| WebGL | off | **600.6** | 4.8 | 595.3 | 3.5s | 12.4 |
| WebGL | stream | **553.9** | 5.1 | 548.4 | 3.8s | 11.8 |

三条必须记住的推论：

1. **WebGL 的「便宜」是把活搬进了 gpu-process**：renderer 只剩 5 CPU-s，gpu 吃掉 548–595 CPU-s
   （≈9–10 个核跑满）。在本机（SwiftShader 软件 GL）它是 **≥4.5× 于 DOM 的总 CPU**（两轮 4.58–5.19×），
   gpu-process 占 98.5–98.7%，帧率 12fps——不要引用精确到小数点的单轮比值。
2. **旧口径的 WebGL 数字完全不可用于跨 renderer 比较**，只能在同一 renderer 内比轨道。压力报告里
   「WebGL 下 deco 10.5×」的**比值**仍成立，但绝对值不能与 DOM 并列。
3. 运行顺序会偏置 gpu 数字（off 先跑 600.6、stream 后跑 553.9，差 8%），所以同 renderer 内也要看
   重复轮；唯一稳定的是「gpu 占绝对大头」这个量级结论。

> **退化门禁（C4-3）只在 DOM renderer 有效**：WebGL 轮的 C4-3 是 1.99× 压线的假 PASS
> （gpu 的巨量基线把退化淹没了），不得当作「WebGL 已达标」的证据；WebGL 同场景只判
> 「不劣化」（全树 ≤1.2× before 且 fps 不降 5%），不判收益。

**重复性（同机同参数独立两轮）**：DOM 档 ±6%（off 116.2→109.7、stream 135.8→138.2），
WebGL 档 **±17%**（602.9→502.2、556.4→496.3）。所以对外引用**只给「WebGL ≥ 4.5× DOM、
gpu-process 占 98%+」这种量级结论**，不要给精确到小数点的单轮值。两轮方向一致，
「搬家而非省」不依赖某一轮的具体数字。

> 真实 GPU（有硬件加速的机器）上 WebGL 可能完全不同——**本机测不出，本文不做推断**。
> 要下这个结论必须在目标机上重跑同一脚本：`self-test/run-cpu-budget-matrix.sh`。

---

## 2. stream 的成本解剖（为什么只剩 1.8%）

S1 DOM，增量 = stream − off = **+18.9 CPU-s / 60s**：

| 组成 | 量级 | 说明 | 可压？ |
|---|---:|---|---|
| addon JS（扫描 + 切段 + 拼串） | **0.19–0.30s** | 5 组 A/B 里 addon 自身总耗时都在 0.3s 内 | 已无空间（占 1.8%） |
| DOM span 成本（Task 全口径） | 主体 | 268 span / 177 行；**530–630µs/span·行**，3 run/行 ≈ 1588–1886µs/行 | 只在减少 run 数时下降 |
| ↳ 其中排版部分（Layout+Recalc） | 子集 | **236–300µs/span·行**，只是全口径的排版分量，不能与上一行相加或互换 | 同上 |
| gpu-process（合成/栅格） | 26.9（与 off 的 28.3 持平） | 高亮没有显著推高 GPU 侧 | — |

**S7 成对实验（同进程、同语料，唯一低噪声判别）**——地板可以写成公式，但**两级口径不能混用**：
- **① Task 全口径：每多一个被染色的 span，+530–630µs/行**（引用"总成本"只能用这个）；
- **② 其中排版部分（Layout+Recalc）：+236–300µs/行**（只回答"排版占多少"，不是总成本）；
- 另有一轮的分项是 Layout 218 / Recalc 82 / Script 91，**与 ① 不是同一轮，混算会读乱**；
- **span 3 → 1 便宜 1246µs/行**（Task 全口径）；
- 同为 6 个 SGR，`ESC[0m` 换 `ESC[39m` 只差 **22µs/行**（噪声内）→ **成本跟 span 数走，不跟 SGR 条数走**；
- `off + 手工 SGR 3 run/行` ≈ 当前 stream（差 8%，噪声内）→ 地板来自 span 结构，不是我们的拼串写法。

⇒ 任何「减少 SGR 条数 / 加快扫描」的优化都碰不到地板；**只有减少染色段数才能低于它**。

**五个优化的实测结论**（详见 A/B 报告）：

| 优化 | 结论 | 处置 |
|---|---|---|
| `mergeRuns` 合并同色相邻命中 | 真实语料 **0 次**机会；人为造 4 连命中才从 3.87s→0.38s | 删除（无效） |
| `singleReset` 每次染色只 reset 一次 | 性能与现状持平；**但修掉一个真 bug**：修复前每命中 `ESC[0m` 会清掉应用自己设的粗体/下划线/背景色 | **已与 fg 跟踪同批整体修（`2008a888`，`doc/highlight-testing-log.md` §5：23/23 全绿）**：只把 `39m` 转正属于半修（应用的 fg 仍丢）；见 §4-2 |
| `lineCache` 行级缓存 | 132.1 vs 132.6（噪声内）；命中率不足以抵消 Map 开销 | 删除（无效） |
| `noEscFastPath` | 90.5 vs 93.2（噪声内），已被现有 `indexOf` 快路径覆盖 | 删除（无效） |
| `prefilter` 预筛 | 7.3% *页内*，占全进程 2.3% | 删除（无效） |

> 一句话：**stream 不是「还能优化」，而是「已经贴着 DOM 渲染器的地板」。**
> 想再降，只能改一件事——减少颜色 run 的数量（换视觉）或换渲染方式（换引擎）。
>
> **验收口径也要跟着改**：S1 的「轨 − 基线」在重复轮里差到 ±5s（控制轮之间就已如此），
> 所以「某优化应降 X ms」这类验收**不可判**。此后一律用**每行染色段数（span/行）**这种
> 确定性计数做判据，CPU 数字只做旁证。

---

## 3. 各路线判定（含「fork 不是小工程」的定量依据）

| 路线 | 机制 | 定量依据 | 判定 |
|---|---|---|---|
| **保持 stream** | 字节层 SGR | +18.9 CPU-s/60s（+16.6%），59.3fps，掉帧 0.98% | **默认解，不动** |
| **fork xterm 修 deco** | 渲染层叠加对象 | 现状 deco 比 stream 差 **3.8–4.4×**（页内，两轮独立复核）/ 7.8×（扣基线）；两次都在 4 倍量级，与 bundle 无关；修好后最好 = 追平 stream（锚 `≤1.0×` 机制上界；`0.75×` 未实证，判别见 H-D5） | **不做**（ROI 不成立） |
| **fork 加 cell 属性 API** | 模型层属性 | DOM 下仍需为 fg 变化切 span（同地板）；只在 WebGL 有意义，而 WebGL 本机 5× 更贵 | **不做**（前提不成立） |
| **切 WebGL 当默认** | GPU 合成 | 600.6 vs 113.7 CPU-s，12fps | **否决**（本机）；真 GPU 待测 |
| **canvas overlay 画背景色带** | 自绘层 | 无 span、无 trim；但**视觉从「改字色」变成「加色块」** | 备选（需产品接受视觉变更） |
| **canvas overlay 重绘文字** | 自绘层 | 要自己处理 DPR/抗锯齿/连字/选择/搜索高亮 = 重写 renderer | **不做** |
| **产品级降级**（只染尾部 N 行 / 单色 / 预算档） | 减少 run 或行数 | 与 run 数近似线性，理论上可按比例降 | **待定**（需产品定义「可接受的降级」） |

---

## 4. 建议（按顺序，全部可回退）

1. **保留 stream 为默认轨**，文档标注「200 行/s 时约占 0.33 核（全树 +16.6% CPU），帧率不受影响」。
2. **A7 保真缺陷已整体修复合入（`2008a888`；`doc/highlight-testing-log.md` §5：23/23 全绿），禁止只把 `39m` 转正**：修复前每条命中后 `ESC[0m` 会清掉应用设置的
   粗体/下划线/背景色；换成 `39m` 只解决"回到默认色"，**应用原本设的 fg 仍然丢**。
   完整修复 = 实现里**只跟踪应用当前 fg**（原始 SGR 参数串原样保存、命中后原样重放，禁止反编码）；
   bold/underline/bg **不需要跟踪**——命中处不再发 reset，这些属性自然保留，这正是整体修比半修
   更简单的原因。原估 40–60 行 + 覆盖 `ls --color`/`git log --color`/彩色提示符的真机回归；
   实现与判据见 `doc/highlight-route-analysis.md` §5 A7 修复记录。
   **这是保真修复，不是性能优化**，以「高亮不得改变应用原色」为视觉契约，验证见测试日志 §5。
3. **删除其余四个 flag**（mergeRuns / lineCache / noEscFastPath / prefilter）：实测无效，留着是死代码。
4. **deco 保留为可选轨，默认不推荐**：设置项保留，说明写清「持续输出/满缓冲时退化的风险」。
   `a1e74154` 之后仍是 3.84–4.43×（页内，两轮独立复核）／净 7.77×／整树 ≥4×，不再为它改引擎。
5. **若产品愿意接受视觉变更**，再评估 canvas 背景色带（C1）；这是唯一能跳出 span 地板的「不 fork」方案。
6. **真实 GPU 机器上补一次** `run-cpu-budget-matrix.sh`，再决定是否值得给 WebGL 做自动优选——
   在那之前不要基于 SwiftShader 的数字做任何 GPU 相关决策。

---

## 5. 复现与证据

```bash
# 进程树口径（含 gpu-process），DOM/WebGL × off/stream/deco
bash self-test/run-cpu-budget-matrix.sh self-test/2026-11-20-cpu-budget-shots full
# stream 五组 A/B + S7 斜率
bash self-test/run-stream-opt-ab.sh
# 汇总成表
node self-test/cpu-budget-report.mjs self-test/2026-11-20-cpu-budget-shots
```

证据文件：`doc/highlight-stream-opt-ab-report.md`（A/B 与 S7）、
`doc/highlight-route-analysis.md`（机制分析）、`doc/highlight-route-assertions.md`（可证伪断言清单）、
`self-test/2026-11-20-cpu-budget-shots/cpu-budget-table.json`（本文 §1 的原始表）。
