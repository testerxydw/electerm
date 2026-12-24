const { describe, it, before } = require('node:test')
const assert = require('node:assert/strict')

// Client-side (ESM) module: the AI panel builds the outgoing message list and
// the context size indicator from these helpers, so they have to agree with
// each other and with the wire format the main process sends.

let m

before(async () => {
  m = await import('../../../src/client/components/ai/ai-context.js')
})

function entry (over = {}) {
  const prompt = over.prompt === undefined ? 'hello' : over.prompt
  return {
    id: over.id || 'e1',
    chatSessionId: 's1',
    timestamp: 1,
    prompt,
    promptWithAttachments: over.promptWithAttachments === undefined
      ? prompt
      : over.promptWithAttachments,
    response: 'hi',
    ...over
  }
}

it('replays image-only messages and omits rejected turns from subsequent requests', () => {
  const url = 'data:image/png;base64,AQID'
  const history = [
    entry({ id: 'failed', requestError: 'Unsupported image' }),
    entry({ prompt: '', attachments: [{ name: 'terminal.png', dataUrl: url }] })
  ]
  const messages = m.buildSessionMessages({ history, chatSessionId: 's1' })
  assert.deepEqual(messages.slice(1), [
    { role: 'user', content: [{ type: 'image_url', image_url: { url } }] },
    { role: 'assistant', content: 'hi' }
  ])
})

describe('estimateTokens', () => {
  it('is 0 for empty input', () => {
    assert.equal(m.estimateTokens(''), 0)
    assert.equal(m.estimateTokens(null), 0)
    assert.equal(m.estimateTokens(undefined), 0)
  })

  it('charges CJK characters more than latin ones', () => {
    const latin = m.estimateTokens('a'.repeat(100))
    const cjk = m.estimateTokens('中'.repeat(100))
    assert.ok(cjk > latin, `${cjk} should exceed ${latin}`)
    // 100 CJK chars ~ 80 tokens, 100 latin chars ~ 29
    assert.equal(cjk, 80)
    assert.equal(latin, 29)
  })

  it('never returns a fraction', () => {
    assert.equal(m.estimateTokens('abc'), Number(m.estimateTokens('abc')))
    assert.ok(Number.isInteger(m.estimateTokens('the quick brown fox')))
  })
})

describe('estimateMessagesTokens', () => {
  it('is 0 for a non array', () => {
    assert.equal(m.estimateMessagesTokens(null), 0)
    assert.equal(m.estimateMessagesTokens(undefined), 0)
  })

  it('adds per message overhead', () => {
    const one = m.estimateMessagesTokens([{ role: 'user', content: '' }])
    const two = m.estimateMessagesTokens([
      { role: 'user', content: '' },
      { role: 'user', content: '' }
    ])
    // 4 tokens of overhead + ceil(4 / 3.5) for the role name
    assert.equal(one, 6)
    assert.equal(two, 12)
  })

  it('counts tool call ids, names and arguments', () => {
    const bare = m.estimateMessagesTokens([
      { role: 'assistant', content: 'ok' }
    ])
    const withCall = m.estimateMessagesTokens([
      {
        role: 'assistant',
        content: 'ok',
        tool_calls: [
          {
            id: 'call_1',
            function: {
              name: 'send_terminal_command',
              arguments: '{"command":"ls -la /tmp","tabId":"1"}'
            }
          }
        ]
      }
    ])
    assert.ok(withCall > bare + 15, `${withCall} vs ${bare}`)
  })

  it('ignores holes in the array', () => {
    assert.equal(
      m.estimateMessagesTokens([null, { role: 'user', content: '' }]),
      m.estimateMessagesTokens([{ role: 'user', content: '' }])
    )
  })
})

describe('estimateToolsTokens', () => {
  it('is 0 without tools', () => {
    assert.equal(m.estimateToolsTokens([]), 0)
    assert.equal(m.estimateToolsTokens(null), 0)
  })

  it('grows with the schema', () => {
    const small = m.estimateToolsTokens([
      { type: 'function', function: { name: 'a' } }
    ])
    const big = m.estimateToolsTokens([
      {
        type: 'function',
        function: {
          name: 'a',
          description: 'x'.repeat(1000),
          parameters: { type: 'object', properties: {} }
        }
      }
    ])
    assert.ok(small > 0)
    assert.ok(big > small + 200)
  })
})

describe('getContextWindow', () => {
  it('prefers the declared value from config', () => {
    assert.deepEqual(
      m.getContextWindow('gpt-4o', 32000),
      { size: 32000, source: 'config' }
    )
    assert.deepEqual(
      m.getContextWindow('gpt-4o', '32000'),
      { size: 32000, source: 'config' }
    )
  })

  it('treats empty and invalid overrides as "detect it"', () => {
    assert.equal(m.getContextWindow('gpt-4o', '').source, 'model')
    assert.equal(m.getContextWindow('gpt-4o', null).source, 'model')
    assert.equal(m.getContextWindow('gpt-4o', 0).source, 'model')
    assert.equal(m.getContextWindow('gpt-4o', 'abc').source, 'model')
  })

  it('knows the current model families', () => {
    assert.equal(m.getContextWindow('deepseek-flash').size, 1000000)
    assert.equal(m.getContextWindow('deepseek/deepseek-flash-discount').size, 1000000)
    assert.equal(m.getContextWindow('deepseek-ai/DeepSeek-V4.1-Flash').size, 1000000)
    assert.equal(m.getContextWindow('deepseek-chat').size, 65536)
    assert.equal(m.getContextWindow('claude-haiku-5-5').size, 1000000)
    assert.equal(m.getContextWindow('MiniMax-M4').size, 1000000)
    assert.equal(m.getContextWindow('mistral-large-4-0').size, 1000000)
    assert.equal(m.getContextWindow('zai-org/glm-5.4').size, 1048576)
    assert.equal(m.getContextWindow('grok-4.7').size, 500000)
    assert.equal(m.getContextWindow('openai/gpt-oss-120b').size, 131072)
    assert.equal(m.getContextWindow('qwen/qwen3-coder').size, 262144)
    assert.equal(m.getContextWindow('deepseek-v4-flash-0731').size, 1000000)
    assert.equal(m.getContextWindow('claude-sonnet-5').size, 1000000)
    assert.equal(m.getContextWindow('claude-3-5-sonnet-20241022').size, 200000)
    assert.equal(m.getContextWindow('gpt-4o-mini').size, 128000)
    assert.equal(m.getContextWindow('gemini-2.0-flash').size, 1048576)
    assert.equal(m.getContextWindow('kimi-k3').size, 1048576)
  })

  it('falls back to the default for unknown models', () => {
    assert.deepEqual(
      m.getContextWindow('some-local-llama-fork'),
      { size: m.DEFAULT_CONTEXT_WINDOW, source: 'default' }
    )
    assert.equal(m.getContextWindow('').source, 'default')
    assert.equal(m.getContextWindow(undefined).source, 'default')
  })
})

describe('buildSessionMessages', () => {
  it('returns null without a session', () => {
    assert.equal(m.buildSessionMessages({ history: [], chatSessionId: '' }), null)
  })

  it('always leads with the system role', () => {
    const messages = m.buildSessionMessages({
      history: [entry()],
      chatSessionId: 's1',
      role: 'ROLE'
    })
    assert.deepEqual(messages[0], { role: 'system', content: 'ROLE' })
  })

  it('only takes this session, in time order', () => {
    const messages = m.buildSessionMessages({
      history: [
        entry({ id: 'b', timestamp: 20, prompt: 'second', response: 'r2' }),
        entry({ id: 'x', timestamp: 5, chatSessionId: 'other', prompt: 'nope' }),
        entry({ id: 'a', timestamp: 10, prompt: 'first', response: 'r1' })
      ],
      chatSessionId: 's1'
    })
    assert.deepEqual(messages.slice(1), [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'r1' },
      { role: 'user', content: 'second' },
      { role: 'assistant', content: 'r2' }
    ])
  })

  it('stops at `upto`', () => {
    const messages = m.buildSessionMessages({
      history: [
        entry({ id: 'a', timestamp: 10, prompt: 'first' }),
        entry({ id: 'b', timestamp: 20, prompt: 'second' })
      ],
      chatSessionId: 's1',
      upto: 10
    })
    assert.deepEqual(messages.slice(1), [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'hi' }
    ])
  })

  it('drops the response of `excludeId` (the turn being sent)', () => {
    const messages = m.buildSessionMessages({
      history: [
        entry({ id: 'a', timestamp: 10, prompt: 'first', response: 'r1' }),
        entry({ id: 'b', timestamp: 20, prompt: 'second', response: 'r2' })
      ],
      chatSessionId: 's1',
      excludeId: 'b'
    })
    assert.deepEqual(messages.slice(1), [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'r1' },
      { role: 'user', content: 'second' }
    ])
  })

  it('starts from the last compressed entry', () => {
    const messages = m.buildSessionMessages({
      history: [
        entry({ id: 'a', timestamp: 10, prompt: 'old prompt', response: 'old answer' }),
        entry({ id: 'c', timestamp: 20, compressed: true, response: 'SUMMARY' }),
        entry({ id: 'b', timestamp: 30, prompt: 'new prompt', response: 'new answer' })
      ],
      chatSessionId: 's1'
    })
    assert.deepEqual(messages.slice(1), [
      {
        role: 'user',
        content: 'Here is a summary of our previous conversation for context:\n\nSUMMARY'
      },
      { role: 'user', content: 'new prompt' },
      { role: 'assistant', content: 'new answer' }
    ])
  })

  it('prefers promptWithAttachments over prompt', () => {
    const messages = m.buildSessionMessages({
      history: [
        entry({ prompt: 'short', promptWithAttachments: 'short\n\n<file>body</file>' })
      ],
      chatSessionId: 's1'
    })
    assert.equal(messages[1].content, 'short\n\n<file>body</file>')
  })

  it('skips an empty response', () => {
    const messages = m.buildSessionMessages({
      history: [entry({ response: '' })],
      chatSessionId: 's1'
    })
    assert.equal(messages.length, 2)
  })
})

describe('buildAgentMessages', () => {
  const systemPrompt = 'AGENT'

  it('keeps the session history and swaps the system prompt', () => {
    const messages = m.buildAgentMessages({
      systemPrompt,
      conversationMessages: [
        { role: 'system', content: 'CHAT ROLE' },
        { role: 'user', content: 'do it' }
      ],
      prompt: 'do it'
    })
    assert.deepEqual(messages, [
      { role: 'system', content: 'AGENT' },
      { role: 'user', content: 'do it' }
    ])
  })

  it('falls back to the prompt when there is no history', () => {
    const messages = m.buildAgentMessages({
      systemPrompt,
      conversationMessages: null,
      prompt: 'standalone'
    })
    assert.deepEqual(messages, [
      { role: 'system', content: 'AGENT' },
      { role: 'user', content: 'standalone' }
    ])
  })

  it('treats a system-only history as no history', () => {
    const messages = m.buildAgentMessages({
      systemPrompt,
      conversationMessages: [{ role: 'system', content: 'CHAT ROLE' }],
      prompt: 'standalone'
    })
    assert.deepEqual(messages[1], { role: 'user', content: 'standalone' })
  })
})

// A dataUrl big enough that measuring it as text would be visibly wrong
const PNG_1PX = 'data:image/png;base64,' + 'A'.repeat(40000)

describe('estimateContentTokens', () => {
  it('is the string estimate for string content', () => {
    const text = 'the quick brown fox jumps over the lazy dog'
    assert.equal(m.estimateContentTokens(text), m.estimateTokens(text))
    assert.equal(m.estimateContentTokens(''), 0)
    assert.equal(m.estimateContentTokens(null), 0)
    assert.equal(m.estimateContentTokens(undefined), 0)
  })

  it('counts the text of part arrays instead of "[object Object]"', () => {
    const content = [
      { type: 'text', text: 'a'.repeat(350) },
      { type: 'text', text: 'b'.repeat(350) }
    ]
    assert.equal(m.estimateContentTokens(content), 200)
    // the bug this guards: String([{...}]) is '[object Object]', ~5 tokens
    assert.ok(m.estimateContentTokens(content) > m.estimateTokens(String(content)))
  })

  it('charges a picture by its own rate, not by base64 characters', () => {
    const one = m.estimateContentTokens([{ type: 'image_url', image_url: { url: PNG_1PX } }])
    assert.ok(one > 500 && one < 4000, `out of band: ${one}`)
    // never a fraction of what the same bytes would cost as text
    assert.ok(one * 4 < m.estimateTokens(PNG_1PX))
    const smaller = m.estimateContentTokens([
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }
    ])
    assert.equal(smaller, one, 'picture cost must not track the string length')
  })

  it('sums text and picture parts of a mixed turn', () => {
    const text = 'what does this show?'
    const image = m.estimateContentTokens([{ type: 'image_url', image_url: { url: PNG_1PX } }])
    assert.equal(
      m.estimateContentTokens([
        { type: 'text', text },
        { type: 'image_url', image_url: { url: PNG_1PX } }
      ]),
      m.estimateTokens(text) + image
    )
  })

  it('tolerates holes, bare strings and other protocol block shapes', () => {
    assert.equal(m.estimateContentTokens([]), 0)
    assert.equal(m.estimateContentTokens([null]), 0)
    assert.equal(
      m.estimateContentTokens(['x'.repeat(350)]),
      m.estimateContentTokens([{ type: 'text', text: 'x'.repeat(350) }])
    )
    // anthropic-style {type:'image', source:{...}} still costs a picture
    const anthropic = m.estimateContentTokens([{ type: 'image', source: { data: 'AAA' } }])
    const chat = m.estimateContentTokens([{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }])
    assert.equal(anthropic, chat)
    assert.equal(m.estimateContentTokens({ text: 'not an array' }), m.estimateTokens({ text: 'not an array' }))
  })
})

describe('buildUserContent', () => {
  it('keeps plain string content for every turn without images', () => {
    assert.equal(m.buildUserContent({ prompt: 'p' }), 'p')
    assert.equal(m.buildUserContent({ prompt: 'p', promptWithAttachments: 'inline' }), 'inline')
    assert.equal(m.buildUserContent({ prompt: 'p', images: [] }), 'p')
    assert.equal(m.buildUserContent({ prompt: 'p', images: 'not-an-array' }), 'p')
    assert.equal(m.buildUserContent(null), '')
  })

  it('emits the OpenAI Chat part array, with no keys a strict gateway could 400 on', () => {
    const content = m.buildUserContent(
      { prompt: 'look at this', images: [{ id: 'i1', name: 'shot.png' }] },
      id => (id === 'i1' ? { dataUrl: PNG_1PX, width: 10, height: 10 } : null)
    )
    assert.deepEqual(content, [
      { type: 'text', text: 'look at this' },
      { type: 'image_url', image_url: { url: PNG_1PX } }
    ])
  })

  it('sends only the picture when there is no text', () => {
    const content = m.buildUserContent(
      { prompt: '', images: [{ id: 'i1', name: 'shot.png' }] },
      () => ({ dataUrl: PNG_1PX })
    )
    assert.deepEqual(content, [{ type: 'image_url', image_url: { url: PNG_1PX } }])
  })

  it('keeps the entry order of several pictures', () => {
    const urls = { a: 'data:image/png;base64,AAA', b: 'data:image/png;base64,BBB' }
    const content = m.buildUserContent(
      { prompt: 'two', images: [{ id: 'a', name: 'a.png' }, { id: 'b', name: 'b.png' }] },
      id => ({ dataUrl: urls[id] })
    )
    assert.deepEqual(content.map(p => p.type), ['text', 'image_url', 'image_url'])
    assert.deepEqual(content.slice(1).map(p => p.image_url.url), [urls.a, urls.b])
  })

  it('degrades to the old string shape when every picture expired', () => {
    const e = { prompt: 'look', images: [{ id: 'gone', name: 'shot.png' }] }
    const expected = '[attached image unavailable: shot.png]'
    assert.equal(m.buildUserContent(e, null), `look\n\n${expected}`)
    assert.equal(m.buildUserContent(e, () => null), `look\n\n${expected}`)
    assert.equal(m.buildUserContent(e, () => ({ dataUrl: '' })), `look\n\n${expected}`)
    // a picture-only turn whose picture is gone still says something
    assert.equal(
      m.buildUserContent({ prompt: '', images: [{ id: 'g', name: 'x.png' }] }),
      '[attached image unavailable: x.png]'
    )
  })
  it('mixes a live picture with the placeholder of an expired one', () => {
    const content = m.buildUserContent(
      {
        prompt: 'first and second',
        images: [{ id: 'live', name: 'live.png' }, { id: 'dead', name: 'dead.png' }]
      },
      id => (id === 'live' ? { dataUrl: PNG_1PX } : null)
    )
    assert.deepEqual(content.map(p => p.type), ['text', 'image_url', 'text'])
    assert.equal(content[2].text, '[attached image unavailable: dead.png]')
  })

  it('survives a garbage images list', () => {
    // the real cache answers null for anything that is not a string id
    const resolve = id => (typeof id === 'string' ? { dataUrl: PNG_1PX } : null)
    assert.equal(
      m.buildUserContent({ prompt: 'p', images: [null] }, resolve),
      `p\n\n${'[attached image unavailable: image]'}`
    )
    assert.equal(
      m.buildUserContent({ prompt: '', images: [{}], promptWithAttachments: '' }, null),
      '[attached image unavailable: image]'
    )
  })
})

describe('images through the session and the size estimate', () => {
  const resolve = id => (id === 'live' ? { dataUrl: PNG_1PX } : null)

  function withImage (over = {}) {
    return entry({
      prompt: 'explain this screenshot',
      images: [{ id: 'live', name: 'live.png' }, { id: 'gone', name: 'gone.png' }],
      ...over
    })
  }

  it('buildSessionMessages only goes array-shaped for the turn that has a picture', () => {
    const plain = entry({ id: 'p1', timestamp: 2, prompt: 'no pictures here' })
    const messages = m.buildSessionMessages({
      history: [withImage({ timestamp: 1 }), plain],
      chatSessionId: 's1',
      resolveImage: resolve
    })
    const userTurns = messages.filter(x => x.role === 'user')
    assert.ok(Array.isArray(userTurns[0].content))
    assert.equal(userTurns[1].content, 'no pictures here')
    assert.equal(
      userTurns[0].content.filter(p => p.type === 'image_url').length, 1
    )
  })

  it('costs more than the same session with the pictures dropped', () => {
    const e = withImage()
    const withPics = m.estimateMessagesTokens(
      m.buildSessionMessages({ history: [e], chatSessionId: 's1', resolveImage: resolve })
    )
    const withoutPics = m.estimateMessagesTokens(
      m.buildSessionMessages({ history: [e], chatSessionId: 's1' })
    )
    assert.ok(withPics > withoutPics, `${withPics} <= ${withoutPics}`)
    // the difference is one picture's rate: the expired one is a text
    // placeholder in both builds, so it cancels out bar the join newlines
    const image = m.estimateContentTokens([
      { type: 'image_url', image_url: { url: PNG_1PX } }
    ])
    assert.ok(
      Math.abs((withPics - withoutPics) - image) < image * 0.15,
      `diff ${withPics - withoutPics} vs picture rate ${image}`
    )
  })

  it('reports the picture count to the indicator', () => {
    const messages = m.buildSessionMessages({
      history: [withImage()], chatSessionId: 's1', resolveImage: resolve
    })
    assert.equal(m.countContextImages(messages), 1)
    assert.equal(m.summarizeContext(messages, { model: 'gpt-4o' }).images, 1)
    assert.equal(m.countContextImages(null), 0)
    assert.equal(m.countContextImages([{ role: 'user', content: 'text only' }]), 0)
  })
})

describe('the Chat wire body keeps the part array intact', () => {
  const { buildRequest } = require('../../../src/app/lib/ai-format.js')

  it('每个 wire 格式都保住图片 part（chat 原样 / responses input_image / anthropic base64 image）', () => {
    const content = [
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: PNG_1PX } }
    ]
    const messages = [{ role: 'user', content }]
    const chat = buildRequest('openai-chat', { model: 'gpt-4o', messages })
    assert.deepEqual(chat.messages[0].content, content)
    // upstream ee8f16af 起 responses/anthropic 也保留图片：responses 用
    // input_image 结构、anthropic 转 base64 image block（不再是纯文本 flatten）
    const resp = buildRequest('openai-responses', { model: 'gpt-4o', messages })
    assert.deepEqual(resp.input[0].content, [
      { type: 'input_text', text: 'look' },
      { type: 'input_image', image_url: PNG_1PX }
    ])
    const ant = buildRequest('anthropic', { model: 'claude', messages })
    assert.deepEqual(ant.messages[0].content, [
      { type: 'text', text: 'look' },
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(40000) }
      }
    ])
  })
})

describe('summarizeContext', () => {
  it('totals messages plus tools and fills the window', () => {
    const messages = [
      { role: 'system', content: 'x'.repeat(350) },
      { role: 'user', content: 'y'.repeat(350) }
    ]
    const info = m.summarizeContext(messages, {
      model: 'gpt-4o',
      tools: [{ type: 'function', function: { name: 'z'.repeat(350) } }]
    })
    assert.equal(info.messagesTokens, 212)
    assert.ok(info.toolsTokens > 100)
    assert.equal(info.tokens, info.messagesTokens + info.toolsTokens)
    assert.equal(info.windowSize, 128000)
    assert.equal(info.windowSource, 'model')
    assert.equal(info.measuredTokens, null)
    assert.ok(Math.abs(info.percent - (info.tokens / 128000) * 100) < 1e-9)
  })

  it('uses the declared window', () => {
    const info = m.summarizeContext([{ role: 'user', content: 'hi' }], {
      model: 'gpt-4o',
      contextLength: 1000
    })
    assert.equal(info.windowSize, 1000)
    assert.equal(info.windowSource, 'config')
    assert.ok(info.percent > 0)
  })
})

describe('formatting', () => {
  it('formats token counts', () => {
    assert.equal(m.formatTokens(0), '0')
    assert.equal(m.formatTokens(999), '999')
    assert.equal(m.formatTokens(4200), '4.2k')
    assert.equal(m.formatTokens(42000), '42k')
    assert.equal(m.formatTokens(128000), '128k')
    assert.equal(m.formatTokens(1048576), '1.0M')
  })

  it('moves to the next unit when a token count rounds up to it', () => {
    assert.equal(m.formatTokens(999.4), '999')
    assert.equal(m.formatTokens(999.5), '1.0k')
    assert.equal(m.formatTokens(9949), '9.9k')
    assert.equal(m.formatTokens(9950), '10k')
    assert.equal(m.formatTokens(999499), '999k')
    assert.equal(m.formatTokens(999500), '1.0M')
    assert.equal(m.formatTokens(999999), '1.0M')
  })

  it('formats percentages', () => {
    assert.equal(m.formatPercent(33.4), '33%')
    assert.equal(m.formatPercent(0.4), '0.4%')
    assert.equal(m.formatPercent(null), '')
  })

  it('grades the usage', () => {
    assert.equal(m.getUsageLevel(0), 'ok')
    assert.equal(m.getUsageLevel(69.9), 'ok')
    assert.equal(m.getUsageLevel(70), 'warn')
    assert.equal(m.getUsageLevel(90), 'danger')
    assert.equal(m.getUsageLevel(140), 'danger')
    assert.equal(m.getUsageLevel(null), 'unknown')
  })
})

describe('image rejection fallback (S2-3)', () => {
  it('only treats 400 as an image rejection', () => {
    assert.equal(m.isImageRequestRejected('Request failed with status code 400: bad content'), true)
    assert.equal(m.isImageRequestRejected('Request failed with status code 401'), false)
    assert.equal(m.isImageRequestRejected('Request failed with status code 429'), false)
    assert.equal(m.isImageRequestRejected('timeout of 30000ms exceeded'), false)
    assert.equal(m.isImageRequestRejected(null), false)
  })

  it('strips image parts but keeps the text and the other messages', () => {
    const messages = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'plain string turn' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look at this' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } }
        ]
      },
      { role: 'assistant', content: 'ok' }
    ]
    const out = m.stripImageParts(messages)
    assert.equal(out.length, messages.length)
    assert.equal(out[0].content, 'sys')
    assert.equal(out[1].content, 'plain string turn')
    assert.equal(out[2].content, 'look at this\n\n[2 attached image(s) omitted]')
    assert.equal(out[3].content, 'ok')
    // 原始列表不被就地改写：重发失败时还要拿它报错
    assert.equal(Array.isArray(messages[2].content), true)
  })

  it('leaves messages without images untouched', () => {
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
    const out = m.stripImageParts(messages)
    assert.equal(out[0], messages[0])
    assert.equal(m.stripImageParts(null), null)
  })
})

it('can retry a failed turn with only its images while retaining earlier text', () => {
  const image = { name: 'example.png', imageFile: 'ref' }
  const history = [
    entry({ id: 'old', prompt: 'earlier', attachments: [image] }),
    entry({ id: 'skip', requestError: 'other failure' }),
    entry({ id: 'retry', prompt: 'current', attachments: [image], requestError: 'limit', omitEarlierImages: true }),
    entry({ id: 'summary', compressed: true, response: 'later summary with same timestamp' })
  ]
  const build = () => m.buildSessionMessages({ history, chatSessionId: 's1', excludeId: 'retry' })
  const messages = build()
  assert.deepEqual(messages.map(m => m.role), ['system', 'user', 'assistant', 'user'])
  assert.equal(messages[1].content, 'earlier')
  assert.equal(messages[3].content[0].text, 'current')
  assert.equal(messages[3].content[1].imageRef.file, 'ref')
  delete history[2].omitEarlierImages
  assert.equal(build()[1].content[1].imageRef.file, 'ref')
})
