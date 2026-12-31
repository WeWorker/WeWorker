import { fail } from './browser-session.js'

// The deployment owns the credential. Only a scoped read function can cross
// into a task, never CLI output, request headers or an authenticated profile.
// What a read of the authorization said is reported as it was read, valid or
// not, and whether it is the first to tell of a lapse that ends the managed
// accounts, a confirmed revocation or a disabled device, together with the
// operations that asked for that read; what the host concludes from it is its own.
// A ticket the issuer refuses for a revoked grant or on a disabled device says
// that state as a read of it would.
const refused = { HOST_DEVICE_REVOKED: 'revoked', HOST_DEVICE_DISABLED: 'disabled' }

export function deviceLogin(driver, dialog, openConsent, onStatus, onConsentEnd) {
  if (!driver) return null
  const renewable = state => ['none', 'expired', 'revoked'].includes(state)
  const expired = code => code === 'HOST_DEVICE_EXPIRED' || code === 'HOST_DEVICE_REVOKED'
  const ends = state => state === 'revoked' || state === 'disabled'
  // Managed sessions end on a confirmed revocation or a disabled device, once
  // per lapse. A lapse told already is told again as one that ended them
  // already, however often the same state is read, until it is over: then the
  // same state is a lapse of its own. It is over once the issuer answers any
  // other state, and once a consent it accepted or a ticket it issued shows
  // the authorization back, which no state read accompanies. A read that
  // cannot be made proves nothing.
  let lapse = ''
  // On a fresh desktop use the same passive status as Settings before the
  // first ticket. A later lapse or logout restores this check. No ticket is cached.
  let checkFirst = driver.checkInitialStatus === true
  const tell = (state, asked) => {
    if (driver.checkInitialStatus) checkFirst = state !== 'active'
    const first = ends(state) && lapse !== state
    if (state !== 'unavailable') lapse = ends(state) ? state : ''
    onStatus?.(state, asked, first)
  }
  const proved = () => { lapse = ''; checkFirst = false }
  let checking
  let pending
  let controller
  let generation = 0
  let exiting = false
  // The authorization as the issuer reports it. A read still in flight is
  // shared by everything that asks for it meanwhile. The host is told of it
  // once, with every operation that asked for that read.
  const status = async reader => {
    if (exiting) return { state: 'disconnecting' }
    if (pending) return { state: 'waiting' }
    try {
      const read = checking ??= Object.assign(driver.status().finally(() => { checking = undefined }), { readers: new Set(), told: false })
      read.readers.add(reader)
      const state = await read
      const known = ['active', 'expired', 'none', 'revoked', 'disabled', 'missing', 'update'].includes(state) ? state : 'unavailable'
      if (!read.told) {
        read.told = true
        tell(known, [...read.readers])
      }
      return { state: known }
    } catch { return { state: 'unavailable' } }
  }
  const cancel = () => {
    checkFirst = driver.checkInitialStatus === true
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
          // A state read here and not through status() is told all the same: no operation of the host asked for that read.
          if (knownState === undefined) tell(state, [])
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
          // The issuer accepted the consent of a connection still current.
          proved()
        } catch (error) {
          if (signal.aborted) fail('HOST_DEVICE_CANCELLED', '已取消连接。')
          throw error
        } finally { drawer?.close() }
      })().finally(() => {
        pending = controller = undefined
        // Settings must re-read the issuer, including after a chat-owned flow.
        // A closing window cannot invalidate an accepted authorization.
        try { onConsentEnd?.() } catch {}
      })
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
  // One credential per task from the current grant. The pinned issuer may
  // verify it directly; otherwise a renewable state opens consent once. The
  // operation that asks, `reader`, is told of the state read on its way.
  const issue = async (open, grant, signal, current, attempt, reader) => {
    const epoch = generation
    const guard = () => {
      if (signal.aborted || !current() || generation !== epoch) fail('HOST_BINDING_CHANGED', '当前任务已变化。')
    }
    const ensureConnected = async () => {
      const { state } = await status(reader)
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
      const credential = await open(signal, attempt)
      guard()
      // The issuer issued a ticket to an operation still current.
      proved()
      return credential
    }
    let credential
    // An opt-in driver validates the grant with the issuer on every open.
    // Never cache a credential or bypass an in-flight consent or recovery.
    const direct = driver.verifiesGrantOnOpen === true && !checkFirst && !pending && !checking && !exiting
      && !attempt.renewed && !attempt.prompted
    try { credential = await acquire(!direct) } catch (error) {
      // Authorization may expire between status and ticket/identity lookup.
      // A ticket refused for a lapse is told as a read of that state is, for the operation that asked.
      if (refused[error.code]) tell(refused[error.code], [reader])
      if (!expired(error.code) || attempt.renewed || attempt.prompted) throw error
      attempt.renewed = true
      credential = await acquire()
    }
    return { credential, guard }
  }
  // Chromium carries the device login state inside one task partition. The
  // same grant issues it; a failed exchange or identity check is recorded
  // like an expired read and never opens a website login.
  const issued = async (session, grant, signal, current, attempt, reader) => {
    if (!session) return
    const { credential, guard } = await issue((signal, attempt) => session.open(signal, attempt),
      grant, signal, current, attempt, reader)
    const step = run => async (...args) => {
      guard()
      try {
        const value = await run(...args)
        guard()
        return value
      } catch (error) {
        if (expired(error.code)) attempt.failure = error.code
        throw error
      }
    }
    // A deployment can narrow the requests and results of a background
    // session. Apply the same lifetime checks as for its identity proof.
    const read = credential.read && step(credential.read)
    return {
      ...credential, ...(credential.establish && { establish: step(credential.establish) }), verify: step(credential.verify),
      ...(read && { async read(...args) {
        if (attempt.failure) fail(attempt.failure, '查询已停止。')
        return read(...args)
      } }),
    }
  }
  // The provider's session for the site alone, without any command. Asking
  // for it issues no ticket: it tells whether the deployment lets the device
  // identity be handed to this site, and how a page of it is read without one.
  const siteSession = (site, grant) => {
    if (!site || grant.write === true || typeof driver.browserSession !== 'function') return
    return driver.browserSession(site, { ...grant, toolId: undefined, runner: 'background', write: false })
  }
  return {
    status, cancel, connect, logout,
    waiting: () => Boolean(pending),
    independent: site => driver.independent(site),
    preferDirect: (site, grant) => grant.write === false && grant.runner === 'background'
      && driver.preferDirect?.(site, grant) === true,
    offers: (site, grant) => typeof driver.browserSession === 'function' && !!driver.browserSession(site, grant),
    // Whether the site may share the device identity at all. The site's own
    // policy answers, never the command that happens to ask.
    shares: (site, grant) => Boolean(siteSession(site, grant)),
    // Whether the deployment could run this operation with the device identity
    // at all: it has a browser session for the command, a reader of the site
    // alone, or a reviewed background rule for it. The provider is asked for
    // the rule only, so nothing here issues a ticket or opens a consent. A
    // policy that refuses the package or the command throws, as it does when
    // asked to run: that is not a site the device identity never serves.
    serves: (site, grant) => {
      if (!site || grant.write !== false) return false
      const session = typeof driver.browserSession === 'function' ? driver.browserSession(site, grant) : undefined
      const shared = siteSession(site, grant)
      const rule = typeof driver.rule === 'function' ? driver.rule(site, grant) : undefined
      return Boolean(session || shared || rule)
    },
    async bind(site, grant, signal, current, attempt = {}, reader) {
      if (grant.write !== false || grant.runner !== 'background' || !site || !signal) return
      const rule = driver.rule(site, grant)
      if (!rule) return
      const { credential: read, guard } = await issue((signal, attempt) => driver.open(rule, signal, attempt),
        grant, signal, current, attempt, reader)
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
    async browser(site, grant, signal, current, attempt = {}, reader) {
      if (grant.write !== false || !site || !signal || typeof driver.browserSession !== 'function') return
      return issued(driver.browserSession(site, grant), grant, signal, current, attempt, reader)
    },
    // The provider's own reader of the partition that asks: whether the site
    // itself sees a signed-out page there. No ticket is involved, so asking
    // never opens a consent page, and only the provider knows which answer of
    // the site is a confirmed one. The site's reader is asked first, so a
    // command without a browser session of its own is asked as well; a site
    // without that reader is read through the command's own session, as before.
    probe: (site, grant) => {
      if (grant.write !== false || !site || typeof driver.browserSession !== 'function') return
      return siteSession(site, grant)?.probe ?? driver.browserSession(site, grant)?.probe
    },
    // Recheck an already shared session before any further use. The site
    // identity is read through the caller's own partition with a fresh grant.
    async identity(site, grant, signal, current, attempt = {}) {
      if (grant.write === true || !site || !signal) return
      return issued(siteSession(site, grant), { ...grant, write: false }, signal, current, attempt)
    },
  }
}
