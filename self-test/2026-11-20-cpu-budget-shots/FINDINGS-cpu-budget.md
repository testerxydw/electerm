# 进程树 CPU 预算：WebGL 的「省」是不是搬到 gpu-process

日期：2026-11-21 00:07–00:15（独占窗口，单实例）
机器：16 核 Linux / xvfb 1600×1000×24 / bundle `work/app`（已含 a1e74154 + eng-stream-opt 未提交改动，默认全关）
产物：`stress-{dom,webgl}-full-{off,stream,deco}.json`（6 份，全部 `foreignMax=0`）、`cpu-budget-table.md`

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

| renderer | track | 页内 Task | **全树 CPU** | 其中 gpu | renderer | xvfb | 峰值 RSS | 帧数 | fps | 掉帧% | 帧 p95 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| DOM | off | 27.6s | **116.15** | 28.27 | 84.03 | 2.42 | 1324.7MB | 3595 | 59.9 | 0.14 | 16.7ms |
| DOM | stream | 42.53s | **135.82** | 26.85 | 104.60 | 3.26 | 1425.9MB | 3563 | 59.3 | 0.98 | 16.7ms |
| WebGL | off | 3.49s | **602.93** | 595.31 | 4.80 | 2.37 | 1399.0MB | 742 | 12.4 | **98.11** | 100.1ms |
| WebGL | stream | 3.81s | **556.41** | 548.42 | 5.06 | 2.47 | 1414.2MB | 710 | 11.8 | **98.87** | 133.3ms |

（全树 CPU 单位 CPU-seconds；60s 窗口 → 除以 60 即「持续占用几个核」）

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
