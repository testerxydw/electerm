/**
 * init-state 的本地纯追加键（A 类）。
 *
 * 从 init-state.js 外提出来，判据：这些键在上游基线（6f0ec43c）里全部不存在，
 * 语义是「只新增键、不改上游已有键的值」（纯追加型）。init-state.js 在返回
 * 对象末尾统一 spread 一次：
 *
 *   return {
 *     ...上游键...
 *     moveItemIsGroup: false,
 *     ...getLocalInitState(ls)
 *   }
 *
 * 注意两点：
 * - B 类（对上游已有键的值篡改：resizeTrigger 删除 / rightPanelTab 'ai' /
 *   rightPanelPinned 三元改写 / _rightPanelWidth 308 / _leftSidePanelWidth 236）
 *   不是纯追加，不进本文件，逐字留在 init-state.js —— 契约 spec
 *   （init-state-local-contract.spec.js）两边都锁。
 * - `ls` 走参数注入而不是自己 import safe-local-storage：init-state.js 已经
 *   import 过一份并直接使用，这里再引一份会让「从哪里读 localStorage」出现
 *   两个真相；跟随调用方传入，本模块保持零 import。
 */

/**
 * 构造本地纯追加键的初始状态对象。
 * @param {object} ls safe-local-storage 模块命名空间（由 init-state.js 注入）
 * @returns {object} A 类键 → 初始值
 */
export default (ls) => {
  // 分屏分界线比例 (S2-4 / #4549)：按布局各存一份，切换布局后各自的拖拽结果还在
  const splitRatios = ls.getItemJSON('splitRatios', {})
  return {
    // 关掉的 tab 快照栈（右键"重新打开已关闭的页签"弹栈重开）。只存可重建的
    // 连接字段，运行时字段在关那一刻就被剪掉；栈顶封顶，防止连关/批量关膨胀。
    closedTabs: [],
    // config 快照缓存版本：任何配置写入都必须 +1（setConfig / initApp）
    _configVersion: 0,
    splitRatios,
    // 会话顶栏数据 (key=tabId): ssh2 算法 / shell 信息 / 流量等, 见 common/session-bar-data.js
    sessionInfoMap: {},

    // 会话录制状态 (key=tabId): { path, startTime, width, height }, 见 store/session.js toggleSessionRecord
    recState: {},

    // G1 广播输入（设计 §14.2）：同一时刻只有一个主控，targets 为快照
    // { on, sourceTabId, targets: [{tabId,title,host,isProduction}], blocked }
    broadcast: {
      on: false,
      sourceTabId: '',
      targets: [],
      blocked: null
    },
    broadcastPickerOpen: false,
    // 打开广播弹层时的默认档：continuous（顶栏/右键/快捷键） / once（底栏入口）
    broadcastPickerMode: 'continuous',
    // SEC-13（T04）：本次 run 读过外部工具结果后置 true，面板渲染常驻提示条；
    // run 结束（settle/stop）归 false，不跨轮。server/tool 取最近一次外部
    // 结果的来源，供提示条展示；aiMcpTaintLog 是对象字段审计日志（截断在
    // agent.js 写入侧），断言对象字段（runId/server/tool），不做文本包含断言
    agentTainted: false,
    agentTaintedServer: '',
    agentTaintedTool: '',
    aiMcpTaintLog: [],
    // 外部 MCP 工具（设计 P0-1）。工具集与反查元数据都缓存在这里：
    // - mcpExternalTools：已并入 runTools 的 openaiTools（前缀 mcp__）
    // - mcpExternalToolMeta：alias → { serverId, originalName, annotations,
    //   needsApproval, degraded, degradationNotes }，供审批与徽章读取
    // - mcpServerStates：每台 server 的状态徽章
    // （曾有 mcpToolsFetchedAt 时间戳，是只写不读的死字段，随 T03/F6 三点同删；
    // 门面没有 stale 缓存语义，不要在没有读取方之前把它加回来）
    mcpExternalTools: [],
    mcpExternalToolMeta: {},
    mcpServerStates: [],
    // 外部（终端 / 数据库页）递交给 AI 面板的一句话：{ text, autoSubmit, source, nonce }
    // 面板消费后置空，见 store/common.js 的 setPendingAiPrompt
    pendingAiPrompt: null,
    // 右面板「监控」页的资源采集：默认关闭，用户手动开启后才采集
    rightPanelMonitor: false,
    // G8 审计中心开关。必须在这里声明（不能让它只由 openAuditCenter 首次写入时
    // 动态产生）：状态形状要有唯一真源，且 local-boot-registry.jsx 的 LocalModals
    // 靠 auto 追踪这个键 —— 声明的初值 false 与「未定义」在追踪上等价，但形状不同。
    showAuditCenter: false,
    showWindtermImportModal: false,
    // 多选批量移动: 非空且 length>1 时 move modal 按批量处理
    moveItemIds: []
  }
}
