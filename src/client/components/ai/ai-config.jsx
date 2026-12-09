import {
  Form,
  Input,
  InputNumber,
  Button,
  AutoComplete,
  Alert,
  Select,
  Space,
  Radio
} from 'antd'
import { useEffect, useMemo, useRef, useState } from 'react'
import { CheckCircleOutlined, ReloadOutlined } from '@ant-design/icons'
import equal from 'fast-deep-equal'
import Link from '../common/external-link'
import {
  aiConfigWikiLink
} from '../../common/constants'
import Password from '../common/password'
import message from '../common/message'
import { showErrorModal } from '../common/error-modal'
import { formatAIPresetLinkLabel, getAIPresets, getAIModelOptions, findAIPreset, getPresetBaseURLs, normalizeAIBaseURL, requiresAIKey } from './ai-presets'
import { appendMandatoryGuardrails } from './ai-guardrails'
import { isAICredentialMissing, isLoopbackAIBaseURL, preserveAIKey } from '../../common/ai-credential'
import McpServersSection from './mcp-server-config'
import './ai-config.styl'

const STORAGE_KEY_MODELS = 'ai_models_cache'

function readModelsCache () {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY_MODELS)
    const parsed = raw ? JSON.parse(raw) : null
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch (e) {
    return {}
  }
}

function getCachedModels (baseURL) {
  const key = normalizeAIBaseURL(baseURL)
  if (!key) {
    return []
  }
  const models = readModelsCache()[key]
  return Array.isArray(models) ? models : []
}

function saveModelsToCache (baseURL, models) {
  const key = normalizeAIBaseURL(baseURL)
  if (!key) {
    return
  }
  try {
    const cache = readModelsCache()
    cache[key] = models
    window.localStorage.setItem(STORAGE_KEY_MODELS, JSON.stringify(cache))
  } catch (e) {
    // storage full or disabled, keep it in memory only
  }
}

const e = window.translate
const defaultRoles = [
  {
    value: 'Terminal expert, provide commands for different OS, explain usage briefly, use markdown format'
  },
  {
    value: '终端专家,提供不同系统下命令,简要解释用法,用markdown格式'
  }
]

const proxyOptions = [
  { value: 'socks5://127.0.0.1:1080' },
  { value: 'http://127.0.0.1:8080' },
  { value: 'https://proxy.example.com:3128' }
]

// The wire protocol is detected from the path:
// /chat/completions -> OpenAI compatible, /responses -> OpenAI Responses API,
// /messages -> Anthropic Claude Messages API
const apiPathOptions = [
  { value: '/chat/completions', label: '/chat/completions (OpenAI)' },
  { value: '/responses', label: '/responses (OpenAI Responses)' },
  { value: '/messages', label: '/messages (Anthropic)' }
]

const authHeaderOptions = [
  { value: 'Authorization: Bearer' },
  { value: 'x-api-key' },
  { value: 'api-key' },
  { value: 'Authorization: Api-Key' },
  { value: 'Authorization' }
]

export default function AIConfigForm ({ initialValues, onSubmit, onApply, applied }) {
  const [form] = Form.useForm()
  const previousValues = useRef(initialValues)
  const applyOnSave = useRef(true)
  const [testing, setTesting] = useState(false)
  const [loadingModels, setLoadingModels] = useState(false)
  const [cachedModels, setCachedModels] = useState([])
  // True while the list came from an explicit fetch rather than from the cache
  const [modelsFetched, setModelsFetched] = useState(false)
  const baseURLAI = Form.useWatch('baseURLAI', form)
  const apiPathAI = Form.useWatch('apiPathAI', form)
  const authHeaderNameAI = Form.useWatch('authHeaderNameAI', form)
  const presets = useMemo(() => getAIPresets(), [])
  const currentPreset = findAIPreset(baseURLAI, presets)
  const baseURLOptions = getPresetBaseURLs(currentPreset).map(value => ({ value }))
  const needsKey = !!baseURLAI && (requiresAIKey(baseURLAI) || !isLoopbackAIBaseURL(baseURLAI))
  // A saved config with an empty key means the stored credential could not be
  // decrypted on this machine (safe-storage fails closed and returns ''), not
  // that the user is setting up a keyless local provider. Submitting it would
  // just write the empty value back, so ask for the key again instead.
  // Loopback hosts are exempt, mirroring the guard in app/lib/ai.js
  // (isLoopbackURL) — Ollama / LM Studio answer without any credential.
  const credentialUnavailable = useMemo(() => {
    const v = initialValues || {}
    const configured = !!v.id && !!(v.baseURLAI || v.modelAI || v.nameAI)
    return configured && isAICredentialMissing(v)
  }, [initialValues])
  const credentialTargetUnchanged = useMemo(() => {
    const previous = initialValues || {}
    return normalizeAIBaseURL(previous.baseURLAI) === normalizeAIBaseURL(baseURLAI) &&
      previous.apiPathAI === apiPathAI &&
      previous.authHeaderNameAI === authHeaderNameAI
  }, [initialValues, baseURLAI, apiPathAI, authHeaderNameAI])
  const canPreserveKey = credentialTargetUnchanged &&
    typeof initialValues?.apiKeyAI === 'string' && !!initialValues.apiKeyAI.trim()

  function withPreservedKey (values) {
    return credentialTargetUnchanged
      ? preserveAIKey(values, initialValues)
      : { ...values }
  }

  // The settings list copies every row on rerender. Only a change to this
  // saved profile should replace a draft (including a rotated or removed key).
  useEffect(() => {
    if (!equal(previousValues.current, initialValues)) {
      previousValues.current = initialValues
      form.resetFields()
    }
  }, [form, initialValues])

  // Restore the model list previously fetched for this API URL
  useEffect(() => {
    setCachedModels(getCachedModels(baseURLAI))
    setModelsFetched(false)
  }, [baseURLAI])

  function filter () {
    return true
  }

  function handleSubmit (values) {
    onSubmit(withPreservedKey(values), applyOnSave.current)
    applyOnSave.current = true
  }

  const handleTest = async () => {
    try {
      const values = withPreservedKey(await form.validateFields())
      setTesting(true)
      const res = await window.pre.runGlobalAsync(
        'AIchat',
        'Hi',
        values.modelAI,
        appendMandatoryGuardrails(values.roleAI),
        values.baseURLAI,
        values.apiPathAI,
        values.apiKeyAI,
        values.proxyAI,
        false,
        values.authHeaderNameAI
      )
      if (res && res.error) {
        showErrorModal({ error: res.error })
      } else if (res && res.response) {
        message.success('AI config works!')
      } else {
        message.error('Unexpected response from AI API')
      }
    } catch (e) {
      if (e.message) {
        showErrorModal({ error: e })
      }
    } finally {
      setTesting(false)
    }
  }

  async function handleLoadModels () {
    try {
      await form.validateFields(['baseURLAI', 'apiKeyAI'])
    } catch {
      return
    }
    const values = withPreservedKey(form.getFieldsValue())
    const baseURL = normalizeAIBaseURL(values.baseURLAI)
    setLoadingModels(true)
    try {
      const res = await window.pre.runGlobalAsync(
        'AIlistModels',
        baseURL,
        values.apiKeyAI,
        values.authHeaderNameAI,
        values.proxyAI
      )
      if (res && res.error) {
        showErrorModal({ error: res.error })
      } else if (res && res.models && res.models.length) {
        setCachedModels(res.models)
        setModelsFetched(true)
        saveModelsToCache(baseURL, res.models)
        message.success(`Got ${res.models.length} models`)
        if (!values.modelAI) {
          const options = getAIModelOptions(baseURL, null, res.models, true)
          form.setFieldsValue({ modelAI: options[0]?.value })
        }
      } else {
        message.error('No models found in response')
      }
    } catch (e) {
      if (e.message) {
        showErrorModal({ error: e })
      }
    } finally {
      setLoadingModels(false)
    }
  }

  function handleSelectPreset (preset) {
    const fields = ['nameAI', 'baseURLAI', 'apiPathAI', 'modelAI', 'authHeaderNameAI', 'apiKeyAI']
    const values = currentPreset?.id === preset.id ? {} : { apiKeyAI: '' }
    fields.forEach(f => {
      if (preset[f] !== undefined) {
        values[f] = preset[f]
      }
    })
    form.setFieldsValue(values)
  }

  // A plain antd Select, on purpose: it already scrolls its list inside the
  // viewport (a Dropdown menu grows past the bottom of a phone screen, so the
  // tail of the preset list is unreachable there) and `showSearch` filters it.
  // `optionFilterProp` is load-bearing: without it rc-select filters on the
  // option *value* (our id), so "gemini" or "llama" match nothing. The label
  // carries name and model, so filtering on it finds either.
  // The label/select sizing lives in `.ai-preset-row` (ai-config.styl), because
  // Space's `.ant-space-item` wrapper is the flex item, not the child.
  function renderPresetSelect () {
    const options = presets.map(p => ({
      value: p.id,
      label: p.modelAI ? `${p.nameAI} · ${p.modelAI}` : p.nameAI
    }))
    return (
      <div className='ai-config-toolbar'>
        {initialValues.id && (
          <Button onClick={onApply} disabled={applied} icon={<CheckCircleOutlined aria-hidden />}>
            {e(applied ? 'selected' : 'apply')}
          </Button>
        )}
        <Space className='mg1b width-100 ai-preset-row'>
          <span>{e('presets')}</span>
          <Select
            showSearch
            optionFilterProp='label'
            options={options}
            value={currentPreset?.id}
            onSelect={id => handleSelectPreset(presets.find(p => p.id === id))}
          />
        </Space>
      </div>
    )
  }

  function renderApiKeyLabel () {
    const siteUrl = currentPreset?.siteUrl
    if (siteUrl) {
      const name = currentPreset?.nameAI || baseURLAI
      const label = formatAIPresetLinkLabel(`get API key from ${name}`, currentPreset)
      return <span className='bold'>API Key (<Link to={siteUrl}>{label}</Link>)</span>
    }
    return 'API Key'
  }

  // Presets with more than one host let the user pick one; single-host presets
  // keep the plain input so custom endpoints never show an empty dropdown.
  function renderApiURLInput () {
    if (baseURLOptions.length < 2) {
      return <Input placeholder='Enter API provider URL' style={{ width: '75%' }} />
    }
    // Keep every host visible: the input already holds one of them, so a
    // value-based filter would hide the very URL the user wants to switch to.
    return (
      <AutoComplete
        options={baseURLOptions}
        filterOption={filter}
        popupMatchSelectWidth={false}
        style={{ width: '75%' }}
      >
        <Input placeholder='Enter API provider URL' />
      </AutoComplete>
    )
  }

  function renderModelInput () {
    const options = getAIModelOptions(baseURLAI, currentPreset, cachedModels, modelsFetched)
    const title = 'Fetch model list from API URL'
    return (
      <AutoComplete
        options={options}
        filterOption={filter}
      >
        <Input
          placeholder='Enter or select AI model'
          suffix={
            <ReloadOutlined
              spin={loadingModels}
              className='pointer ai-model-reload'
              title={title}
              onMouseDown={e => e.preventDefault()}
              onClick={handleLoadModels}
            />
          }
        />
      </AutoComplete>
    )
  }

  const defaultLangs = window.store.getLangNames().map(l => ({ value: l }))
  return (
    <>
      <Alert
        title={
          <Link to={aiConfigWikiLink}>WIKI: {aiConfigWikiLink}</Link>
        }
        type='info'
        className='mg2t mg1b'
      />
      <Alert
        title={
          window.translate('aiWarn')
        }
        type='warning'
        className='mg2b'
      />
      {renderPresetSelect()}
      <p className='ai-config-url'>
        Full URL: {baseURLAI}{apiPathAI}
      </p>
      <Form
        form={form}
        onFinish={handleSubmit}
        onFinishFailed={() => { applyOnSave.current = true }}
        initialValues={initialValues}
        layout='vertical'
        className='ai-config-form'
      >
        <Form.Item
          label={e('name')}
          name='nameAI'
        >
          <Input
            placeholder='e.g. DeepSeek Relay, Local Ollama (optional)'
          />
        </Form.Item>
        <Form.Item label='API URL' required>
          <Space.Compact className='width-100'>
            <Form.Item
              label='API URL'
              name='baseURLAI'
              noStyle
              rules={[
                { required: true, message: 'Please input or select API provider URL!' },
                { type: 'url', message: 'Please enter a valid URL!' }
              ]}
            >
              {renderApiURLInput()}
            </Form.Item>
            <Form.Item
              label='API PATH'
              name='apiPathAI'
              rules={[
                { required: true, message: 'Please input API PATH' }
              ]}
              noStyle
            >
              <AutoComplete
                options={apiPathOptions}
                filterOption={filter}
                placeholder='/chat/completions'
                popupMatchSelectWidth={false}
                style={{ width: '25%' }}
              />
            </Form.Item>
          </Space.Compact>
        </Form.Item>
        <Form.Item
          label={e('modelAi')}
          name='modelAI'
          rules={[{ required: true, message: 'Please input or select a model!' }]}
        >
          {renderModelInput()}
        </Form.Item>

        {/*
          图片能力是"当前这个模型"的属性，所以紧跟模型。三态而不是开关：
          没有任何标准接口能读出模态支持（/models 不给），中转站的模型名又是自己起的，
          auto 只能给"预置标注 → 模型名"两层猜测，判错时靠 on/off 覆盖。
        */}
        <Form.Item
          label={e('aiSupportsImage')}
          name='supportsImageAI'
          tooltip={e('aiSupportsImageTip')}
        >
          <Radio.Group
            optionType='button'
            options={[
              { label: e('aiSupportsImageAuto'), value: 'auto' },
              { label: e('aiSupportsImageOn'), value: 'on' },
              { label: e('aiSupportsImageOff'), value: 'off' }
            ]}
          />
        </Form.Item>

        <Form.Item
          label='Context length'
          name='contextLengthAI'
          tooltip='How many tokens this model can hold in one request. Leave empty to guess from the model name; the chat panel uses it to show how full the context is.'
        >
          <InputNumber
            placeholder='auto (detect from model name)'
            min={1000}
            step={1000}
            style={{ width: '100%' }}
          />
        </Form.Item>

        <Form.Item
          label={renderApiKeyLabel()}
          name='apiKeyAI'
          extra={credentialUnavailable
            ? 'The stored credential could not be decrypted on this machine — please re-enter the API key.'
            : undefined}
          rules={[{
            validator: (_, value) => {
              const blank = typeof value !== 'string' || !value.trim()
              if ((needsKey || credentialUnavailable) && blank && !canPreserveKey) {
                const error = credentialUnavailable
                  ? new Error('Credential unavailable, please re-enter the API key')
                  : new Error(e('required'))
                return Promise.reject(error)
              }
              return Promise.resolve()
            }
          }]}
          dependencies={['baseURLAI', 'authHeaderNameAI']}
        >
          <Password placeholder={needsKey ? e('required') : undefined} />
        </Form.Item>

        <Form.Item
          label='Auth Header'
          name='authHeaderNameAI'
          rules={[{ required: true, message: e('required') }]}
          tooltip='Header format for API authentication. e.g. "Authorization: Bearer" sends "Authorization: Bearer <key>", "x-api-key" sends "x-api-key: <key>"'
        >
          <AutoComplete
            options={authHeaderOptions}
            filterOption={filter}
          >
            <Input placeholder='e.g. Authorization: Bearer' />
          </AutoComplete>
        </Form.Item>

        {/* MCP servers 分节（设计 §2.9，T05）：放在 roleAI 之前；自管状态、
            不参与本表单提交（保存走 setConfig + mcpClientSyncConfig），所以
            不含任何 Form.Item name，不会改现有 name 作用域 */}
        <Form.Item
          label='MCP servers'
          colon={false}
          style={{ marginBottom: 0 }}
        >
          <McpServersSection />
        </Form.Item>

        <Form.Item
          label={e('roleAI')}
          name='roleAI'
          rules={[{ required: true, message: 'Please input the AI role!' }]}
        >
          <AutoComplete options={defaultRoles} placement='topLeft'>
            <Input.TextArea
              placeholder='Enter AI role/system prompt'
              rows={1}
            />
          </AutoComplete>
        </Form.Item>

        <Form.Item
          label={e('language')}
          name='languageAI'
          rules={[{ required: true, message: 'Please input language' }]}
        >
          <AutoComplete options={defaultLangs} placement='topLeft'>
            <Input
              placeholder={e('language')}
            />
          </AutoComplete>
        </Form.Item>

        <Form.Item
          label={e('proxy')}
          name='proxyAI'
          tooltip='Proxy for AI API requests (e.g., socks5://127.0.0.1:1080)'
        >
          <AutoComplete
            options={proxyOptions}
            filterOption={filter}
            allowClear
          >
            <Input placeholder='Enter proxy URL (optional)' />
          </AutoComplete>
        </Form.Item>

        <Form.Item>
          <Space wrap>
            <Button type='primary' htmlType='submit'>
              {e('saveAndApply')}
            </Button>
            <Button
              onClick={() => {
                applyOnSave.current = false
                form.submit()
              }}
            >
              {e('save')}
            </Button>
            <Button
              loading={testing}
              onClick={handleTest}
            >
              {e('testConnection')}
            </Button>
          </Space>
        </Form.Item>
      </Form>
    </>
  )
}
