const { describe, it, before } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

let dedup

before(async () => {
  dedup = await import('../../client/common/quick-command-dedup.js')
})

function command (name, value, extra = {}) {
  return {
    id: 'qm-' + name,
    name,
    commands: [{ type: 'command', command: value, ...extra }]
  }
}

describe('快速命令语义判重', () => {
  it('name 与完整命令序列都相同才算重复，delay 不参与', () => {
    const a = command('Deploy', 'make  install', { delay: 100 })
    const b = command('  deploy ', 'MAKE INSTALL', { delay: 5000 })
    assert.equal(dedup.isSameQuickCommand(a, b), true)
    assert.equal(dedup.isSameQuickCommand(a, command('Other', 'make install')), false)
    assert.equal(dedup.isSameQuickCommand(a, command('Deploy', 'make clean')), false)
  })

  it('后续步骤不同不能判成重复', () => {
    const a = {
      name: 'Release',
      commands: [
        { command: 'make' },
        { command: 'make install' },
        { command: 'make publish' }
      ]
    }
    const b = {
      name: 'release',
      commands: [
        { command: 'make' },
        { command: 'make install' },
        { command: 'make test' }
      ]
    }
    assert.equal(dedup.isSameQuickCommand(a, b), false)
  })

  it('command 与 prompt 的 enter 参与判重', () => {
    assert.equal(dedup.isSameQuickCommand(
      command('Input', 'whoami', { enter: true }),
      command('Input', 'whoami', { enter: false })
    ), false)
    assert.equal(dedup.isSameQuickCommand(
      { name: 'Login', commands: [{ type: 'prompt', text: 'Password', enter: true }] },
      { name: 'Login', commands: [{ type: 'prompt', text: 'Password', enter: false }] }
    ), false)
  })

  it('旧 inputOnly 与显式 enter 按真实执行语义归一', () => {
    const legacy = { name: 'Input', command: 'whoami', inputOnly: true }
    const current = command('Input', 'whoami', { enter: false })
    assert.equal(dedup.isSameQuickCommand(legacy, current), true)
    assert.equal(dedup.isSameQuickCommand(legacy, command('Input', 'whoami')), false)
    assert.equal(dedup.isSameQuickCommand(
      { name: 'Legacy', command: 'pwd' },
      command('Legacy', 'pwd')
    ), true)
  })

  it('key、wait、prompt 的载荷与默认值参与判重', () => {
    assert.equal(dedup.isSameQuickCommand(
      { name: 'Keys', commands: [{ type: 'key', key: 'Ctrl+C' }] },
      { name: 'Keys', commands: [{ type: 'key', key: 'Ctrl+C', repeat: 1, delay: 900 }] }
    ), true)
    assert.equal(dedup.isSameQuickCommand(
      { name: 'Keys', commands: [{ type: 'key', key: 'Ctrl+C', repeat: 2 }] },
      { name: 'Keys', commands: [{ type: 'key', key: 'Ctrl+C', repeat: 3 }] }
    ), false)
    assert.equal(dedup.isSameQuickCommand(
      { name: 'Wait', commands: [{ type: 'wait', text: 'Ready' }] },
      { name: 'Wait', commands: [{ type: 'wait', text: 'Ready', timeout: 10 }] }
    ), true)
    assert.equal(dedup.isSameQuickCommand(
      { name: 'Prompt', commands: [{ type: 'prompt', text: 'Password', hidden: true }] },
      { name: 'Prompt', commands: [{ type: 'prompt', text: 'Password', hidden: false }] }
    ), false)
  })

  it('空 name 或空步骤序列放行，不按 title 退化判重', () => {
    assert.equal(dedup.quickCommandConnKey(command('', 'pwd')), '')
    assert.equal(dedup.quickCommandConnKey({ name: 'Empty', commands: [] }), '')
    assert.equal(dedup.isSameQuickCommand(
      { name: 'Empty', commands: [] },
      { name: 'Empty', commands: [] }
    ), false)
  })

  it('来源幂等键优先；通用导入仍可识别已导入项的语义重复', () => {
    const item = { name: 'Renamed', commands: [{ command: 'other' }], importedFrom: 'windterm' }
    assert.equal(dedup.isImportedQuickCommand(item, {
      label: 'Original',
      text: 'pwd',
      isSameSource: existing => existing === item
    }), true)
    assert.equal(dedup.isImportedQuickCommand(item, { label: 'Renamed', text: 'other' }), true)
  })

  it('存量分组保持组内顺序，徽标统计多出的条数', () => {
    const first = command('Deploy', 'make', { delay: 1 })
    const second = command('deploy', 'make', { delay: 2 })
    const third = command('DEPLOY', 'make', { delay: 3 })
    const other = command('Deploy', 'make clean')
    const groups = dedup.groupDuplicateQuickCommands([first, other, second, third])
    assert.equal(groups.length, 1)
    assert.deepEqual(groups[0].items, [first, second, third])
    assert.equal(dedup.countDuplicateQuickCommands([first, other, second, third]), 2)
    assert.deepEqual(dedup.findDuplicateQuickCommands(first, [first, second, third], first.id), [second, third])
  })

  it('描述覆盖 command 与非 command 首步骤', () => {
    assert.equal(dedup.describeQuickCommand(command('Deploy', 'make')), 'Deploy · make')
    assert.equal(dedup.describeQuickCommand({
      name: 'Stop', commands: [{ type: 'key', key: 'Ctrl+C' }]
    }), 'Stop · [Ctrl+C]')
  })
})

describe('通用 JSON 导入去重', () => {
  it('同时排除存量 id 重复、存量语义重复与批内重复', () => {
    const sameId = { ...command('Changed', 'clean'), id: 'same-id' }
    const existing = [sameId, command('Deploy', 'make')]
    const semantic = command(' deploy ', 'MAKE', { delay: 999 })
    const batchDuplicate = { ...command('New', 'pwd'), id: 'batch-1' }
    const batchFresh = { ...command('New', 'pwd', { delay: 5 }), id: 'batch-2' }
    const result = dedup.pickNewQuickCommands([
      { ...command('Changed', 'test'), id: 'same-id' },
      semantic,
      batchDuplicate,
      batchFresh
    ], existing)
    assert.deepEqual(result.fresh, [batchDuplicate])
    assert.deepEqual(result.skipped.map(item => item.name), ['Changed', ' deploy ', 'New'])
  })

  it('没有 id 的合法条目不会被 undefined id 误判为重复', () => {
    const a = command('A', 'pwd')
    const b = command('B', 'ls')
    delete a.id
    delete b.id
    assert.deepEqual(dedup.pickNewQuickCommands([a, b], []).fresh, [a, b])
  })
})

describe('快速命令去重接入契约', () => {
  const root = path.resolve(__dirname, '../../..')
  const read = file => fs.readFileSync(path.join(root, file), 'utf8')

  it('通用导入与列表入口已接到同一判重模块', () => {
    const transport = read('src/client/components/quick-commands/quick-command-transport-mod.jsx')
    assert.match(transport, /pickNewQuickCommands\(arr, state\)/)
    assert.match(transport, /quickCommandDuplicatesSkipped/)
    const list = read('src/client/components/quick-commands/quick-commands-list.jsx')
    assert.match(list, /countDuplicateQuickCommands\(store\.quickCommands\)/)
    assert.match(list, /<DuplicateQuickCommandsModal/)
  })

  it('存量清理默认留第一条，删除复用现有批量删除通道', () => {
    const modal = read('src/client/components/quick-commands/duplicate-quick-commands-modal.jsx')
    assert.match(modal, /index > 0/)
    assert.match(modal, /store\.onDelItem\(it, settingMap\.quickCommands\)/)
    assert.match(modal, /store\.delItems\(selected, settingMap\.quickCommands\)/)
  })

  it('中英文文案齐全，跳过提示占位符一致', () => {
    const locales = require('../../app/common/locales-extra')
    const keys = [
      'dupQuickCommands',
      'dupQuickCommandKeepTip',
      'dupQuickCommandEditTip',
      'noDuplicateQuickCommands',
      'quickCommandDuplicatesSkipped'
    ]
    for (const key of keys) {
      assert.equal(typeof locales.en[key], 'string', key)
      assert.equal(typeof locales.zh_cn[key], 'string', key)
    }
    assert.match(locales.en.quickCommandDuplicatesSkipped, /\{count\}/)
    assert.match(locales.zh_cn.quickCommandDuplicatesSkipped, /\{count\}/)
  })
})
