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
const counts = { who: 0, api: 0, exchange: 0, bridge: 0, login: 0, page: 0 }
// API requests per signed-in name: which identity a query really carried.
// Page loads are not counted; the host's own exchange page loads one too.
const seen = new Map()
const server = createServer((req, res) => {
  const cookie = req.headers.cookie || ''
  const value = name => cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'))?.[1]
  const site = value('site'), login = value('login'), manual = value('manual') ? 'manual' : ''
  const userOf = () => site || manual || 'anonymous'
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
    res.end(JSON.stringify({ user: userOf() === 'anonymous' ? null : userOf(), via: userOf() }))
  } else if (req.url === '/api') {
    counts.api++
    res.setHeader('Content-Type', 'application/json')
    seen.set(userOf(), (seen.get(userOf()) || 0) + 1)
    res.end(JSON.stringify({ logged_in: userOf() !== 'anonymous', value: '0042' }))
  } else if (req.url === '/login') {
    counts.login++
    res.setHeader('Content-Type', 'text/html')
    // A manual sign-in, as a user would do it on the real page.
    res.end('<button id="ok" onclick="document.cookie=\'manual=yes; Path=/; SameSite=Lax\'">Sign in</button>')
  } else {
    counts.page++
    res.setHeader('Content-Type', 'text/html')
    // The page names the signed-in subject, as the drawer will show it.
    res.end('<title>Fixture</title><h1>' + userOf() + '</h1>')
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
    homepage_url: origin + '/', auth: { login_url: origin + '/login', check: { cookies: { url: origin + '/', all: ['manual'] } } },
    commands: Object.keys(commands).map(id => ({
      id, description: id, runtime: 'extension', safety: id === 'write' ? 'write' : 'read', module: 'extension/commands/' + id + '.js',
      schema: { type: 'object', properties: {} }, execution: { type: 'api', runtime: 'background' },
    })) }
  const sites = new Map([[site.name, site]])
  installAdapter({ files: new Map([['manifest.json', JSON.stringify(site)], ...site.commands.map(command => [
    command.module, '__webcliRegisterCommand(' + JSON.stringify(command.id) + ',' + commands[command.id] + ')',
  ])]), origin: { kind: 'local' } })
  // What the drawer host was told. It only carries layout and state, never a cookie.
  const messages = []
  let service, drawer, used, win
  const start = async (name, options = {}) => {
    service?.close()
    drawer?.close()
    win?.destroy()
    sticky = false
    // One drawer host per service, as in the application.
    win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
    const send = win.webContents.send.bind(win.webContents)
    win.webContents.send = (...args) => { messages.push(JSON.stringify(args)); return send(...args) }
    await win.loadURL('data:text/html,<body></body>')
    const f = { state: 'active', reject: false, subject: 'device-user', bridge: false, consents: 0, logouts: 0, response: 0, tickets: 0,
      partitions: [], ...options }
    service = await createDesktopBrowserService({
      electron: { BaseWindow: electron.BaseWindow, WebContentsView: electron.WebContentsView,
        session: { fromPartition: partition => { f.partitions.push(partition); return electron.session.fromPartition(partition) } },
        dialog: { showMessageBox: async () => ({ response: f.response }) } },
      // The session a task really ran on, to compare it with the one a drawer shows.
      sdk: { ...sdk, createBrowserHost(options) { used = options.driver.session; return sdk.createBrowserHost(options) } },
      userFilesDir: user, mode: () => 'embedded', stateDir: path.join(data, 'state-' + name), sites, deviceBrowser: f.switch !== false,
      identity: f.provider === false ? null : {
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
                // Like the pinned issuer: a page without a signed-in user reads as expired.
                if (!user) throw Object.assign(Error('anonymous'), { code: 'HOST_DEVICE_EXPIRED' })
                if (f.reject) return undefined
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
    try { return { lease, body: await cliCall(lease, tool) } } finally { await post({ release: lease.id }) }
  }
  const profile = async () => (await service.siteAuth('status', {})).sites[0]
  const close = id => drawer.command({ action: 'close', sessionId: '', id })
  // Opens the drawer on a page of the site and reports what it shows, or why the
  // host refused to hand over an account.
  const visit = async (url, hold) => {
    const id = randomUUID()
    const first = messages.length
    drawer.command({ action: 'open', sessionId: '', id })
    assert.equal(drawer.command({ action: 'navigate', sessionId: '', id, value: url }), true)
    let page
    for (let n = 0; n < 300 && !page; n++) {
      await sleep(40)
      const refused = messages.slice(first).find(m => /"message":"[^"]/.test(m))
      if (refused) return { id, refused: JSON.parse(refused)[1].message }
      const contents = win.contentView.children.at(-1)?.webContents
      if (contents && contents !== win.webContents && contents.getURL().startsWith(url) && !contents.isLoadingMainFrame()) page = contents
    }
    assert.ok(page, 'drawer page')
    if (hold) await hold(page)
    return { id, page, session: page.session, shown: await page.executeJavaScript('document.querySelector("h1").textContent'),
      cookies: (await page.session.cookies.get({ url: origin + '/' })).map(c => c.name).sort() }
  }
  const report = {}
  try {
    assert.equal(webContents.getAllWebContents().length, 0)
    // R1: one seeded session per task through the site exchange, never a login page.
    let f = await start('r1')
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
    report.browseFirst = []
    for (const state of ['closed', 'collapsed', 'open']) {
      f = await start('browse-' + state)
      const anonymous = await visit(origin + '/')
      assert.equal(anonymous.shown, 'anonymous')
      assert.deepEqual(anonymous.cookies, [])
      if (state === 'closed') close(anonymous.id)
      // Collapsing only hides the view, as the renderer does; the page stays bound.
      if (state === 'collapsed') drawer.command({ action: 'layout', sessionId: '', id: anonymous.id, value: null })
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
    f = await start('browse-signed-in')
    const manual = await visit(origin + '/', page => page.executeJavaScript('document.cookie="manual=yes; Path=/"'))
    assert.equal(manual.shown, 'anonymous')
    assert.ok(manual.cookies.includes('manual'))
    close(manual.id)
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
    f = await start('browse-selected')
    const chosen = await visit(origin + '/')
    close(chosen.id)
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
    assert.equal(counts.login, 2)
    assert.equal(service.tasks().length, 0)
    console.log(JSON.stringify({ success: true, electron: process.versions.electron, ...report, counts }))
  } finally {
    drawer?.close()
    service?.close()
    win?.destroy()
    server.closeAllConnections()
    server.close()
  }
}

main().then(() => app.exit(0), error => { console.error(error.stack); app.exit(1) })
