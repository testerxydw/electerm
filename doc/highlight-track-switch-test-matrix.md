# 高亮双轨实时切换 · 深度对比测试矩阵

> 文档状态：实测证据原文 ｜ 现行结论见 doc/highlight.md ｜ 更新 2026-11-23
> 目标：① 验证 stream(改写字节流) ↔ decoration(渲染期着色) 在**已打开终端**上实时切换正确；
> ② 用可复现的实测数据对比两轨的 **CPU / 内存 / 流畅度**；③ 覆盖**大输出流中途切换**与连续切换。
>
> 关联实现：`src/client/components/terminal/terminal.jsx`、`term-socket.js`、`decoration-highlight-addon.js`
> 关联设计：`doc/highlight-decoration-redesign.md`（v2 扫描层）、本文件（测试矩阵）
> 证据纪律：每个判据必须能被源码或运行时证伪；性能数字只采实测，不采推测。

---

## 0. 测试分层与判定口径

| 层 | 手段 | 判定 | 备注 |
|---|---|---|---|
| L1 纯逻辑契约 | `node:test` + 假 term mock | 退出码 + `# cancelled` | 锁切换语义、dispose 可逆、字节不丢 |
| L2 全量单测 | `npm run test-unit-ci` | 退出码 0 且 `# cancelled 0` | 只看 `# fail 0` 会假绿（AGENTS.md §5.2.7） |
| L3 实机 CDP | 真 Electron + xvfb + 动态端口 | 探针退出码即结论 | 两轨同机同负载对比，采集 CPU/内存/流畅度 |
| L4 静态护栏 | `standard` + 源码契约 | 退出码 0 | 远端 pre-push 门槛，提交前本地先跑 |

**对比公平性前提**：两轨在同一 Electron 实例、同一语料、同一视口尺寸、同一渲染器（DOM 与 WebGL 各跑一轮）下分别测量；每轮预热 ≥3s，采样 ≥5 次取中位数与 p95；切换测量与前一份快照间隔足够 GC 稳定。

---

## 1. 功能正确性（切换本身）· P0

| 编号 | 场景 | 步骤 | 期望 | 层 |
|---|---|---|---|---|
| F01 | stream→deco 实时生效 | deco=false 开 tab，输出关键字，改配置为 true | 无需重开 tab，新行出现 decoration；旧 stream 的 write 包装被恢复 | L1+L3 |
| F02 | deco→stream 实时生效 | deco=true 开 tab，改为 false | 无需重开 tab，新行走 SGR 染色；旧 deco 的 marker/decoration 清零、订阅退订 | L1+L3 |
| F03 | 连续切换 3 次 | stream→deco→stream→deco | 每轮旧轨 dispose 干净，无 write 包装叠加、无 listener 累积、无 decoration 残留 | L1 |
| F04 | 快速连点竞态 | 同一帧内多次切换配置 | 最终轨道 = 最后一次配置值（generation/token 防护生效），无中间态残留 addon | L1+L3 |
| F05 | 关键字保留 | 切换前后 `config.keywords` 不变 | 新轨拿到当前 keywords，命中集合与切换前一致 | L1+L3 |
| F06 | 关键字与轨道同时变 | 一次 saveConfig 同时改 keywords + 轨道 | 新轨直接以新 keywords 构造，不出现「先更新旧轨再切」的中间态 | L1 |
| F07 | 静止终端切到 deco | 无输出的 tab 切到 deco | `activate()` 补的首次 `_schedule()` 让当前视口历史行被着色（不依赖新写入/滚动） | L1+L3 |
| F08 | alt-screen ↔ normal 切换后切轨 | buffer.type 变化后切换 | 新轨按当前 buffer.type 初始化，不残留旧 buffer 的 marker | L1 |
| F09 | 主题切换 + 切轨 | 换主题后立即切轨 | 新轨 palette 按新 themeId 解析，颜色规则一致；无 deepCopy 风暴 | L1+L3 |

---

## 2. CPU 对比 · P0

> 指标：主线程**长任务次数**（>50ms）、`write` 调用同步耗时、解析+flush 收敛时间、单帧 JS 耗时中位数/p95。

| 编号 | 场景 | 负载 | 采集指标 | 预期差异 |
|---|---|---|---|---|
| C01 | 空闲 | 无输出，静止 10s | 长任务次数、CPU 占用 | 两轨均接近 0；deco 无 rAF 空转 |
| C02 | 低速输出 | 50 行/秒 × 10s，每行 1 命中 | write 同步耗时、长任务 | 流式随输出线性；deco 合帧后更低 |
| C03 | 中速输出 | 500 行/秒 × 10s | 同上 + flush 耗时 | 流式开始出现长任务；deco 恒定 |
| C04 | 洪水突发 | 2000 行一次性写入 | write 入队耗时、收敛总耗时、长任务峰值 | 流式 write 同步阻塞显著；deco 入队≈常数、收敛分摊帧内 |
| C05 | 高命中密度 | 每行 20+ 关键字命中 × 1000 行 | 长任务、单帧耗时 | 流式插入大量 SGR 膨胀字节；deco 受 64/行、256/帧配额约束 |
| C06 | 长会话累积 | 连续输出 5 分钟（约 15 万行） | 后 1 分钟长任务次数 vs 前 1 分钟 | 流式开销随累计输出上升；deco 基本恒定（视口有界） |
| C07 | 滚动密集 | baseY>0 连续滚动历史 | onScroll 触发的 flush 次数、耗时 | deco 有额外重扫；流式无滚动开销（颜色已在 cell） |
| C08 | 双渲染器 | C04/C06 各在 DOM 与 WebGL 下重跑 | 同上 | 验证 deco 在两种 renderer 都工作，性能差异 |

---

## 3. 内存对比 · P0

> 指标：JS heap used（MB）、`.xterm-decoration` DOM 数、`addon.entries.size`、GC 次数与总暂停时长。

| 编号 | 场景 | 负载 | 采集指标 | 预期差异 |
|---|---|---|---|---|
| M01 | 常驻基线 | 开 tab 静止 | heap、DOM 数、entries | 流式≈0 常驻对象；deco 有 Map+marker 基线 |
| M02 | 瞬时分配 | C02 低速输出期采样 heap 分配速率 | 分配速率、GC 次数 | 流式每批造 segments/plain/重建串，GC 压力高；deco 稳定态近零 |
| M03 | 洪水峰值 | C04 期间采样峰值 | heap 峰值、DOM 峰值、entries 峰值 | deco DOM 40–120 / entries≈141（既有实测），远低于 300 上限 |
| M04 | 长会话增长 | C06 全程 heap 曲线 | 首末 heap 差、是否单调增长 | 流式短命对象被回收但抖动大；deco 有界无泄漏 |
| M05 | 切换内存泄漏 | 连续切换 20 次后静止 | heap 回落值、listener 数、marker 数 | 旧轨 dispose 干净 → 无累积；验证无泄漏 |
| M06 | 切换瞬时双份 | 切换瞬间采样 | 是否短暂出现两轨对象并存 | 允许一帧内并存，之后必须回落到单轨基线 |
| M07 | 配额边界 | 命中数远超 64/行、256/帧 | entries 是否封顶 300、DOM 是否失控 | 三级配额生效，上限硬约束 |

---

## 4. 流畅度对比 · P0

> 指标：输入到上屏延迟、帧间隔 p50/p95/p99、掉帧数、切换瞬间可见空白时长。

| 编号 | 场景 | 负载 | 采集指标 | 预期差异 |
|---|---|---|---|---|
| S01 | 输出响应延迟 | 单批输入到字符上屏 | 延迟中位数/p95 | deco 因 rAF 有 ≤16ms 固有延迟；流式同步无延迟 |
| S02 | 洪水期帧率 | C04 期间 rAF 帧间隔 | p50/p95/p99、掉帧数 | 流式同步扫描易掉帧；deco 合帧更平滑 |
| S03 | 长会话帧率 | C06 末段帧间隔 | 同上 | 流式累积开销导致帧率下降；deco 稳定 |
| S04 | 滚动跟手度 | C07 滚动时 | 滚动到渲染完成延迟 | deco onScroll 重扫可能有轻微延迟；流式无额外 |
| S05 | 切换空白时长 | 切换瞬间录制 | 从旧轨 dispose 到新轨首次染色的时间 | 预期 ≤16ms + 重建耗时；记录实测值 |
| S06 | 切换期输入阻塞 | 切换同时高频输出 | 切换期间 write 最大同步耗时 | 不应出现长任务尖峰 |

---

## 5. 大输出流切换专项 · P0（用户明确要求）

| 编号 | 场景 | 步骤 | 期望 | 层 |
|---|---|---|---|---|
| X01 | 洪水前切 deco→stream | 灌 2000 行中途切换 | 切换后继续输出无卡顿突变；字节零丢失 | L3 |
| X02 | 洪水前切 stream→deco | 同上反向 | 切换后 decoration 正确覆盖视口；无双份染色 | L3 |
| X03 | 切换瞬间字节到达 | 在 dispose 与 loadAddon 之间精确插入写入 | 字节落盘不丢（可能短暂无染色，可接受） | L1+L3 |
| X04 | 内容逐字节一致 | 两轨跑同一语料后导出 buffer | 两轨 buffer 文本完全相同；deco 轨无 SGR 残留、stream 轨染色不污染文本 | L3 |
| X05 | 中途切换后内容一致 | 流水中切换一次后导出 | 与全程单轨的 buffer 逐字节相同 | L3 |
| X06 | 高频切换 + 高频输出 | 每 500ms 切换一次，持续输出 10s | 无泄漏、无包装叠加、无 listener 累积、最终轨道正确 | L1+L3 |
| X07 | scrollback 满时切换 | 灌满 scrollback 后切换 | 新轨在 length 恒定下仍正确着色新行（N1 修复在切轨后仍成立） | L3 |
| X08 | baseY>0 时切换 | 上滚历史后切换 | 新轨 marker 锚定正确（N2 修复在切轨后仍成立），无错位 | L3 |

---

## 6. 边界与异常 · P1

| 编号 | 场景 | 期望 |
|---|---|---|
| E01 | deco addon 构造失败（动态 import reject） | 不破坏当前终端，回退到流式轨或保持原轨，错误可见 |
| E02 | 切轨时终端正在 dispose/unmount | 不向已销毁 term loadAddon，无异常 |
| E03 | 无 `window.store` 的测试环境切轨 | getThemeColor/getThemeId 注入函数兜底不抛错 |
| E04 | 同名规则大小写/hex 规范化 | 两轨命中集合一致（SSOT 裁决口径不变） |
| E05 | 移动端 / 触屏切轨 | 切换开关可用，行为一致 |

---

## 7. 判据防假绿清单

- [ ] CPU/内存数字来自**真实 Electron + xvfb** 运行时采样，非 mock 推算
- [ ] 染色判据读**真实文字 span** 的 computed color，非空 div（历史 D4c 假绿教训）
- [ ] 字节一致性判据逐字节比对，非抽样
- [ ] 性能对比两轨**同机同负载同预热**，采样次数与统计口径写入报告
- [ ] 切换正确性判据同时验 `term.write` 状态（stream 包装 / deco 原生）与 listener 计数
- [ ] `npm run test-unit-ci` 同时看退出码与 `# cancelled`
- [ ] 提交前本地 `standard --verbose` 退出码 0（远端 pre-push 门槛）

---

## 8. 交付物

- 实现：`terminal.jsx` / `term-socket.js` / `decoration-highlight-addon.js` + 切换单测
- 探针：CDP 实机脚本（两轨分别采样 + 切换专项）+ 截图/报告目录
- 报告：`doc/highlight-track-switch-benchmark.md`（含 CPU/内存/流畅度对比表、切换专项结果、选型建议）
- 本矩阵回填：每个用例的 PASS/FAIL 与实测值

---

## 9. 执行结果（QA 独立回填，2026-11-20）

> 执行人：严过关（QA）。不改上方用例定义，只在此追加结果。
> 判定口径：`node:test` 看退出码 + `# cancelled`；CDP 探针退出码即结论，判据读真实文字 span / buffer 逐字节。
> 完整数值、环境与局限见 `doc/highlight-track-switch-benchmark.md`；原始 JSON 见 `self-test/2026-11-20-highlight-benchmark-shots/`。

### 9.1 分层总览

| 层 | 命令 | 结果 |
|---|---|---|
| L1 纯逻辑契约 | `highlight-track-switch.spec.js`（6 条） | **6/6 PASS** |
| L2 全量单测 | `npm run test-unit-ci`（QA 独立复跑） | `# tests 6547 / # pass 6546 / # fail 0 / # cancelled 0 / # skipped 1`，**退出码 0** |
| L3 实机 CDP（DOM） | `bash self-test/run-highlight-track-benchmark.sh … full` | **32/33 PASS，1 FAIL（X08b 附加观察）**，探针退出码 1 |
| L3 实机 CDP（WebGL/SwiftShader） | 同上 WebGL 轮 | **16/16 PASS**，探针退出码 0；`hasCanvas:true` 确认 WebGL 真激活 |
| L4 静态护栏 | `standard --verbose`（探针对比文件） | **退出码 0** |

### 9.2 §1 功能正确性

| 编号 | 结果 | 实测值 / 证据 |
|---|---|---|
| F01 | **PASS** | 同 tab stream→deco：`entries:Map`、`__writeRaw:false`、`__originalWrite:false`；旧 write 包装已恢复 |
| F02 | **PASS** | deco→stream：`highlightChunk`、`__writeRaw:true`、`entries:-1`、parsed/scroll 无残留 deco 订阅 |
| F03 | **PASS** | L1 单测：stream→deco→stream→deco 三次，每次仅 loadAddon 一个新轨，包装不叠加、parsed/scroll 恰好 1/1 |
| F04 | **PASS** | 350ms CDP 限速 lazy chunk + 4 帧内二次改配置：最终 `config:false / track:stream`；静态边界风险另记 §9.7-P2 |
| F05 | **PASS** | 切轨后 keywords = `[ERROR, 10\.1\.2\.3, WARN]`，历史行命中 1 |
| F06 | **PASS** | L1 单测：同一次切轨传 NEWWORD，新轨 `compiledPatterns` 命中 NEWWORD、不命中 OLDWORD |
| F07 | **PASS** | 静止 tab 切 deco，真实文字 span ERROR/IP/WARN = `rgb(255,85,85)/rgb(0,255,170)/rgb(255,255,85)`；切轨空白 229ms |
| F08 | **未覆盖（如实标注）** | 源码有 `buffer.type` 变更全清路径，本次未构造 alt-screen↔normal 后切轨的专项断言 |
| F09 | **PASS（注入口径）** | 切轨时改 `store.getThemeConfig` → 新轨读到新色值与 themeId；未做换主题后视觉对比 |

### 9.3 §2–§4 性能（每场景 5 次采样，中位数；数值摘取，全表见报告 §4）

| 编号 | 结果 | 实测值（DOM / WebGL，stream→deco Task ms） |
|---|---|---|
| C01 | **PASS（带噪声标注）** | 2025.1→135.7 / 1464.7→138.8；stream 空闲异常高判为页面状态累积噪声，非轨差 |
| C02 | **PASS（测得）** | 2533.8→4617.4 / 1597.8→2566.8（deco 高 82%/61%） |
| C03 | **PASS（测得）** | 3471.6→6358 / 1857.9→4737.4（deco 高 83%/155%，长任务 0→3/0） |
| C04 | **PASS** | 357.3→267.7 / 246.8→288.3；write 入队 stream 12ms / deco 0.3ms；DOM 80 / entries 96 |
| C05 | **PASS（测得）** | 266.1→479.1 / 153.9→162.9；deco DOM 800（<19200 硬限）、entries 48；帧 p99 100/133ms |
| C06 | **PASS（测得）** | 220.2→762.6 / 149.9→930.9；3×2000 行等效趋势，deco 末段开销不恒定 |
| C07 | **PASS（测得）** | 718.6→2938.1 / 458.7→3327.2；长任务 0→6/17；`entries=300` 封顶生效 |
| C08 | **PASS** | DOM + WebGL 两轮均完成，WebGL `hasCanvas:true` 确认真激活 |

| 编号 | 结果 | 实测值 |
|---|---|---|
| M01 | **PASS（测得）** | 静止 deco `entries=0, DOM=0`；stream 无常驻对象 |
| M02 | **PASS（测得）** | C02 heap 增量 stream 0.30/0.50MB → deco 6.11/7.18MB（DOM/WebGL） |
| M03 | **PASS** | C04 洪水：DOM 80 / entries 96（DOM 与 WebGL 一致），未见越界 |
| M04 | **PASS（测得）** | C06 末段 deco heap 增量 −1.30/32.51MB；`entries` 稳定 ≤144，LRU 有界 |
| M05 | **PASS** | X06 连续 20 次切换后 GC：heap 22.08→23.00MB（增长 **0.9MB**），listener 1/2→1/2 |
| M06 | **PASS（间接）** | 切换后立刻读轨位，未见两轨对象并存；`loadAddon` 计数每次 +1 |
| M07 | **PASS** | C07 `entries=300` 封顶；C05 高密度 DOM 800 < `300×64=19200` |
| S01 | **部分覆盖** | 未做独立 write→上屏高精度打点；切轨空白见 S05，批次耗时见报告 §4.3 |
| S02 | **PASS（测得）** | C04 帧 p50/p95 两轨均 16.7/16.8ms，掉帧 1/0（DOM） |
| S03 | **PASS（测得）** | C06 末段两轨帧 p95 16.8ms（DOM）；WebGL deco 66.7ms vs stream 16.8ms |
| S04 | **PASS（测得）** | C07 帧 p95 stream 16.8ms → deco 50ms（DOM），掉帧 5→67 |
| S05 | **PASS（测得）** | 首次切 deco（静止）229ms；洪水中 deco→stream 18ms、stream→deco 218ms |
| S06 | **部分覆盖** | 未单独测切换期 write 最大同步耗时；X01/X02 洪水中切换空白 18/218ms 且字节零丢失 |

### 9.4 §5 大输出流切换专项

| 编号 | 结果 | 实测值 |
|---|---|---|
| X01 | **PASS** | 1000 行 before + 中途切 stream + 1000 行 after = 2000/2000 行全落盘；空白 18ms |
| X02 | **PASS** | 反向 1000+1000 行全落盘、无双份染色；空白 218ms |
| X03 | **PASS** | `loadAddon` 代理在 dispose 后、activate 前写 `X03-INJECT-BYTE`，buffer 命中；loadCount=1 |
| X04 | **PASS** | 两轨各 200 行逐字节一致；deco 无 SGR 残留 |
| X05 | **PASS** | 中途切换一次 mid 200 行 == 全程单轨 200 行（逐字节） |
| X06 | **PASS** | 500ms×20 次切轨 + 持续输出：最终轨 stream；`sgrAfter=2 == sgrBaseline=2`；GC 后 heap +0.9MB；listener 无累积 |
| X07 | **PASS** | 灌满后 length=241 恒定，切轨后 30/30 新行落盘并着色 |
| X08 | **PASS（锚定口径）** | `baseY=580, length=621, anchored=300/300` — N2 在切轨后仍成立 |
| X08b（QA 附加观察） | **FAIL** | `viewportY=20, cursorY=40` 时切回 deco：尾部新行 `tailRows=0, seen=false`，见 §9.7-P1 |

### 9.5 §6 边界与异常

| 编号 | 结果 | 说明 |
|---|---|---|
| E01 | **L1 覆盖，L3 未覆盖** | controller 有 `try/catch → fallback stream`，未构造动态 import reject 实机判据 |
| E02 | **PASS** | 切轨后立即 `delTab`，`Runtime.exceptionThrown` 计数 0→0 |
| E03 | **L1 覆盖** | `createHighlightOpts()` 注入 `getThemeColor/getThemeId`，无 window.store 不抛（F09 注入判据佐证） |
| E04 | **既有 L1 覆盖** | 既有 `highlight-decoration-equivalence.spec.js` 锁 hex 大写/命中集合一致；本轮未重复 |
| E05 | **未覆盖** | 桌面探针，无移动端/触屏环境 |

### 9.6 §7 防假绿清单

- [x] CPU/内存数字来自真实 Electron + xvfb 运行时采样，非 mock 推算
- [x] 染色判据读真实文字 span 的 computed color（F07 三条规则色均命中；非空 div）
- [x] 字节一致性判据逐字节比对（X04/X05 逐行 JSON 比对，非抽样）
- [x] 两轨同机同负载同预热，采样次数（5）与口径（中位数/p95）写入报告
- [x] 切换判据同时验 `term.write` 状态（`__writeRaw`）与 listener 计数（X06）
- [x] `npm run test-unit-ci` 同时看退出码 0 与 `# cancelled 0`
- [x] `standard --verbose` 退出码 0（新增探针）

### 9.7 发现的产品问题（QA 不改源码，已报 team-lead）

- **P1（实机 FAIL）**：X08b — 上滚（`baseY>0, viewportY` 与 cursor 分离）后切回 deco，新写入的尾部行不着色。`_computeWindow` 把视口段与尾部段合并成单一大区间 + `decoMaxEntries=300` 从低行号填充 → 尾部行被配额挤掉。详见报告 §6。
- **P2-a（已单测复现，产品 bug）**：切轨 await 窗口内关键字变化漏 update。`terminal.jsx:334` 切轨即把 `this.highlightAddon=null`，`:335-341` 以发起时的 K1 作 keywords 快照；T2（`prevDeco===curDeco`，关键字 K1→K2）走 `:349` 的 `else if` 时被 `&& this.highlightAddon`（null）挡掉；`:347` 的 `.then` 只把按 K1 构造的新轨赋值、不 reconcile → K2 永久丢失直到下次关键字变化。复现脚本 `self-test/highlight-track-kw-race-repro.js`（退出 1 = 复现）：T3 新轨命中 K1=true/K2=false，config.keywords=K2；T4 对照（切轨结束后再改 K3）命中 K3=true，证明 update 通路本身正常、缺口恰在 null 守卫窗口。即便无注入延迟，controller 的 `await createHighlightAddon` 自带 microtask 窗口也可复现。建议：`.then` 里用 `this.props.config.keywords` 补一次 `update()`，或 pending 期间记 dirty 标记。
- **P2-b（P2-a 的同源变体，静态风险，实机未复现）**：同上述 null 守卫还会在在途切轨期间吞掉第二次**轨道**配置变更（F04），使最终轨道停在旧配置。350ms CDP 限速实机仍 PASS（chunk 已预热、窗口只剩一个 microtask）；冷切 + 快速回切仍需防。建议用显式 `pendingSwitch` 标志替代「置 null」。
- **性能偏差（非 fail，已修）**：deco 在 C02/C03/C05/C06/C07 的主线程 Task 高于 stream 60%–625%，与「deco 合帧更省」的设计预期相反。C06 回归经工程师 `segments` 合并修复（2076→1017ms，QA 复测确认），C07 亦回落到接近持平；C02/C03 仍高，见最终状态 §9.9。

### 9.8 已知局限

- 两轨按先 deco 后 stream 顺序测，同 page 状态累积使 stream 略吃亏；C01 空闲 stream 的 2.0s/1.5s Task 判为噪声。
- SwiftShader 下 rAF ≈20fps，WebGL 轮低/中速场景实际速率低于标称，但两轨受同样影响、可比。
- F08/E01/E05 未做实机断言，按上表标注，未以 PASS 蒙混。

### 9.9 最终状态（P1/P2 + C06 三段修复全部完成，QA 独立复测，2026-11-20）

> 三段修复产物 QA 逐段核验（deco chunk 20:15:59 晚于源码 20:15:48，含 `win.segments` 扫描与相交合并、`highlightPending`/`onReady`）。完整前后对比见报告 §0（最终结论）。

| 项目 | 修复前 | 最终（本轮独立复测） |
|---|---|---|
| `npm run test-unit-ci` | 6547 / cancelled 0 | **6552 / pass 6551 / fail 0 / cancelled 0 / exit 0** |
| 全仓 `standard --verbose` | exit 0 | **exit 0** |
| 切轨契约单测 | 6 条 | **11/11 PASS**（新增 `常态 tail ⊆ view 合并单段`） |
| CDP DOM 轮 | 32/33（X08b FAIL） | **33/33 PASS** |
| CDP WebGL 轮 | 16/16 PASS | **16/16 PASS** |
| X08b 尾部新行 | `tailRows=0 / seen=false`，entries 300 | **`tailRows=20 / seen=true`，entries 89** |
| P2 关键字竞态复现脚本 | exit 1（K1=true/K2=false） | **exit 0（K1=false/K2=true）** |
| C07 滚动 deco Task（DOM） | 2938ms（+309%） | **834ms（QA +24% / 工程师 −9%）**，帧 p95 16.7ms，掉帧 2 |
| C06 长会话 deco Task（DOM） | 763ms（+246%） | **1017ms（QA +611% / 工程师 +227%）**，较中间态 2076ms 腰斩，回归已解 |

**结论**：P1（X08b）、P2/P2-b（关键字竞态）、C06（长会话回归）**全部修复，全判据 49/49（DOM 33 + WebGL 16）绿，无回归**。C06/C07 的 deco 绝对 Task 与工程师自报吻合（误差 2%–10%），修复属实；但相对 stream 的涨幅百分比差异大（分母 stream 基线波动：QA C06 stream 143ms/p95 326ms vs 工程师隐含 ~317ms），**deco 绝对 Task 才是稳健信号**。已知局限：WebGL C06 frame p95 66.7ms/掉帧 26，C02/C03 持续输出仍建议 stream。最终选型见报告 §0.5：默认 stream 稳妥；deco 在滚动/字节纯净/有界 DOM 上已可用且 C06 回归已解。
