const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')

const ROOT = path.resolve(__dirname, '../../..')
const CREDENTIAL_PATH = path.join(ROOT, 'src/client/common/ai-credential.js')
const CONTROLLER_PATH = path.join(ROOT, 'src/app/lib/user-config-controller.js')
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8')

function loadController (savedConfig) {
  const updates = []
  const stateUpdates = []
  const stubs = {
    './db': {
      dbAction: async (...args) => {
        updates.push(args)
        return 'saved'
      }
    },
    '../common/constants': {
      userConfigId: 'userConfig',
      userNoEncryptConfigId: 'userNoEncryptConfig'
    },
    './get-config': {
      getDbConfig: async () => ({ ...savedConfig })
    },
    './glob-state': {
      get: () => ({}),
      set: (...args) => stateUpdates.push(args)
    },
    '../common/log': {
      setDebugMode: () => {}
    }
  }
  const originalLoad = Module._load
  delete require.cache[CONTROLLER_PATH]
  let controller
  Module._load = function (request, parent, isMain) {
    if (
      parent && parent.filename === CONTROLLER_PATH &&
      Object.prototype.hasOwnProperty.call(stubs, request)
    ) {
      return stubs[request]
    }
    return originalLoad.call(this, request, parent, isMain)
  }
  try {
    controller = require(CONTROLLER_PATH)
  } finally {
    Module._load = originalLoad
    delete require.cache[CONTROLLER_PATH]
  }
  return { saveUserConfig: controller.saveUserConfig, updates, stateUpdates }
}

describe('AI 表单凭据保护', () => {
  it('留空、纯空白或 undefined 都保留旧 Key，且不改原对象', async () => {
    const { preserveAIKey } = await import(CREDENTIAL_PATH)
    for (const apiKeyAI of ['', '   ', '\t\n', undefined, null]) {
      const values = { nameAI: 'new name', apiKeyAI }
      const next = preserveAIKey(values, { apiKeyAI: 'old-key' })
      assert.equal(next.apiKeyAI, 'old-key')
      assert.equal(next.nameAI, 'new name')
      assert.equal(values.apiKeyAI, apiKeyAI)
      assert.notEqual(next, values)
    }
  })

  it('新 Key 优先；没有旧 Key 时不凭空补值', async () => {
    const { preserveAIKey } = await import(CREDENTIAL_PATH)
    assert.equal(
      preserveAIKey({ apiKeyAI: 'new-key' }, { apiKeyAI: 'old-key' }).apiKeyAI,
      'new-key'
    )
    assert.equal(preserveAIKey({ apiKeyAI: '' }, {}).apiKeyAI, '')
    assert.equal(preserveAIKey({}, { apiKeyAI: '   ' }).apiKeyAI, undefined)
  })

  it('保存使用保留后的同一份值，且不再把完整凭据写进配置历史', () => {
    const form = read('src/client/components/ai/ai-config.jsx')
    assert.match(form, /function withPreservedKey \(values\)/)
    assert.match(form, /onSubmit\(withPreservedKey\(values\), applyOnSave\.current\)/)
    assert.doesNotMatch(form, /addHistoryItem\(STORAGE_KEY_CONFIG/)
    assert.doesNotMatch(form, /ai_config_history/)
    assert.match(form, /return configured && isAICredentialMissing\(v\)/)
  })

  it('只有端点、协议路径和鉴权头都没变时才保留旧 Key', () => {
    const form = read('src/client/components/ai/ai-config.jsx')
    assert.match(form, /normalizeAIBaseURL\(previous\.baseURLAI\) === normalizeAIBaseURL\(baseURLAI\)/)
    assert.match(form, /previous\.apiPathAI === apiPathAI/)
    assert.match(form, /previous\.authHeaderNameAI === authHeaderNameAI/)
    assert.match(form, /return credentialTargetUnchanged\s*\? preserveAIKey\(values, initialValues\)\s*: \{ \.\.\.values \}/)
  })
})

describe('主进程配置保存忽略 undefined', () => {
  it('undefined 不覆盖已存 Key，也不进入全局状态', async () => {
    const { saveUserConfig, updates, stateUpdates } = loadController({
      apiKeyAI: 'old-key',
      modelAI: 'old-model'
    })
    const input = { apiKeyAI: undefined, nameAI: 'new name' }
    assert.equal(await saveUserConfig(input), 'saved')
    assert.equal(updates.length, 1)
    const document = updates[0][3]
    assert.equal(document.apiKeyAI, 'old-key')
    assert.equal(document.nameAI, 'new name')
    assert.equal(document.modelAI, 'old-model')
    assert.equal(Object.prototype.hasOwnProperty.call(document, 'apiKeyAI'), true)
    assert.equal(Object.prototype.hasOwnProperty.call(stateUpdates[0][1], 'apiKeyAI'), false)
    assert.equal(input.apiKeyAI, undefined, '保存入口不应再反向改写调用方对象')
  })

  it('显式空字符串和 null 仍是有效值，可以清空字段', async () => {
    for (const value of ['', null]) {
      const { saveUserConfig, updates } = loadController({ apiKeyAI: 'old-key' })
      await saveUserConfig({ apiKeyAI: value })
      assert.equal(updates[0][3].apiKeyAI, value)
    }
  })

  it('undefined 的非加密字段也不会触发额外写入', async () => {
    const { saveUserConfig, updates } = loadController({ apiKeyAI: 'old-key' })
    await saveUserConfig({ allowMultiInstance: undefined })
    assert.equal(updates.length, 1)
    assert.equal(updates[0][2]._id, 'userConfig')
  })
})

describe('远程 AI 缺 Key 时主动打开设置', () => {
  it('远端地址的空、空白或非字符串 Key 都判为缺失', async () => {
    const { isAICredentialMissing } = await import(CREDENTIAL_PATH)
    for (const apiKeyAI of ['', '   ', '\t\n', undefined, null, 0]) {
      assert.equal(
        isAICredentialMissing({ baseURLAI: 'https://api.example.com/v1', apiKeyAI }),
        true
      )
    }
    assert.equal(isAICredentialMissing({
      baseURLAI: 'https://api.example.com/v1',
      apiKeyAI: 'valid-key'
    }), false)
  })

  it('四类环回地址允许无 Key，伪装环回仍判为缺失', async () => {
    const { isAICredentialMissing } = await import(CREDENTIAL_PATH)
    for (const baseURLAI of [
      'http://localhost:11434/v1',
      'http://127.0.0.1:1234/v1',
      'http://0.0.0.0:8080/v1',
      'http://[::1]:8080/v1'
    ]) {
      assert.equal(isAICredentialMissing({ baseURLAI, apiKeyAI: '' }), false, baseURLAI)
    }
    for (const baseURLAI of [
      'http://127.0.0.1.evil.com/v1',
      'http://localhost.evil.com/v1',
      'http://127.0.0.1:8080@evil.com/v1',
      'http://[::1]:8080@evil.com/v1',
      'http://::1/v1'
    ]) {
      assert.equal(isAICredentialMissing({ baseURLAI, apiKeyAI: '' }), true, baseURLAI)
    }
  })

  it('store 的缺失判定包含当前配置的远程凭据检查', () => {
    const store = read('src/client/store/ai-configs.js')
    const start = store.indexOf('Store.prototype.aiConfigMissing = function')
    assert.ok(start > -1)
    const end = store.indexOf('\n  }', start)
    assert.ok(end > start)
    const method = store.slice(start, end)
    assert.match(method, /isAIConfigMissing\(window\.store\.activeAIConfig\)/)
  })

  it('终端建议打开设置后立即返回，不再发送必然失败的请求', () => {
    const terminal = read('src/client/components/terminal/terminal-command-dropdown.jsx')
    const start = terminal.indexOf('getAiSuggestions = async')
    const end = terminal.indexOf('openSuggestions =', start)
    assert.ok(start > -1 && end > start)
    const method = terminal.slice(start, end)
    assert.match(method, /if \(window\.store\.aiConfigMissing\(\)\) \{\s*window\.store\.toggleAIConfig\(\)\s*return\s*\}/)
  })
})
