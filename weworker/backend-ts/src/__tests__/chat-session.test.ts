import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Settings } from '../config.js'
import type { Message } from '../works-store.js'

const mocks = vi.hoisted(() => ({ query: vi.fn(), directory: '', mcpContexts: [] as unknown[] }))
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: mocks.query }))
vi.mock('../config.js', () => ({
  getConfigDirectory: () => mocks.directory,
  getUserDirectory: () => path.join(mocks.directory, 'user-files'),
  getOpenBrowserAllowedOrigins: () => [],
  getUserDirectoryBlacklist: () => [],
  getSiteEnabled: () => false,
}))
vi.mock('../tools.js', () => ({
  buildMcpServer: (context: unknown) => {
    mocks.mcpContexts.push(context)
    return {}
  },
  getMcpToolDefinitionSummary: () => '',
}))
vi.mock('../logger.js', () => ({ createLogger: () => ({ info() {}, error() {}, warn() {}, debug() {} }) }))
vi.mock('../adapter-parser.js', () => ({ parseAllAdapters: () => new Map() }))
vi.mock('../webcli-path.js', () => ({ resolveWebcliDir: () => path.join(mocks.directory, 'webcli') }))
vi.mock('../user-directory-access.js', () => ({
  buildAgentFilesystemSettings: () => ({}),
  createUnifiedToolGuard: () => async () => ({ behavior: 'allow' }),
}))

import { buildPromptString, HISTORY_REPLAY_HEADER, streamChat } from '../agent.js'
import {
  ChatSession,
  PromptQueue,
  disposeAllChatSessions,
  disposeChatSession,
  listChatSessions,
  registerChatSession,
  sweepIdleChatSessions,
  CHAT_SESSION_IDLE_MS,
  CHAT_SESSION_MAX_SESSIONS,
  CHAT_SESSION_WARM_IDLE_MS,
} from '../chat-session.js'
import { clearDesktopAdapterCatalogCache } from '../adapter-catalog-cache.js'
import { conversationModels, createConversationModelStore, resolveWorkModelSettings } from '../conversation-models.js'

type Request = { prompt: string | AsyncIterable<{ message: { content: string } }>; options: Record<string, any> }

/** Fake CLI: streaming input answers every pushed message; a string prompt answers once. */
function installFakeCli(behavior: { hold?: Promise<void>; toolCall?: boolean; failTurn?: number; modelUsage?: boolean; zeroUsage?: boolean; delayedUsage?: boolean } = {}) {
  const sessions: Array<{ request: Request; received: string[]; closed: boolean }> = []
  mocks.query.mockImplementation((request: Request) => {
    const state = { request, received: [] as string[], closed: false }
    sessions.push(state)
    let release: () => void = () => {}
    const closedSignal = new Promise<void>((resolve) => { release = resolve })
    const answer = async function* (index: number) {
      yield { type: 'system', subtype: 'init', session_id: 'fixture-session' }
      if (behavior.toolCall) {
        yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: `tool-${index}`, name: 'Bash', input: { command: 'webcli call example.com.list' } }] } }
        await Promise.race([behavior.hold, closedSignal])
        if (state.closed) return
      }
      if (behavior.modelUsage) {
        yield { type: 'assistant', parent_tool_use_id: null, message: { content: [], usage: { input_tokens: 30, cache_read_input_tokens: 50 } } }
        yield { type: 'assistant', parent_tool_use_id: null, message: { content: [], usage: { input_tokens: 40, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 } } }
        yield { type: 'assistant', parent_tool_use_id: 'fixture-subagent', message: { content: [], usage: { input_tokens: 9000 } } }
      }
      if (behavior.zeroUsage) {
        yield { type: 'assistant', parent_tool_use_id: null, message: { content: [], usage: { input_tokens: 0, cache_read_input_tokens: 0 } } }
      }
      if (behavior.delayedUsage) {
        yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { usage: { input_tokens: 0, cache_read_input_tokens: 0 } } } }
        yield { type: 'assistant', parent_tool_use_id: null, message: { content: [], usage: { input_tokens: 0, cache_read_input_tokens: 0 } } }
        yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_delta', usage: { input_tokens: 200, cache_read_input_tokens: 1200 } } }
      }
      const failed = behavior.failTurn === index
      yield { type: 'result', subtype: failed ? 'error_during_execution' : 'success', is_error: failed, errors: failed ? ['fixture failure'] : [], result: `reply ${index}`, usage: { input_tokens: 10, output_tokens: 2 } }
    }
    return {
      async *[Symbol.asyncIterator]() {
        if (typeof request.prompt === 'string') {
          state.received.push(request.prompt)
          yield* answer(1)
          return
        }
        let index = 0
        for await (const message of request.prompt) {
          if (state.closed) return
          state.received.push(message.message.content)
          index += 1
          yield* answer(index)
          if (state.closed) return
        }
      },
      close() {
        state.closed = true
        release()
      },
    }
  })
  return sessions
}

function message(id: string, text: string, role: Message['role'] = 'user'): Message {
  return { id, work_id: 'work-a', role, content: [{ type: 'text', text }], created_at: '' }
}

const settings = { active_provider: 'anthropic', api_key: 'test-only', base_url: 'https://api.anthropic.com', model: 'test-model', context_limit: 1_000_000 } as Settings
const baseOptions = { workId: 'work-a', memoryEnabled: false, reuseSession: true }

async function collect(messages: Message[], overrides: Record<string, unknown> = {}, turnSettings = settings, abort?: AbortController) {
  const events = []
  for await (const event of streamChat(messages, turnSettings, abort, { ...baseOptions, ...overrides })) events.push(event)
  return events
}

beforeEach(() => {
  mocks.directory = fs.mkdtempSync(path.join(os.tmpdir(), 'weworker-chat-session-test-'))
  for (const name of ['webcli', 'webcli-browser', 'webcli-api-exploration']) {
    const skillDir = path.join(mocks.directory, 'webcli/skills', name)
    fs.mkdirSync(skillDir, { recursive: true })
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `---\nname: ${name}\ndescription: Public read-only list fixture\n---\nRead https://example.com/items`)
  }
  const builtinDir = path.join(mocks.directory, 'builtin')
  fs.mkdirSync(builtinDir, { recursive: true })
  fs.writeFileSync(path.join(builtinDir, '.profile.json'), JSON.stringify({ schema_version: 1, profile: 'public', adapters: [], legacy: [] }))
  vi.stubEnv('WEWORKER_BUILD_PROFILE', 'public')
  vi.stubEnv('WEWORKER_BUILTIN_ADAPTERS_DIR', builtinDir)
  vi.stubEnv('WEWORKER_USER_ADAPTERS_DIR', path.join(mocks.directory, 'adapters'))
  vi.stubEnv('WEBCLI_ADAPTERS_DIR', path.join(mocks.directory, 'adapters'))
  vi.stubEnv('WEWORKER_ADAPTER_DATA_DIR', path.join(mocks.directory, 'adapter-data'))
  vi.stubEnv('WEWORKER_CLAUDE_CODE_PATH', process.execPath)
  clearDesktopAdapterCatalogCache()
  mocks.query.mockReset()
  mocks.mcpContexts.length = 0
})

afterEach(() => {
  disposeAllChatSessions('test')
  clearDesktopAdapterCatalogCache()
  vi.unstubAllEnvs()
  fs.rmSync(mocks.directory, { recursive: true, force: true })
})

it('uses only the resolved Workshop runtime for an owned generation turn', async () => {
  const sessions = installFakeCli()
  fs.writeFileSync(path.join(mocks.directory, 'exploration-conversations.json'), JSON.stringify({ version: 1, entries: [{
    workId: 'work-a', explorationId: 'example-exploration', runId: 'example-run',
    modelSelection: { provider: 'fixture-config', model: 'pinned-workshop' },
  }] }))
  vi.stubEnv('WEBWRIGHT_HOME', path.join(mocks.directory, 'webwright'))
  const taskDirectory = path.join(mocks.directory, 'webwright', 'tasks', 'example-exploration', '.server')
  fs.mkdirSync(taskDirectory, { recursive: true })
  fs.writeFileSync(path.join(taskDirectory, 'task.json'), JSON.stringify({ task_id: 'example-exploration', activity_type: 'exploration' }))
  const ordinary = vi.spyOn(conversationModels, 'getRecord')
  try {
    await collect([], { warmupOnly: true })
    expect(sessions).toHaveLength(0)
    expect(await collect([message('u1', 'Example task')])).toEqual([expect.objectContaining({ type: 'error' })])
    const defaults = { ...settings, model_configurations: { 'fixture-config': {
      provider_id: 'custom', model: 'ordinary-model', api_key: 'fixture-workshop-key', auth_type: 'api_key' as const,
      weworker_protocol: 'openai_chat_completions' as const,
      base_url: 'https://example.org/workshop', context_limit: 128_000, openai_base_url: '',
    } } }
    const workshopSettings = resolveWorkModelSettings('work-a', defaults)
    const events = await collect([message('u1', 'Example task')], { directRoute: { status: 'miss' } }, workshopSettings)
    expect(events.filter(event => event.type === 'error')).toEqual([])
    expect(events).toContainEqual(expect.objectContaining({ type: 'done' }))
    expect(sessions).toHaveLength(1)
    expect(sessions[0].request.options).toMatchObject({ model: 'pinned-workshop', env: {
      ANTHROPIC_MODEL: 'pinned-workshop', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'pinned-workshop',
      ANTHROPIC_BASE_URL: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/), ANTHROPIC_AUTH_TOKEN: 'fixture-workshop-key',
    } })
    expect(ordinary).not.toHaveBeenCalled()
  } finally { ordinary.mockRestore(); vi.unstubAllEnvs() }
})

describe('desktop chat session reuse', () => {
  it('applies persisted conversation budgets to SDK launches and replaces a warmed session', async () => {
    const store = createConversationModelStore(path.join(mocks.directory, 'conversation-models.json'))
    const read = vi.spyOn(conversationModels, 'getRecord').mockImplementation(store.getRecord)
    try {
      const sessions = installFakeCli()
      store.setContextLimit('work-a', 64_000)
      await collect([], { warmupOnly: true })
      store.setContextLimit('work-a', 960_000)
      const events = await collect([message('u1', 'first question')])
      expect(sessions).toHaveLength(2)
      expect(sessions[0].closed).toBe(true)
      for (const [index, limit] of [[0, '64000'], [1, '960000']] as const) {
        expect(sessions[index].request.options.env).toMatchObject({
          CLAUDE_CODE_MAX_CONTEXT_TOKENS: limit, CLAUDE_CODE_AUTO_COMPACT_WINDOW: limit,
        })
      }
      expect(events.find(event => event.type === 'context_snapshot')?.context?.context_limit).toBe(960_000)
    } finally {
      read.mockRestore()
    }
  })
  it('restarts the native session when its configured context window changes', async () => {
    const sessions = installFakeCli()
    const first = message('u1', 'first question')
    await collect([first])
    await collect([first, message('a1', 'first answer', 'assistant'), message('u2', 'next question')], {}, {
      ...settings, context_limit: 2_000_000,
    })
    expect(sessions).toHaveLength(2)
    expect(sessions[0].closed).toBe(true)
    expect(sessions[1].request.options.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('2000000')
    expect(sessions[1].request.options.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('2000000')
  })
  it('calibrates the final snapshot from delayed stream usage instead of placeholder zeros', async () => {
    installFakeCli({ delayedUsage: true })
    const events = await collect([message('u1', 'fixture question')])
    const usage = events.find(event => event.type === 'usage')?.usage
    expect(usage?.total_input_tokens).toBe(10)
    expect(usage?.context_input_tokens).toBe(1400)
    const end = events.filter(event => event.type === 'context_snapshot').at(-1)?.context
    expect(end?.token_source).toBe('provider_calibrated')
    expect(end?.displayed_total_tokens).toBe(1400)
    expect(end?.categories.reduce((sum, item) => sum + (item.calibrated_tokens ?? 0), 0)).toBe(1400)
  })

  it('keeps estimates when the latest model usage is zero instead of retaining a previous request', async () => {
    installFakeCli({ modelUsage: true, zeroUsage: true })
    const events = await collect([message('u1', 'hello')])
    const usage = events.find(event => event.type === 'usage')?.usage
    expect(usage?.context_input_tokens).toBeUndefined()
    const end = events.filter(event => event.type === 'context_snapshot').at(-1)?.context
    expect(end?.token_source).toBe('estimated')
    expect(end?.displayed_total_tokens).toBeGreaterThan(0)
  })

  it('uses only the latest main model input for context while preserving billing usage', async () => {
    installFakeCli({ modelUsage: true })
    const events = await collect([message('u1', 'fixture question')])
    const usage = events.find(event => event.type === 'usage')?.usage
    expect(usage?.total_input_tokens).toBe(10)
    expect(usage?.context_input_tokens).toBe(160)
    const end = events.filter(event => event.type === 'context_snapshot').at(-1)?.context
    expect(end?.actual_input_tokens).toBe(160)
    expect(end?.displayed_total_tokens).toBe(160)
  })

  it('restarts after earlier message content changes without an ID change', async () => {
    const sessions = installFakeCli()
    await collect([message('u1', 'original question')])
    await collect([message('u1', 'edited question'), message('a1', 'reply 1', 'assistant'), message('u2', 'continue')])
    expect(mocks.query).toHaveBeenCalledTimes(2)
    expect(sessions[0].closed).toBe(true)
    expect(sessions[1].received[0]).toContain('edited question')
  })

  it('restarts after a project Skill body changes with its name and description unchanged', async () => {
    const directory = path.join(mocks.directory, 'user-files/.claude/skills/fixture-skill')
    fs.mkdirSync(directory, { recursive: true })
    const file = path.join(directory, 'SKILL.md')
    fs.writeFileSync(file, '---\nname: fixture-skill\ndescription: fixture instructions\n---\nOriginal body')
    const sessions = installFakeCli()
    const first = [message('u1', 'first question')]
    await collect(first)
    fs.appendFileSync(file, '\nUpdated instructions')
    await collect([...first, message('a1', 'reply 1', 'assistant'), message('u2', 'continue')])
    expect(mocks.query).toHaveBeenCalledTimes(2)
    expect(sessions[0].closed).toBe(true)
  })

  it('keeps an unchanged session reusable after SDK version initialization', async () => {
    const sessions = installFakeCli()
    vi.stubEnv('CLAUDE_AGENT_SDK_VERSION', '')
    await collect([], { warmupOnly: true })
    vi.stubEnv('CLAUDE_AGENT_SDK_VERSION', 'fixture-sdk-version')
    await collect([message('u1', 'first question')])
    expect(mocks.query).toHaveBeenCalledTimes(1)
    expect(sessions[0].closed).toBe(false)
  })

  it('defaults cold and prewarmed sessions to explicit thinking off and rebuilds when enabled', async () => {
    const sessions = installFakeCli()
    await collect([], { warmupOnly: true })
    const first = [message('u1', 'First question')]
    await collect(first)
    expect(mocks.query).toHaveBeenCalledTimes(1)
    expect(sessions[0].request.options.thinking).toEqual({ type: 'disabled' })
    expect(sessions[0].request.options).not.toHaveProperty('effort')
    expect(JSON.parse(sessions[0].request.options.env.CLAUDE_CODE_EXTRA_BODY).thinking).toEqual({ type: 'disabled' })
    const second = [...first, message('a1', 'reply 1', 'assistant'), message('u2', 'Second question')]
    await collect(second, { thinkingEffort: 'high' })
    expect(mocks.query).toHaveBeenCalledTimes(2)
    expect(sessions[0].closed).toBe(true)
    expect(sessions[1].request.options.effort).toBe('high')
    expect(sessions[1].request.options).not.toHaveProperty('thinking')
    expect(JSON.parse(sessions[1].request.options.env.CLAUDE_CODE_EXTRA_BODY)).not.toHaveProperty('thinking')
    await collect([...second, message('a2', 'reply 1', 'assistant'), message('u3', 'Third question')], { thinkingEffort: 'off' })
    expect(mocks.query).toHaveBeenCalledTimes(3)
    expect(sessions[1].closed).toBe(true)
    expect(sessions[2].request.options.thinking).toEqual({ type: 'disabled' })
  })

  it('replays history with a readable header', () => {
    const prompt = buildPromptString([message('u1', '第一问'), message('a1', '第一答', 'assistant'), message('u2', '第二问')])
    expect(prompt.startsWith(`${HISTORY_REPLAY_HEADER}\n`)).toBe(true)
    expect(prompt).toContain('[当前用户消息]\n第二问')
  })

  it('keeps one CLI for consecutive turns and sends only the new message', async () => {
    const sessions = installFakeCli()
    const first = [message('u1', '第一问')]
    await collect(first)
    const second = [...first, message('a1', 'reply 1', 'assistant'), message('u2', '第二问')]
    const events = await collect(second)
    expect(mocks.query).toHaveBeenCalledTimes(1)
    expect(typeof sessions[0].request.prompt).not.toBe('string')
    expect(sessions[0].received).toEqual(['第一问', '第二问'])
    expect(events.some((event) => event.type === 'error')).toBe(false)
    expect(listChatSessions()).toEqual([{ workId: 'work-a', busy: false, turns: 2 }])
  })

  it('rediscovers shared Skill body updates in an existing chat even when its index is unchanged', async () => {
    const sessions = installFakeCli()
    const first = [message('u1', '封装公开列表查询')]
    await collect(first)
    const file = path.join(mocks.directory, 'webcli/skills/webcli-api-exploration/SKILL.md')
    fs.appendFileSync(file, '\nUpdated read-only verification contract')
    await collect([...first, message('a1', 'reply 1', 'assistant'), message('u2', '继续查询')])
    expect(mocks.query).toHaveBeenCalledTimes(2)
    expect(sessions[0].closed).toBe(true)
    expect(fs.readFileSync(path.join(mocks.directory, 'claude-config/skills/webcli-api-exploration/SKILL.md'), 'utf8')).toContain('Updated read-only verification contract')
    expect(sessions[1].request.options.env.PATH.split(path.delimiter)[0]).toBe(path.join(mocks.directory, 'webcli'))
  })

  it('reports missing shared instructions before starting a model or reusing an old session', async () => {
    const sessions = installFakeCli()
    const first = [message('u1', '读取公开列表')]
    await collect(first)
    fs.renameSync(path.join(mocks.directory, 'webcli/skills/webcli-api-exploration'), path.join(mocks.directory, 'missing-skill'))
    const events = await collect([...first, message('a1', 'reply 1', 'assistant'), message('u2', '继续探索')])
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', content: expect.stringContaining('重新构建 WebCLI') }))
    expect(sessions[0].received).toHaveLength(1)
    expect(mocks.query).toHaveBeenCalledTimes(1)
  })

  it('starts a fresh CLI from stored history when earlier messages changed', async () => {
    const sessions = installFakeCli()
    await collect([message('u1', '第一问')])
    await collect([message('u1-edited', '改过的问题'), message('a1', 'reply 1', 'assistant'), message('u2', '第二问')])
    expect(mocks.query).toHaveBeenCalledTimes(2)
    expect(sessions[0].closed).toBe(true)
    expect(sessions[1].received[0]).toContain(HISTORY_REPLAY_HEADER)
    expect(sessions[1].received[0]).toContain('改过的问题')
  })

  it('keeps the current site toolkit prompt on both the first and reused turns', async () => {
    const sessions = installFakeCli()
    const first = [message('u1', 'First site question')]
    await collect(first, { siteToolkitPrompt: 'Site A tool catalog' })
    await collect([...first, message('a1', 'reply 1', 'assistant'), message('u2', 'Second site question')], {
      siteToolkitPrompt: 'Site B tool catalog',
    })
    expect(mocks.query).toHaveBeenCalledTimes(1)
    expect(sessions[0].received[0]).toContain('Site A tool catalog')
    expect(sessions[0].received[1]).toBe('Site B tool catalog\n\nSecond site question')
  })

  it('injects site toolkit context after adopting a prewarmed session', async () => {
    const sessions = installFakeCli()
    await collect([], { warmupOnly: true })
    await collect([message('u1', 'First question')], { siteToolkitPrompt: 'Site tool catalog' })
    expect(mocks.query).toHaveBeenCalledTimes(1)
    expect(sessions[0].received[0]).toContain('Site tool catalog')
    expect(sessions[0].received[0]).toContain('First question')
  })

  it('does not reuse a session after an unseen user message (for example a routed answer)', async () => {
    installFakeCli()
    await collect([message('u1', '第一问')])
    await collect([
      message('u1', '第一问'), message('a1', 'reply 1', 'assistant'),
      message('u-route', '直调查询'), message('a-route', '直调结果', 'assistant'), message('u2', '第二问'),
    ])
    expect(mocks.query).toHaveBeenCalledTimes(2)
  })

  it.each(['model', 'api_key', 'base_url'])('starts a fresh CLI when %s changes', async field => {
    const sessions = installFakeCli()
    const first = [message('u1', '第一问')]
    await collect(first)
    await collect([...first, message('a1', 'reply 1', 'assistant'), message('u2', '第二问')], {}, { ...settings, [field]: field === 'base_url' ? 'https://example.org' : 'fixture-changed' })
    expect(mocks.query).toHaveBeenCalledTimes(2)
    expect(sessions[0].closed).toBe(true)
    expect(sessions[1].received[0]).toContain('第二问')
  })

  it('uses the explicitly configured executable without shell lookup', async () => {
    const sessions = installFakeCli()
    await collect([message('u1', 'Fixture question')])
    expect(sessions[0].request.options.pathToClaudeCodeExecutable).toBe(process.execPath)
  })

  it('does not close a retained session when the completed HTTP request is aborted', async () => {
    const sessions = installFakeCli()
    const controller = new AbortController()
    const first = [message('u1', 'Fixture question')]
    await collect(first, {}, settings, controller)
    controller.abort()
    expect(sessions[0].closed).toBe(false)
    await collect([...first, message('a1', 'reply 1', 'assistant'), message('u2', 'Next question')])
    expect(mocks.query).toHaveBeenCalledTimes(1)
    expect(sessions[0].request.options.abortController).not.toBe(controller)
  })

  it('closes the session after a failed turn', async () => {
    const sessions = installFakeCli({ failTurn: 1 })
    const events = await collect([message('u1', '第一问')])
    expect(events.some((event) => event.type === 'error')).toBe(true)
    expect(sessions[0].closed).toBe(true)
    expect(listChatSessions()).toEqual([])
  })

  it('closes the CLI when the turn is aborted and starts a new one next time', async () => {
    const sessions = installFakeCli({ toolCall: true, hold: new Promise(() => {}) })
    const abort = new AbortController()
    const events = []
    for await (const event of streamChat([message('u1', '第一问')], settings, abort, baseOptions)) {
      events.push(event)
      if (event.type === 'tool_call_start') abort.abort()
    }
    expect(sessions[0].closed).toBe(true)
    expect(listChatSessions()).toEqual([])
    mocks.query.mockClear()
    const next = installFakeCli()
    await collect([message('u1', '第一问'), message('u2', '再试一次')])
    expect(mocks.query).toHaveBeenCalledTimes(1)
    expect(next[0].received[0]).toContain('再试一次')
    expect(listChatSessions()).toEqual([{ workId: 'work-a', busy: false, turns: 1 }])
  })

  it('runs a concurrent turn of the same work as a one-off query', async () => {
    let releaseFirst: () => void = () => {}
    const sessions = installFakeCli({ toolCall: true, hold: new Promise<void>((resolve) => { releaseFirst = resolve }) })
    const first = [message('u1', '第一问')]
    const running = collect(first)
    await vi.waitFor(() => expect(sessions[0]?.received).toEqual(['第一问']))
    const concurrent = collect([...first, message('u2', '并发问题')])
    await vi.waitFor(() => expect(sessions).toHaveLength(2))
    expect(typeof sessions[1].request.prompt).toBe('string')
    releaseFirst()
    await Promise.all([running, concurrent])
    expect(sessions[0].closed).toBe(false)
    expect(listChatSessions()).toEqual([{ workId: 'work-a', busy: false, turns: 1 }])
  })

  it('keeps the endpoint relay alive for the session and closes it with the session', async () => {
    const sessions = installFakeCli()
    await collect([message('u1', '第一问')], {}, {
      ...settings, base_url: 'https://example.com/arbitrary-endpoint?version=1', base_url_is_full: true,
    })
    const relayUrl = sessions[0].request.options.env.ANTHROPIC_BASE_URL as string
    expect(relayUrl).toMatch(/^http:\/\/127\.0\.0\.1:/)
    expect((await fetch(`${relayUrl}/v1/models`)).status).toBe(404)
    disposeChatSession('work-a', 'test')
    await vi.waitFor(async () => { await expect(fetch(`${relayUrl}/v1/models`)).rejects.toThrow() })
  })

  it('keeps one-off behavior for channel and compaction runs', async () => {
    const sessions = installFakeCli()
    await collect([message('u1', '第一问')], { channelAskUserHandler: async () => 'ok' })
    await collect([message('u1', '第一问')], { streaming: false })
    expect(sessions.every((session) => typeof session.request.prompt === 'string')).toBe(true)
    expect(listChatSessions()).toEqual([])
  })
})

describe('chat session pre-start', () => {
  async function warmup(overrides: Record<string, unknown> = {}, turnSettings = settings, messages: Message[] = []) {
    for await (const _event of streamChat(messages, turnSettings, undefined, { ...baseOptions, warmupOnly: true, ...overrides })) { /* drain */ }
  }

  it('starts a work session before the first message and uses it for that turn', async () => {
    const sessions = installFakeCli()
    const history = [message('u0', '旧问题'), message('a0', '旧回答', 'assistant')]
    await warmup({}, settings, history)
    expect(mocks.query).toHaveBeenCalledTimes(1)
    expect(sessions[0].received).toEqual([])
    expect(listChatSessions()).toEqual([{ workId: 'work-a', busy: false, turns: 0 }])
    // A second warm-up is a no-op while the session exists.
    await warmup({}, settings, history)
    expect(mocks.query).toHaveBeenCalledTimes(1)

    await collect([...history, message('u1', '新问题')])
    expect(mocks.query).toHaveBeenCalledTimes(1)
    // The warm CLI has no history yet, so the first turn carries the full replay.
    expect(sessions[0].received[0]).toContain(HISTORY_REPLAY_HEADER)
    expect(sessions[0].received[0]).toContain('新问题')
    expect(listChatSessions()).toEqual([{ workId: 'work-a', busy: false, turns: 1 }])
  })

  it('binds a spare session to the first new work that matches its configuration', async () => {
    const sessions = installFakeCli()
    await warmup({ workId: undefined })
    expect(listChatSessions()).toEqual([])
    const context = mocks.mcpContexts.at(-1) as { workIdRef: { current: string | null } }
    expect(context.workIdRef.current).toBeNull()

    await collect([message('u1', '第一问')])
    expect(mocks.query).toHaveBeenCalledTimes(1)
    expect(sessions[0].received).toEqual(['第一问'])
    expect(context.workIdRef.current).toBe('work-a')
    expect(listChatSessions()).toEqual([{ workId: 'work-a', busy: false, turns: 1 }])
  })

  it('keeps a spare built for another configuration and starts a separate session', async () => {
    const sessions = installFakeCli()
    await warmup({ workId: undefined }, { ...settings, model: 'other-model' })
    await collect([message('u1', '第一问')])
    expect(mocks.query).toHaveBeenCalledTimes(2)
    expect(sessions[0].closed).toBe(false)
    expect(sessions[1].received).toEqual(['第一问'])
    disposeAllChatSessions('test')
    expect(sessions[0].closed).toBe(true)
  })

  it('closes unused warm sessions sooner than idle conversations', async () => {
    const sessions = installFakeCli()
    await warmup()
    await warmup({ workId: undefined })
    sweepIdleChatSessions(Date.now() + CHAT_SESSION_WARM_IDLE_MS + 1)
    expect(listChatSessions()).toEqual([])
    expect(sessions.every((session) => session.closed)).toBe(true)
  })
})

describe('chat session pool', () => {
  function fakeSession(workId: string) {
    const close = vi.fn()
    const session = new ChatSession({
      workId,
      fingerprint: 'fixture',
      bindings: { workIdRef: { current: workId }, onAskUser: null, memory: { userPromptInjections: 0, postToolBatchInjections: 0 } },
      queue: new PromptQueue(),
      query: { async *[Symbol.asyncIterator]() {}, close },
    })
    return { session, close }
  }

  it('accepts only histories that append assistant replies and one new user message', () => {
    const { session } = fakeSession('work-b')
    session.complete([{ id: 'u1', role: 'user' }])
    expect(session.continues([{ id: 'u1', role: 'user' }])).toBe(false)
    expect(session.continues([{ id: 'u1', role: 'user' }, { id: 'a1', role: 'assistant' }, { id: 'u2', role: 'user' }])).toBe(true)
    expect(session.continues([{ id: 'u1', role: 'user' }, { id: 'u2', role: 'user' }, { id: 'u3', role: 'user' }])).toBe(false)
    expect(session.continues([{ id: 'other', role: 'user' }, { id: 'u2', role: 'user' }])).toBe(false)
    expect(session.continues([{ id: 'u1', role: 'user' }, { id: 'a1', role: 'assistant' }])).toBe(false)
  })

  it('evicts the least recently used idle session and sweeps idle ones', () => {
    const created = Array.from({ length: CHAT_SESSION_MAX_SESSIONS + 1 }, (_, index) => fakeSession(`work-${index}`))
    created.forEach(({ session }, index) => {
      session.lastUsedAt = index
      registerChatSession(session)
    })
    expect(created[0].close).toHaveBeenCalledTimes(1)
    expect(listChatSessions()).toHaveLength(CHAT_SESSION_MAX_SESSIONS)
    sweepIdleChatSessions(Date.now() + CHAT_SESSION_IDLE_MS + 1)
    expect(listChatSessions()).toEqual([])
    for (const { close } of created) expect(close).toHaveBeenCalledTimes(1)
  })
})
