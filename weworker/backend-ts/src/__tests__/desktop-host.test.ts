import { afterEach, expect, it, vi } from 'vitest'

vi.mock('../../../../webcli/desktop-invocation.js', () => ({
  desktopInvocation: (tool: string) => ({ tool, runner: 'background', write: tool.endsWith('.write') }),
}))

const expired = { stdout: JSON.stringify({ error: { code: 'AUTH_REQUIRED' } }) }
const request = { name: 'example.com.read', workId: 'fixture', requireEmbedded: true }
const lease = (id: string) => ({ id, env: { WEBCLI_HOST_ENDPOINT: id, WEBCLI_HOST_TOKEN: 'fixture' } })

async function fixture(login: (signal: AbortSignal) => unknown) {
  vi.resetModules()
  vi.stubEnv('WEBCLI_DESKTOP_ENDPOINT', 'http://127.0.0.1:1/webcli/desktop/v1')
  vi.stubEnv('WEBCLI_DESKTOP_TOKEN', 'a'.repeat(64))
  const calls: string[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const payload = JSON.parse(String(init.body))
    if (payload.status) return Response.json({ mode: 'embedded' })
    if (payload.login) {
      calls.push('login:' + payload.login)
      expect(payload).toEqual({ login: 'first', resumeRead: true })
      return Response.json(await login(init.signal!))
    }
    if (payload.release) {
      calls.push('release:' + payload.release)
      return Response.json({ ok: true })
    }
    calls.push('allocate')
    return Response.json(lease('first'))
  })
  const { withDesktopHost } = await import('../desktop-host.js')
  return { calls, withDesktopHost }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it.each(['output', 'exit'])('renews only from the original lease after %s and releases both channels', async kind => {
  const { calls, withDesktopHost } = await fixture(() => ({ verified: true, ...lease('renewed') }))
  const run = vi.fn(async (env: Record<string, string>) => {
    calls.push('run:' + env.WEBCLI_HOST_ENDPOINT)
    if (kind === 'exit' && env.WEBCLI_HOST_ENDPOINT === 'first') throw expired
    return expired
  })
  expect(await withDesktopHost(request, run)).toEqual(expired)
  expect(calls).toEqual(['allocate', 'run:first', 'login:first', 'release:first', 'run:renewed', 'release:renewed'])
})

it.each([{ verified: true }, { verified: true, ...lease('first') }])('rejects missing or reused renewal channel', async reply => {
  const { calls, withDesktopHost } = await fixture(() => reply)
  const run = vi.fn(async () => expired)
  await expect(withDesktopHost(request, run)).rejects.toMatchObject({ code: 'HOST_BINDING_CHANGED' })
  expect(run).toHaveBeenCalledOnce()
  expect(calls).toEqual(['allocate', 'login:first', 'release:first'])
})

it.each(['cancel', 'timeout'])('releases the original lease after login %s without dispatching again', async kind => {
  const controller = new AbortController()
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  if (kind === 'timeout') {
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => timeout(ms === 300000 ? 20 : ms))
  }
  const { calls, withDesktopHost } = await fixture(signal => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    if (kind === 'cancel') controller.abort()
  }))
  const run = vi.fn(async () => expired)
  await expect(withDesktopHost({ ...request, signal: controller.signal }, run))
    .rejects.toMatchObject({ name: kind === 'cancel' ? 'AbortError' : 'TimeoutError' })
  expect(run).toHaveBeenCalledOnce()
  expect(calls).toEqual(['allocate', 'login:first', 'release:first'])
})

it.each(['HOST_CLI_CONNECTION_REQUIRED', 'HOST_CLI_CONNECTION_REVOKED', 'HOST_CLI_ACCESS_DENIED',
  'HOST_IDENTITY_MISMATCH', 'HOST_DEVICE_NETWORK', 'HOST_DEVICE_REVOKED'])('does not open a login page for %s', async code => {
  const { calls, withDesktopHost } = await fixture(() => { throw Error('Unexpected login') })
  const output = { stdout: JSON.stringify({ error: { code } }) }
  expect(await withDesktopHost(request, async () => output)).toBe(output)
  expect(calls).toEqual(['allocate', 'release:first'])
})

it('never renews a write when the session expires', async () => {
  const { calls, withDesktopHost } = await fixture(() => { throw Error('Unexpected login') })
  const run = vi.fn(async () => expired)
  expect(await withDesktopHost({ ...request, name: 'example.com.write', writeAuthorized: true }, run)).toEqual(expired)
  expect(run).toHaveBeenCalledOnce()
  expect(calls).toEqual(['allocate', 'release:first'])
})
