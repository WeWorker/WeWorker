import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { embeddedOnly, sanitizeSiteAuthRequest, siteAuthNotification } from '../site-auth-ipc.js'
import { BrowserControlClient } from '../dedicated-browser.js'

const opaque = '123e4567-e89b-42d3-a456-426614174000'

test('only fixed login actions with a valid site reach the Bridge', () => {
  assert.deepEqual(sanitizeSiteAuthRequest('status', { refresh: true, url: 'https://example.com/' }), { action: 'status', extra: { refresh: true } })
  assert.deepEqual(sanitizeSiteAuthRequest('login', { site: 'fixture.example.com', waitMs: 600000 }), { action: 'login', extra: { site: 'fixture.example.com', waitMs: 0 } })
  assert.deepEqual(sanitizeSiteAuthRequest('set_autologin', { site: 'fixture.example.com', enabled: 'yes', dismissed: true }),
    { action: 'set_autologin', extra: { site: 'fixture.example.com', enabled: false, dismissed: true } })
  assert.deepEqual(sanitizeSiteAuthRequest('save_credential', { site: 'fixture.example.com', username: 'fixture-user', password: 'fixture-password', extra: 'x' }),
    { action: 'save_credential', extra: { site: 'fixture.example.com', username: 'fixture-user', password: 'fixture-password' } })
  assert.throws(() => sanitizeSiteAuthRequest('open_url', { site: 'fixture.example.com' }), /Unsupported/)
  assert.throws(() => sanitizeSiteAuthRequest('check', { site: '../etc/passwd' }), /Invalid site/)
  assert.throws(() => sanitizeSiteAuthRequest('save_credential', { site: 'fixture.example.com', username: 'a', password: '' }), /密码/)
})

test('reconnecting a disconnected website names that website alone: no account, capability, origin or partition travels with it, and the Bridge never receives it', () => {
  assert.deepEqual(sanitizeSiteAuthRequest('reconnect_site', { site: 'fixture.example.com', url: 'https://example.com/', mode: 'system', extra: 'x' }),
    { action: 'reconnect_site', extra: { site: 'fixture.example.com' } })
  assert.throws(() => sanitizeSiteAuthRequest('reconnect_site', { site: 'fixture.example.com', browserProfile: opaque }), /Invalid website account/)
  assert.throws(() => sanitizeSiteAuthRequest('reconnect_site', { site: 'fixture.example.com', contextId: opaque }), /Invalid website account/)
  assert.throws(() => sanitizeSiteAuthRequest('reconnect_site', {}), /Invalid site/)
  assert.throws(() => sanitizeSiteAuthRequest('reconnect_site', { site: '../etc/passwd' }), /Invalid site/)
  // The built-in browser's host alone answers these; another browser mode refuses them before any request is made.
  assert.deepEqual(['reconnect_site', 'add_account', 'select_account', 'disconnect', 'logout_device', 'connect_device', 'cancel_device'].map(embeddedOnly),
    [true, true, true, true, true, true, true])
  assert.deepEqual(['status', 'login', 'check', 'show_login', 'cancel', 'refresh_qr', 'set_autologin', 'save_credential', 'forget_credential'].map(embeddedOnly),
    [false, false, false, false, false, false, false, false, false])
  const main = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  assert.match(main, /if \(embeddedOnly\(action\)\) throw new Error\('仅内置浏览器支持管理网站账号。'\)/)
})

test('system notifications cover the moments the user must act', () => {
  assert.match(siteAuthNotification({ status: 'waiting_user', name: '示例站' }).title, /需要登录 示例站/)
  assert.match(siteAuthNotification({ status: 'autologin_failed', name: '示例站', message: '密码错误' }).body, /密码错误/)
  assert.match(siteAuthNotification({ status: 'waiting_user', name: '动态口令站点', autologinMode: 'off' }).body, /动态密码/)
  assert.equal(siteAuthNotification({ status: 'logged_in', name: '示例站' }), null)
})

test('the desktop client sends auth_control and delivers auth events', async () => {
  const sockets = []
  class FakeWebSocket {
    constructor() { this.readyState = 0; this.sent = []; this.listeners = {}; sockets.push(this) }
    addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener) }
    emit(type, event = {}) { for (const listener of this.listeners[type] ?? []) listener(event) }
    send(data) { this.sent.push(JSON.parse(data)) }
    close() { this.readyState = 3 }
  }
  const client = new BrowserControlClient({ WebSocketImpl: FakeWebSocket, reconnectMs: 5, attachTimeoutMs: 20, requestTimeoutMs: 50 })
  const events = []
  client.onAuthEvent((event) => events.push(event.status))
  client.start()
  const [ws] = sockets
  ws.readyState = 1
  ws.emit('open')
  const pending = client.authRequest('status', { refresh: true })
  const request = ws.sent.at(-1)
  assert.deepEqual({ type: request.type, action: request.action, refresh: request.refresh }, { type: 'auth_control', action: 'status', refresh: true })
  ws.emit('message', { data: JSON.stringify({ type: 'auth_control_result', id: request.id, ok: true, result: { sites: [] } }) })
  assert.deepEqual(await pending, { sites: [] })
  ws.emit('message', { data: JSON.stringify({ type: 'auth_event', site: 'fixture.example.com', status: 'waiting_user' }) })
  assert.deepEqual(events, ['waiting_user'])
  client.stop()
})
