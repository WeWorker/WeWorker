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
  const f = { sites, stateDir, jars: jars ?? new Map(), partitions, sets, asks, subject: 'fixture', state: 'active', tickets: 0, entered: 0,
    consents: 0, response: 0, exchanges: 0, unverified: false, sticky: false, hold: undefined }
  f.electron = { session: { fromPartition(partition) {
    partitions.push(partition)
    const jar = f.jars.get(partition) || (f.jars.set(partition, new Map()), f.jars.get(partition))
    return { partition, setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, on() {}, webRequest: { onBeforeRequest() {} },
      cookies: { set: async cookie => { sets.push([partition, cookie.value]); jar.set(cookie.name, cookie.value) },
        get: async () => [...jar].map(([name, value]) => ({ name, value })) },
      fetch: async url => {
        const { origin: asked, pathname } = new URL(url)
        asks.push([partition, asked + pathname])
        if (pathname === '/exchange') {
          f.exchanges++
          const user = (!f.sticky || !jar.has('site')) && jar.has('login') ? jar.get('login') : jar.get('site')
          if (user) jar.set('site', user)
          return new Response('{}')
        }
        return new Response(JSON.stringify({ user: jar.get('site') || null }))
      } }
  } }, dialog: { showMessageBox: async () => ({ response: f.response }) } }
  f.identity = {
    status: async () => f.state, fingerprint: async () => '0123456789abcdef', independent: () => false, rule: () => undefined,
    authorize: async () => { f.consents++; f.state = 'active' },
    logout: async () => { f.state = 'revoked' },
    browserSession: (site, grant) => grant.write !== false ? undefined : {
      async open() {
        f.entered++
        await f.hold?.promise
        f.tickets++
        return { cookies: [{ url: origin(site.name) + '/', name: 'login', value: f.subject, path: '/', secure: true, httpOnly: true }],
          names: ['login'], share: true,
          async establish({ request }) { await request(origin(site.name) + '/exchange', {}) },
          async verify(request) {
            const { user } = JSON.parse((await request(origin(site.name) + '/who', {})).body)
            if (!user) {
              // A page without a signed-in user reads as expired, like the pinned
              // issuer answers it. Other readers say unverified or give no result.
              if (f.anonymous === 'no result') return undefined
              throw Object.assign(Error('anonymous'), { code: f.anonymous || 'HOST_DEVICE_EXPIRED' })
            }
            // No result names nobody, neither this user nor another one.
            if (f.unverified) return undefined
            if (user !== f.subject) throw Object.assign(Error('identity'), { code: 'HOST_IDENTITY_MISMATCH' })
            return user
          } }
      } }
  }
  return f
}
const grantFor = f => name => ({ sessionId: 'one', taskId: randomUUID(), args: {}, origins: ['https://' + name], pageHosts: [name],
  tool: name + '.read', toolId: name + '.read', digest: f.sites.get(name).digest, runner: 'background', write: false })
const partitionOf = (f, id) => bindSession(f.electron.session, ['public', id], true).partition
// What a drawer on the site carries: the user of its session, or why it was refused.
const shown = page => page.code ?? page.user

async function lifecycleHost(f, { deviceBrowser = true, identity = f.identity, checkCommand } = {}) {
  const observed = []
  const host = await createDesktopBrowserService({ electron: f.electron, identity, mode: () => 'embedded', deviceBrowser,
    profile: 'public', sites: f.sites, stateDir: f.stateDir, userFilesDir: f.stateDir, checkCommand,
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
  // an open one. A reader may report an anonymous page as expired, unverified or without a result.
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
