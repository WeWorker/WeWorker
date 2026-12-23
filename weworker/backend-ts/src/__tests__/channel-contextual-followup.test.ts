/**
 * 渠道入口的多轮追问：列表展示登记后，像「查看第二条」这样的追问应直连详情，
 * 与桌面普通聊天共用同一套上下文关联与快捷直答。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  tryRoutedTurn: vi.fn(),
  streamChat: vi.fn(),
  resolveWorkModelSettings: vi.fn((_workId, settings) => settings),
  quickReply: vi.fn(),
  beginTurn: vi.fn(),
  discardTurn: vi.fn(),
  clearDisplay: vi.fn(),
}))

vi.mock('../routed-turn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../routed-turn.js')>()
  return { ...actual, tryRoutedTurn: mocks.tryRoutedTurn }
})
vi.mock('../agent.js', () => ({ streamChat: mocks.streamChat }))
vi.mock('../conversation-models.js', () => ({ resolveWorkModelSettings: mocks.resolveWorkModelSettings }))
vi.mock('../contextual-quick-reply.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../contextual-quick-reply.js')>()
  return { ...actual, tryContextualQuickReply: mocks.quickReply }
})
vi.mock('../desktop-webcli-context.js', () => ({
  beginDesktopTurn: mocks.beginTurn,
  discardDesktopTurn: mocks.discardTurn,
  clearDesktopDisplay: mocks.clearDisplay,
}))
vi.mock('../enabled-adapters.js', () => ({ getEnabledAdapterIdSet: () => new Set(['example.com']) }))

import type { Message } from '../works-store.js'
import { runChannelChat } from '../channels/channel-manager.js'

function message(role: string, text: string, workId = 'work-1'): Message {
  return {
    id: `${role}-${text}`,
    work_id: workId,
    role,
    content: [{ type: 'text', text }],
    created_at: '2026-01-01T00:00:00.000Z',
  }
}

const miss = { handled: false, text: '', timing: null, directRoute: { status: 'miss' } }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.tryRoutedTurn.mockResolvedValue(miss)
  mocks.quickReply.mockResolvedValue({ handled: false })
  mocks.streamChat.mockImplementation(async function* () {
    yield { type: 'text_delta', content: '模型回答' }
  })
})

describe('渠道多轮追问', () => {
  it('uses the contextual quick reply for an ordinal follow-up and skips the model', async () => {
    mocks.quickReply.mockImplementation(async (input: {
      workId: string
      persistAssistantMessage?: (workId: string, text: string, timing: Record<string, unknown>) => void
    }) => {
      input.persistAssistantMessage?.(input.workId, '### 条目详情\n\n示例申请', {
        totalMs: 12, llmMs: 0, execMs: 12, steps: 1,
        routeTool: 'example.com.get-item-detail', routeSource: 'contextual-quick-reply',
      })
      return { handled: true }
    })

    const result = await runChannelChat(
      [message('user', '上一问'), message('assistant', '上一答'), message('user', '查看第二条')],
      { webcli_route_enabled: true } as never,
      { channelPermissionMode: 'full' },
    )

    expect(result.text).toContain('条目详情')
    expect(result.timing).toMatchObject({
      type: 'timing', routeTool: 'example.com.get-item-detail', routeSource: 'contextual-quick-reply',
    })
    expect(mocks.streamChat).not.toHaveBeenCalled()
    const routedInput = mocks.tryRoutedTurn.mock.calls[0][0] as { turnId: string; webcliContext?: unknown }
    expect(routedInput).toMatchObject({ workId: 'work-1', webcliContext: { enabled: true } })
    expect(mocks.quickReply).toHaveBeenCalledWith(expect.objectContaining({
      message: '查看第二条', workId: 'work-1', turnId: routedInput.turnId,
      enabledAdapterIds: expect.any(Set),
    }))
    expect(mocks.beginTurn).toHaveBeenCalledWith('work-1', routedInput.turnId)
    expect(mocks.discardTurn).toHaveBeenCalledWith('work-1', routedInput.turnId)
    expect(mocks.clearDisplay).not.toHaveBeenCalled()
  })

  it('clears the previous display and runs the model when the follow-up cannot be answered', async () => {
    const result = await runChannelChat(
      [message('user', '上一问'), message('assistant', '上一答'), message('user', '查看第二条')],
      { webcli_route_enabled: true } as never,
      { channelPermissionMode: 'full' },
    )

    expect(result.text).toBe('模型回答')
    expect(mocks.quickReply).toHaveBeenCalledTimes(1)
    expect(mocks.streamChat).toHaveBeenCalledTimes(1)
    expect(mocks.clearDisplay).toHaveBeenCalledWith('work-1')
    expect(mocks.discardTurn).toHaveBeenCalledWith('work-1', expect.any(String))
  })

  it('strips desktop action buttons from channel list answers but keeps row data', async () => {
    mocks.tryRoutedTurn.mockResolvedValue({
      handled: true,
      text: '| 条目编号 | 标题 | 操作 |\n| --- | --- | --- |\n| 24122689 | 示例申请 | [查看详情](weworker-action://send?text=example) |',
      timing: { totalMs: 10, llmMs: 0, execMs: 10, steps: 1, routeTool: 'example.com.list-items' },
    })
    const result = await runChannelChat([message('user', '我的示例列表')], {} as never, { channelPermissionMode: 'full' })
    expect(result.text).toContain('| 条目编号 | 标题 |')
    expect(result.text).toContain('24122689')
    expect(result.text).not.toContain('weworker-action')
    expect(result.text).not.toContain('操作')
  })

  it('does not start the contextual subprocess for a message without follow-up cues', async () => {
    await runChannelChat([message('user', '解释一下这个问题')], { webcli_route_enabled: true } as never, { channelPermissionMode: 'full' })

    expect(mocks.quickReply).not.toHaveBeenCalled()
    expect(mocks.streamChat).toHaveBeenCalledTimes(1)
  })

  it('leaves contextual tracking off when the WebCLI route setting is disabled', async () => {
    await runChannelChat([message('user', '我的示例列表')], {} as never, { channelPermissionMode: 'full' })

    const routedInput = mocks.tryRoutedTurn.mock.calls[0][0] as Record<string, unknown>
    expect(routedInput.webcliContext).toBeUndefined()
    expect(mocks.quickReply).not.toHaveBeenCalled()
    expect(mocks.beginTurn).not.toHaveBeenCalled()
  })

  it('does not track context for qa_only or dedicated agent turns', async () => {
    await runChannelChat([message('user', '查看第二条')], { webcli_route_enabled: true } as never, { channelPermissionMode: 'qa_only' })
    expect(mocks.tryRoutedTurn.mock.calls[0][0]).not.toHaveProperty('webcliContext')
    expect(mocks.quickReply).not.toHaveBeenCalled()

    vi.clearAllMocks()
    mocks.tryRoutedTurn.mockResolvedValue(miss)
    await runChannelChat([message('user', '查看第二条')], { webcli_route_enabled: true } as never, { channelPermissionMode: 'full', dedicatedAgent: true })
    expect(mocks.tryRoutedTurn).not.toHaveBeenCalled()
    expect(mocks.quickReply).not.toHaveBeenCalled()
    expect(mocks.beginTurn).not.toHaveBeenCalled()
  })
})
