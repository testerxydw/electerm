#!/usr/bin/env node
/**
 * fork × 上游解耦护栏（只读，不改源码、不落盘；除 --update-baseline 外）。
 *
 * 设计与指标定义见 docs/fork-upstream-decouple-design.md §7 / §8。
 * 核心口径：冲突来自「本地改动上游文件」（M 面），不是「本地新增文件」。
 *
 * 门禁（本地可控，超基线即失败）：
 *   M_count                 M 面文件数
 *   M_deleted_pct           M 面删除行占变更行比例
 *   AddAdd_count            本地新增 ∩ 上游新增（同名撞车，必须为 0）
 *   Contract_del            C 型契约文件的删除行合计（必须为 0）
 *   Import_leak             新增文件 import 了本地已改的上游文件（产品口径，
 *                           跳过 self-test/ 与 src/test/；全量口径见 importLeakCount）
 *
 * 趋势观察（打印但不门禁、也不写进 baseline.json）：
 *   Import_leak_wo_local    同 Import_leak，但排除**由 `-local.*` 文件发起**的那些边。
 *                           整文件 fork 必然抬高 Import_leak（`foo-local.js` 是新增
 *                           文件，照原样 import 同一批本地模块），这一个数用来分辨
 *                           "增量是 fork 造成的"还是"真的新增了跨边界依赖"。
 *                           为什么不直接把 -local 从门禁里剔掉：那等于给「把新文件
 *                           命名成 foo-local.js 来躲门禁」开后门。
 *
 * 优先级（分母含上游 churn，不做门禁，只排序）：
 *   Hot_count               M 面 ∩ 上游本次改动
 *   Target_count            热区 ∩ 本地改动 ≥100 行
 *   上游没有待合并改动（base == upstream 最新提交）时，这两个指标没有定义，
 *   输出 null + hotUnavailable，绝不输出 0 冒充「很干净」。
 *
 * 风险（--risk）：
 *   churn12m   最近 12 个月上游触及该文件的提交数
 *   coverage   min(1, (add + del) / linesAtBase)
 *   cUnit      I/A 型 1.0 | M 型 2.0 | R 型 1.5
 *   EARC       churn12m × coverage × cUnit（期望年重贴成本）
 *
 * 用法：
 *   node src/build/bin/decouple-guard.js                  # 人读报告
 *   node src/build/bin/decouple-guard.js --json           # 机器读
 *   node src/build/bin/decouple-guard.js --update-baseline # 写基线（发版/治理节点后手动执行）
 *   node src/build/bin/decouple-guard.js --classify       # 追加 I/A/M/R 分类
 *   node src/build/bin/decouple-guard.js --risk           # 追加 EARC 风险排序
 *   node src/build/bin/decouple-guard.js --mounts         # 挂载哨兵契约（出口耦合）
 *   node src/build/bin/decouple-guard.js --direction      # DB 域外依赖归属白名单（洞 3）
 *   node src/build/bin/decouple-guard.js --mounts --direction   # 两个一起跑（npm run guard:decouple）
 *   node src/build/bin/decouple-guard.js --sync-mounts    # 用扫描结果重写 mounts.json
 *   node src/build/bin/decouple-guard.js --base=<ref> --upstream=<ref>
 *
 * ⚠ 入口分工（改动前务必读，别把 CLI 塞进 CI 的 depends）：
 *
 *   闸门 = `src/test/unit-ci/db-isolation-contract.spec.js`
 *          它已经进了 `test-unit-ci`，③ 组直接 require 本文件的纯函数跑全仓。
 *          **它刻意不依赖 git**：干净 clone / CI 浅克隆里 `git ls-tree 6f0ec43c`
 *          可能拿不到对象，那样闸门会静默降级成"未校验"。
 *          闸门的完整性由 zero-git 路径保证：方向锁 + 哨兵契约不需要基线。
 *
 *   本 CLI = 开发期即时反馈 + 需要基线的维度（挂载目标归属、churn 派生、EARC）。
 *          它能用 git，所以能回答"目标的归属是什么"这类 spec 在无 git 时不回答的问题。
 *
 *   两者不要互相串：把 CLI 加进 `test-unit-ci` 的 depends 会让同一次检查跑两遍，
 *   并且一旦 CI 拿不到基线对象，CLI 版就变成"打印提示然后 0"，比没有更糟。
 *   新增维度时问一句：它需要 git 吗？需要 → CLI；不需要 → spec。
 *
 * --mounts 口径（详见文件内「挂载哨兵」段落）：
 *   成立条件是一处挂载的**两端归属**：宿主 ∈ 上游 ∧ 被挂模块 ∉ 上游。
 *   逐条：sentinel-pair / module-match / symbols-match / top-level /
 *         target-is-local / stale-registration
 *   全仓闭合：unsentineled（有 import 没哨兵）、unregistered（有哨兵没登记）
 *   top-level 用「掩码文本上的花括号净深度 == 0」判定，不依赖具体包裹形态。
 *
 * --direction 口径：DB 域外依赖按归属拆两份，闸门只挂 upstreamDeps（11 条）。
 *   localSiblings（12 条）零暴露，自动归类，不算闸门也不是"依赖变少了"。
 *
 * 退出码：0 通过 / 1 门禁违规 / 2 用法或环境错误
 */

const fs = require('fs')
const path = require('path')
const { execFile, execFileSync } = require('child_process')
// 注释/字符串/正则的掩码与括号深度：与 spec 共用同一份实现，避免第二份真相
const { braceDepthAt, importsIn } = require('../decouple/code-scan.js')

const ROOT = path.join(__dirname, '../../..')
const CONF_DIR = path.join(ROOT, 'src/build/decouple')
const CONTRACT_FILE = path.join(CONF_DIR, 'contract-files.json')
const BASELINE_FILE = path.join(CONF_DIR, 'baseline.json')

/** 测试与自测产物：不是产品依赖，混进 Import_leak 会掩盖真实风险。 */
const TEST_PATH_PREFIXES = ['self-test/', 'src/test/']

/**
 * 本地实现文件的命名约定（`-local.<ext>`）。
 *
 * **只用于趋势观察，不参与门禁** —— 见 `importLeakProductCountExcludingLocal`。
 */
const LOCAL_FILE_RE = /-local\.[a-z]+$/

/**
 * 判断一个仓库相对路径是不是本地实现文件（`-local.*`）。
 *
 * 抽成函数是为了能单测：`LOCAL_FILE_RE` 写松一格（比如去掉 `$`）就会把
 * `foo-local.jsx.bak` 当成实现文件，趋势数悄悄变好看，而门禁毫无反应。
 *
 * @param {string} rel 仓库根相对路径
 * @returns {boolean} 是否 `-local.<ext>` 结尾
 */
function isLocalImplPath (rel) {
  return LOCAL_FILE_RE.test(String(rel || ''))
}

/** EARC 排序排除的构建物：churn 极高但重贴成本近似为 0，会压掉真实热点。 */
const EARC_EXCLUDED = ['package.json', 'package-lock.json']

/** churn 统计窗口（月）。 */
const CHURN_MONTHS = 12

/** EARC 单位成本系数，按 I/A/M/R 分类取值。 */
const RISK_UNIT = { I: 1.0, A: 1.0, M: 2.0, R: 1.5 }

const GIT_MAX_BUFFER = 128 * 1024 * 1024

const args = process.argv.slice(2)
const hasFlag = name => args.some(a => a === `--${name}`)
const getOpt = (name, fallback) => {
  const hit = args.find(a => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}

/**
 * 同步 git 调用，只给「必须串行才知道下一步查什么」的小请求用
 * （merge-base / rev-parse）。重活一律走 gitAsync 并行。
 */
function git (gitArgs, allowFail = false) {
  try {
    return execFileSync('git', gitArgs, {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: GIT_MAX_BUFFER
    })
  } catch (e) {
    if (allowFail) return ''
    throw e
  }
}

/**
 * 异步 git 调用。
 *
 * 本脚本要发 4~6 个互不依赖的 git 请求，单次耗时 0.3~0.9s，串行会白等 2s+。
 * 退出码非 0 一律当「无输出」处理（典型是 `git grep` 无匹配时返回 1），
 * 只有起不来进程（无 code）才算环境错误。
 */
function gitAsync (gitArgs) {
  return new Promise((resolve, reject) => {
    execFile('git', gitArgs, {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: GIT_MAX_BUFFER
    }, (err, stdout) => {
      if (err && typeof err.code === 'undefined') {
        reject(err)
        return
      }
      resolve(err ? '' : (stdout || ''))
    })
  })
}

function lines (text) {
  return text ? text.split('\n').filter(Boolean) : []
}

/** 测试/自测路径判定（门禁与篡改扫描共用口径）。 */
function isTestPath (rel) {
  return TEST_PATH_PREFIXES.some(p => rel.startsWith(p))
}

/** 解析 --name-status 输出；rename 取新路径。 */
function parseNameStatus (text) {
  const rows = []
  for (const line of lines(text)) {
    const parts = line.split('\t')
    if (parts.length < 2) continue
    rows.push({ status: parts[0][0], path: parts[parts.length - 1] })
  }
  return rows
}

/**
 * 从 `git diff` 补丁文本里统计每个文件的增删行数，并挑出被删除的文件。
 *
 * 等价于 `git diff --numstat` 的文本口径，但复用 tamper 扫描已经拿到的同一份补丁，
 * 省掉一次全量 diff（本仓 M+A 面全量 numstat 约 2.3s）。
 * 二进制文件在补丁里是 `Binary files ... differ`，没有 +/- 行，计数为 0，
 * 与 numstat 的 `-` 占位一致。
 */
function parsePatchStats (patch) {
  const stats = new Map()
  const deleted = new Set()
  let cur = null
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/ b\/(.+)$/)
      cur = m ? m[1] : null
      if (cur) stats.set(cur, { a: 0, r: 0 })
      continue
    }
    if (!cur) continue
    if (line.startsWith('deleted file mode')) {
      deleted.add(cur)
      continue
    }
    // 文件头 +++ / --- 不是内容行
    if (line.startsWith('+++ ') || line.startsWith('--- ')) continue
    const head = line[0]
    if (head === '+') stats.get(cur).a += 1
    else if (head === '-') stats.get(cur).r += 1
  }
  return { stats, deleted }
}

function resolveBase () {
  const explicit = getOpt('base')
  if (explicit) {
    // 引用必须能解析：否则后续 diff 会静默返回空，护栏变成永远通过。
    const sha = git(['rev-parse', '--verify', '--quiet', `${explicit}^{commit}`], true).trim()
    if (!sha) throw new Error(`--base 指定的引用无法解析：${explicit}`)
    return explicit
  }
  const upstream = getOpt('upstream', 'upstream/master')
  const mb = git(['merge-base', 'HEAD', upstream], true).trim()
  if (!mb) throw new Error(`无法计算 merge-base（上游引用 ${upstream} 是否存在？）`)
  return mb
}

/**
 * 上游是否「没有待合并改动」。
 *
 * base 由 merge-base 得到，当本地分支完全包含上游时 base 恰好等于上游最新提交，
 * 此时 `git diff base upstream` 为空，Hot/Target 指标没有定义——不是「0 个热区」。
 * 返回 true 表示指标不可用，调用方必须输出 N/A 而不是 0。
 */
function isHotUnavailable (base, upstream) {
  const upSha = git(['rev-parse', upstream], true).trim()
  if (upSha && upSha === base) return true
  try {
    // 退出码 0 表示两边完全一致 → 上游没有待合并改动
    execFileSync('git', ['diff', '--quiet', base, upstream], { cwd: ROOT })
    return true
  } catch (e) {
    // 退出码 1（有差异）或引用异常：保守认为指标可用
    return false
  }
}

/** 新增文件里 import/require 了 M 面文件的情况（静默漂移风险）。 */
const DEP_RE = /(?:from\s+|require\()\s*['"](\.[^'"]+)['"]/
/**
 * 上面正则的 POSIX-ERE 版本，交给 git grep 在 C 层一次扫完。
 * 单条 pattern 已覆盖单/双引号两种写法，避免 git grep 内部扫两遍。
 */
const DEP_GREP_RE = '(from[[:space:]]+|require\\()[[:space:]]*[\'"]\\.[^\'"]+[\'"]'

/** git grep 单批参数字节上限，避免 argv 超长；本仓规模下就是一次调用。 */
const GREP_BATCH_BYTES = 400 * 1024

/** 按字节预算把路径切成若干批（git grep 的进程启动与树扫描是主要成本，批越少越快）。 */
function batchPaths (files, budget) {
  const batches = []
  let cur = []
  let size = 0
  for (const f of files) {
    const len = Buffer.byteLength(f) + 1
    if (cur.length && size + len > budget) {
      batches.push(cur)
      cur = []
      size = 0
    }
    cur.push(f)
    size += len
  }
  if (cur.length) batches.push(cur)
  return batches
}

/**
 * 扫描新增文件的相对路径依赖，命中 M 面文件的记为一次 Import_leak。
 *
 * 逐文件 readFileSync 在 1687 个新增面上要 4s+（其中 self-test/ 一卷 81 万行），
 * 换成 git grep 一次扫完约 0.9s；批次之间并行。
 */
async function checkImportLeak (mSet, aFiles) {
  const leaks = []
  if (!aFiles.length) return leaks
  const outs = await Promise.all(
    batchPaths(aFiles, GREP_BATCH_BYTES).map(
      batch => gitAsync(['grep', '-n', '-I', '-E', DEP_GREP_RE, '--', ...batch])
    )
  )
  const seen = new Set()
  for (const out of outs) {
    for (const row of lines(out)) {
      // 输出格式：<path>:<lineno>:<content>；path 与 content 都可能含冒号
      const cut1 = row.indexOf(':')
      if (cut1 <= 0) continue
      const cut2 = row.indexOf(':', cut1 + 1)
      if (cut2 === -1) continue
      const rel = row.slice(0, cut1)
      const m = DEP_RE.exec(row.slice(cut2 + 1))
      if (!m) continue
      const target = path.normalize(path.join(path.dirname(rel), m[1]))
      const candidates = [
        target,
        `${target}.js`,
        `${target}.jsx`,
        `${target}/index.js`,
        `${target}/index.jsx`
      ]
      const hit = candidates.find(c => mSet.has(c))
      if (!hit) continue
      const sig = `${rel}\u0000${hit}`
      if (seen.has(sig)) continue
      seen.add(sig)
      leaks.push({ from: rel, to: hit, test: isTestPath(rel) })
    }
  }
  return leaks
}

/** 文本行数，等价 `wc -l`（末尾换行不多算一行）。 */
function countLines (text) {
  if (!text) return 0
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
}

/** 解析 `git cat-file --batch` 的输出流，映射 path → 行数。 */
function parseCatFileBatch (buf, files) {
  const result = new Map()
  let pos = 0
  for (const rel of files) {
    const nl = buf.indexOf(0x0a, pos)
    if (nl === -1) break
    const parts = buf.toString('utf8', pos, nl).split(' ')
    pos = nl + 1
    if (parts.length < 3 || parts[1] === 'missing' || parts[1] === 'ambiguous') continue
    const size = Number(parts[2])
    if (!Number.isFinite(size)) continue
    result.set(rel, countLines(buf.toString('utf8', pos, pos + size)))
    pos += size + 1
  }
  return result
}

/**
 * 批量取 base 版本的行数。
 *
 * 用单次 `git cat-file --batch` 代替逐文件 `git show`，291 个 M 面文件从
 * ~3s 降到 ~80ms。缺失对象（本地新增的文件）跳过。
 */
function baseLineCounts (files, base) {
  if (!files.length) return Promise.resolve(new Map())
  const input = files.map(f => `${base}:${f}`).join('\n') + '\n'
  return new Promise(resolve => {
    // encoding: 'buffer' 是必须的：cat-file --batch 是二进制流（头部 + 原始内容），
    // 按 utf8 字符串解析会让 indexOf(0x0a) 变成搜索字符串 "10"。
    const child = execFile('git', ['cat-file', '--batch'], {
      cwd: ROOT,
      maxBuffer: 512 * 1024 * 1024,
      encoding: 'buffer'
    }, (err, stdout) => {
      resolve(err ? new Map() : parseCatFileBatch(stdout, files))
    })
    child.stdin.end(input)
  })
}

/** I/A/M/R 判定：按删除行占 base 行数比例分档。 */
function changeType (removed, delPct) {
  if (removed === 0) return 'I'
  if (delPct < 5) return 'A'
  if (delPct < 30) return 'M'
  return 'R'
}

/** 单个文件的风险明细（churn / coverage / cUnit / EARC）。 */
function riskRow (rel, st, baseLines, churn) {
  const delPct = baseLines > 0 ? (st.r * 100) / baseLines : 0
  const type = changeType(st.r, delPct)
  const cUnit = RISK_UNIT[type]
  const coverage = baseLines > 0 ? Math.min(1, (st.a + st.r) / baseLines) : 0
  const churn12m = churn.get(rel) || 0
  const earc = churn12m * coverage * cUnit
  return {
    path: rel,
    type,
    churn: churn12m,
    coverage: Number(coverage.toFixed(3)),
    cUnit,
    // earcRaw 参与求和，避免「先四舍五入再求和」累积误差
    earcRaw: earc,
    earc: Number(earc.toFixed(2)),
    baseLines,
    delPct
  }
}

// ---------------------------------------------------------------------------
// 值篡改检测
// ---------------------------------------------------------------------------

/** 新增/删除的导出语句：`export const NAME` / `export function NAME (...)`。 */
const EXPORT_LINE_RE = /^([+-])export (?:const|function|let|class) ([A-Za-z_$][\w$]*)/
/** 导出函数的形参列表（单行；跨行签名按 null 处理，退化为「同名即篡改」）。 */
const EXPORT_FN_PARAMS_RE = /^([+-])export function ([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/
/** 对象字面量的属性赋值行：`-        borderRadius: 3,`。 */
const PROP_DEL_RE = /^-\s*([A-Za-z_$][\w$]*)\s*:\s*(.+?),?$/
const PROP_ADD_RE = /^\+\s*([A-Za-z_$][\w$]*)\s*:\s*(.+?),?$/
/** 语句行粗过滤：import/export/case 不是属性赋值。 */
const NON_PROP_RE = /^[+-]\s*(?:import|export|case)\b/
/** 仅由开括号组成的「值」是多行字面量的截断片段，无法比较，跳过。 */
const TRUNCATED_VALUE_RE = /^[{[(]$/

/** 归一化属性值：去首尾空白 + 去末尾逗号，避免 `3,` vs `3` 误报。 */
function normalizeValue (text) {
  return text.trim().replace(/,$/, '').trim()
}

/** 按顶层逗号切分形参列表（尊重 ()/[]/{} 嵌套）。 */
function splitParams (text) {
  const out = []
  let depth = 0
  let cur = ''
  for (const ch of text) {
    if ('([{'.includes(ch)) depth += 1
    else if (')]}'.includes(ch)) depth -= 1
    if (ch === ',' && depth <= 0) {
      out.push(cur.trim())
      cur = ''
      continue
    }
    cur += ch
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

/**
 * 形参列表是否为「向后兼容的可选参数扩展」。
 *
 * 例子：`(sessionId, items, enabled)` → `(sessionId, items, enabled, options = {})`。
 * 函数名不变、原形参逐位相同、新增形参全部带默认值 → 不构成篡改，只算软告警。
 */
function isParamOnlyExtension (beforeParams, afterParams) {
  if (beforeParams === null || afterParams === null) return false
  const a = splitParams(beforeParams)
  const b = splitParams(afterParams)
  if (b.length <= a.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  for (let i = a.length; i < b.length; i++) {
    if (!/^[A-Za-z_$][\w$]*\s*=\s*\S/.test(b[i])) return false
  }
  return true
}

function sameValueSet (a, b) {
  if (a.size !== b.size) return false
  for (const v of a) {
    if (!b.has(v)) return false
  }
  return true
}

/**
 * 值篡改检测：上游原有的值被本地换成另一个值（同名既删又加）。
 *
 * 这类改动不报冲突、只报 bug——消费方无从感知，故单列为最高危子类。
 * 两个判据，均以 diff hunk 为「同一段」边界：
 *   1. export 判据：同名 export 既在删除侧又在新增侧；
 *      若仅形参列表做了带默认值的扩展，降级为软告警。
 *   2. 属性判据：对象字面量里同名属性既在删除侧又在新增侧且右侧值不同。
 *
 * 返回 { hard, soft }：hard 计入 Value_tamper，soft 单列 valueTamperSoft。
 *
 * @param {string} patch `git diff --diff-filter=MD <base> HEAD` 的补丁文本
 * @return {{hard: Array, soft: Array}}
 */
function scanValueTamper (patch) {
  const hard = []
  const soft = []
  const seenHard = new Set()
  const seenSoft = new Set()
  let cur = null
  let expRemoved = new Map()
  let expAdded = new Map()
  let propRemoved = new Map()
  let propAdded = new Map()

  const resetSegment = () => {
    expRemoved = new Map()
    expAdded = new Map()
    propRemoved = new Map()
    propAdded = new Map()
  }
  const addTo = (map, key, value) => {
    if (!map.has(key)) map.set(key, new Set())
    map.get(key).add(value)
  }
  const pushHard = (file, key, kind, before, after) => {
    const sig = JSON.stringify([file, key, kind])
    if (seenHard.has(sig)) return
    seenHard.add(sig)
    hard.push({ file, key, kind, before, after })
  }
  const pushSoft = (file, key, before, after) => {
    const sig = JSON.stringify([file, key])
    if (seenSoft.has(sig)) return
    seenSoft.add(sig)
    soft.push({ file, key, reason: 'optional-param-extension', before, after })
  }

  const flush = () => {
    if (!cur) return
    // 1. export 判据
    for (const [name, paramsBefore] of expRemoved) {
      if (!expAdded.has(name)) continue
      const paramsAfter = expAdded.get(name)
      if (isParamOnlyExtension(paramsBefore, paramsAfter)) {
        pushSoft(cur, name, paramsBefore, paramsAfter)
        continue
      }
      pushHard(cur, name, 'export', paramsBefore, paramsAfter)
    }
    // 2. 对象属性判据
    for (const [key, valuesBefore] of propRemoved) {
      if (!propAdded.has(key)) continue
      const valuesAfter = propAdded.get(key)
      if (sameValueSet(valuesBefore, valuesAfter)) continue
      pushHard(
        cur,
        key,
        'property',
        [...valuesBefore].sort(),
        [...valuesAfter].sort()
      )
    }
  }

  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      flush()
      const m = line.match(/ b\/(.+)$/)
      cur = m ? m[1] : null
      resetSegment()
      continue
    }
    if (line.startsWith('@@')) {
      flush()
      resetSegment()
      continue
    }
    if (!cur) continue
    if (isTestPath(cur)) continue // 测试产物不是产品语义，不计入产品风险

    const sign = line[0]
    if (sign !== '-' && sign !== '+') continue

    // 导出语句
    const exp = line.match(EXPORT_LINE_RE)
    if (exp) {
      const fnParams = line.match(EXPORT_FN_PARAMS_RE)
      const params = fnParams ? fnParams[3].trim() : null
      if (sign === '-') expRemoved.set(exp[2], params)
      else expAdded.set(exp[2], params)
      continue
    }

    // 对象属性赋值
    if (NON_PROP_RE.test(line)) continue
    const prop = line.match(sign === '-' ? PROP_DEL_RE : PROP_ADD_RE)
    if (!prop) continue
    const value = normalizeValue(prop[2])
    if (!value || TRUNCATED_VALUE_RE.test(value)) continue
    addTo(sign === '-' ? propRemoved : propAdded, prop[1], value)
  }
  flush()

  return { hard, soft }
}

/** I/A/M/R 分类，依赖 base 行数（由调用方批量预取）。 */
function classify (mFiles, ns, lineMap) {
  const buckets = { I: [], A: [], M: [], R: [] }
  for (const rel of mFiles) {
    const st = ns.get(rel) || { a: 0, r: 0 }
    const row = riskRow(rel, st, lineMap.get(rel) || 0, new Map())
    buckets[row.type].push({
      path: rel,
      a: st.a,
      r: st.r,
      baseLines: row.baseLines,
      delPct: row.delPct
    })
  }
  return buckets
}

// ---------------------------------------------------------------------------
// 风险指标（--risk）
// ---------------------------------------------------------------------------

/**
 * 最近 CHURN_MONTHS 个月上游各文件的提交数。
 *
 * 一次 `git log --name-only` 拿全量再建 map；逐文件调 git 在 291 个 M 面上
 * 要几十秒，不可接受。计数口径 = 触及该文件的提交数（同提交内文件只列一次）。
 */
function parseChurn (text) {
  const map = new Map()
  for (const line of lines(text)) {
    map.set(line, (map.get(line) || 0) + 1)
  }
  return map
}

/**
 * EARC = churn12m × coverage × cUnit，即该文件的「期望年重贴成本」。
 *
 * churn 用上游历史（upstream 引用）衡量——要量化的是「上游改这个文件有多频繁」，
 * 用 base 会退化成「本地改动」的度量，方向完全相反。
 */
function computeRisk (mFiles, ns, lineMap, churn, upstreamRef) {
  const rows = []
  let total = 0
  for (const rel of mFiles) {
    const row = riskRow(rel, ns.get(rel) || { a: 0, r: 0 }, lineMap.get(rel) || 0, churn)
    total += row.earcRaw
    rows.push(row)
  }
  const isExcluded = rel => EARC_EXCLUDED.includes(path.basename(rel))
  const excluded = rows.filter(r => isExcluded(r.path))
  const ranked = rows
    .filter(r => !isExcluded(r.path))
    .sort((x, y) => y.earc - x.earc || x.path.localeCompare(y.path))
  return {
    churnMonths: CHURN_MONTHS,
    churnRef: upstreamRef,
    churnWeightedRisk: Number(total.toFixed(2)),
    earcExcluded: EARC_EXCLUDED,
    earcExcludedHits: excluded.map(r => ({
      path: r.path,
      churn: r.churn,
      coverage: r.coverage,
      earc: r.earc
    })),
    measuredFiles: rows.length,
    earcTop20: ranked.slice(0, 20).map(r => ({
      path: r.path,
      churn: r.churn,
      coverage: r.coverage,
      cUnit: r.cUnit,
      earc: r.earc
    }))
  }
}

// ---------------------------------------------------------------------------
// 配置读写
// ---------------------------------------------------------------------------

function readContractFiles () {
  try {
    const raw = JSON.parse(fs.readFileSync(CONTRACT_FILE, 'utf8'))
    return Array.isArray(raw.files) ? raw.files : []
  } catch (e) {
    return []
  }
}

function readBaseline () {
  return readBaselineAt(BASELINE_FILE)
}

/**
 * 读任意路径的基线文件。
 *
 * 抽出来是因为 `writeBaseline` 需要"读-改-写"（见那里的注释），而契约 spec
 * 需要在 `os.tmpdir()` 的副本上模拟一次写回 —— 那条路绝对不能碰真仓库里的
 * `baseline.json`（里面有 mCount 等真值）。
 *
 * @param {string} file 绝对路径
 * @returns {object|null} 解析后的对象；不存在或坏掉时为 null
 */
function readBaselineAt (file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    return null
  }
}

/** 人读报告渲染（--json 走 JSON.stringify，不经过这里）。 */
function renderReport (report) {
  const g = report.gate
  const p = report.priority
  const out = [
    `base ${report.base}  upstream ${report.upstream}  head ${report.head}`,
    '',
    '[门禁]',
    `  M_count           ${g.mCount}`,
    `  M_deleted_pct     ${g.mDeletedPct}%`,
    `  AddAdd_count      ${g.addAddCount}`,
    `  Contract_del      ${g.contractDelCount}`,
    `  Value_tamper      ${g.valueTamperCount}`,
    `  Value_tamper_soft ${g.valueTamperSoftCount}`,
    `  Import_leak       ${g.importLeakProductCount}（产品口径；全量 ${g.importLeakCount}）`,
    `  Import_leak_wo_local ${g.importLeakProductCountExcludingLocal}（同上，但排除 -local.* 发起方；` +
      '仅趋势观察，不参与门禁）',
    '',
    '[优先级]',
    p.hotUnavailable
      ? '  Hot_count         N/A（上游无待合并改动，指标不可用）'
      : `  Hot_count         ${p.hotCount}`,
    p.hotUnavailable
      ? '  Target_count      N/A（上游无待合并改动，指标不可用）'
      : `  Target_count      ${p.targetCount}`
  ]
  if (report.classify) {
    const c = report.classify
    out.push('', '[分类]', `  I ${c.I} / A ${c.A} / M ${c.M} / R ${c.R}`)
  }
  if (report.risk) {
    const r = report.risk
    out.push(
      '',
      `[风险] EARC = churn${r.churnMonths}m × coverage × cUnit（churn 取自 ${r.churnRef}）`,
      `  Churn_weighted_risk  ${r.churnWeightedRisk}`,
      `  已从 EARC 排序中排除构建物：${r.earcExcluded.join(', ')}` +
        `（命中 ${r.earcExcludedHits.length} 个，未参与排序）`
    )
    r.earcTop20.forEach((row, i) => {
      out.push(
        `  ${String(i + 1).padStart(2)}. ${row.path}` +
        `  churn ${row.churn}  cov ${row.coverage}  cUnit ${row.cUnit}  EARC ${row.earc}`
      )
    })
  }
  return out.join('\n') + '\n'
}

/**
 * 本函数负责计算的 gate 指标键。**只有这些会被覆盖**，其余顶层键原样保留。
 * 写成常量而不是内联对象字面量，是为了让"谁负责哪些键"一眼可见 ——
 * 旧的写法是一次性拼出 `gate: {…8 个键…}` 的整体字面量再覆盖整个文件，
 * 于是任何"别人新增的键"都会被静默丢掉。
 */
const GATE_KEYS = [
  'mCount',
  'mDeletedPct',
  'addAddCount',
  'contractDelCount',
  'importLeakCount',
  'importLeakProductCount',
  'valueTamperCount',
  'valueTamperSoftCount'
]

/**
 * 把 report 摘要写入基线文件（**读-改-写**，不是整体覆盖）。
 *
 * ⚠️ 这段注释记录的是一次**真实的数据丢失**，不是防御性编程：
 * `baseline.json` 现在有两拨写入方 ——
 *   - `decouple-guard --update-baseline`：写 M 面 / 值篡改 / 契约删除等指标；
 *   - `merge-replay --write-baseline`：写 `conflict`（合并冲突面）。
 * 旧实现是"按固定 key 拼一个新对象再 `writeFileSync` 整体覆盖"，于是 guard
 * 每跑一次 `--update-baseline`，`conflict` 连同 31 条冲突文件清单一并消失，
 * 而且**没有任何提示**：下一次 `merge-replay` 只会说"基线缺 conflict 字段"，
 * 没有人会知道是自己上一条命令抹掉的。落地 `conflict` 字段的当天就撞上了这个。
 *
 * 所以现在是：读现有内容当底稿 → 只覆盖本函数负责的键 → 写回 → **复读自检**。
 * 自检失败宁可让 `--update-baseline` 直接失败，也不要静默清零。
 *
 * @param {object} report decouple-guard 的报告对象
 * @param {string} [file] 目标文件，默认仓库内那份（spec 用 tmpdir 副本）
 * @returns {string} 写入的相对路径
 */
function writeBaseline (report, file) {
  const target = file || BASELINE_FILE
  fs.mkdirSync(path.dirname(target), { recursive: true })
  // 1) 读：现有内容即底稿。不存在或坏掉时从空对象起（= 首次建立基线）。
  const existing = readBaselineAt(target)
  const data = Object.assign({}, existing || {})
  // 2) 改：只动本函数负责的键。`conflict` 之类的"别人写的键"一律不碰。
  data.note = '由 decouple-guard.js --update-baseline 生成；仅存基线数值，不存源码内容。' +
    'priority.hotCount/targetCount 为 null 表示上游无待合并改动、指标不可用（不等于 0 个热区）'
  data.generatedAt = new Date().toISOString()
  data.base = report.base
  data.upstream = report.upstream
  const gate = Object.assign({}, data.gate)
  for (const key of GATE_KEYS) {
    gate[key] = report.gate[key]
  }
  data.gate = gate
  const priority = Object.assign({}, data.priority)
  priority.hotCount = report.priority.hotCount
  priority.targetCount = report.priority.targetCount
  data.priority = priority
  // 3) 写前自检：底稿里有 conflict 就必须还在（防"改"这一步把它弄丢）
  assertConflictKept(existing, data, `${target}（写回前）`)
  fs.writeFileSync(target, JSON.stringify(data, null, 2) + '\n')
  // 4) 写后复读自检：序列化/落盘之后再验一次（防"写"这一步把它弄丢）
  assertConflictKept(existing, readBaselineAt(target), `${target}（写回后）`)
  return path.relative(ROOT, target)
}

/**
 * 断言 conflict 字段没被写丢。
 *
 * 只做一件事，但它是这次改动的全部意义：底稿里有 `conflict`，写出来的东西
 * 就必须也有，且 `files.length === count`（数字与清单各说各话时，差集就无从谈起）。
 * 不满足就 throw —— `--update-baseline` 失败是可见的，静默清零是不可见的。
 *
 * @param {object|null} before 写之前的基线
 * @param {object|null} after 写之后（或即将写入）的基线
 * @param {string} where 出错时的定位信息
 * @returns {void}
 */
function assertConflictKept (before, after, where) {
  if (!before || !before.conflict) {
    return
  }
  const got = after && after.conflict
  if (!got) {
    throw new Error(
      `[decouple-guard] 基线写回会丢失 conflict 字段（${where}）：` +
      `底稿有 ${before.conflict.count} 条冲突基线，写出来的没有。` +
      '这说明 writeBaseline 退化成了"按固定 key 拼新对象整体覆盖"。'
    )
  }
  if (!Array.isArray(got.files) || got.files.length !== got.count) {
    throw new Error(
      `[decouple-guard] 基线写回破坏了 conflict 的完整性（${where}）：` +
      `count=${got.count} files.length=${Array.isArray(got.files) ? got.files.length : 'not-array'}`
    )
  }
  if (got.replayedAt !== before.conflict.replayedAt) {
    throw new Error(
      `[decouple-guard] 基线写回改了 conflict.replayedAt（${where}）：` +
      '冲突基线的重放时间是 merge-replay 的记录，guard 不该碰它'
    )
  }
}

/**
 * 门禁比较：返回 { fails, staleBase }。
 *
 * 语义：不得较基线上升。存量（C 型删除行、Import_leak）是既成事实，只拦增量；
 * 治理到 0 后再把基线数值收紧，不在首版制造全红。
 * hotCount/targetCount 是优先级排序指标、不参与门禁，故为 null 不影响判定。
 */
function evaluateGate (report, baseline) {
  const fails = []
  const bg = baseline.gate || {}
  const g = report.gate
  if (typeof bg.mCount === 'number' && g.mCount > bg.mCount) {
    fails.push(`M_count ${g.mCount} > 基线 ${bg.mCount}`)
  }
  if (typeof bg.mDeletedPct === 'number' && g.mDeletedPct > bg.mDeletedPct + 0.5) {
    fails.push(`M_deleted_pct ${g.mDeletedPct}% > 基线 ${bg.mDeletedPct}%`)
  }
  if (typeof bg.addAddCount === 'number' && g.addAddCount > bg.addAddCount) {
    fails.push(`AddAdd_count ${g.addAddCount} > 基线 ${bg.addAddCount}（新增文件与上游撞名）`)
  }
  if (typeof bg.contractDelCount === 'number' && g.contractDelCount > bg.contractDelCount) {
    fails.push(`Contract_del ${g.contractDelCount} > 基线 ${bg.contractDelCount}（C 型契约文件新增删除行）`)
  }
  if (typeof bg.importLeakProductCount === 'number' &&
    g.importLeakProductCount > bg.importLeakProductCount) {
    fails.push(`Import_leak ${g.importLeakProductCount} > 基线 ${bg.importLeakProductCount}` +
      '（新增产品文件依赖了本地已改的上游文件）')
  }
  if (typeof bg.valueTamperCount === 'number' && g.valueTamperCount > bg.valueTamperCount) {
    fails.push(`Value_tamper ${g.valueTamperCount} > 基线 ${bg.valueTamperCount}（本地改写了上游已有的值）`)
  }
  const staleBase = baseline.base && baseline.base !== report.base
    ? `[提示] 基线基于旧 base ${baseline.base.slice(0, 8)}，当前 ${report.base.slice(0, 8)}；\n` +
      '       跨 base 比较只拦上升、不判通过，治理节点后请重新执行 --update-baseline'
    : ''
  return { fails, staleBase }
}

// ---------------------------------------------------------------------------
// 挂载哨兵（--mounts）：出口耦合契约
//
// 上游文件里每一处「挂载本地数据库模块」的 import，都必须被一对哨兵包住：
//   // >>> local:mount <id>
//   import ... from '...'
//   // <<< local:mount <id>
// 并登记在 src/build/decouple/mounts.json。上游重构把这段吞掉/挪走时，
// 编译不一定报错（import 还在但插错上下文），所以只能靠结构判定。
//
// 判据分两层：
//   逐条（对登记表每项）：sentinel-pair / module-match / symbols-match /
//                        top-level / target-is-local
//   全仓闭合：unsentineled（上游文件里指向本地 DB 模块却没有哨兵的 import）
//            unregistered（出现了未登记 id 的哨兵）
// 后两条才是这套机制的真正价值：它不问"登记的还在不在"，而问"还有没有漏网的"。
// ---------------------------------------------------------------------------

const MOUNTS_FILE = path.join(CONF_DIR, 'mounts.json')
const DB_DEPS_FILE = path.join(CONF_DIR, 'db-upstream-deps.json')

// 依赖解析与「双端归属」判定的唯一实现。guard 与 spec 共用，不允许各写一份。
// 关键口径：一处 local:mount 成立 ⟺ 宿主 ∈ 上游 ∧ 被挂模块 ∉ 上游。
// `db-` 前缀不等于本地模块（上游也有 db-fix.js / db-upgrade.js），详见该文件头部。
const {
  resolveModule,
  isDbDomainPath,
  loadUpstreamSourceFiles,
  walkSources,
  dbDomainFiles,
  classifyExternalDeps
} = require('../decouple/dep-resolve.js')

const MOUNT_OPEN_RE = /^[ \t]*\/\/[ \t]*>>>[ \t]*local:mount[ \t]+([\w.-]+)[ \t]*$/gm
const MOUNT_CLOSE_RE = /^[ \t]*\/\/[ \t]*<<<[ \t]*local:mount[ \t]+([\w.-]+)[ \t]*$/gm

/** 读取挂载登记表。 */
function loadMounts (file = MOUNTS_FILE) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!Array.isArray(raw.mounts)) {
    throw new Error(`${path.relative(ROOT, file)} 缺少 mounts 数组`)
  }
  return raw
}

/** 上游基线里的 src/client 源码文件集；git 不可用返回 null（调用方必须显式降级）。 */
function loadUpstreamFiles (base) {
  return loadUpstreamSourceFiles(base)
}

/** 抽出文本里所有哨兵标记，按出现顺序返回。 */
function sentinelsIn (src) {
  const text = String(src === null || src === undefined ? '' : src)
  const out = []
  for (const m of text.matchAll(MOUNT_OPEN_RE)) {
    out.push({ kind: 'open', id: m[1], index: m.index, lineEnd: m.index + m[0].length })
  }
  for (const m of text.matchAll(MOUNT_CLOSE_RE)) {
    out.push({ kind: 'close', id: m[1], index: m.index })
  }
  return out.sort((a, b) => a.index - b.index)
}

/**
 * 把哨兵配对成区间（不校验 id 是否登记）。
 * 供 unsentineled 判定复用：只要 import 落在**任何**哨兵块里就算已挂载。
 * @returns {{id: string, from: number, to: number, open: Object}[]}
 */
function mountBlocks (src) {
  const marks = sentinelsIn(src)
  const out = []
  const openById = new Map()
  for (const mark of marks) {
    if (mark.kind === 'open') {
      if (!openById.has(mark.id)) openById.set(mark.id, [])
      openById.get(mark.id).push(mark)
      continue
    }
    const opens = openById.get(mark.id)
    if (!opens || !opens.length) continue
    const open = opens.shift()
    out.push({ id: mark.id, from: open.lineEnd, to: mark.index, open })
  }
  return out
}

/**
 * 挂载哨兵全量校验。
 *
 * 判据（docs §3.2）：
 *   逐条  sentinel-pair / module-match / symbols-match / top-level /
 *         target-is-local（目标 ∉ 上游基线）/ stale-registration（登记表自身过期）
 *   全仓  unsentineled（上游文件里指向本地模块却没有哨兵的 import）
 *         unregistered（出现未登记 id 的哨兵）
 *
 * **成立条件是一处挂载的两端归属**：宿主 ∈ 上游 ∧ 被挂模块 ∉ 上游。
 * 只判"目标像不像 DB 模块"是不够的 —— 上游自己也有一批 `db-` 前缀文件
 * （`db-fix.js` 修书签数据结构、`db-upgrade.js` 是 store 版本升级），
 * 把 `store.js → ./db-upgrade` 这类**上游→上游**的 import 圈成哨兵，
 * 只会在上游下次动那几行时制造假冲突。
 *
 * `upstreamFiles` 为 null 时，两条需要上游基线的判据（target-is-local 的
 * "不在上游"部分、unsentineled）会被**显式跳过并记入 warnings**，不是静默放过：
 * unit-ci 里不保证有 git，降级必须看得见。
 *
 * @param {Object} registry loadMounts() 的结果
 * @param {{upstreamFiles?: Set<string>|null}} [opts]
 * @returns {{registered: number, found: number, missing: number, duplicate: number,
 *   nested: number, unsentineled: number, unregistered: number,
 *   staleRegistration: number, upstreamChecked: boolean, upstreamBase: string,
 *   warnings: string[],
 *   errors: {id: string|null, file: string, kind: string, detail: string}[]}}
 */
function checkMounts (registry, opts = {}) {
  const upstreamFiles = opts.upstreamFiles || null
  const list = registry.mounts || []
  const stats = {
    registered: list.length,
    found: 0,
    missing: 0,
    duplicate: 0,
    nested: 0,
    unsentineled: 0,
    unregistered: 0,
    staleRegistration: 0,
    upstreamChecked: Boolean(upstreamFiles),
    upstreamBase: registry.upstreamBase || '',
    warnings: [],
    errors: []
  }
  const err = (id, file, kind, detail) => stats.errors.push({ id, file, kind, detail })

  for (const entry of list) {
    const file = entry.file
    const abs = path.join(ROOT, file)
    if (!fs.existsSync(abs)) {
      stats.missing++
      err(entry.id, file, 'missing', '登记的文件不存在')
      continue
    }
    const src = fs.readFileSync(abs, 'utf8')
    const marks = sentinelsIn(src).filter(s => s.id === entry.id)
    const opens = marks.filter(s => s.kind === 'open')
    const closes = marks.filter(s => s.kind === 'close')

    if (!opens.length || !closes.length) {
      stats.missing++
      err(entry.id, file, 'missing',
        `哨兵不完整（>>> ${opens.length} 个，<<< ${closes.length} 个）`)
      continue
    }
    if (opens.length > 1 || closes.length > 1) {
      stats.duplicate++
      err(entry.id, file, 'duplicate',
        `哨兵重复（>>> ${opens.length} 个，<<< ${closes.length} 个）`)
      continue
    }
    const open = opens[0]
    const close = closes[0]
    if (open.index > close.index) {
      stats.duplicate++
      err(entry.id, file, 'order', '>>> 出现在 <<< 之后')
      continue
    }

    // top-level：挂载被推进 if / 三元 / 函数体里时，深度 > 0
    const depth = braceDepthAt(src, open.index)
    if (depth !== 0) {
      stats.nested++
      err(entry.id, file, 'nested', `哨兵不在顶层（花括号净深度 ${depth}）`)
      continue
    }

    const block = src.slice(open.lineEnd, close.index)
    const imports = importsIn(block)
    const wanted = entry.form === 'lazy' ? 'lazy' : 'static'
    const hit = imports.find(i => i.spec === entry.module && i.form === wanted)

    if (!hit) {
      const seen = imports.map(i => `${i.form}:${i.spec}`).join(', ') || '无 import'
      err(entry.id, file, 'module-match',
        `块内没有 from '${entry.module}'（见到：${seen}）`)
      continue
    }
    const missingSymbols = (entry.requiredSymbols || []).filter(s => !hit.symbols.includes(s))
    if (missingSymbols.length) {
      err(entry.id, file, 'symbols-match',
        `缺符号 ${missingSymbols.join(', ')}（实得 ${hit.symbols.join(', ') || '无'}）`)
      continue
    }
    const target = resolveModule(file, entry.module)
    if (!target) {
      // stale-registration：登记表里的条目指向一个不存在的文件。
      // 典型成因是重构后模块被删/改名，条目没跟着清 —— 这种陈旧条目会让
      // 护栏看起来"覆盖完整"，实际那一条早就空转。
      stats.staleRegistration++
      err(entry.id, file, 'stale-registration',
        `登记的目标解析不到：${entry.module} 无对应文件`)
      continue
    }
    // target-is-local：目标必须**不在上游基线**里。
    // 这一条才是挡住 `db-fix.js` / `db-upgrade.js` 的闸 —— 它们是上游文件，
    // 宿主（store.js / sync.js / bookmark-upload.js）也是上游文件，
    // 两端都不属于我们，根本不构成挂载。
    if (upstreamFiles) {
      if (upstreamFiles.has(target)) {
        stats.staleRegistration++
        err(entry.id, file, 'stale-registration',
          `目标 ${target} 是上游基线文件 —— 上游→上游不是挂载，不该登记也不该加哨兵`)
        continue
      }
      if (!isDbDomainPath(target)) {
        err(entry.id, file, 'target-not-local',
          `目标 ${target} 不在 DB 域（components/database/** 或 common/db-*）`)
        continue
      }
    } else {
      stats.warnings.push(
        `${entry.id}：无上游基线文件集，跳过「目标 ∉ 上游」判定`)
    }
    stats.found++
  }

  // 全仓闭合 1：上游文件里指向**本地**模块、却没有落在任何哨兵块里的 import。
  // 「本地」判据 = 目标不在上游基线里。只判 `db-` 前缀会把上游→上游的
  // `db-fix` / `db-upgrade` import 也算成漏挂载，那就荒谬了。
  if (upstreamFiles) {
    for (const file of upstreamFiles) {
      const abs = path.join(ROOT, file)
      if (!fs.existsSync(abs)) continue // 上游有、本地删了（D 面），不算漏挂载
      const src = fs.readFileSync(abs, 'utf8')
      const blocks = mountBlocks(src)
      for (const imp of importsIn(src)) {
        const target = resolveModule(file, imp.spec)
        if (!target) continue
        if (upstreamFiles.has(target)) continue // 上游→上游：不是挂载
        if (!isDbDomainPath(target)) continue // 非 DB 域：不属于本次隔离范围
        const guarded = blocks.some(b => imp.index >= b.from && imp.index < b.to)
        if (guarded) continue
        stats.unsentineled++
        err(null, file, 'unsentineled',
          `import '${imp.spec}'（→ ${target}）不在任何 local:mount 哨兵块内`)
      }
    }
  } else {
    stats.warnings.push(
      '无上游基线文件集（git 不可用）：跳过 unsentineled 与「目标 ∉ 上游」两条判据')
  }

  // 全仓闭合 2：出现了未登记的哨兵 id（抓拼写错、抓新挂载点没登记）
  const known = new Set(list.map(m => m.id))
  for (const file of walkSources(path.join(ROOT, 'src/client'))) {
    for (const mark of sentinelsIn(fs.readFileSync(path.join(ROOT, file), 'utf8'))) {
      if (mark.kind !== 'open' || known.has(mark.id)) continue
      stats.unregistered++
      err(mark.id, file, 'unregistered', '哨兵 id 未登记在 mounts.json')
    }
  }

  return stats
}

/** 挂载哨兵的人读报告。 */
function renderMounts (m) {
  const out = [
    `mounts: ${m.registered} registered / ${m.found} found / ${m.missing} missing / ` +
      `${m.duplicate} duplicate / ${m.nested} nested / ` +
      `${m.unsentineled} unsentineled / ${m.unregistered} unregistered / ` +
      `${m.staleRegistration} stale`,
    `mounts-upstream: ${m.upstreamChecked
      ? `已按 ${m.upstreamBase} 校验上游基线`
      : '未校验（无上游基线文件集）'}`
  ]
  m.warnings.forEach(w => out.push(`  [警告] ${w}`))
  if (m.errors.length) {
    out.push('', `[挂载] 发现 ${m.errors.length} 处问题：`)
    m.errors.forEach(e => {
      out.push(`  - ${e.file} [${e.kind}] ${e.id === null ? '' : e.id + '：'}${e.detail}`)
    })
    out.push('', '修法：哨兵块必须成对包住整条 import，位于顶层，并登记在 src/build/decouple/mounts.json')
  }
  return out.join('\n') + '\n'
}

/**
 * DB 域内部相对 import 图（只保留两端都在域内的边）。
 *
 * 供「域内无环」判据使用：跨到域外的边不在这里出现，因为它们不是环的候选
 * （域外节点不在 nodes 集合里，Tarjan 会跳过）。
 * @returns {Map<string, string[]>} 邻接表，邻居已去重并排序
 */
function dbDomainImportGraph () {
  const files = dbDomainFiles()
  const inDomain = new Set(files)
  const graph = new Map()
  for (const file of files) {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8')
    const targets = importsIn(src)
      .map(imp => resolveModule(file, imp.spec))
      .filter(target => target && inDomain.has(target))
    graph.set(file, [...new Set(targets)].sort())
  }
  return graph
}

/**
 * 数据库域外来依赖扫描（--direction / --sync-deps）。
 *
 * 按**双端归属**拆成两类，这个拆分是闸门有效性的前提：
 *   upstreamDeps   目标是上游文件 → 这才是隔离闸门，新增即红
 *   localSiblings  目标是本地新增文件 → 零暴露，自动归类，不进白名单
 * 23 条混在一起的话，本地那 12 条永远不可能被上游动到，却占了近一半，
 * 把真正暴露的 11 条稀释掉；而且 `derived == whitelisted` 会变得很容易满足。
 *
 * 归属判据是 `git ls-tree <base>` 的成员关系（不是文件名前缀 —— 见 dep-resolve.js）。
 * git 不可用时 classified=false，只做「并集一致」校验并在报告里写明降级。
 *
 * @param {{upstream?: Set<string>|null}} [opts]
 * @returns {{classified: boolean, upstreamDeps: Object[], localSiblings: Object[], all: Object[]}}
 */
function deriveDbDomainDeps (opts = {}) {
  return classifyExternalDeps(dbDomainFiles(), {
    resolve: resolveModule,
    importsIn,
    upstream: opts.upstream || null,
    inDomain: isDbDomainPath
  })
}

/**
 * 派生依赖与白名单的差集校验。
 *
 * 两侧都报：派生多出来 = 未登记的外部依赖（洞 3 扩散）；白名单多出来 = 陈旧条目。
 * 只拦新增的话，陈旧条目会永远留着，白名单逐渐变成一份"历史清单"而不是契约。
 *
 * @param {{classified: boolean, upstreamDeps: Object[], localSiblings: Object[], all: Object[]}} derived
 * @param {{upstreamDeps?: Object[], localSiblings?: Object[]}} whitelist
 * @returns {{classified: boolean, upstream: number, local: number, registered: number,
 *   missing: string[], stale: string[], passed: boolean}}
 */
function checkDbDomainDeps (derived, whitelist) {
  const wl = whitelist || {}
  const regUpstream = (wl.upstreamDeps || []).map(x => x.file)
  const regLocal = (wl.localSiblings || []).map(x => x.file)
  const registered = new Set([...regUpstream, ...regLocal])

  // git 不可用：无法分类，退化为「并集一致」校验并显式标记
  const derivedAll = derived.classified
    ? [...derived.upstreamDeps, ...derived.localSiblings].map(x => x.file)
    : derived.all.map(x => x.file)
  const dset = new Set(derivedAll)
  const missing = [...dset].filter(f => !registered.has(f)).sort()
  const stale = [...registered].filter(f => !dset.has(f)).sort()

  return {
    classified: derived.classified,
    upstream: derived.upstreamDeps.length,
    local: derived.localSiblings.length,
    registered: registered.size,
    missing,
    stale,
    passed: missing.length === 0 && stale.length === 0
  }
}

/**
 * `--mounts` 模式：计算并返回结果，不直接输出。
 * 输出交给调用方，这样 `--mounts --direction --json` 能拼成一个合法 JSON 文档
 * （各印各的会得到两个连续 JSON 对象，消费方 JSON.parse 直接炸）。
 * @returns {{code: number, json: Object, text: string}}
 */
function runMountsGate (opts = {}) {
  const registry = loadMounts()
  const upstreamFiles = loadUpstreamFiles(registry.upstreamBase)
  const result = checkMounts(registry, { upstreamFiles })
  return {
    code: result.errors.length === 0 ? 0 : 1,
    json: { mounts: { ...result, pass: result.errors.length === 0 } },
    text: renderMounts(result)
  }
}

/** `--direction` 模式：数据库域外依赖白名单是否与派生集合一致。同样只算不印。 */
function runDirectionGate () {
  let raw = {}
  try {
    raw = JSON.parse(fs.readFileSync(DB_DEPS_FILE, 'utf8'))
  } catch (e) {
    raw = {}
  }
  const upstream = loadUpstreamFiles(raw.upstreamBase)
  const derived = deriveDbDomainDeps({ upstream })
  const result = checkDbDomainDeps(derived, raw)

  const out = [
    `direction: ${result.upstream} upstream + ${result.local} local = ` +
      `${result.upstream + result.local} derived / ${result.registered} whitelisted / ` +
      `${result.missing.length} missing / ${result.stale.length} stale`
  ]
  if (!result.classified) {
    out.push('  [警告] 无上游基线文件集（git 不可用）：退化为「并集一致」校验，未做归属分类')
  }
  result.missing.forEach(f => out.push(`  - 未登记的域外依赖 ${f}`))
  result.stale.forEach(f => out.push(`  - 白名单陈旧条目 ${f}`))

  return {
    code: result.passed ? 0 : 1,
    json: {
      direction: {
        ...result,
        upstreamDeps: derived.upstreamDeps,
        localSiblings: derived.localSiblings
      }
    },
    text: out.join('\n') + '\n'
  }
}

/**
 * `--sync-mounts`：用扫描结果重写 mounts.json，不靠人记条数。
 *
 * 为什么必须有这个入口：两边手改同一个文件必然产生语义分歧（不是格式分歧），
 * md5 校验也救不了。让"多少条、哪一条"永远由代码决定。
 *
 * 已有条目按 `file|module` 匹配，保留其 `id` / `purpose` / `form`；
 * 新发现的条目用 `id` 自动生成、`purpose: ""` 占位，并在报告里列出让人补。
 */
function runSyncMounts () {
  const registry = loadMounts()
  const upstreamFiles = loadUpstreamFiles(registry.upstreamBase)
  if (!upstreamFiles) {
    process.stderr.write('[decouple-guard] --sync-mounts 需要 git 取上游基线，无法降级\n')
    return 2
  }
  const existing = new Map(registry.mounts.map(m => [`${m.file}|${m.module}`, m]))
  const found = []
  for (const file of [...upstreamFiles].sort()) {
    const abs = path.join(ROOT, file)
    if (!fs.existsSync(abs)) continue
    const src = fs.readFileSync(abs, 'utf8')
    for (const imp of importsIn(src)) {
      const target = resolveModule(file, imp.spec)
      if (!target) continue
      if (upstreamFiles.has(target)) continue // 上游→上游不是挂载
      if (!isDbDomainPath(target)) continue
      found.push({ file, module: imp.spec, symbols: imp.symbols, form: imp.form })
    }
  }
  const next = []
  const added = []
  for (const hit of found) {
    const key = `${hit.file}|${hit.module}`
    const prev = existing.get(key)
    if (prev) {
      next.push(prev)
      existing.delete(key)
      continue
    }
    const id = mountIdOf(hit.file, hit.module)
    next.push({
      id,
      file: hit.file,
      module: hit.module,
      requiredSymbols: hit.symbols,
      ...(hit.form === 'lazy' ? { form: 'lazy' } : {}),
      purpose: ''
    })
    added.push(id)
  }
  const removed = [...existing.values()].map(m => m.id)
  const out = { ...registry, mounts: next }
  fs.writeFileSync(MOUNTS_FILE, JSON.stringify(out, null, 2) + '\n')

  const lines = [
    `sync-mounts: ${next.length} entries / ${added.length} added / ${removed.length} removed`
  ]
  added.forEach(id => lines.push(`  + ${id}`))
  removed.forEach(id => lines.push(`  - ${id}`))
  if (added.length) lines.push('新增条目的 purpose 为空，请补一句人读说明')
  process.stdout.write(lines.join('\n') + '\n')
  return 0
}

/** 由 file + module 生成稳定的哨兵 id（同 file 内唯一即可）。 */
function mountIdOf (file, moduleSpec) {
  const base = path.basename(file).replace(/\.(js|jsx)$/, '')
  const mod = moduleSpec
    .replace(/^\.\//, '')
    .replace(/^(\.\.\/)+/, '')
    .replace(/\.(js|jsx)$/, '')
    .replace(/\//g, '-')
  const dir = file.split('/').slice(2, -1).slice(-1)[0] || ''
  return `${base === 'index' ? dir : base}-${mod}`.toLowerCase()
}

async function main () {
  if (hasFlag('help')) {
    process.stdout.write('用法见 docs/fork-upstream-decouple-design.md §8\n')
    return 0
  }

  // 两个独立维度的门禁：都不依赖 base/upstream 比较，先分流免得白等 git。
  // 允许同时给：`--mounts --direction` 一次跑完两个，任一红即整体红；
  // --json 时合并成一个 JSON 文档（各印各的会得到两个连续对象，消费方 parse 会炸）。
  if (hasFlag('mounts') || hasFlag('direction')) {
    const runs = []
    if (hasFlag('mounts')) runs.push(runMountsGate())
    if (hasFlag('direction')) runs.push(runDirectionGate())
    if (hasFlag('json')) {
      process.stdout.write(JSON.stringify(Object.assign({}, ...runs.map(r => r.json)), null, 2) + '\n')
    } else {
      process.stdout.write(runs.map(r => r.text).join(''))
    }
    return runs.reduce((code, r) => Math.max(code, r.code), 0)
  }
  if (hasFlag('sync-mounts')) {
    return runSyncMounts()
  }

  const base = resolveBase()
  const upstream = getOpt('upstream', 'upstream/master')
  const hotUnavailable = isHotUnavailable(base, upstream)
  const needRisk = hasFlag('risk')

  // 第一波：四个互不依赖的重请求并行。串行执行会白等 1.3s+。
  //   patch    M/D 面补丁 → 增删行统计 + 值篡改扫描（一次 diff 两用）
  //   added    本地新增文件清单 → Import_leak 扫描入口
  //   upAdded  上游新增文件清单（上游无待合并改动时必然为空，跳过）
  //   churn    最近 12 个月上游各文件提交数（只在 --risk 时取）
  const [patch, addedRaw, upAddedRaw, churnRaw] = await Promise.all([
    gitAsync(['diff', '--diff-filter=MD', base, 'HEAD']),
    gitAsync(['diff', '--name-only', '--diff-filter=A', base, 'HEAD']),
    hotUnavailable
      ? Promise.resolve('')
      : gitAsync(['diff', '--name-only', '--diff-filter=A', base, upstream]),
    needRisk
      ? gitAsync([
        'log',
        `--since=${CHURN_MONTHS} months ago`,
        '--name-only',
        '--pretty=format:',
        upstream
      ])
      : Promise.resolve('')
  ])

  const { stats: ns, deleted } = parsePatchStats(patch)
  const mFiles = [...ns.keys()].filter(p => !deleted.has(p))
  const aFiles = lines(addedRaw)
  const mSet = new Set(mFiles)

  let add = 0
  let del = 0
  for (const f of mFiles) {
    const st = ns.get(f)
    if (st) {
      add += st.a
      del += st.r
    }
  }
  const mDeletedPct = add + del > 0 ? (del * 100) / (add + del) : 0

  const upAdded = new Set(lines(upAddedRaw))
  const addAdd = aFiles.filter(f => upAdded.has(f))

  // 优先级指标：上游无待合并改动时没有定义，输出 null 而不是 0。
  // 同理，此时上游没有新增文件，AddAdd 交集必然为空（上面已跳过那次 diff）。
  const upTouched = hotUnavailable
    ? new Set()
    : new Set(parseNameStatus(await gitAsync(['diff', '--name-status', base, upstream])).map(c => c.path))
  const hot = hotUnavailable ? [] : mFiles.filter(f => upTouched.has(f))
  const targets = hot.filter(f => {
    const st = ns.get(f) || { a: 0, r: 0 }
    return st.a + st.r >= 100
  })

  // C 型契约文件删除行
  const contracts = readContractFiles()
  const contractDel = contracts
    .map(f => ({ path: f, r: (ns.get(f) || { r: 0 }).r }))
    .filter(x => x.r > 0)

  // 第二波：两个互不依赖的重请求并行
  //   leaks    git grep 扫全部新增文件
  //   lineMap  base 版本行数（只在 risk/classify 需要）
  const needLines = needRisk || hasFlag('classify')
  const [leaks, lineMap] = await Promise.all([
    checkImportLeak(mSet, aFiles),
    needLines ? baseLineCounts(mFiles, base) : Promise.resolve(new Map())
  ])
  const leakProduct = leaks.filter(l => !l.test)
  // 趋势观察用：把**发起方**是 `-local.*` 的那些 leak 排除掉。
  //
  // 为什么要有第二个数（2026-12-02，L3 整文件 fork 落地之后）：
  // Import_leak 的口径是"**新增文件** import 了本地已改的上游文件"。整文件 fork
  // 会一次性做两件事 ——
  //   ① 把本地实现 `cp` 成 `foo-local.js`（这是新增文件，它照原样 import 同一批
  //      本地已改模块 → 每条边都记一次 leak）；
  //   ② 同时把宿主 `foo.js` 还原成上游原文（宿主退出「本地已改」集合，它自己不再
  //      import 任何本地东西 → 原来那些边不再被计）。
  // 于是 importLeak **必然被 fork 抬高**，抬多少只取决于被 fork 文件原来 import
  // 了几个本地模块，与"解耦做得怎么样"无关。一轮 4 个 fork 就把它从 57 抬到 72，
  // 把门禁的天花板永久抬高 15 —— 下次再涨 15 也不会有人注意到。
  //
  // 但**不能**因此把 `-local.*` 从 leak 里剔除（那等于给"以后有人把新文件命名成
  // foo-local.js 来躲门禁"留了后门）。所以：门禁仍然只看
  // `importLeakProductCount`（现口径，含 -local），这一个只做**趋势对照**，
  // 供人判断"这次的增量是 fork 造成的，还是真的新增了跨边界依赖"。
  const leakProductExcludingLocal = leakProduct.filter(l => !isLocalImplPath(l.from))
  const tamper = scanValueTamper(patch)

  const report = {
    base,
    upstream,
    head: git(['rev-parse', '--short', 'HEAD']).trim(),
    gate: {
      mCount: mFiles.length,
      mDeletedPct: Number(mDeletedPct.toFixed(1)),
      addAddCount: addAdd.length,
      addAddFiles: addAdd,
      contractDelCount: contractDel.reduce((s, x) => s + x.r, 0),
      contractDelFiles: contractDel,
      importLeakCount: leaks.length,
      importLeakProductCount: leakProduct.length,
      // 只做趋势观察：**不参与门禁判定、也不写进 baseline.json**（见上方长注释）
      importLeakProductCountExcludingLocal: leakProductExcludingLocal.length,
      importLeak: leaks.slice(0, 50),
      importLeakProduct: leakProduct.slice(0, 50),
      valueTamperCount: tamper.hard.length,
      valueTamperFiles: tamper.hard,
      valueTamperSoftCount: tamper.soft.length,
      valueTamperSoft: tamper.soft
    },
    priority: {
      hotUnavailable,
      hotCount: hotUnavailable ? null : hot.length,
      targetCount: hotUnavailable ? null : targets.length,
      targetFiles: targets
    }
  }

  if (hasFlag('classify')) {
    const buckets = classify(mFiles, ns, lineMap)
    report.classify = {
      I: buckets.I.length,
      A: buckets.A.length,
      M: buckets.M.length,
      R: buckets.R.length
    }
  }

  if (needRisk) {
    report.risk = computeRisk(mFiles, ns, lineMap, parseChurn(churnRaw), upstream)
  }

  // --update-baseline：写基线优先于门禁比较，只落一份数值快照
  if (hasFlag('update-baseline')) {
    const rel = writeBaseline(report)
    if (hasFlag('json')) {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n')
      process.stderr.write(`\n基线已写入 ${rel}\n`)
    } else {
      process.stdout.write(renderReport(report))
      process.stdout.write(`\n基线已写入 ${rel}\n`)
    }
    return 0
  }

  const baseline = readBaseline()
  if (!baseline) {
    const hint = '\n[提示] 尚无基线文件，先执行 --update-baseline 建立基线后再接入 CI\n'
    if (hasFlag('json')) {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n')
      process.stderr.write(hint)
    } else {
      process.stdout.write(renderReport(report))
      process.stdout.write(hint)
    }
    return 0
  }

  const { fails, staleBase } = evaluateGate(report, baseline)
  const passed = fails.length === 0

  // --json 必须只输出 JSON（否则调用方 JSON.parse 会挂在尾部的门禁文本上），
  // 门禁结果放进 report.gateResult，人读提示一律走 stderr。
  if (hasFlag('json')) {
    report.gateResult = { passed, fails }
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
    if (staleBase) process.stderr.write(`\n${staleBase}\n`)
    return passed ? 0 : 1
  }

  process.stdout.write(renderReport(report))
  if (staleBase) process.stdout.write(`\n${staleBase}\n`)
  if (!passed) {
    process.stdout.write('\n[门禁] 未通过：\n' + fails.map(f => `  - ${f}`).join('\n') + '\n')
    return 1
  }
  process.stdout.write('\n[门禁] 通过（相对基线未上升）\n')
  return 0
}

// 下游提前关闭管道（如 `| head`）时不要崩：退出码保持业务语义
process.stdout.on('error', e => {
  if (e.code !== 'EPIPE') throw e
})

// require 进来只拿纯函数（spec 用），不跑门禁；CLI 行为不变。
if (require.main === module) {
  main().then(code => {
    process.exitCode = code
  }).catch(e => {
    process.stderr.write(`[decouple-guard] ${e.message}\n`)
    process.exitCode = 2
  })
}

module.exports = {
  loadMounts,
  loadUpstreamFiles,
  sentinelsIn,
  mountBlocks,
  checkMounts,
  renderMounts,
  runMountsGate,
  runDirectionGate,
  resolveModule,
  isDbDomainPath,
  walkSources,
  dbDomainFiles,
  dbDomainImportGraph,
  deriveDbDomainDeps,
  checkDbDomainDeps,
  mountIdOf,
  // 基线读写：契约 spec 要在 tmpdir 副本上模拟一次 --update-baseline，
  // 验"conflict 不会丢"。绝不可以在真仓库的 baseline.json 上跑。
  writeBaseline,
  readBaselineAt,
  assertConflictKept,
  GATE_KEYS,
  // 趋势观察口径的单测入口（不参与门禁），见 decouple-import-leak-trend.spec.js
  isLocalImplPath,
  BASELINE_FILE
}
