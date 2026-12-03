/**
 * P4 白名单 dry-run 冲突报告（只读）：给「主动接受 churn、不投入改造」的白名单
 * 文件记账 —— 现在本地改了多少、上游下一次合并会不会撞、撞了的话最小人工处理
 * 集合是哪几个文件。
 *
 * 它存在的理由（design §6.5 v2.1 订正）：白名单 ≠ 零风险，实测该象限冲突率
 * 35.7%（5/14），与行动区同级。「主动接受敲门成本」可以，但必须记账——本脚本
 * 就是那本账。restore-upstream.sh（数据丢失级）已被拍板废止，本脚本是其只读替代。
 *
 * ## 与 merge-replay.js 的分工
 *
 *   - merge-replay 回答：「全仓这次合并撞几个文件？」（对照 baseline.conflict 基线）
 *   - 本脚本回答：「白名单这 11 个文件在这次合并里撞哪几个？各自的 M 面多大？」
 *     （白名单 ∩ 冲突文件 = 最小人工处理集合，冲突重放复用 merge-replay 的解析器）
 *
 * ## 三条口径（与 merge-replay 相同，写死在输出里防误读）
 *
 * 1. 全程只读：不写工作区、不建 merge commit、不动 ref（--write-tree 只写树对象）。
 * 2. merge-tree 重放的是 --base..--upstream 这个窗口，不是对未来的预测；
 *    upstream 相对 base 无新提交时输出 no-signal（exit 2），不是「0 冲突通过」。
 * 3. M 面行数始终按 baseline.base（6f0ec43c）算——那是 fork 决策的基准，与重放
 *    窗口是两个概念；重放窗口只影响「会不会撞」这一列。
 *
 * ## 条目状态
 *
 *   - modified ：vs 基线有本地改动（白名单的正常状态）
 *   - stale    ：numstat 0/0 —— 本地实现已被 fork/外提归零，**应摘牌**（--gate 下 exit 1）
 *   - missing  ：文件在工作区不存在 —— 登记错了路径，--gate 下 exit 1
 *
 * ## 用法
 *
 *   node src/build/bin/whitelist-conflict-report.js                     # 默认报告（M 面 + 冲突面）
 *   node src/build/bin/whitelist-conflict-report.js --json              # 机器可读
 *   node src/build/bin/whitelist-conflict-report.js --gate              # stale/missing 升级为 exit 1
 *   node src/build/bin/whitelist-conflict-report.js \
 *     --base 126cc1b6 --upstream 6f0ec43c                               # 重放历史那次合并（31 冲突）
 *
 * ## 退出码
 *
 *   0  报告正常（含 --gate 下无 stale/missing）
 *   1  --gate 命中：白名单有 stale / missing 条目（该摘牌或改路径；gate 优先于 no-signal）
 *   2  no-signal：upstream 相对 base 无新提交，冲突面无度量意义
 *   3  无法执行（git 缺失 / 太旧 / 白名单或基线读不到 / 引用解析失败）
 */

const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { parseMergeTree } = require('./merge-replay')

const REPO = path.resolve(__dirname, '../../..')
const BASELINE_FILE = path.join(REPO, 'src/build/decouple/baseline.json')
const WHITELIST_FILE = path.join(REPO, 'src/build/decouple/whitelist.json')

const EXIT_OK = 0
const EXIT_GATE_HIT = 1
const EXIT_NO_SIGNAL = 2
const EXIT_UNUSABLE = 3

// 本脚本对 git 只读。允许的子命令白名单在这里收口，spec 逐字锁它——
// 任何 checkout/stash/reset/clean 类字样出现在源码里都算破坏「只读」承诺。
const GIT_READONLY_ARGS = ['rev-parse', 'rev-list', 'diff', 'show', 'merge-tree', 'merge-base', '--version']

function git (args) {
  const res = spawnSync('git', args, {
    cwd: REPO,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    // merge-tree 的信息行会被 locale 翻译（自动合并/Auto-merging），解析按前缀过滤
    // 的地方必须稳定 —— 与 merge-replay 同款强制英文
    env: Object.assign({}, process.env, { LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C' })
  })
  return {
    status: typeof res.status === 'number' ? res.status : EXIT_UNUSABLE,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null
  }
}

function parseArgs (argv) {
  const out = { base: null, upstream: null, whitelist: null, json: false, gate: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') out.json = true
    else if (arg === '--gate') out.gate = true
    else if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--base') {
      out.base = argv[i + 1] || null
      i += 1
    } else if (arg === '--upstream') {
      out.upstream = argv[i + 1] || null
      i += 1
    } else if (arg === '--whitelist') {
      out.whitelist = argv[i + 1] || null
      i += 1
    } else if (arg.startsWith('--base=')) out.base = arg.slice('--base='.length)
    else if (arg.startsWith('--upstream=')) out.upstream = arg.slice('--upstream='.length)
    else if (arg.startsWith('--whitelist=')) out.whitelist = arg.slice('--whitelist='.length)
  }
  return out
}

function usage () {
  return [
    '用法：node src/build/bin/whitelist-conflict-report.js [--base <rev>] [--upstream <rev>] [--whitelist <path>] [--json] [--gate]',
    '',
    '  --base <rev>       冲突重放窗口的合并目标（默认 baseline.base；M 面恒按 baseline.base 计）',
    '  --upstream <rev>   被合入的上游（默认 baseline.upstream）',
    '  --whitelist <path> 换一份白名单（默认 src/build/decouple/whitelist.json；spec 用它注入坏条目）',
    '  --json             机器可读输出',
    '  --gate             白名单出现 stale（已归零该摘牌）/ missing（路径错）时 exit 1',
    '',
    '常用：',
    '  node src/build/bin/whitelist-conflict-report.js --json',
    '  node src/build/bin/whitelist-conflict-report.js --base 126cc1b6 --upstream 6f0ec43c',
    '',
    `退出码：0 正常 / 1 gate 命中（stale/missing）/ 2 no-signal / ${EXIT_UNUSABLE} 无法执行`
  ].join('\n')
}

/**
 * 单个白名单条目的现状分类。
 * @param {{path: string}} entry
 * @param {string} baseSha M 面基准（恒为 baseline.base 解析后的 sha）
 * @returns {{path: string, status: 'modified'|'stale'|'missing', added: number, deleted: number}}
 */
function classifyEntry (entry, baseSha) {
  const abs = path.join(REPO, entry.path)
  if (!fs.existsSync(abs)) {
    return { path: entry.path, status: 'missing', added: 0, deleted: 0 }
  }
  const res = git(['diff', '--numstat', baseSha, '--', entry.path])
  if (res.status !== EXIT_OK) {
    return { path: entry.path, status: 'missing', added: 0, deleted: 0 }
  }
  const line = res.stdout.split('\n').map(s => s.trim()).filter(Boolean)[0] || ''
  // 二进制文件 numstat 输出 "-"；白名单不应含二进制，出现时按 missing 处理并在报告里显眼
  const m = /^(\d+|-)\t(\d+|-)\t/.exec(line)
  if (!m) {
    return { path: entry.path, status: 'missing', added: 0, deleted: 0 }
  }
  const added = m[1] === '-' ? -1 : Number(m[1])
  const deleted = m[2] === '-' ? -1 : Number(m[2])
  const status = (added === 0 && deleted === 0) ? 'stale' : 'modified'
  return { path: entry.path, status, added, deleted }
}

/**
 * 汇总报告主体。纯函数，spec 直接调用。
 * @param {Array<{path: string, status: string, added: number, deleted: number}>} classified
 * @param {string[]} conflictFiles merge-tree 重放的冲突文件（no-signal 时为 null）
 * @returns {{minimalManualSet: string[], wouldConflict: Object.<string, boolean>, stale: string[], missing: string[]}}
 */
function buildSummary (classified, conflictFiles) {
  const conflictSet = Array.isArray(conflictFiles) ? new Set(conflictFiles) : null
  const wouldConflict = {}
  const minimalManualSet = []
  const stale = []
  const missing = []
  for (const c of classified) {
    if (c.status === 'stale') stale.push(c.path)
    if (c.status === 'missing') missing.push(c.path)
    // 只有「本地真的改过」的文件才可能构成内容冲突；stale/missing 不进人工集合
    wouldConflict[c.path] = Boolean(conflictSet && c.status === 'modified' && conflictSet.has(c.path))
    if (wouldConflict[c.path]) minimalManualSet.push(c.path)
  }
  return { minimalManualSet: minimalManualSet.sort(), wouldConflict, stale: stale.sort(), missing: missing.sort() }
}

function readJson (file, label) {
  if (!fs.existsSync(file)) return null
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    console.error(`[whitelist-report] ${label} 不是合法 JSON：${err.message}`)
    return null
  }
}

function renderText (payload) {
  const lines = []
  lines.push('[P4 白名单 dry-run] 只读报告：不写工作区、不建 merge commit、不动 ref')
  if (payload.signal === 'no-signal') {
    lines.push(`signal: no-signal —— ${payload.reason}`)
    lines.push('  「会不会撞」一列不适用（上游没动，合并是快进）；下表 M 面是冲突面的上界近似，不是「0 冲突通过」。')
  } else {
    lines.push(`signal: ok —— 重放窗口 ${payload.window.base.slice(0, 8)} → ${payload.window.upstream.slice(0, 8)}，` +
      `全仓冲突 ${payload.conflictCount} 个文件（重放，不是预测）`)
  }
  lines.push(`M 面基准（fork 决策口径）：${payload.mFaceBase.slice(0, 8)}`)
  lines.push('')
  lines.push('白名单现状：')
  for (const c of payload.entries) {
    const flag = payload.wouldConflict[c.path] ? '  ← 会撞' : ''
    lines.push(`  ${c.status.padEnd(9)} +${c.added}/−${c.deleted}  ${c.path}${flag}`)
  }
  lines.push('')
  if (payload.signal === 'ok') {
    lines.push(`最小人工处理集合（白名单 ∩ 本次冲突，${payload.minimalManualSet.length} 个）：`)
    if (payload.minimalManualSet.length === 0) {
      lines.push('  （空）—— 这次合并白名单零命中')
    } else {
      for (const p of payload.minimalManualSet) lines.push(`  ${p}`)
    }
  } else {
    lines.push('最小人工处理集合：no-signal，不适用')
  }
  if (payload.stale.length) {
    lines.push('')
    lines.push(`⚠ stale ${payload.stale.length} 条（本地已归零，该从 whitelist.json 摘牌）：`)
    for (const p of payload.stale) lines.push(`  ${p}`)
  }
  if (payload.missing.length) {
    lines.push('')
    lines.push(`⚠ missing ${payload.missing.length} 条（工作区不存在，登记路径有误）：`)
    for (const p of payload.missing) lines.push(`  ${p}`)
  }
  return lines.join('\n')
}

function main () {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write(usage() + '\n')
    return EXIT_OK
  }

  // --whitelist 让契约 spec 能指向临时白名单验证 gate 通道（stale/missing → exit 1）
  const whitelistPath = args.whitelist ? path.resolve(REPO, args.whitelist) : WHITELIST_FILE
  const whitelist = readJson(whitelistPath, 'whitelist.json')
  if (!whitelist || !Array.isArray(whitelist.entries) || whitelist.entries.length === 0) {
    console.error('[whitelist-report] whitelist.json 缺 entries 或为空')
    return EXIT_UNUSABLE
  }
  const baseline = readJson(BASELINE_FILE, 'baseline.json')
  if (!baseline || !baseline.base) {
    console.error('[whitelist-report] baseline.json 缺 base 字段')
    return EXIT_UNUSABLE
  }

  if (git(['--version']).status !== EXIT_OK) {
    console.error('[whitelist-report] 找不到 git')
    return EXIT_UNUSABLE
  }
  const resolve = (rev) => git(['rev-parse', '--verify', `${rev}^{commit}`])
  const mFaceBase = resolve(baseline.base)
  if (mFaceBase.status !== EXIT_OK) {
    console.error(`[whitelist-report] baseline.base 解析失败：${baseline.base}（浅克隆？先 git fetch 加深）`)
    return EXIT_UNUSABLE
  }
  const baseSha = mFaceBase.stdout.trim()

  const upstreamRev = baseline.upstream ? resolve(args.upstream || baseline.upstream) : null
  const windowBaseRev = resolve(args.base || baseline.base)
  if (!upstreamRev || upstreamRev.status !== EXIT_OK || windowBaseRev.status !== EXIT_OK) {
    console.error('[whitelist-report] 重放窗口引用解析失败')
    return EXIT_UNUSABLE
  }
  const windowBase = windowBaseRev.stdout.trim()
  const windowUpstream = upstreamRev.stdout.trim()

  // M 面分类（恒按 baseline.base）
  const classified = whitelist.entries.map(e => classifyEntry(e, baseSha))

  // no-signal 检测：重放窗口（--base..--upstream）无新提交 → 冲突面无度量意义。
  // 注意窗口 base 与 M 面基准是两个概念：默认窗口 base = M 面基准，此时两者一致；
  // 传 --base 126cc1b6 重放历史合并时，窗口有自己的 ahead 数，不能拿 baseline.base 硬套。
  const ahead = git(['rev-list', '--count', `${windowBase}..${windowUpstream}`])
  const aheadCount = ahead.status === EXIT_OK ? Number(ahead.stdout.trim()) : -1
  const noSignal = aheadCount === 0

  let conflictFiles = null
  let conflictCount = null
  if (!noSignal) {
    const replay = git(['merge-tree', '--write-tree', '--no-messages', '--name-only', windowBase, windowUpstream])
    if (replay.status !== EXIT_OK && replay.status !== 1) {
      console.error('[whitelist-report] merge-tree 执行失败（git < 2.38？）')
      return EXIT_UNUSABLE
    }
    const parsed = parseMergeTree(replay)
    if (parsed.count < 0) {
      console.error('[whitelist-report] merge-tree 输出无法解析')
      return EXIT_UNUSABLE
    }
    conflictFiles = parsed.files
    conflictCount = parsed.count
  }

  const summary = buildSummary(classified, conflictFiles)
  const payload = {
    signal: noSignal ? 'no-signal' : 'ok',
    reason: noSignal
      ? `upstream(${windowUpstream.slice(0, 8)}) 相对 M 面基准(${baseSha.slice(0, 8)}) 没有新提交，冲突面无度量意义`
      : null,
    mFaceBase: baseSha,
    window: { base: windowBase, upstream: windowUpstream },
    conflictCount,
    entries: classified,
    ...summary
  }

  if (args.json) {
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n')
  } else {
    process.stdout.write(renderText(payload) + '\n')
  }

  // gate 优先于 no-signal：stale/missing 与上游动没动无关，摘牌提醒不该被吞
  if (args.gate && (summary.stale.length || summary.missing.length)) return EXIT_GATE_HIT
  if (noSignal) return EXIT_NO_SIGNAL
  return EXIT_OK
}

if (require.main === module) {
  process.exitCode = main()
}

module.exports = {
  classifyEntry,
  buildSummary,
  parseArgs,
  GIT_READONLY_ARGS,
  WHITELIST_FILE,
  EXIT_OK,
  EXIT_GATE_HIT,
  EXIT_NO_SIGNAL,
  EXIT_UNUSABLE
}
