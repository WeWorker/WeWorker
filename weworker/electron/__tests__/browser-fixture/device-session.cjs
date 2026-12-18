// Launch with Electron. The host installs a device login state into one task
// partition; Chromium carries it through the site's own exchange. All HTTP,
// Adapter and Chromium state is local to this fixture.
const electron = require('electron')
const { app, webContents } = electron
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { createServer } = require('node:http')
const run = require('node:util').promisify(require('node:child_process').execFile)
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
const counts = { who: 0, api: 0, exchange: 0, bridge: 0, login: 0, page: 0 }
const server = createServer((req, res) => {
  const cookie = req.headers.cookie || ''
  if (req.url === '/exchange') {
    counts.exchange++
    // The site's own session exchange: only its login state enters, never a redirect target.
    if (!cookie.includes('login=device')) return res.writeHead(302, { Location: '/login' }).end()
    res.writeHead(302, { Location: '/', 'Set-Cookie': 'site=session; Path=/; HttpOnly' }).end()
  } else if (req.url === '/bridge') {
    counts.bridge++
    // A bridge whose redirect target would leave the granted scope.
    res.writeHead(302, { Location: 'http://example.invalid/', 'Set-Cookie': 'site=bridge; Path=/; HttpOnly' }).end()
  } else if (req.url === '/who') {
    counts.who++
    res.setHeader('Content-Type', 'application/json')
    const site = cookie.match(/(?:^|;\s*)site=([^;]*)/)?.[1]
    res.end(JSON.stringify({ user: site ? 'device-user' : null, via: site }))
  } else if (req.url === '/api') {
    counts.api++
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ logged_in: cookie.includes('site=session'), value: '0042' }))
  } else if (req.url === '/login') {
    counts.login++
    res.setHeader('Content-Type', 'text/html')
    res.end('<h1>Sign in</h1>')
  } else {
    counts.page++
    res.setHeader('Content-Type', 'text/html')
    res.end('<title>Fixture</title><h1>Ready</h1>')
  }
})

async function main() {
  await app.whenReady()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  const sdk = await load('webcli/browser-host.js')
  const { installAdapter } = await load('webcli/adapter-install-store.js')
  const { createDesktopBrowserService } = await load('weworker/electron/browser-service.js')
  const commands = {
    read: 'async()=>window.__webmcpWecliRuntime.fetchJson(' + JSON.stringify(origin + '/api') + ')',
    lookup: 'async()=>{const r=await window.__webmcpWecliRuntime.requestPrivileged("cookies_get",{url:' + JSON.stringify(origin + '/') + ',names:["login"]});return {hidden:r.cookies.length===0}}',
  }
  const site = { schema_version: 2, name: 'example.com', version: '1.0.0', description: 'Local fixture', match: ['127.0.0.1'],
    homepage_url: origin + '/', auth: { login_url: origin + '/login' },
    commands: Object.keys(commands).map(id => ({
      id, description: id, runtime: 'extension', safety: 'read', module: 'extension/commands/' + id + '.js',
      schema: { type: 'object', properties: {} }, execution: { type: 'api', runtime: 'background' },
    })) }
  installAdapter({ files: new Map([['manifest.json', JSON.stringify(site)], ...site.commands.map(command => [
    command.module, '__webcliRegisterCommand(' + JSON.stringify(command.id) + ',' + commands[command.id] + ')',
  ])]), origin: { kind: 'local' } })
  let reject = false, bridge = false
  const service = await createDesktopBrowserService({ electron, sdk, userFilesDir: user, mode: () => 'embedded',
    stateDir: path.join(app.getPath('userData'), 'website-host'), sites: new Map([[site.name, site]]), deviceBrowser: true,
    identity: {
      status: async () => 'active', fingerprint: async () => '0123456789abcdef', independent: () => false,
      browserSession: (_site, grant) => grant.runner === 'background' ? {
        async open() {
          return { cookies: [{ url: origin + '/', name: 'login', value: 'device', path: '/' }], names: ['login'],
            async establish({ navigate, request }) {
              if (!bridge) return navigate(origin + '/exchange')
              // Neither a session request nor a declined navigation keeps the cookie this bridge sets.
              await request(origin + '/bridge', { headers: { Accept: 'text/html' } }).catch(error => {
                if (error?.code !== 'HOST_REDIRECT_DENIED') throw error
              })
              return navigate(origin + '/bridge')
            },
            async verify(request) {
              const response = await request(origin + '/who', {})
              const { user, via } = JSON.parse(response.body)
              return reject || via !== (bridge ? 'bridge' : 'session') ? undefined : user
            } }
        },
      } : undefined,
    } })
  const post = async payload => {
    const response = await fetch(service.backendEnv.WEBCLI_DESKTOP_ENDPOINT, {
      method: 'POST', body: JSON.stringify(payload),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + service.backendEnv.WEBCLI_DESKTOP_TOKEN },
    })
    return response.json()
  }
  const acquire = tool => post({ sessionId: 'first', taskId: randomUUID(), tool, toolId: tool, args: {}, origins: [origin],
    runner: 'background', write: false })
  const cliCall = async (lease, tool) => {
    const result = await run(process.execPath, [path.join(cli, 'index.js'), 'call', tool, '--args', '{}'], {
      timeout: 26000, windowsHide: true, env: { ...process.env, ...lease.env, ELECTRON_RUN_AS_NODE: '1' },
    }).catch(error => error)
    if (!result.stdout) throw Error(String(result.stderr || result.message).slice(0, 220))
    return JSON.parse(result.stdout)
  }
  const count = () => webContents.getAllWebContents().length
  try {
    service.select('first')
    assert.equal(count(), 0)
    const first = await acquire('example.com.read')
    assert.equal(first.deviceRead, true, JSON.stringify(first))
    // The exchange page opened by the host is closed before the Adapter runs.
    assert.equal(count(), 0)
    assert.equal(service.tasks().length, 1)
    assert.equal(service.tasks()[0].redirects, 1)
    const read = await cliCall(first, 'example.com.read')
    assert.deepEqual(read.result, { logged_in: true, value: '0042' }, JSON.stringify(read))
    assert.deepEqual({ ...counts }, { who: 1, api: 1, exchange: 1, bridge: 0, login: 0, page: 1 })
    assert.equal((await post({ login: first.id })).error?.code, 'HOST_DEVICE_EXPIRED')
    await post({ release: first.id })
    assert.equal(service.tasks().length, 0)
    // A later task in the same partition issues its own state and never
    // exposes the login cookie to the Adapter's own cookie lookup.
    const second = await acquire('example.com.lookup')
    assert.equal(second.deviceRead, true)
    assert.deepEqual((await cliCall(second, 'example.com.lookup')).result, { hidden: true })
    assert.deepEqual({ ...counts }, { who: 2, api: 1, exchange: 2, bridge: 0, login: 0, page: 2 })
    await post({ release: second.id })
    assert.equal(service.tasks().length, 0)
    assert.equal(count(), 0)
    reject = true
    const denied = await acquire('example.com.read')
    assert.equal(denied.error?.code, 'HOST_DEVICE_UNVERIFIED', JSON.stringify(denied))
    assert.equal(service.tasks().length, 0)
    assert.equal(count(), 0)
    // A bridge whose redirect leaves the granted scope: nothing reaches the
    // target, no session is kept, and the identity check declines the task.
    bridge = true
    const third = await acquire('example.com.read')
    assert.equal(counts.bridge, 2)
    assert.equal(third.error?.code, 'HOST_DEVICE_UNVERIFIED', JSON.stringify(third))
    assert.equal(service.tasks().length, 0)
    assert.equal(count(), 0)
    console.log(JSON.stringify({ success: true, electron: process.versions.electron, ...counts, exchanges: counts.exchange }))
  } finally {
    service.close()
    server.closeAllConnections()
    server.close()
  }
}

main().then(() => app.exit(0), error => { console.error(error.stack); app.exit(1) })
