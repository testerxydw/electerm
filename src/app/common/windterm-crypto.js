/**
 * WindTerm 主密码凭据解密内核（P0 增强 T06）
 *
 * 只实现**公开密码学参数下的互操作**，不含任何 WindTerm 源码：
 *   salt = user.config 里 application.fingerprint 的 UTF-8 原文（base64 形态的字符串，
 *          不做 base64 解码）
 *   PBKDF2-HMAC-SHA3-512 / 100000 / 48B → key = derived[0:32], iv = derived[32:48]
 *   AES-256-CBC 解 onekeys.config[].auth（base64 解码后的字节）→ 明文 JSON
 *
 * 依据：team-lead 本机 Spike（8/8 正例、错误密码 0/8、6 个被引用 UUID 全可解）与
 * WindTerm src/Utility/Cryptographic.cpp:25-28,30-32,73-85 的公开参数。
 *
 * 本文件是纯函数层：零 fs、零 electron、零 store、零日志。所有错误只回枚举 reason，
 * 不携带异常对象、密文、明文或主密码。Buffer 副本尽力清零；JS 字符串在 V8 中不可
 * 物理清零，本层的承诺是「不返回、不缓存、不持久化、不拼进消息」。
 */
const nodeCrypto = require('crypto')
const { zeroKey } = require('./vault-crypto')

/** 与 WindTerm 互操作的固定参数，不提供“自动降级”开关（不猜算法） */
const WINDTERM_KDF = Object.freeze({
  iterations: 100000,
  digest: 'sha3-512',
  derivedLength: 48,
  keyLength: 32,
  ivLength: 16,
  cipher: 'aes-256-cbc'
})

/** authType 的唯一合法自动值；SSOT: src/client/common/constants.js:116-120 与
 * src/app/common/bookmark-zod-schemas.js:64 的三值枚举 ['password','privateKey','profiles']。
 * 首版只会自动写 'password'，不据未确证的 oneKeyType 数值猜 privateKey/profiles。 */
const PASSWORD_AUTH_TYPE = 'password'

const INPUT_REASONS = Object.freeze([
  'no-password',
  'no-fingerprint',
  'no-onekeys',
  'wrong-password',
  'kdf-unavailable',
  'bad-config'
])

const ITEM_REASONS = Object.freeze([
  'bad-base64',
  'bad-json',
  'decrypt-failed',
  'missing-field'
])

// 限制单条与整批输入体量：fingerprint 是 ~88 字符，auth 是 ~200 字符，
// 这里留出宽松余量，同时避免恶意渲染层把大对象塞进同步 PBKDF2 路径。
const MAX_FINGERPRINT_LEN = 4096
const MAX_AUTH_LEN = 16 * 1024
const MAX_UUID_LEN = 512
const MAX_ONEKEYS = 2000

function isText (value, maxLen) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLen
}

function isObject (value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 探测运行时的 sha3-512 原生支持。用 1 轮派生，不碰真实输入。
 * 注意：这里**只**代表原生（OpenSSL）路径，Electron 44 用 BoringSSL，
 * getHashes() 里一个 SHA3 变体都没有，本函数恒 false —— 此时靠下面的纯 JS 回退。
 * @param {object} [cryptoLib] 可注入（单测模拟老版本 Node）
 * @returns {boolean}
 */
function isKdfAvailable (cryptoLib = nodeCrypto) {
  try {
    const out = cryptoLib.pbkdf2Sync(
      Buffer.from('probe', 'utf8'),
      Buffer.from('probe', 'utf8'),
      1,
      WINDTERM_KDF.derivedLength,
      WINDTERM_KDF.digest
    )
    return Buffer.isBuffer(out) && out.length === WINDTERM_KDF.derivedLength
  } catch (e) {
    return false
  }
}

// noble 惰性加载：原生可用时完全不 require，避免主进程启动时白扛一份纯 JS 实现。
// 版本锁在 1.x（package.json 的 ^1.8.0）：2.x 的导出面变了，不能跟着升。
let nobleKdf = null

function loadNobleKdf () {
  if (nobleKdf !== null) {
    return nobleKdf
  }
  try {
    // 用属性取值而不是解构改名：noble 导出名是 sha3_512，下划线不符合本仓 lint
    const sha3Mod = require('@noble/hashes/sha3')
    const hmacMod = require('@noble/hashes/hmac')
    const sha3 = sha3Mod.sha3_512
    const hmac = hmacMod.hmac
    nobleKdf = (typeof sha3 === 'function' && typeof hmac === 'function')
      ? { sha3, hmac }
      : false
  } catch (e) {
    nobleKdf = false
  }
  return nobleKdf
}

/** 纯 JS 回退是否可用 */
function isKdfFallbackAvailable () {
  return loadNobleKdf() !== false
}

/**
 * 原生或纯 JS 回退任一可用即算可用；两者皆无才报 kdf-unavailable。
 * 保持 isKdfAvailable 的原生语义不变（既有契约断言依赖它），组合判定放这里。
 * @param {object} [cryptoLib] 可注入的 crypto（单测模拟 BoringSSL）
 * @param {object} [deps] 仅单测用：disableFallback=true 时视为回退不存在
 */
function hasUsableKdf (cryptoLib = nodeCrypto, deps = {}) {
  if (isKdfAvailable(cryptoLib)) {
    return true
  }
  return deps.disableFallback !== true && isKdfFallbackAvailable()
}

/**
 * 分片让出的时间预算（ms）。单次同步阻塞必须远小于 20ms：
 * 100k 次迭代在这个粒度下会把主进程切成上百个小片，UI/IPC 不会明显卡顿。
 */
const KDF_ASYNC_TICK_MS = 8

/**
 * 纯 JS 的 PBKDF2-HMAC-SHA3-512（回退路径，**自己分片**）。
 *
 * 为什么不用 noble 自带的 `pbkdf2Async`：它的 `nextTick` 是 `async () => {}`，
 * 只让出微任务队列，**不会**让 setImmediate / 定时器 / I/O 跑起来——在 Electron
 * 主进程里仍然是一段 3~5s 的同步阻塞（本仓 spec 用 setInterval 计数实测到 0 tick）。
 * 所以这里按标准 PBKDF2（U1 = PRF(P, S||INT32BE(i))，Ti = U1^…^Uc，xors 后拼块），
 * 每 KDF_ASYNC_TICK_MS 毫秒 `setImmediate` 让出一次，主进程不会被派生卡死。
 *
 * 只用 noble 的公开 API（sha3_512 + hmac），不碰 `_cloneInto` 之类私有方法。
 * @returns {Promise<Uint8Array|null>} 回退不可用时返回 null
 */
async function pbkdf2FallbackAsync (password, salt, iterations, dkLen) {
  const noble = loadNobleKdf()
  if (!noble) {
    return null
  }
  const hLen = noble.sha3.outputLen
  if (!Number.isInteger(dkLen) || dkLen <= 0 || iterations < 1) {
    return null
  }
  const blocks = Math.ceil(dkLen / hLen)
  const dk = new Uint8Array(blocks * hLen)
  // S || INT32BE(i)：每块只改最后 4 字节，前缀复用
  const salted = new Uint8Array(salt.length + 4)
  salted.set(salt, 0)
  const indexView = new DataView(salted.buffer, salted.byteOffset + salt.length, 4)
  const u = new Uint8Array(hLen)
  const t = new Uint8Array(hLen)
  // 每 256 轮看一次表，避免 10 万次 Date.now() 本身成为开销
  const CHECK_EVERY = 256
  let sinceYield = Date.now()
  try {
    for (let block = 1; block <= blocks; block++) {
      indexView.setUint32(0, block, false)
      u.set(noble.hmac(noble.sha3, password, salted))
      t.set(u)
      for (let c = 1; c < iterations; c++) {
        u.set(noble.hmac(noble.sha3, password, u))
        for (let j = 0; j < hLen; j++) {
          t[j] ^= u[j]
        }
        if (c % CHECK_EVERY === 0) {
          const diff = Date.now() - sinceYield
          // diff < 0（时钟回退）时也主动让出，别把控制权锁死
          if (diff >= 0 && diff < KDF_ASYNC_TICK_MS) {
            continue
          }
          await new Promise(resolve => setImmediate(resolve))
          sinceYield = Date.now()
        }
      }
      dk.set(t, (block - 1) * hLen)
    }
    return dk.subarray(0, dkLen).slice()
  } finally {
    // 派生素材尽力清零（JS 里 Promise/闭包无法保证，但至少不留引用）
    u.fill(0)
    t.fill(0)
    dk.fill(0)
    salted.fill(0)
  }
}

/**
 * 派生 key/iv。任何路径都清零主密码 Buffer；派生串不清零则不返回。
 * @returns {{ok:true,key:Buffer,iv:Buffer}|{ok:false,reason:string}}
 */
function deriveKeyIv (password, fingerprint, deps = {}) {
  const cryptoLib = deps.cryptoLib || nodeCrypto
  const wipe = typeof deps.zeroKey === 'function' ? deps.zeroKey : zeroKey
  const pwd = Buffer.from(String(password), 'utf8')
  try {
    const derived = cryptoLib.pbkdf2Sync(
      pwd,
      Buffer.from(String(fingerprint), 'utf8'),
      WINDTERM_KDF.iterations,
      WINDTERM_KDF.derivedLength,
      WINDTERM_KDF.digest
    )
    if (!Buffer.isBuffer(derived) || derived.length !== WINDTERM_KDF.derivedLength) {
      return { ok: false, reason: 'kdf-unavailable' }
    }
    const key = Buffer.from(derived.subarray(0, WINDTERM_KDF.keyLength))
    const iv = Buffer.from(derived.subarray(WINDTERM_KDF.keyLength, WINDTERM_KDF.derivedLength))
    wipe(derived)
    return { ok: true, key, iv }
  } catch (e) {
    // 不把异常 message 外传：它可能被填充了 digest 名或入参片段
    return { ok: false, reason: 'kdf-unavailable' }
  } finally {
    wipe(pwd)
  }
}

/**
 * 异步派生（生产路径）：原生 digest 可用就走原生（同步、最快），
 * 否则走分片异步纯 JS 回退（Electron 44 的 BoringSSL 没有 SHA3）。
 * 任何路径都清零主密码 Buffer；派生串清零后才返回 key/iv。
 * @returns {Promise<{ok:true,key:Buffer,iv:Buffer}|{ok:false,reason:string}>}
 */
async function deriveKeyIvAsync (password, fingerprint, deps = {}) {
  const cryptoLib = deps.cryptoLib || nodeCrypto
  const wipe = typeof deps.zeroKey === 'function' ? deps.zeroKey : zeroKey
  // deps.iterations 仅供单测降低成本（默认恒为 WINDTERM_KDF.iterations）
  const iterations = Number.isInteger(deps.iterations) && deps.iterations > 0
    ? deps.iterations
    : WINDTERM_KDF.iterations
  const pwd = Buffer.from(String(password), 'utf8')
  // fingerprint 不是密钥，但仍按 UTF-8 原文当 salt（不做 base64 解码）
  const salt = Buffer.from(String(fingerprint), 'utf8')
  try {
    let derived = null
    if (deps.forceFallback !== true && isKdfAvailable(cryptoLib)) {
      try {
        derived = cryptoLib.pbkdf2Sync(
          pwd,
          salt,
          iterations,
          WINDTERM_KDF.derivedLength,
          WINDTERM_KDF.digest
        )
      } catch (e) {
        // 探测通过但实际失败：不直接判死，交给回退再试一次
        derived = null
      }
    }
    if (!derived) {
      derived = await pbkdf2FallbackAsync(
        pwd, salt, iterations, WINDTERM_KDF.derivedLength
      )
      if (!derived) {
        return { ok: false, reason: 'kdf-unavailable' }
      }
    }
    if (derived.length !== WINDTERM_KDF.derivedLength) {
      if (typeof derived.fill === 'function') {
        derived.fill(0)
      }
      return { ok: false, reason: 'kdf-unavailable' }
    }
    const key = Buffer.from(derived.subarray(0, WINDTERM_KDF.keyLength))
    const iv = Buffer.from(derived.subarray(WINDTERM_KDF.keyLength, WINDTERM_KDF.derivedLength))
    if (Buffer.isBuffer(derived)) {
      wipe(derived)
    } else {
      // noble 返回 Uint8Array：按 Buffer 记一份给 zeroKey（含注入的 spy），再清原数组
      wipe(Buffer.from(derived))
      derived.fill(0)
    }
    return { ok: true, key, iv }
  } catch (e) {
    // 不把异常 message 外传：它可能被填充了 digest 名或入参片段
    return { ok: false, reason: 'kdf-unavailable' }
  } finally {
    wipe(pwd)
  }
}

/**
 * base64 严格校验：Node 的 Buffer.from(str,'base64') 会静默跳过非法字符。
 * 这里先拒绝非法形态，避免“错误密码”与“坏密文”被混成同一个 reason。
 */
function decodeBase64 (text) {
  if (typeof text !== 'string' || text.length === 0) {
    return null
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    return null
  }
  // 无 padding 的合法 base64 长度可为 4k+2 / 4k+3；只有 4k+1 是铁定非法。
  // 去掉尾部 = 后再判，别把无 padding 密文误伤成 bad-base64。
  if (text.replace(/=+$/, '').length % 4 === 1) {
    return null
  }
  const buf = Buffer.from(text, 'base64')
  return buf.length > 0 ? buf : null
}

/**
 * 单条解密：失败只回枚举 reason，不回密文/明文/异常。
 * @returns {{ok:true,fields:object}|{ok:false,reason:string}}
 */
function decryptOne (key, iv, auth, deps = {}) {
  const cryptoLib = deps.cryptoLib || nodeCrypto
  const bytes = decodeBase64(auth)
  if (!bytes) {
    return { ok: false, reason: 'bad-base64' }
  }
  let plain
  try {
    const decipher = cryptoLib.createDecipheriv(WINDTERM_KDF.cipher, key, iv)
    plain = Buffer.concat([decipher.update(bytes), decipher.final()])
  } catch (e) {
    // 错误密码在 CBC padding 上表现为 final() 抛错；不区分具体异常文本
    return { ok: false, reason: 'decrypt-failed' }
  } finally {
    if (bytes) {
      bytes.fill(0)
    }
  }
  try {
    const parsed = JSON.parse(plain.toString('utf8'))
    if (!isObject(parsed)) {
      return { ok: false, reason: 'bad-json' }
    }
    const hasSession = isObject(parsed.session)
    const hasPassword = Object.prototype.hasOwnProperty.call(parsed, 'Password')
    const hasEnabled = Object.prototype.hasOwnProperty.call(parsed, 'PasswordEnabled')
    if (!hasSession && !hasPassword && !hasEnabled) {
      return { ok: false, reason: 'missing-field' }
    }
    return { ok: true, fields: mapCredentialFields(parsed) }
  } catch (e) {
    return { ok: false, reason: 'bad-json' }
  } finally {
    plain.fill(0)
  }
}

/**
 * 明文 JSON → electerm 书签字段（只映射已确证字段）。
 * - session.user 优先，trim 后为空则不写；
 * - Password 仅当 PasswordEnabled === true 才使用；
 * - PasswordEnabled=false 时不写 password、不写 authType，标 noteKey；
 * - session.oneKeyType 数值枚举未确证，首版只写 'password' 这一种枚举值；
 * - uuidSalt / expect.* / session.oneKey 全部丢弃。
 */
function mapCredentialFields (parsed) {
  const session = isObject(parsed.session) ? parsed.session : {}
  const rawUser = typeof session.user === 'string' ? session.user.trim() : ''
  const passwordEnabled = parsed.PasswordEnabled === true
  const rawPassword = typeof parsed.Password === 'string' ? parsed.Password : ''
  const fields = { passwordEnabled }
  if (rawUser) {
    fields.username = rawUser
  }
  if (passwordEnabled && rawPassword) {
    fields.password = rawPassword
    fields.authType = PASSWORD_AUTH_TYPE
    fields.noteKey = 'windtermCredentialImported'
  } else {
    fields.noteKey = passwordEnabled
      ? 'windtermCredentialEmpty'
      : 'windtermCredentialDisabled'
  }
  return fields
}

/** 空结果基座：所有失败分支都基于它，保证返回形状一致 */
function emptyBase () {
  return { ok: false, items: [], counts: { total: 0, decrypted: 0, failed: 0 } }
}

/** 入参归一：只做形状与上限校验，不做任何密码学运算 */
function prepareInput (input) {
  const arg = isObject(input) ? input : {}
  const password = typeof arg.password === 'string' ? arg.password : ''
  const fingerprint = typeof arg.fingerprint === 'string' ? arg.fingerprint : ''
  const rawOnekeys = Array.isArray(arg.onekeys) ? arg.onekeys : []
  if (!password) {
    return { ok: false, reason: 'no-password' }
  }
  if (!isText(fingerprint, MAX_FINGERPRINT_LEN)) {
    return { ok: false, reason: 'no-fingerprint' }
  }
  if (rawOnekeys.length === 0) {
    return { ok: false, reason: 'no-onekeys' }
  }
  if (rawOnekeys.length > MAX_ONEKEYS) {
    return { ok: false, reason: 'bad-config' }
  }
  const onekeys = []
  for (let i = 0; i < rawOnekeys.length; i++) {
    const row = isObject(rawOnekeys[i]) ? rawOnekeys[i] : {}
    const uuid = isText(row.uuid, MAX_UUID_LEN) ? row.uuid : ''
    const auth = isText(row.auth, MAX_AUTH_LEN) ? row.auth : ''
    onekeys.push({ uuid: uuid || '#' + i, auth })
  }
  return { ok: true, password, fingerprint, onekeys }
}

/** 用已派生的 key/iv 逐条解密；无论成败都清零 key/iv */
function decryptWithKey (derived, onekeys, deps = {}) {
  const wipe = typeof deps.zeroKey === 'function' ? deps.zeroKey : zeroKey
  const items = []
  let decrypted = 0
  let failed = 0
  try {
    for (const row of onekeys) {
      if (!row.auth) {
        failed++
        items.push({ uuid: row.uuid, ok: false, reason: 'missing-field' })
        continue
      }
      const res = decryptOne(derived.key, derived.iv, row.auth, deps)
      if (res.ok) {
        decrypted++
        items.push({ uuid: row.uuid, ok: true, fields: res.fields })
      } else {
        failed++
        // 失败项只有 uuid 与枚举 reason：没有密文、没有部分 JSON、没有异常文本
        items.push({ uuid: row.uuid, ok: false, reason: res.reason })
      }
    }
  } finally {
    wipe(derived.key)
    wipe(derived.iv)
  }
  return { items, counts: { total: onekeys.length, decrypted, failed } }
}

/**
 * 结果归类：一条都没解出时，按失败原因分布区分「主密码错误」与「配置/格式差异」。
 * 判定只依据枚举 reason，不猜字段、不试算法：
 *   - 存在 AES padding 失败（decrypt-failed）→ 密码很可能不对 → 'wrong-password'；
 *   - 否则（全是 bad-base64 / bad-json / missing-field）→ 这些条目连合法密文形态
 *     都不像，多半是「未启用主密码（auth 为明文/空）/ 不同版本字段布局 / 配置损坏」，
 *     三种都无法在本层区分，统一按 'bad-config' 降级手工补填，不误判成密码错。
 *   环境性「运行时不支持算法」已在更早的 hasUsableKdf 用 'kdf-unavailable' 单独拆出。
 */
function classify (base, counts, items) {
  if (counts.decrypted === 0 && counts.failed > 0) {
    // fixture 里同时存在坏 base64 / 非 JSON 条目，不能因为它们把错误口令误判成配置坏。
    const looksLikeWrongPassword = items.some(item => item.reason === 'decrypt-failed')
    return {
      ...base,
      counts,
      items,
      reason: looksLikeWrongPassword ? 'wrong-password' : 'bad-config'
    }
  }
  return { ok: true, counts, items }
}

/**
 * 同步入口。一次派生 key/iv，逐条解密；key/iv 在成功与失败路径都清零。
 *
 * **生产路径请用 decryptOneKeysAsync**：Electron 44 的 BoringSSL 里没有任何 SHA3
 * 变体，同步入口在这种环境只能报 kdf-unavailable（分片异步回退只有 async 版能提供）。
 * 保留同步入口是因为原生环境（系统 Node / 单测）下它最快，且既有契约断言依赖它。
 *
 * @param {{password:string,fingerprint:string,onekeys:Array<{uuid:string,auth:string}>}} input
 * @param {object} [deps] { cryptoLib, zeroKey }（仅单测注入）
 */
function decryptOneKeys (input, deps = {}) {
  const base = emptyBase()
  const prep = prepareInput(input)
  if (!prep.ok) {
    return { ...base, reason: prep.reason }
  }
  if (!hasUsableKdf(deps.cryptoLib || nodeCrypto, deps)) {
    return { ...base, reason: 'kdf-unavailable' }
  }
  const derived = deriveKeyIv(prep.password, prep.fingerprint, deps)
  if (!derived.ok) {
    return { ...base, reason: derived.reason }
  }
  const { items, counts } = decryptWithKey(derived, prep.onekeys, deps)
  return classify(base, counts, items)
}

/**
 * 异步入口（**生产路径**）：原生可用走原生，否则走分片异步纯 JS 回退。
 * 除派生方式外，校验顺序、返回形状、清零纪律与 decryptOneKeys 完全一致。
 * @param {object} [deps] { cryptoLib, zeroKey, forceFallback, iterations }（后两者仅单测用）
 */
async function decryptOneKeysAsync (input, deps = {}) {
  const base = emptyBase()
  const prep = prepareInput(input)
  if (!prep.ok) {
    return { ...base, reason: prep.reason }
  }
  if (!hasUsableKdf(deps.cryptoLib || nodeCrypto, deps)) {
    return { ...base, reason: 'kdf-unavailable' }
  }
  const derived = await deriveKeyIvAsync(prep.password, prep.fingerprint, deps)
  if (!derived.ok) {
    return { ...base, reason: derived.reason }
  }
  const { items, counts } = decryptWithKey(derived, prep.onekeys, deps)
  return classify(base, counts, items)
}

module.exports = {
  WINDTERM_KDF,
  INPUT_REASONS,
  ITEM_REASONS,
  MAX_ONEKEYS,
  PASSWORD_AUTH_TYPE,
  KDF_ASYNC_TICK_MS,
  decodeBase64,
  decryptOne,
  decryptOneKeys,
  decryptOneKeysAsync,
  deriveKeyIv,
  deriveKeyIvAsync,
  hasUsableKdf,
  isKdfAvailable,
  isKdfFallbackAvailable,
  mapCredentialFields,
  pbkdf2FallbackAsync,
  zeroKey
}
