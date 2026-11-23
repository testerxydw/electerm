# 终端关键字高亮 · 现行结论入口

> 2026-11-23 建立。本文是高亮体系的**唯一现行结论入口**；实测数据、机制推演、测试过程仍在各原文中。
> 文档地图：`doc/highlight-index.md`（12 份原文导航 + 状态标）。
> 原文路径保持不变——产品源码 / spec / 探针中有 8+ 处 `doc/highlight-*` 引用，移动会失效。

---

## 1. 一句话结论

**默认 stream（改写字节流）；deco（渲染期装饰）保留为可选轨、默认不推荐。** 不为 deco 单独维护 xterm fork——cell 属性路线（R3）在 DOM 下的天花板只是追平 stream，不可能更低。

---

## 2. 现行决策与依据

| 项 | 结论 | 依据 |
|---|---|---|
| 默认轨 | stream | `src/client/common/default-setting.js` 的 `terminalDecorationHighlight: false`；`doc/highlight-route-decision.md` §4 |
| 可选轨 | deco（显式 true） | 字节零污染、非活动 tab 零扫描；但持续输出 / 满缓冲场景显著劣化 |
| fork 立场 | 不为高亮单独维护 | 现有 `@electerm/xterm` fork 相对上游只改 4 个文件（宽字符 / 鼠标 / 选择 / 版本），无高亮相关改动；R3 天花板 = 追平 stream |
| A7 保真缺陷 | **已修复** | 提交 `2008a888`（2026-11-21），预言机 23/23 全绿、回滚逐字节相等；守卫 spec `src/test/unit-ci/highlight-stream-a7-fidelity.spec.js`；验证记录 `doc/highlight-testing-log.md` §5 |

> **设计教训（保留）**：A7 必须整体修——只把 `ESC[0m` 换成 `ESC[39m` 是半修（bold/underline/bg 保住但应用 fg 仍丢），禁止单独转正。

---

## 3. 两条轨的机制与成本

| 维度 | stream（默认，L1 字节改写） | deco（可选，L2 渲染叠加） |
|---|---|---|
| 实现方式 | 包装 `term.write`，注入 SGR 色码 | `registerDecoration` + marker + DOM 元素 |
| 持久对象 | **0**（改的是字节流） | 有硬上限的对象图（entries 300）+ DOM 元素 |
| S1 持续 200 行/s × 60s | +16.2s（全树 +18.9 CPU-s，≈0.33 核） | +36.7s（≈2.23×） |
| S4 满 10000 行缓冲追加 | 基本不涨（0.65× off） | 3.68–4.43×，净高亮 7.77×（trim 整表重建是主凶） |
| 内存（5 tab × 10000 行） | 132MB / 2283 DOM 节点 | 173MB / 5803 DOM 节点 |
| 字节纯净 | ❌ 插入 SGR（A7 后 +16%，truecolor 最坏 +48%） | ✅ 零污染 |
| 非活动 tab | 仍扫描 | 零扫描 |
| 帧健康度 | ≈ off 基线（59.3fps） | S1 掉帧 891 次（off 仅 3 次） |

**共同地板**：DOM 渲染器下每多一个染色 span 的成本是 530–630µs/行，成本跟 span 数走、不跟 SGR 数走。stream 已贴地板（3 染色区/行），addon 侧优化天花板仅 1.0–1.8%——**A 路线已封路**。

---

## 4. 已评估否决的路线

| 路线 | 否决理由 |
|---|---|
| A（stream 继续优化） | 5 候选 + mergeRuns 全在噪声带，天花板 1.8% |
| R5（stream 按档并 run） | 吞间隔＝改语义，高密度行失去区分度，且破坏 A7 |
| WebGL renderer | 本机 SwiftShader 软件 GL 全树 CPU ≥4.5× DOM，12fps（真 GPU 未测） |
| C1/C2（自绘 overlay / canvas 重绘） | 视觉变更 或 等于重写 renderer |
| D/D2（fork 视口刷新 / span 合并） | ROI 不成立；D2 动最热函数，回归面大 |
| R3（cell 属性高亮） | DOM 下天花板 = 追平 stream；WebGL 机制有效但本机前提不成立 |

---

## 5. 已知限制

1. **write 边界切词**：扫描以一个 write 批次为单位，关键词跨批次被切开则不命中；跨批只暂存半截**转义序列**，不暂存半截**词**。
2. **本地/远程高亮不一致**：见 §6。
3. **超长放行**：单次 write 超 4MB 整块放行、单段超 4096 跳过（`doc/highlight-route-analysis.md` H5 场景）。
4. **A7 字节膨胀**：保真修复后转义字节 +16%（truecolor 最坏 +48%）；span 数 0 例增加。
5. **覆盖不全**：关键字被 `write` 边界切开（如 `['ERR','OR p']`）整行不命中——A7 前后一致。

---

## 6. 本地终端 vs 远程终端高亮不一致（2026-11-23 分析）

**先纠正观察**：远程截图并非"完全没有高亮"——行号是蓝色（number 族）、路径是青色（path 族），结构高亮与本地一致。差异集中在**命令词层**：本地 `sudo`/`apt`/`ls`/`--version` 有色，远程 `cd`/`history` 素色。

| 项 | 结论 |
|---|---|
| 渲染通道 | 本地/远程**同一条**：`term-socket.js:188/237/247` → `AttachAddonCustom` → 同一 `term.write` → `highlight-addon.js:1047` write 包装。**无 local/remote 分支** |
| 差异来源 | 全在服务端链路：本地 pty 单流 vs 远程 ssh stdout/stderr 双流 + 网络合批（服务端 10ms + 客户端 16ms） |
| 最可能根因 | 词表覆盖 / 样本差异（**非缺陷**）：预设词表无 `cd`/`history`；`sudo` 仅作为 2 条日志正则的组成部分，无独立命令词条 |
| 缺陷候选 | **write 边界切词**：分片边界不同导致同一词一次有色一次无色——"高亮结果依赖网络分片"本身不可复现，若实测发生率高应立项（修复方向：跨 write 半截词有限缓冲，仿现有 `_escCarry`） |
| 排除项 | 两 tab 用不同 config 基本排除——keywords 取全局 `config.keywords`，profile 只作用于 tab 不含 keywords |

---

## 7. 待决项

| # | 事项 | 状态 |
|---|---|---|
| 1 | 产品定义「可接受的降级」档（只染尾部 N 行 / 统一单色 / 高亮预算档） | 待产品拍板——唯一能显著降 CPU 的非引擎手段 |
| 2 | 真 GPU 机器补跑 `run-cpu-budget-matrix.sh` | 本机 SwiftShader 结论不可外推 |
| 3 | H2（write 边界切词）系统性发生率实测 | 决定是否立项为产品缺陷 |
| 4 | A7 字节 +16% 的全树 CPU 影响复测 | 暂缓（span 数已锁 0 增加） |

---

## 8. 原文索引

见 `doc/highlight-index.md`。按证据层 / 机制层 / 决策层 / 过程层分组，含每份原文的状态标。
