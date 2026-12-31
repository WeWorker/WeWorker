import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createBrowserDrawer } from '../browser-drawer.js'
import { deviceLogin } from '../device-login.js'

function fixture(state = 'none', response = 1) {
  const calls = []
  const dialog = { showMessageBox: async () => { calls.push('prompt'); return { response } } }
  const driver = {
    status: async () => state,
    async fingerprint() { calls.push('fingerprint'); return '0123456789abcdef' },
    async authorize() { calls.push('consent'); state = 'active' },
    rule: site => site.name === 'example.org' ? {} : null,
    async open() { calls.push('ticket'); return async () => 'verified' },
  }
  const device = deviceLogin(driver, dialog)
  const bind = (changes = {}, current = () => true) => device.bind({ name: 'example.org' },
    { runner: 'background', write: false, ...changes }, new AbortController().signal, current)
  return { calls, device, bind, driver }
}

test('passive status has no side effects, concurrent first use shares one consent, later reads reuse it', async () => {
  const { calls, device, bind } = fixture()
  assert.deepEqual(await device.status(), { state: 'none' })
  assert.deepEqual(calls, [])
  const readers = await Promise.all([bind(), bind()])
  assert.equal(await readers[0](), 'verified')
  assert.equal(await (await bind())(), 'verified')
  assert.deepEqual(calls, ['fingerprint', 'consent', 'ticket', 'ticket', 'ticket'])
})
test('writes, providers and pages do not enter the device flow', async () => {
  const { calls, bind } = fixture()
  for (const input of [{ write: true }, { runner: 'provider' }, { runner: 'page' }]) assert.equal(await bind(input), undefined)
  assert.deepEqual(calls, [])
})
test('refusal and account changes cannot resume a read', async () => {
  const denied = fixture('expired', 0)
  denied.driver.authorize = async () => { throw Object.assign(Error(), { code: 'HOST_DEVICE_CANCELLED' }) }
  await assert.rejects(denied.bind(), { code: 'HOST_DEVICE_CANCELLED' })
  assert.deepEqual(denied.calls, ['fingerprint'])
  const { bind, device } = fixture('active')
  let current = true
  const read = await bind({}, () => current)
  current = false
  await assert.rejects(read(), { code: 'HOST_BINDING_CHANGED' })
  const second = await bind()
  device.cancel()
  await assert.rejects(second(), { code: 'HOST_BINDING_CHANGED' })
})
test('disabled devices, unavailable network and missing tools never prompt', async () => {
  for (const state of ['disabled', 'missing', 'update', 'unavailable']) {
    const { calls, bind } = fixture(state)
    await assert.rejects(bind(), { code: state === 'disabled' ? 'HOST_DEVICE_DISABLED' : 'HOST_DEVICE_UNAVAILABLE' })
    assert.deepEqual(calls, [])
  }
})
test('cancelling a pending authorization blocks dispatch even if the driver later reports success', async () => {
  const { device, driver, bind, calls } = fixture()
  driver.authorize = async () => device.cancel()
  await assert.rejects(bind())
  assert.equal(calls.includes('ticket'), false)
})

test('only explicit confirmation revokes the device and invalidates old reads before reauthorization', async () => {
  let state = 'active', response = 0, logout = 0, closed = 0
  const driver = {
    status: async () => state,
    rule: () => ({}), open: async () => async () => 'ok',
    logout: async () => { logout++; state = 'revoked' },
    fingerprint: async () => '0123456789abcdef',
    authorize: async () => { state = 'active' },
  }
  const device = deviceLogin(driver, { showMessageBox: async options => {
    assert.equal(options.cancelId, 0)
    return { response }
  } })
  const read = () => device.bind({}, { runner: 'background', write: false }, new AbortController().signal, () => true)
  const before = await read()
  assert.equal((await device.logout(() => closed++)).cancelled, true)
  assert.equal(await before(), 'ok')
  assert.equal(logout + closed, 0)
  response = 1
  assert.deepEqual(await device.logout(() => closed++), { ok: true })
  assert.equal(logout, 1)
  assert.equal(closed, 1)
  await assert.rejects(before(), { code: 'HOST_BINDING_CHANGED' })
  assert.deepEqual(await device.status(), { state: 'revoked' })
  assert.equal(await (await read())(), 'ok')
})

test('logout cannot report success on network failure or an unchanged active grant', async () => {
  const { device, driver } = fixture('active')
  driver.logout = async () => { throw Error('fixture') }
  assert.deepEqual(await device.logout(() => {}), { ok: false })
  driver.logout = async () => {}
  assert.deepEqual(await device.logout(() => {}), { ok: false })
  assert.deepEqual(await device.status(), { state: 'active' })
})

test('consent reuses the drawer and isolates the manual page, address and session', async () => {
  const views = [], events = []
  const origin = 'https://example.com'
  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), {
      isDestroyed: () => false, getZoomFactor: () => 1, send: (_, state) => events.push(state),
    }),
    getContentSize: () => [1000, 700], isDestroyed: () => false,
    contentView: { addChildView(view) { views.push(view) }, removeChildView() {} },
  })
  const electron = {
    session: { fromPartition: name => {
      assert.match(name, /^website-/)
      return { name, setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, on() {},
        webRequest: { onBeforeRequest() {} } }
    } },
    WebContentsView: class {
      constructor({ webPreferences }) {
        assert.equal(webPreferences.sandbox, true)
        assert.equal(webPreferences.nodeIntegration, false)
        assert.equal(webPreferences.devTools, false)
        this.session = webPreferences.session
        this.webContents = Object.assign(new EventEmitter(), {
          loadURL: async () => {}, setWindowOpenHandler(handler) { assert.equal(handler().action, 'deny') },
          navigationHistory: { canGoBack() {}, canGoForward() {} },
          isDestroyed() { return !!this.destroyed },
          close() { this.destroyed = true; this.emit('destroyed') },
        })
      }
      setBounds() {}
      setVisible(value) { this.visible = value }
    },
  }
  const drawer = createBrowserDrawer(electron, win, () => new Map())
  const bounds = { x: 400, y: 120, width: 600, height: 580 }
  const manual = { sessionId: '', id: 'a'.repeat(36) }
  drawer.command({ ...manual, action: 'open' })
  drawer.command({ ...manual, action: 'layout', value: bounds })
  const begin = controller => drawer.authorize(controller)
  const open = (entry, url = origin + '/consent?code=fixture-link') =>
    entry.load(url, [origin], '0123456789abcdef')
  for (const url of ['http://example.com', 'https://example.org', 'https://fixture@example.com']) {
    const entry = begin(new AbortController())
    assert.throws(() => open(entry, url))
    entry.close()
  }
  const done = new AbortController()
  const entry = begin(done)
  assert.equal(views[0].visible, false)
  const { id } = events.at(-1)
  open(entry)
  drawer.command({ id, action: 'layout', value: bounds })
  const view = views.at(-1)
  assert.notEqual(view.session.name, views[0].session.name)
  assert.equal(view.visible, false)
  view.webContents.emit('did-finish-load')
  assert.equal(view.visible, true)
  assert.throws(() => drawer.command({ id, action: 'navigate', value: origin }))
  assert.doesNotMatch(JSON.stringify(events), /fixture-link|example.com/)
  entry.close()
  assert.equal(done.signal.aborted, false)
  assert.equal(views[0].visible, true)
  assert.ok(view.webContents.isDestroyed())
  const closed = new AbortController()
  begin(closed)
  drawer.command({ id: events.at(-1).id, action: 'close' })
  assert.equal(closed.signal.aborted, true)
  const redirected = new AbortController()
  open(begin(redirected))
  let blocked = false
  const page = views.at(-1).webContents
  page.emit('will-redirect', { preventDefault() { blocked = true } }, 'https://example.org/')
  assert.ok(blocked && redirected.signal.aborted && page.isDestroyed())
})

test('connect immediately opens one drawer and never asks for a preliminary confirmation', async () => {
  const calls = []
  let ready
  const driver = {
    status: () => new Promise(resolve => { ready = resolve }),
    fingerprint: async () => '0123456789abcdef',
    authorize: async (_signal, show) => show('https://example.org/', ['https://example.org']),
  }
  const device = deviceLogin(driver, { showMessageBox: () => assert.fail() }, () => {
    calls.push('opened')
    return { load: () => calls.push('loaded'), close: () => calls.push('closed') }
  })
  const first = device.connect(), second = device.connect()
  assert.deepEqual(calls, ['opened'])
  ready('revoked')
  await Promise.all([first, second])
  assert.deepEqual(calls, ['opened', 'loaded', 'closed'])
})

test('a foreground read opens the settings drawer on first use, expiry and logout', async () => {
  for (const state of ['none', 'expired', 'revoked']) {
    const { driver, calls } = fixture(state)
    let authorized = false
    driver.authorize = async (_, show) => { show('https://example.org/', ['https://example.org']); authorized = true }
    const device = deviceLogin(driver, { showMessageBox: () => assert.fail() }, () => ({
      load: (_url, _origins, fingerprint, revoked) => {
        assert.equal(fingerprint, '0123456789abcdef')
        assert.equal(revoked, state === 'revoked')
        calls.push('drawer')
      },
      close() { calls.push('close') },
    }))
    const bind = extra => device.bind({ name: 'example.org' }, { runner: 'background', write: false, ...extra },
      new AbortController().signal, () => true)
    await assert.rejects(bind({ suppressDevicePrompt: true }), { code: 'HOST_DEVICE_CANCELLED' })
    assert.deepEqual(calls, [])
    const read = await bind()
    assert.ok(authorized)
    assert.equal(await read(), 'verified')
    assert.deepEqual(calls, ['fingerprint', 'drawer', 'close', 'ticket'])
  }
})

test('first chat read waits for consent, refreshes settings on close and reuses the grant', async () => {
  const {driver, calls} = fixture()
  let state = 'none', approve, refreshed
  driver.verifiesGrantOnOpen = driver.checkInitialStatus = true
  driver.status = async () => state
  driver.authorize = async (_, show) => {
    show('https://example.org/', ['https://example.org'])
    await new Promise(resolve => { approve = resolve })
    state = 'active'
  }
  const device = deviceLogin(driver, null, () => ({
    load() { calls.push('shown') }, close() { calls.push('closed') },
  }), undefined, () => { refreshed = device.status() })
  const bind = () => device.bind({name:'example.org'}, {runner:'background',write:false},
    new AbortController().signal, () => true)
  const pending = bind()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['fingerprint','shown'])
  assert.deepEqual(await device.status(), {state:'waiting'})
  approve()
  assert.equal(await (await pending)(), 'verified')
  assert.deepEqual(await refreshed, {state:'active'})
  assert.equal(await (await bind())(), 'verified')
  assert.deepEqual(calls, ['fingerprint','shown','closed','ticket','ticket'])
})

test('issuer-verified reads open a fresh grant per task and still honor logout and recovery', async () => {
  const { driver, bind, device, calls } = fixture('active', 0)
  driver.verifiesGrantOnOpen = true
  driver.status = async () => { calls.push('status'); return 'active' }
  await bind()
  await bind()
  assert.deepEqual(calls, ['ticket', 'ticket'])
  await device.bind({ name: 'example.org' }, { runner: 'background', write: false },
    new AbortController().signal, () => true, { renewed: true })
  assert.deepEqual(calls.slice(2), ['status', 'ticket'])
  driver.logout = async () => assert.fail()
  const closing = device.logout(() => assert.fail())
  await assert.rejects(bind(), { code: 'HOST_DEVICE_UNAVAILABLE' })
  await closing
  assert.deepEqual(calls.slice(4), ['prompt'])
})

test('issuer refusal rechecks renewable state once and never prompts for other failures', async () => {
  for (const code of ['HOST_DEVICE_EXPIRED', 'HOST_DEVICE_REVOKED', 'HOST_DEVICE_DISABLED',
    'HOST_ACCESS_DENIED', 'HOST_DEVICE_NETWORK', 'HOST_IDENTITY_MISMATCH', 'HOST_DEVICE_UNAVAILABLE']) {
    const { driver, calls, bind } = fixture()
    driver.verifiesGrantOnOpen = true
    driver.status = async () => { calls.push('status'); return 'none' }
    driver.open = async () => { calls.push('ticket'); throw Object.assign(Error(), { code }) }
    await assert.rejects(bind(), { code })
    assert.deepEqual(calls, ['HOST_DEVICE_EXPIRED', 'HOST_DEVICE_REVOKED'].includes(code)
      ? ['ticket', 'status', 'fingerprint', 'consent', 'ticket'] : ['ticket'])
  }
})

test('issuer verification joins existing consent and respects dismissal', async () => {
  const { driver, calls, device, bind } = fixture('revoked')
  driver.verifiesGrantOnOpen = true
  let finish
  driver.authorize = () => new Promise(resolve => { finish = resolve })
  const connected = device.connect()
  const pending = bind()
  await assert.rejects(bind({ suppressDevicePrompt: true }), { code: 'HOST_DEVICE_CANCELLED' })
  assert.deepEqual(calls, ['fingerprint'])
  finish()
  await connected
  assert.equal(await (await pending)(), 'verified')
  assert.deepEqual(calls, ['fingerprint', 'ticket'])
})

test('a stale preflight recovers once, never on network, permission or identity errors', async () => {
  for (const code of ['HOST_DEVICE_EXPIRED', 'HOST_DEVICE_REVOKED', 'HOST_ACCESS_DENIED', 'HOST_DEVICE_NETWORK', 'HOST_IDENTITY_MISMATCH']) {
    const { driver, bind, calls } = fixture('active')
    let first = true
    driver.status = async () => first ? 'active' : 'revoked'
    driver.open = async () => {
      calls.push('ticket')
      if (first) { first = false; throw Object.assign(Error(), { code }) }
      return async () => 'ok'
    }
    if (['HOST_DEVICE_EXPIRED', 'HOST_DEVICE_REVOKED'].includes(code)) {
      assert.equal(await (await bind())(), 'ok')
      assert.deepEqual(calls, ['ticket', 'fingerprint', 'consent', 'ticket'])
    } else {
      await assert.rejects(bind(), { code })
      assert.deepEqual(calls, ['ticket'])
    }
  }
})

test('partial results survive expiry in either order and only wholly expired groups can renew', async () => {
  const expired = 'HOST_DEVICE_EXPIRED'
  for (const other of ['success', 'HOST_ACCESS_DENIED', 'HOST_DEVICE_NETWORK', expired]) {
    for (const order of [[expired, other], [other, expired]]) {
      const { driver, device } = fixture('active')
      const attempt = {}, seen = []
      driver.rule = () => ({ partialResults: true })
      driver.open = async () => async code => {
        seen.push(code)
        if (code !== 'success') throw Object.assign(Error(), { code })
        return 'ok'
      }
      const read = await device.bind({}, { runner: 'background', write: false },
        new AbortController().signal, () => true, attempt)
      for (const code of order) {
        if (code === 'success') assert.equal(await read(code), 'ok')
        else await assert.rejects(read(code), { code })
      }
      assert.deepEqual(seen, order)
      assert.equal(attempt.failure, other === expired ? expired : undefined)
    }
  }
})

test('stopping the last waiter dismisses consent, while another waiter keeps it alive', async () => {
  const { device, driver, calls } = fixture('revoked')
  const started = Promise.withResolvers()
  driver.authorize = async signal => {
    started.resolve(signal)
    await new Promise(resolve => signal.addEventListener('abort', resolve))
  }
  const owners = [new AbortController(), new AbortController()]
  const jobs = owners.map(owner => device.bind({ name: 'example.org' }, { runner: 'background', write: false }, owner.signal, () => true))
  const signal = await started.promise
  owners[0].abort()
  await assert.rejects(jobs[0])
  assert.equal(signal.aborted, false)
  owners[1].abort()
  await assert.rejects(jobs[1])
  assert.equal(signal.aborted, true)
  assert.deepEqual(calls, ['fingerprint'])
})

test('a browser session issues one login state per task, renews an expired grant once and records later failures', async () => {
  const { calls, device, driver } = fixture('active')
  let state = 'active', expire = false, failure = ''
  driver.status = async () => state
  driver.authorize = async () => { calls.push('consent'); state = 'active' }
  driver.browserSession = (site, grant) => {
    calls.push('policy')
    return site.name === 'example.org' && grant.runner === 'background' ? {
      async open() {
        calls.push('browser-ticket')
        if (expire) { expire = false; state = 'expired'; throw Object.assign(Error(), { code: 'HOST_DEVICE_EXPIRED' }) }
        return { cookies: [{ name: 'login' }], names: ['login'],
          async verify() { calls.push('browser-verify'); if (failure) throw Object.assign(Error(), { code: failure }); return 'subject' } }
      },
    } : undefined
  }
  const browser = (changes = {}, current = () => true, attempt = {}) => device.browser({ name: 'example.org' },
    { runner: 'background', write: false, ...changes }, new AbortController().signal, current, attempt)
  for (const changes of [{ write: true }, { runner: 'provider' }, { runner: 'page' }]) assert.equal(await browser(changes), undefined)
  expire = true
  const session = await browser()
  assert.deepEqual(calls, ['policy', 'policy', 'policy', 'browser-ticket', 'fingerprint', 'consent', 'browser-ticket'])
  assert.deepEqual([session.cookies, session.names, session.establish], [[{ name: 'login' }], ['login'], undefined])
  assert.equal(await session.verify(), 'subject')
  const attempt = {}
  let current = true
  const guarded = await browser({}, () => current, attempt)
  current = false
  await assert.rejects(guarded.verify(), { code: 'HOST_BINDING_CHANGED' })
  assert.deepEqual(attempt, {})
  for (const code of ['HOST_DEVICE_EXPIRED', 'HOST_IDENTITY_MISMATCH', 'HOST_ACCESS_DENIED']) {
    failure = code
    const failing = {}
    await assert.rejects((await browser({}, () => true, failing)).verify(), { code })
    assert.equal(failing.failure, code === 'HOST_DEVICE_EXPIRED' ? code : undefined)
  }
})

test('a reviewed session read stops at expiry and cannot dispatch after its binding changes', async () => {
  const { device, driver } = fixture('active')
  let current = true, sent = 0
  driver.browserSession = () => ({ async open() {
    return { verify: async () => 'subject', async read(url, options, send) {
      sent++
      return send()
    } }
  } })
  const open = attempt => device.browser({}, { runner: 'background', write: false },
    new AbortController().signal, () => current, attempt)
  const attempt = {}
  const session = await open(attempt)
  const run = code => session.read(null, {}, () => { throw Object.assign(Error(), { code }) })
  await assert.rejects(run('HOST_ACCESS_DENIED'), { code: 'HOST_ACCESS_DENIED' })
  assert.equal(attempt.failure, undefined)
  await assert.rejects(run('HOST_DEVICE_EXPIRED'), { code: 'HOST_DEVICE_EXPIRED' })
  assert.equal(attempt.failure, 'HOST_DEVICE_EXPIRED')
  await assert.rejects(run('UNEXPECTED'), { code: 'HOST_DEVICE_EXPIRED' })
  const next = await open({})
  current = false
  await assert.rejects(next.read(null, {}, () => 'unexpected'), { code: 'HOST_BINDING_CHANGED' })
  assert.equal(sent, 2)
})

test('a shared session is rechecked through its own partition and only confirmed revocation ends managed accounts', async () => {
  const { calls, driver } = fixture('active')
  let state = 'active', revoked = false
  const observed = []
  driver.status = async () => state
  driver.browserSession = (_site, grant) => ({
    async open() {
      calls.push(grant.toolId === undefined ? 'identity' : 'session')
      if (revoked) { revoked = false; throw Object.assign(Error(), { code: 'HOST_DEVICE_REVOKED' }) }
      return { cookies: [{ name: 'login' }], names: ['login'], share: true, async verify() { return 'subject' } }
    },
  })
  const device = deviceLogin(driver, { showMessageBox: async () => ({ response: 0 }) }, undefined, (state, asked, first) => {
    if (first) observed.push(state)
  })
  const signal = () => new AbortController().signal
  assert.equal(device.offers({}, { write: false, runner: 'background' }), true)
  const identity = await device.identity({ name: 'example.org' }, { write: false, runner: 'page', toolId: 'x' }, signal(), () => true)
  assert.deepEqual([identity.share, await identity.verify(), calls], [true, 'subject', ['identity']])
  assert.equal(await device.identity({ name: 'example.org' }, { write: true }, signal(), () => true), undefined)
  // A ticket the issuer refuses for a revoked grant reports the revocation once.
  revoked = true
  const session = await device.browser({ name: 'example.org' }, { runner: 'background', write: false, toolId: 'x' }, signal(), () => true)
  assert.equal(await session.verify(), 'subject')
  assert.deepEqual([calls.slice(1), observed], [['session', 'session'], ['revoked']])
  for (const value of ['active', 'expired', 'none', 'revoked', 'revoked', 'disabled', 'active', 'revoked']) {
    state = value
    await device.status()
  }
  assert.deepEqual(observed, ['revoked', 'revoked', 'disabled', 'revoked'])
  assert.equal(device.offers({}, { write: false, runner: 'background' }), true)
  delete driver.browserSession
  assert.equal(device.offers({}, { write: false, runner: 'background' }), false)
  assert.equal(await device.identity({ name: 'example.org' }, { write: false }, signal(), () => true), undefined)
})

// S02-R7: the host is told of a lapse once, however often the same state is
// read again, and again as a lapse of its own once the authorization was proved
// back in between. A confirmation the issuer accepted and a ticket it issued
// prove that, and neither is accompanied by a state read: without them the
// next lapse of the same name would pass as the one told already.

test('S02-R7 a lapse is told once, and the same state is a lapse of its own once the authorization was proved back by a confirmation or by a ticket the issuer issued', async () => {
  let state = 'revoked', refuse = 'HOST_DEVICE_REVOKED'
  const told = []
  const reader = {}
  const driver = {
    status: async () => state, fingerprint: async () => '0123456789abcdef', rule: () => ({}),
    // A confirmation makes the authorization valid again. A recovery outside the application is the issuer answering a ticket, with no read at all.
    authorize: async () => { state = 'active'; refuse = '' },
    open: async () => { if (refuse) throw Object.assign(Error(), { code: refuse }); return async () => 'ok' },
  }
  driver.verifiesGrantOnOpen = true
  const device = deviceLogin(driver, { showMessageBox: () => assert.fail() }, undefined, (value, asked, first) => told.push([value, first, asked]))
  const query = () => device.bind({ name: 'example.org' }, { runner: 'background', write: false }, new AbortController().signal, () => true, {}, reader)
  const set = (next, code) => { state = next; refuse = code }
  const revoked = [['revoked', true, [reader]], ['revoked', false, [reader]]]
  // The first lapse: the ticket the issuer refuses tells of it, for the query that asked; the read before the confirmation tells of it again as the same one.
  assert.equal(await (await query())(), 'ok')
  assert.deepEqual(told, revoked)
  // Revoked again, and nothing was read since the confirmation.
  set('revoked', 'HOST_DEVICE_REVOKED')
  told.length = 0
  assert.equal(await (await query())(), 'ok')
  assert.deepEqual(told, revoked)
  // Recovered outside the application: the issuer issues a ticket, and nothing is read.
  set('active', '')
  told.length = 0
  assert.equal(await (await query())(), 'ok')
  assert.deepEqual(told, [])
  // Revoked once more, and nothing was read since that ticket.
  set('revoked', 'HOST_DEVICE_REVOKED')
  told.length = 0
  assert.equal(await (await query())(), 'ok')
  assert.deepEqual(told, revoked)
  // A disabled device is a lapse the same way: its ticket refused, the query is refused and nothing is read.
  set('disabled', 'HOST_DEVICE_DISABLED')
  told.length = 0
  await assert.rejects(query(), { code: 'HOST_DEVICE_DISABLED' })
  assert.deepEqual(told, [['disabled', true, [reader]]])
  // Told already, with nothing proved in between: the same lapse, and no operation is refused for it twice.
  told.length = 0
  await assert.rejects(query(), { code: 'HOST_DEVICE_DISABLED' })
  assert.deepEqual(told, [['disabled', false, [reader]]])
  // Recovered outside the application, then disabled once more: a lapse of its own.
  set('active', '')
  await query()
  told.length = 0
  set('disabled', 'HOST_DEVICE_DISABLED')
  await assert.rejects(query(), { code: 'HOST_DEVICE_DISABLED' })
  assert.deepEqual(told, [['disabled', true, [reader]]])
})

// S02-R7: only a success still current when it comes proves the authorization
// back. A confirmation that is cancelled, a ticket that comes for a query that
// ended meanwhile, a read that cannot be made and an answer that names no
// state prove nothing: the lapse told already is not told as a new one, and no
// operation that ended comes back.

test('S02-R7 a cancelled confirmation, a late ticket, a read that cannot be made and an answer that names no state prove nothing', async () => {
  const late = Promise.withResolvers(), opening = Promise.withResolvers(), confirming = Promise.withResolvers()
  let state = 'revoked', refuse = '', offline = false, current = true
  const told = []
  const read = async () => { if (offline) throw Error('offline'); return state }
  const driver = {
    status: read, fingerprint: async () => '0123456789abcdef', rule: () => ({}),
    // A confirmation that ends only when it is cancelled.
    authorize: signal => new Promise((_, reject) => {
      confirming.resolve()
      signal.addEventListener('abort', () => reject(Object.assign(Error(), { code: 'HOST_DEVICE_CANCELLED' })), { once: true })
    }),
    // A ticket that waits, and comes once the query that asked for it ended.
    open: async () => { opening.resolve(); if (refuse) throw Object.assign(Error(), { code: refuse }); await late.promise; return async () => 'ok' },
  }
  driver.verifiesGrantOnOpen = true
  const device = deviceLogin(driver, { showMessageBox: () => assert.fail() }, undefined, (value, asked, first) => told.push([value, first]))
  const query = () => device.bind({ name: 'example.org' }, { runner: 'background', write: false }, new AbortController().signal, () => current)
  // The lapse is told.
  assert.deepEqual([await device.status(), told], [{ state: 'revoked' }, [['revoked', true]]])
  // A read that cannot be made proves nothing, and an answer that names no state the issuer reports proves nothing.
  offline = true
  assert.deepEqual(await device.status(), { state: 'unavailable' })
  offline = false
  driver.status = async () => 'fixture-unknown'
  assert.deepEqual([await device.status(), told], [{ state: 'unavailable' }, [['revoked', true], ['unavailable', false]]])
  driver.status = read
  assert.deepEqual([await device.status(), told], [{ state: 'revoked' }, [['revoked', true], ['unavailable', false], ['revoked', false]]])
  // Recovered outside the application. The ticket comes once the query that asked for it ended: it proves nothing.
  state = 'active'
  const asking = query()
  await opening.promise
  current = false
  late.resolve()
  await assert.rejects(asking, { code: 'HOST_BINDING_CHANGED' })
  state = 'revoked'
  assert.deepEqual([await device.status(), told.at(-1)], [{ state: 'revoked' }, ['revoked', false]])
  // A confirmation that is cancelled proves nothing either. The query asked for its ticket, was refused, read the lapse and waited for the confirmation.
  refuse = 'HOST_DEVICE_REVOKED'
  current = true
  const waiting = query()
  await confirming.promise
  device.cancel()
  await assert.rejects(waiting, { code: 'HOST_DEVICE_CANCELLED' })
  assert.deepEqual(told.slice(-2), [['revoked', false], ['revoked', false]])
  assert.deepEqual([await device.status(), told.at(-1)], [{ state: 'revoked' }, ['revoked', false]])
  // A confirmation the issuer accepts proves it: the same state is a lapse of its own.
  driver.authorize = async () => { state = 'active'; refuse = '' }
  driver.open = async () => { if (refuse) throw Object.assign(Error(), { code: refuse }); return async () => 'ok' }
  assert.equal(await (await query())(), 'ok')
  state = 'revoked'
  refuse = 'HOST_DEVICE_REVOKED'
  told.length = 0
  assert.equal(await (await query())(), 'ok')
  assert.deepEqual(told, [['revoked', true], ['revoked', false]])
})
