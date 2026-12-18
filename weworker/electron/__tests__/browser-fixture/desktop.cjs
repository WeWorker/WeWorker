// Run with Node after building WebCLI. No real website, native dialog, or user profile.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFile, fork } = require('node:child_process')
const { promisify } = require('node:util')
const { once } = require('node:events')
const { setTimeout: sleep } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')
const root = path.resolve(__dirname, '../../../..')
const load = name => import(pathToFileURL(path.join(root, name)).href)

async function launch() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-fixture-')))
  const user = path.join(home, 'user')
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^(?:WEBCLI_|WEWORKER_|ELECTRON_|NODE_OPTIONS|NODE_PATH)/i.test(key)) delete env[key]
  }
  Object.assign(env, {
    HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(home, 'local'), APPDATA: path.join(home, 'roaming'),
    WEWORKER_METRICS_TEST_BUILD: '1', WEBCLI_METRICS_UPLOAD: 'off', WEWORKER_DISABLE_LOGIN_ITEM: '1',
    WEWORKER_BUILD_PROFILE: 'public', WEWORKER_BUILTIN_ADAPTERS_DIR: path.join(home, 'builtin'),
    WEWORKER_USER_ADAPTERS_DIR: user, WEBCLI_ADAPTERS_DIR: user, WEWORKER_ADAPTER_DATA_DIR: path.join(home, 'data'),
    WEBCLI_HOST_STATE_DIR: path.join(home, 'state'), DESKTOP_FIXTURE: home, DESKTOP_FIXTURE_NODE: process.execPath,
  })
  for (const folder of [env.LOCALAPPDATA, env.APPDATA, env.WEWORKER_BUILTIN_ADAPTERS_DIR]) fs.mkdirSync(folder)
  const { stdout } = await promisify(execFile)(require('electron'), [__filename], { env, timeout: 180000, windowsHide: true })
  const result = JSON.parse(stdout.trim())
  assert.equal(result.success, true)
  console.log(JSON.stringify(result))
}

// Run in a separate Node process, as in the app. Only the Backend can issue grants.
async function backend() {
  const { runWebcliCallEx } = await load('weworker/backend-ts/src/webcli-runner.ts')
  const { resolveWebcliEntry } = await load('weworker/backend-ts/src/webcli-path.ts')
  process.on('message', async ({ name, args, options, workId }) => {
    try {
      const raw = await runWebcliCallEx('example.com.' + name, JSON.stringify(args), workId,
        { timeoutMs: 20000, requireEmbedded: true, writeAuthorized: true, ...options })
      process.send(JSON.parse(raw))
    } catch (error) {
      process.send({ failure: error.code || error.name })
    }
  })
  process.send({ entry: path.basename(resolveWebcliEntry()) })
}

function fixtureAdapter() {
  const commands = {
    hold: 'async () => window.__webmcpWecliRuntime.fetchJson("https://example.com/hold")',
    read: 'async () => { const h = window.__webmcpWecliRuntime; const r = await h.fetchJson("https://example.com/read"); if (!r.ok) h.authRequired(); return {value:r.value} }',
    identity: 'async () => { const r = await window.__webmcpWecliRuntime.requestPrivileged("cookies_get",{url:"https://example.com/",names:["fixture"]}); const id = r.cookies[0]?.value; return {logged_in:!!id && id!=="expired",identity:id} }',
    write: 'async () => { const h = window.__webmcpWecliRuntime; await h.fetchJson("https://example.com/write"); h.authRequired() }',
    upload: 'async args => { const r = await window.__webmcpWecliRuntime.requestPrivileged("set_file_input",{selector:"input", files:[args.file]}); const input = document.querySelector("input"); return {count:r.count, text:await input.files[0].text()} }',
    inspect: 'async args => { const r = await window.__webmcpWecliRuntime.requestPrivileged("backend_file_read",{path:args.file}); return {text:r.content} }',
    save: 'async args => { const r = await window.__webmcpWecliRuntime.requestPrivileged("download",{filename:"result.txt",url:args.url}); return {size:r.size} }',
  }
  const site = {
    schema_version: 2, name: 'example.com', version: '1.0.0', description: 'Local test',
    match: ['example.com'], homepage_url: 'https://example.com/',
    auth: { login_url: 'https://example.com/login', check: {
      cookies: { url: 'https://example.com/', all: ['fixture'] }, command: 'identity',
    } },
    commands: Object.keys(commands).map(id => ({
      id, description: id, runtime: 'extension', safety: ['read', 'identity', 'hold'].includes(id) ? 'read' : 'write',
      module: 'extension/commands/' + id + '.js',
      schema: { type: 'object', properties: { file: { type: 'string' }, url: { type: 'string' } } },
      ...(['upload', 'hold'].includes(id) ? {} : { execution: { type: 'api', runtime: 'background' } }),
    })),
  }
  return new Map([['manifest.json', JSON.stringify(site)], ...site.commands.map(command => [
    command.module, '__webcliRegisterCommand(' + JSON.stringify(command.id) + ',' + commands[command.id] + ')',
  ])])
}

async function desktop(electron) {
  const { app, webContents } = electron
  const home = process.env.DESKTOP_FIXTURE
  assert.ok(home && home === process.env.USERPROFILE && home === process.env.HOME)
  app.setPath('userData', home)
  app.setPath('sessionData', home)
  app.on('window-all-closed', () => {})
  app.disableHardwareAcceleration()
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1')
  await app.whenReady()
  const sdk = await load('webcli/browser-host.js')
  const { readPackageDirectory } = await load('webcli/adapter-package-files.js')
  const { createDesktopBrowserService } = await load('weworker/electron/browser-service.js')
  const builtin = process.env.WEWORKER_BUILTIN_ADAPTERS_DIR
  const fixture = path.join(builtin, 'example.com')
  fs.mkdirSync(path.join(fixture, 'extension', 'commands'), { recursive: true })
  for (const [key, value] of fixtureAdapter()) fs.writeFileSync(path.join(fixture, key), value, { flag: 'wx' })
  const { manifest: { name, version }, digest } = readPackageDirectory(fixture)
  fs.writeFileSync(path.join(builtin, '.profile.json'),
    JSON.stringify({ schema_version: 1, profile: 'public', adapters: [{ name, version, digest }] }), { flag: 'wx' })
  const file = path.join(home, 'input.txt')
  const other = path.join(home, 'another.txt')
  const dest = path.join(home, 'result.txt')
  fs.writeFileSync(file, 'fixture', { flag: 'wx' })
  fs.writeFileSync(other, 'different', { flag: 'wx' })
  let selection, opens = 0, saves = 0, downloads = 0, pages = 0
  let reads = 0, writes = 0, logins = 0, switchOnLogin = false
  let privatePage = false, rejectLogin = false
  let takeover
  const events = []
  const dialog = {
    async showOpenDialog(options) {
      opens++
      assert.deepEqual(options.properties, ['openFile'])
      assert.equal(options.defaultPath, undefined)
      if (selection === 'switch') { service.select('other'); service.select('chat') }
      return { canceled: selection === 'cancel', filePaths: [selection === 'wrong' ? other : file] }
    },
    async showSaveDialog(options) {
      saves++
      assert.equal(options.defaultPath, 'result.txt')
      return { canceled: selection === 'cancel', filePath: selection === 'wrong' ? other : dest }
    },
  }
  const prepared = new WeakSet()
  const session = {
    fromPartition(partition) {
      const s = electron.session.fromPartition(partition)
      if (!prepared.has(s)) {
        prepared.add(s)
        s.protocol.handle('https', async request => {
          const url = new URL(request.url)
          if (url.origin !== 'https://example.com' || request.method !== 'GET') return Response.error()
          if (url.pathname === '/login') {
            logins++
            if (rejectLogin) return Response.error()
            return new Response('<input type="password" value="private-fixture">', { headers: { 'content-type': 'text/html' } })
          }
          if (url.pathname === '/write') { writes++; return Response.json({}) }
          if (url.pathname === '/hold') {
            const task = service.tasks().find(row => row.hasPage)
            takeover = service.action(task.id, 'takeover').then(() => task.id)
            return Response.json({ value: 'hold' })
          }
          if (url.pathname === '/read') {
            reads++
            const [cookie] = await s.cookies.get({ url: url.href, name: 'fixture' })
            return Response.json({ ok: !!cookie && cookie.value !== 'expired', value: '0042' })
          }
          if (url.pathname === '/file') {
            downloads++
            return new Response(downloads === 1 ? 'downloaded' : 'changed', { headers: { 'content-type': 'text/plain' } })
          }
          if (url.pathname === '/') {
            pages++
            if (privatePage) return new Response('<input type="file"><input type="password" value="private-fixture">', { headers: { 'content-type': 'text/html' } })
            return new Response('<input type="file">', { headers: { 'content-type': 'text/html' } })
          }
          return new Response(null, { status: 404 })
        })
      }
      return s
    },
  }
  function HiddenWindow(options) {
    const window = new electron.BaseWindow(options)
    window.show = () => {}
    return window
  }
  const service = await createDesktopBrowserService({
    electron: { BaseWindow: HiddenWindow, WebContentsView: electron.WebContentsView, session, dialog },
    sdk, sites: sdk.builtinBrowserSites(process.env), mode: () => 'embedded', stateDir: process.env.WEBCLI_HOST_STATE_DIR,
    userFilesDir: process.env.WEWORKER_USER_ADAPTERS_DIR,
    async checkCommand(tool, channel, signal) {
      const { stdout } = await promisify(execFile)(process.env.DESKTOP_FIXTURE_NODE, [
        path.join(root, 'webcli/index.js'), 'call', tool, '--args', '{}',
      ], { env: { ...process.env, ...channel, WEBCLI_EMBEDDED: '1' }, signal, timeout: 15000, windowsHide: true })
      return JSON.parse(stdout).result
    },
    notify(event) {
      events.push(event)
      if (switchOnLogin && event.status === 'logged_in') service.select('other')
    },
  })
  const env = { ...process.env, ...service.backendEnv }
  if (env.DESKTOP_FIXTURE_RESOURCES) Object.assign(env, {
    WEWORKER_RESOURCES_PATH: env.DESKTOP_FIXTURE_RESOURCES, WEWORKER_PACKAGED: '1', WEWORKER_EXEC_PATH: process.execPath,
  })
  const child = fork(__filename, ['backend'], {
    cwd: path.join(root, 'weworker/backend-ts'), execPath: env.DESKTOP_FIXTURE_NODE, execArgv: ['--import', 'tsx'],
    env, silent: true, windowsHide: true,
  })
  const response = () => new Promise((resolve, reject) => {
    const exited = () => reject(Error('Backend exited unexpectedly'))
    child.once('exit', exited)
    child.once('message', body => { child.off('exit', exited); resolve(body) })
  })
  const call = (name, args = {}, choice = 'allow', options = {}, workId = 'chat') => {
    selection = choice
    const result = response()
    child.send({ name, args, options, workId })
    return result
  }
  const denied = (body, code = 'HOST_FILE_DENIED') => assert.equal(body.error?.code || body.failure, code)
  const duplicate = async login => {
    const response = await fetch(service.backendEnv.WEBCLI_DESKTOP_ENDPOINT, {
      method: 'POST', body: JSON.stringify({ login, resumeRead: true }),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + service.backendEnv.WEBCLI_DESKTOP_TOKEN },
    })
    return response.json()
  }
  try {
    service.select('chat')
    const { entry } = await response()
    assert.ok(['webcli.cjs', 'index.js'].includes(entry))
    for (const name of ['inspect', 'upload']) {
      denied(await call(name, { file, __confirmed: true }, 'allow', { writeAuthorized: false }), 'WRITE_NOT_AUTHORIZED')
      const previous = opens
      denied(await call(name, { file }, 'allow', { requireEmbedded: false }))
      denied(await call(name, { file }, 'allow', {}, 'another-chat'))
      assert.equal(opens, previous)
      for (const choice of ['cancel', 'wrong', 'switch']) denied(await call(name, { file }, choice))
      const result = await call(name, { file })
      assert.equal(result.result?.text, 'fixture', result.error?.code)
      if (name === 'upload') assert.equal(result.result.count, 1)
      assert.equal(opens, previous + 4)
      if (name === 'inspect') assert.equal(pages, 0)
    }
    const request = { file: dest, url: 'https://example.com/file' }
    denied(await call('save', { ...request, url: 'https://example.org/file' }), 'HOST_SCOPE_DENIED')
    assert.equal(saves, 0)
    for (const choice of ['cancel', 'wrong']) denied(await call('save', request, choice))
    assert.equal(fs.existsSync(dest), false)
    assert.equal(downloads, 0)
    assert.equal((await call('save', request)).result?.size, 10)
    assert.equal(fs.readFileSync(dest, 'utf8'), 'downloaded')
    denied(await call('save', request))
    assert.equal(fs.readFileSync(dest, 'utf8'), 'downloaded')
    assert.equal(fs.readFileSync(other, 'utf8'), 'different')
    await sleep(80)
    assert.equal(service.busy(), false)
    assert.equal(webContents.getAllWebContents().length, 0)
    privatePage = true
    denied(await call('upload', { file }), 'AUTH_REQUIRED')
    privatePage = false
    assert.equal(opens, 8)
    const setIdentity = (profile, value) => profile.cookies.set({ url: 'https://example.com/', name: 'fixture', value })
    const start = async () => {
      const pending = call('read')
      for (let n = 0; n < 250; n++) {
        const login = service.tasks().find(task => task.phase === 'login')
        const page = webContents.getAllWebContents().find(c => c.getURL() === 'https://example.com/login' && !c.isLoadingMainFrame())
        if (login && page) return { pending, login, profile: page.session }
        await sleep(40)
      }
      const outcome = await Promise.race([pending, sleep(100)])
      throw Error('Expected a login page, got ' + (outcome?.error?.code || outcome?.failure || 'no page'))
    }
    const run = await start()
    denied(await duplicate(run.login.id), 'HOST_LOGIN_UNAVAILABLE')
    assert.equal(await service.action(run.login.id, 'verify'), false)
    await setIdentity(run.profile, 'one')
    assert.equal(await service.action(run.login.id, 'verify'), true)
    const first = await run.pending
    denied(await duplicate(run.login.id), 'HOST_TASK_EXPIRED')
    assert.deepEqual(first.result, { value: '0042' }, first.error?.code || first.failure)
    assert.equal(reads, 2)
    assert.equal(logins, 1)
    assert.equal(webContents.getAllWebContents().length, 0)
    await setIdentity(run.profile, 'expired')
    denied(await call('write'), 'AUTH_REQUIRED')
    assert.equal(logins, 1)
    assert.equal(writes, 1)
    const expired = await start()
    assert.equal(await service.action(expired.login.id, 'verify'), false)
    await setIdentity(expired.profile, 'one')
    assert.equal(await service.action(expired.login.id, 'verify'), true)
    assert.deepEqual((await expired.pending).result, { value: '0042' })
    assert.equal(reads, 4)
    assert.equal(logins, 2)
    await setIdentity(run.profile, 'expired')
    const switched = await start()
    await setIdentity(switched.profile, 'one')
    switchOnLogin = true
    assert.equal(await service.action(switched.login.id, 'verify'), true)
    denied(await switched.pending, 'HOST_BINDING_CHANGED')
    assert.equal(reads, 5)
    switchOnLogin = false
    service.select('chat')
    await setIdentity(run.profile, 'expired')
    const mismatch = await start()
    await setIdentity(mismatch.profile, 'other')
    assert.equal(await service.action(mismatch.login.id, 'verify'), false)
    await service.action(mismatch.login.id, 'stop')
    denied(await mismatch.pending, 'AUTH_REQUIRED')
    assert.equal(reads, 6)
    assert.equal(logins, 4)
    denied(await call('read'), 'HOST_ACCOUNT_UNAVAILABLE')
    assert.equal(reads, 6)
    await setIdentity(run.profile, 'one')
    assert.deepEqual(await service.siteAuth('check', { site: 'example.com' }), { logged_in: true })
    assert.deepEqual((await call('read')).result, { value: '0042' })
    assert.equal(reads, 7)
    assert.equal(logins, 4)
    for (const changed of [false, true]) {
      takeover = undefined
      const pending = call('hold')
      for (let n = 0; n < 250 && !takeover; n++) await sleep(40)
      const id = await takeover
      assert.ok(id)
      if (changed) await setIdentity(run.profile, 'other')
      assert.equal(await service.action(id, 'resume'), !changed)
      if (changed) {
        await service.action(id, 'stop')
        assert.equal((await pending).result?.value, undefined)
        denied(await call('read'), 'HOST_ACCOUNT_UNAVAILABLE')
        assert.equal(reads, 7)
        await setIdentity(run.profile, 'one')
        assert.deepEqual(await service.siteAuth('check', { site: 'example.com' }), { logged_in: true })
      } else assert.deepEqual((await pending).result, { value: 'hold' })
    }
    await setIdentity(run.profile, 'expired')
    rejectLogin = true
    denied(await call('read'), 'AUTH_REQUIRED')
    assert.equal(reads, 8)
    assert.equal(logins, 5)
    assert.equal(events.at(-1).status, 'failed')
    assert.match(events.at(-1).message, /设置.*浏览器/)
    assert.equal(JSON.stringify(events).includes('private-fixture'), false)
    assert.equal(service.busy(), false)
    assert.equal(webContents.getAllWebContents().length, 0)

    // The host installs a device login state into a fresh site partition.
    // Chromium carries it, no page or login opens, and the adapter's own
    // cookie lookup never receives it.
    let deviceReject = false
    const deviceService = await createDesktopBrowserService({
      electron: { BaseWindow: HiddenWindow, WebContentsView: electron.WebContentsView, session, dialog },
      sdk, sites: sdk.builtinBrowserSites(process.env), mode: () => 'embedded', stateDir: path.join(home, 'device-state'),
      userFilesDir: process.env.WEWORKER_USER_ADAPTERS_DIR, deviceBrowser: true,
      identity: {
        status: async () => 'active', fingerprint: async () => '0123456789abcdef', independent: () => false,
        browserSession: (_site, grant) => grant.runner === 'background' ? {
          async open() {
            return { cookies: [{ url: 'https://example.com/', name: 'fixture', value: 'device', path: '/', secure: true, httpOnly: true }],
              names: ['fixture'],
              async verify(request) {
                const response = await request('https://example.com/read', { headers: { Accept: 'application/json' } })
                return !deviceReject && JSON.parse(response.body).ok ? 'device-user' : undefined
              } }
          },
        } : undefined,
      },
    })
    const deviceChild = fork(__filename, ['backend'], {
      cwd: path.join(root, 'weworker/backend-ts'), execPath: env.DESKTOP_FIXTURE_NODE, execArgv: ['--import', 'tsx'],
      env: { ...process.env, ...deviceService.backendEnv }, silent: true, windowsHide: true,
    })
    const deviceCall = (name, args = {}) => {
      selection = 'allow'
      const result = new Promise((resolve, reject) => {
        const exited = () => reject(Error('Backend exited unexpectedly'))
        deviceChild.once('exit', exited)
        deviceChild.once('message', body => { deviceChild.off('exit', exited); resolve(body) })
      })
      deviceChild.send({ name, args, options: {}, workId: 'chat' })
      return result
    }
    try {
      deviceService.select('chat')
      await new Promise(resolve => deviceChild.once('message', resolve))
      const deviceBefore = [reads, logins, webContents.getAllWebContents().length]
      assert.deepEqual((await deviceCall('read')).result, { value: '0042' })
      assert.deepEqual([reads, logins, webContents.getAllWebContents().length], [deviceBefore[0] + 2, deviceBefore[1], deviceBefore[2]])
      assert.deepEqual((await deviceCall('identity')).result, { logged_in: false })
      assert.equal(reads, deviceBefore[0] + 3)
      deviceReject = true
      denied(await deviceCall('read'), 'HOST_DEVICE_UNVERIFIED')
      assert.equal(logins, deviceBefore[1])
      assert.equal(deviceService.tasks().length, 0)
      console.log(JSON.stringify({ success: true, electron: process.versions.electron, entry, opens, saves, downloads, pages, reads, writes, logins,
        deviceSessionReads: reads - deviceBefore[0] - 1 }))
    } finally {
      deviceService.close()
      if (deviceChild.connected) { deviceChild.disconnect(); await once(deviceChild, 'exit') }
    }
  } finally {
    service.close()
    if (child.connected) { child.disconnect(); await once(child, 'exit') }
  }
}

if (process.versions.electron) {
  const electron = require('electron')
  desktop(electron).then(() => electron.app.exit(0), error => { console.error(error.stack); electron.app.exit(1) })
} else {
  const run = process.argv[2] === 'backend' ? backend : launch
  run().catch(error => { console.error(error.stderr || error.stack); process.exitCode = 1 })
}
