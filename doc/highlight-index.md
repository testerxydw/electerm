# 高亮文档索引 · 12 份原文导航

> 2026-11-23 建立。**现行结论以 `doc/highlight.md` 为准**；本索引仅做导航，不承载结论。
> 原文路径保持不变——产品源码 / spec / 探针中有 8+ 处 `doc/highlight-*` 引用，移动会失效。
> 每份原文头部已加状态标（现行 / 历史过程 / 实测证据原文），正文零改动。

---

## 决策层（读结论先看这 3 份）

| 文件 | 定位 | 大小 | 状态 |
|---|---|---:|---|
| `doc/highlight-route-decision.md` | 路线决策：stream 天花板与不 fork 可行解；§4 为默认轨判定 | 11.7 KB | 现行 |
| `doc/highlight-route-analysis.md` | 路线级架构评估：不 fork / 少 fork 的风险与 kill criteria；§5 为 A7 修复记录 | 79.2 KB | 现行 |
| `doc/highlight-route-assertions.md` | 可证伪断言清单 A–F（含 A7 已 PASS） | 38.5 KB | 现行 |

## 证据层（实测数字，不可删改）

| 文件 | 定位 | 大小 | 状态 |
|---|---|---:|---|
| `doc/highlight-track-stress-report.md` | S1–S6 双轨压力实测数字 | 52.0 KB | 实测证据原文 |
| `doc/highlight-stream-opt-ab-report.md` | stream 5 组 A/B + S7 span 斜率 + 微基准 | 36.6 KB | 实测证据原文 |
| `doc/highlight-track-switch-benchmark.md` | 两轨深度对比实测（CPU/内存/流畅度） | 25.6 KB | 实测证据原文 |
| `doc/highlight-track-switch-test-matrix.md` | 实时切换深度对比的判据矩阵 | 20.9 KB | 实测证据原文 |
| `doc/highlight-track-stress-matrix.md` | S1–S6 压力场景设计矩阵 | 18.4 KB | 实测证据原文 |

## 机制层（为什么贵 / WindTerm 对比）

| 文件 | 定位 | 大小 | 状态 |
|---|---|---:|---|
| `doc/highlight-windterm-vs-electerm-route.md` | WindTerm cell 属性 vs xterm decoration 三层机制对照 | 14.2 KB | 现行 |
| `doc/highlight-decoration-redesign.md` | deco 路线重设计分析（卡/染色差根因） | 42.0 KB | 历史过程 |

## 过程层（时间线 / 迁移记录）

| 文件 | 定位 | 大小 | 状态 |
|---|---|---:|---|
| `doc/highlight-testing-log.md` | 测试与分析全过程总日志；§5 为 A7 验证记录 | 19.1 KB | 现行（A7 记录源） |
| `doc/highlight-decoration-migration-plan.md` | deco 迁移计划（已过期：默认轨已翻回 stream） | 4.8 KB | 历史过程 |

---

## 三类过期点的统一更正位置

以下三类过期信息曾在多份原文中散落，现已在 `doc/highlight.md` 与相关原文状态标统一更正：

1. **A7 状态**：早期文档曾标为未决/失败态 → 现已修复合入 `2008a888`，23/23 全绿。
   - 更正落点：`doc/highlight.md` §2、`doc/highlight-route-analysis.md`、`doc/highlight-route-decision.md`、`doc/highlight-route-assertions.md`
   - 验证源：`doc/highlight-testing-log.md` §5
2. **fork 描述**：原「fork 已改 DecorationService / BufferDecorationRenderer」→ 实际相对上游只改 4 文件（宽字符 / 鼠标 / 选择 / 版本），无高亮相关。
   - 更正落点：`doc/highlight.md` §2、`doc/highlight-windterm-vs-electerm-route.md`
3. **口径历史（r1–r5）**：修订堆叠保留在原文头部，以最新版为准；两级成本口径（页内 Task / 全树 CPU）不可混用。
   - 说明落点：`doc/highlight.md` §3 表格同时给出两种口径

---

## 阅读路径建议

| 你是谁 | 先读 |
|---|---|
| 新人 / 只想用 | `doc/highlight.md` 全文（2–3 页） |
| 要改高亮代码 | `doc/highlight.md` → `doc/highlight-route-decision.md` §4 → `doc/highlight-route-assertions.md` 对应断言 |
| 要复现实测数字 | `doc/highlight-index.md` 证据层 → 对应报告 + `self-test/` 探针 |
| 要追历史决策 | 过程层 `doc/highlight-testing-log.md` → 决策层原文（注意 r1–r5 口径） |
