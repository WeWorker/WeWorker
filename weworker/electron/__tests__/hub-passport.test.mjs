import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { createHubPassport, publishForRenderer, readPackagedHubPassportProfile, readSessionPackage } from '../hub-passport.js'

const base = 'https://hub.example.com/adapterhub'
const passport = 'https://login.example.com'
const api = base + '/api/v1/'
const user = { logged_in: true, userid: 'Example Publisher (fixture-user-a)', extra_secret: 'must stay private' }
const guest = { logged_in: false, login_url: api + 'auth/login?return_to=/adapterhub/' }
const bytes = Buffer.from('fixture-package')
const sha256 = 'sha256:' + createHash('sha256').update(bytes).digest('hex')
const pkg = { name: 'example.adapter', version: '1.2.3', sha256, bytes }
const meta = { name: pkg.name, version: pkg.version }
const ready = { authorized: true, items: [{ ...meta, canManage: true, status: 'publishable' }] }
const receipt = { ok: true, ...meta, sha256, owner: user.userid, duplicate: false, extra_secret: 'must stay private' }
test('only a valid packaged opt-in enables Passport; no public default or runtime discovery', () => {
  const profile = { enabled: true, base, loginOrigins: [passport] }
  const read = (url, encoding) => {
    assert.equal(url.href, new URL('../hub-login-profile.json', import.meta.url).href)
    assert.equal(encoding, 'utf8')
    return JSON.stringify({ ...profile, ignored: 'fixture' })
  }
  assert.equal(readPackagedHubPassportProfile(false, () => assert.fail('development must not read config')), null)
  assert.deepEqual(readPackagedHubPassportProfile(true, read), { base, loginOrigins: [passport], httpIntranetOrigins: [] })
  assert.equal(readPackagedHubPassportProfile(true, () => { throw new Error('missing') }), null)
  for (const raw of ['invalid', '{}', JSON.stringify({ base }), JSON.stringify({ ...profile, enabled: false }),
    JSON.stringify({ ...profile, loginOrigins: 'invalid' }), JSON.stringify({ ...profile, base: 'http://example.com' }),
    JSON.stringify({ ...profile, loginOrigins: ['http://example.org'] })]) {
    assert.equal(readPackagedHubPassportProfile(true, () => raw), null)
  }
})

test('session handoff binds the preview to the exact Hub before reading the package', async () => {
  const binary = () => new Response(bytes, { headers: { 'content-type': 'application/octet-stream',
    'content-length': String(bytes.length), 'x-adapter-hub-base': base + '/', 'x-adapter-name': pkg.name,
    'x-adapter-version': pkg.version, 'x-adapter-sha256': pkg.sha256 } })
  assert.deepEqual(await readSessionPackage(binary(), base), pkg)
  for (const identity of [null, base + '2', base.replace('https:', 'http:'), base.replace('.com', '.org'),
    base.replace('.com', '.com:8443'), base + '?q=1', base + '#redirect', base.replace('://', '://user@')]) {
    const response = binary()
    if (identity === null) response.headers.delete('x-adapter-hub-base')
    else response.headers.set('x-adapter-hub-base', identity)
    await assert.rejects(readSessionPackage(response, base), /配置无效/)
    assert.equal(response.bodyUsed, false)
  }
  for (const size of [0, bytes.length + 1, 33 * 1024 * 1024]) {
    const response = binary(); response.headers.set('content-length', String(size))
    await assert.rejects(readSessionPackage(response, base), /大小无效|不完整/)
  }
})

const asJSON = data => Response.json(data)
function deferred() {
  let resolve
  const promise = new Promise(res => { resolve = res })
  return { promise, resolve }
}
function fixture(options = {}) {
  const calls = [], windows = [], confirmations = [], taken = [], partitions = [], cleared = []
  let refreshes = 0
  const parent = Object.assign(new EventEmitter(), { isDestroyed: () => false, webContents: new EventEmitter() })
  const ses = Object.assign(new EventEmitter(), {
    setPermissionCheckHandler(fn) { this.check = fn },
    setPermissionRequestHandler(fn) { this.request = fn },
    setDisplayMediaRequestHandler(fn) { this.display = fn },
    setDevicePermissionHandler(fn) { this.device = fn },
    webRequest: { onBeforeRequest(fn) { this.before = fn } },
    clearStorageData: async () => cleared.push('storage'), clearAuthCache: async () => cleared.push('auth'), clearCache: async () => cleared.push('cache'),
    async fetch(url, init) {
      calls.push({ url, init })
      if (options.respond) return options.respond(url, init, calls)
      const data = { [api + 'me']: user, [api + 'adapters/publish-preflight']: ready, [api + 'adapters']: receipt }[url]
      assert.ok(data, `unexpected request ${url}`)
      return asJSON(data)
    },
  })
  class BrowserWindow extends EventEmitter {
    constructor(config) {
      super(); this.config = config; this.dead = false; windows.push(this)
      this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler(fn) { this.open = fn } })
    }
    async loadURL(url) { this.url = url; await options.onLoad?.(this) }
    isDestroyed() { return this.dead }
    destroy() { this.dead = true; this.emit('closed') }
  }
  const publisher = createHubPassport({
    base, loginOrigins: [passport], parent: () => parent, BrowserWindow,
    session: { fromPartition: (...args) => { partitions.push(args); return ses } },
    takePackage: id => { taken.push(id); return pkg },
    confirm: (who, what, signal, uploadId) => { assert.ok(signal instanceof AbortSignal); confirmations.push({ who, what, uploadId }); return true },
    refresh: () => { ++refreshes }, ...options.config,
  })
  return { ...publisher, parent, ses, partitions, windows, confirmations, calls, taken, cleared, get refreshes() { return refreshes } }
}

function prevented(emitter, event, details = {}) {
  let prevented = false
  emitter.emit(event, { ...details, preventDefault: () => { prevented = true } })
  return prevented
}

test('persisted identity: preflight, show publish confirmation, recheck same account, publish exact bytes', async () => {
  const f = fixture()
  assert.deepEqual(await f.run('preview-1'), { ...meta, duplicate: false, userid: user.userid, detailUrl: `${base}/sites/example.adapter` })
  assert.deepEqual(f.confirmations, [{ who: { userid: user.userid }, what: meta, uploadId: 'preview-1' }])
  assert.deepEqual(f.calls.map(x => x.url), ['me', 'adapters/publish-preflight', 'me', 'adapters'].map(path => api + path))
  for (const { init } of f.calls) {
    assert.equal(init.credentials, 'include'); assert.equal(init.redirect, 'error'); assert.equal(init.cache, 'no-store')
    assert.ok(init.signal instanceof AbortSignal); assert.deepEqual([...new Headers(init.headers).keys()].filter(x => x !== 'content-type'), [])
  }
  assert.deepEqual(JSON.parse(f.calls[1].init.body), { items: [{ ...meta, sha256, size: bytes.length }] })
  assert.deepEqual(f.calls[3].init.body, bytes); assert.equal(f.calls[3].init.headers['Content-Type'], 'application/octet-stream')
  assert.equal(f.windows.length, 0); assert.equal(f.refreshes, 1); assert.deepEqual(f.taken, ['preview-1'])
})

test('credential inspection returns only the current session status without prompting for login', async () => {
  const f = fixture()
  assert.deepEqual(await f.status(), { authenticated: true, userid: user.userid })
  const anonymous = fixture({ respond: () => asJSON(guest) })
  assert.deepEqual(await anonymous.status(), { authenticated: false })
  const offline = fixture({ respond: () => { throw new Error('offline') } })
  await assert.rejects(offline.status(), /无法检查/)
  for (const item of [f, anonymous, offline]) {
    assert.equal(item.windows.length, 0)
    assert.deepEqual(item.calls.map(x => x.url), [api + 'me'])
  }
})

test('login uses fixed Hub entry, isolated child, partition polling and origin guards', async () => {
  let queries = 0
  const f = fixture({ respond: (url) => asJSON(url === api + 'me' ? (++queries < 3 ? guest : user) : url.endsWith('preflight') ? ready : receipt) })
  await f.run('id')
  assert.equal(queries, 4)
  assert.deepEqual(f.partitions, [['persist:weworker-adapterhub-passport', { cache: false }]])
  const [win] = f.windows, wc = win.webContents, prefs = win.config.webPreferences
  assert.equal(win.url, api + 'auth/login'); assert.equal(win.config.parent, f.parent); assert.equal(win.config.modal, true)
  assert.equal(prefs.session, f.ses); assert.equal(prefs.sandbox, true); assert.equal(prefs.contextIsolation, true)
  assert.equal(prefs.nodeIntegration, false); assert.equal(prefs.nodeIntegrationInSubFrames, false); assert.equal(prefs.preload, undefined)
  assert.equal(prefs.webviewTag, false); assert.equal(win.dead, true); assert.deepEqual(wc.open(), { action: 'deny' })
  for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect']) {
    assert.equal(prevented(wc, event, { url: base + '/?fake-callback' }), false)
    assert.equal(prevented(wc, event, { url: passport + '/login?x=1' }), false)
    for (const url of ['https://hub.example.com/admin', 'https://other.example.org/', passport + '.example.org/page', 'https://x@login.example.com/', 'file:///foo', 'blob:' + passport + '/foo']) {
      assert.equal(prevented(wc, event, { url }), true)
    }
  }
  assert.equal(prevented(f.ses, 'will-download'), true); assert.equal(prevented(wc, 'will-attach-webview'), true)
  assert.equal(f.ses.check(), false); assert.equal(f.ses.device(), false)
  f.ses.request(null, 'openExternal', value => assert.equal(value, false)); f.ses.display({}, value => assert.deepEqual(value, {}))
  const guarded = (url, resourceType, expected) => f.ses.webRequest.before({ url, resourceType }, decision => assert.deepEqual(decision, { cancel: expected }))
  guarded('https://sibling.example.org/a', 'image', true); guarded(api + 'me', 'xhr', false); guarded('data:image/png;base64,x', 'image', false); guarded('data:text/html,x', 'subFrame', true)
})

test('rejects unsafe discovery without opening any window or reading the prepared bytes', async () => {
  for (const login_url of [null, 'https://user@hub.example.com/adapterhub/api/v1/auth/login', passport + '/login', '/api/v1/auth/login', api + 'auth/login/other', 'javascript:void(0)']) {
    const f = fixture({ respond: () => asJSON({ logged_in: false, login_url }) })
    await assert.rejects(f.run('id'), /未提供受信任/); assert.equal(f.windows.length, 0); assert.equal(f.taken.length, 0)
  }
})

test('HTTP is disabled unless both the exact Hub and login origins are build-designated intranet origins', () => {
  const config = { base: 'http://hub.example.com:8000/adapterhub', loginOrigins: ['http://login.example.org'] }
  assert.throws(() => fixture({ config }), /配置无效/)
  for (const httpIntranetOrigins of [['http://hub.example.com'], ['http://hub.example.com:8000'], ['http://*.example.org']]) {
    assert.throws(() => fixture({ config: { ...config, httpIntranetOrigins } }), /配置无效/)
  }
  assert.ok(fixture({ config: { ...config, httpIntranetOrigins: ['http://hub.example.com:8000', 'http://login.example.org'] } }))
  for (const base of ['http://public.example.org', 'file:///foo', 'https://u:p@hub.example.com']) assert.throws(() => fixture({ config: { base } }), /配置无效/)
})

test('login cannot be inferred from a malformed /me or an account that spoofs dialog text', async () => {
  for (const me of [{ userid: 'guest' }, { logged_in: true, userid: '' }, { logged_in: 'true', userid: 'a' }, { logged_in: true, userid: 'a\u202eb' }]) {
    const f = fixture({ respond: () => asJSON(me) }); await assert.rejects(f.run('id'), /无法确认/); assert.equal(f.taken.length, 0)
  }
})

test('denial, missing callback or non-boolean approval never uploads', async () => {
  for (const confirm of [undefined, () => false, () => 'yes']) {
    const f = fixture({ config: { confirm } }); await assert.rejects(f.run('id'), /确认窗口|已取消发布/)
    assert.equal(f.calls.some(x => x.url === api + 'adapters'), false); assert.equal(f.refreshes, 0)
  }
})

test('cancel during confirmation is immediate and cannot publish on a late approval', async () => {
  const pending = deferred(), prompted = deferred()
  const f = fixture({ config: { confirm: (_who, _what, signal) => { prompted.resolve(signal); return pending.promise } } })
  const run = f.run('one'); const signal = await prompted.promise
  await assert.rejects(f.run('two'), /先完成/); await assert.rejects(f.logout(), /先完成/); assert.equal(f.cancel('two'), false)
  assert.equal(f.cancel('one'), true); await assert.rejects(run, /已取消发布/); assert.equal(signal.aborted, true)
  pending.resolve(true); await Promise.resolve()
  assert.equal(f.calls.some(x => x.url === api + 'adapters'), false); assert.equal(f.refreshes, 0)
})

test('parent reload, navigation, renderer loss, or destruction aborts pending consent and removes listeners', async () => {
  for (const [emitter, event, ...args] of [
    ['contents', 'did-start-navigation', {}, 'file:///app', false, true], // reload, legacy positional API
    ['contents', 'did-start-navigation', { isMainFrame: true, isSameDocument: true }],
    ['contents', 'render-process-gone', {}, { reason: 'crashed' }],
    ['contents', 'destroyed'], ['window', 'closed'],
  ]) {
    const prompted = deferred(), pending = deferred()
    const f = fixture({ config: { confirm: (_who, _what, signal) => { prompted.resolve(signal); return pending.promise } } })
    const run = f.run('id'), signal = await prompted.promise, contents = f.parent.webContents
    contents.emit('did-start-navigation', { isMainFrame: false })
    assert.equal(signal.aborted, false)
    ;(emitter === 'contents' ? contents : f.parent).emit(event, ...args)
    assert.equal(signal.aborted, true)
    pending.resolve(true); await assert.rejects(run, /已取消发布/)
    assert.equal(f.calls.length, 2); assert.deepEqual(contents.eventNames(), []); assert.deepEqual(f.parent.eventNames(), [])
  }
})

test('reloading after approval but before identity recheck finishes still prevents dispatch', async () => {
  const checking = deferred(), recheck = deferred()
  const f = fixture({ respond: (url, _init, calls) => {
    if (url === api + 'me' && calls.length > 1) { checking.resolve(); return recheck.promise }
    return asJSON(url.endsWith('preflight') ? ready : user)
  } })
  const run = f.run('id'); await checking.promise
  f.parent.webContents.emit('did-start-navigation', { isMainFrame: true })
  recheck.resolve(asJSON(user)); await assert.rejects(run, /已取消发布/)
  assert.equal(f.calls.length, 3); assert.equal(f.refreshes, 0)
})

test('closing login window or its parent aborts even while the page is still loading', async () => {
  for (const closeParent of [true, false]) {
    const opened = deferred(), stalled = deferred()
    const f = fixture({ respond: () => asJSON(guest), onLoad: win => { opened.resolve(win); return stalled.promise } })
    const run = f.run('id'); const window = await opened.promise
    if (closeParent) f.parent.emit('closed'); else window.destroy()
    await assert.rejects(run, /已取消发布/); stalled.resolve()
    assert.equal(window.dead, true); assert.equal(f.taken.length, 0); assert.equal(f.parent.listenerCount('closed'), 0)
  }
})

test('identity change between consent and upload aborts; failure does not echo auth material', async () => {
  const f = fixture({ respond: (url, init, calls) => asJSON(url.endsWith('preflight') ? ready : calls.length === 1 ? user : { ...user, userid: 'user-b' }) })
  await assert.rejects(f.run('id'), /账号已变更/); assert.equal(f.calls.length, 3); assert.equal(f.refreshes, 0)
  const redacted = fixture({ respond: () => { throw new Error('unsafe callback URL with ticket FIXTURE_ONLY') } })
  await assert.rejects(redacted.run('id'), err => !/ticket|FIXTURE_ONLY/.test(err.message))
})

test('refused or mismatched preflight, invalid package and wrong digest fail before confirmation', async () => {
  for (const result of [{ authorized: false, items: ready.items }, { authorized: true, items: [{ ...ready.items[0], name: 'other' }] }, { authorized: true, items: [{ ...ready.items[0], status: 'conflict' }] }]) {
    const f = fixture({ respond: url => asJSON(url.endsWith('preflight') ? result : user) }); await assert.rejects(f.run('id'), /预检/)
    assert.equal(f.confirmations.length, 0); assert.equal(f.calls.length, 2)
  }
  for (const changes of [{ sha256: 'invalid' }, { name: '../../abc' }, { bytes: Buffer.alloc(0) }]) {
    const f = fixture({ config: { takePackage: () => ({ ...pkg, ...changes }) } })
    await assert.rejects(f.run('id'), /发布包/); assert.equal(f.calls.length, 1)
  }
})

test('preflight rejection returns only a controlled code without confirming or sending bytes', async () => {
  for (const [status, code] of [['conflict', 'VERSION_CONFLICT'], ['forbidden', 'FORBIDDEN'],
    ['downgrade-blocked', 'DOWNGRADE_BLOCKED'], ['invalid', 'PREFLIGHT_FAILED']]) {
    const item = { ...meta, status, canManage: status !== 'forbidden', reason: 'private diagnostic' }
    const f = fixture({ respond: url => asJSON(url.endsWith('preflight') ? { authorized: false, items: [item] } : user) })
    assert.deepEqual(await publishForRenderer(f, 'id'), { ok: false, code })
    assert.equal(f.confirmations.length, 0)
    assert.equal(f.calls.length, 2)
    assert.equal(f.refreshes, 0)
  }
})

test('Hub package errors use allowlisted codes, never raw server text or retries', async () => {
  for (const [file, code] of [['icon.png', 'UNSUPPORTED_ICON'], ['icon.svg', 'UNSUPPORTED_ICON'],
    ['guidance.md', 'UNSUPPORTED_GUIDANCE'], ['icon.png private diagnostic', 'INVALID_PACKAGE']]) {
    const f = fixture({ respond: url => url === api + 'adapters'
      ? Response.json({ error: { code: 'INVALID_PACKAGE', message: `Unexpected package root entry: ${file}` } }, { status: 400 })
      : asJSON(url.endsWith('preflight') ? ready : user) })
    assert.deepEqual(await publishForRenderer(f, 'id'), { ok: false, code })
    assert.equal(f.calls.length, 4)
    assert.equal(f.refreshes, 0)
  }
})

test('a lost receipt after dispatch remains uncertain and is not retried', async () => {
  const f = fixture({ respond: url => {
    if (url === api + 'adapters') throw new Error('private diagnostic')
    return asJSON(url.endsWith('preflight') ? ready : user)
  } })
  await assert.rejects(publishForRenderer(f, 'id'), /无法确认发布结果/)
  assert.equal(f.calls.length, 4)
})

test('preflight duplicate is confirmed and refreshed without retransmitting the package', async () => {
  const result = { authorized: true, items: [{ ...ready.items[0], status: 'duplicate' }] }
  const f = fixture({ respond: url => asJSON(url.endsWith('preflight') ? result : user) })
  assert.deepEqual(await f.run('id'), { ...meta, duplicate: true, userid: user.userid, detailUrl: `${base}/sites/example.adapter` })
  assert.equal(f.calls.length, 3); assert.equal(f.refreshes, 1); assert.equal(f.confirmations.length, 1)
})

test('receipt is verified; once POST is dispatched cancellation cannot promise rollback', async () => {
  const sent = deferred(), reply = deferred()
  const f = fixture({ respond: url => {
    if (url === api + 'adapters') { sent.resolve(); return reply.promise }
    return asJSON(url.endsWith('preflight') ? ready : user)
  } })
  const run = f.run('id'); await sent.promise
  assert.equal(f.cancel('id'), false); await assert.rejects(f.logout(), /先完成/)
  reply.resolve(asJSON({ ...receipt, owner: 'different' })); await assert.rejects(run, /无法确认发布结果/); assert.equal(f.refreshes, 0)
})

test('logout clears only dedicated storage and never follows a logout redirect or copies cookies', async () => {
  const f = fixture({ respond: () => { throw new Error('redirect') } })
  assert.equal(await f.logout(), true); assert.deepEqual(f.cleared, ['storage', 'auth', 'cache']); assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].url, api + 'auth/logout'); assert.equal(f.calls[0].init.redirect, 'error'); assert.equal(f.calls[0].init.credentials, 'include')
})
