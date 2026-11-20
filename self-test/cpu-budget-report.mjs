#!/usr/bin/env node
/**
 * CPU 预算表：把 run-cpu-budget-matrix.sh 产出的 6 份报告聚成一张表。
 *
 * 口径说明（重要）：
 *   - 「页内 Task」= CDP Performance.getMetrics 的 TaskDuration 增量累计，
 *     只含**渲染进程主线程**。WebGL 的 SwiftShader 栅格化在 gpu-process、
 *     合成在 viz 线程，页内指标看不见这部分。
 *   - 「全树 CPU」= /proc 里整棵 electron 树（browser/gpu/renderer/utility/
 *     zygote/app-node）+ Xvfb 的 utime+stime 增量，按 CPU-seconds 计。
 *     多线程渲染进程会明显高于页内 Task（raster worker / compositor / GC 线程）。
 *   - 「峰值 RSS」= 窗口内各类型**合计** RSS 的最大值那一拍；跨类型相加是上界
 *     （不是同一时刻的合计峰值），并列给出 hwmSumMB（各进程 VmHWM 之和）供参考。
 *
 * 用法：node self-test/cpu-budget-report.mjs [shot-dir]
 */
import fs from 'node:fs'
import path from 'node:path'

const SHOT_DIR = process.argv[2] || 'self-test/2026-11-20-cpu-budget-shots'
// 旧口径报告（只读）：用于「a1e74154 之后 deco 退化是否仍成立」的新旧对照
const OLD_DIR = process.argv[3] || 'self-test/2026-11-20-highlight-stress-shots'
// 重复性对照轮（同 bundle 第二次独立测量），缺省 shots/repeat-r2，不存在就跳过
const REPEAT_DIR = process.argv[4] || path.join(SHOT_DIR, 'repeat-r2')
const RENDERERS = ['dom', 'webgl']
const TRACKS = ['off', 'stream', 'deco']

const load = (r, t) => {
  const f = path.join(SHOT_DIR, `stress-${r}-full-${t}.json`)
  if (!fs.existsSync(f)) return null
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'))
  } catch (e) {
    return null
  }
}

const r1 = n => (Number.isFinite(n) ? Number(n.toFixed(1)) : 'n/a')
const r2 = n => (Number.isFinite(n) ? Number(n.toFixed(2)) : 'n/a')

const median = arr => {
  const a = arr.filter(x => Number.isFinite(x)).sort((x, y) => x - y)
  if (!a.length) return null
  const m = Math.floor(a.length / 2)
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2
}

// ---- S1：60s 持续输出窗口 ----
const s1Row = (r, t) => {
  const rep = load(r, t)
  const d = rep && rep.data[`S1/${t}`]
  if (!d) return null
  const phases = d.phases || []
  const taskMs = phases.reduce((s, x) => s + ((x.cpuMs && x.cpuMs.TaskDuration) || 0), 0)
  const scriptMs = phases.reduce((s, x) => s + ((x.cpuMs && x.cpuMs.ScriptDuration) || 0), 0)
  const layoutMs = phases.reduce((s, x) => s + ((x.cpuMs && x.cpuMs.LayoutDuration) || 0), 0)
  const recalcMs = phases.reduce((s, x) => s + ((x.cpuMs && x.cpuMs.RecalcStyleDuration) || 0), 0)
  const frames = phases.reduce((s, x) => s + ((x.obs && x.obs.frames) || 0), 0)
  const drops = phases.reduce((s, x) => s + ((x.obs && x.obs.drops) || 0), 0)
  const lt = phases.reduce((s, x) => s + ((x.obs && x.obs.lt) || 0), 0)
  const w = d.procTree && d.procTree.write
  const tree = w && w.ok ? w : null
  return {
    renderer: r,
    track: t,
    durS: tree ? tree.durS : null,
    page: { taskMs: r1(taskMs), scriptMs: r1(scriptMs), layoutMs: r1(layoutMs), recalcMs: r1(recalcMs) },
    tree: tree
      ? {
          totalCpuS: r2(tree.cpuSeconds.total),
          electronCpuS: r2(tree.cpuSeconds.electron),
          gpu: tree.cpuSeconds.byType['gpu-process'] === undefined ? 'n/a' : r2(tree.cpuSeconds.byType['gpu-process']),
          electron: r2(tree.cpuSeconds.electron),
          renderer: r2(tree.cpuSeconds.byType.renderer || 0),
          browser: r2(tree.cpuSeconds.byType.browser || 0),
          utility: r2(tree.cpuSeconds.byType.utility || 0),
          appNode: r2(tree.cpuSeconds.byType['app-node'] || 0),
          xvfb: r2(tree.cpuSeconds.byType.xvfb || 0),
          rssPeakTotalMB: r1(tree.rssPeakTotalMB),
          rssPeak: {
            browser: r1(tree.rssPeakMB.browser || 0),
            gpu: r1(tree.rssPeakMB['gpu-process'] || 0),
            renderer: r1(tree.rssPeakMB.renderer || 0),
            utility: r1(tree.rssPeakMB.utility || 0)
          }
        }
      : null,
    frames,
    drops,
    dropPct: frames ? r2((drops / frames) * 100) : null,
    frameP95: r1(median(phases.map(x => x.obs && x.obs.frameP95))),
    fps: tree && tree.durS ? r2(frames / tree.durS) : null,
    pageTaskPerFrameMs: frames ? r2(taskMs / frames) : null,
    longtasks: lt,
    logCompleteness: d.phases && d.phases.length ? r2(d.phases[d.phases.length - 1].written / (d.writePhase ? d.writePhase.requested : 1) * 100) : null,
    written: d.writePhase ? d.writePhase.requested : null,
    scrollback: d.config ? d.config.scrollback : null
  }
}

// ---- S4：满缓冲追加 vs 未满缓冲追加 ----
const s4Row = (r, t) => {
  const rep = load(r, t)
  const d = rep && rep.data[`S4/${t}`]
  if (!d || !d.appendEarly || !d.appendFull) return null
  const pe = d.appendEarly.cpuMs.TaskDuration
  const pf = d.appendFull.cpuMs.TaskDuration
  const pt = d.procTree || {}
  const early = pt.early && pt.early.ok ? pt.early : null
  const full = pt.full && pt.full.ok ? pt.full : null
  return {
    renderer: r,
    track: t,
    pageEarlyMs: r1(pe),
    pageFullMs: r1(pf),
    pageRatio: pe > 0 ? r2(pf / pe) : 'n/a',
    treeEarlyS: early ? r2(early.cpuSeconds.total) : 'n/a',
    treeFullS: full ? r2(full.cpuSeconds.total) : 'n/a',
    treeRatio: early && full && early.cpuSeconds.total > 0 ? r2(full.cpuSeconds.total / early.cpuSeconds.total) : 'n/a',
    treeEarlyDurS: early ? early.durS : 'n/a',
    treeFullDurS: full ? full.durS : 'n/a',
    gpuEarlyS: early ? r2(early.cpuSeconds.byType['gpu-process'] || 0) : 'n/a',
    gpuFullS: full ? r2(full.cpuSeconds.byType['gpu-process'] || 0) : 'n/a',
    rssPeakFullMB: full ? r1(full.rssPeakTotalMB) : 'n/a',
    dropsEarly: d.appendEarly.obs ? d.appendEarly.obs.drops : null,
    dropsFull: d.appendFull.obs ? d.appendFull.obs.drops : null,
    frameP95Early: d.appendEarly.obs ? r1(d.appendEarly.obs.frameP95) : null,
    frameP95Full: d.appendFull.obs ? r1(d.appendFull.obs.frameP95) : null
  }
}

const s1 = []
const s4 = []
for (const r of RENDERERS) {
  for (const t of TRACKS) {
    const a = s1Row(r, t)
    if (a) s1.push(a)
    const b = s4Row(r, t)
    if (b) s4.push(b)
  }
}

// ---- 旧口径报告（一次 launch 跑完三档的旧结构） ----
const loadOld = r => {
  const f = path.join(OLD_DIR, `stress-${r}-full.json`)
  if (!fs.existsSync(f)) return null
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'))
  } catch (e) {
    return null
  }
}
const oldRows = {}
for (const r of RENDERERS) {
  const j = loadOld(r)
  if (!j) continue
  const dec = j.data && j.data.decomposition
  if (!dec) continue
  oldRows[r] = {
    date: j.meta.date,
    s1: dec.s1 || {},
    s4: dec.s4 || {},
    s4DecoOnly: dec.s4.decoOnly || null
  }
}

const md = []
md.push(`# 进程树 CPU 预算（${SHOT_DIR}）`)
md.push('')
// ---- 溯源表：bundle mtime + 采样自检（结论必须能追溯到哪个 bundle） ----
md.push('## 溯源：bundle mtime 与采样自检闸')
md.push('')
md.push('| renderer | track | 来源 | bundle newest js | mtime | 晚于 a1e74154 | 自检 | samples | 进程数 | gpu-process |')
md.push('|---|---|---|---|---|---|---|---|---|---|')
for (const r of RENDERERS) {
  for (const t of TRACKS) {
    let src = 'r1'
    let rep = load(r, t)
    let rp = null
    const rf = path.join(REPEAT_DIR, `stress-${r}-full-${t}.json`)
    if (fs.existsSync(rf)) { try { rp = JSON.parse(fs.readFileSync(rf, 'utf8')) } catch (e) {} }
    // r1 报告可能是「加字段之前」产出的：那样就看重复轮的溯源信息，并标明来源
    if ((!rep || !rep.meta || !rep.meta.bundle) && rp) { rep = rp; src = 'r2' }
    if (!rep) continue
    const b = (rep.meta && rep.meta.bundle) || {}
    const sc = (rep.meta && rep.meta.samplerSelfCheck) || {}
    const nb = b.newestBundleJs || {}
    const missing = !b.newestBundleJs && !sc.ok
    md.push(`| ${r} | ${t} | ${src}${missing ? '（探针加字段前产出）' : ''} | ${nb.file ? nb.file.split('/').pop() : 'n/a'} | ${nb.mtime ? nb.mtime.replace('T', ' ').slice(0, 19) + 'Z' : 'n/a'} | ${b.bundleAfterRef ? '是' : '否'} | ${sc.ok ? 'PASS' : (missing ? '未记录' : 'FAIL')} | ${sc.samples ?? 'n/a'} | ${sc.pidCount ?? 'n/a'} | ${sc.hasGpuProcess ? '有' : (missing ? '未记录' : '无（记 n/a）')} |`)
  }
}
md.push('')
md.push('> 说明：`worker-*.js` 与 `electerm-*.js` 属同一次构建（前者的 mtime 同样是 00:11:31）；')
md.push('> 早期探针版本按「最新 mtime」取到了 worker chunk，加了主 bundle 优先后才显示 electerm。两者构建时间一致，不影响溯源。')
md.push('')

// ---- 重复性对照（同 bundle 第二次独立测量） ----
const repeatRows = []
for (const r of RENDERERS) {
  for (const t of TRACKS) {
    const f = path.join(REPEAT_DIR, `stress-${r}-full-${t}.json`)
    if (!fs.existsSync(f)) continue
    let j
    try { j = JSON.parse(fs.readFileSync(f, 'utf8')) } catch (e) { continue }
    const w = j.data && j.data.procTree && j.data.procTree.windows[`s1:${t}:write`]
    if (!w || !w.ok) continue
    const a = s1.find(x => x.renderer === r && x.track === t)
    const r1v = a && a.tree ? a.tree.totalCpuS : null
    repeatRows.push({
      renderer: r,
      track: t,
      r1: r1v,
      r2: r2(w.cpuSeconds.total),
      r1gpu: a && a.tree ? a.tree.gpu : null,
      r2gpu: r2(w.cpuSeconds.byType['gpu-process'] ?? 0),
      deltaPct: r1v ? r2(((w.cpuSeconds.total - r1v) / r1v) * 100) : null,
      r2Bundle: (j.meta.bundle && j.meta.bundle.newestBundleJs && j.meta.bundle.newestBundleJs.mtime) || 'n/a'
    })
  }
}
if (repeatRows.length) {
  md.push('## 重复性对照（同 bundle 第二次独立 launch，S1 只有 60s 窗口）')
  md.push('')
  md.push('| renderer | track | r1 全树 CPU-s | r2 全树 CPU-s | 差 | r1 gpu | r2 gpu | r2 bundle mtime |')
  md.push('|---|---|---|---|---|---|---|---|')
  for (const x of repeatRows) {
    md.push(`| ${x.renderer} | ${x.track} | ${x.r1 ?? 'n/a'} | ${x.r2} | ${x.deltaPct === null ? 'n/a' : x.deltaPct + '%'} | ${x.r1gpu ?? 'n/a'} | ${x.r2gpu} | ${x.r2Bundle} |`)
  }
  md.push('')
}

md.push('## S1：200 行/s × 60s，scrollback=10000（页面内 Task 只含渲染主线程；全树含 gpu-process/Xvfb）')
md.push('')
md.push('| renderer | track | 窗口 | 页内 Task(s) | 全树 CPU-s | 其中 gpu | renderer | browser | app-node | xvfb | 峰值RSS(MB) | RSS renderer | RSS gpu | 帧数 | fps | 掉帧 | 掉帧% | 帧p95(ms) | 页内Task/帧(ms) |')
md.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|')
for (const x of s1) {
  const t = x.tree
  md.push(`| ${x.renderer} | ${x.track} | ${x.durS ?? 'n/a'}s | ${r2(x.page.taskMs / 1000)} | ${t ? t.totalCpuS : 'n/a'} | ${t ? t.gpu : 'n/a'} | ${t ? t.renderer : 'n/a'} | ${t ? t.browser : 'n/a'} | ${t ? t.appNode : 'n/a'} | ${t ? t.xvfb : 'n/a'} | ${t ? t.rssPeakTotalMB : 'n/a'} | ${t ? t.rssPeak.renderer : 'n/a'} | ${t ? t.rssPeak.gpu : 'n/a'} | ${x.frames} | ${x.fps} | ${x.drops} | ${x.dropPct} | ${x.frameP95} | ${x.pageTaskPerFrameMs} |`)
}
md.push('')
md.push('## S4：满缓冲追加 vs 未满缓冲追加（2000 行 / 1.2s settle）')
md.push('')
md.push('> 本表数字来自 r1（bundle 构建于 23:14）；r2（bundle 00:11:31）对 deco 档的复测见 `FINDINGS-cpu-budget.md` §3.1。')
md.push('')
md.push('| renderer | track | 页内Task 早期(ms) | 满(ms) | 页内倍数 | 全树 早期(s) | 满(s) | 全树倍数 | gpu 早期 | gpu 满 | 峰值RSS(MB) | 掉帧 早期→满 | 帧p95 早期→满 |')
md.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|')
for (const x of s4) {
  md.push(`| ${x.renderer} | ${x.track} | ${x.pageEarlyMs} | ${x.pageFullMs} | ${x.pageRatio}× | ${x.treeEarlyS} | ${x.treeFullS} | ${x.treeRatio}× | ${x.gpuEarlyS} | ${x.gpuFullS} | ${x.rssPeakFullMB} | ${x.dropsEarly}→${x.dropsFull} | ${x.frameP95Early}→${x.frameP95Full} |`)
}

md.push('')
md.push('## 新旧口径对照 A：S1 页内 Task vs 全树 CPU（旧报告同机同参数、a1e74154 前后）')
md.push('')
md.push('| renderer | track | 旧 页内Task(s) | 新 页内Task(s) | 新 全树CPU-s | 全树/页内 倍数 | 旧 帧数 | 新 帧数 | 旧 fps | 新 fps |')
md.push('|---|---|---|---|---|---|---|---|---|---|')
for (const x of s1) {
  const o = oldRows[x.renderer] && oldRows[x.renderer].s1[x.track]
  const oldTaskS = o ? r2(o.sum60s.TaskDuration / 1000) : 'n/a'
  const newTaskS = r2(x.page.taskMs / 1000)
  const treeS = x.tree ? x.tree.totalCpuS : null
  const mult = treeS && x.page.taskMs ? r2(treeS / (x.page.taskMs / 1000)) : 'n/a'
  md.push(`| ${x.renderer} | ${x.track} | ${oldTaskS} | ${newTaskS} | ${treeS ?? 'n/a'} | ${mult}× | ${o ? o.frames : 'n/a'} | ${x.frames} | ${o && o.frames ? r2(o.frames / 60) : 'n/a'} | ${x.fps ?? 'n/a'} |`)
}
md.push('')
md.push('## 新旧口径对照 B：S4 满缓冲追加的 deco 退化')
md.push('')
md.push('| renderer | track | 旧 页内Task 早期→满(ms) | 旧 倍数 | 新 页内Task 早期→满(ms) | 新 页内倍数 | 新 全树 早期→满(s) | 新 全树倍数 |')
md.push('|---|---|---|---|---|---|---|---|')
for (const x of s4) {
  const o = oldRows[x.renderer] && oldRows[x.renderer].s4[x.track]
  const oldPair = o ? `${o.taskEarly}→${o.taskFull}` : 'n/a'
  const oldRatio = o ? `${o.ratio}×` : 'n/a'
  md.push(`| ${x.renderer} | ${x.track} | ${oldPair} | ${oldRatio} | ${x.pageEarlyMs}→${x.pageFullMs} | ${x.pageRatio}× | ${x.treeEarlyS}→${x.treeFullS} | ${x.treeRatio}× |`)
}
if (oldRows.dom && oldRows.dom.s4DecoOnly) {
  md.push('')
  md.push(`旧报告 decoOnly（页内高亮净成本）：早期 ${oldRows.dom.s4DecoOnly.highlightCostEarly}ms → 满 ${oldRows.dom.s4DecoOnly.highlightCostFull}ms，growth ${oldRows.dom.s4DecoOnly.highlightGrowth}×`)
}

// ---- 三个明确问题的机器可读答案 ----
const find = (r, t) => s1.find(x => x.renderer === r && x.track === t)
const ans = {}
{
  const wOff = find('webgl', 'off')
  const wStr = find('webgl', 'stream')
  const dOff = find('dom', 'off')
  const dStr = find('dom', 'stream')
  if (wOff && wStr) {
    ans.webglGpuShift = {
      gpuOffCpuS: wOff.tree && wOff.tree.gpu,
      gpuStreamCpuS: wStr.tree && wStr.tree.gpu,
      gpuDelta: wOff.tree && wStr.tree ? r2(wStr.tree.gpu - wOff.tree.gpu) : null,
      pageTaskOffS: r2(wOff.page.taskMs / 1000),
      pageTaskStreamS: r2(wStr.page.taskMs / 1000),
      pageTaskDelta: r2((wStr.page.taskMs - wOff.page.taskMs) / 1000),
      treeTotalOff: wOff.tree && wOff.tree.totalCpuS,
      treeTotalStream: wStr.tree && wStr.tree.totalCpuS,
      treeTotalDelta: wOff.tree && wStr.tree ? r2(wStr.tree.totalCpuS - wOff.tree.totalCpuS) : null
    }
  }
  if (dOff && wOff) {
    ans.domVsWebglOff = {
      domTreeTotal: dOff.tree && dOff.tree.totalCpuS,
      webglTreeTotal: wOff.tree && wOff.tree.totalCpuS,
      diff: dOff.tree && wOff.tree ? r2(dOff.tree.totalCpuS - wOff.tree.totalCpuS) : null,
      domPageTask: r2(dOff.page.taskMs / 1000),
      webglPageTask: r2(wOff.page.taskMs / 1000)
    }
  }
  if (dStr && wStr) {
    ans.domVsWebglStream = {
      domTreeTotal: dStr.tree && dStr.tree.totalCpuS,
      webglTreeTotal: wStr.tree && wStr.tree.totalCpuS,
      diff: dStr.tree && wStr.tree ? r2(dStr.tree.totalCpuS - wStr.tree.totalCpuS) : null
    }
  }
  const decoDOM = s4.find(x => x.renderer === 'dom' && x.track === 'deco')
  const decoWebGL = s4.find(x => x.renderer === 'webgl' && x.track === 'deco')
  ans.s4DecoRegression = { dom: decoDOM, webgl: decoWebGL }
}

console.log(md.join('\n'))
console.log('\n## 机器可读答案\n')
console.log(JSON.stringify(ans, null, 2))

fs.mkdirSync(SHOT_DIR, { recursive: true })
fs.writeFileSync(path.join(SHOT_DIR, 'cpu-budget-table.md'), md.join('\n') + '\n\n```json\n' + JSON.stringify(ans, null, 2) + '\n```\n')
fs.writeFileSync(path.join(SHOT_DIR, 'cpu-budget-table.json'), JSON.stringify({ s1, s4, answers: ans }, null, 2))
console.log(`\n写入 ${path.join(SHOT_DIR, 'cpu-budget-table.md')}`)
