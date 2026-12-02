/**
 * vnc/rdp/spice 远程会话三件套 L3 fork 契约（P2 批次1）：session.jsx 与
 * vnc-session-local.jsx / rdp-session-local.jsx / spice-session-local.jsx
 * 的解耦锁（一份锁三个文件）。
 *
 * 判据（docs/ fork-upstream-decouple roadmap · P2 批次1）：
 * - 三个远程会话组件整文件行为 fork：逐字复制为各自目录的 `-local.jsx`，
 *   上游原文件回归 6f0ec43c 基线（numstat 0/0）。fork 是整文件行为迁移，
 *   B 类（本地功能）锚点天然随文件迁入，但仍在契约里逐字锁定防止后续
 *   被顺手改写。
 * - 锁定方式：快照 remote-session-fork-snapshot.json 存 fork 时刻三个
 *   `-local` 文件的 sha256（本地实现的唯一所在，改一字即红）；上游原文件
 *   由 git 归零断言兜底（0/0 是验收项，不在 spec 内重复——spec 不依赖 git）。
 * - 消费方：session.jsx 的三个 lazy import 恰各 1 次且指向 `-local`；
 *   宿主不再含三个原模块路径字样（带引号闭合匹配，`-local` 不误伤）。
 * - B 类锚点（fork 前实测形态）：
 *   vnc —— rfb 挂载的 `__vncFailureReason`（三处读写）+ scaleViewport 走
 *          `resolveScaleViewport` 派生（本机逐 host 记忆优先）；
 *   rdp —— 分辨率三态 `ls.getItemJSON(id, null)`（null = 从未设置）+
 *          `downloadCount` 计数链；
 *   spice —— `resolveScaleViewport`（R1/S1 同口径）+ 连接代际闸
 *          （「每次连接尝试递增代际；onerror 仅对"当前这一代"生效」）。
 */

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8')

const HOST = read('src/client/components/session/session.jsx')
const VNC = read('src/client/components/vnc/vnc-session-local.jsx')
const RDP = read('src/client/components/rdp/rdp-session-local.jsx')
const SPICE = read('src/client/components/spice/spice-session-local.jsx')
const SNAPSHOT = JSON.parse(read('src/build/decouple/remote-session-fork-snapshot.json'))

describe('P2-批次1 契约①：三组 -local 内容与 fork 基线 sha256 恒等', () => {
  test('快照基线完整（三组登记齐备）', () => {
    assert.equal(SNAPSHOT.schemaVersion, 1)
    for (const key of ['vnc', 'rdp', 'spice']) {
      const b = SNAPSHOT.blocks[key]
      assert.ok(b && b.localFile && b.sha256, `快照缺组 ${key}`)
      assert.match(b.localFile, /-local\.jsx$/, `${key} 登记的必须是 -local 文件`)
    }
  })

  for (const key of ['vnc', 'rdp', 'spice']) {
    test(`${key}-session-local.jsx 内容与 fork 基线逐字节一致`, () => {
      const b = SNAPSHOT.blocks[key]
      const buf = fs.readFileSync(path.join(ROOT, b.localFile))
      assert.equal(
        crypto.createHash('sha256').update(buf).digest('hex'),
        b.sha256,
        `${b.localFile} 内容漂移（本地实现的唯一所在，改动必须走派工）`
      )
    })
  }

  test('三个 -local 文件互不为同一内容（fork 各自独立，防止复制串线）', () => {
    const set = new Set(['vnc', 'rdp', 'spice'].map(k => SNAPSHOT.blocks[k].sha256))
    assert.equal(set.size, 3, '三组快照 sha256 出现重复')
  })
})

describe('P2-批次1 契约②：宿主 lazy import 恰各 1 次指向 -local', () => {
  test('三个 lazy import 恰各 1 次，且 specifier 指向 -local.jsx', () => {
    for (const [name, mod] of [
      ['RdpSession', '../rdp/rdp-session-local.jsx'],
      ['VncSession', '../vnc/vnc-session-local.jsx'],
      ['SpiceSession', '../spice/spice-session-local.jsx']
    ]) {
      const wire = `lazy(() => import('${mod}'))`
      assert.equal(HOST.split(wire).length - 1, 1, `${name} 的 lazy import 应恰 1 次且指向 -local`)
      assert.match(HOST, new RegExp(`const ${name} = ${wire.replace(/[()]/g, m => '\\' + m)}`), `${name} 声明形态漂移`)
    }
  })

  test('宿主不再含三个原模块路径字样（带引号闭合，-local 不误伤）', () => {
    for (const mod of ["'../rdp/rdp-session'", "'../vnc/vnc-session'", "'../spice/spice-session'"]) {
      assert.ok(!HOST.includes(mod), `宿主还引用原模块路径 ${mod}`)
    }
    // web-session（未 fork）不受影响
    assert.match(HOST, /lazy\(\(\) => import\('\.\.\/web\/web-session\.jsx'\)\)/, 'web-session lazy import 不在')
  })
})

describe('P2-批次1 契约③：B 类锚点逐字在新文件（本地功能不许被顺手改写）', () => {
  test('vnc：rfb.__vncFailureReason 三处 + scaleViewport 走 resolveScaleViewport', () => {
    for (const anchor of [
      'rfb.__vncFailureReason = reason',
      "this.rfb.__vncFailureReason = ''",
      "rfb.__vncFailureReason || 'connection closed'",
      'const scaleViewport = resolveScaleViewport('
    ]) {
      assert.ok(VNC.includes(anchor), `vnc 锚点丢失：${anchor}`)
    }
  })

  test('rdp：三态读取注释 + ls.getItemJSON(id, null) + downloadCount 链', () => {
    for (const anchor of [
      '三态读取：null = 从未设置过',
      'const resObj = ls.getItemJSON(id, null)',
      'downloadCount: 0',
      'downloadCount,'
    ]) {
      assert.ok(RDP.includes(anchor), `rdp 锚点丢失：${anchor}`)
    }
  })

  test('spice：resolveScaleViewport（R1/S1 同口径）+ 连接代际闸', () => {
    for (const anchor of [
      "import { resolveScaleViewport } from '../../common/remote-adapt'",
      '显式关过的 host 仍保持关闭',
      '每次连接尝试递增代际；onerror 仅对"当前这一代"生效'
    ]) {
      assert.ok(SPICE.includes(anchor), `spice 锚点丢失：${anchor}`)
    }
  })

  test('三端共享挂起器与档位选择器接线随 fork 迁入（消费方 spec 的源码读取目标）', () => {
    for (const [name, src] of [['vnc', VNC], ['rdp', RDP], ['spice', SPICE]]) {
      assert.match(src, /new RemoteSuspend\(/, `${name} 必须接入挂起器`)
      assert.match(src, /import RemoteSuspendSelect from '\.\.\/common\/remote-suspend-select'/, `${name} 必须引入共享选择器`)
    }
  })
})
