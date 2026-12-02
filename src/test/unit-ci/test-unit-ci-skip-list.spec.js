/**
 * 护栏：unit-ci 入口的「超时」与「外部服务跳过清单」不许退回去。
 *
 * 背景（2026-12-02 事故）：旧入口不设 spawnSync timeout、默认全目录扫描，一次
 * run 在 session-ssh 系列上挂住 51 分钟零输出 —— 既不进 `fail` 也不进
 * `cancelled`，在只看计数的口径里连"红"都算不上，它只是永远不结束。
 *
 * 这里锁三组不变量（都钉在行为/契约上，不只钉源码文本）：
 *
 * A. 跳过清单必须**可解释**：每条都有 {spec, requires, provider, invalidWhen,
 *    unskipEnv}；条数固定为 3（不许悄悄变长 —— 悄悄变长等于悄悄少跑一批文件，
 *    而"少跑"和"全绿"在输出上长得一模一样）；每条对应的文件必须仍然存在
 *    （否则"跳过"变成"跳过一个不存在的文件"，永远发现不了少跑）。
 * B. 跳过必须**可关闭**：每条都有 unskipEnv，置 '1' 时该文件回到执行范围，
 *    未置时被排除；显式传参一律不套清单（跳过清单不能阻止人手动复查）。
 * C. 超时必须**计入判定**：spawnSync 带上 timeout/killSignal；超时摘要可 grep
 *    且含 timedOut/signal/elapsedMs/spec；即使输出看上去全绿，timedOut=true
 *    也必须判非全绿（否则"被 SIGTERM 打死、什么汇总行都没打出来"会被判绿）。
 */

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const REPO = path.resolve(__dirname, '../../..')
const read = p => fs.readFileSync(path.join(REPO, p), 'utf8')

const RUNNER = path.join(REPO, 'src/build/bin/test-unit-ci.js')
// 入口自带 `require.main === module` 守卫，require 进来只拿函数，不跑测试
const {
  evaluateTestOutput,
  SKIP_SPECS,
  DEFAULT_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  isTimeoutResult,
  timeoutSummaryLine,
  collectAllSpecs,
  resolveSpecScope,
  resolveTimeoutMs
} = require(RUNNER)

const unitRel = spec => path.join('src/test/unit-ci', spec)

describe('unit-ci 跳过清单：每一条都必须可解释、可关闭、可审计', () => {
  const allSpecs = collectAllSpecs()

  it('清单条数固定为 3，且就是 session-ssh 那三条（不许悄悄变长）', () => {
    assert.equal(SKIP_SPECS.length, 3,
      '清单变长意味着有一批 spec 被静默排除；"少跑"和"全绿"在输出上无法区分，' +
      '所以新增一条必须同时改这里并给出理由')
    assert.deepEqual(
      SKIP_SPECS.map(entry => entry.spec).sort(),
      [
        'session-ssh-agent-forward.spec.js',
        'session-ssh-agent.spec.js',
        'session-ssh.spec.js'
      ]
    )
  })

  it('每条对应的 spec 文件仍然存在（文件没了 = 清单过期，不是"跳过成功"）', () => {
    for (const entry of SKIP_SPECS) {
      assert.ok(
        fs.existsSync(path.join(REPO, unitRel(entry.spec))),
        `${entry.spec} 不存在，请从 SKIP_SPECS 删掉这一项`
      )
    }
    // 反向：清单里的每一条都得真的在默认扫描范围里，否则这条跳过永远不生效、
    // 也永远测不出来（比如文件名拼错）
    const present = new Set(allSpecs.map(rel => path.basename(rel)))
    for (const entry of SKIP_SPECS) {
      assert.ok(present.has(entry.spec), `${entry.spec} 不在 collectAllSpecs() 的结果里`)
    }
  })

  it('每条都写清 requires / provider / invalidWhen / providerNote / evidence，且不是占位词', () => {
    for (const entry of SKIP_SPECS) {
      for (const key of ['requires', 'provider', 'invalidWhen', 'providerNote', 'evidence']) {
        const value = entry[key]
        assert.equal(typeof value, 'string', `${entry.spec}.${key} 必须是字符串`)
        assert.ok(value.trim().length >= 20,
          `${entry.spec}.${key} 太短（${JSON.stringify(value)}）：跳过理由必须具体到能核对`)
      }
      // 提供者必须可点开看：要么是仓库内路径，要么是系统命令名
      assert.match(entry.provider, /src\/|ssh-keygen|ssh-agent/,
        `${entry.spec}.provider 要写成能点开的路径或具体命令名`)
    }
  })

  it('evidence 必须是实测记录（数字/命令），不是"我觉得"', () => {
    for (const entry of SKIP_SPECS) {
      assert.match(entry.evidence, /\d{4}-\d{2}-\d{2}|elapsedMs|exit \d+/,
        `${entry.spec}.evidence 要有日期或实测数字，否则它只是另一种"凭印象记账"`)
    }
  })

  it('失效判据写的是"真正的阻塞点"，不是"缺二进制"', () => {
    // 2026-12-02 实测 + QA 独立复现：ssh-agent 守护进程持有 stdout 管道、
    // spec 侧 spawnSync 无 timeout 才是挂死原因；二进制都在。把 invalidWhen
    // 写成"装 sshd 就能取消跳过"会让人白忙一场然后又挂一次。
    for (const entry of SKIP_SPECS) {
      assert.match(entry.requires + entry.invalidWhen, /stdout|spawnSync|timeout/,
        `${entry.spec} 的 requires/invalidWhen 必须指向真正的阻塞点（管道不关 + 无 timeout）`)
    }
  })

  it('provider 不得记成 e2e 的真 sshd 脚本（unit-ci 用的是进程内伪服务端）', () => {
    // 这一条是防御"凭印象记账"：local-ssh-test-server.sh 起的是真 sshd（2222），
    // unit-ci 这三条根本不连它，把它们写成依赖它就是错的，会让人以为
    // "有 sshd 就该绿"。允许在 providerNote 里提到它（并说明"不是它"）。
    for (const entry of SKIP_SPECS) {
      assert.doesNotMatch(entry.provider, /local-ssh-test-server/,
        `${entry.spec}.provider 不能写 local-ssh-test-server.sh（那是 e2e 的真 sshd）`)
      assert.match(entry.providerNote, /local-ssh-test-server/,
        `${entry.spec}.providerNote 必须显式说明 local-ssh-test-server.sh 不是本条的提供者`)
      assert.match(entry.providerNote, /startTestSshServer|listen\(0/,
        `${entry.spec}.providerNote 要指出伪服务端在进程内起`)
    }
  })

  it('每条都有取消跳过开关，且置 1 时该文件回到执行范围', () => {
    for (const entry of SKIP_SPECS) {
      assert.equal(typeof entry.unskipEnv, 'string')
      assert.match(entry.unskipEnv, /^[A-Z][A-Z0-9_]*$/,
        `${entry.spec}.unskipEnv 必须是合法的环境变量名`)

      // 未设 → 被排除，并出现在 skipped 里（带理由与开关，不许静默）
      const off = resolveSpecScope({ allSpecs, env: {} })
      const offNames = off.patterns.map(rel => path.basename(rel))
      assert.equal(offNames.includes(entry.spec), false,
        `${entry.spec} 未设 ${entry.unskipEnv} 时应被排除`)
      const offSkip = off.skipped.find(item => item.spec === entry.spec)
      assert.ok(offSkip, `${entry.spec} 被排除时必须登记在 skipped 里（不许静默）`)
      assert.equal(offSkip.unskipEnv, entry.unskipEnv)
      assert.ok(offSkip.reason && offSkip.reason.trim().length >= 20,
        'skipped 里要带理由，否则打印出来就是一行没有解释的"跳过"')

      // 置 1 → 回到执行范围
      const env = { [entry.unskipEnv]: '1' }
      const on = resolveSpecScope({ allSpecs, env })
      const onNames = on.patterns.map(rel => path.basename(rel))
      assert.equal(onNames.includes(entry.spec), true,
        `${entry.unskipEnv}=1 时 ${entry.spec} 必须回到执行范围`)
      assert.equal(on.skipped.length, 0, '全部取消跳过时 skipped 必须为空')
    }
  })

  it("开关只认 '1'：ELECTERM_SSH_TEST=0 / 空串 都不能把跳过关掉", () => {
    const base = resolveSpecScope({ allSpecs, env: {} }).patterns.length
    assert.equal(resolveSpecScope({ allSpecs, env: { ELECTERM_SSH_TEST: '0' } }).patterns.length, base)
    assert.equal(resolveSpecScope({ allSpecs, env: { ELECTERM_SSH_TEST: '' } }).patterns.length, base)
    assert.equal(resolveSpecScope({ allSpecs, env: { ELECTERM_SSH_TEST: 'true' } }).patterns.length, base)
    assert.equal(
      resolveSpecScope({ allSpecs, env: { ELECTERM_SSH_TEST: '1' } }).patterns.length,
      base + SKIP_SPECS.length
    )
  })

  it('显式传参不套清单：点名要跑的 spec 一律跑（跳过不能阻止人手动复查）', () => {
    const scope = resolveSpecScope({
      argv: ['src/test/unit-ci/session-ssh.spec.js'],
      allSpecs,
      env: {}
    })
    assert.deepEqual(scope.patterns, ['src/test/unit-ci/session-ssh.spec.js'])
    assert.deepEqual(scope.skipped, [])
    assert.equal(scope.explicit, true)
  })

  it('默认全扫的范围 = 全部 spec 减清单，不多不少', () => {
    const scope = resolveSpecScope({ allSpecs, env: {} })
    assert.equal(scope.patterns.length + scope.skipped.length, allSpecs.length)
    assert.equal(scope.explicit, false)
    const names = scope.patterns.map(rel => path.basename(rel))
    assert.equal(names.includes('session-ssh.spec.js'), false)
    // 名字相近但不在清单里的 spec 不许被误伤
    for (const keep of ['session-ssh-mfa.spec.js', 'session-ssh-tunnel-op.spec.js', 'session-ssh-password-first.spec.js']) {
      if (allSpecs.some(rel => path.basename(rel) === keep)) {
        assert.equal(names.includes(keep), true, `${keep} 不在清单里，不许被误伤`)
      }
    }
  })
})

describe('unit-ci 超时：必须一定能结束，且超时一律非零退出', () => {
  const runner = read('src/build/bin/test-unit-ci.js')

  it('spawnSync 带上 timeout 与 killSignal（不设 = 51 分钟事故的开关）', () => {
    assert.match(runner, /timeout: timeoutMs/)
    assert.match(runner, /killSignal: 'SIGTERM'/)
    assert.match(runner, /const timeoutMs = resolveTimeoutMs\(process\.env\)/)
  })

  it('node 侧给 --test-timeout；并且**不许**用 --test-force-exit', () => {
    // 单条用例挂住时由 node 报失败并带文件名/用例名（kill 之前唯一能拿到的归因）
    assert.match(runner, /'--test'/)
    assert.match(runner, /`--test-timeout=\$\{TEST_TIMEOUT_MS\}`/)
    assert.equal(TEST_TIMEOUT_MS, 45000, '单条上限 45s：对本仓最慢 spec 有数倍余量')
    // --test-force-exit 被实测弃用：它靠提前干掉还在飞的子测试来"修挂住"，
    // 全量 run 的 tests 计数会在 7233–7264 之间随机下漂（真值 7271）。
    // 用一个静默丢测试的 flag 去修静默挂住 = 换一种方式骗自己。
    // 只检查真正传给 node 的参数块（注释里提到这个 flag 名字是刻意的）。
    const argvStart = runner.indexOf("'--experimental-detect-module'")
    const argvEnd = runner.indexOf('...patterns')
    assert.ok(argvStart > 0 && argvEnd > argvStart, '找得到传给 node 的参数块')
    assert.doesNotMatch(
      runner.slice(argvStart, argvEnd),
      /--test-force-exit/,
      '--test-force-exit 会让测试总数随机下漂（丢在飞的子测试），不许加回来'
    )
    assert.match(runner, /实测后弃用/,
      '弃用理由必须留在源码注释里，否则下一个人会"顺手加回来修挂住"')
  })

  it('上限默认 30 分钟，且非法值退回默认（不允许关掉超时）', () => {
    assert.equal(DEFAULT_TIMEOUT_MS, 30 * 60 * 1000)
    assert.equal(resolveTimeoutMs({}), DEFAULT_TIMEOUT_MS)
    assert.equal(resolveTimeoutMs({ ELECTERM_UNIT_TIMEOUT_MS: '' }), DEFAULT_TIMEOUT_MS)
    for (const bad of ['0', '-1', 'abc', 'NaN', '  ']) {
      assert.equal(resolveTimeoutMs({ ELECTERM_UNIT_TIMEOUT_MS: bad }), DEFAULT_TIMEOUT_MS,
        `${JSON.stringify(bad)} 必须退回默认值：允许"永不超时"等于把事故开关装回去`)
    }
    assert.equal(resolveTimeoutMs({ ELECTERM_UNIT_TIMEOUT_MS: '600000' }), 600000)
  })

  it('isTimeoutResult 认得 spawnSync 的 ETIMEDOUT 形态，不把正常失败当超时', () => {
    // 真超时：spawnSync 给 error.code = ETIMEDOUT、status = null、signal = killSignal
    assert.equal(isTimeoutResult({ status: null, signal: 'SIGTERM', error: { code: 'ETIMEDOUT' } }, 1000, 1000), true)
    // 版本差异导致没带 error 时，靠 "无状态码 + 有信号 + 到点" 兜住
    assert.equal(isTimeoutResult({ status: null, signal: 'SIGTERM', error: null }, 1000, 1000), true)
    // 正常红：有 status，不许判超时（否则每条红都变成"超时"）
    assert.equal(isTimeoutResult({ status: 1, signal: null, error: null }, 500, 1000), false)
    // 正常绿
    assert.equal(isTimeoutResult({ status: 0, signal: null, error: null }, 500, 1000), false)
    // 没到点就被信号打死（比如 OOM）：不是 timeout，但也不能算绿（走 exit code）
    assert.equal(isTimeoutResult({ status: null, signal: 'SIGTERM', error: null }, 10, 1000), false)
    assert.equal(isTimeoutResult(null, 0, 1000), false)
  })

  it('超时摘要可 grep，且含 timedOut / signal / elapsedMs / spec', () => {
    const line = timeoutSummaryLine({
      timedOut: true,
      signal: 'SIGTERM',
      killSignal: 'SIGTERM',
      errorCode: 'ETIMEDOUT',
      elapsedMs: 1800012,
      specs: ['session-ssh.spec.js'],
      timeoutMs: 1800000
    })
    assert.match(line, /timedOut=true/)
    assert.match(line, /signal=SIGTERM/)
    assert.match(line, /error=ETIMEDOUT/)
    assert.match(line, /elapsedMs=1800012/)
    assert.match(line, /spec=session-ssh\.spec\.js/)
    assert.match(line, /timeoutMs=1800000/)
    // 只打一行：多行摘要 grep 起来要拼行，等于没有
    assert.equal(line.includes('\n'), false)

    // node --test 收 SIGTERM 后会自己转发并以非零退出码退出（res.signal 为 null），
    // 这时只有 error=ETIMEDOUT 能证明是超时 —— 摘要不能让人靠"signal=none"误判
    const noSignal = timeoutSummaryLine({
      timedOut: true,
      signal: null,
      killSignal: 'SIGTERM',
      errorCode: 'ETIMEDOUT',
      elapsedMs: 1522,
      specs: ['session-ssh.spec.js'],
      timeoutMs: 1500
    })
    assert.match(noSignal, /signal=none/)
    assert.match(noSignal, /killSignal=SIGTERM/)
    assert.match(noSignal, /error=ETIMEDOUT/)

    // 全量 run 无法归因时如实写 spec=-，不许随便填一个文件名糊过去
    const multi = timeoutSummaryLine({
      timedOut: true,
      signal: 'SIGTERM',
      errorCode: 'ETIMEDOUT',
      elapsedMs: 10,
      specs: ['a.spec.js', 'b.spec.js'],
      timeoutMs: 1000
    })
    assert.match(multi, /spec=- /)
    assert.match(multi, /scope=2/)
  })

  it('输出看上去全绿但 timedOut=true → 判非全绿（被 SIGTERM 打死时可能一行汇总都没有）', () => {
    const clean = [
      'ℹ tests 3',
      'ℹ pass 3',
      'ℹ fail 0',
      'ℹ cancelled 0',
      'ℹ todo 0'
    ].join('\n')
    assert.equal(evaluateTestOutput(clean).green, true, '默认（无超时）时这份输出就是绿的')
    const verdict = evaluateTestOutput(clean, { timedOut: true })
    assert.equal(verdict.green, false,
      '超时绝不能被判绿：这才是 51 分钟事故里最危险的一半 —— 既不进 fail 也不进 cancelled')
    assert.equal(verdict.timedOut, true)
    assert.equal(verdict.fail, 0, '计数如实透出，不伪造')
  })

  it('空输出 + 超时 → 非全绿（进程刚起来就挂住时的形态）', () => {
    const verdict = evaluateTestOutput('', { timedOut: true })
    assert.equal(verdict.green, false)
    assert.equal(verdict.notOkCount, 0)
    assert.equal(verdict.cancelled, 0)
  })

  it('超时算进非零退出码：退出码 0 但 timedOut 时仍要非零', () => {
    // 钉住 main() 的实际表达式：green 已把 timedOut 并进去，所以这一行原样保留
    // 就足以覆盖超时（不必再加一条 timedOut 分支，避免两处判定漂移）。
    assert.ok(
      runner.includes('const code = !verdict.green && reportedCode === 0 ? 1 : reportedCode'),
      'green 必须已经包含 timedOut，退出码补齐才不需要第二条分支'
    )
    const t = { timedOut: true }
    const verdict = evaluateTestOutput('ℹ fail 0\nℹ cancelled 0', t)
    const reportedCode = 0
    const code = !verdict.green && reportedCode === 0 ? 1 : reportedCode
    assert.equal(code, 1, '超时 + 退出码 0 也必须非零：超时不能因为"只是超时"而 exit 0')
  })

  it('非全绿摘要里带上 timedOut 与 skippedSpecs，避免"少跑"被读成全绿', () => {
    assert.match(runner, /`timedOut=\$\{verdict\.timedOut \? 'yes' : 'no'\} `/)
    assert.match(runner, /`skippedSpecs=\$\{scope\.skipped\.length\} `/)
    assert.match(runner, /`elapsedMs=\$\{elapsedMs\} `/)
  })

  it('清单过期（文件已不存在）必须显式喊出来，不许静默跳过', () => {
    assert.match(runner, /跳过清单已过期/)
    assert.match(runner, /presentNames\.has\(entry\.spec\)/)
  })
})
