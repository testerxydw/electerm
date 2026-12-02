/**
 * 护栏：unit-ci 入口的「超时」与「外部服务跳过清单」不许退回去。
 *
 * 背景（2026-12-02 事故）：旧入口不设 spawnSync timeout、默认全目录扫描，一次
 * run 在 session-ssh 系列上挂住 51 分钟零输出 —— 既不进 `fail` 也不进
 * `cancelled`，在只看计数的口径里连"红"都算不上，它只是永远不结束。
 *
 * 同一天那三条 spec 被修好并**解锁**（`SKIP_SPECS` 现在是空数组），所以这个
 * 文件现在锁的是三层东西：
 *
 * A. **清单必须精确等于空**。跳过清单是待办，不是常住居民：三条 ssh spec 修好
 *    之后就必须清空，否则"当年删不掉的红"会以"跳过"的形式永久留下。
 *    同时锁住"它们真的回到了执行范围"——清单空了但 spec 没被扫描到，等于
 *    换了个方式漏跑。
 * B. **清单机制本身**（虽然现在为空，但代码还在）：每条必须可解释（
 *    requires/provider/invalidWhen/evidence）、可关闭（unskipEnv 只认 '1'）、
 *    可审计（被跳过时要登记理由）。用 fixture 条目验证，避免"空循环 = 假绿"。
 * C. **超时必须计入判定**：spawnSync 带 timeout/killSignal；`--test-timeout`
 *    要传但 `--test-force-exit` 不许用（实测会让 tests 随机下漂）；超时摘要
 *    可 grep 且含 timedOut/signal/elapsedMs/spec；即使输出看上去全绿，
 *    `timedOut=true` 也必须判非全绿。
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

// 三条曾被跳过、2026-12-02 修好解锁的 spec
const UNLOCKED_SPECS = [
  'session-ssh.spec.js',
  'session-ssh-agent.spec.js',
  'session-ssh-agent-forward.spec.js'
]

/**
 * 一条"合格"的清单条目（fixture）。真实清单现在是空的，如果只遍历真实清单，
 * 下面那些不变量就成了空循环 —— 空循环永远是绿的，等于没锁。
 * 用 fixture 跑一遍才证明"检查逻辑本身没坏"。
 */
const FIXTURE_ENTRY = {
  spec: 'tap-count-format.spec.js',
  requires: '一个可以被外部进程占用的固定端口 + 系统 curl 可执行文件（fixture）',
  provider: '系统 /usr/bin/curl；端口由 src/build/bin/example-server.sh 提供（fixture）',
  providerNote: 'fixture：仅用于验证清单机制的检查逻辑，真实清单里没有这一条',
  invalidWhen: 'spec 侧 spawnSync 补上 timeout 之后本条的跳过即失效（fixture）',
  evidence: '2026-12-02 实测 elapsedMs 5008 / error.code ETIMEDOUT（fixture 数据）',
  unskipEnv: 'ELECTERM_FIXTURE_TEST'
}

/**
 * 检查一条清单条目是否可解释/可关闭/可审计。
 *
 * 返回问题清单（空数组 = 合格）。抽成函数是为了让"检查逻辑本身"也能被验证：
 * 只遍历真实清单的话，清单为空时它永远返回空 → 假绿。
 *
 * @param {object} entry 清单条目
 * @param {{allSpecs?: string[]}} [ctx] 扫描结果，用来验"文件仍在范围里"
 * @returns {string[]} 问题描述列表
 */
function problemsOf (entry, ctx) {
  const problems = []
  for (const key of ['requires', 'provider', 'invalidWhen', 'providerNote', 'evidence']) {
    const value = entry[key]
    if (typeof value !== 'string') {
      problems.push(`${entry.spec}.${key} 必须是字符串`)
    } else if (value.trim().length < 20) {
      problems.push(`${entry.spec}.${key} 太短（${JSON.stringify(value)}）：必须具体到能核对`)
    }
  }
  if (typeof entry.unskipEnv !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(entry.unskipEnv || '')) {
    problems.push(`${entry.spec}.unskipEnv 必须是合法环境变量名（跳过必须可关闭）`)
  }
  if (typeof entry.evidence === 'string' && !/\d{4}-\d{2}-\d{2}|elapsedMs|exit \d+/.test(entry.evidence)) {
    problems.push(`${entry.spec}.evidence 要有日期或实测数字，否则只是另一种"凭印象记账"`)
  }
  if (typeof entry.provider === 'string' && /local-ssh-test-server/.test(entry.provider)) {
    problems.push(`${entry.spec}.provider 不能写成 e2e 的真 sshd 脚本`)
  }
  if (typeof entry.requires === 'string' && typeof entry.invalidWhen === 'string' &&
    !/stdout|spawnSync|timeout|端口|二进制/.test(entry.requires + entry.invalidWhen)) {
    problems.push(`${entry.spec} 的 requires/invalidWhen 没写到具体的外部条件`)
  }
  const allSpecs = (ctx && ctx.allSpecs) || []
  if (allSpecs.length) {
    const present = new Set(allSpecs.map(rel => path.basename(rel)))
    if (!present.has(entry.spec)) {
      problems.push(`${entry.spec} 不在 collectAllSpecs() 的结果里（文件名拼错？清单过期？）`)
    }
    if (!fs.existsSync(path.join(REPO, unitRel(entry.spec)))) {
      problems.push(`${entry.spec} 文件不存在：跳过变成"跳过一个不存在的文件"`)
    }
  }
  return problems
}

describe('跳过清单必须精确等于空：三条 ssh spec 修好后就该清空', () => {
  const allSpecs = collectAllSpecs()

  it('SKIP_SPECS 是空数组（跳过清单是待办，不是常住居民）', () => {
    assert.deepEqual(SKIP_SPECS, [],
      '清单一旦非空，就有一批 spec 被静默排除，而"少跑"和"全绿"在输出上无法区分。' +
      '新增一条必须同时改这里，并补齐 requires/provider/invalidWhen/evidence/unskipEnv。')
  })

  it('那三条 ssh spec 真的回到了默认执行范围（清单空 ≠ 扫得到）', () => {
    const names = allSpecs.map(rel => path.basename(rel))
    for (const spec of UNLOCKED_SPECS) {
      assert.ok(names.includes(spec), `${spec} 必须仍在 src/test/unit-ci/ 里且被默认扫描到`)
    }
    const scope = resolveSpecScope({ allSpecs, env: {} })
    assert.deepEqual(scope.skipped, [], '没有跳过项时 skipped 必须为空')
    assert.equal(scope.patterns.length, allSpecs.length, '默认范围就是全部 spec')
    for (const spec of UNLOCKED_SPECS) {
      assert.ok(
        scope.patterns.map(rel => path.basename(rel)).includes(spec),
        `${spec} 已被解锁，必须在默认执行范围里`
      )
    }
  })

  it('那三条 ssh spec 必须带着 timeout，不能再退回"无 timeout 等 EOF"', () => {
    // 这是解锁的前提：ssh-agent 是守护进程，stdout 永不 EOF；spec 侧 spawnSync
    // 一旦没有 timeout 就会永久挂住，而且 spawnSync 阻塞事件循环，node --test
    // 的 --test-timeout 根本不会触发 —— 只有 spec 自己的 timeout 能救。
    for (const spec of UNLOCKED_SPECS) {
      const source = read(unitRel(spec))
      assert.match(source, /timeout: COMMAND_TIMEOUT_MS/,
        `${spec} 的 runCommand 必须给 spawnSync 传 timeout`)
      assert.match(source, /const COMMAND_TIMEOUT_MS = \d+/,
        `${spec} 必须有显式的 COMMAND_TIMEOUT_MS 常量`)
      // "超时但 status === 0" 判成功：命令跑完了，只是守护进程占着管道
      assert.match(source, /result\.error\.code === 'ETIMEDOUT'/,
        `${spec} 必须识别 ETIMEDOUT`)
      assert.match(source, /timedOut && result\.status === 0/,
        `${spec} 必须把"超时但 stdout 已收全（status 0）"判成功，不能一律判失败`)
    }
  })

  it('ssh-agent 的 spawn 用短 timeout，且 kill 有按 pid 兜底', () => {
    for (const spec of UNLOCKED_SPECS) {
      const source = read(unitRel(spec))
      assert.match(source, /AGENT_SPAWN_TIMEOUT_MS/,
        `${spec} 起 agent 必须用短 timeout（只需输出到齐，不等 EOF）`)
      assert.match(source, /process\.kill\(Number\(/,
        `${spec} 的 agent 清理必须按 pid 兜底 SIGTERM：ssh-agent -k 依赖 env 对得上，` +
        '任一步不符它就静默什么都不做，agent 会跨用例残留')
    }
  })

  it('用例间残留必须被兜底收掉（session-ssh.spec.js 的 afterEach）', () => {
    const source = read(unitRel('session-ssh.spec.js'))
    assert.match(source, /liveAgents/, '要有本轮 agent 的台账')
    assert.match(source, /liveServers/, '要有本轮伪服务端的台账')
    assert.match(source, /for \(const \[pid, socketPath\] of \[\.\.\.liveAgents\]\)/,
      'afterEach 必须遍历台账收掉残留 agent')
    assert.match(source, /afterEach\(async \(\) => \{/,
      'afterEach 要能 await 服务端关闭')
  })
})

describe('清单机制本身（清单为空也要锁住，用 fixture 避免空循环假绿）', () => {
  const allSpecs = collectAllSpecs()

  it('fixture 条目必须判为合格（证明检查逻辑不是空转）', () => {
    assert.deepEqual(problemsOf(FIXTURE_ENTRY, { allSpecs }), [],
      '一条写全了的条目不该有问题；若这里红了，说明 problemsOf 自身坏了')
  })

  it('真实清单里的每一条都必须合格（现在为空，将来有用）', () => {
    for (const entry of SKIP_SPECS) {
      assert.deepEqual(problemsOf(entry, { allSpecs }), [], `${entry.spec} 的清单条目不合格`)
    }
  })

  it('缺 evidence / 缺 unskipEnv / provider 记成 sshd 脚本 都必须被判不合格', () => {
    const noEvidence = { ...FIXTURE_ENTRY, evidence: '' }
    assert.ok(problemsOf(noEvidence).some(p => /evidence/.test(p)), '缺实测证据要报')

    const noSwitch = { ...FIXTURE_ENTRY, unskipEnv: 'not-a-var' }
    assert.ok(problemsOf(noSwitch).some(p => /unskipEnv/.test(p)), '跳过不可关闭要报')

    const wrongProvider = { ...FIXTURE_ENTRY, provider: 'src/build/bin/local-ssh-test-server.sh' }
    assert.ok(problemsOf(wrongProvider).some(p => /sshd/.test(p)),
      '把提供者记成 e2e 的真 sshd 脚本要报（那是本项目踩过的错账）')

    const vague = { ...FIXTURE_ENTRY, requires: '需要外部服务支持才行', invalidWhen: '环境不支持' }
    assert.ok(problemsOf(vague).some(p => /具体的外部条件/.test(p)),
      '把症状记成条件（"环境不支持"）要报')

    const missingFile = { ...FIXTURE_ENTRY, spec: 'no-such.spec.js' }
    assert.ok(problemsOf(missingFile, { allSpecs }).some(p => /文件不存在|文件名拼错/.test(p)),
      '清单指向不存在的文件要报')
  })

  it('取消开关只认 "1"：=0 / 空串 / =true 都不算', () => {
    const skips = [FIXTURE_ENTRY]
    const base = resolveSpecScope({ allSpecs, env: {}, skips }).patterns.length
    for (const value of ['0', '', 'true', 'yes', '2']) {
      const scope = resolveSpecScope({ allSpecs, env: { [FIXTURE_ENTRY.unskipEnv]: value }, skips })
      assert.equal(scope.patterns.length, base,
        `${FIXTURE_ENTRY.unskipEnv}=${JSON.stringify(value)} 不能把跳过关掉`)
    }
    const on = resolveSpecScope({ allSpecs, env: { [FIXTURE_ENTRY.unskipEnv]: '1' }, skips })
    assert.equal(on.patterns.length, base + 1, `${FIXTURE_ENTRY.unskipEnv}=1 时该文件回到执行范围`)
    assert.deepEqual(on.skipped, [])
  })

  it('被跳过时必须登记理由与开关（不许静默）', () => {
    const scope = resolveSpecScope({ allSpecs, env: {}, skips: [FIXTURE_ENTRY] })
    const item = scope.skipped.find(x => x.spec === FIXTURE_ENTRY.spec)
    assert.ok(item, '被排除的 spec 必须出现在 skipped 里')
    assert.equal(item.unskipEnv, FIXTURE_ENTRY.unskipEnv)
    assert.ok(item.reason && item.reason.trim().length >= 20, 'skipped 要带理由，不能只打一行"跳过"')
  })

  it('显式传参不套清单：点名要跑的 spec 一律跑（跳过不能阻止人手动复查）', () => {
    const scope = resolveSpecScope({
      argv: ['src/test/unit-ci/session-ssh.spec.js'],
      allSpecs,
      env: {},
      skips: [FIXTURE_ENTRY]
    })
    assert.deepEqual(scope.patterns, ['src/test/unit-ci/session-ssh.spec.js'])
    assert.deepEqual(scope.skipped, [])
    assert.equal(scope.explicit, true)
  })

  it('默认全扫的范围 = 全部 spec 减清单，不多不少', () => {
    const withFixture = resolveSpecScope({ allSpecs, env: {}, skips: [FIXTURE_ENTRY] })
    assert.equal(withFixture.patterns.length + withFixture.skipped.length, allSpecs.length)
    assert.equal(withFixture.explicit, false)
    assert.equal(
      withFixture.patterns.map(rel => path.basename(rel)).includes(FIXTURE_ENTRY.spec),
      false,
      '清单里的文件必须被排除'
    )
  })

  it('清单过期（文件已不存在）在运行时必须显式喊出来，不许静默跳过', () => {
    const runner = read('src/build/bin/test-unit-ci.js')
    assert.match(runner, /跳过清单已过期/)
    assert.match(runner, /presentNames\.has\(entry\.spec\)/)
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
})
