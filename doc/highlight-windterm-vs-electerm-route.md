# WindTerm 为什么「走 deco」还能又快又省 —— 机制对照与本项目路线

> 文档状态：现行 ｜ 现行结论见 doc/highlight.md ｜ 更新 2026-11-23
> 2026-11-20。本文所有 xterm 侧结论均来自本仓库实际 fork
> （`node_modules/@xterm/xterm` = `@electerm/xterm@6.1.0-beta.292-electerm.4`）源码与
> `doc/highlight-track-stress-report.md` 的实机数据；WindTerm 侧来自其公开架构文档与
> 官方基准（未开源部分按架构推断，逐条标注，不宣称源码级）。

---

## 0. 结论先行

**WindTerm 不是「走 deco」，它走的是「模型层单元格属性」。** 三者是三个不同的层，
成本结构差一个数量级：

| 层 | 代表 | 每个命中产生的持久对象 | 每帧成本 | 每次 trim 成本 |
|---|---|---|---|---|
| L1 字节层改写（SGR 注入） | 本项目 stream 轨 | 0（改的是字节流） | 解析器多跑一遍属性状态机 | 0（无跨行索引） |
| L2 渲染层叠加对象 | 本项目 deco 轨 / xterm `IDecoration` | marker + decoration 对象 + 1 个 DOM 元素（DOM）或 1 个绘制单元（WebGL） | **O(存活命中数)** 的样式写/查桶 | **O(索引行数)** 的 Map 重建 + O(命中数) 遍历 |
| L3 模型层单元格属性 | WindTerm | **0**（改 cell 的 fg 颜色位） | **0**：沿用同一趟重绘 | **0**：环形缓冲指针运算 |

「WindTerm 用 deco 还很快」这个命题不成立的地方就在这里：它没有 L2 的对象图，
所以既没有「每帧遍历全部装饰」，也没有「trim 重建索引」。命中数增长只让它多写几个
属性字，而属性字本来就存在 cell 里。

本项目实测把三层分得很干净（`doc/highlight-track-stress-report.md` §3，单位 Task ms）：

| 场景 | off 基线（无高亮） | stream（L1） | deco（L2） |
|---|---:|---:|---:|
| S1 持续 200 行/s × 60s（DOM，scrollback 10000） | 23 000 | 39 500（+16 490） | 59 710（**+36 710**） |
| S4 满 10000 行缓冲追加 2000 行（DOM） | 72.6 | 104.0 | **1 007.7** |
| S1 同场景（WebGL） | 3 890 | 4 400（+510） | 9 330（**+5 440**） |

L1 的成本随**字节数**线性增长；L2 的成本随**存活命中数 × 帧数 + trim 次数**增长；
L3 的成本只随**扫描行数**增长——这正是 WindTerm 在 10M 行量级仍然平的原因。

---

## 1. WindTerm 那边到底发生了什么

可核实的部分（README / 架构文档 / 官方基准）：

| 事实 | 出处 | 对本议题的意义 |
|---|---|---|
| C/C++ + Qt 原生，安装包 ~30MB，无浏览器运行时 | README、架构文档 | 没有 DOM，没有 CSS 重算，没有 JS 主线程与 React 抢时间 |
| 自绘文本 + 虚拟终端缓冲区 + `CircularBuffer` | `src/Utility/CircularBuffer.h`、架构文档 | 滚动/裁剪是环形缓冲指针运算，不需要重建任何「行索引」 |
| 动态内存压缩，降低 20%–90% 工作内存 | README「Performance Optimizations」 | 10M 行只占 133MB，约 13 字节/行 |
| 终端层内置 Enhanced Onigmo（正则引擎），用于搜索/高亮/折叠匹配 | `src/README.md`（Terminal Layer） | 高亮是「正则扫描 + 给文本打属性」，不是「给命中建对象」 |
| 官方基准：`seq 1 10000000` → 10.674s / 133.3MB；5M → 5.52s / 68.2MB | 官方 README 基准表 | 整条管线每行成本 ~1µs 量级，扫描/着色被摊平 |

> 未开源部分（Terminal/Text Rendering 的实现细节）按架构推断：高亮结果落在
> **per-cell 属性**（fg 颜色/标志位）上，随正常字形绘制一起输出。这条推断有两个旁证：
> 一是它的基准里「开高亮」与「不开」没有数量级差异；二是它把正则引擎放在终端层，
> 而终端层唯一的输出面就是 cell 缓冲。若它真按 xterm 的 decoration 模型实现，
> 10M 行场景不可能只有 133MB。

一句话：**WindTerm 的「deco」是视觉效果上的叠加，数据结构上不是叠加。**

---

## 2. xterm.js 的 decoration 为什么注定贵（本项目 fork 实测源码）

### 2.1 注册：每个命中最少 3 个持久对象

`DecorationService.registerDecoration()`（`src/common/services/DecorationService.ts:54`）：

1. `new Decoration(options)` → 一个 `DisposableStore` 子类，持有 marker / options / 颜色缓存；
2. `this._decorations.insert(decoration)` → `SortedList` 按 `marker.line` 有序插入；
3. `this._lineCache.add(decoration)` → 每个跨行 bucket 里 `push` 一个引用；
4. `_onDecorationRegistered.fire()` → 触发渲染器 `_queueRefresh()`（整帧刷新）。

DOM renderer 还会再建一个 `div.xterm-decoration`（`BufferDecorationRenderer._createElement`），
一次写 5 个内联样式。**300 个命中 = 300 个 DOM 元素 + 300 条 SortedList 节点。**

### 2.2 每帧：遍历「全部」装饰，而不是「可见」装饰

```ts
// node_modules/@xterm/xterm/src/browser/decorations/BufferDecorationRenderer.ts:58
private _doRefreshDecorations(): void {
  for (const decoration of this._decorationService.decorations) {  // 全部，不是视口
    this._renderDecoration(decoration);                             // → _refreshStyle
  }
}
```

`_refreshStyle` 对**视口外的**装饰也要走 `element.style.display = 'none'` 并 fire `onRender`；
视口内的要写 `display / width / height / top / lineHeight` 五个样式。
它挂在 `onRenderedViewportChange` 上——**每渲染一帧就跑一遍**。

这解释了 S1 的掉帧曲线：deco 891 次 >32ms 掉帧、帧 p95 33.4ms，而 off 基线只有 3 次 / 16.8ms。

### 2.3 WebGL 路径更差：逐单元格查桶

`addon-webgl` 的 `CellColorResolver` 在解析每个单元格颜色时调
`decorationService.forEachDecorationAtCell(x, line, layer, cb)`
（`src/common/services/DecorationService.ts:100`），即
**每帧 41 行 × 157 列 ≈ 6 400 次 Map 查找 + bucket 扫描**。

这就是为什么 WebGL 下 deco 的高亮增量是 +5.44s，而 stream 只有 +0.51s（10.5× vs 1.2×）：
DOM 是「O(装饰数) 次样式写」，WebGL 是「O(单元格数) 次查桶」——两条路都不便宜，
只是贵的维度不同。

### 2.4 每次 trim：整表重建

`DecorationLineCache._handleBufferLinesTrim()`（`DecorationService.ts:216`）在**每次**
缓冲区裁剪时：新建 `Map` → 逐行 `bucket.slice()` 拷贝 → `clear()` 旧表 → 回填 →
再遍历**所有**装饰改 `_indexedStartLine`。工程师按等价算法做的微基准：
144 行 / 240 装饰 × 2000 次 trim ≈ **69ms**，marker 的 onTrim 监听再 ≈ **14ms**。

满缓冲时（scrollback 打满）**每写一行就 trim 一次**，于是这段成本被 2000 行输出放大到
近百毫秒——这就是 S4 里 deco 从 217.6ms 涨到 1007.7ms、而 off/stream 完全不涨的直接原因
（`_flush` 自身只占 8.2%，扫描行数恒为 49）。

### 2.5 内存：命中被固化成对象

| 组 | 5 tab × 10000 行常驻 | DOM 节点 |
|---|---:|---:|
| off（无高亮） | — | 1 323 |
| stream | 132 MB | 2 283 |
| deco | **173 MB** | **5 803** |

deco 的额外内存不是「文本」，是「命中的对象图」：entry（含 marker、signature、decos 数组）
+ 每个命中若干 DOM 元素 + lineCache 的 bucket 引用。它虽然有 300 条上限，
但**上限是 300 个对象，不是 0 个对象**——WindTerm 是 0。

---

## 3. 为什么不能直接把 WindTerm 的做法搬过来

1. **xterm 公共 API 没有「给区间打属性」这个入口。** 对外只有 `registerDecoration`
   （叠加对象）和 `term.write`（改字节流）。deco 的设计初衷是「少量、长生命周期」的区间
   （shell integration 标记、命令装饰），不是「每屏几十上百个关键字命中」。
2. **JS 主线程是共享资源。** WindTerm 有独立的 I/O/解析线程和原生绘制线程；
   Electron 里解析、布局、React、DB 网格全在一条主线程上，deco 的每帧样式写会直接抢帧。
3. **但有一条可走的路**：我们这个 fork 本来就已经在 `DecorationService` 上动过刀
   （`_applyBufferLinesInsert/Delete` 的增量索引就是 fork 加的），
   往「模型层属性」再走一步是顺理成章的。

---

## 4. 本项目路线（四条，按性价比排序）

### R2（建议先做）· fork 渲染器定向刷新 + trim 去重建

- `_doRefreshDecorations()` 改为只遍历视口内的行：`for (line = ydisp; line < ydisp + rows; line++)`
  取 `getDecorationsOnLine(line)`；装饰值未变则不写 style。
- `_handleBufferLinesTrim()` 改为维护一个 `_lineOffset`：trim 只加偏移，
  查桶时 `line + offset`，彻底删掉每次 trim 的整表重建与全量遍历。
- 预期：每帧从 O(全部装饰) 降到 O(可见装饰)，trim 从 O(行数+装饰数) 降到 O(1)。
  按现有数据推算，S1 deco 的 +36.7s 里至少一半来自这两处（掉帧 891→接近基线）。
- 风险：中。语义不变（装饰位置/颜色输出一致），回归面集中在滚动与 reflow。
- 判据：S1 deco 高亮增量 ≤ +20s；S4 满缓冲 ≤ 2×；5 tab 节点数不变（DOM 元素仍在，
  这条只降 CPU，不降内存）。

### R1（可与 R2 并行，短期缓解）· 收敛 deco 活跃数

- 把 `_evict` 的两代宽限收成一代（`staleBefore = generation - 1`），
  并把 entries 上限压到「视口 + padding」量级（~60）。
- 预期：trim 重建与每帧遍历都 ∝ N，N 从 125–327 降到 ~50–80，约 2–4×。
- 风险：上滚回看时命中会重新 registerDecoration（有短暂重建），
  与「上滚不掉色」的既有断言可能冲突，需要 QA 用 X08b 那条用例回归。
- 适用：不想动 fork 渲染器时的最小改动。

### R3（治本，WindTerm 等价物）· fork 新增「单元格属性高亮」API

- 在 fork 里加 `term.registerCellHighlighter({ pattern, color })`：
  行提交/解析完成时扫描命中，直接写 `cell.fg = Attributes.CM_RGB | rgb`；
  原值存进每行的 `Uint32Array` 快照以便撤销、换主题、reset。
- 关键可行性：xterm 的 fg 就是一个 32 位字段（`Constants.ts` 的 `CM_RGB | RGB_MASK`），
  写入是 O(1)/cell；渲染器读的就是这个字段，**零额外绘制逻辑**。
- 预期：S1 高亮增量从 +36.7s 降到 ≈ 扫描成本（现在 `_flush` 只占 1.0s/60s，
  即便放大到逐 cell 写属性，量级也在 +1–3s）；S4 满缓冲回到 ~1×；
  5 tab 节点数回落到 off 基线水平（**内存与 CPU 同时解决**，这才是 WindTerm 的水平）。
- 风险：高。动的是 buffer 语义：reflow 重建 cell、alt-screen 切换、reset、
  `clear()` 都要还原快照；选择/复制不受影响（属性不入文本），这点比 stream 好。
- 前置：需要先给 fork 建可复现的 patch 流程（当前 `@electerm/xterm` 已是自维护 fork）。

### R4 · 只留 stream

- 删掉 deco，零风险，但丢掉「字节纯净」这个唯一优势。仅在 R2/R3 都失败时考虑。

### R5（stream 侧·按档并 run）· 已评估否决

> 补充自 2026-11-21 复核：stream 内部还有没有未穷尽的"降 span 数"路线。
> `mergeRuns`（同色+零间隔）已被证伪；R5 是其激进变体——**同行按档合并**，
> 命中之间的间隔文字也一并包进同一 fg 区间，把每行 N 个染色 span 压到 1~2 个。

- 收益：stream 98% 成本 = DOM 渲染"每行染色 span 数"（+530–630µs/span·行，成本跟 span
  数走、不跟 SGR 数走，见 stream-opt 报告 §0）。若每行命中从 k 压到 1，span 成本降 ~(k-1)/k，
  量级"显著"（单色/稀疏行可省 2/3–7/8）但非数量级；多色并排行只能并到色档数，收益打折。
- 高亮效果：**退步**。语料实证（highlight-equivalence.spec.js 冻结行）——
  `tcp ESTAB 0 0 10.1.2.3:443 93.184.216.34:80 elapsed 1.2s`、`df -h … 233G 98G 45%`
  这类数字族高密度行，R5 会把 IP/端口/耗时、45%/233G/98G 全部并成一个色，失去区分度；
  而高亮最有用的恰是这种高密度行。
- 风险：**高**。① 吞间隔 = 改高亮语义（间隔正是"两个不同数字"的语义线索）；② 与覆盖率闸
  `applyCoverageGate`（行太花就少染）意图相冲，高密度行正是闸要抑制、R5 却要合并的对象；
  ③ **破坏 A7 保真修复**：整行包进一个 fg 区间会覆盖应用自设的 fg/bold/underline/bg，
  回到 A7 修掉的"漂白"类问题，只是范围从单命中变整行。
- 落地难度：代码易（改 `_emitHits` 一处 `sameOpen` 判据，几十行）；契约难——
  highlight-addon / equivalence / stream-a7-fidelity（23 条逐 cell 比 fg）几乎全红，
  覆盖率闸与 family 取色也可能受行覆盖率变化影响，需新增"并后 span 数与效果不劣化"判据。
- 结论：**用高亮效果换 span 成本，性价比差**。唯一成立场景是"接受整行一色"的产品取舍，
  与高亮本意相悖。stream 侧"不付效果代价"的路已被 5 个候选优化 + mergeRuns 证伪；
  R5 付代价后仍只"显著省"、离数量级远。要数量级只能离开"DOM 渲染染色 span"（即 R3）。

**推荐路径**：先 R2（改动可控、判据明确），用 S1/S4 复测；若 deco 要做默认轨，再上 R3。
R1 作为「不动 fork」的备选，和 R2 二选一。R5（stream 按档并）已评估否决，不做。

---

## 5. 复测判据（达标才算修好，不达标就按数据回退）

| 阶段 | 判据 | 现状 |
|---|---|---|
| R2 后 | S1 deco 高亮增量 ≤ +20s（现 +36.7s）；S4 满缓冲 ≤ 2×（现 4.63×） | 未做 |
| R1 后 | 同上；另加「上滚回看三色齐全」回归 | 未做 |
| R3 后 | S1 deco 高亮增量 ≤ +3s；S4 满缓冲 ≈1×；5 tab DOM 节点 ≈ off 基线 | 未做 |

三条都用 `self-test/run-highlight-track-stress.sh` 的 S1/S4 场景跑，
`off / stream / deco` 三档同轮，禁止跨口径相减（见压力报告 §1 的口径纪律）。

---

## 6. 诚实边界

- WindTerm 的「133MB / 10M 行」是原生 + 内存压缩 + 无 DOM 的结果，Electron 追不上绝对值；
  可追的是**每命中成本**的量级：从「对象 + DOM + 每帧样式」降到「属性字」。
- SwiftShader 下 WebGL 的绝对帧值不可与真实 GPU 比较，只做同 renderer 内比值。
- WindTerm 高亮的源码级实现未公开，本文对其内部结构的描述是**架构推断**，
  用于解释「为什么它的成本结构里没有 L2」，不作为可复制的实现细节。
