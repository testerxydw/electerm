// P2 批次4：store/common.js 的 A 类外提契约（common-local.js）。
//
// 钉三件事：
// 1) 接线：宿主必须 import 安装器并在 installer 尾部调用——批次 2/3 的真实破损就是
//    "方法搬走了、安装器没人调用"，运行时方法为 undefined 而 spec 全绿；
// 2) 唯一性：外提后的方法在"逻辑单元"（宿主 + -local 两个物理文件）里只允许一份
//    定义，宿主里不许留副本；
// 3) 行为零变更：直接 import -local（它只依赖 node 可跑的两个图片模块），用假
//    window.store 跑真函数，断言 toggle 语义与 pendingAiPrompt 的载荷形状。
const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8')

const HOST = read('src/client/store/common.js')
const LOCAL = read('src/client/store/common-local.js')
const UNIT = HOST + '\n' + LOCAL

// -local 用带 .js 的 import 说明符，正是为了能被 node 单测直接 import（本仓库
// 282 处同类先例）；宿主那侧的 extensionless 风格不动，它只被 Vite 打包。
const load = () => import('../../client/store/common-local.js')

const EXTRACTED = ['toggleTransferPanel', 'toggleMonitorPanel', 'setPendingAiPrompt']

/**
 * 在假 window.store 下执行一次被测函数（函数体只读 window.store，无其他全局）。
 * @param {object} store 假 store
 * @param {Function} fn 被测函数
 * @returns {*} fn 的返回值
 */
function withStore (store, fn) {
  const prev = globalThis.window
  globalThis.window = { store }
  try {
    return fn()
  } finally {
    if (prev === undefined) {
      delete globalThis.window
    } else {
      globalThis.window = prev
    }
  }
}

describe('P2 批次4 A 类外提：store/common.js → common-local.js', () => {
  test('-local 导出安装器与 dropEntryImages，且每个方法只有一份定义', () => {
    assert.match(LOCAL, /export function extendCommonLocalApis \(Store\)/,
      '安装器没导出，宿主无法接线')
    assert.match(LOCAL, /export function dropEntryImages \(entry\)/,
      'dropEntryImages 没导出，宿主的两个调用点会拿不到')
    EXTRACTED.forEach(name => {
      const count = LOCAL.split(`Store.prototype.${name} = function`).length - 1
      assert.equal(count, 1, `${name} 在 -local 里的定义数应为 1，实际 ${count}`)
    })
  })

  test('宿主 import 安装器，并在 installer 尾部调用 extendCommonLocalApis(Store)', () => {
    assert.match(
      HOST,
      /import \{ dropEntryImages, extendCommonLocalApis \} from '\.\/common-local\.js'/,
      '宿主没 import 安装器/dropEntryImages'
    )
    assert.match(
      HOST,
      /\n {2}extendCommonLocalApis\(Store\)\n\}/,
      '安装器必须是 installer 的最后一行：挂载时机与外提前同一次 installer 调用内'
    )
  })

  test('逻辑单元里被外提的成员只允许一份定义（宿主必须删干净）', () => {
    EXTRACTED.forEach(name => {
      const total = UNIT.split(`Store.prototype.${name} = function`).length - 1
      assert.equal(total, 1, `${name} 在宿主 + -local 里共出现 ${total} 份定义`)
      assert.ok(
        !HOST.includes(`Store.prototype.${name} = function`),
        `${name} 在宿主里还有副本（外提只做了一半）`
      )
    })
    const dropDefs = UNIT.split('function dropEntryImages (').length - 1
    assert.equal(dropDefs, 1, `dropEntryImages 定义了 ${dropDefs} 份`)
    assert.ok(!HOST.includes('function dropEntryImages ('),
      'dropEntryImages 的定义还在宿主里')
    // nonce 计数器必须只有一处声明，且随方法一起搬走
    const seqDefs = UNIT.split('let pendingAiSeq = 0').length - 1
    assert.equal(seqDefs, 1, `pendingAiSeq 声明了 ${seqDefs} 份`)
    assert.ok(LOCAL.includes('let pendingAiSeq = 0'), 'nonce 计数器没跟着搬')
  })

  test('宿主已清掉只为外提段服务的 import（dropImage / forgetImage 归 -local）', () => {
    assert.ok(!/import \{[^}]*dropImage[^}]*\} from/.test(HOST),
      '宿主还在 import dropImage，说明有代码没搬干净')
    assert.ok(!/import \{[^}]*forgetImage[^}]*\} from/.test(HOST),
      '宿主还在 import forgetImage')
    assert.match(LOCAL, /import \{ dropImage \} from '\.\.\/components\/ai\/ai-image-cache\.js'/)
    assert.match(LOCAL, /import \{ forgetImage \} from '\.\.\/components\/ai\/ai-image-persist\.js'/)
    // 宿主自己仍在用的两个（clearImages / clearPersistedImages）不许一起删掉：
    // clearChatHistory 里的 B 类插入还依赖它们
    assert.match(HOST, /import \{ clearImages \} from '\.\.\/components\/ai\/ai-image-cache'/)
    assert.match(HOST, /import \{ clearPersistedImages \} from '\.\.\/components\/ai\/ai-image-persist'/)
  })
})

describe('P2 批次4 外提后的行为（真函数 + 假 store）', () => {
  test('toggleTransferPanel / toggleMonitorPanel 是 toggle 语义，且互斥写 tab', async () => {
    const { extendCommonLocalApis } = await load()
    class FakeStore {}
    extendCommonLocalApis(FakeStore)
    const proto = FakeStore.prototype
    const store = {
      rightPanelVisible: false,
      rightPanelTab: 'ai'
    }
    withStore(store, () => proto.toggleTransferPanel())
    assert.equal(store.rightPanelVisible, true, '第一次点应打开')
    assert.equal(store.rightPanelTab, 'transfer', '打开时页签应切到 transfer')
    withStore(store, () => proto.toggleTransferPanel())
    assert.equal(store.rightPanelVisible, false, '同页签再点应关闭')

    withStore(store, () => proto.toggleMonitorPanel())
    assert.equal(store.rightPanelVisible, true)
    assert.equal(store.rightPanelTab, 'monitor')

    // 面板开着但停在别的页签：再点 monitor 不是"关闭"，而是切到 monitor
    store.rightPanelTab = 'ai'
    withStore(store, () => proto.toggleMonitorPanel())
    assert.equal(store.rightPanelVisible, true, '停在别的页签时不该关面板')
    assert.equal(store.rightPanelTab, 'monitor')
  })

  test('setPendingAiPrompt 的载荷形状：autoSubmit 布尔化、source 只在有 tabId 时保留', async () => {
    const { extendCommonLocalApis } = await load()
    class FakeStore {}
    extendCommonLocalApis(FakeStore)
    const proto = FakeStore.prototype
    const calls = []
    const store = {
      currentChatSessionId: 'sid-1',
      pendingAiPrompt: null,
      handleOpenAIPanel: () => calls.push('open'),
      startNewChat: () => calls.push('new-chat')
    }
    withStore(store, () => proto.setPendingAiPrompt('解释这句', 0, { tabId: 'db-1', dialect: 'mysql' }))
    assert.deepEqual(calls, ['open'], '没有会话 id 时才该建会话')
    assert.equal(store.pendingAiPrompt.text, '解释这句')
    assert.equal(store.pendingAiPrompt.autoSubmit, false, 'autoSubmit 必须布尔化')
    assert.deepEqual(store.pendingAiPrompt.source, { tabId: 'db-1', dialect: 'mysql' })

    withStore(store, () => proto.setPendingAiPrompt('再来一句', true, { dialect: 'mysql' }))
    assert.equal(store.pendingAiPrompt.autoSubmit, true)
    assert.equal(store.pendingAiPrompt.source, null, '没有 tabId 的来源快照不得留在载荷里')

    const n1 = store.pendingAiPrompt.nonce
    withStore(store, () => proto.setPendingAiPrompt('第三句'))
    assert.equal(store.pendingAiPrompt.nonce, n1 + 1, 'nonce 必须逐次自增（同一段文字连交两次要能区分）')
  })

  test('setPendingAiPrompt 空文本什么都不做；无会话 id 时先落定会话', async () => {
    const { extendCommonLocalApis } = await load()
    class FakeStore {}
    extendCommonLocalApis(FakeStore)
    const proto = FakeStore.prototype
    const calls = []
    const store = {
      currentChatSessionId: '',
      pendingAiPrompt: null,
      handleOpenAIPanel: () => calls.push('open'),
      startNewChat: () => {
        calls.push('new-chat')
        store.currentChatSessionId = 'sid-new'
      }
    }
    withStore(store, () => proto.setPendingAiPrompt(''))
    assert.equal(store.pendingAiPrompt, null, '空文本不该递交')
    assert.deepEqual(calls, [], '空文本连面板都不该打开')

    withStore(store, () => proto.setPendingAiPrompt('有内容'))
    assert.deepEqual(calls, ['open', 'new-chat'], '无会话 id 时应先建会话再递交')
    assert.equal(store.currentChatSessionId, 'sid-new')
  })

  test('nonce 计数器在模块级：重新安装一次不会把它重置（不是 installer 闭包）', async () => {
    const { extendCommonLocalApis } = await load()
    class A {}
    class B {}
    extendCommonLocalApis(A)
    extendCommonLocalApis(B)
    const store = {
      currentChatSessionId: 'sid',
      pendingAiPrompt: null,
      handleOpenAIPanel: () => {},
      startNewChat: () => {}
    }
    withStore(store, () => A.prototype.setPendingAiPrompt('a'))
    const afterA = store.pendingAiPrompt.nonce
    withStore(store, () => B.prototype.setPendingAiPrompt('b'))
    assert.equal(store.pendingAiPrompt.nonce, afterA + 1,
      '第二次安装把计数器重置了：两次递交会拿到同一个 nonce')
  })

  test('dropEntryImages 只释放本条目持有的图片（内存层真的被删掉）', async () => {
    const { dropEntryImages } = await load()
    const { putImage, resolveImage, clearImages } = await import(
      '../../client/components/ai/ai-image-cache.js'
    )
    clearImages()
    putImage({ id: 'img-keep', dataUrl: 'data:image/png;base64,AAAA' })
    putImage({ id: 'img-drop', dataUrl: 'data:image/png;base64,BBBB' })
    assert.ok(resolveImage('img-drop'), '前置条件：图片应先在缓存里')

    dropEntryImages({ images: [{ id: 'img-drop' }] })
    assert.equal(resolveImage('img-drop'), null, '被删条目的图片没从内存层释放')
    assert.ok(resolveImage('img-keep'), '不该动别的条目持有的图片')

    // 边界：没有 entry / 没有 images / images 不是数组，都不能抛
    assert.doesNotThrow(() => dropEntryImages(null))
    assert.doesNotThrow(() => dropEntryImages({}))
    assert.doesNotThrow(() => dropEntryImages({ images: 'nope' }))
    clearImages()
  })
})
