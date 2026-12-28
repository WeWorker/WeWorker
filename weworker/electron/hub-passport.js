import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

const PARTITION = 'persist:weworker-adapterhub-passport'
const CANCELED = '已取消发布。'
const BUSY = '请先完成当前 AdapterHub 操作。'
const CONFIG = 'AdapterHub 登录配置无效。'
class PassportError extends Error {
  constructor(message, code) { super(message); this.code = code }
}
const fail = (message, code) => { throw new PassportError(message, code) }

// Electron drops custom fields on rejected invokes. Only send fixed codes across
// IPC, never a raw Hub response, login URL or exception message.
export async function publishForRenderer(publisher, id) {
  try { return await publisher.run(id) }
  catch (error) {
    if (error instanceof PassportError && error.code) return { ok: false, code: error.code }
    throw error
  }
}

// Only build configuration supplies the two allowlists. An HTTP Hub/Passport
// URL by itself does NOT opt a public deployment into cleartext credentials.
function configURL(value, originOnly = false) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\s\\?#]/u.test(value)) fail(CONFIG)
  let url
  try { url = new URL(value) } catch { fail(CONFIG) }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash || url.hostname.includes('*') || (originOnly && url.pathname !== '/')) fail(CONFIG)
  return url
}

function trustedOrigins(base, loginOrigins, httpIntranetOrigins) {
  if (!Array.isArray(loginOrigins) || !Array.isArray(httpIntranetOrigins)) fail(CONFIG)
  const hub = configURL(base)
  const httpAllowed = new Set(httpIntranetOrigins.map(raw => configURL(raw, true).origin))
  const origins = new Set([hub.origin, ...loginOrigins.map(raw => configURL(raw, true).origin)])
  for (const origin of origins) if (origin.startsWith('http:') && !httpAllowed.has(origin)) fail(CONFIG)
  return { hub, origins }
}

// Read only the optional build artifact beside this module inside the packaged app.
// No environment variables, settings, backend discovery or renderer input enable Passport.
export function readPackagedHubPassportProfile(packaged, read = readFileSync) {
  if (!packaged) return null
  try {
    const profile = JSON.parse(read(new URL('./hub-login-profile.json', import.meta.url), 'utf8'))
    if (profile?.enabled !== true) return null
    const { base, loginOrigins = [], httpIntranetOrigins = [] } = profile
    trustedOrigins(base, loginOrigins, httpIntranetOrigins)
    return { base, loginOrigins, httpIntranetOrigins }
  } catch { return null }
}

// Both the signed-in session and the backend that prepared the preview must target
// exactly the same Hub (scheme, authority and deployment path).
export async function readSessionPackage(response, configuredBase) {
  const canonical = value => configURL(value).href.replace(/\/+$/, '')
  if (!response.ok || response.headers.get('content-type') !== 'application/octet-stream') fail('预览已失效，请重新选择 Adapter。')
  if (canonical(response.headers.get('x-adapter-hub-base')) !== canonical(configuredBase)) fail(CONFIG)
  const size = Number(response.headers.get('content-length'))
  if (!Number.isSafeInteger(size) || size <= 0 || size > 32 * 1024 * 1024) fail('Adapter 包大小无效。')
  const bytes = Buffer.from(await response.arrayBuffer())
  if (bytes.length !== size) fail('Adapter 包不完整。')
  return { bytes, name: response.headers.get('x-adapter-name'), version: response.headers.get('x-adapter-version'), sha256: response.headers.get('x-adapter-sha256') }
}

function displayUser(me) {
  if (me?.logged_in === false) return null
  if (me?.logged_in !== true || typeof me.userid !== 'string' || !me.userid.trim() ||
      me.userid.length > 160 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(me.userid)) fail('无法确认 AdapterHub 登录账号。')
  return me.userid
}

function checkedPackage(pkg) {
  const { name, version, bytes, sha256 } = pkg ?? {}
  if (typeof name !== 'string' || name.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes('..') ||
      typeof version !== 'string' || version.length > 128 || !/^v?\d+(\.\d+){0,3}([-+][0-9A-Za-z.-]+)?$/.test(version) ||
      !Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 32 * 1024 * 1024) fail('发布包无效或过大。')
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (sha256 !== digest && sha256 !== `sha256:${digest}`) fail('发布包校验失败。')
  return { meta: { name, version, sha256: `sha256:${digest}`, size: bytes.length }, bytes: Buffer.from(bytes) }
}

// Confirmation and the package handoff aren't necessarily abortable promises.
// A late resolution must never advance an already canceled publish.
function untilAborted(promise, signal) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

/** Main-process singleton; none of the configuration or callbacks are renderer inputs. */
export function createHubPassport({ BrowserWindow, session, base, loginOrigins = [], httpIntranetOrigins = [], parent, takePackage, confirm, refresh }) {
  const { hub, origins } = trustedOrigins(base, loginOrigins, httpIntranetOrigins)
  const hubPath = hub.pathname.replace(/\/+$/, '')
  const root = hub.origin + hubPath + '/'
  const api = root + 'api/v1/'
  const login = api + 'auth/login'
  const allowed = raw => {
    try {
      const url = new URL(raw)
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || !origins.has(url.origin)) return false
      return url.origin !== hub.origin || url.pathname === hubPath || url.pathname.startsWith(hubPath + '/')
    } catch { return false }
  }

  const ses = session.fromPartition(PARTITION, { cache: false })
  ses.setPermissionCheckHandler(() => false)
  ses.setPermissionRequestHandler((_wc, _permission, answer) => answer(false))
  ses.setDevicePermissionHandler(() => false)
  ses.setDisplayMediaRequestHandler((_request, answer) => answer({}))
  ses.on('will-download', event => event.preventDefault())
  // Also cover resource redirects: a sibling origin must not receive a parent-
  // domain session cookie just because a login page embeds an image from it.
  ses.webRequest.onBeforeRequest((details, answer) => {
    const inline = /^(?:data|blob):/.test(details.url) && !['mainFrame', 'subFrame'].includes(details.resourceType)
    answer({ cancel: !inline && !allowed(details.url) })
  })

  let active = null
  let loggingOut = false

  async function json(path, signal, init = {}) {
    signal.throwIfAborted()
    const response = await ses.fetch(api + path, {
      ...init, credentials: 'include', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    })
    if (!response.ok || response.redirected) {
      if (response.status === 401) fail('AdapterHub 登录已失效。', 'LOGIN_REQUIRED')
      if (response.status === 403) fail('当前账号没有发布权限。', 'FORBIDDEN')
      if (response.status === 409) fail('版本冲突，请检查后重试。', 'VERSION_CONFLICT')
      if (response.status === 400 && path === 'adapters' && !response.redirected) {
        const data = await response.json().catch(() => null)
        const message = data?.error?.message
        if (message === 'Unexpected package root entry: guidance.md') fail('不支持发布说明文件。', 'UNSUPPORTED_GUIDANCE')
        if (message === 'Unexpected package root entry: icon.png' || message === 'Unexpected package root entry: icon.svg') {
          fail('不支持图标文件。', 'UNSUPPORTED_ICON')
        }
        fail('AdapterHub 拒绝了此包。', 'INVALID_PACKAGE')
      }
      fail('AdapterHub 请求未成功。')
    }
    return response.json()
  }

  async function authenticate(flow, owner) {
    const { controller } = flow
    const { signal } = controller
    const me = await json('me', signal)
    signal.throwIfAborted()
    const user = displayUser(me)
    if (user !== null) return user
    let discovered
    try { discovered = new URL(me.login_url, root) } catch { /* invalid discovery */ }
    if (!discovered || discovered.origin !== hub.origin || discovered.username || discovered.password ||
        discovered.hash || discovered.pathname !== new URL(login).pathname) fail('此 AdapterHub 未提供受信任的 Passport 登录入口。')

    const win = new BrowserWindow({
      parent: owner, modal: true, width: 840, height: 720, autoHideMenuBar: true,
      title: 'AdapterHub · Passport 登录',
      webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false,
        nodeIntegrationInSubFrames: false, webviewTag: false, webSecurity: true, devTools: false, navigateOnDragDrop: false },
    })
    const closed = () => controller.abort(new PassportError(CANCELED))
    const timedOut = setTimeout(() => controller.abort(new PassportError('Passport 登录超时，请重试。')), 5 * 60_000)
    try {
      win.once('closed', closed)
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      const guard = (event, oldURL) => { if (!allowed(event.url ?? oldURL)) event.preventDefault() }
      for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect']) win.webContents.on(event, guard)
      win.webContents.on('will-attach-webview', event => event.preventDefault())
      // Discard discovery query/return targets. Only the Hub's fixed entry point
      // is loaded; the actual Passport redirect/callback stays inside Chromium.
      await untilAborted(win.loadURL(login), signal)
      for (;;) {
        const userid = displayUser(await json('me', signal))
        signal.throwIfAborted()
        if (userid !== null) return userid
        await delay(1000, undefined, { signal })
      }
    } finally {
      clearTimeout(timedOut)
      win.removeListener('closed', closed)
      if (!win.isDestroyed()) win.destroy()
    }
  }

  async function run(uploadId) {
    if (typeof uploadId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(uploadId)) fail('发布预览无效。')
    if (active || loggingOut) fail(BUSY)
    const owner = typeof parent === 'function' ? parent() : parent
    if (!owner || owner.isDestroyed() || typeof confirm !== 'function') fail('无法打开发布确认窗口。')
    const flow = { uploadId, controller: new AbortController(), dispatched: false }
    const { signal } = flow.controller
    active = flow
    // Keep this guard for the whole flow, not just while the prompt is visible:
    // reloading during login/preflight or during the final identity check also revokes consent.
    const contents = owner.webContents
    const cancelFlow = () => cancel(uploadId)
    const onNavigation = (details, _url, _inPlace, isMainFrame) => {
      if ((details.isMainFrame ?? isMainFrame) !== false) cancelFlow()
    }
    owner.once('closed', cancelFlow)
    contents.once('destroyed', cancelFlow)
    contents.once('render-process-gone', cancelFlow)
    contents.on('did-start-navigation', onNavigation)
    try {
      const userid = await authenticate(flow, owner)
      signal.throwIfAborted()
      const { meta, bytes } = checkedPackage(await untilAborted(takePackage(uploadId), signal))
      const { name, version } = meta
      const preflight = await json('adapters/publish-preflight', signal, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items: [meta] }),
      })
      const item = preflight?.items?.[0]
      if (!Array.isArray(preflight?.items) || preflight.items.length !== 1 || item?.name !== name || item.version !== version) {
        fail('发布预检返回信息不匹配。', 'PREFLIGHT_FAILED')
      }
      if (item.status === 'forbidden') fail('当前账号没有发布权限。', 'FORBIDDEN')
      if (item.status === 'conflict') fail('发布预检发现同版本包内容不同。', 'VERSION_CONFLICT')
      if (item.status === 'downgrade-blocked') fail('发布预检不允许降级。', 'DOWNGRADE_BLOCKED')
      if (preflight.authorized !== true || item.canManage !== true || !['publishable', 'duplicate'].includes(item.status)) {
        fail('发布预检未通过，请检查账号权限及版本。', 'PREFLIGHT_FAILED')
      }
      signal.throwIfAborted()
      if (await untilAborted(confirm({ userid }, { name, version }, signal, uploadId), signal) !== true) fail(CANCELED)
      if (displayUser(await json('me', signal)) !== userid) fail('登录账号已变更，请重新确认发布。')
      signal.throwIfAborted()
      let duplicate = item.status === 'duplicate'
      flow.dispatched = true // No cancellation can undo an already dispatched POST.
      if (!duplicate) {
        const receipt = await json('adapters', signal, {
          method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes,
        })
        if (receipt?.ok !== true || receipt.owner !== userid || receipt.name !== name || receipt.version !== version ||
            receipt.sha256 !== meta.sha256 || typeof receipt.duplicate !== 'boolean') fail('无法确认发布结果，请在 AdapterHub 查看。')
        duplicate = receipt.duplicate
      }
      try { await refresh?.() } catch { /* Hub success must not be reported as a failed upload. */ }
      return { name, version, duplicate, userid, detailUrl: new URL(`sites/${encodeURIComponent(name)}`, root).href }
    } catch (error) {
      if (signal.aborted) throw signal.reason
      if (error instanceof PassportError) throw error
      if (!flow.dispatched) fail('AdapterHub 操作未完成，请重试。', 'NOT_SENT')
      fail('无法确认发布结果，请在 AdapterHub 查看。')
    } finally {
      owner.removeListener('closed', cancelFlow)
      contents.removeListener('destroyed', cancelFlow)
      contents.removeListener('render-process-gone', cancelFlow)
      contents.removeListener('did-start-navigation', onNavigation)
      active = null
    }
  }

  function cancel(uploadId) {
    if (!active || active.uploadId !== uploadId || active.dispatched) return false
    active.controller.abort(new PassportError(CANCELED))
    return true
  }

  async function logout() {
    if (active || loggingOut) fail(BUSY)
    loggingOut = true
    try {
      // Revoke the Hub session when reachable. Never follow the redirect to a
      // global single-sign-out flow; this action forgets ONLY this partition.
      try { await ses.fetch(api + 'auth/logout', { credentials: 'include', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5000) }) } catch { /* offline or expected redirect */ }
      await ses.clearStorageData()
      await ses.clearAuthCache()
      await ses.clearCache()
      return true
    } catch { fail('未能清除本机 AdapterHub 登录状态。') } finally { loggingOut = false }
  }
  async function status() {
    // Only inspect the dedicated Hub session; never open a login window or expose its cookies.
    try {
      const userid = displayUser(await json('me', AbortSignal.timeout(8000)))
      return userid === null ? { authenticated: false } : { authenticated: true, userid }
    } catch { fail('无法检查 AdapterHub 登录凭证，请稍后刷新。') }
  }
  return { run, cancel, logout, status }
}
