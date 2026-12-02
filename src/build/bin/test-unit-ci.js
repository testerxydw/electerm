/**
 * unit-ci 入口：跑 node:test，并把「`# fail 0` 但其实挂了」的情况显式报出来。
 *
 * node:test 有三种红不进汇总里的 `fail` 计数，只看 `fail 0` 会把整组未执行 /
 * 整条挂掉的用例当成全绿：
 *
 * 1. suite 的 before/after hook 抛错（failureType: 'hookFailed'）：子测试只被标成
 *    cancelledByParent，汇总仍是 `fail 0`，唯一线索是 `cancelled` 和非零退出码
 *    （2026-11-09 widget-protocol.spec.js 的 EISDIR 就是这样被漏看的）。
 * 2. **suite 自身抛错**（describe 回调里 assert 失败，如 2026-11-10
 *    db-page-tree-filter.spec.js 的 T2）：只有一行 suite 级 `not ok`，
 *    `fail` 与 `cancelled` 都是 0，退出码也可能是 0 —— 所以闸门必须自己数
 *    任意层级的 `not ok` 行，否则「整条 suite 挂掉」等于没跑过。
 * 3. **计数行格式读错**（2026-12-01）：node 22+ 的默认 reporter 是 spec，
 *    汇总行打的是 `ℹ fail 3` / `ℹ cancelled 2`，只有 TAP（旧版 node 或显式
 *    `--test-reporter=tap`）才打 `# fail 3`。此前 tapCount 只认 `^# `，于是
 *    在 node 24 上三个计数恒为 0 —— 门禁静默退化成「只看退出码」，
 *    而"必须看 cancelled"这条纪律正是为第 1、2 种盲区立的。两种格式现在都认。
 * 4. **整道门禁挂住**（2026-12-02 事故）。旧入口对 spawnSync 不设 timeout、
 *    默认把 unit-ci 目录整个扫进来，一次 run 在 session-ssh 系列上挂住 **51 分
 *    钟零输出**：CI 上表现为「任务一直在跑」，本地表现为「终端没反应」，两边
 *    都不知道该等还是该杀。更糟的是这种挂住既不进 `fail` 也不进 `cancelled`，
 *    在只看计数的口径里它连"红"都算不上 —— 它只是永远不结束。
 *    现在三道闸：
 *      a. spawnSync 的 `timeout`（默认 30 分钟，`ELECTERM_UNIT_TIMEOUT_MS` 可调）
 *         —— 保证**一定会结束**；
 *      b. `--test-timeout=45000` —— 单条用例挂住时由 node 自己报失败，失败行里
 *         带文件路径与用例名，这是 kill 之前唯一能拿到**归因**的机制（进程被
 *         SIGTERM 打死之后，父进程已经无从知道是哪个文件在跑）。
 *         实测它与不设时**完全等价**（同一文件集：7271 tests / 7213 pass /
 *         39 fail / 18 cancelled，一字不差），所以它是纯增益。
 *      c. ~~`--test-force-exit`~~ —— **实测后弃用**（2026-12-02）。加它的那次
 *         全量 run 报 7264，加它 + --test-timeout 报 7251，经入口再跑一次报
 *         7233，而真值是 7271：**它靠提前干掉还在飞的子测试来"修挂住"，于是
 *         测试总数在 7233–7264 之间随机下漂**。"少跑几条"正是本文件头第 1–3 条
 *         要防的事，用一个静默丢测试的 flag 去修静默挂住，等于换一种方式骗自己。
 *         挂住的拦截交给 (a)(b)：`--test-timeout` 会在 45s 处把它变成一条带
 *         文件名的失败，global timeout 兜底保证进程一定会结束。
 *    超时后打一行机器可读摘要（可 grep）：
 *      `[test-unit-ci] timeout timedOut=true signal=SIGTERM elapsedMs=… spec=… scope=…`
 *    并且**超时一律非零退出码**：超时绝不能因为"只是超时"而 exit 0。
 * 5. **需要外部条件的 spec 必须显式跳过并说明理由**。旧入口不区分"跑不过"与
 *    "这个环境跑不了"，把 session-ssh(-agent|-agent-forward) 一起扫进来；这
 *    三条依赖 `ssh-keygen` 可执行文件 + 进程内伪 SSH 服务端，缺条件时它们是
 *    「挂住 45s+」而不是「快速失败」，正是第 4 条事故的触发点。跳过清单
 *    `SKIP_SPECS` 每条写明 `{ spec, requires, provider, invalidWhen, unskipEnv }`，
 *    并提供取消跳过开关（`ELECTERM_SSH_TEST=1`）——「跳过」必须可解释、可关闭、
 *    可审计，而不是悄悄少跑几个文件。
 *
 * 判定口径 = 三判据，缺一不可：**退出码 + cancelled + timedOut**。
 * 只看其中任何一个都会被上面 5 种形态里的某一种骗过去。
 *
 * 这里不改变 node:test 的行为，只透传输出与退出码，再补一段醒目的失败摘要。
 * 用法：
 *   npm run test-unit-ci                         # 全部 *.spec.js（已应用跳过清单）
 *   ELECTERM_SSH_TEST=1 npm run test-unit-ci     # 连跳过清单里的一起跑
 *   node src/build/bin/test-unit-ci.js <file>    # 单跑指定 spec（显式传参不套跳过清单）
 */

const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const REPO = path.resolve(__dirname, '../../..')
const unitDir = path.join(REPO, 'src/test/unit-ci')

// 整道门禁的硬上限。30 分钟是按实测耗时留的余量（全量 run 在 10 分钟量级），
// 目的只是把"永远不结束"变成"到点报错"，不是性能指标。
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000
// 单条用例上限：由 node 自己执行并报失败（带文件路径 + 用例名），比父进程
// 一刀切 SIGTERM 有价值得多。45s 对本仓最慢的 spec 已有数倍余量。
const TEST_TIMEOUT_MS = 45 * 1000

// 跳过清单的公共说明：把"提供者到底是谁"钉死在这里，避免以后有人凭印象
// 把它写成 `src/build/bin/local-ssh-test-server.sh`。
// 那个脚本是 **e2e** 套件用的真 sshd（`sudo bash …` 起 2222 端口，配合
// TEST_HOST/TEST_PORT 跑 playwright，本机 sudo 还被 no_new_privileges 挡着）；
// unit-ci 这三条 spec **不需要**它：它们在进程内 `server.listen(0, '127.0.0.1')`
// 起伪服务端。
//
// ⚠️ 这三条挂死的**真实原因不是缺二进制**（2026-12-02 实测 + QA 独立复现）：
// `ssh-agent -a <sock> -s` 会 fork 出一个守护进程，**守护进程一直持有 stdout
// 管道不关**，而 spec 侧的 `runCommand()` 用的是没有 timeout 的 `spawnSync`，
// 于是 spawnSync 永远等不到 EOF。实测：
//   spawnSync('ssh-agent', ['-a', sock, '-s'], { encoding: 'utf8', timeout: 5000 })
//   → elapsedMs 5008 / status 0 / error.code ETIMEDOUT，stdout 其实已经收全
//     （"SSH_AUTH_SOCK=…; export SSH_AUTH_SOCK; … echo Agent pid N;"）
// 即"输出早就到齐了，只是管道不关"。没有 timeout 就是无限挂 —— 这才是 51 分钟
// 无输出事故的触发点，而不是"没装 sshd / 没装 ssh-keygen"。
// 记错账的后果很具体：有人装了 sshd 就以为可以取消跳过，照样挂。
const SSH_PROVIDER_NOTE =
  'src/build/bin/local-ssh-test-server.sh 是 e2e 用的真 sshd（sudo 起 2222），' +
  'unit-ci 这三条不需要它：伪服务端在进程内起（ssh-test-server.js 的 ' +
  'startTestSshServer → server.listen(0, "127.0.0.1")）。真正的阻塞点是 ' +
  'ssh-agent 守护进程不释放 stdout 管道 + spec 侧 spawnSync 没有 timeout。'

// 三条 spec 共用的实测证据（写进每条，方便有人单独改一条时不会看不到它）。
const SSH_AGENT_HANG_EVIDENCE =
  '2026-12-02 实测（Node 24.22.3）：spawnSync("ssh-agent", ["-a", "/tmp/probe-agent.sock", "-s"], ' +
  '{ encoding: "utf8", timeout: 5000 }) → elapsedMs 5008 / status 0 / error.code ETIMEDOUT，' +
  'stdout 已收全（"SSH_AUTH_SOCK=…; export SSH_AUTH_SOCK; … echo Agent pid N;"）—— ' +
  '守护进程持有管道，spawnSync 等 EOF 永远等不到。spec 侧 runCommand() 的 spawnSync ' +
  '（session-ssh.spec.js:59 / session-ssh-agent.spec.js:64 / session-ssh-agent-forward.spec.js:49）' +
  '没有 timeout，因此无 timeout 即无限挂。二进制都在：/usr/bin/ssh-keygen、' +
  '/usr/bin/ssh-agent、/usr/bin/ssh-add。'

/**
 * 需要外部条件、默认跳过的 spec 清单。
 *
 * 每一项都必须回答四个问题（缺一项就不允许进清单）：
 *   - spec        哪个文件（basename，与 unit-ci 目录下的文件名一致）
 *   - requires    需要什么外部条件（用人类能核对的具体名词，不要写"环境不支持"）
 *   - provider    谁提供（脚本 / 模块路径，能点开看的那种）
 *   - invalidWhen 什么情况下这条跳过就**不成立**了（失效判据：检到就说明
 *                 清单过期，要回来重判，而不是继续静默跳过）
 *   - evidence    支撑上面几栏的实测记录（数字 + 命令），不是"我觉得"
 * 外加一个 `unskipEnv`：把它设为 `1` 就把该文件加回执行范围 —— 跳过必须是
 * 可关闭的，否则它就是永久失明。
 *
 * @type {Array<{spec: string, requires: string, provider: string,
 *   providerNote: string, invalidWhen: string, evidence: string, unskipEnv: string}>}
 */
const SKIP_SPECS = [
  {
    spec: 'session-ssh.spec.js',
    requires:
      '进程内伪 SSH 服务端 + 系统 ssh-keygen/ssh-agent 二进制（都在）。' +
      '阻塞点是 spec 侧 runCommand() 的 spawnSync 没有 timeout，而 ssh-agent ' +
      '守护进程不释放 stdout 管道 → 永久等 EOF',
    provider:
      '系统 /usr/bin/ssh-keygen、/usr/bin/ssh-agent；伪服务端取自 ' +
      'src/test/integration/lib/ssh-test-server.js 的 startTestSshServer()',
    providerNote: SSH_PROVIDER_NOTE,
    invalidWhen:
      '**不是**"缺二进制"：装了 sshd / ssh-agent 不会变好。失效判据是 spec 侧修好 —— ' +
      'runCommand() 的 spawnSync 补上 timeout（或改用 spawn + 自行收 stdout）后这条跳过即失效；' +
      '另外该文件还兼有"用例间状态泄漏"：QA 实测第 40 条 ' +
      '`a label-less password prompt is still answered with the saved password` 单跑 1/1 pass（~1s），' +
      '连着跑却挂在它 → 前面用例的 agent/服务端残留没收干净。补上 timeout 只会把它从"挂住"变成' +
      '"报失败"，要真正取消跳过还得先修掉这个泄漏',
    evidence: SSH_AGENT_HANG_EVIDENCE,
    unskipEnv: 'ELECTERM_SSH_TEST'
  },
  {
    spec: 'session-ssh-agent.spec.js',
    requires:
      '进程内伪 SSH 服务端 + 系统 ssh-keygen/ssh-agent/ssh-add 二进制（都在）。' +
      '阻塞点同上：ssh-agent 守护进程不释放 stdout 管道 + spec 侧 spawnSync 无 timeout；' +
      '实测在第一个用例之前就挂在起 agent 那一步（tests 0 / cancelled 1）',
    provider:
      '系统 /usr/bin/ssh-keygen、/usr/bin/ssh-agent、/usr/bin/ssh-add；伪服务端取自 ' +
      'src/test/integration/lib/ssh-test-server.js 的 startTestSshServer()',
    providerNote: SSH_PROVIDER_NOTE,
    invalidWhen:
      'runCommand() 的 spawnSync 补上 timeout 之后失效（此时代理会从"挂住"变成"报失败"）；' +
      '另需注意 spec 内有 4 处 `t.skip("ssh-agent / ssh-keygen not available")`，缺 agent 时' +
      '它是静默跳过而不是失败 —— 那种"没有红"同样不能当成通过',
    evidence: SSH_AGENT_HANG_EVIDENCE,
    unskipEnv: 'ELECTERM_SSH_TEST'
  },
  {
    spec: 'session-ssh-agent-forward.spec.js',
    requires:
      '进程内伪 SSH 服务端（含 agent forwarding）+ 系统 ssh-keygen/ssh-agent/ssh-add 二进制（都在）。' +
      '阻塞点同上：ssh-agent 守护进程不释放 stdout 管道 + spec 侧 spawnSync 无 timeout',
    provider:
      '系统 /usr/bin/ssh-keygen、/usr/bin/ssh-agent、/usr/bin/ssh-add；伪服务端取自 ' +
      'src/test/integration/lib/ssh-test-server.js 的 startTestSshServer()',
    providerNote: SSH_PROVIDER_NOTE,
    invalidWhen:
      'runCommand() 的 spawnSync 补上 timeout 之后失效；另需注意 3 处 ' +
      '`t.skip("ssh-agent / ssh-keygen not available")` 会让 agent forwarding 的真正断言' +
      '（auth-agent-req@openssh.com 只发一次、默认不发、无 agent 时不透传）一条都不执行，' +
      '却看起来"没有红"',
    evidence: SSH_AGENT_HANG_EVIDENCE,
    unskipEnv: 'ELECTERM_SSH_TEST'
  }
]

// ANSI 颜色码：spec reporter 在 TTY 下会给 `ℹ`、计数名和数字上色，
// 不去掉的话行首锚定一律失配（又是一个「只在 CI / 只在本地」才生效的坑）。
// ESC 用 fromCharCode 拼出来：正则字面量里写 \x1b 会被 no-control-regex 拦下，
// 直接写字面量构造器又被 prefer-regex-literals 拦下 —— 这是两边都合规的写法。
const ESC = String.fromCharCode(27)
const ANSI_RE = new RegExp(ESC + '\\[[0-9;]*m', 'g')

function stripAnsi (text) {
  return String(text === null || text === undefined ? '' : text).replace(ANSI_RE, '')
}

/**
 * 取汇总里的某个计数，返回第一次出现的值。
 *
 * 行首前缀两种都认：TAP 的 `#` 与 spec reporter 的 `ℹ`（详见文件头第 3 条）。
 * 只允许行首（可有缩进）——测试标题里出现 `# fail 3` 这类字样不算汇总行，
 * 所以 `not ok 1 - ... # fail 3` 不会被误读成计数。
 *
 * @param {string} output 测试进程的 stdout + stderr
 * @param {string} name 计数名：tests / pass / fail / cancelled / skipped / todo
 * @returns {number} 计数；该行未出现时为 0
 */
function tapCount (output, name) {
  const re = new RegExp(`^[ \\t]*(?:ℹ|#)[ \\t]*${name}[ \\t]+(\\d+)[ \\t]*$`, 'm')
  // 自己先去色：调用方可能直接把原始输出递进来（evaluateTestOutput 之外还有
  // 单测 / 未来的探针），少一道依赖少一个「TTY 下失效」的入口。
  const m = re.exec(stripAnsi(output))
  return m ? Number(m[1]) : 0
}

// 任意层级的 `not ok`（含缩进的 suite 级行）。suite 抛错时只有这一行是红的，
// test 级计数全是 0，所以这些行就是「这条 suite 到底跑起来了没有」的唯一证据。
function notOkTitles (output) {
  const titles = []
  const re = /^[ \t]*not ok \d+ - (.+)$/gm
  let m
  while ((m = re.exec(output)) !== null) {
    titles.push(m[1].trim())
  }
  return titles
}

/**
 * 按 TAP 输出判定这次 unit-ci 是否全绿。
 * 纯函数，供 test-unit-ci-guard.spec.js 直接喂样例输出断言（不只钉源码文本）。
 *
 * `# TODO` 行单独归类（knownFailure*）：node:test 把「标了 todo 的用例失败」打印
 * 成 `not ok N - title # TODO reason`。它们**不进 `# fail`**，所以只看 `# fail`
 * 的人会以为绿——但我们不豁免它们：本项目的实证是「缺陷修好后探针没人摘」
 * （一轮里 6 条 TODO 探针 1 小时内 4 条过期，还在断言已被修掉的缺陷）。
 * 豁免 = 过期探针永远绿着，没人会去看一个绿的 todo。
 * 删探针的 diff 是可见的、评审能拦；豁免过期的探针是隐形的。选可见的坏。
 * 所以 green 必须同时要求 knownFailureCount === 0 且 todoCount === 0
 * （通过了还挂着 # TODO 的用例同样是谎言：承诺没做完，却做完了）。
 *
 * `timedOut` 是第四道：被 SIGTERM 打死的进程可能**什么汇总行都没打出来**，
 * 于是 notOk/fail/cancelled 全是 0 —— 不把 timedOut 并进 green，超时就会被
 * 判成"全绿"（这正是 51 分钟事故里最危险的一半）。
 *
 * @param {string} output node --test 的 stdout + stderr
 * @param {{timedOut?: boolean}} [options] 超时标记，由调用方从 spawnSync 结果推出
 * @returns {{notOkCount: number, notOkTitles: string[],
 *   knownFailureCount: number, knownFailureTitles: string[],
 *   fail: number, cancelled: number, todo: number,
 *   hookFailed: boolean, timedOut: boolean, green: boolean}}
 */
function evaluateTestOutput (output, options) {
  const opts = options || {}
  const timedOut = opts.timedOut === true
  // 先去 ANSI：颜色码会把 `ℹ fail 3` 与 `not ok` 的行首锚定全部打掉，
  // 让「本地绿、CI 红」这种最难查的形态出现。
  const text = stripAnsi(output)
  const rawTitles = notOkTitles(text)
  const knownFailures = rawTitles.filter(title => /#\s*TODO\b/.test(title))
  const titles = rawTitles.filter(title => !/#\s*TODO\b/.test(title))
  const fail = tapCount(text, 'fail')
  const cancelled = tapCount(text, 'cancelled')
  const todo = tapCount(text, 'todo')
  const hookFailed = /failureType: 'hookFailed'/.test(text)
  return {
    notOkCount: titles.length,
    // 只留前 5 条：一次挂几百条时摘要要还能读
    notOkTitles: titles.slice(0, 5),
    knownFailureCount: knownFailures.length,
    knownFailureTitles: knownFailures.slice(0, 5),
    fail,
    cancelled,
    todo,
    hookFailed,
    timedOut,
    green: titles.length === 0 && knownFailures.length === 0 &&
      todo === 0 && fail === 0 && cancelled === 0 && !hookFailed && !timedOut
  }
}

/**
 * spawnSync 的超时判定。
 *
 * spawnSync **没有** `timedOut` 字段（那是 execFileSync / 回调式 API 帮忙算的），
 * 超时时它把 `error.code` 设成 `ETIMEDOUT`、`status` 设成 null、`signal` 设成
 * 我们传的 killSignal。判两条：显式 ETIMEDOUT，以及"没状态码 + 有信号 +
 * 实际耗时确实到了上限"（覆盖 ETIMEDOUT 因版本不同没带上的情况）。
 *
 * @param {{status?: number|null, signal?: string|null,
 *   error?: {code?: string}|null}|null} res spawnSync 的返回值
 * @param {number} elapsedMs 实测耗时
 * @param {number} timeoutMs 设定的上限
 * @returns {boolean}
 */
function isTimeoutResult (res, elapsedMs, timeoutMs) {
  if (!res) return false
  if (res.error && res.error.code === 'ETIMEDOUT') return true
  if (typeof res.status === 'number') return false
  return Boolean(res.signal) && Number(elapsedMs) >= Number(timeoutMs)
}

/**
 * 机器可读的超时摘要（单行，可 grep `timedOut=true`）。
 *
 * `spec=` 只在单跑一个文件时才有意义：全量 run 是**一个** node 进程跑完全部
 * 文件，被 SIGTERM 打死之后父进程已经无从知道是哪个文件在跑，这时如实打
 * `spec=-`（而不是随便填一个文件糊过去）。真正的归因来自 `--test-timeout`
 * 那条失败行 —— 它在 node 被 kill 之前就把文件与用例名打出来了。
 *
 * `signal` 单看会误导：node --test 收到 SIGTERM 后会自己转发给子进程并以非零
 * 状态码退出（而不是自己被信号打死），这时 `res.signal` 是 null，只有
 * `res.error.code === 'ETIMEDOUT'` 能证明"这是超时"。所以摘要里把
 * `killSignal` 与 `error` 一并打出来，让 grep 的人不需要翻源码就知道信号是谁发的。
 *
 * @param {{timedOut: boolean, signal: string|null, elapsedMs: number,
 *   specs: string[], timeoutMs: number, killSignal?: string,
 *   errorCode?: string|null}} info 超时信息
 * @returns {string} 单行摘要
 */
function timeoutSummaryLine (info) {
  const specs = info.specs || []
  const spec = specs.length === 1 ? specs[0] : '-'
  return '[test-unit-ci] timeout ' +
    `timedOut=${info.timedOut === true} ` +
    `signal=${info.signal || 'none'} ` +
    `killSignal=${info.killSignal || 'SIGTERM'} ` +
    `error=${info.errorCode || 'none'} ` +
    `elapsedMs=${info.elapsedMs} ` +
    `spec=${spec} ` +
    `scope=${specs.length} ` +
    `timeoutMs=${info.timeoutMs}`
}

/**
 * 展开 unit-ci 目录下全部 spec（返回相对仓库根的路径，供 node --test 使用）。
 * @returns {string[]} 形如 `src/test/unit-ci/xxx.spec.js`
 */
function collectAllSpecs () {
  return fs.readdirSync(unitDir)
    .filter(name => name.endsWith('.spec.js'))
    .sort()
    .map(name => path.join('src/test/unit-ci', name))
}

/**
 * 决定这一次 run 到底跑哪些文件。
 *
 * 口径（顺序有意义）：
 *   1. **显式传参优先**：调用方点名要跑的文件一律跑，不套跳过清单
 *      —— 跳过清单只用于"默认全扫"，不能阻止人手动复查。
 *   2. 默认全扫时，命中的跳过项按 `unskipEnv === '1'` 决定是否加回。
 *   3. 跳过的每一条都要能被打印出来（带理由与开关），不许静默。
 *
 * 纯函数（不读盘、不读 process），供 test-unit-ci-skip-list.spec.js 直接断言。
 *
 * @param {{argv?: string[], allSpecs?: string[], env?: Record<string, string|undefined>,
 *   skips?: typeof SKIP_SPECS}} [options] 输入
 * @returns {{patterns: string[], skipped: Array<{spec: string, unskipEnv: string,
 *   reason: string}>, explicit: boolean}}
 */
function resolveSpecScope (options) {
  const opts = options || {}
  const argv = opts.argv || []
  const allSpecs = opts.allSpecs || collectAllSpecs()
  const env = opts.env || process.env
  const skips = opts.skips || SKIP_SPECS

  if (argv.length) {
    return { patterns: argv.slice(), skipped: [], explicit: true }
  }

  const byName = new Map(skips.map(entry => [entry.spec, entry]))
  const patterns = []
  const skipped = []
  for (const rel of allSpecs) {
    const base = path.basename(rel)
    const entry = byName.get(base)
    if (!entry) {
      patterns.push(rel)
      continue
    }
    if (entry.unskipEnv && env[entry.unskipEnv] === '1') {
      // 取消跳过：环境变量必须恰好是 '1'，避免 ELECTERM_SSH_TEST=0 这种
      // "设了值但意思相反"的误读（shell 里 `export X=` 也会得到空串）。
      patterns.push(rel)
      continue
    }
    skipped.push({ spec: base, unskipEnv: entry.unskipEnv, reason: entry.invalidWhen })
  }
  return { patterns, skipped, explicit: false }
}

/**
 * 读取整道门禁的超时上限。
 * 非法值（NaN / 0 / 负数）一律退回默认值：**允许关闭超时**就等于把 51 分钟
 * 事故的开关重新装回去，所以这里不做"0 = 不限"的兼容。
 * @param {Record<string, string|undefined>} env 环境变量表
 * @returns {number} 毫秒
 */
function resolveTimeoutMs (env) {
  const raw = String((env && env.ELECTERM_UNIT_TIMEOUT_MS) || '').trim()
  if (!raw) return DEFAULT_TIMEOUT_MS
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS
}

function main () {
  const timeoutMs = resolveTimeoutMs(process.env)
  const allSpecs = collectAllSpecs()
  const scope = resolveSpecScope({ argv: process.argv.slice(2), allSpecs })
  const patterns = scope.patterns

  // 清单里的文件已经不在了 → 清单过期，必须喊出来（否则"跳过一个不存在的
  // 文件"看起来和"跳过成功"一模一样，永远没人发现少跑了一条）。
  const presentNames = new Set(allSpecs.map(rel => path.basename(rel)))
  const stale = SKIP_SPECS.filter(entry => !presentNames.has(entry.spec))
  if (stale.length) {
    console.error(
      `[test-unit-ci] 跳过清单已过期：${stale.map(entry => entry.spec).join(', ')} 不存在于 ` +
      'src/test/unit-ci/，请从 SKIP_SPECS 里删掉对应项（否则真实新增的 spec 会被误认为"已跳过”）'
    )
  }

  if (scope.skipped.length) {
    console.error(`[test-unit-ci] 跳过 ${scope.skipped.length} 个需要外部条件的 spec（外部条件未满足）：`)
    for (const item of scope.skipped) {
      console.error(`[test-unit-ci]   - ${item.spec}  → 取消跳过：${item.unskipEnv}=1`)
    }
    console.error('[test-unit-ci] 每一条的理由见 src/build/bin/test-unit-ci.js 的 SKIP_SPECS（requires / provider / invalidWhen）')
  }

  const startedAt = Date.now()
  const res = spawnSync(
    process.execPath,
    [
      '--experimental-detect-module',
      '--test',
      `--test-timeout=${TEST_TIMEOUT_MS}`,
      ...patterns
    ],
    {
      cwd: REPO,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      // 硬上限：超时后 SIGTERM 掉 node --test，绝不让门禁无限挂住。
      timeout: timeoutMs,
      killSignal: 'SIGTERM'
    }
  )
  const elapsedMs = Date.now() - startedAt
  const timedOut = isTimeoutResult(res, elapsedMs, timeoutMs)

  process.stdout.write(res.stdout || '')
  process.stderr.write(res.stderr || '')

  const specs = patterns.map(p => path.basename(p))
  const verdict = evaluateTestOutput(`${res.stdout || ''}${res.stderr || ''}`, { timedOut })
  const reportedCode = typeof res.status === 'number' ? res.status : 1
  // node:test 存在「有 `not ok` 却退出码 0」的情形（suite 级失败不进 # fail），
  // 闸门自己补上非零退出码，否则 CI 与本地验收都看不见这次红。
  const code = !verdict.green && reportedCode === 0 ? 1 : reportedCode

  if (timedOut) {
    // 机器可读（可 grep timedOut=true）：spec=- 表示全量 run 无法归因，
    // 真正的文件名/用例名在 node 的 --test-timeout 失败行里。
    console.error(timeoutSummaryLine({
      timedOut: true,
      signal: res.signal || null,
      killSignal: 'SIGTERM',
      errorCode: (res.error && res.error.code) || null,
      elapsedMs,
      specs,
      timeoutMs
    }))
    console.error(
      `[test-unit-ci] 超时：${elapsedMs}ms 内没跑完（上限 ${timeoutMs}ms，` +
      'ELECTERM_UNIT_TIMEOUT_MS 可调），已 SIGTERM。超时一律非零退出：' +
      '"只是超时"不是全绿，也不是"可以忽略的红"。'
    )
  }
  if (res.error && res.error.code && res.error.code !== 'ETIMEDOUT') {
    console.error(`[test-unit-ci] spawnSync 失败：${res.error.code} ${res.error.message || ''}`.trim())
  }

  if (!verdict.green || code !== 0) {
    console.error(
      '[test-unit-ci] 非全绿：' +
      `notOk=${verdict.notOkCount} ` +
      `todoProbe=${verdict.knownFailureCount} ` +
      `todo=${verdict.todo} ` +
      `fail=${verdict.fail} ` +
      `cancelled=${verdict.cancelled} ` +
      `hookFailed=${verdict.hookFailed ? 'yes' : 'no'} ` +
      `timedOut=${verdict.timedOut ? 'yes' : 'no'} ` +
      `skippedSpecs=${scope.skipped.length} ` +
      `elapsedMs=${elapsedMs} ` +
      `exit=${reportedCode}`
    )
    if (verdict.notOkTitles.length) {
      console.error(`[test-unit-ci] not ok（前 ${verdict.notOkTitles.length} 条）：`)
      verdict.notOkTitles.forEach(title => console.error(`[test-unit-ci]   - ${title}`))
    }
    if (verdict.knownFailureCount) {
      console.error(`[test-unit-ci] todo 探针（前 ${verdict.knownFailureTitles.length} 条，同样阻断）：`)
      verdict.knownFailureTitles.forEach(title => console.error(`[test-unit-ci]   - ${title}`))
      console.error('[test-unit-ci] 规则：src/test/unit-ci/ 里不出现 todo:。缺陷修好 → 探针转正；没修完 → 让它红。')
    }
    if (verdict.cancelled || verdict.hookFailed) {
      console.error('[test-unit-ci] hook 失败与 suite 级取消都不计入 fail 计数，必须按 exit code 与 cancelled 判定，不能只看 fail 0')
    }
    if (verdict.notOkCount && verdict.fail === 0) {
      console.error('[test-unit-ci] suite 级 `not ok` 同样不计入 # fail（node:test 只统计 test 级失败），已按非全绿处理')
    }
    if (!verdict.notOkCount && verdict.fail === 0 && verdict.cancelled === 0 && !verdict.hookFailed && !verdict.timedOut) {
      console.error('[test-unit-ci] 汇总里读不到 fail / cancelled 计数、也没有 not ok 行，但退出码非 0：请检查原始输出（可能是 reporter 格式又变了）')
    }
  }

  // 已知缺陷（todo 探针）单独播报：同样阻断，只是归类不同，方便分辨
  // 「1 条真红」还是「1 条待转正的探针」。
  if (verdict.knownFailureCount) {
    console.error(
      `[test-unit-ci] 另有 known-failure TODO 探针 ${verdict.knownFailureCount} 条（同样算非全绿）：`
    )
    verdict.knownFailureTitles.forEach(title => console.error(`[test-unit-ci]   - ${title}`))
  }

  process.exitCode = code
}

if (require.main === module) {
  main()
}

module.exports = {
  evaluateTestOutput,
  tapCount,
  stripAnsi,
  SKIP_SPECS,
  DEFAULT_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  SSH_PROVIDER_NOTE,
  isTimeoutResult,
  timeoutSummaryLine,
  collectAllSpecs,
  resolveSpecScope,
  resolveTimeoutMs
}
