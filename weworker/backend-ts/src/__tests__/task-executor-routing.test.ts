/**
 * 定时任务（task-executor）接入智能路由的接线约束。
 *
 * 这是本次改动的核心：定时任务此前直接 `streamChat`，整条级联在它身上根本不存在。
 * 这里用**真实 works-store（内存库）**加少量桩，断言真正会发生的事：
 * - 命中时不再为这一轮付模型成本，且落库的 timing 带 `routeTool`；
 * - 未命中时行为与接线前完全一致（照常跑模型、照常落一条带耗时的 timing）；
 * - WeWorker Bot 任务不接入路由（它有自己的站点/技能边界）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  tryRoutedTurn: vi.fn(),
  streamChat: vi.fn(),
  notify: vi.fn(),
  onSummary: vi.fn(),
  getAgent: vi.fn(),
  workspaceRoot: '',
  historyLimit: 50,
  model: 'example-initial',
}))

// 路由引擎不在这里测（routed-turn.test.ts 覆盖），只桩掉 API 免得加载全部配置。
vi.mock('../api-query-router/index.js', () => ({ tryIntelligentQueryRoute: vi.fn() }))

vi.mock('../routed-turn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../routed-turn.js')>()
  return { ...actual, tryRoutedTurn: mocks.tryRoutedTurn }
})

vi.mock('../agent.js', () => ({
  streamChat: mocks.streamChat,
}))
// notify 是桩（不触通道），其余纯函数（collectExecutionFiles）用真实实现，
// 这样「本轮产物文件随通知透传」的接线在本文件里也是被真实覆盖的。
vi.mock('../notifier.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../notifier.js')>()
  return { ...actual, notify: mocks.notify }
})
vi.mock('../conversation-archive.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../conversation-archive.js')>()
  const archiveFile = () => path.join(mocks.workspaceRoot, 'archived-works.json')
  return {
    listArchivedWorkIds: () => actual.listArchivedWorkIds(archiveFile()),
    removeArchivedWork: (id: string) => actual.removeArchivedWork(id, archiveFile()),
    setWorkArchived: (id: string, archived: boolean) => actual.setWorkArchived(id, archived, archiveFile()),
  }
})
vi.mock('../adapter-parser.js', () => ({ parseAllAdapters: () => new Map() }))
vi.mock('../style-settings.js', () => ({ resolveStyleId: () => null }))
vi.mock('../config.js', () => ({
  getSettings: () => ({ model: mocks.model, memory_budgets: {}, api_query_llm_route: false, scheduled_task_history_limit: mocks.historyLimit }),
  getSiteEnabled: () => true,
  getUserDirectory: () => mocks.workspaceRoot,
  getConfigDirectory: () => path.join(mocks.workspaceRoot, '.weworker'),
  expandHomePath: (value: string) => value,
  ensureProjectsDirectory: () => {
    const directory = path.join(mocks.workspaceRoot, 'projects')
    fs.mkdirSync(directory, { recursive: true })
    return directory
  },
  ensureProjectDirectory: (...segments: string[]) => {
    const directory = path.join(mocks.workspaceRoot, 'projects', ...segments)
    fs.mkdirSync(directory, { recursive: true })
    return directory
  },
}))
vi.mock('../dedicated-agents/agent-store.js', () => ({ getAgent: mocks.getAgent }))
vi.mock('../dedicated-agents/agent-runtime.js', () => ({ buildAgentChatOptions: () => ({}) }))
vi.mock('../memory/memory-event-context.js', () => ({
  buildMemoryEventContext: () => ({ scope: { user: 'local' } }),
}))
vi.mock('../memory/memory-event-planner.js', () => ({
  planTaskMemoryEvent: () => ({
    event: { trigger: 'task_completed', scope: { user: 'local' }, expectedMemoryType: 'task_execution' },
  }),
}))

import {
  _initTestDb,
  _getTestDb,
  createWork,
  createTaskExecution,
  createScheduledTask,
  getProjectByName,
  getWork,
  getScheduledTask,
  getWorkWithMessages,
  listWorks,
  listTaskExecutions,
  updateTaskExecution,
  type Message,
  type ScheduledTask,
} from '../works-store.js'
import { executeTask } from '../task-executor.js'
import { chatTurns } from '../chat-turn-lifecycle.js'
import { listScheduledTaskRuns } from '../scheduled-task-progress.js'

function makeTask(overrides: Partial<Parameters<typeof createScheduledTask>[0]> = {}): ScheduledTask {
  const created = createScheduledTask({
    title: '每日巡检',
    cron_expression: '0 9 * * *',
    prompt_template: '示例 仓库列表',
    enabled: true,
    notify_channels: [],
    ...overrides,
  })
  return getScheduledTask(created.id)!
}

/** 取任务 work 的 assistant 消息里的 timing 块。 */
function assistantTiming(workId: string): Record<string, unknown> | null {
  const messages = getWorkWithMessages(workId)!.messages
  const assistant = [...messages].reverse().find((m) => m.role === 'assistant' && m.content.some(block => block.type === 'timing'))
  if (!assistant) return null
  return (assistant.content.find((block) => block.type === 'timing') ?? null) as Record<string, unknown> | null
}

describe('executeTask 的路由接线', () => {
  it('keeps the execution model through its summary and uses a changed default next time', async () => {
    mocks.model = 'example-initial'
    mocks.streamChat.mockImplementation(async function* (_messages, settings, _controller, options) {
      if (!options?.notificationSummaryOnly) mocks.model = 'example-next'
      yield { type: 'text_delta', content: settings.model }
    })
    await executeTask(makeTask())
    expect(mocks.streamChat.mock.calls.map(call => call[1].model)).toEqual(['example-initial', 'example-initial'])
    mocks.streamChat.mockClear()
    await executeTask(makeTask())
    expect(mocks.streamChat.mock.calls.map(call => call[1].model)).toEqual(['example-next', 'example-next'])
  })

  it('exposes live text and tools, holds the shared chat lock through summary, then clears progress', async () => {
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    let entered!: () => void
    const ready = new Promise<void>(resolve => { entered = resolve })
    mocks.streamChat.mockImplementation(async function* (_messages, _settings, _controller, options) {
      if (options?.notificationSummaryOnly) {
        const run = listScheduledTaskRuns()[0]
        expect(chatTurns.start(run.workId)).toBeNull()
        expect(run.messages.flatMap(message => message.content).filter(block => block.type === 'text' && block.text === 'Live response')).toHaveLength(1)
        yield { type: 'text_delta', content: 'Conclusion' }
        return
      }
      expect(options.streaming).toBe(true)
      yield { type: 'text_delta', content: 'Live response' }
      yield { type: 'tool_call_start', id: 'example-tool', name: 'example.search' }
      entered()
      await hold
      yield { type: 'tool_call_result', id: 'example-tool', result: 'Found', isError: false }
    })
    const running = executeTask(makeTask())
    expect(listScheduledTaskRuns()[0].messages.at(-1)).toMatchObject({ role: 'assistant', content: [] })
    await ready
    try {
      const [run] = listScheduledTaskRuns()
      expect(chatTurns.start(run.workId)).toBeNull()
      expect(run.messages.at(-1)?.content).toEqual(expect.arrayContaining([
        { type: 'text', text: 'Live response' },
        expect.objectContaining({ type: 'tool_use', id: 'example-tool', status: 'running' }),
      ]))
    } finally { release() }
    const result = await running
    expect(result.status).toBe('completed')
    expect(listScheduledTaskRuns()).toEqual([])
    const next = chatTurns.start(result.workId)
    expect(next).not.toBeNull()
    next?.finish()
  })

  it('stops a scheduled run using the chat stop lock and saves partial output before releasing it', async () => {
    let entered!: () => void
    const ready = new Promise<void>(resolve => { entered = resolve })
    mocks.streamChat.mockImplementation(async function* (_messages, _settings, controller, options) {
      if (options?.notificationSummaryOnly) { yield { type: 'text_delta', content: 'Stopped summary' }; return }
      yield { type: 'text_delta', content: 'Partial response' }
      yield { type: 'tool_call_start', id: 'interrupted-tool', name: 'example.search' }
      entered()
      await new Promise<void>(resolve => controller.signal.addEventListener('abort', () => resolve(), { once: true }))
      // SDK cancellation may end the iterator without throwing.
    })
    const running = executeTask(makeTask())
    await ready
    const [run] = listScheduledTaskRuns()
    const stopping = chatTurns.stop(run.workId)
    const result = await running
    expect(await stopping).toBe('stopped')
    expect(result.status).toBe('failed')
    expect(result.error).toContain('停止')
    const content = getWorkWithMessages(run.workId)!.messages.flatMap(message => message.content)
    expect(content).toContainEqual({ type: 'text', text: 'Partial response' })
    expect(content).toContainEqual(expect.objectContaining({ id: 'interrupted-tool', status: 'failed' }))
    expect(mocks.streamChat.mock.calls.filter(call => call[3]?.notificationSummaryOnly)).toHaveLength(1)
    expect(listScheduledTaskRuns()).toEqual([])
  })
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'weworker-task-routing-'))
    _initTestDb()
    mocks.historyLimit = 50
    mocks.getAgent.mockReturnValue(null)
    mocks.onSummary.mockReset()
    mocks.streamChat.mockImplementation(async function* (_messages: Message[], _settings, _abort, options) {
      if (options?.notificationSummaryOnly) {
        mocks.onSummary(_messages, options)
        const source = _messages.flatMap(message => message.role === 'assistant'
          ? message.content.filter(block => block.type === 'text').map(block => block.text)
          : []).join('\n')
        yield { type: 'text_delta', content: `总结：${source}` }
        return
      }
      yield { type: 'text_delta', content: '模型回答' }
    })
    mocks.tryRoutedTurn.mockResolvedValue({ handled: false, text: '', timing: null, directRoute: { status: 'miss' } })
  })

  afterEach(() => {
    fs.rmSync(mocks.workspaceRoot, { recursive: true, force: true })
  })

  it('命中路由时跳过模型回合，落库的 timing 带 routeTool', async () => {
    mocks.tryRoutedTurn.mockResolvedValue({
      handled: true,
      text: '| 名称 | 状态 |',
      timing: { totalMs: 42, llmMs: 0, execMs: 40, steps: 1, routeTool: 'example.com.list' },
    })
    const task = makeTask()

    const result = await executeTask(task)

    expect(result.status).toBe('completed')
    expect(mocks.streamChat).toHaveBeenCalledTimes(1)
    expect(mocks.streamChat.mock.calls[0][3]).toMatchObject({ notificationSummaryOnly: true })
    const timing = assistantTiming(result.workId)
    expect(timing).toMatchObject({ type: 'timing', llmMs: 0, routeTool: 'example.com.list', execMs: 40 })
    // 摘要来自路由渲染的正文，通知与执行记录都能用。
    expect(result.summary).toContain('| 名称 | 状态 |')
    expect(listTaskExecutions(task.id)[0].status).toBe('completed')
  })

  it('用任务原文与其之前的历史调用共享入口', async () => {
    const task = makeTask({ prompt_template: '  示例 仓库列表 ' })

    await executeTask(task)

    const input = mocks.tryRoutedTurn.mock.calls[0][0]
    expect(input).toMatchObject({ message: '  示例 仓库列表 ', persist: false })
    // 刚写入的那条 user 消息不能进 history，否则追问闸门会把本轮当成追问。
    expect(input.history).toEqual([])
    expect(typeof input.workId).toBe('string')
  })

  it('未命中时照常跑模型回合，行为与接线前一致', async () => {
    const task = makeTask()

    const result = await executeTask(task)

    expect(result.status).toBe('completed')
    expect(mocks.streamChat).toHaveBeenCalledTimes(2)
    const timing = assistantTiming(result.workId)
    expect(timing).toBeTruthy()
    expect(timing!.routeTool).toBeUndefined()
    expect(result.summary).toBe('总结：模型回答')
    expect(mocks.streamChat.mock.calls[0][3].directRoute).toEqual({ status: 'miss' })
  })

  it('任务执行完成后单独生成总结，并将总结交给通知通道', async () => {
    const task = makeTask({ notify_channels: ['wecom'] })
    const statusAtSummary: string[] = []
    mocks.onSummary.mockImplementation((messages: Message[]) => {
      const summaryWorkId = messages[0].work_id
      statusAtSummary.push(listTaskExecutions(task.id).find(item => item.work_id === summaryWorkId)!.status)
    })

    const result = await executeTask(task)

    expect(result.status).toBe('completed')
    expect(mocks.streamChat).toHaveBeenCalledTimes(2)
    expect(mocks.streamChat.mock.calls[1][0].at(-2).content[0].text).toContain('模型回答')
    expect(mocks.streamChat.mock.calls[1][3]).toMatchObject({ notificationSummaryOnly: true })
    expect(mocks.streamChat.mock.calls[1][3].directRoute).toBeUndefined()
    expect(statusAtSummary).toEqual(['completed'])
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({
      summary: '总结：模型回答',
      fullText: '模型回答',
    }), ['wecom'])
  })

  it('本轮 send_file_to_user 的产物作为附件随通知一起发出，失败通知不带附件', async () => {
    const task = makeTask({ notify_channels: ['wecom'] })
    const reportPath = path.join(mocks.workspaceRoot, 'report-fixture.pdf')
    mocks.streamChat.mockImplementation(async function* (_messages: Message[], _settings, _abort, options) {
      if (options?.notificationSummaryOnly) {
        yield { type: 'text_delta', content: '结论' }
        return
      }
      yield { type: 'text_delta', content: '报告已生成' }
      await options?.userMedia?.file?.({ path: reportPath, name: 'report-fixture.pdf', size: 8, mime: 'application/pdf' })
    })

    const result = await executeTask(task)

    expect(result.status).toBe('completed')
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({
      fullText: '报告已生成',
      files: [{ path: reportPath, name: 'report-fixture.pdf' }],
    }), ['wecom'])
  })

  it.each(['completed', 'task-failed', 'summary-failed'] as const)('keeps the internal summary request out of conversation history; outcome=%s', async outcome => {
    const task = makeTask({ notify_channels: ['wecom'] })
    const persistedDuringSummary: Message[][] = []
    const internalRequests: Message[] = []
    mocks.onSummary.mockImplementation((messages: Message[]) => {
      const request = messages.at(-1)!
      internalRequests.push(request)
      persistedDuringSummary.push(getWorkWithMessages(request.work_id)!.messages)
      if (outcome === 'summary-failed') throw new Error('Fixture summary failure')
    })
    if (outcome === 'task-failed') {
      mocks.streamChat.mockImplementationOnce(async function* () {
        throw new Error('Fixture execution failure')
      })
    }

    const result = await executeTask(task)

    expect(result.status).toBe(outcome === 'task-failed' ? 'failed' : 'completed')
    expect(internalRequests).toHaveLength(1)
    const request = internalRequests[0]
    expect(request.role).toBe('user')
    expect(request.content).toEqual([expect.objectContaining({
      type: 'text', text: expect.stringContaining('【定时任务结果总结】'),
    })])
    expect(mocks.streamChat.mock.calls.filter(call => call[3]?.notificationSummaryOnly)).toHaveLength(1)
    for (const history of [...persistedDuringSummary, getWorkWithMessages(result.workId)!.messages]) {
      expect(history.map(message => message.id)).not.toContain(request.id)
      expect(history.filter(message => message.role === 'user').map(message => message.content))
        .toEqual([[{ type: 'text', text: task.prompt_template }]])
    }
    expect(mocks.notify).toHaveBeenCalledTimes(1)
    expect(mocks.notify.mock.calls[0][0].summary).not.toContain('【定时任务结果总结】')
  })

  it.each([true, false])('sends the original table once with a conclusion; routed=%s', async (routed) => {
    const table = '| Item | Status |\n| --- | --- |\n| example-item | pending |'
    const conclusion = 'One pending item; the query completed successfully.'
    if (routed) mocks.tryRoutedTurn.mockResolvedValue({ handled: true, text: table, timing: null })
    mocks.streamChat.mockImplementation(async function* (_messages, _settings, _abort, options) {
      yield { type: 'text_delta', content: options?.notificationSummaryOnly ? conclusion : table }
    })
    const result = await executeTask(makeTask({ notify_channels: ['wecom'] }))
    const payload = mocks.notify.mock.calls[0][0]
    const { formatNotificationMessage } = await vi.importActual<typeof import('../notifier.js')>('../notifier.js')
    const notification = formatNotificationMessage(payload)
    expect(result.status).toBe('completed')
    expect(payload.fullText).toBe(table)
    expect(payload.summary).toBe(conclusion)
    expect(notification.split(table)).toHaveLength(2)
    expect(notification).toContain(`摘要: ${conclusion}`)
    expect(mocks.notify).toHaveBeenCalledTimes(1)
    expect(mocks.streamChat.mock.calls.filter(call => call[3]?.notificationSummaryOnly)).toHaveLength(1)
  })

  it('summarizes only this execution instead of replaying the original task instructions', async () => {
    const originalPrompt = 'Public task: return all results as a table.'
    const table = '| Item | Status |\n| --- | --- |\n| Example | Pending |'
    mocks.tryRoutedTurn.mockResolvedValue({ handled: true, text: table, timing: null })
    await executeTask(makeTask({ prompt_template: originalPrompt }))
    const [messages] = mocks.onSummary.mock.calls[0]
    expect(messages).toHaveLength(2)
    expect(messages[0]).toMatchObject({ role: 'assistant', content: [{ type: 'text', text: table }] })
    expect(messages[1]).toMatchObject({ role: 'user' })
    const instruction = messages[1].content[0].text
    expect(instruction).not.toContain(originalPrompt)
    expect(instruction).not.toContain(table)
    expect(instruction).toContain('只补充一到三句结论')
    expect(instruction).toContain('原样展示')
  })

  it('uses a status-only fallback when summarization fails instead of copying the table', async () => {
    const table = '| Item | Status |\n| --- | --- |\n| Example | Pending |'
    mocks.tryRoutedTurn.mockResolvedValue({ handled: true, text: table, timing: null })
    mocks.onSummary.mockImplementation(() => { throw new Error('Public summary failure') })
    await executeTask(makeTask({ notify_channels: ['wecom'] }))
    const payload = mocks.notify.mock.calls[0][0]
    expect(payload.fullText).toBe(table)
    expect(payload.summary).toBe('任务执行完成，请查看原始执行结果。')
    expect(payload.summary).not.toContain('|')
  })

  it.each([false, true])('persists the route command, result and execution timing; failed=%s', async (failed) => {
    const routeResult = JSON.stringify(failed
      ? { status: 'failed', reason: 'not_configured' }
      : { status: 'recommended', result: { callCommand: 'webcli call example.com.search' } })
    mocks.streamChat.mockImplementationOnce(async function* () {
      yield { type: 'tool_call_start', id: 'route-record', name: 'webcli_route', args: { command: 'webcli route' } }
      await new Promise(resolve => setTimeout(resolve, 10))
      yield { type: 'tool_call_result', id: 'route-record', result: routeResult, isError: failed }
      yield { type: 'text_delta', content: '模型回答' }
    })
    const result = await executeTask(makeTask())
    expect(result.status).toBe('completed')
    const blocks = getWorkWithMessages(result.workId)!.messages
      .filter(message => message.role === 'assistant').flatMap(message => message.content)
    const commands = blocks.filter(block => block.type === 'tool_use')
    expect(commands).toHaveLength(1)
    expect(commands[0]).toMatchObject({ id: 'route-record', name: 'webcli_route', args: { command: 'webcli route' },
      status: failed ? 'failed' : 'done', result: routeResult, execMs: expect.any(Number) })
    expect(commands[0].execMs).toBeGreaterThan(0)
    expect(assistantTiming(result.workId)).toMatchObject({ steps: 1, execMs: commands[0].execMs })
    expect(result.summary).toContain('模型回答')
    expect(result.summary).toContain('webcli_route')
  })

  it('执行失败进入失败终态后也只总结一次，再发送失败通知', async () => {
    const task = makeTask({ notify_channels: ['wecom'] })
    const statusAtSummary: string[] = []
    mocks.onSummary.mockImplementation((messages: Message[]) => {
      const summaryWorkId = messages[0].work_id
      statusAtSummary.push(listTaskExecutions(task.id).find(item => item.work_id === summaryWorkId)!.status)
    })
    mocks.streamChat.mockImplementation(async function* (_messages: Message[], _settings, _abort, options) {
      if (options?.notificationSummaryOnly) {
        mocks.onSummary(_messages, options)
        yield { type: 'text_delta', content: '任务失败总结' }
        return
      }
      throw new Error('示例执行错误')
    })

    const result = await executeTask(task)

    expect(result.status).toBe('failed')
    expect(mocks.streamChat).toHaveBeenCalledTimes(2)
    expect(statusAtSummary).toEqual(['failed'])
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({
      status: 'failed',
      summary: '任务失败总结',
      error: '示例执行错误',
    }), ['wecom'])
  })

  it('WeWorker Bot 任务不接入路由', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      name: '巡检助手',
      enabled: true,
      project_id: null,
      site_id: 'example.com',
      description: '',
      skill_name: null,
    })
    const task = makeTask({ agent_id: 'agent-1' })

    const result = await executeTask(task)

    expect(result.status).toBe('completed')
    expect(mocks.tryRoutedTurn).not.toHaveBeenCalled()
    expect(mocks.streamChat).toHaveBeenCalledTimes(2)
  })

  it('提示词为空时既不路由也不跑模型', async () => {
    const task = makeTask({ prompt_template: '   ' })

    const result = await executeTask(task)

    expect(result.status).toBe('failed')
    expect(mocks.tryRoutedTurn).not.toHaveBeenCalled()
    expect(mocks.streamChat).toHaveBeenCalledTimes(1)
    expect(mocks.streamChat.mock.calls[0][3]).toMatchObject({ notificationSummaryOnly: true })
  })

  it('cleans an accumulated 65-run history to the configured 50 without restarting or saving settings', async () => {
    const task = makeTask()
    const project = getProjectByName('定时任务')!
    const previousIds: string[] = []
    for (let index = 0; index < 65; index += 1) {
      const work = createWork(`Fixture run ${index}`, project.id)
      previousIds.push(work.id)
      _getTestDb().prepare('UPDATE works SET created_at = ? WHERE id = ?').run(new Date(Date.UTC(2020, 0, 1, 0, index)).toISOString(), work.id)
      const execution = createTaskExecution(task.id, work.id)
      updateTaskExecution(execution.id, { status: 'completed' })
    }
    const unrelated = createWork('Unrelated conversation')

    const result = await executeTask(task)

    expect(result.status).toBe('completed')
    expect(listWorks().filter(work => work.project_id === project.id)).toHaveLength(50)
    for (const id of previousIds.slice(0, 16)) expect(getWork(id)).toBeNull()
    for (const id of previousIds.slice(16)) expect(getWork(id)).not.toBeNull()
    expect(getWork(result.workId)).not.toBeNull()
    expect(getWork(unrelated.id)).not.toBeNull()
    expect(listTaskExecutions(task.id)).toHaveLength(50)
  })

  it.each(['completed', 'failed', 'empty-prompt'] as const)('enforces a changed cap after a %s run', async outcome => {
    const task = makeTask()
    const previous = await executeTask(task)
    mocks.historyLimit = 1
    if (outcome === 'failed') mocks.streamChat.mockImplementation(async function* () { throw new Error('Fixture failure') })
    if (outcome === 'empty-prompt') task.prompt_template = ''

    const result = await executeTask(task)

    expect(result.status).toBe(outcome === 'completed' ? 'completed' : 'failed')
    expect(getWork(previous.workId)).toBeNull()
    expect(getWork(result.workId)).not.toBeNull()
    expect(listTaskExecutions(task.id).map(execution => execution.work_id)).toEqual([result.workId])
  })
})
