const { test } = require('node:test')
const assert = require('node:assert/strict')
const { once, EventEmitter } = require('node:events')
const { registerHooks } = require('node:module')

// bookmark.js 是本地 fork 文件, 整条依赖链里有:
//   - 不带扩展名的 import (node ESM loader 不认)
//   - .jsx UI 组件 (JSX 语法 node loader 不认)
//   - .png / .styl 静态资源 (node loader 不认)
// 注册一个通用 hook 把所有这些 stub 掉, 让动态 import 能走通.
// 注意: 特定模块 stub 必须放在 ../common/ 扩展名补齐之前, 否则会被抢先匹配.
const STUB_BOOKMARK_HOOK = registerHooks({
  resolve (specifier, context, nextResolve) {
    // constants.js 有 PNG import + window 引用 → 直接 stub 整个模块
    if (specifier === '../common/constants' || specifier === '../common/constants.js') {
      return { url: 'data:text/javascript,export const settingMap={bookmarks:"bookmarks"}', shortCircuit: true }
    }
    // message.jsx: 本地 bookmark.js 用, 有 JSX 语法
    if (specifier === '../components/common/message') {
      return { url: 'data:text/javascript,export default {error(){},success(){},info(){}}', shortCircuit: true }
    }
    // 给 ../common/* 自动补 .js 扩展名 (本地 fork 老写法)
    if (specifier.startsWith('../common/') && !specifier.endsWith('.js')) {
      return nextResolve(specifier + '.js', context)
    }
    // 静态资源 → stub 防止 node loader 抛 MIME 错误
    if (specifier.endsWith('.png') || specifier.endsWith('.styl') || specifier.endsWith('.css')) {
      return { url: 'data:text/javascript,export default ""', shortCircuit: true }
    }
    return nextResolve(specifier, context)
  }
})

test('tab subscriptions receive only public fields and close tabs in their own window', async t => {
  const closed = new EventEmitter()
  global.window = { et: { isWin: true }, store: { delTab: id => closed.emit('close', id) } }
  t.after(() => { delete global.window })
  const { publishTabEvent, widgetTabChannel } = await import('../../client/common/widget-tab-events.js')
  const channel = widgetTabChannel()
  t.after(() => channel.dispose())
  const tab = {
    id: '1',
    title: 'Example',
    type: 'rdp',
    status: 'processing',
    nativeRdp: true,
    port: 3389,
    isPinned: false,
    password: 'secret',
    privateKey: 'secret',
    setEnv: 'TOKEN=secret',
    url: 'https://example.test/?token=secret',
    connectionHoppings: [{ password: 'secret' }],
    unknownField: 'secret',
    options: { token: 'secret' }
  }
  publishTabEvent('tabOpen', tab)
  let port
  channel.connect({
    contentWindow: {
      postMessage: (data, origin, ports) => { port = ports[0] }
    }
  })
  const [opened] = await once(port, 'message')
  assert.equal(opened.event, 'tabOpen')
  assert.deepEqual(opened.tab, {
    id: '1', title: 'Example', type: 'rdp', status: 'processing', port: 3389, isPinned: false, nativeRdp: true
  })
  publishTabEvent('tabStatusChange', { id: '2', host: 'host', username: 'sam', cipher: ['aes256-ctr'], color: { token: 'secret' } })
  const [updated] = await once(port, 'message')
  assert.equal(updated.event, 'tabStatusChange')
  assert.deepEqual(updated.tab, {
    id: '2', title: '', type: 'ssh', status: '', host: 'host', username: 'sam', cipher: ['aes256-ctr']
  })
  publishTabEvent('tabOpen', { id: '3', type: 'serial', path: 'COM3', baudRate: 9600, xon: false })
  const [serial] = await once(port, 'message')
  assert.deepEqual(serial.tab, {
    id: '3', title: '', status: '', type: 'serial', path: 'COM3', baudRate: 9600, xon: false
  })
  window.et.isWebApp = true
  publishTabEvent('tabStatusChange', { ...tab, status: 'success' })
  const [embedded] = await once(port, 'message')
  assert.equal(embedded.tab.nativeRdp, false)
  port.postMessage({ method: 'closeTab', id: opened.tab.id })
  assert.deepEqual(await once(closed, 'close'), ['1'])
})

test('bookmark selections emit an event for each opened tab with its picker context', { timeout: 3000 }, async t => {
  // bookmark.js 顶层就访问 window.translate → 必须在 import 前设好 window,
  // 后面再用同一个对象替换 store 字段即可 (ESM 模块的 window 引用会跟随更新)
  const fakeWindow = { translate: (s) => s, store: null }
  global.window = fakeWindow
  t.after(() => { delete global.window })
  const { default: addBookmarkMethods } = await import('../../client/store/bookmark.js')
  const { widgetTabChannel } = await import('../../client/common/widget-tab-events.js')
  class Store {
    onSelectBookmark (id) {
      if (id !== 'missing') return 'tab-' + id
    }
  }
  addBookmarkMethods(Store)
  const store = new Store()
  fakeWindow.store = store
  const channel = widgetTabChannel()
  t.after(() => channel.dispose())
  let port
  channel.connect({ contentWindow: { postMessage: (_, origin, ports) => { port = ports[0] } } })

  const panel = { id: 'menu', type: 'addTabMenu' }
  store.openBookmarks(['a', 'missing', 'b'], panel)
  store.openBookmarks(['c', 'd'])
  for (const bookmarkId of ['a', 'b', 'c', 'd']) {
    const [event] = await once(port, 'message')
    assert.deepEqual(event, {
      event: 'bookmarkOpen',
      detail: { bookmarkId, tabId: 'tab-' + bookmarkId, panel: ['a', 'b'].includes(bookmarkId) ? panel : undefined }
    })
  }
})

test('widget events can dismiss only a live panel instance', { timeout: 3000 }, async t => {
  const { publishWidgetEvent, registerWidgetPanel, widgetTabChannel } = await import('../../client/common/widget-tab-events.js')
  const channel = widgetTabChannel()
  t.after(() => channel.dispose())
  let port
  channel.connect({ contentWindow: { postMessage: (_, origin, ports) => { port = ports[0] } } })
  const closed = []
  const unmount = registerWidgetPanel('first', () => closed.push('first'))
  const detail = { panel: { id: 'first', type: 'palette' } }
  publishWidgetEvent('itemOpen', detail)
  const [event] = await once(port, 'message')
  assert.deepEqual(event, { event: 'itemOpen', detail })
  unmount()
  const dismissed = new EventEmitter()
  t.after(registerWidgetPanel('next', () => dismissed.emit('closed')))
  port.postMessage({ method: 'closePanel', id: event.detail.panel.id })
  port.postMessage({ method: 'closePanel', id: 'next' })
  await once(dismissed, 'closed')
  assert.deepEqual(closed, [])
})
