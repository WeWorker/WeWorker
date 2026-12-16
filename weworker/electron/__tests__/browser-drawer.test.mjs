import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { allowDrawerRequest, createBrowserDrawer, drawerPolicy, drawerUrl } from '../browser-drawer.js'

const policy = drawerPolicy(new Map([
  ['a', { match: ['example.com', '*.example.com'], auth: { login_url: 'https://auth.example.com/login?private=fixture' },
    runtime_allowed_hosts: ['assets.example.com', '*.static.example.com'] }],
  ['b', { match: ['example.org'] }],
  ['c', { enabled: false, match: ['disabled.example.org'] }],
]))
const answers = (...ips) => ({ resolveHost: async () => ({ endpoints: ips.map(address => ({ address })) }) })
const navigation = url => ({ url, resourceType: 'mainFrame' })
const url = 'https://example.com/'
const enterprise = answers('fd00::1')
const outside = answers('2600::1')

test('only absolute HTTPS names or typed hostnames, never IP literals, secrets, local names or other protocols', () => {
  assert.equal(drawerUrl('example.com/docs', true).href, url + 'docs')
  for (const value of ['javascript:alert(1)', 'data:,blocked', 'file:///blocked', 'http://example.com',
    'https://localhost', 'https://127.1', 'https://[::1]', 'https://2130706433', 'https://user@example.com',
    'https://example.com:8443', 'weworker-login-image://example.com', 'a.localhost', 'a.local']) {
    assert.throws(() => drawerUrl(value, true), value)
  }
})

test('only exact builtin page and login origins may resolve privately, with neither wildcard expansion nor credentials in shortcuts', async () => {
  assert.deepEqual(policy.shortcuts, ['https://example.com', 'https://example.org'])
  for (const page of [url, 'https://auth.example.com/login']) {
    assert.equal(await allowDrawerRequest(enterprise, navigation(page), policy), true)
  }
  for (const page of ['https://other.example.com', 'https://assets.example.com', 'https://disabled.example.org']) {
    assert.equal(await allowDrawerRequest(enterprise, navigation(page), policy), false)
    assert.equal(await allowDrawerRequest(outside, navigation(page), policy), true)
  }
})

test('even reviewed names cannot use loopback, link-local, mapped addresses or an empty DNS response', async () => {
  for (const reply of [answers(), answers('127.0.0.1'), answers('::1'), answers('fe80::1'),
    answers('::ffff:127.0.0.1'), answers('2600::1', '::1')]) {
    assert.equal(await allowDrawerRequest(reply, navigation(url), policy), false)
  }
})

test('private resource permissions do not carry between sites or into unrelated frames', async () => {
  const image = (owner, frame = owner) => ({ resourceType: 'image', url: 'https://assets.example.com/img',
    webContents: { getURL: () => owner }, frame: { url: frame } })
  assert.equal(await allowDrawerRequest(enterprise, image(url), policy), true)
  assert.equal(await allowDrawerRequest(enterprise, image('https://example.org'), policy), false)
  assert.equal(await allowDrawerRequest(enterprise, image(url, 'https://example.org'), policy), false)
  assert.equal(await allowDrawerRequest(enterprise, { ...image(url), url: 'https://a.static.example.com' }, policy), false)
  await assert.rejects(allowDrawerRequest(outside, { ...image(url), url: 'file:///blocked' }, policy))
})

test('a stale view, non-current conversation or unknown operation cannot access or close the live child', () => {
  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { send() {} }),
    isDestroyed: () => false, contentView: { addChildView() {}, removeChildView() {} },
  })
  let closed = 0
  const electron = {
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {}, on() {},
      webRequest: { onBeforeRequest() {} } }) },
    WebContentsView: class {
      webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, close: () => { closed++ },
        setWindowOpenHandler() {}, navigationHistory: { canGoBack: () => false, canGoForward: () => false } })
      setVisible() {}
    },
  }
  const drawer = createBrowserDrawer(electron, win, () => new Map())
  const id = randomUUID()
  drawer.select('one')
  drawer.command({ id, sessionId: 'one', action: 'open' })
  for (const extra of [{ sessionId: 'two' }, { id: randomUUID() }, { action: 'submitDraft', value: 'two' }, { action: 'eval' }]) {
    assert.throws(() => drawer.command({ id, sessionId: 'one', action: 'close', ...extra }))
  }
  assert.equal(closed, 0)
  drawer.select('two')
  assert.equal(closed, 1)
  win.emit('closed')
  assert.equal(closed, 1)
})
