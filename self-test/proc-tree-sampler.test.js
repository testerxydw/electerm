#!/usr/bin/env node
/**
 * proc-tree-sampler 的单元测试（node:test，无需浏览器、无需起实例）
 *
 * 重点验证三件容易算错的事：
 *   1. 窗口增量必须「不重不漏」：窗口 [lo, hi] 只累加 (lo, hi] 的采样增量。
 *   2. 进程退出后其 CPU 不会被重复计入，也不被凭空补一笔。
 *   3. 类型分桶与 CPU/内存口径（VmRSS 合计峰值 vs VmHWM）的算术。
 *
 * 运行：node --test self-test/proc-tree-sampler.test.js
 */
'use strict'

const test = require('node:test')
const assert = require('node:assert')
const { ProcTreeSampler, classify, CLK_TCK } = require('./proc-tree-sampler')

// 构造一个不启 timer 的采样器，手工灌 series / marks
const makeSampler = (series, marks) => {
  const s = new ProcTreeSampler({ pgid: 4242, intervalMs: 1000 })
  s.series = series
  s.marks = marks
  return s
}

const rec = (rel, pids, deltas, gone = []) => ({ rel, tag: null, n: Object.keys(pids).length, pids, deltas, gone })

test('窗口只累加 (lo, hi] 的增量，不重不漏', () => {
  // idx0 = mark A；idx1..3 = 窗口内采样
  const series = [
    rec(0, { 1: { type: 'renderer', cpuSec: 0, rssMB: 100, hwmMB: 100 } }, {}),
    rec(1000, { 1: { type: 'renderer', cpuSec: 1, rssMB: 120, hwmMB: 130 } }, { 1: { type: 'renderer', cpu: 1 } }),
    rec(2000, {
      1: { type: 'renderer', cpuSec: 1.2, rssMB: 110, hwmMB: 140 },
      2: { type: 'gpu', cpuSec: 0.5, rssMB: 80, hwmMB: 90 }
    }, { 1: { type: 'renderer', cpu: 0.2 }, 2: { type: 'gpu', cpu: 0.5 } }),
    rec(3000, {
      1: { type: 'renderer', cpuSec: 1.5, rssMB: 90, hwmMB: 150 },
      2: { type: 'gpu', cpuSec: 0.6, rssMB: 82, hwmMB: 92 }
    }, { 1: { type: 'renderer', cpu: 0.3 }, 2: { type: 'gpu', cpu: 0.1 } })
  ]
  const s = makeSampler(series, [
    { name: 'A', ts: 0, rel: 0, idx: 0 },
    { name: 'B', ts: 3000, rel: 3000, idx: 3 }
  ])
  const w = s.window('A', 'B')
  assert.equal(w.ok, true)
  assert.equal(w.durS, 3)
  assert.equal(w.samples, 3)
  // renderer 1 + 0.2 + 0.3 = 1.5；gpu 0.5 + 0.1 = 0.6
  assert.equal(w.cpuSeconds.byType.renderer, 1.5)
  assert.equal(w.cpuSeconds.byType['gpu-process'], 0.6)
  assert.equal(w.cpuSeconds.total, 2.1)
  // electron 口径含 browser/gpu/renderer/utility/zygote/app-node
  assert.equal(w.cpuSeconds.electron, 2.1)
  // RSS 峰值 = 每拍各类型合计的最大值（renderer 120 → 110 → 90 取 120）
  assert.equal(w.rssPeakMB.renderer, 120)
  assert.equal(w.rssPeakMB['gpu-process'], 82)
  assert.equal(w.rssPeakTotalMB, 202)
  // VmHWM 是单进程峰值：取最大，不做同类求和
  assert.equal(w.hwmMaxMB.renderer, 150)
  assert.equal(w.hwmMaxMB['gpu-process'], 92)
})

test('mark 缺失时返回 ok:false，绝不返回 0 冒充「没有成本」', () => {
  const s = makeSampler([], [])
  const w = s.window('nope-a', 'nope-b')
  assert.equal(w.ok, false)
  assert.match(String(w.why), /mark 缺失/)
})

test('窗口边界乱序（to 在 from 之前）也能正确归一', () => {
  const series = [
    rec(0, { 1: { type: 'renderer', cpuSec: 0, rssMB: 0, hwmMB: 0 } }, {}),
    rec(1000, { 1: { type: 'renderer', cpuSec: 2, rssMB: 0, hwmMB: 0 } }, { 1: { type: 'renderer', cpu: 2 } })
  ]
  const s = makeSampler(series, [
    { name: 'A', ts: 0, rel: 0, idx: 0 },
    { name: 'B', ts: 1000, rel: 1000, idx: 1 }
  ])
  assert.equal(s.window('B', 'A').cpuSeconds.total, 2)
})

test('进程退出后不重复计入（deltas 里没有它就没有增量）', () => {
  const series = [
    rec(0, { 7: { type: 'renderer', cpuSec: 0, rssMB: 10, hwmMB: 10 } }, {}),
    rec(1000, { 7: { type: 'renderer', cpuSec: 1, rssMB: 10, hwmMB: 10 } }, { 7: { type: 'renderer', cpu: 1 } }),
    // 7 在这一拍已经退出：deltas 只剩 8，gone 记录 7
    rec(2000, { 8: { type: 'utility', cpuSec: 0.3, rssMB: 5, hwmMB: 5 } }, { 8: { type: 'utility', cpu: 0.3 } }, ['7'])
  ]
  const s = makeSampler(series, [
    { name: 'A', ts: 0, rel: 0, idx: 0 },
    { name: 'B', ts: 2000, rel: 2000, idx: 2 }
  ])
  const w = s.window('A', 'B')
  assert.equal(w.cpuSeconds.byType.renderer, 1)
  assert.equal(w.cpuSeconds.byType.utility, 0.3)
  assert.equal(w.cpuSeconds.total, 1.3)
  // 7 在窗口内出现过，仍应记在 pids 里（可追溯它是哪个桶）
  assert.equal(w.pids['7'], 'renderer')
})

test('同一类型多进程要相加（zygote 有两个是常态）', () => {
  const series = [
    rec(0, { 1: { type: 'zygote', cpuSec: 0, rssMB: 0, hwmMB: 0 } }, {}),
    rec(1000, {
      1: { type: 'zygote', cpuSec: 0.1, rssMB: 56, hwmMB: 56 },
      2: { type: 'zygote', cpuSec: 0.2, rssMB: 57, hwmMB: 58 }
    }, { 1: { type: 'zygote', cpu: 0.1 }, 2: { type: 'zygote', cpu: 0.2 } })
  ]
  const s = makeSampler(series, [
    { name: 'A', ts: 0, rel: 0, idx: 0 },
    { name: 'B', ts: 1000, rel: 1000, idx: 1 }
  ])
  const w = s.window('A', 'B')
  assert.equal(w.cpuSeconds.byType.zygote, 0.3)
  assert.equal(w.rssPeakMB.zygote, 113)
  assert.equal(w.hwmMaxMB.zygote, 58) // 单进程峰值取最大
})

test('CLK_TCK 必须是正整数（tick→ms 换算的分母）', () => {
  assert.ok(Number.isInteger(CLK_TCK) && CLK_TCK > 0)
})

test('进程类型分类：本机实测的 7 种 cmdline 都要落对桶', () => {
  const cases = [
    ['/x/node_modules/electron/dist/electron --no-sandbox --disable-gpu /x/work/app/app.js', 'browser'],
    ['/x/node_modules/electron/dist/electron /x/work/app/server/server.js', 'app-node'],
    ['/x/node_modules/electron/dist/electron /x/work/app/server/session-server.js', 'app-node'],
    ['electron --type=renderer --renderer-client-id=4', 'renderer'],
    ['electron --type=gpu-process --gpu-preferences=abc', 'gpu'],
    ['electron --type=utility --utility-sub-type=network.mojom.NetworkService', 'utility'],
    ['electron --type=zygote --no-zygote-sandbox', 'zygote'],
    ['Xvfb :99 -screen 0 1600x1000x24', 'xvfb'],
    ['/bin/sh /usr/bin/xvfb-run -a env electron /x/work/app/app.js', 'wrapper'],
    ['bash --login -s', 'pty-shell'],
    ['node /x/self-test/highlight-track-stress-cdp-probe.js 1 2 dom full', 'probe']
  ]
  for (const [cmd, want] of cases) {
    assert.equal(classify(cmd), want, cmd)
  }
})

test('空 cmdline / 无关进程不误判成 electron', () => {
  assert.equal(classify(''), 'other')
  assert.equal(classify('bash -c sleep 1'), 'other')
})
