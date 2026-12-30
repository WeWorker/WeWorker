import { resolveDispatchTimeoutMs, type RouteDispatchFn } from './api-query-router/route-dispatch.js'
import { runWebcliCall } from './webcli-runner.js'

/** An embedded read acquires its host lease before the CLI starts. The host
 * bounds that wait (including consent) and the runner bounds the CLI. Racing
 * both against the CLI timer would leave a live drawer behind an LLM retry. */
export function desktopReadRoute(signal: AbortSignal, tracked?: RouteDispatchFn) {
  const timeoutMs = resolveDispatchTimeoutMs()
  let cancelled = false
  const guard = (run: RouteDispatchFn): RouteDispatchFn => async (...args) => {
    signal.throwIfAborted()
    if (cancelled) throw new Error('HOST_DEVICE_CANCELLED')
    try {
      const result = await run(...args)
      signal.throwIfAborted()
      return result
    } catch (error) {
      if ((error as { code?: string })?.code === 'HOST_DEVICE_CANCELLED') cancelled = true
      throw error
    }
  }
  const dispatch = guard((name, args, workId) =>
    runWebcliCall(name, args, workId, { timeoutMs, signal, requireEmbedded: true }))
  const result = tracked ? guard(tracked) : dispatch
  return {
    deps: { dispatch, desktopResultDispatch: result, dispatchTimeoutMs: 0 },
    local: { dispatch: result, timeoutMs: 0 },
    cancelled: () => cancelled,
  }
}
