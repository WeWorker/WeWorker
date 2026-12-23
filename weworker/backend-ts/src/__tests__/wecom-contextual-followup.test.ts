/**
 * 企业微信通道的多轮追问：列表展示登记后，「查看第二条」直连详情，
 * 与桌面普通聊天共用上下文关联；不可直答时清掉旧展示并照常走模型。
 */
import { beforeEach, expect, it, vi } from 'vitest'
import type { ContentBlock, Message } from '../works-store.js'

const fixture = vi.hoisted(() => ({
  messages: [] as Message[],
  streamChat: vi.fn(),
  route: vi.fn(),
  quickReply: vi.fn(),
  beginTurn: vi.fn(),
  discardTurn: vi.fn(),
  clearDisplay: vi.fn(),
  resolveModel: vi.fn((_id, settings) => settings),
  work: { id: 'example-channel-work', title: 'Example conversation' },
}))

vi.mock('../agent.js', () => ({ streamChat: fixture.streamChat }))
vi.mock('../conversation-models.js', () => ({ resolveWorkModelSettings: fixture.resolveModel }))
vi.mock('../routed-turn.js', () => ({
  tryRoutedTurn: fixture.route,
  historyBeforeLastUser: (messages: Message[]) => messages.slice(0, -1),
}))
vi.mock('../contextual-quick-reply.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../contextual-quick-reply.js')>()
  return { ...actual, tryContextualQuickReply: fixture.quickReply }
})
vi.mock('../desktop-webcli-context.js', () => ({
  beginDesktopTurn: fixture.beginTurn,
  discardDesktopTurn: fixture.discardTurn,
  clearDesktopDisplay: fixture.clearDisplay,
}))
vi.mock('../config.js', () => ({
  getSettings: () => ({ api_key: 'fixture', webcli_route_enabled: true }),
  getUserDirectory: () => process.cwd(),
}))
vi.mock('../enabled-adapters.js', () => ({ getEnabledAdapterIdSet: () => new Set(['example.com']) }))
vi.mock('../style-settings.js', () => ({ resolveStyleId: () => null }))
vi.mock('../title-utils.js', () => ({ generateTitle: () => 'Example', generateTitleWithLLM: async () => null }))
vi.mock('../tools.js', () => ({ resolveToolDisplayName: (name: string) => name }))
vi.mock('../channels/site-auth-notifier.js', () => ({
  siteAuthChannelNotifier: {
    registerTurn: () => ({ close() {}, observeToolCall() {}, finishToolCall() {} }),
  },
}))
vi.mock('../works-store.js', () => ({
  saveChannelNotifyTarget() {}, markExternalWrite() {},
  getOrCreateChannelWork: () => ({ work: fixture.work, created: false }),
  getWorkWithMessages: () => ({ ...fixture.work, messages: [...fixture.messages] }),
  appendMessage: (workId: string, role: string, content: ContentBlock[]) => {
    fixture.messages.push({
      id: `example-message-${fixture.messages.length}`, work_id: workId, role,
      content: structuredClone(content), created_at: new Date().toISOString(),
    })
  },
}))

import { WecomChannel } from '../channels/wecom-channel.js'

function bot() {
  const replies: string[] = []
  const channel = new WecomChannel({ enabled: true, bot_id: 'example-bot', secret: 'fixture' }, {
    channelKey: 'wecom', titleLabel: () => 'Example', welcomeText: () => '',
    authorize: () => ({ kind: 'allow', mode: 'full' }), memoryScope: () => ({ user: 'example-user' }), chatOptions: () => ({}),
  })
  ;(channel as any)._send = (frame: any) => replies.push(frame.body.stream.content)
  const send = (text: string) => (channel as any)._onMessage({
    headers: { req_id: 'example-request' },
    body: { from: { userid: 'example-user' }, chattype: 'single', msgtype: 'text', text: { content: text } },
  }) as Promise<void>
  return { replies, send }
}

const miss = { handled: false, text: '', timing: null, directRoute: { status: 'miss' } }

beforeEach(() => {
  fixture.messages = []
  vi.clearAllMocks()
  fixture.route.mockResolvedValue(miss)
  fixture.quickReply.mockResolvedValue({ handled: false })
  fixture.resolveModel.mockImplementation((_id, settings) => settings)
  fixture.streamChat.mockImplementation(async function* () {
    yield { type: 'text_delta', content: '模型回答' }
  })
})

it('answers an ordinal follow-up without invoking the model', async () => {
  fixture.quickReply.mockImplementation(async (input: {
    workId: string
    persistAssistantMessage?: (workId: string, text: string, timing: Record<string, unknown>) => void
  }) => {
    input.persistAssistantMessage?.(input.workId, '### 条目详情\n\n示例申请', {
      totalMs: 12, llmMs: 0, execMs: 12, steps: 1,
      routeTool: 'example.com.get-item-detail', routeSource: 'contextual-quick-reply',
    })
    return { handled: true }
  })
  const b = bot()
  await b.send('查看第二条')

  expect(fixture.streamChat).not.toHaveBeenCalled()
  expect(b.replies.join('')).toContain('条目详情')
  const assistant = fixture.messages.filter(message => message.role === 'assistant').at(-1)
  expect(assistant?.content).toEqual(expect.arrayContaining([
    { type: 'text', text: '### 条目详情\n\n示例申请' },
    expect.objectContaining({ type: 'timing', routeTool: 'example.com.get-item-detail' }),
  ]))
  const routedInput = fixture.route.mock.calls[0][0] as { turnId: string; webcliContext?: unknown }
  expect(routedInput.webcliContext).toEqual({ enabled: true, signal: expect.any(AbortSignal) })
  expect(fixture.quickReply).toHaveBeenCalledWith(expect.objectContaining({
    message: '查看第二条', workId: fixture.work.id, turnId: routedInput.turnId,
  }))
  expect(fixture.beginTurn).toHaveBeenCalledWith(fixture.work.id, routedInput.turnId)
  expect(fixture.discardTurn).toHaveBeenCalledWith(fixture.work.id, routedInput.turnId)
  expect(fixture.clearDisplay).not.toHaveBeenCalled()
})

it('clears the previous display and falls back to the model when no quick reply is available', async () => {
  const b = bot()
  await b.send('查看第二条')

  expect(fixture.streamChat).toHaveBeenCalledTimes(1)
  expect(fixture.quickReply).toHaveBeenCalledTimes(1)
  expect(fixture.clearDisplay).toHaveBeenCalledWith(fixture.work.id)
  expect(b.replies.join('')).toContain('模型回答')
})
