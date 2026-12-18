// Launch with Electron. The host installs a device login state into one task
// partition. Chromium carries it through the site's own exchange, shares the
// verified session with the manual drawer and ends it on logout or revocation.
// All HTTP, Adapter and Chromium state is local to this fixture. Only
// booleans, counts and synthetic names are reported.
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
const counts = { who: 0, api: 0, exchange: 0, bridge: 0, login: 0, page: 0 }
const server = createServer((req, res) => {
  const cookie = req.headers.cookie || ''
  const value = name => cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'))?.[1]
  const site = value('site'), login = value('login')
  if (req.url === '/exchange') {
    counts.exchange++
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
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ user: site || null, via: site }))
  } else if (req.url === '/api') {
    counts.api++
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ logged_in: !!site, value: '0042' }))
  } else if (req.url === '/login') {
    counts.login++
    res.setHeader('Content-Type', 'text/html')
    res.end('<h1>Sign in</h1>')
  } else {
    counts.page++
    res.setHeader('Content-Type', 'text/html')
    // The page names the signed-in subject, as the drawer will show it.
    res.end('<title>Fixture</title><h1>' + (site || 'anonymous') + '</h1>')
  }
})

async function main() {
  await app.whenReady()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  const sdk = await load('webcli/browser-host.js')
  const { installAdapter } = await load('webcli/adapter-install-store.js')
  const { createDesktopBrowserService } = await load('weworker/electron/browser-service.js')
  const { createBrowserDrawer } = await load('weworker/electron/browser-drawer.js')
  const commands = {
    read: 'async()=>window.__webmcpWecliRuntime.fetchJson(' + JSON.stringify(origin + '/api') + ')',
    lookup: 'async()=>{const r=await window.__webmcpWecliRuntime.requestPrivileged("cookies_get",{url:' + JSON.stringify(origin + '/') + ',names:["login","site"]});return {hidden:r.cookies.length===0}}',
    write: 'async()=>window.__webmcpWecliRuntime.fetchJson(' + JSON.stringify(origin + '/api') + ')',
  }
  const site = { schema_version: 2, name: 'example.com', version: '1.0.0', description: 'Local fixture', match: ['127.0.0.1'],
    homepage_url: origin + '/', auth: { login_url: origin + '/login' },
    commands: Object.keys(commands).map(id => ({
      id, description: id, runtime: 'extension', safety: id === 'write' ? 'write' : 'read', module: 'extension/commands/' + id + '.js',
      schema: { type: 'object', properties: {} }, execution: { type: 'api', runtime: 'background' },
    })) }
  const sites = new Map([[site.name, site]])
  installAdapter({ files: new Map([['manifest.json', JSON.stringify(site)], ...site.commands.map(command => [
    command.module, '__webcliRegisterCommand(' + JSON.stringify(command.id) + ',' + commands[command.id] + ')',
  ])]), origin: { kind: 'local' } })
  // The drawer host only carries layout and state; it never sees a cookie.
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  const messages = []
  const send = win.webContents.send.bind(win.webContents)
  win.webContents.send = (...args) => { messages.push(JSON.stringify(args)); return send(...args) }
  await win.loadURL('data:text/html,<body></body>')
  let service, drawer
  const open = async (name, options = {}) => {
    service?.close()
    drawer?.close()
    sticky = false
    const f = { state: 'active', reject: false, subject: 'device-user', bridge: false, consents: 0, logouts: 0, response: 0, tickets: 0,
      partitions: [], ...options }
    service = await createDesktopBrowserService({
      electron: { BaseWindow: electron.BaseWindow, WebContentsView: electron.WebContentsView,
        session: { fromPartition: partition => { f.partitions.push(partition); return electron.session.fromPartition(partition) } },
        dialog: { showMessageBox: async () => ({ response: f.response }) } },
      sdk, userFilesDir: user, mode: () => 'embedded', stateDir: path.join(data, 'state-' + name), sites, deviceBrowser: true,
      identity: {
        status: async () => f.state, fingerprint: async () => '0123456789abcdef', independent: () => false,
        authorize: async () => { f.consents++; f.state = 'active' },
        logout: async () => { f.logouts++; f.state = 'revoked' },
        browserSession: () => ({
          async open() {
            f.tickets++
            // Like the pinned issuer's reader: the site must name the user of this ticket.
            return { cookies: [{ url: origin + '/', name: 'login', value: f.subject, path: '/' }], names: ['login'], share: true,
              async establish({ navigate }) { await navigate(origin + (f.bridge ? '/bridge' : '/exchange')) },
              async verify(request) {
                const { user } = JSON.parse((await request(origin + '/who', {})).body)
                if (f.reject || !user) return undefined
                if (user !== f.subject) throw Object.assign(Error('identity'), { code: 'HOST_IDENTITY_MISMATCH' })
                return user
              } }
          },
        }),
      },
    })
    service.select('first')
    drawer = createBrowserDrawer(electron, win, () => sites, (url, changed) => service.bindDrawer(url, changed))
    return f
  }
  const post = async payload => {
    const response = await fetch(service.backendEnv.WEBCLI_DESKTOP_ENDPOINT, {
      method: 'POST', body: JSON.stringify(payload),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + service.backendEnv.WEBCLI_DESKTOP_TOKEN },
    })
    return response.json()
  }
  const acquire = (tool, extra = {}) => post({ sessionId: 'first', taskId: randomUUID(), tool, toolId: tool, args: {}, origins: [origin],
    runner: 'background', write: false, ...extra })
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
    try { return { lease, body: await cliCall(lease, tool) } } finally { if (lease.id) await post({ release: lease.id }) }
  }
  const profile = async () => (await service.siteAuth('status', {})).sites[0]
  const browse = async url => {
    const id = randomUUID()
    drawer.command({ action: 'open', sessionId: '', id })
    assert.equal(drawer.command({ action: 'navigate', sessionId: '', id, value: url }), true)
    let page
    for (let n = 0; n < 150 && !page; n++) {
      await sleep(40)
      page = webContents.getAllWebContents().find(c => c.getURL().startsWith(url) && !c.isLoadingMainFrame())
    }
    assert.ok(page, 'drawer page')
    return { id, page, shown: await page.executeJavaScript('document.querySelector("h1").textContent'),
      cookies: (await page.session.cookies.get({ url: origin + '/' })).map(c => c.name).sort() }
  }
  const report = {}
  try {
    assert.equal(webContents.getAllWebContents().length, 1)
    // R1: one seeded session per task through the site exchange, never a login page.
    let f = await open('r1')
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
    const rejected = await acquire('example.com.read')
    assert.equal(rejected.error?.code, 'HOST_DEVICE_UNVERIFIED')
    // A transient failure neither pauses nor replaces the verified session.
    assert.ok((await profile()).browserProfile)
    f.reject = false
    assert.equal((await read()).body.result.logged_in, true)
    f = await open('bridge', { bridge: true })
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

    // R2 first failure: a declined candidate shares nothing; the drawer opens an anonymous account.
    f = await open('first-failure', { reject: true })
    const before = { ...counts }
    assert.equal((await acquire('example.com.read')).error?.code, 'HOST_DEVICE_UNVERIFIED')
    const declined = f.partitions.at(-1)
    const anonymous = await browse(origin + '/')
    assert.equal(anonymous.shown, 'anonymous')
    assert.deepEqual(anonymous.cookies, [])
    assert.notEqual(f.partitions.at(-1), declined)
    assert.equal((await profile()).accounts.length, 1)
    drawer.command({ action: 'close', sessionId: '', id: anonymous.id })
    // The independent account wins: no device state is mixed into it.
    f.reject = false
    const later = await acquire('example.com.read')
    assert.equal(later.deviceRead, undefined, JSON.stringify(later))
    await post({ release: later.id })
    assert.equal(f.tickets, 1)
    report.firstFailure = { declined: true, drawerAnonymous: true, accountIndependent: true, tickets: f.tickets }

    // R2 share: query → drawer → query under one verified identity, no login page.
    f = await open('share')
    const start = { ...counts }
    const query1 = await read()
    assert.equal(query1.body.result.logged_in, true)
    assert.deepEqual((await read('example.com.lookup')).body.result, { hidden: true })
    report.shareQuery = { tickets: f.tickets, accountManaged: Boolean(await profile().then(p => p.browserProfile)) }
    const manual = await browse(origin + '/')
    assert.equal(manual.shown, 'device-user')
    assert.deepEqual(manual.cookies, ['login', 'site'])
    assert.equal(JSON.stringify(messages).includes('device'), false)
    assert.equal(JSON.stringify(messages).includes('session'), false)
    drawer.command({ action: 'close', sessionId: '', id: manual.id })
    await sleep(100)
    const ticketsBefore = f.tickets
    const query2 = await read()
    assert.equal(query2.body.result?.logged_in, true, JSON.stringify(query2.body))
    assert.ok(f.tickets > ticketsBefore)
    assert.equal((await read('example.com.lookup')).body.result.hidden, true)
    assert.equal((await acquire('example.com.write', { write: true, writeAuthorized: true })).error?.code, 'HOST_LOGIN_UNAVAILABLE')
    assert.equal(counts.login, start.login)
    assert.equal(service.tasks().length, 0)
    assert.equal(webContents.getAllWebContents().length, 1)
    const shared = await profile()
    report.share = { drawerIdentity: manual.shown === 'device-user', rechecked: f.tickets - ticketsBefore,
      accountKept: Boolean(shared.browserProfile), writeBlocked: true }

    // R2 logout: a cancelled logout keeps the session; a confirmed one retires the drawer and forgets it.
    const openDrawer = await browse(origin + '/')
    assert.equal(openDrawer.shown, 'device-user')
    f.response = 0
    assert.deepEqual(await service.siteAuth('logout_device', {}), { ok: true, cancelled: true })
    assert.equal((await profile()).browserProfile, shared.browserProfile)
    f.response = 1
    assert.deepEqual(await service.siteAuth('logout_device', {}), { ok: true })
    assert.equal((await profile()).browserProfile, undefined)
    await sleep(150)
    const retired = webContents.getAllWebContents().find(c => c !== win.webContents)
    assert.ok(retired && !retired.getURL().startsWith(origin))
    assert.deepEqual(await retired.session.cookies.get({ url: origin + '/' }), [])
    drawer.command({ action: 'close', sessionId: '', id: openDrawer.id })
    const freshTickets = f.tickets
    const afterLogout = await read()
    assert.equal(afterLogout.body.result.logged_in, true)
    assert.equal(f.consents, 1)
    assert.ok(f.tickets > freshTickets)
    assert.notEqual(f.partitions.at(-1), f.partitions[0])
    const reauthorized = await profile()
    assert.ok(reauthorized.browserProfile)
    // R2 revocation seen by the passive status ends the shared session too.
    f.state = 'revoked'
    await service.siteAuth('status', {})
    assert.equal((await profile()).browserProfile, undefined)
    report.logout = { cancelledKept: true, confirmedRetiredDrawer: true, reauthorized: true, revokedByStatus: true }

    // R2 conflict and restart: another identity pauses reuse; a restart rechecks the kept session.
    f = await open('conflict')
    assert.equal((await read()).body.result.logged_in, true)
    let bound = (await profile()).browserProfile
    // The site kept the first user's session while the ticket names another user.
    sticky = true
    f.subject = 'other'
    assert.equal((await acquire('example.com.read')).error?.code, 'HOST_IDENTITY_MISMATCH')
    assert.equal((await acquire('example.com.read')).error?.code, 'HOST_ACCOUNT_UNAVAILABLE')
    assert.throws(() => service.bindDrawer(new URL(origin + '/'), () => {}), { code: 'HOST_ACCOUNT_UNAVAILABLE' })
    assert.equal((await profile()).browserProfile, bound)
    f.subject = 'device-user'
    assert.equal((await service.siteAuth('disconnect', { site: site.name, browserProfile: bound })).status, 'disconnected')
    // The site follows the new ticket: its session is no longer the one the host verified.
    assert.equal((await read()).body.result.logged_in, true)
    bound = (await profile()).browserProfile
    const firstPartition = f.partitions.at(-1)
    f.subject = 'other'
    assert.equal((await acquire('example.com.read')).error?.code, 'HOST_IDENTITY_MISMATCH')
    assert.equal((await acquire('example.com.read')).error?.code, 'HOST_ACCOUNT_UNAVAILABLE')
    assert.throws(() => service.bindDrawer(new URL(origin + '/'), () => {}), { code: 'HOST_ACCOUNT_UNAVAILABLE' })
    f.subject = 'device-user'
    assert.equal((await service.siteAuth('disconnect', { site: site.name, browserProfile: bound })).status, 'disconnected')
    assert.equal((await read()).body.result.logged_in, true)
    assert.notEqual(f.partitions.at(-1), firstPartition)
    assert.notEqual((await profile()).browserProfile, bound)
    const kept = (await profile()).browserProfile
    const keptPartition = f.partitions.at(-1)
    const restartTickets = f.tickets
    f = await open('conflict')
    assert.equal((await profile()).browserProfile, kept)
    const restarted = await read()
    assert.equal(restarted.body.result.logged_in, true)
    assert.equal(f.tickets, 1)
    assert.equal(f.partitions.at(-1), keptPartition)
    assert.equal((await service.siteAuth('status', {})).sites[0].accounts.length, 1)
    report.conflictRestart = { refusedPaused: true, replacedPaused: true, disconnectRestarts: true, restartRechecked: true,
      ticketsBefore: restartTickets }
    assert.equal(counts.login, 0)
    assert.equal(service.tasks().length, 0)
    console.log(JSON.stringify({ success: true, electron: process.versions.electron, ...report, counts }))
  } finally {
    drawer?.close()
    service?.close()
    server.closeAllConnections()
    server.close()
  }
}

main().then(() => app.exit(0), error => { console.error(error.stack); app.exit(1) })
