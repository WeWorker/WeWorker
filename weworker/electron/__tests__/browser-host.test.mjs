import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import * as sdk from '../../../webcli/browser-host.js'
import { businessDigest } from '../../../webcli/call-identity.js'
import { requestHost, readHostConfiguration } from '../../../webcli/host-client.js'
import { runBrowserControlStdio } from '../../../webcli/shared-browser-client.js'
import { desktopBrowserMode, saveDesktopBrowserMode, createDesktopBrowserService } from '../browser-service.js'
import { cookieStatus, digest, downloadGrantedFile, readGrantedFile, sessionFetch, uploadFiles } from '../browser-session.js'
import { screenshotDestination } from '../browser-screenshot.js'
import { desktopScreenshotGrant } from '../../../webcli/desktop-grant.js'
import { EmbeddedTask } from '../embedded-browser.js'
import { chooseBrowserFiles } from '../browser-files.js'

const invocation = () => ({
  sessionId: 'one', taskId: randomUUID(), args: { id: '0042', nested: { __confirmed: 'business' } },
  origins: ['example.com', 'api.example.com'], pageHosts: ['example.com'], tool: 'example.com.read',
})
const prepare = grant => ({
  operation: 'adapter.prepare', name: 'example.com', commandId: 'read', argsDigest: businessDigest(grant.args),
  hosts: ['example.com', 'api.example.com'], pageHosts: ['example.com'], invokedCommand: grant.tool, write: false,
})
const managedPartition = (f, id) => 'persist:website-' + digest(['public', id])
const deny = { code: 'HOST_AUTHORIZATION_DENIED' }
const scopeDenied = { code: 'HOST_SCOPE_DENIED' }

test('only tasks bound to the same account and build profile reuse a persistent partition', () => {
  const electron = { session: { fromPartition: partition => ({
    partition, setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, on() {},
    webRequest: { onBeforeRequest() {} },
  }) } }
  const partition = (accountId, profile) =>
    new EmbeddedTask({ electron, grant: { ...invocation(), accountId, profile } }).session.partition
  const anonymous = partition()
  assert.match(anonymous, /^website-[a-f0-9]{64}$/)
  assert.notEqual(partition(), anonymous)
  const known = partition('a')
  assert.match(known, /^persist:website-[a-f0-9]{64}$/)
  assert.equal(partition('a', 'public'), known)
  assert.notEqual(partition('b'), known)
  assert.notEqual(partition('a', 'test'), known)
})

test('plain Node can bind two clients, with no Electron import or global browser', async t => {
  const context = invocation()
  const driver = { invoke: async (message, grant) => ({ origins: grant.origins, pageHosts: grant.pageHosts, args: grant.args }) }
  const one = await sdk.createBrowserHost({ invocation: context, driver })
  const two = await sdk.createBrowserHost({ invocation: invocation(), driver })
  t.after(() => { one.close(); two.close() })
  const config = readHostConfiguration(one.env)
  const other = readHostConfiguration(two.env)
  const send = message => requestHost(message, { config })
  assert.notEqual(config.endpoint, other.endpoint)
  await assert.rejects(requestHost(prepare(context), { config: { endpoint: config.endpoint, token: other.token } }))
  const web = await fetch(config.endpoint, { method: 'POST', headers: { 'content-type': 'application/json',
    authorization: 'Bearer ' + config.token, origin: 'https://example.com' }, body: '{}' })
  assert.equal(web.status, 403)
  await assert.rejects(send({ operation: 'adapter.helper' }), scopeDenied)
  await assert.rejects(send({ ...prepare(context), invokedCommand: 'example.com.write' }), deny)
  await assert.rejects(send({ ...prepare(context), argsDigest: businessDigest({ id: 42 }) }), deny)
  await send({ ...prepare(context), hosts: ['example.com', 'example.org'], pageHosts: ['example.com', 'api.example.com'] })
  context.args.id = 'changed'
  const result = await send({ operation: 'adapter.page' })
  assert.deepEqual(result.origins, ['example.com'])
  assert.deepEqual(result.pageHosts, ['example.com'])
  assert.equal(result.args.id, '0042')
  await assert.rejects(send(prepare(context)), { code: 'HOST_ALREADY_DISPATCHED' })
  await assert.rejects(send({ operation: 'adapter.page' }), { code: 'HOST_ALREADY_DISPATCHED' })
  one.close()
  await assert.rejects(send({ operation: 'adapter.page' }), { code: 'HOST_UNAVAILABLE' })
  assert.equal(two.signal.aborted, false)
})

test('an absent page has a distinct error from a stale document during background execution', async t => {
  const grant = invocation()
  const driver = new EmbeddedTask({ grant, scope: sdk.scopedBrowserUrl })
  const task = await sdk.createBrowserHost({ invocation: grant, driver })
  t.after(task.close)
  const config = readHostConfiguration(task.env)
  await requestHost(prepare(grant), { config })
  for (const action of ['main_world_eval', 'storage_get']) {
    await assert.rejects(requestHost({ operation: 'adapter.helper', action }, { config }), { code: 'PAGE_CONTEXT_REQUIRED' })
  }
  assert.equal(driver.contents, undefined)
  driver.revision = 1
  await assert.rejects(requestHost({ operation: 'adapter.helper', action: 'storage_get' }, { config }), { code: 'HOST_DOCUMENT_CHANGED' })
})

test('a package or profile change invalidates a trusted discovery and a login binding', async t => {
  const grant = { ...invocation(), profile: 'public', digest: 'a'.repeat(64) }
  const task = await sdk.createBrowserHost({ invocation: grant, driver: {} })
  t.after(task.close)
  const config = readHostConfiguration(task.env)
  const request = { ...prepare(grant), digest: grant.digest, profile: grant.profile }
  await assert.rejects(requestHost(prepare(grant), { config }), deny)
  await assert.rejects(requestHost({ ...request, digest: 'b'.repeat(64) }, { config }), deny)
  await assert.rejects(requestHost({ ...request, profile: 'other' }, { config }), deny)
  assert.equal((await requestHost(request, { config })).ready, true)
  const site = { name: 'example.com', profile: 'public', digest: 'b'.repeat(64), commands: [{ id: 'read' }],
    match: ['example.com'], auth: { login_url: 'https://example.com/login' } }
  const host = await createDesktopBrowserService({ sdk, mode: () => 'embedded', profile: 'public', sites: new Map([[site.name, site]]) })
  t.after(() => host.close())
  const issue = body => fetch(host.backendEnv.WEBCLI_DESKTOP_ENDPOINT, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + host.backendEnv.WEBCLI_DESKTOP_TOKEN },
    body: JSON.stringify(body),
  }).then(response => response.json())
  const lease = await issue(grant)
  assert.equal((await issue({ login: lease.id })).error.code, 'HOST_LOGIN_UNAVAILABLE')
  assert.equal((await issue({ ...grant, taskId: randomUUID(), profile: 'other' })).error.code, 'HOST_BINDING_CHANGED')
})

test('inconclusive login checks cannot enroll an account or report a logout', async t => {
  const site = { name: 'example.com', profile: 'public', digest: 'a'.repeat(64),
    commands: [{ id: 'probe', safety: 'read', runtime: 'extension' }],
    match: ['example.com'], auth: { login_url: 'https://example.com/login', check: { command: 'probe' } } }
  let reply
  const host = await createDesktopBrowserService({ sdk, mode: () => 'embedded', profile: 'public',
    sites: new Map([[site.name, site]]), checkCommand: async () => reply })
  t.after(() => host.close())
  const check = async value => {
    reply = value
    const { logged_in } = await host.siteAuth('check', { site: site.name })
    const { sites } = await host.siteAuth('status', {})
    assert.equal(host.busy(), false)
    return [logged_in, sites[0].state, sites[0].accounts.length]
  }
  assert.deepEqual(await check({ logged_in: null }), [null, 'unknown', 0])
  assert.deepEqual(await check({ logged_in: true, identity: 'example' }), [true, 'logged_in', 1])
  for (const unknown of [undefined, null, {}, { logged_in: 'true' }, { logged_in: null }]) {
    assert.deepEqual(await check(unknown), [null, 'unknown', 1])
  }
  assert.deepEqual(await check({ logged_in: false }), [false, 'logged_out', 1])
  assert.deepEqual(await check(false), [false, 'logged_out', 1])
})

test('a drawer and background task share only the selected site partition, including after restart', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drawer-bind-'))
  const site = { name: 'example.com', profile: 'public', digest: 'a'.repeat(64), match: ['example.com'],
    runtime_allowed_hosts: ['api.example.com'],
    auth: { login_url: 'https://login.example.org/', check: { command: 'probe' } },
    commands: [{ id: 'read', runtime: 'extension', safety: 'read' }, { id: 'probe', runtime: 'extension', safety: 'read' }] }
  const sites = new Map([[site.name, site]])
  const sessions = new Map()
  const electron = { session: { fromPartition(partition) {
    if (!sessions.has(partition)) sessions.set(partition, {
      partition, setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, on() {},
      webRequest: { onBeforeRequest() {} },
    })
    return sessions.get(partition)
  } } }
  let identity = 'first'
  const start = () => createDesktopBrowserService({ electron, sites, stateDir, profile: 'public', mode: () => 'embedded',
    sdk: { ...sdk, async createBrowserHost(options) {
      if (options.invocation.tool === 'example.com.read') observed.push(options.driver.session)
      return sdk.createBrowserHost(options)
    } }, checkCommand: async () => ({ logged_in: true, identity }) })
  const observed = [], events = []
  let host = await start()
  t.after(() => host.close())
  const bind = value => host.bindDrawer(new URL(value), event => events.push(event))
  const issue = body => fetch(host.backendEnv.WEBCLI_DESKTOP_ENDPOINT, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + host.backendEnv.WEBCLI_DESKTOP_TOKEN },
    body: JSON.stringify(body),
  }).then(response => response.json())
  const read = () => issue({ ...invocation(), profile: site.profile, digest: site.digest, runner: 'background', write: false })
  for (const url of ['http://example.com:8000/', 'https://login.example.org/', 'https://other.example.com/']) {
    assert.equal(bind(url), null)
  }
  const first = bind('http://example.com/home')
  assert.equal(first.matches(new URL('https://example.com/')), true)
  assert.equal(first.allowsNavigation(new URL('https://login.example.org/')), true)
  assert.equal(first.allowsNavigation(new URL('https://api.example.com/')), false)
  assert.equal(first.allowsNavigation(new URL('https://example.com:8443/')), false)
  assert.equal(first.allowsNavigation(new URL('http://login.example.org/')), false)
  assert.equal(first.secureLogin(new URL('http://login.example.org/path?x=a%2Fb#step')), 'https://login.example.org/path?x=a%2Fb#step')
  for (const url of ['http://login.example.org:8080/', 'http://login.example.org:443/',
    'http://login.example.org.evil.example/', 'http://other.example.org/', 'http://example.com/',
    'http://user@login.example.org/', 'https://login.example.org/']) {
    assert.equal(first.secureLogin(new URL(url)), undefined)
  }
  assert.match(first.session.partition, /^persist:website-/)
  const lease = await read()
  assert.ok(lease.id)
  assert.deepEqual(observed, [first.session])
  assert.equal(events.at(-1), 'busy')
  await issue({ release: lease.id })
  assert.equal(events.at(-1), 'ready')
  first.close()
  host.close()
  host = await start()
  const second = bind('https://example.com/')
  assert.equal(second.session, first.session)
  second.close()
  assert.deepEqual(await host.siteAuth('check', { site: site.name }), { logged_in: true })
  const known = bind('https://example.com/')
  const ok = await read()
  assert.ok(ok.id)
  await issue({ release: ok.id })
  identity = 'different'
  assert.equal((await read()).error.code, 'HOST_ACCOUNT_UNAVAILABLE')
  assert.equal(observed.length, 2)
  await host.siteAuth('disconnect', { site: site.name, browserProfile: known.accountId })
  assert.equal(events.at(-1), 'retired')
  assert.throws(() => bind('https://example.com/'), { code: 'HOST_ACCOUNT_UNAVAILABLE' })
  assert.equal((await read()).error.code, 'HOST_ACCOUNT_UNAVAILABLE')
})

test('confirmation markers cannot authorize writes, alter nested business data or change the bound identity', async () => {
  for (const marker of [undefined, false, true]) {
    const grant = { ...invocation(), write: true }
    const request = { ...prepare(grant), write: true, confirmed: marker }
    const task = await sdk.createBrowserHost({ invocation: grant, driver: {} })
    try {
      await assert.rejects(requestHost(request, { config: readHostConfiguration(task.env) }), deny)
    } finally { task.close() }
    grant.writeAuthorized = true
    const allowed = await sdk.createBrowserHost({ invocation: grant, driver: {} })
    const config = readHostConfiguration(allowed.env)
    try {
      await assert.rejects(requestHost({ ...request, argsDigest: businessDigest({ id: '0042', nested: {} }) }, { config }), deny)
      const result = await requestHost(request, { config })
      assert.equal(result.writeAuthorized, true)
      assert.equal(result.argsDigest, businessDigest({ ...grant.args, __confirmed: marker }))
    } finally { allowed.close() }
  }
})

test('timeout and cancellation dispose only the task that owns the channel', async () => {
  const controller = new AbortController()
  let releases = 0
  const driver = { release() { releases++ } }
  const one = await sdk.createBrowserHost({ invocation: invocation(), driver, signal: controller.signal })
  const two = await sdk.createBrowserHost({ invocation: invocation(), driver, timeoutMs: 20 })
  controller.abort()
  one.close()
  assert.equal(releases, 1)
  await delay(50)
  assert.equal(releases, 2)
  assert.equal(two.signal.aborted, true)
})

test('only exact origins grant HTTP and nonstandard ports, without mixed-origin redirect or ambient headers', async () => {
  const grant = invocation()
  const scope = sdk.scopedBrowserUrl
  for (const url of ['http://example.com/', 'https://badexample.com/', 'https://example.com:8766/', 'file:///tmp/', 'https://guest@example.com/']) {
    assert.throws(() => scope(url, grant.origins), scopeDenied)
  }
  assert.equal(scope('http://localhost:3333/page', ['http://localhost:3333']).port, '3333')
  assert.throws(() => scope('http://localhost:3334/page', ['http://localhost:3333']), scopeDenied)
  const profile = { fetch: async (_url, options) => {
    assert.equal(options.redirect, 'manual')
    assert.equal(options.credentials, 'include')
    return new Response('', { headers: { 'set-cookie': 'example=fixture', 'content-type': 'text/plain' } })
  } }
  const read = extra => sessionFetch(profile, { url: 'https://example.com/', ...extra }, scope, grant, new AbortController().signal)
  await assert.rejects(read({ options: { method: 'POST' } }), { code: 'HOST_UNSUPPORTED_METHOD' })
  await assert.rejects(read({ method: 'DELETE' }), { code: 'HOST_UNSUPPORTED_METHOD' })
  await assert.rejects(read({ options: { headers: { cookie: 'example=fixture' } } }), { code: 'HOST_HEADER_DENIED' })
  const response = await read({})
  assert.equal(response.body, '')
  assert.equal(Object.hasOwn(response.headers, 'set-cookie'), false)
  grant.allowQueryPost = true
  assert.equal((await read({ method: 'POST', body: '{}' })).ok, true)
})

test('login evidence and upload files require matching declarations and exact original input', () => {
  const check = { all: ['example'], any: ['active', 'ready'], not: { status: 'old' } }
  const rows = [{ name: 'example', value: 'fixture' }, { name: 'active', value: 'yes' }]
  assert.equal(cookieStatus(check, []), false)
  assert.equal(cookieStatus(check, rows), true)
  assert.equal(cookieStatus(check, [...rows, { name: 'status', value: 'old' }]), false)
  assert.equal(cookieStatus({}, rows), null)
  const file = fs.realpathSync.native(import.meta.filename)
  const grant = { args: { file }, write: true, writeAuthorized: true, files: [file] }
  assert.deepEqual(uploadFiles([file], grant), [file])
  for (const change of [{ files: [] }, { args: {} }, { write: false }, { writeAuthorized: false }]) {
    assert.throws(() => uploadFiles([file], { ...grant, ...change }), { code: 'HOST_FILE_DENIED' })
  }
})

test('file arguments never replace an explicit native choice for the current tool', async () => {
  const file = fs.realpathSync.native(import.meta.filename)
  const destination = path.join(path.dirname(file), 'result.txt')
  const grant = { ...invocation(), args: { file, destination }, toolId: 'example.com.upload',
    runner: 'page', write: true, writeAuthorized: true, interactiveFiles: true }
  const denied = { code: 'HOST_FILE_DENIED' }
  let count = 0
  let chosen = file
  const dialog = {
    async showOpenDialog(options) {
      count++
      assert.match(options.title, /example\.com\.upload/)
      assert.equal(options.defaultPath, undefined)
      return { canceled: !chosen, filePaths: [chosen] }
    },
    async showSaveDialog(options) {
      count++
      assert.equal(options.defaultPath, 'result.txt')
      assert.match(options.title, /https:\/\/example\.com/)
      return { canceled: !chosen, filePath: chosen }
    },
  }
  const choose = (action, payload, changes) => chooseBrowserFiles(dialog, action, payload, { ...grant, ...changes }, sdk.scopedBrowserUrl)
  for (const change of [{ interactiveFiles: false }, { write: false }, { writeAuthorized: false }, { runner: 'toolkit' }, { args: {} }]) {
    await assert.rejects(choose('backend_file_read', { path: file }, change), denied)
  }
  const save = { filename: 'result.txt', url: 'https://example.com/download' }
  await assert.rejects(choose('download', { ...save, url: 'https://example.org/' }), scopeDenied)
  await assert.rejects(choose('download', { ...save, filename: '../result.txt' }), denied)
  assert.equal(count, 0)
  assert.deepEqual(await choose('backend_file_read', { path: file }), { files: [file] })
  assert.deepEqual(await choose('set_file_input', { files: [file] }), { files: [file] })
  chosen = undefined
  await assert.rejects(choose('backend_file_read', { path: file }), denied)
  await assert.rejects(choose('download', save), denied)
  chosen = destination
  await assert.rejects(choose('set_file_input', { files: [file] }), denied)
  assert.deepEqual(await choose('download', save), { destination })
  assert.equal(count, 6)
})

test('downloads and screenshots require an exact local target and never overwrite files', async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'website-files-')))
  const entry = { path: path.join(dir, 'result.txt'), filename: 'result.txt', url: 'https://example.com/result' }
  const grant = { ...invocation(), args: { path: entry.path }, downloads: [entry], write: true, writeAuthorized: true }
  const profile = { fetch: async () => new Response('data') }
  const save = (change, inputs = entry) => downloadGrantedFile(profile, inputs, sdk.scopedBrowserUrl, { ...grant, ...change }, new AbortController().signal)
  const denied = { code: 'HOST_FILE_DENIED' }
  for (const change of [{ downloads: [] }, { write: false }, { args: {} }, { writeAuthorized: false }]) {
    await assert.rejects(save(change), denied)
  }
  await assert.rejects(save({}, { ...entry, url: 'https://example.com/other' }), denied)
  assert.equal((await save({})).size, 4)
  await assert.rejects(save({}), denied)
  await assert.rejects(readGrantedFile(entry, grant), denied)
  assert.equal((await readGrantedFile(entry, { ...grant, files: [entry.path] })).content, 'data')
  const file = path.join(dir, 'shot.png')
  assert.equal(await screenshotDestination(dir, file), file)
  for (const pathName of [entry.path, path.join(dir, '..', 'elsewhere.png'), path.join(dir, 'con.png')]) {
    await assert.rejects(screenshotDestination(dir, pathName), denied)
  }
  assert.deepEqual(desktopScreenshotGrant({ url: entry.url, path: file }).origins, ['https://example.com'])
  for (const url of ['file:///tmp/private', 'https://user@example.com', 'data:text/html,hello']) {
    assert.throws(() => desktopScreenshotGrant({ url }), { code: 'INVALID_ARGS' })
  }
})

test('new desktop defaults to embedded, existing profiles and explicit choices stay intact', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'website-mode-fixture-'))
  const arg = { userData: root, browserHome: root, override: '' }
  assert.equal(desktopBrowserMode(arg), 'embedded')
  fs.mkdirSync(path.join(root, 'profile'))
  assert.equal(desktopBrowserMode(arg), 'dedicated')
  const file = path.join(root, 'config.json')
  const raw = JSON.stringify({ mode: 'system' })
  fs.writeFileSync(file, raw)
  assert.equal(desktopBrowserMode(arg), 'system')
  saveDesktopBrowserMode(root, 'embedded')
  assert.equal(desktopBrowserMode(arg), 'embedded')
  assert.equal(fs.readFileSync(file, 'utf8'), raw)
  assert.equal(desktopBrowserMode({ ...arg, override: 'system' }), 'system')
})

test('exploration has a mode-only capability and cannot auto-launch a second browser', async t => {
  const host = await createDesktopBrowserService({ sdk, mode: () => 'embedded', sites: new Map() })
  t.after(() => host.close())
  const response = await fetch(host.backendEnv.WEBCLI_DESKTOP_ENDPOINT, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + host.explorationEnv.WEBCLI_MODE_TOKEN },
    body: JSON.stringify(invocation()),
  })
  assert.equal(response.status, 403)
  const old = { ...process.env }
  Object.assign(process.env, host.explorationEnv)
  t.after(() => {
    for (const key of Object.keys(host.explorationEnv)) {
      if (key in old) process.env[key] = old[key]
      else delete process.env[key]
    }
  })
  const outputs = []
  let attempts = 0
  const input = ['status', 'acquire'].map((action, id) => JSON.stringify({ action, id }) + '\n')
  await runBrowserControlStdio({
    stdin: Readable.from(input), stdout: new Writable({ write(chunk, _, cb) { outputs.push(JSON.parse(chunk)); cb() } }),
    checkRunning() { attempts++; return false }, ensureBridgeRunning() { attempts++ }, connect() { attempts++ },
  })
  assert.equal(outputs[0].data.cdpReady, false)
  assert.equal(outputs[1].error.code, 'HOST_UNSUPPORTED_RUNTIME')
  assert.equal(attempts, 0)
})

test('reviewed official reads pin a shared account and reject identity change', async t => {
  const site = { name: 'example.com', profile: 'public', digest: 'b'.repeat(64), commands: [{ id: 'read' }],
    match: ['example.com'], auth: { login_url: 'https://example.com/login' } }
  const sessions = []
  const electron = { session: { fromPartition: partition => ({
    partition, setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, on() {},
    webRequest: { onBeforeRequest() {} },
  }) } }
  let subject = 'fixture'
  const identity = { officialSession: () => ({ site, origin: 'https://example.com',
    async verify(session) { sessions.push(session.partition); return subject } }), independent: () => false }
  const host = await createDesktopBrowserService({ sdk, electron, identity, mode: () => 'embedded',
    profile: 'public', sites: new Map([[site.name, site]]) })
  t.after(() => host.close())
  host.select('one')
  const issue = body => fetch(host.backendEnv.WEBCLI_DESKTOP_ENDPOINT, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + host.backendEnv.WEBCLI_DESKTOP_TOKEN },
    body: JSON.stringify(body),
  }).then(response => response.json())
  const read = () => issue({ ...invocation(), origins: ['https://example.com'], toolId: 'example.com.read',
    digest: site.digest, runner: 'provider', write: false })
  for (let n = 0; n < 2; n++) {
    const lease = await read()
    assert.equal(lease.env?.WEBCLI_HOST_USER_READ, '1')
    await issue({ release: lease.id })
  }
  assert.equal(sessions[0], sessions[1])
  subject = 'changed'
  assert.equal((await read()).error.code, 'HOST_CLI_IDENTITY_UNVERIFIED')
})

test('device recovery requires a real failed read and pins the original grant across one renewal', async t => {
  const site = { name: 'example.com', profile: 'public', digest: 'b'.repeat(64), commands: [{ id: 'read' }],
    match: ['example.com'], auth: { login_url: 'https://example.com/login' } }
  let state = 'active', expired = true, prompts = 0
  const attempts = []
  const identity = {
    status: async () => state, fingerprint: async () => '0123456789abcdef',
    authorize: async () => { prompts++; state = 'active' },
    rule: () => ({}),
    async open(rule, signal, attempt) {
      attempts.push(attempt)
      return async () => {
        if (!expired) return 'success'
        state = 'expired'
        throw Object.assign(Error(), { code: 'HOST_DEVICE_EXPIRED' })
      }
    },
  }
  const host = await createDesktopBrowserService({ sdk, identity, mode: () => 'embedded',
    profile: 'public', sites: new Map([[site.name, site]]) })
  t.after(() => host.close())
  host.select('one')
  const issue = body => fetch(host.backendEnv.WEBCLI_DESKTOP_ENDPOINT, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + host.backendEnv.WEBCLI_DESKTOP_TOKEN },
    body: JSON.stringify(body),
  }).then(response => response.json())
  const grant = { ...invocation(), toolId: 'example.com.read', digest: site.digest, runner: 'background', write: false }
  const open = async lease => {
    assert.equal(lease.deviceRead, true)
    const config = readHostConfiguration(lease.env)
    await requestHost({ ...prepare(grant), digest: site.digest, profile: 'public' }, { config })
    return () => requestHost({ operation: 'adapter.fetch', url: 'https://example.com/read' }, { config })
  }
  const first = await issue(grant)
  const read = await open(first)
  assert.deepEqual(await issue({ finishDevice: first.id }), { ok: true })
  await assert.rejects(read(), { code: 'HOST_DEVICE_EXPIRED' })
  const next = await issue({ finishDevice: first.id, args: { tampered: true } })
  assert.notEqual(next.id, first.id)
  const retry = await open(next)
  assert.equal(attempts[0], attempts[1])
  assert.equal(prompts, 1)
  expired = false
  assert.equal(await retry(), 'success')
  expired = true
  await assert.rejects(retry(), { code: 'HOST_DEVICE_EXPIRED' })
  assert.equal((await issue({ finishDevice: next.id })).error.code, 'HOST_DEVICE_EXPIRED')
  assert.equal(prompts, 1)
  await issue({ release: next.id })
  assert.equal(host.tasks().length, 0)
})

test('an opt-in device browser session seeds one partition, verifies through Chromium and hides the login state', async t => {
  const site = { name: 'example.com', profile: 'public', digest: 'b'.repeat(64), commands: [{ id: 'read' }],
    match: ['example.com'], auth: { login_url: 'https://example.com/login' } }
  const sets = [], fetches = [], partitions = []
  const electron = { session: { fromPartition: partition => {
    partitions.push(partition)
    return { partition, setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, on() {},
      webRequest: { onBeforeRequest() {} },
      cookies: {
        set: async cookie => { sets.push(cookie) },
        get: async () => [{ name: 'login', value: 'fixture-ticket', domain: 'example.com', path: '/' },
          { name: 'site', value: 'fixture-site', domain: 'example.com', path: '/' }],
      },
      fetch: async (url, options) => {
        fetches.push([url, options.credentials, options.headers.get('cookie')])
        return new Response('{"user":"fixture"}')
      } }
  } } }
  let subject = 'fixture', failure = '', prompts = 0
  const cookie = { url: 'https://example.com/', name: 'login', value: 'fixture-ticket', path: '/', secure: true, httpOnly: true }
  const identity = {
    status: async () => 'active', fingerprint: async () => '0123456789abcdef',
    authorize: async () => { prompts++ },
    browserSession: (_site, grant) => grant.runner === 'background' ? {
      async open() {
        return { cookies: [cookie], names: ['login'], async verify(request) {
          const response = await request('https://example.com/who', { headers: { Accept: 'application/json' } })
          if (failure) throw Object.assign(Error(), { code: failure })
          return JSON.parse(response.body).user === 'fixture' ? subject : undefined
        } }
      },
    } : undefined,
    independent: () => false,
  }
  const host = await createDesktopBrowserService({ sdk, electron, identity, mode: () => 'embedded', deviceBrowser: true,
    profile: 'public', sites: new Map([[site.name, site]]) })
  t.after(() => host.close())
  host.select('one')
  const issue = body => fetch(host.backendEnv.WEBCLI_DESKTOP_ENDPOINT, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + host.backendEnv.WEBCLI_DESKTOP_TOKEN },
    body: JSON.stringify(body),
  }).then(response => response.json())
  const grant = { ...invocation(), origins: ['https://example.com'], toolId: 'example.com.read', digest: site.digest, runner: 'background', write: false }
  const read = () => issue(grant)
  const open = async lease => {
    assert.equal(lease.deviceRead, true)
    const config = readHostConfiguration(lease.env)
    await requestHost({ ...prepare(grant), digest: site.digest, profile: 'public' }, { config })
    return requestHost({ operation: 'adapter.fetch', url: 'https://example.com/who' }, { config })
  }
  const first = await read()
  assert.deepEqual(sets, [cookie], JSON.stringify(first))
  assert.equal((await open(first)).body, '{"user":"fixture"}')
  assert.deepEqual(fetches[0], ['https://example.com/who', 'include', null])
  assert.equal(fetches.length, 2)
  // The adapter's own cookie lookup receives no cookie from a managed session.
  const config = readHostConfiguration(first.env)
  const { cookies } = await requestHost({ operation: 'adapter.helper', action: 'cookies_get', payload: { url: 'https://example.com/' } }, { config })
  assert.deepEqual(cookies, [])
  assert.equal((await issue({ login: first.id })).error.code, 'HOST_DEVICE_EXPIRED')
  await issue({ release: first.id })
  assert.equal(host.tasks().length, 0)
  // Every task issues its own login state into a partition of its own.
  const second = await read()
  assert.deepEqual(sets, [cookie, cookie])
  assert.notEqual(partitions.at(-1), partitions.at(-2))
  assert.equal(partitions.some(partition => partition.startsWith('persist:')), false)
  assert.deepEqual(await issue({ finishDevice: second.id }), { ok: true })
  await issue({ release: second.id })
  subject = undefined
  assert.equal((await read()).error.code, 'HOST_DEVICE_UNVERIFIED')
  failure = 'HOST_IDENTITY_MISMATCH'
  assert.equal((await read()).error.code, 'HOST_IDENTITY_MISMATCH')
  failure = 'HOST_DEVICE_EXPIRED'
  assert.equal((await read()).error.code, 'HOST_DEVICE_EXPIRED')
  assert.equal(prompts, 0)
  assert.equal(host.tasks().length, 0)
})

test('a scoped session restricts both fetch entry points and never falls through on denial', async () => {
  const grant = { ...invocation(), runner: 'background', write: false }
  const task = new EmbeddedTask({ grant, scope: sdk.scopedBrowserUrl })
  const signal = new AbortController().signal
  let sent = 0
  task._session = { async fetch() { sent++; return new Response('unfiltered') } }
  task.deviceSession = { async read(url, options, send) {
    if (url.pathname !== '/read') throw Object.assign(Error(), scopeDenied)
    return { body: (await send()).status }
  } }
  const run = message => task.invoke(message, grant, signal)
  for (const request of [url => ({ operation: 'adapter.fetch', url }),
    url => ({ operation: 'adapter.helper', action: 'backend_fetch', payload: { url } })]) {
    await assert.rejects(run(request('https://example.com/other')), scopeDenied)
    assert.deepEqual(await run(request('https://example.com/read')), { body: 200 })
  }
  await assert.rejects(run({ operation: 'adapter.helper', action: 'browser_fetch' }), scopeDenied)
  await assert.rejects(run({ operation: 'adapter.page' }), scopeDenied)
  assert.equal(sent, 2)
})

function sharedFixture({ origin = 'https://example.com', match = ['example.com'], strict = false } = {}) {
  const site = { name: 'example.com', profile: 'public', digest: 'b'.repeat(64), commands: [{ id: 'read' }, { id: 'write', safety: 'write' }],
    match, auth: { login_url: origin + '/login' } }
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-session-'))
  const sets = [], partitions = [], who = []
  const f = { site, origin, stateDir, sets, partitions, who, subject: 'fixture', grant: 'fixture', state: 'active', tickets: 0, consents: 0, response: 0,
    declined: false }
  const cookie = { url: origin + '/', name: 'login', value: 'fixture-ticket', path: '/', secure: true, httpOnly: true }
  // Each partition keeps the login state it was given; the site names the ticket
  // of the partition that asks.
  const jars = new Map()
  f.electron = { session: { fromPartition(partition) {
    partitions.push(partition)
    const jar = jars.get(partition) || (jars.set(partition, new Map()), jars.get(partition))
    return { partition, setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, on() {}, webRequest: { onBeforeRequest() {} },
      cookies: { set: async c => { sets.push(c); jar.set(c.name, c.value) },
        get: async () => [...jar].map(([name, value]) => ({ name, value })) },
      fetch: async url => { who.push(url); return new Response(JSON.stringify({ user: jar.get('login') || null })) } }
  } }, dialog: { showMessageBox: async () => ({ response: f.response }) } }
  f.identity = {
    status: async () => f.state, fingerprint: async () => '0123456789abcdef', independent: () => false,
    authorize: async () => { f.consents++; f.state = 'active' },
    logout: async () => { f.state = 'revoked' },
    browserSession: (_site, grant) => grant.toolId !== 'example.com.write' ? {
      async open() {
        f.tickets++
        return { cookies: [{ ...cookie, value: f.subject }], names: ['login'], share: true, async verify(request) {
          const { user } = JSON.parse((await request(origin + '/who', {})).body)
          if (f.declined || !user) return undefined
          // A strict reader, like the pinned issuer's, refuses a site that names another user.
          if (strict && user !== f.grant) throw Object.assign(Error('identity'), { code: 'HOST_IDENTITY_MISMATCH' })
          return user
        } }
      },
      // The site's own answer about the partition that asks, with no ticket.
      // A page without a login is the confirmed answer for a signed-out page.
      async probe(request) {
        const { user } = JSON.parse((await request(origin + '/who', {})).body)
        return user ? 'signed_in' : 'anonymous'
      },
    } : undefined,
  }
  return f
}
async function sharedHost(f) {
  const host = await createDesktopBrowserService({ sdk, electron: f.electron, identity: f.identity, mode: () => 'embedded',
    deviceBrowser: true, profile: 'public', sites: new Map([[f.site.name, f.site]]), stateDir: f.stateDir, userFilesDir: f.stateDir })
  host.select('one')
  const issue = body => fetch(host.backendEnv.WEBCLI_DESKTOP_ENDPOINT, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + host.backendEnv.WEBCLI_DESKTOP_TOKEN },
    body: JSON.stringify(body),
  }).then(response => response.json())
  const read = (extra = {}) => issue({ ...invocation(), origins: [f.origin], toolId: 'example.com.read',
    digest: f.site.digest, runner: 'background', write: false, ...extra })
  const profile = async () => (await host.siteAuth('status', {})).sites[0].browserProfile
  return { host, issue, read, profile }
}

test('a declined candidate is never shared; a verified device session is shared with the drawer and rechecked on every use', async t => {
  const f = sharedFixture()
  const { host, issue, read, profile } = await sharedHost(f)
  t.after(() => host.close())
  const release = lease => issue({ release: lease.id })
  const first = await read()
  assert.equal(first.deviceRead, true, JSON.stringify(first))
  await release(first)
  const bound = await profile()
  assert.ok(bound)
  assert.equal((await host.siteAuth('status', {})).sites[0].accounts.length, 1)
  // The managed partition belongs to the drawer alone. A task verifies its
  // candidate in a partition of its own and never writes there.
  const partition = managedPartition(f, bound)
  assert.equal(f.partitions.includes(partition), false)
  let retired
  const drawer = await host.bindDrawer(new URL('https://example.com/'), state => { retired = state })
  assert.equal(drawer.session.partition, partition)
  drawer.close()
  // After the drawer, the next call verifies the shared identity again with a fresh ticket.
  const before = f.tickets
  const second = await read()
  assert.equal(second.deviceRead, true, JSON.stringify(second))
  assert.ok(f.tickets > before)
  assert.notEqual(f.partitions.at(-1), partition)
  assert.equal((await issue({ login: second.id })).error.code, 'HOST_DEVICE_EXPIRED')
  await release(second)
  assert.equal(await profile(), bound)
  assert.equal(retired, undefined)
  assert.equal(f.consents, 0)
  assert.equal(host.tasks().length, 0)
})

test('a declined candidate leaves nothing to share; an anonymous page opened afterwards does not keep a later query from the device session', async t => {
  const f = sharedFixture()
  const { host, issue, read, profile } = await sharedHost(f)
  t.after(() => host.close())
  f.declined = true
  assert.equal((await read()).error.code, 'HOST_DEVICE_UNVERIFIED')
  assert.equal(f.sets.length, 1)
  assert.equal(await profile(), undefined)
  const declined = f.partitions.at(-1)
  // Opened while no valid authorization exists (S02: with one, a first open
  // proves the identity before any page), the page is an ordinary anonymous one.
  f.state = 'none'
  const own = await host.bindDrawer(new URL('https://example.com/'), () => {})
  assert.notEqual(own.session.partition, declined)
  assert.equal((await host.siteAuth('status', {})).sites[0].accounts.length, 1)
  assert.equal(await profile(), own.accountId)
  own.close()
  // The anonymous page was only a temporary browse. A verified device identity
  // takes the site over silently; the declined candidate is never reused.
  f.state = 'active'
  f.declined = false
  const later = await read()
  assert.equal(later.deviceRead, true, JSON.stringify(later))
  await issue({ release: later.id })
  assert.equal(f.sets.length, 2)
  assert.notEqual(f.partitions.at(-1), declined)
  assert.notEqual(await profile(), own.accountId)
  assert.equal((await host.siteAuth('status', {})).sites[0].accounts.length, 1)
  assert.equal(host.tasks().length, 0)
})

test('an identity conflict pauses reuse; only a confirmed logout or revocation ends the shared session', async t => {
  const f = sharedFixture()
  const { host, issue, read, profile } = await sharedHost(f)
  t.after(() => host.close())
  const release = lease => issue({ release: lease.id })
  const initial = await read()
  assert.equal(initial.deviceRead, true, JSON.stringify(initial))
  await release(initial)
  const bound = await profile()
  f.subject = 'changed'
  assert.equal((await read()).error.code, 'HOST_IDENTITY_MISMATCH')
  assert.equal((await read()).error.code, 'HOST_ACCOUNT_UNAVAILABLE')
  await assert.rejects(host.siteAuth('check', { site: f.site.name }), { code: 'HOST_IDENTITY_MISMATCH' })
  // The drawer is handed the paused account only after a fresh proof, which this ticket cannot give.
  await assert.rejects(host.bindDrawer(new URL('https://example.com/'), () => {}), { code: 'HOST_IDENTITY_MISMATCH' })
  assert.equal(await profile(), bound)
  // The device names the bound user again: the account resumes without a prompt.
  f.subject = 'fixture'
  // A cancelled logout keeps the session; a confirmed one retires the drawer and forgets it.
  let retired
  const drawer = await host.bindDrawer(new URL('https://example.com/'), state => { retired = state })
  assert.equal(drawer.accountId, bound)
  assert.equal(drawer.session.partition, managedPartition(f, bound))
  f.response = 0
  assert.deepEqual(await host.siteAuth('logout_device', {}), { ok: true, cancelled: true })
  assert.equal(retired, undefined)
  assert.equal(await profile(), bound)
  f.response = 1
  assert.deepEqual(await host.siteAuth('logout_device', {}), { ok: true })
  assert.equal(retired, 'retired')
  assert.equal(await profile(), undefined)
  const reauthorized = await read()
  assert.equal(reauthorized.deviceRead, true, JSON.stringify(reauthorized))
  await release(reauthorized)
  // The device binding having ended, a fresh session verifies again: another account, in a partition of its own.
  const next = await profile()
  assert.ok(next)
  assert.notEqual(next, bound)
  assert.notEqual(f.partitions.at(-1), f.partitions[0])
  assert.equal(f.consents, 1)
  assert.notEqual(f.partitions.at(-1), drawer.session.partition, JSON.stringify(f.partitions))
  // A revocation seen by the passive status ends the shared session as well.
  const last = await profile()
  assert.ok(last)
  f.state = 'revoked'
  await host.siteAuth('status', {})
  assert.equal(await profile(), undefined)
  const anonymous = await host.bindDrawer(new URL('https://example.com/'), () => {})
  assert.notEqual(anonymous.session.partition, managedPartition(f, last))
  anonymous.close()
  assert.equal(host.tasks().length, 0)
  // The user disconnects the account while it is paused. Nothing connects the
  // site again afterwards, neither a query nor the drawer, and the device
  // authorization stays as it was.
  f.state = 'active'
  f.subject = 'fixture'
  const later = await read()
  assert.equal(later.deviceRead, true, JSON.stringify(later))
  await release(later)
  const paused = await profile()
  assert.ok(paused)
  f.subject = 'changed'
  assert.equal((await read()).error.code, 'HOST_IDENTITY_MISMATCH')
  f.subject = 'fixture'
  assert.equal((await host.siteAuth('disconnect', { site: f.site.name, browserProfile: paused })).status, 'disconnected')
  const tickets = f.tickets
  assert.equal(await profile(), undefined)
  assert.equal((await read()).error.code, 'HOST_ACCOUNT_UNAVAILABLE')
  assert.throws(() => host.bindDrawer(new URL('https://example.com/'), () => {}), { code: 'HOST_ACCOUNT_UNAVAILABLE' })
  assert.deepEqual([f.tickets, f.state, host.tasks().length], [tickets, 'active', 0])
})

test('a shared session survives restart and is handed to the drawer only after a fresh proof; it never serves writes or temporary pages', async t => {
  const f = sharedFixture()
  const first = await sharedHost(f)
  t.after(() => first.host.close())
  const initial = await first.read()
  assert.equal(initial.deviceRead, true, JSON.stringify(initial))
  await first.issue({ release: initial.id })
  const bound = await first.profile()
  assert.equal((await first.read({ tool: 'example.com.write', toolId: 'example.com.write', write: true, writeAuthorized: true })).error.code, 'HOST_LOGIN_UNAVAILABLE')
  const shot = await first.issue({ sessionId: 'one', taskId: randomUUID(), tool: 'screenshot', args: { url: 'https://example.com/' }, origins: ['https://example.com'], write: false })
  assert.ok(shot.id, JSON.stringify(shot))
  assert.equal(first.host.tasks()[0].accountLabel, undefined)
  await first.issue({ release: shot.id })
  assert.equal(f.sets.length, 1)
  first.host.close()
  const again = await sharedHost(f)
  t.after(() => again.host.close())
  assert.equal(await again.profile(), bound)
  const next = await again.read()
  assert.equal(next.deviceRead, true, JSON.stringify(next))
  await again.issue({ release: next.id })
  assert.equal(f.sets.length, 2)
  // The kept account is bound again only after this process proved it: one
  // candidate ticket, then the one published to the managed partition.
  const drawer = await again.host.bindDrawer(new URL('https://example.com/'), () => {})
  assert.equal(drawer.accountId, bound)
  assert.equal(f.sets.length, 4)
  assert.equal(drawer.session.partition, managedPartition(f, bound))
  drawer.close()
  assert.equal(again.host.tasks().length, 0)
})

test('concurrent tasks on one shared session each verify a candidate of their own and cannot replace the bound identity', async t => {
  const f = sharedFixture()
  const { host, issue, read, profile } = await sharedHost(f)
  t.after(() => host.close())
  const initial = await Promise.all([read(), read()])
  assert.deepEqual(initial.map(lease => lease.deviceRead), [true, true], JSON.stringify(initial))
  assert.equal((await host.siteAuth('status', {})).sites[0].accounts.length, 1)
  // No task writes a partition another one still uses.
  assert.equal(new Set(f.partitions).size, 2)
  for (const lease of initial) await issue({ release: lease.id })
  f.subject = 'changed'
  const conflicted = await Promise.all([read(), read()])
  const codes = conflicted.map(lease => lease.error?.code).sort()
  assert.deepEqual(codes, ['HOST_ACCOUNT_UNAVAILABLE', 'HOST_IDENTITY_MISMATCH'], JSON.stringify(conflicted))
  assert.equal(await profile(), (await profile()))
  assert.equal((await read()).error.code, 'HOST_ACCOUNT_UNAVAILABLE')
  assert.equal(host.tasks().length, 0)
})

test('the proof for a managed partition reaches a plain HTTP site through its login hosts', async t => {
  // Loopback pages have no host pattern: only their exact origin is in the login scope.
  const f = sharedFixture({ origin: 'http://127.0.0.1:8080', match: ['127.0.0.1'] })
  const { host, issue, read, profile } = await sharedHost(f)
  t.after(() => host.close())
  const first = await read()
  assert.equal(first.deviceRead, true, JSON.stringify(first))
  await issue({ release: first.id })
  const bound = await profile()
  assert.ok(bound)
  const drawer = await host.bindDrawer(new URL(f.origin + '/'), () => {})
  drawer.close()
  const second = await read()
  assert.equal(second.deviceRead, true, JSON.stringify(second))
  assert.equal(f.tickets, 3)
  assert.equal(await profile(), bound)
  await issue({ release: second.id })
  assert.equal(host.tasks().length, 0)
})

test('an identity the deployment refuses pauses the shared session until an explicit check passes', async t => {
  const f = sharedFixture({ strict: true })
  const { host, issue, read, profile } = await sharedHost(f)
  t.after(() => host.close())
  const initial = await read()
  assert.equal(initial.deviceRead, true, JSON.stringify(initial))
  await issue({ release: initial.id })
  const bound = await profile()
  f.subject = 'changed'
  assert.equal((await read()).error.code, 'HOST_IDENTITY_MISMATCH')
  assert.equal((await read()).error.code, 'HOST_ACCOUNT_UNAVAILABLE')
  await assert.rejects(host.siteAuth('check', { site: f.site.name }), { code: 'HOST_IDENTITY_MISMATCH' })
  await assert.rejects(host.bindDrawer(new URL(f.origin + '/'), () => {}), { code: 'HOST_IDENTITY_MISMATCH' })
  assert.equal(await profile(), bound)
  // The account resumes once the site names the bound user again, without any prompt.
  f.subject = 'fixture'
  assert.deepEqual(await host.siteAuth('check', { site: f.site.name }), { logged_in: true })
  const resumed = await read()
  assert.equal(resumed.deviceRead, true, JSON.stringify(resumed))
  await issue({ release: resumed.id })
  assert.equal(await profile(), bound)
  assert.equal(host.tasks().length, 0)
})
