import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { deviceLogin, showAuthorization } from '../device-login.js'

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
  assert.deepEqual(calls, ['fingerprint', 'prompt', 'consent', 'ticket', 'ticket', 'ticket'])
})
test('writes, providers and pages do not enter the device flow', async () => {
  const { calls, bind } = fixture()
  for (const input of [{ write: true }, { runner: 'provider' }, { runner: 'page' }]) assert.equal(await bind(input), undefined)
  assert.deepEqual(calls, [])
})
test('refusal and account changes cannot resume a read', async () => {
  const denied = fixture('expired', 0)
  await assert.rejects(denied.bind(), { code: 'HOST_DEVICE_CANCELLED' })
  assert.deepEqual(denied.calls, ['fingerprint', 'prompt'])
  const { bind, device } = fixture('active')
  let current = true
  const read = await bind({}, () => current)
  current = false
  await assert.rejects(read(), { code: 'HOST_BINDING_CHANGED' })
  const second = await bind()
  device.cancel()
  await assert.rejects(second(), { code: 'HOST_BINDING_CHANGED' })
})
test('revoked or disabled devices, unavailable network and missing tools never prompt', async () => {
  for (const state of ['revoked', 'disabled', 'missing', 'update', 'unavailable']) {
    const { calls, bind } = fixture(state)
    await assert.rejects(bind(), { code: ['revoked', 'disabled'].includes(state) ? 'HOST_DEVICE_REVOKED' : 'HOST_DEVICE_UNAVAILABLE' })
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
  await assert.rejects(read(), { code: 'HOST_DEVICE_REVOKED' })
  await device.connect()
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

test('consent stays in a sandboxed temporary window, forbids popups and cancels on escape or close', () => {
  let win
  const origin = 'https://example.com'
  const electron = {
    session: { fromPartition: name => {
      assert.match(name, /^website-/)
      return { setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, on() {},
        webRequest: { onBeforeRequest() {} } }
    } },
    BrowserWindow: class extends EventEmitter {
      constructor({ webPreferences, title }) {
        super()
        assert.equal(webPreferences.sandbox, true)
        assert.equal(webPreferences.nodeIntegration, false)
        assert.equal(webPreferences.devTools, false)
        assert.ok(!title.includes('fixture-link'))
        this.webContents = Object.assign(new EventEmitter(), {
          loadURL: async () => {}, setWindowOpenHandler(handler) { assert.equal(handler().action, 'deny') },
        })
        win = this
      }
      show() {}
      isDestroyed() { return !!this.destroyed }
      destroy() { this.destroyed = true; this.emit('closed') }
    },
  }
  const open = (controller, url = origin + '/consent?code=fixture-link') =>
    showAuthorization(electron, url, [origin], '0123456789abcdef', controller)
  for (const url of ['http://example.com', 'https://example.org', 'https://fixture@example.com']) {
    assert.throws(() => open(new AbortController(), url), { code: 'HOST_SCOPE_DENIED' })
  }
  const done = new AbortController()
  open(done)()
  assert.equal(done.signal.aborted, false)
  const closed = new AbortController()
  open(closed)
  win.destroy()
  assert.equal(closed.signal.aborted, true)
  const redirected = new AbortController()
  open(redirected)
  let blocked = false
  win.webContents.emit('will-redirect', { preventDefault() { blocked = true } }, 'https://example.org/')
  assert.ok(blocked && redirected.signal.aborted && win.isDestroyed())
})
