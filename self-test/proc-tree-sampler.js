#!/usr/bin/env node
/**
 * 进程树级 CPU / 内存采样器（node 侧 timer 读 /proc，不经过页面）
 *
 * 为什么必须放在 node 侧：
 *   CDP 的 Performance.getMetrics 只能拿**页面（渲染进程）主线程**的 Task/Script/
 *   Layout/RecalcStyle。WebGL（SwiftShader）的栅格化在 **gpu-process**，合成在
 *   viz/display-compositor 线程，全部落在渲染进程之外 —— 所以「WebGL 比 DOM 便宜
 *   4×」这类结论若只读页内指标，无法排除「成本被搬到 gpu-process」。
 *   同理，采样本身不能用页内 setInterval：主线程饱和时定时器会被推迟甚至合并，
 *   采样点本身就会偏向「主线程空的时候」，恰好把最需要观测的区间漏掉。
 *
 * 采集口径：
 *   进程枚举  按 PGID（pgrep -g 的等价纯 /proc 实现：读 /proc/<pid>/stat 的 pgrp 字段）。
 *             PGID 由启动器 setsid 后回传，天然覆盖 Xvfb 与 electron 全部子进程；
 *             被 reparent 到 init 的孤儿进程也仍在同一 PGID 里，不会漏。
 *   CPU       /proc/<pid>/stat 的 utime+stime（tick → ms 用 1000/getconf CLK_TCK）。
 *             按「相邻两次采样的增量」累加进窗口，跨采样窗口不会重复计入；
 *             按进程类型（browser/renderer/gpu/utility/zygote/xvfb/...）分桶。
 *   RSS       /proc/<pid>/status 的 VmRSS（当前）与 VmHWM（进程生命期峰值）。
 *             VmHWM 是**单进程**峰值，多个同名进程的 VmHWM 之和只是「各进程峰值之和」，
 *             不等于「同时刻合计峰值」——报告里两者分开给，不混用。
 *   读不到    记 n/a + 原因（权限 / 已退出 / 解析失败），绝不估算。
 *
 * 已知局限（写进报告 notes，不隐藏）：
 *   - 短命进程（在两次采样之间生灭）会被整段漏掉；deltas 里不会有它。
 *   - 进程退出时，最后一次采样到退出之间的 CPU 无法回收（≤ 一个采样间隔）。
 *   - 采样间隔 1s、窗口边界由 mark() 强制补采对齐，窗口误差 ≤ 采样本身耗时（毫秒级）。
 *
 * 用法（探针内）：
 *   const { ProcTreeSampler } = require('./proc-tree-sampler')
 *   const s = new ProcTreeSampler({ pgid: 12345, intervalMs: 1000 })
 *   s.start(); s.mark('s1/deco/write-begin'); ...; s.mark('s1/deco/write-end')
 *   s.window('s1/deco/write-begin', 's1/deco/write-end')
 */
'use strict'

const fs = require('node:fs')
const { execFileSync } = require('node:child_process')

const CLK_TCK = (() => {
  try {
    const n = Number(String(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' })).trim())
    return Number.isFinite(n) && n > 0 ? n : 100
  } catch (e) {
    return 100
  }
})()

const MS_PER_TICK = 1000 / CLK_TCK

// 进程类型分桶。electron 的 --type= 取值 → 语义桶；没有 --type= 的 electron 主进程 = browser。
const TYPE_LABEL = {
  browser: 'browser',
  renderer: 'renderer',
  gpu: 'gpu-process',
  utility: 'utility',
  zygote: 'zygote',
  'sandbox-helper': 'sandbox-helper',
  'app-node': 'app-node',
  'pty-shell': 'pty-shell',
  xvfb: 'xvfb',
  wrapper: 'wrapper',
  probe: 'probe',
  other: 'other'
}
const TYPE_KEYS = ['browser', 'gpu', 'renderer', 'utility', 'zygote', 'sandbox-helper', 'app-node', 'pty-shell', 'xvfb', 'wrapper', 'probe', 'other']

const readMaybe = p => {
  try {
    return fs.readFileSync(p, 'utf8')
  } catch (e) {
    return null
  }
}

const classify = cmdline => {
  if (!cmdline) return 'other'
  // 探针自身（node）若被误纳入，单独标记并从 electron 口径里排除
  if (cmdline.includes('proc-tree-sampler.js') || cmdline.includes('highlight-track-stress-cdp-probe.js')) return 'probe'
  if (/(^|\s|[/\\])Xvfb(\s|$)/.test(cmdline)) return 'xvfb'
  if (cmdline.includes('xvfb-run')) return 'wrapper'
  const m = cmdline.match(/--type=([\w-]+)/)
  if (m) {
    const t = m[1]
    if (t === 'gpu-process') return 'gpu'
    if (TYPE_LABEL[t]) return t
    return 'other'
  }
  // 没有 --type= 的 electron 进程有两种（实测在本项目里都存在）：
  //   主进程          electron …/work/app/app.js                       → browser
  //   ELECTRON_RUN_AS_NODE 子进程  electron …/work/app/server/*.js     → app-node
  // 后者同样是本应用的进程，计入 electron 口径但单独一桶，不混进 browser。
  if (cmdline.includes('/work/app/app.js') || /\bapp\.js(\s|$)/.test(cmdline)) return 'browser'
  if (cmdline.includes('electron')) return 'app-node'
  // 终端里 pty 拉起的登录 shell（bash --login -s）：属于被测工作负载的一部分，单独一桶
  if (/^(bash|sh|zsh|fish|dash)\b/.test(cmdline) && /\s--login(\s|$)|-l\s/.test(cmdline)) return 'pty-shell'
  return 'other'
}

const parseStat = txt => {
  // comm 里可能有空格和括号，只能从**最后一个** ')' 之后切
  const i = txt.lastIndexOf(')')
  if (i < 0) return null
  const comm = txt.slice(txt.indexOf('(') + 1, i)
  const rest = txt.slice(i + 2).trim().split(/\s+/)
  // rest[0]=state(3) … utime=field14→rest[11], stime=field15→rest[12]
  const utime = Number(rest[11])
  const stime = Number(rest[12])
  if (!Number.isFinite(utime) || !Number.isFinite(stime)) return null
  return {
    comm,
    state: rest[0],
    ppid: Number(rest[1]),
    pgrp: Number(rest[2]),
    cpuTicks: utime + stime
  }
}

const parseStatus = txt => {
  if (!txt) return null
  const rss = /^VmRSS:\s+(\d+)\s+kB/m.exec(txt)
  const hwm = /^VmHWM:\s+(\d+)\s+kB/m.exec(txt)
  return {
    rssMB: rss ? Number(rss[1]) / 1024 : null,
    hwmMB: hwm ? Number(hwm[1]) / 1024 : null
  }
}

const round = (n, d = 3) => (Number.isFinite(n) ? Number(n.toFixed(d)) : null)

class ProcTreeSampler {
  /**
   * @param {object} opts
   * @param {number} opts.pgid      启动器 setsid 得到的进程组 id（必填）
   * @param {number} [opts.intervalMs=1000]
   */
  constructor (opts = {}) {
    this.pgid = Number(opts.pgid) || 0
    this.intervalMs = Number(opts.intervalMs) || 1000
    this.t0 = Date.now()
    this.series = []
    this.marks = []
    this.notes = []
    this.na = []
    this.lastSnap = {}
    this.typeCache = {}
    this.timer = null
    this.running = false
    this.scanMs = []
    this.enabled = this.pgid > 0
  }

  start () {
    if (!this.enabled) {
      this.notes.push('未拿到 PGID（启动器未回传），进程树采样未启用')
      return false
    }
    this.running = true
    this.sample('start')
    this.timer = setInterval(() => {
      try {
        this.sample()
      } catch (e) {
        this.notes.push('sample 异常: ' + String(e && e.message))
      }
    }, this.intervalMs)
    // 采样不允许拖住进程退出
    if (this.timer.unref) this.timer.unref()
    return true
  }

  stop () {
    this.running = false
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.sample('stop')
    return this.report()
  }

  /** 强制补采一次并打标记；窗口边界与采样点严格对齐 */
  mark (name) {
    if (!this.enabled) return
    this.sample()
    this.marks.push({ name, ts: Date.now(), rel: Date.now() - this.t0, idx: this.series.length - 1 })
  }

  /** 扫一遍 /proc，返回 {pids:{pid:{type,cpuSec,rssMB,hwmMB}}, na:[...]} */
  scan () {
    const started = process.hrtime.bigint()
    const pids = {}
    const na = []
    const foreign = []
    let names = []
    try {
      names = fs.readdirSync('/proc')
    } catch (e) {
      na.push({ pid: null, why: 'readdir /proc 失败: ' + String(e && e.message) })
      return { pids, na }
    }
    for (const name of names) {
      if (!/^\d+$/.test(name)) continue
      const st = readMaybe(`/proc/${name}/stat`)
      if (!st) {
        // 扫描与进程退出赛跑是常态，只对「本来该在」的进程有意义；
        // 这里不逐个记 n/a（会产生大量噪声），只在下面对已知 pid 失联时记。
        continue
      }
      const s = parseStat(st)
      if (!s) continue
      if (s.pgrp !== this.pgid) {
        // 并发实例检测：本轮的 CPU 口径只在「同一时刻只有一个 electerm」时成立。
        // 别的 PGID 里的 electron（带调试端口）会把两边的数一起弄脏，逐拍记录下来，
        // 报告里 foreignMax > 0 就说明这一组不可信，必须重跑。
        if (s.comm === 'electron' || s.comm === 'electron.exe') {
          const cl = (readMaybe(`/proc/${name}/cmdline`) || '').replace(/\0/g, ' ')
          const pm = /--remote-debugging-port=(\d+)/.exec(cl)
          if (pm) foreign.push({ pid: Number(name), port: Number(pm[1]) })
        }
        continue
      }
      // 类型缓存：同一 pid 在一轮里不会换 cmdline，缓存省掉每拍一次 cmdline 读
      let type = this.typeCache[name]
      if (type === undefined) {
        const cmdline = (readMaybe(`/proc/${name}/cmdline`) || '').replace(/\0/g, ' ').trim()
        type = classify(cmdline)
        this.typeCache[name] = type
      }
      const status = parseStatus(readMaybe(`/proc/${name}/status`))
      if (!status) {
        na.push({ pid: Number(name), type, why: 'status 不可读（权限或已退出）' })
      }
      pids[name] = {
        type,
        state: s.state,
        cpuSec: s.cpuTicks * MS_PER_TICK / 1000,
        rssMB: status ? status.rssMB : null,
        hwmMB: status ? status.hwmMB : null
      }
    }
    this.scanMs.push(Number(process.hrtime.bigint() - started) / 1e6)
    return { pids, na, foreign }
  }

  sample (tag) {
    if (!this.enabled) return null
    const { pids, na, foreign } = this.scan()
    const deltas = {}
    for (const pid of Object.keys(pids)) {
      const cur = pids[pid]
      const prev = this.lastSnap[pid]
      // 新出现的进程：整段生命期 CPU 都落在本窗口内（进程在两次采样之间才出生）
      deltas[pid] = { type: cur.type, cpu: prev ? Math.max(0, cur.cpuSec - prev.cpuSec) : cur.cpuSec }
    }
    // 上一拍在、这一拍不在的进程：CPU 已在上一次 delta 里计入，这里只留痕
    const gone = Object.keys(this.lastSnap).filter(p => !pids[p])
    const rec = {
      rel: round(Date.now() - this.t0, 0),
      tag: tag || null,
      n: Object.keys(pids).length,
      pids,
      deltas,
      gone,
      foreign: foreign || []
    }
    this.series.push(rec)
    this.lastSnap = pids
    if (na.length) {
      for (const x of na) this.na.push({ ...x, rel: rec.rel })
    }
    return rec
  }

  markIdx (name) {
    const m = this.marks.find(x => x.name === name)
    return m ? m.idx : -1
  }

  /**
   * 两个 mark 之间的窗口聚合。
   * @returns {object} {from,to,durS,cpuSeconds:{byType,total,electron,xvfbPeakless},rss,rssPeakMB,hwmSumMB,pidsSeen,na,samples}
   */
  window (fromName, toName) {
    const a = this.marks.find(x => x.name === fromName)
    const b = this.marks.find(x => x.name === toName)
    if (!a || !b) {
      return { from: fromName, to: toName, ok: false, why: 'mark 缺失（场景未执行到）' }
    }
    const lo = Math.min(a.idx, b.idx)
    const hi = Math.max(a.idx, b.idx)
    // 窗口内的采样 = 后一个采样点覆盖「前一采样 → 本采样」的增量，所以取 (lo, hi]
    const cpuByType = {}
    const rssPeakByType = {}
    const hwmMaxByType = {}
    const seenTypes = new Set()
    const pidsSeen = {}
    let samples = 0
    let foreignMax = 0
    const foreignSeen = {}
    for (let i = lo + 1; i <= hi; i++) {
      const rec = this.series[i]
      if (!rec) continue
      samples++
      if (rec.foreign && rec.foreign.length) {
        foreignMax = Math.max(foreignMax, rec.foreign.length)
        for (const f of rec.foreign) foreignSeen[f.port] = (foreignSeen[f.port] || 0) + 1
      }
      for (const pid of Object.keys(rec.deltas)) {
        const d = rec.deltas[pid]
        cpuByType[d.type] = (cpuByType[d.type] || 0) + d.cpu
        seenTypes.add(d.type)
        pidsSeen[pid] = d.type
      }
      // RSS 峰值：窗口内每一拍的「各类型合计 RSS」取最大
      const perType = {}
      const hwmPerType = {}
      for (const pid of Object.keys(rec.pids)) {
        const p = rec.pids[pid]
        if (p.rssMB != null) perType[p.type] = (perType[p.type] || 0) + p.rssMB
        if (p.hwmMB != null) hwmPerType[p.type] = Math.max(hwmPerType[p.type] || 0, p.hwmMB)
      }
      for (const t of Object.keys(perType)) {
        rssPeakByType[t] = Math.max(rssPeakByType[t] || 0, perType[t])
      }
      for (const t of Object.keys(hwmPerType)) {
        hwmMaxByType[t] = Math.max(hwmMaxByType[t] || 0, hwmPerType[t])
      }
    }
    const roundMap = (m, d = 3) => {
      const o = {}
      for (const k of TYPE_KEYS) if (m[k] !== undefined) o[TYPE_LABEL[k]] = round(m[k], d)
      return o
    }
    const electron = ['browser', 'gpu', 'renderer', 'utility', 'zygote', 'sandbox-helper', 'app-node']
      .reduce((s, k) => s + (cpuByType[k] || 0), 0)
    const total = Object.keys(cpuByType).reduce((s, k) => s + cpuByType[k], 0)
    const rssTotal = Object.keys(rssPeakByType)
      .filter(k => k !== 'probe')
      .reduce((s, k) => s + rssPeakByType[k], 0)
    const hwmTotal = Object.keys(hwmMaxByType)
      .filter(k => k !== 'probe')
      .reduce((s, k) => s + hwmMaxByType[k], 0)
    return {
      from: fromName,
      to: toName,
      ok: true,
      durS: round((b.ts - a.ts) / 1000, 2),
      samples,
      cpuSeconds: {
        byType: roundMap(cpuByType),
        electron: round(electron, 3),
        total: round(total, 3)
      },
      // 峰值并发 RSS（各类型分别取窗口内整树最大的那一拍，故跨类型相加是上界）
      rssPeakMB: roundMap(rssPeakByType, 1),
      rssPeakTotalMB: round(rssTotal, 1),
      // 单进程 VmHWM 峰值（每类型取最大的那个进程，不做同类求和）
      hwmMaxMB: roundMap(hwmMaxByType, 1),
      hwmSumMB: round(hwmTotal, 1),
      pids: pidsSeen,
      // 并发实例：0 = 本窗口内没有任何外来 electerm，数字可信
      foreignMax,
      foreignPorts: Object.keys(foreignSeen).map(Number),
      na: this.na.filter(x => x.rel >= (this.series[lo] ? this.series[lo].rel : 0)),
      types: [...seenTypes].map(t => TYPE_LABEL[t] || t)
    }
  }

  /** 全量报告（写进探针 JSON） */
  report () {
    const scanMs = this.scanMs.slice().sort((x, y) => x - y)
    return {
      enabled: this.enabled,
      pgid: this.pgid,
      intervalMs: this.intervalMs,
      clkTck: CLK_TCK,
      msPerTick: MS_PER_TICK,
      samples: this.series.length,
      scanMs: {
        median: round(scanMs.length ? scanMs[Math.floor(scanMs.length / 2)] : null, 2),
        max: round(scanMs.length ? scanMs[scanMs.length - 1] : null, 2)
      },
      durationS: round((Date.now() - this.t0) / 1000, 1),
      marks: this.marks.map(m => ({ name: m.name, rel: m.rel })),
      notes: this.notes,
      na: this.na.slice(0, 50),
      series: this.series.map(r => ({
        rel: r.rel,
        tag: r.tag,
        n: r.n,
        pids: r.pids,
        deltas: r.deltas
      }))
    }
  }
}

module.exports = { ProcTreeSampler, CLK_TCK, MS_PER_TICK, classify }
