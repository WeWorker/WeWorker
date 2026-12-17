import { randomUUID } from 'node:crypto'
import { bindSession, fail, guardWebsite } from './browser-session.js'

// A one-use, non-persistent authorization window. It is never registered as
// a website task, shared with a drawer or exposed through a browser channel.
export function showAuthorization(electron, value, origins, fingerprint, controller) {
  const check = url => {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !origins.includes(parsed.origin)) {
      fail('HOST_SCOPE_DENIED', '授权地址不受支持。')
    }
  }
  controller.signal.throwIfAborted()
  check(value)
  const session = bindSession(electron.session, [randomUUID()], false)
  const title = 'OA 统一登录 · 请核对设备指纹 ' + fingerprint
  const win = new electron.BrowserWindow({
    width: 960, height: 760, title, autoHideMenuBar: true, show: false,
    webPreferences: { session, nodeIntegration: false, contextIsolation: true, sandbox: true,
      webSecurity: true, devTools: false, webviewTag: false, allowRunningInsecureContent: false },
  })
  const cancel = () => controller.abort()
  const close = () => {
    controller.signal.removeEventListener('abort', close)
    win.removeListener('closed', cancel)
    if (!win.isDestroyed()) win.destroy()
  }
  controller.signal.addEventListener('abort', close, { once: true })
  win.once('closed', cancel)
  win.on('page-title-updated', event => event.preventDefault())
  const page = win.webContents
  page.on('render-process-gone', cancel)
  guardWebsite(page, check, cancel)
  try {
    win.show()
    page.loadURL(value).catch(() => { if (!win.isDestroyed()) cancel() })
  } catch {
    close()
    fail('HOST_DEVICE_UNAVAILABLE', '无法打开官方授权页。')
  }
  return close
}

// The deployment owns the credential. Only a scoped read function can cross
// into a task, never CLI output, request headers or an authenticated profile.
export function deviceLogin(driver, dialog, electron) {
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
        const state = await driver.status()
        if (state === 'active') return
        if (!['expired', 'none', 'revoked'].includes(state)) fail('HOST_DEVICE_UNAVAILABLE', '请检查统一登录状态。')
        signal.throwIfAborted()
        const fingerprint = await driver.fingerprint()
        if (!/^[a-f0-9]{16,64}$/i.test(fingerprint)) fail('HOST_DEVICE_UNAVAILABLE', '设备信息无法验证。')
        signal.throwIfAborted()
        const { response } = await dialog.showMessageBox({
          type: 'question', message: '连接 OA 后继续', buttons: ['取消', '在内置浏览器中授权'],
          defaultId: 0, cancelId: 0,
          detail: '请核对设备指纹 ' + fingerprint + '，一致后在官方页面选择授权时长并确认。授权完成后会继续当前查询。',
        })
        if (response !== 1 || signal.aborted) fail('HOST_DEVICE_CANCELLED', '已取消连接。')
        let close
        try {
          await driver.authorize(signal, (url, origins) => {
            if (close || current !== controller) fail('HOST_DEVICE_CANCELLED', '授权已结束。')
            close = showAuthorization(electron, url, origins, fingerprint, current)
          })
          signal.throwIfAborted()
        } finally { close?.() }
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
