// AI 第一批「让 AI 的产出能进编辑器」的接线契约。
//
// 纯函数部分在 db-sql-ai.spec.js 里；这里钉的是**组件侧不能悄悄退化**的几条：
// - AI 的产出只能落到编辑器，不能拿到执行路径（不碰 runSql）；
// - 落编辑器走 CM6 dispatch（保留撤销栈），不是回写全文；
// - SQL 代码块不给"在终端运行"；
// - 递交给 AI 面板不再靠 setTimeout 猜挂载时机；
// - 历史裁剪保新不保旧；输入法组字的回车不发送。
const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8')

// N11a-12（#10）：AI 登记段已拆到 use-db-ai-register.js，契约改读已接线 shipped 文件的组合源。
// 正则、窗口长度与断言语义一律不变；未接线模块不计入读取源。
const SESSION = read('src/client/components/database/db-session.jsx') + '\n' +
  read('src/client/components/database/use-db-ai-register.js')
const EDITOR = read('src/client/components/database/db-sql-editor.jsx')
const OUTPUT = read('src/client/components/ai/ai-output.jsx')
const CHAT = read('src/client/components/ai/ai-chat.jsx')
// P2 批次4：本地 store 方法（setPendingAiPrompt 等）已外提到 common-local.js，
// 契约按"两个物理文件 = 一个逻辑单元"读组合源；下方的函数体切片（'\n  }' 收口）
// 在 -local 里同样成立（方法体仍是 installer 内 2 空格缩进），正则与断言语义不变。
const STORE = read('src/client/store/common.js') + '\n' +
  read('src/client/store/common-local.js')
const LOCALES = read('src/app/common/locales-extra.js')

// `//` `/* */` 注释、'…' "…" 引号串、`…` 模板串、/…/ 正则里的括号都不算代码括号。
// 前一个非空白字符落在这些「期待一个操作数」的位置上时，`/` 才可能是正则起始；
// 否则是除号（`a / b`），不能当正则去吃掉后面的代码。
const REGEX_LEAD_RE = /[(,=:[!&|?{};+\-*%~^<>]$/

/**
 * 把注释与字符串/模板串/正则字面量换成等长空白（换行保留），下标全部不变。
 * 逐字符从左到右扫，天然解决「注释里的反引号」「字符串里的 //」这类先后纠缠。
 * 之所以需要它：括号配对必须在「只剩代码」的文本上做，否则 `setPrompt('')`
 * 里的引号、模板串里的 `${}` 都会让配对数错位。
 * @param {string} src 源文本
 * @returns {string} 与 src 等长的「只有代码」文本
 */
function maskLiterals (src) {
  const out = src.split('')
  const n = src.length
  const blank = (from, to) => {
    for (let k = from; k < to && k < n; k++) {
      if (out[k] !== '\n') out[k] = ' '
    }
  }
  let i = 0
  while (i < n) {
    const c = src[i]
    const next = src[i + 1]
    if (c === '/' && next === '/') {
      let j = i
      while (j < n && src[j] !== '\n') j++
      blank(i, j)
      i = j
      continue
    }
    if (c === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2)
      const j = end < 0 ? n : end + 2
      blank(i, j)
      i = j
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1
      while (j < n) {
        if (src[j] === '\\') {
          j += 2
          continue
        }
        if (src[j] === c) {
          j++
          break
        }
        j++
      }
      blank(i, j)
      i = j
      continue
    }
    if (c === '/') {
      // 往前找最近的非空白字符判断「这里期待操作数吗」
      let k = i - 1
      while (k >= 0 && /\s/.test(src[k])) k--
      const lead = k < 0 ? '' : src[k]
      if (lead === '' || REGEX_LEAD_RE.test(lead)) {
        let j = i + 1
        let inClass = false
        while (j < n) {
          if (src[j] === '\\') {
            j += 2
            continue
          }
          if (src[j] === '[') inClass = true
          else if (src[j] === ']') inClass = false
          else if (src[j] === '/' && !inClass) {
            j++
            break
          } else if (src[j] === '\n') break
          j++
        }
        blank(i, j)
        i = j
        continue
      }
    }
    i++
  }
  return out.join('')
}

/**
 * 从 `marker` 起按配对括号切出整段（含 marker 到配对的 `}`）。
 *
 * 为什么不再用「起址 + 固定 3000 字符」：2026-12-01 该函数长到 3340 字符，
 * 窗口在第 489 行截断，把 499 行的 `if (!isOverride)` 守卫切掉了 —— 红的是
 * 切片不是产品，而固定窗口每次函数变长都会再断一次，且断的时候没人知道
 * 该改多大。配对括号取的是结构，函数长到多少都不受影响。
 *
 * 配不到就抛明确错误：静默返回空串会让下游三条 assert.match 全红，
 * 看起来像产品坏了，其实是 spec 坏了 —— 那种红最费时间。
 * @param {string} src 源文件文本
 * @param {string} marker 起点标记（如 `const handleSubmit`）
 * @returns {string} 从 marker 起到配对 `}` 的文本
 */
function sliceBalancedBlock (src, marker) {
  const start = src.indexOf(marker)
  assert.ok(start >= 0, `源码里找不到起点标记：${marker}`)
  const open = src.indexOf('{', start)
  assert.ok(open >= 0, `${marker} 之后没有 {，无法配对`)
  const clean = maskLiterals(src)
  let depth = 0
  for (let i = open; i < clean.length; i++) {
    if (clean[i] === '{') {
      depth++
    } else if (clean[i] === '}') {
      depth--
      if (depth === 0) {
        return src.slice(start, i + 1)
      }
    }
  }
  assert.fail(`${marker} 括号不配对（未找到配对的 }）`)
}

describe('db-sql-ai 接线：会话页登记编辑器目标', () => {
  test('挂载登记、卸载按同一句柄注销（不能无条件按 tabId 删）', () => {
    assert.match(SESSION, /registerSqlTarget\(tabId, sqlAiTarget\)/, '没有登记目标')
    assert.match(SESSION, /unregisterSqlTarget\(tabId, sqlAiTarget\)/, '没有反注册')
    // 严格模式/热更：先注册新句柄再跑旧清理，无条件 delete 会把新的删掉
    const target = read('src/client/common/db-sql-ai-target.js')
    assert.match(target, /targets\.get\(tabId\) === target/, '注销没做"只删自己这一份"的判断')
  })

  test('redis 不登记目标（它没有 SQL 编辑器）', () => {
    const at = SESSION.indexOf('registerSqlTarget(tabId')
    const block = SESSION.slice(Math.max(0, at - 500), at)
    assert.match(block, /if \(isRedis\)\s*\{\s*return/, 'redis 应该跳过登记')
  })

  test('目标契约只有写编辑器与读上下文，不含执行', () => {
    assert.match(SESSION, /insertSql \(text, plan\)/, '没有 insertSql')
    assert.match(SESSION, /getContext: \(\) => sqlAiCtxRef\.current/, '没有 getContext')
    // 登记出去的那段对象里不能出现 runSql —— 有就等于给 AI 开了执行通道
    const body = SESSION.slice(
      SESSION.indexOf('const sqlAiTarget = useMemo'),
      SESSION.indexOf('const sqlAiTarget = useMemo') + 2200)
    assert.ok(!/runSql/.test(body), '目标契约里不得暴露执行入口')
  })

  test('插入区间在落那一刻按编辑器实时状态重算，并走 planSqlInsertion', () => {
    const fn = SESSION.slice(
      SESSION.indexOf('const insertAiSql'),
      SESSION.indexOf('const insertAiSql') + 900)
    assert.match(fn, /editor\.getValue\(\)/, '没取实时全文，区间会错位')
    assert.match(fn, /editor\.getSelectionRange/, '没取实时选区')
    assert.match(fn, /planSqlInsertion\(\{[\s\S]*strategy: strategy \|\| 'auto'/, '策略没传给纯函数')
    assert.match(fn, /sqlAiTarget\.insertSql\(plan\.text, plan\)/,
      '没走目标插入（写的是 plan.text：分隔换行由策略层补）')
    assert.ok(!/runSql/.test(fn), 'AI 插入路径不得执行 SQL')
  })

  test('三个入口：工具栏生成/优化 + 错误条修复；优化与解释都选区优先', () => {
    assert.match(SESSION, /onClick=\{\(\) => openSqlAi\('generate'\)\}/, '没有 AI 生成入口')
    assert.match(SESSION, /onClick=\{\(\) => openSqlAi\('optimize'\)\}/, '没有 AI 优化入口')
    assert.match(SESSION, /onClick=\{\(\) => openSqlAi\('fix'\)\}/, '错误条没有 AI 修复入口')
    assert.match(SESSION, /error: mode === 'fix' \? \(sqlResult\.error \|\| ''\) : ''/, '修复没带错误原文')
    assert.match(SESSION, /const sel = editor && editor\.getSelectionText \? editor\.getSelectionText\(\) : ''/,
      '打开弹层时没快照选区')
  })

  test('解释入口改为带上下文递交，不再用魔法延时', () => {
    const fn = SESSION.slice(
      SESSION.indexOf('const askAiAboutSql'),
      SESSION.indexOf('const askAiAboutSql') + 1200)
    assert.match(fn, /buildSqlAiPrompt\(\{[\s\S]*mode: 'explain'/, '提示词没走纯函数')
    assert.match(fn, /selection,/, '没把选区交给提示词（整段照旧会盖掉选区）')
    assert.match(fn, /language: resolveAiLanguage\(window\.store\.activeAIConfig\?\.languageAI, window\.store\.getLangName\(\)\)/, '回复语言没跟当前 AI 配置走（或未落到统一解析）')
    assert.match(fn, /window\.store\.setPendingAiPrompt\(\s*built\.prompt,\s*true,\s*buildDbAiSource\(tab,\s*ctx\)\s*\)/,
      '没走待填 prompt 状态（P-4：来源快照要作为第三参递进去）')
    assert.ok(!/setTimeout/.test(fn), '解释入口还在猜面板挂载时间')
    assert.ok(!/请解释以下 SQL/.test(SESSION), '还留着硬编码中文提示词')
  })
})

describe('db-sql-ai 接线：编辑器句柄', () => {
  test('replaceRange 走 dispatch（保留撤销栈），不做全文回写', () => {
    const fn = EDITOR.slice(EDITOR.indexOf('replaceRange (text, start, end)'),
      EDITOR.indexOf('replaceRange (text, start, end)') + 700)
    assert.match(fn, /view\.dispatch\(\{[\s\S]*changes: \{ from, to, insert: text \}/, '没有 dispatch 区间替换')
    assert.match(fn, /selection: \{ anchor: from \+ text\.length \}/, '插入后光标没落到文本尾部')
    assert.ok(!/onChange/.test(fn), '区间替换不该退化成回写全文')
    // 越界偏移必须夹紧：AI 给的区间来自另一份文档快照
    assert.match(fn, /Math\.max\(0, Math\.min\(Number\(v\) \|\| 0, len\)\)/, '没有夹越界偏移')
  })

  test('getSelectionRange 与 getValue 同源（同一份文档的偏移才对得上）', () => {
    assert.match(EDITOR, /getSelectionRange \(\)[\s\S]*\{ start: s\.from, end: s\.to \}/,
      '没有返回选区区间')
  })
})

describe('db-sql-ai 接线：AI 回复代码块', () => {
  test('SQL 块给"插入编辑器"，并且不给"在终端运行"', () => {
    assert.match(OUTPUT, /isSqlBlock[\s\S]*\?\s*\(\s*<ImportOutlined/, 'SQL 块没有插入按钮')
    assert.match(OUTPUT, /<PlayCircleOutlined[\s\S]*onClick=\{runInTerminal\}/, '非 SQL 仍要能终端运行')
    // 两个动作互斥：SQL 分支里不能再出现终端运行
    const branch = OUTPUT.slice(OUTPUT.indexOf('{'), OUTPUT.indexOf('</div>\n        <pre>'))
    const sqlIdx = branch.indexOf('<ImportOutlined')
    const runIdx = branch.indexOf('<PlayCircleOutlined')
    assert.ok(sqlIdx >= 0 && runIdx > sqlIdx, '插入/终端运行不是互斥分支')
    assert.match(OUTPUT, /SQL_LANG_RE\.test\(className\) \|\| looksLikeSql\(code\)/,
      'SQL 判定既要认围栏标注也要能认裸 SQL')
  })

  test('目标在点击时解析（历史条目是 memo 的，渲染期解析会拿到过期可用性）', () => {
    assert.match(OUTPUT, /const target = getActiveSqlTarget\(\)/, '没有按活动 tab 取目标')
    assert.match(OUTPUT, /strategy: 'cursor'/,
      '对话里插入必须是光标插入：不能悄悄吃掉编辑器里的既有选区')
    assert.match(OUTPUT, /message\.warning\(e\('dbAiInsertNoTarget'\)\)/, '没有目标时要有说明')
  })

  test('对话侧插入写的也是 plan.text，不是原始 code（实机截图量到过两句粘一句）', () => {
    assert.match(OUTPUT, /target\.insertSql\(plan\.text, plan\)/, '对话侧插入写回了原始 code')
  })
})

describe('db-sql-ai 接线：AI 面板三个既有缺陷', () => {
  test('历史裁剪保新不保旧', () => {
    // 保新：裁的是队首，字面量可以是 -MAX_HISTORY，也可以是"长度差"那一段
    assert.match(CHAT, /slice\(-MAX_HISTORY\)/, '仍在保头去尾：会丢掉刚发的那条')
    // 只禁代码形态，注释里允许出现这个旧写法（它就是解释"为什么改"的说明）
    assert.ok(!/= window\.store\.aiChatHistory\.slice\(0, MAX_HISTORY\)/.test(CHAT),
      '还留着 slice(0, MAX_HISTORY) 的赋值')
  })

  test('输入法组字中的回车不发送', () => {
    assert.match(CHAT, /evt\.nativeEvent\.isComposing \|\| evt\.keyCode === 229/, '没有 isComposing 守卫')
  })

  test('附件去重看内容指纹，不看 name+size', () => {
    // 第二个参数是刚读出来的附件，第一个是已有列表（图片通道另有 isDuplicateImage）
    assert.match(CHAT, /isDuplicateAttachment\(\w+, attachment\)/, '去重没走指纹')
    const att = read('src/client/components/ai/ai-attachments.js')
    assert.match(att, /attachment\.fingerprint = attachmentFingerprint\(attachment\)/, '读取时没算指纹')
  })

  test('外部递交的 prompt 由面板消费一次；带文本直接发送，不动输入框草稿', () => {
    assert.match(CHAT, /props\.pendingAiPrompt/, '面板没接待填 prompt')
    assert.match(CHAT, /handleSubmit\(p\.text,\s*p\.source\)/, 'autoSubmit 时没把文本连同来源一起交给提交')
    assert.match(CHAT, /window\.store\.pendingAiPrompt = null/, '消费后没清空')
    assert.match(STORE, /Store\.prototype\.setPendingAiPrompt = function/, 'store 没有递交入口')
    assert.ok(!/setTimeout\(\(\) => \{\s*refsStatic\.get\('AIChat'\)/.test(STORE), 'explainWithAi 还在猜延时')
  })

  // 全新档案（localStorage 还没有 lastAiChatSessionId）下"点 AI 解释 → 面板打开 →
  // 什么都没发生"：面板同一次挂载里「建会话」与「消费这句」两个 effect 都会跑，但消费
  // 用的 currentChatSessionId 还是这一帧的 props（空串），条目落进 '' 会话后既不被
  // 按会话过滤的历史列表显示、也不会发出请求。id 必须由递交方在写 pendingAiPrompt 前落定。
  test('递交前先把会话 id 落定：空 id 先建会话，已有 id 不动', () => {
    const head = STORE.indexOf('Store.prototype.setPendingAiPrompt = function')
    assert.ok(head > 0, '找不到 setPendingAiPrompt 的实现')
    // 尾界定符 '\n  }' 共 4 个字符，+4 才把函数自己的右括号留在切片里
    const body = STORE.slice(
      STORE.indexOf('function (', head),
      STORE.indexOf('\n  }', head) + 4)
    const run = (currentChatSessionId, text) => {
      const calls = []
      const store = {
        currentChatSessionId,
        handleOpenAIPanel: () => calls.push('open-panel'),
        startNewChat: () => {
          calls.push('start-new-chat')
          store.currentChatSessionId = 'sid-new'
        },
        pendingAiPrompt: null
      }
      // 函数体只碰 window.store 和它上面的模块级计数器 pendingAiSeq（当形参喂进去）
      // eslint-disable-next-line no-new-func
      const fn = new Function('window', 'pendingAiSeq', 'return (' + body + ')')({ store }, 7)
      fn(text)
      return { calls, prompt: store.pendingAiPrompt, id: store.currentChatSessionId }
    }
    const fresh = run('', '解释这条 SQL')
    assert.deepEqual(fresh.calls, ['open-panel', 'start-new-chat'], '空会话 id 没在递交前补上')
    assert.equal(fresh.id, 'sid-new', '递交后当前会话仍是空的')
    assert.equal((fresh.prompt || {}).text, '解释这条 SQL', '这句没被递交出去')

    const existing = run('sid-old', '解释这条 SQL')
    assert.ok(!existing.calls.includes('start-new-chat'), '已有会话被覆盖成新会话，用户会丢上下文')

    const empty = run('', '')
    assert.deepEqual(empty.calls, [], '空文本也该什么都不做')
  })

  test('override 提交不带面板附件、也不清空草稿', () => {
    const submit = sliceBalancedBlock(CHAT, 'const handleSubmit')
    assert.match(submit, /const texts = isOverride \? \[\] : attachments\.filter/,
      'override 应忽略面板里的附件')
    assert.match(submit, /if \(!isOverride\) \{[\s\S]*setPrompt\(''\)[\s\S]*setAttachments\(\[\]\)/,
      'override 不该清掉用户正在写的草稿')
    assert.match(submit, /const text = isOverride \? overridePrompt : prompt/,
      '提交文本没走 override')
  })
})

describe('db-sql-ai 接线：词条补齐（locales 缺项会直接露出驼峰 key）', () => {
  const KEYS = [
    'dbAiGen', 'dbAiOptimize', 'dbAiFix', 'dbCopyError',
    'dbAiGenTitle', 'dbAiFixTitle', 'dbAiOptTitle',
    'dbAiActionGenerate', 'dbAiActionFix', 'dbAiActionOptimize', 'dbAiActionAgain',
    'dbAiInstructionPh', 'dbAiExtraPh', 'dbAiNeedInstruction', 'dbAiRequestFailed',
    'dbAiWaiting', 'dbAiPreview', 'dbAiNoSqlInReply', 'dbAiRiskPrefix',
    'dbAiInsert', 'dbAiInsertNoTarget', 'dbAiInserted', 'dbAiInsertedAll',
    'dbAiStrategyAuto', 'dbAiStrategyCursor', 'dbAiStrategyReplace', 'dbAiInsertHint',
    'aiAttachmentTooBig', 'aiAttachmentTextOnly'
  ]
  KEYS.forEach(k => {
    test(`${k} 英文与中文都在`, () => {
      const hits = LOCALES.split('\n').filter(l => l.trim().startsWith(k + ':')).length
      assert.equal(hits, 2, `${k} 应出现两次（en + zh_cn），实际 ${hits} 次`)
    })
  })
})
