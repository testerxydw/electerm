/**
 * T02 解析层契约：只用合成 JSON，覆盖转义、形状校验、凭据字段剥离与“留空密码不读文件”。
 */
const { describe, it, before } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

let json
let esc
let parser
let locator
let mapper
let plan
let dedup
before(async () => {
  dedup = await import('../../client/common/windterm-dedup.js')
  json = await import('../../client/common/windterm-json.js')
  esc = await import('../../client/common/windterm-escape.js')
  parser = await import('../../client/common/windterm-parser.js')
  locator = await import('../../client/common/windterm-locator.js')
  mapper = await import('../../client/common/windterm-mapper.js')
  plan = await import('../../client/common/windterm-plan.js')
})

describe('定位与读取', () => {
  it('profiles 根 / terminal 目录都能定位，user.config 在根', () => {
    assert.equal(locator.resolveWindtermFile('/x/default.v10', 'sessions'), '/x/default.v10/terminal/user.sessions')
    assert.equal(locator.resolveWindtermFile('C:\\x\\default.v10', 'onekeys'), 'C:\\x\\default.v10\\terminal\\onekeys.config')
    assert.equal(locator.resolveWindtermFile('/x/default.v10', 'userConfig'), '/x/default.v10/user.config')
    assert.equal(locator.resolveWindtermFile('/x', 'expect'), '')
  })

  it('空密码时向导源码不触碰凭据配置文件（静态契约）', () => {
    const src = fs.readFileSync(path.join(
      __dirname, '../../client/components/windterm-import/windterm-import-modal.jsx'
    ), 'utf8')
    const pick = src.match(/const pickDirectory = async \(\) => \{[\s\S]*?\n {2}\}/)
    assert.ok(pick, 'pickDirectory must exist')
    assert.equal(pick[0].includes('userConfig'), false)
    assert.equal(pick[0].includes('onekeys'), false)
    const build = src.match(/const buildPreview = async \(credentialOverride\) => \{[\s\S]*?\n {2}\}/
    )
    assert.ok(build && build[0].includes('if (entered)'), 'credential files must be guarded by password')
  })

  it('读取 API 可被 spy；U+FFFD 才触发 gb18030 回退', async () => {
    const calls = []
    const fsApi = {
      readFile: async (p) => { calls.push(p); return '{"a":1}' },
      readFileAsBase64: async () => { throw new Error('must not be called') }
    }
    const r = await json.readWindtermText(fsApi, '/x/user.sessions')
    assert.equal(r.ok, true)
    assert.equal(r.encoding, 'utf-8')
    assert.equal(calls.length, 1)
  })
})

describe('JSON 解析', () => {
  it('严格 JSON 优先，注释/尾逗号保守回退，字符串里的 // 不动', () => {
    const r = json.parseWindtermJson('{"a":"http://x",/* c */"b":2,}')
    assert.equal(r.ok, true)
    assert.equal(r.value.a, 'http://x')
    assert.equal(r.value.b, 2)
    assert.equal(r.error, 'comments')
    assert.equal(json.parseWindtermJson('{bad').ok, false)
    assert.equal(json.parseWindtermJson('x'.repeat(6 * 1024 * 1024)).error, 'too-large')
  })

  it('形状校验只看结构：顶层数组 + 至少一行带字符串 uuid，缺字段的行交给 parser', () => {
    assert.equal(json.validateRootArray([], 'sessions'), true)
    assert.equal(json.validateRootArray({}, 'sessions'), false)
    // 语义变更：单行缺 label/protocol/target 不再让整文件失败，交由 parseSessions 记 skipped
    assert.equal(json.validateRootArray([{ session: { uuid: '1' } }], 'sessions'), true)
    assert.equal(json.validateRootArray([{ quick: { uuid: '1', label: 'x', text: 'y' } }], 'quick'), true)
    // 没有任何一行带字符串身份键 → 不是 WindTerm 配置
    assert.equal(json.validateRootArray([{ foo: 1 }, null, 'x'], 'quick'), false)
    assert.equal(json.validateRootArray([{ 'quick.uuid': 42 }], 'quick'), false)
  })
})

describe('转义与 DTO', () => {
  it('QuickBar 转义：\\r / \\\\n / \\x41 / \\u0042 / \\101 / \\cA / \\mX', () => {
    assert.equal(esc.decodeWindtermEscapes('a\\rb'), 'a\rb')
    assert.equal(esc.decodeWindtermEscapes('a\\nb'), 'a\nb')
    assert.equal(esc.decodeWindtermEscapes('a\\x41'), 'aA')
    assert.equal(esc.decodeWindtermEscapes('a\\u0042'), 'aB')
    assert.equal(esc.decodeWindtermEscapes('a\\101'), 'aA')
    assert.equal(esc.decodeWindtermEscapes('a\\cA'), 'a\u0001')
    assert.equal(esc.decodeWindtermEscapes('a\\mX'), 'aX')
    assert.equal(esc.decodeWindtermEscapes('a\\q'), 'a\\q')
    assert.equal(esc.stripTrailingCarriageReturn('a\r'), 'a')
    assert.equal(esc.stripTrailingCarriageReturn('a\n'), 'a')
    // 真实样本存在 `\r\r` 与解码出的尾部 `\n`；enter:false 下必须全剥，
    // 否则残留换行贴进终端仍会被当回车执行。
    assert.equal(esc.stripTrailingCarriageReturn('a\r\r\n'), 'a')
    assert.equal(esc.stripTrailingCarriageReturn('a'), 'a')
    assert.equal(esc.stripTrailingCarriageReturn('a\rb'), 'a\rb')
  })

  it('真实 WindTerm 2.7 扁平点号键形态（本机样本形状）', () => {
    // 2.7.0 落盘是 `session.uuid` 这种扁平键，不是嵌套对象；这是导入能否可用的前提
    const sessionsRoot = [{
      'session.uuid': 's1',
      'session.label': 'L1',
      'session.protocol': 'SSH',
      'session.target': 'h1',
      'session.port': 2222,
      'session.group': 'g',
      'session.oneKey': 'u1',
      'ssh.verifyServerFingerprint': false
    }]
    assert.equal(json.validateRootArray(sessionsRoot, 'sessions'), true)
    const s = parser.parseSessions(sessionsRoot)
    assert.equal(s.sessions.length, 1)
    assert.equal(s.sessions[0].uuid, 's1')
    assert.equal(s.sessions[0].port, 2222)
    assert.equal(s.sessions[0].oneKey, 'u1')
    assert.equal(s.sessions[0].ssh.verifyServerFingerprint, false)

    const quickRoot = [{ 'quick.uuid': 'q1', 'quick.label': 'Q1', 'quick.text': 'x', 'quick.type': 'Send Text' }]
    assert.equal(json.validateRootArray(quickRoot, 'quick'), true)
    assert.equal(parser.parseQuickCommands(quickRoot).quickCommands[0].text, 'x')

    // user.config 的 fingerprint 也是扁平键
    assert.equal(parser.extractFingerprint({ 'application.fingerprint': 'raw-fp' }), 'raw-fp')
  })

  it('回归：真实 2.7 quickbar 形态混 1 条无 quick.text 的按钮行，不再整文件判非法', () => {
    // 实测本机 default.v10/terminal/quickbar.config 共 56 行，其中 1 行是纯按钮
    // （quick.uuid / quick.label / quick.type / quick.group / quick.icon，无 quick.text）。
    // 旧实现在这里返回 false，向导直接卡死在选目录这一步；现在坏行只丢自己。
    const rows = []
    for (let i = 0; i < 55; i++) {
      rows.push({
        'quick.uuid': 'q-' + i,
        'quick.label': 'Q' + i,
        'quick.text': 'cmd' + i + '\\r',
        'quick.type': 'Send Text',
        'quick.group': 'g'
      })
    }
    rows.push({
      'quick.uuid': 'q-button',
      'quick.label': 'Button',
      'quick.type': 'Send Text',
      'quick.group': 'g',
      'quick.icon': 'icon'
    })
    assert.equal(json.validateRootArray(rows, 'quick'), true, '缺 quick.text 不得让整文件失败')
    const q = parser.parseQuickCommands(rows)
    assert.equal(q.quickCommands.length, 55)
    assert.deepEqual(q.skipped, [{ index: 55, reason: 'missing-field' }])
  })

  it('选目录阶段的 i18n 契约：新 key 在 en / zh_cn 都齐全且占位符一致', () => {
    const locales = require('../../app/common/locales-extra')
    const en = locales.en
    const zh = locales.zh_cn
    const keys = [
      'windtermFilesMissing', 'windtermParseFailed', 'windtermFileTooLarge',
      'windtermNoData', 'windtermLoadedHint', 'windtermLoadedHintNoSkip'
    ]
    const holders = s => (String(s).match(/\{\w+\}/g) || []).sort()
    for (const key of keys) {
      assert.equal(Object.prototype.hasOwnProperty.call(en, key), true, `en 缺 ${key}`)
      assert.equal(Object.prototype.hasOwnProperty.call(zh, key), true, `zh_cn 缺 ${key}`)
      assert.equal(typeof en[key], 'string', `en.${key} 必须是字符串`)
      assert.equal(typeof zh[key], 'string', `zh_cn.${key} 必须是字符串`)
      assert.deepEqual(holders(en[key]), holders(zh[key]), `${key} 占位符不一致`)
    }
    assert.deepEqual(holders(en.windtermLoadedHint), ['{bookmarks}', '{quick}', '{skipped}'])
    assert.deepEqual(holders(en.windtermLoadedHintNoSkip), ['{bookmarks}', '{quick}'])
  })

  it('SSH / Shell 解析，未知协议与缺字段显式跳过', () => {
    const root = [
      { session: { uuid: 's1', label: 'L1', protocol: 'SSH', target: 'h1', group: 'g', oneKey: 'u1' } },
      { session: { uuid: 's2', label: 'L2', protocol: 'Shell', target: '/tmp' } },
      { session: { uuid: 's3', label: 'L3', protocol: 'RDP', target: 'h3' } },
      { session: { uuid: '', label: 'L4', protocol: 'SSH', target: 'h4' } }
    ]
    const r = parser.parseSessions(root)
    assert.equal(r.sessions.length, 2)
    assert.equal(r.sessions[0].port, 22)
    assert.equal(r.sessions[0].oneKey, 'u1')
    assert.deepEqual(r.skipped.map(s => s.reason).sort(), ['missing-field', 'unsupported-protocol'])
  })

  it('quickbar 只接受 Send Text；onekeys 只抽 uuid/auth，expect.* 剥离', () => {
    const q = parser.parseQuickCommands([
      { quick: { uuid: 'q1', label: 'Q1', text: 'echo\\r', type: 'Send Text', group: 'g' } },
      { quick: { uuid: 'q2', label: 'Q2', text: 'x', type: 'Run' } }
    ])
    assert.equal(q.quickCommands.length, 1)
    assert.equal(q.skipped[0].reason, 'unsupported-type')
    const onekeys = parser.extractOneKeys([
      { uuid: 'u1', auth: 'AAAA', expect: { username: 'x' }, name: 'n', type: 'SshOneKey' }
    ])
    assert.deepEqual(onekeys, [{ uuid: 'u1', auth: 'AAAA' }])
    assert.equal(parser.extractFingerprint({ application: { fingerprint: 'raw-fp' } }), 'raw-fp')
    assert.equal(parser.extractFingerprint({}), '')
  })
})

describe('映射与判重', () => {
  it('session.user 优先于 target@host 推测；凭据三态注入后仍可判重跳过', () => {
    const dto = { uuid: 's1', label: 'L', protocol: 'SSH', target: 'h', port: 22, group: '' }
    const b = mapper.mapSessionToBookmark(dto, { makeId: () => 'id1' })
    assert.equal(b.username, undefined)
    const withAt = mapper.mapSessionToBookmark({ ...dto, target: 'guess@h' }, { makeId: () => 'id2' })
    assert.equal(withAt.username, 'guess')
    assert.equal(mapper.buildGroups([dto], [b], { makeId: () => 'gid' })[0].title, 'WindTerm · 未分组')

    const credentialMap = {
      s1: { uuid: 's1', ok: true, state: 'imported', username: 'explicit', authType: 'password', noteKey: 'windtermCredentialImported', vault: { v: 1, data: 'x' } }
    }
    const p = plan.buildWindtermPlan({
      sessions: [dto],
      quickCommands: [],
      store: { bookmarks: [{ id: 'old', title: 'L', host: 'h', type: 'ssh', port: 22, username: 'root' }] },
      credentialMap,
      passwordSupplied: true
    })
    assert.equal(p.bookmarks.length, 0)
    assert.equal(p.skipped[0].reason, 'duplicate')
  })

  it('快速命令按 name+command 幂等，来源 uuid 命中优先', () => {
    const dto = { uuid: 'q1', label: 'Deploy', text: 'make\r' }
    assert.equal(dedup.isImportedQuickCommand({ name: 'Deploy', commands: [{ command: 'make' }] }, dto), true)
    assert.equal(dedup.isImportedQuickCommand({ name: 'Other', commands: [{ command: 'make' }] }, dto), false)
    assert.equal(dedup.isImportedQuickCommand({
      importedFrom: 'windterm', windtermUuid: 'q1', name: 'renamed', commands: [{ command: 'x' }]
    }, dto), true)
  })

  it('导入计划按映射后的完整步骤判重，并跳过批内重复 uuid', () => {
    const dto = { uuid: 'q1', label: 'Deploy', text: 'make\r' }
    const existing = {
      id: 'old',
      name: 'deploy',
      commands: [{ type: 'command', command: 'make', enter: false }]
    }
    const result = plan.buildWindtermPlan({
      sessions: [],
      quickCommands: [dto, { ...dto }],
      store: { bookmarks: [], quickCommands: [existing] },
      makeId: (() => {
        let id = 0
        return () => 'new-' + (++id)
      })()
    })
    assert.equal(result.quickCommands.length, 0)
    assert.deepEqual(result.skipped, [
      { kind: 'quickCommand', uuid: 'q1', reason: 'duplicate' },
      { kind: 'quickCommand', uuid: 'q1', reason: 'duplicate' }
    ])

    const batch = plan.buildWindtermPlan({
      sessions: [],
      quickCommands: [dto, { ...dto }],
      store: { bookmarks: [], quickCommands: [] },
      makeId: (() => {
        let id = 0
        return () => 'new-' + (++id)
      })()
    })
    assert.equal(batch.quickCommands.length, 1)
    assert.equal(batch.skipped.length, 1)
  })
})
