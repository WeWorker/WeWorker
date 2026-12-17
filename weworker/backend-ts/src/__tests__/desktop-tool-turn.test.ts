import { describe, expect, it, vi } from 'vitest'
import type { ChannelPermissionMode } from '../channels/channel-permissions.js'
import { DesktopToolTurn, isWebcliCall } from '../desktop-tool-turn.js'
import type { runWebcliCallEx } from '../webcli-runner.js'

vi.mock('../logger.js', () => ({ createLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }) }))
vi.mock('../works-store.js', () => ({ createScheduledTask: vi.fn(), listScheduledTasks: vi.fn(() => []) }))
vi.mock('../scheduler.js', () => ({ scheduler: {}, Scheduler: {} }))
vi.mock('../channels/channel-manager.js', () => ({ channelManager: {} }))
vi.mock('../workspace-site-policy.js', () => ({
  checkWorkspaceCommandSites: (url: string) => ({ allowed: url.startsWith('https://example.org/') }),
}))

const business = { reference: '00001', payload: { id: 2, __confirmed: 'nested data' } }
const request = { name: 'sample.update', args: business }

function fixture(mode: ChannelPermissionMode = 'ask', safety: 'read' | 'write' = 'write') {
  const find = vi.fn(async (_name: string): Promise<{ revision: string; safety: 'read' | 'write' } | null> => ({ revision: 'v1', safety }))
  const dispatch = vi.fn<typeof runWebcliCallEx>().mockResolvedValue('{"ok":true}')
  const abort = new AbortController()
  const turn = new DesktopToolTurn('work', mode, process.cwd(), abort.signal, find, dispatch)
  return { abort, turn, find, dispatch }
}

describe('desktop tool authorization', () => {
  it('pins the user-approved desktop provider read and never falls back to the ordinary CLI', async () => {
    const dispatch = vi.fn<typeof runWebcliCallEx>()
    const find = async () => ({ revision: 'r1', safety: 'read' as const, boundRead: true })
    const read = vi.fn().mockResolvedValueOnce({ id: '0042' }).mockRejectedValueOnce({ code: 'AUTH_REQUIRED' })
      .mockRejectedValueOnce({ code: 'HOST_CLI_CONNECTION_REQUIRED' })
      .mockRejectedValueOnce({ code: 'HOST_CLI_CONNECTION_REJECTED' })
    const turn = new DesktopToolTurn('work', 'ask', undefined, undefined, find, dispatch, read)
    const input = { name: 'example.com.list', args: { record: '0042' } }
    expect(await turn.call(input, 'work')).toHaveProperty('error')
    expect(read).not.toHaveBeenCalled()
    for (const id of ['approved', 'expired']) {
      expect((await turn.prepare(input, id))!(input, true)).toBe(true)
      const result = await turn.call(input, 'work')
      expect(result).toMatchObject(id === 'approved' ? { id: '0042' } : { code: 'AUTH_REQUIRED' })
    }
    for (const code of ['HOST_CLI_CONNECTION_REQUIRED', 'HOST_CLI_CONNECTION_REJECTED']) {
      expect((await turn.prepare(input, code))!(input, true)).toBe(true)
      expect(await turn.call(input, 'work')).toMatchObject({ code, error: expect.stringContaining('网站') })
    }
    expect(read).toHaveBeenCalledWith({ toolId: input.name, args: input.args, revision: 'r1', signal: turn.signal })
    expect(dispatch).not.toHaveBeenCalled()
  })
  it.each([{}, { __confirmed: false }, { __confirmed: true }])('ignores legacy markers, checks one explicit approval, never replays', async marker => {
    const input = { ...request, args: { ...business, ...marker } }
    for (const mode of ['full', 'workspace', 'qa_only', 'no_bash'] as const) {
      const { turn, dispatch } = fixture(mode)
      expect(await turn.prepare(input, 'a')).toBeNull()
      expect(await turn.call(input, 'work')).toHaveProperty('error')
      expect(dispatch).not.toHaveBeenCalled()
    }
    const { turn, dispatch } = fixture()
    expect(await turn.call(input, 'work')).toHaveProperty('error')
    const denied = await turn.prepare(input, 'a')
    expect(denied!(input, false)).toBe(false)
    expect(denied!(input, true)).toBe(false)
    expect(await turn.prepare(input, 'a')).toBeNull()
    const grant = await turn.prepare(input, 'b')
    expect(grant!(input, true)).toBe(true)
    const results = await Promise.all([turn.call(input, 'work'), turn.call(input, 'work')])
    expect(results[0]).toEqual({ ok: true })
    expect(results[1]).toHaveProperty('error')
    expect(dispatch).toHaveBeenCalledOnce()
    expect(dispatch).toHaveBeenCalledWith(request.name, JSON.stringify(business), 'work', expect.objectContaining({
      signal: turn.signal, writeAuthorized: true, requireEmbedded: true,
    }))
    const reordered = { name: request.name, args: { payload: business.payload, reference: '00001' } }
    expect(await turn.prepare(reordered, 'c')).toBeNull()
  })

  it('binds approval to the original arguments, revision, safety and work', async () => {
    const { turn, find, dispatch } = fixture()
    const input = structuredClone(request)
    const changed = await turn.prepare(input, 'changed')
    input.args.reference = '99999'
    expect(changed!(input, true)).toBe(false)
    expect((await turn.prepare(request, 'ok'))!(request, true)).toBe(true)
    expect(await turn.call(request, 'other')).toHaveProperty('error')
    expect(await turn.call(input, 'work')).toHaveProperty('error')
    find.mockResolvedValueOnce({ revision: 'revoked', safety: 'write' })
    expect(await turn.call(request, 'work')).toHaveProperty('error')
    expect(dispatch).not.toHaveBeenCalled()
    const read = fixture('full', 'read')
    expect((await read.turn.prepare(request, 'read'))!(request, false)).toBe(true)
    read.find.mockResolvedValueOnce({ revision: 'v1', safety: 'write' })
    expect(await read.turn.call(request, 'work')).toHaveProperty('error')
    expect(read.dispatch).not.toHaveBeenCalled()
  })

  it('rejects extra controls, CLI flags, overlong input and disabled tools', async () => {
    const { turn, dispatch, find } = fixture()
    for (const [i, input] of [
      { ...request, workId: 'forged' }, { ...request, signal: {} }, { ...request, name: 'sample.some --command' },
      { ...request, args: { '--args-file': 'sample' } }, { ...request, args: { query: 'x'.repeat(65537) } },
    ].entries()) await expect(turn.prepare(input, 'test' + i)).rejects.toThrow()
    find.mockResolvedValue(null)
    expect(await turn.prepare(request, 'disabled')).toBeNull()
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('checks nested destination URLs and files in workspace mode before approval', async () => {
    const { turn, dispatch } = fixture('workspace', 'read')
    for (const value of ['https://other.example.org/secret', '../outside.txt']) {
      expect(await turn.prepare({ name: request.name, args: { nested: [{ path: value }] } }, value)).toBeNull()
    }
    const input = { name: request.name, args: { nested: { target: 'https://example.org/' } } }
    expect((await turn.prepare(input, 'read'))!(input, false)).toBe(true)
    expect(await turn.call(input, 'work')).toEqual({ ok: true })
    expect(dispatch).toHaveBeenCalledWith(input.name, JSON.stringify(input.args), 'work', expect.objectContaining({ writeAuthorized: false }))
  })

  it('cancels before dispatch and reports an unknown outcome for an interrupted write', async () => {
    const { turn, dispatch, abort } = fixture()
    expect((await turn.prepare(request, 'one'))!(request, true)).toBe(true)
    abort.abort()
    expect(await turn.call(request, 'work')).toHaveProperty('error')
    expect(dispatch).not.toHaveBeenCalled()
    for (const broken of ['disconnect', 'stop', 'malformed']) {
      const work = fixture()
      work.dispatch.mockImplementationOnce(async () => {
        if (broken === 'disconnect') throw new Error('internal detail')
        if (broken === 'stop') work.turn.close()
        return broken === 'malformed' ? 'truncated' : '{"ok":true}'
      })
      expect((await work.turn.prepare(request, 'two'))!(request, true)).toBe(true)
      const result = await work.turn.call(request, 'work')
      expect(result).toMatchObject({ code: 'OUTCOME_UNKNOWN' })
      expect(JSON.stringify(result)).not.toContain('internal detail')
      expect(await work.turn.prepare(request, 'retry')).toBeNull()
      expect(work.dispatch).toHaveBeenCalledOnce()
    }
  })

  it('binds the registered MCP tool to the live turn and excludes dedicated agents and restricted modes', async () => {
    const { buildMcpServer } = await import('../tools.js')
    const { turn, dispatch } = fixture()
    let bound: DesktopToolTurn | undefined = turn
    const get = (options: Parameters<typeof buildMcpServer>[0]) => {
      const server = buildMcpServer({ workId: 'work', ...options })
      return (server.instance as unknown as {
        _registeredTools: Record<string, { handler: (arg: typeof request) => Promise<{ content: { text: string }[] }> }>
      })._registeredTools.weworker_call_tool?.handler
    }
    const desktopTurn = () => bound
    expect(get({})).toBeUndefined()
    expect(get({ desktopTurn, channelPermissionMode: 'qa_only' })).toBeUndefined()
    expect(get({ desktopTurn, channelPermissionMode: 'no_bash' })).toBeUndefined()
    expect(get({ desktopTurn, dedicatedAgent: { agentId: 'a', ownerUserId: 'b' } })).toBeUndefined()
    const call = get({ desktopTurn, channelPermissionMode: 'ask' })
    expect(JSON.parse((await call(request)).content[0].text)).toHaveProperty('error')
    expect((await turn.prepare(request, 'sdk'))!(request, true)).toBe(true)
    expect(JSON.parse((await call(request)).content[0].text)).toEqual({ ok: true })
    bound = undefined
    expect(JSON.parse((await call(request)).content[0].text)).toHaveProperty('error')
    expect(dispatch).toHaveBeenCalledOnce()
  })

  it('redirects common command spellings without intercepting tool help or discovery', () => {
    for (const command of ['webcli call sample.update', 'cd /work && /usr/bin/webgo call sample.update',
      '& "C:\\Program Files\\WebCLI.cmd" call sample.update', 'webgo.ps1 call sample.update']) {
      expect(isWebcliCall('Bash', { command })).toBe(true)
      expect(isWebcliCall('PowerShell', { command })).toBe(true)
      expect(isWebcliCall('mcp__weworker__weworker_powershell', { command })).toBe(true)
    }
    expect(isWebcliCall('Bash', { command: 'webcli skills read sample' })).toBe(false)
    expect(isWebcliCall('Bash', { command: 'webgo help' })).toBe(false)
    expect(isWebcliCall('Read', { command: 'webgo call sample.update' })).toBe(false)
  })
})

it('closing the drawer suppresses follow-up prompts only for this chat turn', async () => {
  const { turn, dispatch } = fixture('full', 'read')
  dispatch.mockRejectedValueOnce({ code: 'HOST_DEVICE_CANCELLED' })
  expect((await turn.prepare(request, 'one'))!(request, false)).toBe(true)
  expect(await turn.call(request, 'work')).toEqual({ error: '已取消统一登录，未继续查询。' })
  expect((await turn.prepare(request, 'two'))!(request, false)).toBe(true)
  await turn.call(request, 'work')
  expect(dispatch.mock.calls.map(call => call[3]?.suppressDevicePrompt)).toEqual([false, true])
})

it('projects a chat result outside the workspace without allowing arbitrary files or a different conversation', async () => {
  const { buildMcpServer } = await import('../tools.js')
  const { offloadIfLarge, getLatestCacheFile } = await import('../webcli-result-cache.js')
  const { runWithWorkspaceDirectory } = await import('../workspace-access-context.js')
  const fs = await import('node:fs')
  const path = await import('node:path')
  const os = await import('node:os')
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-result-'))
  const workspaceDirectory = path.join(rootDir, 'workspace')
  const read = (workId: string, file?: string) => {
    const server = buildMcpServer({ workId, channelPermissionMode: 'workspace', workspaceDirectory })
    const tools = (server.instance as any)._registeredTools
    return tools.webcli_result.handler({ mode: 'item', file })
  }
  try {
    const data = { schemaVersion: 1, ok: true, result: { rows: [{ title: 'visible', raw: 'x'.repeat(17000) }] } }
    const save = () => offloadIfLarge('example.com.read', JSON.stringify(data), 'chat', { rootDir, chatReference: true })
    const ref = JSON.parse(runWithWorkspaceDirectory(workspaceDirectory, save, 'workspace')!).file
    expect((await read('chat', ref)).content[0].text).toContain('visible')
    expect((await read('chat')).content[0].text).toContain('visible')
    expect((await read('other', ref)).content[0].text).not.toContain('visible')
    expect((await read('chat', getLatestCacheFile('chat')!)).content[0].text).not.toContain('visible')
  } finally { fs.rmSync(rootDir, { recursive: true, force: true }) }
})
