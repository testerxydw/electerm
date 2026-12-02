// AI 回复语言注入收口：一处决定"用哪种语言回复"，不再各处贴中文模板串
const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const load = () => import('../../client/common/ai-role.js')

const ROOT = path.join(__dirname, '../../..')
const SRC = path.join(ROOT, 'src')

const walk = (dir, out = []) => {
  for (const name of fs.readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) {
      continue
    }
    const p = path.join(dir, name)
    const st = fs.statSync(p)
    if (st.isDirectory()) {
      walk(p, out)
    } else if (/\.(js|jsx|mjs)$/.test(name)) {
      out.push(p)
    }
  }
  return out
}

// 注释里允许提到旧写法（ai-role.js 的来历说明就是拿它当反面例子），只看代码
const code = src => src
  .split('\n')
  .filter(line => !/^\s*(\/\/|\/?\*)/.test(line))
  .join('\n')

// P2 专项 L3 fork（agent.js）：宿主已回归上游基线 `6f0ec43c`，本地实现在同名
// `agent-local.js`。上游那份**自己就写着**这两处旧写法 ——
//   `const lang = config.languageAI || window.store.getLangName()`
//   `Reply in ${lang} language.`
// 而本地收口契约要求的是"**本地**代码不再各处贴语言模板串"。宿主是逐字节上游
// 基线、一个字都不许动，所以它不在本 sweep 范围内。口径与 P2 批次1 的
// `t1-sweep-guard.spec.js:49` `FORKED_UPSTREAM_PAGES` 完全一致。
//
// 排除不是"放过"：下面第一条 sweep 会先断言宿主仍**逐字节等于**那份基线。
// 一旦有人编辑了宿主，"它是上游基线"这个排除理由就消失了，那条断言先红，
// 逼着重新分类，而不是让排除悄悄永久生效（同 client-package.spec.js:36 的口径）。
//
// 数据源是 `src/build/decouple/upstream-baselines.json`（整文件 fork 宿主的唯一清单）。
// 这里**不再存第二份 sha**：以前是 `UPSTREAM_AGENT_SHA256` 写死在这，再给
// `layout.jsx` 配一套就变成 N 个文件 N 套常量，加第三个要改三处、抄漏一处就是
// 一条永远绿着的假护栏。清单的形态校验与"工作区/上游双向 sha"由
// `upstream-baselines.spec.js` 负责；本 spec 只用它回答两个问题：
// 哪些文件不该被本 sweep 管、以及放过之前宿主是否仍逐字节等于上游基线。
//
// 范围从"只有 agent.js"扩到"清单里全部宿主"，因为判据本来就该是
// "它是不是整文件 fork 的宿主"，而不是"当年谁撞上了这条 sweep"。
// 扩范围不会放过任何本地代码：宿主被另一条 spec 钉死为上游原文，改不动。
const BASELINES = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'src/build/decouple/upstream-baselines.json'), 'utf8')
)
const FORKED_UPSTREAM = BASELINES.files.map(e => ({
  path: e.path,
  abs: path.resolve(ROOT, e.path),
  sha256: e.sha256
}))

const isForkedUpstream = p => FORKED_UPSTREAM.some(e => e.abs === p)

const sha256Of = p =>
  crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')

describe('AI 回复语言（ai-role）', () => {
  test('语言解析：配置优先，空值退到界面语言', async () => {
    const { resolveAiLanguage } = await load()
    assert.equal(resolveAiLanguage('Deutsch', 'English'), 'Deutsch')
    assert.equal(resolveAiLanguage('', 'English'), 'English')
    assert.equal(resolveAiLanguage(undefined, 'English'), 'English')
    assert.equal(resolveAiLanguage('  Deutsch  ', 'English'), 'Deutsch')
    assert.equal(resolveAiLanguage('', ''), '')
  })

  test('指令写法只有一种，且是英文（与界面/其余提示词一致）', async () => {
    const { replyLanguageInstruction } = await load()
    assert.equal(replyLanguageInstruction('Deutsch', 'English'), 'Reply in Deutsch language')
    assert.equal(replyLanguageInstruction('', ''), '')
  })

  test('角色串：语言另起一行，不与用户的 roleAI 挤在一起', async () => {
    const { buildAiRole } = await load()
    assert.equal(
      buildAiRole({ roleAI: 'Be terse.', languageAI: 'Deutsch' }, 'English'),
      'Be terse.\nReply in Deutsch language'
    )
    // 旧写法在 roleAI 为空时产出 ';用[en]回复'（以分号开头）
    assert.equal(buildAiRole({ languageAI: 'Deutsch' }, 'English'), 'Reply in Deutsch language')
    assert.equal(buildAiRole({ roleAI: 'Be terse.' }, ''), 'Be terse.')
    assert.equal(buildAiRole({}, ''), '')
    assert.equal(buildAiRole(), '')
    // 缺失的 roleAI 不该被拼成 'undefined'
    assert.ok(!buildAiRole({ languageAI: 'Deutsch' }, 'English').includes('undefined'))
  })

  test('条目里的 languageAI 盖过界面语言，roleAI 空白被裁掉', async () => {
    const { buildAiRole } = await load()
    assert.equal(
      buildAiRole({ roleAI: '  ', languageAI: '' }, 'English'),
      'Reply in English language'
    )
    assert.equal(
      buildAiRole({ roleAI: 'X', languageAI: 'Japanese' }, 'English'),
      'X\nReply in Japanese language'
    )
  })

  test('源码契约：不再有硬编码的中文回复语言模板串', () => {
    // 放过清单的前提先成立，否则后面三条 sweep 的"放过"就没有依据（见文件头）
    for (const e of FORKED_UPSTREAM) {
      assert.equal(
        sha256Of(e.abs),
        e.sha256,
        `${e.path} 已不再是上游基线 6f0ec43c —— "它是上游基线"的排除理由消失，` +
        '要按本地代码重新分类，而不是继续放过。清单在 ' +
        'src/build/decouple/upstream-baselines.json'
      )
    }
    const offenders = walk(SRC).filter(p => !isForkedUpstream(p)).filter(p => {
      const src = code(fs.readFileSync(p, 'utf8'))
      return /`;?\s*用\[\$\{/.test(src) || /'；?用\[' *\+/.test(src) || /;\s*用\[.{0,12}\]回复`/.test(src)
    })
    assert.deepEqual(
      offenders.map(p => path.relative(ROOT, p)),
      [],
      '回复语言必须走 common/ai-role.js'
    )
  })

  test('源码契约：AI 提示词的语言解析都走同一个函数', () => {
    const offenders = walk(SRC).filter(p => !isForkedUpstream(p)).filter(p => {
      const src = code(fs.readFileSync(p, 'utf8'))
      return /languageAI \|\| [\w.()]*getLangName\(\)/.test(src)
    })
    assert.deepEqual(
      offenders.map(p => path.relative(ROOT, p)),
      [],
      '必须用 resolveAiLanguage(languageAI, getLangName())'
    )
  })

  test('源码契约：这句话的写法只有 ai-role.js 一处', () => {
    // 只看产品代码：单测里断言这句话本身就该出现
    const offenders = walk(path.join(SRC, 'client')).filter(p => !isForkedUpstream(p)).filter(p => {
      return /Reply in \$?\{?[\w.]*\}? language/.test(code(fs.readFileSync(p, 'utf8')))
    }).map(p => path.relative(ROOT, p)).filter(p => !p.endsWith(path.join('common', 'ai-role.js')))
    assert.deepEqual(offenders, [], '要追加语言指令就调 replyLanguageInstruction()')
  })

  test('源码契约：面板的发送闭包跟着配置快照重建', () => {
    // 条目上的 roleAI/languageAI 取自发送那次渲染的配置快照，闭包不重建就带旧语言
    const src = fs.readFileSync(
      path.join(SRC, 'client/components/ai/ai-chat.jsx'), 'utf8'
    )
    const deps = /const handleSubmit = useCallback\([\s\S]*?\}, \[([\s\S]*?)\]\)/.exec(src)
    assert.ok(deps, '没找到 handleSubmit 的 useCallback')
    assert.match(deps[1], /props\.activeAIConfig/, '发送闭包的依赖里必须带上配置快照')
  })
})
