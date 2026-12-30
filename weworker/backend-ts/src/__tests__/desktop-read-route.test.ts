import { afterEach, expect, it, vi } from 'vitest'
import { createGuardedDispatch } from '../api-query-router/route-dispatch.js'
import { desktopReadRoute } from '../desktop-read-route.js'
import { runWebcliCall } from '../webcli-runner.js'

vi.mock('../webcli-runner.js', () => ({ runWebcliCall: vi.fn() }))
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.resetAllMocks() })

it('keeps an embedded read pending past the route budget and preserves the CLI budget', async () => {
  vi.stubEnv('WEWORKER_API_QUERY_ROUTE_TIMEOUT_MS', '20000')
  vi.useFakeTimers()
  const { signal } = new AbortController()
  const { deps } = desktopReadRoute(signal)
  vi.mocked(runWebcliCall).mockImplementationOnce(() => new Promise(resolve => {
    setTimeout(() => resolve('{"ok":true}'), 25000)
  }))
  const run = createGuardedDispatch({ workId: 'chat', dispatch: deps.desktopResultDispatch, timeoutMs: deps.dispatchTimeoutMs })
  const result = run('example.read', '{}')
  await vi.advanceTimersByTimeAsync(26000)
  expect(await result).toBe('{"ok":true}')
  expect(runWebcliCall).toHaveBeenCalledExactlyOnceWith('example.read', '{}', 'chat', { timeoutMs: 20000, signal, requireEmbedded: true })
})

it('does not dispatch again after cancellation in the same chat turn', async () => {
  const tracked = vi.fn().mockRejectedValue({ code: 'HOST_DEVICE_CANCELLED' })
  const route = desktopReadRoute(new AbortController().signal, tracked)
  await expect(route.deps.desktopResultDispatch('example.read', '{}', 'chat')).rejects.toMatchObject({ code: 'HOST_DEVICE_CANCELLED' })
  expect(route.cancelled()).toBe(true)
  await expect(route.local.dispatch('example.read', '{}', 'chat')).rejects.toThrow('HOST_DEVICE_CANCELLED')
  expect(tracked).toHaveBeenCalledTimes(1)
})
