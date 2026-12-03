/**
 * P4 白名单 dry-run 报告的契约护栏：**一份白名单 + 一条 spec + 一个只读脚本**。
 *
 * 对应 design §6.5 v2.1 的订正：「白名单 ≠ 零风险，实测冲突率 35.7%，主动接受
 * 敲门成本可以，但必须记账」。restore-upstream.sh（数据丢失级）已废止，本 spec
 * 锁住的就是它的只读替代品 `whitelist-conflict-report.js`。
 *
 * 五层断言：
 *   1. whitelist.json 身份层：每条 path 在工作区存在、在基线存在、互不重复；
 *   2. 现状层：每条 path 的 M 面 ≠ 0/0 —— 白名单文件被 fork 归零的那一刻这条
 *      就红，逼着当场摘牌（白名单只许减不许增，摘牌是唯一合法方向）；
 *   3. 只读层：脚本源码不得出现任何写文件 / 变更类 git 子命令字样，
 *      实际用到的 git 首参必须落在脚本自己声明的 GIT_READONLY_ARGS 里；
 *   4. 纯函数层：buildSummary 的分类规则（modified∩conflict 才进最小人工集合，
 *      stale/missing 永不进入）；
 *   5. 端到端层：live no-signal（base==upstream）exit 2；历史重放（126cc1b6 →
 *      6f0ec43c，design §12 的真合并）exit 0，且 wouldConflict 集合**恒等于**
 *      白名单 ∩ baseline.conflict.files —— 两个独立实现算出同一份冲突面。
 *
 * 与 upstream-baselines.spec.js 同款代价：浅克隆/无 git 环境下第 1、5 层会红，
 * 报错里写清修法（git fetch 加深克隆），绝不静默 skip —— skip 会让护栏变回
 * "看起来有锁"。
 */

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const ROOT = path.join(__dirname, '../../..')
const WHITELIST_REL = 'src/build/decouple/whitelist.json'
const SCRIPT_REL = 'src/build/bin/whitelist-conflict-report.js'
const BASELINE_REL = 'src/build/decouple/baseline.json'
const NODE = process.execPath

const WHITELIST = JSON.parse(fs.readFileSync(path.join(ROOT, WHITELIST_REL), 'utf8'))
const BASELINE = JSON.parse(fs.readFileSync(path.join(ROOT, BASELINE_REL), 'utf8'))
const SCRIPT_SRC = fs.readFileSync(path.join(ROOT, SCRIPT_REL), 'utf8')
const {
  classifyEntry,
  buildSummary,
  GIT_READONLY_ARGS,
  EXIT_OK,
  EXIT_GATE_HIT,
  EXIT_NO_SIGNAL
} = require(path.join(ROOT, SCRIPT_REL))

function gitOut (args, what) {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim()
  } catch (err) {
    const reason = err.message.includes('not a git repository')
      ? '不是 git 仓库'
      : '引用取不到（浅克隆？请 git fetch --unshallow 加深克隆后重跑）'
    assert.fail(`${what}：${reason}（git ${args.join(' ')}）`)
  }
}

function numstatFor (relPath, baseSha) {
  const out = gitOut(['diff', '--numstat', baseSha, '--', relPath], `M 面 numstat ${relPath}`)
  const line = out.split('\n').map(s => s.trim()).filter(Boolean)[0] || ''
  const m = /^(\d+|-)\t(\d+|-)\t/.exec(line)
  return m ? { added: m[1] === '-' ? -1 : Number(m[1]), deleted: m[2] === '-' ? -1 : Number(m[2]) } : null
}

describe('whitelist-conflict-report：P4 白名单记账', () => {
  describe('第 1 层：whitelist.json 身份层', () => {
    test('schemaVersion 1，entries 非空且 path 唯一', () => {
      assert.equal(WHITELIST.schemaVersion, 1)
      assert.ok(Array.isArray(WHITELIST.entries) && WHITELIST.entries.length > 0)
      const paths = WHITELIST.entries.map(e => e.path)
      assert.equal(new Set(paths).size, paths.length, '白名单不允许重复登记同一文件')
      for (const e of WHITELIST.entries) {
        assert.match(e.path, /^src\//, `白名单条目必须以 src/ 开头：${e.path}`)
        assert.ok(e.reason && e.reason.length >= 8, `每条必须有实质 reason：${e.path}`)
      }
    })

    test('每条 path 在工作区与上游基线都存在（浅克隆环境这里红，修法见报错）', () => {
      const baseSha = gitOut(['rev-parse', '--verify', `${BASELINE.base}^{commit}`], 'baseline.base 解析')
      for (const e of WHITELIST.entries) {
        assert.ok(fs.existsSync(path.join(ROOT, e.path)), `工作区不存在：${e.path}`)
        gitOut(['cat-file', '-e', `${baseSha}:${e.path}`], `基线 ${baseSha.slice(0, 8)} 缺文件 ${e.path}`)
      }
    })
  })

  describe('第 2 层：现状层（摘牌棘轮）', () => {
    test('每条 path 的 M 面 ≠ 0/0 —— fork 归零就必须摘牌，不许留在白名单', () => {
      const baseSha = gitOut(['rev-parse', '--verify', `${BASELINE.base}^{commit}`], 'baseline.base 解析')
      const stale = []
      for (const e of WHITELIST.entries) {
        const ns = numstatFor(e.path, baseSha)
        assert.ok(ns, `${e.path} 在基线无内容可 diff（文件缺失或为二进制）`)
        if (ns.added === 0 && ns.deleted === 0) stale.push(e.path)
      }
      assert.deepEqual(stale, [], [
        '以下白名单文件 M 面已归零（fork/外提消掉了本地改动），按「只许减」纪律应从 whitelist.json 摘牌：',
        ...stale
      ].join('\n  '))
    })
  })

  describe('第 3 层：只读层', () => {
    test('脚本源码不得出现写文件或变更类 git 子命令字样', () => {
      for (const bad of ['writeFileSync', 'appendFileSync', 'rmSync', 'unlinkSync', 'rmdirSync', 'mkdirSync', 'execSync']) {
        assert.doesNotMatch(SCRIPT_SRC, new RegExp(bad), `报告脚本必须只读，源码出现 ${bad}`)
      }
      // 变更类子命令只拦「被引号包住当参数用」的形态，避免误伤注释里的中文叙述
      for (const bad of ['checkout', 'stash', 'reset', 'clean', 'rebase', 'push', 'pull', 'commit', 'tag', 'branch', 'restore', 'apply', 'switch']) {
        assert.doesNotMatch(SCRIPT_SRC, new RegExp(`'${bad}'`), `报告脚本不得调用 git ${bad}（dry-run 只读承诺）`)
      }
    })

    test('脚本实际用到的 git 首参必须落在 GIT_READONLY_ARGS 白名单里', () => {
      const calls = [...SCRIPT_SRC.matchAll(/git\(\[('([^']+)')/g)].map(m => m[2])
      assert.ok(calls.length >= 4, `应能从源码解析出 git 调用（实得 ${calls.length} 个），解析式失效了先修正则`)
      for (const first of calls) {
        assert.ok(
          GIT_READONLY_ARGS.includes(first),
          `git 首参 '${first}' 不在 GIT_READONLY_ARGS 里：新只读子命令要显式登记，不能绕过只读承诺`
        )
      }
    })
  })

  describe('第 4 层：buildSummary 纯函数', () => {
    const entries = [
      { path: 'a.jsx', status: 'modified', added: 10, deleted: 2 },
      { path: 'b.styl', status: 'modified', added: 0, deleted: 5 },
      { path: 'c.js', status: 'stale', added: 0, deleted: 0 },
      { path: 'd.js', status: 'missing', added: 0, deleted: 0 }
    ]
    test('modified ∩ conflict 才进最小人工集合；stale/missing 永不进入', () => {
      const s = buildSummary(entries, ['a.jsx', 'b.styl', 'c.js'])
      assert.deepEqual(s.minimalManualSet, ['a.jsx', 'b.styl'])
      assert.deepEqual(s.wouldConflict, { 'a.jsx': true, 'b.styl': true, 'c.js': false, 'd.js': false })
      assert.deepEqual(s.stale, ['c.js'])
      assert.deepEqual(s.missing, ['d.js'])
    })
    test('no-signal（conflictFiles=null）时全部 wouldConflict=false，集合为空', () => {
      const s = buildSummary(entries, null)
      assert.deepEqual(s.minimalManualSet, [])
      for (const v of Object.values(s.wouldConflict)) assert.equal(v, false)
    })
    test('注入验证：从 conflictFiles 里删掉 a.jsx，最小人工集合立刻少一项（判据真在咬）', () => {
      const s = buildSummary(entries, ['b.styl'])
      assert.deepEqual(s.minimalManualSet, ['b.styl'])
    })
  })

  describe('第 5 层：端到端', () => {
    function runScript (extraArgs) {
      return execFileSync(NODE, [path.join(ROOT, SCRIPT_REL), ...extraArgs], {
        cwd: ROOT, encoding: 'utf8'
      })
    }

    test('确定性 no-signal：--base == --upstream 时 exit 2 且全部 wouldConflict=false', () => {
      let code = 0
      let out = ''
      try {
        out = runScript(['--json', '--base', BASELINE.base, '--upstream', BASELINE.base])
      } catch (err) {
        code = err.status
        out = err.stdout || ''
      }
      assert.equal(code, EXIT_NO_SIGNAL, 'base==upstream 是确定性 no-signal，必须 exit 2')
      const payload = JSON.parse(out)
      assert.equal(payload.signal, 'no-signal')
      assert.equal(payload.entries.length, WHITELIST.entries.length, '报告必须覆盖白名单全量条目')
      for (const v of Object.values(payload.wouldConflict)) assert.equal(v, false)
      assert.deepEqual(payload.minimalManualSet, [])
    })

    test('历史重放（design §12 真合并）：wouldConflict 恒等于 白名单 ∩ baseline.conflict.files', () => {
      const replayBase = '126cc1b6'
      gitOut(['rev-parse', '--verify', `${replayBase}^{commit}`], `重放基点 ${replayBase} 解析`)
      const conflictFiles = BASELINE.conflict && Array.isArray(BASELINE.conflict.files)
        ? BASELINE.conflict.files
        : null
      assert.ok(conflictFiles, 'baseline.conflict.files 缺失，先用 merge-replay --write-baseline 建立')
      let code = 0
      let out = ''
      try {
        out = runScript(['--json', '--base', replayBase, '--upstream', BASELINE.base])
      } catch (err) {
        code = err.status
        out = err.stdout || ''
      }
      assert.equal(code, EXIT_OK, `历史窗口有真冲突，必须 exit 0（实得 ${code}）`)
      const payload = JSON.parse(out)
      assert.equal(payload.signal, 'ok')
      // 基线那次重放与本脚本这次是同一对象库上的确定性计算，两个独立实现必须一致
      const expected = WHITELIST.entries
        .map(e => e.path)
        .filter(p => conflictFiles.includes(p))
        .sort()
      assert.deepEqual(payload.minimalManualSet, expected, '最小人工处理集合必须等于 白名单 ∩ 基线冲突文件')
      assert.equal(payload.minimalManualSet.length, Object.values(payload.wouldConflict).filter(Boolean).length)
    })

    test('--gate：干净白名单下 exit 2（no-signal 优先级更高）；注入坏条目后 exit 1', () => {
      const os = require('node:os')
      const runGate = (whitelistRel) => {
        const args = ['--gate', '--json', '--base', BASELINE.base, '--upstream', BASELINE.base]
        if (whitelistRel) args.push('--whitelist', whitelistRel)
        try {
          execFileSync(NODE, [path.join(ROOT, SCRIPT_REL), ...args], { cwd: ROOT })
          return EXIT_OK
        } catch (err) {
          return err.status
        }
      }
      // 干净白名单 + base==upstream：no-signal 优先于 gate（脚本内定死），exit 2
      assert.equal(runGate(null), EXIT_NO_SIGNAL)

      // 注入一个 missing 条目（路径不存在）→ gate 咬合 exit 1
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'electerm-wl-gate-'))
      try {
        const badList = {
          schemaVersion: 1,
          entries: [{ path: 'src/client/components/__no_such_file__.jsx', reason: '注入的坏条目' }]
        }
        const badFile = path.join(tmpDir, 'whitelist.json')
        fs.writeFileSync(badFile, JSON.stringify(badList))
        const rel = path.relative(ROOT, badFile)
        // 纯函数口径先行：classifyEntry 对不存在文件必须判 missing（而不是静默 modified）
        const cls = [classifyEntry(badList.entries[0], BASELINE.base)]
        assert.equal(cls[0].status, 'missing')
        assert.deepEqual(buildSummary(cls, null).missing, ['src/client/components/__no_such_file__.jsx'])
        assert.equal(runGate(rel), EXIT_GATE_HIT, 'gate 命中 missing 条目必须 exit 1')
        // 隔离验证：同一次注入不影响 live 白名单（脚本按 --whitelist 读取，不写仓库）
        assert.equal(runGate(null), EXIT_NO_SIGNAL)
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
      }
    })
  })
})
