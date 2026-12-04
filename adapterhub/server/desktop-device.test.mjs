import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createAdapt } from '../lib/adapt-package.js'
import { createHandler } from './app.js'
import { createAccessToken, openCatalog } from './db.js'

const ROOT = 'api/v1/desktop'
const USER = 'example-user'
const COOKIE = 'test_session=example-user'
const auth = {
  configured: true,
  async handleRoute() { return false },
  attachUser(req) {
    if (req.headers.cookie === COOKIE) req.oaUser = { userid: USER }
    if (req.headers.cookie === 'test_session=other') req.oaUser = { userid: 'example-other' }
  },
}

async function fixture(t, { configured = true } = {}) {
  const db = openCatalog(':memory:')
  const dataDir = await mkdtemp(path.join(tmpdir(), 'adapterhub-desktop-'))
  const handler = createHandler({ db, dataDir, auth: configured ? auth : undefined })
  const server = createServer((req, res) => {
    // Exercise a Hub mounted under a public prefix, stripped by the proxy.
    req.url = req.url.replace(/^\/hub\//, '/')
    void handler(req, res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve))
    db.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  const base = `http://127.0.0.1:${server.address().port}/hub/`
  const send = (route, init) => fetch(new URL(route, base), init)
  const start = () => send(`${ROOT}/device/start`, { method: 'POST' })
  const poll = async (device_code) => {
    const response = await send(`${ROOT}/device/poll`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device_code }),
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return response.json()
  }
  const verify = (device, headers = { cookie: COOKIE }) => send(device.verification_uri_complete, { headers })
  const approve = (device, csrf, options = {}) => send(device.verification_uri_complete, {
    method: 'POST',
    headers: { cookie: COOKIE, origin: new URL(base).origin, 'sec-fetch-site': 'same-origin', ...options.headers },
    body: new URLSearchParams({ csrf, user_code: options.code ?? device.user_code }),
  })
  const session = (token, method = 'GET') => send(`${ROOT}/session`, { method, headers: token ? { authorization: `Bearer ${token}` } : {} })
  return { db, base, send, start, poll, verify, approve, session }
}

async function begin(hub) {
  const response = await hub.start()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  return response.json()
}

async function getCsrf(hub, device) {
  const response = await hub.verify(device)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/)
  const page = await response.text()
  assert.ok(!page.includes(device.user_code))
  assert.ok(!page.includes(device.device_code))
  return page.match(/name="csrf" value="([\w-]+)"/)[1]
}

test('disabled Hub is read-only and enabled Hub advertises capability without identifying a user', async (t) => {
  const disabled = await fixture(t, { configured: false })
  assert.equal((await disabled.start()).status, 404)
  assert.equal((await disabled.session()).status, 404)
  assert.equal((await disabled.send('api/v1/adapters')).status, 200)
  const hub = await fixture(t)
  assert.deepEqual(await (await hub.session()).json(), { available: true })
  assert.equal((await hub.session('placeholder-invalid')).status, 401)
  assert.equal((await hub.session(undefined, 'DELETE')).status, 401)
})

test('approval requires browser identity, same origin, valid CSRF and the separate desktop code', async (t) => {
  const hub = await fixture(t)
  const device = await begin(hub)
  assert.equal(device.interval, 5)
  assert.equal(device.expires_in, 300)
  assert.match(device.user_code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  const url = new URL(device.verification_uri_complete, hub.base)
  assert.equal(url.pathname, '/hub/api/v1/desktop/device/verify')
  assert.ok(!url.href.includes(device.device_code) && !url.href.includes(device.user_code))
  const anonymous = await hub.verify(device, {})
  assert.equal(anonymous.status, 401)
  const loginLink = (await anonymous.text()).match(/href="([^"]+)"/)[1]
  assert.equal(new URL(loginLink, url).href, hub.base)
  assert.deepEqual(await hub.poll(device.device_code), { status: 'pending' })
  assert.deepEqual(await hub.poll(device.device_code), { status: 'slow_down' })
  const csrf = await getCsrf(hub, device)
  assert.equal((await hub.approve(device, csrf, { headers: { authorization: 'Bearer placeholder-invalid' } })).status, 401)
  assert.equal((await hub.approve(device, csrf, { headers: { 'sec-fetch-site': 'same-site', origin: 'https://example.org' } })).status, 403)
  assert.equal((await hub.approve(device, csrf, { headers: { cookie: 'test_session=other' } })).status, 403)
  assert.equal((await hub.approve(device, 'placeholder-invalid')).status, 403)
  assert.equal((await hub.approve(device, csrf, { code: '0000-0000' })).status, 400)
  assert.equal(hub.db.prepare('SELECT COUNT(*) AS count FROM access_tokens').get().count, 0)
  assert.equal((await hub.approve(device, csrf)).status, 200)
  assert.equal((await hub.approve(device, csrf)).status, 410)
  assert.equal(hub.db.prepare('SELECT COUNT(*) AS count FROM access_tokens').get().count, 0)
})

test('approved request redeems exactly once; PAT is hashed, expires and is limited to publishing and its own session', async (t) => {
  const hub = await fixture(t)
  const device = await begin(hub)
  const csrf = await getCsrf(hub, device)
  assert.equal((await hub.approve(device, csrf)).status, 200)
  const results = await Promise.all([hub.poll(device.device_code), hub.poll(device.device_code)])
  const confirmed = results.find((entry) => entry.status === 'confirmed')
  assert.deepEqual(results.map((entry) => entry.status).sort(), ['confirmed', 'expired'])
  assert.equal(confirmed.userid, USER)
  assert.match(confirmed.token, /^ahd_[A-Za-z0-9_-]{32}$/)
  const row = hub.db.prepare('SELECT * FROM access_tokens').get()
  assert.equal(row.token_hash, createHash('sha256').update(confirmed.token).digest('hex'))
  assert.equal(row.expires_at - row.created_at, 30 * 24 * 60 * 60_000)
  assert.deepEqual(await (await hub.session(confirmed.token)).json(), { userid: USER, expires_at: confirmed.expires_at })
  const authorization = `Bearer ${confirmed.token}`
  const publish = (token) => hub.send('api/v1/adapters/publish-preflight', {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ items: [{ name: 'example.com', version: '1.0.0', sha256: `sha256:${'a'.repeat(64)}`, size: 100 }] }),
  })
  assert.equal((await publish(confirmed.token)).status, 200)
  const module = 'extension/commands/demo.js'
  const archive = createAdapt({
    'manifest.json': JSON.stringify({
      schema_version: 2, name: 'example.com', version: '1.0.0', description: 'Example adapter',
      match: ['https://example.com/*'],
      commands: [{ id: 'demo', runtime: 'extension', module, description: 'Example command', schema: {} }],
    }),
    [module]: 'export default () => ({ ok: true })',
  })
  const upload = await hub.send('api/v1/adapters', {
    method: 'POST', headers: { authorization, 'content-type': 'application/octet-stream' }, body: archive,
  })
  assert.equal(upload.status, 201)
  assert.equal((await upload.json()).owner, USER)
  assert.equal((await hub.send('api/v1/experiences', { method: 'POST', headers: { authorization } })).status, 401)
  assert.equal((await hub.send('api/v1/me/tokens', { headers: { authorization } })).status, 401)
  const regular = createAccessToken(hub.db, USER, 'example PAT', 60_000)
  assert.equal((await publish(regular.token)).status, 200)
  assert.equal((await hub.session(regular.token, 'DELETE')).status, 401)
  assert.deepEqual(await (await hub.session(confirmed.token, 'DELETE')).json(), { ok: true })
  assert.equal((await hub.session(confirmed.token)).status, 401)
  assert.equal((await publish(confirmed.token)).status, 401)
  assert.equal((await publish(regular.token)).status, 200)
  const expired = createAccessToken(hub.db, USER, 'expired desktop PAT', -1, { desktop: true })
  assert.equal((await hub.session(expired.token)).status, 401)
  assert.equal((await publish(expired.token)).status, 401)
})

test('device request storage caps concurrent requests and recovers capacity after expiry', async (t) => {
  let now = 10_000
  t.mock.method(Date, 'now', () => now)
  const hub = await fixture(t)
  const first = await begin(hub)
  for (let i = 1; i < 512; i++) await begin(hub)
  const full = await hub.start()
  assert.equal(full.status, 429)
  assert.equal((await full.json()).error.code, 'DEVICE_REQUEST_LIMIT')
  assert.deepEqual(await hub.poll(first.device_code), { status: 'pending' })
  now += 300_000
  await begin(hub)
  assert.deepEqual(await hub.poll(first.device_code), { status: 'expired' })
})

test('attempt limits and request expiry invalidate both approval and redemption', async (t) => {
  let now = 10_000
  t.mock.method(Date, 'now', () => now)
  const hub = await fixture(t)
  const device = await begin(hub)
  const csrf = await getCsrf(hub, device)
  for (let i = 1; i <= 5; i++) {
    assert.equal((await hub.approve(device, csrf, { code: '0000-0000' })).status, i === 5 ? 410 : 400)
  }
  assert.deepEqual(await hub.poll(device.device_code), { status: 'expired' })
  const approved = await begin(hub)
  assert.equal((await hub.approve(approved, await getCsrf(hub, approved))).status, 200)
  const pending = await begin(hub)
  now = 310_000
  assert.equal((await hub.verify(pending)).status, 410)
  assert.deepEqual(await hub.poll(pending.device_code), { status: 'expired' })
  assert.deepEqual(await hub.poll(approved.device_code), { status: 'expired' })
  assert.equal(hub.db.prepare('SELECT COUNT(*) AS count FROM access_tokens').get().count, 0)
})
