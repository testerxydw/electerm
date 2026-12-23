/**
 * session.jsx DB 挂载分支外提契约（P1-8）：session.jsx 与 db-session-mount.jsx
 * 的解耦锁。
 *
 * 判据（docs/ fork-upstream-decouple roadmap · P1-8 范围收窄版）：
 * - A 类只有 DB 挂载分支（terminalDatabaseType 整个 22 行：lazy DbSession +
 *   LazyBoundary + .db-session-box + 布局注释）整体外提到 db-session-mount.jsx
 *   函数组件 DbSessionMount({ tab, width })；session.jsx 其余 diff 主体是
 *   T3 flex 重构的 B 类值篡改（width/height 退役、calcSftpWidthHeight→
 *   calcSftpWidth、computePosition 删除、broadcastInput store 化、telnet S1、
 *   sftp-pane-wrap classnames 等），逐字保留在宿主，不许被顺手搬走。
 * - 哨兵分工：`session-db-lazy` 条目消除——guard 挂载模型判定「宿主 ∈ 上游
 *   ∧ 被挂模块 ∉ 上游」才是挂载点，外提后 lazy import 变成本地→本地，条目
 *   消除、哨兵移除（unregistered 闭合判据不允许留无主哨兵）；`session-db-type`
 *   哨兵（terminalDatabaseType import）留在宿主原位——renderTerminals 分流
 *   条件与 isNotTerminalType 还需要它。宿主对本地接线模块 DbSessionMount 的
 *   import 由 sync-mounts 自动派生的哨兵块包裹。
 * - 快照 session-db-mount-snapshot.json 存外提前（a95b56523）分支源码
 *   （逐行 trim 保序）。归一化约定：
 *   ① 分支代码行扣除 `if (type === terminalDatabaseType) {` 与
 *      `const width = this.getWidth()` 两行（前者即宿主接线形态、后者改由
 *      props.width 传入，语义不变），其余代码行逐行逐序在新文件里连续出现；
 *   ② 哨兵块 specifier 归一化后逐行逐序在新文件里出现。
 */

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8')

const HOST = read('src/client/components/session/session.jsx')
const DROP = read('src/client/components/tabs/on-tab-drop.js')
const MOUNT = read('src/client/components/database/db-session-mount.jsx')
const SNAPSHOT = JSON.parse(read('src/build/decouple/session-db-mount-snapshot.json'))

// 快照行扣除集（见归一化约定 ①）：if 条件行留在宿主（接线形态原样），
// 断言其在位；`const width = this.getWidth()` 已内联成接线行的
// `width={this.getWidth()}` prop，只从 needle 扣除、不做宿主在位断言
const HOST_KEPT_LINES = [
  'if (type === terminalDatabaseType) {'
]
const NEEDLE_EXCLUDED_LINES = HOST_KEPT_LINES.concat([
  'const width = this.getWidth()'
])

/**
 * 断言 needle 序列逐项逐序作为连续子序列出现在 haystack 序列里。
 * @param {string[]} needle 快照归一化代码行
 * @param {string[]} haystack 模块归一化代码行
 * @param {string} name 失败消息用块名
 * @returns {void}
 */
function assertContiguousSubsequence (needle, haystack, name) {
  for (let i = 0; i <= haystack.length - needle.length; i++) {
    let ok = true
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        ok = false
        break
      }
    }
    if (ok) return
  }
  assert.fail(`快照块 ${name} 未在 db-session-mount.jsx 里逐行逐序出现（内容或顺序被改）`)
}

describe('P1-8 契约①：快照锁——DB 挂载分支与哨兵块外提等价', () => {
  test('快照基线完整', () => {
    assert.equal(SNAPSHOT.schemaVersion, 1)
    for (const key of ['dbMountBranch', 'dbLazySentinel']) {
      assert.ok(Array.isArray(SNAPSHOT.blocks[key]) && SNAPSHOT.blocks[key].length > 0, `快照缺块 ${key}`)
    }
    assert.equal(SNAPSHOT.blocks.dbMountBranch.length, 22, 'DB 分支应锁 22 行')
  })

  test('DB 分支代码行（扣除宿主保留的 if/width 两行）逐行逐序在 DbSessionMount 里', () => {
    const block = SNAPSHOT.blocks.dbMountBranch
    const excluded = new Set(NEEDLE_EXCLUDED_LINES)
    const needle = block.filter(l => !l.startsWith('//') && !excluded.has(l))
    const hay = MOUNT.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('//') && !l.startsWith('*') && !l.startsWith('/*'))
    assertContiguousSubsequence(needle, hay, 'dbMountBranch')
    // 被扣除的两行必须确实还在宿主（if 接线形态 + getWidth 传参）
    for (const line of HOST_KEPT_LINES) {
      assert.ok(
        HOST.split('\n').some(l => l.trim() === line),
        `宿主缺外提时保留的行：${line}`
      )
    }
  })

  test('DB 分支注释逐字迁入 DbSessionMount（布局语义注释不许丢）', () => {
    for (const line of SNAPSHOT.blocks.dbMountBranch) {
      if (!line.startsWith('//')) continue
      assert.ok(
        MOUNT.includes(line),
        `分支注释丢失：${line.slice(0, 30)}…`
      )
    }
  })

  test('session-db-lazy 条目消除：lazy 行迁入新文件、哨兵不回潮', () => {
    // guard 挂载模型的实际判定：宿主 ∈ 上游 ∧ 被挂模块 ∉ 上游 才是挂载点。
    // 外提后 lazy import 变成本地→本地，不再构成挂载 → 条目消除、哨兵移除
    // （unregistered 闭合判据也不允许留无主哨兵）。specifier 归一化后锁行。
    const normalized = SNAPSHOT.blocks.dbLazySentinel
      .filter(l => !l.startsWith('//'))
      .map(l => l.trim().replace("'../database/db-session'", "'./db-session'"))
    const mountLines = MOUNT.split('\n').map(l => l.trim())
    assertContiguousSubsequence(normalized, mountLines, 'dbLazySentinel')
    assert.doesNotMatch(HOST, /session-db-lazy/, '宿主还留 session-db-lazy 哨兵')
    assert.doesNotMatch(MOUNT, /local:mount/, '新文件不许留无主哨兵（本地→本地不是挂载点）')
    assert.doesNotMatch(
      HOST,
      /lazy\(\(\) => import\('\.\.\/database\/db-session'\)\)/,
      '宿主还直接 lazy DbSession'
    )
    assert.match(MOUNT, /const DbSession = lazy\(\(\) => import\('\.\/db-session'\)\)/, '新文件 lazy 行不在')
  })

  test('session-db-type 哨兵与 terminalDatabaseType import 留宿主原位', () => {
    assert.match(HOST, /\/\/ >>> local:mount session-db-type/, '宿主缺 session-db-type 哨兵头')
    assert.match(HOST, /import \{ terminalDatabaseType \} from '\.\.\/\.\.\/common\/db-constants'/, '宿主缺 terminalDatabaseType import')
    assert.match(HOST, /\/\/ <<< local:mount session-db-type/, '宿主缺 session-db-type 哨兵尾')
  })

  test('接线 import 落在 sync-mounts 派生的哨兵块内（guard unsentineled 判据要求）', () => {
    // session.jsx 是上游文件，指向本地模块的 import 必须有哨兵包裹；
    // 该哨兵 id 由 sync-mounts 的 mountIdOf(file, module) 自动派生
    const open = HOST.indexOf('// >>> local:mount session-database-db-session-mount')
    const imp = HOST.indexOf("import DbSessionMount from '../database/db-session-mount.jsx'")
    const close = HOST.indexOf('// <<< local:mount session-database-db-session-mount')
    assert.ok(open >= 0 && open < imp && imp < close, 'DbSessionMount import 未被 session-database-db-session-mount 哨兵对包裹')
  })
})

describe('P1-8 契约②：宿主一行接线 + 宿主净化', () => {
  test('宿主接线 <DbSessionMount tab width> 恰 1 次，在 renderTerminals 内', () => {
    const wire = '<DbSessionMount tab={tab} width={this.getWidth()} />'
    // 字符串计数，避免正则转义遗漏（(){} 混杂易错）
    const n = HOST.split(wire).length - 1
    assert.equal(n, 1, `宿主接线应恰 1 次，实际 ${n}`)
    const iTerminals = HOST.indexOf('renderTerminals = () => {')
    const iWire = HOST.indexOf(wire)
    const iWeb = HOST.indexOf('if (type === terminalWebType) {')
    assert.ok(iWire > iTerminals && iWire < iWeb, '接线不在 renderTerminals 的 DB 分流位（应在 web 分支之前）')
    assert.match(HOST, /import DbSessionMount from '\.\.\/database\/db-session-mount\.jsx'/, '宿主缺 DbSessionMount import')
  })

  test('宿主不再含 DbSession（不含 Mount 后缀）/db-session-box 字样', () => {
    // \b 使 DbSessionMount 不误伤：DbSessionMount 里 DbSession 后跟 M（词字符），无词边界
    assert.doesNotMatch(HOST, /\bDbSession\b/, '宿主还引用 DbSession')
    assert.doesNotMatch(HOST, /db-session-box/, '宿主还渲染 .db-session-box')
    assert.match(MOUNT, /className='db-session-box'/, '新文件缺 .db-session-box 容器')
    assert.match(MOUNT, /export default function DbSessionMount \(\{ tab, width \}\)/, '新文件组件签名漂移')
  })
})

describe('P1-8 契约③：B 类改动逐字留在宿主（T3 flex 重构主体不许被顺手搬走）', () => {
  test('triggerResize / computePosition / toggleBroadcastInput 删除不回潮', () => {
    assert.doesNotMatch(HOST, /triggerResize/, 'triggerResize 回潮')
    assert.doesNotMatch(HOST, /computePosition/, 'computePosition 回潮')
    assert.doesNotMatch(HOST, /toggleBroadcastInput = \(\) => \{/, 'toggleBroadcastInput 方法回潮')
    assert.doesNotMatch(HOST, /calcTermWidthHeight/, 'calcTermWidthHeight 回潮')
    assert.doesNotMatch(HOST, /calcSftpWidthHeight/, 'calcSftpWidthHeight 旧名回潮')
  })

  test('autoClosePaneIfEmpty 追加 + broadcastInput store 化 + telnet S1', () => {
    // 2026-12-22 上游 8eaafcd3f 把拖页签逻辑从 session.jsx 迁到 on-tab-drop.js，
    // 本地 autoClosePaneIfEmpty 追加随之落在新宿主；行为与兼容守卫保持不变
    assert.match(
      DROP,
      /if \(otherPane && store\.autoClosePaneIfEmpty\) \{\s*\n\s*store\.autoClosePaneIfEmpty\(Number\(fromBatch\)\)/,
      'autoClosePaneIfEmpty 追加不在（应在 tabs/on-tab-drop.js 且带存在性守卫）'
    )
    assert.match(
      HOST,
      /broadcastInput: !!window\.store\.broadcast\.on &&\s*\n\s*window\.store\.broadcast\.sourceTabId === tab\.id/,
      'broadcastInput store 化不在'
    )
    assert.doesNotMatch(HOST, /terminalTelnetType/, 'telnet S1 回潮（terminalTelnetType 不该再出现在 isNotTerminalType）')
    assert.match(
      HOST,
      /\/\/ 数据库页有自己的顶部工具条（引擎\/目标\/状态\/只读\/刷新），\s*\n\s*\/\/ 终端那条 SessionControl 的「本地\/未连接\/终端」对它没有意义，故一并归入"非终端"\s*\n\s*type === terminalDatabaseType/,
      'isNotTerminalType 的数据库归入注释不在'
    )
  })

  test('calcSftpWidth 改造 + renderSftp classnames/exts 改写', () => {
    assert.match(HOST, /calcSftpWidth = \(\) => \{/, 'calcSftpWidth 不在')
    assert.match(
      HOST,
      /const width = this\.calcSftpWidth\(\)/,
      'renderSftp 未消费 calcSftpWidth'
    )
    assert.match(HOST, /<div className=\{classnames\('sftp-pane-wrap', cls\)\}>/, 'sftp-pane-wrap classnames 改写不在')
    // 上游 578dc4870：Splitter→DragHandle，宽度收缩交给 .session-panel flexBasis，
    // calcSftpWidth 退化为「非分栏吃满容器宽」的透传（本地 T3 口径：JS 不算宽）。
    assert.match(HOST, /calcSftpWidth = \(\) => \{\s*\n\s*return this\.props\.width\s*\n\s*\}/, 'calcSftpWidth 返回形态漂移')
  })

  test('分屏骨架接上游 DragHandle：updateSplit/splitContentHeight 实测分母', () => {
    assert.match(
      HOST,
      /get splitContentHeight \(\) \{[\s\S]*?clientHeight/,
      'splitContentHeight 实测高不在（比例 clamp 分母必须是 DOM 实测）'
    )
    assert.match(
      HOST,
      /onResize=\{\(value, finished\) => this\.updateSplit\(\{ size: reverse \? 100 - value : value \}, finished\)\}/,
      'DragHandle onResize 未接 updateSplit'
    )
  })
})

describe('P1-8 契约④：新文件零上游依赖（只 import 本地模块 + react）', () => {
  test('db-session-mount.jsx 的 import 全部是本地模块（react 与相对路径）', () => {
    const importLines = MOUNT.split('\n').filter(l => l.trim().startsWith('import '))
    assert.ok(importLines.length >= 2, '新文件缺 import')
    for (const line of importLines) {
      const m = /from '([^']+)'/.exec(line) || /import (\w+) from '([^']+)'/.exec(line)
      const spec = (m ? (m[2] || m[1]) : '').trim()
      assert.ok(
        spec === 'react' || spec.startsWith('.'),
        `新文件 import 了非本地模块：${line.trim()}`
      )
    }
    for (const banned of ['electron', '@electron/', 'manate', 'lodash', 'antd', 'store']) {
      assert.doesNotMatch(MOUNT, new RegExp(`from '[^']*${banned}`), `新文件 import 了 ${banned}`)
    }
    // 动态 import 的 db-session 也必须是本地相对模块
    assert.doesNotMatch(MOUNT, /import\('[^'.]/, '新文件动态 import 了非相对模块')
    assert.match(MOUNT, /import\('\.\/db-session'\)/, '新文件动态 import specifier 漂移')
  })
})
