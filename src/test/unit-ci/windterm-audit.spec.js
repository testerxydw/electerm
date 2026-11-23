/**
 * 独立审计（QA）：不复用工程师的断言口径，自己造密文、自己派生 key/iv。
 *
 * 覆盖团队任务里点名的六块：
 *   1. 密码学内核与 Spike 基线逐项核对（含反向互操作：自己加密 → 模块解密）
 *   2. 安全红线（sealed 无 password、失败项形状、白名单、明文不进返回体）
 *   3. 字段映射（PasswordEnabled / session.user 优先级 / uuidSalt 丢弃 / authType）
 *   4. 基础向导纯逻辑边界（转义、非法 JSON、去重口径、分组前缀）
 *   5. 落库链路（凭据是否真的写进书签、封套是否被剥掉）
 *   6. i18n 与静态契约（key 齐全、Web 版禁用、留空不读凭据文件、回滚 reseed）
 *
 * 纪律：只用合成凭据（自造口令/fingerprint/明文），不读 ~/.wind，不打印任何明文，
 * 不落临时文件。
 */
const { describe, it, before } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const w = require('../../app/common/windterm-crypto')
const wc = require('../../app/lib/windterm-credential')
const fixture = require('../fixtures/windterm/onekeys.config.json')

// 审计侧自造的一套凭据与参数，与 fixture 完全独立
const auditPassword = 'qa-audit-master-password'
const auditFingerprint = 'qafp-中文-与-Base64-形态混排-9f8e7d6c'
const auditSecret = 'qa-audit-plaintext-secret'
const auditUser = '  qa-audit-user  '

let esc
let jmod
let parser
let mapper
let dedup
let planMod
let cmap

before(async () => {
  esc = await import('../../client/common/windterm-escape.js')
  jmod = await import('../../client/common/windterm-json.js')
  parser = await import('../../client/common/windterm-parser.js')
  mapper = await import('../../client/common/windterm-mapper.js')
  dedup = await import('../../client/common/windterm-dedup.js')
  planMod = await import('../../client/common/windterm-plan.js')
  cmap = await import('../../client/common/windterm-credential-map.js')
})

/** 用 Spike 基线参数独立加密：PBKDF2-SHA3-512/100000/48 → key32+iv16 → AES-256-CBC */
function auditEncrypt (obj, password = auditPassword, fingerprint = auditFingerprint) {
  const derived = crypto.pbkdf2Sync(
    Buffer.from(password, 'utf8'),
    Buffer.from(fingerprint, 'utf8'),
    100000,
    48,
    'sha3-512'
  )
  const cipher = crypto.createCipheriv(
    'aes-256-cbc',
    derived.subarray(0, 32),
    derived.subarray(32, 48)
  )
  const body = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()])
  return body.toString('base64')
}

// 100000 轮派生较贵：模块内只派生一次复用
let cachedDerived = null
function fixtureKeyIv () {
  if (!cachedDerived) {
    cachedDerived = w.deriveKeyIv(fixture._testPassword, fixture._testFingerprint)
  }
  return cachedDerived
}

describe('审计 · 密码学内核与 Spike 基线', () => {
  it('KDF 六项参数与基线逐项相等', () => {
    assert.deepEqual({ ...w.WINDTERM_KDF }, {
      iterations: 100000,
      digest: 'sha3-512',
      derivedLength: 48,
      keyLength: 32,
      ivLength: 16,
      cipher: 'aes-256-cbc'
    })
  })

  it('salt 取 fingerprint UTF-8 原文（含非 ASCII 也不做 base64 解码）', () => {
    const r = w.deriveKeyIv(auditPassword, auditFingerprint)
    assert.equal(r.ok, true)
    const expected = crypto.pbkdf2Sync(
      Buffer.from(auditPassword, 'utf8'),
      Buffer.from(auditFingerprint, 'utf8'),
      100000,
      48,
      'sha3-512'
    )
    assert.deepEqual(r.key, expected.subarray(0, 32))
    assert.deepEqual(r.iv, expected.subarray(32, 48))
    // 若把 fingerprint 当 base64 解码，非法字符被跳过后字节不同 → salt 不同 → key 不同
    const asDecoded = w.deriveKeyIv(auditPassword, Buffer.from(auditFingerprint, 'base64').toString('utf8'))
    assert.notDeepEqual(r.key, asDecoded.key)
    w.zeroKey(asDecoded.key)
    w.zeroKey(asDecoded.iv)
    w.zeroKey(r.key)
    w.zeroKey(r.iv)
  })

  it('反向互操作：审计侧自己加密 → 模块解出，且字段按设计映射', () => {
    const auth = auditEncrypt({
      Password: auditSecret,
      PasswordEnabled: true,
      session: { user: auditUser, oneKeyType: 0, target: 'ignored' },
      uuidSalt: 'should-be-dropped',
      expect: { username: 'x', password: 'y' }
    })
    const r = w.decryptOneKeys({
      password: auditPassword,
      fingerprint: auditFingerprint,
      onekeys: [{ uuid: 'audit-1', auth }]
    })
    assert.equal(r.ok, true)
    assert.equal(r.counts.decrypted, 1)
    const fields = r.items[0].fields
    assert.equal(fields.username, 'qa-audit-user', 'session.user 需 trim 后写入')
    assert.equal(fields.password, auditSecret)
    assert.equal(fields.passwordEnabled, true)
    assert.equal(fields.authType, 'password')
    for (const dropped of ['uuidSalt', 'expect', 'session', 'oneKeyType', 'target']) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(fields, dropped),
        false,
        `${dropped} must not be mapped`
      )
    }
  })

  it('篡改密文必须报错，绝不返回“解出但内容错”', () => {
    const { key, iv } = fixtureKeyIv()
    const bytes = Buffer.from(fixture.config[0].auth, 'base64')
    const tampers = {
      末字节翻转: Buffer.from(bytes).fill(0, bytes.length - 1),
      尾部截断一块: bytes.subarray(0, bytes.length - 16),
      中段翻转: (() => {
        const copy = Buffer.from(bytes)
        copy[3] = copy[3] ^ 0xff
        return copy
      })()
    }
    for (const [label, buf] of Object.entries(tampers)) {
      const r = w.decryptOne(key, iv, buf.toString('base64'))
      assert.equal(r.ok, false, `${label}: 篡改后不得 ok:true`)
      assert.equal(typeof r.reason, 'string', `${label}: 必须给出枚举 reason`)
      assert.equal(Object.prototype.hasOwnProperty.call(r, 'fields'), false)
    }
    // 空 / 非 base64 / 长度为 0 的密文同样不能当“解出”
    assert.equal(w.decryptOne(key, iv, '').ok, false)
    assert.equal(w.decryptOne(key, iv, 'AAAA').ok, false)
  })

  it('全失败路径也清零 key/iv，且顶层返回体没有 password 字段', () => {
    const wiped = []
    const r = w.decryptOneKeys({
      password: fixture._testPassword,
      fingerprint: fixture._testFingerprint,
      onekeys: [
        { uuid: 'bad-1', auth: '!!!' },
        { uuid: 'bad-2', auth: 'AAAA' }
      ]
    }, {
      zeroKey: buf => {
        wiped.push(buf.length)
        buf.fill(0)
      }
    })
    assert.equal(r.ok, false)
    assert.ok(wiped.includes(48), 'derived 必须清零')
    assert.ok(wiped.includes(32), 'key 必须在 finally 里清零')
    assert.ok(wiped.includes(16), 'iv 必须在 finally 里清零')
    assert.equal(Object.prototype.hasOwnProperty.call(r, 'password'), false)
    for (const item of r.items) {
      assert.deepEqual(Object.keys(item).sort(), ['ok', 'reason', 'uuid'])
    }
  })

  it('坏 fingerprint 类型 / 超长 onekeys 走显式 reason，不猜算法', () => {
    assert.equal(w.decryptOneKeys({ password: 'x', fingerprint: 42, onekeys: [] }).reason, 'no-fingerprint')
    const many = new Array(w.MAX_ONEKEYS + 1).fill({ uuid: 'u', auth: 'AAAA' })
    assert.equal(w.decryptOneKeys({
      password: fixture._testPassword,
      fingerprint: fixture._testFingerprint,
      onekeys: many
    }).reason, 'bad-config')
    // 不静默降级成 sha256
    const sha256Only = {
      pbkdf2Sync: (p, s, iter, len, digest) => {
        assert.equal(digest, 'sha3-512')
        return crypto.pbkdf2Sync(p, s, iter, len, 'sha256')
      }
    }
    const r = w.decryptOneKeys({
      password: fixture._testPassword,
      fingerprint: fixture._testFingerprint,
      onekeys: fixture.config
    }, { cryptoLib: sha256Only })
    assert.equal(r.ok, false, '换 digest 后必须解不出来')
  })
})

describe('审计 · Vault 三分支与明文红线', () => {
  const arg = () => ({
    password: fixture._testPassword,
    fingerprint: fixture._testFingerprint,
    onekeys: fixture.config
  })
  const deps = (status, withDek) => ({
    vaultStatus: () => status,
    withDek: withDek || (fn => fn(Buffer.alloc(32, 9)))
  })
  const sealed = () => deps({ ok: true, enabled: true, unlocked: true })
  const legacy = () => deps({ ok: true, enabled: false, unlocked: false })
  const locked = () => deps({ ok: true, enabled: true, unlocked: false })

  it('sealed：任一层级都不存在 password 字段，明文不进返回体', async () => {
    const r = await wc.decryptCredentials(arg(), sealed())
    assert.equal(r.vault.mode, 'sealed')
    const walk = (node, trail) => {
      if (!node || typeof node !== 'object') {
        return
      }
      for (const [k, v] of Object.entries(node)) {
        assert.notEqual(k, 'password', `sealed 返回体出现 password 字段：${trail}.${k}`)
        walk(v, `${trail}.${k}`)
      }
    }
    walk(r, 'result')
    assert.equal(JSON.stringify(r).includes('synthetic-secret-one'), false)
    assert.equal(JSON.stringify(r).includes(fixture._testPassword), false)
    const sealedItem = r.items.find(item => item.uuid === 'onekey-valid-1')
    assert.equal(typeof sealedItem.vault.data, 'string')
    assert.equal(sealedItem.vault.v, 1)
  })

  it('legacy：password 与 vault 互斥，且必须回 authType=password（设计 §3.3/§4.1）', async () => {
    const r = await wc.decryptCredentials(arg(), legacy())
    assert.equal(r.vault.mode, 'legacy')
    for (const item of r.items) {
      const hasPassword = Object.prototype.hasOwnProperty.call(item, 'password')
      const hasVault = Object.prototype.hasOwnProperty.call(item, 'vault')
      assert.equal(hasPassword && hasVault, false, 'password 与 vault 不得共存')
    }
    for (const item of r.items.filter(i => i.ok && i.password)) {
      assert.equal(item.authType, 'password', `legacy 项 ${item.uuid} 缺 authType`)
    }
  })

  it('blocked：不解密、不回 username/password/vault，messageKey 指向锁定提示', async () => {
    const r = await wc.decryptCredentials(arg(), locked())
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'vault-locked')
    assert.deepEqual(r.items, [])
    assert.equal(r.messageKey, 'windtermVaultLocked')
    assert.equal(JSON.stringify(r).includes('tester1'), false)
  })

  it('中途锁定：已封存的前半批也必须整批丢弃', async () => {
    let calls = 0
    const r = await wc.decryptCredentials(arg(), deps(
      { ok: true, enabled: true, unlocked: true },
      fn => {
        calls++
        if (calls > 1) {
          throw new Error('vault locked mid-way')
        }
        return fn(Buffer.alloc(32, 9))
      }
    ))
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'vault-locked')
    assert.deepEqual(r.items, [], '不得回半批封套')
    assert.equal(r.vault.mode, 'blocked')
  })

  it('白名单是 Set 且只有 decryptCredentials，原型链键一律拒绝', async () => {
    assert.equal(wc.ACTIONS instanceof Set, true, '必须用 Set 而非数组 hasOwnProperty')
    assert.deepEqual([...wc.ACTIONS], ['decryptCredentials'])
    for (const action of ['__proto__', 'constructor', 'toString', 'status', 'decryptcredentials']) {
      const r = await wc.windtermOp(action, arg())
      assert.equal(r.ok, false, `${action} 不该被接受`)
      assert.equal(r.reason, 'unknown-action')
    }
  })

  it('失败分支的 messageKey 只给 i18n key，不含任何值', async () => {
    const cases = [
      { ...arg(), password: '' },
      { ...arg(), password: 'wrong-master-password' },
      { ...arg(), fingerprint: '' },
      { ...arg(), onekeys: [] }
    ]
    for (const input of cases) {
      const r = await wc.windtermOp('decryptCredentials', input)
      assert.equal(r.ok, false)
      assert.equal(JSON.stringify(r).includes('wrong-master-password'), false)
      assert.match(r.messageKey, /^windterm[A-Za-z]+$/)
      assert.deepEqual(r.items, [])
    }
  })

  it('IPC 入参不接受文件路径：主进程编排层零 fs / 零路径读取', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../../app/lib/windterm-credential.js'),
      'utf8'
    )
    assert.equal(/require\(['"]fs['"]\)/.test(src), false)
    assert.equal(/readFile/.test(src), false)
    assert.equal(/\/user\.config/.test(src), false)
  })
})

describe('审计 · Vault 状态判定（fail-closed）', () => {
  it('enabled 但未解锁 → blocked', () => {
    assert.equal(wc.modeOf({ ok: true, enabled: true, unlocked: false }), 'blocked')
    assert.equal(wc.modeOf({ ok: true, enabled: true, unlocked: true }), 'sealed')
    assert.equal(wc.modeOf({ ok: true, enabled: false, unlocked: false }), 'legacy')
  })

  it('status 读不出来（ok:false）→ blocked', () => {
    assert.equal(wc.modeOf({ ok: false }), 'blocked')
  })

  it('status 形态不可辨认（null / 空对象）也必须 blocked，不能 fail-open 回明文', () => {
    // 设计 §12.2-4「Vault 状态读失败按 blocked 处理」，源码注释同口径
    assert.equal(wc.modeOf(null), 'blocked', 'null status 不得降级为 legacy')
    assert.equal(wc.modeOf({}), 'blocked', '空 status 不得降级为 legacy')
  })
})

describe('审计 · 字段映射规则', () => {
  it('PasswordEnabled=false：即使有 Password 也不写 password/authType', () => {
    const fields = w.mapCredentialFields({
      Password: 'stale-password',
      PasswordEnabled: false,
      session: { user: 'u1' }
    })
    assert.equal(Object.prototype.hasOwnProperty.call(fields, 'password'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(fields, 'authType'), false)
    assert.equal(fields.username, 'u1')
    assert.equal(fields.noteKey, 'windtermCredentialDisabled')
  })

  it('PasswordEnabled=true 但 Password 为空 → 标“无可用密码”，不写 authType', () => {
    const fields = w.mapCredentialFields({ Password: '', PasswordEnabled: true, session: {} })
    assert.equal(Object.prototype.hasOwnProperty.call(fields, 'password'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(fields, 'authType'), false)
    assert.equal(fields.noteKey, 'windtermCredentialEmpty')
  })

  it('PasswordEnabled 只认布尔 true，字符串 "true" 不写密码', () => {
    const fields = w.mapCredentialFields({ Password: 'p', PasswordEnabled: 'true', session: {} })
    assert.equal(Object.prototype.hasOwnProperty.call(fields, 'password'), false)
    assert.equal(fields.passwordEnabled, false)
  })

  it('session.user 空白串不写 username，authType 只可能是 password', () => {
    const blank = w.mapCredentialFields({ Password: 'p', PasswordEnabled: true, session: { user: '   ' } })
    assert.equal(Object.prototype.hasOwnProperty.call(blank, 'username'), false)
    assert.equal(blank.authType, 'password')
    assert.equal(w.PASSWORD_AUTH_TYPE, 'password')
  })
})

describe('审计 · 基础向导纯逻辑边界', () => {
  it('转义：\\xHH / \\cx / 未知转义保留 / 末尾 \\r 去尾', () => {
    assert.equal(esc.decodeWindtermEscapes('a\\x0d'), 'a\r')
    assert.equal(esc.decodeWindtermEscapes('a\\x4'), 'a\\x4', '半个 hex 不得吞字符')
    assert.equal(esc.decodeWindtermEscapes('a\\cC'), 'a\u0003')
    assert.equal(esc.decodeWindtermEscapes('a\\c'), 'a\\c', '\\c 无参数时原样保留')
    assert.equal(esc.decodeWindtermEscapes('a\\0'), 'a\u0000')
    assert.equal(esc.decodeWindtermEscapes('a\\q'), 'a\\q')
    assert.equal(esc.decodeWindtermEscapes('a\\\\nb'), 'a\\nb', '\\\\\\\\ 是字面反斜杠')
    assert.equal(esc.decodeWindtermEscapes(undefined), '')
    assert.equal(esc.stripTrailingCarriageReturn('x\r'), 'x')
    // 真实 2.7 样本存在 `\r\r`（3 条）与解码出的尾部 `\n`；enter:false 下必须全剥，
    // 只剥一个会让残留换行在贴进终端时被执行（本地真实样本验证时发现）。
    assert.equal(esc.stripTrailingCarriageReturn('x\r\r'), 'x')
    assert.equal(esc.stripTrailingCarriageReturn('x\n\r\n'), 'x')
    assert.equal(esc.stripTrailingCarriageReturn('x'), 'x')
  })

  it('快速命令映射：解码后去尾 \\r，enter 恒为 false', () => {
    const qm = mapper.mapQuickCommand({ uuid: 'q1', label: 'Q', text: 'ls -l\\r' }, { makeId: () => 'i' })
    assert.equal(qm.commands[0].command, 'ls -l')
    assert.equal(qm.commands[0].enter, false)
    assert.equal(qm.windtermUuid, 'q1')
    assert.equal(qm.importedFrom, 'windterm')
  })

  it('非法 JSON / 空文本 / 形状不符都显式报错，不静默返空数组', () => {
    assert.deepEqual(jmod.parseWindtermJson(''), { ok: false, value: null, error: 'empty' })
    assert.equal(jmod.parseWindtermJson('{bad').ok, false)
    assert.equal(jmod.parseWindtermJson('{bad').error, 'bad-json')
    assert.equal(jmod.parseWindtermJson('[]').ok, true)
    assert.equal(jmod.validateRootArray([1, 2], 'sessions'), false)
    assert.equal(jmod.validateRootArray([null], 'quick'), false)
    // 字符串里的 // 与 /* 不许被当注释
    const r = jmod.parseWindtermJson('{"u":"a//b/*c*/","n":1,}')
    assert.equal(r.ok, true)
    assert.equal(r.value.u, 'a//b/*c*/')
    assert.equal(r.value.n, 1)
  })

  it('sessions：未知协议与缺字段都进 skipped，不静默丢', () => {
    const r = parser.parseSessions([
      { session: { uuid: 'a', label: 'A', protocol: 'ssh', target: 't', port: 'not-a-port' } },
      { session: { uuid: 'b', label: 'B', protocol: 'telnet', target: 't' } },
      { session: { label: 'C', protocol: 'SSH', target: 't' } }
    ])
    assert.equal(r.sessions.length, 1)
    assert.equal(r.sessions[0].port, 22, '非法 port 回落 22')
    assert.deepEqual(r.skipped.map(s => s.reason).sort(), ['missing-field', 'unsupported-protocol'])
  })

  it('onekeys 抽取只留 uuid/auth，且丢弃非字符串 auth', () => {
    const rows = parser.extractOneKeys([
      { uuid: 'u1', auth: 'AA==', 'expect.username': 'x', name: 'n' },
      { uuid: 'u2', auth: 123 },
      { uuid: 3, auth: 'AA==' },
      null
    ])
    assert.deepEqual(rows, [{ uuid: 'u1', auth: 'AA==' }])
  })

  it('分组前缀 WindTerm · 不并入既有同名组', () => {
    const dtos = [{ uuid: 's', label: 'L', protocol: 'SSH', target: 'h', port: 22, group: 'prod' }]
    const bookmarks = [mapper.mapSessionToBookmark(dtos[0], { makeId: () => 'b1' })]
    const groups = mapper.buildGroups(dtos, bookmarks, { makeId: () => 'g1' })
    assert.equal(groups.length, 1)
    assert.equal(groups[0].title, 'WindTerm · prod')
    const plan = planMod.buildWindtermPlan({
      sessions: dtos,
      quickCommands: [],
      store: {
        bookmarks: [],
        bookmarkGroups: [{ id: 'old', title: 'prod' }],
        quickCommands: []
      },
      passwordSupplied: false
    })
    assert.equal(plan.groups[0].title, 'WindTerm · prod', '不得复用既有组 title')
  })

  it('判重跳过前面的 session 后，分组仍按 windtermUuid 对齐、不产生空分组', () => {
    // 回归：buildGroups(dtos, bookmarks) 若用下标配对，跳过一项后会把书签挂进
    // 别人的分组（sessions[0] 是重复项时，B 的书签会落进 A 的组）。
    const sessions = [
      { uuid: 'A', label: 'A', protocol: 'SSH', target: 'a', port: 22, group: 'gA' },
      { uuid: 'B', label: 'B', protocol: 'SSH', target: 'b', port: 22, group: 'gB' },
      { uuid: 'C', label: 'C', protocol: 'SSH', target: 'c', port: 22, group: 'gC' }
    ]
    let seq = 0
    const plan = planMod.buildWindtermPlan({
      sessions,
      quickCommands: [],
      store: {
        bookmarks: [{
          id: 'old',
          importedFrom: 'windterm',
          windtermUuid: 'A',
          title: 'A',
          host: 'a',
          type: 'ssh',
          port: 22
        }],
        quickCommands: []
      },
      credentialMap: Object.create(null),
      passwordSupplied: false,
      makeId: () => 'n' + (++seq)
    })
    assert.deepEqual(plan.skipped.map(item => item.uuid), ['A'])
    const byUuid = Object.fromEntries(plan.bookmarks.map(b => [b.windtermUuid, b.id]))
    assert.deepEqual(
      plan.groups.map(g => ({ title: g.title, ids: g.bookmarkIds })),
      [
        { title: 'WindTerm · gB', ids: [byUuid.B] },
        { title: 'WindTerm · gC', ids: [byUuid.C] }
      ],
      '分组必须按 uuid 对齐，且不出现 gA 空组'
    )
  })

  it('全部 session 都是重复项时，不产出空分组', () => {
    const plan = planMod.buildWindtermPlan({
      sessions: [{ uuid: 'A', label: 'A', protocol: 'SSH', target: 'a', port: 22, group: 'gA' }],
      quickCommands: [],
      store: {
        bookmarks: [{
          id: 'old',
          importedFrom: 'windterm',
          windtermUuid: 'A',
          title: 'A',
          host: 'a',
          type: 'ssh',
          port: 22
        }],
        quickCommands: []
      },
      credentialMap: Object.create(null),
      passwordSupplied: false
    })
    assert.equal(plan.bookmarks.length, 0)
    assert.deepEqual(plan.groups, [], '没有书签就不该建组')
  })

  it('去重口径：uuid 优先；快速命令 name+command 归一化后相等才算同一条', () => {
    const dto = { uuid: 'u9', label: 'Deploy  Prod', text: 'make\r' }
    assert.equal(dedup.hasWindtermUuid({
      importedFrom: 'windterm', windtermUuid: 'u9'
    }, 'u9'), true)
    assert.equal(dedup.isImportedQuickCommand({
      name: 'deploy prod', commands: [{ command: 'make' }]
    }, dto), true)
    assert.equal(dedup.isImportedQuickCommand({
      name: 'deploy prod', commands: [{ command: 'make install' }]
    }, dto), false)
    // 带来源标记但 uuid 不同：不按 name+command 误挡（避免把重命名项判成重复）
    assert.equal(dedup.isImportedQuickCommand({
      importedFrom: 'windterm',
      windtermUuid: 'other',
      name: 'deploy prod',
      commands: [{ command: 'make' }]
    }, dto), false)
  })

  it('凭据计数：留空主密码时全部计入手工补填', () => {
    const sessions = [{ oneKey: 'u1' }, { oneKey: 'u2' }, {}]
    const totals = cmap.finalizeCredentialTotals({ onekeys: 2 }, Object.create(null), sessions, {
      passwordSupplied: false
    })
    assert.equal(totals.mapped, 0)
    assert.equal(totals.manualFill, 3)
    assert.equal(totals.referenced, 0)
  })
})

describe('审计 · 凭据是否真的写进书签（端到端落库链路）', () => {
  const arg = () => ({
    password: fixture._testPassword,
    fingerprint: fixture._testFingerprint,
    onekeys: fixture.config
  })
  const legacyDeps = () => ({
    vaultStatus: () => ({ ok: true, enabled: false, unlocked: false }),
    withDek: fn => fn(Buffer.alloc(32, 9))
  })
  const sealedDeps = () => ({
    vaultStatus: () => ({ ok: true, enabled: true, unlocked: true }),
    withDek: fn => fn(Buffer.alloc(32, 9))
  })
  const sessionOf = uuid => ([{
    uuid: 's-' + uuid,
    label: 'L',
    protocol: 'SSH',
    target: 'h',
    port: 22,
    group: 'g',
    oneKey: uuid
  }])

  it('legacy：书签必须带上解密出的 password / authType / username', async () => {
    const result = await wc.decryptCredentials(arg(), legacyDeps())
    const map = cmap.buildCredentialMap(result)
    const plan = planMod.buildWindtermPlan({
      sessions: sessionOf('onekey-valid-1'),
      quickCommands: [],
      store: { bookmarks: [], quickCommands: [] },
      credentialMap: map,
      passwordSupplied: true,
      totals: result.totals
    })
    const bookmark = plan.bookmarks[0]
    assert.equal(bookmark._credentialState, 'imported')
    assert.equal(bookmark.username, 'tester1', 'session.user 优先于 target 推测')
    assert.equal(bookmark.password, 'synthetic-secret-one', '解密出的密码必须落到书签')
    assert.equal(bookmark.authType, 'password')
    assert.equal(plan.totals.mapped, 1)

    // 显式 session.user 还要压过 target 里 @ 前的推测账号
    const guessed = planMod.buildWindtermPlan({
      sessions: [{ ...sessionOf('onekey-valid-1')[0], target: 'guess@h' }],
      quickCommands: [],
      store: { bookmarks: [], quickCommands: [] },
      credentialMap: map,
      passwordSupplied: true
    })
    assert.equal(guessed.bookmarks[0].username, 'tester1', '不能留下 guess@h 的推测账号')
  })

  it('sealed：书签必须带 _vault 封套且没有 password 字段', async () => {
    const result = await wc.decryptCredentials(arg(), sealedDeps())
    const map = cmap.buildCredentialMap(result)
    const plan = planMod.buildWindtermPlan({
      sessions: sessionOf('onekey-valid-1'),
      quickCommands: [],
      store: { bookmarks: [], quickCommands: [] },
      credentialMap: map,
      passwordSupplied: true,
      totals: result.totals
    })
    const bookmark = plan.bookmarks[0]
    assert.equal(bookmark._credentialState, 'imported')
    assert.equal(typeof (bookmark._vault && bookmark._vault.data), 'string', '_vault 封套必须落到书签')
    assert.equal(Object.prototype.hasOwnProperty.call(bookmark, 'password'), false)
    assert.equal(plan.totals.sealedCount, 1)
    // 封套是密文，且整份 plan 里不得出现任何明文
    assert.notEqual(bookmark._vault.data, 'synthetic-secret-one')
    assert.equal(JSON.stringify(plan).includes('synthetic-secret-one'), false)
    assert.equal(JSON.stringify(plan).includes(fixture._testPassword), false)
  })

  it('pickPlanItem 只剥 UI 元数据，_vault 是业务字段必须保留', () => {
    const picked = planMod.pickPlanItem({
      id: 'b1',
      title: 'T',
      _checked: true,
      _status: 'add',
      _reason: '',
      _credentialState: 'imported',
      _noteKey: 'windtermCredentialImported',
      _vault: { v: 1, data: 'ciphertext' }
    })
    assert.deepEqual(picked, {
      id: 'b1',
      title: 'T',
      _vault: { v: 1, data: 'ciphertext' }
    })
  })

  it('重复书签不得拿到凭据（跳过项不进 plan.bookmarks）', async () => {
    const result = await wc.decryptCredentials(arg(), legacyDeps())
    const map = cmap.buildCredentialMap(result)
    const plan = planMod.buildWindtermPlan({
      sessions: sessionOf('onekey-valid-1'),
      quickCommands: [],
      store: {
        bookmarks: [{
          id: 'old',
          title: 'L',
          host: 'h',
          type: 'ssh',
          port: 22,
          username: 'root'
        }]
      },
      credentialMap: map,
      passwordSupplied: true
    })
    assert.equal(plan.bookmarks.length, 0)
    assert.equal(plan.skipped[0].reason, 'duplicate')
    assert.equal(JSON.stringify(plan).includes('synthetic-secret-one'), false)
  })
})

describe('审计 · 封套过 dbAction 包装层（sealed 落库闭环）', () => {
  const vb = require('../../app/lib/vault-bookmarks')

  function spyDbAction (state) {
    const seen = []
    const raw = async (dbName, op, ...args) => {
      seen.push({ dbName, op, row: args[0] })
      return args[0]
    }
    const dbAction = vb.wrapDbAction(raw, {
      state: () => state,
      withDek: fn => fn(Buffer.alloc(32, 9))
    })
    return { seen, dbAction }
  }

  it('sealed 书签：_vault 原样透传，不二次封存也不丢，明文仍不存在', async () => {
    const { seen, dbAction } = spyDbAction({ enabled: true, unlocked: true, legacyWrite: false })
    await dbAction('bookmarks', 'insert', {
      id: 'b1',
      title: 'T',
      username: 'tester1',
      authType: 'password',
      _vault: { v: 1, data: 'ciphertext' }
    })
    assert.deepEqual(seen[0].row._vault, { v: 1, data: 'ciphertext' })
    assert.equal(Object.prototype.hasOwnProperty.call(seen[0].row, 'password'), false)
  })

  it('legacy 书签：明文在 Vault 已解锁时被封存，不落明文', async () => {
    const { seen, dbAction } = spyDbAction({ enabled: true, unlocked: true, legacyWrite: false })
    await dbAction('bookmarks', 'insert', {
      id: 'b2',
      title: 'T',
      password: 'synthetic-secret-one',
      authType: 'password'
    })
    assert.equal(Object.prototype.hasOwnProperty.call(seen[0].row, 'password'), false)
    assert.equal(typeof seen[0].row._vault.data, 'string')
    assert.notEqual(seen[0].row._vault.data, 'synthetic-secret-one')
  })

  it('Vault 锁定时带明文的写入必须被拒（不偷偷降级明文）', async () => {
    const { seen, dbAction } = spyDbAction({ enabled: true, unlocked: false, legacyWrite: false })
    await assert.rejects(() => dbAction('bookmarks', 'insert', {
      id: 'b3',
      password: 'synthetic-secret-one'
    }))
    assert.equal(seen.length, 0, '被拒的行不得到达底层 db')
  })
})

describe('审计 · i18n 与静态契约', () => {
  const locales = require('../../app/common/locales-extra')
  const en = locales.en
  const zh = locales.zh_cn
  const usedKeys = [
    'windtermSelectProfiles', 'windtermPreview', 'windtermBack', 'windtermImportEntry',
    'windtermWebDisabled', 'windtermMasterPassword', 'windtermMasterPasswordHelp',
    'windtermCredentialColumn', 'windtermCredentialImported', 'windtermCredentialSealed',
    'windtermCredentialManualFill', 'windtermCredentialUnavailable',
    'windtermCredentialDisabled', 'windtermCredentialEmpty',
    'windtermCredentialNoCredentials', 'windtermCredentialUnsupported',
    'windtermWrongMasterPassword', 'windtermSomeCredentialsFailed',
    'windtermVaultLocked', 'windtermVaultSealedHint', 'windtermVaultLegacyHint',
    'windtermVaultLockedHint', 'windtermCredentialContinueWithout',
    'windtermCredentialResult',
    'bad-base64', 'bad-json', 'decrypt-failed', 'missing-field', 'unsupported-oneKeyType'
  ]

  it('en / zh_cn 的 windterm 词条集合一致且占位符一致', () => {
    const keysOf = obj => Object.keys(obj).filter(k => k.startsWith('windterm') || /^(bad-|decrypt-|missing-|unsupported-)/.test(k)).sort()
    assert.deepEqual(keysOf(en), keysOf(zh))
    for (const key of keysOf(en)) {
      assert.equal(typeof en[key], 'string')
      assert.equal(typeof zh[key], 'string')
      const holders = s => (String(s).match(/\{\w+\}/g) || []).sort()
      assert.deepEqual(holders(en[key]), holders(zh[key]), `${key} 占位符不一致`)
    }
  })

  it('代码里用到的每个 key 在 en / zh_cn 都存在（防驼峰 key 回显）', () => {
    for (const key of usedKeys) {
      assert.equal(Object.prototype.hasOwnProperty.call(en, key), true, `en 缺 ${key}`)
      assert.equal(Object.prototype.hasOwnProperty.call(zh, key), true, `zh_cn 缺 ${key}`)
    }
  })

  it('主进程所有 messageKey / noteKey 都能在 locales 里查到', () => {
    const keys = new Set([
      ...Object.values(wc.MESSAGE_KEYS),
      'windtermCredentialsSealed',
      'windtermCredentialsLegacy',
      'windtermCredentialImported',
      'windtermCredentialDisabled',
      'windtermCredentialEmpty',
      'windtermCredentialManualFill'
    ])
    const missing = [...keys].filter(key => !Object.prototype.hasOwnProperty.call(en, key))
    assert.deepEqual(missing, [], `locales 缺失：${missing.join(', ')}`)
  })

  it('Web 版入口两处都 disabled', () => {
    const toolbar = fs.readFileSync(
      path.join(__dirname, '../../client/components/tree-list/bookmark-toolbar.jsx'), 'utf8'
    )
    const list = fs.readFileSync(
      path.join(__dirname, '../../client/components/quick-commands/quick-commands-list.jsx'), 'utf8'
    )
    assert.match(toolbar, /windtermWebDisabled/)
    assert.match(toolbar, /disabled=\{windtermWebDisabled\}/)
    assert.match(list, /disabled=\{!!\(window\.et && window\.et\.isWebApp\)\}/)
  })

  it('留空主密码时不读 user.config / onekeys.config（读点在 if (entered) 之内）', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../../client/components/windterm-import/windterm-import-modal.jsx'),
      'utf8'
    )
    const guard = src.indexOf('if (entered)')
    const cfg = src.indexOf("resolveWindtermFile(dir, 'userConfig')")
    const onekeys = src.indexOf("resolveWindtermFile(dir, 'onekeys')")
    assert.ok(guard > 0 && cfg > guard && onekeys > guard, '凭据文件读取必须在 if (entered) 之后')
    const ipc = src.indexOf("windtermOp('decryptCredentials'")
    assert.ok(ipc > guard, 'IPC 解密调用必须在 if (entered) 之后')
    // 组件里禁止把主密码写进 store
    assert.equal(/store\.\w*[Pp]assword\s*=/.test(src), false)
    assert.equal(/setPassword\(/.test(src), true)
  })

  it('弹窗卸载与关闭都清空密码 state', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../../client/components/windterm-import/windterm-import-modal.jsx'),
      'utf8'
    )
    const cleanups = src.match(/setPassword\(''\)/g) || []
    assert.ok(cleanups.length >= 3, '卸载/关闭/预览后都要清空')
  })

  it('回滚时恢复快照并对每个 watcher reseed', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../../client/store/windterm-import.js'), 'utf8'
    )
    assert.match(src, /onAbort:\s*rollback/)
    assert.match(src, /reseed/)
    for (const name of ['bookmarks', 'bookmarkGroups', 'quickCommands']) {
      assert.ok(src.includes(`'${name}'`) || src.includes(name), `${name} 必须在 watched 里`)
    }
  })
})
