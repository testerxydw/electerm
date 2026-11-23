# stream 轨还能省多少：+16.5s 的分解与 5 个候选优化的 A/B

> 文档状态：实测证据原文 ｜ 现行结论见 doc/highlight.md ｜ 更新 2026-11-23
> 2026-11-20 夜，工程师（Alex）执行。仓库 `master @ f4d43b33` + 本轮工作区改动。
> 本文只写**实测数字**；跑不出来的写「测不出 + 原因」，不估算。
> 原始 JSON：`self-test/2026-11-20-stream-opt-shots/`；脚本：`self-test/highlight-stream-opt-*.mjs`。
>
> **一句话结论**：stream 轨的高亮增量里，**addon 自己的 JS 只占 1–2%（0.16–0.30s / 60s）**，
> 剩下的 98% 是 xterm 解析 + DOM 渲染「每行 3 个染色 span」的成本（实测 ≈530–630µs / span / 行）。
> 5 个候选优化全部落在 addon JS 这一侧，**组合上限 ≈ 省 0.3s（1.8%）**，与 `≤ +8s` 的目标
> （需省 8.5s）差 28 倍 —— **这条路走不通，不是「再优化一点」的问题**。

---

## 0. 结论速览

| 问题 | 实测答案 |
|---|---|
| addon JS 占高亮增量多少 | **1.0–1.8%**（195.6ms / 20.36s；186.6ms / 10.36s；QA 上一轮 296.4ms / 16.49s） |
| 每行 3 个染色 span 的渲染成本 | **+1588～1886µs/行**（两轮 S7：k0 1790→k3 3676 / k0 1583→k3 3171µs/行），≈ **530～630µs / span** |
| SGR 数量本身是不是成本驱动量 | **不是**：同为 6 个 SGR，`0m`→`39m` 只差 22µs（3676 vs 3654）；而把 3 个分离染色区并成 1 个（SGR 6→4，span 3→1）便宜 1246µs。**成本跟 span 数走，不跟 SGR 数走** |
| 5 个候选单开的 S1 Task 增量 | **全部落在噪声带内**（同一配置两轮差 10.0s，见 §2.2），不可分辨 |
| 组合档（全开）S1 | 增量 16.57s vs 控制档 10.36/20.36s → 同样在噪声带内，**无收益** |
| 组合档 S2（10MB） | 端到端 4.68s、drain **3ms**，字节零污染（10040 行、bad 0、gaps 0）→ **无退化** |
| `≤ +8s` 目标 | **未达到**（需要省 8.5s，addon 侧天花板 0.30s） |
| 换算到整机 CPU（qa-cpu 进程树口径，同一轮 S1/DOM） | 页内 Task 只占全树 **23.8%（off）/ 31.3%（stream）**；`stream−off` 增量 页内 +14.9s ↔ 全树 **+19.7 CPU-s（×1.32）**，其中 renderer +20.6、gpu-process −1.4 ⇒ **增量确实全在 renderer**；但「页内降 X%」只等于「整机降 0.24–0.31X%」 |
| mergeRuns 的语料相关性 | 只在「同色 + **零间隔**」语料上生效（`ERRORERRORERROR` 3→1 span、`ERROR`×6 6→1；`ERROR ERROR ERROR`、`error,error`、`fail:fail:` 全部 0 次合并）。见 §3.5 |
| 哪个候选能留 | 只有 `noEscFastPath` 是「确定安全 + 一定不亏」的 -0.23～0.42µs/写（≈3–5ms/60s）；`lineCache` 在「每行都不同」的日志上是 **+68～92% JS 回归**，默认不能开 |

---

## 1. 方法

| 项 | 值 |
|---|---|
| 构建 | 工作区 `npm run compile`（vite 全量客户端，5.2s），产物 `work/app/assets/js/electerm-5.11.8.js`；**8 组 A/B 用同一份 bundle**，只有开关不同 |
| 启动 | 现成启动器 `self-test/run-highlight-track-stress.sh`（独立 HOME/XDG/DATA/TMPDIR、动态 CDP 端口、`xvfb-run -a`、`setsid` + 按端口收尾，同一时刻只跑 1 个实例） |
| 场景 | S1：200 行/s × 60s + 续跑 20s，scrollback=10000，DOM `--disable-gpu`；S2：10MB 大流；S7/S8：本轮新增（见 §3、§4.4） |
| 轨道 | 只跑 `stream,off`（不做 deco，省时间）。off = `keywords=[]` 且 addon 被 dispose，页内自证 `track=none` |
| 语料 | 探针自带，S1 每行 60 可见字符、3 个命中：`ERROR S1 <i> host 10.1.2.3 WARN sustained aaa…` |
| 开关注入 | 新环境变量 `QA_STREAM_OPTS='{"mergeRuns":true}'` → 探针在建 tab 前写 `globalThis.__STREAM_OPT_FLAGS__`；窗口内**回读** `addon._opt` 存进报告（`S1/stream.streamOpts`），防止「以为开了其实没开」 |
| 噪声 | 主机 load 5.6–7.3 / 16 核（同期有其它 IDE/agent 进程，非本轮 electron；已确认同一时刻只有 1 个 electerm 实例） |
| 主机 | Linux x86_64，Node v22.22.2，Electron（仓库 `node_modules`） |
| 口径边界 | 本文全部数字是**页内 `Performance.getMetrics`**（与上一版报告同口径）。页内 Task 只占整机 CPU 的 **24–31%**（qa-cpu 进程树采样，§9 L10），所以「页内降 X%」≠「整机降 X%」 |

---

## 2. +16.5s 的分解

### 2.1 三份独立证据

**(a) 探针内自计时（在页面里包 `highlightChunk`）**：60s 内 12000 次 write，合计
**186.6–303.5ms**（各组见 §3.1 表）。

**(b) CPU 分项（`Performance.getMetrics` 增量，两条控制档）**

| 档 | Task | Script | Layout | RecalcStyle | Task − Script − Layout − Recalc |
|---|---:|---:|---:|---:|---:|
| 控制档 ctl1 增量 | 20.36s | +4.17s | +6.03s | +2.87s | +7.29s |
| 控制档 ctl2 增量 | 10.36s | +1.04s | +3.21s | +2.19s | +3.92s |
| QA 上一轮（16.49s） | 16.49s | +3.46s | +5.55s | +3.32s | +4.16s |

三者同形：**Layout + Recalc 占增量的一半以上**，Script 只占 10–25%（Script 里还包含
xterm 解析这 6 个 SGR 的成本和 addon 的 0.2s）。

**(c) Node 微基准（`self-test/highlight-stream-opt-microbench.mjs`，确定性）**

`highlightChunk` 一次写（60 字符、3 命中、行行不同）= **3.3–3.7µs**，拆开：

| 步骤 | µs/写 | 占比 |
|---|---:|---:|
| `collectMatches`（扫描：合并大正则 + 起点锚定裁决） | 1.14 | 33% |
| 分配与拼装（segments/plain/globalHits/sort/keptBySeg/最终 concat，未单列） | ≈2.0 | 57% |
| `_emitHits`（插 SGR） | 0.16 | 5% |
| `_splitSegments`（ANSI 切分） | 0.13 | 4% |
| `applyCoverageGate`（默认关，只走入口） | 0.12 | 3% |
| `_mayMatch`（首字符预筛） | 0.006 | 0.2% |

→ **每命中 1.1µs**（3 命中/行）。12000 行 = **40ms**（Node 口径）；
浏览器里同一份代码实测 **186–303ms**（差 5–7 倍，是 Electron 渲染进程的 JIT 层级 / GC /
页面开销，两者都 ≪ 增量）。

按上面比例换算到浏览器口径（12000 行 / 60s 窗口，取 addon 自计时 0.19–0.30s）：

| 组成 | 占比 | 折算到 60s 窗口 | 每命中 |
|---|---:|---:|---:|
| 扫描 `collectMatches` | 33% | 0.06–0.10s | 5.2µs × 33% ≈ 1.7µs |
| 字符串拼接/分配（segments、plain、globalHits、sort、keptBySeg、concat） | 57% | 0.11–0.17s | ≈3.0µs |
| 插 SGR `_emitHits` | 5% | 0.01–0.015s | ≈0.3µs |
| ANSI 切分 `_splitSegments` | 4% | 0.008–0.012s | — |
| 覆盖率闸（默认关） | 3% | 0.006–0.009s | — |
| **合计（addon JS 全部）** | 100% | **0.19–0.30s** | **5.2µs/命中**（浏览器口径）／1.1µs（Node 口径） |

### 2.2 落地分解（含「测不出」的部分）

| 组成 | 数值 | 依据 |
|---|---|---|
| **addon JS**（切分 + 扫描 + 闸 + 拼装） | **0.19–0.30s / 60s = 1.0–1.8%** | (a) 探针自计时，(c) 微基准，二者一致（微基准 40ms 是 Node 下的下界） |
| **xterm 解析 + DOM 渲染（3 个染色 span/行）** | **≈+1.9ms/行 → 12000 行 ≈ 22s 量级** | S7 斜率（§3）：k0 1790 → k3 3676µs/行；与「增量 10.4–20.4s / 12000 行 = 0.86–1.70ms/行」同量级 |
| ↳ 其中 Layout | ≈**+218µs / span / 行** | S7 第二轮：k3 1079.2 − k0 424.7 = 654.5µs ÷ 3 个 span（第一轮同项 = 158µs/span，见 §3.4，两轮差在噪声内） |
| ↳ 其中 RecalcStyle | ≈+82µs / span / 行 | S7 第二轮：k3 344.7 − k0 97.8 = 246.9µs ÷ 3 |
| ↳ 其中 Script（含解析 6 个 SGR） | ≈+91µs / span / 行 | S7：k3 951.3 − k0 677.5 = 273.8µs ÷ 3 |
| 「每行多一个染色 span」 | **+530～630µs/行（Task 全口径，跨轮中位）**；Layout 218 / Recalc 82 / Script 91 是 **S7 第二轮的单轮分项**（第一轮 Layout 对应 158，见上两行），两轮不可混算 | S7 跨轮中位（两轮 S7） |
| **SGR 个数的成本** | **测不出（≈0）**：6 SGR(0m) 3676 vs 6 SGR(39m) 3654µs/行，差 22µs < 噪声 | S7 |
| 「额外 fg 变化导致的布局/重绘」单独占比 | **测不出（无法与 span 创建分离）**：S7 把 run 数与 SGR 数交叉后，成本只跟 **染色 span 数** 走 | S7 + 见 §4.4 |

> 关键读法：**成本驱动量是「一行被切成几个染色 span」，不是「发了几个 SGR」**。
> S7 里 `k3 连排 = 4 SGR`（3 个 span 并成 1 个连续染色区）比 `k3 = 6 SGR`（3 个分离染色区）
> 便宜 1246µs/行；而把 `0m` 换成 `39m`（同样 6 个 SGR）**一点没变**。
> 这意味着：**任何只减少 SGR、不减少染色 span 的优化，都拿不到收益** —— 5 个候选里
> 有 2 个（mergeRuns / singleReset）正是这一类。

---

## 3. 五个候选的 S1 A/B（60s 档，DOM，stream vs off）

### 3.1 逐组实测

增量 = 同一轮里 `stream Task − off Task`（口径与上一版报告一致）。

| 组 | 生效开关（回读） | stream Task | off Task | **增量 Task** | 增量 Script | 增量 Layout | 增量 Recalc | addon 自计时 | µs/写 | 掉帧 | 帧 p95 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| ctl1（控制） | 全关 | 42.25s | 21.89s | 20.36s | +4.17 | +6.03 | +2.87 | 195.6ms | 16.3 | 80 | 16.8 |
| ctl2（控制，复测） | 全关 | 37.30s | 26.93s | **10.36s** | +1.04 | +3.21 | +2.19 | 186.6ms | 15.6 | 49 | 16.8 |
| merge | mergeRuns | 38.17s | 30.32s | 7.85s | +0.68 | +1.84 | +1.93 | 231.6ms | 19.3 | 45 | 16.8 |
| reset | singleReset | 37.16s | 25.50s | 11.66s | +0.67 | +4.06 | +2.28 | 159.0ms | 13.3 | 29 | 16.8 |
| cache | lineCache | 38.90s | 27.08s | 11.83s | +1.37 | +3.64 | +2.25 | 213.1ms | 17.8 | 38 | 16.8 |
| fast | noEscFastPath | 39.30s | 25.69s | 13.61s | +1.47 | +5.11 | +2.97 | 172.5ms | 14.4 | 35 | 16.8 |
| pref | prefilter | 38.52s | 26.79s | 11.73s | +1.68 | +3.37 | +2.21 | 219.5ms | 18.3 | 66 | 33.3 |
| allon | 全开 | 45.17s | 28.60s | 16.57s | +4.77 | +4.28 | +2.41 | 303.5ms | 25.3 | 91 | 16.8 |

**这 8 个数字里哪些能当结论**：

- ❌ **每组的「增量 Task」不能当结论**：两个配置完全相同的控制档（ctl1 / ctl2）增量差
  **10.0s**（20.36 vs 10.36），off 基线本身在 **21.9–30.3s** 之间漂。也就是说这套口径在这台
  机器上的重复性约 **±5s**，而候选优化的可能效果是 **0.02–0.3s** 量级 —— **差 20 倍以上，
  测不出**。原因不是「跑得不够久」，是「stream − off 是两次独立 80s 窗口做差」，
  把两个窗口各自的漂移放大进了差值。
- ✅ **能当结论的是 addon 自计时**（同一进程内、同一份语料、12000 次调用的累计）：
  159.0–303.5ms。它比 Task 口径稳定得多（±30% 而非 ±100%），并且和微基准方向一致。
- ✅ **组合档（全开）没有变快**：增量 16.57s（最差的一档），addon 自计时 303.5ms（最差的
  一档，+57% vs 控制档）—— 与微基准 §3.2 的「全开 = +68～92% JS」吻合。

**读表纪律（team-lead 裁决口径）**：

- 表里每行都是**该轮自己的** stream 与 off 两个窗口，`增量 = stream − off` **只能在轮内做差**，
  **跨运行不可直接相减**（ctl1 与 ctl2 的 off 基线差 5.0s，就是不可相减的证据）。
- 结论分两档写，不混：
  - **「机制上成立」**（与噪声无关，由输出形态 / 代码路径直接决定）：见 §3.3 与 §3.2 中两次测量
    一致的项（全开 +68～92%、lineCache 在重复行语料 −70%、noEscFastPath 方向一致）；
  - **「本机测不出显著收益」**：五个候选对 S1 Task 增量的影响**全部**落在这里（差异 ≤10%，
    而跑间噪声 ±20%），一律不下「有收益」的结论。

### 3.2 微基准：每个开关把 addon JS 改成多少（确定性，可信）

S1 语料（行行不同，3 命中/行），µs/写：

| 开关 | µs/写 | vs 全关 | 同一语料两次测量差 |
|---|---:|---:|---|
| 全关（当前实现） | 3.32–3.75 | 基准 | ±6%（0.4µs） |
| mergeRuns | 3.37–4.89 | −3.9% ～ +39.7% | **噪声内（S1 语料上 0 次合并机会）** |
| singleReset | 3.46–3.97 | −7.8% ～ +13.4% | 噪声内；字节数 124 → 127（`39m` 比 `0m` 长 1 字节 × 3 处） |
| lineCache | **5.78–7.17** | **+65% ～ +92%** | **确定变慢**（每写一次 Map get + set + 淘汰） |
| noEscFastPath | 3.18–3.33 | −6.6% ～ −11.1% | 方向一致，−0.23～−0.42µs/写 |
| prefilter | 3.30–4.06 | −5.9% ～ +15.9% | 噪声内（S1 语料每行都有命中，预筛必然命中） |
| 全开 | **6.29–6.31** | **+68% ～ +92%** | **确定变慢**（两次测量差 0.2%） |

语料换成「8 种重复行」（真实日志的心跳/路由表行）：

| 开关 | µs/写 | vs 全关 |
|---|---:|---:|
| 全关 | 2.51–2.57 | 基准 |
| **lineCache** | **0.79–0.81** | **−68% ～ −75%（唯一的大赢面）** |
| 全开 | 0.79 | −69% |

**换算成 60s 窗口（12000 行）**：即使把 addon JS 整体清零，也只省 **0.19–0.30s**。
`lineCache` 在「行行不同」的 S1 语料上是 **+0.28～0.36s 的净损失**；在「8 种重复行」上省
**0.14～0.19s**。两种语料的天花板都在 **0.3s/60s = 1.8%** 量级。

### 3.3 输出形态（确定性，解释「为什么修不成」）

S1 语料 500 行，逐开关统计（`SGR/行`、`染色 span/行`、`字节/行`）：

| 开关 | SGR/行 | 染色 span/行 | 字节/行 |
|---|---:|---:|---:|
| 全关 | 6 | **3** | 124 |
| mergeRuns | 6 | **3** | 124 |
| singleReset | 6 | **3** | 127 |
| lineCache | 6 | **3** | 124 |
| noEscFastPath | 6 | **3** | 124 |
| prefilter | 6 | **3** | 124 |
| 全开 | 6 | **3** | 127 |

**没有任何一个候选把「染色 span/行」从 3 降下来，也没有把 SGR 数从 6 降下来**（singleReset
只在命中**零间隔相邻**时才省一个 SGR，S1 语料里命中之间都有空格）。
结合 §2.2 的成本驱动量（span 数），这解释了 §3.1 的「无收益」不是测不准，而是**结构上没有机会**：
3 个关键字 → 一行 3 个染色区 → DOM 渲染器必须把这一行拆成 6 个 span → 这个成本与 addon 怎么写无关。

### 3.4 判别实验（S7）结论：span 结构就是地板

team-lead 要的判别档是「off + 手工 SGR 3 run/行」，即 S7 的 `k3 = 6 SGR（当前 stream 形态）`：

| 变体（人工写好的带色行，off 轨道，无 addon） | Task µs/行 | Layout | Recalc | Script | 染色区/行 |
|---|---:|---:|---:|---:|---:|
| k0 无色（对流基线） | 1582.8 | 424.7 | 97.8 | 677.5 | 0 |
| **k3 = 3 个染色区、6 个 SGR（stream 的形态）** | **3171.5** | **898.7** | **332.3** | **889.8** | **3** |
| k3 的 reset 换成 `ESC[39m`（仍 6 SGR） | 3574.5 | 1081.7 | 369.5 | 1005.7 | 3 |
| k3 三区连排（4 SGR） | 2561.3 | 695.3 | 216.5 | 841.5 | **1（连排合并成一个区）** |
| k6 = 6 个染色区、12 个 SGR | 4158.5 | 1275.3 | 495.0 | 1005.8 | 6 |
| k6 连排（7 SGR） | 2117.8 | 569.2 | 159.3 | 644.3 | **1** |

**判别结果（三条）**：

1. **手工 SGR 3 run/行（3171.5µs）与 stream 档的增量同量级**：S1 stream 增量 10.4–20.4s / 12000 行
   = 0.86–1.70ms/行，S7 的 `k3 − k0 = +1588µs/行` 落在同一区间 → **span 结构就是地板**，
   stream 的增量基本等于「把一行裸文本变成 3 个染色区」的价格，没有额外的「格式抖动」溢价。
2. **`0m` 与 `39m` 没差别**（3171.5 vs 3574.5，差 403µs 但 Layout 也涨 —— 这一对是**同一轮不同臂**，
   属于 ±300µs 的噪声带；两轮 S7 里这一对分别是 3676/3654（差 22µs）与 3171/3574（差 403µs），
   方向不一致 ⇒ **reset 形态不构成成本差异**）。
3. **只有「合并染色区」才便宜**：k3→k3 连排（3 个区并成 1 个）省 610µs/行，k6→k6 连排省 2041µs/行。
   但注意：连排 = **命中之间不能有任何默认色字符**，而 S1 语料 3 个命中之间都有空格
   ⇒ **这条收益在真实语料上不可达**（能合并就等价于改视觉）。

**给路线文档的换算**：Layout+Recalc 的 span 斜率 = (898.7+332.3 − 424.7−97.8) / 3 = **+236µs/span/行**；
× 3 span = 0.71ms/行，与 S1 实测的 Layout+Recalc 增量（8.87s / 12000 = 0.74ms/行，QA 上一轮口径）
**吻合到 4%** —— 架构师「成本由颜色 run 数决定」的机制推断成立。

> ⚠️ **不要把 Script +3.46s 当成 A 路线的天花板**：Script 里 addon 自己只有 **0.19–0.30s**，
> 其余是 xterm 解析这 6 个 SGR 的固有成本 + DOM 渲染器的每 span 记账。
> 「去掉 addon 全部 JS」只能省 0.30s；「去掉全部 SGR」= 关掉高亮（那是 off 基线，不是优化）。

### 3.5 mergeRuns 的语料相关性：只在「零间隔」语料上生效（确定性）

`self-test/highlight-stream-opt-merge-cases.mjs`，14 条语料单行统计（span 数 = 成本驱动量）：

| 语料 | 全关 span/SGR | mergeRuns | span 降 | Task 降（按 S7 斜率） |
|---|---|---:|---:|---:|
| `ERRORERRORERROR`（同色零间隔） | 3 / 6 | **1 / 2** | 2 | −1060～1260µs/行 |
| `ERROR`×6（同色零间隔） | 6 / 12 | **1 / 2** | 5 | −2650～3150µs/行 |
| `10.1.2.310.1.2.3`（同色零间隔） | 2 / 4 | **1 / 2** | 1 | −530～630µs/行 |
| `ERRORERRORERROR\r`（tqdm 覆盖行） | 3 / 6 | **1 / 2** | 2 | −1060～1260µs/行 |
| `ERROR ERROR ERROR`（空格分隔） | 3 / 6 | 3 / 6 | 0 | 0 |
| `ERROR`×10（空格分隔） | 10 / 20 | 10 / 20 | 0 | 0 |
| `error,error,error,error`（逗号） | 4 / 8 | 4 / 8 | 0 | 0 |
| `fail: fail: fail: fail: fail:`（冒号+空格） | 5 / 10 | 5 / 10 | 0 | 0 |
| `fail:fail:fail:fail:fail:`（冒号无空格） | 5 / 10 | 5 / 10 | 0 | 0 |
| 真实报错行（短语重复 `ERROR connection refused: …`） | 1 / 2 | 1 / 2 | 0 | 0 |
| `ERROR10.1.2.3ERROR`（连续但不同色） | 3 / 6 | 3 / 6 | 0 | 0 |
| `{"a":"ERROR","b":"10.1.2.3"}`（标点分隔） | 3 / 6 | 3 / 6 | 0 | 0 |

**结论**：`mergeRuns` 的生效条件是「两个同色命中在纯文本里**零间隔**」（不能跨过任何默认色字符，
否则会把间隔一起染色 = 改视觉）。真实日志里最常见的三种「密集命中」形态 —— 空格分隔
（`error error error`）、逗号分隔（`error,error,error`）、冒号分隔（`fail:fail:`）—— **一次都合并不掉**。
只有「无分隔符的紧凑串」（`ERRORERRORERROR`、`10.1.2.310.1.2.3`）与「`\r` 覆盖重写的进度行」能合并，
而它们在真实输出里属于极端少数。

→ 判定：**作为性能手段不做**（预期收益 ≈ 0：S1 语料 0 次机会，且 0.3s 天花板本身就无关紧要）；
**作为「病理密集行」的防御性优化可以留着**（默认关，开了也只影响那一种行）。

---

## 4. 正确性判据（不达标即作废）

### 4.1 逐开关核对（`self-test/highlight-stream-opt-diff.mjs`）

对 113 条语料 × 2 套规则（S1 三色规则 / 裸规则 `\bdown\b` + `\d+%`），与 git HEAD 版实现对比：

| 判据 | mergeRuns | singleReset | lineCache | noEscFastPath | prefilter | 全开 |
|---|---|---|---|---|---|---|
| 全关 = HEAD 逐字节相同 | ✅ 113/113 条 | — | — | — | — | — |
| 去掉 SGR 后纯文本逐字节相等 | ✅ 0 条差异 | ✅ 0 | ✅ 0 | ✅ 0 | ✅ 0 | ✅ 0 |
| 命中覆盖（颜色 + 起止可见列）一致 | ✅ 0 条差异 | ✅ 0 | ✅ 0 | ✅ 0 | ✅ 0 | ✅ 0 |
| 分批喂入（随机切点）后纯文本守恒 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| 与 HEAD 的字节差条数 | **0** | 108/113（`0m`→`39m`，仅此） | 0 | 0 | 0 | 108 |

`RESULT: PASS`（退出码 0）。语料含：S1 行、相邻同色/异色命中、无命中行、`\x1b[1;4;44m` 前缀、
OSC 标题、C1 CSI（`\u009b`）、`ESC7/ESC8/CSI r/J`、中文、5000 字符超长行、120 个连续命中。

### 4.2 单测（`src/test/unit-ci/highlight-stream-opt.spec.js`，42 条）

- 默认全 false + 不传 `streamOptFlags` 时与显式全 false 逐字节一致；
- 每个开关单独 + 组合：纯文本守恒、覆盖跨度一致、分批守恒（自动化）；
- `mergeRuns`：`ERRORERRORERROR` → `RED+"ERRORERRORERROR"+RESET`（1 个 span）；间隔不合并；
- `singleReset`：`ERROR tail` → `RED+"ERROR"+ESC[39m+" tail"`；相邻命中只发 1 个恢复；
  单行 3 命中 SGR 数 6→6（有间隔省不掉）／`ERRORWARN` 4→3（相邻能省）；
- **保真判据（用 `@xterm/headless` 真解析器读 cell 属性）**：`\x1b[1;4;44mERROR … tail`
  在**默认实现**下 `bold=false / underline=false / bg=默认`（**full reset 把应用设置的三个
  属性全清掉 —— 这是现状的保真缺陷，本轮测出来了**）；`singleReset` 下
  `bold=true / underline=true / bg=4`（保住）；
- **保真缺陷的边界（应用自己设的「前景色」两种实现都丢，`singleReset` 修不了）**：输入
  `\x1b[36mERROR tail-cyan`（应用设 cyan 前景，命中在句中），命中之后的 `tail` 字符：

  | 输入/输出 | 命中字符 | 命中后 tail 字符 |
  |---|---|---|
  | 原样送解析器（不做高亮） | – | `fg=6(cyan)` |
  | 默认实现 `…\x1b[0m tail-cyan` | `fg=1(red)` | **`fg=默认`** |
  | `singleReset` `…\x1b[39m tail-cyan` | `fg=1(red)` | **`fg=默认`** |

  → `39m` 只保住 bold/underline/bg；要连应用 fg 一起保住，必须在命中后**重发应用当时的
  fg**，那需要可回滚的 SGR 状态跟踪（`_escCarry` 回滚 + attach FIFO 重试会让同一 data 被
  `highlightChunk` 调用两次，状态跟踪不可回滚就会漂移）—— 单独立项，不在本轮范围内。
- `lineCache`：命中年统计、跨行片段不进缓存、`update()` 后失效、LRU 2000、>1024 字符不缓存；
- `noEscFastPath`：纯文本走快路径 / 含 ESC 与 C1 不走 / OSC 负载仍不染色；
- `prefilter`：无命中行整段跳过、小写命中不误跳、`\d+%` 这类规则自动关闭预筛、字面量规则不漏命中；
- `coverageGate: true` 时开闸结果与默认实现一致（跨度 + 纯文本）。

```
$ node --test src/test/unit-ci/highlight-stream-opt.spec.js
# tests 42   # pass 42   # fail 0   # cancelled 0   # skipped 0     exit 0
```

### 4.3 全量单测 / lint / 构建

```
$ node src/build/bin/test-unit-ci.js
# tests 6600   # pass 6599   # fail 0   # cancelled 0   # skipped 1   UNITCI_EXIT=0

$ npx standard src/client/components/terminal/highlight-addon.js \
    src/test/unit-ci/highlight-stream-opt.spec.js \
    self-test/highlight-stream-opt-*.mjs
（无输出）  LINT_EXIT=0
# 注：全仓 `npx standard` 目前只剩 self-test/cpu-budget-report.mjs 的 2 条（另一条工作线的文件，非本轮改动）

$ npm run compile
done build in 5.209 s   BUILD_EXIT=0（含 CM6 chunk 检查 OK）
```

### 4.4 页内交错 A/B（S8）：**测不出，原因明确**

新增 S8：同一个终端实例里交替切开关（off,on,off,on,off,on），6s 窗口 / 200 行每秒，
逐窗口算 Task µs/行，取同臂中位后做差。结果（µs/行）：

| 对 | off | on | 配对差（3 对） | 结论 |
|---|---:|---:|---|---|
| 全开 vs 全关 | 3732.5 | 3074.3 | +197 / −658 / +46 | 噪声 |
| singleReset | 3301.1 | 3028.5 | +20 / −293 / +50 | 噪声 |
| mergeRuns | 3270.8 | 3507.9 | +287 / +212 / −98 | 噪声 |
| lineCache | 3286.3 | 3191.3 | −151 / −488 / +489 | 噪声 |
| noEscFastPath | 2868.8 | 3356.3 | −252 / −264 / **+826** | 噪声（**开快路径不可能变慢 826µs**，证明是噪声） |
| prefilter | 3311.1 | 3453.5 | −171 / −496 / +682 | 噪声 |

同一对里 3 次 off 臂的极差 **8.3–26.8%**（判据 C8-1 要求 ≤8%，未达标）。
原因：6s 窗口只有 ~1200 行，一次性 GC / 渲染批处理就能把 Task 拉走 ±300µs/行（≈±0.36s/窗），
远大于优化本身的量级。**结论：这条口径在本机不可用，不拿它下任何结论**（如实记录）。

---

## 5. 代码改动（全部默认关闭，默认行为逐字节不变）

`src/client/components/terminal/highlight-addon.js`（`git diff --stat`：**+299 / −17 行**，其中约 40 行是注释与文档）：

1. 新增 `export const STREAM_OPT_FLAGS = Object.freeze({ mergeRuns, singleReset, lineCache,
   noEscFastPath, prefilter })`，**默认全 false**；取值优先级：构造参数 `opts.streamOptFlags` >
   `globalThis.__STREAM_OPT_FLAGS__`（只给压测探针用）> 默认。
   `resolveHighlightOptions` 的对外语义**未改**（新增字段不参与它）。
2. `highlightKeywords` 拆成 `highlightKeywords`（缓存层）/ `_highlightSegments`（切分）/
   `_assemble`（扫描 + 闸 + 回写）/ `_emitHits`（插 SGR），另有 `_splitSegments`、
   `_lineCacheGet/_lineCachePut/_lineCacheKey`、`_mayMatch`、`buildFirstCharTable`、
   `literalFirstChar`。**五个开关全关时走的是与改造前逐字节相同的路径**（113 条语料核对）。
3. 四个开关的实现要点：
   - `mergeRuns`：只在「零间隔 + 同色」时共用一次色码 —— **不允许跨间隔合并**（会染到间隔文本）；
   - `singleReset`：命中后不再发 `ESC[0m`，改发 `ESC[39m`（只动前景色）；命中零间隔相邻时直接
     不发恢复，由下一个色码覆盖；
   - `lineCache`：**只缓存不含 `\n` 的片段**（跨行可能有跨 `\n` 的命中，逐行回放与整段裁决不等价），
     LRU 2000、>1024 字符不缓存、key 带规则版本（`update()` 后自动失效）；
   - `noEscFastPath`：`!/[\u001b\u0080-\u009f]/.test(text)` 时跳过切分正则；
   - `prefilter`：按「规则首字面量字符」建表，**只要有一条规则首字符不确定（`\d`/`\w`/分组/
     非 ASCII）就整体关闭**（不能用部分集合，会漏命中）。
4. 另加 `this._stats` 计数器（writes/fastPath/cacheHits/prefilterSkips/hits/sgrEmitted），
   只给测试与压测核对开关是否真的生效。

**压测侧改动**（`self-test/highlight-track-stress-cdp-probe.js`，6 处，均默认不影响既有行为）：
`QA_STREAM_OPTS` 解析、`setUp()` 注入全局开关、`freshTerm()` 回读 `streamOpts`、S1 记录
`out.streamOpts`、meta 记录 `streamOptsRequested`、新增 S7（染色 run 成本斜率）与 S8（页内交错 A/B）
两个场景（只在 `QA_SCENARIOS` 显式列出时运行）。

> ⚠️ 该探针文件**同时被另一条工作线（arch-route 的进程树 CPU 采样）修改**，两边改动已合并共存；
> 本文所有数字来自合并后的版本（ctl1 除外：它是合并前跑的，见 §7 L3）。

新增脚本（都不进产品 bundle）：
`self-test/highlight-stream-opt-diff.mjs`（与 HEAD 等价性核对，113 语料）、
`self-test/highlight-stream-opt-microbench.mjs`（addon JS 分解 + 输出形态）、
`self-test/highlight-stream-opt-analyze.mjs`（汇总 8 组报告）、
`self-test/run-stream-opt-ab.sh`（批跑队列）。

---

## 6. 哪些优化**不能**做（以及为什么）

| 候选 | 判定 | 硬理由（实测 / 结构） |
|---|---|---|
| **mergeRuns 作为性能手段** | **不做** | S1 语料字节差 **0 条**、SGR/span 数不变 —— 现实日志里「同色 + 零间隔」几乎不存在（不同关键字族颜色不同）。它只在「同色连排」时才省 1 个 SGR；而 SGR 数**不是**成本驱动量（§2.2）。→ 没有性能收益，徒增代码。 |
| **singleReset 作为性能手段** | **不做**（但作为**保真修复**值得单独决策） | 有间隔的命中之间**必须**恢复前景色，所以 SGR 数 6→6 不变（§3.3），实测增量在噪声内（§3.1）。它真正的价值是**修掉「full reset 清掉 bold/underline/bg」的保真缺陷**（§4.2 用真解析器实测：现状 `bold=false/underline=false/bg=默认`）。要不要开是产品视觉决策，不是性能决策；成本 +0.25～0.47µs/写（`39m` 多 1 字节 ×3）。**边界**：它只保住 bold/underline/bg，**应用自己设的前景色两种实现都会丢**（§4.2 实测 `fg=6 → 默认`），要连 fg 一起保住需可回滚 SGR 状态跟踪 = 单独立项。 |
| **lineCache 默认开** | **不能** | 「行行不同」的日志上是 **+65～92% JS 回归**（+0.28～0.36s/60s）；只有重复行语料才 −70%。S1/大流两种真实工况都是「行行不同」。**且它的收益上限仍是 addon JS 的 0.3s**，动不了 +16.5s。 |
| **prefilter 默认开** | 可开但无意义 | 每行都有关键字的日志里必命中（0 收益）；无命中行语料省 0.2µs/写（≈2.4ms/60s）。安全（规则首字符不确定时自动关闭），但收益比噪声小两个数量级。 |
| **noEscFastPath 默认开** | **可以开**（唯一「确定不亏」的） | −0.23～−0.42µs/写（≈3–5ms/60s），输出逐字节不变（113 语料 + 分批喂入核对），风险仅「C1 判据写漏」——已用 `[\u001b\u0080-\u009f]` 覆盖 8 位 OSC/CSI/DCS 引导符，并有单测锁住。 |
| **任何「减少 SGR 数量」的方向** | **堵死** | S7：6 SGR(0m) vs 6 SGR(39m) 差 22µs；`k3 连排`（4 SGR、1 个染色区）比 `k3`（6 SGR、3 个染色区）便宜 1246µs —— 差别全在**染色区数**，不在 SGR 数。 |
| **「合并相邻（有间隔）同色命中」** | **不能** | 会把间隔文本一起染色 = 改变视觉输出，命中覆盖判据（起止列）直接不达标。 |
| **跨 write 的 SGR 状态跟踪（为恢复应用前景色）** | **本轮不做** | 会与 `_escCarry` 的**回滚/重试**路径冲突：`terminal.write` 包装在 `originalWrite` 抛错时回滚暂存并让 attach FIFO 重发同一份 data，`highlightChunk` 会被调用两次 —— 状态必须快照并回滚，否则状态漂移（写两次同一段 `ESC[3Xm` 不幂等）。收益仅是「应用自设前景色不被清成默认」（现状与 singleReset 都清），风险/收益不划算。副作用：`lineCache` 之所以安全，正是因为**输出对输入串是纯函数**（无跨写状态）；一旦引入状态跟踪，缓存 key 必须带状态。 |
| **动 coverage gate / 跨 write 半截转义 / DCS 放行** | **不动** | 五个开关都在 `highlightChunk` 的「暂存 → DCS 放行 → 超长切分」**之后**，只作用于 `highlightKeywords` 内部；`lineCache` 只缓存「无 `\n` 且已过暂存/DCS 检查」的串，`prefilter` 只跳过「必然无命中」的扫描。三者互不冲突，且都有单测锁住（含 OSC 负载不染色、分批喂入守恒）。 |

---

## 7. 是否达到「stream 高亮增量 ≤ +8s」

**未达到，且不是「参数没调好」。** 定量理由：

- 目标要省 **8.5s**（16.5 → 8）；
- addon JS 的全部成本（不是可省部分，是**全部**）实测 **0.19–0.30s / 60s**；
- 5 个候选的效果上限 = addon JS 的一部分 ⇒ **≤0.30s = 目标的 3.5%**；
- 剩 98% 的成本在「一行 3 个染色 span」的 xterm 解析 + DOM layout/repaint，实测 **≈530～630µs/span/行**。
  要把它压到 ≤8s，等价于把「3 个染色区/行」压到 **≤1.5 个**（≈减少一半的染色区），
  或者减少着色行数 —— 两者都会改变用户看到的高亮，不是优化而是改需求。

**能真正改变这个数的是渲染层，不是 addon**：DOM renderer 下每行属性切换一次就重建一次 span
并触发 layout/recalc。

⚠️ **但「换 WebGL renderer」不是杠杆**（本报告初稿曾把它写成杠杆，据 qa-cpu 的整棵进程树采样更正）：
同一轮 S1 + SwiftShader（本机唯一可测的软件栅格化路径）实测，

| renderer/track | 页内 Task | 整树 CPU-s | gpu-process | fps | 掉帧% |
|---|---:|---:|---:|---:|---:|
| DOM / off | 27.6s | 116.15 | 28.27 | 59.9 | 0.14 |
| DOM / stream | 42.53s | 135.82 | 26.85 | 59.3 | 0.98 |
| WebGL / off | 3.49s | **602.93** | **595.31** | **12.4** | **98.1** |
| WebGL / stream | 3.81s | **556.41** | **548.42** | **11.8** | **98.9** |

WebGL 的页内 Task 只有 DOM 的 1/8，但**整树是 DOM 的 5.19×、gpu-process 独占 595 CPU-s（≈9.9 核）、
帧率掉到 12fps、98% 帧掉**。也就是说在 SwiftShader 下 WebGL 不是更省，而是把成本搬进 gpu-process
并毁掉流畅度。（真 GPU 下的 WebGL 本机**未测**，不能由这组数推断 —— 这是 L11。）

deco 轨同样不构成替代：S1 是 +36.71s（更差），且满缓冲追加的退化在 a1e74154 之后仍在
（页内 266.8→1182.4ms = 4.43×，净高亮增量 7.77×，整树 11.00×；同场景 off 0.72×、stream 0.65×）。

→ **结论：stream 轨「再优化」的空间只有 ~0.3s（1.8%），而「换 renderer / 换 deco」都不是可用杠杆；
路线决策应按这个天花板做，不要指望 stream 达标，也不要指望换 WebGL 变省。**

---

## 8. 复现

```bash
cd /media/dp25/DATA/deb/fcitx5-deb/github/electerm
npm run compile                     # 5s，把工作区代码打进 work/app/assets

# 单组 S1（stream+off，60s+20s，DOM）
QA_RENDERERS=dom QA_SCENARIOS=S1 QA_TRACKS=stream,off \
  QA_STREAM_OPTS='{"singleReset":true}' QA_REPORT_SUFFIX=-reset \
  bash self-test/run-highlight-track-stress.sh self-test/2026-11-20-stream-opt-shots full

# 8 组批跑（control ×2 + 5 个单开 + 全开） + S2 全开（约 30 分钟，串行）
bash self-test/run-stream-opt-ab.sh

# 汇总成 §3.1 表
node self-test/highlight-stream-opt-analyze.mjs self-test/2026-11-20-stream-opt-shots \
  ctl1,ctl2,merge,reset,cache,fast,pref,allon-s1

# addon JS 分解 + 输出形态（确定性，~40s）
node self-test/highlight-stream-opt-microbench.mjs 7 20000

# 与 HEAD 的等价性核对（113 语料 × 2 规则 × 7 开关组合）
node self-test/highlight-stream-opt-diff.mjs

# 染色 run 成本斜率（S7，约 3 分钟）
QA_RENDERERS=dom QA_SCENARIOS=S7 QA_TRACKS=off QA_REPORT_SUFFIX=-s7 \
  bash self-test/run-highlight-track-stress.sh self-test/2026-11-20-stream-opt-shots full

# 页内交错 A/B（S8，约 5 分钟；本轮因噪声不可用，见 §4.4）
QA_RENDERERS=dom QA_SCENARIOS=S8 QA_TRACKS=stream QA_REPORT_SUFFIX=-s8 \
  bash self-test/run-highlight-track-stress.sh self-test/2026-11-20-stream-opt-shots full
```

产物：
`self-test/2026-11-20-stream-opt-shots/stress-dom-full-{ctl1,ctl2,merge,reset,cache,fast,pref,allon-s1,s7,s8}.json`
＋ `S2-allon.json`（10MB 大流，全开档）。

---

## 9. 已知局限（如实记录）

| 编号 | 局限 | 影响 |
|---|---|---|
| L1 | **S1 的「stream − off」增量重复性只有 ±5s**（两次同配置控制档 20.36s vs 10.36s；off 基线 21.9–30.3s 漂） | 单开各组的 Task 增量**一律不可用**；本轮不据此下任何结论。要压低只能改口径（同一实例内交错 + 更长窗口 + 更多轮），S8 试过，见 L2 |
| L2 | S8（页内交错 A/B）6s 窗口的配对差仍 ±300µs/行（同一对 off 臂极差 8.3–26.8%） | 本机不可用。根因是窗口内一次性 GC/批处理就足以吃掉全部效果量级 |
| L3 | ctl1 组跑在「探针合并 arch-route 进程树采样之前」的版本（其余 7 组是合并后） | 采样器只跑在 node 侧读 `/proc`，不占渲染进程 CPU；且 ctl1 与 ctl2 两档控制互为对照，结论不依赖 ctl1 |
| L4 | 主机 load 5.6–7.3 / 16 核（非本轮 electron） | 绝对值不可与上一版报告（quiet 机）直接比；本文所有比较都在同一晚、同一 load 带内 |
| L5 | S7 的语料是「探针自己写的带色行」，与 S1 的「addon 染色行」在换行/填充上不完全相同 | 只用于**斜率**（每多一个染色区/span 的边际成本）与**相对比较**，不用于绝对值 |
| L6 | 「额外 fg 变化导致的 layout/重绘」**无法与「span 创建」分离** | 如实标注为测不出；S7 只能给出「成本随染色区数走、不随 SGR 数走」 |
| L7 | 单测里 `@xterm/headless` 若不可用会跳过保真用例（本机可用，已实跑通过） | CI 环境需保证依赖 |
| L8 | 组合档 S2 只跑了一次，没有 off 基线（S2 无切轨语义，与上一版报告同口径） | 只与上一版 stream（4.96s / drain 78ms）作对称比较：本轮 4.68s / drain 3ms → 无退化 |
| L9 | 第二轮 S7（23:57–23:59）与 `qa-cpu` 的进程树采样窗口**重叠**（我 23:54 起的补跑未先知会，已向 qa-cpu 说明） | §3.4 表用的是**第一轮 S7（23:18–23:21，独占窗口）**的绝对数；两轮的**斜率**一致（530～630µs/span），故判别结论不受影响；若需要干净绝对值请在独占窗口重跑 |
| L10 | **页内 Task ≠ 整机 CPU**（qa-cpu 进程树采样，S1/DOM 同轮）：页内 Task 占整树 **23.8%（off，27.6/116.15）/ 31.3%（stream，42.53/135.82）**；整树里 renderer 占 72.3%/77.0%、gpu-process 占 24.3%/19.8%。`stream−off` 增量：页内 +14.9s ↔ 整树 **+19.7 CPU-s（×1.32）**（renderer +20.6、gpu −1.4） | 本文数字都是页内口径，与上一版报告可比；换算整机时：**增量** ×1.32，但「页内**降** X%」= 「整机降 0.24–0.31X%」。高亮增量确实全部落在 renderer（+20.6 / +19.7），与本文「98% 在渲染」的结论一致 |
| L11 | 真 GPU（非 SwiftShader）下的 WebGL **未测** | 本机无可用 GPU，WebGL 只能用 SwiftShader（整树 5.19× DOM、12fps、98% 掉帧）。§7 的「WebGL 不是杠杆」只对 SwiftShader 成立，不能外推到硬件 GPU |
