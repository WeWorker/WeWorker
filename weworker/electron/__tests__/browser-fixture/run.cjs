// Launch with Electron. All HTTP, Adapter and Chromium state is local to this fixture.
const electron = require('electron')
const { app, webContents } = electron
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { createServer } = require('node:http')
const run = require('node:util').promisify(require('node:child_process').execFile)
const { setTimeout: sleep } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'website-fixture-'))
const profileId = process.env.WEBSITE_FIXTURE_PROFILE
const restarting = process.env.WEBSITE_FIXTURE_STAGE === 'restart'
if (profileId) {
  assert.match(profileId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  const profile = path.join(os.tmpdir(), 'website-electron-' + profileId)
  if (!restarting) fs.mkdirSync(profile, { mode: 0o700 })
  assert.equal(fs.lstatSync(profile).isDirectory(), true)
  app.setPath('userData', profile)
} else app.setPath('userData', data)
app.on('window-all-closed', () => {})
app.disableHardwareAcceleration()
const root = path.resolve(__dirname, '../../../..')
const cli = path.join(root, 'webcli')
const load = relative => import(pathToFileURL(path.join(root, relative)).href)
const user = path.join(data, 'user')
const isolated = {
  HOME: data, USERPROFILE: data, WEWORKER_BUILD_PROFILE: 'public', WEWORKER_BUILTIN_ADAPTERS_DIR: path.join(data, 'builtin'),
  WEWORKER_USER_ADAPTERS_DIR: user, WEBCLI_ADAPTERS_DIR: user, WEWORKER_ADAPTER_DATA_DIR: path.join(data, 'data'),
}
Object.assign(process.env, isolated)
let pageRequests = 0
let apiRequests = 0
const server = createServer((req, res) => {
  if (req.url === '/login') {
    res.setHeader('Content-Type', 'text/html')
    res.end('<button id="ok" onclick="document.cookie=\'example=fixture; Path=/; SameSite=Lax; Max-Age=600\'">Sign in</button>')
  } else if (req.url === '/api') {
    apiRequests++
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ logged_in: req.headers.cookie?.includes('example=fixture') === true, value: '0042' }))
  } else if (req.url === '/huge') {
    res.end('x'.repeat(600000))
  } else if (req.url === '/redirect') {
    res.writeHead(302, { Location: 'https://example.org/' }).end()
  } else if (req.url === '/expired') {
    res.writeHead(302, { Location: '/login' }).end()
  } else if (req.url === '/frame') {
    res.setHeader('Content-Type', 'text/html')
    res.end('<span>Local frame</span>')
  } else if (req.url === '/locked') {
    res.setHeader('Content-Type', 'text/html')
    res.end('<input type="password">')
  } else if (req.url === '/empty') {
    res.setHeader('Content-Type', 'text/plain')
    res.end('')
  } else {
    pageRequests++
    res.setHeader('Content-Type', 'text/html')
    res.end('<title>Fixture</title><h1>Wait</h1><input type="file"><iframe src="/frame"></iframe><script>window.fixture="page";localStorage.setItem("publicKey","stored");setTimeout(()=>document.querySelector("h1").textContent="Ready",40)</script>')
  }
})

async function main() {
  await app.whenReady()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  const sdk = await load('webcli/browser-host.js')
  const { installAdapter } = await load('webcli/adapter-install-store.js')
  const { createDesktopBrowserService } = await load('weworker/electron/browser-service.js')
  const { desktopControlMode } = await load('webcli/shared-browser-client.js')
  const commands = {
    page: 'async()=>({title:document.title, text:document.querySelector("h1").textContent,isolated:typeof window.fixture, main:(await window.__webmcpWecliRuntime.requestPrivileged("main_world_eval",{expression:"window.fixture"})).value})',
    next: 'async()=>location.pathname==="/next"?{frame:document.querySelector("iframe").contentDocument.body.innerText,stored:(await window.__webmcpWecliRuntime.requestPrivileged("storage_get",{key:"publicKey",url:location.href})).value}:{__webcli_navigation:{version:1,url:location.origin+"/next",resume:true}}',
    empty: 'async()=>{const h=window.__webmcpWecliRuntime.requestPrivileged;await h("network_capture_start",{pattern:"/empty"});await (await fetch("/empty")).text();const v=await h("network_capture_read",{waitMs:3000});return v.entries.map(row=>row.bodyState)}',
    upload: 'async args=>{const s=await window.__webmcpWecliRuntime.requestPrivileged("set_file_input",{selector:"input",files:[args.file]});return {count:s.count,name:document.querySelector("input").files[0].name}}',
    capture: 'async()=>{const h=window.__webmcpWecliRuntime.requestPrivileged;await h("network_capture_start",{pattern:"/huge"});await (await fetch("/huge")).text();const v=await h("network_capture_read",{waitMs:3000});return v.entries.map(row=>[row.bodyState,row.truncated])}',
    read: 'async()=>window.__webmcpWecliRuntime.fetchJson(' + JSON.stringify(origin + '/api') + ')',
    denied: 'async()=>window.__webmcpWecliRuntime.fetchJson("https://example.org/")',
    redirect: 'async()=>window.__webmcpWecliRuntime.fetchJson(' + JSON.stringify(origin + '/redirect') + ')',
  }
  const site = { schema_version: 2, name: 'example.com', version: '1.0.0', description: 'Local fixture', match: ['127.0.0.1'],
    homepage_url: origin + '/', auth: { login_url: origin + '/login', check: { cookies: { url: origin + '/', all: ['example'] } } },
    commands: Object.keys(commands).map(id => ({
      id, description: id, runtime: 'extension', safety: id === 'upload' ? 'write' : 'read', module: 'extension/commands/' + id + '.js',
      schema: { type: 'object', properties: id === 'upload' ? { file: { type: 'string' } } : {} },
      ...(['page', 'capture', 'next', 'empty', 'upload'].includes(id) ? {} : { execution: { type: 'api', runtime: 'background' } }),
    })) }
  installAdapter({ files: new Map([['manifest.json', JSON.stringify(site)], ...site.commands.map(command => [
    command.module, '__webcliRegisterCommand(' + JSON.stringify(command.id) + ',' + commands[command.id] + ')',
  ])]), origin: { kind: 'local' } })
  const service = await createDesktopBrowserService({ electron, sdk, userFilesDir: user, mode: () => 'embedded',
    stateDir: path.join(app.getPath('userData'), 'website-host'), sites: new Map([[site.name, site]]) })
  const post = async payload => {
    const response = await fetch(service.backendEnv.WEBCLI_DESKTOP_ENDPOINT, {
      method: 'POST', body: JSON.stringify(payload),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + service.backendEnv.WEBCLI_DESKTOP_TOKEN },
    })
    const body = await response.json()
    if (body.ok === false) throw Error(body.error.code)
    return body
  }
  const acquire = (tool, sessionId = 'first', accountId = 'demo', args = {}) => post({
    sessionId, accountId, taskId: randomUUID(), tool, args, origins: [origin], write: false,
  })
  const cliCall = async (lease, tool, args = {}) => {
    const result = await run(process.execPath, [path.join(cli, 'index.js'), 'call', tool, '--args', JSON.stringify(args)], {
      timeout: 26000, windowsHide: true, env: { ...process.env, ...lease.env, ELECTRON_RUN_AS_NODE: '1' },
    }).catch(error => error)
    if (!result.stdout) throw Error(String(result.stderr || result.message).slice(0, 220))
    const parsed = JSON.parse(result.stdout)
    return parsed
  }
  const call = async (tool, sessionId, accountId, args) => {
    const lease = await acquire(tool, sessionId, accountId, args)
    try { return await cliCall(lease, tool, args) } finally { await post({ release: lease.id }) }
  }
  const count = () => webContents.getAllWebContents().length
  try {
    service.select('first')
    assert.equal(await desktopControlMode(service.explorationEnv), 'embedded')
    assert.equal(count(), 0)
    const first = await call('example.com.read')
    if (restarting) {
      assert.equal(first.result?.logged_in, true, JSON.stringify(first))
      assert.equal(count(), 0)
      assert.equal(pageRequests, 0)
      const { sites: [connection] } = await service.siteAuth('status', { refresh: true })
      assert.equal(connection.state, 'logged_in')
      assert.equal(connection.accounts.length, 1)
      assert.equal(connection.accountLabel, '账号 2')
      console.log(JSON.stringify({ success: true, reusedLogin: true, pageRequests, apiRequests }))
      return
    }
    assert.equal(first.result?.logged_in, false, JSON.stringify(first))
    const lease = await acquire('example.com.read')
    const login = post({ login: lease.id })
    for (let i = 0; i < 120 && !service.tasks().some(task => task.visible); i++) await sleep(40)
    assert.equal(count(), 1)
    assert.equal(await service.action(lease.id, 'verify'), false)
    assert.equal((await cliCall(lease, 'example.com.read')).error?.code, 'HOST_BUSY')
    service.select('second')
    assert.equal(service.tasks()[0].visible, false)
    await assert.rejects(service.action(lease.id, 'show'), { code: 'HOST_SESSION_CHANGED' })
    service.select('first')
    const [loginContents] = webContents.getAllWebContents()
    await loginContents.executeJavaScript('document.getElementById("ok").click()')
    await sleep(100)
    await loginContents.session.cookies.flushStore()
    assert.equal(await service.action(lease.id, 'verify'), true)
    assert.equal((await login).verified, true)
    assert.equal((await service.siteAuth('status', {})).sites[0].state, 'unknown')
    await post({ release: lease.id })
    const page = await acquire('example.com.page')
    const found = await cliCall(page, 'example.com.page')
    assert.deepEqual(found.result, { title: 'Fixture', text: 'Ready', isolated: 'undefined', main: 'page' }, JSON.stringify(found))
    assert.equal(count(), 1)
    assert.equal((await cliCall(page, 'example.com.page')).error?.code, 'HOST_ALREADY_DISPATCHED')
    await service.action(page.id, 'show')
    assert.equal(electron.BaseWindow.getAllWindows()[0].isEnabled(), false)
    await service.action(page.id, 'takeover')
    assert.equal(electron.BaseWindow.getAllWindows()[0].isEnabled(), true)
    assert.equal(service.tasks()[0].phase, 'manual')
    assert.equal(await service.action(page.id, 'resume'), true)
    await service.action(page.id, 'takeover')
    await webContents.getAllWebContents()[0].executeJavaScript('history.pushState({}, "", "/changed")')
    assert.equal(await service.action(page.id, 'resume'), false)
    assert.equal(service.tasks()[0].phase, 'paused')
    await post({ release: page.id })
    await sleep(80)
    const before = [count(), pageRequests]
    const [one, two] = await Promise.all([call('example.com.read'), call('example.com.read', 'second', 'other')])
    assert.deepEqual(one.result, { logged_in: true, value: '0042' }, JSON.stringify(one))
    assert.equal(two.result?.logged_in, false)
    assert.equal(before[0], 0)
    const after = [count(), pageRequests]
    assert.deepEqual(after, before)
    assert.equal((await call('example.com.denied')).error?.code, 'HOST_SCOPE_DENIED')
    assert.equal((await call('example.com.redirect')).error?.code, 'HOST_REDIRECT_DENIED')
    const next = await call('example.com.next')
    assert.deepEqual(next.result, { frame: 'Local frame', stored: 'stored' }, JSON.stringify(next))
    const file = path.join(fs.realpathSync.native(data), 'input.txt')
    fs.writeFileSync(file, 'sample')
    for (const files of [[], [file]]) {
      const upload = await post({ sessionId: 'first', taskId: randomUUID(), accountId: 'demo', tool: 'example.com.upload',
        args: { file }, files, origins: [origin], write: true, writeAuthorized: true })
      try {
        const result = await cliCall(upload, 'example.com.upload', { file })
        if (!files.length) assert.equal(result.error?.code, 'HOST_FILE_DENIED', JSON.stringify(result))
        else assert.deepEqual(result.result, { count: 1, name: 'input.txt' }, JSON.stringify(result))
      } finally { await post({ release: upload.id }) }
    }
    const capture = await call('example.com.capture')
    assert.deepEqual(capture.result, [['truncated', true]], JSON.stringify(capture))
    const empty = await call('example.com.empty')
    assert.deepEqual(empty.result, ['empty'], JSON.stringify(empty))
    const shot = await call('browser.screenshot', 'first', 'demo', { url: origin + '/' })
    assert.equal(shot.result?.mimeType, 'image/png', shot.error?.code)
    const shotPath = path.join(user, 'screenshot-' + randomUUID() + '.png')
    const saved = await call('screenshot', 'first', 'demo', { url: origin + '/', path: shotPath, 'ready-selector': 'h1' })
    assert.equal(saved.data?.path, shotPath, JSON.stringify(saved.error))
    assert.equal(saved.data?.width, 1440)
    for (const suffix of ['/login', '/expired', '/locked']) {
      const rejected = await call('screenshot', 'first', 'demo', { url: origin + suffix })
      assert.equal(rejected.error?.code, 'AUTH_REQUIRED', JSON.stringify(rejected.error))
    }
    assert.equal(fs.readFileSync(shotPath).readUInt32BE(0), 0x89504e47)
    const cancelled = await acquire('example.com.read')
    await service.action(cancelled.id, 'stop')
    assert.equal((await cliCall(cancelled, 'example.com.read')).error?.code, 'HOST_UNAVAILABLE')
    assert.equal(service.tasks().length, 0)
    const action = (action, browserProfile) => service.siteAuth(action, { site: site.name, browserProfile })
    const add = async () => {
      assert.equal((await action('add_account')).status, 'waiting_user')
      for (let i = 0; i < 120 && !service.tasks().some(task => task.visible); i++) await sleep(40)
      await assert.rejects(action('add_account'), { code: 'HOST_BUSY' })
      assert.equal(await action('check'), false)
      const [contents] = webContents.getAllWebContents()
      await contents.executeJavaScript('document.getElementById("ok").click()')
      await sleep(80)
      await contents.session.cookies.flushStore()
      assert.equal(await action('check'), true)
      await sleep(80)
      return (await action('status')).sites[0].browserProfile
    }
    const account1 = await add()
    const account2 = await add()
    assert.notEqual(account1, account2)
    assert.equal((await action('select_account', account1)).status, 'selected')
    assert.equal((await action('disconnect', account1)).status, 'disconnected')
    assert.equal((await action('status')).sites[0].browserProfile, undefined)
    await assert.rejects(action('select_account', account1), { code: 'HOST_ACCOUNT_UNAVAILABLE' })
    await action('select_account', account2)
    assert.equal((await action('status')).sites[0].accounts.length, 1)
    assert.equal(service.tasks().length, 0)
    console.log(JSON.stringify({ electron: process.versions.electron, success: true, afterCloseBefore: before[0],
      afterCloseAfter: after[0], backgroundPageRequests: after[1] - before[1], apiRequests, accounts: 2 }))
  } finally {
    service.close()
    server.closeAllConnections()
    server.close()
  }
}

main().then(() => app.exit(0), error => { console.error(error.stack); app.exit(1) })
