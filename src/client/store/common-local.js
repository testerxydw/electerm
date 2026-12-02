/**
 * store/common.js 的本地 store 方法外提（P2 批次4，A 类）。
 *
 * 从 src/client/store/common.js 外提的本地自有代码（上游基线 6f0ec43c 不存在）：
 * - 右侧面板开关：toggleTransferPanel / toggleMonitorPanel（对齐上游 toggleAIPanel
 *   的 toggle 语义），供底栏（footer-entry.jsx）与左侧图标栏共用；
 * - AI 递交入口 setPendingAiPrompt（含模块级 nonce 计数器 pendingAiSeq）
 *   —— 这三条以 extendCommonLocalApis(Store) 安装器挂载，宿主 installer 末尾
 *   一行调用，挂载时机与外提前同一次 installer 调用内完成；
 * - dropEntryImages(entry)：历史条目被删时把图片字节从内存/磁盘冷层还回去，
 *   宿主 removeAiHistory / deleteChatSession 两处（B 类：就地插在方法体里）继续
 *   调用，所以按具名函数导出而不是塞进安装器。
 *
 * 形态约定：
 * - A 类 = 纯追加（上游基线里没有这段代码）；B 类（对上游方法体的就地改写：
 *   explainWithAi 换实现、removeAiHistory / deleteChatSession / clearChatHistory
 *   里插调用、role 改 buildAiRole、底部面板 tab 复位）逐字留宿主，不迁本文件。
 * - 方法体与外提前逐字一致（原 installer 函数体内 2 空格 = 本文件
 *   extendCommonLocalApis 函数体内 2 空格，零缩进差）。
 * - 段内零闭包依赖：依赖 = 本文件 import + window 全局 + Store 入参，不反依赖
 *   store/common.js（无环）。
 */

import { dropImage } from '../components/ai/ai-image-cache.js'
import { forgetImage } from '../components/ai/ai-image-persist.js'

// 图片本体只活在内存缓存里（历史条目只有 id），条目没了就该把字节还回去：
// 否则一条被删掉的会话会一直占着 buffer，等到 LRU 自己挤出去。
// 每个附件 id 只属于承载它的那一条条目，所以不需要引用计数。
export function dropEntryImages (entry) {
  if (!entry || !Array.isArray(entry.images)) {
    return
  }
  for (const img of entry.images) {
    dropImage(img && img.id)
    // 磁盘冷层同样只归这条条目所有（附件 id 一次性），一起删掉才不占配额
    forgetImage(img && img.id)
  }
}

// "同一段文字连交两次"也要能被面板识别成两次：计数器放在模块级（不是 installer
// 闭包里），这样多一次安装器调用也不会把它重置回 0。
let pendingAiSeq = 0

/**
 * 把 common.js 的本地 Store 方法挂到 Store 原型（宿主 installer 末尾一行调用）。
 * @param {class} Store 宿主 Store 类（src/client/store/store.js）
 * @returns {void}
 */
export function extendCommonLocalApis (Store) {
  // 传输/监控页签开关（对齐 toggleAIPanel 的 toggle 语义），供底栏与左侧图标栏共用
  Store.prototype.toggleTransferPanel = function () {
    const { store } = window
    if (store.rightPanelVisible && store.rightPanelTab === 'transfer') {
      store.rightPanelVisible = false
      return
    }
    store.rightPanelVisible = true
    store.rightPanelTab = 'transfer'
  }

  Store.prototype.toggleMonitorPanel = function () {
    const { store } = window
    if (store.rightPanelVisible && store.rightPanelTab === 'monitor') {
      store.rightPanelVisible = false
      return
    }
    store.rightPanelVisible = true
    store.rightPanelTab = 'monitor'
  }

  // 递交给右侧 AI 面板的一段 prompt（{ text, autoSubmit, source, nonce }）。
  // 为什么是状态而不是"调用方猜延时"：AI 面板是懒加载的，只有切到 AI 页签才挂载。
  // 以前 explainWithAi / askAiAboutSql 用 setTimeout(500) 填词、setTimeout(1200)
  // 提交，面板挂载慢一点这句就丢了，快一点又会拿到还没注册的 refs。现在改成
  // "放进 store，面板拿到它的这次渲染里消费一次"，谁先到都不影响结果。
  Store.prototype.setPendingAiPrompt = function (text, autoSubmit = true, source = null) {
    const { store } = window
    const t = String(text || '')
    if (!t) {
      return
    }
    store.handleOpenAIPanel()
    // 会话 id 必须在递交方就落定，不能指望面板挂载时补：面板的同一次挂载里
    // "建会话"和"消费这句"两个 effect 都会跑，但消费拿到的 currentChatSessionId
    // 还是这一帧的 props（全新档案下是空串），条目就被写进了 '' 会话 —— 既不会
    // 被按会话过滤的历史列表显示，也不会发出请求，用户看到的就是一片空白。
    if (!store.currentChatSessionId) {
      store.startNewChat()
    }
    store.pendingAiPrompt = {
      text: t,
      autoSubmit: !!autoSubmit,
      // 递交方那份只读快照（页签/方言/库表）：面板把它记进历史条目，用于
      // "本会话在说哪张表"的提示。没有来源（用户在输入框里手输）就没有这条提示。
      source: source && source.tabId ? source : null,
      // nonce 让"同一段文字连交两次"也能被面板识别成两次
      nonce: ++pendingAiSeq
    }
  }
}
