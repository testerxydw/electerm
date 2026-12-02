/**
 * 会话来源提示条（P1-9 G3，A 类外提）。
 *
 * 从 ai-chat.jsx 外提出来，判据：P-4 的整个来源提示链路（aiSource 计算 +
 * renderSourceBar 渲染）在上游基线（6f0ec43c）里不存在，是本地功能，只被
 * AIChat 的 render 消费一次。
 *
 * 形态约定：独立组件 + props 注入（sessionHistory / currentChatSessionId /
 * activeTabId / showChatSessions 都由宿主传入），不在本文件自建 store 访问；
 * `e`（window.translate）沿用宿主同款取法在组件内取（渲染期取值，行为不变）。
 * 递交侧 `entry.source` 的快照写入仍留在宿主 handleSubmit（与外部递交消费
 * 逻辑交织，不外提）。
 */

import { latestAiSource, isAiSourceStale, formatAiSource } from './ai-source-context'

/**
 * @param {Array} props.sessionHistory 当前会话的历史条目（宿主 useMemo 派生）
 * @param {string} props.currentChatSessionId 当前会话 id
 * @param {string} props.activeTabId 活动页签 id（错位判定用）
 * @param {boolean} props.showChatSessions 会话列表面板展开时整条不显示
 * @returns {object|null} React 元素
 */
export default function AiSourceBar ({ sessionHistory, currentChatSessionId, activeTabId, showChatSessions }) {
  const e = window.translate
  // P-4：会话来源提示（拍板口径：只提示、不绑定）。来源是递交那一刻写进条目的
  // 只读快照，手输的条目没有；整个会话都是手输就没有这一行。
  const aiSource = latestAiSource(sessionHistory, currentChatSessionId)
  const aiSourceView = formatAiSource(aiSource, e)
  const aiSourceStale = isAiSourceStale(aiSource, activeTabId)

  if (!aiSourceView || showChatSessions) {
    return null
  }
  return (
    <div
      className={'ai-source-bar' + (aiSourceStale ? ' ai-source-bar-stale' : '')}
      title={aiSourceView.where}
    >
      <span className='ai-source-bar-title'>{aiSourceView.title}</span>
      <span className='ai-source-bar-where'>{aiSourceView.where}</span>
      {
        aiSourceView.dialect
          ? <span className='ai-source-bar-dialect'>{aiSourceView.dialect}</span>
          : null
      }
      {
        aiSourceStale
          ? <span className='ai-source-bar-stale-text'>{e('aiSourceStale')}</span>
          : null
      }
    </div>
  )
}
