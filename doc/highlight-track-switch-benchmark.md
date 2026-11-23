# 高亮双轨（stream / decoration）深度对比测试报告

> 文档状态：实测证据原文 ｜ 现行结论见 doc/highlight.md ｜ 更新 2026-11-23
> 2026-11-20，QA 严过关独立执行。判据矩阵见 `doc/highlight-track-switch-test-matrix.md`（末尾「执行结果」为回填）。
> 本报告只写**实测数字**，不写推测；两轨在同一 Electron 实例、同一语料、同一视口（1600×1000）、同一渲染器下分别测量。
> **§0 为最终结论（P1/P2 + C06 修复全部完成后，2026-11-20 QA 独立复测）；§4–§7 保留修复前基线用于历史追溯。以 §0 为准。**

---

## 0. 最终结论：P1 / P2 / C06 三段修复全部完成（2026-11-20 QA 独立复测）

三段修复按时间顺序：① P1（`_computeWindow` 两段独立 + 尾部优先）+ P2（`highlightPending`/`onReady` 同步补最新 keywords）→ 解决 X08b 漏染与关键字竞态，但引入 C06 回归；② C06 修复（`_computeWindow` 新增 `segments`，tail 与 view 相交/相邻时合并为单段升序扫，真分离才双段，`_flush` 遍历 `win.segments`）→ 消除 C06 回归。QA 对三段产物逐段核验后独立重跑全部门禁与 CDP 探针。

**产物核验（QA 独立，未盲目重编）**：
- 源码 `decoration-highlight-addon.js` 20:15:48 → deco 懒加载 chunk `work/app/assets/chunk/decoration-highlight-addon-5.11.8-DaDs-zzs.js` 20:15:59（晚于源码），含 `for(let[e,s]of r.segments)` 扫描循环与 `e[1]>=t[0]?[[e[0],Math.max(e[1],t[1])]]` 相交合并逻辑；`highlightPending`×6 / `onReady`×2 仍在主 bundle。
- **门禁**：`npm run test-unit-ci` = **6552 tests / pass 6551 / fail 0 / cancelled 0 / exit 0**（skipped 1 为既有）；全仓 `standard --verbose` exit 0；切轨契约单测 11/11（含新增 `P1 常态 tail ⊆ view：合并为单段，重叠行只扫一遍`）。
- **CDP 全判据**：DOM 轮 **33/33 PASS**、WebGL 轮 **16/16 PASS**，脚本总退出码 0；X01–X07 / F 系列无回归。

### 0.1 判据 X08b：修复确认（保持 PASS）

`X08 baseY>0 切轨后 marker 锚定正确` **PASS**：`baseY=580, length=621, viewportY=20, entries.total=89（修复前 300）, anchored=89/89, tailRows=20, tailAnchored=20, seen=true`，样本 `ERROR x08-scrolled-tail 16~19`（落在 601–620 尾部）。C06 的 segments 合并未破坏 X08b（真分离场景仍双段）。

### 0.2 P2 关键字竞态：修复确认

`node self-test/highlight-track-kw-race-repro.js 80` **exit 0**，T3 实测 `config.keywords=[K2_MARKER]`、最终轨 `hits K1=false / K2=true`（修复前 K1=true/K2=false），T4 对照正常。脚本分支替身已随产品同步为 `highlightPending/onReady`，**T3 判据本身未改**。（详见任务 #7 回报的逐行对照。）

### 0.3 C06 / C07 修复后独立复测（full 协议，5 采样；QA 实测 vs 工程师自报）

**deco 绝对 TaskDuration 已复现工程师数字，修复是真实的**（误差 2%–10%）；但**相对 stream 的涨幅百分比未复现**（我测 +611% / +24%，工程师报 +227% / −9%），根因是 stream 基线在两轮间差异极大。两组数据并列，不替任何一方圆场：

| 场景 | deco 修前 | deco 修后（QA） | deco 修后（工程师） | QA 涨幅 | 工程师涨幅 | 帧 p95 / 掉帧（QA） |
|---|---:|---:|---:|---:|---:|---|
| C06 长会话 DOM | 2076ms | **1017ms** | 1035ms | +611% | +227% | 16.8ms / 4 |
| C06 长会话 WebGL | 1340ms | **976ms** | — | +523% | +204% | 66.7ms / 26 |
| C07 密集滚动 DOM | 909ms | **834ms** | 758ms | +24% | −9% | 16.7ms / 2 |
| C07 密集滚动 WebGL | 934ms | **765ms** | — | +58% | ? | 66.8ms / 66 |

**涨幅差异的根因（深挖结论）**：百分比的分母是 stream 基线，而 stream 是低 CPU 路径（100–670ms Task），绝对噪声经除法放大成巨大百分比摆动。
- C06 DOM：QA stream 中位数 **143ms**（p95 **326.5ms**）vs 工程师隐含基线 ≈317ms（1035/3.27 ≈ 317）—— 工程师的 ~317ms 恰落在 QA 的 p95 附近，极可能取了 p95 或一次偏高采样；QA 用脚本默认的 5 采样中位数。两种取法对高 CPU 的 deco 影响小（故 deco 绝对值一致），对低 CPU 的 stream 影响巨大。
- C07 DOM：QA stream 中位数 **670ms** vs 工程师隐含 ≈833ms（758/0.91）；同理。
- **判定**：修复本身（deco 绝对值腰斩/显著回落）确认属实；但「C07 deco 已快过 stream（−9%）」这一结论我的数据**不能证实**——同协议下我测 deco 仍慢约 +24%（虽已从 +45% 明显回落）。涨幅百分比应视为高噪声指标，**deco 绝对 Task 才是稳健信号**。

### 0.4 C06 回归深挖（历史 → 已解）

- **中间态（P1 修复后、C06 修复前）**：C06 DOM deco 从 763ms 涨到 2076ms（+1643%），C06-only 5 采样独立复跑 2308ms 佐证非噪声；打点显示常态下 view/tail 两段重叠（如 view [81,130]、tail [113,130]，tail 是 view 子集），按 `[tail, view]` 两段扫 + marker 逆序重排让 Script 暴涨。
- **修复**：工程师在 `_computeWindow` 增加 `segments`——两段相交/相邻（`lo[1] >= hi[0]`）则合并为单段升序扫，仅真分离（上滚）保留双段尾部优先；`_flush` 改遍历 `win.segments`。
- **复测确认**：C06 DOM deco Task 2076→1017ms（**−51%**）、WebGL 1340→976ms（−27%），frame p95 DOM 16.8ms 持平、掉帧 4→4（工程师报 4→2，量级一致）。C06 回归已消除。

### 0.5 最终选型建议（覆盖 §7）

- **稳定持续输出（C02/C03）/ 高命中密度（C05）**：**stream**。deco 仍高 71%–83%（DOM），帧 p95 33ms、掉帧 39–51；无改善。
- **长会话（C06）**：**stream 优先**。deco 修复后虽腰斩，绝对 Task 仍 1017ms vs stream 143ms；若需 deco 的字节纯净收益可接受该开销。
- **密集滚动 / 上滚查历史（C07、X08b）**：**deco 可用且已大幅改善**（Task 909→834ms，帧 p95 16.7ms、掉帧 2，X08b 尾部新行不着色已修）。是否与 stream 持平存在测量分歧（QA +24% vs 工程师 −9%），保守表述为「接近持平」。
- **字节流纯净（禁 SGR 污染）**：**deco**（X04 无 SGR 残留已复验）。
- **洪水突发（C04）**：两轨均可，Task 同量级。
- 保留 stream 作为回退能力。**一句话**：默认 stream 稳妥；deco 在「滚动 / 字节纯净 / 有界 DOM」上已可用且 C06 回归已解，但持续输出仍是 stream 的主场。

### 0.6 已知局限（最终结论的一部分，不隐去）

- **WebGL C06**：deco frame p95 **66.7ms / 掉帧 26**（stream 同场景 p95 49.9ms / 掉帧 8）；C07 WebGL deco 掉帧 66。工程师未针对 WebGL 掉帧优化（SwiftShader 软件 GL 下 rAF ≈20fps 放大该差异，但两轨可比）。
- **C02/C03 持续输出**仍建议 stream（见 §0.5），deco 主线程开销高。
- 涨幅百分比为高噪声指标（分母 stream 波动大）；判轨道优劣请优先看 deco 绝对 Task 与帧指标。
- F08/E01/E05 未做实机断言（沿用 §9.8），未以 PASS 蒙混。

---

## 1. 结论摘要（修复前基线，保留对照）

1. **切换正确性**：功能类判据 F01/F02/F03/F05/F06/F07/F09、X01–X07、E02 **全部 PASS**。同 tab 实时切轨、50/500 行中途切换字节零丢失、20 次高频切换无包装叠加/无堆增长、静止终端切 deco 首帧补真实文字色——均被可证伪的运行时判据兜住。
2. **X08 锚定判据本身 PASS**（baseY=580，entries 300/300 `marker.line === entry.row`），但**附加观察项发现一个真实缺口**：上滚到 `viewportY=20`、cursor 在 621 时切回 deco，新写入的 20 行尾部日志 `tailRows=0 / seen=false`，未被着色。根因指向 `decoration-highlight-addon.js:_computeWindow` 把「视口 12–52」与「尾部 604–621」合并成**单一连续区间 12–621**，配合 `decoMaxEntries=300` 从低行号开始填充，尾部新行被配额挤掉。此项已作为产品问题上报 team-lead（QA 不改产品源码）。
3. **切轨 await 窗口内的关键字变化会漏 update（产品 bug，QA 单测复现）**：T1 切轨以 K1 快照构造新轨并把 `highlightAddon` 置 null；T2 关键字 K1→K2 被 `else if` 的 null 守卫跳过；T3 新轨仍编译 K1、K2 永久丢失。复现脚本 `self-test/highlight-track-kw-race-repro.js`（退出 1 = 复现），T4 对照证明切轨结束后的 update 通路正常。详见 §6-P2。
4. **性能实测与设计的预期方向相反**：在持续输出（C02/C03）、高命中密度（C05）、长会话（C06）、密集滚动（C07）下，**deco 的主线程 Task/Script 耗时高于 stream**，C07 最明显（DOM +309%，WebGL +625%，长任务 0→6/17）。洪水突发（C04）两轨接近。详见 §4。
5. **选型建议**：见 §7。核心取舍是「字节流纯净 + 有界 DOM」对「持续输出/滚动时的主线程开销」。当前实现下没有一边倒的赢家。

---

## 2. 测试环境与方法

| 项 | 值 |
|---|---|
| 主机 | Linux dp25，x86_64；Electron（本仓 `node_modules/electron/dist/electron`）+ `work/app/app.js` |
| 隔离 | 每轮独立 `HOME / XDG_CONFIG_HOME / DATA_PATH / TMPDIR`（**TMPDIR 必隔离**，否则单实例锁 socket 会误判第二实例静默退出）；动态 CDP 端口；`xvfb-run -a` 动态 DISPLAY |
| 沙箱规避 | `env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS`；`setsid` 独立进程组，`kill -TERM/-KILL -- -PGID` 收尾，不误杀用户正式版 electerm |
| 渲染器 | DOM 轮 `--disable-gpu`；WebGL 轮 `--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader --ignore-gpu-blocklist`。两轮均通过 `canvas` 存在性确认 WebGL **真的激活**（WebGL 轮 2/2 PASS，`hasCanvas:true`） |
| 内存 | `--enable-precise-memory-info`；`Runtime.evaluate` 读 `performance.memory.usedJSHeapSize`；`HeapProfiler.collectGarbage` 用于切换泄漏判据 |
| CPU | `Performance.enable` + `Performance.getMetrics` 的 `TaskDuration/ScriptDuration/LayoutDuration/RecalcStyleDuration` 增量；`PerformanceObserver({entryTypes:['longtask']})` 统计 >50ms 任务 |
| 流畅度 | 页面内 rAF 帧间隔（p50/p95/p99）、>32ms 掉帧数；批次耗时；切轨空白时长 |
| 公平性 | 每场景**预热 ≥3s**（100 行写 + 静置 3000ms），**采样 5 次**取中位数与 p95；样本间 `term.reset()` + 500ms 稳定；两轨同 config（仅轨道开关不同）、同语料、同视口、同渲染器 |
| 节拍 | xvfb 窗口在 Chromium 视角可能非前台，`setTimeout(2ms)` 会被节流到 100ms~1s → 负载节拍统一改用 **rAF**（低频 60 行/s、中频 480 行/s，实际速率以批次耗时为准） |
| 统计 | 中位数 + p95；`usedJSHeapSize` 是 SPA 会话累计值，**跨场景/跨轨直接比较不可靠**，以「heap 增量」与「GC 后回落」为准 |

> **已知测量局限（如实记录）**：
> - 两轨按「先 deco 全场景、后 stream 全场景」顺序测，同一 page 的 JS 堆、已 dispose 对象、pty 后台活动等会累积 → 后测的 stream 略吃亏；C01 空闲 stream Task 异常高（2.0s / 1.5s）与「空闲应≈0」矛盾，**判定为页面状态累积噪声，不作为 stream CPU 差的证据**。
> - SwiftShader 下 rAF ≈20fps（帧 p50=50ms），WebGL 轮的低/中速场景实际速率约为设计值的 1/3，两轨受同样影响、可比。
> - `longtask` PerformanceObserver 在部分场景返回 0（即使 TaskDuration 较高），以 TaskDuration 增量为主要 CPU 口径。
> - 单批 write→上屏延迟未做独立高精度打点；以切轨空白时长（S05）与批次耗时近似。

---

## 3. 切换专项结果（X01–X08 / F07 / E02，DOM 轮实测）

| 判据 | 结果 | 实测证据 |
|---|---|---|
| F01 stream→deco 实时生效 | PASS | 同一 tab：新轨 `entries:Map`，`__writeRaw/__originalWrite` 均不存在；旧轨 write 包装已恢复 |
| F02 deco→stream 实时生效 | PASS | 新轨 `highlightChunk`，`__writeRaw:true`；`entries:-1`、无 deco 订阅残留 |
| F03 连续切换 3 次 | PASS（L1 单测） | `highlight-track-switch.spec.js`：无包装叠加、parsed/scroll 订阅恰好 1 条 |
| F04 快速连点竞态（限速 import） | PASS | 350ms 限速 chunk + 4 帧内二次改配置，最终 `config:false / track:stream`；token 防护生效 |
| F05 关键字保留 | PASS | 切轨后 `keywords=[ERROR, 10\.1\.2\.3, WARN]`，f01 历史行命中 1 条 |
| F06 关键字+轨道同时变 | PASS（L1 单测） | 新轨直接编译 NEWWORD，OLDWORD 不再命中 |
| F07 静止终端切 deco 首帧补色 | PASS | 真实文字 span：ERROR=`rgb(255,85,85)`、IP=`rgb(0,255,170)`、WARN=`rgb(255,255,85)`，切轨空白 229ms |
| F09 主题注入 live | PASS | 切轨时改 `store.getThemeConfig` → 新轨 `getThemeColor().ERROR=#123456`、`_getThemeId()=qa-theme-probe` |
| X01 deco→stream 洪水 2000 行中途切 | PASS | before 1000 行 + after 1000 行全部落盘；切换空白 18ms |
| X02 stream→deco 洪水 2000 行中途切 | PASS | before/after 各 1000 行；无双份染色；切换空白 218ms |
| X03 dispose↔loadAddon 之间插入写入 | PASS | `loadAddon` 代理在旧轨 dispose 后、新轨 activate 前写 `X03-INJECT-BYTE`，buffer 中命中；`loadCount=1` |
| X04 两轨同语料逐字节一致 | PASS | deco 200 行 == stream 200 行（逐行比对）；deco 无 SGR 残留 |
| X05 中途切换一次后内容一致 | PASS | mid 200 行 == 全程单轨 200 行（逐字节） |
| X06 500ms×20 次切换 + 持续输出 | PASS | 最终轨道 stream；`sgrAfter=2 == sgrBaseline=2`（无包装叠加）；GC 后 heap 增长 **0.9MB**；listener 1/2→1/2 无累积 |
| X07 scrollback 满后切换 | PASS | 灌满后 `length=241` 恒定，切轨后新行 30/30 落盘并着色 |
| X08 baseY>0 切轨锚定 | PASS（锚定口径） | `baseY=580, length=621, entries=300, anchored=300`；marker 无错位 |
| **X08b（附加观察）上滚后新行着色** | **FAIL** | `viewportY=20, cursorY=40` 时切回 deco，尾部新行 `tailRows=0, seen=false`；见 §1.2 与 §6 |
| E02 卸载期间切轨 | PASS | 切轨后立即 delTab，`Runtime.exceptionThrown` 0→0 |

---

## 4. CPU / 内存 / 流畅度三张对比表

### 4.1 CPU（中位数，5 次采样；单位 ms，长任务为次数）

**DOM 渲染器**

| 用例 | stream Task | deco Task | 差异 | stream Script | deco Script | 长任务 s/d |
|---|---:|---:|---:|---:|---:|---:|
| C01 空闲 | 2025.1 | 135.7 | −93.3%* | 332.1 | 14.6 | 0/0 |
| C02 低速 | 2533.8 | 4617.4 | +82.2% | 538 | 1119.4 | 0/0 |
| C03 中速 | 3471.6 | 6358 | +83.1% | 912.7 | 1726.3 | 0/3 |
| C04 洪水 2000 行 | 357.3 | 267.7 | −25.1% | 96 | 99.7 | 0/0 |
| C05 高命中密度 | 266.1 | 479.1 | +80.0% | 61 | 148.8 | 0/3 |
| C06 长会话 3×2000 | 220.2 | 762.6 | +246.3% | 83.5 | 521.7 | 0/0 |
| C07 密集滚动 | 718.6 | 2938.1 | +308.9% | 172.1 | 2303.1 | 0/6 |

\* C01 的 stream 异常值判定为测量污染（见 §2 局限），不代表 stream 空闲真的耗 CPU。

**WebGL 渲染器（SwiftShader）**

| 用例 | stream Task | deco Task | 差异 | stream Script | deco Script | 长任务 s/d |
|---|---:|---:|---:|---:|---:|---:|
| C01 空闲 | 1464.7 | 138.8 | −90.5%* | 221.4 | 14.9 | 0/0 |
| C02 低速 | 1597.8 | 2566.8 | +60.6% | 650.6 | 1154.8 | 0/0 |
| C03 中速 | 1857.9 | 4737.4 | +155.0% | 921.3 | 2060.3 | 0/0 |
| C04 洪水 2000 行 | 246.8 | 288.3 | +16.8% | 87.2 | 104.7 | 0/0 |
| C05 高命中密度 | 153.9 | 162.9 | +5.8% | 77.5 | 83.1 | 0/0 |
| C06 长会话 3×2000 | 149.9 | 930.9 | +521.0% | 59.8 | 763.5 | 0/0 |
| C07 密集滚动 | 458.7 | 3327.2 | +625.4% | 190.9 | 3026.2 | 0/17 |

### 4.2 内存（中位数，5 次采样；MB / 个 / 条）

**DOM**

| 用例 | stream heap增量 | deco heap增量 | stream heap末值 | deco heap末值 | deco DOM | deco entries |
|---|---:|---:|---:|---:|---:|---:|
| C01 空闲 | 0.02 | 0.02 | 226.85 | 43.14 | 0 | 0 |
| C02 低速 | 0.30 | 6.11 | 24.96 | 33.22 | 100 | 50 |
| C03 中速 | 1.15 | 3.87 | 38.40 | 67.04 | 192 | 64 |
| C04 洪水 | 12.35 | 10.69 | 49.78 | 73.90 | 80 | 96 |
| C05 高命中密度 | 3.05 | 12.19 | 29.69 | 37.81 | **800** | 48 |
| C06 长会话 | 4.11 | −1.30 | 39.90 | 44.09 | 80 | 144 |
| C07 密集滚动 | 1.85 | 55.86 | 28.66 | 125.17 | 0 | **300（封顶）** |

**WebGL**

| 用例 | stream heap增量 | deco heap增量 | stream heap末值 | deco heap末值 | deco DOM | deco entries |
|---|---:|---:|---:|---:|---:|---:|
| C01 空闲 | 0.02 | 0.02 | 141.05 | 32.37 | 0 | 0 |
| C02 低速 | 0.50 | 7.18 | 28.54 | 38.96 | 100 | 50 |
| C03 中速 | 8.06 | 2.57 | 43.47 | 89.31 | 192 | 64 |
| C04 洪水 | 13.51 | 3.33 | 54.39 | 80.34 | 80 | 96 |
| C05 高命中密度 | −9.17 | 9.00 | 38.15 | 38.90 | **800** | 48 |
| C06 长会话 | 5.85 | 32.51 | 39.94 | 72.85 | 40 | 144 |
| C07 密集滚动 | 4.38 | 24.20 | 41.38 | 140.58 | 0 | **300（封顶）** |

> 洪水峰值 `entries≈96 / DOM 80`，与旧批次实测（1445ms settle / DOM 40–120 / entries 141）同量级；高命中密度场景 DOM 达 800（`decoPerRowCap=64` × 命中多的行），仍在 `decoMaxEntries(300) × 64 = 19200` 硬上限内。`entries=300` 证明 LRU 封顶生效。

### 4.3 流畅度（帧间隔 p50/p95/p99 ms；掉帧数 >32ms）

**DOM**

| 用例 | stream 帧 p50/p95/p99 | deco 帧 p50/p95/p99 | 掉帧 s/d | 批次耗时 s/d (ms) |
|---|---|---|---|---|
| C01 空闲 | 16.7/16.7/16.8 | 16.7/16.8/16.8 | 0/0 | 6008/6005 |
| C02 低速 | 16.7/16.8/33.4 | 16.7/33.3/33.4 | 13/37 | 5583/5982 |
| C03 中速 | 16.7/16.8/33.3 | 16.7/33.4/50 | 7/52 | 6532/7468 |
| C04 洪水 | 16.7/16.8/16.8 | 16.7/16.8/16.8 | 1/0 | 2021/2007 |
| C05 高命中密度 | 16.7/16.8/50 | 16.7/33.3/100 | 3/6 | 2026/2009 |
| C06 长会话 | 16.7/16.8/16.8 | 16.7/16.8/16.8 | 1/0 | 2267/2263 |
| C07 密集滚动 | 16.7/16.8/33.3 | 16.8/50/66.7 | 5/67 | 2893/3745 |

**WebGL（SwiftShader ≈20fps，帧 p50=50ms 为环境上限）**

| 用例 | stream 帧 p50/p95/p99 | deco 帧 p50/p95/p99 | 掉帧 s/d | 批次耗时 s/d (ms) |
|---|---|---|---|---|
| C01 空闲 | 16.7/16.7/16.8 | 16.7/16.7/16.8 | 1/0 | 6099/6008 |
| C02 低速 | 50/83.3/83.4 | 50/83.3/83.5 | 248/249 | 15487/15319 |
| C03 中速 | 50/83.3/100 | 50/83.3/100 | 311/313 | 19445/19146 |
| C04 洪水 | 16.7/16.8/66.6 | 16.7/16.8/66.6 | 5/4 | 2023/2007 |
| C05 高命中密度 | 16.7/33.4/150 | 16.7/133.3/166.6 | 5/6 | 2028/2008 |
| C06 长会话 | 16.7/16.8/50.1 | 16.7/66.7/83.3 | 6/25 | 2393/3297 |
| C07 密集滚动 | 16.7/66.7/83.3 | 50/83.2/100.1 | 65/81 | 5151/5444 |

**切轨空白时长（S05）**：stream→deco（静止终端，F07）**229ms**；deco→stream（洪水中，X01）**18ms**；stream→deco（洪水中，X02）**218ms**。首次切向 deco 需加载 lazy chunk（实测 `decoration-highlight-addon-5.11.8-BmYbTUcw.js`），之后 chunk 缓存，反向切换明显更快。

---

## 5. 与 v2 设计预期的偏差

| 设计预期（矩阵/重设计文档） | 实测 | 判断 |
|---|---|---|
| 「deco 合帧后 CPU 更低」 | C02/C03/C05/C06/C07 deco Task 高 60%–625% | ❌ 不成立（持续输出/滚动场景）。rAF 合帧省掉的是「每次 write 同步扫描」，但每帧 `_flush` 仍扫「视口∪尾部」并在 `entries` 上做 LRU，窗口在 baseY/viewportY 分离时退化为大区间（见 X08b） |
| 「流式随输出线性、洪水显著阻塞」 | C04 洪水两轨 Task 接近（DOM 357 vs 268ms；WebGL 247 vs 288ms） | ⚠️ 部分成立：2000 行 write 入队 12ms（stream）/ 0.3ms（deco），但收敛耗时同量级 |
| 「deco 有界、不随命中线性膨胀」 | entries 封顶 300 PASS；高命中密度 DOM 800（<19200 上限） | ✅ 成立 |
| 「20 次切换无泄漏」 | GC 后 heap 增长 0.9MB，listener 1/2→1/2 | ✅ 成立 |
| 「切轨字节零丢失」 | X01/X02/X03/X04/X05 全 PASS | ✅ 成立 |

---

## 6. 产品问题上报（QA 不改源码）

> 状态更新（最终结论）：**P1 已修复**（X08b 转 PASS，见 §0.1）；**P2 已修复**（竞态复现脚本转 exit 0，见 §0.2）；P2-b 的 `highlightPending` 方案已落地，F04 实机仍 PASS，静态风险消除；**C06 长会话回归已修复**（`segments` 合并，deco Task 2076→1017ms，见 §0.3/§0.4）。以下保留原始问题描述供追溯。

**P1 · X08b：baseY>0 且视口与光标分离时，切回 deco 后尾部新行不着色**

- 复现：scrollback=2000，灌 600 行 → `scrollToLine(20)`（`baseY=580, viewportY=20`）→ 切 stream → 切回 deco → 写 20 行唯一关键字。
- 实测：`entries.total=300 / anchored=300`（锚定正确），但 `tailRows=0, seen=false`，尾部新行无 decoration；`samples` 显示 entries 停在 `x08-fill 564~567`，未推进到 601–620。
- 根因指向：`src/client/components/terminal/decoration-highlight-addon.js:253-270` 的 `_computeWindow` 把「视口 12–52」与「尾部 604–621」合并为单一连续区间 `start=12, end=621`；配合 `_flush` 从 `win.start` 顺序扫描 + `decoMaxEntries=300` 的 `_evict` LRU，低行号先占满配额，尾部行永远轮不到。
- 影响：用户上滚查历史时切轨/新日志到达，视口行有颜色但**新写入的尾部行无颜色**；与 N1「scrollback 满停摆」同类。
- 建议（供工程师参考）：窗口改为两段独立扫描（先尾部、后视口，或反过来但配额两段各自预留）；或 `_evict` 对「尾部锚定行」给保底配额。

**P2 · 切轨 await 窗口内关键字变化漏 update（已单测复现，产品 bug）**：主理人指出、QA 已用 `self-test/highlight-track-kw-race-repro.js`（退出码 1 = 复现成功）精确复现 T1/T2/T3：
- T1 `terminal.jsx:332-341`：切轨 deco→stream，`:334` 置 `this.highlightAddon=null`，keywords 以发起时的 **K1** 快照传入 `switchHighlightAddon`；
- T2（await 未回）：关键字 K1→K2 触发再次 `componentDidUpdate`，此时 `prevDeco===curDeco` 故第一个 if 不满足，落 `:349` 的 `else if`，但 `&& this.highlightAddon` 为 null → update 跳过；
- T3：`:347` 的 `.then` 只把按 K1 构造的新轨赋值，无 reconcile → **K2 永久丢失**。
实测：最终 addon `hits K1=true / K2=false`，而 `config.keywords=[K2_MARKER]`。T4 对照（切轨结束后再改 K3）命中 K3=true，证明 update 通路本身正常、缺口恰在 null 守卫窗口。即便不注入延迟，controller 的 `await createHighlightAddon(...)` 自带 microtask 窗口也足以复现（真实用户需跨任务，首次冷切 deco 的 lazy chunk fetch 提供足够长的窗口）。
**建议**（主理人候选均可行，QA 已验证补 update 有效）：`.then` 里 `addon.update(this.props.config.keywords)` 补一次；或 pending 期间记 dirty 标记完成后补 update。
**P2-b 同源变体**：同一 null 守卫还会吞掉在途切轨期间的第二次**轨道**配置变更（F04），350ms CDP 限速实机因 chunk 预热未复现，建议用显式 `pendingSwitch` 标志替代「置 null」。

---

## 7. 选型建议（修复前基线 — 已被 §0.5 覆盖，仅留对照）

| 负载 / 目标 | 推荐轨 | 理由（基于实测） |
|---|---|---|
| 稳定持续输出（50–500 行/s）、长会话、密集滚动 | **stream（当前实现下）** | deco 的 Task/Script 在 C02/C03/C06/C07 高 60%–625%，滚动场景长任务 0→6/17，帧 p95 16.8→50ms；stream 无 rAF 重扫 |
| 一次性洪水 / 突发（2000 行） | **两轨均可** | Task 接近，deco write 入队常数级且有 DOM/entries 硬上限；若已在 deco 无需切 |
| 需要复制/回放字节纯净、避免 SGR 污染（OSC/DECSC/DCS 边角） | **deco** | stream 改写 `term.write`，buffer 之外的管道会带 SGR；deco 只读字节流（X04 已证无残留） |
| 高命中密度日志（每行 20 命中） | **stream 优先（性能）**，deco 需调预算 | deco DOM 冲到 800、帧 p95 100–133ms；但两轨都未越硬上限 |
| 上滚查历史 + 切轨 | **stream（规避 X08b）**，待修后可回 deco | deco 在 baseY/viewportY 分离时尾部新行漏染 |
| 需要同 tab 实时切换能力 | 保持双轨开关 | 切换正确性已验证；到 deco 首次约 229ms（chunk 预热后），回 stream 约 18ms |

**一句话**：当前实现的 deco 在「有界资源 + 字节纯净」上明显更好，但在「持续输出 / 滚动的主线程开销」上明显更差，且存在 X08b 漏染缺口。**在 P1 修复并优化 `_computeWindow` 之前，不建议把 deco 设为高吞吐日志场景的默认轨**；流式轨保持回退能力是必要的。

---

## 8. 原始数据附录

| 文件 | 内容 |
|---|---|
| `self-test/2026-11-20-highlight-benchmark-shots/benchmark-{dom,webgl}-full.json` | **最终数据**（C06 修复后，20:25/20:36 重跑覆盖）：DOM 33 条判据 + WebGL 16 条判据 / 14 组聚合指标 / 切轨实测 / X08 诊断 |
| `self-test/2026-11-20-highlight-benchmark-shots/benchmark-{dom,webgl}-full-pre-c06-fix.json` | 历史基线（P1/P2 已修、C06 未修的中间态）：C06 DOM deco 2076ms 那轮，供前后追溯 |
| `self-test/2026-11-20-highlight-benchmark-shots/{dom,webgl}-{deco,stream}-C04.png` | 洪水截图（4 张） |
| `self-test/2026-11-20-highlight-benchmark-shots/{dom,webgl}-{deco,stream}-C05.png` | 高命中密度截图（4 张） |
| `self-test/2026-11-20-highlight-benchmark-shots/benchmark-{dom,webgl}-quick.json` | 冒烟轮（1 次采样），用于快速回归 |
| `self-test/highlight-track-kw-race-repro.js` | P2 关键字竞态复现/回归脚本（修复前 exit 1，修复后 exit 0） |
| `self-test/c06-flush-diagnostic.js` | C06 回归打点诊断（flush/marker/窗口区间） |

**复现命令**（重跑直接覆盖，不备份）：

```bash
cd /media/dp25/DATA/deb/fcitx5-deb/github/electerm
bash self-test/run-highlight-track-benchmark.sh self-test/2026-11-20-highlight-benchmark-shots full
# 冒烟（1 次采样）：把 full 换成 quick
# 只跑单轮 / 单场景（诊断用）：QA_ONLY_RENDERER=dom … 或 QA_ONLY=C06 …
# P2 回归：node self-test/highlight-track-kw-race-repro.js 80
```

退出码：0 = 全部判据 PASS；1 = 有 FAIL（**修复前 DOM 轮因 X08b 为 1；修复后为 0**）；2 = 探针异常。
