import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createBrowserDrawer, drawerSites, drawerUrl } from '../browser-drawer.js'

test('manual navigation accepts HTTP, HTTPS, intranet host names, IP literals and non-default ports', () => {
  for (const url of ['http://example.com/', 'https://localhost:8443/', 'http://[::1]:8123/',
    'http://portal/', 'http://127.0.0.1:5001/path?q=test#part', 'https://example.org:4443/']) {
    assert.equal(drawerUrl(url).href, url)
  }
  const { resolve } = drawerSites(new Map())
  assert.equal(resolve('example.com/docs').href, 'https://example.com/docs')
  assert.equal(resolve('example.com:8443/home').href, 'https://example.com:8443/home')
  assert.equal(resolve('portal:8080').href, 'http://portal:8080/')
  assert.equal(resolve('localhost/demo').href, 'http://localhost/demo')
  assert.equal(resolve('127.0.0.1:8080/a').href, 'http://127.0.0.1:8080/a')
  assert.equal(resolve('[::1]:8080').href, 'http://[::1]:8080/')
})

test('non-web protocols, credentials and malformed addresses are still rejected', () => {
  const { resolve } = drawerSites(new Map())
  for (const value of ['javascript:alert(1)', 'javascript:123', 'data:,blocked', 'file:///blocked', 'ftp://example.com',
    'https://user@example.com', 'user:pass@example.org', 'weworker-login-image://example.com',
    'example.org:65536', 'example.org:abc', 'http://', '', '   ', 'http:example.org', 'a\\b', 'a\tb', null]) {
    assert.throws(() => resolve(value), String(value))
  }
  assert.throws(() => drawerUrl('example.org'))
})

test('shortcuts preserve the site home path, scheme and port, omitting secrets and unrelated URLs', () => {
  const { shortcuts, resolve } = drawerSites(new Map([
    ['a', { match: ['*.example.com', 'example.com'], homepage_url: 'http://example.com:8000/start?q=hidden#token' }],
    ['b', { match: ['example.org'], auth: { login_url: 'https://auth.example.org/login' } }],
    ['c', { enabled: false, match: ['disabled.example.org'] }],
    ['d', { match: ['example.net'], homepage_url: 'https://example.net/path' }],
    ['e', { domains: ['service.example'], homepage_url: 'https://docs.example/project',
      auth: { login_url: 'https://service.example/login?hidden' } }],
    ['f', { match: ['*.example.org'], homepage_url: 'file:///blocked' }],
  ]))
  assert.deepEqual(shortcuts, ['http://example.com:8000/start', 'http://example.org/', 'https://example.net/path', 'https://service.example/'])
  assert.equal(resolve('example.org:8080/docs').href, 'http://example.org:8080/docs')
  assert.equal(resolve('example.org:443/docs').href, 'http://example.org:443/docs')
  assert.equal(resolve('example.com/path').href, 'http://example.com/path')
  assert.equal(resolve('https://example.org/').protocol, 'https:')
  assert.equal(resolve('http://example.net/').protocol, 'http:')
  assert.equal(resolve('disabled.example.org').protocol, 'https:')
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
