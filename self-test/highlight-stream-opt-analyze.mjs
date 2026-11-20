/**
 * 汇总 stream 轨 A/B 的 S1 结果：逐组读 stress-dom-full-<suffix>.json，
 * 输出「stream − off」的高亮增量表 + addon 侧自计时 + 帧/掉帧 + 生效开关。
 *
 * 用法：node self-test/highlight-stream-opt-analyze.mjs <shot-dir> <suffix1,suffix2,...>
 */

import fs from 'node:fs'
import path from 'node:path'

const SHOT_DIR = process.argv[2] || 'self-test/2026-11-20-stream-opt-shots'
const SUFFIXES = (process.argv[3] || 'ctl1,merge,reset,cache,fast,pref,allon,ctl2').split(',')

const KEYS = ['TaskDuration', 'ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration']

const sumCpu = (phases) => {
  const o = {}
  for (const k of KEYS) {
    o[k] = Number(phases.reduce((s, p) => s + ((p.cpuMs && p.cpuMs[k]) || 0), 0).toFixed(1))
  }
  return o
}

const load = (suffix) => {
  const f = path.join(SHOT_DIR, `stress-dom-full-${suffix}.json`)
  if (!fs.existsSync(f)) return null
  return JSON.parse(fs.readFileSync(f, 'utf8'))
}

const rows = []
for (const s of SUFFIXES) {
  const rep = load(s)
  if (!rep) {
    rows.push({ suffix: s, missing: true })
    continue
  }
  const stream = rep.data['S1/stream']
  const off = rep.data['S1/off']
  if (!stream || !off) {
    rows.push({ suffix: s, missing: true })
    continue
  }
  const sSum = sumCpu(stream.phases)
  const oSum = sumCpu(off.phases)
  const delta = {}
  for (const k of KEYS) delta[k] = Number((sSum[k] - oSum[k]).toFixed(1))

  const wStats = stream.phases.map(p => p.trackStats).filter(x => x && x.kind === 'stream')
  const addonMs = Number(wStats.reduce((a, x) => a + (x.writeMsSum || 0), 0).toFixed(1))
  const writes = wStats.reduce((a, x) => a + (x.writes || 0), 0)
  const lines = wStats.reduce((a, x) => a + (x.linesSum || 0), 0)
  const drops = [...stream.phases, ...stream.tail].reduce((a, p) => a + ((p.obs && p.obs.drops) || 0), 0)
  const lt = [...stream.phases, ...stream.tail].reduce((a, p) => a + ((p.obs && p.obs.lt) || 0), 0)
  const p95 = [...stream.phases].map(p => p.obs && p.obs.frameP95).filter(v => v > 0)
  rows.push({
    suffix: s,
    opts: stream.streamOpts,
    stream: sSum,
    off: oSum,
    delta,
    addonMs,
    writes,
    lines,
    addonUsPerWrite: writes ? Number((addonMs / writes * 1000).toFixed(1)) : null,
    drops,
    longtasks: lt,
    frameP95: p95.length ? Math.max(...p95) : null,
    written: stream.phases[stream.phases.length - 1].written,
    bufLen: stream.phases[stream.phases.length - 1].mem.bufLen,
    heapEnd: stream.afterTail ? stream.afterTail.heap : null
  })
}

const fmt = (n) => (n === null || n === undefined ? '-' : String(n))
const enabledFlags = (o) => o
  ? Object.entries(o).filter(([, v]) => v).map(([k]) => k).join('+') || '（全关）'
  : '-'

console.log('| 组 | 生效开关 | stream Task | off Task | 增量 Task | 增量 Script | 增量 Layout | 增量 Recalc | addon 自计时 | µs/写 | 掉帧 | longtask | 帧 p95 | 已写行 |')
console.log('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
const base = rows.find(r => r.suffix === 'ctl1' && !r.missing)
for (const r of rows) {
  if (r.missing) {
    console.log(`| ${r.suffix} | 缺报告 | - | - | - | - | - | - | - | - | - | - | - | - |`)
    continue
  }
  const rel = base ? ` (${(r.delta.TaskDuration - base.delta.TaskDuration >= 0 ? '+' : '')}${(r.delta.TaskDuration - base.delta.TaskDuration).toFixed(1)})` : ''
  console.log(`| ${r.suffix} | ${enabledFlags(r.opts)} | ${(r.stream.TaskDuration / 1000).toFixed(2)}s | ${(r.off.TaskDuration / 1000).toFixed(2)}s | **${(r.delta.TaskDuration / 1000).toFixed(2)}s**${rel} | ${(r.delta.ScriptDuration / 1000).toFixed(2)}s | ${(r.delta.LayoutDuration / 1000).toFixed(2)}s | ${(r.delta.RecalcStyleDuration / 1000).toFixed(2)}s | ${r.addonMs}ms | ${fmt(r.addonUsPerWrite)} | ${r.drops} | ${r.longtasks} | ${fmt(r.frameP95)} | ${r.written} |`)
}

console.log('\n明细（JSON）：')
for (const r of rows) {
  console.log('  ' + JSON.stringify(r))
}
