/**
 * 护栏：合并冲突重放（merge-replay）的口径不许退回去。
 *
 * 它补的是一个真实缺口：`decouple-guard.js` 的门禁里有 M_count / Import_leak /
 * Value_tamper / Contract_del / AddAdd_count，**一个冲突数字都没有** —— 于是
 * "解耦有没有让未来合并更省事"这件事长期只能靠人回忆，无法回归、无法进 CI。
 *
 * 这里锁五件事：
 *
 * A. 基线里有 `conflict` 字段，且 `count === files.length`（数字与清单不许各说各话）。
 * B. **`no-signal` 不许被判成通过**：上游相对 base 没有新提交时，`merge-tree`
 *    会老老实实返回 exit 0 + 零冲突 —— 但那是因为上游一个字都没动。本项目
 *    已经踩过这个坑（`HEAD × upstream/master` 报 0 冲突，被误读成"解耦成功"）。
 *    脚本在这种场景必须输出含 `no-signal` 的文案且**退出码非 0**（用 2 与
 *    "退步"的 1 区分开）。
 * C. `gone + persist === baseline.count`：差集必须是一个划分，不许有文件凭空消失。
 * D. `merge-tree --name-only` 的输出里混着 `Auto-merging x` / `自动合并 x` 这类
 *    **信息行**（还会被 locale 翻译），解析必须把它们滤掉 —— 否则冲突数会凭空
 *    变大且没有任何报错（实测一次：31 变成 130）。
 * E. 退步时 exit 1、`--no-gate` 时 exit 0；`--write-baseline` 只动 conflict 字段。
 */

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync, execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const REPO = path.resolve(__dirname, '../../..')
const read = p => fs.readFileSync(path.join(REPO, p), 'utf8')
const SCRIPT = path.join(REPO, 'src/build/bin/merge-replay.js')

const {
  parseMergeTree,
  diffAgainstBaseline,
  EXIT_OK,
  EXIT_REGRESSED,
  EXIT_NO_SIGNAL
} = require(SCRIPT)

// 复现设计文档 §12 / 路线图 §4.1 记录的那次真合并：31 个冲突文件
const REPLAY_BASE = '126cc1b6'
const REPLAY_UPSTREAM = '6f0ec43c'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-replay-spec-'))
// AGENTS.md §1：临时树用 fs.rmSync 直删（不进回收站）
process.on('exit', () => fs.rmSync(tmpRoot, { recursive: true, force: true }))

/** 跑脚本，返回 { status, stdout, stderr }。 */
function run (args, env) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: Object.assign({}, process.env, env || {})
  })
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' }
}

/** 造一份临时基线（count 可篡改），返回其绝对路径。 */
function makeBaseline (name, conflict) {
  const data = JSON.parse(read('src/build/decouple/baseline.json'))
  data.conflict = conflict
  const file = path.join(tmpRoot, `${name}.json`)
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n')
  return file
}

describe('merge-replay：baseline 的 conflict 字段是门禁的事实来源', () => {
  const baseline = JSON.parse(read('src/build/decouple/baseline.json'))

  it('有 conflict 字段，且 count 与 files 长度一致', () => {
    assert.ok(baseline.conflict, 'baseline.json 必须有 conflict 字段（guard 完全没有冲突数据，这就是缺口本身）')
    assert.equal(typeof baseline.conflict.count, 'number')
    assert.ok(Array.isArray(baseline.conflict.files))
    assert.equal(baseline.conflict.count, baseline.conflict.files.length,
      'count 与 files 长度必须相等：数字和清单各说各话时，差集就无从谈起')
  })

  it('conflict 记录是一条完整的重放：count 与 files 一致、baseSha/upstreamSha/replayedAt 齐全', () => {
    // 锚点随每次合并滚动（merge-replay --write-baseline 重写 conflict）：
    // 2026-12-16 合并 9fdfa9c51（v6.6.6）后重放为 0 冲突（afe2db62→9fdfa9c51）。
    // 这里不再钉具体数字，只要求"真基线带一条结构完整的重放记录"——
    // count/files/sha 三者自洽，files 是仓库根相对路径、无信息行混入。
    const c = baseline.conflict
    assert.equal(c.count, c.files.length, 'count 与 files 长度一致')
    assert.match(String(c.replayedAt || ''), /^\d{4}-\d{2}-\d{2}T/, '有重放时间')
    assert.match(String(c.baseSha || ''), /^[0-9a-f]{40}$/, 'baseSha 是完整 sha')
    assert.match(String(c.upstreamSha || ''), /^[0-9a-f]{40}$/, 'upstreamSha 是完整 sha')
    for (const file of c.files) {
      assert.match(file, /^src\//, `${file} 应是仓库根相对路径（merge-tree 的输出口径）`)
      assert.doesNotMatch(file, /\s/, `${file} 含空白，八成是把信息行当成文件名了`)
    }
  })

  it('§12 那次合并（126cc1b6×6f0ec43c）重放恒为 31（锚点与基线滚动解耦，拿 3b44a25a 的原基线跑）', () => {
    // 历史 31 冲突的锁不再依赖真基线的 conflict 字段（它随每次 --write-baseline 滚动）。
    // 用落基线那个 commit（3b44a25a）里存档的原始基线跑重放：31 个冲突 × 基线 31
    // → delta +0 → exit 0，恒可复现（merge-tree 是确定性函数）。
    const orig = execFileSync('git', ['-C', REPO,
      'show', '3b44a25a8c8042bc9976b52f7e5703c0c5baebae:src/build/decouple/baseline.json'
    ], { encoding: 'utf8', maxBuffer: 4 << 20 })
    const temp = path.join(tmpRoot, 'orig-baseline.json')
    fs.writeFileSync(temp, orig)

    const out = run(['--base', REPLAY_BASE, '--upstream', REPLAY_UPSTREAM, '--baseline', temp])
    assert.equal(out.status, EXIT_OK, out.stderr)
    assert.match(out.stdout, /冲突文件 31 个（基线 31，delta \+0）/,
      '§12 记录的 31 是复现成功的基准；变化须单独说明理由')
    assert.match(out.stdout, /gone=0 {2}persist=31 {2}new=0/)
  })

  it('其它既有字段一字未动（conflict 是纯追加）', () => {
    const g = baseline.gate
    assert.equal(typeof g.mCount, 'number')
    assert.equal(typeof g.valueTamperCount, 'number')
    assert.equal(typeof g.contractDelCount, 'number')
    assert.equal(typeof g.importLeakCount, 'number')
    assert.equal(typeof g.addAddCount, 'number')
    assert.equal(typeof g.mDeletedPct, 'number')
    // base 随每次上游合并前移（6f0ec43c→afe2db62→6aa28ec0，合并 6.5.8 时定格），
    // 这里只锁"是完整 sha"这一形态；数字归属由 --write-baseline 的写路径负责。
    assert.match(String(baseline.base), /^[0-9a-f]{40}$/, 'base 是完整 40 位 sha')
  })
})

describe('merge-replay：解析与差集（纯函数）', () => {
  it('无冲突（exit 0）→ 0 个文件，tree 取首行', () => {
    const parsed = parseMergeTree({ status: 0, stdout: '99270b513abc\n', stderr: '' })
    assert.equal(parsed.count, 0)
    assert.deepEqual(parsed.files, [])
    assert.equal(parsed.tree, '99270b513abc')
  })

  it('有冲突（exit 1）→ 首行 tree、其余是仓库根相对文件', () => {
    const stdout = ['72233e3f', 'src/a.js', 'src/b.jsx', ''].join('\n')
    const parsed = parseMergeTree({ status: 1, stdout, stderr: '' })
    assert.equal(parsed.tree, '72233e3f')
    assert.deepEqual(parsed.files, ['src/a.js', 'src/b.jsx'])
    assert.equal(parsed.count, 2)
  })

  it('信息行必须被滤掉：`Auto-merging x` / `自动合并 x` / `CONFLICT (...)` 都不是文件', () => {
    // 实测踩过：中文 locale 下 merge-tree 把 `Auto-merging <path>` 打成
    // `自动合并 <path>`，混进文件列表后冲突数从 31 变成 130，且**没有任何报错**
    const stdout = [
      '72233e3f',
      '自动合并 src/client/store/common.js',
      'Auto-merging src/client/store/sync.js',
      'CONFLICT (contents)',
      'src/app/server/session-server.js',
      'src/client/components/ai/ai-context.js',
      ''
    ].join('\n')
    const parsed = parseMergeTree({ status: 1, stdout, stderr: '' })
    assert.deepEqual(parsed.files, [
      'src/app/server/session-server.js',
      'src/client/components/ai/ai-context.js'
    ])
    assert.equal(parsed.count, 2, '信息行不许把冲突数吹大')
  })

  it('非 0/1 退出码 → count = -1（当成"无法度量"，不是"零冲突"）', () => {
    const parsed = parseMergeTree({ status: 128, stdout: '', stderr: 'fatal: ...' })
    assert.equal(parsed.count, -1, '失败绝不能退化成 0 个冲突')
  })

  it('差集是划分：gone + persist === 基线数量', () => {
    const baselineFiles = ['src/a.js', 'src/b.js', 'src/c.js']
    const current = ['src/b.js', 'src/c.js', 'src/d.js']
    const diff = diffAgainstBaseline(current, baselineFiles)
    assert.deepEqual(diff.gone, ['src/a.js'])
    assert.deepEqual(diff.persist, ['src/b.js', 'src/c.js'])
    assert.deepEqual(diff.new, ['src/d.js'])
    assert.equal(diff.gone.length + diff.persist.length, baselineFiles.length)
  })

  it('差集对重复项/空输入不炸', () => {
    const diff = diffAgainstBaseline([], [])
    assert.deepEqual(diff, { gone: [], persist: [], new: [] })
    const dup = diffAgainstBaseline(['src/a.js', 'src/a.js'], ['src/a.js'])
    assert.deepEqual(dup.persist, ['src/a.js'], '去重后不该出现两次')
    assert.deepEqual(dup.new, [])
  })
})

describe('merge-replay：命令行行为（真跑 git）', () => {
  it('复现设计文档记录的那次合并 → 31，delta 0，exit 0（用 3b44a25a 原基线；真基线随合并滚动为 0）', () => {
    const orig = execFileSync('git', ['-C', REPO,
      'show', '3b44a25a8c8042bc9976b52f7e5703c0c5baebae:src/build/decouple/baseline.json'
    ], { encoding: 'utf8', maxBuffer: 4 << 20 })
    const temp = path.join(tmpRoot, 'orig-baseline-cli.json')
    fs.writeFileSync(temp, orig)
    const out = run(['--base', REPLAY_BASE, '--upstream', REPLAY_UPSTREAM, '--baseline', temp])
    assert.equal(out.status, EXIT_OK, out.stderr)
    assert.match(out.stdout, /冲突文件 31 个（基线 31，delta \+0）/)
    assert.match(out.stdout, /gone=0 {2}persist=31 {2}new=0/)
  })

  it('no-signal：上游相对 base 没有新提交 → 文案含 no-signal 且**不得** exit 0', () => {
    // base 与 upstream 同一个提交时，merge-tree 会返回 exit 0 + 零冲突 ——
    // 那只是因为"没有可比对的窗口"，不是"零冲突通过"。这条是本脚本的核心。
    const out = run(['--base', 'HEAD', '--upstream', 'HEAD'])
    assert.notEqual(out.status, EXIT_OK, 'no-signal 绝不能 exit 0：否则又会被当成"0 冲突 = 解耦成功"')
    assert.equal(out.status, EXIT_NO_SIGNAL, 'no-signal 用 2，与"退步"的 1 区分开')
    assert.match(out.stderr, /no-signal/)
    assert.match(out.stderr, /不是.*0 冲突通过|不是.*「0 冲突通过」/)
  })

  it('no-signal 的 --json 带 signal 字段，便于 CI 区分"不可度量"与"退步"', () => {
    const out = run(['--base', 'HEAD', '--upstream', 'HEAD', '--json'])
    assert.equal(out.status, EXIT_NO_SIGNAL)
    const data = JSON.parse(out.stdout)
    assert.equal(data.signal, 'no-signal')
    assert.equal(data.aheadCount, 0)
    assert.ok(data.reason && data.reason.length > 10)
  })

  it('退步（冲突数 > 基线）→ exit 1；--no-gate → exit 0，两处都报出 new 列表', () => {
    // 造一份"基线只有 3 个冲突"的临时基线，拿真实的 31 去比 = 必然退步
    const temp = makeBaseline('regressed', {
      count: 3,
      files: ['src/a.js', 'src/b.js', 'src/c.js']
    })
    const gated = run(['--base', REPLAY_BASE, '--upstream', REPLAY_UPSTREAM, '--baseline', temp])
    assert.equal(gated.status, EXIT_REGRESSED, '冲突面变大必须拦住')
    assert.match(gated.stdout, /new（新出现的冲突面）/)
    assert.match(gated.stderr, /闸门：冲突文件数 31 > 基线 3/)

    const unGated = run([
      '--base', REPLAY_BASE, '--upstream', REPLAY_UPSTREAM, '--baseline', temp, '--no-gate'
    ])
    assert.equal(unGated.status, EXIT_OK, '--no-gate 只报不拦')
    assert.match(unGated.stdout, /冲突文件 31 个（基线 3，delta \+28）/)
  })

  it('--write-baseline 只动 conflict 字段，guard 的其它字段原样保留', () => {
    // 基线故意写成 0 个冲突：写基线这条路径必须能"抬基线"而不被自己拦住
    // （--write-baseline 隐含 --no-gate —— 拿新值去比被判了死刑的旧值没有意义）
    const temp = makeBaseline('writable', { count: 0, files: [] })
    const before = JSON.parse(fs.readFileSync(temp, 'utf8'))
    const out = run([
      '--base', REPLAY_BASE, '--upstream', REPLAY_UPSTREAM, '--baseline', temp, '--write-baseline'
    ])
    assert.equal(out.status, EXIT_OK, out.stderr)
    const after = JSON.parse(fs.readFileSync(temp, 'utf8'))
    assert.equal(after.conflict.count, 31)
    assert.equal(after.conflict.files.length, 31)
    assert.match(after.conflict.baseSha || '', /^[0-9a-f]{40}$/, '写基线要记下解析后的 sha')
    // 既有字段一字不动
    assert.deepEqual(after.gate, before.gate)
    assert.deepEqual(after.priority, before.priority)
    assert.equal(after.base, before.base)
    assert.equal(after.upstream, before.upstream)
  })

  it('基线缺 conflict 且没给 --write-baseline → 明确拒绝（不许把"没基线"当成"0 个冲突"）', () => {
    const temp = makeBaseline('missing', undefined)
    const data = JSON.parse(fs.readFileSync(temp, 'utf8'))
    delete data.conflict
    fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n')

    const out = run(['--base', REPLAY_BASE, '--upstream', REPLAY_UPSTREAM, '--baseline', temp])
    assert.equal(out.status, 3, '无法度量要用 3，不许退化成 0')
    assert.match(out.stderr, /缺 conflict 字段/)
  })

  it('--help 里写明三条口径（重放≠预测 / no-signal 不是通过 / 冲突数是上界）', () => {
    const out = run(['--help'])
    assert.equal(out.status, EXIT_OK)
    assert.match(out.stdout, /no-signal/)
    assert.match(out.stdout, /退出码/)
    const source = read('src/build/bin/merge-replay.js')
    assert.match(source, /只能重放已发生的合并，不能预测下一次/)
    assert.match(source, /上界近似/)
  })
})
