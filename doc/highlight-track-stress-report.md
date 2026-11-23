# 高亮双轨 · 压力场景实测报告（S1–S6）

> 文档状态：实测证据原文 ｜ 现行结论见 doc/highlight.md ｜ 更新 2026-11-23
> 2026-11-20 晚，QA（Edward）独立执行。设计与判据见 `doc/highlight-track-stress-matrix.md`。
> **本文只写实测数字**：探针 `self-test/highlight-track-stress-cdp-probe.js` + 隔离启动器
> `self-test/run-highlight-track-stress.sh`，原始 JSON 在 `self-test/2026-11-20-highlight-stress-shots/`。
> 全部数字可用 §7 的命令原样复现；`-` 表示该口径下不适用，`n/a` 表示该轨没有这个计数器。

**口径变更（相对上一版报告）**：本轮为每个场景补了 **无高亮基线 off**（`keywords=[]` 且把 addon
`dispose` 掉，页内自证 `track=none`），因此本文所有「高亮成本」都按 **轨 − off 基线**呈现，
同时保留绝对值。**离开基线看绝对值会严重误判**：S1 里 60s 墙钟的 Task 绝对值 deco 是 59.71s，
但其中 23s 是「写驱动 + xterm 渲染」的共性成本（off 基线），高亮只占差额。

**一句话结论**：把基线扣掉后，**deco 的高亮成本是 stream 的
2.23×
（S1 持续输出：+36.71s vs +16.49s / 60s）**，
满缓冲追加时更差（deco 高亮成本 124.9ms →
935.1ms =
**7.49×**，而同时 driver/终端本身 **不涨**
（off 0.78×、stream 0.74×）。
deco 自身的 `_flush` 扫描极便宜（单帧 0.3–3ms、只扫视口 49 行），**代价在渲染层的 decoration 同步与重绘**；
deco 的正面能力同样确定：**字节零污染**、`entries` 有界、**非活动 tab 零扫描**（静置 3s flush 增量恒 0）。

---

## 0. 判据统计

| renderer | 总数 | PASS | FAIL | SKIP | 说明 |
|---|---:|---:|---:|---:|---|
| DOM | 47 | 42 | 1 | 4 | 判据总数比上一版多（新增 off 基线的 C1/C4 通用判据 + WebGL 像素证据） |
| WebGL（SwiftShader） | 47 | 42 | 1 | 4 | 同左 |

判据统计：**47 条 → PASS 42 / FAIL 1 / SKIP 4**（DOM）、**47 条 → PASS 42 / FAIL 1 / SKIP 4**（WebGL）。

**最关键的数字（完整表见 §3）**

1. **S1 持续输出 200 行/s × 60s、scrollback=10000（DOM，区间增量合计）**

   | 轨 | Task | Script | Layout | RecalcStyle | 掉帧 | 帧 p95 | longtask |
   |---|---:|---:|---:|---:|---:|---:|---:|
   | **基线**（off） | 23.00s | 8.26s | 6.47s | 1.26s | 3 | 16.8ms | 0 |
   | stream | 39.50s | 11.72s | 12.02s | 4.58s | 35 | 16.8ms | 0 |
   | deco | 59.71s | 15.52s | 15.38s | 10.09s | 891 | 33.4ms | 2 |
   | **高亮增量 = 轨 − 基线** | stream **+16.49s** / deco **+36.71s** | +3.46 / +7.26s | +5.55 / +8.91s | +3.32 / +8.83s | +32 / +888 | | |

   deco 自己的 flush 只占 **1s（Task 的 1.68%）**，
   单帧中位 **0.4ms**，单帧只扫 **49 行**（视口有界，不随 10000 行缓冲增长）。

   **`scrollback=5000` 对照轮**（三档齐全、独立 JSON）：基线 **24.18s** / stream **39.69s** / deco **59.72s**
   → 增量 **+15.51s / +35.54s（2.29×）**，与 10000 行组的 2.23× 同向同量级 → 结论不随回滚深度变化。

2. **S4 满 10000 行缓冲追加 2000 行（DOM）**：deco Task
   217.6ms（未满）→ **1007.7ms（满）** =
   **4.63×**；同操作 stream 0.74×、
   off 基线 0.78×。**扣基线后 deco 的高亮成本
   124.9ms → 935.1ms =
   7.49×** → 退化 100% 来自 deco 一侧，不是 `term.write` 满缓冲的共性成本。

3. **S2 10MB 大流（DOM）**：deco 写入 + `drain` 合计
   16.1s vs stream
   4.96s；
   deco 的 `drain` 段 11.28s
   vs stream 78ms。
   **字节零丢失**（10040 行逐行相等、坏行 0、断号 0）；这是背压/吞吐问题，不是数据损坏。

4. **S3 5 tab × 10000 行**：deco 常驻 DOM 节点
   5683 vs stream
   2283 vs off
   1323（每个 decoration 一个元素，结构性）；
   轮转窗口 Task deco 3169.3ms vs stream
   2188.2ms vs off
   2161.7ms；
   **非活动 tab 静置 3s 的 deco flush 增量全 0**（写活动 tab 200 行后 +3 自证计数器有效）。

5. **S5 50000 行大表（DB 单高亮通道）**：服务端 `COUNT(*)` = 50000（点「精确」按钮触发 COUNT），
   单页 200 行、虚拟可视 ~9–22 行；排序走服务端 ORDER BY（首行
   401 → 50000）；
   过滤是**本页前端过滤**（命中 150 / 200，服务端 COUNT 过滤前后都等于 50000 → 没有下发 WHERE，源码
   `db-session.jsx:304-330/2770`），命中数随关键字变化（`svc-13` → 2 / 200 且渲染行数正好 2）。
   叠加工况下**后台终端（静置或 100 行/s）相对控制窗口的 Task 增量在噪声范围内**
   （见 §3-E，deco/stream/off 三档无差别），唯一清晰的机制证据是 **deco 后台 flush 增量 0**。

---

## 1. 方法与公平性

| 项 | 值 |
|---|---|
| 主机 / 版本 | Linux dp25，x86_64；仓库 `master @ e15bc00f`；Electron（`node_modules/electron/dist/electron`）+ `work/app/app.js`；Node v22.22.2 |
| 隔离 | 每轮独立 `HOME / XDG_CONFIG_HOME / DATA_PATH / TMPDIR`；动态 CDP 端口；`xvfb-run -a -s "-screen 0 1600x1000x24"`；`env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS`；`setsid` + `kill -TERM -- -PGID` 收尾（**没有宽泛 pkill**） |
| 串行 | 同一时刻只跑 1 个 electerm 实例；DOM 轮与 WebGL 轮串行；同一轮内 deco / stream / off 串行 |
| 渲染器 | DOM `--disable-gpu`；WebGL `--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader --ignore-gpu-blocklist`（`canvas` 存在性已断言） |
| 语料 | 三档（deco / stream / **off**）逐字相同的生成器（S1 60 字符、S2 100 字符、S3/S4 100–110 字符，命中位置固定）；`CRLF` 行尾 |
| 关键字 | `ERROR/#ff5555`、`10.1.2.3/#00ffaa`、`WARN/#ffff55`；**off 档 `keywords=[]` 并把 addon dispose** |
| 采样 | 长跑场景在**同一次运行内**多点采样（S1：0/10/20/40/60s；续跑 0/5/10/15/20s），区间增量口径；S3 轮转 20 次取中位/p95 |
| CPU | `Performance.getMetrics` 的 `TaskDuration/ScriptDuration/LayoutDuration/RecalcStyleDuration` 增量（秒→ms）＋ `PerformanceObserver('longtask')` |
| 内存 | `performance.memory.usedJSHeapSize`（`--enable-precise-memory-info`）＋ DOM 节点数 ＋ `buffer.length` ＋ deco `entries.size` / decoration DOM 数；S1 续跑每个采样点前 `HeapProfiler.collectGarbage` |
| 流畅度 | 页内 rAF 帧间隔 p50/p95/p99 ＋ 掉帧（>32ms） |
| 着色证据 | **DOM**：真实文字 span 的 computed color＋像素交叉验证；**WebGL**：`.xterm-screen` 区域截图 → 解 PNG → 数主题色像素（`#ff5555/#00ffaa/#ffff55`，容差 24） |
| 被测 bundle | `work/app/app.js`（构建于 2026-11-20 18:16）。两轮全量跑期间**未重建**；22:15–22:16 工作区里出现的 `src/client/components/terminal/decoration-highlight-addon.js` 改动（`_entryRow` 行号域修复，非本轮产物）**没有进入被测 bundle**，所以本文数字对应 18:16 的构建 |
| 轨内打桩 | deco：包 `_flush`（次数/耗时）与 `_computeWindow`（单帧扫描行数/段数）；stream：包 `highlightChunk`（次数/耗时/扫描行数）。**打桩只在探针内，未改产品源码** |

> ⚠️ 四条必须记住的口径：
> 1. **S1 的 Task 绝对值里有一大半不是高亮**：基线（off，无 addon）60s 就吃掉
>    23.00s（占墙钟 38.3%），
>    那是探针的 rAF 写驱动（200 行/s）+ xterm 解析/渲染的共性成本。**谈高亮必须看「轨 − 基线」**。
> 2. **DB 网格（S5/S6）只有一条高亮通道**（`db-highlight.jsx` 在渲染期生成 `<span class="db-kw">`），
>    和终端 stream/deco 双轨**没有任何关系**；S5/S6 只做「高亮开 vs 关」，不做双轨对比。
> 3. **WebGL 没有文字 span**：其着色判据改为 canvas 像素采样（已验证 deco 与 stream 的三色像素数同量级），
>    不再是「未验证」；像素法是间接证据（不区分字形与 decoration 来源），所以同时记录轨内 entries/扫描行数。
> 4. **S1 主口径 `scrollback=10000`**（用户「最大回滚 10000 行」）；另跑一轮 `scrollback=5000` 三档
>    （`stress-dom-full-sb5000.json`）做口径对照。**两组各自三档自洽，不交叉减**。

---

## 2. 判据明细

| 判据 | 内容（含轨道） | DOM | WebGL |
|---|---|---|---|
| C1-1 | S1 deco: 60s 内 buffer 触顶，续跑 20s 长度恒定 | PASS（{"bufLenSeries":[101,2101,4111,8106,10041],"tailLens":[10041,10041,10041,10041,10041],"capExpected":10001,"c…） | PASS（{"bufLenSeries":[101,2096,4098,8091,10041],"tailLens":[10041,10041,10041,10041,10041],"capExpected":10001,"c…） |
| C1-2 | S1 deco: 触顶续跑堆不单调增长（末两点差 ≤ 5MB） | PASS（{"tailHeapsMB":[42.64,42.51,42.82,42.77,41.95],"deltaMB":-0.83}） | PASS（{"tailHeapsMB":[45.26,45.47,45.15,45.5,45.17],"deltaMB":-0.33}） |
| C1-3 | S1 deco: 无未捕获异常 | PASS（{"exceptions":0}） | PASS（{"exceptions":0}） |
| C2-1 | S2 deco: 保留窗口内逐行字节完全一致（无损坏行） | PASS（{"n":10040,"expectedRetained":10000,"bad":0,"firstBad":null}） | PASS（{"n":10040,"expectedRetained":10000,"bad":0,"firstBad":null}） |
| C2-2 | S2 deco: 保留行号连续（无丢行/重行） | PASS（{"first":92731,"last":102770,"gaps":0,"expectedLast":102770}） | PASS（{"first":92731,"last":102770,"gaps":0,"expectedLast":102770}） |
| C2-4 | S2 deco: 两次切轨均到达目标轨 | PASS（[{"ms":76.20000004768372,"ok":true},{"ms":34.80000001192093,"ok":true}]） | PASS（[{"ms":97.60000002384186,"ok":true},{"ms":116.29999995231628,"ok":true}]） |
| C2-3 | S2 deco: 全程无未捕获异常 | PASS（{"exceptions":0}） | PASS（{"exceptions":0}） |
| C3-3 | S3 deco: 20 次轮转无未捕获异常 | PASS（{"exceptions":0}） | PASS（{"exceptions":0}） |
| C3-1 | S3 deco: 切回活动 tab 后真实文字 span 颜色正确（DOM，附像素交叉验证） | PASS（{"spans":{"ok":true,"spanCount":761,"error":true,"ip":true,"warn":true,"activeRows":41},"px":{"error":5080,"…） | PASSᵂ（{"evidence":{"kind":"deco","entries":97},"px":{"error":5120,"ip":4160,"warn":3680},"activeRows":0}） |
| C3-2 | S3 deco: 非活动 tab 静置 3s 的 flush 增量为 0（不持续扫描） | PASS（{"deltas":{"oIqVHn-_2026-11-20-21-59-55":0,"gpYntrG_2026-11-20-21-59-56":0,"ZmcVg7z_2026-11-20-21-59-57":0,"…） | PASS（{"deltas":{"retQwiD_2026-11-20-22-08-02":0,"v_F6hRV_2026-11-20-22-08-05":0,"TOeTZd-_2026-11-20-22-08-08":0,"…） |
| C4-1 | S4 deco: 满缓冲追加后尾部新行着色（DOM span + 像素交叉验证） | PASS（{"cover":{"kind":"deco","entries":125,"tailEntries":39,"bufLen":10041,"maxRow":10039},"spans":{"spanCount":8…） | PASSᵂ（{"cover":{"kind":"deco","entries":96,"tailEntries":39,"bufLen":10041,"maxRow":10039},"px":{"error":5120,"ip"…） |
| C4-3 | S4 deco: 满缓冲追加的 TaskDuration ≤ 未满缓冲同操作 2× | **FAIL**（{"cpuFull":1007.7,"cpuEarly":217.6}） | **FAIL**（{"cpuFull":443.5,"cpuEarly":148.5}） |
| C4-2 | S4 deco: 回滚/追加全程无未捕获异常 | PASS（{"exceptions":0}） | PASS（{"exceptions":0}） |
| C1-1 | S1 stream: 60s 内 buffer 触顶，续跑 20s 长度恒定 | PASS（{"bufLenSeries":[101,2101,4101,8101,10041],"tailLens":[10041,10041,10041,10041,10041],"capExpected":10001,"c…） | PASS（{"bufLenSeries":[101,2096,4091,8091,10041],"tailLens":[10041,10041,10041,10041,10041],"capExpected":10001,"c…） |
| C1-2 | S1 stream: 触顶续跑堆不单调增长（末两点差 ≤ 5MB） | PASS（{"tailHeapsMB":[44.3,44.72,44.8,44.95,44.88],"deltaMB":-0.07}） | PASS（{"tailHeapsMB":[48.03,47.74,47.75,47.52,47.85],"deltaMB":0.33}） |
| C1-3 | S1 stream: 无未捕获异常 | PASS（{"exceptions":0}） | PASS（{"exceptions":0}） |
| C2-1 | S2 stream: 保留窗口内逐行字节完全一致（无损坏行） | PASS（{"n":10040,"expectedRetained":10000,"bad":0,"firstBad":null}） | PASS（{"n":10040,"expectedRetained":10000,"bad":0,"firstBad":null}） |
| C2-2 | S2 stream: 保留行号连续（无丢行/重行） | PASS（{"first":92731,"last":102770,"gaps":0,"expectedLast":102770}） | PASS（{"first":92731,"last":102770,"gaps":0,"expectedLast":102770}） |
| C2-4 | S2 stream: 两次切轨均到达目标轨 | PASS（[{"ms":30.900000035762787,"ok":true},{"ms":91.19999998807907,"ok":true}]） | PASS（[{"ms":113,"ok":true},{"ms":94,"ok":true}]） |
| C2-3 | S2 stream: 全程无未捕获异常 | PASS（{"exceptions":0}） | PASS（{"exceptions":0}） |
| C3-3 | S3 stream: 20 次轮转无未捕获异常 | PASS（{"exceptions":0}） | PASS（{"exceptions":0}） |
| C3-1 | S3 stream: 切回活动 tab 后真实文字 span 颜色正确（DOM，附像素交叉验证） | PASS（{"spans":{"ok":true,"spanCount":201,"error":true,"ip":true,"warn":true,"activeRows":41},"px":{"error":5080,"…） | PASSᵂ（{"evidence":{"kind":"stream","writes":210,"lines":200},"px":{"error":5120,"ip":4160,"warn":3680},"activeRows…） |
| C3-2 | S3 stream: 非活动 tab 静默判据（deco 专有） | SKIP：stream 无 flush 计数器；以 idle CPU 观测代替（见 data） | SKIP：stream 无 flush 计数器；以 idle CPU 观测代替（见 data） |
| C4-1 | S4 stream: 满缓冲追加后尾部新行着色（DOM span + 像素交叉验证） | PASS（{"cover":{"kind":"stream"},"spans":{"spanCount":241,"error":true,"ip":true,"warn":true,"activeRows":41},"px"…） | PASSᵂ（{"cover":{"kind":"stream"},"px":{"error":5120,"ip":4160,"warn":3680,"clip":{"ok":true,"x":60,"y":79,"width":…） |
| C4-3 | S4 stream: 满缓冲追加的 TaskDuration ≤ 未满缓冲同操作 2× | PASS（{"cpuFull":104,"cpuEarly":140.2}） | PASS（{"cpuFull":142.3,"cpuEarly":175.6}） |
| C4-2 | S4 stream: 回滚/追加全程无未捕获异常 | PASS（{"exceptions":0}） | PASS（{"exceptions":0}） |
| C1-1 | S1 off: 60s 内 buffer 触顶，续跑 20s 长度恒定 | PASS（{"bufLenSeries":[101,2100,4100,8099,10041],"tailLens":[10041,10041,10041,10041,10041],"capExpected":10001,"c…） | PASS（{"bufLenSeries":[102,2095,4086,8094,10041],"tailLens":[10041,10041,10041,10041,10041],"capExpected":10001,"c…） |
| C1-2 | S1 off: 触顶续跑堆不单调增长（末两点差 ≤ 5MB） | PASS（{"tailHeapsMB":[44.32,44.22,44.24,44.27,44.26],"deltaMB":-0.01}） | PASS（{"tailHeapsMB":[47.93,47.77,47.77,47.78,48],"deltaMB":0.22}） |
| C1-3 | S1 off: 无未捕获异常 | PASS（{"exceptions":0}） | PASS（{"exceptions":0}） |
| C3-3 | S3 off: 20 次轮转无未捕获异常 | PASS（{"exceptions":0}） | PASS（{"exceptions":0}） |
| C3-1 | S3 off: 切回活动 tab 后高亮着色 | SKIP：off 基线无高亮通道（只采切 tab 成本/内存） | SKIP：off 基线无高亮通道（只采切 tab 成本/内存） |
| C3-2 | S3 off: 非活动 tab 静置不扫描 | SKIP：off 基线无 addon，无 flush 计数器可观测 | SKIP：off 基线无 addon，无 flush 计数器可观测 |
| C4-1 | S4 off: 满缓冲追加后尾部新行着色 | SKIP：off 基线无高亮通道（只采 CPU/内存/帧） | SKIP：off 基线无高亮通道（只采 CPU/内存/帧） |
| C4-3 | S4 off: 满缓冲追加的 TaskDuration ≤ 未满缓冲同操作 2× | PASS（{"cpuFull":72.6,"cpuEarly":92.7}） | PASS（{"cpuFull":82.8,"cpuEarly":156.8}） |
| C4-2 | S4 off: 回滚/追加全程无未捕获异常 | PASS（{"exceptions":0}） | PASS（{"exceptions":0}） |
| C5-1 | S5 hl-off: 打开 50000×13（id + 12 业务列）表，服务端 COUNT(*) 匹配 | PASS（{"openMs":2548,"headCols":20,"cells":14,"rowsPerPage":22,"dataRows":9,"exactCount":50000,"exactText":"本页 200…） | PASS（{"openMs":2530,"headCols":20,"cells":14,"rowsPerPage":22,"dataRows":9,"exactCount":50000,"exactText":"本页 200…） |
| C5-2 | S5 hl-off: 排序后首行值变化（服务端 ORDER BY 生效） | PASS（{"firstBefore":"401","firstAfterSort":"1"}） | PASS（{"firstBefore":"401","firstAfterSort":"1"}） |
| C5-3 | S5 hl-off: 页内过滤真的缩小显示集（命中随关键字变化、渲染行=命中数、服务端 COUNT 不变）且高亮与开关一致 | PASS（{"rowsBeforeFilter":9,"rowsAfterFilter":9,"filterCount":"150 / 200","fcHit":150,"fcTotal":200,"broadAllMatch…） | PASS（{"rowsBeforeFilter":9,"rowsAfterFilter":9,"filterCount":"150 / 200","fcHit":150,"fcTotal":200,"broadAllMatch…） |
| C5-1 | S5 hl-on: 打开 50000×13（id + 12 业务列）表，服务端 COUNT(*) 匹配 | PASS（{"openMs":1968,"headCols":20,"cells":14,"rowsPerPage":22,"dataRows":9,"exactCount":50000,"exactText":"本页 200…） | PASS（{"openMs":2014,"headCols":20,"cells":14,"rowsPerPage":22,"dataRows":9,"exactCount":50000,"exactText":"本页 200…） |
| C5-2 | S5 hl-on: 排序后首行值变化（服务端 ORDER BY 生效） | PASS（{"firstBefore":"401","firstAfterSort":"50000"}） | PASS（{"firstBefore":"401","firstAfterSort":"50000"}） |
| C5-3 | S5 hl-on: 页内过滤真的缩小显示集（命中随关键字变化、渲染行=命中数、服务端 COUNT 不变）且高亮与开关一致 | PASS（{"rowsBeforeFilter":9,"rowsAfterFilter":9,"filterCount":"150 / 200","fcHit":150,"fcTotal":200,"broadAllMatch…） | PASS（{"rowsBeforeFilter":9,"rowsAfterFilter":9,"filterCount":"150 / 200","fcHit":150,"fcTotal":200,"broadAllMatch…） |
| C5-4 | S5 叠加：后台终端静置 5s 的 deco flush 增量为 0（后台不持续扫描） | PASS（{"xZZPTVF_2026-11-20-22-04-18":null,"i4fMpeQ_2026-11-20-22-04-32":0}） | PASS（{"eWGUVu9_2026-11-20-22-14-29":null,"DM5EBZN_2026-11-20-22-14-44":0}） |
| C6-1 | S6 hl-off: 打开 20×200KB 表并可展开大字段预览 | PASS（{"click":"clicked","pane":{"open":true,"len":204800},"scrollOk":true}） | PASS（{"click":"clicked","pane":{"open":true,"len":204800},"scrollOk":true}） |
| C6-2 | S6 hl-off: 200KB 单元格按 maxHighlightLength 跳过扫描（无 .db-kw，文本未丢） | PASS（{"cellStats":{"found":true,"len":204800,"kwSpans":0,"children":0},"fieldBytes":204800}） | PASS（{"cellStats":{"found":true,"len":204800,"kwSpans":0,"children":0},"fieldBytes":204800}） |
| C6-1 | S6 hl-on: 打开 20×200KB 表并可展开大字段预览 | PASS（{"click":"clicked","pane":{"open":true,"len":204800},"scrollOk":true}） | PASS（{"click":"clicked","pane":{"open":true,"len":204800},"scrollOk":true}） |
| C6-2 | S6 hl-on: 200KB 单元格按 maxHighlightLength 跳过扫描（无 .db-kw，文本未丢） | PASS（{"cellStats":{"found":true,"len":204800,"kwSpans":0,"children":0},"fieldBytes":204800}） | PASS（{"cellStats":{"found":true,"len":204800,"kwSpans":0,"children":0},"fieldBytes":204800}） |
| C6-3 | S6: 高亮开/关两档单元格 DOM 一致（同一跳过策略，成本与高亮通道无关） | PASS（{"on":{"found":true,"len":204800,"kwSpans":0,"children":0},"off":{"found":true,"len":204800,"kwSpans":0,"chi…） | PASS（{"on":{"found":true,"len":204800,"kwSpans":0,"children":0},"off":{"found":true,"len":204800,"kwSpans":0,"chi…） |

> `ᵂ` = 该行在 WebGL 轮的判据措辞不同（着色证据换成 canvas 像素采样），不是同一条断言。

**FAIL 项**：DOM C4-3（S4 deco: 满缓冲追加的 TaskDuration ≤ 未满缓冲同操作 2×）、WebGL C4-3（S4 deco: 满缓冲追加的 TaskDuration ≤ 未满缓冲同操作 2×）。**SKIP 项**：DOM C3-2（stream 无 flush 计数器；以 idle CPU 观测代替（见 dat）、DOM C3-1（off 基线无高亮通道（只采切 tab 成本/内存））、DOM C3-2（off 基线无 addon，无 flush 计数器可观测）、DOM C4-1（off 基线无高亮通道（只采 CPU/内存/帧））、WebGL C3-2（stream 无 flush 计数器；以 idle CPU 观测代替（见 dat）、WebGL C3-1（off 基线无高亮通道（只采切 tab 成本/内存））、WebGL C3-2（off 基线无 addon，无 flush 计数器可观测）、WebGL C4-1（off 基线无高亮通道（只采 CPU/内存/帧））。

---

## 3. 场景数据

### A. S1 持续输出（200 行/秒 × 60s，scrollback=10000，区间增量）

（单位 ms；「轨内」列 deco 是 flush 次数/单帧中位耗时，stream 是 write 次数/单次中位耗时）

**三档 60s 合计（同 driver / 同语料 / 同 renderer；`高亮增量 = 轨 − 基线`）**

| 档 | Task s | Script s | Layout s | Recalc s | 帧 p95 / p99 ms | 掉帧 | 主线程占用 | 高亮增量 Task |
|---|---:|---:|---:|---:|---|---:|---:|---:|
| **基线**（off：`keywords=[]` + addon 已 dispose） | 23.00 | 8.26 | 6.47 | 1.26 | 16.8 / 16.8 | 3 | 38.3% | — |
| **stream** | 39.50 | 11.72 | 12.02 | 4.58 | 16.8 / 33.3 | 35 | 65.8% | **+16.49s** |
| **deco** | 59.71 | 15.52 | 15.38 | 10.09 | 33.4 / 50.0 | 891 | 99.5% | **+36.71s**（stream 的 2.23×） |

> 读法：基线 23.00s 是「写驱动 + xterm 重绘 + trim」的**共性成本**，占 stream 总 Task 的 58%、占 deco 的 39%。
> 只有做差后的 16.49s / 36.71s 才是高亮通道自己的钱；掉帧同理（基线 3 → stream 35 → deco 891）。
> 下面三张区间表是同一批数据的逐区间明细（绝对值），**结论只按增量下**（见 §4.1）。

**基线（off：`keywords=[]` 且 addon 被 dispose，页内自证 `track=none`）**

| 区间 | 已写行 | buffer.length | Task ms | Script ms | Layout ms | Recalc ms | 帧 p95 / p99 ms | 掉帧 | longtask | 轨内次数/单次耗时 | 扫描行/帧 |
|---|---:|---:|---:|---:|---:|---:|---|---:|---:|---|---:|
| 0–0s | 2 | 101 | 0.8 | 0 | 0 | 0 | -1 / -1 | 0 | 0 | 无 addon | - |
| 0–10s | 2002 | 2100 | 4507.9 | 1536.3 | 1209.7 | 270.7 | 16.7 / 16.8 | 3 | 0 | 无 addon | - |
| 10–20s | 4002 | 4100 | 3198 | 1149.8 | 908.8 | 172.1 | 16.7 / 16.8 | 0 | 0 | 无 addon | - |
| 20–40s | 8002 | 8099 | 7718.5 | 2814.1 | 2191.9 | 412.9 | 16.8 / 16.8 | 0 | 0 | 无 addon | - |
| 40–60s | 11998 | 10041 | 7577 | 2757.3 | 2157.3 | 403.5 | 16.7 / 16.8 | 0 | 0 | 无 addon | - |

> 续跑 20s 堆序列（GC 后，MB）：44 → 44 → 44 → 44 → 44；buffer 触顶 true（期望 10001）。

**stream**

| 区间 | 已写行 | buffer.length | Task ms | Script ms | Layout ms | Recalc ms | 帧 p95 / p99 ms | 掉帧 | longtask | 轨内次数/单次耗时 | 扫描行/帧 |
|---|---:|---:|---:|---:|---:|---:|---|---:|---:|---|---:|
| 0–0s | 0 | 101 | 0.9 | 0 | 0 | 0.2 | -1 / -1 | 0 | 0 | 0 次 / -1 ms | - |
| 0–10s | 2004 | 2101 | 7040.6 | 2313.4 | 1865.2 | 848 | 16.8 / 33.3 | 25 | 0 | 2000 次 / 0 ms | - |
| 10–20s | 4000 | 4101 | 5726.3 | 1768.6 | 1621.7 | 645.3 | 16.7 / 16.8 | 1 | 0 | 2000 次 / 0 ms | - |
| 20–40s | 8003 | 8101 | 13953.1 | 4162.3 | 4370.9 | 1696.2 | 16.8 / 16.8 | 4 | 0 | 4000 次 / 0 ms | - |
| 40–60s | 12000 | 10041 | 12775.5 | 3478.4 | 4160 | 1385.5 | 16.8 / 16.8 | 5 | 0 | 4000 次 / 0 ms | - |

> 续跑 20s 堆序列（GC 后，MB）：44 → 45 → 45 → 45 → 45；60s 内 write 合计 296.4ms / 12000 次（≈ 24.7µs/次）。

**deco**

| 区间 | 已写行 | buffer.length | Task ms | Script ms | Layout ms | Recalc ms | 帧 p95 / p99 ms | 掉帧 | longtask | 轨内次数/单次耗时 | 扫描行/帧 |
|---|---:|---:|---:|---:|---:|---:|---|---:|---:|---|---:|
| 0–0s | 0 | 101 | 0.3 | 0 | 0 | 0 | -1 / -1 | 0 | 0 | 0 次 / -1 ms | -1 |
| 0–10s | 2013 | 2101 | 9849 | 2636.4 | 2525.1 | 1645.8 | 33.4 / 49.9 | 175 | 0 | 416 次 / 0.4 ms | 49 |
| 10–20s | 4022 | 4111 | 10020 | 2581.1 | 2563 | 1718.8 | 33.4 / 33.5 | 140 | 0 | 460 次 / 0.3 ms | 49 |
| 20–40s | 8013 | 8106 | 19918 | 5121.9 | 5162.8 | 3342.5 | 33.4 / 50 | 304 | 1 | 874 次 / 0.3 ms | 49 |
| 40–60s | 12000 | 10041 | 19924.2 | 5176.6 | 5128.3 | 3386.8 | 33.4 / 33.4 | 272 | 1 | 919 次 / 0.3 ms | 49 |

> 续跑 20s 堆序列（GC 后，MB）：43 → 43 → 43 → 43 → 42；60s 内 flush 合计 1003.5ms / 2669 次（占 Task 1.68%）。

> deco 的单帧扫描行数恒为 **49** = 终端 `rows(33)` + 上下 `decoViewPadding(8)`×2；
> 上滚使视口与尾部窗口分离时单帧最多 **66** 行（49 + `decoTailRows(16)`+1）。**10000 行 scrollback 下扫描窗口
> 不随缓冲增长**——涨的是渲染层（deco 的 Layout/Recalc 增量是 stream 的
> 1.61× /
> 2.66×，而 flush 只占 Task 的 1.68%）。

**WebGL（SwiftShader）60s 区间合计（三档，仅同 renderer 内做差）**

| 档 | Task s | Script s | Layout ms | Recalc ms | 帧 p95 ms | 高亮增量 Task |
|---|---:|---:|---:|---:|---:|---:|
| **基线**（off） | 3.89 | 2.98 | 16.0 | 19.2 | 133.3 | — |
| **stream** | 4.40 | 3.51 | 15.7 | 18.9 | 116.8 | **+0.52s** |
| **deco** | 9.33 | 5.56 | 348.5 | 921.6 | 149.9 | **+5.45s**（10.5×） |

> SwiftShader 下 rAF 本身就在 133ms 量级（几乎每帧都记「掉帧」，掉帧数 685–717 无区分度），
> 所以 WebGL 只认 Task/Script/Layout/Recalc 增量与**同 renderer 内的比值**（10.5× 是同一现象在
> 软件 GL 上被放大的结果，幅度不能搬到 DOM）。

**`scrollback=5000` 口径对照（DOM，三档同语料同 driver，60s 区间合计）**

| 档 | Task s | Script s | Layout s | Recalc s | 帧 p95 | 掉帧 | 高亮增量 Task | 堆序列（GC 后 MB） |
|---|---:|---:|---:|---:|---|---:|---:|---|
| **基线**（off） | 24.18 | 8.94 | 6.72 | 1.30 | 16.7 | 4 | — | 31.2 → 31.3 |
| **stream** | 39.69 | 11.25 | 11.69 | 3.95 | 16.8 | 35 | **+15.51s** | 32.1 → 32.2 |
| **deco** | 59.72 | 15.61 | 15.22 | 10.19 | 33.4 | 857 | **+35.54s**（2.29×） | 32.0 → 31.3 |

> 与 10000 行组对比：基线反而更高（24.18s vs 23.00s）——5000 行在 25s 就打满，之后 35s 持续 trim
> （10000 行要 50s 才打满），这份额外开销**落在基线上**而不是被算进高亮。deco/stream 增量比
> **2.29×（5000 行）vs 2.23×（10000 行）**，说明结论对回滚深度不敏感；S1 的 9 条判据（三档 × C1-1..3）
> 全 PASS（`stress-dom-full-sb5000.json`）。两组各自三档自洽，**不交叉减**。

### B. S2 10MB 大输出流中途双切轨

**deco 起始**

| 段窗口 | wall ms | Task ms | Script ms | 帧 p95 | longtask | 切轨页内耗时 |
|---|---:|---:|---:|---:|---:|---|
| write-0-30% | 1533 | 1527.8 | 943.2 | 33.4 | 1 | 1518.5 ms |
| switch-deco->stream | 127 | 138.3 | 100.7 | 66.6 | 0 | 76.2 ms |
| write-30-70% | 1533 | 1524.3 | 785.1 | 33.3 | 0 | 1510.8 ms |
| switch-stream->deco | 44 | 39.7 | 36.1 | 16.7 | 0 | 34.8 ms |
| write-70-100% | 1586 | 1585.1 | 935.3 | 33.4 | 0 | 1575.6 ms |
| drain | 11276 | 11269.9 | 6774.1 | 33.4 | 0 | - |
| **校验** | - | - | - | - | - | 保留 10040 行 · 92731–102770 · 坏行 0 · 断号 0 · 保留字节 1024080 |

**stream 起始**

| 段窗口 | wall ms | Task ms | Script ms | 帧 p95 | longtask | 切轨页内耗时 |
|---|---:|---:|---:|---:|---:|---|
| write-0-30% | 1230 | 1204.9 | 545 | 33.4 | 0 | 1218.2 ms |
| switch-stream->deco | 65 | 65.3 | 44.1 | 16.7 | 0 | 30.9 ms |
| write-30-70% | 2257 | 2254.9 | 1277.7 | 33.4 | 0 | 2245.4 ms |
| switch-deco->stream | 148 | 159.1 | 118.9 | 66.6 | 0 | 91.2 ms |
| write-70-100% | 1179 | 1194.1 | 752.2 | 33.4 | 0 | 1162.6 ms |
| drain | 78 | 82.3 | 55.6 | 16.7 | 0 | - |
| **校验** | - | - | - | - | - | 保留 10040 行 · 92731–102770 · 坏行 0 · 断号 0 · 保留字节 1024080 |

- 字节校验：两轮都保留 **10040** 行（= 10000 上限 + 40 行视口），
  区间 `92731–102770`，
  **坏行 0、断号 0**，逐行与 generator 严格相等；保留字节 1024080，
  实际写入 10482642 字节（≈10.0MiB）。
- 切轨页内耗时：76.2ms / 34.8ms（deco 起始）、
  30.9ms / 91.2ms（stream 起始）。
- **背压是 S2 的关键发现**：DOM 轮 deco 的 `drain`（等 xterm 写队列排空）花了
  11.28s，
  stream 只要 78ms；
  因为 deco 渲染把 rAF 压到 ~30fps，写入节拍（500 行/帧）追不上解析，队列积压到写完才排空。
  **本场景没有 off 基线**（off 无切轨语义），所以这里只做 deco vs stream 的对称比较，绝对耗时含 driver 成本（详见 §5 L10）。

### C. S3 5 tab × 10000 行，轮转 20 次

| renderer | 轨 | 单次切换中位/p95/max ms | 轮转窗口 Task/Script ms | 帧 p50/p95/p99 | 掉帧 | longtask | 堆 MB | DOM 节点 | 非活动 tab flush 增量(3s) | 活动 tab 写 200 行后 |
|---|---|---|---|---|---|---|---:|---:|---|---|---:|
| dom | deco | 99.5 / 144.5 / 144.5 | 3169.3 / 2098.2 | 83.2 / 200 / 200.1 | 29 | 21 | 164 | 5683 | 0/0/0/0/0 | 3 |
| dom | stream | 90.45 / 130.9 / 130.9 | 2188.2 / 1709.7 | 66.6 / 116.7 / 116.7 | 27 | 20 | 172 | 2283 | n/a/n/a/n/a/n/a/n/a | n/a |
| dom | off | 2.55 / 143.7 / 143.7 | 2161.7 / 1809.1 | 66.7 / 116.7 / 133.4 | 25 | 20 | 181 | 1323 | n/a/n/a/n/a/n/a/n/a | n/a |
| webgl | deco | 282.4 / 605.9 / 605.9 | 17306.6 / 14559.6 | 200.1 / 749.9 / 750 | 45 | 56 | 190 | 4988 | 0/0/0/0/0 | 1 |
| webgl | stream | 88 / 599.9 / 599.9 | 15203.4 / 11122.5 | 383.4 / 866.7 / 933.3 | 36 | 44 | 171 | 2045 | n/a/n/a/n/a/n/a/n/a | n/a |
| webgl | off | 17.05 / 604.1 / 604.1 | 16340.8 / 10528.5 | 266.7 / 966.5 / 966.7 | 36 | 41 | 178 | 1247 | n/a/n/a/n/a/n/a/n/a | n/a |

- 单次切换耗时是**页内**从 `changeActiveTabId` 到「新 wrap 唯一且已出画面」的时间（DOM 看行、WebGL 看 canvas）。
  **off 档的切换耗时不可与另两档直接比**（off 第 1 帧就满足「已出画面」条件，见 §5 L11），
  可比的是**轮转窗口 Task**：deco 3169.3ms vs
  stream 2188.2ms vs
  off 2161.7ms
  → 相对基线 deco **+1007.6ms**、
  stream **+26.5ms**。
- **非活动 tab 零扫描**：5 个 tab 静置 3s，deco 每 tab 的 flush 增量全是 0；随后向活动 tab 写 200 行，
  该 tab 计数 +3——证明计数器有效、判据不是空转。
- 结构性成本：deco 5 tab 常驻 **5683 DOM 节点**
  （stream 2283、off 1323）；
  堆 164MB vs
  172MB vs
  181MB（GC 相位噪声大，结构性结论只用节点数）。

### D. S4 scrollback=10000 满缓冲

> 下表 24 行是**全操作明细**（DOM/WebGL × 基线/stream/deco）。C4-3 的归因只看
> **`轨 − 基线`**：未满缓冲追加 2000 行 deco 增量 124.9ms（基线 92.7 / stream 140.2），
> 满缓冲同操作 deco 增量 935.1ms（基线 72.6 / stream 104.0）→ deco 高亮成本 **7.49×**，
> 而两条对照在满缓冲时**都不涨**（0.78× / 0.74×）。三列对照见 §4.1。

| renderer | 轨 | 操作 | wall ms | Task ms | Script ms | Layout ms | Recalc ms | 帧 p95/p99 | 掉帧 | 轨内统计 |
|---|---|---|---:|---:|---:|---:|---:|---|---:|---|
| dom | deco | 追加 2000 行（buffer≈2000） | 89.4 | 217.6 | 97.7 | 31.2 | 13.9 | 16.8/33.4 | 3 | flush 5 次 / 单帧 5.1 ms / 扫 49 行 |
| dom | deco | 底部→顶部（满缓冲） | 48.1 | 94.4 | 30.9 | 20 | 12 | 33.3/33.3 | 2 | flush 1 次 / 单帧 5.2 ms / 扫 66 行 |
| dom | deco | 顶↔底往返 20 次 | - | 1174.1 | 298.4 | 296.2 | 216.8 | 50/50 | 27 | flush 39 次 / 单帧 0.1 ms / 扫 49 行 |
| dom | deco | 追加 2000 行（满 10000） | 74.9 | 1007.7 | 564.6 | 157.9 | 88.9 | 33.3/50 | 20 | flush 24 次 / 单帧 3.1 ms / 扫 49 行 |
| dom | stream | 追加 2000 行（buffer≈2000） | 77.8 | 140.2 | 44.8 | 13.6 | 21.2 | 16.7/33.3 | 1 | write 2001 次 / 单次 0 ms / 每次 1 行 |
| dom | stream | 底部→顶部（满缓冲） | 43.1 | 43.3 | 14.6 | 9.5 | 2.9 | 16.7/16.7 | 0 | write 0 次 / 单次 -1 ms / 每次 -1 行 |
| dom | stream | 顶↔底往返 20 次 | - | 631.6 | 246.9 | 164.5 | 59.6 | 33.4/33.4 | 16 | write 0 次 / 单次 -1 ms / 每次 -1 行 |
| dom | stream | 追加 2000 行（满 10000） | 85.7 | 104 | 37.2 | 12.7 | 4.1 | 16.8/33.3 | 1 | write 2001 次 / 单次 0 ms / 每次 1 行 |
| dom | off | 追加 2000 行（buffer≈2000） | 69.5 | 92.7 | 31.1 | 9.3 | 15.8 | 16.7/16.8 | 0 | 无 addon |
| dom | off | 底部→顶部（满缓冲） | 32.4 | 14.1 | 4.9 | 3.6 | 0.5 | 16.7/16.7 | 0 | 无 addon |
| dom | off | 顶↔底往返 20 次 | - | 322.1 | 127.8 | 89.6 | 13.9 | 33.4/33.4 | 3 | 无 addon |
| dom | off | 追加 2000 行（满 10000） | 64.4 | 72.6 | 38.3 | 9.2 | 1.4 | 16.8/16.8 | 0 | 无 addon |
| webgl | deco | 追加 2000 行（buffer≈2000） | 287.8 | 148.5 | 99.2 | 2.7 | 13.5 | 133.4/233.4 | 6 | flush 5 次 / 单帧 3.9 ms / 扫 49 行 |
| webgl | deco | 底部→顶部（满缓冲） | 166.9 | 43.5 | 31 | 0.9 | 2.6 | 133.2/133.2 | 1 | flush 1 次 / 单帧 5 ms / 扫 66 行 |
| webgl | deco | 顶↔底往返 20 次 | - | 608 | 298.5 | 21.8 | 91.7 | 166.7/283.3 | 37 | flush 39 次 / 单帧 0.1 ms / 扫 49 行 |
| webgl | deco | 追加 2000 行（满 10000） | 504.2 | 443.5 | 393.7 | 0.8 | 3.3 | 133.4/150 | 9 | flush 5 次 / 单帧 5 ms / 扫 49 行 |
| webgl | stream | 追加 2000 行（buffer≈2000） | 226.9 | 175.6 | 86.4 | 1.3 | 17.2 | 133.3/166.7 | 5 | write 2001 次 / 单次 0 ms / 每次 1 行 |
| webgl | stream | 底部→顶部（满缓冲） | 149.6 | 18 | 11.6 | 0.3 | 0.2 | 133.2/133.2 | 1 | write 0 次 / 单次 -1 ms / 每次 -1 行 |
| webgl | stream | 顶↔底往返 20 次 | - | 587.8 | 272.8 | 10 | 4.4 | 150.1/216.7 | 37 | write 0 次 / 单次 -1 ms / 每次 -1 行 |
| webgl | stream | 追加 2000 行（满 10000） | 595.7 | 142.3 | 77.8 | 0 | 0 | 133.3/233.3 | 7 | write 2001 次 / 单次 0 ms / 每次 1 行 |
| webgl | off | 追加 2000 行（buffer≈2000） | 171.9 | 156.8 | 77 | 0.8 | 11 | 133.3/133.4 | 5 | 无 addon |
| webgl | off | 底部→顶部（满缓冲） | 157.3 | 21.6 | 11.2 | 0.2 | 0.1 | 133.4/133.4 | 1 | 无 addon |
| webgl | off | 顶↔底往返 20 次 | - | 371 | 236.3 | 9 | 4 | 166.7/233.3 | 37 | 无 addon |
| webgl | off | 追加 2000 行（满 10000） | 508.3 | 82.8 | 62.9 | 0 | 0 | 133.4/133.4 | 8 | 无 addon |

- **(a) 底部→顶部**：DOM deco 48.1ms / Task 94.4ms
  （flush 1 次、单帧 5.2ms、扫 66 行 = 视口+尾部两段）；
  stream 43.1ms / Task 43.3ms；
  off 基线 14.1ms。回顶要重扫视口，但只扫 66 行。
- **(b) 顶↔底往返 20 次**：DOM deco Task 1174.1ms、
  帧 p95 50ms、掉帧 27；
  stream 631.6ms /
  33.4ms /
  16；
  off 322.1ms。
- **(c) 满缓冲追加 2000 行**：见 §6 P1。deco 自身 flush 只有
  24 次 /
  82.2ms
  （占该窗口 Task 8.16%），
  单帧扫 49 行；
  而 decoration 元素 327 个、
  DOM 节点 1670、
  Script 564.6ms、
  Layout 157.9ms、
  Recalc 88.9ms。
  **缺口在渲染层（xterm 对 decoration 的每帧同步与重排），不在 `_flush` 的扫描算法里。**
- **「满 10000 行时 deco 单帧扫描行数/耗时」**：**49 行 /
  3.1ms**
  （满缓冲追加窗口内 24 次 flush 的中位）。
  **stream 对照**：2001 次 write、
  每次 1 行、单次中位
  0ms
  （合计 13.5ms /
  2000 行 ≈
  6.75µs/行）。

### E. S5 数据库大表（50000 × 13 = id + 12 业务列）

> **DB 网格只有一条高亮通道**（渲染期 `<span class="db-kw">`），下表两列是「高亮关 / 高亮开」，**不是 stream/deco 双轨**。
> 造库（50000 行）在测前一次性完成、两档复用同一个 `.sqlite`（本轮隔离 `TMPDIR`），
> 造库耗时 230ms **不计入任何被测窗口**。

| renderer | 高亮 | 打开 ms | 滚动 Task / 帧 p95 | 排序 Task / 帧 p95 / 首行变化 | 过滤 Task / 帧 p95 / 命中计数 | 服务端 COUNT(*) | 过滤后 .db-kw | 打开后堆 MB / DOM |
|---|---|---:|---|---|---|---:|---:|---|
| dom | 关 | 2548 | 1012.8 / 16.8 | 177.8 / 33.3 / Y | 425.1 / 49.9 / 150 / 200 | 50000 | 0 | 72 / 1313 |
| dom | 开 | 1968 | 1032.9 / 16.8 | 221.6 / 33.3 / Y | 357.7 / 33.2 / 150 / 200 | 50000 | 18 | 97 / 1332 |
| webgl | 关 | 2530 | 1363.8 / 316.6 | 289.3 / 216.7 / Y | 442 / 100 / 150 / 200 | 50000 | 0 | 44 / 1317 |
| webgl | 开 | 2014 | 1199.7 / 133.4 | 229.1 / 183.4 / Y | 332.7 / 100 / 150 / 200 | 50000 | 18 | 65 / 1332 |

**S5 叠加：前台 DB 大表 + 后台 10000 行终端**

> 控制窗口（前台只有 DB 大表、无后台终端）：DOM 轮 Task 470.7 ms / Script 54.3 ms / 5005 ms。下表「增量」= 叠加工况 − 同轮控制窗口。

| renderer | 后台轨 | 静置 5s Task / Script | 静置增量 vs 控制 | 静置帧 p95 | deco flush 增量 | 后台出流 Task / Script | 出流增量 vs 控制 |
|---|---|---|---|---:|---|---|---|
| dom | stream | 249 / 47.2 | -221.7 / -7.1 | 16.7 | n/a | 277.9 / 83.1 | -192.8 / 28.8 |
| dom | deco | 381.2 / 67.7 | -89.5 / 13.4 | 16.7 | 0（非 deco tab 记 -） | 263.7 / 94.5 | -207 / 40.2 |
| dom | off | 384 / 74.1 | -86.7 / 19.8 | 16.7 | n/a | 382.3 / 99.8 | -88.4 / 45.5 |
| webgl | stream | 199.2 / 44.9 | 48 / -14.1 | 16.8 | n/a | 137.2 / 83.9 | -14 / 24.9 |
| webgl | deco | 211.3 / 68.6 | 60.1 / 9.6 | 16.7 | 0（非 deco tab 记 -） | 223.4 / 151.1 | 72.2 / 92.1 |
| webgl | off | 288 / 87.3 | 136.8 / 28.3 | 16.7 | n/a | 67.3 / 14.4 | -83.9 / -44.6 |

- 服务端 `COUNT(*)`（点「精确」按钮，`db-exact-btn`）= 50000，过滤前后都不变 → 过滤是**页内前端过滤**，
  没有下发 WHERE；「滚动 500 行」按**跨页**实现（单页硬上限 200 行，`DB_PAGE_SIZE_MAX`）。
- 排序是**服务端 ORDER BY**（点 `n1` 列头，首行变化）。
- 过滤命中计数 `150 / 200`（本页命中 / 本页行数）；窄词 `svc-13` → `2 / 200` 且 DOM 里渲染的数据行正好
  2 行，
  命中行文本全部含该词 → 过滤真的缩小了显示集（不是「页内恰好 22 行」）。
- 叠加工况（**单独回答「后台 addon 的空闲增量」**）：控制窗口 Task 本身
  470.7ms（DOM） / 151.2ms（WebGL）/5s，
  减去它之后三档的**静置增量**：DOM -221.7 / -89.5 / -86.7ms、
  WebGL 48 / 60.1 / 136.8ms。
  **deco 的空闲增量并不比 off 高**（DOM 甚至更低），说明这 5s 窗口里的差异是 DB 虚拟表格重画的噪声；
  唯一清晰的机制证据是 **deco 后台 flush 增量 0**（静置时后台终端一次都没扫描）。
  后台继续出流（100 行/s × 3s）时同样在噪声带内（见上表最后一列）。上一版报告里
  「deco 出流 Script 153ms vs stream 86ms」在加入基线与控制窗口后**不再成立**，已作废。

### F. S6 大字段（20 行 × 200KB）

| renderer | 高亮 | Task ms | Script ms | Layout ms | Recalc ms | 帧 p95 | 堆 MB | 单元格文本 / .db-kw | 预览长度 / .db-kw |
|---|---|---:|---:|---:|---:|---:|---:|---|---|
| dom | 关 | 1296.3 | 165.9 | 785 | 17.8 | 216.6 | 45 | 204800 / 0 | 204800 / 0 |
| dom | 开 | 1109.2 | 137.1 | 668.6 | 17.6 | 200.1 | 56 | 204800 / 0 | 204800 / 0 |
| webgl | 关 | 1359.9 | 225.1 | 867.5 | 21.4 | 216.8 | 46 | 204800 / 0 | 204800 / 0 |
| webgl | 开 | 1501.2 | 202.9 | 947.6 | 26.3 | 250.1 | 58 | 204800 / 0 | 204800 / 0 |

- **实际渲染策略（记录，不当 bug）**：单格 204,800 字符 > `maxHighlightLength=4096` → 单元格**完全不扫描、
  不染色**（`highlightValue` 直接返回原串），DOM 里 `.db-kw` = 0，但文本节点仍是完整的 204,800 字符（数据没被吞）；
  值预览 204,800 > `maxPreviewLength=100000` → 预览同样跳过扫描。
- 因此**成本与高亮通道无关**：高亮开/关两档的 Layout 在同一噪声带，两档单元格 DOM 结构完全一致（C6-3 PASS）。
  真正的成本是 **20 个 200KB 文本节点带来的 Layout**（帧 p95 200–233ms）。

---

## 4. 结论与选型建议

### 4.1 三列对照：`基线 / stream / deco`（**高亮增量 = 轨 − 基线**）

下表所有「增量」都是同 renderer（DOM）、同语料、同 driver 下 **轨 − 基线** 的差值；基线 = `keywords:[]`
且 addon 被 dispose。绝对值只作参照，**判断一律按增量**。

| 场景 | 指标 | 基线（off） | stream | deco | 增量 stream | 增量 deco | deco/stream |
|---|---|---:|---:|---:|---:|---:|---:|
| S1 200 行/s × 60s（scrollback=10000） | Task 累计 | 23.00 s | 39.50 s | 59.71 s | **+16.49 s** | **+36.71 s** | 2.23× |
| S1 同上 | Script / Layout / Recalc | 8.26 / 6.47 / 1.26 s | 11.72 / 12.02 / 4.58 s | 15.52 / 15.38 / 10.09 s | +3.46 / +5.55 / +3.32 s | +7.26 / +8.91 / +8.83 s | 2.10× / 1.61× / 2.66× |
| S1 同上 | 掉帧（>32ms） | 3 | 35 | 891 | +32 | **+888** | 27.8× |
| S1 同上 | 帧 p95 | 16.8 ms | 16.8 ms | 33.4 ms | 0 | +16.6 ms（整帧） | — |
| S4 追加 2000 行（buffer≈2000，未满） | Task | 92.7 ms | 140.2 ms | 217.6 ms | +47.5 ms | +124.9 ms | 2.63× |
| S4 追加 2000 行（满 10000） | Task | 72.6 ms | 104.0 ms | 1007.7 ms | **+31.4 ms** | **+935.1 ms** | 29.8× |
| S4 底部→顶部（满缓冲） | Task | 14.1 ms | 43.3 ms | 94.4 ms | +29.2 ms | +80.3 ms | 2.75× |
| S4 顶↔底往返 20 次 | Task | 322.1 ms | 631.6 ms | 1174.1 ms | +309.5 ms | +852.0 ms | 2.75× |
| S3 5tab×10000 轮转 20 次 | Task | 2161.7 ms | 2188.2 ms | 3169.3 ms | +26.5 ms | +1007.6 ms | 38.0× |
| S3 同上 | DOM 节点数 | 1323 | 2283 | 5683 | +960 | +4360 | 4.54× |

> 两条最硬的读法：
> ① **S4 的「满缓冲追加」只有 deco 变贵**——driver/终端那一份（基线 92.7 → 72.6ms、stream 140.2 → 104.0ms）
> 在满缓冲时**反而更便宜**，deco 却从 217.6 涨到 1007.7ms；扣掉各自的基线后高亮成本
> **124.9 → 935.1ms（7.49×）**，这 7.49× 无法归因给「写驱动 + trim + 重绘」，是 **deco 独有的渲染层劣化**（P1）。
> ② **S1 里 38%（23.00/59.71）的 deco Task 与高亮无关**；deco 的增量仍是 stream 的 2.23×，
> 且差额几乎全落在 Layout（+8.91 vs +5.55s）与 Recalc（+8.83 vs +3.32s）——即「每帧维护 decoration」
> 的样式重算成本，而不是扫描成本（flush 只占 deco Task 的 1.68%）。

| 负载 | 判断 |
|---|---|
| 持续输出 200 行/s × 60s，scrollback=10000 | **不划算**：deco 增量 +36.71s，把主线程推到 99.5%（基线 38.3%），掉帧 891 vs 基线 3 |
| 满 10000 行缓冲继续追加 2000 行 | **最不划算**（唯一越 2× 门禁项）：deco 增量 935.1ms 是未满缓冲（124.9ms）的 7.49×，而基线在同操作上是 0.78×（不涨） |
| 一次性 10MB 大流（500 行/帧） | **不划算**（deco 端到端 3.2×，drain 12s vs 95ms）——**本场景无基线**（off 没有切轨语义），只做两轨对称比较 |
| 5 tab × 10000 行常驻 + 轮转 20 次 | **轻微不划算**：deco 增量 +1007.6ms（stream +26.5ms）；但非活动 tab 零扫描是实打实的正面能力 |
| 静态终端查历史（10000 行回滚） | **可用**：回顶 deco 增量 +80.3ms（2.75×），单帧扫 66 行，扫描是视口有界 |
| 中低速输出（<50 行/s，未测） | 不下结论（本轮最低速率 100 行/s，仅出现在 S5 叠加工况，增量在噪声带内） |

**拐点描述**：deco 的不划算拐点是 **输出速率 ≈200 行/s 且缓冲里已有数千行**，以及 **scrollback 写满后继续追加**
（这是最陡的一段：高亮成本 7.49×）。两处的共同点是
**每帧都要为「新行 + 视口行」维护 decoration**，而 flush 本身只有毫秒级——优化方向应在渲染层（decoration 数量/
重绘合并），不在扫描算法。

### 4.2 stream 在什么负载下内存更差

**本轮仍然没有测到 stream 内存更差的稳定证据**（如实记录，不编）：
- S1 触顶续跑（GC 后末两点差）：stream 0MB、
  deco -1MB、
  off 0MB —— 三档都在 ±1MB 内，**都不单调增长**。
- 绝对值：S3 五 tab 堆 deco 164MB、
  stream 172MB、
  off 181MB —— **off 反而最高**，说明这个口径的差异是 GC 相位噪声。
- **结构性差异只在 deco 一侧**：decoration DOM（S3 五 tab 比 off 多
  4360 个节点；
  S4 满缓冲 327 个 decoration 元素）+ `entries`（有硬上限 300）。
  stream 的成本是每次 write 的临时字符串，不累积。
- 结论：**内存维度没有「stream 更差」的场景**；deco 的常驻节点数显著更高，但有界。

### 4.3 一句话选型

- **高吞吐日志（≥200 行/s）、长回滚（10000 行）、大流量洪水（10MB 级）→ stream**（deco 在这三处分别多付
  2.23× /
  7.49× / 3.2× 的高亮成本）；
- **字节纯净（禁 SGR 污染）、一次性 bulk 输出、非活动 tab 需绝对静默 → deco**（零扫描已用计数器证明）；
- 默认仍建议 **stream**；要把 deco 设默认，先解 §6 的 P1（满缓冲劣化）与 P2（大流背压）。

---

## 5. 已知局限（逐条给出原因，不用估算值填坑）

| 编号 | 局限 | 影响与处理 |
|---|---|---|
| L1 | 数据页渲染侧单页上限 **200 行**（`db-session-const.js:DB_PAGE_SIZE_MAX`）→ 「滚动 500 行」只能跨 3 页 | §3-E 已写明；滚动成本含 2 次翻页取数 |
| L2 | WebGL 走 SwiftShader 软件 GL，rAF ≈20fps（帧 p50 50–283ms） | 三档受同样影响、可比；跨 renderer 不比绝对帧值 |
| L3 | `performance.memory` 是会话累计值，跨场景/跨轨直比不可靠 | 只用堆增量与 GC 后回落；结构性结论只用 DOM 节点数 |
| L4 | `longtask`（>50ms）在 WebGL 轮几乎恒为 0（rAF 本身 50ms 量级） | CPU 以 Task/Script 增量为主口径 |
| L5 | **WebGL 渲染层是 canvas，DOM 里没有文字 span** | WebGL 的着色判据改为 **canvas 像素采样**（截 `.xterm-screen` → 解 PNG → 数 `#ff5555/#00ffaa/#ffff55` 像素），三色像素数 deco 与 stream 同量级；像素法是间接证据，同时记录轨内 entries/扫描行数。DOM 轮仍以 span computed color 为强证据，像素只做交叉验证 |
| L6 | S5/S6 依赖 UI 点击（树节点/列头/过滤框/「精确」按钮），xvfb 下无真实鼠标 | 用 DOM `.click()`，四步都成功；不成功记 SKIP 而非 PASS |
| L7 | 终端 tab 是 `type:'local'`（真 pty shell），注入走 `term.write` 渲染层，不经 pty | 校验只用带固定前缀的注入语料 |
| L8 | S2/S3 的「单次 write 耗时」中位为 0ms（`performance.now()` 分辨率不足） | 只把「合计 ms / 行数」当有效数字 |
| L9 | S1 的 DOM 轮 Task 已达 60–100%，主线程饱和后差别被「上限」压缩 | 因此同时给 Script/Layout/Recalc 分项、轨内 flush 打桩与 off 基线，避免把渲染开销误记到 addon 头上 |
| L10 | **off 基线是「addon 被 dispose」的构造态**，不是产品里可选的 UI 开关（产品只有 stream/deco 两档）。它是「终端 + 写驱动 + 渲染」的成本下界，不等于真实用户态 | 只用于**做差**（轨 − off），不单独当「用户能得到的性能」；S2 无 off（切轨语义不适用），该场景只做两轨对称比较 |
| L11 | S3 的 off 档单次切换耗时（2.55ms）显著低于 deco/stream（99.5 / 90.45ms） | 原因是该档第 1 帧就满足「新 wrap 已出画面」的判定（装饰少、提交更快），**不是真实提速**；跨档比切换耗时只用轮转窗口 Task |
| L12 | **工作区在执行期间被并发修改**：22:15–22:16 `src/client/components/terminal/decoration-highlight-addon.js` 出现 `_entryRow` 修复（+38/−8）并新增 spec 文件 | 被测 bundle `work/app/app.js` 仍是 18:16 的构建（启动器直接加载 bundle，不读 `src/`），因此本文数据**不含**那次修复；要验证修复效果需重建 bundle 后重跑 S4（命令见 §7） |
| L13 | S1 的 200 行/s 由 rAF 驱动，满缓冲前 rAF 掉帧会让实际速率略低于目标 | 每秒补行的实现保证长期速率一致；表里给出「已写行」可核对 |
| L14 | **WebGL 也有 off 基线，但绝对值不可与 DOM 比**：SwiftShader 下 rAF 自身 ≈133ms（帧 p95 133–150ms，几乎每帧都算「掉帧」），任何主线程增量都叠在这条基线上 | 只在同 renderer 内做三档做差；跨 renderer 只比 `deco/stream` 的**比值**（DOM 2.23×，WebGL 基线 3.89s / stream 4.40s / deco 9.33s → 增量 0.52s vs 5.45s = 10.5×，方向一致、幅度不可直接搬） |

---

## 6. 产品问题上报（QA 不改源码）

### P1 · 满 scrollback 时追加新行，deco 的高亮成本涨到 7.49×（DOM）

- **复现步骤**（探针已固化，`QA_SCENARIOS=S4 QA_TRACKS=deco,stream,off`）：
  1. `scrollback=10000`、`terminalDecorationHighlight=true`、关键字 3 条；
  2. 先测：buffer ≈2000 行时追加 2000 行（`ERROR s4app <i> host 10.1.2.3 WARN payload`），记录 Task 增量（settle 1.2s）；
  3. 灌到 12000 行（触顶，`buffer.length=10041`），再追加同样的 2000 行，记录 Task 增量（settle 同上）；
  4. 三条轨各跑一遍（deco / stream / off）。
- **实测（DOM）**：deco Task 217.6ms → **1007.7ms（4.63×）**；
  同操作 stream 140.2 → 104ms（0.74×）、
  off 92.7 → 72.6ms（0.78×）。
- **基线拆解（回答「这 4.6× 里有多少是 driver/终端本身」）**：
  - driver + 终端本身：off 比值 0.78×（**不涨，反而更低**）；
  - stream 的高亮成本：47.5ms →
    31.4ms（0.74×，也不涨）；
  - deco 的高亮成本：124.9ms → **935.1ms（7.49×）**。
  → **结论：这 4.6× 不是 `term.write` 满缓冲的共性成本，100% 是 deco 侧的退化**，因此按缺陷记，不是「已知局限」。
- **分项**（满缓冲窗口）：deco 自身 `_flush` 只花 82.2ms
  （占 8.16%），
  单帧扫 49 行（视口有界，未随缓冲增长）；
  大头的 Script 564.6ms、
  Layout 157.9ms、
  Recalc 88.9ms，
  decoration 元素 327 个、DOM 节点 1670。
- **期望 vs 实际**：C4-3 门禁「≤ 未满缓冲同操作 2×」；实际 DOM 4.63×（**未放宽门禁，如实记 FAIL**）。
- **可能方向（供工程师参考，未逐函数归因）**：满缓冲时每行都触发 trim → marker/decoration 回收 + xterm 重绘；
  满缓冲下 `entries` 更多（125 vs 早期
  96），每帧 decoration 同步成本上升。
  建议看 `registerDecoration` 的注册数量与满缓冲下的重绘合并，而不是 `_flush` 扫描。

### P2 · 10MB 大流下 deco 渲染节流导致写入背压（DOM，端到端 3.2×）

- **复现**：`QA_SCENARIOS=S2`，DOM 轮；每帧写 500 行共 102,771 行（10.0MiB），30%/70% 各切一次轨。
- **实测**：deco 轮 `write` 段合计 4.65s，
  `drain` **11.28s**；
  stream 轮 `drain` 78ms。
  端到端 deco 16.1s vs stream
  4.96s。
- **性质**：不是丢字节（字节校验坏行 0、断号 0），是**吞吐/背压**问题；用户观感是「贴 10MB 日志时终端卡住很久」。
- **口径说明**：S2 没有 off 基线（off 无切轨语义），两轨用的是同一 driver，因此两轨之间的 3.2× 可比；
  但绝对耗时（含 driver）不可当作「高亮成本」。

> 两条都属于**性能缺陷（非功能错误）**，是否修、按什么优先级修由主理人/工程师定；
> C4-3 的 2× 门禁是设计阶段写死的，本轮**没有放宽**，如实记 FAIL。C3-2 在 stream/off 档记 SKIP（无 flush 计数器），
> 不当 PASS 计。

---

## 7. 产物与复现

| 文件 | 内容 |
|---|---|
| `self-test/highlight-track-stress-cdp-probe.js` | S1–S6 探针（轨内打桩、字节校验、off 基线、canvas 像素采样、DB/S6 夹具） |
| `self-test/run-highlight-track-stress.sh` | 隔离启动器（`QA_RENDERERS` / `QA_SCENARIOS` / `QA_TRACKS` / `QA_REPORT_SUFFIX` / quick\|full） |
| `self-test/2026-11-20-highlight-stress-shots/stress-{dom,webgl}-full.json` | **全量实测**（DOM 47 条 / WebGL 47 条判据 + 全部数据，含 off 基线与 decomposition） |
| `self-test/2026-11-20-highlight-stress-shots/stress-dom-quick.json` | quick 冒烟（47 条判据 43 PASS / 0 FAIL / 4 SKIP；通路 + off 基线 + S5 COUNT 判据） |
| `self-test/2026-11-20-highlight-stress-shots/stress-dom-full-sb5000.json` | **S1 口径对照轮**：`scrollback=5000` 三档（基线/stream/deco）单场景，验证结论对回滚深度不敏感 |
| `self-test/2026-11-20-highlight-stress-shots/*.png` | 44 张关键截图（S1 各轨 60s 末、S2 写完、S3 tab0、S4 回顶/满缓冲追加、S4/S3 像素裁剪图、S5 高亮开/关、S6 开/关 × renderer）。S1 的三张 60s 截图取自**主口径 10000 行**那轮（`scrollback=5000` 对照轮会覆写同路径，已恢复） |

```bash
cd /media/dp25/DATA/deb/fcitx5-deb/github/electerm
# 全量（DOM + WebGL 串行，deco/stream/off 三档；约 30 分钟）
QA_TRACKS=deco,stream,off bash self-test/run-highlight-track-stress.sh self-test/2026-11-20-highlight-stress-shots full
# 只补某场景 / 某渲染器
QA_RENDERERS=dom QA_SCENARIOS=S4 QA_TRACKS=deco,stream,off \
  bash self-test/run-highlight-track-stress.sh self-test/2026-11-20-highlight-stress-shots full
# S1 回滚深度口径对照（scrollback=5000 三档，约 6 分钟，写独立 JSON 不覆盖正式结果）
QA_RENDERERS=dom QA_SCENARIOS=S1 QA_TRACKS=deco,stream,off QA_S1_SCROLLBACK=5000 QA_REPORT_SUFFIX=-sb5000 \
  bash self-test/run-highlight-track-stress.sh self-test/2026-11-20-highlight-stress-shots full
# quick 冒烟（S1 10s、S2 0.5MB、S3 3×2000、S5 5000 行、S6 5×200KB）
QA_RENDERERS=dom QA_TRACKS=deco,stream,off   bash self-test/run-highlight-track-stress.sh self-test/2026-11-20-highlight-stress-shots quick
```

退出码：0 = 全部判据 PASS；1 = 有 FAIL（**本轮 DOM 退出码 1，唯一失败项为 C4-3 性能门禁**）；2 = 探针异常。
