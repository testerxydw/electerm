/**
 * main.jsx 的本地纯追加挂载（A 类，P1-3）。
 *
 * 从 main.jsx 外提出来，判据：这些挂载在上游基线（6f0ec43c）里全部不存在，
 * 语义是「只新增挂载点、不改上游已有 JSX/props 的值」（纯追加型）。
 *
 * 外提前做过 DOM 顺序判定（结论写进契约 spec 头注释）：6 个弹层全部是
 * 浮层形态 —— file-preview / remote-archive / dir-mirror / windterm-import /
 * audit-center 五个走 antd Modal（打开时 portal 到 body），command-palette
 * 关闭时 return null、打开时根节点 `position: fixed`（z-index 3000，同一
 * 父容器下 fixed 定位不受兄弟顺序影响）。没有任何一个依赖 DOM 兄弟顺序，
 * 所以合并进一个插入点是安全的；但组件内部相对顺序与外提前一致
 * （main-boot-snapshot.json 锁序，缩进允许变、行内容与顺序不许变）。
 *
 * main.jsx 在两处各插入一行（B 类值篡改不进本文件，逐字留在 main.jsx）：
 * - <LocalModals store={store} />              6 个弹层/浮层
 * - <LocalRightPanelContent store={store} />   右面板内容区（RightSidePanel 的 children，
 *                                              顺序在 AIChat 之后、TerminalInfo 之前）
 *
 * 响应式归属（2026-12-02，G8 审计中心「打开/关闭各约 10 秒」根因）：
 * manate 的 `auto` 只统计**被包装组件自身函数体执行期间**发生的读取
 * （node_modules/manate/dist/esm/react/index.js → run() → capture()），父组件
 * main.jsx 的 auto **不替子组件做追踪**。LocalModals 原先是裸函数组件，它读的
 * `store.showAuditCenter` / `store.showWindtermImportModal` 落在「没有任何
 * capture 在进行」的时刻，读日志被直接丢弃 ⇒ 写这两个键不会触发任何重渲染，
 * 弹层只能等 main 因为别的原因（页签/历史/终端信息）偶然重渲染才出现。
 * 实测（self-test/audit-center-latency-probe.js）：闲置态 3/3 次「20 秒内没出现」，
 * 而在调用后 60ms 补一次 main 追踪得到的键 → 154ms 就出现（关闭 123ms）。
 * 所以开关的追踪必须落在这个组件自己身上：一行 `auto(...)`。
 *
 * LocalRightPanelContent 不需要同样处理：它读的 `store.rightPanelTab` 已经被
 * main.jsx 的 `const { … rightPanelTab … } = store` 解构读过（main.jsx:169），
 * 写它一定会重渲染 main → 本块跟着重渲染。实测切换耗时 24–101ms（同一探针 B9），
 * 不是缺陷；这里不做无据改动，只在 spec 里把它锁成「不得退化成未追踪」。
 */
import { lazy, Suspense } from 'react'
import { auto } from 'manate/react'
import LazyBoundary from '../common/lazy-boundary'
import FilePreviewModal from '../sftp/file-preview-modal'
import RemoteArchiveModal from '../sftp/remote-archive-modal'
import DirMirrorModal from '../sftp/dir-mirror-modal'
import WindtermImportModal from '../windterm-import/windterm-import-modal'
import CommandPalette from '../command-palette'
import TransferPanel from '../file-transfer/transfer-panel'
import MonitorPanel from '../remote-monitor/monitor-panel'

const AuditCenter = lazy(() => import('../terminal/audit-center.jsx'))

/**
 * 6 个本地弹层的统一挂载点。
 *
 * `auto` 不是装饰：本组件读的 `store.showAuditCenter` / `store.showWindtermImportModal`
 * 只有在本组件自己的渲染期间被 capture 才算「有人依赖这个键」，写它才会重渲染
 * 自己。裸函数组件在这里等于「读了但没人记账」，弹层会等到下一次偶然重渲染
 * 才出现（详见文件头注释与 before/after 实测）。
 *
 * @param {object} props
 * @param {object} props.store 全局 store（AuditCenter/WindtermImportModal/CommandPalette 需要）
 * @returns {JSX.Element} 弹层组（导出时已由 auto 包成 memo 组件，这里写的是内部渲染结果）
 */
export const LocalModals = auto(function LocalModals ({ store }) {
  return (
    <>
      <FilePreviewModal />
      <RemoteArchiveModal />
      <DirMirrorModal />
      {/* G8 审计中心：三来源合并在组件里做，这里只给两份历史（store 的代理数组可直接读） */}
      {store.showAuditCenter && (
        <LazyBoundary>
          <Suspense fallback={null}>
            <AuditCenter
              open={store.showAuditCenter}
              history={store.history}
              transferHistory={store.transferHistory}
              onClose={() => store.closeAuditCenter()}
            />
          </Suspense>
        </LazyBoundary>
      )}
      <WindtermImportModal showWindtermImportModal={store.showWindtermImportModal} />
      <CommandPalette store={store} />
    </>
  )
})

/**
 * 右面板内容区的本地条件块（TransferPanel / MonitorPanel 按 rightPanelTab
 * 条件渲染，是 RightSidePanel 的 children，不是弹层，所以单独导出、单独挂载）。
 * @param {object} props
 * @param {object} props.store 全局 store
 * @returns {JSX.Element}
 */
export function LocalRightPanelContent ({ store }) {
  return (
    <>
      {
        store.rightPanelTab === 'transfer' && (
          <TransferPanel store={store} />
        )
      }
      {
        store.rightPanelTab === 'monitor' && (
          <MonitorPanel store={store} />
        )
      }
    </>
  )
}
