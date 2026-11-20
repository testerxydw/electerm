# 进程树 CPU 预算：WebGL 的「省」是不是搬到 gpu-process

日期：2026-11-21 00:07–00:15（r1）、00:18–00:27（r2 复测），独占窗口，单实例
机器：16 核 Linux / xvfb 1600×1000×24
产物：`stress-{dom,webgl}-full-{off,stream,deco}.json`（r1，6 份）、`repeat-r2/stress-*.json`（r2，6 份），全部 `foreignMax=0`

## 0. bundle 溯源（结论必须可追溯）

| 轮次 | 实际使用的是哪个 bundle | 构建时间 | 与 `a1e74154`（2026-11-20 22:24:00 +0800）的关系 |
|---|---|---|---|
| r1 | `work/app/assets/js/electerm-5.11.8.js` | **2026-11-20 23:14**（另：`work/app/app.js` 主进程入口 18:16，不随前端改动） | 晚 50 分钟 → **包含** |
| r2 | 同上路径，被重新构建 | **2026-11-21 00:11:31** | 晚 1 小时 47 分 → **包含** |

「包含 a1e74154」不是只看时间：r1 的 bundle 里能 grep 到 eng-stream-opt 未提交的
`__STREAM_OPT_FLAGS__`，而该改动是在 `HEAD=f4d43b33`（`a1e74154` 的后代）之上做的，
所以 23:14 那次构建必然已经含 `a1e74154`。
本轮之后探针会把 `meta.bundle.{appJs,newestBundleJs,refCommit,bundleAfterRef}` 写进每份报告，
并在启动 3s 内做**采样自检闸**（见 §5），自检不过直接判该轮无效、退出码 3，不产出空壳 JSON。

## 为什么原来那套数不能用

旧探针只 attach `type==='page'` 的 CDP target，采的是 `Performance.getMetrics`，
那是**渲染进程主线程**的账。WebGL（SwiftShader）的栅格化在 **gpu-process**、
合成在 viz 线程，页内指标对它们完全不可见。于是「WebGL 3.89s / stream 4.40s /
deco 9.33s 比 DOM 便宜 4 倍」这句话，量的是「渲染主线程有多闲」，
而不是「这台机器花了多少 CPU」。

## 口径与自证

- 进程枚举：启动器 setsid 的 PGID（`/proc/<pid>/stat` 的 pgrp 字段），覆盖
  electron 全树 + Xvfb；node 侧 1s timer，**不用页内 setInterval**（主线程饱和会失真）。
- CPU：`utime+stime` 增量（tick × 1000/`getconf CLK_TCK`，本机 100），按类型分桶。
- 内存：`VmRSS`（窗口内各类型合计峰值）/ `VmHWM`（单进程峰值），两套口径不混用。
- **交叉校验**：与 Chromium 自家 `SystemInfo.getProcessInfo` 逐类型对比，
  gpu-process 完全一致（webgl/off：924.83 vs 924.83 CPU-s），
  总量差 = Xvfb + app-node（SystemInfo 不含这两类）。采样器自身开销 17ms/s（中位）。

## S1 主表（200 行/s × 60s，scrollback=10000）

| renderer | track | 页内 Task | **electron 树** | **含 Xvfb 全树** | 其中 gpu-process | renderer | xvfb | 峰值 RSS | 帧数 | fps | 掉帧% | 帧 p95 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| DOM | off | 27.6s | 113.7 | **116.15** | 28.27 | 84.03 | 2.42 | 1324.7MB | 3595 | 59.9 | 0.14 | 16.7ms |
| DOM | stream | 42.53s | 132.3 | **135.82** | 26.85 | 104.60 | 3.26 | 1425.9MB | 3563 | 59.3 | 0.98 | 16.7ms |
| WebGL | off | 3.49s | 600.6 | **602.93** | 595.31 | 4.80 | 2.37 | 1399.0MB | 742 | 12.4 | **98.11** | 100.1ms |
| WebGL | stream | 3.81s | 553.9 | **556.41** | 548.42 | 5.06 | 2.47 | 1414.2MB | 710 | 11.8 | **98.87** | 133.3ms |

两套汇总都给：**electron 树** = browser+renderer+gpu+utility+zygote+app-node（做对比用这个）；
**含 Xvfb 全树** = 再加 Xvfb 与终端里 `bash --login -s`（绝对占用参考；pty-shell 本轮实测 0 CPU-s）。
单位 CPU-seconds；60s 窗口 → 除以 60 即「持续占用几个核」。GPU 列是**单独一列**，不是总和的一部分之外再算的。

### 1.1 重复性（r2：同机同参数，bundle 00:11:31，S1 独立第二次 launch）

| renderer | track | r1 全树 | r2 全树 | 偏差 | r1 gpu | r2 gpu |
|---|---|---|---|---|---|---|
| DOM | off | 116.15 | 109.74 | −5.5% | 28.27 | 26.17 |
| DOM | stream | 135.82 | 138.15 | +1.7% | 26.85 | 25.48 |
| WebGL | off | 602.93 | 502.24 | −16.7% | 595.31 | 494.52 |
| WebGL | stream | 556.41 | 496.32 | −10.8% | 548.42 | 488.06 |

DOM 档重复性 ±6%，结论稳；WebGL 档 ±17%（SwiftShader 对线程调度/频率敏感），
但两轮方向与量级一致：r2 下 WebGL/off 仍是 DOM/off 的 **4.58×**（r1 为 5.19×），
gpu-process 仍占 WebGL 全树 **98.5%**。「搬家而非省」这个判断不依赖某一轮的具体数值。

## 三个问题的回答

### 1. WebGL 的「省」是真省，还是搬到 gpu-process？

**搬到 gpu-process，而且总量被放大 5 倍。** 不是省。

- 页内 Task 从 DOM 的 27.6s 掉到 3.49s（看起来「省 8 倍」），
  但同一窗口 gpu-process 烧了 **595.31 CPU-s**，占 WebGL 全树的 98.7%；
  renderer 只剩 4.80s —— 渲染主线程不是「不干活」，是**没活可干**（在等 gpu）。
- 全树：WebGL/off **602.93** vs DOM/off **116.15** CPU-s → WebGL **高 5.19×**，
  60s 内多烧 486.8 CPU-s ≈ **+8.1 个核持续满载**（gpu 独占 9.92 核）。
- 代价同时体现在交互上：帧率 12.4fps（DOM 59.9），掉帧 98.1%（DOM 0.14%），
  帧 p95 100.1ms（DOM 16.7ms）。**每帧全树成本 812.6ms vs DOM 32.3ms（25×）**。
- 页内 Task「每帧只要 4.71ms」是真的，但它对应的是 5 倍少的帧：
  省下来的主线程时间，是**被 gpu-process 卡住换来的**，不是被优化掉的。

### 2. DOM 与 WebGL 的全进程树 CPU 谁更低、差多少？

**DOM 低得多。**

| | DOM | WebGL | 倍数 |
|---|---|---|---|
| S1/off 全树 CPU-s | 116.15 | 602.93 | WebGL 5.19× |
| S1/stream 全树 CPU-s | 135.82 | 556.41 | WebGL 4.10× |
| 页内 Task（误导口径） | 27.6 / 42.5 | 3.49 / 3.81 | WebGL 0.13× / 0.09× |

按核数讲：DOM 约 **1.94 核**，WebGL 约 **10.05 核**（60s 窗口均值）。
**页内口径与全树口径给出方向相反的结论** —— 这就是旧结论错的机制。

### 3. `a1e74154` 之后 S4 的 deco 退化还成立吗？

**仍然成立，量级几乎没变。**

| 口径 | 旧报告 | 本轮（a1e74154 之后） |
|---|---|---|
| DOM 页内 Task 早期→满 | 217.6 → 1007.7ms（4.63×） | 266.8 → **1182.4ms（4.43×）** |
| DOM 满−早期 绝对增量 | +790.1ms | **+915.6ms** |
| DOM `decoOnly` 净高亮增量（页内） | 7.49× | **7.77×** |
| DOM 全树 CPU 早期→满 | — | 0.82 → 3.29 CPU-s（4.01×；按秒率 0.59→1.41/s = 2.4×） |
| DOM `decoOnly` 净高亮增量（全树） | — | **11.00×** |
| WebGL 页内 Task 早期→满 | 148.5 → 443.5ms（2.99×） | 201 → 455.8ms（2.27×） |

### 3.1 r2 复测（bundle 00:11:31，S4-only 独立 launch）

| renderer | 页内 Task 早期→满 | 页内倍数 | 全树 早期→满 | 按秒率 | C4-3 判据（full ≤ 2× early） |
|---|---|---|---|---|---|
| DOM/deco | 195.0 → 749.5ms | **3.84×** | 0.79 → 2.16 CPU-s | 0.60→1.14/s（1.9×） | **FAIL**（749.5 > 390） |
| WebGL/deco | 191.9 → 382.7ms | 1.99× | 7.76 → 11.42 CPU-s | 4.97→6.84/s（1.4×） | PASS（382.7 ≤ 383.8，压线） |

两轮（23:14 / 00:11 两个 bundle）DOM 档分别是 4.43× 与 3.84×，都在 4 倍量级，
**deco 满足「退化仍在」且在 r2 上依然触发 C4-3 门禁失败**。
WebGL 档 r2 的页内倍数掉到 1.99× 但绝对值仍在涨，且它压线通过 —— 说明**该门禁在 WebGL 上几乎无判别力**，
这一点和「deco 的成本主要是 renderer 侧的 Layout/Recalc，被 gpu 的巨量基线稀释」一致。

结论：a1e74154 修的是「已 trim 的 marker 回收」，**没有触到满缓冲 churn 的成本本体**；
deco 在满缓冲追加时仍然是 4~5 倍的页内 Task、11 倍的净高亮增量。
另外两个可对照的事实：同一场景 `off` 是 0.72×、`stream` 是 0.65×（满缓冲反而更省），
说明「满缓冲 → 变慢」这件事**只有 deco 有**，不是写驱动的共性成本。
WebGL 上 deco 的全树增量被 gpu 的巨量基线淹没（5.33→5.81/s，1.09×），
所以**用 WebGL 去看 deco 退化会看不见** —— 判据必须留在 DOM 上。

## 附带发现

1. **内存也是搬家，不是省**：WebGL renderer RSS 236.5MB（DOM 343.6），
   但 gpu-process 268.3MB（DOM 80.9）；全树峰值 1399 vs 1324.7MB —— 基本持平。
2. **`--disable-gpu` 下依然有 gpu-process**（软件合成/Skia），DOM 档它稳定吃
   28.27 CPU-s/60s ≈ 0.47 核。任何只看 renderer 的预算都会漏掉这 24%。
3. **页内 Task 只占全树 CPU 的 1/4~1/3**（DOM：27.6/116.15 = 24%；stream 31%）。
   差额在 raster worker / compositor / GC / gpu / Xvfb 上。
   所以「页内 Task 降 X%」不能翻译成「整机 CPU 降 X%」。
4. 旧报告 DOM/off 页内 Task 23.0s，本轮 27.6s（+20%）。两轮都是同机同参数独立启动，
   这属于**运行间波动**（本轮每 combo 单独 launch、旧报告一次 launch 跑 6 个场景），
   判定「deco 退化是否仍在」时用的倍数（4.43× vs 4.63×、decoOnly 7.77× vs 7.49×）
   在波动范围内一致。

## 采样自检闸（防止「空壳 procTree」蒙混过关）

探针在 `main()` 里启动后 3s 内做一次硬自检，写进 `meta.samplerSelfCheck`：

- 必须 `enabled === true`（拿到 PGID）、窗口 `ok === true`、`samples > 0`；
- 进程数 ≥ 2，且必须同时出现 `browser` 与 `renderer`；
- **WebGL 轮必须出现 `gpu-process`**；
- 任一条不满足 → 该轮判无效：写一份 `invalid: true` 的最小 JSON（含 `invalidReason`、
  `selfCheck.problems`、bundle mtime）后**退出码 3**，绝不产出「场景跑完、但没有进程树数据」的假报告。

DOM 轮（`--disable-gpu`）若确实没有 gpu-process，则 `meta.samplerSelfCheck.gpuProcessNote`
写明原因、表里 gpu 列记 `n/a`；本轮实测 DOM 轮**有** gpu-process（软件合成/Skia，28.27 CPU-s），
所以这一列在四个格子里都有值。

## 局限（必须一起读）

- **WebGL 走的是 SwiftShader 软件栅格化**（`--use-gl=angle --use-angle=swiftshader`）。
  上面「WebGL 贵 5 倍」只对**软件 WebGL** 成立；真 GPU 上栅格化不占 CPU，
  结论会反过来。但旧结论同样是在 SwiftShader 下测的，所以「旧结论错了」这一判断
  不受影响 —— 错的是口径，不是环境。
- 一 combo 一 launch（避免前一个 track 的 tab 残留污染分母），但 S1 之后仍会接着跑 S4，
  S4 的窗口在 S1 结束之后，两者不重叠。
- 采样 1s、窗口边界由 mark 强制补采对齐；两次采样之间生灭的短命进程会被漏掉
  （本场景无此类进程）。进程退出后最后 ≤1s 的 CPU 无法回收。
- 并发实例是**硬约束**：本轮第一遍有 3 组被 eng-stream-opt 的实例撞上
  （`foreignMax=2`），已整组重跑；报告里 `foreignMax` 是自证字段，非 0 一律不可用。
