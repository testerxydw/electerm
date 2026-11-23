/**
 * WindTerm 导入向导主组件（P0/T04 + T08）
 * 步骤：选目录 → 可选主密码 → 预览/勾选 → 确认 → 结果。
 * 主密码只在组件 state 与一次 IPC 参数里存在，IPC 完成后立刻清空；
 * 留空时完全不读 user.config / onekeys.config（等价原 P0）。
 */
import { useEffect, useState } from 'react'
import {
  Alert,
  Button,
  Input,
  Modal,
  Space,
  Spin
} from 'antd'
import WindtermPreview from './windterm-preview'
import { readWindtermText, parseWindtermJson, validateRootArray } from '../../common/windterm-json'
import { credentialAlertOf } from '../../common/windterm-credential-alert'
import {
  extractFingerprint,
  extractOneKeys,
  parseQuickCommands,
  parseSessions
} from '../../common/windterm-parser'
import { resolveWindtermFile } from '../../common/windterm-locator'
import { buildCredentialMap } from '../../common/windterm-credential-map'
import { buildWindtermPlan } from '../../common/windterm-plan'
import './windterm-import.styl'

const e = window.translate
const windtermOp = (action, arg) => window.pre.runGlobalAsync('windtermOp', action, arg)
const vaultOp = (action, arg) => window.pre.runGlobalAsync('vaultOp', action, arg)

function vaultHint (status) {
  if (!status || status.ok === false) {
    return 'windtermVaultLockedHint'
  }
  if (!status.enabled) {
    return 'windtermVaultLegacyHint'
  }
  return status.unlocked ? 'windtermVaultSealedHint' : 'windtermVaultLockedHint'
}

function modeOfStatus (status) {
  if (!status || status.ok === false) {
    return 'blocked'
  }
  if (!status.enabled) {
    return 'legacy'
  }
  return status.unlocked ? 'sealed' : 'blocked'
}

/** 两份配置文件里第一个解析失败的 error 枚举（'too-large' 单独区分文案） */
function firstParseError (a, b) {
  if (!a || a.ok !== true) {
    return (a && a.error) || 'bad-json'
  }
  if (!b || b.ok !== true) {
    return (b && b.error) || 'bad-json'
  }
  return ''
}

/** 解析成功后的结果回显：跳过数为 0 时换一种表述，避免「0 条已跳过」的别扭说法 */
function formatLoadedHint (bookmarks, quick, skipped) {
  if (skipped > 0) {
    return e('windtermLoadedHint')
      .replace('{bookmarks}', String(bookmarks))
      .replace('{quick}', String(quick))
      .replace('{skipped}', String(skipped))
  }
  return e('windtermLoadedHintNoSkip')
    .replace('{bookmarks}', String(bookmarks))
    .replace('{quick}', String(quick))
}

/** 文案占位符替换：vars 为 null 时原样返回（绝大多数 key 没有占位符） */
function formatMessage (key, vars) {
  let out = e(key)
  if (!vars) {
    return out
  }
  for (const name of Object.keys(vars)) {
    out = out.replace('{' + name + '}', String(vars[name]))
  }
  return out
}

export default function WindtermImportModal (props) {
  const [dir, setDir] = useState('')
  const [pickedDir, setPickedDir] = useState('')
  const [sessions, setSessions] = useState([])
  const [quickDtos, setQuickDtos] = useState([])
  const [skipped, setSkipped] = useState([])
  const [password, setPassword] = useState('')
  const [vaultStatus, setVaultStatus] = useState(null)
  const [credentialResult, setCredentialResult] = useState(null)
  const [plan, setPlan] = useState(null)
  const [result, setResult] = useState(null)
  const [warning, setWarning] = useState('')
  const [warningType, setWarningType] = useState('warning')
  const [warningVars, setWarningVars] = useState(null)
  const [busy, setBusy] = useState(false)
  // 连续错误口令次数：>=3 时禁用预览按钮并提示检查来源（KDF 重路径，防连按 Enter 排队）
  const [wrongCount, setWrongCount] = useState(0)

  useEffect(() => {
    vaultOp('status').then(setVaultStatus).catch(() => setVaultStatus(null))
  }, [])

  useEffect(() => () => {
    // 弹窗关闭/卸载：V8 字符串无法物理清零，至少不留业务层引用
    setPassword('')
  }, [])

  const clearWarning = () => {
    setWarning('')
    setWarningType('warning')
    setWarningVars(null)
  }

  const raise = (key, type = 'warning', vars = null) => {
    setWarning(key)
    setWarningType(type)
    setWarningVars(vars)
  }

  /** 本次所选目录不再可用：清掉上一轮的解析结果，避免残留旧数据被当成新目录的数据 */
  const resetParsed = () => {
    setDir('')
    setSessions([])
    setQuickDtos([])
    setSkipped([])
    setPlan(null)
    setResult(null)
  }

  const close = () => {
    setPassword('')
    clearWarning()
    window.store.showWindtermImportModal = false
  }

  const pickDirectory = async () => {
    clearWarning()
    const res = await window.api.openDialog({
      title: e('windtermSelectProfiles'),
      properties: ['openDirectory', 'showHiddenFiles', 'dontAddToRecent']
    })
    if (!res || !res.length || !res[0]) {
      return
    }
    const chosen = res[0]
    // 先回显所选目录：无论后续读取/解析成败，用户都能确认自己选的是哪一级目录
    setPickedDir(chosen)
    setBusy(true)
    try {
      const fs = window.fs
      const [sessionsFile, quickFile] = await Promise.all([
        readWindtermText(fs, resolveWindtermFile(chosen, 'sessions')),
        readWindtermText(fs, resolveWindtermFile(chosen, 'quickbar'))
      ])
      if (!sessionsFile.ok || !quickFile.ok) {
        // 目录选错（profiles 根 / 少一层 terminal）时两个文件都读不到，与凭据无关
        resetParsed()
        raise('windtermFilesMissing', 'error')
        return
      }
      const parsedSessions = parseWindtermJson(sessionsFile.text)
      const parsedQuick = parseWindtermJson(quickFile.text)
      const parseError = firstParseError(parsedSessions, parsedQuick)
      if (parseError === 'too-large') {
        resetParsed()
        raise('windtermFileTooLarge', 'error')
        return
      }
      if (parseError) {
        resetParsed()
        raise('windtermParseFailed', 'error')
        return
      }
      if (!validateRootArray(parsedSessions.value, 'sessions') ||
        !validateRootArray(parsedQuick.value, 'quick')) {
        resetParsed()
        raise('windtermParseFailed', 'error')
        return
      }
      const s = parseSessions(parsedSessions.value)
      const q = parseQuickCommands(parsedQuick.value)
      if (!s.sessions.length && !q.quickCommands.length) {
        resetParsed()
        raise('windtermNoData', 'warning')
        return
      }
      setDir(chosen)
      setSessions(s.sessions)
      setQuickDtos(q.quickCommands)
      setSkipped([...s.skipped, ...q.skipped])
      setPlan(null)
      setResult(null)
    } finally {
      setBusy(false)
    }
  }

  const buildPreview = async (credentialOverride) => {
    clearWarning()
    setBusy(true)
    const entered = credentialOverride === undefined ? password : credentialOverride
    try {
      let credResult = null
      let map = Object.create(null)
      if (entered) {
        // 只有用户输入主密码时才读这两个凭据文件，且只抽 fingerprint/uuid/auth
        const [userFile, onekeysFile] = await Promise.all([
          readWindtermText(window.fs, resolveWindtermFile(dir, 'userConfig')),
          readWindtermText(window.fs, resolveWindtermFile(dir, 'onekeys'))
        ])
        if (!userFile.ok || !onekeysFile.ok) {
          raise('windtermCredentialUnsupported')
          return
        }
        const userJson = parseWindtermJson(userFile.text)
        const onekeysJson = parseWindtermJson(onekeysFile.text)
        const fingerprint = userJson.ok ? extractFingerprint(userJson.value) : ''
        const onekeys = onekeysJson.ok ? extractOneKeys(onekeysJson.value) : []
        credResult = await windtermOp('decryptCredentials', { password: entered, fingerprint, onekeys })
        map = buildCredentialMap(credResult)
        // 主进程失败体只带 messageKey：不渲染出来，用户只会看到满屏「需手工补填」，
        // 既不知道该改密码还是该改配置（运行时缺算法时尤其误导）。不阻断导入。
        // 决策（含"成功不打扰 / 部分失败带 {count}"）在 common/windterm-credential-alert.js。
        const credAlert = credentialAlertOf(credResult, key => e(key) !== key)
        if (credAlert) {
          raise(credAlert.key, credAlert.type, credAlert.vars)
        }
        // 错误口令重试节流：每次 100000 轮 PBKDF2（真机还是分片纯 JS，更贵），
        // 连续 3 次 wrong-password 后禁用预览按钮，提示检查来源，避免连按 Enter 排队多次全量派生。
        if (credResult && credResult.ok === false && credResult.reason === 'wrong-password') {
          setWrongCount(c => c + 1)
        } else {
          setWrongCount(0)
        }
      }
      setCredentialResult(credResult)
      setPlan(buildWindtermPlan({
        sessions,
        quickCommands: quickDtos,
        store: window.store,
        credentialMap: map,
        passwordSupplied: !!entered,
        blocked: credResult && credResult.vault && credResult.vault.mode === 'blocked' ? onekeysCount(credResult) : 0,
        totals: credResult ? credResult.totals : undefined
      }))
    } finally {
      // 无论成功失败，主密码都不在组件 state 里逗留
      setPassword('')
      setBusy(false)
    }
  }

  const confirm = async () => {
    if (!plan) {
      return
    }
    clearWarning()
    // 确认前重查 status，防 sealed/legacy 状态漂移
    if (credentialResult && credentialResult.ok) {
      const current = await vaultOp('status')
      if (modeOfStatus(current) !== credentialResult.vault.mode) {
        raise('windtermVaultLockedHint')
        return
      }
    }
    setBusy(true)
    try {
      setResult(await window.store.applyWindtermPlan(plan))
    } finally {
      setBusy(false)
    }
  }

  if (!props.showWindtermImportModal) {
    return null
  }

  const modProps = {
    title: e('windtermImportEntry'),
    open: true,
    onCancel: close,
    width: '80%',
    footer: null
  }

  const vaultLocked = credentialResult && credentialResult.vault &&
    credentialResult.vault.mode === 'blocked'

  return (
    <Modal {...modProps}>
      <Spin spinning={busy}>
        <div className='windterm-import'>
          {warning ? <Alert type={warningType} message={formatMessage(warning, warningVars)} showIcon /> : null}
          <Space direction='vertical' style={{ width: '100%' }}>
            <div className='windterm-import-step'>
              <Button onClick={pickDirectory}>{e('windtermSelectProfiles')}</Button>
              {pickedDir ? <span className='windterm-import-dir'>{pickedDir}</span> : null}
              {dir
                ? (
                  <div className='windterm-import-hint'>
                    {formatLoadedHint(sessions.length, quickDtos.length, skipped.length)}
                  </div>
                  )
                : null}
            </div>
            {dir && !plan
              ? (
                <div className='windterm-import-step'>
                  <div>{e('windtermMasterPassword')}</div>
                  <Input.Password
                    value={password}
                    onChange={ev => { setPassword(ev.target.value); setWrongCount(0) }}
                    onPressEnter={() => { if (wrongCount < 3) buildPreview() }}
                    autoComplete='off'
                    placeholder={e('windtermMasterPassword')}
                  />
                  <div className='windterm-import-hint'>{e('windtermMasterPasswordHelp')}</div>
                  {vaultStatus
                    ? (
                      <div className='windterm-import-hint'>{e(vaultHint(vaultStatus))}</div>
                      )
                    : null}
                  {wrongCount >= 3
                    ? <div className='windterm-import-hint'>{e('windtermWrongMasterPasswordRetry')}</div>
                    : null}
                  <Button
                    type='primary'
                    disabled={wrongCount >= 3}
                    onClick={() => { if (wrongCount < 3) buildPreview() }}
                  >
                    {e('windtermPreview')}
                  </Button>
                  {vaultLocked
                    ? (
                      <Space>
                        <Button onClick={() => buildPreview('')}>{e('windtermCredentialContinueWithout')}</Button>
                        <span className='windterm-import-hint'>{e('windtermVaultLocked')}</span>
                      </Space>
                      )
                    : null}
                </div>
                )
              : null}
            {plan && !result
              ? (
                <div className='windterm-import-step'>
                  <WindtermPreview
                    plan={plan}
                    onToggle={(kind, index) => {
                      const key = kind === 'bookmarks' ? 'bookmarks' : kind
                      const next = {
                        ...plan,
                        [key]: plan[key].map((item, i) => (
                          i === index ? { ...item, _checked: item._checked === false } : item
                        ))
                      }
                      setPlan(next)
                    }}
                  />
                  <Space>
                    <Button type='primary' onClick={confirm}>{e('confirm')}</Button>
                    <Button onClick={() => setPlan(null)}>{e('windtermBack')}</Button>
                  </Space>
                </div>
                )
              : null}
            {result
              ? (
                <div className='windterm-import-step'>
                  <Alert
                    type='success'
                    message={e('import') + ' ' + e('Done')}
                    description={
                    e('windtermCredentialResult')
                      .replace('{count}', String(result.totals.mapped || 0))
                      .replace('{sealed}', String(result.totals.sealedCount || 0))
                      .replace('{legacy}', String(result.totals.legacyCount || 0))
                      .replace('{manual}', String(result.totals.manualFill || 0))
                      .replace('{failed}', String(result.totals.failed || 0))
                      .replace('{blocked}', String(result.totals.blocked || 0))
                  }
                  />
                  <Button type='primary' onClick={close}>{e('Done')}</Button>
                </div>
                )
              : null}
            {skipped.length
              ? (
                <div className='windterm-import-hint'>{skipped.length} {e('skip')}</div>
                )
              : null}
          </Space>
        </div>
      </Spin>
    </Modal>
  )
}

function onekeysCount (credResult) {
  return credResult && credResult.totals ? (credResult.totals.onekeys || 0) : 0
}
