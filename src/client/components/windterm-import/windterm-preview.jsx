/**
 * WindTerm 导入预览（纯渲染）：两个分页列表 + 书签“凭据三态”列。
 * 状态标签只显示 i18n key 对应的文案，绝不显示密码、封套密文或 UUID 全值。
 */
import { Table, Tag, Checkbox } from 'antd'

const e = window.translate

const credentialTag = {
  imported: { color: 'green', key: 'windtermCredentialImported' },
  manual: { color: 'default', key: 'windtermCredentialManualFill' },
  unavailable: { color: 'orange', key: 'windtermCredentialUnavailable' }
}

function renderCredential (record) {
  const state = record._credentialState || 'manual'
  const meta = credentialTag[state] || credentialTag.manual
  const text = state === 'unavailable' && record._noteKey
    ? e(record._noteKey)
    : e(meta.key)
  return <Tag color={meta.color}>{text}</Tag>
}

function renderCheck (record, index, kind, onToggle) {
  return (
    <Checkbox
      checked={record._checked !== false}
      onChange={() => onToggle(kind, index)}
    />
  )
}

export default function WindtermPreview (props) {
  const { plan, onToggle } = props
  const bookmarkColumns = [
    {
      title: '',
      dataIndex: '_checked',
      width: 40,
      render: (value, record, index) => renderCheck(record, index, 'bookmarks', onToggle)
    },
    { title: 'Title', dataIndex: 'title', key: 'title' },
    { title: 'Host', dataIndex: 'host', key: 'host' },
    { title: 'Type', dataIndex: 'type', key: 'type' },
    {
      title: e('windtermCredentialColumn'),
      dataIndex: '_credentialState',
      key: 'credential',
      render: (value, record) => renderCredential(record)
    }
  ]
  const quickColumns = [
    {
      title: '',
      dataIndex: '_checked',
      width: 40,
      render: (value, record, index) => renderCheck(record, index, 'quickCommands', onToggle)
    },
    { title: 'Name', dataIndex: 'name', key: 'name' },
    {
      title: 'Command',
      dataIndex: 'commands',
      key: 'commands',
      render: commands => (commands && commands[0] && commands[0].command) || ''
    },
    {
      title: 'Labels',
      dataIndex: 'labels',
      key: 'labels',
      render: labels => (labels || []).join(', ')
    }
  ]
  const pagination = { pageSize: 50, size: 'small' }
  return (
    <div className='windterm-preview'>
      <Table
        rowKey='id'
        size='small'
        pagination={pagination}
        columns={bookmarkColumns}
        dataSource={plan.bookmarks}
        scroll={{ x: 640 }}
      />
      <Table
        rowKey='id'
        size='small'
        pagination={pagination}
        columns={quickColumns}
        dataSource={plan.quickCommands}
        scroll={{ x: 480 }}
      />
    </div>
  )
}
