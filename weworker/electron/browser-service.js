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

// Whether website sessions may follow the device login of this installation.
// Only a launch selects it: explicitly, for the embedded browser, and from an
// unpackaged checkout or a build its launcher marks as a test build. Nothing in
// the application or its settings turns it on, so a package started in the
// usual way keeps device sessions off, and a deployment without the device
// provider has nothing to follow either way.
export function deviceBrowserSelected({ packaged, mode, env = process.env }) {
  return env.WEWORKER_DEMO_SHARED_SESSION === '1' && mode === 'embedded'
    && (!packaged || env.WEWORKER_METRICS_TEST_BUILD === '1')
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
      const described = site && accounts.describe(site.name, () => 'unknown')
      // A device-managed account is a session exploration has no authorization
      // for: its page would run inside the partition the drawer shows. Such a
      // site is explored from a blank session, as one without any account.
      const selected = described && accounts.isManaged(site.name, described.browserProfile) ? undefined : described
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
  // The choices the user made among the accounts of a site, by the settings
  // page. An answer asked about a page before a choice was made is not used
  // after it, even when the choice ends on the account it began with.
  const choices = new Map()
  const choice = site => choices.get(site) || 0
  const busy = site => targets?.busy(site) || [...tasks.values()].some(task => task.grant.siteName === site)
  const drawers = new Map()
  // A drawer whose managed account the host is still proving.
  const preparing = new Map()
  // Nothing more is written, restored or published for a proof nobody waits for.
  const endProof = site => {
    preparing.get(site)?.abort()
    preparing.delete(site)
  }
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
  // The account a task of this site works with. A task never uses the partition
  // of a device-managed account, so a drawer open on it needs no recheck first.
  // One paused by another identity refuses every task.
  const chosen = site => {
    const id = accounts.describe(site, () => 'unknown').browserProfile
    return managed(site, id) ? accounts.manualCheck(site) || accounts.active(site) : accounts.active(site)
  }
  // A site is free for a device session when no account is selected, or the
  // selected one belongs to the device or is still a temporary anonymous browse.
  // An independent account always wins.
  const free = site => {
    const id = chosen(site)
    return id === undefined || managed(site, id) || (deviceBrowser === true && accounts.isTemporary(site, id))
  }
  // The device authorization as this process knows it, and how many times it
  // ended: a confirmed logout, a revocation or a disabled device cleared the
  // managed bindings, or the host read it as one that is not valid. An
  // operation that uses the authorization belongs to the one it began with.
  // Work still in flight and any callback that arrives later see that it ended
  // and publish nothing, whatever is read afterwards. A read alone clears no
  // account; only a confirmed logout, a revocation or a disabled device ends them.
  let authorization = 0
  // Only confirmed logout, a revocation or a disabled device ends the device
  // binding of a site, and it ends every one of them, selected or not.
  const invalidateManaged = () => {
    authorization++
    for (const site of siteEntries().values()) {
      const name = site.name
      for (const id of accounts.deviceEntries(name)) {
        for (const task of tasks.values()) if (task.grant.accountId === id) task.close?.()
        if (drawers.get(name)?.accountId === id) retireDrawer(name)
        accounts.forget(name, id)
        states.delete(stateKey(site, id))
      }
      preparing.get(name)?.abort()
      targets?.forget(name)
    }
    devicePending.clear()
  }
  const notValid = state => ['none', 'expired', 'revoked', 'disabled', 'missing', 'update'].includes(state)
  // Whether an operation that asked for a read of the authorization may go on
  // from it as it stands after that read. It has to be valid still when the
  // read answered: a binding that ended before is not renewed. And the read
  // must not be the one that ended the managed bindings. Such a read ends for
  // good every operation that carries an account of a site: one that carried
  // an account just cleared would write it again, bound to whoever authorizes
  // next. A request that carries nothing yet, a reconnect before its proof, and
  // every operation after a read that cleared nothing, a first authorization,
  // an expiry or a state the user has to see to, goes on from the authorization
  // as it stands after the read, the user confirming that renewal.
  const renew = (began, before, first) => began.authorization === before && (!first || began.account === undefined)
  // What the host concludes from a read of the authorization. It is told once
  // for a read that is shared, with every operation that asked for that read,
  // and with whether this is the first to tell of the lapse it reports. Such a
  // read ends the managed bindings before anything else is decided; the same
  // lapse told again ends nothing a second time, so an operation the user
  // begins afterwards renews the authorization as it always did. What the
  // operations that asked began with is taken before that, and each that may
  // go on belongs to the authorization after this read. Any other operation
  // that began before the read is over, whatever is read afterwards.
  const authorizationRead = (state, asked, first) => {
    if (!notValid(state)) return
    const before = authorization
    if (first) invalidateManaged()
    for (const began of asked) if (began && renew(began, before, first)) began.authorization = authorization + 1
    authorization++
  }
  const device = deviceLogin(identity, electron?.dialog, openConsent, authorizationRead,
    () => notify({ status: 'device_changed' }))
  // What an operation that uses the device authorization began with: the
  // authorization, the choices the user had made among the accounts of its
  // site, the site as the catalog listed it, and the account of the site it
  // carries, if any. Each is looked at again after every wait: one that changed
  // ends the operation, and its late result publishes nothing.
  const begin = (site, account) => ({ authorization, choice: choice(site.name), site: { name: site.name, profile: site.profile, digest: site.digest }, account })
  let closed = false
  // Whether the host an operation began in still stands behind it: it is not
  // closed, still the built-in browser, and the authorization is the one the
  // operation began with. What to say when it does not: the authorization
  // ended, or the host itself changed.
  const stands = began => !closed && mode() === 'embedded' && began.authorization === authorization
  const ended = began => began.authorization === authorization
    ? ['HOST_BINDING_CHANGED', '当前宿主已变化。'] : ['HOST_ACCOUNT_UNAVAILABLE', '统一登录已失效。']
  // Whether the user has made no choice among the accounts of the site since.
  const unchosen = began => began.choice === choice(began.site.name)
  // Whether the catalog still lists the site an operation began with, by its
  // name, package and build profile.
  const listed = began => {
    const entry = siteEntries().get(began.site.name)
    return Boolean(entry) && entry.profile === began.site.profile && entry.digest === began.site.digest
  }
  // Whether the site may share the device identity with the drawer and with a
  // query over a temporary page. The deployment answers for the site alone,
  // without any command; nothing is asked of the issuer, and no ticket.
  const shares = site => {
    if (!device || !deviceBrowser) return false
    try { return device.shares(site, loginScope(site)) } catch { return false }
  }
  // Whether the device identity may be handed to this site at all: an opt-in
  // host with a provider, the site of this build profile, and a policy that
  // approves sharing.
  const admits = site => Boolean(device && deviceBrowser) && (site.profile || 'public') === (profile || 'public') && shares(site)
  // The device authorization as the issuer reports it, read anew each time.
  // Nothing read before stands in for a read: a page bound as a temporary
  // browse is asked about again for every business address entered, as the
  // authorization may have become valid outside the application a moment ago.
  // Reads still in flight are shared, never repeated while one is pending. The
  // operation that asks is told of the read it asked for.
  const readAuthorization = reader => device.status(reader)
  // Commands still being allocated hold no channel yet. The first open of
  // their site waits for them instead of proving an account beside them.
  const allocating = new Map()
  // The sites whose first open is proving an account right now. A query, a
  // settings action or another open of such a site is told to wait, so two
  // proofs never make two bindings. A kept binding being proved again is no
  // reason to wait: its account exists already.
  const opening = new Map()
  // The address that may start a first silent login: the site's own business
  // page, opened explicitly. HTTPS on its matched host without a port, or the
  // page a loopback development site declares, as the login scope admits
  // loopback pages. The site belongs to this build profile and may share.
  const firstOpen = (site, url) => {
    if (!(site.match || []).includes(url.hostname)) return false
    let home
    try { home = new URL(site.homepage_url) } catch {}
    const own = (url.protocol === 'https:' && !url.port)
      || (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname) && home?.origin === url.origin)
    return own && admits(site)
  }
  // A site a proved account may be published to without replacing a choice or
  // a login: one never connected, one the user left without a selection, or one
  // whose selected entry is only a temporary browse.
  const vacant = name => {
    try {
      return accounts.unconnected(name) || accounts.disconnected(name)
        || accounts.isTemporary(name, accounts.describe(name, () => 'unknown').browserProfile)
    } catch { return false }
  }
  // An operation holds its site from before its first wait until it ends. A
  // query, a settings action or another open of the site is told to wait
  // meanwhile, so two proofs never make two bindings. What it held is released
  // on whichever path it ends, and never for a later operation of the site.
  const hold = (name, controller) => {
    preparing.set(name, controller)
    opening.set(name, controller)
  }
  const unhold = (name, controller) => {
    if (preparing.get(name) === controller) preparing.delete(name)
    if (opening.get(name) === controller) opening.delete(name)
  }
  // The host proves an account for a site. A caller that stops waiting ends
  // the proof, so a late answer publishes nothing, and a proof that ends
  // without an account leaves no candidate partition behind for a later one.
  const proving = (site, controller, work) => {
    const name = site.name
    hold(name, controller)
    const pending = work().finally(() => unhold(name, controller))
    // A drawer that stops waiting, closed or in another conversation, ends the proof.
    pending.cancel = () => endProof(name)
    return pending
  }
  // Only an opt-in host may hand a device session to the drawer or a query.
  // Without it no managed binding is ever reused.
  if (!deviceBrowser) invalidateManaged()
  // One exchange page per candidate, host-driven and closed at once. A declined
  // redirect sends nothing to its target; the identity check decides.
  const establish = async (credential, task, signal = task.signal) => {
    if (!credential.establish) return
    await credential.establish({ request: (url, options) => sessionFetch(task.session, { url, options }, sdk.scopedBrowserUrl, task.grant, signal),
      navigate: async url => {
        try { await task.navigate(url) } catch (error) {
          if (!['HOST_SCOPE_DENIED', 'AUTH_REQUIRED', 'HOST_NAVIGATION_FAILED', 'HOST_PAGE_NOT_READY'].includes(error?.code)) throw error
        } finally { task.closePage(); task.violation = undefined }
        return { redirects: task.redirects || 0 }
      } })
  }
  // A managed partition reaches the drawer only after this process has proved
  // the current authorization and the identity behind it. The candidate waits in
  // a partition of its own; nothing is written to the managed one before it is
  // verified, and the published session is read once more before a page may show it.
  // A site without any account starts its managed one the same way: the binding
  // is published only after the partition the drawer will show was read too.
  // So is one the user disconnected, on request from the settings page: in a
  // managed partition of its own, or with the managed account the site kept.
  // The proof belongs to what `began` holds: as the caller read it before an
  // earlier wait of the same operation, or else as it is when the proof begins.
  // A proof that ends without an account leaves its candidate behind for no
  // later one; one that ends late leaves that of a later one alone.
  const restore = async (site, signal, fresh = false, kept, began = begin(site)) => {
    const name = site.name
    const id = kept || (fresh ? pendingDevice(name) : accounts.describe(name, () => 'unknown').browserProfile)
    try { return await prove(site, signal, fresh, kept, began, id) }
    catch (error) {
      if (devicePending.get(name) === id) devicePending.delete(name)
      throw error
    }
  }
  const prove = async (site, signal, fresh, kept, began, id) => {
    const name = site.name
    const known = loginScope(site)
    // The site an operation began with, still one the device identity may serve.
    const served = () => listed(began) && admits(siteEntries().get(name))
    // The account has to be the selected one at every step. An entry that merely
    // exists says nothing about what the user chose while the proof was running.
    // A new one belongs to the proof from the moment it publishes the account,
    // and so does one a disconnected site kept, once it is selected again.
    const now = () => accounts.describe(name, () => 'unknown').browserProfile
    const selected = () => fresh || kept ? vacant(name) || now() === id : now() === id
    // An account a disconnected site kept is proved again only while it is the
    // managed record it was: one that is gone is not made anew.
    const current = () => !signal.aborted && stands(began) && unchosen(began) && served()
      && selected() && (fresh || (kept ? accounts.isManaged(name, kept) : managed(name, id)))
    // An ended authorization is never handed over, whatever the reader said.
    const refused = error => {
      if (!stands(began)) fail(...ended(began))
      // A choice that moved on, a drawer that stopped waiting, or a site no
      // longer as it was, ends the proof: nothing is suspended or published for it.
      if (!current()) fail('HOST_BINDING_CHANGED', listed(began) ? '网站账号已变化。' : '网站已变化。')
      if (error.code === 'HOST_IDENTITY_MISMATCH' && !fresh) accounts.suspend(name, id)
      throw error
    }
    if (!device || !deviceBrowser) fail('HOST_ACCOUNT_UNAVAILABLE', '请先在网站连接中核实或选择账号。')
    // Browsing never opens a consent page. Without a valid authorization the
    // kept session simply stays unused.
    let credential
    try {
      credential = await device.identity(site, { ...known, accountId: id, manageAccount: true, suppressDevicePrompt: true }, signal, current, {})
    } catch (error) { refused(error) }
    if (!credential) fail('HOST_ACCOUNT_UNAVAILABLE', '请先在网站连接中核实或选择账号。')
    // The site and its login hosts, by exact origin where a plain HTTP site needs one.
    const grant = { ...known, sessionId: 'settings', taskId: randomUUID(), tool: name + '.login',
      origins: known.loginHosts, pageHosts: known.loginHosts, args: {} }
    const candidate = new EmbeddedTask({ electron, scope: sdk.scopedBrowserUrl, isCurrent: () => false, grant })
    candidate.signal = signal
    try {
      await candidate.installDeviceSession(credential.cookies, credential.names)
      await establish(credential, candidate, signal)
      const subject = await credential.verify((url, options) => sessionFetch(candidate.session, { url, options }, sdk.scopedBrowserUrl, grant, signal))
      if (!subject || !current()) fail('HOST_DEVICE_UNVERIFIED', '统一登录未通过。')
      // Only the identity this account is bound to may be published.
      if (!fresh && !accounts.verify(name, id, subject, { device: true })) fail('HOST_IDENTITY_MISMATCH', '当前账号已变化。')
    } catch (error) { refused(error) } finally { candidate.release() }
    const live = new EmbeddedTask({ electron, scope: sdk.scopedBrowserUrl, isCurrent: () => false, grant: { ...grant, accountId: id } })
    live.signal = signal
    try {
      await live.installDeviceSession(credential.cookies, credential.names)
      await establish(credential, live, signal)
      const confirmed = await credential.verify((url, options) => sessionFetch(live.session, { url, options }, sdk.scopedBrowserUrl, live.grant, signal))
      // Only the identity this account is bound to may be published. A new one
      // is bound to the identity its own partition was just read to have.
      if (!confirmed || !current() || !accounts.verify(name, id, confirmed, { device: true })) {
        fail(fresh ? 'HOST_DEVICE_UNVERIFIED' : 'HOST_IDENTITY_MISMATCH', fresh ? '统一登录未通过。' : '当前账号已变化。')
      }
    } catch (error) { refused(error) } finally { live.release() }
    if (!current()) fail('HOST_BINDING_CHANGED', '网站账号已变化。')
    // One a disconnected site kept is selected only now that it is proved again.
    if (kept && accounts.describe(name, () => 'unknown').browserProfile !== kept) accounts.select(name, kept)
    states.set(stateKey(site, id), 'logged_in')
    return id
  }
  // Whether a temporary page still names nobody. Only the provider's own reader
  // decides, through that partition, without a ticket and without writing
  // anything to it. Only the answer a deployment confirmed for a signed-out
  // page is anonymous. A page that cannot be read proves nothing: the query
  // stops there and the selection stays as it is.
  const anonymous = async (manifest, grant, signal) => {
    const known = loginScope(manifest)
    const probe = new EmbeddedTask({ electron, scope: sdk.scopedBrowserUrl, isCurrent: () => false, grant: { ...grant, ...known, origins: known.loginHosts } })
    const reader = device?.probe(manifest, grant)
    let state
    try {
      state = await reader?.((url, options) => sessionFetch(probe.session, { url, options }, sdk.scopedBrowserUrl, probe.grant, signal))
    } catch { state = undefined }
    if (state === 'anonymous') return true
    // Somebody signed in there: an independent account.
    if (state === 'signed_in') return false
    fail('HOST_ACCOUNT_UNAVAILABLE', '无法确认此页面的登录状态，请在网站连接中核实或选择账号。')
  }
  // The drawer asks for the page of a site. A page it shows already, bound as
  // a temporary browse, may ask again; the binding it has is passed along.
  function bindDrawer(url, changed, current) {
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
    const loginOrigin = new URL(loginUrl).origin
    const loginHosts = [loginOrigin, ...(site.auth.login_hosts || [])]
    if (busy(name)) fail('HOST_BUSY', '该网站仍有任务在运行。')
    // The page the drawer shows may be bound again; a second page of the site may not.
    if (drawers.has(name) && drawers.get(name) !== current) fail('HOST_BUSY', '该网站已打开。')
    if (preparing.has(name)) fail('HOST_BUSY', '该网站正在核实账号。')
    const bind = id => {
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
        secureLogin(url) {
          if (url.protocol !== 'http:' || url.port || url.username || url.password) return
          const target = new URL(url.href)
          target.protocol = 'https:'
          if (target.origin === loginOrigin && !this.allowsNavigation(url)) return target.href
        },
        // A page bound as a temporary browse is bound again whenever an address
        // the device identity may sign the site in on is entered once more. The
        // authorization is read anew for it every time, never skipped because
        // of what an earlier entry read: it may have become valid outside the
        // application a moment ago. Reads still in flight are shared.
        renew: url => accounts.isTemporary(name, id) && firstOpen(site, url),
        session: bindSession(electron.session, [site.profile || 'public', id], true),
        close() {
          if (drawers.get(name) !== binding) return
          drawers.delete(name)
        },
      }
      drawers.set(name, binding)
      return binding
    }
    const selected = accounts.describe(name, () => 'unknown').browserProfile
    const ordinary = () => {
      const id = accounts.browse(name, selected || provisional(name))
      enrolling.delete(name)
      targets?.forget(name)
      states.delete(stateKey(site, id))
      return bind(id)
    }
    if (managed(name, selected)) {
      // A device-managed partition is handed over only once restore() has proved it.
      const controller = new AbortController()
      preparing.set(name, controller)
      const pending = restore(site, controller.signal).then(id => {
        // The proof belongs to the account that was selected when it began.
        if (accounts.describe(name, () => 'unknown').browserProfile !== id) fail('HOST_BINDING_CHANGED', '网站账号已变化。')
        return bind(id)
      }).finally(() => { if (preparing.get(name) === controller) preparing.delete(name) })
      // A drawer that stops waiting, closed or in another conversation, ends the proof.
      pending.cancel = () => endProof(name)
      return pending
    }
    // What a silent sign-in of the site by the device identity begins and ends
    // with, for a first open and for the reopen of an anonymous page alike.
    // Browsing never opens a consent page: the authorization is read first and
    // without a valid one the page opens as an ordinary one, as before.
    // The sign-in belongs to the host, the authorization and the user's choices
    // as they were before that first read: a later read that says the
    // authorization is not valid ends it, whatever is read afterwards.
    const began = begin(site)
    // A drawer that stopped waiting, closed or in another conversation, ends the proof.
    const waiting = controller => () => {
      if (preparing.get(name) !== controller || mode() !== 'embedded') fail('HOST_BINDING_CHANGED', '网站账号已变化。')
    }
    const alive = controller => () => {
      if (!stands(began)) fail(...ended(began))
      waiting(controller)()
    }
    const starts = async controller => {
      const { state } = await readAuthorization()
      waiting(controller)()
      return state === 'active'
    }
    // The account the proof published is the one the site selects now.
    const publishes = (id, check) => {
      check()
      if (accounts.describe(name, () => 'unknown').browserProfile !== id) fail('HOST_BINDING_CHANGED', '网站账号已变化。')
      targets?.forget(name)
      return bind(id)
    }
    // The first open of a site no account was ever connected to. With a valid
    // authorization the device identity signs it in before any page loads. It
    // gets the proof a kept binding gets, and the account is published only
    // after the partition the drawer shows was read too.
    if (selected === undefined && accounts.unconnected(name) && firstOpen(site, url)) {
      if (allocating.has(name)) fail('HOST_BUSY', '该网站仍有任务在运行。')
      const controller = new AbortController()
      return proving(site, controller, async () => await starts(controller)
        ? publishes(await restore(site, controller.signal, true, undefined, began), alive(controller)) : ordinary())
    }
    // A page browsed anonymously before the authorization was valid. Opened
    // again on a business address of the site, it is asked first, without a
    // ticket, whether somebody signed in to it. Only the site's own signed-out
    // answer lets the device identity take the page over, by the proof a first
    // open gets. A signed-in page is an independent account, and one that
    // cannot be read stays as it is and says so.
    if (deviceBrowser && selected !== undefined && accounts.isTemporary(name, selected) && firstOpen(site, url)) {
      if (allocating.has(name)) fail('HOST_BUSY', '该网站仍有任务在运行。')
      const page = selected
      const controller = new AbortController()
      // The page as the drawer may still show it: bound as it was, or as an ordinary page.
      const asIs = notice => {
        const binding = drawers.get(name)?.accountId === page ? drawers.get(name) : ordinary()
        binding.notice = notice
        return binding
      }
      return proving(site, controller, async () => {
        const check = alive(controller)
        if (!(await starts(controller))) return asIs()
        let signedOut
        // A page that cannot be read proves nothing: it is neither taken over nor made an account.
        // The check says so too when the authorization ended while the page was asked: nothing is decided about it now.
        try { signedOut = await anonymous(site, { ...loginScope(site), accountId: page, write: false }, controller.signal) }
        catch { check(); return asIs('unverified') }
        check()
        // Somebody signed in there by hand: an independent account keeps the page.
        if (!signedOut) {
          accounts.keep(name, page)
          states.set(stateKey(site, page), 'logged_in')
          return asIs()
        }
        const id = await restore(site, controller.signal, true, undefined, began)
        check()
        // The verified identity owns the site now: the anonymous page is no account any more.
        accounts.forget(name, page)
        states.delete(stateKey(site, page))
        return publishes(id, check)
      })
    }
    return ordinary()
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
        || await device?.identity(manifest, task.grant, task.signal, () => !task.released && (task.internal || task.isCurrent()), attempt)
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
      if (result && previous !== task.grant.accountId) {
        targets?.forget(manifest.name)
        // A drawer shows the account that is selected now, never the one before.
        const drawer = drawers.get(manifest.name)
        if (drawer && drawer.accountId !== task.grant.accountId) retireDrawer(manifest.name)
      }
    }
    states.set(stateKey(manifest, task.grant.accountId), result === true ? 'logged_in' : result === false ? 'logged_out' : 'unknown')
    // Unknown is not a logout. Login and takeover still require explicit success.
    return result
  }
  // A command may be allocated once no first open of its site is proving an
  // account, and it counts as a use of the site until it holds a channel or fails.
  // The site is read from the catalog, never from what the caller named.
  const allocate = async (input, internal = false, requestSignal, recovery) => {
    const name = sourceFor({ ...input, ...(profile ? { profile } : {}) })?.name
    if (!name) return assign(input, internal, requestSignal, recovery)
    // The first open of the site is proving its account: nothing else is
    // given a channel meanwhile.
    if (!internal && opening.has(name)) fail('HOST_BUSY', '该网站正在核实账号。')
    allocating.set(name, (allocating.get(name) || 0) + 1)
    try { return await assign(input, internal, requestSignal, recovery) } finally {
      const left = allocating.get(name) - 1
      if (left) allocating.set(name, left)
      else allocating.delete(name)
    }
  }
  const assign = async (input, internal = false, requestSignal, recovery) => {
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
        // A device-managed account is exempt: no task ever uses its partition.
        const pending = accounts.manualCheck(manifest.name)
        if (pending && !managed(manifest.name, pending)) {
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
        grant.accountId = chosen(manifest.name)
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
    // An explicitly selected independent website account always wins. Never
    // substitute a device identity for it, or mix browser cookies with a managed read.
    const staged = !internal && Boolean(device && manifest && requestSignal && grant.manageAccount && !grant.write && !grant.resumed
      && (() => { try { return free(manifest.name) } catch { return false } })())
    const task = new EmbeddedTask({
      grant, electron, scope: sdk.scopedBrowserUrl, verify,
      isCurrent: () => !internal && (selected === grant.sessionId || grant.sessionId === 'settings'),
    })
    task.internal = internal
    let replaced
    if (official) {
      if (internal || !grant.manageAccount || !task.isCurrent() || drawers.has(manifest.name)
        || !grant.origins.includes(official.origin)) fail('HOST_BINDING_CHANGED', '当前工具连接已变化。')
      task.official = official
      grant.origins = [official.origin]
      grant.pageHosts = []
    }
    if (staged) {
      // Everything the query belongs to, as it was before its first wait: the
      // conversation, the host, the device authorization, the site as the
      // catalog lists it, and the account of the site the query carries. Each
      // is looked at again after every wait. Nothing that ended meanwhile may
      // publish an account or be delivered later. The query's own renewal may
      // read the authorization as not valid: it then belongs to the
      // authorization as it stands after that read, unless the read cleared
      // the account it carries.
      const began = begin(manifest, grant.accountId)
      const conversation = selectionRevision
      const current = () => {
        if (task.released || !task.isCurrent() || conversation !== selectionRevision || !stands(began)
          || siteFor(grant)?.name !== manifest.name) return false
        try { return free(manifest.name) } catch { return false }
      }
      const attempt = recovery ?? {}
      // A page opened before any account existed gives way to the device
      // identity only while the provider's own reader says nobody has signed in
      // there. It is asked first and without a ticket, so a page with a login
      // never costs a device authorization to stay an independent account. Every
      // command is asked, one served by an audited background read as well: a
      // site's reader decides, not the command's own browser session.
      // Whether the operation could run with the device identity at all is
      // asked of the provider first, apart from what the page says. A site it
      // has no browser session, no reader and no rule for never does: its page
      // is not asked about, and the command keeps its own sign-in and check.
      const temporary = deviceBrowser && accounts.isTemporary(manifest.name, grant.accountId) && device.serves(manifest, grant)
        ? grant.accountId : undefined
      // The answer of the page, and the ticket that may follow it, belong to
      // the account, the conversation, the mode and the authorization as they
      // were when the page was asked. A disconnect, or a choice even one that
      // returns to the same account, ends that; so does a change of
      // conversation, mode or authorization.
      let asked = temporary ? choice(manifest.name) : undefined
      const same = () => current() && (asked === undefined || choice(manifest.name) === asked)
      const yielded = temporary ? await anonymous(manifest, grant, requestSignal) : true
      if (temporary && !same()) fail('HOST_BINDING_CHANGED', '网站账号已变化。')
      if (temporary && !yielded) {
        // One with a login is an independent account: no device state is mixed into it.
        accounts.keep(manifest.name, temporary)
      } else {
        if (temporary) {
          replaced = temporary
          grant.accountId = pendingDevice(manifest.name)
          delete grant.accountLabel
        }
        // A reviewed background read may explicitly prefer the provider's
        // direct transport. This is still controlled by the desktop host.
        const direct = device.preferDirect(manifest, grant)
        // Only an opt-in host lets Chromium carry the device login state.
        if (deviceBrowser && !direct) task.deviceSession = await device.browser(manifest, grant, requestSignal, same, attempt, began)
        if (task.deviceSession) {
          // The candidate is verified in a partition of this task's own.
          task.isolate()
          task.deviceAttempt = attempt
          task.deviceCurrent = current
        } else {
          task.deviceRead = await device.bind(manifest, grant, requestSignal, same, attempt, began)
          if (direct && !task.deviceRead) fail('HOST_SCOPE_DENIED', '该请求不在授权范围内。')
          if (task.deviceRead) {
            task.deviceAttempt = attempt
            task.deviceCurrent = current
          }
        }
        // The ticket is issued. The credential issued keeps the guard it was
        // given, and from here that guard asks only whether the task is still
        // current: the task joins the site's tasks next, and a choice on the
        // site is refused as long as one of them runs.
        asked = undefined
        task.needsLogin = !task.deviceRead && !task.deviceSession && task.isCurrent()
          && device.independent(manifest) && !!manifest.auth.check?.command
      }
    }
    if (recovery && !task.deviceRead && !task.deviceSession) fail('HOST_BINDING_CHANGED', '查询身份已变化。')
    // A managed account is only ever a device session: in a partition of the
    // task's own, or on a read that uses no partition at all. A task with
    // neither would run inside the partition the drawer shows, so it is not
    // dispatched. The command needs an independent account.
    if (managed(grant.siteName, grant.accountId) && !task.deviceSession && !task.deviceRead) {
      fail('HOST_LOGIN_UNAVAILABLE', '此命令需要为该网站连接独立账号。')
    }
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
        if (!internal && !managed(grant.siteName, drawer.accountId)) {
          // Never expose the page for further edits unless a future task will
          // recheck the identity, including after an application restart. A
          // managed page is proved again whenever the drawer binds it.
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
      try {
        await task.installDeviceSession(task.deviceSession.cookies, task.deviceSession.names)
        await establish(task.deviceSession, task)
        if (!(await verify(task))) fail(task.deviceAttempt.failure || 'HOST_DEVICE_UNVERIFIED', '统一登录未通过。')
        if (task.released || requestSignal?.aborted || !task.isCurrent() || !task.deviceCurrent()) fail('HOST_BINDING_CHANGED', '当前任务已变化。')
      } catch (error) {
        // A declined candidate keeps nothing for a later task or the drawer; the candidate of a later one is left alone.
        if (!managed(manifest.name, grant.accountId) && devicePending.get(manifest.name) === grant.accountId) devicePending.delete(manifest.name)
        task.close(); throw error
      }
      // The site had only a temporary anonymous page. The verified device
      // identity owns the site now; a drawer on that page is asked to reopen.
      if (replaced && managed(manifest.name, grant.accountId)) {
        if (drawers.get(grant.siteName)?.accountId === replaced) retireDrawer(grant.siteName)
        accounts.forget(grant.siteName, replaced)
        states.delete(stateKey(manifest, replaced))
      }
    }
    if (official && !grant.resumed) {
      try {
        task.needsLogin = !(await verify(task))
        if (task.released || requestSignal?.aborted || !task.isCurrent()) fail('HOST_BINDING_CHANGED', '当前任务已变化。')
      } catch (error) { task.close(); throw error }
    }
    // A query that uses the device authorization delivers no channel once what
    // it began with ended while its channel was made.
    if (task.deviceCurrent && !task.deviceCurrent()) { task.close(); fail('HOST_BINDING_CHANGED', '当前任务已变化。') }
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
        // A revocation seen here ends the managed bindings before any account
        // is reported, so the first answer is already the cleaned one.
        const deviceState = device ? await readAuthorization() : undefined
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
            autologin: { mode: 'off', allowed: false, supported: false },
            // A site the user disconnected may be connected again with the device identity where the host admits it.
            ...(account.disconnected && admits(manifest) && { deviceReconnect: true }) })
        }
        return { mode: 'embedded', sites: rows, autologinSupported: false, ...(device && { device: deviceState }) }
      }
      const manifest = entries.get(site)
      if (!manifest) fail('HOST_LOGIN_UNAVAILABLE', '无法核实该网站或账号。')
      if (action === 'reconnect_site') {
        // The user asks for a site they disconnected to be connected again by
        // the device identity. The Renderer named the site alone: what that may
        // do is read here, before the request waits and again after its first wait.
        // The site as the request needs it: no task of it and no account being
        // proved, one the user disconnected, and the built-in browser. Once the
        // request holds the site itself, that hold is no reason to refuse it.
        const allowed = holding => {
          if (busy(site) || allocating.has(site)) fail('HOST_BUSY', '请等待该网站的任务结束再修改账号。')
          if (!holding && (preparing.has(site) || opening.has(site))) fail('HOST_BUSY', '该网站正在核实账号。')
          // Never one with an account selected, nor one never connected: the request is for a site the user disconnected.
          if (!accounts.disconnected(site)) fail('HOST_BINDING_CHANGED', '网站账号已变化。')
          if (mode() !== 'embedded') fail('HOST_BINDING_CHANGED', '浏览器模式已变化。')
        }
        if (!deviceBrowser || !device) fail('HOST_ACCOUNT_UNAVAILABLE', '请先在网站连接中核实或选择账号。')
        if (!admits(manifest)) fail('HOST_LOGIN_UNAVAILABLE', '该网站不支持统一登录。')
        allowed(false)
        // The request is the host's from before its first wait. A host that
        // closes, a logout or a revocation, and a choice the user makes
        // meanwhile each end it: its late result asks for nothing, writes
        // nothing and connects nothing, whatever is read afterwards.
        const began = begin(manifest)
        const controller = new AbortController()
        hold(site, controller)
        try {
          // This opens no consent page either. The request asks for the state
          // itself, so a state that is not valid is its own answer: the user
          // connects first, and the site does not reconnect on its own afterwards.
          const { state } = await readAuthorization(began)
          allowed(true)
          if (closed) fail('HOST_BINDING_CHANGED', '当前宿主已变化。')
          // A logout or a revocation ended the authorization meanwhile: nothing
          // was asked for, and the site is as the user left it.
          if (!stands(began)) return { site, status: 'unverified' }
          // A choice made meanwhile ends the request, even one that leaves the
          // site as it was: the last one counts, and a new confirmation is needed.
          if (!unchosen(began)) fail('HOST_BINDING_CHANGED', '网站账号已变化。')
          // The site is read from the catalog again before anything is asked. A
          // request confirmed for another package, or for one the device identity
          // no longer serves, is refused.
          const latest = siteEntries().get(site)
          if (!latest || !admits(latest)) fail('HOST_LOGIN_UNAVAILABLE', '该网站不支持统一登录。')
          if (latest.profile !== began.site.profile || latest.digest !== began.site.digest) fail('HOST_BINDING_CHANGED', '网站已变化。')
          if (state !== 'active') return { site, status: 'authorization' }
          // An account the site kept, bound to the device identity, is proved
          // again rather than made a second time.
          const kept = accounts.deviceEntries(site).at(-1)
          let account
          try { account = await restore(latest, controller.signal, !kept, kept, began) }
          catch (error) {
            // A choice the user made meanwhile, or a site no longer as it was, is reported as such.
            if (error.code === 'HOST_BINDING_CHANGED') throw error
            // The proof failed or the authorization ended: nothing was published, and the site is as the user left it.
            return { site, status: 'unverified' }
          }
          targets?.forget(site)
          // The account the request published, by the reference the settings
          // page already knows the site's accounts by: a connection is
          // confirmed only where the status read afterwards shows the unified
          // login valid and this account selected now.
          return { site, status: 'connected', browserProfile: account }
        } finally { unhold(site, controller) }
      }
      if (['add_account', 'select_account', 'disconnect'].includes(action)) {
        if (busy(site)) fail('HOST_BUSY', '请等待该网站的任务结束再修改账号。')
        retireDrawer(site)
        // A choice that moves the selection ends whatever the host is still
        // proving for the account it moves away from.
        const before = accounts.describe(site, () => 'unknown').browserProfile
        const moved = () => { if (accounts.describe(site, () => 'unknown').browserProfile !== before) endProof(site) }
        if (action === 'disconnect') {
          // A user's disconnect ends a managed account the way it ends an
          // independent one: the site keeps its record and selects nothing
          // again until the user selects or adds an account. Only what the host
          // clears when an authorization ends is forgotten, which alone lets a
          // site start over. No partition is erased either way.
          accounts.disconnect(site, browserProfile)
          targets?.forget(site)
          enrolling.delete(site)
          devicePending.delete(site)
          states.delete(stateKey(manifest, browserProfile))
          choices.set(site, choice(site) + 1)
          moved()
          return { site, status: 'disconnected' }
        }
        if (action === 'select_account') {
          accounts.select(site, browserProfile)
          targets?.forget(site)
          choices.set(site, choice(site) + 1)
          moved()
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
      if (action === 'check' && managed(site, accountId)) {
        // A managed account is read like a drawer would see it: restored and
        // proved first, never from a session this process has not verified.
        if (!deviceBrowser || !device) fail('HOST_ACCOUNT_UNAVAILABLE', '请先在网站连接中核实或选择账号。')
        if (preparing.has(site)) fail('HOST_BUSY', '该网站正在核实账号。')
        const controller = new AbortController()
        preparing.set(site, controller)
        try { await restore(manifest, controller.signal); return { logged_in: true } }
        catch (error) {
          if (['HOST_DEVICE_UNVERIFIED', 'HOST_ACCOUNT_UNAVAILABLE'].includes(error.code)) return { logged_in: false }
          throw error
        } finally { if (preparing.get(site) === controller) preparing.delete(site) }
      }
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
      // No operation of this host goes on from here; each is told by what it began with.
      closed = true
      device?.cancel()
      for (const controller of preparing.values()) controller.abort()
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
