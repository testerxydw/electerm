# 进程树 CPU 预算（self-test/2026-11-20-cpu-budget-shots）

## 溯源：bundle mtime 与采样自检闸

| renderer | track | 来源 | bundle newest js | mtime | 晚于 a1e74154 | 自检 | samples | 进程数 | gpu-process |
|---|---|---|---|---|---|---|---|---|---|
| dom | off | r2 | worker-5.11.8.js | 2026-11-20 16:11:31Z | 是 | PASS | 4 | 12 | 有 |
| dom | stream | r2 | worker-5.11.8.js | 2026-11-20 16:11:31Z | 是 | PASS | 4 | 12 | 有 |
| dom | deco | r2 | electerm-5.11.8.js | 2026-11-20 16:11:31Z | 是 | PASS | 4 | 12 | 有 |
| webgl | off | r2 | worker-5.11.8.js | 2026-11-20 16:11:31Z | 是 | PASS | 4 | 12 | 有 |
| webgl | stream | r2 | worker-5.11.8.js | 2026-11-20 16:11:31Z | 是 | PASS | 4 | 12 | 有 |
| webgl | deco | r2 | electerm-5.11.8.js | 2026-11-20 16:11:31Z | 是 | PASS | 4 | 12 | 有 |

> 说明：`worker-*.js` 与 `electerm-*.js` 属同一次构建（前者的 mtime 同样是 00:11:31）；
> 早期探针版本按「最新 mtime」取到了 worker chunk，加了主 bundle 优先后才显示 electerm。两者构建时间一致，不影响溯源。

## 重复性对照（同 bundle 第二次独立 launch，S1 只有 60s 窗口）

| renderer | track | r1 全树 CPU-s | r2 全树 CPU-s | 差 | r1 gpu | r2 gpu | r2 bundle mtime |
|---|---|---|---|---|---|---|---|
| dom | off | 116.15 | 109.74 | -5.52% | 28.27 | 26.17 | 2026-11-20T16:11:31.591Z |
| dom | stream | 135.82 | 138.15 | 1.72% | 26.85 | 25.48 | 2026-11-20T16:11:31.591Z |
| webgl | off | 602.93 | 502.24 | -16.7% | 595.31 | 494.52 | 2026-11-20T16:11:31.591Z |
| webgl | stream | 556.41 | 496.32 | -10.8% | 548.42 | 488.06 | 2026-11-20T16:11:31.591Z |

## S1：200 行/s × 60s，scrollback=10000（页面内 Task 只含渲染主线程；全树含 gpu-process/Xvfb）

| renderer | track | 窗口 | 页内 Task(s) | 全树 CPU-s | 其中 gpu | renderer | browser | app-node | xvfb | 峰值RSS(MB) | RSS renderer | RSS gpu | 帧数 | fps | 掉帧 | 掉帧% | 帧p95(ms) | 页内Task/帧(ms) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| dom | off | 60.04s | 27.6 | 116.15 | 28.27 | 84.03 | 1.23 | 0.19 | 2.42 | 1324.7 | 343.6 | 80.9 | 3595 | 59.88 | 5 | 0.14 | 16.7 | 7.68 |
| dom | stream | 60.07s | 42.53 | 135.82 | 26.85 | 104.6 | 0.89 | 0.22 | 3.26 | 1425.9 | 448.5 | 80.7 | 3563 | 59.31 | 35 | 0.98 | 16.7 | 11.94 |
| webgl | off | 60.03s | 3.49 | 602.93 | 595.31 | 4.8 | 0.28 | 0.16 | 2.37 | 1399 | 236.5 | 268.3 | 742 | 12.36 | 728 | 98.11 | 100.1 | 4.71 |
| webgl | stream | 60.03s | 3.81 | 556.41 | 548.42 | 5.06 | 0.28 | 0.17 | 2.47 | 1414.2 | 242.2 | 277.4 | 710 | 11.83 | 702 | 98.87 | 133.3 | 5.37 |

## S4：满缓冲追加 vs 未满缓冲追加（2000 行 / 1.2s settle）

> 本表数字来自 r1（bundle 构建于 23:14）；r2（bundle 00:11:31）对 deco 档的复测见 `FINDINGS-cpu-budget.md` §3.1。

| renderer | track | 页内Task 早期(ms) | 满(ms) | 页内倍数 | 全树 早期(s) | 满(s) | 全树倍数 | gpu 早期 | gpu 满 | 峰值RSS(MB) | 掉帧 早期→满 | 帧p95 早期→满 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| dom | off | 126.5 | 91.6 | 0.72× | 0.55 | 0.32 | 0.58× | 0.09 | 0.07 | 1216.9 | 1→0 | 16.8→16.7 |
| dom | stream | 188.3 | 122.7 | 0.65× | 0.7 | 0.4 | 0.57× | 0.1 | 0.08 | 1243.9 | 3→2 | 16.8→16.8 |
| dom | deco | 266.8 | 1182.4 | 4.43× | 0.82 | 3.29 | 4.01× | 0.09 | 0.5 | 1408 | 4→24 | 33.3→33.4 |
| webgl | off | 173.6 | 124.5 | 0.72× | 7.2 | 10.63 | 1.48× | 6.84 | 10.26 | 1341.1 | 5→8 | 116.7→116.7 |
| webgl | stream | 168.9 | 111.6 | 0.66× | 5.87 | 8.92 | 1.52× | 5.52 | 8.75 | 1328.4 | 5→8 | 133.4→133.4 |
| webgl | deco | 201 | 455.8 | 2.27× | 8.31 | 10.29 | 1.24× | 7.94 | 9.74 | 1464 | 6→9 | 133.4→133.4 |

## 新旧口径对照 A：S1 页内 Task vs 全树 CPU（旧报告同机同参数、a1e74154 前后）

| renderer | track | 旧 页内Task(s) | 新 页内Task(s) | 新 全树CPU-s | 全树/页内 倍数 | 旧 帧数 | 新 帧数 | 旧 fps | 新 fps |
|---|---|---|---|---|---|---|---|---|---|
| dom | off | 23 | 27.6 | 116.15 | 4.21× | 3597 | 3595 | 59.95 | 59.88 |
| dom | stream | 39.5 | 42.53 | 135.82 | 3.19× | 3565 | 3563 | 59.42 | 59.31 |
| webgl | off | 3.89 | 3.49 | 602.93 | 172.61× | 708 | 742 | 11.8 | 12.36 |
| webgl | stream | 4.4 | 3.81 | 556.41 | 146.02× | 728 | 710 | 12.13 | 11.83 |

## 新旧口径对照 B：S4 满缓冲追加的 deco 退化

| renderer | track | 旧 页内Task 早期→满(ms) | 旧 倍数 | 新 页内Task 早期→满(ms) | 新 页内倍数 | 新 全树 早期→满(s) | 新 全树倍数 |
|---|---|---|---|---|---|---|---|
| dom | off | 92.7→72.6 | 0.78× | 126.5→91.6 | 0.72× | 0.55→0.32 | 0.58× |
| dom | stream | 140.2→104 | 0.74× | 188.3→122.7 | 0.65× | 0.7→0.4 | 0.57× |
| dom | deco | 217.6→1007.7 | 4.63× | 266.8→1182.4 | 4.43× | 0.82→3.29 | 4.01× |
| webgl | off | 156.8→82.8 | 0.53× | 173.6→124.5 | 0.72× | 7.2→10.63 | 1.48× |
| webgl | stream | 175.6→142.3 | 0.81× | 168.9→111.6 | 0.66× | 5.87→8.92 | 1.52× |
| webgl | deco | 148.5→443.5 | 2.99× | 201→455.8 | 2.27× | 8.31→10.29 | 1.24× |

旧报告 decoOnly（页内高亮净成本）：早期 124.9ms → 满 935.1ms，growth 7.49×

```json
{
  "webglGpuShift": {
    "gpuOffCpuS": 595.31,
    "gpuStreamCpuS": 548.42,
    "gpuDelta": -46.89,
    "pageTaskOffS": 3.49,
    "pageTaskStreamS": 3.81,
    "pageTaskDelta": 0.32,
    "treeTotalOff": 602.93,
    "treeTotalStream": 556.41,
    "treeTotalDelta": -46.52
  },
  "domVsWebglOff": {
    "domTreeTotal": 116.15,
    "webglTreeTotal": 602.93,
    "diff": -486.78,
    "domPageTask": 27.6,
    "webglPageTask": 3.49
  },
  "domVsWebglStream": {
    "domTreeTotal": 135.82,
    "webglTreeTotal": 556.41,
    "diff": -420.59
  },
  "s4DecoRegression": {
    "dom": {
      "renderer": "dom",
      "track": "deco",
      "pageEarlyMs": 266.8,
      "pageFullMs": 1182.4,
      "pageRatio": 4.43,
      "treeEarlyS": 0.82,
      "treeFullS": 3.29,
      "treeRatio": 4.01,
      "treeEarlyDurS": 1.38,
      "treeFullDurS": 2.34,
      "gpuEarlyS": 0.09,
      "gpuFullS": 0.5,
      "rssPeakFullMB": 1408,
      "dropsEarly": 4,
      "dropsFull": 24,
      "frameP95Early": 33.3,
      "frameP95Full": 33.4
    },
    "webgl": {
      "renderer": "webgl",
      "track": "deco",
      "pageEarlyMs": 201,
      "pageFullMs": 455.8,
      "pageRatio": 2.27,
      "treeEarlyS": 8.31,
      "treeFullS": 10.29,
      "treeRatio": 1.24,
      "treeEarlyDurS": 1.56,
      "treeFullDurS": 1.77,
      "gpuEarlyS": 7.94,
      "gpuFullS": 9.74,
      "rssPeakFullMB": 1464,
      "dropsEarly": 6,
      "dropsFull": 9,
      "frameP95Early": 133.4,
      "frameP95Full": 133.4
    }
  }
}
```
