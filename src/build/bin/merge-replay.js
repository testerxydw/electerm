/**
 * 合并冲突重放（只读）：把「历史上那次真合并」重算一遍，数冲突文件，并与
 * `src/build/decouple/baseline.json` 记录的 `conflict` 基线做差集。
 *
 * 它存在的理由是一个具体的缺口：`decouple-guard.js` 的门禁里有 M_count、
 * Import_leak、Value_tamper、Contract_del、AddAdd_count —— **一个冲突数字都没有**。
 * 于是「解耦有没有让未来合并更省事」这件事，长期只能靠人回忆，无法回归、
 * 无法进 CI，也没人能在评审里指出它变差了。
 *
 * ## 三条容易踩空的口径（都写进输出文案里，避免下次又被误读）
 *
 * 1. **`merge-tree` 只能重放已发生的合并，不能预测下一次。**
 *    它计算的是「把 A 合进 B 会撞哪些文件」，用的是**当下的**对象库。
 *    所以它回答的是"如果现在发生那次合并，会撞几个文件"，不是"上游下次更新
 *    会撞几个"。
 *
 * 2. **`upstream == merge-base` 时必须输出 `no-signal`，不能输出「0 冲突通过」。**
 *    这是本项目真实踩过的坑：`git rev-list --count HEAD..upstream/master` = 0
 *    时，`merge-tree` 会老老实实返回 exit 0 且零冲突文件 —— 但那是因为
 *    **上游一个字都没动**，不是因为解耦做得好。把这种情况报成"0 冲突"，
 *    就会有人拿它当成果引用。因此本脚本先算 `base..upstream` 的提交数，
 *    为 0 就打 `no-signal` 并用**退出码 2**（不是 0、也不是 1）退出。
 *
 * 3. **冲突文件数不是收益指标，只是冲突面的上界近似。**
 *    文件被 decouple 外提后仍可能因为别的改动而冲突；真正的收益要按
 *    "变更行"分开记账（见路线图 §4.1 的四条读数）。
 *
 * ## 用法
 *
 *   node src/build/bin/merge-replay.js                       # 用 baseline 里的 base/upstream 重放
 *   node src/build/bin/merge-replay.js --base 126cc1b6 --upstream 6f0ec43c
 *   node src/build/bin/merge-replay.js --json               # 机器可读
 *   node src/build/bin/merge-replay.js --no-gate            # 只报不拦（比基线上升也 exit 0）
 *   node src/build/bin/merge-replay.js --write-baseline     # 把本次结果写回 baseline.conflict
 *
 * ## 退出码
 *
 *   0  有信号且冲突数 ≤ 基线（或在 --no-gate 下不拦）
 *   1  有信号且冲突数 > 基线（解耦退步，或上游新增改动撞到本地）
 *   2  no-signal：上游相对 base 没有新提交，本次重放不构成度量
 *   3  无法执行（git 太旧 / 基线缺 conflict 字段 / merge-tree 报错）
 *
 * 全程不建 merge commit、不动任何 ref、不改工作区：`--write-tree` 只往对象库里
 * 写树对象（与 `git stash create` 同类行为），必要时可用 `git gc` 回收。
 */

const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const REPO = path.resolve(__dirname, '../../..')
const BASELINE_FILE = path.join(REPO, 'src/build/decouple/baseline.json')

const EXIT_OK = 0
const EXIT_REGRESSED = 1
const EXIT_NO_SIGNAL = 2
const EXIT_UNUSABLE = 3

/**
 * 跑一条 git 命令。
 * @param {string[]} args git 参数（不含 `git` 本身）
 * @returns {{status: number, stdout: string, stderr: string, error: Error|null}}
 */
function git (args) {
  const res = spawnSync('git', args, {
    cwd: REPO,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    // 强制英文 + 稳定格式：`merge-tree` 会把 `Auto-merging <path>` 这类**信息行**
    // 一起打进 stdout，中文 locale 下变成 `自动合并 <path>`，任何按前缀过滤的
    // 解析都会静默失效 —— 这类"只在中文机器上错"的坑不值得踩第二次。
    env: Object.assign({}, process.env, { LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C' })
  })
  return {
    status: typeof res.status === 'number' ? res.status : EXIT_UNUSABLE,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null
  }
}

/**
 * 解析命令行。
 * @param {string[]} argv process.argv.slice(2)
 * @returns {{base: string|null, upstream: string|null, json: boolean,
 *   noGate: boolean, writeBaseline: boolean, help: boolean}}
 */
function parseArgs (argv) {
  const out = {
    base: null,
    upstream: null,
    baseline: null,
    json: false,
    noGate: false,
    writeBaseline: false,
    help: false
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') out.json = true
    else if (arg === '--no-gate') out.noGate = true
    else if (arg === '--write-baseline') out.writeBaseline = true
    else if (arg === '--help' || arg === '-h') out.help = true
    else if (arg === '--base') {
      out.base = argv[i + 1] || null
      i += 1
    } else if (arg === '--upstream') {
      out.upstream = argv[i + 1] || null
      i += 1
    } else if (arg === '--baseline') {
      out.baseline = argv[i + 1] || null
      i += 1
    } else if (arg.startsWith('--base=')) out.base = arg.slice('--base='.length)
    else if (arg.startsWith('--upstream=')) out.upstream = arg.slice('--upstream='.length)
    else if (arg.startsWith('--baseline=')) out.baseline = arg.slice('--baseline='.length)
  }
  return out
}

function usage () {
  return [
    '用法：node src/build/bin/merge-replay.js [--base <rev>] [--upstream <rev>] [--baseline <path>] [--json] [--no-gate] [--write-baseline]',
    '',
    '  --base <rev>        合并目标（默认取 baseline.json 的 base）',
    '  --upstream <rev>    被合入的上游（默认取 baseline.json 的 upstream）',
    '  --baseline <path>   换一份基线比对（默认 src/build/decouple/baseline.json）',
    '  --json              输出机器可读 JSON',
    '  --no-gate           冲突数超过基线也不 exit 1',
    '  --write-baseline    把本次结果写回该基线的 conflict 字段（不动其它字段）',
    '',
    '常用：',
    '  # 复现设计文档 §12 记录的那次合并（31 个冲突文件）',
    '  node src/build/bin/merge-replay.js --base 126cc1b6 --upstream 6f0ec43c',
    '  # 上游一有新提交，用下面这条度量"今天合并会不会更糟"',
    '  node src/build/bin/merge-replay.js --base HEAD --upstream upstream/master',
    '',
    `退出码：0 正常 / 1 比基线上升 / 2 no-signal（上游没新提交，无度量意义） / ${EXIT_UNUSABLE} 无法执行`
  ].join('\n')
}

/**
 * 读基线文件。
 * @param {string} [file] 基线路径，默认仓库内那份
 * @returns {object|null} 解析后的基线；文件不存在或坏掉时返回 null
 */
function readBaseline (file) {
  const target = file || BASELINE_FILE
  if (!fs.existsSync(target)) return null
  try {
    return JSON.parse(fs.readFileSync(target, 'utf8'))
  } catch (err) {
    return null
  }
}

/**
 * 解析 `git merge-tree --write-tree --no-messages --name-only` 的输出。
 *
 * 成功（无冲突）时输出只有一行 tree OID；有冲突时首行是 tree OID，其后每个
 * 冲突文件一行。返回的文件路径是**仓库根相对**的。
 *
 * 注意（实测踩过）：即使加了 `--name-only`，`merge-tree` 仍会把
 * `Auto-merging <path>` / `CONFLICT (contents)` 这类**信息行**混进同一段输出，
 * 而且它们会被 locale 翻译（中文机器上是 `自动合并 <path>`）。所以这里做了
 * 两件事：命令上带 `--no-messages`，解析上再按"没有空白前缀"过滤一遍 ——
 * 双保险，因为信息行是"看起来像文件、其实不是"的那种脏数据，一旦混进来，
 * 冲突数会凭空变大且**没有任何报错**。
 *
 * @param {{status: number, stdout: string, stderr: string}} res merge-tree 的结果
 * @returns {{count: number, files: string[], tree: string|null}}
 */
function parseMergeTree (res) {
  const lines = String(res.stdout || '').split('\n').map(line => line.replace(/\r$/, ''))
  const nonEmpty = lines.filter(line => line.trim() !== '')
  if (res.status === EXIT_OK) {
    return { count: 0, files: [], tree: nonEmpty.length ? nonEmpty[0].trim() : null }
  }
  if (res.status !== 1) {
    return { count: -1, files: [], tree: null }
  }
  const tree = nonEmpty.length ? nonEmpty[0].trim() : null
  const files = nonEmpty.slice(1)
    .map(line => line.trim())
    // 信息行（`Auto-merging x` / `自动合并 x` / `CONFLICT (...)`）含空白或含
    // 大写关键词；真路径既没有空格也没有这些前缀
    .filter(line => Boolean(line) && !/\s/.test(line))
    .filter(line => !/^(CONFLICT|Auto-merging|自动合并)\b/.test(line))
    .sort()
  return { count: files.length, files, tree }
}

/**
 * 与基线做差集。
 *
 * 三个集合的语义（这条是给人看的，不是给机器看的）：
 *   - gone    ：基线里有、现在没了 —— 外提/整文件 fork 真的消掉了一个冲突面（唯一算成果的那一类）
 *   - persist ：两边都有 —— 还没动到，属存量
 *   - new     ：现在有、基线里没有 —— 新出现的冲突面（上游新增改动，或本地新增改动撞上）
 *
 * @param {string[]} current 本次冲突文件
 * @param {string[]} baselineFiles 基线冲突文件
 * @returns {{gone: string[], persist: string[], new: string[]}}
 */
function diffAgainstBaseline (current, baselineFiles) {
  const cur = new Set(current || [])
  const base = new Set(baselineFiles || [])
  const gone = [...base].filter(file => !cur.has(file)).sort()
  const persist = [...base].filter(file => cur.has(file)).sort()
  const added = [...cur].filter(file => !base.has(file)).sort()
  return { gone, persist, new: added }
}

/**
 * 把本次结果写回 baseline.json 的 `conflict` 字段。
 *
 * **只动 conflict**：mCount / valueTamper 等既有字段原样保留 —— 它们是
 * decouple-guard 的口径，由 `decouple-guard.js --update-baseline` 负责；
 * 本脚本管的是 guard 完全没覆盖的那一块。
 * @param {object} baseline 现有基线对象
 * @param {{count: number, files: string[]}} replay 本次重放结果
 * @param {{base: string, baseSha: string, upstream: string, upstreamSha: string}} refs
 *   使用的引用：同时记下"用户写的名字"与"解析后的 sha"，前者可读、后者可比
 * @param {string} [file] 目标文件，默认仓库内那份
 * @returns {string} 写入的相对路径
 */
function writeConflictToBaseline (baseline, replay, refs, file) {
  const target = file || BASELINE_FILE
  const next = Object.assign({}, baseline)
  next.conflict = {
    note: '由 merge-replay.js --write-baseline 生成。files 为仓库根相对路径。' +
      '该数字是「重放 ref 指定的那次合并」的冲突文件数，不是对未来上游更新的预测；' +
      'gate 时用 --base/--upstream 指定要度量的窗口，与本字段的 count/files 比对',
    count: replay.count,
    files: replay.files.slice(),
    base: refs.base,
    baseSha: refs.baseSha,
    upstream: refs.upstream,
    upstreamSha: refs.upstreamSha,
    replayedAt: new Date().toISOString()
  }
  fs.writeFileSync(target, JSON.stringify(next, null, 2) + '\n')
  return path.relative(REPO, target)
}

function main () {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    process.stdout.write(usage() + '\n')
    return EXIT_OK
  }

  // --baseline 让契约 spec 能指向临时基线验证"退步 → exit 1"，不必去动仓库里那份
  const baselinePath = args.baseline ? path.resolve(REPO, args.baseline) : BASELINE_FILE
  const baseline = readBaseline(baselinePath)
  if (!baseline) {
    console.error(`[merge-replay] 读不到基线：${path.relative(REPO, baselinePath)}`)
    return EXIT_UNUSABLE
  }
  // 写基线时允许 conflict 字段还不存在（首次建立基线的路径）；只读比对时必须
  // 有它，否则"没有基线"会被静默当成"基线是 0 个冲突"，于是任何结果都算退步。
  const hasConflict = baseline.conflict && Array.isArray(baseline.conflict.files) &&
    typeof baseline.conflict.count === 'number'
  if (!hasConflict && !args.writeBaseline) {
    console.error(
      '[merge-replay] 基线缺 conflict 字段（{count, files}）。先用 ' +
      '`node src/build/bin/merge-replay.js --base <rev> --upstream <rev> --write-baseline` 建立。'
    )
    return EXIT_UNUSABLE
  }

  const base = args.base || baseline.base
  const upstream = args.upstream || baseline.upstream
  if (!base || !upstream) {
    console.error('[merge-replay] 缺 base / upstream：基线里没有，命令行也没给')
    return EXIT_UNUSABLE
  }

  const ver = git(['--version'])
  if (ver.status !== EXIT_OK) {
    console.error('[merge-replay] 找不到 git')
    return EXIT_UNUSABLE
  }
  // --write-tree 需要 git >= 2.38；太旧会直接报 unknown option，这里提前说清
  const versionMatch = /git version (\d+)\.(\d+)/.exec(ver.stdout)
  if (!versionMatch) {
    console.error(`[merge-replay] 看不懂 git 版本：${ver.stdout.trim()}`)
    return EXIT_UNUSABLE
  }
  const majorVer = Number(versionMatch[1])
  const minorVer = Number(versionMatch[2])
  if (majorVer < 2 || (majorVer === 2 && minorVer < 38)) {
    console.error(
      `[merge-replay] git ${majorVer}.${minorVer} 不支持 merge-tree --write-tree（需 >= 2.38）`
    )
    return EXIT_UNUSABLE
  }

  const resolve = (rev) => git(['rev-parse', '--verify', `${rev}^{commit}`])
  const baseRev = resolve(base)
  const upstreamRev = resolve(upstream)
  if (baseRev.status !== EXIT_OK || upstreamRev.status !== EXIT_OK) {
    console.error(`[merge-replay] 无法解析引用：base=${base} upstream=${upstream}`)
    return EXIT_UNUSABLE
  }
  const baseSha = baseRev.stdout.trim()
  const upstreamSha = upstreamRev.stdout.trim()

  // ── 无信号检测（本脚本最重要的一段）────────────────────────────────
  // 只有当 upstream 相对 base **有提交**时，merge-tree 的结果才是一次度量；
  // 否则它只是在说"这两个提交之间没有差异"，会被误读成"0 冲突 = 解耦成功"。
  const aheadRaw = git(['rev-list', '--count', `${baseSha}..${upstreamSha}`])
  const aheadCount = aheadRaw.status === EXIT_OK ? Number(aheadRaw.stdout.trim()) : -1
  const behindRaw = git(['rev-list', '--count', `${upstreamSha}..${baseSha}`])
  const behindCount = behindRaw.status === EXIT_OK ? Number(behindRaw.stdout.trim()) : -1
  const mergeBaseRaw = git(['merge-base', baseSha, upstreamSha])
  const mergeBase = mergeBaseRaw.status === EXIT_OK ? mergeBaseRaw.stdout.trim() : null

  const noSignal = aheadCount === 0
  if (noSignal) {
    const payload = {
      signal: 'no-signal',
      reason: `upstream(${upstream}@${upstreamSha.slice(0, 8)}) 相对 base(${base}@${baseSha.slice(0, 8)}) 没有新提交` +
        `（git rev-list --count base..upstream = 0${mergeBase ? `，merge-base=${mergeBase.slice(0, 8)}` : ''}）`,
      base: baseSha,
      upstream: upstreamSha,
      mergeBase,
      aheadCount,
      behindCount
    }
    if (args.json) {
      process.stdout.write(JSON.stringify(payload, null, 2) + '\n')
    } else {
      console.error(`[merge-replay] no-signal: ${payload.reason}`)
      console.error(
        '[merge-replay] 这**不是**「0 冲突通过」：上游一个字都没动，合并是快进，没有可比对的窗口。' +
        '要度量冲突面，请重放一次历史上真实的合并（例如 --base 126cc1b6 --upstream 6f0ec43c）。'
      )
    }
    // 明确用 2：既能被 shell 判成失败，又能和"退步"（1）区分开 —— 两者要采取
    // 的动作完全不同（前者去换引用，后者去处理退步）。
    return EXIT_NO_SIGNAL
  }

  const replayed = git(['merge-tree', '--write-tree', '--no-messages', '--name-only', baseSha, upstreamSha])
  const parsed = parseMergeTree(replayed)
  if (parsed.count < 0) {
    console.error(`[merge-replay] merge-tree 失败（exit ${replayed.status}）：${replayed.stderr.trim()}`)
    return EXIT_UNUSABLE
  }

  const baselineFiles = hasConflict
    ? baseline.conflict.files.map(file => String(file).replaceAll('\\', '/'))
    : []
  const diff = diffAgainstBaseline(parsed.files, baselineFiles)
  const baselineCount = hasConflict ? baseline.conflict.count : parsed.count
  const delta = parsed.count - baselineCount
  const regressed = delta > 0
  // --write-baseline 隐含 --no-gate：写基线就是在**替换**比对基准，
  // 拿它跟被替换掉的旧值判"退步"没有意义（抬基线永远会被自己拦住）。
  const gateActive = !args.noGate && !args.writeBaseline

  const result = {
    signal: 'measured',
    base,
    baseSha,
    upstream,
    upstreamSha,
    mergeBase,
    aheadCount,
    behindCount,
    count: parsed.count,
    files: parsed.files,
    tree: parsed.tree,
    baselineCount,
    delta,
    regressed,
    gate: gateActive,
    gone: diff.gone,
    persist: diff.persist,
    new: diff.new
  }

  if (args.writeBaseline) {
    const written = writeConflictToBaseline(
      baseline, parsed, { base, baseSha, upstream, upstreamSha }, baselinePath
    )
    result.baselineWritten = written
  }

  if (args.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  } else {
    const out = []
    out.push(`[merge-replay] 重放 ${base}(${baseSha.slice(0, 8)}) × ${upstream}(${upstreamSha.slice(0, 8)})`)
    out.push(`[merge-replay] merge-base=${mergeBase ? mergeBase.slice(0, 8) : 'none'}  ahead=${aheadCount}  behind=${behindCount}`)
    out.push(`[merge-replay] 冲突文件 ${parsed.count} 个（基线 ${baselineCount}，delta ${delta >= 0 ? '+' : ''}${delta}）  tree=${parsed.tree || 'none'}`)
    out.push(`[merge-replay] gone=${diff.gone.length}  persist=${diff.persist.length}  new=${diff.new.length}`)
    if (diff.gone.length) {
      out.push('[merge-replay] gone（基线有、现在没了 —— 唯一算成果的一类）：')
      diff.gone.forEach(file => out.push(`[merge-replay]   - ${file}`))
    }
    if (diff.new.length) {
      out.push('[merge-replay] new（新出现的冲突面）：')
      diff.new.forEach(file => out.push(`[merge-replay]   + ${file}`))
    }
    if (diff.persist.length) {
      out.push('[merge-replay] persist（仍在，属存量）：')
      diff.persist.forEach(file => out.push(`[merge-replay]   = ${file}`))
    }
    out.push(
      '[merge-replay] 口径提醒：merge-tree 只能重放已发生的合并，不能预测下一次；' +
      '冲突文件数是冲突面的上界近似，收益要按变更行分开记账（路线图 §4.1）'
    )
    if (result.baselineWritten) {
      out.push(`[merge-replay] 已写回 ${result.baselineWritten} 的 conflict 字段（其它字段未动）`)
    }
    process.stdout.write(out.join('\n') + '\n')
  }

  if (regressed && gateActive) {
    console.error(
      `[merge-replay] 闸门：冲突文件数 ${parsed.count} > 基线 ${baselineCount}（+${delta}）。` +
      '冲突面在变大：新出现的见上面 new 列表。确认是上游新增改动还是本地改动后，' +
      '再决定是消解还是 --write-baseline 抬基线（抬基线要在 commit body 里写清原因）。'
    )
    return EXIT_REGRESSED
  }

  return EXIT_OK
}

if (require.main === module) {
  process.exitCode = main()
}

module.exports = {
  parseArgs,
  parseMergeTree,
  diffAgainstBaseline,
  readBaseline,
  writeConflictToBaseline,
  BASELINE_FILE,
  EXIT_OK,
  EXIT_REGRESSED,
  EXIT_NO_SIGNAL,
  EXIT_UNUSABLE
}
