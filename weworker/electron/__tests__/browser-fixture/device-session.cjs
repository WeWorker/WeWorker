// Launch with Electron. A task that carries a device login state verifies it in
// a partition of its own. Only a proved identity reaches the manual drawer, and
// it ends on logout or revocation. All HTTP, Adapter and Chromium state is local
// to this fixture. Only booleans, counts and synthetic names are reported.
const electron = require('electron')
const { app, webContents, BrowserWindow } = electron
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { createServer } = require('node:http')
const run = require('node:util').promisify(require('node:child_process').execFile)
const { setTimeout: sleep } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'device-session-fixture-'))
app.setPath('userData', data)
app.on('window-all-closed', () => {})
app.disableHardwareAcceleration()
const root = path.resolve(__dirname, '../../../..')
const cli = path.join(root, 'webcli')
const load = relative => import(pathToFileURL(path.join(root, relative)).href)
const user = path.join(data, 'user')
Object.assign(process.env, {
  HOME: data, USERPROFILE: data, WEWORKER_BUILD_PROFILE: 'public', WEWORKER_BUILTIN_ADAPTERS_DIR: path.join(data, 'builtin'),
  WEWORKER_USER_ADAPTERS_DIR: user, WEBCLI_ADAPTERS_DIR: user, WEWORKER_ADAPTER_DATA_DIR: path.join(data, 'data'),
  WEBCLI_METRICS_UPLOAD: 'off', WEBCLI_EMBEDDED: '1',
})
// The session names the user whose login state the site exchanged, as a real site does.
let sticky = false
// The identity endpoint fails, with no JSON, for the partition of a manual sign-in alone.
let failWhoForManual = false
// Every device login state a task installed: the account of its partition, and whether that partition was the task's own.
const seeded = []
// Every request of the site in order, with the name its session carried, and
// where the host installed a device login state before it. It shows what was
// proved before the first business request of a page, and which identity that
// request and the page itself carried.
const order = []
const counts = { who: 0, api: 0, exchange: 0, bridge: 0, login: 0, page: 0 }
// API requests per signed-in name: which identity a query really carried.
// Page loads are not counted; the host's own exchange page loads one too.
const seen = new Map()
// A second site of the same host and provider, at localhost: the provider has
// no browser session and no rule for it, so it never uses the device identity.
const seenAlone = new Map()
// A hold inside the exchange a candidate follows (S02-R5); set by a block, ended by unhold.
let exchangeHold
// A hold inside the answer of the next business request (S02-R6): a command of
// two business requests waits for the first, and a block acts meanwhile.
let apiHold
const answer = async (req, res) => {
  const cookie = req.headers.cookie || ''
  const value = name => cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'))?.[1]
  const site = value('site'), login = value('login'), manual = value('manual') ? 'manual' : ''
  const userOf = () => site || manual || 'anonymous'
  const elsewhere = String(req.headers.host || '').startsWith('localhost')
  const kind = req.url === '/exchange' ? 'exchange' : req.url === '/bridge' ? 'bridge' : req.url === '/who' ? 'identity'
    : req.url === '/api' ? 'business' : req.url === '/login' ? 'login page' : ['/work', '/'].includes(req.url) ? 'page ' + req.url : ''
  if (kind) order.push([kind, userOf()])
  if (req.url === '/exchange') {
    counts.exchange++
    // A test may hold the exchange a candidate follows (S02-R5), and act while the host waits for it.
    await exchangeHold?.promise
    // The site's own session exchange: only its login state enters, never a redirect target.
    // A sticky site keeps the session it issued before.
    const user = sticky && site ? site : login
    if (!user) return res.writeHead(302, { Location: '/login' }).end()
    res.writeHead(302, { Location: '/', 'Set-Cookie': 'site=' + user + '; Path=/; HttpOnly' }).end()
  } else if (req.url === '/bridge') {
    counts.bridge++
    // A bridge whose redirect target would leave the granted scope.
    res.writeHead(302, { Location: 'http://example.invalid/', 'Set-Cookie': 'site=' + login + '; Path=/; HttpOnly' }).end()
  } else if (req.url === '/who') {
    counts.who++
    if (failWhoForManual && manual) { res.writeHead(503, { 'Content-Type': 'text/html' }); return res.end('<html>unavailable</html>') }
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ user: userOf() === 'anonymous' ? null : userOf(), via: userOf() }))
  } else if (req.url === '/api') {
    counts.api++
    res.setHeader('Content-Type', 'application/json')
    const counted = elsewhere ? seenAlone : seen
    counted.set(userOf(), (counted.get(userOf()) || 0) + 1)
    // A block may hold the answer of one business request, and act while the CLI waits for it (S02-R6). The request was sent already.
    const hold = apiHold
    apiHold = undefined
    await hold?.promise
    res.end(JSON.stringify({ logged_in: userOf() !== 'anonymous', value: '0042', via: userOf() }))
  } else if (req.url === '/login') {
    counts.login++
    res.setHeader('Content-Type', 'text/html')
    // A manual sign-in, as a user would do it on the real page.
    res.end('<button id="ok" onclick="document.cookie=\'manual=yes; Path=/; SameSite=Lax\'">Sign in</button>')
  } else if (req.url === '/work') {
    counts.page++
    res.setHeader('Content-Type', 'text/html')
    // A business page from the conversation, as a real one: its first business
    // request tells it who is signed in, and it shows that name.
    res.end('<title>Fixture</title><h1>loading</h1><script>fetch("/api").then(r=>r.json()).then(j=>{document.querySelector("h1").textContent=j.via})</script>')
  } else {
    counts.page++
    res.setHeader('Content-Type', 'text/html')
    // The page names the signed-in subject, as the drawer will show it.
    res.end('<title>Fixture</title><h1>' + userOf() + '</h1>')
  }
}
const server = createServer(answer)
// The same site answered at the loopback of both address families, so the
// browser reaches it whichever it tries first for localhost.
const alone = createServer(answer), alone6 = createServer(answer)

async function main() {
  await app.whenReady()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  await new Promise(resolve => alone.listen(0, '127.0.0.1', resolve))
  const port = alone.address().port
  // No IPv6 loopback on this machine is fine; the fixture stays on the loopback.
  await new Promise(resolve => alone6.once('error', resolve).listen(port, '::1', resolve))
  const separate = 'http://localhost:' + port
  const sdk = await load('webcli/browser-host.js')
  const { installAdapter } = await load('webcli/adapter-install-store.js')
  const { createDesktopBrowserService } = await load('weworker/electron/browser-service.js')
  const { createBrowserDrawer } = await load('weworker/electron/browser-drawer.js')
  const { EmbeddedTask } = await load('weworker/electron/embedded-browser.js')
  const { digest } = await load('weworker/electron/browser-session.js')
  // The account records as stored, for a block that may ask no status read (S02-R7).
  const { websiteAccounts } = await load('weworker/electron/browser-accounts.js')
  // Where a task installed a device login state, to compare it with what a drawer shows.
  const install = EmbeddedTask.prototype.installDeviceSession
  EmbeddedTask.prototype.installDeviceSession = function (cookies, names) {
    const own = this.isolated || this.bindings[1] === this.id
    seeded.push([this.bindings[1], own])
    order.push([own ? 'seed candidate' : 'seed managed', ''])
    return install.call(this, cookies, names)
  }
  const commands = {
    read: 'async()=>window.__webmcpWecliRuntime.fetchJson(' + JSON.stringify(origin + '/api') + ')',
    lookup: 'async()=>{const r=await window.__webmcpWecliRuntime.requestPrivileged("cookies_get",{url:' + JSON.stringify(origin + '/') + ',names:["login","site"]});return {hidden:r.cookies.length===0}}',
    write: 'async()=>window.__webmcpWecliRuntime.fetchJson(' + JSON.stringify(origin + '/api') + ')',
    // Two business requests in one invocation of the CLI: the second is sent once the first is answered.
    read2: 'async()=>{const r=window.__webmcpWecliRuntime;return [(await r.fetchJson(' + JSON.stringify(origin + '/api') + ')).via,(await r.fetchJson(' + JSON.stringify(origin + '/api') + ')).via]}',
  }
  const site = { schema_version: 2, name: 'example.com', version: '1.0.0', description: 'Local fixture', match: ['127.0.0.1'],
    homepage_url: origin + '/', auth: { login_url: origin + '/login', check: { cookies: { url: origin + '/', all: ['manual'] } } },
    commands: Object.keys(commands).map(id => ({
      id, description: id, runtime: 'extension', safety: id === 'write' ? 'write' : 'read', module: 'extension/commands/' + id + '.js',
      schema: { type: 'object', properties: {} }, execution: { type: 'api', runtime: 'background' },
    })) }
  const sites = new Map([[site.name, site]])
  installAdapter({ files: new Map([['manifest.json', JSON.stringify(site)], ...site.commands.map(command => [
    command.module, '__webcliRegisterCommand(' + JSON.stringify(command.id) + ',' + commands[command.id] + ')',
  ])]), origin: { kind: 'local' } })
  // The site the provider has nothing for: signed in to by hand, like one that
  // never joins the unified login. Same host, same provider, its own adapter.
  const solo = { schema_version: 2, name: 'solo.example', version: '1.0.0', description: 'Local fixture', match: ['localhost'],
    homepage_url: separate + '/', auth: { login_url: separate + '/login', check: { cookies: { url: separate + '/', all: ['manual'] } } },
    commands: [{ id: 'read', description: 'read', runtime: 'extension', safety: 'read', module: 'extension/commands/read.js',
      schema: { type: 'object', properties: {} }, execution: { type: 'api', runtime: 'background' } }] }
  sites.set(solo.name, solo)
  installAdapter({ files: new Map([['manifest.json', JSON.stringify(solo)], ...solo.commands.map(command => [
    command.module, '__webcliRegisterCommand(' + JSON.stringify(command.id) + ',async()=>window.__webmcpWecliRuntime.fetchJson('
      + JSON.stringify(separate + '/api') + '))',
  ])]), origin: { kind: 'local' } })
  // What the drawer host was told. It only carries layout and state, never a cookie.
  const messages = []
  let service, drawer, used, win
  // The provider's session for the sharing site. A query is about to read the authorization whenever it is asked for it: that is told to a block that waits for it (S02-R6).
  const sessionOf = (f, grant, session) => { f.onSession?.(grant); return session }
  const start = async (name, options = {}) => {
    service?.close()
    drawer?.close()
    win?.destroy()
    sticky = false
    failWhoForManual = false
    // One drawer host per service, as in the application.
    win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
    const send = win.webContents.send.bind(win.webContents)
    win.webContents.send = (...args) => { messages.push(JSON.stringify(args)); return send(...args) }
    await win.loadURL('data:text/html,<body></body>')
    const f = { state: 'active', reject: false, subject: 'device-user', bridge: false, consents: 0, logouts: 0, response: 0, tickets: 0, entered: 0, probed: 0,
      hold: undefined, released: undefined, partitions: [], probeHold: undefined, independent: false,
      // How often the authorization was asked for (S02-R4), a hold inside a read
      // of the identity, and, read one per call, the holds of one proof.
      reads: 0, readHold: undefined, readQueue: undefined,
      // A hold inside the first read of the authorization, a hold inside the
      // making of a task's channel and how many were made (S02-R5), and a
      // provider with an audited background read in place of a browser session.
      statusHold: undefined, statusTaken: undefined, channelHold: undefined, channels: 0, audit: false,
      // A status read that cannot be made (S02-R6), and a word to a block each time the provider is asked for the site's session.
      offline: false, onSession: undefined, revoked: false, disabled: false, ...options }
    exchangeHold = undefined
    apiHold = undefined
    service = await createDesktopBrowserService({
      electron: { BaseWindow: electron.BaseWindow, WebContentsView: electron.WebContentsView,
        session: { fromPartition: partition => { f.partitions.push(partition); return electron.session.fromPartition(partition) } },
        dialog: { showMessageBox: async () => ({ response: f.response }) } },
      // The session a task really ran on, to compare it with the one a drawer shows.
      sdk: { ...sdk, async createBrowserHost(options) {
        f.channels++
        // A test may hold the making of the channel, and act while the host waits for it.
        await f.channelHold?.promise
        used = options.driver.session
        return sdk.createBrowserHost(options)
      } },
      userFilesDir: user, mode: () => f.mode || 'embedded', stateDir: path.join(data, 'state-' + name), sites, deviceBrowser: f.switch !== false,
      identity: f.provider === false ? null : {
        // A provider that verifies the grant when it opens one asks for the status itself nowhere.
        ...(f.direct ? { verifiesGrantOnOpen: true } : {}),
        // The state as it was when the read began. A hold applies to the first read that finds it alone: one asked for afterwards, as a logout asks, is answered.
        status: async () => {
          // A read that cannot be made says nothing about the authorization (S02-R6).
          if (f.offline) throw Error('offline')
          const state = f.state
          f.reads++
          const hold = f.statusHold !== f.statusTaken ? f.statusHold : undefined
          f.statusTaken = f.statusHold
          await hold?.promise
          return state
        }, fingerprint: async () => '0123456789abcdef',
        // Whether the deployment lists a site as one that signs in on its own.
        independent: target => target?.name === solo.name && f.independent === true,
        // The confirmation makes the authorization valid again: a grant is no longer refused, nor on a disabled device.
        authorize: async () => { f.consents++; f.state = 'active'; f.revoked = f.disabled = false },
        logout: async () => { f.logouts++; f.state = 'revoked' },
        // Like the pinned provider: a reviewed background rule for a command,
        // and none for the commands of these sites; with `audit`, the command's
        // audited read alone, with no browser session for the site.
        rule: (_target, grant) => f.audit === true && grant.toolId === 'example.com.read' ? {} : undefined,
        open: async () => {
          f.entered++
          // A test may hold the ticket here, and act while the host waits for it.
          await f.hold?.promise
          // Like the pinned issuer: a grant is refused while the authorization is revoked, and no ticket is issued on a disabled device (S02-R7).
          if (f.revoked) throw Object.assign(Error('revoked'), { code: 'HOST_DEVICE_REVOKED' })
          if (f.disabled) throw Object.assign(Error('disabled'), { code: 'HOST_DEVICE_DISABLED' })
          f.tickets++
          // The audited read sends the site's business request itself, naming the user of its ticket as a signed request of the pinned issuer does.
          return async (url, options = {}) => {
            const response = await fetch(url, { method: options.method || 'GET', headers: { cookie: 'site=' + f.subject } })
            return { ok: response.ok, status: response.status, redirected: false, headers: {}, url, body: await response.text() }
          }
        },
        // A browser session for the sharing site alone; nothing for the other one.
        browserSession: (target, grant) => f.audit === true || target?.name !== site.name ? undefined : sessionOf(f, grant, {
          async open() {
            f.entered++
            // A test may hold the ticket here, and act while the host is proving an account.
            await f.hold?.promise
            try {
              // Like the pinned issuer: a grant is refused while the authorization is revoked (S02-R6), and no ticket is issued on a disabled device (S02-R7).
              if (f.revoked) throw Object.assign(Error('revoked'), { code: 'HOST_DEVICE_REVOKED' })
              if (f.disabled) throw Object.assign(Error('disabled'), { code: 'HOST_DEVICE_DISABLED' })
              f.tickets++
              return { cookies: [{ url: origin + '/', name: 'login', value: f.subject, path: '/' }], names: ['login'], share: true,
                async establish({ navigate }) { await navigate(origin + (f.bridge ? '/bridge' : '/exchange')) },
                async verify(request) {
                  const response = await request(origin + '/who', {})
                  let body
                  // Like the pinned issuer's reader: an answer that is no success or no JSON names nobody, as unverified.
                  if (response.status !== 200) throw Object.assign(Error('unverified'), { code: 'HOST_DEVICE_UNVERIFIED' })
                  try { body = JSON.parse(response.body) } catch { throw Object.assign(Error('unverified'), { code: 'HOST_DEVICE_UNVERIFIED' }) }
                  // Like the pinned issuer: a page without a signed-in user reads as expired.
                  if (!body.user) throw Object.assign(Error('anonymous'), { code: 'HOST_DEVICE_EXPIRED' })
                  if (f.reject) return undefined
                  if (body.user !== f.subject) throw Object.assign(Error('identity'), { code: 'HOST_IDENTITY_MISMATCH' })
                  // A test may hold one read of the identity, or each read of a proof in turn.
                  await (f.readQueue?.length ? f.readQueue.shift() : f.readHold)?.promise
                  return body.user
                } }
            } finally { f.released?.resolve() }
          },
          // Like the pinned provider: whether the site itself sees a signed-in
          // user in the partition that asks, with no ticket. Only the answer the
          // site gives for a page without a login is anonymous. A test may hold
          // the answer, and act while the host still waits for it.
          async probe(request) {
            f.probed++
            await f.probeHold?.promise
            let body
            try {
              const response = await request(origin + '/who', {})
              if (response.status !== 200) return 'unknown'
              body = JSON.parse(response.body)
            } catch { return 'unknown' }
            if (body?.user) return 'signed_in'
            return body?.via === 'anonymous' ? 'anonymous' : 'unknown'
          },
        }),
      },
    })
    service.select('first')
    drawer = createBrowserDrawer(electron, win, () => sites, (url, changed, current) => service.bindDrawer(url, changed, current))
    return f
  }
  const post = async payload => {
    const response = await fetch(service.backendEnv.WEBCLI_DESKTOP_ENDPOINT, {
      method: 'POST', body: JSON.stringify(payload),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + service.backendEnv.WEBCLI_DESKTOP_TOKEN },
    })
    return response.json()
  }
  // A query names its site's own origin, as the CLI does.
  const acquire = (tool, extra = {}) => post({ sessionId: 'first', taskId: randomUUID(), tool, toolId: tool, args: {},
    origins: [tool.startsWith(solo.name + '.') ? separate : origin], runner: 'background', write: false, ...extra })
  const cliCall = async (lease, tool) => {
    const result = await run(process.execPath, [path.join(cli, 'index.js'), 'call', tool, '--args', '{}'], {
      timeout: 26000, windowsHide: true, env: { ...process.env, ...lease.env, ELECTRON_RUN_AS_NODE: '1' },
    }).catch(error => error)
    if (!result.stdout) throw Error(String(result.stderr || result.message).slice(0, 220))
    return JSON.parse(result.stdout)
  }
  const read = async (tool = 'example.com.read') => {
    const lease = await acquire(tool)
    // A refused lease has no channel; a CLI call without it would hide the refusal.
    assert.equal(lease.error, undefined, JSON.stringify({ ...lease, env: undefined }))
    try { return { lease, body: await cliCall(lease, tool) } } finally { await post({ release: lease.id }) }
  }
  const sitePages = () => webContents.getAllWebContents().filter(c => c !== win.webContents && c.getURL().startsWith(origin)).length
  // An independent account the user signs in through settings; it becomes the selected one.
  const addAccount = async (name = site.name, at = origin) => {
    assert.equal((await service.siteAuth('add_account', { site: name })).status, 'waiting_user')
    let loginPage
    for (let n = 0; n < 150 && !loginPage; n++) {
      await sleep(40)
      loginPage = webContents.getAllWebContents().find(c => c !== win.webContents && c.getURL() === at + '/login')
    }
    assert.ok(loginPage, 'login page')
    await loginPage.executeJavaScript('document.getElementById("ok").click()')
    await sleep(120)
    assert.equal(await service.action(service.tasks().find(task => task.phase === 'login').id, 'verify'), true)
    for (let n = 0; n < 100 && service.tasks().length; n++) await sleep(40)
    return (await profileOf(name)).browserProfile
  }
  const profile = async () => (await service.siteAuth('status', {})).sites[0]
  const profileOf = async name => (await service.siteAuth('status', {})).sites.find(row => row.name === name)
  const close = id => drawer.command({ action: 'close', sessionId: '', id })
  // What the drawer says about a page whose sign-in state could not be read.
  const unreadable = '无法确认此页面的登录状态'
  // Opens the drawer on a page of a site and reports what it shows, or why the
  // host refused to hand over an account. navigating runs once the drawer waits.
  // A page the drawer still shows, collapsed or not, is navigated under its own id.
  const visit = async (url, hold, navigating, at = origin, existing) => {
    const id = existing ?? randomUUID()
    const first = messages.length
    if (!existing) drawer.command({ action: 'open', sessionId: '', id })
    assert.equal(drawer.command({ action: 'navigate', sessionId: '', id, value: url }), true, JSON.stringify({ url, told: messages.slice(first) }))
    navigating?.(id)
    let page
    for (let n = 0; n < 300 && !page; n++) {
      await sleep(40)
      // A page whose sign-in state could not be read opens as it was and says so: that message is no refusal.
      const refused = messages.slice(first).find(m => /"message":"[^"]/.test(m) && !m.includes(unreadable))
      if (refused) return { id, refused: JSON.parse(refused)[1].message }
      const contents = win.contentView.children.at(-1)?.webContents
      if (contents && contents !== win.webContents && contents.getURL().startsWith(url) && !contents.isLoadingMainFrame()) page = contents
    }
    assert.ok(page, 'drawer page')
    if (hold) await hold(page)
    return { id, page, session: page.session, shown: await page.executeJavaScript('document.querySelector("h1").textContent'),
      cookies: (await page.session.cookies.get({ url: at + '/' })).map(c => c.name).sort() }
  }
  // Opens a business page and waits until its own first business request has named the user.
  const business = async existing => {
    const visited = await visit(origin + '/work', undefined, undefined, origin, existing)
    if (visited.refused || !visited.page) return visited
    for (let n = 0; n < 150 && (await visited.page.executeJavaScript('document.querySelector("h1").textContent')) === 'loading'; n++) await sleep(40)
    return { ...visited, shown: await visited.page.executeJavaScript('document.querySelector("h1").textContent') }
  }
  // Opens a page the host is expected to refuse an account for, and reports
  // why: at once, while the address is entered, or once a proof ended. A page
  // that is handed over after all is reported with what it shows.
  const refusal = async url => {
    const id = randomUUID()
    const first = messages.length
    drawer.command({ action: 'open', sessionId: '', id })
    const entered = drawer.command({ action: 'navigate', sessionId: '', id, value: url })
    const why = () => JSON.parse(messages.slice(first).find(m => /"message":"[^"]/.test(m)) ?? '[0,{}]')[1].message
    if (entered !== true) return { id, refused: why() }
    for (let n = 0; n < 300; n++) {
      await sleep(40)
      if (why()) return { id, refused: why() }
      const contents = win.contentView.children.at(-1)?.webContents
      if (contents && contents !== win.webContents && contents.getURL().startsWith(url) && !contents.isLoadingMainFrame()) {
        return { id, page: contents, shown: await contents.executeJavaScript('document.querySelector("h1").textContent') }
      }
    }
    return { id }
  }
  const pagesOfSite = () => webContents.getAllWebContents().filter(c => c !== win.webContents && c.getURL().startsWith(origin)).length
  const report = {}
  try {
    assert.equal(webContents.getAllWebContents().length, 0)
    // S02 first open: a site never connected, a valid authorization, and the drawer
    // opened straight on a business page from the conversation. The identity is
    // proved first; the page then loads signed in and its first business request
    // already carries it. No anonymous business request, no login page, no prompt.
    let f = await start('s02-first')
    order.length = 0
    const loginPages = counts.login
    const snapshot = () => JSON.stringify({ order, tickets: f.tickets, entered: f.entered, consents: f.consents })
    const firstPage = await business()
    assert.equal(firstPage.refused, undefined, snapshot())
    assert.equal(firstPage.shown, 'device-user', snapshot())
    assert.deepEqual(firstPage.cookies, ['login', 'site'], snapshot())
    // Proved before any page of the business link: a candidate in a partition of
    // its own, then the partition the drawer shows. The exchange follows the
    // ticket, so even the page it redirects to already belongs to the identity.
    assert.deepEqual(order, [
      ['seed candidate', ''], ['exchange', 'anonymous'], ['page /', 'device-user'], ['identity', 'device-user'],
      ['seed managed', ''], ['exchange', 'anonymous'], ['page /', 'device-user'], ['identity', 'device-user'],
      ['page /work', 'device-user'], ['business', 'device-user'],
    ], snapshot())
    assert.deepEqual([f.tickets, f.entered, f.consents, f.probed, counts.login - loginPages, (await profile()).accounts.length], [1, 1, 0, 0, 0, 1], snapshot())
    close(firstPage.id)
    // Close, a desktop background query, the same link again, close, a query again:
    // one identity throughout, and one ticket for each of the four steps.
    const issued = [f.tickets]
    assert.equal((await read()).body.result.logged_in, true)
    issued.push(f.tickets)
    const reopened = await business()
    assert.equal(reopened.shown, 'device-user', snapshot())
    close(reopened.id)
    issued.push(f.tickets)
    assert.equal((await read()).body.result.logged_in, true)
    issued.push(f.tickets)
    assert.deepEqual([...seen], [['device-user', 4]])
    assert.equal(JSON.stringify(messages).includes('device-user'), false)
    assert.deepEqual([counts.login, service.tasks().length, pagesOfSite(), f.consents], [loginPages, 0, 0, 0], snapshot())
    report.firstOpen = { provedBeforePage: true, firstBusinessRequest: 'device-user', ticketsPerStep: issued.map((n, i) => n - (issued[i - 1] || 0)),
      businessRequestsAs: 'device-user', consents: 0, loginPages: 0 }
    // S02 a first open interrupted while it waits for its ticket: the drawer is
    // closed, another conversation is chosen, or the browser mode changes. Nothing
    // is installed, no page loads and no account exists; the site opens at once.
    report.firstOpenInterrupted = []
    for (const choice of ['drawer closed', 'conversation switched', 'mode changed']) {
      f = await start('s02-first-wait-' + report.firstOpenInterrupted.length)
      f.hold = Promise.withResolvers()
      f.released = Promise.withResolvers()
      const entered = f.entered
      seeded.length = 0
      const id = randomUUID()
      drawer.command({ action: 'open', sessionId: '', id })
      assert.equal(drawer.command({ action: 'navigate', sessionId: '', id, value: origin + '/work' }), true)
      for (let n = 0; n < 300 && f.entered === entered; n++) await sleep(40)
      assert.equal(f.entered, entered + 1, 'the proof began')
      if (choice === 'drawer closed') close(id)
      else if (choice === 'conversation switched') drawer.select('another-conversation')
      else f.mode = 'dedicated'
      f.hold.resolve()
      // The held ticket is released; everything the host still had to do with it has settled now.
      await f.released.promise
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual({ seeded: seeded.length, pages: pagesOfSite(), accounts: (await profile()).accounts.length, tasks: service.tasks().length,
        told: messages.includes('device-user') }, { seeded: 0, pages: 0, accounts: 0, tasks: 0, told: false }, choice)
      f.mode = undefined
      // A drawer that was not closed still shows the refusal; it is closed now.
      if (choice === 'mode changed') close(id)
      drawer.select('')
      const later = await business()
      assert.equal(later.shown, 'device-user', choice)
      close(later.id)
      assert.equal(f.consents, 0)
      report.firstOpenInterrupted.push({ choice, lateAnswerDiscarded: true })
    }
    // R1: one seeded session per task through the site exchange, never a login page.
    f = await start('r1')
    const first = await acquire('example.com.read')
    assert.equal(first.deviceRead, true, JSON.stringify(first))
    assert.equal(webContents.getAllWebContents().length, 1)
    assert.equal(service.tasks()[0].redirects, 1)
    assert.equal((await cliCall(first, 'example.com.read')).result.logged_in, true)
    assert.equal((await post({ login: first.id })).error?.code, 'HOST_DEVICE_EXPIRED')
    await post({ release: first.id })
    assert.deepEqual((await read('example.com.lookup')).body.result, { hidden: true })
    assert.equal(service.tasks().length, 0)
    f.reject = true
    assert.equal((await acquire('example.com.read')).error?.code, 'HOST_DEVICE_UNVERIFIED')
    // A transient failure neither pauses nor replaces the verified session.
    assert.ok((await profile()).browserProfile)
    f.reject = false
    assert.equal((await read()).body.result.logged_in, true)
    f = await start('bridge', { bridge: true })
    // A declined redirect never reaches its target, yet Chromium keeps the
    // cookie the site itself set; the identity check decides what it means.
    const pagesBefore = counts.page
    const bridged = await acquire('example.com.read')
    assert.equal(bridged.deviceRead, true, JSON.stringify({ ...bridged, env: undefined }))
    assert.equal(counts.page, pagesBefore)
    assert.equal(counts.bridge, 1)
    await post({ release: bridged.id })
    assert.equal(counts.login, 0)
    report.r1 = { ...counts }

    // R3 refresh refused: a candidate that verifies to nothing never reaches the drawer.
    f = await start('refresh')
    assert.equal((await read()).body.result.logged_in, true)
    const bound = (await profile()).browserProfile
    f.subject = 'other'
    f.reject = true
    assert.equal((await acquire('example.com.read')).error?.code, 'HOST_DEVICE_UNVERIFIED')
    const sitePages = () => webContents.getAllWebContents().filter(c => c !== win.webContents && c.getURL().startsWith(origin)).length
    const refused = await visit(origin + '/')
    assert.ok(refused.refused, 'the drawer was handed over and showed ' + refused.shown)
    assert.match(refused.refused, /核实或选择账号/)
    // The old identity page is never loaded first: no page of the site exists.
    assert.equal(sitePages(), 0)
    assert.equal((await profile()).browserProfile, bound)
    close(refused.id)
    // A candidate that proves to be another user pauses the account instead.
    f.reject = false
    const paused = await visit(origin + '/')
    assert.ok(paused.refused, 'the drawer was handed over and showed ' + paused.shown)
    assert.match(paused.refused, /核实或选择账号/)
    assert.equal(sitePages(), 0)
    close(paused.id)
    assert.equal((await acquire('example.com.read')).error?.code, 'HOST_ACCOUNT_UNAVAILABLE')
    // The device names the bound user again: the same account resumes without a prompt.
    f.subject = 'device-user'
    const recovered = await visit(origin + '/')
    assert.equal(recovered.shown, 'device-user')
    assert.deepEqual(recovered.cookies, ['login', 'site'])
    close(recovered.id)
    assert.equal((await profile()).browserProfile, bound)
    assert.equal(f.consents, 0)
    report.refresh = { candidateHidden: true, provenOtherPaused: true, recoveredSilently: true }

    // R3 browse first: an anonymous page opened before any account is temporary,
    // whether it is closed, collapsed or still open when a query needs a login.
    // The page is opened while no valid authorization exists (S02: with one, a
    // first open signs the site in); the authorization is valid again before the query.
    report.browseFirst = []
    for (const state of ['closed', 'collapsed', 'open']) {
      f = await start('browse-' + state, { state: 'none' })
      const anonymous = await visit(origin + '/')
      assert.equal(anonymous.shown, 'anonymous')
      assert.deepEqual(anonymous.cookies, [])
      if (state === 'closed') close(anonymous.id)
      // Collapsing only hides the view, as the renderer does; the page stays bound.
      if (state === 'collapsed') drawer.command({ action: 'layout', sessionId: '', id: anonymous.id, value: null })
      f.state = 'active'
      const first = messages.length
      seen.clear()
      const query = await read()
      assert.equal(query.lease.deviceRead, true, 'the query did not get a device session: ' + JSON.stringify({ state, ...query.lease, env: undefined }))
      assert.equal(query.body.result.logged_in, true)
      await sleep(120)
      assert.equal(seen.get('device-user'), 1)
      // The query ran on a session of its own, never on the anonymous page.
      assert.notEqual(used, anonymous.session)
      assert.doesNotMatch(f.partitions.findLast(partition => electron.session.fromPartition(partition) === used), /^persist:/)
      const row = await profile()
      assert.deepEqual([row.accounts.length, row.browserProfile === anonymous.id], [1, false])
      assert.deepEqual(await anonymous.session.cookies.get({ url: origin + '/' }), [])
      const noticed = messages.slice(first)
      if (state === 'closed') assert.equal(noticed.some(m => m.includes('账号已更改')), false)
      else {
        assert.ok(noticed.some(m => m.includes('账号已更改')), JSON.stringify(noticed))
        close(anonymous.id)
      }
      assert.equal(service.tasks().length, 0)
      // Opening the site again shares the verified identity.
      const signed = await visit(origin + '/')
      assert.equal(signed.shown, 'device-user')
      assert.deepEqual(signed.cookies, ['login', 'site'])
      assert.equal(JSON.stringify(messages).includes('device-user'), false)
      close(signed.id)
      report.browseFirst.push({ state, deviceSession: true, accountReplaced: true })
    }

    // R3 browse first: a page where somebody signed in stays an independent account.
    f = await start('browse-signed-in', { state: 'none' })
    const manual = await visit(origin + '/', page => page.executeJavaScript('document.cookie="manual=yes; Path=/"'))
    assert.equal(manual.shown, 'anonymous')
    assert.ok(manual.cookies.includes('manual'))
    close(manual.id)
    f.state = 'active'
    seen.clear()
    const independent = await read()
    assert.equal(independent.lease.deviceRead, undefined, JSON.stringify({ ...independent.lease, env: undefined }))
    assert.equal(independent.body.result.logged_in, true)
    assert.equal(seen.get('manual') >= 1, true)
    // The query ran on that page's own session; no device ticket was mixed into it.
    assert.equal(used, manual.session)
    assert.deepEqual((await manual.session.cookies.get({ url: origin + '/' })).map(c => c.name).sort(), ['manual'])
    assert.equal((await profile()).accounts.length, 1)

    // R3 browse first: an account the user chose in settings is independent as well.
    f = await start('browse-selected', { state: 'none' })
    const chosen = await visit(origin + '/')
    close(chosen.id)
    f.state = 'active'
    assert.equal((await service.siteAuth('select_account', { site: site.name, browserProfile: (await profile()).browserProfile })).status, 'selected')
    const selected = await read()
    assert.equal(selected.lease.deviceRead, undefined, JSON.stringify({ ...selected.lease, env: undefined }))
    assert.equal(selected.body.result.logged_in, false)
    assert.equal(used, chosen.session)
    assert.equal((await profile()).accounts.length, 1)
    report.independent = { signedInKept: true, selectedKept: true }

    // R2 share: query → drawer → query under one verified identity, no login page.
    f = await start('share')
    const startCounts = { ...counts }
    assert.equal((await read()).body.result.logged_in, true)
    assert.deepEqual((await read('example.com.lookup')).body.result, { hidden: true })
    const shared = await visit(origin + '/')
    assert.equal(shared.shown, 'device-user')
    assert.deepEqual(shared.cookies, ['login', 'site'])
    assert.equal(JSON.stringify(messages).includes('session'), false)
    close(shared.id)
    await sleep(100)
    const ticketsBefore = f.tickets
    const query2 = await read()
    assert.equal(query2.body.result?.logged_in, true, JSON.stringify(query2.body))
    assert.ok(f.tickets > ticketsBefore)
    assert.equal((await read('example.com.lookup')).body.result.hidden, true)
    assert.equal((await acquire('example.com.write', { write: true, writeAuthorized: true })).error?.code, 'HOST_LOGIN_UNAVAILABLE')
    assert.equal(counts.login, startCounts.login)
    assert.equal(service.tasks().length, 0)
    assert.equal(sitePages(), 0)
    report.share = { drawerIdentity: true, rechecked: f.tickets - ticketsBefore, writeBlocked: true }

    // R3 logout and revocation: the device binding ends although an independent
    // account is selected, and the first answer already reports it.
    report.logout = []
    for (const trigger of ['status', 'logout']) {
      f = await start('logout-' + trigger)
      assert.equal((await read()).body.result.logged_in, true)
      const managed = (await profile()).browserProfile
      // An independent account the user signs in through settings; it becomes the selected one.
      assert.equal((await service.siteAuth('add_account', { site: site.name })).status, 'waiting_user')
      let loginPage
      for (let n = 0; n < 150 && !loginPage; n++) {
        await sleep(40)
        loginPage = webContents.getAllWebContents().find(c => c !== win.webContents && c.getURL() === origin + '/login')
      }
      assert.ok(loginPage, 'login page')
      await loginPage.executeJavaScript('document.getElementById("ok").click()')
      await sleep(120)
      assert.equal(await service.action(service.tasks().find(task => task.phase === 'login').id, 'verify'), true)
      for (let n = 0; n < 100 && service.tasks().length; n++) await sleep(40)
      const own = (await profile()).browserProfile
      assert.notEqual(own, managed)
      const onOwn = await visit(origin + '/')
      assert.equal(onOwn.shown, 'manual')
      if (trigger === 'logout') {
        // A cancelled logout keeps everything as it was.
        f.response = 0
        assert.deepEqual(await service.siteAuth('logout_device', {}), { ok: true, cancelled: true })
        assert.deepEqual((await profile()).accounts.map(row => row.browserProfile), [managed, own])
        f.response = 1
        assert.deepEqual(await service.siteAuth('logout_device', {}), { ok: true })
      } else {
        f.state = 'revoked'
      }
      // The first status answer already reports the cleaned accounts. The page
      // on the independent account is not touched.
      assert.deepEqual((await profile()).accounts.map(row => row.browserProfile), [own])
      assert.equal(webContents.getAllWebContents().some(c => c === onOwn.page), true)
      close(onOwn.id)
      await assert.rejects(service.siteAuth('select_account', { site: site.name, browserProfile: managed }), { code: 'HOST_ACCOUNT_UNAVAILABLE' })
      report.logout.push({ trigger, unselectedManagedForgotten: true, independentKept: true, firstStatusClean: true })
    }
    // A drawer on the managed account itself is retired by a confirmed logout.
    f = await start('logout-drawer')
    assert.equal((await read()).body.result.logged_in, true)
    const onManaged = await visit(origin + '/')
    assert.equal(onManaged.shown, 'device-user')
    f.response = 1
    assert.deepEqual(await service.siteAuth('logout_device', {}), { ok: true })
    await sleep(150)
    assert.equal(webContents.getAllWebContents().some(c => c === onManaged.page), false)
    assert.equal((await profile()).browserProfile, undefined)
    report.logout.push({ trigger: 'drawer', drawerRetired: true })

    // R2 conflict: another identity pauses reuse; the drawer is refused until it is proved again.
    f = await start('conflict')
    assert.equal((await read()).body.result.logged_in, true)
    const verified = (await profile()).browserProfile
    sticky = true
    f.subject = 'other'
    assert.equal((await acquire('example.com.read')).error?.code, 'HOST_IDENTITY_MISMATCH')
    assert.equal((await acquire('example.com.read')).error?.code, 'HOST_ACCOUNT_UNAVAILABLE')
    await assert.rejects(service.bindDrawer(new URL(origin + '/'), () => {}), { code: 'HOST_IDENTITY_MISMATCH' })
    assert.equal((await profile()).browserProfile, verified)
    f.subject = 'device-user'
    const again = await visit(origin + '/')
    assert.equal(again.shown, 'device-user')
    close(again.id)
    assert.equal((await profile()).browserProfile, verified)
    report.conflict = { refusedPaused: true, recoveredSilently: true }

    // R4: a page whose sign-in state cannot be read is not anonymous. The query
    // stops, the manual account keeps its place and no request goes out for it.
    f = await start('r4-unreadable', { state: 'none' })
    await visit(origin + '/', page => page.executeJavaScript('document.cookie="manual=yes; Path=/"')).then(page => close(page.id))
    f.state = 'active'
    // Only the identity read of this partition fails; the site still answers
    // everyone else. It fails by the time the page is opened again (S02-R3),
    // so the host cannot confirm the sign-in in it then either: the page stays
    // a temporary browse.
    failWhoForManual = true
    const signedIn = await visit(origin + '/')
    assert.equal(signedIn.shown, 'manual')
    close(signedIn.id)
    const account = (await profile()).browserProfile
    const tickets = f.tickets
    seen.clear()
    const query = await acquire('example.com.read')
    // A lease that was issued is used, as the CLI uses it.
    if (!query.error) await cliCall(query, 'example.com.read').catch(() => undefined)
    await post({ release: query.id })
    const row = await profile()
    assert.deepEqual({
      error: query.error?.code, businessRequests: [...seen.values()].reduce((sum, count) => sum + count, 0), ticketsAsked: f.tickets - tickets,
      accounts: row.accounts.length, selected: row.browserProfile === account ? 'manual account' : row.browserProfile ? 'another account' : 'none',
    }, { error: 'HOST_ACCOUNT_UNAVAILABLE', businessRequests: 0, ticketsAsked: 0, accounts: 1, selected: 'manual account' })
    assert.equal(service.tasks().length, 0)
    report.unreadable = { queryStopped: true, manualKept: true }

    // R4: a choice made while the host proves an account ends that proof. Its late
    // answer hands over nothing: no page loads and nothing is written for the old account.
    report.choice = []
    for (const [choice, shown] of [['another account', 'manual'], ['back to the same account', 'device-user'], ['settings check', 'manual'],
      ['drawer closed', 'device-user'], ['conversation switched', 'device-user']]) {
      f = await start('r4-choice-' + report.choice.length)
      assert.equal((await read()).body.result.logged_in, true)
      const managed = (await profile()).browserProfile
      const own = await addAccount()
      assert.notEqual(own, managed)
      assert.equal((await service.siteAuth('select_account', { site: site.name, browserProfile: managed })).status, 'selected')
      f.hold = Promise.withResolvers()
      f.released = Promise.withResolvers()
      const entered = f.entered
      seeded.length = 0
      // The drawer, or the settings page, asks for the managed account while its ticket is held.
      const drawerAsks = ['another account', 'back to the same account'].includes(choice)
      const checking = choice === 'settings check' ? service.siteAuth('check', { site: site.name }).then(value => value, error => error) : undefined
      const opening = drawerAsks ? visit(origin + '/') : undefined
      const id = randomUUID()
      if (!drawerAsks && choice !== 'settings check') {
        drawer.command({ action: 'open', sessionId: '', id })
        assert.equal(drawer.command({ action: 'navigate', sessionId: '', id, value: origin + '/' }), true)
      }
      for (let n = 0; n < 300 && f.entered === entered; n++) await sleep(40)
      assert.equal(f.entered, entered + 1, 'the proof began')
      if (choice === 'drawer closed') close(id)
      else if (choice === 'conversation switched') drawer.select('another-conversation')
      else {
        assert.equal((await service.siteAuth('select_account', { site: site.name, browserProfile: own })).status, 'selected')
        if (choice === 'back to the same account') {
          assert.equal((await service.siteAuth('select_account', { site: site.name, browserProfile: managed })).status, 'selected')
        }
      }
      f.hold.resolve()
      // The held ticket is released; everything the host still had to do with it has settled now.
      await f.released.promise
      await new Promise(resolve => setImmediate(resolve))
      if (opening) {
        const late = await opening
        assert.ok(late.refused, 'the drawer was handed over and showed ' + late.shown)
        assert.match(late.refused, /账号已更改/)
        close(late.id)
      }
      if (checking) assert.equal((await checking).code, 'HOST_BINDING_CHANGED', choice)
      assert.deepEqual(seeded.filter(([target]) => target === managed), [], choice)
      assert.equal(sitePages(), 0, choice)
      assert.equal((await profile()).browserProfile, shown === 'manual' ? own : managed, choice)
      // The site opens at once, and shows the account that is selected now.
      drawer.select('')
      const again = await visit(origin + '/')
      assert.equal(again.shown, shown, choice)
      close(again.id)
      assert.equal(service.tasks().length, 0)
      report.choice.push({ choice, lateAnswerDiscarded: true, nothingWritten: true })
    }
    const earlierLogins = 2 + report.choice.length

    // S02-R2: the user disconnects the account of a page while the provider is
    // still asked whether somebody signed in there. The late answer keeps no
    // account and reaches no channel: nothing is asked of the device, and the
    // API of the site is not asked anything.
    report.lateAnswer = []
    for (const signedIn of [true, false]) {
      f = await start('r2-late-' + signedIn, { state: 'none' })
      const manual = await visit(origin + '/', signedIn ? page => page.executeJavaScript('document.cookie="manual=yes; Path=/"') : undefined)
      assert.equal(manual.shown, 'anonymous')
      const account = (await profile()).browserProfile
      close(manual.id)
      f.state = 'active'
      seen.clear()
      const before = [f.tickets, f.entered, f.consents]
      f.probeHold = Promise.withResolvers()
      const query = acquire('example.com.read').then(value => value, error => error)
      for (let n = 0; n < 300 && f.probed < 1; n++) await sleep(40)
      assert.equal(f.probed, 1, 'the page was asked')
      // Nothing of the site runs while the page is asked, so the disconnect goes through.
      assert.equal((await service.siteAuth('disconnect', { site: site.name, browserProfile: account })).status, 'disconnected')
      assert.deepEqual((await profile()).accounts, [])
      f.probeHold.resolve()
      const late = await query
      // A lease that was issued is used, as the CLI uses it.
      if (!late.error) await cliCall(late, 'example.com.read').catch(() => undefined)
      await post({ release: late.id })
      await sleep(150)
      assert.deepEqual({ error: late.error?.code, businessRequests: [...seen.values()].reduce((sum, n) => sum + n, 0), tickets: f.tickets - before[0],
        entered: f.entered - before[1], consents: f.consents - before[2], accounts: (await profile()).accounts.length, tasks: service.tasks().length },
      { error: 'HOST_BINDING_CHANGED', businessRequests: 0, tickets: 0, entered: 0, consents: 0, accounts: 0, tasks: 0 }, signedIn ? 'signed in by hand' : 'anonymous')
      // The page's own session is left as it was: a disconnect retires the reference and erases nothing.
      assert.deepEqual((await manual.session.cookies.get({ url: origin + '/' })).map(c => c.name), signedIn ? ['manual'] : [])
      report.lateAnswer.push({ page: signedIn ? 'signed in by hand' : 'anonymous', discarded: true, businessRequests: 0, tickets: 0 })
    }

    // S02-R2: one host and one provider, a sharing site and a site the provider
    // has nothing for. The second is signed in to by hand in the drawer; its
    // query runs on that page's own session through the CLI, with no ticket, no
    // prompt and no question asked of the provider. Whether the provider lists
    // the site as one that signs in by itself makes no difference.
    report.standalone = []
    for (const independent of [false, true]) {
      f = await start('r2-standalone-' + independent, { independent })
      seenAlone.clear()
      // The sharing site first: its first open signs it in, with one ticket.
      const signed = await business()
      assert.equal(signed.shown, 'device-user')
      close(signed.id)
      const managed = (await profile()).browserProfile
      const before = [f.tickets, f.entered, f.probed, f.consents]
      // The other site opens as an ordinary page, where the user signs in to it by hand.
      const mine = await visit(separate + '/', page => page.executeJavaScript('document.cookie="manual=yes; Path=/"'), undefined, separate)
      assert.equal(mine.shown, 'anonymous')
      close(mine.id)
      const shown = await visit(separate + '/', undefined, undefined, separate)
      assert.equal(shown.shown, 'manual')
      close(shown.id)
      // Alternating: a query of each site keeps its own identity. Only the sharing site asks the device.
      const shared = await read()
      assert.equal(shared.body.result.via, 'device-user')
      const own = await read('solo.example.read')
      assert.deepEqual([own.body.result.logged_in, own.body.result.via, used === mine.session], [true, 'manual', true])
      assert.equal((await read()).body.result.via, 'device-user')
      assert.deepEqual([f.tickets - before[0], f.entered - before[1], f.probed - before[2], f.consents - before[3], [...seenAlone], service.tasks().length],
        [2, 2, 0, 0, [['manual', 1]], 0])
      // The settings page checks the manual account as well, without the provider.
      assert.deepEqual(await service.siteAuth('check', { site: solo.name }), { logged_in: true })
      assert.deepEqual([f.tickets - before[0], f.probed - before[2]], [2, 0])
      // Disconnecting the managed account of the sharing site ends that alone:
      // the manual account still serves its query, and the authorization is as it was.
      assert.equal((await service.siteAuth('disconnect', { site: site.name, browserProfile: managed })).status, 'disconnected')
      const still = await read('solo.example.read')
      assert.deepEqual([still.body.result.logged_in, still.body.result.via, used === mine.session], [true, 'manual', true])
      assert.deepEqual([f.state, f.tickets - before[0] - 2, f.entered - before[1] - 2, f.probed - before[2]], ['active', 0, 0, 0])
      // The sharing site is not connected again by a later open.
      const refused = await refusal(origin + '/')
      assert.match(refused.refused, /核实或选择账号/)
      close(refused.id)
      assert.equal(f.tickets - before[0] - 2, 0)
      // The other way round: the manual account goes, and nothing else moves.
      const account = (await profileOf(solo.name)).browserProfile
      assert.equal((await service.siteAuth('disconnect', { site: solo.name, browserProfile: account })).status, 'disconnected')
      assert.deepEqual([(await profileOf(solo.name)).accounts, (await profile()).accounts, f.state, f.tickets - before[0] - 2, f.consents], [[], [], 'active', 0, 0])
      assert.equal(service.tasks().length, 0)
      report.standalone.push({ independent, manualPartitionServed: true, businessRequests: 1, tickets: 0, prompts: 0, disconnectsKeptApart: true })
    }

    // S02-R2: the user disconnects the last managed account. The site is not
    // connected again, not by reopening it, not by a query, not by a host
    // rebuilt on the same data. An account the user adds serves it again.
    {
      f = await start('r2-disconnected')
      const openedFirst = await visit(origin + '/')
      assert.equal(openedFirst.shown, 'device-user')
      close(openedFirst.id)
      const last = (await profile()).browserProfile
      // The partition the drawer was shown in keeps its data.
      const oldPartition = electron.session.fromPartition('persist:website-' + digest(['public', last]))
      assert.equal((await service.siteAuth('disconnect', { site: site.name, browserProfile: last })).status, 'disconnected')
      assert.deepEqual((await profile()).accounts, [])
      // Reopened first, then queried, in the host that saw the disconnect.
      const reopened = await refusal(origin + '/')
      assert.match(reopened.refused, /核实或选择账号/)
      close(reopened.id)
      const refusedQuery = await acquire('example.com.read')
      assert.equal(refusedQuery.error?.code, 'HOST_ACCOUNT_UNAVAILABLE')
      await post({ release: refusedQuery.id })
      assert.deepEqual([f.tickets, f.entered, f.consents, (await profile()).accounts.length, service.tasks().length], [1, 1, 0, 0, 0])
      assert.ok((await oldPartition.cookies.get({ url: origin + '/' })).some(cookie => cookie.name === 'site'))
      // A host rebuilt on the same data: queried first, then reopened.
      f = await start('r2-disconnected')
      const cold = await acquire('example.com.read')
      assert.equal(cold.error?.code, 'HOST_ACCOUNT_UNAVAILABLE')
      await post({ release: cold.id })
      const again = await refusal(origin + '/')
      assert.match(again.refused, /核实或选择账号/)
      close(again.id)
      assert.deepEqual([f.tickets, f.entered, f.consents, (await profile()).accounts.length, service.tasks().length], [0, 0, 0, 0, 0])
      assert.ok((await oldPartition.cookies.get({ url: origin + '/' })).some(cookie => cookie.name === 'site'))
      // An account the user adds serves the site again, on its own.
      const added = await addAccount()
      assert.notEqual(added, last)
      assert.deepEqual([f.tickets, f.entered, f.consents, (await profile()).accounts.length], [0, 0, 0, 1])
      const own = await read()
      assert.deepEqual([own.body.result.logged_in, own.body.result.via, f.tickets, f.entered], [true, 'manual', 0, 0])
      report.disconnected = { reopened: 'refused', queried: 'HOST_ACCOUNT_UNAVAILABLE', rebuiltHost: 'refused', ticketsAfterDisconnect: 0,
        oldPartitionKept: true, addedAccountServes: true }
    }

    // S02-R3: a page browsed anonymously while no valid authorization existed.
    // The authorization is valid again and the business link is opened straight
    // from the conversation: no query before it, and no account to disconnect.
    // The page is asked first, without a ticket. Only its own signed-out answer
    // lets the device identity take it over, and the first business request of
    // the link already carries that identity.
    report.reopen = []
    for (const state of ['closed', 'collapsed']) {
      f = await start('r3-reopen-' + state, { state: 'none' })
      const anonymous = await visit(origin + '/')
      assert.equal(anonymous.shown, 'anonymous')
      assert.deepEqual(anonymous.cookies, [])
      const before = (await profile()).accounts.length
      // Collapsing only hides the view, as the renderer does. The link is then entered again in the same drawer, after the user connected OA in the app.
      if (state === 'closed') close(anonymous.id)
      else drawer.command({ action: 'layout', sessionId: '', id: anonymous.id, value: null })
      const consents = state === 'collapsed' ? 1 : 0
      if (state === 'collapsed') assert.deepEqual(await service.siteAuth('connect_device', {}), { ok: true })
      else f.state = 'active'
      const loginPages = counts.login
      order.length = 0
      seen.clear()
      const opened = await business(state === 'collapsed' ? anonymous.id : undefined)
      // What the link opened with: the identity its page and its first business request carried, and what was asked for it.
      const openedWith = () => ({ state, shown: opened.shown ?? opened.refused, probed: f.probed, tickets: f.tickets, consents: f.consents, order })
      assert.equal(opened.shown, 'device-user', JSON.stringify(openedWith()))
      // Asked through the page's own session first, with no ticket. One ticket then proves a candidate and a new managed partition; only then does the link load.
      assert.deepEqual(order, [
        ['identity', 'anonymous'], ['seed candidate', ''], ['exchange', 'anonymous'], ['page /', 'device-user'], ['identity', 'device-user'],
        ['seed managed', ''], ['exchange', 'anonymous'], ['page /', 'device-user'], ['identity', 'device-user'],
        ['page /work', 'device-user'], ['business', 'device-user'],
      ], state)
      const row = await profile()
      assert.deepEqual([before, row.accounts.length, row.browserProfile === anonymous.id, opened.session === anonymous.session], [1, 1, false, false], state)
      // The page's own session received no ticket and keeps none.
      assert.deepEqual(await anonymous.session.cookies.get({ url: origin + '/' }), [])
      assert.deepEqual([f.probed, f.tickets, f.entered, f.consents, counts.login - loginPages, service.tasks().length], [1, 1, 1, consents, 0, 0], state)
      close(opened.id)
      // A desktop query afterwards uses the same identity.
      seen.clear()
      const query = await read()
      assert.deepEqual([query.body.result.logged_in, query.body.result.via], [true, 'device-user'], state)
      report.reopen.push({ state, accountsBefore: before, accountsAfter: row.accounts.length, newPartition: true, probed: 1, tickets: 1,
        firstBusinessRequest: 'device-user', queryIdentity: 'device-user', consents, loginPages: 0 })
    }
    // A page whose sign-in state cannot be read proves nothing: the link opens as it was, says so, and no ticket is asked for.
    {
      f = await start('r3-reopen-unreadable', { state: 'none' })
      const anonymous = await visit(origin + '/', page => page.executeJavaScript('document.cookie="manual=yes; Path=/"'))
      close(anonymous.id)
      f.state = 'active'
      // Only the identity read of a session with that sign-in fails now.
      failWhoForManual = true
      const id = randomUUID()
      const first = messages.length
      drawer.command({ action: 'open', sessionId: '', id })
      assert.equal(drawer.command({ action: 'navigate', sessionId: '', id, value: origin + '/' }), true)
      let page
      for (let n = 0; n < 300 && !page; n++) {
        await sleep(40)
        const contents = win.contentView.children.at(-1)?.webContents
        if (contents && contents !== win.webContents && contents.getURL() === origin + '/' && !contents.isLoadingMainFrame()) page = contents
      }
      assert.ok(page, 'drawer page')
      assert.equal(await page.executeJavaScript('document.querySelector("h1").textContent'), 'manual')
      const told = messages.slice(first)
      assert.ok(told.some(m => m.includes('无法确认此页面的登录状态')), JSON.stringify(told))
      assert.equal(told.some(m => m.includes('请先在网站连接中核实')), false)
      assert.deepEqual([f.probed, f.tickets, f.entered, (await profile()).accounts.length], [1, 0, 0, 1])
      close(id)
      report.reopen.push({ state: 'page that cannot be read', openedAsBefore: true, notice: true, probed: 1, tickets: 0 })
    }

    // S02-R3: the user disconnected the managed account. The site stays
    // disconnected, here and in a host rebuilt on the same data, until the user
    // asks from the settings page to connect it again by the unified login. A
    // new managed partition is proved before the account is published; the
    // drawer and a desktop query then use that identity.
    f = await start('r3-reconnect')
    const connected = await visit(origin + '/')
    assert.equal(connected.shown, 'device-user')
    close(connected.id)
    const original = (await profile()).browserProfile
    assert.equal((await service.siteAuth('disconnect', { site: site.name, browserProfile: original })).status, 'disconnected')
    // Rebuilt on the same data: still disconnected, which the status says, and the drawer is refused.
    f = await start('r3-reconnect')
    let current = await profile()
    assert.deepEqual([current.accounts.length, current.disconnected, current.deviceReconnect], [0, true, true])
    const denied = await refusal(origin + '/')
    assert.match(denied.refused, /核实或选择账号/)
    close(denied.id)
    assert.deepEqual([f.tickets, f.entered, f.probed], [0, 0, 0])
    // Without a valid authorization the request says so, asks for nothing and opens no consent page.
    f.state = 'none'
    assert.deepEqual(await service.siteAuth('reconnect_site', { site: site.name }), { site: site.name, status: 'authorization' })
    assert.deepEqual([f.tickets, f.entered, f.probed, f.consents, (await profile()).accounts.length], [0, 0, 0, 0, 0])
    f.state = 'active'
    // A proof that fails leaves the site disconnected; a later request proves again.
    f.reject = true
    assert.deepEqual(await service.siteAuth('reconnect_site', { site: site.name }), { site: site.name, status: 'unverified' })
    current = await profile()
    assert.deepEqual([current.accounts.length, current.disconnected, f.tickets, f.entered, service.tasks().length], [0, true, 1, 1, 0])
    f.reject = false
    const loginsBefore = counts.login
    order.length = 0
    const answer = await service.siteAuth('reconnect_site', { site: site.name })
    current = await profile()
    // The answer names the account it published, which is the one selected now.
    assert.deepEqual([answer.site, answer.status, answer.browserProfile === current.browserProfile], [site.name, 'connected', true])
    const reconnected = current.browserProfile
    assert.deepEqual([current.accounts.length, current.disconnected, current.deviceReconnect, reconnected === original, current.accountLabel], [1, false, undefined, false, '账号 2'])
    // Proved before anything was published: a candidate, then the new managed partition. No page of the site was loaded for it.
    assert.deepEqual(order, [
      ['seed candidate', ''], ['exchange', 'anonymous'], ['page /', 'device-user'], ['identity', 'device-user'],
      ['seed managed', ''], ['exchange', 'anonymous'], ['page /', 'device-user'], ['identity', 'device-user'],
    ], JSON.stringify(order))
    const oldPartition = electron.session.fromPartition('persist:website-' + digest(['public', original]))
    const newPartition = electron.session.fromPartition('persist:website-' + digest(['public', reconnected]))
    assert.notEqual(newPartition, oldPartition)
    assert.ok((await oldPartition.cookies.get({ url: origin + '/' })).some(cookie => cookie.name === 'site'))
    assert.deepEqual([f.tickets, f.entered, f.probed, f.consents, counts.login - loginsBefore, service.tasks().length], [2, 2, 0, 0, 0, 0])
    // The drawer, closed, then a desktop query through the CLI: one identity.
    const shown = await visit(origin + '/')
    assert.deepEqual([shown.shown, shown.session === newPartition], ['device-user', true])
    close(shown.id)
    seen.clear()
    const after = await read()
    assert.deepEqual([after.body.result.logged_in, after.body.result.via, [...seen]], [true, 'device-user', [['device-user', 1]]])
    assert.equal(service.tasks().length, 0)
    report.reconnect = { accountsBefore: 1, accountsAfterDisconnect: 0, accountsAfterReconnect: 1, newPartition: true, oldPartitionKept: true,
      ticketsForReconnect: 1, probed: 0, prompts: 0, consents: 0, drawerIdentity: 'device-user', queryIdentity: 'device-user' }
    // A site the provider has nothing for is refused by the host, and nothing is asked for it. Its own account can be added again.
    const mine = await visit(separate + '/', page => page.executeJavaScript('document.cookie="manual=yes; Path=/"'), undefined, separate)
    close(mine.id)
    const own = (await profileOf(solo.name)).browserProfile
    assert.equal((await service.siteAuth('disconnect', { site: solo.name, browserProfile: own })).status, 'disconnected')
    current = await profileOf(solo.name)
    assert.deepEqual([current.accounts.length, current.disconnected, current.deviceReconnect], [0, true, undefined])
    const asked = [f.tickets, f.entered, f.probed]
    await assert.rejects(service.siteAuth('reconnect_site', { site: solo.name }), { code: 'HOST_LOGIN_UNAVAILABLE' })
    assert.deepEqual([f.tickets, f.entered, f.probed], asked)
    const added = await addAccount(solo.name, separate)
    assert.notEqual(added, own)
    const ownQuery = await read('solo.example.read')
    assert.deepEqual([ownQuery.body.result.logged_in, ownQuery.body.result.via], [true, 'manual'])
    // The other site is as the user left it, and the authorization too.
    assert.deepEqual([(await profile()).browserProfile, f.state, f.consents, service.tasks().length], [reconnected, 'active', 0, 0])
    report.reconnect.standalone = { refusedByHost: 'HOST_LOGIN_UNAVAILABLE', asked: 0, accountAddedAgain: true, otherSiteKept: true }

    // S02-R4: an old request obeys the disconnects made after it. The user
    // disconnects the managed account that a reconnect from the settings page is
    // proving, while the host waits for the ticket, for the candidate's read or
    // for the read of the managed partition. The late answer writes nothing more
    // to that partition, asks nothing more with it, selects nothing and makes no
    // account; a request confirmed afterwards connects a new one.
    const until = async (condition, what, seen = () => '') => {
      for (let n = 0; n < 300 && !condition(); n++) await sleep(40)
      assert.ok(condition(), what + ' — ' + JSON.stringify(seen()))
    }
    const partitionOf = id => electron.session.fromPartition('persist:website-' + digest(['public', id]))
    const cookiesOf = async partition => (await partition.cookies.get({ url: origin + '/' })).map(c => c.name).sort()
    // Ends every wait a block holds a proof or a query in, a read gate consumed or not.
    const unhold = () => {
      f.hold?.resolve(); f.probeHold?.resolve(); f.readHold?.resolve(); f.statusHold?.resolve(); f.channelHold?.resolve()
      exchangeHold?.resolve(); exchangeHold = undefined
      apiHold?.resolve(); apiHold = undefined
      for (const gate of [...(f.readGates || []), ...(f.readQueue || [])]) gate?.resolve()
    }
    // A gate the fixture hands out to one read of a proof, which unhold ends as well.
    const readGate = () => { const gate = Promise.withResolvers(); (f.readGates ??= []).push(gate); return gate }
    // What a block ended with: an assertion says what it found, anything else its code.
    const why = (error, seen) => (seen.step ? 'at ' + seen.step + ': ' : '') + (error.code && error.code !== 'ERR_ASSERTION' ? error.code : String(error.message).slice(0, 700))
    // A managed account beside an independent one that the user then disconnects: the site keeps the managed account, unselected.
    const keptUnselected = async name => {
      f = await start(name)
      assert.equal((await read()).body.result.logged_in, true)
      const managed = (await profile()).browserProfile
      const own = await addAccount()
      assert.notEqual(own, managed)
      assert.equal((await service.siteAuth('disconnect', { site: site.name, browserProfile: own })).status, 'disconnected')
      assert.deepEqual([(await profile()).accounts.map(row => row.browserProfile), (await profile()).disconnected], [[managed], true])
      return managed
    }
    // Every block below is reported as a whole, so that a run shows every case.
    report.keptDisconnect = []
    for (const stage of ['the ticket', 'the candidate’s read', 'the managed partition’s read']) {
      const seen = { stage }
      try {
        seen.step = 'the site with its two accounts'
        const managed = await keptUnselected('r4-kept-' + report.keptDisconnect.length)
        // Only the first case holds the ticket; the others let the proof go on to the read each waits for.
        if (stage === 'the ticket') { f.hold = Promise.withResolvers(); f.released = Promise.withResolvers() }
        if (stage === 'the candidate’s read') f.readHold = Promise.withResolvers()
        // The candidate is read at once; the read of the managed partition waits.
        if (stage === 'the managed partition’s read') f.readQueue = [undefined, readGate()]
        const [entered, who] = [f.entered, counts.who]
        seeded.length = 0
        const pending = service.siteAuth('reconnect_site', { site: site.name }).then(value => value, error => error)
        seen.step = 'the proof waiting'
        const soFar = () => ({ entered: f.entered - entered, asked: counts.who - who, seeded: seeded.length, last: order.slice(-5), state: f.state })
        if (stage === 'the ticket') await until(() => f.entered === entered + 1, 'the proof began', soFar)
        else if (stage === 'the candidate’s read') await until(() => counts.who === who + 1, 'the candidate was read', soFar)
        else await until(() => counts.who === who + 2 && seeded.some(([id]) => id === managed), 'the managed partition was read', soFar)
        // The user disconnects the account the proof is about, which is not the selected one.
        seen.step = 'the disconnect'
        assert.equal((await service.siteAuth('disconnect', { site: site.name, browserProfile: managed })).status, 'disconnected')
        assert.deepEqual((await profile()).accounts, [])
        const since = { seeded: seeded.length, order: order.length, old: await cookiesOf(partitionOf(managed)) }
        unhold()
        seen.step = 'the late answer'
        await f.released?.promise
        const late = await pending
        await sleep(200)
        const row = await profile()
        // Nothing more was installed or asked for after the disconnect, and the old partition is as it was.
        Object.assign(seen, { answer: late.code ?? late.status, accountsAfter: row.accounts.length, selectedAfter: row.browserProfile ? 'an account' : 'none',
          disconnected: row.disconnected, seededAfter: seeded.length - since.seeded, askedAfter: order.length - since.order, oldPartition: await cookiesOf(partitionOf(managed)) })
        // A request confirmed afterwards connects a new account, in a partition of its own.
        seen.step = 'the request made afterwards'
        const again = await service.siteAuth('reconnect_site', { site: site.name })
        assert.deepEqual([again.site, again.status, again.browserProfile === (await profile()).browserProfile], [site.name, 'connected', true], JSON.stringify({ ...again }))
        const fresh = (await profile()).browserProfile
        const page = await visit(origin + '/')
        Object.assign(seen, { retried: 'connected', label: (await profile()).accountLabel, samePartition: partitionOf(fresh) === partitionOf(managed), shown: page.shown })
        close(page.id)
        delete seen.step
      } catch (error) { seen.error = why(error, seen) } finally { unhold() }
      report.keptDisconnect.push(seen)
    }
    assert.deepEqual(report.keptDisconnect, ['the ticket', 'the candidate’s read', 'the managed partition’s read'].map((stage, n) => ({ stage, answer: 'HOST_BINDING_CHANGED',
      accountsAfter: 0, selectedAfter: 'none', disconnected: true, seededAfter: 0, askedAfter: 0, oldPartition: n === 2 ? ['login', 'site'] : [], retried: 'connected', label: '账号 3',
      samePartition: false, shown: 'device-user' })), JSON.stringify(report.keptDisconnect))
    // The partition of the kept account was written before the disconnect in the last case only: the read of it is what waited.

    // S02-R4: the host's own cleanup keeps a disconnect the user made. The site
    // keeps an unselected managed account after the user disconnected the other
    // one; a logout, a revocation the status reads and a host rebuilt on the same
    // data each forget that managed account, and the site stays one the user
    // disconnected. With the authorization back, the drawer and a query do not
    // connect it, until the user reconnects it from the settings page.
    report.keptAfterCleanup = []
    for (const trigger of ['logout', 'revocation', 'rebuilt host']) {
      const seen = { trigger }
      try {
        const managed = await keptUnselected('r4-cleanup-' + report.keptAfterCleanup.length)
        if (trigger === 'logout') { f.response = 1; assert.deepEqual(await service.siteAuth('logout_device', {}), { ok: true }) }
        if (trigger === 'revocation') { f.state = 'revoked'; await service.siteAuth('status', {}) }
        // Rebuilt on the same data: first without the switch, which clears the managed bindings; then with it, reading a revocation.
        if (trigger === 'rebuilt host') {
          const name = 'r4-cleanup-' + report.keptAfterCleanup.length
          f = await start(name, { switch: false })
          f = await start(name, { state: 'revoked' })
          await service.siteAuth('status', {})
        }
        let row = await profile()
        Object.assign(seen, { accountsAfterCleanup: row.accounts.length, disconnected: row.disconnected })
        // The authorization is back. The site is entered from the settings page still, and neither the drawer nor a query connects it.
        f.state = 'active'
        const before = [f.tickets, f.entered]
        const opened = await refusal(origin + '/')
        close(opened.id)
        const queried = await acquire('example.com.read')
        if (!queried.error) await post({ release: queried.id })
        row = await profile()
        Object.assign(seen, { drawer: opened.refused ? 'refused' : 'opened ' + opened.shown, query: queried.error?.code ?? 'issued', ticketsBeforeReconnect: f.tickets - before[0],
          accounts: row.accounts.length, disconnectedLater: row.disconnected, deviceReconnect: row.deviceReconnect })
        // Until the user reconnects it: a new account, which the drawer and a desktop query then use.
        const reconnected = await service.siteAuth('reconnect_site', { site: site.name }).then(value => value.status, error => error.code)
        const fresh = (await profile()).browserProfile
        const page = await visit(origin + '/')
        Object.assign(seen, { reconnected, samePartition: fresh === managed || partitionOf(fresh) === partitionOf(managed), shown: page.shown })
        close(page.id)
        if (reconnected === 'connected') {
          seen.queried = (await read()).body.result.via
        }
      } catch (error) { seen.error = why(error, seen) } finally { unhold() }
      report.keptAfterCleanup.push(seen)
    }
    assert.deepEqual(report.keptAfterCleanup, ['logout', 'revocation', 'rebuilt host'].map(trigger => ({ trigger, accountsAfterCleanup: 0, disconnected: true, drawer: 'refused',
      query: 'HOST_ACCOUNT_UNAVAILABLE', ticketsBeforeReconnect: 0, accounts: 0, disconnectedLater: true, deviceReconnect: true, reconnected: 'connected', samePartition: false,
      shown: 'device-user', queried: 'device-user' })), JSON.stringify(report.keptAfterCleanup))

    // S02-R4: an authorization the host reads as expired or as none ends the
    // proofs that wait on it. A reconnect answered after that read publishes
    // nothing, and the page of an anonymous browse is not taken over; an account
    // of another site is kept. With a valid authorization again a new request
    // succeeds, and the one that ended does not come back.
    report.lapsed = []
    // The reopen cases run with a provider that verifies the grant when it opens one, as a pinned issuer does and asks for no status itself: what ends the proof is the host's own read.
    for (const [flow, stage, state, pinned] of [['reconnect', 'the ticket', 'expired'], ['reconnect', 'the candidate’s read', 'none'], ['reopen', 'the page is asked', 'expired', true], ['reopen', 'the ticket', 'none', true]]) {
      const seen = { flow, stage, state }
      try {
        if (flow === 'reconnect') {
          seen.step = 'the site disconnected'
          f = await start('r4-lapsed-' + report.lapsed.length)
          const first = await visit(origin + '/')
          close(first.id)
          assert.equal((await service.siteAuth('disconnect', { site: site.name, browserProfile: (await profile()).browserProfile })).status, 'disconnected')
          // An account of another site, signed in by hand, which must be left alone.
          await addAccount(solo.name, separate)
          if (stage === 'the ticket') f.hold = Promise.withResolvers()
          else f.readHold = Promise.withResolvers()
          const [entered, who] = [f.entered, counts.who]
          const pending = service.siteAuth('reconnect_site', { site: site.name }).then(value => value, error => error)
          seen.step = 'the proof waiting'
          if (stage === 'the ticket') await until(() => f.entered === entered + 1, 'the proof began')
          else await until(() => counts.who === who + 1, 'the candidate was read')
          // The issuer's state changed, and the settings page reads it.
          seen.step = 'the late answer'
          f.state = state
          await service.siteAuth('status', {})
          unhold()
          const late = await pending
          await sleep(150)
          const row = await profile()
          Object.assign(seen, { answer: late.code ?? late.status, accountsAfter: row.accounts.length, disconnected: row.disconnected, otherSite: (await profileOf(solo.name)).accounts.length })
          seen.step = 'the request made afterwards'
          f.state = 'active'
          seen.retried = (await service.siteAuth('reconnect_site', { site: site.name }).then(value => value.status, error => error.code))
          seen.otherSiteAfter = (await profileOf(solo.name)).accounts.length
        } else {
          seen.step = 'the page browsed anonymously'
          f = await start('r4-lapsed-' + report.lapsed.length, { state: 'none', direct: pinned })
          const anonymous = await visit(origin + '/')
          const temporary = (await profile()).browserProfile
          close(anonymous.id)
          f.state = 'active'
          if (stage === 'the page is asked') f.probeHold = Promise.withResolvers()
          else { f.hold = Promise.withResolvers(); f.released = Promise.withResolvers() }
          seeded.length = 0
          const opening = business()
          seen.step = 'the proof waiting'
          if (stage === 'the page is asked') await until(() => f.probed === 1, 'the page was asked')
          else await until(() => f.entered === 1, 'the proof began')
          seen.step = 'the late answer'
          f.state = state
          await service.siteAuth('status', {})
          unhold()
          const opened = await opening
          const row = await profile()
          Object.assign(seen, { answer: opened.refused ? 'refused' : 'opened ' + opened.shown, accountsAfter: row.accounts.length,
            pageKept: row.browserProfile === temporary && row.accounts.length === 1, seeded: seeded.length })
          // With a valid authorization again, the link opened once more signs the page in.
          seen.step = 'the request made afterwards'
          close(opened.id)
          f.state = 'active'
          const next = await business()
          Object.assign(seen, { retried: next.shown ?? next.refused, tickets: f.tickets })
          close(next.id)
        }
        delete seen.step
      } catch (error) { seen.error = why(error, seen) } finally { unhold() }
      report.lapsed.push(seen)
    }
    assert.deepEqual(report.lapsed, [
      { flow: 'reconnect', stage: 'the ticket', state: 'expired', answer: 'unverified', accountsAfter: 0, disconnected: true, otherSite: 1, retried: 'connected', otherSiteAfter: 1 },
      { flow: 'reconnect', stage: 'the candidate’s read', state: 'none', answer: 'unverified', accountsAfter: 0, disconnected: true, otherSite: 1, retried: 'connected', otherSiteAfter: 1 },
      { flow: 'reopen', stage: 'the page is asked', state: 'expired', answer: 'refused', accountsAfter: 1, pageKept: true, seeded: 0, retried: 'device-user', tickets: 1 },
      { flow: 'reopen', stage: 'the ticket', state: 'none', answer: 'refused', accountsAfter: 1, pageKept: true, seeded: 0, retried: 'device-user', tickets: 2 },
    ], JSON.stringify(report.lapsed))

    // S02-R4: the authorization becomes valid outside the application. Nothing
    // of the host runs in between: no connect, no status read, no query. The
    // business link entered at once in the same drawer, open or only collapsed,
    // asks the page first, without a ticket, and is then signed in. The
    // authorization itself cost no confirmation inside the app, and the reopen
    // none either.
    report.external = []
    for (const state of ['collapsed', 'open', 'collapsed, still not connected']) {
      const seen = { state }
      try {
        f = await start('r4-external-' + report.external.length, { state: 'none' })
        const anonymous = await visit(origin + '/')
        assert.equal(anonymous.shown, 'anonymous')
        // Collapsing only hides the view, as the renderer does; the page stays bound.
        if (state.startsWith('collapsed')) drawer.command({ action: 'layout', sessionId: '', id: anonymous.id, value: null })
        const browsed = f.reads
        if (!state.includes('still')) f.state = 'active'
        const before = { reads: f.reads, consents: f.consents, tickets: f.tickets, probed: f.probed, order: order.length }
        const opened = await business(anonymous.id)
        // Counted before the status this block asks for itself.
        const reads = f.reads - before.reads
        await sleep(150)
        const row = await profile()
        Object.assign(seen, { shown: opened.shown ?? opened.refused, probed: f.probed - before.probed, tickets: f.tickets - before.tickets,
          authorizationConsents: 0, reopenConsents: f.consents - before.consents, statusReadsInBetween: before.reads - browsed, statusReadsForReopen: reads,
          samePage: opened.session === anonymous.session, accounts: row.accounts.length,
          order: order.slice(before.order).map(([kind, who]) => kind + (who && who !== 'anonymous' ? ' ' + who : '')) })
        if (opened.page) close(opened.id)
      } catch (error) { seen.error = why(error, seen) } finally { unhold() }
      report.external.push(seen)
    }
    const signedOrder = ['identity', 'seed candidate', 'exchange', 'page / device-user', 'identity device-user', 'seed managed', 'exchange', 'page / device-user', 'identity device-user',
      'page /work device-user', 'business device-user']
    // Two status reads for a link that is signed in: the drawer's question, and the proof's own before its ticket. One for a link opened as it was.
    assert.deepEqual(report.external, [
      { state: 'collapsed', shown: 'device-user', probed: 1, tickets: 1, authorizationConsents: 0, reopenConsents: 0, statusReadsInBetween: 0, statusReadsForReopen: 2,
        samePage: false, accounts: 1, order: signedOrder },
      { state: 'open', shown: 'device-user', probed: 1, tickets: 1, authorizationConsents: 0, reopenConsents: 0, statusReadsInBetween: 0, statusReadsForReopen: 2,
        samePage: false, accounts: 1, order: signedOrder },
      // Still not connected: the link opens the page as it was, and its first business request is anonymous.
      { state: 'collapsed, still not connected', shown: 'anonymous', probed: 0, tickets: 0, authorizationConsents: 0, reopenConsents: 0, statusReadsInBetween: 0, statusReadsForReopen: 1,
        samePage: true, accounts: 1, order: ['page /work', 'business'] },
    ], JSON.stringify(report.external))

    // S02-R5: a query still proving the identity when the host reads the
    // authorization as not valid delivers no channel. The CLI that asked is
    // refused, sends no business request, and no account is published, wherever
    // the query waited and on either path, and though the authorization is valid
    // again before the old result arrives. A query asked afterwards is served.
    report.lapsed = []
    const holds = {
      'the ticket': () => { f.hold = Promise.withResolvers() }, 'the exchange': () => { exchangeHold = Promise.withResolvers() },
      'the candidate’s read': () => { f.readHold = Promise.withResolvers() }, 'the channel': () => { f.channelHold = Promise.withResolvers() },
    }
    for (const [path, stage, state, back] of [
      ['a browser session', 'the ticket', 'expired', false], ['a browser session', 'the exchange', 'none', true],
      ['a browser session', 'the candidate’s read', 'expired', false], ['a browser session', 'the channel', 'none', true],
      ['an audited background read', 'the ticket', 'expired', false], ['an audited background read', 'the channel', 'none', true],
    ]) {
      const seen = { path, stage, state, back }
      try {
        f = await start('r5-lapsed-' + report.lapsed.length, { direct: true, audit: path === 'an audited background read' })
        const soFar = { api: counts.api, who: counts.who, exchange: counts.exchange, entered: f.entered, tickets: f.tickets, channels: f.channels }
        seeded.length = 0
        holds[stage]()
        const asking = acquire('example.com.read')
        const reached = { 'the ticket': () => f.entered === soFar.entered + 1, 'the exchange': () => counts.exchange === soFar.exchange + 1,
          'the candidate’s read': () => counts.who === soFar.who + 1, 'the channel': () => f.channels === soFar.channels + 1 }[stage]
        seen.step = 'the query waiting'
        await until(reached, 'the query waits for ' + stage)
        seen.step = 'the late answer'
        // The authorization is not valid, and the settings page reads it. It may be back before the old result arrives.
        f.state = state
        await service.siteAuth('status', {})
        if (back) f.state = 'active'
        unhold()
        const lease = await asking
        // Had a channel been delivered, the CLI would have run, and its business request would be counted.
        if (!lease.error) await cliCall(lease, 'example.com.read')
        await sleep(200)
        const row = await profile()
        Object.assign(seen, { answer: lease.error?.code ?? 'issued', business: counts.api - soFar.api, tickets: f.tickets - soFar.tickets,
          accounts: row.accounts.length, tasks: service.tasks().length, seeded: seeded.length })
        // A query asked afterwards, with a valid authorization, is served: its business request carries the identity.
        seen.step = 'the query made afterwards'
        f.state = 'active'
        const next = await read()
        Object.assign(seen, { retried: next.body.result.via, businessAfter: counts.api - soFar.api - seen.business })
        delete seen.step
      } catch (error) { seen.error = why(error, seen) } finally { unhold() }
      report.lapsed.push(seen)
    }
    // The ticket in flight when the state was read was asked for already; a candidate is seeded in a partition of its own before its exchange and read, and a channel is made before either. An audited read seeds nothing.
    const refusedQuery = { answer: 'HOST_BINDING_CHANGED', business: 0, tickets: 1, accounts: 0, tasks: 0, retried: 'device-user', businessAfter: 1 }
    assert.deepEqual(report.lapsed, [
      { path: 'a browser session', stage: 'the ticket', state: 'expired', back: false, ...refusedQuery, seeded: 0 },
      { path: 'a browser session', stage: 'the exchange', state: 'none', back: true, ...refusedQuery, seeded: 1 },
      { path: 'a browser session', stage: 'the candidate’s read', state: 'expired', back: false, ...refusedQuery, seeded: 1 },
      { path: 'a browser session', stage: 'the channel', state: 'none', back: true, ...refusedQuery, seeded: 1 },
      { path: 'an audited background read', stage: 'the ticket', state: 'expired', back: false, ...refusedQuery, seeded: 0 },
      { path: 'an audited background read', stage: 'the channel', state: 'none', back: true, ...refusedQuery, seeded: 0 },
    ], JSON.stringify(report.lapsed))

    // S02-R5: a request to reconnect a site is the host's from before its first
    // read of the authorization. A host that closes, or a confirmed logout,
    // while that read still waits: the late result connects nothing, there or
    // in a host rebuilt on the same data, and a confirmation made afterwards
    // connects. Meanwhile the site is held: a query and a drawer open are told
    // to wait.
    report.reconnectFirstWait = []
    for (const ending of ['the host closes', 'the authorization is logged out']) {
      const seen = { ending }
      try {
        const name = 'r5-first-wait-' + report.reconnectFirstWait.length
        f = await start(name)
        const first = await visit(origin + '/')
        close(first.id)
        assert.equal((await service.siteAuth('disconnect', { site: site.name, browserProfile: (await profile()).browserProfile })).status, 'disconnected')
        // The request asks for the authorization, valid as it was then; the read waits.
        const read = f.statusHold = Promise.withResolvers()
        const reads = f.reads
        const pending = service.siteAuth('reconnect_site', { site: site.name }).then(value => value, error => error)
        seen.step = 'the first read waiting'
        await until(() => f.reads > reads, 'the request asked for the authorization')
        seen.step = 'the site held'
        seen.query = (await acquire('example.com.read')).error?.code ?? 'issued'
        const opened = await refusal(origin + '/')
        seen.drawer = opened.refused ? 'refused' : 'opened ' + opened.shown
        close(opened.id)
        seen.step = ending
        if (ending === 'the host closes') service.close()
        else { f.response = 1; assert.deepEqual(await service.siteAuth('logout_device', {}), { ok: true }); f.response = 0 }
        // The authorization is valid again outside the application before the old read is released.
        f.state = 'active'
        const before = [f.tickets, f.entered]
        read.resolve()
        const late = await pending
        await sleep(200)
        let row = await profile()
        Object.assign(seen, { answer: late.code ?? late.status, tickets: f.tickets - before[0], accounts: row.accounts.length, disconnected: row.disconnected })
        // A host rebuilt on the same data reads the site as the user left it.
        seen.step = 'the host rebuilt'
        f = await start(name)
        row = await profile()
        Object.assign(seen, { accountsAfter: row.accounts.length, disconnectedAfter: row.disconnected, deviceReconnect: row.deviceReconnect })
        // A confirmation made now connects the site, and the drawer shows its identity.
        seen.step = 'the confirmation made afterwards'
        f.state = 'active'
        seen.reconnected = (await service.siteAuth('reconnect_site', { site: site.name })).status
        const page = await visit(origin + '/')
        Object.assign(seen, { shown: page.shown, ticketsAfter: f.tickets })
        close(page.id)
        delete seen.step
      } catch (error) { seen.error = why(error, seen) } finally { unhold() }
      report.reconnectFirstWait.push(seen)
    }
    assert.deepEqual(report.reconnectFirstWait, [{ ending: 'the host closes', answer: 'HOST_BINDING_CHANGED' }, { ending: 'the authorization is logged out', answer: 'unverified' }]
      .map(ending => ({ ...ending, query: 'HOST_BUSY', drawer: 'refused', tickets: 0, accounts: 0, disconnected: true, accountsAfter: 0, disconnectedAfter: true,
        deviceReconnect: true, reconnected: 'connected', shown: 'device-user', ticketsAfter: 2 })), JSON.stringify(report.reconnectFirstWait))

    // S02-R5: an account record from before a site's disconnect was flagged
    // says what it shows. The managed account a disconnected site kept is
    // cleared by a revocation, and the site stays one the user disconnected, in
    // a host rebuilt on the data and with the authorization back, until the
    // user reconnects it.
    report.olderRecord = {}
    {
      const seen = report.olderRecord
      try {
        const name = 'r5-older-record'
        await keptUnselected(name)
        // The record as an earlier version stored it: with nothing that says the user disconnected the site.
        const file = path.join(data, 'state-' + name, 'accounts-' + digest('public') + '.json')
        const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
        delete stored.records[0][1].declined
        fs.writeFileSync(file, JSON.stringify(stored))
        f = await start(name)
        let row = await profile()
        Object.assign(seen, { firstAccounts: row.accounts.length, firstDisconnected: row.disconnected })
        seen.step = 'the revocation read'
        f.state = 'revoked'
        await service.siteAuth('status', {})
        row = await profile()
        Object.assign(seen, { clearedAccounts: row.accounts.length, clearedDisconnected: row.disconnected })
        // A host rebuilt on the same data, with the authorization back: nothing connects the site by itself.
        seen.step = 'the host rebuilt'
        f = await start(name)
        f.state = 'active'
        const before = f.tickets
        const opened = await refusal(origin + '/')
        close(opened.id)
        const queried = await acquire('example.com.read')
        if (!queried.error) await post({ release: queried.id })
        row = await profile()
        Object.assign(seen, { drawer: opened.refused ? 'refused' : 'opened ' + opened.shown, query: queried.error?.code ?? 'issued', ticketsBeforeReconnect: f.tickets - before,
          accounts: row.accounts.length, disconnected: row.disconnected, deviceReconnect: row.deviceReconnect })
        // Until the user reconnects it from the settings page.
        seen.step = 'the reconnect'
        seen.reconnected = (await service.siteAuth('reconnect_site', { site: site.name })).status
        seen.accountsAfter = (await profile()).accounts.length
        delete seen.step
      } catch (error) { seen.error = why(error, seen) } finally { unhold() }
    }
    assert.deepEqual(report.olderRecord, { firstAccounts: 1, firstDisconnected: true, clearedAccounts: 0, clearedDisconnected: true, drawer: 'refused', query: 'HOST_ACCOUNT_UNAVAILABLE',
      ticketsBeforeReconnect: 0, accounts: 0, disconnected: true, deviceReconnect: true, reconnected: 'connected', accountsAfter: 1 }, JSON.stringify(report.olderRecord))

    // S02-R6: a revocation ends the old binding for good. The first identity
    // opened the site in the drawer and left a marker in the persistent
    // partition of its managed account. A query that reads the revocation, by
    // itself or by joining the settings page's read, is refused: no business
    // request goes out for it, and the old account is not rebuilt for the
    // identity that authorizes next. A query the user makes afterwards is
    // served with a new account in a new partition, which the drawer shows with
    // the same identity; the marker stays in the old partition, and nothing
    // there is cleared.
    report.revokedIsolation = []
    // A marker as a page of a persistent partition sees it: one page of the site is loaded in that partition and closed at once. A marker named by `left` is written there first (S02-R7), by that page alone: nothing of the host is asked for it.
    const markerIn = async (id, key, left) => {
      const reader = new EmbeddedTask({ electron, scope: sdk.scopedBrowserUrl, isCurrent: () => false,
        grant: { profile: 'public', accountId: id, origins: [origin], pageHosts: [origin], tool: 'fixture.marker' } })
      reader.signal = new AbortController().signal
      try {
        await reader.navigate(origin + '/')
        if (left !== undefined) await reader.contents.executeJavaScript('localStorage.setItem(' + JSON.stringify(key) + ',' + JSON.stringify(left) + ')')
        return [await reader.contents.executeJavaScript('document.querySelector("h1").textContent'), await reader.contents.executeJavaScript('localStorage.getItem(' + JSON.stringify(key) + ')')]
      } finally { reader.release() }
    }
    for (const timing of ['the query reads it', 'the settings page reads it first']) {
      const seen = { timing }
      try {
        f = await start('r6-revoked-' + report.revokedIsolation.length, { direct: timing !== 'the query reads it' })
        // The first identity opens the site in the drawer and leaves a marker in the partition of its account.
        const first = await visit(origin + '/')
        assert.equal(first.shown, 'device-user')
        await first.page.executeJavaScript('localStorage.setItem("fixture-marker","left-by-first-identity")')
        const firstAccount = (await profile()).browserProfile
        const firstPartition = partitionOf(firstAccount)
        close(first.id)
        // The authorization was revoked, and the next authorization names another identity. Like the pinned issuer, a grant is refused while the authorization is revoked.
        f.state = 'revoked'
        f.subject = 'other'
        f.revoked = true
        f.statusHold = Promise.withResolvers()
        const joined = Promise.withResolvers()
        f.onSession = grant => { if (grant.toolId === 'example.com.read') joined.resolve() }
        const soFar = { api: counts.api, tickets: f.tickets, entered: f.entered, consents: f.consents, channels: f.channels }
        const reads = f.reads
        // The settings page reads first, and that read waits.
        const refreshed = timing === 'the settings page reads it first' ? service.siteAuth('status', {}) : undefined
        const asking = acquire('example.com.read')
        // The query reads the authorization itself, or joins the settings page's read still waiting: the provider is asked for the site's session right before either.
        if (refreshed) { await joined.promise; assert.equal(f.reads, reads + 1) } else await until(() => f.reads > reads, 'the query asked for the authorization')
        unhold()
        seen.state = (await refreshed)?.device?.state
        const lease = await asking
        // A lease that was issued is used, as the CLI uses it: a business request of it would be counted.
        if (!lease.error) await cliCall(lease, 'example.com.read')
        await post({ release: lease.id })
        await sleep(150)
        let row = await profile()
        Object.assign(seen, { answer: lease.error?.code ?? 'issued', business: counts.api - soFar.api, tickets: f.tickets - soFar.tickets, consents: f.consents - soFar.consents,
          accounts: row.accounts.length, onOld: row.browserProfile === firstAccount, tasks: service.tasks().length })
        // A query the user makes now, with the authorization as the issuer still reports it: the identity that confirms is given an account of its own.
        const next = await read()
        row = await profile()
        Object.assign(seen, { retried: next.body.result.via, sameAccount: row.browserProfile === firstAccount, consentsAfter: f.consents - soFar.consents })
        // The drawer shows that identity, in a partition of its own that never saw the marker.
        const page = await visit(origin + '/')
        Object.assign(seen, { shown: page.shown, samePartition: page.session === firstPartition, markerHere: await page.page.executeJavaScript('localStorage.getItem("fixture-marker")') })
        close(page.id)
        // The old partition keeps its data: the first identity's session and the marker, with nothing of the other identity.
        seen.old = await markerIn(firstAccount, 'fixture-marker')
      } catch (error) { seen.error = why(error, seen) } finally { unhold(); f.onSession = undefined }
      report.revokedIsolation.push(seen)
    }
    // No business request, no ticket and no confirmation for the old query; its account is gone and not rebuilt. One confirmation of the user's own serves the next query in a new account and partition, and the old partition keeps what the first identity left.
    assert.deepEqual(report.revokedIsolation, ['the query reads it', 'the settings page reads it first'].map((timing, n) => ({ timing, state: n ? 'revoked' : undefined,
      answer: 'HOST_BINDING_CHANGED', business: 0, tickets: 0, consents: 0, accounts: 0, onOld: false, tasks: 0,
      retried: 'other', sameAccount: false, consentsAfter: 1, shown: 'other', samePartition: false, markerHere: null, old: ['device-user', 'left-by-first-identity'] })),
      JSON.stringify(report.revokedIsolation))

    // S02-R6: a channel is made for a query while the authorization is valid.
    // What the host reads afterwards counts for every request of that channel
    // the CLI has not sent yet: its first, a later one, and the one between two
    // requests. A request sent already is answered; none follows it, and
    // nothing is asked for again. A read that says the authorization is valid,
    // or one that cannot be made, ends nothing.
    report.dispatch = []
    const invalid = ['none', 'expired', 'revoked', 'disabled', 'missing', 'update']
    for (const [path, state, back, between] of [
      ...['a browser session', 'an audited background read'].flatMap(path => [...invalid.map(state => [path, state, false, false]), [path, 'expired', true, false], [path, 'active', false, false], [path, 'unavailable', false, false]]),
      ['a browser session', 'expired', false, true], ['a browser session', 'none', false, true], ['a browser session', 'active', false, true],
    ]) {
      const seen = { path, state, back, between }
      try {
        f = await start('r6-dispatch-' + report.dispatch.length, { audit: path === 'an audited background read' })
        const soFar = { api: counts.api, who: counts.who, exchange: counts.exchange }
        const lease = await acquire(between ? 'example.com.read2' : 'example.com.read')
        seen.answer = lease.error?.code ?? 'issued'
        // Counted from the channel on: nothing more should be asked for it.
        Object.assign(soFar, { tickets: f.tickets, channels: f.channels })
        // The channel itself asked the site only for the identity: no business request so far.
        seen.identity = [counts.who - soFar.who, counts.exchange - soFar.exchange, counts.api - soFar.api]
        if (!lease.error) {
          // What the CLI ended with: the code of a refusal, or the identity each answered request carried.
          const outcome = body => body.error?.code ?? (Array.isArray(body.result) ? body.result.join('+') : body.result?.via) ?? 'answered'
          if (!between) {
            // The host reads the authorization, and it may be back before the CLI runs. A read that cannot be made says nothing about it.
            f.offline = state === 'unavailable'
            f.state = state
            await service.siteAuth('status', {})
            if (back) { f.state = 'active'; await service.siteAuth('status', {}) }
            f.offline = false
            // The CLI runs with the channel as it was delivered.
            seen.cli = await cliCall(lease, 'example.com.read').then(outcome, error => error.code || String(error).slice(0, 60))
          } else {
            // A command of two business requests, run with the authorization valid. The site holds the answer of the first once it is sent; the host then reads the authorization, and the answer is released.
            const hold = apiHold = Promise.withResolvers()
            const running = cliCall(lease, 'example.com.read2').then(outcome, error => error.code || String(error).slice(0, 60))
            await until(() => counts.api === soFar.api + 1, 'the first business request was sent')
            f.state = state
            await service.siteAuth('status', {})
            hold.resolve()
            seen.cli = await running
          }
          // The caller ends the query as it always does.
          seen.finish = (await post({ finishDevice: lease.id })).error?.code ?? 'ok'
          await post({ release: lease.id })
        }
        await sleep(200)
        Object.assign(seen, { business: counts.api - soFar.api, asked: [f.tickets - soFar.tickets, f.channels - soFar.channels], tasks: service.tasks().length })
        // A query made afterwards, with the authorization valid, is served.
        f.state = 'active'
        const next = await read()
        seen.after = [next.body.result.via, counts.api - soFar.api - seen.business]
      } catch (error) { seen.error = why(error, seen) } finally { unhold(); f.offline = false }
      report.dispatch.push(seen)
    }
    // By path and what the host read: how the CLI's call ended, how the caller's finish ended, and the business requests sent for the channel meanwhile.
    const ended = (path, state, back, between) => {
      const served = ['device-user', 'ok', between ? 2 : 1]
      // Once the host read the authorization as not valid, the channel ended, and an authorization that is back does not revive it.
      if (invalid.includes(state)) return ['HOST_BINDING_CHANGED', 'HOST_BINDING_CHANGED', between ? 1 : 0]
      return served
    }
    // A channel whose account the read cleared is closed with it: the CLI's call cannot reach it, and the caller's finish names no task.
    const closed = ['HOST_UNAVAILABLE', 'HOST_TASK_EXPIRED', 0]
    const expected = ['a browser session', 'an audited background read'].flatMap(path => [...invalid.map(state => [state, false]), ['expired', true], ['active', false], ['unavailable', false]].map(([state, back]) => {
      const [cli, finish, business] = path === 'a browser session' && ['revoked', 'disabled'].includes(state) ? closed : ended(path, state, back, false)
      return { path, state, back, between: false, answer: 'issued', identity: [path === 'a browser session' ? 1 : 0, path === 'a browser session' ? 1 : 0, 0], cli, finish, business, asked: [0, 0], tasks: 0, after: ['device-user', 1] }
    }))
    // Between two requests of one call: the first was sent already and is answered; the second is not sent once the host read the authorization as not valid meanwhile.
    for (const [state, back, cli, finish, business] of [['expired', false, 'HOST_BINDING_CHANGED', 'HOST_BINDING_CHANGED', 1], ['none', false, 'HOST_BINDING_CHANGED', 'HOST_BINDING_CHANGED', 1], ['active', false, 'device-user+device-user', 'ok', 2]]) {
      expected.push({ path: 'a browser session', state, back, between: true, answer: 'issued', identity: [1, 1, 0], cli, finish, business, asked: [0, 0], tasks: 0, after: ['device-user', 1] })
    }
    // Every case, one line each, so that a failure says which case ended how.
    assert.deepEqual(report.dispatch, expected, report.dispatch.map(row => [row.path === 'a browser session' ? 'session' : 'audited', row.state, row.back, row.between ? 'between' : 'first',
      JSON.stringify(row.cli), row.finish, row.business, ...(row.error ? ['ERROR ' + row.error] : [])].join(' | ')).join('\n'))

    // S02-R7: the authorization lapsed and the host read it, which ended the
    // account of the first identity. Then it was proved back, by a confirmation
    // the user makes or outside the application, and the second identity
    // queried through the CLI in an account of its own. Neither asks for a read
    // of a valid state. It lapses again, by the same name as before, and the
    // first to learn of it is the next query, whose ticket the issuer refuses,
    // or the settings page. From the second identity's query on until then no
    // status is read and the settings page is not refreshed: the records are
    // read as stored. The lapse ends everything the recovery made, as the first
    // one did; a query the user makes afterwards is served in an account of its
    // own, and the old partitions keep their markers. An audited background
    // read uses the same authorization and makes no account. For contrast: the
    // settings page read the valid state in between.
    report.secondLapse = []
    // The accounts as stored, read by no status read of the host.
    const accountsOf = label => websiteAccounts(path.join(data, 'state-' + label), 'public').describe(site.name, () => 'unknown')
    // What a call of the CLI ended with: the code of a refusal, or the identity each answered request carried.
    const endedAs = body => body.error?.code ?? (Array.isArray(body.result) ? body.result.join('+') : body.result?.via) ?? 'answered'
    // Tickets asked for and issued, confirmations, channels and requests of the site, as counted when asked.
    const counters = () => ({ api: counts.api, who: counts.who, tickets: f.tickets, entered: f.entered, consents: f.consents, channels: f.channels })
    // Confirmations, tickets asked for and issued, channels and business requests, from one count to a later one.
    const between = (now, then) => ({ consents: now.consents - then.consents, asked: now.entered - then.entered, tickets: now.tickets - then.tickets,
      channels: now.channels - then.channels, business: now.api - then.api })
    const lapses = [
      ['a browser session', 'a confirmation', 'the ticket reports it', 'the same identity'],
      ['a browser session', 'a confirmation', 'the ticket reports it', 'another identity'],
      ['a browser session', 'a confirmation', 'the settings page reads it', 'another identity'],
      ['a browser session', 'a recovery outside the application', 'the ticket reports it', 'the same identity'],
      ['a browser session', 'a recovery outside the application', 'the settings page reads it', 'the same identity'],
      ['an audited background read', 'a confirmation', 'the ticket reports it', 'the same identity'],
      // For contrast: the settings page read the authorization as active in between.
      ['a browser session', 'a confirmation', 'the ticket reports it', 'the same identity', true],
    ]
    for (const [path, recovery, learned, identity, readBetween] of lapses) {
      const managed = path === 'a browser session'
      const seen = { path, recovery, learned, identity, ...(readBetween ? { readBetween } : {}) }
      const label = 'r7-lapse-' + report.secondLapse.length
      try {
        f = await start(label, { direct: true, audit: !managed })
        // The first identity queries through the CLI, and leaves a marker in the partition of its account.
        seen.step = 'the first identity'
        seen.first = (await read()).body.result.via
        let firstAccount, firstPartition
        if (managed) {
          const page = await visit(origin + '/')
          assert.equal(page.shown, 'device-user')
          await page.page.executeJavaScript('localStorage.setItem("fixture-marker","left-by-first-identity")')
          firstAccount = (await profile()).browserProfile
          firstPartition = partitionOf(firstAccount)
          close(page.id)
        }
        // The authorization lapses, which the host reads: the account ends with it.
        seen.step = 'the first lapse'
        f.state = 'revoked'
        f.revoked = true
        const told = await service.siteAuth('status', {})
        Object.assign(seen, { firstState: told.device.state, firstAccounts: told.sites[0].accounts.length })
        // The issuer still refuses tickets. The user's new query is confirmed in the application, or the authorization was made valid outside it: the second identity queries through the CLI.
        seen.step = 'the recovery'
        const before = counters()
        f.subject = 'second'
        if (recovery !== 'a confirmation') { f.state = 'active'; f.revoked = false }
        const second = await read()
        const secondAccount = accountsOf(label).browserProfile
        const recovered = between(counters(), before)
        Object.assign(seen, { recovered: second.body.result.via, recoveryConsents: recovered.consents, recoveryTickets: recovered.tickets, recoveryAccounts: accountsOf(label).accounts.length })
        // A marker is left in the partition of that account by a page of the site alone: nothing of the host is asked for it.
        if (managed) await markerIn(secondAccount, 'fixture-marker', 'left-by-second-identity')
        if (readBetween) await service.siteAuth('status', {})
        // It lapses again, by the same name. The next authorization names the same identity, or another one.
        seen.step = 'learning of the second lapse'
        f.state = 'revoked'
        f.revoked = true
        if (identity === 'another identity') f.subject = 'third'
        const from = counters()
        if (learned === 'the ticket reports it') {
          const refused = await acquire('example.com.read')
          seen.answer = refused.error?.code ?? 'issued'
          // A lease that was issued is used, as the CLI uses it: a business request of it is counted.
          if (!refused.error) { await cliCall(refused, 'example.com.read'); await post({ release: refused.id }) }
        } else {
          const refreshed = await service.siteAuth('status', {})
          Object.assign(seen, { answer: refreshed.device.state, reported: refreshed.sites[0].accounts.length })
        }
        await sleep(150)
        const left = accountsOf(label)
        Object.assign(seen, between(counters(), from), { accounts: left.accounts.length, onSecond: managed ? left.browserProfile === secondAccount : null, tasks: service.tasks().length })
        // A query the user makes now: one confirmation, an account of its own and a partition that never saw a marker; the drawer shows the identity the CLI carried. Both old partitions keep their markers.
        seen.step = 'the query made afterwards'
        const next = await acquire('example.com.read')
        // A lease that was issued is used, as the CLI uses it.
        seen.after = next.error?.code ?? (await cliCall(next, 'example.com.read').then(endedAs, error => error.code || String(error).slice(0, 60)))
        await post({ release: next.id })
        Object.assign(seen, { afterConsents: f.consents - from.consents, accountsAfter: accountsOf(label).accounts.length })
        if (managed) {
          const page = await visit(origin + '/')
          Object.assign(seen, { shown: page.refused ? 'refused' : page.shown, samePartition: [firstPartition, partitionOf(secondAccount)].includes(page.session),
            markerHere: page.page ? await page.page.executeJavaScript('localStorage.getItem("fixture-marker")') : null })
          close(page.id)
          seen.old = await markerIn(firstAccount, 'fixture-marker')
          seen.second = await markerIn(secondAccount, 'fixture-marker')
        }
      } catch (error) { seen.error = why(error, seen) } finally { unhold() }
      delete seen.step
      report.secondLapse.push(seen)
    }
    // The second lapse ends the query that learned of it: one ticket asked for and refused, none issued, no confirmation, no channel and no business request; or the settings page reports it, with the account gone already. Either way the recovery's account is gone. The query made afterwards is renewed by one confirmation and served in an account of its own; the old partitions keep their markers, and nothing of the later identity is in them.
    const lapse = ([path, recovery, learned, identity, readBetween]) => {
      const managed = path === 'a browser session', later = identity === 'another identity' ? 'third' : 'second'
      return { path, recovery, learned, identity, ...(readBetween ? { readBetween } : {}),
        first: 'device-user', firstState: 'revoked', firstAccounts: 0,
        recovered: 'second', recoveryConsents: recovery === 'a confirmation' ? 1 : 0, recoveryTickets: 1, recoveryAccounts: managed ? 1 : 0,
        ...(learned === 'the ticket reports it' ? { answer: 'HOST_BINDING_CHANGED' } : { answer: 'revoked', reported: 0 }),
        consents: 0, asked: learned === 'the ticket reports it' ? 1 : 0, tickets: 0, channels: 0, business: 0, accounts: 0, onSecond: managed ? false : null, tasks: 0,
        after: later, afterConsents: 1, accountsAfter: managed ? 1 : 0,
        ...(managed ? { shown: later, samePartition: false, markerHere: null, old: ['device-user', 'left-by-first-identity'], second: ['anonymous', 'left-by-second-identity'] } : {}) }
    }
    // Every case, one line each, so that a failure says which case ended how.
    assert.deepEqual(report.secondLapse, lapses.map(lapse), report.secondLapse.map(row => [row.path === 'a browser session' ? 'session' : 'audited',
      row.recovery === 'a confirmation' ? 'confirmed' : 'outside', row.learned === 'the ticket reports it' ? 'ticket' : 'settings', row.identity === 'another identity' ? 'other' : 'same',
      row.readBetween ? 'active read' : 'no read', row.error ? 'ERROR ' + row.error : JSON.stringify(Object.fromEntries(Object.entries(row)
        .filter(([key]) => !['path', 'recovery', 'learned', 'identity', 'readBetween', 'error'].includes(key))))].join(' | ')).join('\n'))

    // S02-R7: the device was disabled once and the host read it; it answers
    // tickets again, and a query gets its channel, with no business request of
    // it yet. Disabled again, another query's refused ticket reports it, or the
    // settings page reads it. The channel delivered before is used before any
    // read since, through the CLI, and finished as its caller finishes it: it
    // sends nothing, the finish is refused and no task is left. For contrast:
    // disabled once only, and a read of the valid state in between.
    report.disabledAgain = []
    const disables = [
      ['a browser session', 'disabled before', 'the ticket reports it'], ['a browser session', 'disabled before', 'the settings page reads it'],
      ['an audited background read', 'disabled before', 'the ticket reports it'],
      // For contrast: disabled once only, and disabled again after the settings page read the valid state in between.
      ['a browser session', 'not disabled before', 'the ticket reports it'], ['a browser session', 'disabled before, the valid state read in between', 'the ticket reports it'],
    ]
    for (const [path, before, learned] of disables) {
      const seen = { path, before, learned }
      try {
        f = await start('r7-disabled-' + report.disabledAgain.length, { direct: true, audit: path !== 'a browser session' })
        // Disabled once before, which the host reads; it answers tickets again since.
        seen.step = 'the first disable'
        f.state = before === 'not disabled before' ? 'active' : 'disabled'
        f.disabled = before !== 'not disabled before'
        seen.firstState = (await service.siteAuth('status', {})).device.state
        f.state = 'active'
        f.disabled = false
        if (before.endsWith('in between')) await service.siteAuth('status', {})
        // A query gets its channel. Of the site, the channel asked for the identity alone: no business request so far.
        seen.step = 'the channel'
        const delivering = counters()
        const lease = await acquire('example.com.read')
        seen.answer = lease.error?.code ?? 'issued'
        const soFar = counters()
        seen.identity = [counts.who - delivering.who, counts.api - delivering.api]
        // Disabled again, or the first time. Another query's ticket reports it, or the settings page reads it.
        seen.step = 'learning of it'
        f.state = 'disabled'
        f.disabled = true
        seen.found = learned === 'the ticket reports it' ? (await acquire('example.com.read')).error?.code ?? 'issued' : (await service.siteAuth('status', {})).device.state
        // The tasks the channel is still held in.
        seen.held = service.tasks().length
        // The channel delivered before, used as the CLI uses it and finished as its caller finishes it, with no read since.
        seen.step = 'the channel delivered before'
        seen.cli = await cliCall(lease, 'example.com.read').then(endedAs, error => error.code || String(error).slice(0, 60))
        seen.finish = (await post({ finishDevice: lease.id })).error?.code ?? 'ok'
        await post({ release: lease.id })
        await sleep(200)
        Object.assign(seen, between(counters(), soFar), { tasks: service.tasks().length, accounts: (await profile()).accounts.length })
      } catch (error) { seen.error = why(error, seen) } finally { unhold() }
      delete seen.step
      report.disabledAgain.push(seen)
    }
    // The query that learned of it is refused by the issuer, or the settings page reports it. A channel of a browser session is closed with the account the lapse ended: no task holds it, the CLI's call cannot reach it and the finish names no task. An audited read has no account: its channel is kept until it is released, and the call and the finish are refused. Either way nothing is sent, and one ticket is asked for and refused by the query that learned of it.
    const disable = ([path, before, learned]) => {
      const [cli, finish, held] = path === 'a browser session' ? ['HOST_UNAVAILABLE', 'HOST_TASK_EXPIRED', 0] : ['HOST_BINDING_CHANGED', 'HOST_BINDING_CHANGED', 1]
      return { path, before, learned, found: learned === 'the ticket reports it' ? 'HOST_DEVICE_DISABLED' : 'disabled', firstState: before === 'not disabled before' ? 'active' : 'disabled',
        answer: 'issued', identity: [path === 'a browser session' ? 1 : 0, 0], held, cli, finish, consents: 0, asked: learned === 'the ticket reports it' ? 1 : 0, tickets: 0, channels: 0,
        business: 0, tasks: 0, accounts: 0 }
    }
    assert.deepEqual(report.disabledAgain, disables.map(disable), report.disabledAgain.map(row => [row.path === 'a browser session' ? 'session' : 'audited', row.before,
      row.learned === 'the ticket reports it' ? 'ticket' : 'settings', row.error ? 'ERROR ' + row.error : JSON.stringify(Object.fromEntries(Object.entries(row)
        .filter(([key]) => !['path', 'before', 'learned', 'error'].includes(key))))].join(' | ')).join('\n'))
    // Eleven login pages more than before: the accounts the user adds at the end, one on each site; eight for the
    // accounts the S02-R4 blocks add; one for the account the S02-R5 block adds. The other manual sign-ins are made in
    // the pages themselves.
    assert.equal(counts.login, earlierLogins + 11)
    assert.equal(service.tasks().length, 0)
    console.log(JSON.stringify({ success: true, electron: process.versions.electron, ...report, counts }))
  } finally {
    drawer?.close()
    service?.close()
    win?.destroy()
    for (const local of [server, alone, alone6]) { local.closeAllConnections(); local.close() }
  }
}

main().then(() => app.exit(0), error => { console.error(error.stack); app.exit(1) })
