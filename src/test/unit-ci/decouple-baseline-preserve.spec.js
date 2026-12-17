/**
 * 护栏：`decouple-guard --update-baseline` 不许再把 `conflict` 字段写丢。
 *
 * 这不是防御性编程，是**一次真实的数据丢失**：
 * `baseline.json` 现在有两拨写入方 —— `decouple-guard --update-baseline` 写
 * M 面/值篡改/契约删除等指标，`merge-replay --write-baseline` 写 `conflict`
 * （合并冲突面 31 条）。旧 `writeBaseline()` 是"按固定 key 拼一个新对象再整体
 * 覆盖文件"，于是 guard 每跑一次 `--update-baseline`，`conflict` 连 31 条冲突
 * 文件清单一起消失，**且没有任何提示**：下一次 `merge-replay` 只会说"基线缺
 * conflict 字段"，没人知道是自己上一条命令抹掉的。落地该字段的当天就撞上了。
 *
 * 这里锁四件事（全部在 `os.tmpdir()` 的副本上跑，**绝不碰真仓库那份**）：
 *
 * A. 模拟一次 `--update-baseline` 后，`conflict` 的 31 条 `files` 逐条保留、
 *    `count` 不变、`replayedAt` 不被改写、`baseSha/upstreamSha` 不被改写。
 * B. 它该写的东西照写（gate 的 8 个键取新值、note/generatedAt/base/upstream 更新），
 *    而且**不认识的顶层键也要保留**（模拟"以后别人再加一个字段"）。
 * C. 自检真的会 throw：底稿里 conflict 已经坏掉（count 与 files.length 不一致、
 *    或 replayedAt 被改）时，写回必须失败而不是"带着坏数据往下走"。
 * D. 源码层禁止回到"按固定 key 拼新对象"的写法：`writeBaseline` 函数体里不许
 *    出现 `gate: {…}` 这种一次性对象字面量，且必须真的读旧文件、必须调用两次自检。
 */

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const REPO = path.resolve(__dirname, '../../..')
const read = p => fs.readFileSync(path.join(REPO, p), 'utf8')

const GUARD = path.join(REPO, 'src/build/bin/decouple-guard.js')
// 入口自带 `require.main === module` 守卫，require 进来只拿函数，不跑门禁
const {
  writeBaseline,
  readBaselineAt,
  assertConflictKept,
  GATE_KEYS,
  BASELINE_FILE
} = require(GUARD)

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'decouple-baseline-spec-'))
// AGENTS.md §1：临时树用 fs.rmSync 直删（不进回收站）
process.on('exit', () => fs.rmSync(tmpRoot, { recursive: true, force: true }))

const realBefore = read('src/build/decouple/baseline.json')

/** 造一份"看起来像 --update-baseline 会传进来的" report。 */
function fakeReport () {
  return {
    base: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    upstream: 'upstream/fake',
    gate: {
      mCount: 123,
      mDeletedPct: 4.5,
      addAddCount: 2,
      contractDelCount: 7,
      importLeakCount: 11,
      importLeakProductCount: 5,
      valueTamperCount: 3,
      valueTamperSoftCount: 1
    },
    priority: { hotCount: 9, targetCount: null }
  }
}

/** 把真基线复制到 tmpdir，返回副本路径。 */
function copyBaseline (name) {
  const file = path.join(tmpRoot, name)
  fs.writeFileSync(file, realBefore)
  return file
}

describe('--update-baseline 不许写丢 conflict（真·数据丢失回归）', () => {
  it('模拟一次写回：conflict 记录逐字段保留，count / replayedAt / sha 不变', () => {
    const file = copyBaseline('preserve.json')
    const src = JSON.parse(realBefore).conflict
    // 前提随每次 merge-replay --write-baseline 滚动：这里不再钉具体数字，
    // 只要求"真基线带一条完整重放记录"——count/files/replayedAt 三者一致。
    assert.ok(typeof src.count === 'number', '前提：真基线有 conflict.count')
    assert.equal(src.files.length, src.count, '前提：count 与 files.length 一致')
    assert.match(String(src.replayedAt || ''), /^\d{4}-\d{2}-\d{2}T/, '前提：有重放时间')

    // 顺便埋一个"将来才会有的顶层键"，验证不认识的键也会被保留
    const withFuture = JSON.parse(fs.readFileSync(file, 'utf8'))
    withFuture.futureKey = { hello: 'world' }
    fs.writeFileSync(file, JSON.stringify(withFuture, null, 2) + '\n')

    writeBaseline(fakeReport(), file)

    const out = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.ok(out.conflict, 'conflict 必须还在 —— 写丢了就是这次回归本身')
    assert.equal(out.conflict.count, src.count, 'count 不许变')
    assert.deepEqual(out.conflict.files, src.files, 'conflict 文件必须逐条保留（顺序也不变）')
    assert.equal(out.conflict.replayedAt, src.replayedAt,
      'replayedAt 是 merge-replay 的重放记录，guard 不许改写它')
    assert.equal(out.conflict.baseSha, src.baseSha)
    assert.equal(out.conflict.upstreamSha, src.upstreamSha)
    assert.equal(out.conflict.base, src.base)
    assert.equal(out.conflict.upstream, src.upstream)
    assert.equal(out.conflict.note, src.note)
  })

  it('真仓库那份：真跑过 --update-baseline 之后，conflict 仍完好（这次修复的唯一实证）', () => {
    // 上面几条都在 tmpdir 副本上用 **合成 report** 验；这一条验的是**真文件、真跑过**。
    // 2026-12-02 12:55:04 为了消掉 4 个 L3 fork 带来的指标差，在真仓库上跑过一次
    // `decouple-guard --update-baseline`（gate 数字全部重写）。那正是旧 writeBaseline
    // 会把 conflict 抹掉的场景 —— 写完 conflict 还在，就是那次读-改-写修复的实证。
    //
    // 下面钉的全是**不可变的历史事实**（哪次重放、重放在哪个 base/upstream 之间），
    // 不是"当前状态"的副本：它们不会因为以后再跑 --update-baseline 而变。
    // 相反，如果哪天有人把它改成"跟着重放走"，这条会红 —— 那正是预期。
    const now = JSON.parse(read('src/build/decouple/baseline.json'))
    // 锚点随每次合并滚动（merge-replay --write-baseline 重写重放记录）：
    // 2026-12-16 合并 9fdfa9c51（v6.6.6）后重放为 0 冲突。
    assert.ok(now.conflict, 'guard 写完之后 conflict 必须还在 —— 写丢了就是这次回归本身')
    assert.equal(now.conflict.count, 0)
    assert.equal(now.conflict.files.length, 0, '0 条冲突也要保留结构（count/files 一致）')
    assert.equal(now.conflict.replayedAt, '2026-12-16T11:11:18.955Z',
      'replayedAt 是 merge-replay 的重放记录；guard 写 gate 时不许碰它')
    assert.equal(now.conflict.base, 'afe2db62b116671bc3c79373d3868ac5c2233d4c')
    assert.equal(now.conflict.baseSha, 'afe2db62b116671bc3c79373d3868ac5c2233d4c')
    assert.equal(now.conflict.upstreamSha, '9fdfa9c51280b00149687bfc2fced62ca8e66e33')
    // gate 侧确实被这次 update 重写过（generatedAt 比 replayedAt 新），
    // 也就是"真写了东西"而不是"什么都没发生所以 conflict 当然还在"
    assert.ok(
      Date.parse(now.generatedAt) > Date.parse(now.conflict.replayedAt),
      `generatedAt(${now.generatedAt}) 必须晚于 replayedAt(${now.conflict.replayedAt})：` +
      '否则无法排除"根本没写"这种平凡解释'
    )
  })

  it('它该写的照写：gate 8 个键取新值，note/generatedAt/base/upstream 更新', () => {
    const file = copyBaseline('own-keys.json')
    const before = JSON.parse(realBefore)
    writeBaseline(fakeReport(), file)
    const out = JSON.parse(fs.readFileSync(file, 'utf8'))

    const report = fakeReport()
    for (const key of GATE_KEYS) {
      assert.equal(out.gate[key], report.gate[key], `gate.${key} 必须取 report 的新值`)
    }
    assert.equal(out.gate.mCount, 123)
    assert.equal(out.gate.valueTamperSoftCount, 1)
    assert.equal(out.base, report.base)
    assert.equal(out.upstream, report.upstream)
    assert.deepEqual(out.priority, { hotCount: 9, targetCount: null })
    assert.notEqual(out.generatedAt, before.generatedAt, 'generatedAt 是本次写入的时间')
    assert.equal(typeof out.generatedAt, 'string')
    assert.match(out.note, /update-baseline/)
  })

  it('不认识的顶层键也保留（模拟"以后别人再加一个字段"）', () => {
    const file = copyBaseline('unknown-keys.json')
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    data.futureKey = { hello: 'world' }
    data.anotherOne = [1, 2, 3]
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n')

    writeBaseline(fakeReport(), file)
    const out = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual(out.futureKey, { hello: 'world' },
      '不认识的键必须原样保留：这正是"按固定 key 拼新对象"最伤的地方')
    assert.deepEqual(out.anotherOne, [1, 2, 3])
  })

  it('写回前后都自检：函数体里必须调用两次 assertConflictKept', () => {
    const source = read('src/build/bin/decouple-guard.js')
    // 定义是 `function assertConflictKept (before, …)`（名字和括号之间有空格），
    // 所以这个计数只数得到调用点 —— 正好是我们要的两处。
    const calls = source.match(/assertConflictKept\(/g) || []
    assert.equal(calls.length, 2,
      `写回前 + 写回后各一次自检，实际 ${calls.length} 次`)
    assert.match(source, /assertConflictKept\(existing, data,/)
    assert.match(source, /assertConflictKept\(existing, readBaselineAt\(target\),/)
  })

  it('conflict 已经坏了 → 写回必须 throw，不许带着坏数据往下走', () => {
    const broken = path.join(tmpRoot, 'broken.json')
    const data = JSON.parse(realBefore)
    // 真 conflict 记录随重放滚动；这里人为制造 count 与 files.length 失配：
    // 只多塞两条假记录、不动 count（files.length = count + 2），
    // 写回的自检必须当场抓住。
    data.conflict.files = data.conflict.files.concat([
      { file: 'src/fake/a.js', note: 'fake' },
      { file: 'src/fake/b.js', note: 'fake' }
    ])
    assert.equal(data.conflict.files.length, data.conflict.count + 2,
      '前提：假记录制造了 count 与 files.length 的失配')
    fs.writeFileSync(broken, JSON.stringify(data, null, 2) + '\n')

    assert.throws(
      () => writeBaseline(fakeReport(), broken),
      /破坏了 conflict 的完整性/,
      'count 与 files.length 不一致时必须直接失败'
    )
    // 失败就是失败：文件不该被写成"看起来正常"的样子
    const after = JSON.parse(fs.readFileSync(broken, 'utf8'))
    assert.equal(
      after.conflict.files.length, data.conflict.count + 2,
      '抛错后不应发生"半写"'
    )
  })

  it('conflict 被改写 replayedAt → 也要 throw', () => {
    assert.throws(
      () => assertConflictKept(
        { conflict: { count: 1, files: ['a'], replayedAt: 'T1' } },
        { conflict: { count: 1, files: ['a'], replayedAt: 'T2' } },
        'spec'
      ),
      /replayedAt/,
      'guard 碰了 merge-replay 的时间戳必须报错'
    )
    // 底稿本来就没有 conflict 时，不检查也不报错（首次建立基线）
    assert.doesNotThrow(() => assertConflictKept(null, {}, 'spec'))
    assert.doesNotThrow(() => assertConflictKept({ gate: {} }, {}, 'spec'))
  })

  it('首次建立基线（文件不存在）照常写，不因为"没有 conflict"而抛错', () => {
    const fresh = path.join(tmpRoot, 'nested/dir/baseline.json')
    assert.equal(readBaselineAt(fresh), null, '前提：文件不存在时读出 null')
    writeBaseline(fakeReport(), fresh)
    const out = JSON.parse(fs.readFileSync(fresh, 'utf8'))
    assert.equal(out.gate.mCount, 123)
    assert.equal(out.conflict, undefined, '全新基线自然没有 conflict，这是正常的')
  })
})

describe('源码层：writeBaseline 不许退化回"按固定 key 拼新对象整体覆盖"', () => {
  const source = read('src/build/bin/decouple-guard.js')

  /** 截出 writeBaseline 的函数体（到下一个顶层 `}` 为止）。 */
  function writeBaselineBody () {
    const start = source.indexOf('function writeBaseline (report, file)')
    assert.ok(start > 0, '找得到 writeBaseline 定义')
    const end = source.indexOf('\n}\n', start)
    assert.ok(end > start, '找得到函数体结尾')
    return source.slice(start, end)
  }

  it('函数体里不许出现 `gate: {…}` 这种一次性对象字面量', () => {
    const body = writeBaselineBody()
    // 旧写法：gate: { mCount: …, valueTamperCount: … } 整体覆盖 → 必然丢别人的键
    assert.doesNotMatch(body, /gate:\s*\{/,
      '不许再一次性拼 gate 对象字面量：那意味着整体覆盖，conflict 会再次静默消失')
    assert.doesNotMatch(body, /mCount:\s*report\.gate\.mCount/,
      'gate 的键要逐个覆盖，不许内联字面量')
  })

  it('必须真的读旧文件（读-改-写），而不是从空对象起', () => {
    const body = writeBaselineBody()
    assert.match(body, /readBaselineAt\(target\)/, '必须读目标文件当前内容当底稿')
    assert.match(body, /Object\.assign\(\{\}, existing/, '必须在底稿上改，而不是新建空对象')
  })

  it('GATE_KEYS 就是它负责的那 8 个 gate 键，且不含 conflict', () => {
    assert.deepEqual(GATE_KEYS.slice().sort(), [
      'addAddCount',
      'contractDelCount',
      'importLeakCount',
      'importLeakProductCount',
      'mCount',
      'mDeletedPct',
      'valueTamperCount',
      'valueTamperSoftCount'
    ])
    assert.equal(GATE_KEYS.includes('conflict'), false,
      'conflict 归 merge-replay 管，guard 不许碰')
    // 真基线的 gate 字段与 GATE_KEYS 一一对应（多了说明有键没被覆盖）
    const real = JSON.parse(realBefore)
    assert.deepEqual(Object.keys(real.gate).sort(), GATE_KEYS.slice().sort(),
      'baseline.gate 的键必须与 GATE_KEYS 完全一致，否则有键会被写出 undefined')
  })

  it('spec 全程没碰真仓库的 baseline.json', () => {
    // 所有用例都写 tmpdir 副本；这里再验一次真文件逐字节未变。
    // 真仓库上的 --update-baseline 只能由人在治理节点手动跑（会重写 mCount 等真值）。
    assert.equal(read('src/build/decouple/baseline.json'), realBefore,
      '真基线必须逐字节未变')
    assert.equal(path.basename(BASELINE_FILE), 'baseline.json')
    assert.equal(path.dirname(BASELINE_FILE), path.join(REPO, 'src/build/decouple'))
  })
})
