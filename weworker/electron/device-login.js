import { fail } from './browser-session.js'

// The deployment owns the credential. Only a scoped read function can cross
// into a task, never CLI output, request headers or an authenticated profile.
export function deviceLogin(driver, dialog, openConsent) {
  if (!driver) return null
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
  const connect = async () => {
    if (exiting) fail('HOST_DEVICE_UNAVAILABLE', '正在退出登录。')
    if (!pending) {
      const current = controller = new AbortController()
      const { signal } = current
      pending = (async () => {
        // Mount immediately, before the CLI or device lookup can block.
        const drawer = openConsent?.(current)
        try {
          const state = await driver.status()
          signal.throwIfAborted()
          if (state === 'active') return
          if (!['expired', 'none', 'revoked'].includes(state)) fail('HOST_DEVICE_UNAVAILABLE', '请检查统一登录状态。')
          const fingerprint = await driver.fingerprint()
          signal.throwIfAborted()
          if (!/^[a-f0-9]{16,64}$/i.test(fingerprint)) fail('HOST_DEVICE_UNAVAILABLE', '设备信息无法验证。')
          await driver.authorize(signal, (url, origins) => {
            if (!drawer || signal.aborted || current !== controller) fail('HOST_DEVICE_CANCELLED', '授权已结束。')
            drawer.load(url, origins, fingerprint)
          })
          signal.throwIfAborted()
        } catch (error) {
          if (signal.aborted) fail('HOST_DEVICE_CANCELLED', '已取消连接。')
          throw error
        } finally { drawer?.close() }
      })().finally(() => { pending = controller = undefined })
    }
    await pending
  }
  return {
    status, cancel, connect, logout,
    waiting: () => Boolean(pending),
    independent: site => driver.independent(site),
    async bind(site, grant, signal, current) {
      if (grant.write !== false || grant.runner !== 'background' || !site || !signal) return
      const rule = driver.rule(site, grant)
      if (!rule) return
      const epoch = generation
      const guard = () => {
        if (signal.aborted || !current() || generation !== epoch) fail('HOST_BINDING_CHANGED', '当前任务已变化。')
      }
      guard()
      const { state } = await status()
      guard()
      if (state !== 'active') {
        if (state === 'revoked' || state === 'disabled') fail('HOST_DEVICE_REVOKED', '设备授权已失效。')
        if (!['none', 'expired', 'waiting'].includes(state)) fail('HOST_DEVICE_UNAVAILABLE', '请检查统一登录状态。')
        await connect()
        guard()
      }
      const read = await driver.open(rule, signal)
      guard()
      return async (url, options) => {
        guard()
        const result = await read(url, options)
        guard()
        return result
      }
    },
  }
}
