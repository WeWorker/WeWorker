// Direct Electron entry point. Requires the project's uv-managed environment.
const electron = require('electron')
const { app, webContents } = electron
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createServer } = require('node:http')
const { randomUUID } = require('node:crypto')
const { pathToFileURL } = require('node:url')
const run = require('node:util').promisify(require('node:child_process').execFile)
const root = path.resolve(__dirname, '../../../..')
const load = relative => import(pathToFileURL(path.join(root, relative)).href)
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'website-targets-'))
app.setPath('userData', data)
app.on('window-all-closed', () => {})
app.disableHardwareAcceleration()

async function main() {
  await app.whenReady()
  const local = createServer((req, res) => {
    if (req.url === '/api') {
      res.setHeader('Content-Type', 'application/json')
      res.end('{"label":"fixture"}')
      return
    }
    res.setHeader('Content-Type', 'text/html')
    res.end('<title>Local target</title><h1>Ready</h1><button onclick="document.querySelector(\'h1\').textContent=\'Clicked\'">Select</button>')
  })
  await new Promise(resolve => local.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + local.address().port
  const isolated = {
    WEWORKER_USER_ADAPTERS_DIR: path.join(data, 'user'), WEBCLI_ADAPTERS_DIR: path.join(data, 'user'),
    WEWORKER_ADAPTER_DATA_DIR: path.join(data, 'adapters'), WEWORKER_BROWSER_HOME: data,
    WEWORKER_BUILD_PROFILE: 'public', WEBCLI_METRICS: 'off', WEBCLI_METRICS_UPLOAD: 'off',
    WEWORKER_BUILTIN_ADAPTERS_DIR: path.join(data, 'builtin'), WEBWRIGHT_HOME: data,
  }
  Object.assign(process.env, isolated)
  const sdk = await load('webcli/browser-host.js')
  const { createDesktopBrowserService } = await load('weworker/electron/browser-service.js')
  const host = await createDesktopBrowserService({
    electron, sdk, mode: () => 'embedded', sites: new Map(), authorizeTarget: value => value === origin,
  })
  const decoy = new electron.BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } })
  await decoy.loadURL('data:text/html,<title>Unrelated</title>')
  const invoke = async body => {
    const response = await fetch(host.backendEnv.WEBCLI_DESKTOP_ENDPOINT, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + host.backendEnv.WEBCLI_DESKTOP_TOKEN },
    })
    return response.json()
  }
  const check = async (stage, credentials) => {
    const env = { ...process.env, ...credentials, WEWORKER_WEBCLI_NODE: process.execPath,
      WEWORKER_WEBCLI_ENTRY: path.join(root, 'webcli/index.js'), WEWORKER_BROWSER_MANAGED: '1',
      WEBSITE_STAGE: stage, WEBSITE_URL: origin + '/', WEBSITE_TEST_DATA: data,
      WEWORKER_USER_FILES_DIR: data,
    }
    delete env.WEBCLI_HOST_ENDPOINT
    delete env.WEBCLI_HOST_TOKEN
    const result = await run('uv', ['run', '--no-sync', '--offline', 'python', path.join(__dirname, 'targets.py')], {
      env, cwd: path.join(root, 'components/webwright'), windowsHide: true, timeout: 120000,
    })
    console.log(result.stdout.trim())
  }
  try {
    await check('exploration', host.explorationEnv)
    assert.equal(host.busy(), false)
    const retained = webContents.getAllWebContents().filter(item => item !== decoy.webContents)
    assert.equal(retained.length, 1)
    assert.equal(retained[0].session.isPersistent(), false)
    host.invalidateTargets()
    assert.equal(decoy.isDestroyed(), false)
    assert.equal(decoy.webContents.getTitle(), 'Unrelated')
    await check('stale', host.explorationEnv)
    assert.equal(host.busy(), false)
    const lease = await invoke({ tool: 'example.com.read', sessionId: 'demo', siteName: 'example.com',
      taskId: randomUUID(), runner: 'toolkit', args: {}, origins: [origin], pageHosts: [origin] })
    try { await check('toolkit', lease.env) } finally { await invoke({ release: lease.id }) }
    assert.equal(host.busy(), false)
    const { installAdapter } = await load('webcli/adapter-install-store.js')
    const { desktopInvocation } = await load('webcli/desktop-invocation.js')
    const manifest = {
      schema_version: 2, name: 'example.com', version: '1.0.0', description: 'Local fixture',
      runtime_allowed_hosts: ['127.0.0.1'],
      commands: [{ id: 'read-heading', runtime: 'wewright', module: 'wewright/commands/read-heading.py',
        description: 'Read heading', safety: 'read', schema: { type: 'object', properties: {} } }],
    }
    const source = fs.readFileSync(path.join(data, 'generated.py'))
    installAdapter({ files: new Map([['manifest.json', JSON.stringify(manifest)], [manifest.commands[0].module, source]]),
      origin: { kind: 'local' } })
    const { stdout: py } = await run('uv', ['run', '--offline', '--no-sync', 'python', '-c', 'import sys; print(sys.executable)'],
      { cwd: path.join(root, 'components/webwright'), windowsHide: true })
    const tool = 'example.com.read-heading'
    const request = desktopInvocation(tool, {}, false)
    assert.deepEqual(request.pageHosts, ['127.0.0.1'])
    // Only this test issuer may bind a nonstandard loopback origin.
    const ordinary = await invoke({ ...request, sessionId: 'fixture', taskId: randomUUID(), origins: [origin], pageHosts: [origin] })
    try {
      const result = await run(process.execPath, [path.join(root, 'webcli/index.js'), 'call', tool, '--args', '{}'], {
        windowsHide: true, timeout: 90000, env: {
          ...process.env, ...ordinary.env, ELECTRON_RUN_AS_NODE: '1',
          WEWORKER_TOOLKIT_RUNTIME_MODE: 'python', WEWORKER_TOOLKIT_RUNTIME: py.trim(),
        },
      })
      const value = JSON.parse(result.stdout)
      assert.equal(value.ok, true)
      assert.equal(value.result.data.heading, 'Ready')
      console.log(JSON.stringify({ generatedAdapterCli: true }))
    } finally { await invoke({ release: ordinary.id }) }
    assert.equal(host.busy(), false)
    const cancel = await invoke({ ...request, sessionId: 'fixture', taskId: randomUUID(), origins: [origin], pageHosts: [origin] })
    const targetRequest = (action, params) => fetch(cancel.env.WEBCLI_TARGET_ENDPOINT, {
      method: 'POST', body: JSON.stringify({ action, params }),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + cancel.env.WEBCLI_TARGET_TOKEN },
    }).then(response => response.json())
    const resource = 'toolkit:' + 'f'.repeat(64)
    const acquire = startUrl => targetRequest('acquire', { startUrl, resource })
    assert.equal((await acquire('https://example.org/')).error.code, 'HOST_SCOPE_DENIED')
    const active = await acquire(origin + '/')
    assert.equal((await acquire(origin + '/')).error.code, 'HOST_BUSY')
    await targetRequest('claim', { leaseId: active.leaseId, targetId: active.targetId })
    await invoke({ release: cancel.id })
    await assert.rejects(targetRequest('status', {}))
    await assert.rejects(fetch(active.cdpUrl + '/json/list', { headers: { authorization: 'Bearer ' + active.authorization } }))
    assert.equal(host.busy(), false)
    console.log(JSON.stringify({ cancelledLeaseRevoked: true, unrelatedTargetUntouched: true }))
  } finally {
    host.close()
    decoy.destroy()
    local.closeAllConnections()
    local.close()
  }
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(webContents.getAllWebContents().length, 0)
  console.log(JSON.stringify({ allTargetsReleased: true }))
}
main().then(() => app.exit(0), error => { console.error(error.stderr || error.stack); app.exit(1) })
