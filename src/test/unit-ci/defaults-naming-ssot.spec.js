const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const SCRIPT = path.join(ROOT, 'src/build/bin/inventory-defaults.js')
const WHITELIST = path.join(ROOT, 'src/test/unit-ci/defaults-whitelist.json')
const read = p => fs.readFileSync(p, 'utf8')

// 域级 SSOT 哨兵名：一旦出现在「同名不同值」集合里，说明单点定义发生漂移，
// 必须修源码，而不是把它登记进白名单（P0-6：不得靠加白名单例外变绿）。
const SSOT_SENTINELS = [
  'HIGHLIGHT_LIMITS', 'BIN_PREFIX_LIMIT', 'BIN_MAX_PREVIEW',
  'FLOW_LIMITS', 'maxSyncPayloadKb'
]

// namingConflictNames 是纯粹的「名」列表（string[]），结构上放不下理由 —— 由本注释
// 承担登记理由，新增条目必须在这里补一行，否则下一个人只能看到一串名字。
//
// MAX_BYTES（2026-12-01 登记，2 个不同值 / 3 处定义）：三处各自是本模块自己的
// 容量上限，量级差异属设计意图，不是漏改：
//   · src/app/lib/ai-chat-files.js:7      = 5 * 1024 * 1024    AI 会话图片附件总字节上限
//   · src/app/widgets/widget-registry.js:28  = 32 * 1024 * 1024 小组件包上传上限
//   · src/app/widgets/widget-source.js:43    = 32 * 1024 * 1024 小组件源拉取上限
// 三者互不引用、也没有共同的调用点，合并成一个常量只会造出一个谁都不敢改的数字；
// 真要收口应先确认三处语义是否真的相同（当前判断：不同）。
// 注意 32MB 那两处是同值复制 —— 本字段的口径是「名 → 值的集合」（见
// inventory-defaults.js 里 `variants` 是 Set），所以按「名」登记一次即可，
// 不按出现次数。
// LEGACY_PASSWORD（2026-12-17 登记，2 个不同值 / 2 处定义）：两个内置 widget
// 各自的旧版默认密码回执判定，上游 12 月安全加固分别引入：
//   · src/app/widgets/widget-ssh-server.js:13   = 'test'     上游 7f6303de4（v6.6.6，2026-12-14）
//   · src/app/widgets/widget-local-ftp-server.js:17 = 'ftppass' 上游 568835e3d（2026-11-18）
// 都是「识别旧版默认密码并提示更换」的兼容判定，不是新默认值；两个 widget
// 互不引用，串成一个共享常量只会让 SSH widget 认得 FTP 的密码（跨组件语义污染）。
// CHUNK_SIZE（2026-12-22 登记，2 个不同值 / 2 处定义）：两个协议各自的传输块大小：
//   · src/app/server/zmodem.js:917 = 64 * 1024   ZMODEM 文件数据读取块
//   · src/client/components/rdp/file-transfer.js:12 = 256 * 1024  RDP 剪贴板文件分片
// 上游 6e49403cc 重写 RDP 文件传输后引入第二份；量级不同且分属不同协议，合并会改行为。

/** 复用盘点脚本的 --json 输出，不重复实现扫描；脚本本身由 inventory spec 独立复算锁住。 */
function conflicts () {
  const out = execFileSync(process.execPath, [SCRIPT, '--json'], {
    cwd: ROOT,
    encoding: 'utf8'
  })
  return JSON.parse(out).conflicts
}

describe('defaults naming: 同名不同值登记护栏（T03）', () => {
  test('① 源码同名不同值集合与白名单登记完全相等（新增 / 删除均红）', () => {
    const whitelist = JSON.parse(read(WHITELIST))
    assert.ok(Array.isArray(whitelist.namingConflictNames))
    const actual = conflicts().map(item => item.name)
    assert.deepEqual(actual, whitelist.namingConflictNames.slice().sort())
  })

  test('② 登记项都有真实多份字面量定义，且不得洗白域级 SSOT 漂移', () => {
    const whitelist = JSON.parse(read(WHITELIST))
    for (const item of conflicts()) {
      assert.ok(item.variants.length >= 2, `${item.name} 没有真实的多份字面量定义`)
    }
    for (const name of SSOT_SENTINELS) {
      assert.equal(
        whitelist.namingConflictNames.includes(name),
        false,
        `${name} 是域级 SSOT，禁止登记为可接受的同名不同值`
      )
    }
  })
})
