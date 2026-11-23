# 终端关键字高亮：流式改写 → 渲染期 decoration 迁移计划

> 文档状态：历史过程 ｜ 现行结论见 doc/highlight.md ｜ 更新 2026-11-23
> 2026-11-20 起草。背景与全量审计见会话记录（同类风险面审计结论：改写字节流的显示增强仅高亮一处）。
> WindTerm 三原则：表现层只读、解析与表现分离、ECMA-48 完整文法识别。

## 目标

把关键字高亮从「term.write 包装改写字节流」（highlight-addon.js 的 highlightChunk/_escCarry）
迁到「渲染期 decoration」（xterm registerDecoration + registerMarker），字节流只进解析器一次。
迁移完成后 highlightChunk/_escCarry 整套机制退休。

## 三步走

### 第 1 步：补两个同类边角（本次）

1. **attach-addon 末位直写**（attach-addon-custom.js `_flushWrites` 重试 >100 次降级通道）：
   代码已修复 —— 降级通道优先 `term.__writeRaw`（highlight-addon.js activate 提供，
   先合并 `_escCarry` 再原样写出，2026-11-20 回归时加）。本次**补契约测试锁定**：
   - `__writeRaw` 的暂存合并语义（有 `_escCarry` → 拼接写出并清空；无 → 透传）；
   - attach 降级路径真走 `__writeRaw` 且携带合并后数据。
2. **session-recorder stripShellIntegration 补 C1 ST**（session-recorder.js SHELL_INTEGRATION_RE）：
   - 正则补 `\x9c`（8 位 ST）终结 + 负载排除；
   - 契约测试锁「跨切片」语义：C1 ST 完整序列剥离；未终结半截原样保留不误删；
     BEL / ESC\ 7 位形式回归不变。

### 第 2 步：decoration PoC（本次，双轨 + 对比契约）

- 新纯逻辑模块 `src/client/common/keyword-buffer-scan.js`（SSOT 复用 keyword-scan.js 的
  collectMatches/applyCoverageGate）：
  - `textToCells`：UTF-16 文本 → cell 列宽映射（宽字符占 2 列，简版 EAW，无新依赖）；
  - `scanLogicalLine(line, patterns, scan, opts)`：单逻辑行命中 → `{col, width, text, color, colorCode, tier}`（cell 坐标）。
- 新 addon `src/client/components/terminal/decoration-highlight-addon.js`：
  - 不包装 write；`activate` 订阅 `terminal.onWriteParsed`，增量扫描新增 buffer 行
    （合并 isWrapped 逻辑行），逐命中 `registerDecoration({ marker, x, width, foregroundColor, layer: 'top' })`；
  - 颜色：真彩色 `#rrggbb` 直用；命名色查 `window.store.getThemeConfig()`（与 db-highlight.jsx 同法）；
  - `update(keywords)` 兼容 terminal.jsx 热更新；`dispose` 清装饰与订阅。
- 双轨开关：term-socket.js 按 `config.terminalDecorationHighlight === true` 选择
  DecorationHighlightAddon（可选轨）。**默认走流式 KeywordHighlighterAddon**（default false；
  实测 deco 持续/满缓冲成本显著更高，见 doc/highlight-testing-log.md / highlight-route-decision.md），
  显式 `true` 才启用 deco。
- 对比契约 `src/test/unit-ci/highlight-decoration-equivalence.spec.js`：
  - 复用 highlight-equivalence.spec.js 冻结语料（38 行）+ CJK/宽字符行；
  - 方案 A（流式 highlightKeywords 输出还原 ANSI span 命中）vs 方案 B（scanLogicalLine cell 命中），
    统一换算 cell 列后断言命中集合逐项相等；
  - decoration addon 用 mock term（buffer/registerMarker/registerDecoration/onWriteParsed stub）测
    注册参数与 dispose。

### 第 3 步（后续批次）：默认切换与退休

- dev 实机验证视觉（self-test 探针，真 xterm + WebGL/Canvas 渲染器）；
- config 默认切换 `terminalDecorationHighlight: true`，保留流式方案一个版本周期可回退；
- 退休 highlightChunk/_escCarry，测试转为「装饰命中集契约」。

## 状态

- [x] 第 1 步-1：attach 降级通道（代码已修复，本次补测试）
- [x] 第 1 步-2：stripShellIntegration C1 ST（正则 + 测试）
- [x] 第 2 步：decoration PoC 双轨 + 对比契约
- [x] 第 3 步-实机探针：keyword-decoration-cdp-probe.js（12/12 过，截图/报告在
  self-test/2026-11-20-kw-decoration-shots/）。当时以为 fork DOM renderer 不渲染
  decoration 颜色（只画几何），按 addon-search 样板补了 onRender 上色；后续架构复核
  确认那行是无效果代码——真正的染色通道一直是 `registerDecoration({foregroundColor})`。
- [x] 第 3 步-默认切换：实测后**维持 stream 为默认**（default false），deco 保留为可选轨（显式 true 才启用）。依据与实测见 doc/highlight-testing-log.md / highlight-route-decision.md。
- [ ] 第 3 步-退休：highlightChunk/_escCarry 机制下线，测试转「装饰命中集契约」

> 实机 PoC 后又收到「输出卡 / 染色差」反馈，复核定位到 scrollback 写满停扫、marker
> 漏 baseY、无合帧/预算等结构性问题，已落重设计方案
> [doc/highlight-decoration-redesign.md](./highlight-decoration-redesign.md)，按该方案
> 重构 addon（v2）后再做探针验收；本表保留迁移历史，不再代表当前实现细节。
