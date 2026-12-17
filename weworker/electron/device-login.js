import { fail } from './browser-session.js'

// The deployment owns the credential. Only a scoped read function can cross
// into a task, never CLI output, request headers or an authenticated profile.
export function deviceLogin(driver, dialog, openConsent) {
  if (!driver) return null
  const renewable = state => ['none', 'expired', 'revoked'].includes(state)
  const expired = code => code === 'HOST_DEVICE_EXPIRED' || code === 'HOST_DEVICE_REVOKED'
  let checking
  let pending
  let controller
  let generation = 0
  let exiting = false
  const status = async () => {
    if (exiting) return { state: 'disconnecting' }
    if (pending) return { state: 'waiting' }
    try {
      checking ??= driver.status().finally(() => { checking = undefined })
      const state = await checking
      return { state: ['active', 'expired', 'none', 'revoked', 'disabled', 'missing', 'update'].includes(state) ? state : 'unavailable' }
    } catch { return { state: 'unavailable' } }
  }
  const cancel = () => {
    generation++
    controller?.abort()
  }
  const logout = async invalidate => {
    if (pending || exiting || !driver.logout) return { ok: false }
    exiting = true
    try {
      const { response } = await dialog.showMessageBox({
        type: 'warning', message: '退出 OA 统一登录？',
        detail: '将撤销本机的 OA 设备授权，使用同一授权的其他工具也会受影响。下次连接需要重新授权。不会重置设备密钥。',
        buttons: ['取消', '退出登录'], defaultId: 0, cancelId: 0,
      })
      if (response !== 1) return { ok: true, cancelled: true }
      cancel()
      invalidate()
      await driver.logout()
      return { ok: ['revoked', 'none', 'expired'].includes(await driver.status()) }
    } catch { return { ok: false } }
    finally { exiting = false }
  }
  let waiters = 0
  const connect = async (owner, knownState) => {
    owner?.throwIfAborted()
    if (exiting) fail('HOST_DEVICE_UNAVAILABLE', '正在退出登录。')
    if (!pending) {
      const current = controller = new AbortController()
      const { signal } = current
      pending = (async () => {
        // Mount immediately, before the CLI or device lookup can block.
        const drawer = openConsent?.(current)
        try {
          const state = knownState ?? await driver.status()
          signal.throwIfAborted()
          if (state === 'active') return
          if (state === 'disabled') fail('HOST_DEVICE_DISABLED', '设备不可用。')
          if (!renewable(state)) fail('HOST_DEVICE_UNAVAILABLE', '请检查统一登录状态。')
          const fingerprint = await driver.fingerprint()
          signal.throwIfAborted()
          if (!/^[a-f0-9]{16,64}$/i.test(fingerprint)) fail('HOST_DEVICE_UNAVAILABLE', '设备信息无法验证。')
          await driver.authorize(signal, (url, origins) => {
            if (!drawer || signal.aborted || current !== controller) fail('HOST_DEVICE_CANCELLED', '授权已结束。')
            drawer.load(url, origins, fingerprint, state === 'revoked')
          })
          signal.throwIfAborted()
        } catch (error) {
          if (signal.aborted) fail('HOST_DEVICE_CANCELLED', '已取消连接。')
          throw error
        } finally { drawer?.close() }
      })().finally(() => { pending = controller = undefined })
    }
    // One cancelled query must not dismiss another query's consent page.
    const shared = pending
    waiters++
    let abort
    try {
      if (!owner) return await shared
      return await Promise.race([shared, new Promise((_, reject) => {
        abort = () => reject(owner.reason)
        owner.addEventListener('abort', abort, { once: true })
      })])
    } finally {
      owner?.removeEventListener('abort', abort)
      if (--waiters === 0 && shared === pending) controller?.abort()
    }
  }
  return {
    status, cancel, connect, logout,
    waiting: () => Boolean(pending),
    independent: site => driver.independent(site),
    async bind(site, grant, signal, current, attempt = {}) {
      if (grant.write !== false || grant.runner !== 'background' || !site || !signal) return
      const rule = driver.rule(site, grant)
      if (!rule) return
      const epoch = generation
      const guard = () => {
        if (signal.aborted || !current() || generation !== epoch) fail('HOST_BINDING_CHANGED', '当前任务已变化。')
      }
      const ensureConnected = async () => {
        const { state } = await status()
        guard()
        if (state === 'disabled') fail('HOST_DEVICE_DISABLED', '设备不可用。')
        if (state !== 'active') {
          if (!renewable(state) && state !== 'waiting') fail('HOST_DEVICE_UNAVAILABLE', '请检查统一登录状态。')
          if (grant.suppressDevicePrompt) fail('HOST_DEVICE_CANCELLED', '已取消连接。')
          if (attempt.prompted) fail('HOST_DEVICE_EXPIRED', '授权未生效。')
          attempt.prompted = true
          await connect(signal, state === 'waiting' ? undefined : state)
          guard()
        }
      }
      const acquire = async (checkStatus = true) => {
        guard()
        if (checkStatus) {
          await ensureConnected()
          guard()
        }
        const read = await driver.open(rule, signal, attempt)
        guard()
        return read
      }
      let read
      // An opt-in driver validates the grant with the issuer on every open.
      // Never cache a credential or bypass an in-flight consent or recovery.
      const direct = driver.verifiesGrantOnOpen === true && !pending && !checking && !exiting
        && !attempt.renewed && !attempt.prompted
      try { read = await acquire(!direct) } catch (error) {
        // Authorization may expire between status and ticket/identity lookup.
        if (!expired(error.code) || attempt.renewed || attempt.prompted) throw error
        attempt.renewed = true
        read = await acquire()
      }
      // Some adapters settle independent sections and report partial results.
      // Only a uniformly expired set may reopen consent and repeat the call.
      let mixed = false
      const keepSections = () => {
        if (rule.partialResults !== true) return
        mixed = true
        delete attempt.failure
      }
      return async (url, options) => {
        guard()
        if (attempt.failure && rule.partialResults !== true) fail(attempt.failure, '查询已停止。')
        try {
          const result = await read(url, options)
          guard()
          keepSections()
          return result
        } catch (error) {
          guard()
          // Do not wait for a human inside a short-lived web request. Only
          // the desktop broker may resume this exact read after the CLI exits.
          if (!expired(error.code)) keepSections()
          else if (!mixed) attempt.failure = error.code
          throw error
        }
      }
    },
  }
}
