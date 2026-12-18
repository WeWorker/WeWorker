import { createRequire } from 'node:module'
import { deviceLogin } from './device-login.js'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { screenshotDestination } from './browser-screenshot.js'
import { EmbeddedTask } from './embedded-browser.js'
import { bindSession, cookieStatus, fail, sessionFetch } from './browser-session.js'
import { buildAdapterEnvironment } from './adapter-environment.js'
import { websiteAccounts } from './browser-accounts.js'
import { createBrowserTargets } from './browser-targets.js'
import { chooseBrowserFiles } from './browser-files.js'

const validModes = new Set(['embedded', 'dedicated', 'system'])
const runFile = promisify(execFile)
const defaultHome = () => process.env.WEWORKER_BROWSER_HOME || path.join(os.homedir(), '.weworker', 'browser')

/** A desktop-only choice never overwrites standalone CLI configuration or a
 * legacy browser profile. Existing installations keep their prior identity. */
export function desktopBrowserMode({ userData, browserHome = defaultHome(), override = process.env.WEWORKER_BROWSER_MODE }) {
  if (validModes.has(override)) return override
  const read = file => {
    try {
      const { mode } = JSON.parse(fs.readFileSync(file, 'utf8'))
      return validModes.has(mode) ? mode : undefined
    } catch { return undefined }
  }
  return read(path.join(userData, 'website-browser.json')) || read(path.join(browserHome, 'config.json'))
    || (fs.existsSync(path.join(browserHome, 'profile')) ? 'dedicated' : 'embedded')
}

export function saveDesktopBrowserMode(userData, mode) {
  if (!validModes.has(mode) || process.env.WEWORKER_BROWSER_MODE) fail('HOST_MODE_LOCKED', '当前浏览器模式不可修改。')
  fs.writeFileSync(path.join(userData, 'website-browser.json'), JSON.stringify({ mode }) + '\n', { mode: 0o600 })
}

function loginScope(manifest) {
  const pageHosts = [...(manifest.match || []), ...(manifest.domains || []).map(domain => '*.' + domain)]
  const origins = [...pageHosts, ...(manifest.runtime_allowed_hosts || [])]
  const loginUrl = new URL(manifest.auth.login_url)
  if ((loginUrl.protocol !== 'https:' && !(loginUrl.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(loginUrl.hostname))) || loginUrl.username || loginUrl.password) fail('HOST_SCOPE_DENIED', '登录网址不受支持。')
  const loginHosts = [...origins, ...(manifest.auth.login_hosts || []), loginUrl.origin]
  // A reviewed HTTPS homepage can carry an explicit non-default port.
  if (manifest.homepage_url) {
    const home = new URL(manifest.homepage_url)
    if (home.protocol === 'https:' && home.port && manifest.match?.includes(home.hostname)
        && !home.username && !home.password) {
      loginHosts.push(home.origin)
      pageHosts.push(home.origin)
      origins.push(home.origin)
    }
  }
  return { origins, pageHosts, loginUrl: loginUrl.href, loginHosts, profile: manifest.profile, digest: manifest.digest }
}

const stateKey = (site, accountId) => JSON.stringify([site.profile || 'public', accountId || 'default', site.name, site.digest])

/** Local desktop authority. Only Backend receives the issuing key. Tasks use
 * separate per-invocation channels and only handles ever enter the renderer. */
export async function createDesktopBrowserService({
  electron, sdk, mode, identity, openConsent, sites, drawerSites, profile, checkCommand, authorizeTarget, notify = () => {}, stateDir, userFilesDir, timeoutMs = 300000,
  deviceBrowser = false,
}) {
  let selected = ''
  let selectionRevision = 0
  let picking = false
  async function selectFiles(task, action, payload, authority, check) {
    if (!task.isCurrent() || picking) fail('HOST_FILE_DENIED', 'This task cannot select files.')
    const revision = selectionRevision
    const validate = () => {
      task.signal.throwIfAborted()
      if (task.released || task.phase !== 'running' || task.pause || !task.isCurrent() || revision !== selectionRevision) {
        fail('HOST_FILE_DENIED', 'The task changed during file selection.')
      }
      if (task.contents) check()
    }
    picking = true
    try {
      validate()
      const result = await chooseBrowserFiles(electron.dialog, action, payload, authority, sdk.scopedBrowserUrl)
      validate()
      return result
    } finally { picking = false }
  }
  const tasks = new Map()
  const states = new Map()
  const accounts = websiteAccounts(stateDir, profile || 'public')
  const siteEntries = () => typeof sites === 'function' ? sites() : sites
  const findSite = url => {
    const matches = [...siteEntries().values()].filter(site => {
      try { sdk.scopedBrowserUrl(url, loginScope(site).pageHosts); return true } catch { return false }
    })
    if (matches.length > 1) fail('HOST_ACCOUNT_UNAVAILABLE', '此网址对应多个网站，需要先确认账号。')
    return matches[0]
  }
  const targets = authorizeTarget && await createBrowserTargets({
    electron, sdk, mode,
    async authorize(origin) {
      const site = findSite(origin)
      const selected = site && accounts.describe(site.name, () => 'unknown')
      if (!await authorizeTarget(origin, selected?.accountLabel)) return null
      if (selected?.browserProfile && accounts.active(site.name) !== selected.browserProfile) {
        fail('HOST_BINDING_CHANGED', '网站账号已变化。')
      }
      return { profile, siteName: site?.name, accountId: selected?.browserProfile }
    },
  })
  const enrolling = new Map()
  const provisional = site => {
    if (!enrolling.has(site)) enrolling.set(site, accounts.pending(site))
    return enrolling.get(site)
  }
  const busy = site => targets?.busy(site) || [...tasks.values()].some(task => task.grant.siteName === site)
  const drawers = new Map()
  const retireDrawer = site => {
    const binding = drawers.get(site)
    if (binding) {
      binding.close()
      binding.changed('retired')
    }
  }
  const devicePending = new Map()
  // A device session waits in its own partition until the host has verified
  // the identity. It never becomes an ordinary account on its own.
  const pendingDevice = site => {
    if (!devicePending.has(site)) devicePending.set(site, randomUUID())
    return devicePending.get(site)
  }
  const managed = (site, id) => id !== undefined && accounts.isManaged(site, id)
  // A site is free for a device session when no account is selected or the
  // selected one is device-managed. An independent account always wins.
  const unmanaged = site => {
    const id = accounts.active(site)
    return id === undefined || managed(site, id)
  }
  // Only confirmed logout or revocation ends a shared device session.
  const invalidateManaged = () => {
    for (const site of siteEntries().values()) {
      const name = site.name
      const id = accounts.describe(name, () => 'unknown').browserProfile
      if (!managed(name, id)) continue
      for (const task of tasks.values()) if (task.grant.accountId === id) task.close?.()
      retireDrawer(name)
      accounts.forget(name, id)
      states.delete(stateKey(site, id))
      targets?.forget(name)
    }
    devicePending.clear()
  }
  const device = deviceLogin(identity, electron?.dialog, openConsent, invalidateManaged)
  function bindDrawer(url, changed) {
    if (mode() !== 'embedded') fail('HOST_BINDING_CHANGED', '浏览器模式已变化。')
    // Only explicit top-level navigation can select a profile. Helper hosts,
    // identity providers, arbitrary ports and suffix matches confer no access.
    const match = (site, url) => {
      if (!(site.match || []).includes(url.hostname) || site.enabled === false) return false
      if (url.protocol === 'https:' && !url.port) return true
      let home
      try { home = new URL(site.homepage_url) } catch {}
      if (home && site.match.includes(home.hostname)) return home.origin === url.origin
      const login = new URL(site.auth.login_url)
      if (login.hostname === url.hostname) return login.origin === url.origin
      return url.protocol === 'http:' && !url.port
    }
    const resolve = url => [...siteEntries().values()].filter(site => match(site, url))
    const matches = resolve(url)
    if (matches.length !== 1) return null
    const site = matches[0]
    const name = site.name
    const { loginUrl } = loginScope(site)
    const loginHosts = [new URL(loginUrl).origin, ...(site.auth.login_hosts || [])]
    if (busy(name)) fail('HOST_BUSY', '该网站仍有任务在运行。')
    const existing = drawers.get(name)
    if (existing) fail('HOST_BUSY', '该网站已打开。')
    const id = accounts.browse(name, accounts.describe(name, () => 'unknown').browserProfile || provisional(name))
    enrolling.delete(name)
    targets?.forget(name)
    states.delete(stateKey(site, id))
    const binding = {
      site: name, changed, accountId: id,
      matches(url) {
        const next = resolve(url)
        return next.length === 1 && next[0].name === name && next[0].digest === site.digest
      },
      allowsNavigation(url) {
        if (this.matches(url)) return true
        try { sdk.scopedBrowserUrl(url.href, loginHosts); return true } catch { return false }
      },
      session: bindSession(electron.session, [site.profile || 'public', id], true),
      close() {
        if (drawers.get(name) !== binding) return
        drawers.delete(name)
      },
    }
    drawers.set(name, binding)
    return binding
  }
  const suspendAccount = task => {
    const { siteName, accountId, manageAccount } = task.grant
    if (targets?.busy(siteName) || [...tasks.values()].some(other => other !== task && other.grant.accountId === accountId)) {
      fail('HOST_BUSY', '该账号仍有任务在运行。')
    }
    if (!manageAccount) return
    targets?.forget(siteName)
    return accounts.suspend(siteName, accountId)
  }
  const sourceFor = grant => {
    const tool = grant.toolId || grant.tool
    return [...siteEntries().values()].find(site => site.digest === grant.digest && site.profile === grant.profile
      && (site.commands.some(command => tool === site.name + '.' + command.id)
        || (grant.sessionId === 'settings' && tool === site.name + '.login')))
  }
  // Reviewed read-only providers may authenticate against the same site.
  // Keep command ownership and digest on the original package.
  const officialFor = grant => {
    if (!identity?.officialSession || grant.write !== false || grant.runner !== 'provider') return
    const source = sourceFor(grant)
    if (!source) return
    const binding = identity.officialSession(source, grant, siteEntries())
    if (binding && binding.site.name !== source.name && accounts.active(source.name)) {
      fail('HOST_CLI_IDENTITY_UNVERIFIED', '请核对当前工具账号。')
    }
    return binding
  }
  const siteFor = grant => officialFor(grant)?.site || sourceFor(grant)
  const get = id => {
    const task = tasks.get(id)
    if (!task) fail('HOST_TASK_EXPIRED', '任务已结束。')
    return task
  }
  const verify = async task => {
    const manifest = siteFor(task.grant)
    if (!manifest || task.released) return false
    const revision = selectionRevision
    const check = manifest.auth?.check
    let result = null
    let identity
    let deviceSession = false
    const shared = task.grant.manageAccount && managed(manifest.name, task.grant.accountId)
    if (task.deviceSession || shared) {
      // Chromium carries the device login state in this task's partition.
      // Every use checks it again; only a verified identity may be shared.
      const attempt = (task.identityAttempt ??= {})
      const credential = task.deviceSession
        || await device.identity(manifest, task.grant, task.signal, () => !task.released && (task.internal || task.isCurrent()), attempt)
      if (!credential) return false
      let subject
      try {
        subject = await credential.verify((url, options) => sessionFetch(task.session, { url, options }, sdk.scopedBrowserUrl, task.grant, task.signal))
      } catch (error) {
        // A deployment may compare the site with its own grant and refuse another identity.
        if (error.code === 'HOST_IDENTITY_MISMATCH') accounts.suspend(manifest.name, task.grant.accountId)
        throw error
      }
      if (!subject || task.released) return false
      if (!credential.share && !shared) return true
      identity = subject
      result = true
      deviceSession = true
      // The device identity is the only evidence for a shared session.
    }
    if (task.official) {
      const subject = await task.official.verify(task.session, task.signal)
      if (!subject) return false
      identity = subject
      result = true
    } else if (check?.cookies && !deviceSession) {
      const { href: url } = sdk.scopedBrowserUrl(check.cookies.url, task.grant.loginHosts)
      result = cookieStatus(check.cookies, await task.session.cookies.get({ url }))
    }
    if (!task.official && !deviceSession && result !== false && check?.command) {
      const command = manifest.commands.find(item => item.id === check.command)
      if (command?.safety !== 'read' || command.runtime !== 'extension' || !checkCommand) return false
      const tool = manifest.name + '.' + command.id
      const probe = await allocate({ ...task.grant, tool, toolId: tool, args: {}, write: false,
        taskId: randomUUID(), writeAuthorized: false, files: [], allowQueryPost: true }, true)
      try {
        const verified = await checkCommand(tool, probe.env, task.signal)
        const status = typeof verified === 'boolean' ? verified : verified?.logged_in
        result = typeof status === 'boolean' ? status : null
        identity = verified?.identity
      } finally { tasks.get(probe.id)?.close() }
    }
    if (task.released || (task.phase === 'login' && (!task.isCurrent() || revision !== selectionRevision))) return false
    if (result === true && task.grant.manageAccount) {
      const previous = accounts.describe(manifest.name, () => 'unknown').browserProfile
      result = accounts.verify(manifest.name, task.grant.accountId, identity, { device: deviceSession })
      if (!result && task.official) fail('HOST_CLI_IDENTITY_UNVERIFIED', '当前账号已变化。')
      if (!result && deviceSession) fail('HOST_IDENTITY_MISMATCH', '当前账号已变化。')
      if (result) enrolling.delete(manifest.name)
      if (result && previous !== task.grant.accountId) targets?.forget(manifest.name)
    }
    states.set(stateKey(manifest, task.grant.accountId), result === true ? 'logged_in' : result === false ? 'logged_out' : 'unknown')
    // Unknown is not a logout. Login and takeover still require explicit success.
    return result
  }
  const allocate = async (input, internal = false, requestSignal, recovery) => {
    if (tasks.size >= 32 || [...tasks.values()].some(task => task.grant.taskId === input.taskId)) {
      fail('HOST_BUSY', 'Task is already active.')
    }
    const grant = structuredClone(input)
    if (profile && grant.profile && profile !== grant.profile) fail('HOST_BINDING_CHANGED', 'Adapter profile changed.')
    if (profile) grant.profile = profile
    if (!grant.tool || typeof grant.sessionId !== 'string' || typeof grant.taskId !== 'string') fail('HOST_INVALID_TASK', 'Invalid invocation.')
    if (grant.tool === 'screenshot') {
      grant.destination = await screenshotDestination(grant.trustedDirectory || userFilesDir, grant.args.path)
    }
    const official = officialFor(grant)
    const manifest = official?.site || sourceFor(grant)
    if (manifest) {
      const known = loginScope(manifest)
      grant.siteName = manifest.name
      grant.loginUrl = known.loginUrl
      grant.loginHosts = known.loginHosts
      if (!grant.accountId) {
        // A drawer can replace the signed-in identity. Recheck an existing
        // identity proof before issuing any capability for that partition.
        const pending = accounts.manualCheck(manifest.name)
        if (pending) {
          if (busy(manifest.name)) fail('HOST_BUSY', '网站账号正在核实。')
          // A shared device identity is read like a login check, through the
          // site and its login hosts. A plain HTTP site has no host pattern.
          const lease = await allocate({ sessionId: 'settings', taskId: randomUUID(), tool: manifest.name + '.login',
            ...known, ...(managed(manifest.name, pending) && { origins: known.loginHosts }), args: {}, accountId: pending,
            manageAccount: true }, true)
          const check = get(lease.id)
          try {
            if (await verify(check) !== true || accounts.active(manifest.name) !== pending) {
              fail('HOST_ACCOUNT_UNAVAILABLE', '网站账号已变化，请在网站连接中重新核实。')
            }
          } finally { check.close() }
        }
        grant.accountId = accounts.active(manifest.name)
          || (deviceBrowser && device?.offers(manifest, grant) ? pendingDevice(manifest.name) : provisional(manifest.name))
        grant.manageAccount = true
      }
      // Manual browsing never grants writes. An independent account is required.
      if (grant.write && managed(manifest.name, grant.accountId)) fail('HOST_LOGIN_UNAVAILABLE', '写入需要为该网站连接独立账号。')
      if (grant.manageAccount) {
        const status = accounts.describe(manifest.name, () => 'unknown')
        grant.accountLabel = status.accounts.find(row => row.browserProfile === grant.accountId)?.accountLabel
      }
    } else if (grant.tool === 'screenshot' && !grant.accountId) {
      const site = findSite(grant.args.url)
      if (site) {
        grant.siteName = site.name
        // A temporary page never borrows a shared device session.
        const active = accounts.active(grant.siteName)
        grant.accountId = managed(grant.siteName, active) ? undefined : active || provisional(grant.siteName)
      }
    }
    if (!internal && grant.accountId && [...tasks.values()].some(other =>
      other.grant.accountId === grant.accountId && (other.phase === 'login' || other.pause))) {
      fail('HOST_BUSY', '请先完成该账号的登录或接管。')
    }
    const task = new EmbeddedTask({
      grant, electron, scope: sdk.scopedBrowserUrl, verify,
      isCurrent: () => !internal && (selected === grant.sessionId || grant.sessionId === 'settings'),
    })
    task.internal = internal
    if (official) {
      if (internal || !grant.manageAccount || !task.isCurrent() || drawers.has(manifest.name)
        || !grant.origins.includes(official.origin)) fail('HOST_BINDING_CHANGED', '当前工具连接已变化。')
      task.official = official
      grant.origins = [official.origin]
      grant.pageHosts = []
    }
    if (device && manifest && !internal && requestSignal && grant.manageAccount && !grant.write && !grant.resumed) {
      const revision = selectionRevision
      const current = () => {
        if (task.released || !task.isCurrent() || revision !== selectionRevision || mode() !== 'embedded'
          || siteFor(grant)?.name !== manifest.name || drawers.has(manifest.name)) return false
        try { return unmanaged(manifest.name) } catch { return false }
      }
      // An explicitly selected website account always wins. Never substitute
      // a device identity for it, or mix browser cookies with a managed read.
      if (unmanaged(manifest.name) && !drawers.has(manifest.name)) {
        const attempt = recovery ?? {}
        // Only an opt-in host lets Chromium carry the device login state.
        if (deviceBrowser) task.deviceSession = await device.browser(manifest, grant, requestSignal, current, attempt)
        if (task.deviceSession) {
          task.deviceAttempt = attempt
          task.deviceCurrent = current
        } else {
          task.deviceRead = await device.bind(manifest, grant, requestSignal, current, attempt)
          if (task.deviceRead) {
            task.deviceAttempt = attempt
            task.deviceCurrent = current
          }
        }
        task.needsLogin = !task.deviceRead && !task.deviceSession && task.isCurrent()
          && device.independent(manifest) && !!manifest.auth.check?.command
      }
    }
    if (recovery && !task.deviceRead && !task.deviceSession) fail('HOST_BINDING_CHANGED', '查询身份已变化。')
    if (!internal && grant.manageAccount) task.beginManual = () => {
      const restore = suspendAccount(task)
      if (enrolling.get(grant.siteName) === grant.accountId) enrolling.delete(grant.siteName)
      return restore
    }
    if (!internal && grant.interactiveFiles === true && grant.sessionId !== 'settings') task.selectFiles = selectFiles
    tasks.set(task.id, task)
    let control
    const drawer = drawers.get(grant.siteName)
    if (drawer) drawer.changed('busy')
    const release = () => {
      control?.close()
      tasks.delete(task.id)
      if (drawer && drawers.get(grant.siteName) === drawer && !busy(grant.siteName)) {
        if (!internal) {
          // Never expose the page for further edits unless a future task will
          // recheck the identity, including after an application restart.
          try { accounts.guardManual(grant.siteName, drawer.accountId) }
          catch { retireDrawer(grant.siteName); return }
        }
        drawer.changed('ready')
      }
    }
    const channel = await sdk.createBrowserHost({ invocation: grant, driver: task, timeoutMs,
      onRelease: release }).catch(error => { release(); throw error })
    task.close = channel.close
    task.signal = channel.signal
    if (grant.runner === 'toolkit' && targets) {
      try { control = await targets.channel(grant) } catch (error) { task.close(); throw error }
    }
    if (task.deviceSession && !grant.resumed) {
      const request = (url, options) => sessionFetch(task.session, { url, options }, sdk.scopedBrowserUrl, task.grant, task.signal)
      try {
        await task.installDeviceSession(task.deviceSession.cookies, task.deviceSession.names)
        if (task.deviceSession.establish) {
          // The exchange page is host-driven and closed at once. A declined
          // redirect sends nothing to its target; the identity check decides.
          await task.deviceSession.establish({ request, navigate: async url => {
            try { await task.navigate(url) } catch (error) {
              if (!['HOST_SCOPE_DENIED', 'AUTH_REQUIRED', 'HOST_NAVIGATION_FAILED', 'HOST_PAGE_NOT_READY'].includes(error?.code)) throw error
            } finally { task.closePage(); task.violation = undefined }
            return { redirects: task.redirects || 0 }
          } })
        }
        if (!(await verify(task))) fail(task.deviceAttempt.failure || 'HOST_DEVICE_UNVERIFIED', '统一登录未通过。')
        if (task.released || requestSignal?.aborted || !task.isCurrent()) fail('HOST_BINDING_CHANGED', '当前任务已变化。')
      } catch (error) {
        // A declined candidate keeps nothing for a later task or the drawer.
        if (!managed(manifest.name, grant.accountId)) devicePending.delete(manifest.name)
        task.close(); throw error
      }
    }
    if (official && !grant.resumed) {
      try {
        task.needsLogin = !(await verify(task))
        if (task.released || requestSignal?.aborted || !task.isCurrent()) fail('HOST_BINDING_CHANGED', '当前任务已变化。')
      } catch (error) { task.close(); throw error }
    }
    return { id: task.id, ...((task.deviceRead || task.deviceSession) && { deviceRead: true }), env: { ...channel.env, ...(official && { WEBCLI_HOST_USER_READ: '1' }), WEBCLI_HOST_CONTEXT_V1: '1', ...(control && { ...control.env, ...modeEnv }),
      ...(stateDir ? { WEBCLI_HOST_STATE_DIR: stateDir } : {}) } }
  }
  const login = async task => {
    const site = siteFor(task.grant)?.name
    if (!site) fail('HOST_LOGIN_UNAVAILABLE', '此网站尚未声明登录检查。')
    const { accountId, manageAccount, write, resumed } = task.grant
    if (task.deviceRead || task.deviceSession) fail('HOST_DEVICE_EXPIRED', '统一登录未通过，请检查连接状态。')
    if (write || resumed || task.phase !== 'running' || task.pending || task.released) {
      fail('HOST_LOGIN_UNAVAILABLE', '此任务不能再请求登录。')
    }
    suspendAccount(task)
    const send = status => notify({ site, name: site, status, autologinMode: 'off',
      ...(status === 'failed' && { message: '请检查网络。如果网站不允许内置登录，可在「设置 → 浏览器」选择其他模式后重新发起任务。' }) })
    send('waiting_user')
    try {
      const verified = await task.login(!!task.official || device?.independent(siteFor(task.grant)) === true)
      send(verified ? 'logged_in' : 'cancelled')
      return { verified }
    } catch {
      send(task.released ? 'cancelled' : 'failed')
      return { verified: false }
    } finally {
      if (manageAccount && enrolling.get(site) === accountId) enrolling.delete(site)
    }
  }
  const broker = await sdk.listenBrowserHost('/webcli/desktop/v1', async (request, signal) => {
    if (request.status === true) return { mode: mode() }
    if (request.release) { tasks.get(request.release)?.close(); return { ok: true } }
    if (request.finishDevice) {
      const task = get(request.finishDevice)
      const attempt = task.deviceAttempt
      if (!attempt || !task.deviceCurrent() || task.pending || task.grant.write !== false) {
        fail('HOST_BINDING_CHANGED', '查询已变化。')
      }
      if (!attempt.failure) return { ok: true }
      if (attempt.renewed || attempt.prompted) fail(attempt.failure, '统一登录未通过。')
      // Only the main process can record an expired read. Close its channel
      // before waiting for consent. Never accept replacement arguments.
      attempt.renewed = true
      delete attempt.failure
      task.close()
      const next = await allocate({ ...task.grant, taskId: randomUUID() }, false, signal, attempt)
      if (signal.aborted) get(next.id).close()
      return next
    }
    if (request.login) {
      const task = get(request.login)
      signal.addEventListener('abort', task.close, { once: true })
      const result = await login(task)
      if (!result.verified || !request.resumeRead) return result
      // Retain ownership of the original task while issuing one fresh channel.
      // No caller-supplied replacement identity, arguments, or permissions.
      const original = task.grant
      const revision = selectionRevision
      const bound = () => !signal.aborted && !task.released && task.isCurrent() && revision === selectionRevision && mode() === 'embedded'
        && original.manageAccount && !original.write && !original.resumed && siteFor(original)?.name === original.siteName
        && accounts.active(original.siteName) === original.accountId
      if (!bound()) fail('HOST_BINDING_CHANGED', '登录后任务或账号已变化。')
      const next = await allocate({ ...original, taskId: randomUUID(), resumed: true })
      const close = () => tasks.get(next.id)?.close()
      signal.addEventListener('abort', close, { once: true })
      try {
        if (!bound()) fail('HOST_BINDING_CHANGED', '登录后任务或账号已变化。')
        return { ...result, ...next }
      } catch (error) { close(); throw error }
    }
    if (mode() !== 'embedded') return { legacy: true }
    const revision = selectionRevision
    const lease = await allocate(request, false, signal)
    const task = get(lease.id)
    if (task.needsLogin) {
      signal.addEventListener('abort', task.close, { once: true })
      try {
        if (signal.aborted || !task.isCurrent() || revision !== selectionRevision || !(await login(task)).verified
          || !task.isCurrent() || signal.aborted || revision !== selectionRevision || mode() !== 'embedded'
          || accounts.active(task.grant.siteName) !== task.grant.accountId) fail('HOST_LOGIN_CANCELLED', '登录已取消。')
        const next = await allocate({ ...task.grant, taskId: randomUUID(), resumed: true })
        if (signal.aborted || revision !== selectionRevision) {
          tasks.get(next.id)?.close()
          fail('HOST_BINDING_CHANGED', '任务已变化。')
        }
        return next
      } finally { task.close() }
    }
    if (signal.aborted) tasks.get(lease.id)?.close()
    return lease
  }, { maxBytes: 3 * 1024 * 1024 })
  const probe = await sdk.listenBrowserHost('/webcli/mode/v1', async () => ({ mode: mode() }), { maxBytes: 64 })
  const modeEnv = { WEBCLI_MODE_ENDPOINT: probe.endpoint, WEBCLI_MODE_TOKEN: probe.token }
  return {
    explorationEnv: { ...modeEnv, ...targets?.env },
    backendEnv: { WEBCLI_DESKTOP_ENDPOINT: broker.endpoint, WEBCLI_DESKTOP_TOKEN: broker.token },
    hasDevice: Boolean(device),
    busy: () => device?.waiting() || tasks.size > 0 || Boolean(targets?.busy()),
    invalidateTargets: () => targets?.invalidate(),
    drawerSites,
    bindDrawer,
    tasks: () => [...tasks.values()].filter(task => !task.internal).map(task => task.status()),
    hide() { targets?.hide(); for (const task of tasks.values()) task.hide() },
    select(sessionId) {
      if (sessionId !== selected) {
        if (device?.waiting() && selected) device.cancel()
        targets?.hide()
        selectionRevision++
        for (const task of tasks.values()) {
          if (task.grant.sessionId !== 'settings' && (task.deviceRead || task.deviceSession || task.official || task.phase === 'login')) task.close()
        }
      }
      selected = typeof sessionId === 'string' ? sessionId : ''
      for (const task of tasks.values()) if (task.grant.sessionId !== selected) task.hide()
    },
    async action(id, action) {
      const task = get(id)
      if (!task.isCurrent()) fail('HOST_SESSION_CHANGED', '请先切换到任务所属会话。')
      return await task.action(action)
    },
    async siteAuth(action, { site, browserProfile, refresh }) {
      if (device && action === 'logout_device') return device.logout(() => {
        for (const task of tasks.values()) if (task.deviceRead || task.deviceSession) task.close()
        invalidateManaged()
      })
      if (device && action === 'connect_device') {
        try { await device.connect(); return { ok: true } } catch (error) {
          return { ok: false, cancelled: error?.code === 'HOST_DEVICE_CANCELLED' }
        }
      }
      if (device && action === 'cancel_device') { device.cancel(); return { ok: true } }
      const entries = siteEntries()
      const pending = name => [...tasks.values()].find(task => task.grant.siteName === name
        && task.grant.manageAccount && task.phase === 'login' && task.isCurrent())
      if (action === 'status') {
        const rows = []
        for (const manifest of entries.values()) {
          const name = manifest.name
          const keyFor = id => states.get(stateKey(manifest, id)) || 'unknown'
          const accountId = accounts.describe(name, keyFor).browserProfile
          const key = stateKey(manifest, accountId)
          if (refresh && accountId && manifest.auth.check?.cookies) {
            const grant = { ...loginScope(manifest), tool: name + '.login', accountId }
            const probe = new EmbeddedTask({ electron, scope: sdk.scopedBrowserUrl, grant })
            const check = manifest.auth.check.cookies
            try {
              const { href: url } = sdk.scopedBrowserUrl(check.url, grant.loginHosts)
              const ok = cookieStatus(check, await probe.session.cookies.get({ url }))
              states.set(key, ok === false ? 'logged_out' : ok === true && !manifest.auth.check.command ? 'logged_in' : 'unknown')
            } catch { states.set(key, 'unknown') }
          }
          const account = accounts.describe(name, keyFor)
          rows.push({ site: name, name, ...account, state: account.accounts.find(row => row.selected)?.state || 'unknown', flow: pending(name) ? 'waiting_user' : null,
            autologin: { mode: 'off', allowed: false, supported: false } })
        }
        return { mode: 'embedded', sites: rows, autologinSupported: false, ...(device && { device: await device.status() }) }
      }
      const manifest = entries.get(site)
      if (!manifest) fail('HOST_LOGIN_UNAVAILABLE', '无法核实该网站或账号。')
      if (['add_account', 'select_account', 'disconnect'].includes(action)) {
        if (busy(site)) fail('HOST_BUSY', '请等待该网站的任务结束再修改账号。')
        retireDrawer(site)
        if (action === 'disconnect') {
          if (managed(site, browserProfile)) accounts.forget(site, browserProfile)
          else accounts.disconnect(site, browserProfile)
          targets?.forget(site)
          enrolling.delete(site)
          devicePending.delete(site)
          states.delete(stateKey(manifest, browserProfile))
          return { site, status: 'disconnected' }
        }
        if (action === 'select_account') {
          accounts.select(site, browserProfile)
          targets?.forget(site)
          return { site, status: 'selected' }
        }
      }
      const selectedId = accounts.describe(site, () => 'unknown').browserProfile
      if (browserProfile && selectedId !== browserProfile) fail('HOST_ACCOUNT_UNAVAILABLE', '网站账号已变化。')
      const current = pending(site)
      if (action === 'cancel') { current?.close(); return { status: 'cancelled' } }
      if (!['login', 'check', 'show_login', 'add_account'].includes(action)) fail('HOST_UNSUPPORTED_COMMAND', '内置浏览器不支持该操作。')
      if (current) return current.action(action === 'check' ? 'verify' : 'show')
      if (busy(site)) fail('HOST_BUSY', '请等待该网站的任务结束。')
      if (action === 'show_login') fail('HOST_TASK_EXPIRED', '登录窗口已关闭，请重新登录。')
      const accountId = action === 'add_account' ? accounts.pending(site) : selectedId || provisional(site)
      const grant = { sessionId: 'settings', taskId: randomUUID(), tool: site + '.login', ...loginScope(manifest),
        args: {}, accountId, manageAccount: true }
      const lease = await allocate(grant)
      const task = get(lease.id)
      if (action === 'check') {
        try { return { logged_in: await verify(task) } } finally { task.close() }
      }
      void login(task).catch(() => {}).finally(task.close)
      return { site, status: 'waiting_user' }
    },
    close() {
      device?.cancel()
      for (const site of drawers.keys()) retireDrawer(site)
      targets?.close()
      for (const task of tasks.values()) task.close?.()
      probe.close()
      broker.close()
    },
  }
}

export async function startDesktopBrowser({ electron, repoRoot, mode, notify, userFilesDir, openConsent, deviceBrowser }) {
  const { app } = electron
  const resourcesPath = process.resourcesPath
  const directory = app.isPackaged ? path.join(resourcesPath, 'webcli') : path.join(repoRoot, 'webcli')
  const sdk = await import(pathToFileURL(path.join(directory, app.isPackaged ? 'browser-host.mjs' : 'browser-host.js')).href)
  const entry = path.join(directory, app.isPackaged ? 'webcli.cjs' : 'index.js')
  const env = buildAdapterEnvironment({ packaged: app.isPackaged, resourcesPath, repoRoot })
  const stateDir = path.join(app.getPath('userData'), 'website-host')
  let sites
  return createDesktopBrowserService({
    electron, sdk, mode, notify, stateDir, userFilesDir, openConsent,
    deviceBrowser,
    identity: fs.existsSync(new URL('./device-provider.cjs', import.meta.url))
      ? createRequire(import.meta.url)('./device-provider.cjs') : null,
    profile: env.WEWORKER_BUILD_PROFILE,
    sites: () => sites ??= sdk.builtinBrowserSites(env),
    drawerSites: () => sdk.builtinDrawerSites(env),
    async authorizeTarget(origin, accountLabel) {
      if (!origin.startsWith('https://')) return false
      const { response } = await electron.dialog.showMessageBox({
        type: 'question', buttons: ['取消', '允许本次探索'], defaultId: 0, cancelId: 0,
        message: '允许网站探索操作此网站？',
        detail: origin + '\n' + (accountLabel ? '将使用网站连接中的' + accountLabel + '。' : '将使用独立的空白会话。')
          + '\n只允许访问此来源的页面。请确认目标与账号正确。',
      })
      return response === 1
    },
    async checkCommand(tool, channel, signal) {
      const childEnv = { ...env, ...channel, ELECTRON_RUN_AS_NODE: '1' }
      for (const key of Object.keys(childEnv)) {
        if (/^(?:NODE_OPTIONS|NODE_PATH|WEBCLI_DESKTOP_|WEWORKER_HTTP_TOKEN|WEWORKER_MODEL_CONFIG_TOKEN|WEBCLI_METRICS)/.test(key)) delete childEnv[key]
      }
      try {
        const { stdout } = await runFile(process.execPath, [entry, 'call', tool, '--args', '{}'], {
          env: childEnv, timeout: 30000, maxBuffer: 256 * 1024, windowsHide: true, signal,
        })
        const body = JSON.parse(stdout)
        if (body.ok !== true || typeof body.result?.logged_in !== 'boolean') return null
        if (!body.result.logged_in) return false
        const value = body.result
        const identity = [value.user_id, value.uid, value.id, value.user_name, value.username, value.email]
          .find(field => typeof field === 'string' && field.trim() || Number.isSafeInteger(field))
        return { logged_in: true, identity: identity === undefined ? undefined : String(identity) }
      } catch { return null }
    },
  })
}
