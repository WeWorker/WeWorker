import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import * as sdk from '../../../webcli/browser-host.js'
import { businessDigest } from '../../../webcli/call-identity.js'
import { readHostConfiguration, requestHost } from '../../../webcli/host-client.js'
import { createDesktopBrowserService } from '../browser-service.js'
import { websiteAccounts } from '../browser-accounts.js'
import { bindSession, digest } from '../browser-session.js'

// A managed session may reach the drawer or a query only after the host has
// proved, in the process that hands it over, the current authorization and the
// identity behind it. Synthetic sites, no real account.

// The identity endpoint names the session of the partition that asks, and the
// exchange follows the ticket in that partition. A test can therefore tell
// which login state a drawer or a task really carries.
function lifecycleFixture({ names = ['example.com'], jars, stateDir } = {}) {
  const origin = name => 'https://' + name
  const sites = new Map(names.map((name, index) => [name, { name, profile: 'public', digest: String(index + 2).repeat(64), match: [name],
    homepage_url: origin(name) + '/', auth: { login_url: origin(name) + '/login', check: { command: 'probe' } },
    commands: [{ id: 'read', safety: 'read', runtime: 'extension' }, { id: 'probe', safety: 'read', runtime: 'extension' },
      { id: 'write', safety: 'write' }] }]))
  stateDir ??= fs.mkdtempSync(path.join(os.tmpdir(), 'session-lifecycle-'))
  // Every partition keeps its own cookies, in a store a restarted service shares.
  const partitions = [], sets = [], asks = []
  const f = { sites, stateDir, jars: jars ?? new Map(), partitions, sets, asks, subject: 'fixture', state: 'active', tickets: 0, entered: 0, probed: 0, audited: 0,
    consents: 0, response: 0, exchanges: 0, unverified: false, sticky: false, hold: undefined, verifyHold: undefined,
    // What the provider's reader answers about a partition when it does not read
    // it, a site whose identity endpoint cannot be read, and a provider without
    // that reader. Commands with no browser session, and ones an audited
    // background read serves without any partition.
    answer: undefined, unreadable: false, noProbe: false, plain: [], direct: [],
    // The browser mode the host reads, sites whose policy approves no sharing,
    // a site exchange that follows nobody, and a hold inside the page probe.
    mode: undefined, solo: [], noExchange: false, probeHold: undefined,
    // A site the provider lists as signing in on its own, sites it has no
    // browser session for at all, and commands whose package its policy refuses.
    independent: false, alone: [], refuse: [],
    // A hold inside the first read of the authorization (S02-R4), and, read
    // one per call, the holds of the identity reads of one proof.
    statusHold: undefined, reads: 0, verifyQueue: undefined,
    // An issuer that verifies the grant when it opens one and asks for no
    // status itself (S02-R5), a hold inside the exchange a candidate follows,
    // inside the ticket of an audited background read, and inside the making
    // of a task's channel.
    issuer: false, exchangeHold: undefined, auditedHold: undefined, channelHold: undefined,
    // An issuer that refuses the grant when it opens it, answers a ticket as
    // expired, or refuses one on a disabled device (S02-R7); the tickets of an
    // audited read it refused, and the business requests of one (S02-R6).
    revoked: false, lapse: false, disabled: false, refused: 0, business: 0 }
  f.electron = { session: { fromPartition(partition) {
    partitions.push(partition)
    const jar = f.jars.get(partition) || (f.jars.set(partition, new Map()), f.jars.get(partition))
    return { partition, setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, on() {}, webRequest: { onBeforeRequest() {} },
      cookies: { set: async cookie => { sets.push([partition, cookie.value]); jar.set(cookie.name, cookie.value) },
        get: async () => [...jar].map(([name, value]) => ({ name, value })) },
      fetch: async url => {
        const { origin: asked, pathname } = new URL(url)
        asks.push([partition, asked + pathname])
        // The identity endpoint of a site that fails and answers no JSON, for one partition.
        if (f.unreadable === partition && pathname === '/who') return new Response('<html>unavailable</html>', { status: 503 })
        if (pathname === '/exchange') {
          f.exchanges++
          await f.exchangeHold?.promise
          const user = (!f.sticky || !jar.has('site')) && jar.has('login') ? jar.get('login') : jar.get('site')
          if (user && !f.noExchange) jar.set('site', user)
          return new Response('{}')
        }
        return new Response(JSON.stringify({ user: jar.get('site') || null }))
      } }
  } }, dialog: { showMessageBox: async () => ({ response: f.response }) } }
  // One browser session: a ticket to install, the exchange that follows it, and
  // the reader that names the user of the partition that asks. A site answers
  // at the origin it declares, as the login scope of a loopback page requires.
  const base = site => { try { return new URL(site.homepage_url).origin } catch { return origin(site.name) } }
  const browserSession = site => {
    const at = path => base(site) + path
    const session = {
      async open() {
        f.entered++
        await f.hold?.promise
        // Like the pinned issuer: a grant it refuses, and one asked for under an authorization that ended.
        if (f.revoked) throw Object.assign(Error('revoked'), { code: 'HOST_DEVICE_REVOKED' })
        if (f.disabled) throw Object.assign(Error('disabled'), { code: 'HOST_DEVICE_DISABLED' })
        if (f.lapse) throw Object.assign(Error('expired'), { code: 'HOST_DEVICE_EXPIRED' })
        f.tickets++
        return { cookies: [{ url: at('/'), name: 'login', value: f.subject, path: '/', secure: true, httpOnly: true }],
          names: ['login'], ...(f.solo.includes(site.name) ? {} : { share: true }),
          async establish({ request }) { await request(at('/exchange'), {}) },
          async verify(request) {
            const response = await request(at('/who'), {})
            // Like the pinned issuer's reader: an answer that is no success or no
            // JSON names nobody, as unverified. A page without a signed-in user
            // reads as expired; other readers say unverified or give no result.
            const unreadable = () => { throw Object.assign(Error('unreadable'), { code: 'HOST_DEVICE_UNVERIFIED' }) }
            if (response.status !== 200) unreadable()
            let user
            try { user = JSON.parse(response.body).user } catch { unreadable() }
            if (!user) {
              if (f.anonymous === 'no result') return undefined
              throw Object.assign(Error('anonymous'), { code: f.anonymous || 'HOST_DEVICE_EXPIRED' })
            }
            // No result names nobody, neither this user nor another one.
            if (f.unverified) return undefined
            if (user !== f.subject) throw Object.assign(Error('identity'), { code: 'HOST_IDENTITY_MISMATCH' })
            await (f.verifyQueue?.length ? f.verifyQueue.shift() : f.verifyHold)?.promise
            return user
          } }
      },
      // The provider's own answer about the partition that asks, with no ticket:
      // the answer a deployment confirmed for a signed-out page, a signed-in
      // user, or nothing that proves either.
      async probe(request) {
        f.probed++
        await f.probeHold?.promise
        if (f.answer === 'throws') throw Object.assign(Error('reader'), { code: 'HOST_DEVICE_NETWORK' })
        if (f.answer) return f.answer
        let user
        try {
          const response = await request(at('/who'), {})
          if (response.status !== 200) return 'unknown'
          user = JSON.parse(response.body).user
        } catch { return 'unknown' }
        return user ? 'signed_in' : 'anonymous'
      },
    }
    if (f.noProbe) delete session.probe
    return session
  }
  // A policy that refuses the package or the command throws, as the pinned one does.
  const refused = (site, grant) => {
    if (f.refuse.includes(grant.toolId)) throw Object.assign(Error('package'), { code: 'HOST_BINDING_CHANGED' })
  }
  // The hold of the authorization read that a read has taken already.
  let consumed
  f.identity = {
    get verifiesGrantOnOpen() { return f.issuer === true || undefined },
    // The state as it was when the read began, as a read still in flight keeps
    // its result. A hold applies to the first read that finds it alone: one
    // asked for afterwards, as a logout asks, is answered.
    status: async () => {
      const state = f.state
      f.reads++
      const hold = f.statusHold !== consumed ? f.statusHold : undefined
      consumed = f.statusHold
      await hold?.promise
      return state
    }, fingerprint: async () => '0123456789abcdef',
    independent: () => f.independent === true,
    // An audited background read: one ticket per request, never a partition.
    rule: (site, grant) => {
      refused(site, grant)
      return grant.write === false && f.direct.includes(grant.toolId) ? {} : undefined
    },
    open: async () => {
      f.audited++
      await f.auditedHold?.promise
      // Like the pinned issuer: a grant is refused while the authorization is revoked, and no ticket is issued on a disabled device.
      if (f.revoked) { f.refused++; throw Object.assign(Error('revoked'), { code: 'HOST_DEVICE_REVOKED' }) }
      if (f.disabled) { f.refused++; throw Object.assign(Error('disabled'), { code: 'HOST_DEVICE_DISABLED' }) }
      return async () => { f.business++; return { ok: true, status: 200, redirected: false, headers: {}, url: 'https://example.com/api', body: '{}' } }
    },
    // The confirmation makes the authorization valid again: a grant is no longer refused, nor issued on a disabled device, nor expired.
    authorize: async () => { f.consents++; f.state = 'active'; f.revoked = f.lapse = f.disabled = false },
    logout: async () => { f.state = 'revoked' },
    // Without a command the site alone is asked: only a site whose policy
    // approves sharing answers then.
    browserSession: (site, grant) => {
      if (grant.write === false) refused(site, grant)
      return grant.write === false && !f.alone.includes(site.name) && !(grant.toolId === undefined && f.solo.includes(site.name))
        && !f.plain.includes(grant.toolId) ? browserSession(site) : undefined
    },
  }
  return f
}
const grantFor = f => name => ({ sessionId: 'one', taskId: randomUUID(), args: {}, origins: ['https://' + name], pageHosts: [name],
  tool: name + '.read', toolId: name + '.read', digest: f.sites.get(name).digest, runner: 'background', write: false })
const partitionOf = (f, id) => bindSession(f.electron.session, ['public', id], true).partition
// What a drawer on the site carries: the user of its session, or why it was refused.
const shown = page => page.code ?? page.user

async function lifecycleHost(f, { deviceBrowser = true, identity = f.identity, checkCommand, authorizeTarget } = {}) {
  const observed = []
  const host = await createDesktopBrowserService({ electron: f.electron, identity, mode: () => f.mode || 'embedded', deviceBrowser,
    profile: 'public', sites: f.sites, stateDir: f.stateDir, userFilesDir: f.stateDir, checkCommand, authorizeTarget,
    sdk: { ...sdk, async createBrowserHost(options) {
      f.channels = (f.channels || 0) + 1
      await f.channelHold?.promise
      observed.push([options.invocation.tool, options.driver.session.partition])
      return sdk.createBrowserHost(options)
    } } })
  host.select('one')
  const issue = body => fetch(host.backendEnv.WEBCLI_DESKTOP_ENDPOINT, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + host.backendEnv.WEBCLI_DESKTOP_TOKEN },
    body: JSON.stringify(body),
  }).then(response => response.json())
  const grant = grantFor(f)
  // Opens the manual drawer on an address and reads which user its session carries.
  // A drawer still showing a page of that site passes the binding it has, as
  // the drawer does when an address is entered again.
  const openAt = async (value, changed = () => {}, current) => {
    try {
      const drawer = await host.bindDrawer(new URL(value), changed, current)
      const rows = await drawer.session.cookies.get()
      return { drawer, user: rows.find(row => row.name === 'site')?.value ?? null }
    } catch (error) { return { code: error.code || error.message } }
  }
  const open = (name = 'example.com', changed = () => {}) => openAt('https://' + name + '/', changed)
  return { host, issue, observed, grant, openAt, open,
    read: (name = 'example.com', extra = {}) => issue({ ...grant(name), ...extra }),
    release: lease => issue({ release: lease.id }),
    site: async (name = 'example.com') => (await host.siteAuth('status', {})).sites.find(row => row.name === name) }
}

test('only an explicit reviewed preference selects direct reads before an offered session', async t => {
  for (const scenario of ['direct', 'denied', 'missing', 'manual', 'default']) {
    const f = lifecycleFixture()
    if (scenario !== 'missing') f.direct.push('example.com.read')
    if (scenario !== 'default') f.identity.preferDirect = () => true
    if (scenario === 'manual') {
      const accounts = websiteAccounts(f.stateDir, 'public')
      assert.ok(accounts.verify('example.com', accounts.pending('example.com'), 'manual'))
    }
    if (scenario === 'denied') f.identity.open = async () => {
      f.audited++
      throw Object.assign(Error(), { code: 'HOST_ACCESS_DENIED' })
    }
    const { host, read, release } = await lifecycleHost(f)
    t.after(() => host.close())
    const lease = await read()
    const error = { denied: 'HOST_ACCESS_DENIED', missing: 'HOST_SCOPE_DENIED' }[scenario]
    assert.equal(lease.error?.code, error, scenario)
    assert.equal(f.audited, Number(['direct', 'denied'].includes(scenario)), scenario)
    assert.equal(f.entered, Number(scenario === 'default'), scenario)
    if (!error) {
      assert.equal(lease.deviceRead === true, scenario !== 'manual')
      await release(lease)
    }
    assert.equal(host.tasks().length, 0)
  }
})

test('R3 refresh refused: nothing unverified reaches the shared session, and a later verified refresh recovers silently', async t => {
  const f = lifecycleFixture()
  const { host, read, release, site, open } = await lifecycleHost(f)
  t.after(() => host.close())
  const first = await read()
  assert.equal(first.deviceRead, true, JSON.stringify(first))
  await release(first)
  const bound = (await site()).browserProfile
  const shared = partitionOf(f, bound)
  // The site now follows a ticket for another user, while the reader gets no result.
  f.subject = 'other'
  f.unverified = true
  assert.equal((await read()).error.code, 'HOST_DEVICE_UNVERIFIED')
  assert.equal(host.tasks().length, 0)
  assert.equal(shown(await open()), 'HOST_DEVICE_UNVERIFIED')
  assert.equal(f.jars.get(shared)?.has('login') ?? false, false)
  // A reader that proves the other user pauses the account, and no query continues on it.
  f.unverified = false
  assert.equal(shown(await open()), 'HOST_IDENTITY_MISMATCH')
  assert.equal((await read()).error.code, 'HOST_ACCOUNT_UNAVAILABLE')
  // The device names the bound user again: the same account resumes without a prompt.
  f.subject = 'fixture'
  const resumed = await open()
  assert.equal(shown(resumed), 'fixture')
  resumed.drawer.close()
  assert.equal((await site()).browserProfile, bound)
  assert.equal(f.consents, 0)
})

test('R3 cold start: a managed partition reaches the drawer only after this process proved the authorization and the identity', async t => {
  const seed = async () => {
    const f = lifecycleFixture()
    const first = await lifecycleHost(f)
    const lease = await first.read()
    await first.release(lease)
    const bound = (await first.site()).browserProfile
    // The site's own session in the shared partition outlives the application.
    const kept = await first.open()
    assert.equal(shown(kept), 'fixture')
    kept.drawer.close()
    first.host.close()
    return { f, bound }
  }
  const origin = 'https://example.com'
  // The service alone is rebuilt here; device-restart.cjs repeats this across processes.
  for (const [scenario, expected, kept] of [
    [{ device: { state: 'revoked' } }, 'HOST_ACCOUNT_UNAVAILABLE', false],
    [{ device: { state: 'unavailable' } }, 'HOST_DEVICE_UNAVAILABLE', true],
    [{ host: { identity: null } }, 'HOST_ACCOUNT_UNAVAILABLE', true],
    [{ host: { deviceBrowser: false } }, null, false],
    [{}, 'fixture', true],
  ]) {
    const { f, bound } = await seed()
    Object.assign(f, scenario.device)
    const shared = partitionOf(f, bound)
    const again = await lifecycleHost(f, scenario.host)
    t.after(() => again.host.close())
    f.asks.length = 0
    // The drawer is navigated first: no settings page or query runs before it.
    const opened = await again.open()
    assert.equal(shown(opened), expected, JSON.stringify(scenario))
    // The old identity page never loads first. Nothing asks with its session
    // unless a valid authorization has proved the candidate: then the published
    // session is exchanged and read once before the page may show it.
    const asked = f.asks.filter(([partition]) => partition === shared)
    assert.deepEqual(asked, expected === 'fixture' ? [[shared, origin + '/exchange'], [shared, origin + '/who']] : [], JSON.stringify(scenario))
    opened.drawer?.close()
    assert.equal((await again.site()).browserProfile === bound, kept, JSON.stringify(scenario))
    assert.equal(f.consents, 0)
  }
})

test('R3 logout: every managed binding of the device ends, independent accounts stay, and the first status already shows it', async t => {
  const f = lifecycleFixture()
  // One managed and one independent account on the same site; the independent one is selected.
  const preset = websiteAccounts(f.stateDir, 'public')
  const managed = preset.pending('example.com')
  assert.equal(preset.verify('example.com', managed, 'fixture', { device: true }), true)
  const own = preset.pending('example.com')
  assert.equal(preset.verify('example.com', own, 'manual'), true)
  const { host, read, release, site } = await lifecycleHost(f)
  t.after(() => host.close())
  assert.deepEqual((await site()).accounts.map(row => row.browserProfile), [managed, own])
  f.response = 0
  assert.deepEqual(await host.siteAuth('logout_device', {}), { ok: true, cancelled: true })
  assert.deepEqual((await site()).accounts.map(row => row.browserProfile), [managed, own])
  f.response = 1
  assert.deepEqual(await host.siteAuth('logout_device', {}), { ok: true })
  // One status call already reports the cleaned accounts.
  const after = await site()
  assert.deepEqual([after.browserProfile, after.accounts.map(row => row.browserProfile)], [own, [own]])
  await assert.rejects(host.siteAuth('select_account', { site: 'example.com', browserProfile: managed }), { code: 'HOST_ACCOUNT_UNAVAILABLE' })
  // The independent account still serves reads on its own, without any device state.
  const next = await read()
  assert.equal(next.deviceRead, undefined, JSON.stringify(next))
  assert.equal(host.tasks()[0].accountLabel, '账号 2')
  await release(next)
  assert.equal(f.entered, 0)
})

test('R3 a confirmed logout and a revocation seen by the status both stop an in-flight session, and a late drawer callback binds nothing', async t => {
  for (const trigger of ['logout', 'status']) {
    const f = lifecycleFixture()
    const { host, read, release, site, open } = await lifecycleHost(f)
    t.after(() => { f.hold?.resolve(); host.close() })
    const lease = await read()
    assert.equal(lease.deviceRead, true, JSON.stringify(lease))
    await release(lease)
    f.hold = Promise.withResolvers()
    const written = f.sets.length
    const pending = read().then(value => value, error => error)
    const opening = open().then(value => value, error => error)
    for (let n = 0; n < 400 && f.entered < 3; n++) await delay(5)
    assert.equal(f.entered, 3)
    if (trigger === 'logout') {
      f.response = 1
      assert.deepEqual(await host.siteAuth('logout_device', {}), { ok: true })
    } else {
      f.state = 'revoked'
      await host.siteAuth('status', {})
    }
    f.hold.resolve()
    assert.ok((await pending).error, 'an in-flight query must not continue')
    assert.equal(f.sets.length, written)
    assert.notEqual(shown(await opening), 'fixture')
    assert.equal((await site()).browserProfile, undefined)
    assert.equal(host.tasks().length, 0)
  }
})

test('R3 browse first: a temporary anonymous page never keeps a later query from the device session, whatever the drawer state', async t => {
  // A collapsed drawer only changes its layout; the host sees the same binding as
  // an open one. Whatever a reader would say about an anonymous page, the
  // takeover rests on the site's own signed-out answer alone (R4).
  for (const [state, answer] of [['closed', 'HOST_DEVICE_EXPIRED'], ['collapsed', 'HOST_DEVICE_UNVERIFIED'], ['kept open', 'no result']]) {
    const f = lifecycleFixture()
    f.anonymous = answer
    const { host, issue, read, release, site, open } = await lifecycleHost(f, { checkCommand: async () => null })
    t.after(() => host.close())
    const events = []
    // The page is opened while no valid authorization exists (S02: with one, a
    // first open signs the site in); the authorization is valid again before the query.
    f.state = 'none'
    const anonymous = await open('example.com', changed => events.push(changed))
    assert.equal(shown(anonymous), null)
    const temporary = anonymous.drawer.accountId
    const { partition } = anonymous.drawer.session
    if (state === 'closed') anonymous.drawer.close()
    f.state = 'active'
    const query = await read()
    assert.equal(query.deviceRead, true, JSON.stringify({ state, answer, ...query, env: undefined }))
    // The anonymous page is not a failed read: the backend's routine check must not renew the query.
    assert.deepEqual(await issue({ finishDevice: query.id }), { ok: true }, JSON.stringify({ state, answer }))
    await release(query)
    const row = await site()
    assert.deepEqual([row.accounts.length, row.browserProfile === temporary], [1, false])
    assert.deepEqual(f.jars.get(partition), new Map())
    // A page that is still open is told the account changed; one that was closed is not reopened.
    assert.deepEqual(events, state === 'closed' ? [] : ['busy', 'retired'])
    // Opening the site again shares the verified identity.
    const signed = await open()
    assert.equal(shown(signed), 'fixture', JSON.stringify({ state, answer, signed: { ...signed, drawer: undefined } }))
    assert.equal(signed.drawer.accountId, row.browserProfile)
    signed.drawer.close()
    assert.equal(host.tasks().length, 0)
  }
})

test('R3 browse first: a page where somebody signed in, or an account the user chose, stays independent', async t => {
  for (const choice of ['signed in', 'selected']) {
    const f = lifecycleFixture()
    // Opened without a valid authorization; it is valid again before the query.
    f.state = 'none'
    const { host, read, release, site, open } = await lifecycleHost(f, { checkCommand: async () => false })
    t.after(() => host.close())
    const page = await open()
    const { partition } = page.drawer.session
    const temporary = page.drawer.accountId
    if (choice === 'signed in') f.jars.get(partition).set('site', 'manual')
    else assert.equal((await host.siteAuth('select_account', { site: 'example.com', browserProfile: temporary })).status, 'selected')
    page.drawer.close()
    f.state = 'active'
    const query = await read()
    assert.equal(query.deviceRead, undefined, JSON.stringify({ choice, query }))
    await release(query)
    assert.deepEqual([(await site()).browserProfile, f.sets.some(([target]) => target === partition)], [temporary, false])
  }
})

test('R3 one device authorization serves two sites in isolation; independent site logins never affect each other', async t => {
  const names = ['example.com', 'example.org']
  // Unified identity: one consent, then one managed account per site.
  const f = lifecycleFixture({ names })
  f.state = 'none'
  const unified = await lifecycleHost(f)
  t.after(() => unified.host.close())
  for (const name of [names[0], names[1], names[0]]) {
    const lease = await unified.read(name)
    assert.equal(lease.deviceRead, true, JSON.stringify(lease))
    await unified.release(lease)
    assert.equal(f.consents, 1)
  }
  const [first, second] = await Promise.all(names.map(name => unified.site(name)))
  assert.ok(first.browserProfile && second.browserProfile && first.browserProfile !== second.browserProfile)
  assert.deepEqual([first.accounts.length, second.accounts.length], [1, 1])
  // Each site is handed only its own session: a drawer on one never asks as the other.
  f.asks.length = 0
  for (const [name, row] of [[names[0], first], [names[1], second]]) {
    const signed = await unified.open(name)
    assert.equal(shown(signed), 'fixture')
    signed.drawer.close()
    const origin = 'https://' + name
    assert.deepEqual(f.asks.filter(([partition]) => partition === partitionOf(f, row.browserProfile)),
      [[partitionOf(f, row.browserProfile), origin + '/exchange'], [partitionOf(f, row.browserProfile), origin + '/who']])
  }
  // Independent site logins: no device at all, one account per site, each on its own.
  const g = lifecycleFixture({ names })
  const signed = {}
  const plain = await lifecycleHost(g, { deviceBrowser: false, identity: null,
    checkCommand: async tool => signed[tool.slice(0, tool.lastIndexOf('.'))]
      ? { logged_in: true, identity: signed[tool.slice(0, tool.lastIndexOf('.'))] } : false })
  t.after(() => plain.host.close())
  signed[names[0]] = 'alice'
  assert.deepEqual(await plain.host.siteAuth('check', { site: names[0] }), { logged_in: true })
  assert.deepEqual(await plain.host.siteAuth('check', { site: names[1] }), { logged_in: false })
  assert.equal((await plain.site(names[1])).browserProfile, undefined)
  signed[names[1]] = 'bob'
  assert.deepEqual(await plain.host.siteAuth('check', { site: names[1] }), { logged_in: true })
  const [alice, bob] = await Promise.all(names.map(name => plain.site(name)))
  assert.notEqual(alice.browserProfile, bob.browserProfile)
  for (const name of names) await plain.release(await plain.read(name))
  assert.deepEqual(plain.observed.slice(-2).map(([, partition]) => partition),
    [partitionOf(g, alice.browserProfile), partitionOf(g, bob.browserProfile)])
  assert.equal((await plain.host.siteAuth('disconnect', { site: names[1], browserProfile: bob.browserProfile })).status, 'disconnected')
  assert.deepEqual(await plain.host.siteAuth('check', { site: names[0] }), { logged_in: true })
  assert.equal((await plain.site(names[0])).browserProfile, alice.browserProfile)
})

// R4: account selection, verification and handover agree with each other.

const until = async (condition, what) => {
  for (let n = 0; n < 400 && !condition(); n++) await delay(5)
  assert.ok(condition(), what)
}
const settled = promise => promise.then(value => value, error => error)
// A verified managed account, selected, beside an independent account that has
// a session of its own.
async function twoAccounts() {
  const f = lifecycleFixture()
  const preset = websiteAccounts(f.stateDir, 'public')
  const managed = preset.pending('example.com')
  assert.equal(preset.verify('example.com', managed, 'fixture', { device: true }), true)
  const own = preset.pending('example.com')
  assert.equal(preset.verify('example.com', own, 'manual'), true)
  preset.select('example.com', managed)
  f.jars.set(partitionOf(f, own), new Map([['site', 'manual']]))
  return { f, managed, own, ...(await lifecycleHost(f)) }
}

test('R4 a page whose sign-in state cannot be read is not anonymous: the query stops and the account keeps its place', async t => {
  // What may come back about a page somebody signed in to: a site that fails and
  // answers no JSON for that partition alone, nothing conclusive, a failing
  // read, or a provider with no reader for it. None of them proves a signed-out page.
  for (const unreadable of ['503 and no JSON', 'unknown', 'reader fails', 'no reader']) {
    const f = lifecycleFixture()
    if (unreadable === 'no reader') f.noProbe = true
    else if (unreadable !== '503 and no JSON') f.answer = unreadable === 'unknown' ? 'unknown' : 'throws'
    const { host, read, release, site, open, observed } = await lifecycleHost(f, { checkCommand: async () => false })
    t.after(() => host.close())
    // A page opened before any account existed, then a manual sign-in in it.
    f.state = 'none'
    const page = await open()
    assert.equal(shown(page), null)
    const temporary = page.drawer.accountId
    const { partition } = page.drawer.session
    f.jars.get(partition).set('site', 'manual')
    if (unreadable === '503 and no JSON') f.unreadable = partition
    page.drawer.close()
    assert.equal(shown(await open()), 'manual')
    f.state = 'active'
    const before = [f.entered, f.tickets, f.sets.length, observed.length]
    const query = await settled(read())
    if (!query.error) await release(query)
    const row = await site()
    // The query stops: no ticket was asked for to find that out, nothing was
    // written and no channel was issued. The manual account stays selected with
    // the session it has.
    assert.deepEqual({
      error: query.error?.code, deviceRead: query.deviceRead, ticketsAsked: f.tickets - before[1], written: f.sets.length - before[2],
      channels: observed.length - before[3], tasks: host.tasks().length,
      selected: row.browserProfile === temporary ? 'manual account' : row.browserProfile ? 'another account' : 'none', accounts: row.accounts.length,
    }, { error: 'HOST_ACCOUNT_UNAVAILABLE', deviceRead: undefined, ticketsAsked: 0, written: 0, channels: 0, tasks: 0,
      selected: 'manual account', accounts: 1 }, unreadable)
    assert.deepEqual(f.jars.get(partition), new Map([['site', 'manual']]), unreadable)
  }
})

test('R4 the site’s own signed-out answer alone lets the device identity take a temporary page over; a signed-in one costs no authorization', async t => {
  // What happened for each page and device state, asserted together.
  const seen = []
  for (const state of ['active', 'expired']) {
    for (const [signedIn, outcome] of [[false, 'device'], [true, 'independent']]) {
      const f = lifecycleFixture()
      // The page is opened without a valid authorization; the query finds the state under test.
      f.state = 'none'
      const { host, read, release, site, open, observed } = await lifecycleHost(f, { checkCommand: async () => false })
      t.after(() => host.close())
      const page = await open()
      const temporary = page.drawer.accountId
      const { partition } = page.drawer.session
      if (signedIn) f.jars.get(partition).set('site', 'manual')
      page.drawer.close()
      f.state = state
      const before = [f.entered, f.sets.length, observed.length]
      const query = await settled(read())
      if (!query.error) await release(query)
      const row = await site()
      seen.push({ state, outcome, error: query.error?.code, deviceRead: query.deviceRead, probed: f.probed, ticketsAsked: f.entered - before[0],
        consents: f.consents, written: f.sets.length - before[1], channels: observed.length - before[2],
        partition: observed.at(-1)?.[1] === partition ? 'the page' : 'its own', tasks: host.tasks().length,
        selected: row.browserProfile === temporary ? 'manual account' : row.browserProfile ? 'another account' : 'none', accounts: row.accounts.length })
    }
  }
  const device = { error: undefined, deviceRead: true, probed: 1, ticketsAsked: 1, written: 1, channels: 1, partition: 'its own', tasks: 0,
    selected: 'another account', accounts: 1 }
  // The page was asked first, without a ticket: the device authorization was
  // never touched to learn that the account is independent.
  const independent = { error: undefined, deviceRead: undefined, probed: 1, ticketsAsked: 0, consents: 0, written: 0, channels: 1, partition: 'the page',
    tasks: 0, selected: 'manual account', accounts: 1 }
  assert.deepEqual(seen, [
    { state: 'active', outcome: 'device', consents: 0, ...device },
    { state: 'active', outcome: 'independent', ...independent },
    // An expired authorization is renewed for the device session alone.
    { state: 'expired', outcome: 'device', consents: 1, ...device },
    { state: 'expired', outcome: 'independent', ...independent },
  ])
})

test('R4 a choice that moves to another account ends the proof still running for the old one: its late callback writes, restores and publishes nothing', async t => {
  // What the site shows when it is opened right after, and how many tickets
  // were issued: one for the ended proof, and another only where a proof runs again.
  for (const [choice, shownNext, tickets] of [
    ['drawer, another account chosen', 'manual', 1],
    ['settings check, another account chosen', 'manual', 1],
    ['a choice that returns', 'fixture', 2],
    ['the account is disconnected', 'HOST_ACCOUNT_UNAVAILABLE', 1],
    ['the drawer closes', 'fixture', 2],
  ]) {
    const { f, managed, own, host, site, open } = await twoAccounts()
    t.after(() => { f.hold?.resolve(); f.verifyHold?.resolve(); host.close() })
    const shared = partitionOf(f, managed)
    f.hold = Promise.withResolvers()
    let pending
    const started = choice.startsWith('settings')
      ? settled(host.siteAuth('check', { site: 'example.com' }))
      : settled((pending = host.bindDrawer(new URL('https://example.com/'), () => {})))
    await until(() => f.entered === 1, 'the proof began')
    if (choice.includes('another account chosen')) await host.siteAuth('select_account', { site: 'example.com', browserProfile: own })
    else if (choice === 'a choice that returns') {
      await host.siteAuth('select_account', { site: 'example.com', browserProfile: own })
      await host.siteAuth('select_account', { site: 'example.com', browserProfile: managed })
    } else if (choice === 'the account is disconnected') await host.siteAuth('disconnect', { site: 'example.com', browserProfile: managed })
    else pending.cancel()
    f.hold.resolve()
    const late = await started
    assert.equal(late.accountId ? 'handed over: ' + (late.accountId === managed ? 'the old managed account' : 'another account') : late.code,
      'HOST_BINDING_CHANGED', JSON.stringify({ choice, status: late.logged_in }))
    // Nothing was written for the old account, and nothing asked with its session.
    assert.deepEqual([f.sets.length, f.asks.filter(([partition]) => partition === shared).length, host.tasks().length], [0, 0, 0], choice)
    const row = await site()
    if (choice === 'the account is disconnected') assert.deepEqual([row.browserProfile, row.accounts.map(account => account.browserProfile)], [undefined, [own]])
    // Only a choice changes the selection; a drawer that closes leaves it as it was.
    else assert.equal(row.browserProfile, shownNext === 'fixture' ? managed : own, choice)
    // The site can be opened at once, and shows the account that is selected now.
    const next = await open()
    assert.equal(shown(next), shownNext, choice)
    next.drawer?.close()
    assert.equal(f.tickets, tickets, choice)
  }
  // The proof had verified its candidate already when the choice moved on.
  {
    const { f, managed, own, host, site, open } = await twoAccounts()
    t.after(() => { f.verifyHold?.resolve(); host.close() })
    const shared = partitionOf(f, managed)
    f.verifyHold = Promise.withResolvers()
    const opening = settled(open())
    await until(() => f.asks.some(([, url]) => url.endsWith('/who')), 'the candidate was read')
    await host.siteAuth('select_account', { site: 'example.com', browserProfile: own })
    f.verifyHold.resolve()
    assert.equal(shown(await opening), 'HOST_BINDING_CHANGED')
    // The proved candidate was never published into the managed partition.
    assert.equal(f.sets.some(([partition]) => partition === shared), false)
    assert.deepEqual(f.asks.filter(([partition]) => partition === shared), [])
    assert.equal((await site()).browserProfile, own)
  }
})

test('R4 a command without a device session never runs in the managed partition, whatever the drawer, the switch or the provider', async t => {
  // Neither of the provider's two rules covers example.com.probe.
  const unsupported = read => settled(read('example.com', { tool: 'example.com.probe', toolId: 'example.com.probe' }))
  for (const scenario of ['drawer closed', 'drawer open', 'switch on, no provider']) {
    const f = lifecycleFixture()
    f.plain = ['example.com.probe']
    let managed
    if (scenario === 'switch on, no provider') {
      const preset = websiteAccounts(f.stateDir, 'public')
      managed = preset.pending('example.com')
      assert.equal(preset.verify('example.com', managed, 'fixture', { device: true }), true)
    }
    const { host, read, release, site, open, observed } = await lifecycleHost(f, scenario === 'switch on, no provider' ? { identity: null } : {})
    t.after(() => host.close())
    if (!managed) {
      // An audited read command, then the drawer on the verified account.
      const first = await read()
      assert.equal(first.deviceRead, true, JSON.stringify({ ...first, env: undefined }))
      await release(first)
      managed = (await site()).browserProfile
    }
    const page = scenario === 'drawer open' ? await open() : null
    const before = observed.length
    const refused = await unsupported(read)
    assert.equal(refused.error?.code, 'HOST_LOGIN_UNAVAILABLE', JSON.stringify({ scenario, ...refused, env: undefined }))
    // No channel was ever issued for it, so no partition of the site served it.
    assert.deepEqual([observed.length, host.tasks().length], [before, 0], scenario)
    page?.drawer.close()
  }
  {
    // The settings page offers a website login. For a managed account it would
    // open inside the partition the drawer shows.
    const f = lifecycleFixture()
    const { host, read, release } = await lifecycleHost(f)
    t.after(() => host.close())
    await release(await read())
    await assert.rejects(host.siteAuth('login', { site: 'example.com' }), { code: 'HOST_LOGIN_UNAVAILABLE' })
    assert.equal(host.tasks().length, 0)
  }
  {
    // An audited background read keeps its own path: one ticket per request, no partition.
    const f = lifecycleFixture()
    f.plain = f.direct = ['example.com.probe']
    const { host, read, release } = await lifecycleHost(f)
    t.after(() => host.close())
    await release(await read())
    const audited = await read('example.com', { tool: 'example.com.probe', toolId: 'example.com.probe' })
    assert.equal(audited.deviceRead, true, JSON.stringify({ ...audited, env: undefined }))
    await release(audited)
  }
  for (const selected of ['independent', 'managed']) {
    const f = lifecycleFixture()
    let own
    if (selected === 'independent') {
      const preset = websiteAccounts(f.stateDir, 'public')
      own = preset.pending('example.com')
      assert.equal(preset.verify('example.com', own, 'manual'), true)
    }
    const asked = []
    const { host, read, release, observed } = await lifecycleHost(f, { authorizeTarget: async (origin, label) => { asked.push([origin, label]); return false } })
    t.after(() => host.close())
    if (own) {
      // An independent account serves the command on its own, as before.
      const plain = await read('example.com', { tool: 'example.com.probe', toolId: 'example.com.probe' })
      assert.equal(plain.error, undefined, JSON.stringify({ ...plain, env: undefined }))
      await release(plain)
      assert.equal(observed.at(-1)[1], partitionOf(f, own))
    } else await release(await read())
    const response = await fetch(host.explorationEnv.WEBCLI_TARGET_ENDPOINT, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + host.explorationEnv.WEBCLI_TARGET_TOKEN },
      body: JSON.stringify({ action: 'acquire', params: { startUrl: 'https://example.com/' } }),
    }).then(value => value.json())
    // Exploration is asked about the site with the account it would use. A
    // device-managed one is never offered; an independent one still is.
    assert.deepEqual([asked, typeof response.error?.code], [[['https://example.com', own ? '账号 1' : undefined]], 'string'], JSON.stringify(response))
  }
})

// S02: site-level identity selection. Whether a site may share the device
// identity, which account it uses now and whether a command may run are three
// answers of their own. The first open from the drawer, a kept binding and a
// query all read the same selection.

// Where a request of the provider's session went: the partition the drawer is
// bound to, another persistent one, or a candidate in a partition of its own.
const place = shared => ([partition, url]) => [partition === shared ? 'managed' : partition.startsWith('persist:') ? 'persistent' : 'candidate',
  url.replace('https://example.com', '')]

test('S02 first open: a site never connected is signed in by the device identity before any page loads, with one ticket and no prompt', async t => {
  const f = lifecycleFixture()
  const { host, read, release, site, open } = await lifecycleHost(f, { checkCommand: async () => false })
  t.after(() => host.close())
  const first = await open()
  assert.equal(shown(first), 'fixture')
  const bound = first.drawer.accountId
  const shared = partitionOf(f, bound)
  assert.equal(websiteAccounts(f.stateDir, 'public').isManaged('example.com', bound), true)
  // Before the page: a candidate proves the identity in a partition of its own,
  // then the partition the drawer shows is read once more.
  assert.deepEqual(f.asks.map(place(shared)), [['candidate', '/exchange'], ['candidate', '/who'], ['managed', '/exchange'], ['managed', '/who']])
  assert.deepEqual([f.tickets, f.entered, f.consents, f.sets.length], [1, 1, 0, 2])
  assert.deepEqual([(await site()).accounts.length, host.tasks().length], [1, 0])
  first.drawer.close()
  // A query proves a candidate of its own; the drawer is handed the same account again.
  const query = await read()
  assert.equal(query.deviceRead, true, JSON.stringify({ ...query, env: undefined }))
  await release(query)
  assert.equal((await site()).browserProfile, bound)
  const again = await open()
  assert.deepEqual([shown(again), again.drawer.accountId === bound], ['fixture', true])
  again.drawer.close()
  assert.deepEqual([(await site()).accounts.length, f.tickets, f.consents, host.tasks().length], [1, 3, 0, 0])
})

test('S02 first open starts only with a valid authorization, the switch on, a sharing site and provider, and the site’s own business address', async t => {
  const seen = []
  // Each case opens the site as an ordinary anonymous page: no ticket, no prompt.
  const ordinary = async (label, setup = () => {}, options = {}, value = 'https://example.com/') => {
    const f = lifecycleFixture()
    setup(f)
    const { host, site, openAt } = await lifecycleHost(f, options)
    t.after(() => host.close())
    const page = await openAt(value)
    seen.push([label, shown(page), f.tickets, f.entered, f.consents, (await site()).accounts.length, host.tasks().length])
    page.drawer?.close()
  }
  for (const state of ['none', 'expired', 'revoked', 'disabled', 'missing', 'update', 'unavailable', 'waiting']) {
    await ordinary('authorization ' + state, f => { f.state = state })
  }
  await ordinary('switch off', () => {}, { deviceBrowser: false })
  await ordinary('no provider', () => {}, { identity: null })
  await ordinary('a site that shares nothing', f => { f.solo = ['example.com'] })
  await ordinary('a site of another build profile', f => { f.sites.get('example.com').profile = 'test' })
  await ordinary('HTTPS on a port of its own', f => { f.sites.get('example.com').homepage_url = 'https://example.com:8443/' }, {}, 'https://example.com:8443/')
  assert.deepEqual(seen, [
    ...['none', 'expired', 'revoked', 'disabled', 'missing', 'update', 'unavailable', 'waiting'].map(state => ['authorization ' + state, null, 0, 0, 0, 1, 0]),
    ['switch off', null, 0, 0, 0, 1, 0], ['no provider', null, 0, 0, 0, 1, 0], ['a site that shares nothing', null, 0, 0, 0, 1, 0],
    ['a site of another build profile', null, 0, 0, 0, 1, 0], ['HTTPS on a port of its own', null, 0, 0, 0, 1, 0],
  ])
  // An HTTP address of an HTTPS site, a port it did not declare, another address of
  // a loopback site, a helper host, an identity provider and an unrelated host bind
  // nothing at all, so they start nothing either.
  const f = lifecycleFixture()
  f.sites.get('example.com').runtime_allowed_hosts = ['https://api.example.com']
  const { host } = await lifecycleHost(f)
  t.after(() => host.close())
  for (const value of ['http://example.com/', 'https://example.com:8443/', 'https://api.example.com/', 'https://login.example.org/', 'https://other.example.com/']) {
    assert.equal(await host.bindDrawer(new URL(value), () => {}), null, value)
  }
  assert.deepEqual([f.tickets, f.entered, f.consents], [0, 0, 0])
  const local = lifecycleFixture()
  Object.assign(local.sites.get('example.com'), { match: ['127.0.0.1'], homepage_url: 'http://127.0.0.1:8080/',
    auth: { ...local.sites.get('example.com').auth, login_url: 'http://127.0.0.1:8080/login' } })
  const { host: near } = await lifecycleHost(local)
  t.after(() => near.close())
  for (const value of ['http://127.0.0.1/', 'http://127.0.0.1:9090/', 'http://localhost:8080/']) {
    assert.equal(await near.bindDrawer(new URL(value), () => {}), null, value)
  }
  assert.deepEqual([local.tickets, local.entered], [0, 0])
})

test('S02 the page a loopback development site declares is opened signed in as well, as the login scope admits such a page', async t => {
  const f = lifecycleFixture()
  Object.assign(f.sites.get('example.com'), { match: ['127.0.0.1'], homepage_url: 'http://127.0.0.1:8080/',
    auth: { ...f.sites.get('example.com').auth, login_url: 'http://127.0.0.1:8080/login' } })
  const { host, openAt } = await lifecycleHost(f)
  t.after(() => host.close())
  const signed = await openAt('http://127.0.0.1:8080/work')
  assert.equal(shown(signed), 'fixture')
  assert.deepEqual([f.tickets, f.entered, f.consents], [1, 1, 0])
  signed.drawer.close()
})

test('S02 a first open that proves nothing hands over no page and no account, and is not opened as an anonymous page instead; the next open proves again', async t => {
  for (const [fault, setup, code] of [
    ['the site exchange follows nobody', f => { f.noExchange = true }, 'HOST_DEVICE_EXPIRED'],
    ['the reader names nobody', f => { f.unverified = true }, 'HOST_DEVICE_UNVERIFIED'],
  ]) {
    const f = lifecycleFixture()
    setup(f)
    const { host, site, open } = await lifecycleHost(f)
    t.after(() => host.close())
    const refused = await open()
    assert.equal(refused.code, code, fault)
    // One ticket, for the candidate alone: nothing reached a persistent partition and no account exists.
    assert.deepEqual([f.tickets, f.sets.filter(([partition]) => partition.startsWith('persist:')).length, (await site()).accounts.length, host.tasks().length, f.consents],
      [1, 0, 0, 0, 0], fault)
    f.noExchange = false
    f.unverified = false
    const signed = await open()
    assert.equal(shown(signed), 'fixture', fault)
    signed.drawer.close()
    assert.deepEqual([(await site()).accounts.length, f.tickets], [1, 2], fault)
  }
})

test('S02 a first open interrupted while it waits binds nothing: a closed drawer, a mode change, a logout or a revocation each ends it', async t => {
  for (const [choice, code, next] of [
    ['drawer closes', 'HOST_BINDING_CHANGED', 'fixture'], ['mode changes', 'HOST_BINDING_CHANGED', 'fixture'],
    ['logout', 'HOST_ACCOUNT_UNAVAILABLE', null], ['revocation seen by the status', 'HOST_ACCOUNT_UNAVAILABLE', null],
  ]) {
    // Interrupted while the ticket is issued, and after the candidate was read already.
    for (const stage of ['ticket', 'identity read']) {
      const f = lifecycleFixture()
      const { host, site } = await lifecycleHost(f)
      t.after(() => { f.hold?.resolve(); f.verifyHold?.resolve(); host.close() })
      if (stage === 'identity read') f.verifyHold = Promise.withResolvers()
      else f.hold = Promise.withResolvers()
      let pending
      const asked = host.bindDrawer(new URL('https://example.com/'), () => {})
      // A first open proves an account first: the host answers once it has.
      assert.equal(typeof asked?.then, 'function', 'the drawer was handed over at once: ' + JSON.stringify({ choice, stage }))
      const opening = settled((pending = asked))
      if (stage === 'identity read') await until(() => f.asks.some(([, url]) => url.endsWith('/who')), 'the candidate was read')
      else await until(() => f.entered === 1, 'the proof began')
      if (choice === 'drawer closes') pending.cancel()
      else if (choice === 'mode changes') f.mode = 'dedicated'
      else if (choice === 'logout') { f.response = 1; assert.deepEqual(await host.siteAuth('logout_device', {}), { ok: true }) }
      else { f.state = 'revoked'; await host.siteAuth('status', {}) }
      f.hold?.resolve()
      f.verifyHold?.resolve()
      const late = await opening
      assert.equal(late.accountId ? 'handed over an account' : late.code, code, JSON.stringify({ choice, stage }))
      // The late answer wrote nothing that lasts and published no account.
      assert.deepEqual([f.sets.filter(([partition]) => partition.startsWith('persist:')).length, (await site()).accounts.length, host.tasks().length], [0, 0, 0],
        JSON.stringify({ choice, stage }))
      f.mode = undefined
      // The site opens at once afterwards: as the device identity again, or, once
      // the authorization ended, as an ordinary page.
      const again = await host.bindDrawer(new URL('https://example.com/'), () => {})
      const kept = (await again.session.cookies.get()).find(row => row.name === 'site')?.value ?? null
      assert.deepEqual([kept, (await site()).accounts.length], [next, 1], JSON.stringify({ choice, stage }))
      again.close()
    }
  }
})

test('S02 a first open in flight and a query, a settings action or another open on the same site never make two bindings', async t => {
  const f = lifecycleFixture()
  const { host, read, release, site, open } = await lifecycleHost(f, { checkCommand: async () => false })
  t.after(() => { f.hold?.resolve(); host.close() })
  f.hold = Promise.withResolvers()
  const asked = host.bindDrawer(new URL('https://example.com/'), () => {})
  // A first open proves an account first: the host answers once it has.
  assert.equal(typeof asked?.then, 'function', 'the drawer was handed over at once')
  const opening = settled(asked)
  await until(() => f.entered === 1, 'the proof began')
  // Every other use of the site is told to wait: none gets a device session, an account or a channel.
  const before = [f.tickets, f.sets.length, host.tasks().length, (await site()).accounts.length]
  assert.deepEqual([(await settled(read())).error?.code, (await open()).code], ['HOST_BUSY', 'HOST_BUSY'])
  await assert.rejects(host.siteAuth('check', { site: 'example.com' }), { code: 'HOST_BUSY' })
  await assert.rejects(host.siteAuth('add_account', { site: 'example.com' }), { code: 'HOST_BUSY' })
  assert.deepEqual([f.tickets, f.sets.length, host.tasks().length, (await site()).accounts.length], before)
  f.hold.resolve()
  const signed = await opening
  const row = await site()
  assert.deepEqual([row.accounts.length, row.browserProfile === signed.accountId, f.tickets, host.tasks().length], [1, true, 1, 0])
  // The other way round: a query still being allocated keeps a first open waiting too.
  f.hold = Promise.withResolvers()
  const query = settled(read())
  await until(() => f.entered === 2, 'the query asked for its ticket')
  assert.equal((await open()).code, 'HOST_BUSY')
  f.hold.resolve()
  await release(await query)
  signed.close()
  // One account serves both afterwards.
  const last = await open()
  assert.deepEqual([shown(last), last.drawer.accountId === signed.accountId, (await site()).accounts.length, host.tasks().length], ['fixture', true, 1, 0])
  last.drawer.close()
})

test('S02 one authorization signs two sites in, each in a managed partition of its own that asks only its own site', async t => {
  const names = ['example.com', 'example.org']
  const f = lifecycleFixture({ names })
  const { host, site, open } = await lifecycleHost(f)
  t.after(() => host.close())
  const accounts = new Map()
  for (const name of names) {
    const signed = await open(name)
    assert.equal(shown(signed), 'fixture', name)
    accounts.set(name, signed.drawer.accountId)
    signed.drawer.close()
  }
  assert.notEqual(accounts.get(names[0]), accounts.get(names[1]))
  // One ticket for each site, and one account on each.
  assert.deepEqual([f.tickets, f.entered, f.consents, ...(await Promise.all(names.map(name => site(name)))).map(row => row.accounts.length)], [2, 2, 0, 1, 1])
  f.asks.length = 0
  for (const name of names) {
    const again = await open(name)
    assert.equal(again.drawer.accountId, accounts.get(name), name)
    again.drawer.close()
  }
  // Each managed partition asked only its own site, and no other persistent partition asked that site.
  for (const name of names) {
    const own = partitionOf(f, accounts.get(name))
    assert.deepEqual(f.asks.filter(([partition]) => partition === own).map(([, url]) => url), ['https://' + name + '/exchange', 'https://' + name + '/who'], name)
    assert.equal(f.asks.some(([partition, url]) => partition !== own && partition.startsWith('persist:') && url.startsWith('https://' + name)), false, name)
  }
  assert.deepEqual([f.tickets, f.consents, host.tasks().length], [4, 0, 0])
})

test('S02 a command with only an audited background read asks a temporary page first: a page somebody signed in to keeps that identity, one that cannot be read stops the query', async t => {
  // Neither of the provider's rules covers example.com.probe as a browser session;
  // the audited background read alone serves it, with one ticket per request.
  const seen = []
  // What the provider's reader says about the page somebody signed in to: its user, or nothing, because the site's identity endpoint fails for that partition alone.
  for (const readable of [true, false]) {
    const f = lifecycleFixture()
    f.plain = f.direct = ['example.com.probe']
    const { host, read, release, site, open, observed } = await lifecycleHost(f, { checkCommand: async () => false })
    t.after(() => host.close())
    // A page opened before any account existed, at a time without a valid
    // authorization, then a manual sign-in in it.
    f.state = 'none'
    const page = await open()
    assert.equal(shown(page), null)
    const temporary = page.drawer.accountId
    const { partition } = page.drawer.session
    f.jars.get(partition).set('site', 'manual')
    if (!readable) f.unreadable = partition
    page.drawer.close()
    assert.equal(shown(await open()), 'manual')
    f.state = 'active'
    const before = [f.sets.length, observed.length]
    const query = await settled(read('example.com', { tool: 'example.com.probe', toolId: 'example.com.probe' }))
    if (!query.error) await release(query)
    const row = await site()
    seen.push({ readable, error: query.error?.code, deviceRead: query.deviceRead, probed: f.probed, ticketsAsked: f.audited,
      written: f.sets.length - before[0], channels: observed.length - before[1],
      partition: observed.length === before[1] ? 'none' : observed.at(-1)?.[1] === partition ? 'the page' : 'its own', tasks: host.tasks().length,
      selected: row.browserProfile === temporary ? 'manual account' : row.browserProfile ? 'another account' : 'none', accounts: row.accounts.length,
      session: [...f.jars.get(partition)].map(([name]) => name).join() })
  }
  assert.deepEqual(seen, [
    // The signed-in page is an independent account: the command runs there, with no ticket and no device state.
    { readable: true, error: undefined, deviceRead: undefined, probed: 1, ticketsAsked: 0, written: 0, channels: 1, partition: 'the page',
      tasks: 0, selected: 'manual account', accounts: 1, session: 'site' },
    // A page that cannot be read proves nothing: the query stops before any ticket, channel or request.
    { readable: false, error: 'HOST_ACCOUNT_UNAVAILABLE', deviceRead: undefined, probed: 1, ticketsAsked: 0, written: 0, channels: 0, partition: 'none',
      tasks: 0, selected: 'manual account', accounts: 1, session: 'site' },
  ])
})

test('S02 a temporary page that is explicitly anonymous gives way to the device identity for a command with only an audited background read, which keeps its own path', async t => {
  // The same command with a browser session of its own, for comparison.
  for (const plain of [true, false]) {
    const f = lifecycleFixture()
    const tool = plain ? 'example.com.probe' : 'example.com.read'
    if (plain) f.plain = f.direct = [tool]
    const { host, read, release, site, open } = await lifecycleHost(f, { checkCommand: async () => false })
    t.after(() => host.close())
    // No valid authorization when the page is opened; it becomes valid before the query.
    f.state = 'none'
    const page = await open()
    assert.equal(shown(page), null)
    page.drawer.close()
    f.state = 'active'
    const before = [f.entered + f.audited, f.sets.length]
    const query = await settled(read('example.com', { tool, toolId: tool }))
    assert.equal(query.error, undefined, JSON.stringify({ plain, ...query, env: undefined }))
    await release(query)
    const row = await site()
    // The page was asked first, without a ticket. The audited read then keeps its
    // path: one ticket, no login state installed anywhere; the anonymous page stays
    // what it was. A command with a browser session installs its own candidate and
    // the verified identity takes the site over.
    assert.deepEqual([f.probed, f.entered + f.audited - before[0], f.sets.length - before[1], query.deviceRead, row.accounts.length,
      row.browserProfile === page.drawer.accountId, host.tasks().length, f.consents],
    plain ? [1, 1, 0, true, 1, true, 0, 0] : [1, 1, 1, true, 1, false, 0, 0], JSON.stringify({ plain }))
  }
})

test('S02 a page probe that is interrupted while it waits is followed by nothing: no ticket, no write, and the page keeps its place', async t => {
  // What ends a query while the provider's reader is still asked about the page.
  for (const [choice, act] of [
    ['browser mode changes', f => { f.mode = 'dedicated' }],
    ['device authorization is logged out', async (f, host) => { f.response = 1; await host.siteAuth('logout_device', {}) }],
    ['another conversation is chosen', (_f, host) => host.select('two')],
  ]) {
    const f = lifecycleFixture()
    f.plain = f.direct = ['example.com.probe']
    const { host, read, site, open, observed } = await lifecycleHost(f, { checkCommand: async () => false })
    t.after(() => { f.probeHold?.resolve(); host.close() })
    f.state = 'none'
    const page = await open()
    const { partition } = page.drawer.session
    page.drawer.close()
    f.state = 'active'
    f.probeHold = Promise.withResolvers()
    const before = [f.entered + f.audited, f.sets.length, observed.length]
    const query = settled(read('example.com', { tool: 'example.com.probe', toolId: 'example.com.probe' }))
    await until(() => f.probed === 1, 'the page was asked')
    await act(f, host)
    f.probeHold.resolve()
    const late = await query
    f.mode = undefined
    host.select('one')
    // The reader said anonymous, but nothing may follow for a query that was ended meanwhile.
    assert.deepEqual({ error: late.error?.code, deviceRead: late.deviceRead, ticketsAsked: f.entered + f.audited - before[0], written: f.sets.length - before[1],
      channels: observed.length - before[2], tasks: host.tasks().length, session: [...f.jars.get(partition)].map(([name]) => name).join() },
    { error: 'HOST_BINDING_CHANGED', deviceRead: undefined, ticketsAsked: 0, written: 0, channels: 0, tasks: 0, session: '' }, choice)
    // The anonymous page is still what it was: a temporary browse, selected, with no account added.
    const row = await site()
    assert.deepEqual([row.accounts.length, row.browserProfile === page.drawer.accountId], [1, true], choice)
  }
})

// S02-R2: an identity still being chosen when the account, the conversation,
// the browser mode or the device authorization changes; a site the provider
// has nothing for; and a managed account the user disconnects.

// A page opened before any account existed, with somebody signed in to it by
// hand, and a valid authorization again: a temporary browse the device
// identity may take over only while the provider's reader says nobody signed
// in there. The page is closed; its account stays selected.
async function signedInPage() {
  const f = lifecycleFixture()
  f.state = 'none'
  const h = await lifecycleHost(f, { checkCommand: async () => false })
  const page = await h.open()
  assert.equal(shown(page), null)
  const temporary = page.drawer.accountId
  const { partition } = page.drawer.session
  f.jars.get(partition).set('site', 'manual')
  page.drawer.close()
  f.state = 'active'
  return { ...h, f, temporary, partition }
}

// Two accounts of one site: a temporary page and, beside it, an independent
// account the user signed in to earlier. The page is what was browsed last.
function pageBesideAccount() {
  const f = lifecycleFixture()
  f.state = 'none'
  const preset = websiteAccounts(f.stateDir, 'public')
  const own = preset.pending('example.com'), temporary = preset.pending('example.com')
  preset.browse('example.com', temporary)
  preset.verify('example.com', own, 'manual')
  const file = path.join(f.stateDir, 'accounts-' + digest('public') + '.json')
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
  stored.records[0][1].selected = temporary
  fs.writeFileSync(file, JSON.stringify(stored))
  f.jars.set(partitionOf(f, own), new Map([['site', 'manual']]))
  return { f, own, temporary }
}

test('S02-R2 a page answered after its account was disconnected issues nothing: the late answer keeps no account, asks no ticket and reaches no channel', async t => {
  // What the provider's reader says about the page once it is released: the
  // user who signed in to it by hand, or nobody. Nothing of the site runs
  // while the page is asked, so the user's disconnect goes through either way.
  const seen = []
  for (const signedIn of [true, false]) {
    const { f, host, read, release, site, observed, temporary, partition } = await signedInPage()
    t.after(() => { f.probeHold?.resolve(); host.close() })
    if (!signedIn) f.jars.get(partition).clear()
    f.probeHold = Promise.withResolvers()
    const before = [f.entered + f.audited, f.sets.length, observed.length]
    const query = settled(read())
    await until(() => f.probed === 1, 'the page was asked')
    assert.equal((await host.siteAuth('disconnect', { site: 'example.com', browserProfile: temporary })).status, 'disconnected')
    f.probeHold.resolve()
    const late = await query
    const row = await site()
    if (!late.error) await release(late)
    // A disconnect retires the reference and erases nothing: the page's own session stays as it was.
    seen.push({ signedIn, error: late.error?.code, deviceRead: late.deviceRead, ticketsAsked: f.entered + f.audited - before[0],
      written: f.sets.length - before[1], channels: observed.length - before[2], tasks: host.tasks().length,
      accounts: row.accounts.length, selected: row.browserProfile ?? null, session: [...f.jars.get(partition)].map(([name]) => name).join() })
  }
  assert.deepEqual(seen, [
    { signedIn: true, error: 'HOST_BINDING_CHANGED', deviceRead: undefined, ticketsAsked: 0, written: 0, channels: 0, tasks: 0, accounts: 0, selected: null, session: 'site' },
    { signedIn: false, error: 'HOST_BINDING_CHANGED', deviceRead: undefined, ticketsAsked: 0, written: 0, channels: 0, tasks: 0, accounts: 0, selected: null, session: '' },
  ])
})

test('S02-R2 a conversation that moves away and back while a page is asked ends that query as well: the selection is not read as the same account it was', async t => {
  for (const back of [false, true]) {
    const { f, host, read, release, site, observed, temporary } = await signedInPage()
    t.after(() => { f.probeHold?.resolve(); host.close() })
    f.probeHold = Promise.withResolvers()
    const before = [f.entered + f.audited, f.sets.length, observed.length]
    const query = settled(read())
    await until(() => f.probed === 1, 'the page was asked')
    host.select('another conversation')
    if (back) host.select('one')
    f.probeHold.resolve()
    const late = await query
    host.select('one')
    if (!late.error) await release(late)
    const row = await site()
    // The page stays what it was: a temporary browse, selected, with the session it had.
    assert.deepEqual({ back, error: late.error?.code, ticketsAsked: f.entered + f.audited - before[0], written: f.sets.length - before[1],
      channels: observed.length - before[2], tasks: host.tasks().length, accounts: row.accounts.length, selected: row.browserProfile,
      temporary: websiteAccounts(f.stateDir, 'public').isTemporary('example.com', temporary) },
    { back, error: 'HOST_BINDING_CHANGED', ticketsAsked: 0, written: 0, channels: 0, tasks: 0, accounts: 1, selected: temporary, temporary: true })
  }
})

test('S02-R2 a choice made while a page is asked takes effect, and the answer asked of the page before it is dropped; the account chosen serves the next query', async t => {
  // The user moves the site to another account, or chooses the page itself:
  // the same account by ID, no longer a temporary browse.
  for (const choice of ['another account', 'the page itself']) {
    const { f, own, temporary } = pageBesideAccount()
    const chosen = choice === 'the page itself' ? temporary : own
    const { host, read, release, site, open, observed } = await lifecycleHost(f, { checkCommand: async () => false })
    t.after(() => { f.probeHold?.resolve(); host.close() })
    const page = await open()
    assert.deepEqual([shown(page), page.drawer.accountId === temporary], [null, true])
    f.jars.get(page.drawer.session.partition).set('site', 'manual')
    page.drawer.close()
    f.state = 'active'
    f.probeHold = Promise.withResolvers()
    const before = [f.entered + f.audited, f.sets.length, observed.length, f.probed]
    const query = settled(read())
    await until(() => f.probed === before[3] + 1, 'the page was asked')
    // Nothing of the site runs while the page is asked, so the choice goes through.
    assert.equal((await host.siteAuth('select_account', { site: 'example.com', browserProfile: chosen })).status, 'selected')
    f.probeHold.resolve()
    const late = await query
    const row = await site()
    assert.deepEqual({ choice, error: late.error?.code, ticketsAsked: f.entered + f.audited - before[0], written: f.sets.length - before[1],
      channels: observed.length - before[2], tasks: host.tasks().length, accounts: row.accounts.length, selected: row.browserProfile === chosen },
    { choice, error: 'HOST_BINDING_CHANGED', ticketsAsked: 0, written: 0, channels: 0, tasks: 0, accounts: 2, selected: true })
    // The account chosen serves the site now, on its own session and without
    // the device. Nothing is asked about the page again.
    f.probeHold = undefined
    const next = await read()
    assert.equal(next.error, undefined, choice)
    assert.equal(next.deviceRead, undefined)
    await release(next)
    assert.deepEqual([observed.at(-1)[1] === partitionOf(f, chosen), f.probed - before[3] - 1, f.entered + f.audited - before[0], host.tasks().length],
      [true, 0, 0, 0], choice)
  }
})

test('S02-R2 a mode change, a logout or a revocation seen while a signed-in page is asked ends the query before its answer is used; the next query, with things as they were, succeeds', async t => {
  for (const [choice, act, restore] of [
    ['browser mode changes', f => { f.mode = 'dedicated' }, f => { f.mode = undefined }],
    ['device authorization is logged out', async (f, host) => { f.response = 1; await host.siteAuth('logout_device', {}) }, f => { f.state = 'active' }],
    ['a revocation is seen by the status', async (f, host) => { f.state = 'revoked'; await host.siteAuth('status', {}) }, f => { f.state = 'active' }],
  ]) {
    const { f, host, read, release, site, observed, temporary, partition } = await signedInPage()
    t.after(() => { f.probeHold?.resolve(); host.close() })
    f.probeHold = Promise.withResolvers()
    const before = [f.entered + f.audited, f.sets.length, observed.length]
    const query = settled(read())
    await until(() => f.probed === 1, 'the page was asked')
    await act(f, host)
    f.probeHold.resolve()
    const late = await query
    const row = await site()
    assert.deepEqual({ choice, error: late.error?.code, deviceRead: late.deviceRead, ticketsAsked: f.entered + f.audited - before[0],
      written: f.sets.length - before[1], channels: observed.length - before[2], tasks: host.tasks().length,
      accounts: row.accounts.length, selected: row.browserProfile },
    { choice, error: 'HOST_BINDING_CHANGED', deviceRead: undefined, ticketsAsked: 0, written: 0, channels: 0, tasks: 0, accounts: 1, selected: temporary }, choice)
    // The page is still a temporary browse with the session it had.
    assert.deepEqual([websiteAccounts(f.stateDir, 'public').isTemporary('example.com', temporary), f.jars.get(partition)], [true, new Map([['site', 'manual']])], choice)
    // With things as they were, the next query is answered as before: the page
    // was signed in to by hand, so it is kept and serves the query itself.
    restore(f)
    f.probeHold = undefined
    const next = await read()
    assert.equal(next.error, undefined, choice)
    assert.equal(next.deviceRead, undefined)
    await release(next)
    const kept = await site()
    assert.deepEqual([f.entered + f.audited - before[0], f.sets.length - before[1], kept.browserProfile === temporary, kept.accounts.length, host.tasks().length],
      [0, 0, true, 1, 0], choice)
  }
})

test('S02-R2 a disconnect or a choice refused because the site is busy leaves the selection as it was, and the page asked meanwhile serves its query as before', async t => {
  for (const action of ['disconnect', 'select_account']) {
    const { f, own, temporary } = pageBesideAccount()
    const { host, read, release, site, open, observed } = await lifecycleHost(f, { checkCommand: async () => false })
    t.after(() => { f.probeHold?.resolve(); host.close() })
    const page = await open()
    f.jars.get(page.drawer.session.partition).set('site', 'manual')
    page.drawer.close()
    f.state = 'active'
    // A write of the site still holds its channel, so the site is busy.
    const running = await read('example.com', { tool: 'example.com.write', toolId: 'example.com.write', write: true, writeAuthorized: true })
    assert.equal(running.error, undefined, JSON.stringify({ action, ...running, env: undefined }))
    f.probeHold = Promise.withResolvers()
    const before = [f.entered + f.audited, f.sets.length, observed.length, f.probed]
    const query = settled(read())
    await until(() => f.probed === before[3] + 1, 'the page was asked')
    await assert.rejects(host.siteAuth(action, { site: 'example.com', browserProfile: action === 'disconnect' ? temporary : own }), { code: 'HOST_BUSY' })
    // The refusal changed nothing: the page is still the selected account, and still a temporary browse.
    const row = await site()
    assert.deepEqual([row.browserProfile, row.accounts.length, websiteAccounts(f.stateDir, 'public').isTemporary('example.com', temporary)], [temporary, 2, true], action)
    await release(running)
    f.probeHold.resolve()
    const late = await query
    assert.equal(late.error, undefined, action)
    await release(late)
    // Nobody ended the query: the page was signed in to by hand, so it is kept
    // and served the query there, with nothing asked of the device.
    const kept = await site()
    assert.deepEqual([late.deviceRead, f.entered + f.audited - before[0], f.sets.length - before[1], observed.length - before[2], kept.browserProfile === temporary,
      websiteAccounts(f.stateDir, 'public').isTemporary('example.com', temporary), host.tasks().length],
    [undefined, 0, 0, 1, true, false, 0], action)
  }
})

test('S02-R2 with the provider installed and the switch on, a site the device identity never serves keeps its own sign-in: a page somebody signed in to is not asked of the provider', async t => {
  // The provider has neither a browser session nor a reviewed rule for this
  // command, and no reader of the site alone. Whether it lists the site as one
  // that signs in by itself makes no difference to that.
  const seen = []
  for (const independent of [false, true]) {
    const f = lifecycleFixture()
    Object.assign(f, { plain: ['example.com.read'], solo: ['example.com'], direct: [], independent })
    f.state = 'none'
    const { host, read, release, site, open, observed } = await lifecycleHost(f, { checkCommand: async () => false })
    t.after(() => host.close())
    const page = await open()
    const temporary = page.drawer.accountId
    const { partition } = page.drawer.session
    f.jars.get(partition).set('site', 'manual')
    page.drawer.close()
    f.state = 'active'
    const before = [f.entered + f.audited, f.sets.length, observed.length]
    const query = await settled(read())
    if (!query.error) await release(query)
    const row = await site()
    seen.push({ independent, error: query.error?.code, deviceRead: query.deviceRead, probed: f.probed, ticketsAsked: f.entered + f.audited - before[0],
      consents: f.consents, written: f.sets.length - before[1], channels: observed.length - before[2],
      place: observed.length === before[2] ? 'none' : observed.at(-1)?.[1] === partition ? 'the page' : 'another',
      tasks: host.tasks().length, selected: row.browserProfile === temporary ? 'the page' : 'another account', accounts: row.accounts.length })
  }
  assert.deepEqual(seen, [
    // The query runs on the page's own session, as before the provider was
    // asked about pages: nothing is asked of the provider or of the device.
    { independent: false, error: undefined, deviceRead: undefined, probed: 0, ticketsAsked: 0, consents: 0, written: 0, channels: 1, place: 'the page',
      tasks: 0, selected: 'the page', accounts: 1 },
    // A site that signs in by itself is led to its own login page, which this
    // host cannot open; the provider is not asked to prove anything first.
    { independent: true, error: 'HOST_LOGIN_CANCELLED', deviceRead: undefined, probed: 0, ticketsAsked: 0, consents: 0, written: 0, channels: 1, place: 'the page',
      tasks: 0, selected: 'the page', accounts: 1 },
  ])
})

test('S02-R2 a policy that refuses the package of a command is not a site without device identity: a temporary page is not handed to that command', async t => {
  const f = lifecycleFixture()
  f.refuse = ['example.com.read']
  f.state = 'none'
  const { host, read, release, site, open, observed } = await lifecycleHost(f, { checkCommand: async () => false })
  t.after(() => host.close())
  const page = await open()
  f.jars.get(page.drawer.session.partition).set('site', 'manual')
  page.drawer.close()
  f.state = 'active'
  const before = [f.entered + f.audited, f.sets.length, observed.length]
  const query = await settled(read())
  if (!query.error) await release(query)
  // The refusal is reported, as it is when the device identity is asked to run
  // the command; it does not pass as a site the provider never serves.
  assert.deepEqual([query.error?.code, f.entered + f.audited - before[0], f.sets.length - before[1], observed.length - before[2], host.tasks().length],
    ['HOST_BINDING_CHANGED', 0, 0, 0, 0])
  assert.equal((await site()).browserProfile, page.drawer.accountId)
})

test('S02-R2 one host and one provider serve a sharing site and a site they have nothing for: each keeps its own account, and a disconnect on one leaves the other as it was', async t => {
  const names = ['example.com', 'solo.example.org']
  const f = lifecycleFixture({ names })
  f.alone = [names[1]]
  const { host, read, release, site, open, observed } = await lifecycleHost(f)
  t.after(() => host.close())
  // The sharing site is signed in by the device identity when it is first opened.
  const signed = await open(names[0])
  assert.equal(shown(signed), 'fixture')
  const managed = signed.drawer.accountId
  signed.drawer.close()
  // The other one opens as an ordinary page; somebody signs in to it by hand.
  const page = await open(names[1])
  assert.equal(shown(page), null)
  const own = page.drawer.accountId
  const { partition } = page.drawer.session
  f.jars.get(partition).set('site', 'manual')
  page.drawer.close()
  // Alternating: each keeps its identity, and only the sharing site asks the device.
  const before = [f.entered + f.audited, f.probed]
  const shared = await read(names[0])
  assert.equal(shared.deviceRead, true, JSON.stringify({ ...shared, env: undefined }))
  await release(shared)
  const manual = await read(names[1])
  assert.equal(manual.error, undefined, JSON.stringify({ ...manual, env: undefined }))
  assert.equal(manual.deviceRead, undefined)
  await release(manual)
  assert.equal(observed.at(-1)[1], partition)
  const again = await open(names[0])
  assert.deepEqual([shown(again), again.drawer.accountId === managed], ['fixture', true])
  again.drawer.close()
  const mine = await open(names[1])
  assert.deepEqual([shown(mine), mine.drawer.accountId === own], ['manual', true])
  mine.drawer.close()
  // Neither page is asked about: a managed account is proved by the device
  // session alone, and the other site never uses the device identity.
  assert.deepEqual([(await site(names[0])).browserProfile, (await site(names[1])).browserProfile, f.probed - before[1], f.consents], [managed, own, 0, 0])
  // Disconnecting the managed account of the sharing site ends that alone: the
  // manual account of the other site still serves its query, and the device
  // authorization is as it was.
  const tickets = f.entered + f.audited
  assert.equal((await host.siteAuth('disconnect', { site: names[0], browserProfile: managed })).status, 'disconnected')
  const still = await read(names[1])
  assert.equal(still.error, undefined, JSON.stringify({ ...still, env: undefined }))
  await release(still)
  assert.deepEqual([observed.at(-1)[1] === partition, f.entered + f.audited - tickets, f.state, host.tasks().length], [true, 0, 'active', 0])
  // The other way round as well, and the sharing site stays disconnected.
  assert.equal((await host.siteAuth('disconnect', { site: names[1], browserProfile: own })).status, 'disconnected')
  assert.deepEqual([(await site(names[0])).accounts.length, (await site(names[1])).accounts.length, shown(await open(names[0])), f.entered + f.audited - tickets],
    [0, 0, 'HOST_ACCOUNT_UNAVAILABLE', 0])
})

test('S02-R2 the last managed account, disconnected by the user, is not connected again: reopening the site and querying it, in this host or a rebuilt one, keep it disconnected', async t => {
  // Two ways back to the site, the drawer first or a query first, each in the
  // host that saw the disconnect and in one rebuilt on the same data directory.
  for (const rebuilt of [false, true]) for (const first of ['drawer', 'query']) {
    const f = lifecycleFixture()
    let h = await lifecycleHost(f)
    t.after(() => h.host.close())
    const signed = await h.open()
    assert.equal(shown(signed), 'fixture')
    const bound = signed.drawer.accountId
    const shared = partitionOf(f, bound)
    signed.drawer.close()
    if (rebuilt) { h.host.close(); h = await lifecycleHost(f) }
    assert.deepEqual([(await h.site()).accounts.length, f.tickets], [1, 1])
    assert.equal((await h.host.siteAuth('disconnect', { site: 'example.com', browserProfile: bound })).status, 'disconnected')
    const before = [f.entered + f.audited, f.sets.length, h.observed.length, f.asks.length]
    const opened = [], asked = []
    const openIt = async () => { const value = await h.open(); opened.push(value.code ?? 'handed over: ' + value.user); value.drawer?.close() }
    const readIt = async () => { const value = await settled(h.read()); asked.push(value.error?.code ?? 'issued'); if (!value.error) await h.release(value) }
    if (first === 'drawer') { await openIt(); await readIt() } else { await readIt(); await openIt() }
    const row = await h.site()
    // Nothing was asked of the device, no channel was issued and no page of the
    // site was asked for its session. The site is not back to never connected,
    // and the old partition keeps its data.
    assert.deepEqual([rebuilt, first, opened, asked, f.entered + f.audited - before[0], f.sets.length - before[1], h.observed.length - before[2],
      f.asks.length - before[3], f.consents, row.accounts.length, row.browserProfile, h.host.tasks().length,
      websiteAccounts(f.stateDir, 'public').unconnected('example.com'), f.jars.get(shared)?.get('site')],
    [rebuilt, first, ['HOST_ACCOUNT_UNAVAILABLE'], ['HOST_ACCOUNT_UNAVAILABLE'], 0, 0, 0, 0, 0, 0, undefined, 0, false, 'fixture'],
    JSON.stringify({ rebuilt, first }))
  }
})

test('S02-R2 after the managed account is disconnected, an account the user chooses serves the site again on its own; the device is asked for nothing', async t => {
  const { f, managed, own, host, read, release, site, open, observed } = await twoAccounts()
  t.after(() => host.close())
  const signed = await open()
  assert.equal(shown(signed), 'fixture')
  signed.drawer.close()
  const before = [f.entered + f.audited, f.sets.length, observed.length]
  assert.equal((await host.siteAuth('disconnect', { site: 'example.com', browserProfile: managed })).status, 'disconnected')
  assert.deepEqual([shown(await open()), (await settled(read())).error?.code], ['HOST_ACCOUNT_UNAVAILABLE', 'HOST_ACCOUNT_UNAVAILABLE'])
  // The site has another account: the user chooses it.
  assert.equal((await host.siteAuth('select_account', { site: 'example.com', browserProfile: own })).status, 'selected')
  const next = await read()
  assert.equal(next.error, undefined, JSON.stringify({ ...next, env: undefined }))
  assert.equal(next.deviceRead, undefined)
  await release(next)
  assert.deepEqual([observed.at(-1)[1] === partitionOf(f, own), f.entered + f.audited - before[0], f.sets.length - before[1], host.tasks().length], [true, 0, 0, 0])
})

test('S02-R2 two queries asked about the same anonymous page at once are both served: an account another task of the site publishes is not a choice of the user', async t => {
  const f = lifecycleFixture()
  f.state = 'none'
  const { host, read, release, site, open, observed } = await lifecycleHost(f, { checkCommand: async () => false })
  t.after(() => { f.probeHold?.resolve(); host.close() })
  const page = await open()
  const temporary = page.drawer.accountId
  page.drawer.close()
  f.state = 'active'
  f.probeHold = Promise.withResolvers()
  const before = [f.entered + f.audited, observed.length]
  const queries = [settled(read()), settled(read())]
  await until(() => f.probed === 2, 'the page was asked twice')
  f.probeHold.resolve()
  const leases = await Promise.all(queries)
  assert.deepEqual(leases.map(lease => lease.error?.code ?? 'issued'), ['issued', 'issued'])
  for (const lease of leases) assert.equal(lease.deviceRead, true)
  await Promise.all(leases.map(release))
  const row = await site()
  // Each query proved a candidate of its own; the identity published the same account twice, and the page gave way to it.
  assert.deepEqual([f.entered + f.audited - before[0], observed.length - before[1], row.accounts.length, row.browserProfile === temporary, host.tasks().length], [2, 2, 1, false, 0])
})

test('S02-R2 a query ended by a disconnect on one site leaves a task of another site, and the device authorization, as they were', async t => {
  const names = ['example.com', 'example.org']
  const f = lifecycleFixture({ names })
  const { host, read, release, site, open } = await lifecycleHost(f, { checkCommand: async () => false })
  t.after(() => { f.probeHold?.resolve(); host.close() })
  // A task of the other site, on a managed account of its own, still running.
  const running = await read(names[1])
  assert.equal(running.deviceRead, true, JSON.stringify({ ...running, env: undefined }))
  const other = (await site(names[1])).browserProfile
  f.state = 'none'
  const page = await open(names[0])
  const temporary = page.drawer.accountId
  f.jars.get(page.drawer.session.partition).set('site', 'manual')
  page.drawer.close()
  f.state = 'active'
  f.probeHold = Promise.withResolvers()
  const query = settled(read(names[0]))
  await until(() => f.probed === 1, 'the page was asked')
  assert.equal((await host.siteAuth('disconnect', { site: names[0], browserProfile: temporary })).status, 'disconnected')
  f.probeHold.resolve()
  assert.equal((await query).error?.code, 'HOST_BINDING_CHANGED')
  assert.deepEqual([host.tasks().map(task => task.siteName), (await site(names[1])).browserProfile === other, (await site(names[0])).accounts.length, f.state],
    [[names[1]], true, 0, 'active'])
  await release(running)
  assert.equal(host.tasks().length, 0)
})

// S02-R3: a site the user disconnected is reconnected from the settings page,
// and a page browsed anonymously before the authorization was valid is signed
// in when its business link is opened again.

// A managed account the device identity signed in, which the user then
// disconnects. The site keeps its record and selects nothing.
async function disconnectedSite() {
  const f = lifecycleFixture()
  const h = await lifecycleHost(f)
  const signed = await h.open()
  assert.equal(shown(signed), 'fixture')
  const old = signed.drawer.accountId
  signed.drawer.close()
  assert.equal((await h.host.siteAuth('disconnect', { site: 'example.com', browserProfile: old })).status, 'disconnected')
  return { ...h, f, old, oldPartition: partitionOf(f, old) }
}
// A disconnected site that keeps an independent account the user may choose.
async function disconnectedWithAccount() {
  const h = await twoAccounts()
  assert.equal((await h.host.siteAuth('disconnect', { site: 'example.com', browserProfile: h.managed })).status, 'disconnected')
  return h
}
// A page opened before any account existed, at a time without a valid
// authorization: a temporary browse the site shows as anonymous. The
// authorization is as given when the page is opened again.
async function anonymousPage(f, state = 'active', options = {}) {
  f.state = 'none'
  const h = await lifecycleHost(f, { checkCommand: async () => false, ...options })
  const page = await h.open()
  assert.equal(shown(page), null)
  f.state = state
  return { ...h, f, page, temporary: page.drawer.accountId, partition: page.drawer.session.partition }
}
const reconnect = (host, site = 'example.com') => settled(host.siteAuth('reconnect_site', { site }))
// A reconnect's answer as every request gives it, the website and its status. The account a connected answer names is looked at where the records are read afterwards (S02-R6).
const said = ({ site, status }) => ({ site, status })
// The partitions a device login state was installed in that last, as a
// drawer's or an account's partition does.
const managedWritten = f => f.sets.filter(([partition]) => partition.startsWith('persist:')).map(([partition]) => partition)

test('S02-R3 the user reconnects a disconnected site from the settings page: a new managed partition is proved before the account is published, and the drawer and a query use that identity', async t => {
  const { f, host, read, release, site, open, old, oldPartition } = await disconnectedSite()
  t.after(() => host.close())
  // The status names the site as one the user disconnected, not as never used, and says the device identity may reconnect it. Reading the status asks for no ticket.
  const before = [f.tickets, f.entered, f.sets.length, f.asks.length, f.probed]
  let row = await site()
  assert.deepEqual([row.accounts.length, row.browserProfile, row.disconnected, row.deviceReconnect, f.tickets - before[0], f.probed - before[4]],
    [0, undefined, true, true, 0, 0])
  assert.deepEqual(said(await reconnect(host)), { site: 'example.com', status: 'connected' })
  row = await site()
  const fresh = row.browserProfile
  // A new account, in a managed partition of its own. The disconnected one is neither reused nor asked, and its partition keeps its data.
  const shared = partitionOf(f, fresh)
  assert.deepEqual([row.accounts.length, row.disconnected, row.deviceReconnect, fresh === old, shared === oldPartition, row.accountLabel,
    websiteAccounts(f.stateDir, 'public').isManaged('example.com', fresh), websiteAccounts(f.stateDir, 'public').unconnected('example.com'),
    f.jars.get(oldPartition).get('site'), f.jars.get(shared).get('site')],
  [1, false, undefined, false, false, '账号 2', true, false, 'fixture', 'fixture'])
  // One ticket and no prompt. A candidate proves the identity in a partition of its own; the new managed partition is then exchanged and read once more.
  assert.deepEqual([f.tickets - before[0], f.entered - before[1], f.sets.length - before[2], f.probed - before[4], f.consents], [1, 1, 2, 0, 0])
  assert.deepEqual(f.asks.slice(before[3]).map(place(shared)), [['candidate', '/exchange'], ['candidate', '/who'], ['managed', '/exchange'], ['managed', '/who']])
  assert.equal(f.asks.slice(before[3]).some(([partition]) => partition === oldPartition), false)
  // The drawer and a query use the identity that was published. Nothing else changed.
  const page = await open()
  assert.deepEqual([shown(page), page.drawer.accountId === fresh], ['fixture', true])
  page.drawer.close()
  const query = await read()
  assert.equal(query.deviceRead, true, JSON.stringify({ ...query, env: undefined }))
  await release(query)
  assert.deepEqual([(await site()).browserProfile, host.tasks().length, f.consents, f.state], [fresh, 0, 0, 'active'])
})

test('S02-R3 a reconnect is refused before anything is asked where the device identity may not serve the site or the user did not disconnect it, and the site is as it was', async t => {
  const seen = []
  // A site whose managed account was disconnected, written straight into the account records, so that a host without the switch or without the provider can be asked about it too.
  const prepared = async (setup = () => {}, options = {}, disconnected = true) => {
    const f = lifecycleFixture()
    const preset = websiteAccounts(f.stateDir, 'public')
    if (disconnected) {
      const old = preset.pending('example.com')
      assert.equal(preset.verify('example.com', old, 'fixture', { device: true }), true)
      preset.disconnect('example.com', old)
    }
    setup(f, preset)
    const h = await lifecycleHost(f, options)
    t.after(() => h.host.close())
    return { ...h, f }
  }
  // Nothing was asked, installed or issued, no task remains, and no consent page opened.
  const nothing = [0, 0, 0, 0, 0, 0]
  const ask = async (h, label, site = 'example.com') => {
    const before = [h.f.tickets, h.f.entered, h.f.probed, h.f.sets.length, h.observed.length]
    const answer = await reconnect(h.host, site)
    const row = await h.site()
    seen.push([label, answer.status ?? answer.code, h.f.tickets - before[0], h.f.entered - before[1], h.f.probed - before[2], h.f.sets.length - before[3],
      h.observed.length - before[4], h.host.tasks().length, row.accounts.length, row.disconnected, row.deviceReconnect, h.f.consents])
  }
  // Without a valid authorization the request says so and opens no consent page: connecting stays with the user.
  for (const state of ['none', 'expired', 'revoked', 'disabled', 'missing', 'update', 'unavailable']) await ask(await prepared(f => { f.state = state }), 'authorization ' + state)
  await ask(await prepared(() => {}, { deviceBrowser: false }), 'the switch is off')
  await ask(await prepared(() => {}, { identity: null }), 'no provider')
  await ask(await prepared(f => { f.mode = 'dedicated' }), 'another browser mode')
  await ask(await prepared(f => { f.solo = ['example.com'] }), 'a site that shares nothing')
  await ask(await prepared(f => { f.refuse = [undefined] }), 'a package the policy refuses')
  await ask(await prepared(f => { f.sites.get('example.com').profile = 'test' }), 'a site of another build profile')
  assert.deepEqual(seen, [
    ...['none', 'expired', 'revoked', 'disabled', 'missing', 'update', 'unavailable'].map(state => ['authorization ' + state, 'authorization', ...nothing, 0, true, true, 0]),
    ['the switch is off', 'HOST_ACCOUNT_UNAVAILABLE', ...nothing, 0, true, undefined, 0],
    ['no provider', 'HOST_ACCOUNT_UNAVAILABLE', ...nothing, 0, true, undefined, 0],
    ['another browser mode', 'HOST_BINDING_CHANGED', ...nothing, 0, true, true, 0],
    ['a site that shares nothing', 'HOST_LOGIN_UNAVAILABLE', ...nothing, 0, true, undefined, 0],
    ['a package the policy refuses', 'HOST_LOGIN_UNAVAILABLE', ...nothing, 0, true, undefined, 0],
    ['a site of another build profile', 'HOST_LOGIN_UNAVAILABLE', ...nothing, 0, true, undefined, 0],
  ])
  seen.length = 0
  // The request is for a site the user disconnected. A site never connected, one with an account selected, or one the catalog does not know is left alone.
  for (const [label, setup, accounts] of [
    ['never used', () => {}, 0],
    ['an independent account selected', preset => { assert.equal(preset.verify('example.com', preset.pending('example.com'), 'manual'), true) }, 1],
    ['a managed account selected', preset => { assert.equal(preset.verify('example.com', preset.pending('example.com'), 'fixture', { device: true }), true) }, 1],
  ]) await ask(await prepared((f, preset) => { f.state = 'active'; setup(preset) }, {}, false), label)
  await ask(await prepared(f => { f.state = 'active' }, {}, false), 'a site the catalog does not know', 'other.example.org')
  assert.deepEqual(seen, [
    ['never used', 'HOST_BINDING_CHANGED', ...nothing, 0, false, undefined, 0],
    ['an independent account selected', 'HOST_BINDING_CHANGED', ...nothing, 1, false, undefined, 0],
    ['a managed account selected', 'HOST_BINDING_CHANGED', ...nothing, 1, false, undefined, 0],
    ['a site the catalog does not know', 'HOST_LOGIN_UNAVAILABLE', ...nothing, 0, false, undefined, 0],
  ])
})

test('S02-R3 a disconnected site that keeps a managed account reconnects to that account: it is proved again and selected only once it is, and no second account is made', async t => {
  // The independent account is selected and the user disconnects it; the managed one stays, unselected.
  const kept = async () => {
    const h = await twoAccounts()
    assert.equal((await h.host.siteAuth('select_account', { site: 'example.com', browserProfile: h.own })).status, 'selected')
    assert.equal((await h.host.siteAuth('disconnect', { site: 'example.com', browserProfile: h.own })).status, 'disconnected')
    return h
  }
  {
    const { f, managed, host, site, open, read, release } = await kept()
    t.after(() => host.close())
    let row = await site()
    assert.deepEqual([row.accounts.map(account => account.browserProfile), row.browserProfile, row.disconnected, row.deviceReconnect], [[managed], undefined, true, true])
    const before = [f.tickets, f.entered, f.sets.length, f.asks.length]
    assert.deepEqual(said(await reconnect(host)), { site: 'example.com', status: 'connected' })
    row = await site()
    const shared = partitionOf(f, managed)
    assert.deepEqual([row.accounts.map(account => account.browserProfile), row.browserProfile === managed, row.disconnected, row.accountLabel], [[managed], true, false, '账号 1'])
    // One ticket and no prompt: the kept account is proved in a candidate and read once more in its own partition. No other partition is written or asked.
    assert.deepEqual([f.tickets - before[0], f.entered - before[1], f.sets.length - before[2], f.sets.slice(before[2]).map(([partition]) => partition === shared), f.consents], [1, 1, 2, [false, true], 0])
    assert.deepEqual(f.asks.slice(before[3]).map(place(shared)), [['candidate', '/exchange'], ['candidate', '/who'], ['managed', '/exchange'], ['managed', '/who']])
    const page = await open()
    assert.deepEqual([shown(page), page.drawer.accountId === managed], ['fixture', true])
    page.drawer.close()
    const query = await read()
    assert.equal(query.deviceRead, true, JSON.stringify({ ...query, env: undefined }))
    await release(query)
    assert.equal((await site()).accounts.length, 1)
  }
  {
    // The device names another user: the kept account is paused, nothing is selected or made, and the site stays disconnected.
    const { f, managed, host, site, open, read } = await kept()
    t.after(() => host.close())
    f.subject = 'other'
    const before = [f.tickets, f.sets.length, f.asks.length]
    assert.deepEqual(await reconnect(host), { site: 'example.com', status: 'unverified' })
    const row = await site()
    // One ticket, for the candidate alone: the kept partition was not rewritten.
    assert.deepEqual([f.tickets - before[0], f.sets.length - before[1], f.asks.slice(before[2]).map(place(partitionOf(f, managed))), row.accounts.map(account => account.browserProfile),
      row.accounts[0].state, row.browserProfile, row.disconnected, row.deviceReconnect, host.tasks().length],
    [1, 1, [['candidate', '/exchange'], ['candidate', '/who']], [managed], 'unknown', undefined, true, true, 0])
    assert.equal((await open()).code, 'HOST_ACCOUNT_UNAVAILABLE')
    assert.equal((await settled(read())).error?.code, 'HOST_ACCOUNT_UNAVAILABLE')
    // The device names the bound user again: the next request proves that account and selects it.
    f.subject = 'fixture'
    assert.deepEqual(said(await reconnect(host)), { site: 'example.com', status: 'connected' })
    assert.deepEqual([(await site()).accounts.map(account => account.browserProfile), (await site()).browserProfile], [[managed], managed])
  }
})

test('S02-R3 a reconnect being proved holds the site: another reconnect, a query, the drawer and the settings actions are told to wait, and nothing is proved twice', async t => {
  const { f, host, read, site, open } = await disconnectedSite()
  t.after(() => { f.hold?.resolve(); host.close() })
  f.hold = Promise.withResolvers()
  const first = reconnect(host)
  await until(() => f.entered === 2, 'the proof began')
  const before = [f.tickets, f.sets.length, host.tasks().length]
  assert.equal((await reconnect(host)).code, 'HOST_BUSY')
  assert.equal((await settled(read())).error?.code, 'HOST_BUSY')
  assert.equal((await open()).code, 'HOST_BUSY')
  await assert.rejects(host.siteAuth('check', { site: 'example.com' }), { code: 'HOST_BUSY' })
  await assert.rejects(host.siteAuth('add_account', { site: 'example.com' }), { code: 'HOST_BUSY' })
  assert.deepEqual([f.tickets, f.sets.length, host.tasks().length], before)
  // The status can be read meanwhile, and still asks for no ticket.
  assert.deepEqual([(await site()).disconnected, f.tickets], [true, 1])
  f.hold.resolve()
  assert.deepEqual(said(await first), { site: 'example.com', status: 'connected' })
  assert.equal((await site()).accounts.length, 1)
  // The site is not one the user disconnected any more: a second request changes nothing.
  const after = [f.tickets, f.sets.length]
  assert.equal((await reconnect(host)).code, 'HOST_BINDING_CHANGED')
  assert.deepEqual([f.tickets, f.sets.length], after)
})

test('S02-R3 a reconnect interrupted while it waits publishes nothing: a choice, a logout, a revocation and a mode change each end it, the site keeps the user’s latest choice, and a later request proves again', async t => {
  for (const stage of ['ticket', 'identity read']) for (const [choice, act, answer, selected] of [
    ['another account is chosen', async h => { await h.host.siteAuth('select_account', { site: 'example.com', browserProfile: h.own }) }, 'HOST_BINDING_CHANGED', 'the account chosen'],
    ['the device authorization is logged out', async h => { h.f.response = 1; await h.host.siteAuth('logout_device', {}) }, 'unverified', 'disconnected'],
    ['a revocation is seen by the status', async h => { h.f.state = 'revoked'; await h.host.siteAuth('status', {}) }, 'unverified', 'disconnected'],
    ['the browser mode changes', h => { h.f.mode = 'dedicated' }, 'HOST_BINDING_CHANGED', 'disconnected'],
  ]) {
    const h = await disconnectedWithAccount()
    t.after(() => { h.f.hold?.resolve(); h.f.verifyHold?.resolve(); h.host.close() })
    const { f, host, site, own, open } = h
    const before = [f.entered, managedWritten(f).length]
    if (stage === 'identity read') f.verifyHold = Promise.withResolvers()
    else f.hold = Promise.withResolvers()
    const pending = reconnect(host)
    if (stage === 'identity read') await until(() => f.asks.some(([, url]) => url.endsWith('/who')), 'the candidate was read')
    else await until(() => f.entered === before[0] + 1, 'the proof began')
    await act(h)
    f.hold?.resolve()
    f.verifyHold?.resolve()
    const late = await pending
    const row = await site()
    // Nothing of the proof lasts: no managed partition was written, no account was published and no task remains.
    assert.deepEqual([stage, choice, late.status ?? late.code, managedWritten(f).length - before[1], row.accounts.length,
      row.browserProfile === own ? 'the account chosen' : row.disconnected ? 'disconnected' : row.browserProfile, host.tasks().length, f.consents],
    [stage, choice, answer, 0, 1, selected, 0, 0], JSON.stringify({ stage, choice }))
    // With things as they were, the next request proves again.
    f.mode = undefined
    f.state = 'active'
    if (row.browserProfile === own) assert.equal((await host.siteAuth('disconnect', { site: 'example.com', browserProfile: own })).status, 'disconnected')
    assert.deepEqual(said(await reconnect(host)), { site: 'example.com', status: 'connected' })
    assert.equal(shown(await open()), 'fixture')
  }
})

test('S02-R3 a reconnect that proves nothing publishes no account and leaves the site disconnected; the next request proves again in a managed partition of its own', async t => {
  const { f, host, site } = await disconnectedSite()
  t.after(() => host.close())
  const written = () => managedWritten(f).length
  const before = written()
  // The candidate is proved, but the partition the drawer would show is read as nobody: the reader says so from its second read on.
  const reading = () => f.asks.filter(([, url]) => url.endsWith('/who')).length
  const asked = reading()
  Object.defineProperty(f, 'unverified', { get: () => reading() > asked + 1, configurable: true })
  assert.deepEqual(await reconnect(host), { site: 'example.com', status: 'unverified' })
  const attempted = managedWritten(f)
  assert.deepEqual([attempted.length - before, (await site()).disconnected, (await site()).accounts.length, host.tasks().length], [1, true, 0, 0])
  // The next request proves again: in a partition of its own, never the one the failed attempt wrote.
  Object.defineProperty(f, 'unverified', { value: false, writable: true, configurable: true })
  assert.deepEqual(said(await reconnect(host)), { site: 'example.com', status: 'connected' })
  const row = await site()
  const all = managedWritten(f)
  assert.deepEqual([all.length - attempted.length, all.at(-1) === partitionOf(f, row.browserProfile), all.at(-1) === attempted.at(-1), row.accounts.length, row.disconnected, row.accountLabel],
    [1, true, false, 1, false, '账号 2'])
})

test('S02-R3 reconnecting one site leaves another site and the global authorization as they were', async t => {
  const names = ['example.com', 'example.org']
  const f = lifecycleFixture({ names })
  const { host, site, open } = await lifecycleHost(f)
  t.after(() => host.close())
  const first = await open(names[0])
  first.drawer.close()
  const second = await open(names[1])
  second.drawer.close()
  const accounts = [first.drawer.accountId, second.drawer.accountId]
  assert.equal((await host.siteAuth('disconnect', { site: names[0], browserProfile: accounts[0] })).status, 'disconnected')
  const before = [f.tickets, f.entered, f.asks.length, f.state, f.consents]
  assert.deepEqual(said(await reconnect(host, names[0])), { site: names[0], status: 'connected' })
  const [a, b] = await Promise.all(names.map(site))
  assert.deepEqual([a.browserProfile === accounts[0], a.accounts.length, b.browserProfile === accounts[1], b.accounts.length, b.disconnected, f.tickets - before[0], f.entered - before[1], f.state, f.consents - before[4]],
    [false, 1, true, 1, false, 1, 1, 'active', 0])
  // Only the reconnected site was asked.
  assert.equal(f.asks.slice(before[2]).some(([partition]) => partition === partitionOf(f, accounts[1])), false)
  const page = await open(names[1])
  assert.deepEqual([shown(page), page.drawer.accountId === accounts[1]], ['fixture', true])
  page.drawer.close()
})

test('S02-R3 a page browsed anonymously before the authorization was valid is signed in when its business link is opened again: the page is asked first, without a ticket, and only then is a new account proved', async t => {
  // Whether the drawer on that page was closed, collapsed or is still open.
  for (const state of ['closed', 'collapsed', 'open']) {
    const { f, host, site, openAt, open, read, release, page, temporary, partition } = await anonymousPage(lifecycleFixture())
    t.after(() => host.close())
    if (state === 'closed') page.drawer.close()
    const before = [f.tickets, f.entered, f.sets.length, f.probed, f.asks.length]
    // A drawer still showing the page passes the binding it has, whether it is in view or collapsed.
    const again = await openAt('https://example.com/work', () => {}, state === 'closed' ? undefined : page.drawer)
    if (again.drawer !== page.drawer) page.drawer.close()
    assert.equal(shown(again), 'fixture', state)
    const fresh = again.drawer.accountId
    const row = await site()
    // The page was asked once, through its own partition and before any ticket. One ticket then proves a candidate and the new managed partition.
    assert.deepEqual([state, f.probed - before[3], f.tickets - before[0], f.entered - before[1], f.consents], [state, 1, 1, 1, 0])
    const where = ([at, url]) => [at === partition ? 'the page' : at === partitionOf(f, fresh) ? 'managed' : at.startsWith('persist:') ? 'persistent' : 'candidate', url.replace('https://example.com', '')]
    assert.deepEqual(f.asks.slice(before[4]).map(where), [['the page', '/who'], ['candidate', '/exchange'], ['candidate', '/who'], ['managed', '/exchange'], ['managed', '/who']])
    // No ticket reaches the page, and nothing is written to its partition.
    assert.deepEqual(f.sets.slice(before[2]).map(([at]) => at === partition), [false, false])
    assert.deepEqual(f.jars.get(partition), new Map())
    // The temporary browse gives way to the verified identity, which the site selects now.
    assert.deepEqual([row.accounts.length, row.browserProfile === fresh, fresh === temporary, websiteAccounts(f.stateDir, 'public').isTemporary('example.com', temporary), again.drawer.accountId === fresh, host.tasks().length],
      [1, true, false, false, true, 0])
    again.drawer.close()
    // A query and a later open use that identity.
    const query = await read()
    assert.equal(query.deviceRead, true, JSON.stringify({ state, ...query, env: undefined }))
    await release(query)
    const later = await open()
    assert.deepEqual([(await site()).browserProfile, shown(later)], [fresh, 'fixture'])
    later.drawer.close()
  }
})

test('S02-R3 an anonymously browsed page is signed in again only with a valid authorization, the switch on, a sharing site and provider, and the site’s own business address; otherwise it opens as before', async t => {
  const seen = []
  // Each case browses the site without a valid authorization, then opens an address again under the conditions named.
  const again = async (label, setup = () => {}, options = {}, value = 'https://example.com/work', state = 'active') => {
    const { f, host, site, openAt, page, temporary, partition } = await anonymousPage(lifecycleFixture(), state, options)
    t.after(() => { f.probeHold?.resolve(); host.close() })
    await setup(f, host, temporary, partition)
    page.drawer.close()
    f.state = state
    const before = [f.tickets, f.probed, f.sets.length]
    const reopened = await openAt(value)
    const row = await site()
    seen.push([label, reopened.code ?? (reopened.drawer.accountId === temporary ? 'the page' : 'another account'), shown(reopened), reopened.drawer?.notice, f.probed - before[1],
      f.tickets - before[0], f.sets.length - before[2], row.accounts.length, row.browserProfile === temporary,
      websiteAccounts(f.stateDir, 'public').isTemporary('example.com', temporary), host.tasks().length])
    reopened.drawer?.close()
  }
  for (const state of ['none', 'expired', 'revoked', 'disabled', 'missing', 'update', 'unavailable']) await again('authorization ' + state, () => {}, {}, undefined, state)
  await again('the switch is off', () => {}, { deviceBrowser: false })
  await again('no provider', () => {}, { identity: null })
  await again('a site that shares nothing', f => { f.solo = ['example.com'] })
  await again('a site of another build profile', f => { f.sites.get('example.com').profile = 'test' })
  // A site whose login page and homepage are elsewhere binds its plain HTTP address, which is not one the device identity may sign in on.
  await again('HTTP on a site that logs in elsewhere', f => {
    Object.assign(f.sites.get('example.com'), { homepage_url: 'https://docs.example.org/', auth: { ...f.sites.get('example.com').auth, login_url: 'https://login.example.org/login' } })
  }, {}, 'http://example.com/')
  await again('the user chose the page', async (_f, host, temporary) => { assert.equal((await host.siteAuth('select_account', { site: 'example.com', browserProfile: temporary })).status, 'selected') })
  await again('somebody signed in to the page by hand', (f, _host, _temporary, partition) => { f.jars.get(partition).set('site', 'manual') })
  await again('the page cannot be read', f => { f.answer = 'unknown' })
  await again('the provider has no reader for the page', f => { f.noProbe = true })
  const asBefore = ['the page', null, undefined, 0, 0, 0, 1, true, true, 0]
  assert.deepEqual(seen, [
    ...['none', 'expired', 'revoked', 'disabled', 'missing', 'update', 'unavailable'].map(state => ['authorization ' + state, ...asBefore]),
    ['the switch is off', ...asBefore], ['no provider', ...asBefore], ['a site that shares nothing', ...asBefore], ['a site of another build profile', ...asBefore],
    ['HTTP on a site that logs in elsewhere', ...asBefore],
    // A page the user chose is an independent account, no temporary browse any more: it is not asked.
    ['the user chose the page', 'the page', null, undefined, 0, 0, 0, 1, true, false, 0],
    // Somebody signed in to the page by hand: it is kept, and becomes an independent account.
    ['somebody signed in to the page by hand', 'the page', 'manual', undefined, 1, 0, 0, 1, true, false, 0],
    // A page that cannot be read proves nothing: it stays as it was, browsable, and says so.
    ['the page cannot be read', 'the page', null, 'unverified', 1, 0, 0, 1, true, true, 0],
    ['the provider has no reader for the page', 'the page', null, 'unverified', 0, 0, 0, 1, true, true, 0],
  ])
  // A site the user disconnected is not an anonymous page: it opens nothing until the user reconnects it from the settings page.
  const h = await disconnectedSite()
  t.after(() => h.host.close())
  const before = [h.f.tickets, h.f.probed]
  assert.equal((await h.openAt('https://example.com/work')).code, 'HOST_ACCOUNT_UNAVAILABLE')
  assert.deepEqual([h.f.probed - before[1], h.f.tickets - before[0], (await h.site()).disconnected], [0, 0, true])
})

test('S02-R3 a reopen interrupted while the page is asked or the account is proved signs nothing in: the page stays what it was and nothing is published', async t => {
  for (const stage of ['the page is asked', 'the ticket', 'the identity read']) for (const [choice, act, code] of [
    ['the drawer closes', (_f, _host, _own, pending) => pending.cancel(), 'HOST_BINDING_CHANGED'],
    ['another account is chosen', async (_f, host, own) => { await host.siteAuth('select_account', { site: 'example.com', browserProfile: own }) }, 'HOST_BINDING_CHANGED'],
    ['the device authorization is logged out', async (f, host) => { f.response = 1; await host.siteAuth('logout_device', {}) }, 'HOST_ACCOUNT_UNAVAILABLE'],
    ['a revocation is seen by the status', async (f, host) => { f.state = 'revoked'; await host.siteAuth('status', {}) }, 'HOST_ACCOUNT_UNAVAILABLE'],
    ['the browser mode changes', f => { f.mode = 'dedicated' }, 'HOST_BINDING_CHANGED'],
  ]) {
    const { f, own, temporary } = pageBesideAccount()
    // The page was opened without a valid authorization; it is valid again when the link is reopened.
    f.state = 'active'
    const { host, site, openAt } = await lifecycleHost(f, { checkCommand: async () => false })
    t.after(() => { f.probeHold?.resolve(); f.hold?.resolve(); f.verifyHold?.resolve(); host.close() })
    if (stage === 'the page is asked') f.probeHold = Promise.withResolvers()
    else if (stage === 'the ticket') f.hold = Promise.withResolvers()
    else f.verifyHold = Promise.withResolvers()
    let pending
    const asked = host.bindDrawer(new URL('https://example.com/work'), () => {})
    // A reopen proves an account first: the host answers once it has.
    assert.equal(typeof asked?.then, 'function', 'the drawer was handed over at once: ' + JSON.stringify({ stage, choice }))
    const late = settled((pending = asked))
    if (stage === 'the page is asked') await until(() => f.probed === 1, 'the page was asked')
    else if (stage === 'the ticket') await until(() => f.entered === 1, 'the proof began')
    else await until(() => f.asks.some(([partition, url]) => url.endsWith('/who') && !partition.startsWith('persist:')), 'the candidate was read')
    await act(f, host, own, pending)
    f.probeHold?.resolve()
    f.hold?.resolve()
    f.verifyHold?.resolve()
    const answer = await late
    const row = await site()
    f.mode = undefined
    // Nothing was published and no managed partition was written. The page is still what it was, or the account the user chose is selected.
    assert.deepEqual([stage, choice, answer.accountId ? 'handed over an account' : answer.code, managedWritten(f).length, row.accounts.length,
      row.browserProfile === own ? 'the account chosen' : row.browserProfile === temporary ? 'the page' : 'none',
      websiteAccounts(f.stateDir, 'public').isTemporary('example.com', temporary), host.tasks().length, f.consents],
    [stage, choice, code, 0, 2, choice === 'another account is chosen' ? 'the account chosen' : 'the page', true, 0, 0], JSON.stringify({ stage, choice }))
    // The next open, with things as they were: the page gives way to the identity, or the account the user chose serves as it is.
    f.state = 'active'
    const next = await openAt('https://example.com/work')
    assert.deepEqual(choice === 'another account is chosen' ? [shown(next), next.drawer.accountId === own] : [shown(next), next.drawer.accountId === temporary],
      choice === 'another account is chosen' ? ['manual', true] : ['fixture', false], JSON.stringify({ stage, choice }))
    next.drawer.close()
  }
})

test('S02-R3 a reopen in flight and a query, a settings action or another open of the site never make two bindings; a query still being allocated makes a reopen wait', async t => {
  const { f, host, site, openAt, read, page, temporary } = await anonymousPage(lifecycleFixture())
  t.after(() => { f.hold?.resolve(); host.close() })
  page.drawer.close()
  f.hold = Promise.withResolvers()
  const asked = host.bindDrawer(new URL('https://example.com/work'), () => {})
  assert.equal(typeof asked?.then, 'function', 'the drawer was handed over at once')
  const opening = settled(asked)
  await until(() => f.entered === 1, 'the proof began')
  const before = [f.tickets, f.sets.length, host.tasks().length, (await site()).accounts.length]
  assert.deepEqual([(await settled(read())).error?.code, (await openAt('https://example.com/')).code], ['HOST_BUSY', 'HOST_BUSY'])
  await assert.rejects(host.siteAuth('check', { site: 'example.com' }), { code: 'HOST_BUSY' })
  await assert.rejects(host.siteAuth('add_account', { site: 'example.com' }), { code: 'HOST_BUSY' })
  await assert.rejects(host.siteAuth('reconnect_site', { site: 'example.com' }), { code: 'HOST_BUSY' })
  assert.deepEqual([f.tickets, f.sets.length, host.tasks().length, (await site()).accounts.length], before)
  f.hold.resolve()
  const signed = await opening
  const row = await site()
  assert.deepEqual([row.accounts.length, row.browserProfile === signed.accountId, row.browserProfile === temporary, f.tickets, host.tasks().length], [1, true, false, 1, 0])
  signed.close()
  // The other way round: a query still being allocated over the anonymous page keeps a reopen waiting.
  const other = await anonymousPage(lifecycleFixture())
  t.after(() => { other.f.hold?.resolve(); other.host.close() })
  other.page.drawer.close()
  other.f.hold = Promise.withResolvers()
  const query = settled(other.read())
  await until(() => other.f.entered === 1, 'the query asked for its ticket')
  assert.equal((await other.openAt('https://example.com/work')).code, 'HOST_BUSY')
  other.f.hold.resolve()
  const lease = await query
  assert.equal(lease.error, undefined, JSON.stringify({ ...lease, env: undefined }))
  await other.release(lease)
  // The query has signed the site in by now: the link opens on that identity.
  const last = await other.openAt('https://example.com/work')
  assert.deepEqual([shown(last), (await other.site()).accounts.length, other.host.tasks().length], ['fixture', 1, 0])
  last.drawer.close()
})

test('S02-R3 a page bound as a temporary browse asks to be bound again for the site’s own business address, and never for another address or another account', async t => {
  const f = lifecycleFixture({ names: ['example.com', 'example.org'] })
  f.state = 'none'
  const { host, openAt } = await lifecycleHost(f)
  t.after(() => host.close())
  const page = await openAt('https://example.com/')
  const binding = page.drawer
  const work = new URL('https://example.com/work')
  // Never for another address of the site, nor for another site. When the business address is asked about is S02-R4’s, below.
  assert.deepEqual([binding.renew(new URL('http://example.com/')), binding.renew(new URL('https://other.example/'))], [false, false])
  // The host itself connected the device: the page asks, and is then signed in.
  f.state = 'active'
  assert.deepEqual(await host.siteAuth('connect_device', {}), { ok: true })
  assert.equal(binding.renew(work), true)
  page.drawer.close()
  const signed = await openAt('https://example.com/work', () => {})
  assert.deepEqual([shown(signed), signed.drawer.accountId === binding.accountId], ['fixture', false])
  signed.drawer.close()
  // An account that is not a temporary browse never asks.
  f.state = 'none'
  const other = await openAt('https://example.org/', () => {})
  assert.equal((await host.siteAuth('select_account', { site: 'example.org', browserProfile: other.drawer.accountId })).status, 'selected')
  assert.equal(other.drawer.renew(new URL('https://example.org/work')), false)
  other.drawer.close()
})

// S02-R4: a request the user confirmed obeys the disconnects and choices made
// after it; the host's own cleanup keeps a disconnect the user made; what a
// proof waited for is looked at again before anything is published; and a page
// browsed anonymously asks about the authorization anew each time its business
// address is entered.

// How often the identity endpoint was asked so far.
const identityReads = f => f.asks.filter(([, url]) => url.endsWith('/who')).length
// A wait the fixture holds a proof in, set as `key` of the fixture when named. unhold ends it.
const gate = (f, key) => {
  const wait = Promise.withResolvers()
  ;(f.gates ??= []).push(wait)
  if (key) f[key] = wait
  return wait
}
// Ends every wait made for a fixture, consumed by a read or not.
const unhold = f => {
  for (const wait of f.gates || []) wait.resolve()
  f.statusHold?.resolve(); f.probeHold?.resolve(); f.hold?.resolve(); f.verifyHold?.resolve()
  for (const left of f.verifyQueue || []) left?.resolve()
}
// A site the user disconnected that keeps its managed account, unselected, beside nothing else.
async function keptManaged() {
  const h = await twoAccounts()
  assert.equal((await h.host.siteAuth('select_account', { site: 'example.com', browserProfile: h.own })).status, 'selected')
  assert.equal((await h.host.siteAuth('disconnect', { site: 'example.com', browserProfile: h.own })).status, 'disconnected')
  return h
}

test('S02-R4 a reconnect asked before the kept account was disconnected obeys that disconnect: whether the host waited for the ticket, the candidate’s read or the managed partition’s read, the late answer writes nothing, asks nothing, selects nothing and makes no account', async t => {
  for (const stage of ['the ticket', 'the candidate’s read', 'the managed partition’s read']) {
    const { f, managed, host, site, open } = await keptManaged()
    t.after(() => { unhold(f); host.close() })
    const shared = partitionOf(f, managed)
    if (stage === 'the ticket') gate(f, 'hold')
    else if (stage === 'the candidate’s read') gate(f, 'verifyHold')
    // The candidate is read at once; the read of the managed partition waits.
    else f.verifyQueue = [undefined, gate(f)]
    const pending = reconnect(host)
    if (stage === 'the ticket') await until(() => f.entered === 1, 'the proof began')
    else if (stage === 'the candidate’s read') await until(() => identityReads(f) === 1, 'the candidate was read')
    else await until(() => f.asks.some(([partition, url]) => partition === shared && url.endsWith('/who')), 'the managed partition was read')
    // The user disconnects the account the proof is about, which is not the selected one.
    assert.deepEqual(await host.siteAuth('disconnect', { site: 'example.com', browserProfile: managed }), { site: 'example.com', status: 'disconnected' })
    assert.deepEqual((await site()).accounts, [])
    // From here on nothing may be written or asked anywhere, and the old partition stays as it is.
    const [written, asked, kept] = [f.sets.length, f.asks.length, new Map(f.jars.get(shared))]
    unhold(f)
    const late = await pending
    const row = await site()
    // The late answer is refused and nothing of the proof lasts: no account, none selected, and a site the user disconnected still.
    assert.deepEqual([stage, late.status ?? late.code, f.sets.length - written, f.asks.length - asked, f.jars.get(shared), row.accounts.length, row.browserProfile,
      row.disconnected, row.deviceReconnect, host.tasks().length, f.consents],
      [stage, 'HOST_BINDING_CHANGED', 0, 0, kept, 0, undefined, true, true, 0, 0], JSON.stringify({ stage, late }))
    // A request confirmed afterwards, for the site as it is now, proves a new account in a partition of its own.
    const tickets = f.tickets
    assert.deepEqual(said(await reconnect(host)), { site: 'example.com', status: 'connected' })
    const fresh = (await site()).browserProfile
    assert.deepEqual([fresh === managed, partitionOf(f, fresh) === shared, (await site()).accountLabel, f.tickets - tickets, shown(await open())],
      [false, false, '账号 3', 1, 'fixture'], stage)
  }
})

test('S02-R4 a choice made while a reconnect reads the authorization ends that request: the last disconnect is what counts, though the site looks as it did when the request was confirmed, and nothing is asked for the old one', async t => {
  for (const kept of ['an independent account', 'a managed and an independent account']) {
    const f = lifecycleFixture()
    const preset = websiteAccounts(f.stateDir, 'public')
    const managed = preset.pending('example.com')
    assert.equal(preset.verify('example.com', managed, 'fixture', { device: true }), true)
    const own = preset.pending('example.com')
    assert.equal(preset.verify('example.com', own, 'manual'), true)
    // The user disconnected the selected account; the account or accounts the site keeps are not selected.
    if (kept === 'an independent account') { preset.select('example.com', managed); preset.disconnect('example.com', managed) }
    else {
      const third = preset.pending('example.com')
      assert.equal(preset.verify('example.com', third, 'manual'), true)
      preset.select('example.com', third)
      preset.disconnect('example.com', third)
    }
    const left = kept === 'an independent account' ? [] : ['the managed account']
    const { host, site, open } = await lifecycleHost(f)
    t.after(() => { unhold(f); host.close() })
    gate(f, 'statusHold')
    const reads = f.reads
    const pending = reconnect(host)
    await until(() => f.reads > reads, 'the authorization was asked for')
    // Meanwhile the user selects the independent account the site kept, then disconnects it: nothing is selected again, as before.
    assert.equal((await host.siteAuth('select_account', { site: 'example.com', browserProfile: own })).status, 'selected')
    assert.equal((await host.siteAuth('disconnect', { site: 'example.com', browserProfile: own })).status, 'disconnected')
    f.statusHold.resolve()
    const late = await pending
    const row = await site()
    assert.deepEqual([kept, late.status ?? late.code, row.accounts.map(account => account.browserProfile === managed ? 'the managed account' : 'another'), row.browserProfile,
      row.disconnected, f.tickets, f.entered, f.sets.length, f.consents, host.tasks().length],
      [kept, 'HOST_BINDING_CHANGED', left, undefined, true, 0, 0, 0, 0, 0], JSON.stringify({ kept, late }))
    // A request confirmed now, for the site as it is, proves again: the managed account it still keeps, or a new one.
    assert.deepEqual(said(await reconnect(host)), { site: 'example.com', status: 'connected' })
    assert.deepEqual([(await site()).browserProfile === managed, (await site()).accounts.length, shown(await open())], [kept !== 'an independent account', 1, 'fixture'], kept)
  }
})

test('S02-R4 cleaning up the managed accounts keeps a disconnect the user made: a logout, a revocation, a rebuilt host and a cold start leave the site disconnected, and with the authorization back nothing connects it by itself; a site the user did not disconnect starts over as before', async t => {
  const seen = []
  // The accounts of the site, written straight into the records. Where `left` is set the user disconnected the
  // selected account, so that an account stays unselected or none does.
  for (const [label, accounts, left, trigger, stays] of [
    ['a logout', [['fixture', true], ['manual', false]], true, 'logout', true],
    ['a revocation', [['fixture', true], ['manual', false]], true, 'revocation', true],
    ['a rebuilt host with the switch off', [['fixture', true], ['manual', false]], true, 'off', true],
    ['a rebuilt host that reads a revocation', [['fixture', true], ['manual', false]], true, 'again', true],
    ['a logout, the selected account alone', [['fixture', true]], false, 'logout', false],
    ['a logout, a selected and an unselected managed account', [['fixture', true], ['fixture', true]], false, 'logout', false],
  ]) {
    const f = lifecycleFixture()
    const preset = websiteAccounts(f.stateDir, 'public')
    const ids = accounts.map(([who, device]) => {
      const id = preset.pending('example.com')
      assert.equal(preset.verify('example.com', id, who, { device }), true)
      return id
    })
    if (left) { preset.select('example.com', ids.at(-1)); preset.disconnect('example.com', ids.at(-1)) }
    const hosts = []
    let h = await lifecycleHost(f)
    hosts.push(h.host)
    t.after(() => { for (const host of hosts) host.close() })
    if (trigger === 'logout') { f.response = 1; assert.deepEqual(await h.host.siteAuth('logout_device', {}), { ok: true }); f.response = 0 }
    if (trigger === 'revocation') { f.state = 'revoked'; await h.host.siteAuth('status', {}) }
    // The service alone is rebuilt here, on the same data, as a cold start does; device-restart.cjs repeats it across processes.
    if (trigger === 'off') { h.host.close(); h = await lifecycleHost(f, { deviceBrowser: false }); hosts.push(h.host) }
    if (trigger === 'again') { h.host.close(); f.state = 'revoked'; h = await lifecycleHost(f); hosts.push(h.host); await h.host.siteAuth('status', {}) }
    // What the next process reads from the records, before anything else of the host runs: a site the user disconnected, or one never connected.
    const row = await h.site()
    seen.push([label, row.accounts.length, row.disconnected, websiteAccounts(f.stateDir, 'public').unconnected('example.com')])
    if (trigger === 'off') { h.host.close(); h = await lifecycleHost(f); hosts.push(h.host) }
    f.state = 'active'
    const before = [f.tickets, f.entered]
    if (stays) {
      // The settings page still has the site. Neither the drawer nor a query connects it again: only the user does.
      assert.deepEqual([(await h.open()).code, (await settled(h.read())).error?.code, f.tickets - before[0], (await h.site()).deviceReconnect],
        ['HOST_ACCOUNT_UNAVAILABLE', 'HOST_ACCOUNT_UNAVAILABLE', 0, true], label)
      assert.deepEqual(said(await reconnect(h.host)), { site: 'example.com', status: 'connected' })
      assert.equal(shown(await h.open()), 'fixture')
    } else {
      // As before: the site starts over, and the first open signs it in again with one ticket.
      const opened = await h.open()
      const after = await h.site()
      assert.deepEqual([shown(opened), f.tickets - before[0], after.accounts.length, after.accountLabel, after.disconnected], ['fixture', 1, 1, '账号 1', false], label)
    }
  }
  assert.deepEqual(seen, [
    ['a logout', 0, true, false],
    ['a revocation', 0, true, false],
    ['a rebuilt host with the switch off', 0, true, false],
    ['a rebuilt host that reads a revocation', 0, true, false],
    ['a logout, the selected account alone', 0, false, true],
    ['a logout, a selected and an unselected managed account', 0, false, true],
  ])
})

test('S02-R4 an authorization the host reads as expired or as none ends every proof that still waits: a reconnect and a reopen publish nothing, no account is cleaned, and an authorization that comes back does not revive the old request', async t => {
  const names = ['example.com', 'example.org']
  // A site the user disconnected, one that keeps a managed account unselected, and a page browsed anonymously.
  // Another site beside them has its managed account selected and proved.
  const start = async flow => {
    const f = lifecycleFixture({ names })
    const preset = websiteAccounts(f.stateDir, 'public')
    let managed
    if (flow === 'the kept account') {
      managed = preset.pending(names[0])
      assert.equal(preset.verify(names[0], managed, 'fixture', { device: true }), true)
      const own = preset.pending(names[0])
      assert.equal(preset.verify(names[0], own, 'manual'), true)
      preset.select(names[0], own)
      preset.disconnect(names[0], own)
    }
    const h = await lifecycleHost(f, flow === 'an anonymous page' ? { checkCommand: async () => false } : {})
    // The other site is opened first, with a valid authorization.
    const other = await h.open(names[1])
    assert.equal(shown(other), 'fixture')
    other.drawer.close()
    // The page of the site itself: browsed while no valid authorization exists, or one a first open signed in and the user then disconnected.
    f.state = flow === 'an anonymous page' ? 'none' : 'active'
    let temporary
    if (flow !== 'the kept account') {
      const page = await h.open(names[0])
      assert.equal(shown(page), flow === 'an anonymous page' ? null : 'fixture')
      if (flow === 'an anonymous page') temporary = page.drawer.accountId
      else assert.equal((await h.host.siteAuth('disconnect', { site: names[0], browserProfile: page.drawer.accountId })).status, 'disconnected')
      page.drawer.close()
    }
    f.state = 'active'
    return { ...h, f, managed, temporary }
  }
  const seen = []
  for (const flow of ['a new account', 'the kept account', 'an anonymous page']) for (const stage of ['the page is asked', 'the ticket', 'the candidate’s read']) {
    if (stage === 'the page is asked' && flow !== 'an anonymous page') continue
    for (const state of ['expired', 'none']) for (const back of [false, true]) {
      const { f, managed, temporary, host, site, openAt, open } = await start(flow)
      t.after(() => { unhold(f); host.close() })
      const other = (await site(names[1])).browserProfile
      const before = [f.tickets, f.entered, f.sets.length, identityReads(f)]
      if (stage === 'the page is asked') gate(f, 'probeHold')
      else if (stage === 'the ticket') gate(f, 'hold')
      else gate(f, 'verifyHold')
      const pending = settled(flow === 'an anonymous page' ? host.bindDrawer(new URL('https://' + names[0] + '/work'), () => {}) : reconnect(host))
      if (stage === 'the page is asked') await until(() => f.probed === 1, 'the page was asked')
      else if (stage === 'the ticket') await until(() => f.entered === before[1] + 1, 'the proof began')
      else await until(() => identityReads(f) > before[3], 'the candidate was read')
      // The issuer's state changes, and the host reads it: the settings page asks for the status.
      f.state = state
      assert.equal((await host.siteAuth('status', {})).device.state, state)
      // The authorization may be back before the old result arrives.
      if (back) f.state = 'active'
      unhold(f)
      const late = await pending
      const row = await site(names[0])
      const beside = await site(names[1])
      // The old request ends with nothing published, whichever way the proof was asked.
      assert.equal(late.code ?? late.status ?? (late.accountId ? 'handed over an account' : String(late)),
        { 'a new account': 'unverified', 'the kept account': 'unverified', 'an anonymous page': 'HOST_ACCOUNT_UNAVAILABLE' }[flow],
        JSON.stringify({ flow, stage, state, back }))
      // Nothing is published: the site is as the request found it, and no managed partition was written.
      seen.push([flow, stage, state, back, late.status ?? late.code, row.accounts.length, row.browserProfile !== undefined && row.browserProfile === managed, row.disconnected,
        temporary === undefined || (row.accounts.length === 1 && row.accounts[0].browserProfile === temporary),
        f.sets.length - before[2], f.tickets - before[0], host.tasks().length, beside.accounts.length, beside.accounts[0].state])
      // The next request, with a valid authorization, proves again; the other site is as it was.
      f.state = 'active'
      if (flow === 'an anonymous page') {
        const next = await openAt('https://' + names[0] + '/work')
        assert.equal(shown(next), 'fixture')
        next.drawer.close()
      } else {
        assert.deepEqual(said(await reconnect(host)), { site: names[0], status: 'connected' })
        assert.equal((await site(names[0])).browserProfile === managed, flow === 'the kept account')
      }
      const again = await open(names[1])
      assert.deepEqual([shown(again), again.drawer.accountId === other], ['fixture', true])
    }
  }
  const expected = []
  for (const [flow, stages, answer, accounts, selected, disconnected] of [
    // Nothing is published: the kept account stays what it was, unselected.
    ['a new account', ['the ticket', 'the candidate’s read'], 'unverified', 0, false, true],
    ['the kept account', ['the ticket', 'the candidate’s read'], 'unverified', 1, false, true],
    ['an anonymous page', ['the page is asked', 'the ticket', 'the candidate’s read'], 'HOST_ACCOUNT_UNAVAILABLE', 1, false, false],
  ]) for (const stage of stages) for (const state of ['expired', 'none']) for (const back of [false, true]) {
    // The ticket in flight when the state changed was asked for already; the candidate alone is written before its read.
    expected.push([flow, stage, state, back, answer, accounts, selected, disconnected, true, stage === 'the candidate’s read' ? 1 : 0, stage === 'the page is asked' ? 0 : 1, 0, 1, 'logged_in'])
  }
  assert.deepEqual(seen, expected)
})

test('S02-R4 a site that is no longer as it was when its reconnect was confirmed is not connected by that request: changed before the ticket it costs no ticket, and changed during the proof nothing is published', async t => {
  const seen = []
  const name = 'example.com'
  // Each case holds the reconnect of a disconnected site where named, and changes the catalog meanwhile.
  const run = async (stage, label, change) => {
    const { f, host, site } = await disconnectedSite()
    t.after(() => { unhold(f); host.close() })
    const before = [f.tickets, f.entered, f.sets.length]
    const reads = f.reads
    if (stage === 'before the ticket') gate(f, 'statusHold')
    else gate(f, 'hold')
    const pending = reconnect(host)
    if (stage === 'before the ticket') await until(() => f.reads > reads, 'the authorization was asked for')
    else await until(() => f.entered === before[1] + 1, 'the proof began')
    await change(f)
    unhold(f)
    const late = await pending
    const row = await site()
    seen.push([stage, label, late.status ?? late.code, f.tickets - before[0], f.entered - before[1], f.sets.length - before[2], row?.accounts.length ?? 'not listed',
      row?.disconnected ?? 'not listed', row?.deviceReconnect ?? 'none', host.tasks().length, f.consents])
  }
  const replaced = f => f.sites.set(name, { ...f.sites.get(name), digest: 'f'.repeat(64) })
  for (const [label, change] of [
    ['the site as it was', () => {}],
    ['the same site under another package', replaced],
    ['a package the provider refuses', f => { replaced(f); f.refuse = [undefined] }],
    ['a site that shares nothing', f => { f.solo = [name] }],
    ['a site of another build profile', f => { f.sites.get(name).profile = 'test' }],
    ['the site withdrawn from the catalog', f => { f.sites.delete(name) }],
  ]) await run('before the ticket', label, change)
  for (const [label, change] of [
    ['the same site under another package', replaced],
    ['a package the provider refuses', f => { f.refuse = [undefined] }],
    ['the site withdrawn from the catalog', f => { f.sites.delete(name) }],
  ]) await run('during the proof', label, change)
  assert.deepEqual(seen, [
    // Before the ticket: the request was confirmed for the site as it was then, and is answered as the catalog is now, before anything is asked.
    ['before the ticket', 'the site as it was', 'connected', 1, 1, 2, 1, false, 'none', 0, 0],
    ['before the ticket', 'the same site under another package', 'HOST_BINDING_CHANGED', 0, 0, 0, 0, true, true, 0, 0],
    ...['a package the provider refuses', 'a site that shares nothing', 'a site of another build profile'].map(label =>
      ['before the ticket', label, 'HOST_LOGIN_UNAVAILABLE', 0, 0, 0, 0, true, 'none', 0, 0]),
    ['before the ticket', 'the site withdrawn from the catalog', 'HOST_LOGIN_UNAVAILABLE', 0, 0, 0, 'not listed', 'not listed', 'none', 0, 0],
    // During the proof: the ticket was asked for already; nothing is written or published for it.
    ['during the proof', 'the same site under another package', 'HOST_BINDING_CHANGED', 1, 1, 0, 0, true, true, 0, 0],
    ['during the proof', 'a package the provider refuses', 'HOST_BINDING_CHANGED', 1, 1, 0, 0, true, 'none', 0, 0],
    ['during the proof', 'the site withdrawn from the catalog', 'HOST_BINDING_CHANGED', 1, 1, 0, 'not listed', 'not listed', 'none', 0, 0],
  ])
})

test('S02-R4 a page bound as a temporary browse asks the host again as soon as its business address is entered once more: whatever was read about the authorization before, however little time passed; a read still in flight is shared', async t => {
  const names = ['example.com', 'example.org']
  const f = lifecycleFixture({ names })
  f.state = 'none'
  const { host, openAt, site } = await lifecycleHost(f)
  t.after(() => { unhold(f); host.close() })
  const page = await openAt('https://example.com/')
  const binding = page.drawer
  const work = new URL('https://example.com/work')
  // The authorization was read as invalid when the page opened, and the settings page reads so again: the next address is asked about all the same.
  await host.siteAuth('status', {})
  assert.deepEqual([f.state, binding.renew(work), binding.renew(work)], ['none', true, true])
  // Still invalid: the link opens the page as it was and asks for no ticket; the page stays a temporary browse.
  const asBefore = await openAt('https://example.com/work', () => {}, binding)
  assert.deepEqual([shown(asBefore), asBefore.drawer === binding, f.tickets, (await site(names[0])).accounts.length, websiteAccounts(f.stateDir, 'public').isTemporary(names[0], binding.accountId)],
    [null, true, 0, 1, true])
  // The authorization becomes valid outside the application, and nothing of the host runs in between. The link entered at once asks the page first, without a ticket, and is then signed in.
  f.state = 'active'
  const signed = await openAt('https://example.com/work', () => {}, binding)
  assert.deepEqual([shown(signed), signed.drawer.accountId === binding.accountId, f.probed, f.tickets, f.entered, (await site(names[0])).accounts.length,
    websiteAccounts(f.stateDir, 'public').isTemporary(names[0], binding.accountId)], ['fixture', false, 1, 1, 1, 1, false])
  signed.drawer.close()
  // A read of the authorization still in flight is shared by the drawer's question and the settings page, not repeated.
  f.state = 'none'
  const other = await openAt('https://example.org/')
  assert.equal(shown(other), null)
  f.state = 'active'
  gate(f, 'statusHold')
  const reads = f.reads
  const asked = openAt('https://example.org/work', () => {}, other.drawer)
  const refreshed = host.siteAuth('status', {})
  await until(() => f.reads > reads, 'the authorization was asked for')
  // Both wait for the one read that is in flight; a second one would have been asked for by now.
  await delay(20)
  assert.equal(f.reads - reads, 1)
  f.statusHold.resolve()
  assert.deepEqual([shown(await asked), (await refreshed).device.state], ['fixture', 'active'])
})

// S02-R5: the device authorization is one thing for every operation that uses
// it, a query alike. Once the host has read it as not valid, a proof that
// still waits on it ends, and nothing it produces is published or delivered.
// The first authorization, and the renewal a query asks for itself, go on.

// The account records as stored, changed by `edit` and written back: a record as an earlier version wrote one.
const stored = (f, edit) => {
  const file = path.join(f.stateDir, 'accounts-' + digest('public') + '.json')
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  edit(data)
  fs.writeFileSync(file, JSON.stringify(data))
}

test('S02-R5 a query still proving an identity when the host reads the authorization as not valid delivers no channel and publishes no account: on either path, wherever it waits, and though the authorization is back already', async t => {
  const seen = []
  const invalid = ['none', 'expired', 'revoked', 'disabled', 'missing', 'update']
  // Each case holds one wait of a query, with an issuer that verifies the grant itself and so leaves the query no read of its own, and has the settings page read the authorization meanwhile.
  const run = async (path, stage, state, back) => {
    const names = ['example.com', 'example.org']
    const f = lifecycleFixture({ names })
    f.issuer = true
    // An audited background read serves a command the provider has no browser session for.
    if (path === 'an audited background read') f.plain = f.direct = ['example.com.read']
    // The case that asks the page needs one browsed anonymously, before any valid authorization.
    const asks = stage === 'the page is asked'
    f.state = asks ? 'none' : 'active'
    const { host, read, release, site, open, observed } = await lifecycleHost(f, { checkCommand: async () => false })
    t.after(() => { unhold(f); host.close() })
    let page
    if (asks) {
      page = await open()
      page.drawer.close()
      f.state = 'active'
    }
    // An account of another site, proved and selected.
    const beside = await open(names[1])
    assert.equal(shown(beside), 'fixture')
    beside.drawer.close()
    const waits = { 'the page is asked': ['probeHold'], 'the ticket': [path === 'an audited background read' ? 'auditedHold' : 'hold'], 'the exchange': ['exchangeHold'],
      'the candidate’s read': ['verifyHold'], 'the channel': ['channelHold'] }
    gate(f, waits[stage][0])
    const temporary = page?.drawer.accountId
    const partition = page?.drawer.session.partition
    const before = { tickets: f.tickets + f.audited, managed: managedWritten(f).length, channels: observed.length }
    const soFar = [f.probed, f.entered + f.audited, f.exchanges, identityReads(f), f.channels || 0]
    const reached = {
      'the page is asked': () => f.probed === soFar[0] + 1, 'the ticket': () => f.entered + f.audited === soFar[1] + 1, 'the exchange': () => f.exchanges === soFar[2] + 1,
      'the candidate’s read': () => identityReads(f) === soFar[3] + 1, 'the channel': () => (f.channels || 0) === soFar[4] + 1,
    }
    const query = settled(read())
    await until(reached[stage], 'the query waits for ' + stage)
    // The authorization is not valid, and the settings page reads it.
    f.state = state
    assert.equal((await host.siteAuth('status', {})).device.state, state)
    // It may be back before the old result arrives.
    if (back) f.state = 'active'
    unhold(f)
    const late = await query
    if (!late.error) await release(late)
    const row = await site()
    // How the old query ended, counted before anything else runs.
    const ended = { answer: late.error?.code ?? 'issued', tickets: f.tickets + f.audited - before.tickets, managed: managedWritten(f).length - before.managed,
      channels: observed.length - before.channels, tasks: host.tasks().length, accounts: row.accounts.length,
      selected: row.browserProfile === undefined ? 'none' : row.browserProfile === temporary ? 'the page' : 'another account',
      temporary: temporary === undefined ? null : websiteAccounts(f.stateDir, 'public').isTemporary(names[0], temporary),
      page: temporary === undefined ? null : [...f.jars.get(partition)],
      // A read alone clears nothing; a revocation and a disabled device end the managed bindings, as before.
      beside: (await site(names[1])).accounts.length }
    // A query started now, with a valid authorization, is served on either path: one account, one ticket and one channel.
    f.state = 'active'
    const since = [f.tickets + f.audited, observed.length]
    const next = await read()
    assert.equal(next.error, undefined, JSON.stringify({ path, stage, state, back, ...next, env: undefined }))
    assert.equal(next.deviceRead, true)
    await release(next)
    seen.push({ path, stage, state, back, ...ended,
      after: [(await site()).accounts.length, f.tickets + f.audited - since[0], observed.length - since[1], host.tasks().length, f.consents] })
  }
  // What each case ends with. An audited background read publishes no account, so the query that follows leaves none.
  const expect = (path, stage, state) => {
    const asks = stage === 'the page is asked'
    const common = { path, stage, state, beside: ['revoked', 'disabled'].includes(state) ? 0 : 1, managed: 0, tasks: 0,
      after: [path === 'an audited background read' ? 0 : 1, 1, 1, 0, 0] }
    const page = asks ? { page: [] } : { page: null }
    const kept = asks ? { temporary: true } : { temporary: null }
    // A state that says nothing about the authorization ends nothing: the query is served, and an anonymous page gives way to the identity.
    if (!invalid.includes(state)) return { ...common, ...page, answer: 'issued', tickets: 1, channels: 1,
      accounts: path === 'an audited background read' ? 0 : 1, selected: path === 'an audited background read' ? 'none' : 'another account', temporary: asks ? false : null }
    // The ticket in flight when the state was read was asked for already; a candidate is exchanged and read in a partition of its own, and a channel is made before either.
    const [tickets, channels] = { 'the page is asked': [0, 0], 'the ticket': [1, 0], 'the exchange': [1, 1], 'the candidate’s read': [1, 1], 'the channel': [1, 1] }[stage]
    return { ...common, ...page, ...kept, answer: 'HOST_BINDING_CHANGED', tickets, channels, accounts: asks ? 1 : 0, selected: asks ? 'the page' : 'none' }
  }
  for (const [path, stages] of [['a browser session', ['the page is asked', 'the ticket', 'the exchange', 'the candidate’s read', 'the channel']], ['an audited background read', ['the ticket', 'the channel']]]) {
    for (const stage of stages) {
      for (const state of [...invalid, 'unavailable']) await run(path, stage, state, false)
      for (const state of ['expired', 'none']) await run(path, stage, state, true)
    }
  }
  const expected = []
  for (const [path, stages] of [['a browser session', ['the page is asked', 'the ticket', 'the exchange', 'the candidate’s read', 'the channel']], ['an audited background read', ['the ticket', 'the channel']]]) {
    for (const stage of stages) {
      for (const state of [...invalid, 'unavailable']) expected.push({ back: false, ...expect(path, stage, state) })
      for (const state of ['expired', 'none']) expected.push({ back: true, ...expect(path, stage, state) })
    }
  }
  // Every case, one line each, so that a failure says which case ended how.
  assert.deepEqual(seen, expected, seen.map(row => [row.path === 'a browser session' ? 'browser' : 'audited', row.stage, row.state, row.back, row.answer, row.tickets, row.managed,
    row.channels, row.tasks, row.accounts, row.selected, row.beside, row.after.join('/')].join(' | ')).join('\n'))
  // An independent account is no device operation: a query on it is served while the authorization is not valid, and nothing is asked of the device.
  const { f, own, host, read, release, observed } = await twoAccounts()
  t.after(() => host.close())
  assert.equal((await host.siteAuth('select_account', { site: 'example.com', browserProfile: own })).status, 'selected')
  f.state = 'expired'
  assert.equal((await host.siteAuth('status', {})).device.state, 'expired')
  const own_ = await read()
  assert.equal(own_.error, undefined, JSON.stringify({ ...own_, env: undefined }))
  assert.equal(own_.deviceRead, undefined)
  await release(own_)
  assert.deepEqual([observed.at(-1)[1] === partitionOf(f, own), f.entered + f.audited, host.tasks().length], [true, 0, 0])
})

test('S02-R5 a query that renews the authorization itself goes on from it, though the settings page read the same not-valid state in the same read; a read that comes after its ticket ends it', async t => {
  const f = lifecycleFixture()
  const { host, read, release, site, observed } = await lifecycleHost(f)
  t.after(() => { unhold(f); host.close() })
  // The authorization expired. The query asks for it first, and the settings page joins the read still in flight.
  f.state = 'expired'
  gate(f, 'statusHold')
  const reads = f.reads
  const query = settled(read())
  await until(() => f.reads > reads, 'the query asked for the authorization')
  const refreshed = host.siteAuth('status', {})
  await delay(20)
  assert.equal(f.reads - reads, 1)
  f.statusHold.resolve()
  assert.equal((await refreshed).device.state, 'expired')
  const lease = await query
  assert.equal(lease.error, undefined, JSON.stringify({ ...lease, env: undefined }))
  assert.equal(lease.deviceRead, true)
  assert.equal(f.consents, 1)
  await release(lease)
  assert.equal((await site()).accounts.length, 1)
  // The authorization expired again. The next query renews it once more, and the settings page reads it as expired while its ticket is issued: that query ends, and publishes nothing.
  const before = [f.tickets, f.sets.length, f.consents, observed.length]
  f.state = 'expired'
  f.hold = Promise.withResolvers()
  const next = settled(read())
  await until(() => f.entered === 2, 'the query asked for its ticket')
  f.state = 'expired'
  await host.siteAuth('status', {})
  f.state = 'active'
  f.hold.resolve()
  assert.equal((await next).error?.code, 'HOST_BINDING_CHANGED')
  // The ticket in flight was asked for already; nothing was installed for the query, and no channel was made.
  assert.deepEqual([f.tickets - before[0], f.sets.length - before[1], f.consents - before[2], observed.length - before[3], host.tasks().length], [1, 0, 1, 0, 0])
})

test('S02-R5 the user connects the unified login in the application while a proof of the host still waits: the connection goes through, the old proof ends, and a request made afterwards is served', async t => {
  const { f, host, site } = await disconnectedSite()
  t.after(() => { unhold(f); host.close() })
  // A reconnect proves an account with the authorization as it was, and waits for its ticket.
  const written = managedWritten(f).length
  f.hold = Promise.withResolvers()
  const pending = reconnect(host)
  await until(() => f.entered === 1, 'the proof began')
  // The authorization is gone meanwhile, and the user connects again from the settings page: that reads the state itself, opens the confirmation and goes through.
  f.state = 'none'
  assert.deepEqual(await host.siteAuth('connect_device', {}), { ok: true })
  assert.equal(f.consents, 1)
  f.hold.resolve()
  assert.equal((await pending).status, 'unverified')
  assert.deepEqual([(await site()).accounts.length, managedWritten(f).length - written], [0, 0])
  // A request confirmed afterwards is served.
  assert.deepEqual(said(await reconnect(host)), { site: 'example.com', status: 'connected' })
  assert.equal(f.consents, 1)
})

// S02-R5: a request to reconnect a site belongs to its host from before its
// first wait, and whatever ends that host or that authorization ends it.

test('S02-R5 a reconnect is the host’s from before its first wait: a host that closes, or a confirmed logout that ends the authorization while the request still reads it, leaves nothing to connect with, there or in a host rebuilt on its data; a confirmation made afterwards connects', async t => {
  for (const [ending, act, rebuilt] of [
    ['the host closes', h => h.host.close(), true],
    ['the authorization is logged out', async h => { h.f.response = 1; assert.deepEqual(await h.host.siteAuth('logout_device', {}), { ok: true }) }, false],
  ]) {
    const h = await disconnectedSite()
    t.after(() => { unhold(h.f); h.host.close() })
    const { f, host, site, open, read, oldPartition } = h
    // The request reads the authorization, which was valid when it was asked for.
    gate(f, 'statusHold')
    const reads = f.reads
    const pending = reconnect(host)
    await until(() => f.reads > reads, 'the authorization was asked for')
    await act(h)
    // The authorization is valid again outside the application before the old read is released.
    f.state = 'active'
    const before = [f.tickets, f.entered, f.sets.length]
    unhold(f)
    const late = await pending
    assert.notEqual(late.status ?? late.code, 'connected', ending)
    let row = await site()
    assert.deepEqual([row.accounts.length, row.disconnected], [0, true], ending)
    // Nothing was asked for or written for the old request, and the old partition keeps its data.
    assert.deepEqual([f.tickets - before[0], f.entered - before[1], f.sets.length - before[2], f.jars.get(oldPartition).get('site')], [0, 0, 0, 'fixture'], ending)
    // A host rebuilt on the same data reads the site as the user left it.
    let next = h
    if (rebuilt) { next = await lifecycleHost(f); t.after(() => next.host.close()) }
    row = await next.site()
    assert.deepEqual([row.accounts.length, row.disconnected, row.deviceReconnect], [0, true, true], ending)
    assert.deepEqual([(await next.open()).code, (await settled(next.read())).error?.code, f.tickets - before[0]], ['HOST_ACCOUNT_UNAVAILABLE', 'HOST_ACCOUNT_UNAVAILABLE', 0], ending)
    // A confirmation made now connects the site, and it serves the drawer and a query.
    assert.deepEqual(said(await reconnect(next.host)), { site: 'example.com', status: 'connected' }, ending)
    assert.equal(shown(await next.open()), 'fixture', ending)
  }
})

test('S02-R5 a reconnect holds its site from its first read of the authorization: a query, a drawer open and a login started from the settings page are told to wait meanwhile, the user may still choose or disconnect, and once the request is refused the site is free again', async t => {
  const { f, own, host, site, open, read } = await disconnectedWithAccount()
  t.after(() => { unhold(f); host.close() })
  gate(f, 'statusHold')
  const reads = f.reads
  const pending = reconnect(host)
  await until(() => f.reads > reads, 'the authorization was asked for')
  const before = [f.tickets, f.entered, f.sets.length]
  assert.equal((await settled(read())).error?.code, 'HOST_BUSY')
  assert.equal((await open()).code, 'HOST_BUSY')
  await assert.rejects(host.siteAuth('add_account', { site: 'example.com' }), { code: 'HOST_BUSY' })
  // The user's choices are not held. Choosing the account the site kept, then disconnecting it, leaves the site as it was and ends the request all the same.
  assert.equal((await host.siteAuth('select_account', { site: 'example.com', browserProfile: own })).status, 'selected')
  assert.equal((await host.siteAuth('disconnect', { site: 'example.com', browserProfile: own })).status, 'disconnected')
  f.statusHold.resolve()
  assert.equal((await pending).code, 'HOST_BINDING_CHANGED')
  assert.deepEqual([f.tickets - before[0], f.entered - before[1], f.sets.length - before[2], (await site()).accounts.length], [0, 0, 0, 0])
  // The site is free: nothing waits any more, and the user's latest choice stands.
  assert.deepEqual([(await open()).code, (await settled(read())).error?.code], ['HOST_ACCOUNT_UNAVAILABLE', 'HOST_ACCOUNT_UNAVAILABLE'])
  assert.deepEqual(said(await reconnect(host)), { site: 'example.com', status: 'connected' })
  assert.equal(shown(await open()), 'fixture')
})

// S02-R5: a record from before a site's disconnect was flagged still says what
// it shows, a site the user left without a selection.

test('S02-R5 a record from before the disconnect was flagged keeps the user’s disconnect: the managed account a disconnected site kept is cleared by a revocation and the site stays disconnected, in a host rebuilt on the data and with the authorization back, until the user reconnects it', async t => {
  const seen = []
  for (const flagged of [false, true]) {
    const f = lifecycleFixture()
    // A managed account, then an independent one the user selects and disconnects: the site keeps the first, unselected.
    const preset = websiteAccounts(f.stateDir, 'public')
    const managed = preset.pending('example.com')
    assert.equal(preset.verify('example.com', managed, 'fixture', { device: true }), true)
    const own = preset.pending('example.com')
    assert.equal(preset.verify('example.com', own, 'manual'), true)
    preset.select('example.com', own)
    preset.disconnect('example.com', own)
    // As an earlier version stored it: with nothing to say the user disconnected the site.
    if (!flagged) stored(f, data => { delete data.records[0][1].declined })
    let h = await lifecycleHost(f)
    const hosts = [h.host]
    t.after(() => { for (const host of hosts) host.close() })
    let row = await h.site()
    const first = [row.accounts.length, row.disconnected]
    // A revocation the status reads clears the managed account the site kept.
    f.state = 'revoked'
    await h.host.siteAuth('status', {})
    row = await h.site()
    const cleared = [row.accounts.length, row.disconnected, websiteAccounts(f.stateDir, 'public').unconnected('example.com')]
    // A host rebuilt on the same data, with the authorization back: nothing connects the site by itself.
    h.host.close()
    f.state = 'active'
    h = await lifecycleHost(f)
    hosts.push(h.host)
    const before = [f.tickets, f.entered]
    const opened = await h.open()
    const queried = await settled(h.read())
    row = await h.site()
    const kept = [opened.code ?? 'handed over: ' + shown(opened), queried.error?.code ?? 'issued', f.tickets - before[0], row.accounts.length, row.disconnected, row.deviceReconnect]
    // Until the user reconnects it: then the drawer and a query use the identity.
    const again = (await reconnect(h.host)).status
    const page = await h.open()
    const query = await h.read()
    const served = [again, shown(page), query.deviceRead === true]
    await h.release(query)
    seen.push({ flagged, first, cleared, kept, served })
  }
  assert.deepEqual(seen, [false, true].map(flagged => ({ flagged, first: [1, true], cleared: [0, true, false],
    kept: ['HOST_ACCOUNT_UNAVAILABLE', 'HOST_ACCOUNT_UNAVAILABLE', 0, 0, true, true], served: ['connected', 'fixture', true] })))
})

test('S02-R5 choosing an account from an older record, or reconnecting the site, is the user’s own: afterwards a cleanup of the host starts the site over, as the user did not disconnect it', async t => {
  for (const choice of ['an account is chosen', 'the site is reconnected']) {
    const f = lifecycleFixture()
    const preset = websiteAccounts(f.stateDir, 'public')
    const managed = preset.pending('example.com')
    assert.equal(preset.verify('example.com', managed, 'fixture', { device: true }), true)
    const own = preset.pending('example.com')
    assert.equal(preset.verify('example.com', own, 'manual'), true)
    preset.select('example.com', own)
    preset.disconnect('example.com', own)
    // As an earlier version stored it: with nothing to say the user disconnected the site.
    stored(f, data => { delete data.records[0][1].declined })
    const { host, site, open } = await lifecycleHost(f)
    t.after(() => host.close())
    if (choice === 'an account is chosen') assert.equal((await host.siteAuth('select_account', { site: 'example.com', browserProfile: managed })).status, 'selected')
    else assert.equal((await reconnect(host)).status, 'connected')
    // The user did not disconnect the site: a logout clears its managed account, and the site starts over as before.
    f.response = 1
    assert.deepEqual(await host.siteAuth('logout_device', {}), { ok: true })
    f.response = 0
    f.state = 'active'
    const row = await site()
    assert.deepEqual([row.accounts.length, row.disconnected, websiteAccounts(f.stateDir, 'public').unconnected('example.com')], [0, false, true], choice)
    const opened = await open()
    assert.deepEqual([shown(opened), (await site()).accountLabel], ['fixture', '账号 1'], choice)
    opened.drawer?.close()
  }
})

// S02-R6: a revocation ends the old binding for good. The managed account is
// cleared, and a query that began with it is refused wherever the read that
// says so comes from: its own, or the settings page's read it joined. The
// identity that authorizes next gets an account of its own, in a partition of
// its own; the old partition keeps what it had, and nothing is written to it.

test('S02-R6 a revocation ends the old binding for good: a query is refused by the read it asked for or by the settings page’s read it joined, no account is rebuilt on the old one, and a query made afterwards gets a new account in a new partition while the old one keeps its data', async t => {
  const seen = []
  const kept = [['site', 'fixture'], ['marker', 'kept']]
  for (const timing of ['the query reads it', 'the settings page reads it first']) {
    const f = lifecycleFixture()
    // A managed account, selected, whose partition keeps something only its page wrote.
    const preset = websiteAccounts(f.stateDir, 'public')
    const old = preset.pending('example.com')
    assert.equal(preset.verify('example.com', old, 'fixture', { device: true }), true)
    const oldPartition = partitionOf(f, old)
    f.jars.set(oldPartition, new Map(kept))
    // An issuer that verifies the grant itself asks for no status before a ticket: what a query reads is then the settings page's read alone.
    f.issuer = timing === 'the settings page reads it first'
    // The provider is asked for the site's browser session right before a query reads the authorization: that is when it has joined a read still in flight.
    const joined = Promise.withResolvers()
    const identity = { ...f.identity, browserSession: (site, grant) => {
      const session = f.identity.browserSession(site, grant)
      if (session && grant.toolId === 'example.com.read') joined.resolve()
      return session
    } }
    const h = await lifecycleHost(f, { identity })
    const hosts = [h.host]
    t.after(() => { unhold(f); for (const host of hosts) host.close() })
    const { host, read, release, site, open, observed } = h
    // The authorization was revoked, and the next authorization names another identity. Like the pinned issuer, a grant is refused while the authorization is revoked.
    f.state = 'revoked'
    f.subject = 'other'
    f.revoked = true
    gate(f, 'statusHold')
    const reads = f.reads
    // The settings page reads first, and that read waits.
    const refreshed = timing === 'the settings page reads it first' ? host.siteAuth('status', {}) : undefined
    const query = settled(read())
    await (refreshed ? joined.promise : until(() => f.reads > reads, 'the query asked for the authorization'))
    unhold(f)
    const state = (await refreshed)?.device.state
    const lease = await query
    // How the old query ended, counted before anything else runs.
    const row = await site()
    const refused = { answer: lease.error?.code ?? 'issued', consents: f.consents, tickets: f.tickets, channels: observed.length, tasks: host.tasks().length,
      accounts: row.accounts.length, onOld: row.browserProfile === old, old: [...f.jars.get(oldPartition)] }
    if (!lease.error) await release(lease)
    // A query the user makes now, with the authorization as the issuer still reports it: the identity that confirms is given an account of its own.
    const next = await read()
    if (!next.error) await release(next)
    const fresh = await site()
    const page = await open()
    page.drawer?.close()
    const after = { answer: next.error?.code ?? 'issued', consents: f.consents - refused.consents, accounts: fresh.accounts.length, same: fresh.browserProfile === old,
      shown: shown(page), samePartition: page.drawer?.session.partition === oldPartition, marker: f.jars.get(page.drawer?.session.partition)?.get('marker') ?? null }
    // A host rebuilt on the data finds the account of the identity that authorized last, and nothing of the old one.
    host.close()
    const again = await lifecycleHost(f, { identity })
    hosts.push(again.host)
    const later = await again.site()
    seen.push({ timing, state, ...refused, after, oldLater: [...f.jars.get(oldPartition)], rebuilt: [later.accounts.length, later.browserProfile === old, later.disconnected] })
  }
  const ended = { answer: 'HOST_BINDING_CHANGED', consents: 0, tickets: 0, channels: 0, tasks: 0, accounts: 0, onOld: false, old: kept,
    after: { answer: 'issued', consents: 1, accounts: 1, same: false, shown: 'other', samePartition: false, marker: null },
    oldLater: kept, rebuilt: [1, false, false] }
  assert.deepEqual(seen, [{ timing: 'the query reads it', state: undefined, ...ended }, { timing: 'the settings page reads it first', state: 'revoked', ...ended }], JSON.stringify(seen))
})

// S02-R6: for contrast. An authorization that merely expired is renewed by the
// query that asked for it, and the account it began with is kept: the identity
// that confirms is refused when it is another one, and nothing of that identity
// reaches the old account's partition.

test('S02-R6 for contrast: an expired authorization is renewed by the query itself, and the identity that confirms it is refused when it is another one; the old account stays, paused, and nothing of the other identity reaches its partition', async t => {
  const f = lifecycleFixture()
  const preset = websiteAccounts(f.stateDir, 'public')
  const old = preset.pending('example.com')
  assert.equal(preset.verify('example.com', old, 'fixture', { device: true }), true)
  const oldPartition = partitionOf(f, old)
  const kept = [['site', 'fixture'], ['marker', 'kept']]
  f.jars.set(oldPartition, new Map(kept))
  const { host, read, release, site, open, observed } = await lifecycleHost(f)
  t.after(() => host.close())
  f.state = 'expired'
  f.subject = 'other'
  const lease = await read()
  assert.equal(lease.error?.code, 'HOST_IDENTITY_MISMATCH')
  // One confirmation, one ticket, and the channel made for it is closed again.
  assert.deepEqual([f.consents, f.tickets, observed.length, host.tasks().length], [1, 1, 1, 0])
  const row = await site()
  assert.deepEqual([row.accounts.length, row.browserProfile === old, row.accounts[0].state], [1, true, 'unknown'])
  // Nothing was written to the old account's partition, and the drawer is refused until the device names the bound identity again.
  const page = await open()
  assert.deepEqual([shown(page), [...f.jars.get(oldPartition)]], ['HOST_IDENTITY_MISMATCH', kept])
  f.subject = 'fixture'
  f.state = 'active'
  const recovered = await open()
  assert.equal(shown(recovered), 'fixture')
  recovered.drawer.close()
  const next = await read()
  assert.equal(next.error, undefined, JSON.stringify({ ...next, env: undefined }))
  await release(next)
  const jar = f.jars.get(oldPartition)
  assert.deepEqual([f.consents, (await site()).browserProfile === old, jar.get('site'), jar.get('marker')], [1, true, 'fixture', 'kept'])
})

// S02-R6: the renewal a query may ask for is no way back for a binding that
// ended before. A query reads the authorization only before its first ticket,
// so the read that could renew it is one it joined while it waited. A
// revocation learned of meanwhile ends that binding: the read it joined says
// expired all the same, and the query is refused. The connection the user makes
// from the settings page reads the authorization itself: a revocation it reads
// ends the old account as a status read does, and its confirmation is the
// user's alone.

test('S02-R6 a binding that ended before is not revived by a read that could be renewed: a query that joined the settings page’s read of an expired authorization is refused when a revocation is learned of meanwhile, and the connection the user makes reads that revocation itself and ends the old account as a status read does', async t => {
  const f = lifecycleFixture()
  // A managed account, selected, whose partition keeps something only its page wrote.
  const preset = websiteAccounts(f.stateDir, 'public')
  const old = preset.pending('example.com')
  assert.equal(preset.verify('example.com', old, 'fixture', { device: true }), true)
  const oldPartition = partitionOf(f, old)
  const kept = [['site', 'fixture'], ['marker', 'kept']]
  f.jars.set(oldPartition, new Map(kept))
  // An issuer that verifies the grant itself asks for no status before a ticket: the query reads the authorization only by joining the settings page's read.
  f.issuer = true
  const joined = Promise.withResolvers()
  const identity = { ...f.identity, browserSession: (site, grant) => {
    const session = f.identity.browserSession(site, grant)
    if (session && grant.toolId === 'example.com.read') joined.resolve()
    return session
  } }
  const { host, read, release, site, observed } = await lifecycleHost(f, { identity })
  t.after(() => { unhold(f); host.close() })
  // The authorization expired, the settings page reads it, and that read waits.
  f.state = 'expired'
  gate(f, 'statusHold')
  const refreshed = host.siteAuth('status', {})
  const query = settled(read())
  await joined.promise
  // The authorization is revoked meanwhile, and the user connects the unified login from the settings page: that reads the authorization itself, and is confirmed.
  f.state = 'revoked'
  f.subject = 'other'
  assert.deepEqual(await host.siteAuth('connect_device', {}), { ok: true })
  // The old account ended with the revocation the connection read. The records are read as stored: a status read would only join the one still waiting.
  const cleared = websiteAccounts(f.stateDir, 'public').describe('example.com', () => 'unknown').accounts.map(account => account.browserProfile === old)
  unhold(f)
  assert.equal((await refreshed).device.state, 'expired')
  // The read the query joined says expired. It is not renewed for that query, and no confirmation of its own is opened.
  const lease = await query
  assert.deepEqual([lease.error?.code, f.consents, f.tickets, observed.length, host.tasks().length], ['HOST_BINDING_CHANGED', 1, 0, 0, 0])
  // With the authorization valid, a query made now is served, in an account of its own; the old partition is as it was.
  const next = await read()
  const fresh = await site()
  if (!next.error) await release(next)
  assert.deepEqual([next.error?.code ?? 'issued', fresh.accounts.length, fresh.browserProfile === old, [...f.jars.get(oldPartition)]], ['issued', 1, false, kept])
  assert.deepEqual(cleared, [])
})

// S02-R6: a reconnect answered connected names the account it published, by
// the reference the settings page already knows the site's accounts by. It is
// the one selected now: the account the site kept where it kept one, and a new
// one where it kept none.

test('S02-R6 a reconnect answered connected names the account it published, which is the one selected now: the account the site kept where it kept one, and a new one where it kept none', async t => {
  const seen = []
  for (const [setup, kept] of [[disconnectedSite, 'old'], [keptManaged, 'managed']]) {
    const h = await setup()
    t.after(() => h.host.close())
    const answer = await reconnect(h.host)
    const row = await h.site()
    seen.push([answer.status, answer.browserProfile === row.browserProfile, row.disconnected, answer.browserProfile === h[kept]])
  }
  // [status, the account named is the one selected now, disconnected, the account named is the one the site kept or disconnected before]
  assert.deepEqual(seen, [['connected', true, false, false], ['connected', true, false, true]])
})

// S02-R6: the other ways the host learns of a revocation end a query that
// began before it the same way. A ticket the issuer refuses, or one that
// answers expired after the host read the revocation, opens no confirmation
// for that query; a connection the user makes from the settings page while a
// query waits is confirmed for the user alone.

test('S02-R6 a ticket that reports the revocation, or one that answers expired after the host read it, ends the query with no confirmation of its own, and a connection the user makes from the settings page while a query waits ends that query: nothing is rebuilt, and a query made afterwards renews by a confirmation and gets a new account', async t => {
  const seen = []
  const kept = [['site', 'fixture'], ['marker', 'kept']]
  for (const way of ['the ticket reports the revocation', 'the host reads a revocation and the ticket answers expired', 'the user connects from the settings page']) {
    const f = lifecycleFixture()
    const preset = websiteAccounts(f.stateDir, 'public')
    const old = preset.pending('example.com')
    assert.equal(preset.verify('example.com', old, 'fixture', { device: true }), true)
    const oldPartition = partitionOf(f, old)
    f.jars.set(oldPartition, new Map(kept))
    // An issuer that verifies the grant itself: the query asks for no status before its ticket.
    f.issuer = true
    const { host, read, release, site, observed } = await lifecycleHost(f)
    t.after(() => { unhold(f); host.close() })
    let query
    if (way === 'the ticket reports the revocation') {
      // The issuer refuses the grant when it opens it.
      f.revoked = true
      f.state = 'revoked'
      f.subject = 'other'
      query = settled(read())
    } else {
      // The query waits for its ticket.
      gate(f, 'hold')
      const entered = f.entered
      query = settled(read())
      await until(() => f.entered === entered + 1, 'the query asked for its ticket')
      f.state = 'revoked'
      f.subject = 'other'
      if (way === 'the user connects from the settings page') assert.deepEqual(await host.siteAuth('connect_device', {}), { ok: true })
      else {
        // The host reads the revocation, and the ticket then answers expired, as one asked for under an authorization that ended does.
        assert.equal((await host.siteAuth('status', {})).device.state, 'revoked')
        f.lapse = true
        f.state = 'expired'
      }
      unhold(f)
    }
    const lease = await query
    const row = await site()
    const ended = [lease.error?.code ?? 'issued', f.consents, f.tickets, observed.length, row.accounts.length, [...f.jars.get(oldPartition)]]
    if (!lease.error) await release(lease)
    // A query the user makes now renews the authorization by a confirmation, and the identity that confirms gets an account of its own.
    const next = await read()
    const fresh = await site()
    if (!next.error) await release(next)
    seen.push({ way, ended, after: [next.error?.code ?? 'issued', f.consents, fresh.accounts.length, fresh.browserProfile === old, [...f.jars.get(oldPartition)]] })
  }
  const after = ['issued', 1, 1, false, kept]
  assert.deepEqual(seen, [
    { way: 'the ticket reports the revocation', ended: ['HOST_BINDING_CHANGED', 0, 0, 0, 0, kept], after },
    { way: 'the host reads a revocation and the ticket answers expired', ended: ['HOST_BINDING_CHANGED', 0, 0, 0, 0, kept], after },
    // The ticket in flight when the connection read the revocation was asked for already; the confirmation is the user's.
    { way: 'the user connects from the settings page', ended: ['HOST_BINDING_CHANGED', 1, 1, 0, 0, kept], after },
  ], JSON.stringify(seen))
})

// S02-R6: a channel is made for an operation that began with the
// authorization as it was. What the host reads afterwards counts for every
// request of that channel not sent yet: the next one, and one after it. A
// request sent already is answered; none follows it.

test('S02-R6 a channel delivered before the host read the authorization as not valid sends nothing after that read: neither the next request of the CLI nor one after it, and none once the authorization is back; a read that says it is valid, or one that cannot be made, ends nothing', async t => {
  const seen = []
  const invalid = ['none', 'expired', 'revoked', 'disabled', 'missing', 'update']
  for (const path of ['a browser session', 'an audited background read']) {
    // Each case: one request is answered while the authorization is valid, the host reads it as `state`, and the channel is asked twice more. The authorization may be back before the second ask.
    for (const [state, back] of [...invalid.map(state => [state, false]), ['expired', true], ['active', false], ['unavailable', false]]) {
      const f = lifecycleFixture()
      if (path === 'an audited background read') f.plain = f.direct = ['example.com.read']
      const { host, read, release } = await lifecycleHost(f)
      t.after(() => host.close())
      const lease = await read()
      assert.equal(lease.error, undefined, JSON.stringify({ path, state, ...lease, env: undefined }))
      // The CLI, as it uses a lease: it prepares its grant and then asks.
      const prepared = async lease => {
        const config = readHostConfiguration(lease.env)
        await requestHost({ operation: 'adapter.prepare', name: 'example.com', commandId: 'read', argsDigest: businessDigest({}),
          hosts: ['example.com'], pageHosts: ['example.com'], invokedCommand: 'example.com.read', write: false,
          digest: f.sites.get('example.com').digest, profile: 'public' }, { config })
        return () => requestHost({ operation: 'adapter.fetch', url: 'https://example.com/api' }, { config }).then(() => 'answered', error => error.code)
      }
      const ask = await prepared(lease)
      const business = () => f.asks.filter(([, url]) => url.endsWith('/api')).length + f.business
      assert.equal(await ask(), 'answered')
      const sent = business()
      // The host reads the authorization. A read that cannot be made says nothing about it.
      const reading = f.identity.status
      if (state === 'unavailable') f.identity.status = async () => { throw Error('offline') }
      f.state = state
      assert.equal((await host.siteAuth('status', {})).device.state, state)
      if (back) { f.state = 'active'; await host.siteAuth('status', {}) }
      f.identity.status = reading
      const [tickets, made] = [f.tickets + f.audited, f.channels]
      const next = await ask()
      const later = await ask()
      const since = business() - sent
      await release(lease)
      // No ticket and no channel was asked for the two asks, and nothing is left once the channel is released.
      const asked = [f.tickets + f.audited - tickets, f.channels - made, host.tasks().length]
      // A query made afterwards, with the authorization valid, is served: its channel is used the same way.
      f.state = 'active'
      const served = business()
      const fresh = await read()
      let answered = fresh.error?.code ?? 'issued'
      if (!fresh.error) { answered = await (await prepared(fresh))(); await release(fresh) }
      seen.push([path, state, back, next, later, since, ...asked, answered, business() - served])
    }
  }
  // What the two asks after the read got, by path and state: a browser session whose account the read cleared is closed with it, so the ask cannot reach it; an audited read, which publishes no account, keeps its channel and is refused at the ask. With them the business requests of the two asks.
  const after = (path, state) => invalid.includes(state)
    ? state === 'revoked' || state === 'disabled'
      ? path === 'a browser session' ? ['HOST_UNAVAILABLE', 'HOST_UNAVAILABLE', 0] : ['HOST_BINDING_CHANGED', 'HOST_BINDING_CHANGED', 0]
      : ['HOST_BINDING_CHANGED', 'HOST_BINDING_CHANGED', 0]
    : ['answered', 'answered', 2]
  assert.deepEqual(seen, ['a browser session', 'an audited background read'].flatMap(path =>
    [...invalid.map(state => [state, false]), ['expired', true], ['active', false], ['unavailable', false]].map(([state, back]) => [path, state, back, ...after(path, state), 0, 0, 0, 'answered', 1])),
    seen.map(row => row.slice(0, 7).join(' | ')).join('\n'))
})

// S02-R6: at a cold start the first to read a revocation may be a query that
// began with an account from before. It is refused like any other, and the
// account is not rebuilt; the next query renews and gets an account of its own.

test('S02-R6 a query that is the first to read a revocation, as after a cold start, is refused as well and the account it began with is not rebuilt; the next query renews in an account of its own', async t => {
  const f = lifecycleFixture()
  const preset = websiteAccounts(f.stateDir, 'public')
  const old = preset.pending('example.com')
  assert.equal(preset.verify('example.com', old, 'fixture', { device: true }), true)
  const oldPartition = partitionOf(f, old)
  const kept = [['site', 'fixture'], ['marker', 'kept']]
  f.jars.set(oldPartition, new Map(kept))
  // A host rebuilt on the data, with the authorization revoked meanwhile: no status is read before the query.
  const { host, read, release, site, open, observed } = await lifecycleHost(f)
  t.after(() => host.close())
  f.state = 'revoked'
  f.subject = 'other'
  f.revoked = true
  const first = await read()
  const row = await site()
  const ended = [first.error?.code ?? 'issued', f.consents, f.tickets, observed.length, row.accounts.length, [...f.jars.get(oldPartition)]]
  // The next query renews the authorization by a confirmation, and the identity that confirms gets an account of its own.
  const next = await read()
  if (!next.error) await release(next)
  const fresh = await site()
  const page = await open()
  page.drawer?.close()
  assert.deepEqual(ended, ['HOST_BINDING_CHANGED', 0, 0, 0, 0, kept])
  assert.deepEqual([next.error?.code ?? 'issued', f.consents, fresh.accounts.length, fresh.browserProfile === old, shown(page), page.drawer?.session.partition === oldPartition],
    ['issued', 1, 1, false, 'other', false])
})

// S02-R7: a lapse the host was told of ends the managed bindings once. The
// authorization is proved back not by a state read alone: a confirmation the
// issuer accepted, and a recovery outside the application that the issuer's
// answer to a ticket shows, leave no read of a valid state in between. A
// revocation after either is a lapse of its own, and the first to learn of it
// ends everything the recovery made: the account, and a query that began with
// it. Nothing is confirmed or issued for that query, and the account of the
// recovery is gone. A query the user makes afterwards is served in an account
// of its own, and both old partitions keep what was left in them. An audited
// background read uses the same authorization and makes no account. For
// contrast: the same with the settings page reading the valid state in
// between, which ends no less.

// A lease used as the CLI uses it: it prepares its grant, then asks. Each ask
// is one business request of the channel, answered or refused.
const asCli = async (f, lease) => {
  const config = readHostConfiguration(lease.env)
  await requestHost({ operation: 'adapter.prepare', name: 'example.com', commandId: 'read', argsDigest: businessDigest({}),
    hosts: ['example.com'], pageHosts: ['example.com'], invokedCommand: 'example.com.read', write: false,
    digest: f.sites.get('example.com').digest, profile: 'public' }, { config })
  return () => requestHost({ operation: 'adapter.fetch', url: 'https://example.com/api' }, { config }).then(() => 'answered', error => error.code)
}
// The business requests so far, of a browser session and of an audited read.
const businessSoFar = f => f.asks.filter(([, url]) => url.endsWith('/api')).length + f.business
// The accounts as stored, read by no status read of the host.
const accountsOf = f => websiteAccounts(f.stateDir, 'public').describe('example.com', () => 'unknown')
// Tickets asked for and issued so far, on either path: a browser session asks
// by `entered` and issues by `tickets`; an audited read asks by `audited`, and
// a ticket of it the issuer refused was asked for and not issued.
const tickets = f => ({ asked: f.entered + f.audited, issued: f.tickets + f.audited - f.refused })

test('S02-R7 a revocation after the authorization was proved back ends what the recovery made, whoever learns of it first', async t => {
  const seen = []
  const kept = [['site', 'fixture'], ['marker', 'kept']]
  const cases = [
    ['a browser session', 'a confirmation', 'the ticket reports it', 'the same identity'],
    ['a browser session', 'a confirmation', 'the ticket reports it', 'another identity'],
    ['a browser session', 'a confirmation', 'the settings page reads it', 'another identity'],
    ['a browser session', 'a recovery outside the application', 'the ticket reports it', 'the same identity'],
    ['a browser session', 'a recovery outside the application', 'the settings page reads it', 'the same identity'],
    ['an audited background read', 'a confirmation', 'the ticket reports it', 'the same identity'],
    // For contrast: the settings page read the authorization as active in between.
    ['a browser session', 'a confirmation', 'the ticket reports it', 'the same identity', true],
  ]
  for (const [path, recovery, learned, identity, readBetween] of cases) {
    const managed = path === 'a browser session'
    const f = lifecycleFixture()
    if (!managed) f.plain = f.direct = ['example.com.read']
    // An issuer that verifies the grant itself: a query asks for no status before its ticket.
    f.issuer = true
    // A managed account, selected, whose partition keeps something only its page wrote.
    const preset = websiteAccounts(f.stateDir, 'public')
    const old = preset.pending('example.com')
    assert.equal(preset.verify('example.com', old, 'fixture', { device: true }), true)
    const oldPartition = partitionOf(f, old)
    f.jars.set(oldPartition, new Map(kept))
    const { host, read, release, open, observed } = await lifecycleHost(f)
    t.after(() => host.close())
    // The first revocation, which the settings page reads: the old account ends with it.
    f.state = 'revoked'
    f.revoked = true
    assert.deepEqual([(await host.siteAuth('status', {})).device.state, accountsOf(f).accounts.length], ['revoked', 0])
    // The authorization is valid again, by a confirmation the user makes or outside the application. From here on no state is read before the next revocation.
    const before = { consents: f.consents, ...tickets(f) }
    f.subject = 'second'
    if (recovery.startsWith('a recovery outside')) { f.state = 'active'; f.revoked = false }
    const first = await read()
    assert.equal(first.error, undefined, JSON.stringify({ ...first, env: undefined }))
    await release(first)
    const row = accountsOf(f)
    const second = managed ? row.browserProfile : undefined
    const secondPartition = second && partitionOf(f, second)
    if (managed) f.jars.set(secondPartition, new Map([['marker', 'kept by the second identity']]))
    const made = tickets(f)
    // How the recovery went: the confirmations it took, the tickets asked for and issued, and the accounts it made; an audited read makes none.
    const recovered = [f.consents - before.consents, made.asked - before.asked, made.issued - before.issued, row.accounts.length]
    if (readBetween) await host.siteAuth('status', {})
    // Revoked once more. The next authorization names the same identity, or another one.
    f.state = 'revoked'
    f.revoked = true
    if (identity === 'another identity') f.subject = 'third'
    const soFar = { consents: f.consents, ...tickets(f), channels: observed.length }
    // Who learns of it first: the next query, whose ticket the issuer refuses, or the settings page.
    let answer
    if (learned === 'the ticket reports it') {
      const query = await read()
      answer = query.error?.code ?? 'issued'
      // A lease that was issued is used, as the CLI uses it: a business request of it is counted.
      if (!query.error) { await (await asCli(f, query))(); await release(query) }
    } else answer = (await host.siteAuth('status', {})).device.state
    const left = accountsOf(f)
    const now = tickets(f)
    // How the next query ended; confirmations, tickets asked for and issued, channels and business requests since; accounts left, whether the recovery's is among them, tasks.
    const ended = [answer, f.consents - soFar.consents, now.asked - soFar.asked, now.issued - soFar.issued, observed.length - soFar.channels,
      businessSoFar(f), left.accounts.length, managed ? left.browserProfile === second : null, host.tasks().length]
    // A query the user makes now is renewed by one confirmation and served in an account of its own; the drawer shows the identity it carried, in a partition that never saw a marker.
    const next = await read()
    if (!next.error) await release(next)
    const fresh = accountsOf(f)
    const page = managed ? await open() : {}
    page.drawer?.close()
    const later = [next.error?.code ?? 'issued', f.consents - soFar.consents, fresh.accounts.length, managed ? [old, second].includes(fresh.browserProfile) : null, managed ? shown(page) : null,
      managed ? [oldPartition, secondPartition].includes(page.drawer?.session.partition) : null, managed ? f.jars.get(page.drawer?.session.partition)?.get('marker') ?? null : null]
    // A host rebuilt on the data finds that account alone, and neither of the ones the lapses ended.
    host.close()
    const again = await lifecycleHost(f)
    t.after(() => again.host.close())
    const keptAccounts = (await again.site()).accounts.map(row => row.browserProfile)
    seen.push({ path, recovery, learned, identity, ...(readBetween ? { readBetween } : {}), recovered, ended, later, rebuilt: [keptAccounts.length, keptAccounts.some(id => [old, second].includes(id))],
      ...(managed && { old: [...f.jars.get(oldPartition)], second: [...f.jars.get(secondPartition)] }) })
  }
  // The recovery: the second identity's query took one confirmation, or none when the authorization was made valid outside the application, and one ticket issued; it asked for one more, refused, where a confirmation was needed. The second lapse ends the query that learned of it, with one ticket asked for and refused; or the settings page reports it. Either way nothing is confirmed, issued, delivered or sent, and the recovery's account is gone. The query made afterwards is renewed by one confirmation and served in an account of its own; the old partitions keep their markers.
  const expected = ([path, recovery, learned, identity, readBetween]) => {
    const managed = path === 'a browser session', later = identity === 'another identity' ? 'third' : 'second'
    return { path, recovery, learned, identity, ...(readBetween ? { readBetween } : {}),
      recovered: [recovery === 'a confirmation' ? 1 : 0, recovery === 'a confirmation' ? 2 : 1, 1, managed ? 1 : 0],
      ended: [learned === 'the ticket reports it' ? 'HOST_BINDING_CHANGED' : 'revoked', 0, learned === 'the ticket reports it' ? 1 : 0, 0, 0, 0, 0, managed ? false : null, 0],
      later: ['issued', 1, managed ? 1 : 0, managed ? false : null, managed ? later : null, managed ? false : null, managed ? null : null],
      rebuilt: [managed ? 1 : 0, false],
      ...(managed && { old: kept, second: [['marker', 'kept by the second identity']] }) }
  }
  // Every case, one line each, so that a failure says which case ended how.
  assert.deepEqual(seen, cases.map(expected), seen.map(row => [row.path, row.recovery, row.learned, row.identity, row.readBetween].join(' | ')
    + ' -> recovered ' + JSON.stringify(row.recovered) + ' ended ' + JSON.stringify(row.ended) + ' later ' + JSON.stringify(row.later) + ' rebuilt ' + JSON.stringify(row.rebuilt)
    + ' old ' + JSON.stringify(row.old) + ' second ' + JSON.stringify(row.second)).join('\n'))
})

// S02-R7: a device disabled ends a channel delivered before it the first time
// and the second. The second is learned of by the settings page's read, or by
// the refused ticket of another query, and the channel is used before any
// read: it sends nothing, its finish is refused, and no task is left once it
// is released. For contrast: disabled once, and disabled a second time after
// the settings page read the valid state in between.

test('S02-R7 a device disabled a second time ends a channel delivered before it, whoever learns of it first', async t => {
  const seen = []
  const befores = ['disabled before', 'disabled before, the valid state read in between', 'not disabled before']
  for (const path of ['a browser session', 'an audited background read']) for (const before of befores) for (const learned of ['the ticket reports it', 'the settings page reads it']) {
    const f = lifecycleFixture()
    if (path === 'an audited background read') f.plain = f.direct = ['example.com.read']
    // An issuer that verifies the grant itself: a query asks for no status before its ticket.
    f.issuer = true
    const { host, read, release, issue, observed } = await lifecycleHost(f)
    t.after(() => host.close())
    // The device was disabled once before, which the settings page read, and answers tickets again since.
    if (before !== 'not disabled before') {
      f.state = 'disabled'
      f.disabled = true
      assert.equal((await host.siteAuth('status', {})).device.state, 'disabled')
      f.state = 'active'
      f.disabled = false
    }
    if (before.endsWith('in between')) await host.siteAuth('status', {})
    // A query gets its channel; no business request is sent for it yet.
    const lease = await read()
    assert.equal(lease.error, undefined, JSON.stringify({ path, before, learned, ...lease, env: undefined }))
    const ask = await asCli(f, lease)
    const soFar = { ...tickets(f), channels: observed.length }
    // Disabled, again or the first time.
    f.state = 'disabled'
    f.disabled = true
    // Who learns of it first: another query, whose ticket the issuer refuses, or the settings page.
    const answer = learned === 'the ticket reports it' ? (await read()).error?.code ?? 'issued' : (await host.siteAuth('status', {})).device.state
    const held = host.tasks().length
    const now = tickets(f)
    // The channel delivered before, used as the CLI uses it and finished as its caller finishes it, with no read since.
    const cli = await ask()
    const finish = (await issue({ finishDevice: lease.id })).error?.code ?? 'ok'
    await release(lease)
    // By path, what happened before and who learned of it: what they answered, tasks still held with the channel, how the CLI's call and the finish ended, business requests sent, tickets asked for and issued, channels made, tasks left.
    seen.push([path, before, learned, answer, held, cli, finish, businessSoFar(f), now.asked - soFar.asked, now.issued - soFar.issued, observed.length - soFar.channels, host.tasks().length])
  }
  // A channel of a browser session is closed with the account that the read or the refused ticket ended: no task holds it, the CLI's call cannot reach it and the finish names no task. An audited read has no account: its channel is kept until it is released, and the ask and the finish are refused. Either way nothing is sent, and one ticket is asked for and refused by the query that learned of it.
  const expected = (path, learned) => {
    const [cli, finish, held] = path === 'a browser session' ? ['HOST_UNAVAILABLE', 'HOST_TASK_EXPIRED', 0] : ['HOST_BINDING_CHANGED', 'HOST_BINDING_CHANGED', 1]
    return [learned === 'the ticket reports it' ? 'HOST_DEVICE_DISABLED' : 'disabled', held, cli, finish, 0, learned === 'the ticket reports it' ? 1 : 0, 0, 0, 0]
  }
  assert.deepEqual(seen, ['a browser session', 'an audited background read'].flatMap(path => befores.flatMap(before =>
    ['the ticket reports it', 'the settings page reads it'].map(learned => [path, before, learned, ...expected(path, learned)]))),
  seen.map(row => row.slice(0, 3).join(' | ') + ' -> ' + JSON.stringify(row.slice(3))).join('\n'))
})

// S02-R7: for contrast. A revocation the host was told already, read again
// and again with nothing proving the authorization back in between, ends
// nothing a second time; and it keeps no operation the user makes now from
// renewing the authorization the way it always did, by one confirmation.

test('S02-R7 for contrast: a revocation read again with nothing proving the authorization back ends nothing a second time, and a query the user makes renews by one confirmation as always', async t => {
  const f = lifecycleFixture()
  // An issuer that verifies the grant itself: a query asks for no status before its ticket.
  f.issuer = true
  const { host, read, release, observed } = await lifecycleHost(f)
  t.after(() => host.close())
  f.state = 'revoked'
  f.revoked = true
  for (let n = 0; n < 3; n++) {
    assert.deepEqual([(await host.siteAuth('status', {})).device.state, accountsOf(f).accounts.length], ['revoked', 0])
    // A query that may not ask for a confirmation is refused for that reason alone, and asks for one ticket, which is refused.
    assert.equal((await read('example.com', { suppressDevicePrompt: true })).error?.code, 'HOST_DEVICE_CANCELLED')
  }
  assert.deepEqual([tickets(f).asked, tickets(f).issued, f.consents, observed.length, host.tasks().length], [3, 0, 0, 0, 0])
  // A query the user makes now: one confirmation, one ticket, and an account of the identity that confirms.
  f.subject = 'second'
  const lease = await read()
  if (!lease.error) await release(lease)
  const row = accountsOf(f)
  assert.deepEqual([lease.error?.code ?? 'issued', tickets(f).asked, tickets(f).issued, f.consents, observed.length, row.accounts.length, row.accounts[0].accountLabel, host.tasks().length],
    ['issued', 5, 1, 1, 1, 1, '账号 1', 0])
})
