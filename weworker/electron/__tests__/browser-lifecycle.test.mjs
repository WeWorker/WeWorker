import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import * as sdk from '../../../webcli/browser-host.js'
import { createDesktopBrowserService } from '../browser-service.js'
import { websiteAccounts } from '../browser-accounts.js'
import { bindSession } from '../browser-session.js'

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
  const f = { sites, stateDir, jars: jars ?? new Map(), partitions, sets, asks, subject: 'fixture', state: 'active', tickets: 0, entered: 0, probed: 0,
    consents: 0, response: 0, exchanges: 0, unverified: false, sticky: false, hold: undefined, verifyHold: undefined,
    // What the provider's reader answers about a partition when it does not read
    // it, a site whose identity endpoint cannot be read, and a provider without
    // that reader. Commands with no browser session, and ones an audited
    // background read serves without any partition.
    answer: undefined, unreadable: false, noProbe: false, plain: [], direct: [] }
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
          const user = (!f.sticky || !jar.has('site')) && jar.has('login') ? jar.get('login') : jar.get('site')
          if (user) jar.set('site', user)
          return new Response('{}')
        }
        return new Response(JSON.stringify({ user: jar.get('site') || null }))
      } }
  } }, dialog: { showMessageBox: async () => ({ response: f.response }) } }
  // One browser session: a ticket to install, the exchange that follows it, and
  // the reader that names the user of the partition that asks.
  const browserSession = site => {
    const session = {
      async open() {
        f.entered++
        await f.hold?.promise
        f.tickets++
        return { cookies: [{ url: origin(site.name) + '/', name: 'login', value: f.subject, path: '/', secure: true, httpOnly: true }],
          names: ['login'], share: true,
          async establish({ request }) { await request(origin(site.name) + '/exchange', {}) },
          async verify(request) {
            const response = await request(origin(site.name) + '/who', {})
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
            await f.verifyHold?.promise
            return user
          } }
      },
      // The provider's own answer about the partition that asks, with no ticket:
      // the answer a deployment confirmed for a signed-out page, a signed-in
      // user, or nothing that proves either.
      async probe(request) {
        f.probed++
        if (f.answer === 'throws') throw Object.assign(Error('reader'), { code: 'HOST_DEVICE_NETWORK' })
        if (f.answer) return f.answer
        let user
        try {
          const response = await request(origin(site.name) + '/who', {})
          if (response.status !== 200) return 'unknown'
          user = JSON.parse(response.body).user
        } catch { return 'unknown' }
        return user ? 'signed_in' : 'anonymous'
      },
    }
    if (f.noProbe) delete session.probe
    return session
  }
  f.identity = {
    status: async () => f.state, fingerprint: async () => '0123456789abcdef', independent: () => false,
    // An audited background read: one ticket per request, never a partition.
    rule: (site, grant) => grant.write === false && f.direct.includes(grant.toolId) ? {} : undefined,
    open: async () => async () => ({ ok: true, status: 200, redirected: false, headers: {}, url: 'https://example.com/api', body: '{}' }),
    authorize: async () => { f.consents++; f.state = 'active' },
    logout: async () => { f.state = 'revoked' },
    browserSession: (site, grant) => grant.write === false && !f.plain.includes(grant.toolId) ? browserSession(site) : undefined,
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
  const host = await createDesktopBrowserService({ electron: f.electron, identity, mode: () => 'embedded', deviceBrowser,
    profile: 'public', sites: f.sites, stateDir: f.stateDir, userFilesDir: f.stateDir, checkCommand, authorizeTarget,
    sdk: { ...sdk, async createBrowserHost(options) {
      observed.push([options.invocation.tool, options.driver.session.partition])
      return sdk.createBrowserHost(options)
    } } })
  host.select('one')
  const issue = body => fetch(host.backendEnv.WEBCLI_DESKTOP_ENDPOINT, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + host.backendEnv.WEBCLI_DESKTOP_TOKEN },
    body: JSON.stringify(body),
  }).then(response => response.json())
  const grant = grantFor(f)
  return { host, issue, observed, grant,
    read: (name = 'example.com', extra = {}) => issue({ ...grant(name), ...extra }),
    release: lease => issue({ release: lease.id }),
    site: async (name = 'example.com') => (await host.siteAuth('status', {})).sites.find(row => row.name === name),
    // Opens the manual drawer on a site and reads which user its session carries.
    open: async (name = 'example.com', changed = () => {}) => {
      try {
        const drawer = await host.bindDrawer(new URL('https://' + name + '/'), changed)
        const rows = await drawer.session.cookies.get()
        return { drawer, user: rows.find(row => row.name === 'site')?.value ?? null }
      } catch (error) { return { code: error.code || error.message } }
    } }
}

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
    const anonymous = await open('example.com', changed => events.push(changed))
    assert.equal(shown(anonymous), null)
    const temporary = anonymous.drawer.accountId
    const { partition } = anonymous.drawer.session
    if (state === 'closed') anonymous.drawer.close()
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
    const { host, read, release, site, open } = await lifecycleHost(f, { checkCommand: async () => false })
    t.after(() => host.close())
    const page = await open()
    const { partition } = page.drawer.session
    const temporary = page.drawer.accountId
    if (choice === 'signed in') f.jars.get(partition).set('site', 'manual')
    else assert.equal((await host.siteAuth('select_account', { site: 'example.com', browserProfile: temporary })).status, 'selected')
    page.drawer.close()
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
    const page = await open()
    assert.equal(shown(page), null)
    const temporary = page.drawer.accountId
    const { partition } = page.drawer.session
    f.jars.get(partition).set('site', 'manual')
    if (unreadable === '503 and no JSON') f.unreadable = partition
    page.drawer.close()
    assert.equal(shown(await open()), 'manual')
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
      f.state = state
      const { host, read, release, site, open, observed } = await lifecycleHost(f, { checkCommand: async () => false })
      t.after(() => host.close())
      const page = await open()
      const temporary = page.drawer.accountId
      const { partition } = page.drawer.session
      if (signedIn) f.jars.get(partition).set('site', 'manual')
      page.drawer.close()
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
