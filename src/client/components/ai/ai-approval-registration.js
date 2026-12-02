/**
 * T04 审批确认器注册（P1-9 G4，A 类外提）。
 *
 * 从 ai-chat.jsx 外提出来，判据：SEC-4/SEC-5 的 window 注入注册在上游基线
 * （6f0ec43c）里不存在，是本地安全功能，只被 ai-chat.jsx 的模块装配层消费。
 *
 * 副作用时机契约（承接原「注入点注册见文件尾（全部 import 之后）」）：注册
 * 发生在宿主 ai-chat.jsx 的模块顶层装配段调用本函数的那一刻——不在组件体
 * 内、不在本文件被 import 时自动执行；import/first 规则要求 import 连续。
 */

import confirmExternalToolApproval from '../common/mcp-tool-approval.jsx'

// T04 审批确认器注册（SEC-4/SEC-5）：agent.js 的统一审批门经
// `window.mcpConfirmExternalTool` 调用本弹窗，而不是直接 import——
// agent.js 与 store/mcp-client.js 会被单测以真 ESM 加载（sandbox / 动态
// import），import .jsx/antd 会打爆 node 导入链。这里在模块装配层把
// 确认器挂上 window（等价 mcp-handler.js 引 mcp-transfer-approval.jsx 的
// 先例，只是注入点换到 window）。
export function registerMcpConfirmExternalTool () {
  if (typeof window !== 'undefined') {
    window.mcpConfirmExternalTool = confirmExternalToolApproval
  }
}
