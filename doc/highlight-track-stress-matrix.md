# 高亮双轨 · 压力场景测试矩阵（S1–S6）

> 文档状态：实测证据原文 ｜ 现行结论见 doc/highlight.md ｜ 更新 2026-11-23
> 2026-11-20，QA（Edward）独立执行。本文是**先设计后执行**的场景矩阵，实测结果回填在
> `doc/highlight-track-stress-report.md`（本文件末尾 §8 只放 PASS/FAIL/SKIP 汇总）。
>
> 被测对象：终端关键字高亮双轨 —— **stream**（`highlight-addon.js`，包装 `term.write` 改写
> SGR 字节流）与 **deco**（`decoration-highlight-addon.js`，渲染期 `registerDecoration`）。
> **DB 网格（S5/S6）只有一条高亮通道**（`db-highlight.jsx` → 渲染期 `<span class='db-kw'>`），
> 与终端双轨无关，本矩阵中绝不把它当作「stream/deco 双轨」对比，只做「高亮开 vs 关」。
>
> 探针：`self-test/highlight-track-stress-cdp-probe.js`
> 启动器：`self-test/run-highlight-track-stress.sh`
> 产物：`self-test/2026-11-20-highlight-stress-shots/`

---

## 0. 判定口径与公平性纪律（数据有效性前提）

| 项 | 口径 |
|---|---|
| 视口 | 1600×1000（启动器 `--window-size=1600,1000` + `xvfb-run -s "-screen 0 1600x1000x24"`） |
| 实例隔离 | 每轮独立 `HOME/XDG_CONFIG_HOME/DATA_PATH/TMPDIR` + 动态 CDP 端口 + `xvfb-run -a` + `env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS` + `setsid`；退出 `kill -TERM -- -PGID`；**禁止宽泛 pkill** |
| 串行 | 同一时刻只跑 1 个 electerm 实例（并行会抢 CPU 使对比失真） |
| 渲染器 | DOM（`--disable-gpu`）与 WebGL（SwiftShader，`hasCanvas` 断言真激活）各起独立实例 |
| 语料 | 两轨**逐字相同**的生成器（固定行长、固定关键字位置），同 scrollback、同关键字集 |
| 预热 | 每场景 ≥3s（quick 冒烟 500ms） |
| 采样 | full ≥5 次取中位数 + p95；S1/S3/S5/S6 为长时程单次运行内的**多采样点**（点位见各场景） |
| CPU | `Performance.getMetrics` 的 `TaskDuration / ScriptDuration / LayoutDuration / RecalcStyleDuration` **增量**（秒→ms）；`PerformanceObserver('longtask')` >50ms 次数与最长任务 |
| 内存 | `performance.memory.usedJSHeapSize`（`--enable-precise-memory-info`）+ DOM 节点数 + xterm `buffer.length` + deco `entries.size` |
| 流畅度 | 页面内 `requestAnimationFrame` 帧间隔 p50/p95/p99 + 掉帧（>32ms）数 |
| 禁止 | 不改 `src/client`、`src/app`；不虚构数字；测不出就写 `SKIP / KNOWN LIMITATION + 原因`；不放宽既有探针判据 |
| 基线（off 档） | 每场景在 deco / stream 之外额跑一条 **off**：`keywords=[]` **且把 addon `dispose` 掉**，页内自证 `track=none`。它是「终端 + 写驱动 + 渲染」的成本下界，只用于**做差**（轨 − off），不单独当用户可得的性能。S2 无 off（off 没有切轨语义）。见局限 L9 |
| 基线覆盖面 | **DOM 与 WebGL 都跑了 off 基线**（S1 off DOM 23.00s / WebGL 3.89s；S4 off DOM 92.7→72.6ms / WebGL 156.8→82.8ms）。同 renderer 内三档（基线/stream/deco）直比；**跨 renderer 只比比值**（SwiftShader 下 rAF 本身 ≈133ms，绝对值不可比，见 L2/L12） |
| 口径对照 | S1 正式口径 `scrollback=10000`（用户「最大回滚 10000 行」）；另跑一轮 `scrollback=5000`（三档齐全，`QA_S1_SCROLLBACK=5000`）验证结论对回滚深度不敏感。**两组数据不混用**，各自三档自洽 |
| 着色证据 | DOM：真实文字 span 的 computed color（强证据）+ 像素交叉验证；WebGL：`.xterm-screen` 区域截图 → 解 PNG → 数主题高亮色像素（`#ff5555/#00ffaa/#ffff55`，容差 24）。两条 renderer 各自独立判定，**不互相冒充** |

**PASS 定义**（两类，分开记）：
- **正确性判据**（C 系列）：可证伪的运行时断言，PASS/FAIL 二值。
- **性能观测**（P 系列）：无「通过/不通过」阈值，只记录数字与两轨差值；若出现**明确劣化拐点**
  （如 deco p95 > 2× stream 且 longtask > 0）记为 PASS（=观测到预期方向），方向相反也记 PASS
  （=观测到事实），但结论文字必须写明方向。性能项只有在**采集失败**时记 SKIP。

---

## 1. S1 持续输出（sustained，核心新场景）

| 项 | 设计 |
|---|---|
| 负载 | **200 行/秒 × 60s**（目标 12000 行，按 rAF 时间片补齐速率：`want = floor(elapsed/1000*200)`，保证 DOM 60fps 与 WebGL ~20fps 下**输入速率一致**） |
| 每行 | `ERROR S1 <i> host 10.1.2.3 WARN sustained <pad>`（约 60 字符，3 处命中） |
| scrollback | **10000**（用户口径的最大回滚；200×60=12000 > 10000 → 约 50s 打满，之后进入满缓冲稳态） |
| 采样点 | 0 / 10 / 20 / 40 / 60s：JS 堆、DOM 节点数、`buffer.length`、deco `entries.size`、decoration DOM 数 |
| 区间指标 | 每个 10s/20s 区间的 Task/Script/Layout/RecalcStyle 增量、帧 p95/p99、longtask 次数 |
| 续跑 | 60s 后**继续追加 20s**，采样 0/5/10/15/20s，验证触顶后内存不单调增长 |
| 判据 | C1-1：60s 内 `buffer.length` 打到 `min(scrollback+1, 总行数+1)`，且续跑 20s 长度恒定（末两点相等）；C1-2：续跑期 GC 后堆末两点差 ≤ 5MB；C1-3：无未捕获异常 |
| 对照 | **off / stream / deco 三档**，同 renderer 同语料；`高亮增量 = 轨 − 基线(off)`。另跑 `scrollback=5000` 三档一轮做口径对照（见 §0） |

## 2. S2 大输出流中途切轨（10MB，双切）

| 项 | 设计 |
|---|---|
| 负载 | 目标 **10MB**：行长 200 字节（ASCII）× 52429 行 = 10.48MB；每帧写 200 行（40KB），写完为止 |
| 切点 | 30%（行 15728）与 70%（行 36700）各切一次：stream→deco、deco→stream，切完继续写 |
| scrollback | 10000（保留尾部 10000 行用于字节校验） |
| 切轨度量 | 页内 `performance.now()` 从 `updateConfig` 到 `waitTrack` 成立（rAF 轮询，精度 1 帧）；同时取该窗口的 TaskDuration 增量、longtask 次数/最长任务 |
| 字节校验 | 生成器确定 → 期望保留区间为「连续后缀 [N-10000, N)」；逐行比对文本与期望 generator 输出（**逐行严格相等**），并要求索引连续无空洞/无重复 |
| 判据 | C2-1：保留窗口内每行与 generator 完全相等，条数 = `min(总行数, 上限)`；C2-2：索引连续（无丢行/重行）；C2-3：无 `Runtime.exceptionThrown`；C2-4：两次切轨均到达目标轨 |
| 性能 | P2：切轨耗时（ms）、切轨窗口 TaskDuration、切轨 longtask 峰值 |

## 3. S3 切 tab（5 tab × 10000 行，轮转 20 次）

| 项 | 设计 |
|---|---|
| 负载 | 5 个终端 tab，各预热 **10000 行**（含关键字，scrollback=10000）；轮转切换 **20 次** |
| 单次切换 | 页内计 `changeActiveTabId` → 活动 tab 的 `.xterm-rows` 有子节点（≤2 rAF 上限）耗时；Node 侧取切换前后 TaskDuration 增量 |
| 汇总 | 5 tab 合计堆内存、DOM 节点数、各 tab deco `entries.size` / deco DOM 数 |
| 非活动 tab 静默判据 | 给每个 tab 的 deco addon 打桩计数 `_flush`；切到 tab1 后**静置 3s**，非活动 tab 的 flush 计数增量必须 **= 0**；随后向活动 tab 写 200 行，活动 tab 计数必须 > 0（证明计数器本身有效） |
| 正确性 | C3-1：20 次切换后活动 tab 仍着色——**DOM** 用真实 span 的 computed color（三色齐）；**WebGL** 用 canvas 像素采样（截 `.xterm-screen` 数三色像素）＋轨内证据；**off 档 SKIP**（无高亮通道）；C3-2：非活动 tab 静置 3s flush 增量为 0（deco）；stream/off 无计数器 → **SKIP（无专有计数器）**，不当 PASS 计；C3-3：切换期间无异常 |
| 性能 | P3：单次切换耗时中位数/p95、20 次轮转 TaskDuration、帧 p95/p99。**跨档比切换耗时只用轮转窗口 Task**（off 档第 1 帧就满足「已出画面」，见 L10） |

## 4. S4 最大回滚 10000 行

| 子场景 | 设计 |
|---|---|
| 前置 | `scrollback=10000`（config 键名 `scrollback`，`window.store.updateConfig`），灌 12000 行（触顶并 trim） |
| (a) 底部→顶部 | `scrollToTop()`，等 2 帧；测耗时、TaskDuration、deco flush 次数与扫描行数/单帧耗时 |
| (b) 顶部↔底部往返 20 次 | 每次 top/bottom 交替 + 1 帧；测帧间隔 p95/p99、掉帧数、TaskDuration |
| (c) 满缓冲区继续追加 2000 行 | 验证 deco 窗口仍覆盖新行：尾部行有 decoration 且着色（DOM span / WebGL 像素）；不因缓冲区满而 CPU 劣化（对照：同一追加在 buffer=2000 时的 CPU） |
| 必测指标 | **满 10000 行时 deco 单帧扫描行数 / 单帧 flush 耗时**（打桩 `_computeWindow` 记录 `segments` 行数与 `_flush` 耗时）；**stream 对照**：同语料下 per-write 扫描行数/耗时（打桩 `highlightChunk`），并给出折算 ms/行 |
| 判据 | C4-1：(c) 尾部新行 entries 覆盖数 > 0 且**着色**（DOM：span 三色；WebGL：canvas 三色像素；off：SKIP）；C4-2：无异常；C4-3：追加 2000 行的 TaskDuration 不高于「未满缓冲」同操作 2×（**三档都跑**，用于把 driver/终端成本与高亮成本拆开） |
| 性能 | P4：单帧扫描行数/耗时、往返滚动帧 p95/p99、三档对照与「扣基线后的高亮成本」 |

## 5. S5 数据库大表渲染（单高亮通道，非双轨）

| 项 | 设计 |
|---|---|
| 数据 | 本地 sqlite（`node:sqlite`）：**50000 行 × 13 列 = id 主键 + 12 业务列**（4 数字、4 短文本、4 含关键字文本），文件建在**本轮隔离 `TMPDIR`**；造库在测前一次性完成，**两档复用同一个 `.db` 文件**，造库耗时单独记录、不计入被测窗口 |
| 打开 | `store.addTab({type:'database', dbType:'sqlite', dbFile, ...})` → 展开树 → 点表；`config.dbPageSize=200`（渲染侧硬上限 200，见 §7 局限）；再点网格头的**「精确」按钮**（`.db-exact-btn` → `SELECT COUNT(*)`）拿服务端真实总行数 |
| 四步 | ① 打开表（含 COUNT(*)）；② 滚动 500 行（跨页：200+200+100，**因为单页渲染上限 200**，见局限）；③ 按某列排序（点表头 → 服务端 ORDER BY）；④ 加过滤（`.db-page-filter`，**本页前端过滤**，见下） |
| 每步指标 | TaskDuration 增量、帧 p95、堆增量、longtask |
| 对照 | 关键字高亮**开 vs 关**（`config.keywords` 有规则 / 空数组）——DB 网格单通道，不是双轨 |
| 叠加场景 | 前台 DB 大表 + 后台 10000 行终端（**stream / deco / off 各一遍**），静置 5s，量化后台终端占用（TaskDuration + deco flush 计数）；再测「后台 100 行/s × 3s」。**另设控制窗口**（前台只有 DB、无后台终端）用于做差，避免把 DB 自身渲染混进后台 addon 的开销 |
| 判据 | C5-1：打开后服务端 `COUNT(*)` = 50000（不是「页内 22 行」）；C5-2：排序后首行值变化（服务端 ORDER BY）；C5-3：**页内过滤真的缩小显示集**——命中数随关键字变化（`ERROR` 150/200 → `svc-13` 2/200）、渲染行数 = 命中数、服务端 COUNT 过滤前后不变（证明没有下发 WHERE）、高亮与开关一致；C5-4：后台终端静置时 deco flush 增量 = 0 |
| 性能 | P5：四步两档的 CPU/帧/堆；叠加场景下三档后台终端的**增量（叠加工况 − 控制窗口）** |

## 6. S6 大字段渲染（20 × 200KB）

| 项 | 设计 |
|---|---|
| 数据 | sqlite 表 20 行 × 3 列，其中 `payload` 为 **200KB 文本**（含若干关键字），文件在本轮隔离 `TMPDIR` |
| 操作 | 打开表 → 滚动（20 行，虚拟渲染）→ 单击 `payload` 格展开下方值预览面板 |
| 指标 | LayoutDuration / RecalcStyleDuration / 帧 p95 / 堆增量 / longtask；高亮开 vs 关 |
| 渲染策略记录 | 断言并记录**实际截断/跳过阈值**：单格文本 200KB > `maxHighlightLength=4096` → 单元格**不扫描不染色**（`highlightValue` 直接返回原串）；预览 200KB > `maxPreviewLength=100000` → 预览也跳过。记录 DOM 中是否真的没有 `.db-kw`、单元格文本节点实际长度、`ellipsis` 是否只做视觉截断 |
| 判据 | C6-1：打开表与预览完成，无异常；C6-2：`payload` 单元格无 `.db-kw` 且文本长度 ≥ 200000 字符（证明是跳过扫描而非数据丢失）；C6-3：高亮开/关两档 DOM 结构一致（同一策略） |
| 性能 | P6：两档的 Layout/RecalcStyle/帧 p95/堆增量；结论必须说明「成本来自超大文本节点本身，与高亮通道无关」 |

---

## 7. 已知局限（设计阶段即声明，执行后按实测更新）

| 编号 | 局限 | 处理 |
|---|---|---|
| L1 | DB 数据页渲染侧单页上限 **200 行**（`DB_PAGE_SIZE_MAX=200`，`db-session-const.js`）→ 「滚动 500 行」只能跨页实现，不是单页 500 行 | S5 步骤② 明确改写为 200×2 + 100 跨页；报告标注 |
| L2 | WebGL 走 SwiftShader 软件 GL，rAF 约 20fps（帧 p50≈50ms），低/中速场景实际吞吐低于设计值 | 两轨受同样影响、可比；S1 用「按时间补行」规避速率失真 |
| L3 | `performance.memory` 是会话累计值，跨场景/跨轨直接比较不可靠 | 只采「堆增量」与「GC 后回落」；S1 续跑用「末两点差」判稳态 |
| L4 | `longtask` 观察器在部分场景返回 0 | 以 TaskDuration 增量为主要 CPU 口径 |
| L5 | S5/S6 涉及 UI 点击（树节点/表头/过滤框/「精确」按钮），xvfb 下无真实鼠标 | 用 DOM `.click()`；失败即 SKIP 并给原因 |
| L6 | 终端 tab 是 `type:'local'`（真 pty shell），注入用 `term.write` 走渲染层，不经 pty | 校验时只用注入语料行（带固定前缀），不比对 shell 自身输出 |
| L7 | **WebGL 渲染层是 canvas，DOM 里没有文字 span** → 「computed color」这条强证据在 WebGL 不可用 | WebGL 改**canvas 像素采样**（截 `.xterm-screen` → 解 PNG → 数 `#ff5555/#00ffaa/#ffff55` 像素，容差 24）作渲染层证据 + 轨内 entries/扫描行数作机制证据，两条都记录；**像素法是间接证据**（分不清字形与 decoration 来源），不拿来替代 DOM 的 span 断言 |
| L8 | 单页 200 行的虚拟表格可见行只有 ~9–22 行，`rowsAfterFilter` 不等于命中数 | 过滤判据改用三件事：产品自己的命中计数 `.db-page-filter-count`（"命中 / 本页"）+ 窄词过滤后**渲染的数据行数 = 命中数** + 服务端 COUNT(*) 不变 |
| L9 | **off 档是「addon 被 dispose」的构造态**，产品 UI 里没有这个开关（只有 stream/deco 两档） | off 只用于做差（轨 − off），不单独当「用户能得到的性能」；S2 无 off（切轨语义不适用），该场景只做两轨对称比较并注明 |
| L10 | off 档的「单次切 tab 耗时」明显更低，原因是该档第 1 帧就满足「新 wrap 已出画面」（装饰少、提交快） | 跨档比切换成本只用轮转窗口 Task，不比单次切换耗时 |
| L11 | 数据页过滤是**本页前端过滤**（源码 `db-session.jsx:304-330` 的 `filteredRows` 与 `:2770` 的计数），不下发 WHERE | 判据改证「过滤真的缩小显示集」（见 §5 C5-3），不假装它是服务端过滤；`COUNT(*)` 前后不变正是「没有下发 WHERE」的证据 |
| L12 | **WebGL 的 off 基线存在，但绝对值不可与 DOM 比**：SwiftShader 下 rAF 本身就 ≈133ms（帧 p95 133–150ms，几乎每帧都记「掉帧」），任何主线程增量都叠在这条基线上 | 只在同 renderer 内做三档做差；跨 renderer 只比 `deco/stream` 的**比值**（DOM 2.23×；WebGL 增量 0.52s vs 5.45s = 10.5×，方向一致、幅度不可搬） |
| L13 | 本轮被测 bundle（`work/app/app.js`）构建于 `_entryRow` 行号域修复之前 | 数据不含该修复；报告已声明，复现时需先 `npm run build` |

---

## 8. 场景 × 轨道 × 渲染器 覆盖表（执行结果回填）

| 场景 | deco/DOM | stream/DOM | off/DOM | deco/WebGL | stream/WebGL | off/WebGL | 备注 |
|---|---|---|---|---|---|---|---|
| S1 持续输出 60s+20s（scrollback=10000） | PASS（C1-1..3） | PASS | PASS | PASS | PASS | PASS | 高亮增量（轨 − 基线）：DOM deco **+36.71s** / stream **+16.49s**（2.23×）；WebGL 基线 3.89s / stream 4.40s / deco 9.33s |
| S1 口径对照（scrollback=5000，DOM 三档单跑一轮） | PASS | PASS | PASS | n/a | n/a | n/a | 基线 24.18s / stream 39.69s / deco 59.72s → 增量 +15.51 / +35.54s（**2.29×**），与 10000 行组同向；独立 JSON `stress-dom-full-sb5000.json`，不与主口径交叉减 |
| S2 10MB 双切轨 | PASS（C2-1..4） | PASS | n/a（无切轨语义） | PASS | PASS | n/a | 字节零丢失（10040 行逐行相等、坏行 0、断号 0）；DOM deco drain 11.28s vs stream 78ms |
| S3 5tab×10000 轮转 20 | PASS（C3-1..3） | PASS（C3-1,3）+ **C3-2 SKIP** | C3-3 PASS + **C3-1/C3-2 SKIP** | PASS | PASS + C3-2 SKIP | C3-3 PASS + C3-1/C3-2 SKIP | 非活动 tab 静置 3s flush 增量全 0；轮转 Task deco 3169ms / stream 2188ms / off 2162ms（DOM） |
| S4 10000 行回滚 | **FAIL C4-3（4.63×）**，C4-1/2 PASS | PASS（C4-3 0.74×） | C4-3 PASS（0.78×）+ C4-1 SKIP | **FAIL C4-3（2.99×）**，C4-1（像素证据）PASS | PASS（0.81×） | C4-3 PASS + C4-1 SKIP | 扣基线后 deco 高亮成本 DOM 124.9→935.1ms（7.49×）；off/stream 都不涨 → 纯 deco 退化 |
| S5 DB 50000×13 | 高亮开 PASS（C5-1..4） | 高亮关 PASS | — | 高亮开 PASS | 高亮关 PASS | — | **DB 单高亮通道，不是双轨**；服务端 COUNT(*)=50000；过滤为本页前端过滤（150/200 → svc-13 2/200，渲染 2 行）；后台 deco flush 增量 0 |
| S6 大字段 20×200KB | 高亮开 PASS（C6-1..3） | 高亮关 PASS | — | 高亮开 PASS | 高亮关 PASS | — | 200KB > maxHighlightLength 跳过扫描（.db-kw=0、文本 204800 未丢）；成本在文本节点 |

**合计**（DOM = WebGL = 47 条，逐条见报告 §2）：

| renderer | 总数 | PASS | FAIL | SKIP |
|---|---:|---:|---:|---:|
| DOM | 47 | 42 | 1（C4-3 deco） | 4（C3-2 stream、C3-1 off、C3-2 off、C4-1 off） |
| WebGL | 47 | 42 | 1（C4-3 deco） | 4（同上） |

场景级：S1/S2/S3/S5/S6 全 PASS；**S4 的 deco 轨在两种 renderer 下都 FAIL 同一条性能门禁 C4-3**
（DOM 4.63× / WebGL 2.99×），已在报告 §6 定性为性能缺陷 P1（并用 off 基线证明是 deco 独有，不是共性成本）。

补充：S1 的 `scrollback=5000` 口径对照轮另计 **9 条判据（三档 × C1-1..3）全 PASS**，不计入上表 47 条
（47 条是主口径全量矩阵）；其数据在 `stress-dom-full-sb5000.json`，仅用于证明结论不随回滚深度变化。

数据与派生表见 `doc/highlight-track-stress-report.md`，原始 JSON 见
`self-test/2026-11-20-highlight-stress-shots/stress-{dom,webgl}-full.json`。
