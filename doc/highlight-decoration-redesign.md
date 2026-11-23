# 终端关键字高亮·decoration 路线重设计分析（卡 / 染色差根因与方案）

> 文档状态：历史过程 ｜ 现行结论见 doc/highlight.md ｜ 更新 2026-11-23
> 2026-11-20 架构复核。任务来源：PoC 默认开启后实机反馈「输出卡、染色效果差」。
> 本文所有「现状」结论均先回源码 `file:line` 核验；与主理人转来的硬证据不一致处**直接纠正**。
> 纪律：本文只做分析设计，不改产品源码、不写测试代码（实现归工程师，断言归 QA）。

---

## 0. 一句话结论

**保留 decoration 路线，但推翻现有实现。** 主理人给的「染色差根因 = `el.style.color` 涂空 div」只说对了一半：那行代码确实无效且应删除，但它**不是**文字不着色的原因——`registerDecoration({foregroundColor})` 才是真正的文字染色通道，DOM 与 WebGL 两套 renderer 都消费它，实机两张截图的文字确实都变了色。

真正的「染色差」是两个此前没查到的结构性 bug：

1. **scrollback 环缓冲写满后 `_scanIncremental` 永久空转**——新行再也不注册装饰；
2. **marker 偏移漏了 `baseY`**——用户上滚看历史时装饰整体错位 100~10000 行。

「卡」则是 `onWriteParsed` 无合并 + 每命中 1 decoration/1 订阅 + 全 scrollback 重扫 + 每命中 `deepCopy` 整个 config + 重复注册泄漏的叠加。

重设计方案：**rAF 合并 + 视口/尾部窗口扫描 + marker 键控复用（签名去重）+ 全局配额淘汰 + 主题色缓存 + 删掉 `onRender` 订阅 + 修 `baseY`**。染色仍走 `foregroundColor` 选项（不变色通道），不引入背景色/outline。流式轨道原样保留为回退。

---

## 1. 硬证据逐条核验（先核验，再下结论）

| # | 转来的主张 | 核验结论 | 源码依据（已逐一打开） |
|---|---|---|---|
| E1 | 默认开关已开、迁移文档过期 | ✅ **成立** | `src/client/common/default-setting.js:49` = `terminalDecorationHighlight: true`；`src/client/components/terminal/mixins/term-socket.js:287` 用 `!== false` 选择 addon（旧 config 无键也走 decoration）；`src/client/components/setting-panel/setting-terminal.jsx:639` UI 同理。`doc/highlight-decoration-migration-plan.md:38,60` 仍写「默认关闭」→ 已过期 |
| E2 | `activate` 订阅 `onWriteParsed` 无节流 / 无 rAF 合并 | ✅ **成立** | `decoration-highlight-addon.js:64`：`terminal.onWriteParsed(() => this._scanIncremental())`，回调内直接同步扫描（`:67-77`） |
| E3 | fork 的 `BufferDecorationRenderer._createElement` 只画几何、交出空 div；`el.style.color` 对终端文字无效 | ✅ **成立** | `node_modules/@xterm/xterm/src/browser/decorations/BufferDecorationRenderer.ts:72-89`：只设 width/height/top/lineHeight/left，无 `textContent`；`:118` fire 的正是这个空 element。给它设 `color` 只影响空层继承色，不可能改变下层文字 |
| E4 | **由此推出「染色几乎看不见 / 效果差」的根因是 E3** | ❌ **不成立，必须纠正** | `foregroundColor` 选项才是真正通道：`common/services/DecorationService.ts:358-368` 解析为 `foregroundColorRGB`；`browser/renderer/dom/DomRendererRowFactory.ts:370-385` 应用到每个 cell，`:452-460` 写进真实文字 `<span style="color:…">`；`@xterm/addon-webgl/src/CellColorResolver.ts:76-77,183-184` 同样应用到字形。当前 addon `decoration-highlight-addon.js:126-132` **已经传了** `foregroundColor`。实机 `01-decoration-track.png` 与 `02-streaming-track.png` 中 ERROR/WARN/IP 均明显变色且两轨一致。`el.style.color` 是**冗余无效代码**，不是染色失效根因 |
| E5 | addon-search 走 `_applyStyles` + `backgroundColor`，是「正确可见通道」样板 | ⚠️ **部分成立** | `node_modules/@xterm/addon-search/src/DecorationManager.ts:97-103` 的 `_applyStyles` 给空 div 加 class 和 `outline`（**outline 在空 div 上确实可见**）；`:139` 传 `backgroundColor`，该值由 row renderer 消费（`DomRendererRowFactory.ts:374-378`、`CellColorResolver.ts:72-75,179-181`）。全仓 grep：`xterm-find-result-decoration` **没有任何 CSS 定义**（`node_modules/@xterm/xterm/css/xterm.css:194-201` 只有 `.xterm-decoration` 的定位规则）→ search 的可见性来自 `outline` + `backgroundColor`，不是某个隐藏 class |
| E6 | fork 裁掉了标准层 backgroundColor 应用 | ⚠️ **只对 div 层成立，row 层没裁** | `BufferDecorationRenderer.ts:91-120` 的 `_refreshStyle` 确实不写 `backgroundColor`/`foregroundColor`（只写几何 + fire）；但 `DecorationService.ts:346-368` 仍解析两个 RGB，`DomRendererRowFactory.ts:374-383` 与 WebGL `CellColorResolver.ts:70-77,178-184` 都应用。**结论：fork 没裁掉文字染色通道** |
| E7 | 探针 D4c 是「假绿」 | ⚠️ **判据对象错，但结论过头** | `self-test/keyword-decoration-cdp-probe.js:152-164,235-242` 读的是空 div 的 `cssText/computedColor`，确实**没有证明终端文字变色**（若 `foregroundColor` 没传，它照样绿）。但文字实际已变色（E4 + 截图）。应改判据为「真实文字 `<span>` 的 computed color」 |
| E8 | `_scanRange` 对同一 row 重复 registerDecoration | ✅ **成立（有条件）** | `decoration-highlight-addon.js:124-141` **没有任何 `if (_decoRows.has(row))` 检查**；注释 `:37-38` 声称「键控去重」与代码不符。`_decoRows` 只在 `update()`(`:54`) / `dispose()`(`:187`) 清。当 `buffer.length` 回退（`clear`、alt-screen 切换）时 `_scanIncremental:74` 从 0 全量重扫 → 每个已存在的行再注册一遍 marker+deco+onRender，旧条目永不释放；trim 后 `_decoRows` 的行号键也成陈旧键 |
| E9 | `getThemeColor` 每次命中都调 | ✅ **成立，且比预估更贵** | `decoration-highlight-addon.js:125 → :154-163`；`getThemeConfig()` 定义于 `src/client/store/terminal-theme.js:47-51`，内部读 `store.config` → `src/client/store/store.js:103-111` 的 getter **每次 `deepCopy` 整个 config**（`json-deep-copy`）+ `getSidebarList`。`src/client/components/database/db-session.jsx:677-683` 已因同一代价用 `useMemo(themeId)` 缓存——decoration addon 没跟上 |
| E10 | 无可见区裁剪、scrollback 全扫 | ✅ **成立** | `decoration-highlight-addon.js:79-103` 从 `from` 扫到 `to`，全量重扫时覆盖全部 scrollback（默认可达数千行），每行都 `registerMarker`。单段命中上限 `keyword-limits.js:23,50` = **512**，`scanLogicalLine` 最多产 512 命中 → 单行最多 512 个 decoration + 512 个 onRender 订阅 |
| E11 | 「默认开关已开」与文档矛盾 | ✅ 同 E1 | 见 E1 |

### 1.1 新增根因（主理人清单里没有、本次查出来的）

| # | 新根因 | 影响 | 源码依据 |
|---|---|---|---|
| **N1** | **scrollback 写满后扫描永久停摆** | **「染色差」首要根因**。`buffer.active.length` 达到 scrollback 上限后恒定不动；`_scanIncremental:73-76` 算出 `from === total === _lastTotalRows`，`_scanRange:81` 的 `to <= from` 直接 return。此后**所有新行零高亮**，直到发生行数回退。3 行探针永远测不到 | `node_modules/@xterm/xterm/src/common/CircularList.ts:129-136`：满时 `push` 只移 `startIndex` 并 fire onTrim，`_length` 不变 |
| **N2** | **marker 偏移漏 `baseY`** | **「染色差」第二根因**。用户上滚查日志（`baseY > 0`）时装饰整体锚到 `baseY` 行之上，视觉上「高亮消失/错位」 | `decoration-highlight-addon.js:118-120`：`offset = row - cursorY`；xterm  semantics 是 `marker.line = ybase + y + offset`（`node_modules/@xterm/xterm/src/browser/CoreBrowserTerminal.ts:772-774`）；官方样板用 `-buffer.active.baseY - buffer.active.cursorY + result.row`（`addon-search/src/DecorationManager.ts:121`）。探针时 `baseY = 0` 所以侥幸通过 |
| **N3** | 每行超长文本无长度闸 | 超长日志行（未被 `write` 切分）直接进 `collectMatches`，正则在数万字符上跑；SSOT 的 `maxHighlightLength = 4096`（`keyword-limits.js:19`）在 decoration 路径**没有被调用** | `decoration-highlight-addon.js:109-113` 只传 `maxHits/coverageGate/coverageThreshold`；对比流式 `highlight-addon.js` 走 `resolveHighlightOptions` 的 `maxLength/maxChunkLength` |
| **N4** | 每个 onRender 回调每次视口变化写一次 style | 滚动/尺寸变化时 `_doRefreshDecorations` 遍历所有 decoration 并 fire（`BufferDecorationRenderer.ts:58-63,118`），N 个订阅 = N 次 style 写入/帧，全是无效写入 | `decoration-highlight-addon.js:145-149` |

---

## 2. 根因总表（按用户可感知症状归类）

### 2.1 「染色效果差」

| 排序 | 根因 | 类型 | 证据 | 处置 |
|---|---|---|---|---|
| 1 | scrollback 满后 `_scanIncremental` 空转（N1） | 逻辑错误 | CircularList.ts:129-136 + addon:73-81 | 改为「视口 + 写入尾部窗口」扫描，不再依赖行数差 |
| 2 | marker 漏 `baseY`（N2） | 逻辑错误 | CoreBrowserTerminal.ts:772-774 vs addon:118-120 | `offset = row - (buffer.baseY + buffer.cursorY)` |
| 3 | 重复注册导致旧装饰覆盖新装饰（E8） | 逻辑错误 | addon:124-141 无去重；typings:675/682「last registered wins」 | marker 键控 + 签名去重 + 变更时先 dispose |
| 4 | `el.style.color` 涂空 div（E3） | 无效代码 | BufferDecorationRenderer.ts:72-89,118 | 删除订阅，保留 `foregroundColor` 选项 |
| 5 | 超长行无闸（N3） | 边界缺失 | keyword-limits.js:19 vs addon:109-113 | 按 SSOT `maxLength` 跳过超长逻辑行 |

> 注：颜色本身没坏。`01-decoration-track.png` 中 ERROR 红、IP 绿、WARN 洋红与流式轨一致。

### 2.2 「输出卡」

| 排序 | 根因 | 量级估算 | 证据 | 处置 |
|---|---|---|---|---|
| 1 | `onWriteParsed` 每次写入都同步全量增量扫描 | 洪水 50 write/s × 每行 512 命中 → 2.5 万次注册/s | addon:64,67-77；keyword-limits.js:23 | rAF 合帧（16ms），一帧一次 |
| 2 | 每命中 1 decoration + 1 onRender 订阅 | decoration 数 = 命中数，无上限 | addon:124-149 | 删除 onRender；单行渲染上限 64；全局配额 1200 + LRU 淘汰 |
| 3 | 行数回退时全 scrollback 重扫且重复注册 | 数千行 × 512 命中 = 数十万对象 | addon:74,79-103,124-141 | 签名去重；只扫窗口；变更行才重建 |
| 4 | 每命中 `deepCopy` 整个 config | 每次 deepCopy 约数十~数百 μs × 命中数 | terminal-theme.js:47-51 + store.js:103-111 + db-session.jsx:677 | 主题 id 为键缓存调色板，主题切换才重算 |
| 5 | onRender 每帧写无效 style | N 次 style 写/帧 | BufferDecorationRenderer.ts:58-63,118 | 同 #2 删除 |
| 6 | 无 flush 时间预算 | 单次扫描不可中断 | addon:79-103 | 每帧命中预算 256，超出留到下一帧 |

---

## 3. 正确染色通道（附源码，供工程师直接抄）

| 通道 | 机制 | 本仓库是否可用 | 备注 |
|---|---|---|---|
| **`foregroundColor: '#RRGGBB'`**（选定） | `registerDecoration` → `Decoration.foregroundColorRGB`（`DecorationService.ts:358-368`）→ DOM `DomRendererRowFactory.ts:370-385,452-460` 写真实 `<span>`；WebGL `CellColorResolver.ts:76-77,183-184` 写字形颜色 | ✅ DOM / WebGL 双渲染器均可用 | typings `xterm.d.ts:680-685` 明确只收 `#RRGGBB`；主题色 `theme-defaults.js:86` 已是该格式 |
| `backgroundColor: '#RRGGBB'` | 同上，走 `backgroundColorRGB`（`DecorationService.ts:346-356`）→ `DomRendererRowFactory.ts:374-378,412-423` / WebGL `:72-75,179-181` | ⚠️ 可用但**不要在本迭代用** | app `src/client/components/terminal/terminal.styl:47-48` 对 `.xterm-decoration-top`（row factory 在 `:408-410` 给文字 span 加的类）设 `background-color: transparent !important`，会盖掉 top 层的 background。若将来启用需改 `layer:'bottom'` 并处理对比度 |
| `onRender(el => el.style.color = …)` | 空 div 的继承色 | ❌ 无可见效果 | `BufferDecorationRenderer.ts:72-89,118`。**删除** |
| `onRender(el => el.style.outline = …)` | 空 div 上的边框 | ✅ 可见（addon-search 同款，`DecorationManager.ts:97-103`） | 会给每个命中加回一个订阅，与「不卡」目标冲突；本迭代不采用 |
| `overviewRulerOptions` | 右侧缩略标尺 | ✅ 但需开 scrollbar width（`xterm.d.ts:694-701`） | 与「文字染色」无关，本迭代不采用 |

**结论：本仓库 fork 的 decoration 文字染色通道是可靠的，问题全在扫描/锚定/生命周期，不需要绕开 decoration。**

---

## 4. 方案对比

| 方案 | 做法 | 好看 | 不卡 | 可靠性 | 取舍结论 |
|---|---|---|---|---|---|
| **A. 保留 decoration，重构扫描层（选定）** | 修 N1/N2/N3；rAF 合帧；视口+尾部窗口；marker 签名去重；配额淘汰；主题缓存；删 onRender | 文字色与流式一致；新行/上滚都正确高亮 | 单帧有界（窗口 ≤ rows+24 行、命中预算 256、全局 1200） | 字节流只读，marker 随 trim 自动回收；流式轨保留可一键回退 | ✅ **选定**。根因都在扫描层，改完两个症状都解 |
| B. 回归流式，弃用 decoration | 把 `terminalDecorationHighlight` 默认改回 false | ✅ 已验证 | ❌ 改写字节流，OSC/DECSC/DCS 边角风险（见 `doc/分析-终端打印丢失-关键字高亮破坏DECSC-2026-11-20.md`） | 差：表现层污染数据流，复制/回放带 SGR | ❌ 只作回退，不作主路线 |
| C. 保留 decoration 但在 `onRender` 里插入带文字的 span | 给空 div 填文字节点并涂色 | 可控 | ❌ 每个命中多一个 DOM 节点 + 每帧重画，比现在更卡；且会与下层文字重叠 | 差：重复渲染同一文本，选区/复制语义变复杂 | ❌ 否决 |
| D. 只用 overview ruler / 背景块 | 不在文字上染色 | ❌ 不满足「关键字染色」 | ✅ | 中 | ❌ 只可作补充，不作替代 |
| E. 混合：decoration 主 + 流式只在洪水时接管 | 运行时检测输出速率切换轨道 | 中 | 中 | ❌ 两轨同时存在增加状态面，切换瞬间可能重入/重复染色 | ❌ 过度设计；先用 A 的有界预算，不够再谈 |

---

## 5. 选定方案：DecorationHighlightAddon v2

### 5.1 设计原则

1. **只读字节流**（WindTerm 三原则不变）：不包装 `term.write`，命中裁决继续复用 `keyword-scan.js` SSOT。
2. **一次写入 ≠ 一次扫描**：`onWriteParsed` / `onScroll` 只置脏标记，rAF 合帧扫描。
3. **锚定正确性优先**：marker 偏移以 `buffer.baseY + buffer.cursorY` 为基准。
4. **有界资源**：任何时刻的 decoration 数、单帧命中数、扫描行数都有硬上限。
5. **复用优于重建**：同一逻辑行内容未变则完全不调用 `registerDecoration`。
6. **颜色只走 `foregroundColor` 选项**：删除全部 `onRender` 订阅；主题色按 themeId 缓存。
7. **保留双轨开关**：`terminalDecorationHighlight: false` 仍走 `KeywordHighlighterAddon`。

### 5.2 数据结构与接口（Mermaid classDiagram）

```mermaid
classDiagram
    class DecorationHighlightAddon {
        -Terminal terminal
        -Array compiledPatterns
        -Object scan
        -HighlightOptions opts
        -PaletteCache palette
        -Map~IMarker, RowEntry~ entries
        -boolean pending
        -number rafId
        -number generation
        -string bufferType
        -IDisposable[] disposables
        +constructor(keywords, opts)
        +activate(terminal) void
        +update(keywords) void
        +dispose() void
        -_schedule() void
        -_flush() void
        -_computeWindow(buffer) ScanWindow
        -_readLogicalRow(buffer, row, end) LogicalRow
        -_decorateRow(buffer, row, text) void
        -_resolveForeground(hit) string
        -_evict(window) void
        -_clearDecorations() void
    }
    class RowEntry {
        +IMarker marker
        +string signature
        +IDecoration[] decos
        +number lastSeen
        +dispose() void
    }
    class PaletteCache {
        +string themeId
        +Object byName
        +resolve(colorName) string
    }
    class ScanWindow {
        +number start
        +number end
    }
    class LogicalRow {
        +string text
        +number endRow
    }
    class KeywordBufferScan {
        <<module>>
        +textToCells(text) Cells
        +scanLogicalLine(line, patterns, scan, opts) Hit[]
        +logicalRowSignature(text) string
    }
    class XtermDecorationService {
        <<external>>
        +registerDecoration(opts) IDecoration
        +getDecorationsAtCell(x, line, layer)
    }
    class DomRendererRowFactory {
        <<external>>
        +applyForegroundColorRGB(cell, deco)
    }
    class CellColorResolver {
        <<external addon-webgl>>
        +resolveForeground(deco)
    }

    DecorationHighlightAddon "1" o-- "*" RowEntry : entries (marker 键控)
    DecorationHighlightAddon "1" --> "1" PaletteCache : 主题 id 缓存
    DecorationHighlightAddon ..> ScanWindow : 每帧计算
    DecorationHighlightAddon ..> LogicalRow : 行合并
    DecorationHighlightAddon ..> KeywordBufferScan : SSOT 命中裁决
    RowEntry "1" o-- "*" IDecoration : 复用/淘汰
    DecorationHighlightAddon ..> XtermDecorationService : registerDecoration(foregroundColor)
    XtermDecorationService ..> DomRendererRowFactory : foregroundColorRGB
    XtermDecorationService ..> CellColorResolver : foregroundColorRGB
```

### 5.3 关键算法（伪代码，工程师照此实现）

#### 5.3.1 调度：rAF 合帧

```js
activate (terminal) {
  this.terminal = terminal
  this._disposables.push(terminal.onWriteParsed(() => this._schedule()))
  this._disposables.push(terminal.onScroll(() => this._schedule()))   // 上滚看历史也要扫
}

_schedule () {
  if (this.pending || this.disposed) return
  this.pending = true
  this.rafId = requestFrame(() => {          // 16ms 合帧；无 rAF 时 setTimeout(fn, 16)
    this.pending = false
    this._flush()
  })
}
```

#### 5.3.2 扫描窗口：视口 + 写入尾部（修 N1）

```js
_computeWindow (buffer) {
  const top    = Math.max(0, buffer.viewportY - VIEW_PAD)              // VIEW_PAD = 8
  const bottom = Math.min(buffer.length,
                          buffer.viewportY + this.terminal.rows + VIEW_PAD)
  const cursorLine = buffer.baseY + buffer.cursorY                    // 绝对行号
  const tailTop = Math.max(0, cursorLine - TAIL_K)                    // TAIL_K = 16
  return {
    start: Math.min(top, tailTop),
    end:   Math.min(buffer.length, Math.max(bottom, cursorLine + 1))
  }
}
```

> 不再用 `buffer.length` 差值判新行：scrollback 满时长度恒定（CircularList.ts:129-136），但视口/尾部窗口每帧覆盖新行。

#### 5.3.3 增量去重与复用（修 E8）

```js
_flush () {
  const buffer = this.terminal.buffer.active
  if (buffer.type !== this.bufferType) { this._clearDecorations(); this.bufferType = buffer.type }
  this.generation++
  this.palette = this._ensurePalette()                 // 主题 id 未变则零成本

  // 1) 构建「当前存活行 → entry」索引；marker 被 trim 自动 dispose → 顺手回收
  const live = new Map()
  for (const [marker, entry] of this.entries) {
    if (marker.isDisposed) { this._disposeEntry(entry); continue }
    live.set(marker.line, entry)
  }

  // 2) 只扫有界窗口
  const win = this._computeWindow(buffer)
  let budget = FLUSH_HIT_BUDGET                         // 256，超出留到下一帧
  for (let row = win.start; row < win.end;) {
    const { text, endRow } = this._readLogicalRow(buffer, row, win.end)
    const existing = live.get(row)
    if (existing && existing.signature === text) {
      existing.lastSeen = this.generation              // 完全复用，零 registerDecoration  ← 关键
      row = endRow; continue
    }
    if (text && text.length <= this.opts.maxLength && this.compiledPatterns.length) {
      const marker = existing ? existing.marker : this._makeMarker(buffer, row)
      if (marker) {
        if (existing) { this._disposeDecos(existing); live.delete(row) }
        this._decorateRow(row, text, marker, () => budget > 0)
        // _decorateRow 内每注册一个 budget--；budget 耗尽时本帧只保留已有装饰，
        // 并在末尾再 _schedule() 一次继续
      }
    }
    row = endRow
  }
  this._evict(win)
}

_makeMarker (buffer, row) {
  // 修 N2：xterm registerMarker 偏移基准 = ybase + y（CoreBrowserTerminal.ts:773）
  return this.terminal.registerMarker(row - (buffer.baseY + buffer.cursorY))
}
```

#### 5.3.4 命中注册：只走 `foregroundColor`，零 onRender（修 E3/N4）

```js
_decorateRow (row, text, marker, canSpend) {
  const hits = scanLogicalLine(text, this.compiledPatterns, this.scan, {
    maxHits: this.opts.maxHits,                    // SSOT 裁决口径不变（512）
    coverageGate: this.opts.coverageGate,
    coverageThreshold: this.opts.coverageThreshold
  })
  const decos = []
  let registered = 0
  for (const hit of hits) {
    if (registered >= PER_ROW_DECO_CAP || !canSpend()) break   // 64 / 行，纯渲染预算，不改 SSOT 裁决
    const fg = this._resolveForeground(hit)
    const deco = this.terminal.registerDecoration({
      marker,
      x: hit.col,
      width: hit.width,
      foregroundColor: fg,       // ★ 唯一可见染色通道；typings 要求 #RRGGBB
      layer: 'top'
      // 不传 backgroundColor；不调用 deco.onRender —— 空 div 上设色无效且每帧写 style
    })
    if (deco) { decos.push(deco); registered++ }
  }
  this.entries.set(marker, {
    marker,
    signature: text,             // 纯文本签名（无需哈希；窗口 ≤ 60 行，比较成本低）
    decos,
    lastSeen: this.generation
  })
}
```

#### 5.3.5 主题色缓存（修 E9）

```js
_ensurePalette () {
  const themeId = this._themeId()      // window.store._config.theme，直接字段读取，不触发 deepCopy
  if (this.palette && this.palette.themeId === themeId) return this.palette
  const cfg = this.getThemeColor()     // 唯一一次 getThemeConfig()，deepCopy 一次
  return { themeId, byName: cfg || {} }
}
_resolveForeground (hit) {
  if (!hit.color) return undefined
  if (hit.color.startsWith('#')) return hit.color.toUpperCase()   // 规范成 #RRGGBB
  return this.palette.byName[hit.color]                            // 缓存命中，零 deepCopy
}
```

> 与 `db-session.jsx:677-683` 的既有修复同思路；themeId 变化（用户换主题）时自动失效。

#### 5.3.6 配额与淘汰

- `PER_ROW_DECO_CAP = 64`：单行最多注册 64 个装饰（SSOT 仍可返回 512 命中，只是不全部渲染）。
- `FLUSH_HIT_BUDGET = 256`：单帧最多注册 256 个；超出时本帧结束前再 `_schedule()` 一次。
- `MAX_ENTRIES = 300`：`_evict` 先淘汰 `lastSeen < generation - 2` 且行号在窗口外的 entry，再按 `lastSeen` 升序淘汰到 300。
- `marker.isDisposed` 的 entry 立即回收（trim 自动触发）。
- `update(keywords)`：规则变化时全清重建（现有语义不变），重置 `generation/palette` 不必（主题没变），重置 `bufferType` 不必。

### 5.4 调用流程（Mermaid sequenceDiagram）

```mermaid
sequenceDiagram
    participant PTY as 数据源 / term.write
    participant XT as xterm Terminal
    participant AD as DecorationHighlightAddon v2
    participant BS as keyword-buffer-scan + keyword-scan SSOT
    participant DS as DecorationService
    participant RD as DOM / WebGL Renderer
    participant ST as window.store

    PTY->>XT: write(bytes)（不经过 addon）
    XT->>AD: onWriteParsed()
    AD->>AD: _schedule() 置 pending，requestAnimationFrame 合帧
    Note over AD: 同一帧内 N 次 write 只触发一次 _flush

    XT->>AD: onScroll()（用户上滚）
    AD->>AD: _schedule()（同样合帧）

    AD->>AD: _flush(): buffer.type 变更则全清
    AD->>ST: 读 _config.theme（themeId）
    alt themeId 变化
        AD->>ST: getThemeConfig() 一次 deepCopy
        ST-->>AD: themeConfig（按色名缓存）
    else themeId 未变
        Note over AD: 命中缓存，零 store 调用
    end

    AD->>AD: _computeWindow() = 视口±8 ∪ 尾部16行（修 scrollback 满停摆）
    loop 窗口内每条逻辑行
        AD->>XT: getLine(row) + 合并 isWrapped，得纯文本
        AD->>AD: 查 marker 键控表 + signature 比对
        alt 签名相同
            Note over AD: 复用已有 decoration，不注册（去重）
        else 新行 / 内容变化
            AD->>XT: registerMarker(row - (baseY + cursorY))（修 baseY）
            AD->>BS: scanLogicalLine(text, SSOT patterns)
            BS-->>AD: hits[{col,width,color,…}]
            loop 命中（≤64/行，帧预算 ≤256）
                AD->>AD: _resolveForeground(hit) 走 palette 缓存
                AD->>DS: registerDecoration({marker,x,width,foregroundColor:'#RRGGBB',layer:'top'})
                DS->>RD: onDecorationRegistered →  refreshed
                RD->>RD: foregroundColorRGB 应用到文字 span / 字形（真实可见）
            end
        end
    end
    AD->>AD: _evict()：disposed marker + 窗口外 + LRU 到 300 条

    Note over PTY,RD: 规则热更新
    ST->>AD: update(keywords)（terminal.jsx:327）
    AD->>AD: 全清 decorations → 重编译 patterns → 下一帧全量重建

    Note over PTY,RD: 回退
    ST->>AD: config.terminalDecorationHighlight = false
    AD->>AD: dispose()（退订 onWriteParsed/onScroll + 清全部 decoration）
    XT->>XT: 换回 KeywordHighlighterAddon（流式，保留原样）
```

---

## 6. 文件清单（相对路径 + 改动要点）

| 文件（相对仓库根） | 改动要点 |
|---|---|
| `src/client/components/terminal/decoration-highlight-addon.js` | **主改动（重写）**。删 `onRender` 订阅；`onWriteParsed` 改 rAF 合帧；新增 `onScroll` 订阅；`_computeWindow`（视口+尾部）；marker 键控 `entries: Map<IMarker, RowEntry>` + signature 去重 + 变更先 dispose；`_makeMarker` 修 `baseY`；`_resolveForeground` 走 palette 缓存；`PER_ROW_DECO_CAP / FLUSH_HIT_BUDGET / MAX_ENTRIES`；超长行按 `opts.maxLength` 跳过 |
| `src/client/common/keyword-buffer-scan.js` | 新增纯函数 `logicalRowSignature(text)`（当前直接用 text，先留扩展点）与 `readLogicalRow(buffer, row, end)` 的**纯逻辑版**（接收行文本数组，不依赖 xterm），把行合并从 addon 下沉，便于单测；**不改** `textToCells` / `scanLogicalLine` 的裁决口径 |
| `src/client/common/keyword-limits.js` | 在 `HIGHLIGHT_LIMITS` 增加 decoration 专用渲染预算常量：`decoViewPadding: 8`、`decoTailRows: 16`、`decoPerRowCap: 64`、`decoFlushBudget: 256`、`decoMaxEntries: 300`；`resolveHighlightOptions` 原样返回（**SSOT 裁决口径不变**） |
| `src/client/common/keyword-compile.js` | 新增 `normalizeHexColor(color)` 纯函数：真彩色 `#rrggbb` 统一大写，命名色保持原样由 palette 解析；不改 `compileKeywords` 输出 |
| `src/client/components/terminal/mixins/term-socket.js` | 保持双轨选择逻辑（`:287-293` 不动）；仅把 `resolveHighlightOptions` 的结果与主题获取函数显式传入 addon 构造参数（现在是 addon 内默认取），便于注入测试替身 |
| `src/client/components/terminal/terminal.jsx` | **只核验不改**：确认 `:326-327` 的 `highlightAddon.update(curKw)` 仍兼容 v2 的 `update()` 语义（全清重建） |
| `src/client/common/default-setting.js` | **只核验不改**：`:49` 保持 `true`；补一行注释说明「默认 decoration，流式可回退」与本文关联 |
| `doc/highlight-decoration-migration-plan.md` | 更新过期状态：`:38`「默认关闭」改为「曾默认关闭，现已默认开启」；`:60-61` 勾选默认切换，新增「PoC 实机反馈 → 本重设计文档」链接 |
| `src/test/unit-ci/highlight-buffer-scan.spec.js`（新增） | 纯函数断言：`textToCells` 宽字符、逻辑行合并、签名比较；超长行边界 |
| `src/test/unit-ci/highlight-decoration-equivalence.spec.js` | 扩展 mock term：① `baseY > 0` 时 marker offset 正确；② scrollback 长度恒定但行内容更新时仍能注册；③ 同签名重复 flush 不新增 `registerDecoration` 调用 |
| `src/test/unit-ci/highlight-decoration-scheduler.spec.js`（新增） | 注入 fake rAF + 假 store：N 次 `onWriteParsed` 一帧只扫一次；themeId 不变时 `getThemeConfig()` 只调一次；帧预算/全局配额生效；`dispose` 清干净 |
| `self-test/keyword-decoration-cdp-probe.js` | 修 D4c 判据：读**真实文字 `<span>`** 的 computed color（不是空 div）；新增洪水写入（2000 行/轮）耗时与 decoration 计数、scrollback 满后新行高亮、`baseY>0` 上滚锚定三个判据 |
| `self-test/run-keyword-decoration-cdp.sh` | 加载新批次目录，跑扩展后的探针，保留隔离 HOME + xvfb + 动态端口 |

---

## 7. 有序任务列表（依赖顺序，≤5 个任务）

| ID | 任务名 | 源文件（≥3） | 依赖 | 优先级 |
|---|---|---|---|---|
| **T01** | 基础设施与渲染预算常量 | `src/client/common/keyword-limits.js`；`src/client/common/default-setting.js`；`doc/highlight-decoration-migration-plan.md` | — | P0 |
| **T02** | 纯逻辑下沉与颜色规范化 | `src/client/common/keyword-buffer-scan.js`；`src/client/common/keyword-compile.js`；`src/test/unit-ci/highlight-buffer-scan.spec.js`（新增） | T01 | P0 |
| **T03** | addon 核心重构（合帧/窗口/锚定/去重/缓存/配额） | `src/client/components/terminal/decoration-highlight-addon.js`；`src/client/components/terminal/mixins/term-socket.js`；`src/client/components/terminal/terminal.jsx`（核验） | T01, T02 | P0 |
| **T04** | 契约与调度单测 | `src/test/unit-ci/highlight-decoration-equivalence.spec.js`；`src/test/unit-ci/highlight-decoration-scheduler.spec.js`（新增）；`src/test/unit-ci/highlight-decoration-equivalence.spec.js` 的 mock 复用件 | T02, T03 | P0 |
| **T05** | 实机探针与验收回填 | `self-test/keyword-decoration-cdp-probe.js`；`self-test/run-keyword-decoration-cdp.sh`；`doc/highlight-decoration-redesign.md`（验收结果回填） | T03, T04 | P1 |

> T04 与 T05 可在 T03 完成后并行推进（T05 只依赖 T03 的运行时行为，判据由 QA 独立写）。

### 任务依赖图

```mermaid
graph TD
    T01[T01 基础设施与预算常量] --> T02[T02 纯逻辑下沉与颜色规范化]
    T01 --> T03[T03 addon 核心重构]
    T02 --> T03
    T02 --> T04[T04 契约与调度单测]
    T03 --> T04
    T03 --> T05[T05 实机探针与验收]
    T04 --> T05
```

---

## 8. 风险与回退

| 风险 | 概率 | 影响 | 缓解 / 回退 |
|---|---|---|---|
| rAF 合帧引入 1 帧（16ms）高亮延迟 | 高 | 低 | 视觉上可接受；流式轨本来也要等下一批 SGR。若需更低延迟可改 `setTimeout(fn, 8)` |
| 视口窗口外（scrollback 深处）的行不再常驻装饰 | 中 | 低 | `onScroll` 订阅会在滚到时补扫；装饰是纯表现层，不进复制/回放 |
| 主题切换瞬间颜色仍用旧 palette | 低 | 低 | themeId 在每次 flush 开头读取，最多 1 帧延迟 |
| `foregroundColor` 命名色在主题配置里缺失 | 中 | 低 | 返回 `undefined` → 保持终端原色（与现有行为一致） |
| `PER_ROW_DECO_CAP=64` 截断极密命中 | 低 | 中 | SSOT 裁决不变，只少渲染；洪水场景下视觉已饱和。可调 `keyword-limits.js` 单一常量 |
| WebGL 上下文丢失 | 低 | 中 | 由既有 `terminal-render-lifecycle.mjs` / `terminal-render-recovery.mjs` 处理，与本改动无关 |
| 改造后仍卡或颜色异常 | — | — | **一键回退**：设置面板把「高亮渲染模式」切回 stream（`setting-terminal.jsx:639-640`，写 `terminalDecorationHighlight:false`），立即走保留的 `KeywordHighlighterAddon`，无需改代码 |

**回退路径已存在且经实机验证**：探针 `:250` 就是切 config 后打开第二个 tab 走流式轨，`D5 buffer 文本一致` 与截图 `02-streaming-track.png` 都通过。

---

## 9. 测试策略

1. **纯函数单测（unit-ci）**：`keyword-buffer-scan.js` 的 cell 映射、宽字符、逻辑行合并、签名；`keyword-compile.js` 的色值规范化。
2. **契约单测（mock term）**：锁住三个此前漏掉的语义——
   - `registerMarker` 偏移必须含 `baseY`（`baseY=37, cursorY=2, row=5` → offset = `-34`）；
   - scrollback 满（`buffer.length` 恒定但行内容滚动）时仍注册新行装饰；
   - 同一行第二次 flush 且签名不变时 `registerDecoration` 调用次数**不增加**。
3. **调度单测（fake rAF + 假 store）**：10 次 write → 1 次 `_flush`；100 个命中 → `getThemeConfig()` 调用 ≤1；帧预算与全局配额上限；`dispose` 后无残留订阅。
4. **实机 CDP 探针（真 Electron + xvfb）**：
   - **修 D4c**：从 `.xterm-decoration-container .xterm-decoration`（空 div）改为 `.xterm-rows span` 中文本为 `ERROR` 的元素，断言 `getComputedStyle(span).color === 'rgb(255,85,85)'`；这才是染色真判据。
   - 新增 **P3 flood**：连续写 2000 行关键字日志，记录 `performance.now()` 前后差、`.xterm-decoration` 数量上限、`_decoRows.size` 上限。
   - 新增 **P4 capped-scrollback**：先灌满超过 scrollback 容量的行，再写含关键字的新行，断言新行出现装饰（锁 N1）。
   - 新增 **P5 scrolled-viewport**：让 `baseY > 0`，写关键字，断言 `marker.line` 与实际文本行一致（锁 N2）。
   - 保留 D1/D2/D5（不包装 write、buffer 文本一致、无 SGR 残留）。
5. **回归**：`npm run test-unit-ci` 看退出码 + `# cancelled`（AGENTS.md §5.2.7）；改完客户端源码先 `npm run compile` 再跑探针（探针加载 `work/app` 产物）。

---

## 10. AGENTS.md §6 七维度取舍结论

1. **功能（正确性与完整性）**：保留双轨 config 开关与热更新语义；修 N1（scrollback 满停摆）/N2（上滚错位）/N3（超长行）三个边界；空 keywords、`marker=null`、命名色缺失均显式跳过而不报错。超长行显式不染色（不是静默错路，SSOT `maxLength` 已有定义）。
2. **性能**：rAF 16ms 合帧；扫描窗口 ≤ `rows + 24` 行；单帧注册预算 256；单行装饰上限 64；全局上限 300 + LRU；主题色按 themeId 缓存（消灭每命中 `deepCopy`）。目标：洪水输出下 decoration 数有硬上限，不再随命中线性膨胀。
3. **可靠性（容错与降级）**：`onWriteParsed`/`onScroll` 订阅与 rAF 全部进 `_disposables`，`dispose()` 无条件清理；buffer 类型切换（alt-screen）自动全清重建；trim 的 marker 自动 dispose 并回收 entry；失败注册（`registerDecoration` 返回 undefined）跳过不抛。异常/仍卡时 config 一键回退流式轨（已验证路径）。
4. **资源消耗**：decoration 与 marker 数量双上限；不维护全 scrollback 命中表；签名用纯文本比较（窗口小，不做哈希引入额外对象）；不新增任何 npm 依赖；探针临时产物走既定 `self-test/<批次>-shots/` 与 `os.tmpdir()`（AGENTS.md §1-3）。
5. **安全**：本改动只读取 buffer 纯文本与主题配置，不写文件、不拼 shell/SQL、不改 IPC；`foregroundColor` 只接受 `#RRGGBB` 与主题白名单色名，无注入面；不新增网络/子进程调用。
6. **可维护性**：渲染预算常量全部进 `keyword-limits.js` SSOT；行合并/签名纯函数下沉 `keyword-buffer-scan.js`（零 xterm/React 依赖）；裁决继续复用 `keyword-scan.js` 不改口径；命名 `RowEntry / PaletteCache / ScanWindow` 直读职责；三类测试分层兜底（纯函数 / mock 契约 / 实机探针）。
7. **兼容性**：`foregroundColor` 在默认 DOM renderer 与可选 WebGL renderer 均被消费（E4），无需按 renderer 分叉；浅/深色主题共用主题配置色（色值来自同一 `themeConfig`），不改对比度策略；旧 config 无 `terminalDecorationHighlight` 键仍按 `!== false` 走 decoration（E1）；桌面/web 共用同一 addon，无平台分支。

---

## 11. 未决 / 假设

- **假设 A**：用户实机的「染色效果差」主要发生在长时间运行、输出超过 scrollback 容量后，或上滚查看历史时——这与 N1/N2 吻合，但尚未拿到用户复现路径。若用户反馈的是「颜色太淡/想要背景块」，则属于视觉偏好而非 bug，需另开背景色方案（见 §3 的 `backgroundColor` 行，须先处理 `terminal.styl:47-48` 的 `!important` 与对比度）。
- **假设 B**：`window.store._config.theme` 可直接读取（db-session.jsx:679 已这样做），不需要走 deepCopy 的 `config` getter。
- **未决 C**：`PER_ROW_DECO_CAP = 64`、`MAX_ENTRIES = 300` 是工程初值，需 T05 洪水探针按实测帧耗时校准；它们都在 `keyword-limits.js` 单点可调。
- **未决 D**：是否要给 `layer:'bottom'` + `backgroundColor` 做可选的「背景块」增强——本迭代**明确不做**，理由见 §3 与 §10（对比度风险 + CSS `!important` 冲突 + 与主理人「先看不卡」优先级不符）。

---

> 交付：本文 + 内嵌两张 Mermaid 图（同时抽到 `doc/class-diagram.mermaid`、`doc/sequence-diagram.mermaid`）。工程师按 §7 的 T01–T05 实施；QA 按 §9 写判据。

---

## 12. 验收结果（QA 独立验证，2026-11-20）

> 严过关（QA）独立执行 T04 / T05，不采信「工程师说通过」。判据全部先回源码与运行时核对，能被证伪。
> 结论：**全绿，未发现产品 bug**。过程中发现的 3 处问题均为测试/探针自身缺陷，已自行修正（见 §12.4）。

### 12.1 T04 单测（node:test + 假 rAF + 假 store）

| 项目 | 结果 |
|---|---|
| `highlight-decoration-equivalence.spec.js` | **11/11 PASS**（原 4 条过期契约已更新 + 3 条新语义锁） |
| `highlight-decoration-scheduler.spec.js`（新增） | **8/8 PASS**（10 写 1 flush / 主题缓存 / 主题切换失效 / 单行 cap / 帧预算 / 全局 LRU / dispose 退订 / onScroll 订阅） |
| `npm run test-unit-ci` 全量 | `# tests 6541`、`# pass 6540`、`# fail 0`、`# cancelled 0`、`# skipped 1`、`# todo 0`，**退出码 0** |

按 AGENTS.md §5.2.7 同时核对了退出码与 `# cancelled`，不是只看 `# fail 0` 的假绿。

**锁住的语义**（对应 §9.2）：
- `registerMarker` offset 含 `baseY`：`baseY=37, cursorY=2, row=30 → offset=-9`，`marker.line=30`；
- `buffer.length` 恒定但行内容滚动更新时仍注册（N1 停摆场景）；
- 同签名连续 flush 两次，`registerDecoration` 调用数不增、marker 对象复用；
- 帧预算 256 跨 4 帧补齐 10 行 × 64 = 640，单帧从未超过 256；
- 全局 entry 上限 300 生效（400 行 → LRU 淘汰到 300）；
- 主题色按 themeId 缓存：100 命中 + 连续 3 帧 `getThemeColor()` 仅 1 次，切换主题才重算；
- `dispose()` 退订 onWriteParsed/onScroll、取消待执行 rAF、清空 entry/decoration，pump 后不再 flush。

### 12.2 T05 实机 CDP 探针（真 Electron + xvfb，隔离 HOME + 动态端口）

命令：`bash self-test/run-keyword-decoration-cdp.sh <动态端口>`，产物落 `self-test/2026-11-20-kw-decoration-v2-shots/`。
**连续两次运行均 20/20 PASS、探针退出码 0、脚本退出码 0**（排除竞态偶然绿）。

| 判据 | 结果 | 实测证据 |
|---|---|---|
| P1/P2 两轨 ready | PASS | — |
| D1a/D1b 轨位 | PASS | decoration 轨 `entries instanceof Map`；流式轨 `highlightChunk` |
| D2a/D2b 不包装 write | PASS | decoration 轨无 `__writeRaw`/`__originalWrite`，流式轨有 |
| D3 entries 覆盖 | PASS | 3 行 |
| D4a/D4b DOM 几何 | PASS | 4 个 `.xterm-decoration`，宽度 48/77/38/77px 映射 cell 列 |
| **D4c 真实文字 span 染色** | PASS | `.xterm-rows` 相邻同色 span 拼回文本后：ERROR=`rgb(255, 85, 85)`、IP=`rgb(0, 255, 170)`、WARN=`rgb(255, 255, 85)`，**均非空 div 继承色、非渲染器默认色** |
| **P3 flood（2000 行）** | PASS | 解析+flush 收敛 `settleMs≈1445`（write 入队 2.5ms）；`.xterm-decoration` DOM 峰值 40–120，`entries.size` 141；远低于 `maxEntries×perRow=19200` / `maxEntries=300` 上限 |
| **P4 capped-scrollback** | PASS | scrollback=500 灌满后 `buffer.length=541`（500 + 视口 41），再写唯一关键字行 `p4-capped-tail`，新行签名进入 `entries` 并出现装饰 → **N1 停摆已修** |
| **P5 scrolled-viewport** | PASS | `baseY=500` 时写关键字，`entries` 共 300 条、`marker.line === entry.row` 300/300 → **N2 错位已修** |
| D5/D5b 内容零污染 | PASS | 两轨语料逐字节一致，buffer 无 SGR 残留 |

截图：`01-decoration-track.png`、`02-streaming-track.png`、`03-flood-bounded.png`、`04-scrolled-viewport.png`；完整逐判据记录在 `decoration-cdp-report.json`。

### 12.3 改动文件（仅测试/探针/文档，未动产品源码）

- `src/test/unit-ci/highlight-decoration-equivalence.spec.js`：更新 4 条过期契约（假 rAF pump 一帧、mock 增 `baseY/viewportY/onScroll`、`registerMarker` 按 `line=baseY+cursorY+offset`、offset 含 baseY、hex 色规范为大写）；新增 3 条语义锁。
- `src/test/unit-ci/highlight-decoration-scheduler.spec.js`（新增）：8 条调度/预算单测。
- `self-test/keyword-decoration-cdp-probe.js`：D4c 改读真实文字 span；新增 P3/P4/P5；轨位字段 `_decoRows` → `entries`（对齐 v2）；两处探针竞态修正。
- `self-test/run-keyword-decoration-cdp.sh`：新批次目录 `2026-11-20-kw-decoration-v2-shots`，保留隔离 HOME + xvfb + 动态端口 + `env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS`。
- 本文 §12。

`work/app` 产物经核验已含 v2 代码（`decoFlushBudget`/`entries`/`foregroundColor`，无 `_decoRows`/`onRender`），时间戳新于 `src/client/`，故未重编；未改 `src/client/`。

### 12.4 过程中发现并修正的问题（均为测试侧，非产品 bug）

1. **过期契约（4 条）**：旧断言假设 `onWriteParsed()` 返回即同步注册完，v2 改为 rAF 合帧后必然取到 0 个 decoration → 已改为 pump 一帧；旧 `offset = row - cursorY` 与旧 hex 色断言也已按 v2 语义修正。
2. **P4 提前量测**：`term.write` 只是入队，xterm 异步分块解析，写完立刻读 `buffer.length` 只有 41 行 → 改为等 scrollback 顶满再量测（后续 P5 实测 `baseY=500` 反证产品行为正确）。
3. **D5 prompt 竞态**：shell 提示符异步到达、可能与首条语料同行，导致两轨首行一度不一致 → 改为只取三条语料行并剥掉 prompt 前缀后逐字节比对；判据不靠 blur/合成事件兜底。

> 产品源码在独立验证中未发现缺陷：N1/N2/E8/E9/卡/假绿六项根因均有可证伪的运行时判据兜住且全部通过。
