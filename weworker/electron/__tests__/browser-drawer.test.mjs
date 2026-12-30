import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createBrowserDrawer, drawerSites, drawerUrl } from '../browser-drawer.js'
import { bindSession } from '../browser-session.js'

test('a bound drawer intercepts a legacy login GET before sending it and rechecks its HTTPS target', () => {
  const views = [], states = []
  let beforeRequest
  const session = { fromPartition: () => ({
    setPermissionCheckHandler() {}, setPermissionRequestHandler() {}, on() {},
    webRequest: { onBeforeRequest(handler) { beforeRequest = handler } },
  }) }
  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { send: (_, state) => states.push(state) }),
    isDestroyed: () => false, contentView: { addChildView: view => views.push(view), removeChildView() {} },
  })
  const electron = { session, WebContentsView: class {
    webContents = Object.assign(new EventEmitter(), {
      isDestroyed: () => false, close() {}, async loadURL() {}, setWindowOpenHandler() {},
      navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    })
    setVisible() {}
  } }
  const login = 'http://login.example.org/start?q=example#part'
  const secure = login.replace('http:', 'https:')
  let permitted = true
  const drawer = createBrowserDrawer(electron, win, () => new Map(), () => ({
    session: bindSession(session, ['test'], false), close() {},
    secureLogin: url => url.href === login ? secure : undefined,
    allowsNavigation: url => permitted && url.href === secure,
  }))
  const id = randomUUID()
  drawer.command({ id, sessionId: '', action: 'open' })
  drawer.command({ id, sessionId: '', action: 'navigate', value: 'https://example.org/' })
  const page = views.at(-1).webContents
  const request = (url, method = 'GET', resourceType = 'mainFrame') => {
    const answers = []
    beforeRequest({ webContents: page, url, method, resourceType }, answer => answers.push(answer))
    assert.equal(answers.length, 1)
    return answers[0]
  }
  for (const event of ['will-navigate', 'will-redirect']) {
    page.emit(event, { preventDefault: () => assert.fail('upgradeable') }, login, false, true)
  }
  assert.deepEqual(request(login), { redirectURL: secure })
  assert.deepEqual(request(secure), { cancel: false })
  assert.deepEqual(request(login, 'GET', 'subFrame'), { cancel: false })
  assert.equal(states.at(-1).message, '')
  assert.deepEqual(request(login, 'POST'), { cancel: true })
  assert.deepEqual(request('http://other.example/'), { cancel: true })
  assert.deepEqual(request('http://login.example.org:8080/'), { cancel: true })
  permitted = false
  assert.deepEqual(request(login), { cancel: true })
  assert.match(states.at(-1).message, /链接不属于/)
  drawer.close()
})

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

test('a link of a conversation naming a site the application reaches over HTTPS opens that site at its HTTPS address, while a typed address keeps its scheme', () => {
  const { resolve, link } = drawerSites(new Map([
    ['a', { match: ['example.com'], homepage_url: 'https://example.com/start' }],
    ['b', { match: ['intranet.example'], homepage_url: 'http://intranet.example:8000/start' }],
    ['c', { match: ['sso.example'], auth: { login_url: 'https://idp.example.org/login' } }],
  ]))
  assert.equal(link('http://example.com/inbox?page=2#all').href, 'https://example.com/inbox?page=2#all')
  assert.equal(link('HTTP://EXAMPLE.com/inbox').href, 'https://example.com/inbox')
  assert.equal(link('example.com/inbox').href, 'https://example.com/inbox')
  assert.equal(link('http://example.com:8080/x').href, 'http://example.com:8080/x')
  assert.equal(link('http://other.example/x').href, 'http://other.example/x')
  assert.equal(link('https://example.com/x').href, 'https://example.com/x')
  assert.equal(link('https://intranet.example/x').href, 'https://intranet.example/x')
  assert.equal(link('http://sso.example/inbox').href, 'https://sso.example/inbox')
  assert.equal(resolve('http://example.com/inbox').href, 'http://example.com/inbox')
  assert.equal(resolve('http://sso.example/inbox').href, 'http://sso.example/inbox')
})

test('the link of a conversation goes through the same binding as a typed address, at the address of its site', () => {
  const views = []
  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { send() {}, getZoomFactor: () => 1 }),
    isDestroyed: () => false, getContentSize: () => [800, 600],
    contentView: { addChildView: view => views.push(view), removeChildView() {} },
  })
  const electron = {
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {}, on() {},
      webRequest: { onBeforeRequest() {} } }) },
    WebContentsView: class {
      webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, close() {}, setWindowOpenHandler() {},
        navigationHistory: { canGoBack: () => false, canGoForward: () => false }, loadURL(url) { this.loaded = url; return Promise.resolve() } })
      setVisible() {}
    },
  }
  const drawer = createBrowserDrawer(electron, win, () => new Map([['a', { match: ['example.com'], homepage_url: 'https://example.com/start', auth: { login_url: 'https://example.com/login' } }]]))
  drawer.select('one')
  const id = randomUUID()
  drawer.command({ id, sessionId: 'one', action: 'open' })
  assert.equal(drawer.command({ id, sessionId: 'one', action: 'link', value: 'http://example.com/inbox' }), true)
  assert.equal(views[0].webContents.loaded, 'https://example.com/inbox')
  assert.equal(drawer.command({ id, sessionId: 'one', action: 'navigate', value: 'http://example.com/typed' }), true)
  assert.equal(views[0].webContents.loaded, 'http://example.com/typed')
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
    ['g', { match: ['plain.example'], auth: { login_url: 'http://login.example.org/' } }],
    ['h', { match: ['port.example:8000'], auth: { login_url: 'https://auth.example.org/login' } }],
  ]))
  // b signs in on an HTTPS host of its own and declares no homepage, so it is reached over HTTPS; g signs in over HTTP and h names a port, so both keep their first host as written.
  assert.deepEqual(shortcuts, ['http://example.com:8000/start', 'https://example.org/', 'https://example.net/path', 'https://service.example/',
    'http://plain.example/', 'http://port.example:8000/'])
  assert.equal(resolve('example.org:8080/docs').href, 'https://example.org:8080/docs')
  assert.equal(resolve('example.org:443/docs').href, 'https://example.org/docs')
  assert.equal(resolve('example.com/path').href, 'http://example.com/path')
  assert.equal(resolve('plain.example/path').href, 'http://plain.example/path')
  assert.equal(resolve('port.example:8000/path').href, 'http://port.example:8000/path')
  assert.equal(resolve('https://example.org/').protocol, 'https:')
  assert.equal(resolve('http://example.net/').protocol, 'http:')
  assert.equal(resolve('disabled.example.org').protocol, 'https:')
})

test('the sites the application knows are named for a link of a conversation, with no view, session or account involved', () => {
  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { send() {} }),
    isDestroyed: () => false, contentView: { addChildView() {}, removeChildView() {} },
  })
  const electron = {
    session: { fromPartition: () => assert.fail('no page is opened for this question') },
    WebContentsView: class { constructor() { assert.fail('no view is created for this question') } },
  }
  const drawer = createBrowserDrawer(electron, win, () => new Map([
    ['a', { match: ['example.com', '*.example.com'] }],
    ['b', { enabled: false, match: ['disabled.example.org'] }],
  ]))
  assert.deepEqual(drawer.command({ action: 'sites' }), ['example.com'])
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

test('manual navigation reuses the site view, confines redirects and retires stale accounts', () => {
  const states = [], views = [], closed = []
  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { send: (_, state) => states.push(state), getZoomFactor: () => 1 }),
    isDestroyed: () => false, getContentSize: () => [800, 600],
    contentView: { addChildView: view => views.push(view), removeChildView: view => closed.push(view) },
  })
  const electron = {
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {}, on() {},
      webRequest: { onBeforeRequest() {} } }) },
    WebContentsView: class {
      constructor({ webPreferences }) {
        assert.equal(webPreferences.sandbox, true)
        this.session = webPreferences.session
      }
      webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, close() {},
        async loadURL(url) { this.emit('did-navigate', {}, url) },
        setWindowOpenHandler() {}, navigationHistory: { canGoBack: () => false, canGoForward: () => false } })
      setBounds() {}
      setVisible(visible) { this.visible = visible }
    },
  }
  const releases = []
  let change
  const bind = (url, changed) => {
    const { hostname } = url
    if (url.port || !['example.com', 'example.org'].includes(hostname)) return null
    change = changed
    return { session: { hostname }, close: () => releases.push(hostname),
      matches: next => !next.port && next.hostname === hostname,
      allowsNavigation: next => [hostname, 'login.example.org'].includes(next.hostname) }
  }
  const drawer = createBrowserDrawer(electron, win, () => new Map(), bind)
  const id = randomUUID()
  const send = (action, value) => drawer.command({ id, sessionId: '', action, value })
  send('open')
  send('layout', { x: 10, y: 100, width: 400, height: 420 })
  send('navigate', 'example.com')
  const original = views.at(-1)
  assert.equal(original.session.hostname, 'example.com')
  send('navigate', 'example.com/info?q=private')
  assert.equal(views.at(-1), original)
  assert.equal(states.at(-1).address, 'https://example.com/info')
  assert.equal(states.at(-1).shared, true)
  let blocked = 0
  const redirect = (host, top) => original.webContents.emit('will-redirect',
    { preventDefault: () => blocked++ }, 'https://' + host, false, top)
  redirect('login.example.org', true)
  redirect('example.net', false)
  assert.equal(blocked, 0)
  redirect('example.net', true)
  assert.equal(blocked, 1)
  change('busy')
  assert.equal(original.visible, false)
  assert.equal(send('navigate', 'example.org'), false)
  change('ready')
  assert.equal(original.visible, true)
  const stale = change
  send('navigate', 'example.org')
  stale('retired')
  assert.equal(views.at(-1).session.hostname, 'example.org')
  send('navigate', 'example.org:8443')
  assert.equal(states.at(-1).shared, false)
  assert.deepEqual(releases, ['example.com', 'example.org'])
  send('navigate', 'example.com')
  change('retired')
  assert.equal(states.at(-1).address, '')
  assert.match(states.at(-1).message, /账号已更改/)
  drawer.close()
  assert.deepEqual(views, closed)
})

test('the host may prove an account first: nothing loads until it answers, and a late answer binds nothing', async () => {
  const states = [], views = [], closed = [], loaded = [], answers = []
  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { send: (_, state) => states.push(state), getZoomFactor: () => 1 }),
    isDestroyed: () => false, getContentSize: () => [800, 600],
    contentView: { addChildView: view => views.push(view), removeChildView() {} },
  })
  const electron = {
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {}, on() {},
      webRequest: { onBeforeRequest() {} } }) },
    WebContentsView: class {
      constructor({ webPreferences }) { this.session = webPreferences.session }
      webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, close() {},
        async loadURL(url) { loaded.push(url); this.emit('did-navigate', {}, url) },
        setWindowOpenHandler() {}, navigationHistory: { canGoBack: () => false, canGoForward: () => false } })
      setBounds() {}
      setVisible() {}
    },
  }
  const bind = url => new Promise((resolve, reject) => answers.push({ hostname: url.hostname, resolve, reject }))
  const drawer = createBrowserDrawer(electron, win, () => new Map(), bind)
  const id = randomUUID()
  const send = (action, value) => drawer.command({ id, sessionId: '', action, value })
  const settled = () => new Promise(resolve => setImmediate(resolve))
  const binding = hostname => ({ session: { hostname }, close: () => closed.push(hostname),
    matches: next => next.hostname === hostname, allowsNavigation: () => true })
  send('open')
  send('layout', { x: 10, y: 100, width: 400, height: 420 })
  assert.equal(send('navigate', 'example.com'), true)
  // The account is still being proved: no page loads and the page cannot be driven.
  assert.deepEqual(loaded, [])
  assert.equal(states.at(-1).loading, true)
  for (const action of ['navigate', 'reload', 'back', 'stop']) assert.equal(send(action, 'example.org'), false)
  answers[0].resolve(binding('example.com'))
  await settled()
  assert.equal(views.at(-1).session.hostname, 'example.com')
  assert.deepEqual(loaded, ['https://example.com/'])
  assert.equal(states.at(-1).loading, true)
  // The host refuses another site: the address stays and nothing of it loads.
  assert.equal(send('navigate', 'example.org'), true)
  answers[1].reject(Object.assign(Error('refused'), { code: 'HOST_ACCOUNT_UNAVAILABLE' }))
  await settled()
  assert.match(states.at(-1).message, /核实或选择账号/)
  assert.equal(states.at(-1).loading, false)
  assert.deepEqual(loaded, ['https://example.com/'])
  // Closing the drawer while a proof is still running discards the late answer.
  assert.equal(send('navigate', 'example.org'), true)
  assert.equal(send('close'), undefined)
  answers[2].resolve(binding('example.org'))
  await settled()
  assert.ok(closed.includes('example.org'))
  assert.equal(views.some(view => view.session.hostname === 'example.org'), false)
  assert.deepEqual(loaded, ['https://example.com/'])
  // A drawer closed that way stays closed.
  assert.throws(() => send('navigate', 'example.org'))
})

test('a drawer that closes or changes conversation while the host proves an account asks the host to end that proof', async () => {
  const states = [], views = [], cancelled = [], answers = []
  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { send: (_, state) => states.push(state), getZoomFactor: () => 1 }),
    isDestroyed: () => false, getContentSize: () => [800, 600],
    contentView: { addChildView: view => views.push(view), removeChildView() {} },
  })
  const electron = {
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {}, on() {},
      webRequest: { onBeforeRequest() {} } }) },
    WebContentsView: class {
      constructor({ webPreferences }) { this.session = webPreferences.session }
      webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, close() {},
        async loadURL(url) { this.emit('did-navigate', {}, url) }, setWindowOpenHandler() {},
        navigationHistory: { canGoBack: () => false, canGoForward: () => false } })
      setBounds() {}
      setVisible() {}
    },
  }
  const bind = url => {
    const answer = new Promise((resolve, reject) => answers.push({ hostname: url.hostname, resolve, reject }))
    // The host ends a proof nobody waits for any more.
    answer.cancel = () => cancelled.push(url.hostname)
    return answer
  }
  const drawer = createBrowserDrawer(electron, win, () => new Map(), bind)
  const send = (sessionId, id, action, value) => drawer.command({ id, sessionId, action, value })
  const settled = () => new Promise(resolve => setImmediate(resolve))
  const bound = hostname => view => view.session.hostname === hostname
  const first = randomUUID()
  send('', first, 'open')
  assert.equal(send('', first, 'navigate', 'example.com'), true)
  // Closing while the proof runs ends it, and the late answer binds nothing.
  send('', first, 'close')
  assert.deepEqual(cancelled, ['example.com'])
  answers[0].resolve({ close() {}, matches: () => true, allowsNavigation: () => true })
  await settled()
  assert.equal(views.some(bound('example.com')), false)
  // Leaving the conversation does the same to a proof that runs in it.
  const second = randomUUID()
  send('', second, 'open')
  assert.equal(send('', second, 'navigate', 'example.org'), true)
  drawer.select('conversation-2')
  assert.deepEqual(cancelled, ['example.com', 'example.org'])
  answers[1].resolve({ close() {}, matches: () => true, allowsNavigation: () => true })
  await settled()
  assert.equal(views.some(bound('example.org')), false)
  // A proof the host ended because the account was chosen anew says so.
  const third = randomUUID()
  send('conversation-2', third, 'open')
  assert.equal(send('conversation-2', third, 'navigate', 'example.org'), true)
  answers[2].reject(Object.assign(Error('changed'), { code: 'HOST_BINDING_CHANGED' }))
  await settled()
  assert.match(states.at(-1).message, /账号已更改/)
  assert.equal(states.at(-1).loading, false)
  drawer.close()
})

test('an address entered again on a page bound as a temporary browse asks the host first: the account the page has keeps the page, another one opens a new page, and a page that cannot be read says so', async () => {
  const states = [], views = [], closed = [], loaded = [], asked = []
  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { send: (_, state) => states.push(state), getZoomFactor: () => 1 }),
    isDestroyed: () => false, getContentSize: () => [800, 600],
    contentView: { addChildView: view => views.push(view), removeChildView() {} },
  })
  const electron = {
    session: { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {}, on() {},
      webRequest: { onBeforeRequest() {} } }) },
    WebContentsView: class {
      constructor({ webPreferences }) { this.session = webPreferences.session }
      webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, close() {},
        async loadURL(url) { loaded.push(url); this.emit('did-navigate', {}, url) },
        setWindowOpenHandler() {}, navigationHistory: { canGoBack: () => false, canGoForward: () => false } })
      setBounds() {}
      setVisible() {}
    },
  }
  const answers = []
  // A binding names the account its page has. Only one bound as a temporary
  // browse asks to be bound again, and only for an address that is not /plain.
  const binding = (account, notice) => ({ accountId: account, notice, session: { account }, close: () => closed.push(account),
    matches: next => next.hostname === 'example.com', allowsNavigation: () => true,
    renew: next => account === 'temporary' && next.pathname !== '/plain' })
  const bind = (url, _changed, page) => { asked.push([url.pathname, page?.accountId]); return answers.shift() }
  const drawer = createBrowserDrawer(electron, win, () => new Map(), bind)
  const id = randomUUID()
  const send = (action, value) => drawer.command({ id, sessionId: '', action, value })
  const settled = () => new Promise(resolve => setImmediate(resolve))
  send('open')
  send('layout', { x: 10, y: 100, width: 400, height: 420 })
  const page = binding('temporary')
  answers.push(page)
  send('navigate', 'example.com/')
  // The page the drawer opened without an address is replaced by the bound one.
  assert.deepEqual([asked, views.length], [[['/', undefined]], 2])
  // An address the page need not be bound again for loads there, as before.
  loaded.length = 0
  send('navigate', 'example.com/plain')
  assert.deepEqual([asked.length, loaded, views.length], [1, ['https://example.com/plain'], 2])
  // The host keeps the account: the page is not closed and opened again, it only loads the address.
  loaded.length = 0
  answers.push(Promise.resolve(page))
  assert.equal(send('navigate', 'example.com/work'), true)
  assert.equal(states.at(-1).loading, true)
  await settled()
  assert.deepEqual([asked.at(-1), loaded, views.length, closed, states.at(-1).message], [['/work', 'temporary'], ['https://example.com/work'], 2, [], ''])
  // The host could not tell whether somebody signed in to the page: it stays as it was, and says so.
  loaded.length = 0
  page.notice = 'unverified'
  answers.push(Promise.resolve(page))
  send('navigate', 'example.com/other')
  await settled()
  assert.deepEqual([asked.at(-1), loaded, views.length, closed], [['/other', 'temporary'], ['https://example.com/other'], 2, []])
  assert.match(states.at(-1).message, /无法确认此页面的登录状态/)
  // The host proves another account: the page is closed and a page of that account opens and loads the address.
  delete page.notice
  answers.push(Promise.resolve(binding('managed')))
  send('navigate', 'example.com/again')
  await settled()
  await settled()
  assert.deepEqual([asked.at(-1), views.length, closed, views.at(-1).session.account, loaded.at(-1)], [['/again', 'temporary'], 3, ['temporary'], 'managed', 'https://example.com/again'])
  // A page of the account that was proved does not ask again.
  send('navigate', 'example.com/more')
  assert.equal(asked.length, 4)
  assert.equal(loaded.at(-1), 'https://example.com/more')
  drawer.close()
  assert.deepEqual(closed, ['temporary', 'managed'])
})

test('the application hands the host the binding a page already has, which the host may keep or prove again', () => {
  // Only the real Electron fixture would show a binding dropped between the drawer and the host.
  const main = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  assert.match(main, /createBrowserDrawer\(electron, mainWindow, \(\) => desktopBrowser\.drawerSites\(\),\s*\n\s*\(url, changed, current\) => desktopBrowser\.bindDrawer\(url, changed, current\)\)/)
})
