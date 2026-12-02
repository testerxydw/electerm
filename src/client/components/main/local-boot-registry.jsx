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
 */
import { lazy, Suspense } from 'react'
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
 * @param {object} props
 * @param {object} props.store 全局 store（AuditCenter/WindtermImportModal/CommandPalette 需要）
 * @returns {JSX.Element}
 */
export function LocalModals ({ store }) {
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
}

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
