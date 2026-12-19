// Run with Node. Two Electron processes share one test data directory and one
// loopback site whose session outlives them. The first proves a device session,
// leaves the site's session in the managed partition and exits. The second
// navigates the manual drawer first, before any settings page or query. Only a
// proved identity may load: a revoked, unavailable or switched-off device never
// shows the old one, and a valid authorization recovers silently. A managed
// account the user disconnects, in a process of its own, is not connected again
// by the next cold start either, until the user reconnects the site from the
// settings page. A page browsed anonymously, in a process of its own, is signed
// in when the next one opens the link with a valid authorization. A site that
// keeps an unselected managed account after the user disconnected another one
// stays one the user disconnected when the next process, finding the
// authorization revoked, forgets that managed account; so does one whose
// record an earlier version stored, with nothing that says the user
// disconnected the site (S02-R5). A request to reconnect a site whose first
// read of the authorization was still waiting when the host closed, or when a
// confirmed logout ended the authorization, connects nothing: the next process
// finds the site as the user left it. A revocation that a query reads in a
// process of its own ends that query and the old binding: the account of the
// first identity is not rebuilt for the identity that authorizes next, and the
// next process finds no account of the old one, a marker left in the old
// partition still there, and a new query served in an account of its own
// (S02-R6). Synthetic identities only; only booleans, counts and synthetic
// names are reported.
//   node weworker/electron/__tests__/browser-fixture/device-restart.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { createServer } = require('node:http')
const { setTimeout: delay } = require('node:timers/promises')
const { promisify } = require('node:util')
const desktop = path.resolve(__dirname, '../../..')
const stages = ['seed', 'disconnect', 'browse', 'revoked', 'active', 'off', 'unavailable', 'disconnected-drawer', 'disconnected-query', 'keep-unselected', 'keep-unselected-older', 'wait-then-close', 'wait-then-logout', 'kept-disconnected', 'older-kept-disconnected', 'after-wait-close', 'after-wait-logout', 'reconnect', 'reopen',
  // S02-R6: a revocation a query reads in a process of its own, then the next process.
  'revoke-then-query', 'revoked-isolation']
// What a page of the first identity leaves in the partition of its account.
const marker = ['fixture-marker', 'left-by-first-identity']

// The site: its exchange follows the ticket of the partition that asks, and the
// session it sets survives the process. Requests are counted per signed-in name.
async function site() {
  const seen = new Map()
  const server = createServer((req, res) => {
    const value = name => (req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'))?.[1]
    const user = value('site')
    if (user) seen.set(user, (seen.get(user) || 0) + 1)
    if (req.url === '/exchange') {
      const login = value('login')
      if (!login) return res.writeHead(302, { Location: '/login' }).end()
      res.writeHead(302, { Location: '/', 'Set-Cookie': 'site=' + login + '; Path=/; HttpOnly; Max-Age=3600' }).end()
    } else if (req.url === '/who') {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ user: user || null }))
    } else if (req.url === '/api') {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ logged_in: !!user, value: '0042' }))
    } else {
      res.setHeader('Content-Type', 'text/html')
      res.end('<title>Fixture</title><h1>' + (user || 'anonymous') + '</h1>')
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { seen, origin: 'http://127.0.0.1:' + server.address().port,
    close() { server.closeAllConnections(); server.close() } }
}

async function launch() {
  // What the second process may show and keep, by the state of the device.
  const expected = {
    revoked: { shown: null, refused: true, tickets: 0, accounts: 0, kept: false },
    off: { shown: 'anonymous', refused: false, tickets: 0, accounts: 1, kept: false },
    unavailable: { shown: null, refused: true, tickets: 0, accounts: 1, kept: true },
    active: { shown: 'device-user', refused: false, tickets: 1, accounts: 1, kept: true },
    // The user disconnected the last managed account in a process of its own.
    // The next one starts cold: the drawer first, or a query first.
    'disconnected-drawer': { shown: null, refused: true, tickets: 0, accounts: 0, kept: false, query: null },
    'disconnected-query': { shown: null, refused: true, tickets: 0, accounts: 0, kept: false, query: 'HOST_ACCOUNT_UNAVAILABLE' },
    // The site keeps an unselected managed account after the user disconnected an independent one, in a process of its own. The next one starts
    // cold with the authorization revoked: the status read forgets that managed account, and the site stays one the user disconnected. The drawer
    // first, then a query, neither connects it with the authorization back; the user's reconnect from the settings page publishes a new account,
    // which the drawer then shows (one ticket for the reconnect, one for that open).
    'kept-disconnected': { shown: 'device-user', refused: true, tickets: 2, accounts: 1, kept: false, query: 'HOST_ACCOUNT_UNAVAILABLE', reconnect: 'connected',
      extra: { disconnectedAfterRevocation: true, ticketsBeforeReconnect: 0 } },
    // The same, and the next one is asked by the user to reconnect the site: the status says disconnected, the reconnect publishes a new account, and the drawer and a query use it.
    reconnect: { shown: 'device-user', refused: false, tickets: 3, accounts: 1, kept: false, query: 'issued', reconnect: 'connected' },
    // The same as kept-disconnected, from a record an earlier version stored: with nothing that says the user disconnected the site.
    'older-kept-disconnected': { shown: 'device-user', refused: true, tickets: 2, accounts: 1, kept: false, query: 'HOST_ACCOUNT_UNAVAILABLE', reconnect: 'connected',
      extra: { disconnectedAfterRevocation: true, ticketsBeforeReconnect: 0 } },
    // A reconnect asked in a process of its own, whose first read of the authorization was still waiting when the host closed, or when a confirmed logout ended the authorization and the authorization became valid again.
    // The next one starts cold, the drawer first: nothing was published for that request.
    'after-wait-close': { shown: null, refused: true, tickets: 0, accounts: 0, kept: false },
    'after-wait-logout': { shown: null, refused: true, tickets: 0, accounts: 0, kept: false },
    // A page browsed anonymously in a process of its own. The next one starts with a valid authorization and navigates the drawer first: the page is asked without a ticket, then signed in.
    reopen: { shown: 'device-user', refused: false, tickets: 1, accounts: 1, kept: false, probed: 1 },
    // The first identity's account, with a marker in its partition, and a query of a process of its own that read the revocation. The next one starts cold with the authorization still revoked: no account of the old one, a query the user makes now renewed by one confirmation in an account of its own, which the drawer shows in a partition that never saw the marker; the old partition keeps its data.
    'revoked-isolation': { shown: 'other', refused: false, tickets: 2, accounts: 1, kept: false, query: 'issued', consents: 1,
      extra: { accountsBefore: 0, samePartition: false, markerHere: null, oldShown: 'device-user', oldMarker: marker[1] } },
  }
  const results = []
  for (const [stage, want] of Object.entries(expected)) {
    // A data directory of its own for every pair of processes.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'device-restart-'))
    const env = { ...process.env }
    for (const key of Object.keys(env)) if (/^(?:WEBCLI_|WEWORKER_|ELECTRON_|NODE_OPTIONS|NODE_PATH)/i.test(key)) delete env[key]
    Object.assign(env, { HOME: home, USERPROFILE: home, WEWORKER_METRICS_TEST_BUILD: '1', WEWORKER_DISABLE_LOGIN_ITEM: '1',
      WEBCLI_METRICS_UPLOAD: 'off', DEVICE_RESTART_DIR: home })
    const local = await site()
    const run = async (name, extra = {}) => {
      const { stdout } = await promisify(require('node:child_process').execFile)(require('electron'), [__filename], {
        env: { ...env, DEVICE_RESTART_ORIGIN: local.origin, DEVICE_RESTART_STAGE: name, ...extra }, timeout: 150000, windowsHide: true })
      return JSON.parse(stdout.trim().split('\n').at(-1))
    }
    // What ran in processes of its own before the cold start: the anonymous browse; the proved device session; the user's disconnect of it; the independent account the user disconnected beside the managed one; or the revocation a query read.
    const earlier = stage.startsWith('after-wait') ? 3 : stage === 'revoked-isolation' ? 2 : stage === 'reopen' ? 1 : stage === 'reconnect' || stage.startsWith('disconnected') || stage === 'kept-disconnected' || stage === 'older-kept-disconnected' ? 2 : 1
    try {
      let seenBefore = 0
      if (stage === 'reopen') await run('browse')
      else {
        // The seed leaves a marker in the partition of the first identity's account where the next stage looks for it.
        const seed = await run('seed', stage === 'revoked-isolation' ? { DEVICE_RESTART_MARKER: '1' } : {})
        assert.equal(seed.proved, true, JSON.stringify(seed))
        if (stage === 'revoked-isolation') {
          // A query reads a revocation in a process of its own: it is refused, with no confirmation, and the old account is not rebuilt.
          const ended = await run('revoke-then-query')
          assert.deepEqual([ended.answer, ended.consents, ended.accounts, ended.onOld], ['HOST_BINDING_CHANGED', 0, 0, false], JSON.stringify(ended))
        }
        if (stage.startsWith('after-wait')) {
          await run('disconnect')
          const waited = await run(stage === 'after-wait-close' ? 'wait-then-close' : 'wait-then-logout')
          assert.notEqual(waited.answer, 'connected', JSON.stringify(waited))
          assert.deepEqual([waited.accounts, waited.disconnected], [0, true], JSON.stringify(waited))
        } else if (earlier === 2 && stage !== 'kept-disconnected' && stage !== 'older-kept-disconnected' && stage !== 'revoked-isolation') await run('disconnect')
        if (stage === 'kept-disconnected') assert.equal((await run('keep-unselected')).prepared, true)
        if (stage === 'older-kept-disconnected') assert.equal((await run('keep-unselected-older')).prepared, true)
      }
      seenBefore = local.seen.get('device-user') || 0
      const stale = () => (local.seen.get('device-user') || 0) - seenBefore
      const result = await run(stage)
      const report = { stage, ...result }
      assert.equal(result.shown, want.shown, JSON.stringify(report))
      assert.equal(Boolean(result.refused), want.refused, JSON.stringify(report))
      if (want.refused) assert.match(result.refused, /核实或选择账号/)
      assert.equal(result.query ?? null, want.query ?? null, JSON.stringify(report))
      // A valid authorization recovers silently, and so do a reconnect and a reopen; nothing else issues a ticket or a prompt. The query of a cold start after a revocation renews it by one confirmation of the user's.
      assert.deepEqual([result.tickets, result.consents], [want.tickets, want.consents ?? 0], JSON.stringify(report))
      if (want.reconnect) assert.equal(result.reconnect, want.reconnect, JSON.stringify(report))
      if (want.probed !== undefined) assert.equal(result.probed, want.probed, JSON.stringify(report))
      if (want.extra) assert.deepEqual(result.extra, want.extra, JSON.stringify(report))
      assert.deepEqual([result.accounts, result.kept], [want.accounts, want.kept], JSON.stringify(report))
      // The old identity page never loads first. Nothing asks with its session
      // unless a valid authorization has proved the candidate first. After a revocation a query read, one page of the old partition is loaded to read the marker it keeps: that page carries the old identity's session, and is the proof the partition kept it.
      assert.equal(stale() > 0, ['active', 'reconnect', 'reopen', 'kept-disconnected', 'older-kept-disconnected', 'revoked-isolation'].includes(stage), JSON.stringify(report))
      results.push({ ...report, processes: earlier + 1 })
    } finally { local.close() }
  }
  // The seed, the disconnect or the browse, and the stage for every pair; each in a process of its own.
  const processes = results.reduce((sum, result) => sum + result.processes, 0)
  console.log(JSON.stringify({ success: true, electron: require('electron/package.json').version, processes, results }))
}

async function child() {
  const electron = require('electron')
  const { app, BrowserWindow, webContents } = electron
  const stage = process.env.DEVICE_RESTART_STAGE
  const dir = process.env.DEVICE_RESTART_DIR, origin = process.env.DEVICE_RESTART_ORIGIN
  assert.ok(stages.includes(stage) && dir && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
  app.setPath('userData', dir)
  app.setPath('sessionData', dir)
  app.on('window-all-closed', () => {})
  app.disableHardwareAcceleration()
  await app.whenReady()
  const root = path.resolve(__dirname, '../../../..')
  const load = relative => import((require('node:url').pathToFileURL(path.join(root, relative))).href)
  const sdk = await load('webcli/browser-host.js')
  const { createDesktopBrowserService } = await load('weworker/electron/browser-service.js')
  const { createBrowserDrawer } = await load('weworker/electron/browser-drawer.js')
  const site = { name: 'example.com', profile: 'public', digest: 'b'.repeat(64), match: ['127.0.0.1'], homepage_url: origin + '/',
    auth: { login_url: origin + '/login' }, commands: [{ id: 'read', safety: 'read', runtime: 'extension' }] }
  const sites = new Map([[site.name, site]])
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  const messages = []
  const send = win.webContents.send.bind(win.webContents)
  win.webContents.send = (...args) => { messages.push(JSON.stringify(args)); return send(...args) }
  await win.loadURL('data:text/html,<body></body>')
  const f = { state: ['revoked', 'kept-disconnected', 'older-kept-disconnected', 'revoke-then-query', 'revoked-isolation'].includes(stage) ? 'revoked' : stage === 'unavailable' ? 'unavailable' : stage === 'browse' ? 'none' : 'active',
    // The identity the next authorization names: another one after a revocation a query read.
    subject: ['revoke-then-query', 'revoked-isolation'].includes(stage) ? 'other' : 'device-user',
    tickets: 0, consents: 0, probed: 0, reads: 0, statusHold: undefined, statusTaken: undefined, response: 0 }
  const service = await createDesktopBrowserService({
    // The dialogs of the device flow are answered by the fixture, never shown.
    electron: { BaseWindow: electron.BaseWindow, WebContentsView: electron.WebContentsView, BrowserWindow: electron.BrowserWindow, session: electron.session,
      dialog: { showMessageBox: async () => ({ response: f.response }) } },
    sdk, mode: () => 'embedded', profile: 'public', stateDir: path.join(dir, 'website-host'), userFilesDir: path.join(dir, 'user'), sites,
    // The second process starts without the opt-in switch in the "off" stage.
    deviceBrowser: stage !== 'off',
    identity: {
      // The state as it was when the read began. A hold applies to the first read that finds it alone: one asked for afterwards, as a logout asks, is answered.
      status: async () => {
        const state = f.state
        f.reads++
        const hold = f.statusHold !== f.statusTaken ? f.statusHold : undefined
        f.statusTaken = f.statusHold
        await hold?.promise
        return state
      }, fingerprint: async () => '0123456789abcdef', independent: () => false,
      authorize: async () => { f.consents++; f.state = 'active' },
      // A confirmed logout revokes the authorization.
      logout: async () => { f.state = 'revoked' },
      browserSession: () => ({
        async open() {
          f.tickets++
          // A persistent ticket, as the pinned issuer sets it.
          return { cookies: [{ url: origin + '/', name: 'login', value: f.subject, path: '/', expirationDate: Date.now() / 1000 + 1800 }],
            names: ['login'], share: true,
            async establish({ navigate }) { await navigate(origin + '/exchange') },
            async verify(request) { return JSON.parse((await request(origin + '/who', {})).body).user || undefined } }
        },
        // Whether the site itself sees a signed-in user in the partition that asks, with no ticket.
        async probe(request) {
          f.probed++
          try { return JSON.parse((await request(origin + '/who', {})).body).user ? 'signed_in' : 'anonymous' } catch { return 'unknown' }
        },
      }),
    },
  })
  service.select('first')
  let drawer
  // Navigates the manual drawer to the site and reports what it shows, with
  // the id of the drawer page, which a stage that navigates again closes first.
  const visit = async () => {
    const id = randomUUID()
    const first = messages.length
    drawer.command({ action: 'open', sessionId: '', id })
    const entered = drawer.command({ action: 'navigate', sessionId: '', id, value: origin + '/' })
    // A refusal the host gives while the address is entered leaves no page to wait for.
    assert.ok(entered === true || messages.slice(first).some(m => /"message":"[^"]/.test(m)), 'the drawer was not navigated')
    let page
    for (let n = 0; n < 400 && !page; n++) {
      await delay(40)
      const refused = messages.slice(first).find(m => /"message":"[^"]/.test(m))
      if (refused) return { id, shown: null, refused: JSON.parse(refused)[1].message }
      const contents = win.contentView.children.at(-1)?.webContents
      if (contents && contents !== win.webContents && contents.getURL().startsWith(origin) && !contents.isLoadingMainFrame()) page = contents
    }
    assert.ok(page, 'drawer page')
    return { id, page, shown: await page.executeJavaScript('document.querySelector("h1").textContent'), refused: null }
  }
  const post = async payload => (await fetch(service.backendEnv.WEBCLI_DESKTOP_ENDPOINT, { method: 'POST', body: JSON.stringify(payload),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + service.backendEnv.WEBCLI_DESKTOP_TOKEN } })).json()
  // A desktop background query, as the CLI asks for one. It reports the refusal when there is one.
  const query = async () => {
    const lease = await post({ sessionId: 'first', taskId: randomUUID(), tool: 'example.com.read', toolId: 'example.com.read', args: {},
      origins: [origin], pageHosts: [origin], digest: site.digest, runner: 'background', write: false })
    if (!lease.error) await post({ release: lease.id })
    return lease.error?.code ?? 'issued'
  }
  try {
    if (stage === 'seed') {
      const lease = await post({ sessionId: 'first', taskId: randomUUID(), tool: 'example.com.read', toolId: 'example.com.read', args: {},
        origins: [origin], pageHosts: [origin], digest: site.digest, runner: 'background', write: false })
      assert.equal(lease.deviceRead, true, JSON.stringify(lease))
      await post({ release: lease.id })
      // The site's session reaches the shared partition the way a drawer sees it.
      drawer = createBrowserDrawer(electron, win, () => sites, (url, changed, current) => service.bindDrawer(url, changed, current))
      const opened = await visit()
      assert.equal(opened.shown, 'device-user')
      if (process.env.DEVICE_RESTART_MARKER === '1') {
        // The first identity leaves a marker in the partition of its account, and the storage is given time to write it before this process ends.
        await opened.page.executeJavaScript('localStorage.setItem(' + JSON.stringify(marker[0]) + ',' + JSON.stringify(marker[1]) + ')')
        await delay(6000)
      }
      // Flush the storage, then exit: the next process starts cold.
      await opened.page.session.cookies.flushStore()
      // The managed account the next process must or must not reuse.
      fs.writeFileSync(path.join(dir, 'managed'), (await service.siteAuth('status', {})).sites[0].browserProfile)
      console.log(JSON.stringify({ stage, proved: true, tickets: f.tickets }))
      return
    }
    if (stage === 'revoke-then-query') {
      // The seed left the first identity's managed account, with a marker in its partition. The authorization is revoked, and a query reads it: the next authorization names another identity.
      // The records are read as stored before the query, as a status read would be the first to learn of the revocation. This process ends there.
      const managed = fs.readFileSync(path.join(dir, 'managed'), 'utf8')
      const { websiteAccounts } = await load('weworker/electron/browser-accounts.js')
      // The records are read from the file each time, as the host keeps its own copy in memory.
      const stored = () => websiteAccounts(path.join(dir, 'website-host'), 'public')
      assert.equal(stored().isManaged(site.name, managed), true)
      const read = f.statusHold = Promise.withResolvers()
      const reads = f.reads
      const lease = post({ sessionId: 'first', taskId: randomUUID(), tool: 'example.com.read', toolId: 'example.com.read', args: {},
        origins: [origin], pageHosts: [origin], digest: site.digest, runner: 'background', write: false }).then(value => value, error => error)
      for (let n = 0; n < 100 && f.reads === reads; n++) await delay(40)
      assert.ok(f.reads > reads, 'the query asked for the authorization')
      read.resolve()
      const answered = await lease
      if (!answered.error) await post({ release: answered.id })
      const left = stored().describe(site.name, () => 'unknown')
      console.log(JSON.stringify({ stage, answer: answered.error?.code ?? 'issued', consents: f.consents, accounts: left.accounts.length, onOld: left.browserProfile === managed }))
      return
    }
    if (stage === 'revoked-isolation') {
      // Cold, with the authorization still revoked. The first read of it is the settings page's: an account of the old binding, should one be left, ends with it.
      const managed = fs.readFileSync(path.join(dir, 'managed'), 'utf8')
      const before = (await service.siteAuth('status', {})).sites[0]
      // A query the user makes now renews the authorization by a confirmation of its own, and the identity that confirms gets an account of its own.
      const asked = await query()
      drawer = createBrowserDrawer(electron, win, () => sites, (url, changed, current) => service.bindDrawer(url, changed, current))
      const opened = await visit()
      // The marker as a page of the old partition sees it: one page of the site is loaded in that partition and closed at once.
      const { EmbeddedTask } = await load('weworker/electron/embedded-browser.js')
      const { digest } = await load('weworker/electron/browser-session.js')
      const reader = new EmbeddedTask({ electron, scope: sdk.scopedBrowserUrl, isCurrent: () => false,
        grant: { profile: 'public', accountId: managed, origins: [origin], pageHosts: [origin], tool: 'fixture.marker' } })
      reader.signal = new AbortController().signal
      let old
      try {
        await reader.navigate(origin + '/')
        old = [await reader.contents.executeJavaScript('document.querySelector("h1").textContent'), await reader.contents.executeJavaScript('localStorage.getItem(' + JSON.stringify(marker[0]) + ')')]
      } finally { reader.release() }
      const row = (await service.siteAuth('status', {})).sites[0]
      console.log(JSON.stringify({ stage, shown: opened.shown, refused: opened.refused, tickets: f.tickets, consents: f.consents, probed: f.probed,
        accounts: row.accounts.length, kept: row.browserProfile === managed, query: asked,
        extra: { accountsBefore: before.accounts.length, samePartition: electron.session.fromPartition('persist:website-' + digest(['public', managed])) === opened.page?.session,
          markerHere: opened.page ? await opened.page.executeJavaScript('localStorage.getItem(' + JSON.stringify(marker[0]) + ')') : null, oldShown: old[0], oldMarker: old[1] } }))
      return
    }
    if (stage === 'disconnect') {
      // The user disconnects the last managed account the seed left; this process ends there.
      const row = (await service.siteAuth('status', {})).sites[0]
      assert.deepEqual([row.accounts.length, row.browserProfile === fs.readFileSync(path.join(dir, 'managed'), 'utf8')], [1, true])
      assert.equal((await service.siteAuth('disconnect', { site: site.name, browserProfile: row.browserProfile })).status, 'disconnected')
      assert.deepEqual((await service.siteAuth('status', {})).sites[0].accounts, [])
      console.log(JSON.stringify({ stage, disconnected: true }))
      return
    }
    if (stage === 'browse') {
      // Browsed while no valid authorization existed: an anonymous page. This process ends there.
      drawer = createBrowserDrawer(electron, win, () => sites, (url, changed, current) => service.bindDrawer(url, changed, current))
      const opened = await visit()
      assert.equal(opened.shown, 'anonymous')
      console.log(JSON.stringify({ stage, proved: true, probed: f.probed }))
      return
    }
    if (stage === 'keep-unselected' || stage === 'keep-unselected-older') {
      // The managed account of the seed stays, unselected, after the user disconnected an independent account beside it. The records are written as that disconnect leaves them; this process ends there.
      const { websiteAccounts } = await load('weworker/electron/browser-accounts.js')
      const records = websiteAccounts(path.join(dir, 'website-host'), 'public')
      const managed = fs.readFileSync(path.join(dir, 'managed'), 'utf8')
      const own = records.pending(site.name)
      assert.equal(records.verify(site.name, own, 'manual'), true)
      records.select(site.name, own)
      records.disconnect(site.name, own)
      const left = records.describe(site.name, () => 'unknown')
      assert.deepEqual([left.accounts.map(row => row.browserProfile), left.disconnected], [[managed], true])
      if (stage === 'keep-unselected-older') {
        // The record as an earlier version stored it: with nothing that says the user disconnected the site.
        const { digest } = await load('weworker/electron/browser-session.js')
        const target = path.join(dir, 'website-host', 'accounts-' + digest('public') + '.json')
        const data = JSON.parse(fs.readFileSync(target, 'utf8'))
        delete data.records[0][1].declined
        fs.writeFileSync(target, JSON.stringify(data))
      }
      console.log(JSON.stringify({ stage, prepared: true }))
      return
    }
    if (stage === 'wait-then-close' || stage === 'wait-then-logout') {
      // The site is one the user disconnected, in the process before. The settings page asks to reconnect it: the request asks for the authorization, and that read waits.
      const before = (await service.siteAuth('status', {})).sites[0]
      assert.deepEqual([before.accounts.length, before.disconnected], [0, true])
      const read = f.statusHold = Promise.withResolvers()
      const reads = f.reads
      const pending = service.siteAuth('reconnect_site', { site: site.name }).then(value => value, error => error)
      for (let n = 0; n < 100 && f.reads === reads; n++) await delay(40)
      assert.ok(f.reads > reads, 'the request asked for the authorization')
      if (stage === 'wait-then-close') {
        // The host closes while the read still waits. This process ends there, with the request unanswered.
        service.close()
        console.log(JSON.stringify({ stage, proved: true, answer: 'the host closed before the read ended', accounts: before.accounts.length, disconnected: before.disconnected }))
        return
      }
      // A confirmed logout ends the authorization while the read still waits; the authorization is valid again outside the application before the old read is released.
      f.response = 1
      assert.deepEqual(await service.siteAuth('logout_device', {}), { ok: true })
      f.response = 0
      f.state = 'active'
      read.resolve()
      const late = await pending
      const row = (await service.siteAuth('status', {})).sites[0]
      console.log(JSON.stringify({ stage, proved: true, answer: late.code ?? late.status, accounts: row.accounts.length, disconnected: row.disconnected }))
      return
    }
    if (stage === 'kept-disconnected' || stage === 'older-kept-disconnected') {
      // Cold, with the authorization revoked, which the status reads: the host forgets the managed account the site kept, and the site stays one the user disconnected. The settings page still offers to reconnect it; the request alone says the authorization is missing.
      const before = (await service.siteAuth('status', {})).sites[0]
      assert.deepEqual([before.accounts.length, before.disconnected, before.deviceReconnect], [0, true, true])
      assert.deepEqual(await service.siteAuth('reconnect_site', { site: site.name }), { site: site.name, status: 'authorization' })
      // With the authorization back, the drawer first, then a query: neither connects the site, and no ticket is asked for.
      f.state = 'active'
      drawer = createBrowserDrawer(electron, win, () => sites, (url, changed, current) => service.bindDrawer(url, changed, current))
      const refused = await visit()
      assert.ok(refused.refused, 'the drawer was handed over and showed ' + refused.shown)
      // The page that shows the refusal is closed, as the user closes it before opening the site again.
      drawer.command({ action: 'close', sessionId: '', id: refused.id })
      const asked = await query()
      const tickets = f.tickets
      // Until the user reconnects it from the settings page: a new account, which the drawer then shows.
      const reconnect = await service.siteAuth('reconnect_site', { site: site.name })
      const opened = await visit()
      const row = (await service.siteAuth('status', {})).sites[0]
      console.log(JSON.stringify({ stage, shown: opened.shown, refused: refused.refused, tickets: f.tickets, consents: f.consents, probed: f.probed,
        accounts: row.accounts.length, kept: row.browserProfile === fs.readFileSync(path.join(dir, 'managed'), 'utf8'), query: asked, reconnect: reconnect.status,
        extra: { disconnectedAfterRevocation: before.disconnected, ticketsBeforeReconnect: tickets } }))
      return
    }
    if (stage === 'reconnect') {
      // Cold, and still disconnected, which the status says. The user reconnects the site from the settings page; the drawer and a query then use that identity.
      const before = (await service.siteAuth('status', {})).sites[0]
      assert.deepEqual([before.accounts.length, before.disconnected, before.deviceReconnect], [0, true, true])
      const reconnect = await service.siteAuth('reconnect_site', { site: site.name })
      // The answer names the account it published, which is the one selected now.
      assert.deepEqual([reconnect.site, reconnect.status, reconnect.browserProfile === (await service.siteAuth('status', {})).sites[0].browserProfile], [site.name, 'connected', true])
      drawer = createBrowserDrawer(electron, win, () => sites, (url, changed, current) => service.bindDrawer(url, changed, current))
      const opened = await visit()
      const row = (await service.siteAuth('status', {})).sites[0]
      const asked = await query()
      console.log(JSON.stringify({ stage, shown: opened.shown, refused: opened.refused, tickets: f.tickets, consents: f.consents, probed: f.probed,
        accounts: row.accounts.length, kept: row.browserProfile === fs.readFileSync(path.join(dir, 'managed'), 'utf8'), query: asked, reconnect: reconnect.status }))
      return
    }
    // A cold start. Where a query comes first, it is asked before any drawer.
    const asked = stage === 'disconnected-query' ? await query() : null
    // The drawer is navigated next: no settings page runs before it.
    drawer = createBrowserDrawer(electron, win, () => sites, (url, changed, current) => service.bindDrawer(url, changed, current))
    const opened = await visit()
    assert.equal(webContents.getAllWebContents().filter(c => c !== win.webContents && c.getURL().startsWith(origin)).length, opened.page ? 1 : 0)
    const row = (await service.siteAuth('status', {})).sites[0]
    const seeded = fs.existsSync(path.join(dir, 'managed')) ? fs.readFileSync(path.join(dir, 'managed'), 'utf8') : ''
    console.log(JSON.stringify({ stage, shown: opened.shown, refused: opened.refused, tickets: f.tickets, consents: f.consents, probed: f.probed,
      accounts: row.accounts.length, kept: row.browserProfile === seeded, query: asked }))
  } finally {
    drawer?.close()
    service.close()
  }
}

if (process.versions.electron) {
  child().then(() => require('electron').app.exit(0), error => { console.error(error.stack); require('electron').app.exit(1) })
} else launch().catch(error => { console.error(error.stderr || error.stack); process.exitCode = 1 })
