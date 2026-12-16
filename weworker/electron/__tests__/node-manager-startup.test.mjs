import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { EventEmitter } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import test from 'node:test'
import { probeHttpJson, waitForHttpInstance } from '../local-service.js'

test('each app launch shares one fresh exploration identity between managers', () => {
  const source = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  // Exercise manager construction, not the unrelated renderer IPC registrations.
  const body = [
    source.match(/^const servicePorts = .+$/m)[0], source.match(/^const httpAuthToken = .+$/m)[0],
    source.slice(source.indexOf('const webwrightModelToken ='), source.indexOf('\n', source.indexOf('const pythonManager ='))),
    source.slice(source.indexOf('const webwrightManager ='), source.indexOf('let isInstallingUpdate =')),
  ].join('\n')
  const launch = () => {
    let backendId
    let serviceId
    vm.runInNewContext(body, {
      randomBytes, randomUUID, path, __dirname: path.resolve('electron'),
      log() {}, logFile: 'fixture.log', app: { isPackaged: false, getPath: () => 'fixture-data' }, process: {},
      desktopBrowserMode: () => 'embedded',
      resolveWebwrightHome: () => 'fixture-home', readConfiguredUserFilesDir: () => 'fixture-files',
      BridgeManager: class {}, BrowserControlClient: class {},
      NodeManager: class { constructor(...args) { backendId = args[5] } },
      WebwrightManager: class { constructor(options) { serviceId = options.explorationInstanceId } },
    })
    assert.ok(backendId)
    assert.equal(backendId, serviceId)
    return backendId
  }
  assert.notEqual(launch(), launch())
})

function loadManager(spawn, isPackaged = false, env = {}, helpers = {}) {
  const source = fs.readFileSync(new URL('../managers.js', import.meta.url), 'utf8')
  const body = source.slice(source.indexOf('export class NodeManager'), source.indexOf('\nfunction waitForPort(')).replace('export class', 'class')
  return vm.runInNewContext(`${body}; NodeManager`, {
    path, URL, __dirname: path.resolve('electron'), process: { env, execPath: 'electron', resourcesPath: path.resolve('fixture-resources') },
    app: { isPackaged }, utilityProcess: { fork: (file, args, options) => spawn(file, args, options) }, randomUUID: () => 'fixture-instance',
    resolveWebwrightHome: () => 'fixture-home', buildWebwrightEnvironment: env => env,
    resolveClaudeCodePath: () => '/weworker-fixtures/claude',
    adapterEnvironment: () => ({ WEWORKER_BUILD_PROFILE: 'fixture' }),
    resolveBackendAvailability: async () => 'free', isPortOccupied: async () => false,
    waitForHttpInstance: async () => {}, spawn, clearTimeout, AbortSignal, ...helpers,
  })
}

test('packaged backend receives the host exploration identity', async () => {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  const Manager = loadManager((_cmd, _args, options) => {
    assert.equal(options.env.WEWORKER_EXPLORATION_INSTANCE_ID, 'exploration-fixture')
    return child
  }, true)
  const manager = new Manager(() => {}, '', '', 'fixture-home', '', 'exploration-fixture')
  await manager.start()
  assert.equal(manager._status, 'running')
})

test('development backend starts without undefined environment variables', async () => {
  let spawned = false
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  const Manager = loadManager((cmd, args, options) => {
    spawned = true
    assert.equal(options.env.ELECTRON_RUN_AS_NODE, '1')
    assert.equal(options.env.WEWORK_PORT, '8765')
    assert.equal(options.env.WEWORKER_EXPLORATION_INSTANCE_ID, 'exploration-fixture')
    assert.equal(options.env.WEWORKER_CLAUDE_CODE_PATH, '/weworker-fixtures/claude')
    assert.equal(options.env.WEWORKER_BUILD_PROFILE, 'fixture')
    assert.ok(args.includes('src/server.ts'))
    return child
  })
  const manager = new Manager(() => {}, '', '', 'fixture-home', '', 'exploration-fixture')
  await manager.start()
  assert.equal(spawned, true)
  assert.equal(manager._status, 'running')
})

test('startup exceptions are logged and leave an error state', async () => {
  const logs = []
  const Manager = loadManager(() => { throw new Error('fixture spawn failure') })
  const manager = new Manager(message => logs.push(message))
  await assert.rejects(manager.start(), /fixture spawn failure/)
  assert.equal(manager._status, 'error')
  assert.equal(manager._starting, false)
  assert.ok(logs.some(message => message.includes('startup failed: fixture spawn failure')))
})

test('backend shutdown prevents a pending port check from starting a new child or monitor', async () => {
  for (const result of ['free', 'external', 'port_in_use']) {
    const probe = Promise.withResolvers()
    let spawned = 0
    const Manager = loadManager(() => { spawned++; throw Error('late spawn') }, false, {}, {
      resolveBackendAvailability: () => probe.promise,
    })
    const manager = new Manager(() => {})
    const pending = manager.start()
    await manager.stop()
    probe.resolve(result)
    await pending
    assert.equal(spawned, 0)
    assert.equal(manager.getStatus(), 'stopped')
    assert.equal(manager._externalMonitor, null)
    assert.equal(manager._portInUseMonitor, null)
  }
})

test('backend ignores stale health and exit notifications across a restart', async () => {
  for (const crash of [false, true]) {
    const health = Promise.withResolvers()
    const probe = Promise.withResolvers()
    const children = []
    const Manager = loadManager(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} })
      children.push(child)
      return child
    }, false, {}, {
      waitForHttpInstance: () => { probe.resolve(); return children.length === 1 ? health.promise : Promise.resolve() },
      setTimeout: () => 1, clearTimeout() {},
    })
    const manager = new Manager(() => {})
    const pending = manager.start()
    await probe.promise
    if (crash) children[0].emit('exit', 1)
    else await manager.stop()
    assert.equal(manager._managementChannel, null)
    await manager.start()
    assert.equal(children.length, 2)
    health.reject(Error('late health failure'))
    await pending
    children[0].emit('exit', 1)
    assert.equal(manager.getStatus(), 'running')
    assert.equal(manager._process, children[1])
    assert.ok(manager._managementChannel)
    await manager.stop()
  }
})

test('backend status probes stay on the original endpoint and stop after cancellation', async () => {
  let redirected = 0
  let probes = 0
  let active = true
  const server = createServer((req, res) => {
    probes++
    if (req.url === '/redirect') return res.writeHead(302, { Location: '/elsewhere' }).end()
    if (req.url === '/elsewhere') redirected++
    if (req.url === '/pending') return
    if (req.url === '/stop') active = false
    res.end(JSON.stringify({ backend_instance_id: 'fixture' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + server.address().port
  try {
    await waitForHttpInstance(url + '/status', 2000, '', 'fixture')
    await assert.rejects(waitForHttpInstance(url + '/redirect', 120, 'fixture', 'fixture'), /Timeout/)
    assert.equal(await probeHttpJson(url + '/redirect', 120, 'fixture'), null)
    assert.equal(redirected, 0)
    await assert.rejects(waitForHttpInstance(url + '/pending', 100, '', 'fixture'), /Timeout/)
    const before = probes
    await assert.rejects(waitForHttpInstance(url + '/stop', 2000, '', 'fixture', () => active), /cancelled/)
    assert.equal(await probeHttpJson(url + '/status', 100, '', () => active), null)
    assert.equal(probes, before + 1)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('backend receives all selected ports and exposes its actual HTTP URL', async () => {
  const child = new EventEmitter()
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter()
  const Manager = loadManager((_cmd, _args, options) => {
    assert.equal(options.env.WEWORK_PORT, '48765')
    assert.equal(options.env.WEWORKER_WEBWRIGHT_URL, 'http://127.0.0.1:48766')
    assert.equal(options.env.WEBCLI_BRIDGE_PORT, '43711')
    return child
  })
  const manager = new Manager(() => {}, '', '', 'fixture-home', '', 'fixture-instance', { backend: 48765, exploration: 48766, bridge: 43711 })
  await manager.start()
  assert.equal(manager.getUrl(), 'http://127.0.0.1:48765')
})

test('development backend trusts the actual renderer origin, including alternate ports', async () => {
  for (const [env, expected] of [
    [{ WEWORKER_RENDERER_DEV_URL: 'http://127.0.0.1:5181/' }, 'http://127.0.0.1:5181'],
    [{ WEWORKER_DEV_SERVER_URL: 'http://localhost:5174/preview' }, 'http://localhost:5174'],
    [{ WEWORKER_RENDERER_DEV_URL: 'http://127.0.0.1:5181', WEWORKER_DEV_SERVER_URL: 'http://localhost:5174' }, 'http://127.0.0.1:5181'],
    [{}, 'http://localhost:5173'],
  ]) {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    const Manager = loadManager((_cmd, _args, options) => {
      assert.equal(options.env.WEWORKER_RENDERER_ORIGIN, expected)
      return child
    }, false, env)
    await new Manager(() => {}).start()
  }
})

test('management is available only on a managed backend and never follows a redirect or retries', async () => {
  for (const packaged of [false, true]) {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() })
    const calls = []
    let channel
    const Manager = loadManager((_cmd, _args, { env }) => {
      channel = env.WEWORKER_TOOL_CENTER_CHANNEL
      assert.ok(channel)
      assert.notEqual(channel, env.WEWORKER_HTTP_TOKEN)
      assert.equal(env.WEBCLI_DESKTOP_ENDPOINT, 'fixture-endpoint')
      return child
    }, packaged, {}, {
      resolveBackendAvailability: async ({ allowExternal }) => {
        assert.equal(allowExternal, false)
        return 'free'
      },
      fetch: async (url, options) => {
        calls.push({ url, options })
        if (options.method === 'POST') throw new Error('fixture-private-error')
        return { ok: true, json: async () => ({ revision: 'v1' }) }
      },
    })
    const manager = new Manager(() => {}, '', 'fixture-http')
    manager.desktopBrowserEnv = { WEBCLI_DESKTOP_ENDPOINT: 'fixture-endpoint' }
    assert.equal((await manager.requestToolCenter()).ok, false)
    await manager.start()
    assert.equal((await manager.requestToolCenter()).data.revision, 'v1')
    const error = await manager.requestToolCenter({ action: 'disable' })
    assert.equal(error.ok, false)
    assert.doesNotMatch(error.error, /fixture-private-error/)
    child.emit('exit', 0)
    assert.equal((await manager.requestToolCenter()).ok, false)
    assert.equal(calls.length, 2)
    for (const { url, options } of calls) {
      assert.equal(url, 'http://127.0.0.1:8765/tool-center')
      assert.equal(options.redirect, 'error')
      assert.equal(options.headers['X-WeWorker-Management'], channel)
      assert.equal(options.headers['X-WeWorker-Auth'], 'fixture-http')
    }
  }
})
