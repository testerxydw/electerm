const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const checkClientPackage = require('../../build/bin/check-client-package')

const CLIENT = path.resolve(__dirname, '../../client')

test('electerm-react client modules build within the published source tree', async () => {
  await checkClientPackage(CLIENT)
})

test('electerm-react rejects imports from sibling server sources even when present', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'electerm-react-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const client = path.join(root, 'client')
  fs.mkdirSync(client)
  fs.mkdirSync(path.join(root, 'app'))
  fs.writeFileSync(path.join(root, 'app', 'helper.js'), 'export default 1')
  fs.writeFileSync(path.join(client, 'entry.js'), "export { default } from '../app/helper.js'")
  await assert.rejects(checkClientPackage(client), /imports outside the published client directory/)
})

// 上面那条"每个模块都当入口构建"的判据有两个必须放行的例外：3 个逐字节等于
// 上游基线的 *-session.jsx（原因见 check-client-package.js 里 UPSTREAM_BASELINE_PAGES
// 的注释：它们 import 的是上游旧命名 remote-session-shell，本地 S0 已改名为
// session-shell.jsx，且消费者只引用 -local 版本）。
//
// 这组断言的职责是**不让那个例外变成黑洞** —— 排除清单一旦可以随便加人，
// "全量构建校验"就退化成"构建我们想校验的那部分"：
//   ① 清单内容被逐字锁定（加一个就红，diff 可见）；
//   ② 每个被排除的文件都必须有一个**存在的、受检的** -local 替代者
//      （排除的前提是"该能力另有实现、且仍在校验范围内"）；
//   ③ 被排除的文件必须确实还是上游原文（import 仍是旧名）—— 只要有人本地改过它，
//      "逐字节上游基线"这个理由就不成立了，必须重新分类而不是继续排除；
//   ④ 反向验证：把这 3 个页面挪走，同一棵树必须能整体构建 —— 证明清单之外
//      没有第二个需要放行的坑。
describe('client-package 的排除清单不许变长（上游基线页放行口径）', () => {
  const PAGES = checkClientPackage.UPSTREAM_BASELINE_PAGES

  test('排除清单逐字锁定为 3 个上游基线页', () => {
    assert.deepEqual([...PAGES].sort(), [
      'components/rdp/rdp-session.jsx',
      'components/spice/spice-session.jsx',
      'components/vnc/vnc-session.jsx'
    ], '排除清单变了：新增/删除都要先确认它确实没有本地消费者、且有受检的 -local 替代者')
  })

  test('每个被排除的页都有存在的、未被排除的 -local 替代者', () => {
    for (const page of PAGES) {
      assert.ok(fs.existsSync(path.join(CLIENT, page)), `被排除的文件不存在：${page}（删掉了就该从清单里去掉）`)
      const local = page.replace(/\.jsx$/, '-local.jsx')
      assert.ok(!PAGES.includes(local), `替代者 ${local} 不许出现在排除清单里`)
      assert.ok(fs.existsSync(path.join(CLIENT, local)), `缺替代者 ${local}：排除一个页面等于放弃校验它的能力`)
      // 替代者必须接到本地改名后的 shell（session-shell），这正是它能通过构建、
      // 而上游原文不能的原因
      assert.match(
        fs.readFileSync(path.join(CLIENT, local), 'utf8'),
        /from '\.\.\/common\/session-shell'/,
        `${local} 没接本地 session-shell`
      )
    }
  })

  test('被排除的页仍是上游原文（import 旧命名），本地改动会让排除理由失效', () => {
    for (const page of PAGES) {
      const src = fs.readFileSync(path.join(CLIENT, page), 'utf8')
      assert.match(
        src,
        /from '\.\.\/common\/remote-session-shell'/,
        `${page} 已不再 import 上游旧命名 remote-session-shell：它不再是逐字节上游基线，` +
        '应重新分类（本地实现在 -local.jsx，本页应能正常受检；或删掉排除项）'
      )
    }
  })

  test('这 3 个页面恰是全部 import 旧命名 remote-session-shell 的文件（清单不多不少）', () => {
    // "不多"：清单里每个文件都真的会是构建失败源（上一条已分别锁）。
    // "不少"：树里没有第 4 个这样的文件，所以不需要第 4 个排除项。
    // 比"复制整棵树再构建一遍"便宜且确定性更好，判据等价（构建失败源 = 解析不到的
    // 相对 import）。
    const OLD = /from '\.\.\/common\/remote-session-shell'/
    const offenders = fs.readdirSync(CLIENT, { recursive: true })
      .map(f => String(f).replaceAll('\\', '/'))
      .filter(f => /\.(?:[cm]?js|jsx)$/.test(f))
      .filter(f => OLD.test(fs.readFileSync(path.join(CLIENT, f), 'utf8')))
    assert.deepEqual(offenders.sort(), [...PAGES].sort(),
      '还有别的文件 import 旧命名 remote-session-shell：它会一起构建失败，排除清单不是"不多不少"')
  })
})
