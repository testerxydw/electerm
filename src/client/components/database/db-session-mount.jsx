/**
 * DB 会话挂载组件（P1-8，A 类外提）。
 *
 * 从 session.jsx 的 renderTerminals 外提出来，判据：整个 terminalDatabaseType
 * 挂载分支（lazy DbSession + LazyBoundary 包裹 + .db-session-box 容器 + 布局
 * 注释）在上游基线（6f0ec43c）里不存在，是本地 DB 功能的纯追加挂载点，只被
 * Session.renderTerminals 按 tab 类型消费。
 *
 * 形态约定：函数组件 + props（tab/width）。width 由宿主以 this.getWidth()
 * 传入（外提前是分支内 `const width = this.getWidth()`，语义不变）。
 * `session-db-lazy` 哨兵**不随迁**：guard 的挂载模型是「宿主 ∈ 上游 ∧ 被挂
 * 模块 ∉ 上游」才是挂载点，外提后 lazy import 变成本地→本地（db-session-mount
 * → db-session），不再是挂载，登记条目消除、哨兵随之移除（unregistered 闭合
 * 判据也不允许留无主哨兵）；`session-db-type` 哨兵（terminalDatabaseType
 * import）留在宿主——renderTerminals 的分流条件还需要它。
 */

import { lazy } from 'react'
import LazyBoundary from '../common/lazy-boundary'

const DbSession = lazy(() => import('./db-session'))

/**
 * @param {object} props.tab 数据库类型 tab
 * @param {number} props.width 宿主实测宽度（Session.getWidth()）
 * @returns {object} React 元素
 */
export default function DbSessionMount ({ tab, width }) {
  // 数据库页自己渲染 32px 工具条（.db-head，高度 = --session-bar-h），
  // 内容高由 .session-wrap 的竖向 flex 分配（T3a）：页面根不再需要
  // "H - tabsHeight" 这类算术，也不会随顶栏高度变化而失效
  const dbProps = {
    tab,
    width
  }
  return (
    <div
      className='db-session-box'
      style={{ width }}
    >
      <LazyBoundary>
        <DbSession
          {...dbProps}
        />
      </LazyBoundary>
    </div>
  )
}
