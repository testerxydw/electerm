# 高亮双轨测试与分析全过程记录（总日志）

> 文档状态：现行（A7 验证记录源） ｜ 现行结论见 doc/highlight.md ｜ 更新 2026-11-23
> 2026-11-19 ~ 2026-11-21。本文是整个「stream vs deco」测试与分析过程的**一站式记录**：
> 每个阶段做了什么、用什么口径、拿到什么数、哪些结论后来被推翻、为什么。
> 各专题细节在对应专项文档（见 §9 索引），本文不重复其表格，只保留**结论级数字 + 出处**。
> 所有数字可按 §8 的命令与原始 JSON 复现。

---

## 0. 要回答的四个问题

| # | 问题 | 最终答案 | 依据 |
|---|---|---|---|
| Q1 | stream 还能继续省资源吗 | **基本不能**：addon JS 只占高亮增量 1.0–1.8%，其余 98% 是 DOM span 地板（530–630µs/span·行） | A/B 报告 §0/§2 |
| Q2 | 不 fork 还有别的路吗 | 有两条（WebGL / canvas overlay），**都不解决保持 fg 染色的约束**；WebGL 本机更贵 ≥4.5× | 决策文档 §1/§3 |
| Q3 | fork 值不值 | **不值**：deco 修好最好 = 追平 stream（锚 ≤1.0× 机制上界），ROI 不成立 | 决策文档 §3 |
| Q4 | 最终怎么办 | **stream 默认不动**；deco 保留为可选轨默认不推荐；A7 保真缺陷已整体修复合入 | 决策文档 §4 |

---

## 1. 四个阶段的时间线

| 阶段 | 时间 | 内容 | 产物 |
|---|---|---|---|
| ① 双轨压测 | 11-20 晚 | S1–S6 场景矩阵，47 条判据 × DOM/WebGL 两 renderer，先设计后执行 | `highlight-track-stress-matrix.md` / `-report.md` |
| ② 进程树口径修订 | 11-21 00:07–00:27 | 发现旧口径只量页内主线程、WebGL 的栅格化在 gpu-process 完全不可见；补进程树采样 r1/r2 两轮 | `2026-11-20-cpu-budget-shots/` |
| ③ stream A/B 解剖 | 11-20 夜 | +16.5s 增量分解、5 个候选优化 A/B、S7 斜率实验定位成本驱动量 | `highlight-stream-opt-ab-report.md` |
| ④ A7 保真修复 | 11-21 | 发现并修复「每命中 ESC[0m 清掉应用 fg/bold/underline/bg」；预言机对拍 + 回滚对拍 + 全量门槛，合入 `2008a888` | 本文 §6 |

---

## 2. 测试基础设施与公平性纪律

### 2.1 探针与隔离（所有阶段共用）

- 探针 `self-test/highlight-track-stress-cdp-probe.js` + 启动器 `run-highlight-track-stress.sh`：
  每轮独立 `HOME/XDG_CONFIG_HOME/DATA_PATH/TMPDIR`、动态 CDP 端口、`xvfb-run -a`、
  `setsid` + 按 PGID 收尾；**同一时刻只跑 1 个 electerm 实例**（并行抢 CPU 会让对比失真）。
- 实例隔离的实证教训：`app/lib/single-instance.js` 的锁 socket 在 `os.tmpdir()` 下，用户开着
  打包版时探针会被判第二实例静默退出 → 每轮必须独立 TMPDIR。
- 进程树采样器 `self-test/proc-tree-sampler.js`：node 侧 1s timer 读 `/proc`，按
  browser/renderer/gpu-process/utility/zygote/app-node/pty-shell/xvfb 八类分桶；
  CPU 取 `utime+stime` 增量，内存 `VmRSS`（窗口峰值）与 `VmHWM`（单进程峰值）两套口径不混用。
  与 Chromium `SystemInfo.getProcessInfo` 交叉校验：gpu-process 完全一致（924.83 vs 924.83 CPU-s）。
- **采样自检闸**：启动 3s 内校验采样器/进程树/PUID 等前提，不过直接判该轮无效、退出码 3，
  不产出空壳 JSON（防止「跑了但没采到」的假数据）。
- bundle 溯源：探针把 `meta.bundle.{newestBundleJs,mtime,refCommit,bundleAfterRef}` 写进每份
  报告，并用「bundle 里能否 grep 到 `__STREAM_OPT_FLAGS__`」旁证构建确实晚于某提交。

### 2.2 测量纪律（每一条都是踩坑换来的）

| 纪律 | 原因 |
|---|---|
| **一切高亮成本按「轨 − off 基线」呈现** | S1 里 60s 的 Task 绝对值 deco 是 59.71s，但其中 23s 是写驱动+xterm 渲染的共性成本；离开基线看绝对值会严重误判 |
| off 基线页内自证 `track=none` | `keywords=[]` 且 addon dispose，防止「以为关了其实没关」 |
| 开关注入后回读 `addon._opt` 存报告 | 防止「以为开了其实没开」（`QA_STREAM_OPTS` → `globalThis.__STREAM_OPT_FLAGS__`） |
| **验收判据用确定性量（染色 span 数），CPU 只作旁证** | 同代码同场景两轮 Task 增量 10.36s vs 20.36s（差 10s）——控制轮噪声 ±5s，CPU 差异不可判 |
| 重复轮 + 中位数/p95 | DOM 档重复性 ±6% 可信；WebGL（SwiftShader）±17%，只给量级结论 |
| 两级成本口径分开写 | Task 全口径 530–630µs/span·行；排版子集（Layout+Recalc）236–300µs——相加或互代会读错 2–3 倍 |
| WebGL 判据改像素采样 | canvas 无 DOM span，`spanCount=0` 不是 FAIL；判据不适用时标 SKIP 而非 PASS |
| 长场景跑在页面内多采样点 | S1/S3/S5/S6 是长时程单次运行内的多采样点，不是多次启动 |

---

## 3. 关键结果（数字均标注出处）

### 3.1 进程树 CPU 预算（阶段②，`FINDINGS-cpu-budget.md` §S1 主表）

S1：200 行/s × 60s，scrollback=10000，r1（bundle 23:14，含 `a1e74154`）：

| renderer | track | 页内 Task | electron 树 | 含 Xvfb 全树 | 其中 gpu | 峰值 RSS | fps | 掉帧% |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| DOM | off | 27.6s | 113.7 | 116.15 | 28.27 | 1324.7MB | 59.9 | 0.14 |
| DOM | stream | 42.53s | 132.3 | 135.82 | 26.85 | 1425.9MB | 59.3 | 0.98 |
| WebGL | off | 3.49s | 600.6 | 602.93 | 595.31 | 1399.0MB | 12.4 | 98.11 |
| WebGL | stream | 3.81s | 553.9 | 556.41 | 548.42 | 1414.2MB | 11.8 | 98.87 |

- **WebGL 是 DOM 的 ≥4.5× 总 CPU**（两轮 4.58–5.19×），gpu-process 占 98.5–98.7%，12fps。
  对外只引这个量级结论，不引单轮小数（WebGL 重复性 ±17%）。
- 增量方向：`stream−off` 里 renderer +20.6、gpu −1.4 ⇒ 高亮增量确实 100% 在 renderer；
  但 DOM 侧 gpu-process 本身占全树 24.2%（r2），**「DOM 几乎没有 gpu 开销」是错的**。
- 换算：60s 窗口除以 60 = 持续占用核数；DOM stream ≈ +0.33 核（+16.6%）。

### 3.2 双轨压测（阶段①，`highlight-track-stress-report.md`）

判据统计：47 条判据 × 2 renderer → 各 **PASS 42 / FAIL 1 / SKIP 4**（FAIL/SKIP 的处置见该报告 §6）。

- **S1 持续输出（高亮增量 = 轨 − off 基线）**：stream **+16.49s** vs deco **+36.71s** / 60s
  → **deco 高亮成本 = stream 的 2.23×**；`scrollback=5000` 对照轮 2.29×，结论不随回滚深度变化。
- **S4 满缓冲追加**：deco 高亮成本 124.9ms → 935.1ms（**7.49×**，旧口径；进程树口径下更大），
  而 driver/终端本身不涨（off 0.78×、stream 0.74×）——退化专属 deco。
- **deco 的正面能力同样确定**：字节零污染、`entries` 有界、非活动 tab 零扫描。
- S2 大流（10MB）：stream 端到端 4.68s、drain 3ms、字节零污染（10040 行、bad 0）。
- `a1e74154`（deco 第一轮修复）之后复测：仍是 3.84–4.43×（页内，两轮独立复核），与 bundle 无关。

### 3.3 stream 成本解剖（阶段③，`highlight-stream-opt-ab-report.md` §0 速览表）

- addon JS 占高亮增量 **1.0–1.8%**（195.6ms/20.36s；186.6ms/10.36s；QA 轮 296.4ms/16.49s）。
- **每行 3 个染色 span ≈ +1588–1886µs/行**，即 530–630µs/span·行；span 3→1 省 1246µs/行。
- **成本跟 span 数走，不跟 SGR 条数走**：同为 6 个 SGR，`0m`→`39m` 只差 22µs（噪声内）。
- 5 个候选优化（mergeRuns/lineCache/noEscFastPath/prefilter/singleReset）S1 全部噪声带内无收益；
  `mergeRuns` 在真实语料 0 次机会（只在同色+零间隔语料生效，14 条语料确定性验证 4 条）；
  `lineCache` 在逐行不同日志上 **+68–92% JS 回归**；组合上限 ≈ 省 0.3s（1.8%），与目标差 28 倍。
- **页内 Task 只占全树 23.8%（off）/ 31.3%（stream）**——「页内降 X%」≠「整机降 X%」。

### 3.4 deco 为什么贵（机制层，`highlight-route-analysis.md` §2）

- 满缓冲 trim 时 `DecorationLineCache` 整表重建；`BufferDecorationRenderer._doRefreshDecorations`
  每帧遍历**全部**装饰（含视口外）写 5 个内联样式；WebGL 侧每帧 41×157 次查桶。
- `DomRendererRowFactory` 的 `!isDecorated` 打断 span 合并 → deco 不省 span，只多管理开销。
- WindTerm 快不是因为 deco，而是**模型层单元格属性**（第三层），xterm 没有这个 API。

---

## 4. 错误结论与修正记录（分析过程的精华，防止重蹈）

| # | 曾经的结论 | 修正为 | 根因 |
|---|---|---|---|
| E1 | 「WebGL 比 DOM 便宜 4 倍」（页内 3.89s vs 4.40s） | **WebGL 总 CPU ≥4.5× 于 DOM，12fps、98% 掉帧** | 旧探针只 attach `type==='page'`，gpu-process 的栅格化对页内指标完全不可见 |
| E2 | deco marker `line` 是绝对行号需 `-baseY` 换算 | **`marker.line` 与 `getLine` 同域，减 baseY 必然 churn** | 工程师用真 xterm 反证（5 帧 marker 从 `[31,0,0,0,0]` 变 `[31,31,31,31,31]`）；改为锁语义+负数兜底+6 条回归 |
| E3 | A 路线优化后 +16.49s → +13.0s（−21%） | **+16.2s（1.8%）** | 把 addon JS 全耗时误当可省量；实际可省仅 0.19–0.30s |
| E4 | 「span 地板 = 236µs」 | **两级口径：Task 全口径 530–630µs；排版子集 236–300µs，禁混算** | 把 Layout+Recalc 分项当总成本，低估 2.2–2.7 倍 |
| E5 | 控制轮噪声 ±20% | **±5s 且 CPU 差异不可判** | 同代码两轮 10.36 vs 20.36s；改为确定性判据 |
| E6 | S5 大表 5000 行测试通过 | 按 **50000 行**重跑 | 规模不符规格；过滤判据同步收紧（命中数变化 + COUNT 仍 50000） |
| E7 | 「deco 每 span 成本 0.75× stream」 | **锚 ≤1.0× 机制上界**；分量反推只到 0.83–0.88× | 全库无 0.75 出处；deco 反向项（每帧 ~12.9k 次 Map 查桶）没被减掉 |
| E8 | 「整树 11.00×」 | **≥4×**（字段 `treeCpuRatio` 实测 4.01，口径待对齐） | 两个窗口/基线不同；禁止拿它做除法（3.2× 推算只依赖页内 4.43×，不受影响） |
| E9 | 「DOM 侧几乎没有 gpu-process」 | **DOM off 28.27 CPU-s = 全树 24.2%** | `--disable-gpu` 关的是硬件路径，不是 gpu 进程；跨 renderer 必须两边都全树 |
| E10 | 「WebGL 下 C4-3 退化门禁 PASS（1.99×）」 | **假 PASS，WebGL 只判不劣化不判收益** | gpu 巨量基线淹没退化 |

---

## 5. A7 保真缺陷：发现 → 设计 → 修复 → 验证

### 5.1 缺陷

stream 每命中发 `ESC[0m`，会把应用自己设置的 fg/bold/underline/bg **全部清掉**
（例：`ls --color` 的目录彩色提示符在命中行会被漂白）。
只把 `0m` 换 `39m` 是**半修**：bold/underline/bg 保住了，应用 fg 仍丢——已禁止。

### 5.2 修复设计（B-lite，`analysis §5` 任务卡）

- 命中处**不再发 reset**：bold/underline/bg 自然保留（这是整体修比半修更简单的原因）；
- **只跟踪应用当前 fg**：原始 SGR 参数串原样保存原样重放（`38;5;n`/`38;2;r;g;b` 禁止反编码——
  调色板量化 = 把「丢色」换成「改色」）；
- 三态 `default / set(raw) / unknown`；DECSC/DECRC、被绕过的直通写、超大块放行 → unknown ⇒ `39m` + 降级计数。

### 5.3 验证（阶段④，全部通过后合入 `2008a888`）

| 验证 | 方法 | 结果 |
|---|---|---|
| 预言机对拍 | 同一串字节喂两台 `@xterm/headless`（A 原样 / B 过 `highlightChunk`），逐 cell 比 fg/bg/bold/underline；色域分开比（`pal:196` ≠ `rgb:*`） | 修复前 11 pass / 7 fail → 修复后 **23/23 全绿、0 skip** |
| 回滚对拍 | `singleReset:false` 逐字节等于钉死 sha `5ea16b3a` 的修复前实现（A7-R 5 断言 + 段数对比 A7-7） | **逐字节相等**；段数 0 例增加 |
| 既有回归网 | 全量 `npm run test-unit-ci` | 三轮：8 fail → 0 fail，最终 **6641 tests / 0 fail / 0 cancelled / EXIT 0** |
| lint 门槛 | standard（push 钩子） | 修复 2 处 `no-control-regex` 后通过 |

过程中的三个坑（都有实证）：

1. **基线物化配方错误**：spec 注释里的 sed pattern 匹配不到实际的两级相对路径，
   照抄必 MODULE_NOT_FOUND。已改为 spec 内自动物化（`ensureBaseline()`：钉死 sha +
   `git show` + 写 `os.tmpdir()`，git 不可用才 skip）。**抬 sha 前必须确认新 sha 是「修复前」实现**。
2. **既有 spec 锁旧字节**：A7 字节语义一变，5 个 spec 共 29 条断言红（QA 全量 6636/29 fail 那轮）。
   逐条核对全部是「写死 `ESC[0m`」，无一条指向产品 bug。改法：比 span/行为不比字节；
   **相邻命中之间不再发恢复序列**（singleReset 收益），断言须写 `TC.ip4 + '0.0.0.0' + TC.port`
   这类衔接式期望。`parseTerminal` 类手写解析器要把 `39` 当「关闭 span」处理，不能当未知序列吞掉。
3. **并行全量的级联失败**：第一轮全量 8 fail 里 5 条单跑全绿（vm 沙箱 + 并行资源竞争的级联），
   修掉 3 条真失败后级联消失。教训：全量失败先单跑该 spec 分辨真失败/级联。

### 5.4 已知限制（不修，已写入 analysis §9.1）

- 关键字被 `write` 边界切开（如 `['ERR','OR p']`）整行不命中——A7 前后一致，按已知限制记载。
- 保真修复使转义字节 +16%（truecolor 最坏 +48%）；span 数 0 例增加（A7-7 锁死），CPU 影响未单独复测。

---

## 6. 最终判定与待决事项

**判定（详见决策文档 §4）：**
1. **stream 保持默认轨**——59.3fps、掉帧 0.98%、全树 +16.6% CPU（≈0.33 核），已贴 DOM 渲染器地板；
2. **deco 保留为可选轨，默认不推荐**——S1 2.23×、满缓冲更差，设置页须写明持续输出/满缓冲风险；
3. **WebGL 本机否决**——≥4.5× 总 CPU；真 GPU 机器须补跑 `run-cpu-budget-matrix.sh` 后再议；
4. **A7 已修复合入**（`2008a888`），`singleReset:true` 默认开启，显式 `false` 逐字节回滚。

**待决：** 产品级降级档（只染尾部 N 行 / 统一单色 / 高亮预算档）——唯一能显著降 CPU 的非引擎手段，需产品定义「可接受的降级」。

---

## 7. 场景-数据-文档对照表（查数入口）

| 想查什么 | 去哪查 |
|---|---|
| S1–S6 双轨逐场景数字、判据明细 | `doc/highlight-track-stress-report.md`（矩阵设计在 `-matrix.md`） |
| 进程树/内存/帧率原始表、重复性 | `self-test/2026-11-20-cpu-budget-shots/cpu-budget-table.md` + `FINDINGS-cpu-budget.md` |
| stream 五优化 A/B、S7 斜率、span 地板公式 | `doc/highlight-stream-opt-ab-report.md` |
| 机制分析（deco 四宗罪、WindTerm 对比、路线判定） | `doc/highlight-route-analysis.md` / `highlight-windterm-vs-electerm-route.md` |
| 可证伪断言清单（27 条：A 组 7（A7 内含 4 判据）/ B 4 / C 3 / D 5 / E 3 / F 2 / 跨路线 3） | `doc/highlight-route-assertions.md` |
| 结论与建议（给决策者） | `doc/highlight-route-decision.md` |
| A7 验证细节 | 本文 §5 + `src/test/unit-ci/highlight-stream-a7-fidelity.spec.js` 头注释 |

---

## 8. 复现命令

```bash
# 双轨压力场景（S1–S6，DOM/WebGL）
bash self-test/run-highlight-track-stress.sh

# 进程树 CPU 预算矩阵（含 gpu-process，DOM/WebGL × off/stream/deco）
bash self-test/run-cpu-budget-matrix.sh self-test/2026-11-20-cpu-budget-shots full

# stream 五组 A/B + S7 斜率
bash self-test/run-stream-opt-ab.sh

# A7 预言机 + 回滚对拍（基线自动物化，git 不可用才 skip）
node src/build/bin/test-unit-ci.js src/test/unit-ci/highlight-stream-a7-fidelity.spec.js

# 全量单测（门槛：fail 0 / cancelled 0 / 退出码 0）
npm run test-unit-ci

# 修改产品代码后的实机门槛（见 AGENTS.md §5.3，弹层/终端改动必跑）
npm run compile && node self-test/modal-scroll-cdp-probe.js
```

原始 JSON：`self-test/2026-11-20-highlight-stress-shots/`、`self-test/2026-11-20-cpu-budget-shots/`（含 `repeat-r2/`）、`self-test/2026-11-20-stream-opt-shots/`。

---

## 9. 遗留项

| # | 事项 | 状态 |
|---|---|---|
| 1 | 产品级降级档定义与实现 | 待产品拍板 |
| 2 | 真 GPU 机器补跑 `run-cpu-budget-matrix.sh` | 本机 SwiftShader 结论不可外推 |
| 3 | A7 字节 +16% 的全树 CPU 影响复测 | 暂缓（span 数已锁 0 增加） |
| 4 | 「整树 11.00×」字段口径对齐（E8） | 文档已降级为 ≥4×，待原始窗口核对 |
| 5 | T03–T07（defaults 键集全量对照等） | 独立批次，未实施 |

---

## 10. 复核记录（2026-11-21）：默认轨翻回 stream 与全量 CDP 复测

> 任务：决策文档 §4 判定「stream 默认、deco 可选不推荐」，但代码默认仍是 deco
> （`default-setting.js` 曾为 `true`、`isDecorationTrack` 曾用 `!== false`）。本次把
> 默认轨与文档对齐，并跑全量 CDP 高亮复测验证翻轨无回归。

### 10.1 代码对齐（stream 默认）

| 文件 | 改动 |
|---|---|
| `src/client/common/default-setting.js` | `terminalDecorationHighlight: false`（默认 stream） |
| `src/client/components/terminal/highlight-track-controller.js` | `isDecorationTrack = (c) => c?.terminalDecorationHighlight === true`（只有显式 true 才 deco；旧 config 无键 → stream） |
| `src/client/components/setting-panel/setting-terminal.jsx` | 下拉 value 判据 `!== false` → `=== true` |
| `src/client/components/terminal/terminal.jsx` | 运行中切轨 diff 判据同步 `=== true` |
| `src/client/components/terminal/mixins/term-socket.js` | 注释改「默认走流式」 |
| `doc/highlight-decoration-migration-plan.md` | 第 3 步勾选与双轨说明改为「维持 stream 默认」 |

语义：默认/旧 config = stream；显式 `true` = deco 可选轨。deco 的正面能力（字节零污染、非活动 tab 零扫描、entries 有界）不变，只是不再默认。

### 10.2 契约

`src/test/unit-ci/highlight-track-switch.spec.js` 新增「无键/默认 config 走 stream，显式 true 才走 deco」，把默认轨钉成回归断言（12/12）。

### 10.3 CDP 全量复测（隔离实例 + xvfb + 动态端口 + span/像素双判据）

**DOM stream（默认轨）**：18 pass / 0 fail / 5 skip
- 覆盖：S1 满缓冲触顶+堆稳定、S2 双轨互切字节零污染、S3 多 tab 轮转+真实 span 颜色（像素交叉验证 ERROR/IP/WARN 三色）、S4 满缓冲追加尾部着色、全程无未捕获异常。
- 5 skip 均预期：off 基线无高亮通道、deco 专有「非活动静默」在 stream 无计数器、sqlite 场景（S5/S6）本机 node v20 无 `node:sqlite`。

**DOM deco（可选轨，显式 true）**：8 pass / **1 fail**
- 功能全通过（span 颜色、非活动 tab 零扫描、满缓冲尾部着色）。
- **C4-3 满缓冲 TaskDuration 886.1ms vs 240.5ms = 3.68× > 2× 门槛** —— 复现了本文 §3.2 记载的 deco 满缓冲退化（此前 7.49×），**非本次翻轨引入**，反证「stream 应默认」。

### 10.4 顺手修的测试基建

`self-test/highlight-track-stress-cdp-probe.js` 的 `node:sqlite` 原为顶层无条件 `require`，本机默认 node v20 无该内置模块 → **整组探针启动即崩（RC_ALL=1）**。已改为守卫导入 + S5/S6 无 sqlite 时跳过：非 sqlite 的 S1–S4 现可在默认 node 跑通，S5/S6 需 node≥22（文档已注明）。

### 10.5 结论

默认轨翻回 stream 后：**stream 全功能 CDP 0 fail**；deco 可选轨功能可用、其满缓冲退化被测试门槛如实验出，与决策文档一致。本次收口 = 让「默认 = 文档判定」成立，并用契约 + CDP 双保险锁住。
