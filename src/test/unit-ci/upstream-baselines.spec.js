/**
 * 整文件 fork 宿主的统一基线护栏：**一份清单 + 一条 spec + N 个文件**。
 *
 * 为什么不是「每个文件一对常量」：`agent.js` 那次把 `FORKED_UPSTREAM_FILES` 和
 * `UPSTREAM_AGENT_SHA256` 分散在 `ai-role.spec.js` 里，再加 `layout.jsx` 就得
 * 再抄一套，加第三个要改三处，抄漏一处就是一条永远绿着的假护栏。这里改成
 * `src/build/decouple/upstream-baselines.json` 单一清单，spec 只负责遍历。
 *
 * 什么文件该进清单（判据不是"是不是本地改过"，是"本地实现是不是整文件搬走了"）：
 *   - 本地实现被**整个文件**复制成同目录的 `-local.*`，宿主 `git checkout 6f0ec43c`
 *     回归上游原文 —— 这种宿主必须逐字节等于上游基线，**进清单**；
 *   - 本地代码从宿主里**外提**成一个新文件，宿主本身仍留大量本地定制（`store/
 *     common.js` / `init-state.js` / `tab.js` / `mcp-handler.js` / `tabs/tab.jsx`
 *     这类）—— 宿主本来就**不该**等于基线，**不进清单**，进下面第二组的豁免表。
 * 两种形态都合法，混在一起才是问题：把外提类也钉成"等于基线"会直接钉死一整个
 * 现有实现，把 fork 类漏掉则等于宿主没人看管。
 *
 * 两道断言缺一不可：
 *   1. `sha256(工作区文件) === 清单里的 sha256`
 *      —— 抓"有人改了宿主"。但**单靠它抓不住"改完顺手把清单的 sha256 也改了"**。
 *   2. `sha256(git show upstreamBase:path) === 清单里的 sha256`
 *      —— 抓的就是上面那种。清单登记的值如果是"照着窜改后的文件重算的"，第 2 条
 *      立刻红；只有它等于**上游原文**时才通过。
 * 只有第 1 条的护栏，在被绕过时仍然全绿 —— 那正是本项目刚吃过一次亏的形态
 * （一个永远不执行的断言比没有断言更危险）。
 *
 * 关于 git：第 2 组需要 `git` 与 `upstreamBase` 这个提交。取不到时**不静默跳过**
 * ——skip 会让这道护栏重新变成"看起来有锁"。取不到就红，并在报错里写清是
 * "没有 git / 不是仓库"还是"这个提交在本仓库取不到（浅克隆？）"，因为这两种
 * 情况的修法完全不同（一个装 git，一个 `git fetch` 加深克隆）。
 *
 * **代价是明确的、有意的**：浅克隆（或没有 git）环境下，第 4 组每一条 + 第 2 组
 * "豁免表宿主必须仍不等于基线"那一条都会红（共 `FILES.length + 1` 条）。这里不写
 * 死数字，因为清单会长，写死的数字自己就会漂 —— 而这正是本文件在治的病。修法是
 * 加深克隆 / 装 git，**不是**把断言改成 skip：第一次撞上的人请先看那条红的报错，
 * 它已经把三种情况的排查路径写在里面了。
 *
 * 清单**只许增不许删**：两层把关。
 *   - 机械层：`MIN_ENTRIES` 是**棘轮**（只许往上抬，加条目时一起抬），清单变短直接红；
 *   - 判断层：新增的 `-local.*` 如果既不进清单、也不进豁免表，第二组第一条就红，
 *     逼着当场做"它是 fork 还是外提"的分类。
 * 光靠 review 拦不住"悄悄删一条"，而删掉的后果是那个宿主从此无人看管、且没人会
 * 注意到 —— 所以机械层这一条不能省。每条的 `forkedBy` 记的是引入 fork 的那个
 * commit，删它的人得先解释为什么那个 commit 做的事被撤销了。
 */

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const ROOT = path.join(__dirname, '../../..')
const MANIFEST_REL = 'src/build/decouple/upstream-baselines.json'
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'))
const FILES = MANIFEST.files

// 棘轮：只许往上抬。加条目时一起抬；**删条目时不许下调**。
// 它故意是一个"加条目就过期"的数字 —— 因为它的语义是**下限**而不是真值：
// 真值由 `FILES.length` 自己持有，这里守的是"不许比上次少"。
// 唯一的例外是某次 fork 被正式撤销：那时删条目 + 下调本值，在 commit body 里
// 写清为什么那个 fork 做的事被撤销了 —— 而不是让条目悄悄消失。
const MIN_ENTRIES = 12

// 「外提」形态的 -local 文件：宿主仍含本地定制，不能钉成"等于基线"。
// 每条都要写清宿主是谁、为什么它不是整文件 fork。
const PARTIAL_EXTRACTION = [
  {
    localFile: 'src/client/components/tabs/tab-menu-local.jsx',
    host: 'src/client/components/tabs/tab.jsx',
    why: 'A 类外提：菜单 handler 安装器 + 菜单项构造从 tab.jsx 搬出来，tab.jsx 自己仍含大量本地定制'
  },
  {
    localFile: 'src/client/store/common-local.js',
    host: 'src/client/store/common.js',
    why: '本地自有代码从 common.js 外提，宿主仍是本地实现'
  },
  {
    localFile: 'src/client/store/init-state-local.js',
    host: 'src/client/store/init-state.js',
    why: '本地新增键从 init-state.js 外提，宿主仍是本地实现'
  },
  {
    localFile: 'src/client/store/mcp-handler-db-local.js',
    host: 'src/client/store/mcp-handler.js',
    why: 'db 相关 handler 从 mcp-handler.js 外提，宿主仍是本地实现'
  },
  {
    localFile: 'src/client/store/tab-local.js',
    host: 'src/client/store/tab.js',
    why: '本地自有方法从 tab.js 外提，宿主仍是本地实现'
  },
  {
    localFile: 'src/client/components/session/session-bar-local.jsx',
    host: 'src/client/components/session/session-control.jsx',
    why: 'A 类外提：5 个顶栏 renderer（连接信息 / 录制三态 / 换行 / 查找全屏 / 信息段）从 ' +
      'session-control.jsx 搬出来，宿主仍含大量本地定制（broadcast 计数、TermSearch 内联、' +
      '归档菜单、序列号/隧道控制），所以宿主本来就**不该**等于上游基线'
  },
  {
    localFile: 'src/client/components/setting-panel/archive-config-local.jsx',
    host: 'src/client/components/setting-panel/setting-terminal.jsx',
    why: 'A 类外提：设置页「完整输出归档占用 + 按保留天数清理」行（fb747667e 引入，' +
      '曾在上游 435a8b044 设置页重写时被冲掉，2026-12-22 恢复）。宿主仍含本地接线' +
      '（keywords-form-local import + 归档行接线），不该等于上游基线；' +
      '契约见 archive-config-ui.spec.js'
  }
]

const abs = rel => path.join(ROOT, rel)
const read = rel => fs.readFileSync(abs(rel))
const sha256Of = rel => crypto.createHash('sha256').update(read(rel)).digest('hex')

/**
 * 取 `upstreamBase:rel` 的原文 sha256。
 * 取不到时**抛错而不是返回 null** —— 见文件头"关于 git"那一段。
 * @param {string} rel 仓库根相对路径
 * @returns {string} 64 位小写十六进制
 */
function upstreamSha256 (rel) {
  const rev = `${MANIFEST.upstreamBase}:${rel}`
  let buf
  try {
    buf = execFileSync('git', ['-C', ROOT, 'cat-file', '-p', rev], {
      maxBuffer: 64 * 1024 * 1024
    })
  } catch (err) {
    const stderr = ((err && err.stderr) || '').toString()
    const msg = stderr || (err && err.message) || String(err)
    let hint
    if (/not a git repository|command not found|ENOENT|is not recognized/i.test(msg)) {
      hint = '这台机器上没有可用的 git 仓库。这道护栏需要 git —— 装 git 或换到完整 clone 里跑'
    } else if (/Not a valid object name|bad object|unknown revision/i.test(msg)) {
      hint = `${MANIFEST.upstreamBase.slice(0, 8)} 这个提交在本仓库取不到（浅克隆？）。` +
        '先 `git fetch --unshallow` 或 `git fetch origin ' + MANIFEST.upstreamBase + '`，' +
        '不要改成 skip —— skip 会让这道护栏变成"看起来有锁"'
    } else if (/does not exist in|exists on disk, but not in/i.test(msg)) {
      hint = `${rel} 在上游基线 ${MANIFEST.upstreamBase.slice(0, 8)} 里不存在。` +
        '清单里写了一个上游没有的路径 —— 这不是"取不到"，是清单登记错了'
    } else {
      hint = 'git 调用失败，原始输出见上'
    }
    assert.fail(`取不到上游基线原文 ${rev}\n  ${hint}\n  原始输出：${msg.trim()}`)
  }
  return crypto.createHash('sha256').update(buf).digest('hex')
}

describe('整文件 fork 宿主：清单形态（只许增不许悄删的前置）', () => {
  test(`${MANIFEST_REL} 存在且可解析，upstreamBase 是完整 40 位 sha`, () => {
    assert.ok(MANIFEST && typeof MANIFEST === 'object', '清单不是对象')
    assert.equal(MANIFEST.schemaVersion, 1, 'schemaVersion 变了要同步改本 spec 的读取方式')
    assert.match(
      MANIFEST.upstreamBase,
      /^[0-9a-f]{40}$/,
      'upstreamBase 必须是 40 位小写十六进制完整 sha（缩写会在浅克隆里解析歧义）'
    )
    assert.ok(Array.isArray(FILES) && FILES.length > 0, 'files 必须是非空数组')
  })

  test(`清单只许增：条目数不得少于 ${MIN_ENTRIES}（棘轮）`, () => {
    assert.ok(
      FILES.length >= MIN_ENTRIES,
      `清单只剩 ${FILES.length} 条，少于棘轮下限 ${MIN_ENTRIES}。\n` +
      '删掉一条 = 那个宿主的本地实现从此没人看管，而且**没有任何断言会因此变红** ——' +
      '这正是"清单不许变短"要拦的事。\n' +
      '两种合法做法：① 加条目时把 MIN_ENTRIES 一起往上抬；' +
      '② 确实撤销了某个 fork → 删条目 + 下调 MIN_ENTRIES + 在 commit body 里写清' +
      '为什么那个 fork 做的事被撤销了。'
    )
  })

  test('每条必须有 path / localFile / sha256 / forkedBy，且都没有多余空字段', () => {
    for (const [i, e] of FILES.entries()) {
      for (const key of ['path', 'localFile', 'sha256', 'forkedBy']) {
        assert.equal(
          typeof e[key],
          'string',
          `files[${i}] 缺字段 ${key}（每条都要能回答"哪个文件、本地实现在哪、等于哪份上游、谁 fork 的"）`
        )
        assert.ok(e[key].length > 0, `files[${i}].${key} 是空串`)
      }
    }
  })

  test('sha256 必须 64 位小写十六进制（不许多一位少一位、不许缩写）', () => {
    for (const e of FILES) {
      assert.match(
        e.sha256,
        /^[0-9a-f]{64}$/,
        `${e.path} 的 sha256 不是 64 位小写十六进制：${JSON.stringify(e.sha256)}。` +
        '缩写或大写都逃不过手工比对时的"看起来像"，所以这里精确卡住'
      )
    }
  })

  test('path 不重复，且清单里只许出现宿主（不许把 -local 也登记进来）', () => {
    const paths = FILES.map(e => e.path)
    assert.equal(new Set(paths).size, paths.length, `清单里 path 有重复：${paths.join(', ')}`)
    for (const e of FILES) {
      assert.ok(!/-local\.[a-z]+$/.test(e.path), `${e.path} 是本地实现，不该进本清单`)
      assert.ok(!path.isAbsolute(e.path), `${e.path} 必须是仓库根相对路径`)
      assert.equal(
        e.path,
        path.posix.normalize(e.path),
        `${e.path} 不是规范化的 posix 路径（不要 ./ 前缀、不要反斜杠）`
      )
    }
  })

  test('forkedBy 必须是 commit hash，或"就是本 commit"的字面量标记', () => {
    for (const e of FILES) {
      assert.match(
        e.forkedBy,
        /^([0-9a-f]{7,40}|<本 commit>)$/,
        `${e.path} 的 forkedBy 既不是 commit hash 也不是 \`<本 commit>\`：` +
        JSON.stringify(e.forkedBy) +
        '（提交无法引用自己的 hash，所以"fork 与登记同在一个 commit"时写 <本 commit>，' +
        '取真 hash 用 git log --diff-filter=A -1 -- ' + e.localFile + '）'
      )
    }
  })

  test('localFile 必须与 path 同目录、带 -local 后缀，且文件真的在盘上', () => {
    for (const e of FILES) {
      assert.match(
        e.localFile,
        /-local\.[a-z]+$/,
        `${e.path} 登记的 localFile 不是 -local 文件：${e.localFile}`
      )
      assert.equal(
        path.posix.dirname(e.localFile),
        path.posix.dirname(e.path),
        `${e.path} 的 localFile 不在同目录：${e.localFile}`
      )
      assert.ok(fs.existsSync(abs(e.localFile)), `${e.localFile} 不存在 —— 本地实现丢了？`)
      assert.ok(read(e.localFile).length > 0, `${e.localFile} 是空文件`)
    }
  })
})

describe('整文件 fork 宿主：清单是唯一真相源（新增 fork 不许漏登记）', () => {
  test('每个 src/client 下的 -local.* 文件，要么是清单里的 localFile，要么在豁免表里', () => {
    const listed = new Set(FILES.map(e => e.localFile))
    const exempt = new Set(PARTIAL_EXTRACTION.map(e => e.localFile))
    const found = []
    const walk = dir => {
      for (const name of fs.readdirSync(dir)) {
        const p = path.join(dir, name)
        const st = fs.statSync(p)
        if (st.isDirectory()) {
          walk(p)
          continue
        }
        if (/-local\.[a-z]+$/.test(name)) {
          found.push(path.relative(ROOT, p).replaceAll('\\', '/'))
        }
      }
    }
    walk(path.join(ROOT, 'src/client'))

    const orphan = found.filter(f => !listed.has(f) && !exempt.has(f)).sort()
    assert.deepEqual(
      orphan,
      [],
      '这些 -local 文件既不在 upstream-baselines.json、也不在豁免表里：\n' +
      orphan.map(f => `  ${f}`).join('\n') +
      '\n\n要么它是整文件 fork 的本地实现（把宿主加进清单，sha 用 git show ' +
      MANIFEST.upstreamBase.slice(0, 8) + ':<path> 算），要么它是外提' +
      '（加进本 spec 的 PARTIAL_EXTRACTION 并写清宿主与理由）。' +
      '两种都不做 = 这个 fork 的宿主从此没人看管。'
    )
  })

  test('豁免表的宿主必须确实仍不等于上游基线（否则它该改投清单）', () => {
    for (const e of PARTIAL_EXTRACTION) {
      assert.ok(fs.existsSync(abs(e.localFile)), `${e.localFile} 不存在，豁免表该删这一条`)
      assert.ok(e.why && e.why.length > 8, `${e.localFile} 的豁免理由太短，等于没写`)
      assert.notEqual(
        sha256Of(e.host),
        upstreamSha256(e.host),
        `${e.host} 已经逐字节等于上游基线了 —— 说明它其实也是整文件 fork，` +
        '该从豁免表移到 upstream-baselines.json，而不是继续按"外提"放过'
      )
    }
  })
})

describe('整文件 fork 宿主：工作区内容必须逐字节等于清单登记的 sha256', () => {
  for (const e of FILES) {
    test(`${e.path}（fork 自 ${e.forkedBy}）`, () => {
      const actual = sha256Of(e.path)
      assert.equal(
        actual,
        e.sha256,
        `${e.path} 已经不是上游基线 ${MANIFEST.upstreamBase.slice(0, 8)} 的原文了。\n` +
        `  期望（清单）：${e.sha256}\n  实际（工作区）：${actual}\n` +
        '这个文件是整文件 fork 的**宿主**：本地实现在 ' + e.localFile + '，' +
        '宿主只应该是上游原文。\n' +
        '如果你要在这里改东西 → 改 ' + e.localFile + '；\n' +
        '如果你确实要让宿主重新变成"本地实现" → 从本清单移除它并重新分类，' +
        '**不要**把清单里的 sha256 改成新值继续留着（那样第 2 组断言会红，' +
        '而且"它是上游基线"这个排除理由会变成一句空话）。'
      )
    })
  }
})

describe('整文件 fork 宿主：清单登记的 sha256 必须等于上游基线原文（防"改完顺手改清单"）', () => {
  for (const e of FILES) {
    test(`${e.path}`, () => {
      const upstream = upstreamSha256(e.path)
      assert.equal(
        e.sha256,
        upstream,
        `${e.path} 清单里的 sha256 与上游基线 ${MANIFEST.upstreamBase.slice(0, 8)} 的原文不一致。\n` +
        `  清单：${e.sha256}\n  上游：${upstream}\n` +
        '注意这条是**故意**与上一组重复的一半：上一组比工作区，这一组比上游。' +
        '只有同时通过，才说明"清单登记的是上游原文，而不是有人照着窜改后的文件重算的"。'
      )
      // 顺带把"清单抄错但工作区也对不上"这种双向错误挡在同一个报错里
      assert.equal(
        sha256Of(e.path),
        upstream,
        `${e.path} 工作区内容既不等清单、也不等上游 —— 有人改了宿主。` +
        '改 ' + e.localFile + '，别改宿主。'
      )
    })
  }
})
