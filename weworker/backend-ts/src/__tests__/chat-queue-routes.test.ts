import fs from 'node:fs'
import vm from 'node:vm'
import { createHash } from 'node:crypto'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { createChatTurnRegistry } from '../chat-turn-lifecycle.js'
import { getTurnExecutionContext, runWithTurnExecutionContext } from '../memory/turn-execution-context.js'

function fixture() {
  const source = fs.readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const start = source.indexOf('const chatTurns = sharedChatTurns')
  const end = source.indexOf('\nasync function handleChatRequest(', start)
  const routes = new Map<string, (req: any, res: any) => Promise<void> | void>()
  const steer = vi.fn(() => true)
  const lookup = vi.fn(() => ({ steer }))
  const notify = vi.fn()
  const previousAssistant = { id: 'previous-fixture', role: 'assistant', content: [{ type: 'text', text: 'before steering' }] }
  const checkpoint = vi.fn(() => previousAssistant)
  const append = vi.fn((id, role, content) => ({ id: 'saved-fixture', role, content }))
  const importAttachments = vi.fn((files: any[]) => files.map(file => ({ type: 'file_attachment', ...file })))
  let finish!: () => void
  const hold = new Promise<void>(resolve => { finish = resolve })
  let observedContext: ReturnType<typeof getTurnExecutionContext>
  const run = vi.fn((_req: any, _res: any, _controller: AbortController, _turnId: string) => {
    observedContext = getTurnExecutionContext()
    return hold
  })
  const chatLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const chatRequestStorage = { consume: vi.fn(async () => ({})) }
  const sharedChatTurns = createChatTurnRegistry()
  const context = vm.createContext({
    app: { post: (route: string, handler: any) => routes.set(route, handler) },
    sharedChatTurns, runWithTurnExecutionContext, getSteerableChatSession: lookup, notify, checkpoint, chatLog, chatRequestStorage,
    store: { getWork: () => ({ id: 'fixture-work' }), getWorkspaceDirectoryForWork: () => undefined, appendMessage: append },
    importChatAttachments: importAttachments, messagePromptText: (message: any) => JSON.stringify(message.content),
    createHash, channelQrId: () => '11111111-1111-4111-8111-111111111111', handleChatRequest: run,
  })
  vm.runInContext(ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText, context)
  vm.runInContext("chatSteeringListeners.set('fixture-work', { checkpoint, notify })", context)
  const response = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn(), on: vi.fn(), off: vi.fn(), writableEnded: false, destroyed: false })
  return { routes, sharedChatTurns, steer, lookup, notify, checkpoint, previousAssistant, append, importAttachments, chatRequestStorage, finish, run, chatLog, response, get observedContext() { return observedContext } }
}

describe('chat queue endpoints', () => {
  it('rejects ordinary chat while a scheduled task owns the shared conversation lock', async () => {
    const f = fixture()
    const taskTurn = f.sharedChatTurns.start('fixture-work')!
    try {
      const response = f.response()
      await f.routes.get('/works/:id/chat')!({ params: { id: 'fixture-work' }, body: { message: 'Followup' } }, response)
      expect(response.status).toHaveBeenCalledWith(409)
      expect(f.run).not.toHaveBeenCalled()
      expect(f.append).not.toHaveBeenCalled()
    } finally { taskTurn.finish() }
  })
  it('persists steering and attachments then sends through the existing session', async () => {
    const f = fixture(); const res = f.response()
    await f.routes.get('/works/:id/chat/steer')!({ params: { id: 'fixture-work' }, body: { message: 'correction', attachments: [{ name: 'sample.txt', path: 'C:/weworker-fixtures/sample.txt' }] } }, res)
    expect(f.append).toHaveBeenCalledTimes(1)
    expect(f.checkpoint.mock.invocationCallOrder[0]).toBeLessThan(f.append.mock.invocationCallOrder[0])
    expect(f.steer).toHaveBeenCalledWith(expect.objectContaining({ type: 'user', message: expect.objectContaining({ content: expect.stringContaining('correction') }) }), expect.objectContaining({ id: 'saved-fixture', role: 'user' }), expect.objectContaining({ id: 'previous-fixture', role: 'assistant' }))
    expect(f.notify).toHaveBeenCalledWith(expect.objectContaining({ id: 'saved-fixture' }), undefined, f.previousAssistant)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ status: 'accepted', previousAssistant: f.previousAssistant }))
  })
  it('rejects unavailable steering without persisting a message', async () => {
    const f = fixture(); const res = f.response(); f.lookup.mockReturnValue(undefined as any)
    await f.routes.get('/works/:id/chat/steer')!({ params: { id: 'fixture-work' }, body: { message: 'correction' } }, res)
    expect(res.status).toHaveBeenCalledWith(409)
    expect(f.append).not.toHaveBeenCalled()
    expect(f.steer).not.toHaveBeenCalled()
    expect(f.checkpoint).not.toHaveBeenCalled()
  })
  it('validates empty input and invalid attachments before saving', async () => {
    const f = fixture(); const res = f.response()
    await f.routes.get('/works/:id/chat/steer')!({ params: { id: 'fixture-work' }, body: { message: ' ' } }, res)
    expect(res.status).toHaveBeenCalledWith(400)
    f.importAttachments.mockImplementation(() => { throw new Error('invalid fixture attachment') })
    await f.routes.get('/works/:id/chat/steer')!({ params: { id: 'fixture-work' }, body: { message: 'correction', attachments: [{}] } }, res)
    expect(f.append).not.toHaveBeenCalled()
  })
  it('holds the lock until handler cleanup and acknowledges stop afterwards', async () => {
    const f = fixture(); const req = { params: { id: 'fixture-work' }, body: { message: 'first' } }
    const running = f.routes.get('/works/:id/chat')!(req, f.response())
    const overlap = f.response()
    await f.routes.get('/works/:id/chat')!(req, overlap)
    expect(overlap.status).toHaveBeenCalledWith(409)
    const stop = f.response()
    const stopping = f.routes.get('/works/:id/chat/stop')!(req, stop)
    expect(f.run.mock.calls[0][2].signal.aborted).toBe(true)
    expect(stop.json).not.toHaveBeenCalled()
    f.finish(); await running; await stopping
    expect(stop.json).toHaveBeenCalledWith({ status: 'stopped' })
  })
  it('loads a staged request before forwarding its original full payload', async () => {
    const f = fixture(); const res = f.response()
    const staged = {
      message: 'original user text', modelMessage: 'complete model text',
      attachments: [{ name: 'fixture.txt', path: 'fixture/path.txt' }], thinkingEffort: 'high',
    }
    f.chatRequestStorage.consume.mockResolvedValue(staged)
    const req = { params: { id: 'fixture-work' }, body: { chatRequestRef: 'fixture-ref' } }
    const running = f.routes.get('/works/:id/chat')!(req, res)
    expect(f.chatRequestStorage.consume).toHaveBeenCalledWith('fixture-work', 'fixture-ref')
    await vi.waitFor(() => expect(f.run).toHaveBeenCalledWith(req, res, expect.any(AbortController), expect.any(String)))
    expect(req.body).toBe(staged)
    expect(f.chatLog.info).toHaveBeenCalledWith('staged_request_loaded messageChars=18')
    f.finish(); await running
  })
  it('rejects mixed staged envelopes without forwarding and releases the turn lock', async () => {
    const f = fixture(); const res = f.response()
    await f.routes.get('/works/:id/chat')!({ params: { id: 'fixture-work' }, body: { chatRequestRef: 'fixture-ref', message: 'not allowed' } }, res)
    expect(f.chatRequestStorage.consume).not.toHaveBeenCalled()
    expect(f.run).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(400)
    expect(f.sharedChatTurns.isActive('fixture-work')).toBe(false)
    const next = f.response()
    const running = f.routes.get('/works/:id/chat')!({ params: { id: 'fixture-work' }, body: { message: 'next' } }, next)
    expect(f.run).toHaveBeenCalledTimes(1)
    f.finish(); await running
  })
  it('does not forward a staged request cancelled during lookup', async () => {
    const f = fixture(); const req: any = { params: { id: 'fixture-work' }, body: { chatRequestRef: 'fixture-ref' } }
    const res = f.response()
    let release!: (value: any) => void
    f.chatRequestStorage.consume.mockImplementation(() => new Promise(resolve => { release = resolve }))
    const running = f.routes.get('/works/:id/chat')!(req, res)
    const stop = f.routes.get('/works/:id/chat/stop')!(req, f.response())
    release({ message: 'cancelled text' })
    await running; await stop
    expect(f.run).not.toHaveBeenCalled()
    expect(f.sharedChatTurns.isActive('fixture-work')).toBe(false)
  })
  it('logs a metadata-only request before entering the handler and reuses its turn context', async () => {
    const f = fixture(); const req = { params: { id: 'fixture-work' }, body: { message: 'private prompt', attachments: [{ name: 'private.txt' }] } }
    const running = f.routes.get('/works/:id/chat')!(req, f.response())

    expect(f.chatLog.info).toHaveBeenCalledWith('request_received messageChars=14 modelMessageChars=0 attachments=1 retryCompaction=false')
    expect(f.chatLog.info.mock.invocationCallOrder[0]).toBeLessThan(f.run.mock.invocationCallOrder[0])
    expect(f.chatLog.info.mock.calls[0][0]).not.toContain('private prompt')
    expect(f.run.mock.calls[0][3]).toEqual(expect.any(String))
    expect(f.observedContext).toEqual({ workId: 'fixture-work', turnId: f.run.mock.calls[0][3] })

    f.finish(); await running
  })
})
