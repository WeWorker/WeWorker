// Run with Node: node scripts/__tests__/tool-center-fixture.cjs
// Offline desktop integration. Use the real Renderer, preload, manager request,
// HTTP router and tool policy. Only application startup and business I/O are fixtures.
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')

const worker = path.resolve(__dirname, '../..')
function launch() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-center-fixture-'))
  const { buildSync } = require('esbuild')
  buildSync({
    stdin: {
      contents: [
        "import React from 'react'",
        "import { createRoot } from 'react-dom/client'",
        "import ToolCenter from './components/welcome/ToolCenter.jsx'",
        "import DialogHost from './components/DialogHost.jsx'",
        "import './index.css'",
        "import './workspace-refresh.css'",
        "import './components/welcome/adapter-hub.css'",
        "createRoot(document.getElementById('root')).render(<><ToolCenter/><DialogHost/></>)",
      ].join('\n'),
      loader: 'jsx', resolveDir: path.join(worker, 'renderer/src'),
    },
    bundle: true, platform: 'browser', outfile: path.join(data, 'app.js'),
    loader: { '.woff2': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  fs.writeFileSync(path.join(data, 'app.html'), '<!doctype html><html class="light" lang="zh"><meta charset="utf-8">' +
    '<link rel="stylesheet" href="app.css"><body><div id="root" style="height:100vh;display:flex;flex-direction:column">' +
    '</div><script src="app.js"></script></body></html>')
  buildSync({
    entryPoints: [path.join(worker, 'backend-ts/src/tool-center-routes.ts')],
    platform: 'node', format: 'cjs', bundle: true, outfile: path.join(data, 'routes.cjs'),
  })
  const env = {
    ...process.env, HOME: data, USERPROFILE: data, WEWORKER_BUILD_PROFILE: 'public',
    WEWORKER_BUILTIN_ADAPTERS_DIR: path.join(data, 'builtin'), WEWORKER_USER_ADAPTERS_DIR: path.join(data, 'user'),
    WEBCLI_ADAPTERS_DIR: path.join(data, 'user'), WEWORKER_ADAPTER_DATA_DIR: path.join(data, 'data'),
    WEWORKER_ADAPTERS_DIR: path.join(data, 'legacy'),
  }
  delete env.WEWORKER_RESOURCES_PATH
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(require('electron'), [__filename], { windowsHide: true, stdio: 'inherit', timeout: 60000, env })
  if (result.error) throw result.error
  assert.equal(result.status, 0)
}

async function exercise() {
  const { BrowserWindow, app, session, ipcMain } = require('electron')
  const data = process.env.HOME
  assert.equal(process.env.WEWORKER_ADAPTER_DATA_DIR, path.join(data, 'data'))
  assert.ok(path.basename(data).startsWith('tool-center-fixture-'))
  app.setPath('userData', data)
  app.disableHardwareAcceleration()
  app.on('window-all-closed', () => {})
  await app.whenReady()
  session.defaultSession.webRequest.onBeforeRequest((details, done) =>
    done({ cancel: !['data:', 'file:', 'blob:'].includes(new URL(details.url).protocol) }))
  const load = relative => import(pathToFileURL(path.join(worker, relative)).href)
  const core = await load('../webcli/tool-center.js')
  const { installAdapter } = await load('../webcli/adapter-install-store.js')
  const { NodeManager } = await load('electron/managers.js')
  const { createToolCenterRouter } = require(path.join(data, 'routes.cjs'))
  const express = require(path.join(worker, 'backend-ts/node_modules/express'))
  const command = {
    id: 'list', runtime: 'extension', module: 'extension/commands/list.js',
    description: '演示查询'.repeat(25), safety: 'read', schema: { type: 'object', properties: {}, additionalProperties: false },
  }
  const pkg = { schema_version: 2, name: 'demo', description: 'Fixture', version: '1.0.0', match: ['example.org'], commands: [command] }
  installAdapter({ origin: { kind: 'local' }, files: new Map([['manifest.json', JSON.stringify(pkg)], [command.module, '// fixture']]) })
  // Verification-only public test vector from RFC 8032. No private key.
  const publicKey = {
    key: Buffer.from('302a300506032b6570032100' + 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a', 'hex'),
    format: 'der', type: 'spki',
  }
  await core.registerToolAgent({
    id: 'sample', name: '演示应用', publicKey, account: { id: 'demo1111', subject: 'fixture-host-only' },
  })
  const token = randomUUID()
  const channel = randomUUID()
  const api = express()
  api.use((req, res, next) => req.get('X-WeWorker-Auth') === token ? next() : res.sendStatus(401))
  api.use('/tool-center', createToolCenterRouter(channel, core))
  const server = api.listen(0, '127.0.0.1')
  await new Promise(resolve => server.on('listening', resolve))
  const manager = new NodeManager(() => {}, '', token, data, '', '', { backend: server.address().port })
  Object.assign(manager, { _managementChannel: channel, _status: 'running', _process: process })
  const window = new BrowserWindow({
    show: false, width: 960, height: 780, useContentSize: true,
    webPreferences: {
      nodeIntegration: false, contextIsolation: true, sandbox: true, backgroundThrottling: false,
      preload: path.join(worker, 'electron/preload.js'),
    },
  })
  const calls = []
  ipcMain.handle('tool-center:request', (event, request) => {
    assert.equal(event.sender, window.webContents)
    assert.equal(event.senderFrame, event.sender.mainFrame)
    calls.push(request?.action || 'read')
    return manager.requestToolCenter(request)
  })
  const run = expression => window.webContents.executeJavaScript(expression, true)
  const wait = async expression => {
    for (let i = 0; i < 100; i++) {
      if (await run(expression)) return
      await delay(60)
    }
    throw new Error('Timed out waiting for ' + expression)
  }
  const click = async text => {
    const button = '[...document.querySelectorAll("button")].find(b => b.textContent.trim() === ' + JSON.stringify(text) + ' && !b.disabled)'
    await wait('!!' + button)
    await run(button + '.click()')
  }
  const select = (i, value) => run('(() => {const el = document.querySelectorAll("select")[' + i + '];' +
    'el.value = ' + JSON.stringify(value) + '; el.dispatchEvent(new Event("change", {bubbles: true}))})()')
  const grant = async () => {
    await wait('!!document.querySelector("select")')
    await select(0, 'demo1111')
    await select(1, 'sample')
    await click('授予只读权限')
    await wait('document.querySelector("[role=dialog]")?.textContent.includes("demo.list")')
    await click('确定')
    await wait('!!document.querySelector(".tc-grants")')
    assert.equal(client.search().total, 1)
  }
  let invokeCount = 0
  const client = core.openToolSession({
    agentId: 'sample', accountId: 'demo1111',
    host: { invokeBound: async () => { invokeCount++; return { ok: true, items: [] } } },
  })
  const layouts = []
  try {
    await window.loadFile(path.join(data, 'app.html'))
    await wait('!!document.querySelector(".tc-summary")')
    // Trusted keyboard events in a hidden window without taking over the desktop.
    const debuggerApi = window.webContents.debugger
    debuggerApi.attach('1.3')
    try {
      await debuggerApi.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
      await run('document.querySelector(".tc-summary").focus()')
      for (const type of ['keyDown', 'keyUp']) {
        await debuggerApi.sendCommand('Input.dispatchKeyEvent', {
          type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}),
        })
      }
      await wait('document.querySelector(".tc-summary").getAttribute("aria-expanded") === "true"')
    } finally { debuggerApi.detach() }
    assert.equal(await run('document.querySelectorAll("option[value=local]").length'), 0)
    assert.equal(await run('document.body.textContent.includes("fixture-host-only")'), false)
    assert.equal(client.search().total, 0)
    await grant()
    const item = client.search().items[0]
    assert.equal((await client.call({ ...item, args: {} })).status, 'empty')
    await click('刷新目录')
    await wait('document.querySelector(".tool-center").getAttribute("aria-busy") === "false"')
    await wait('document.querySelector(".tc-grants").textContent.includes("暂无结果")')
    for (const [width, height, theme, zoom] of [[960, 780, 'light', 1], [820, 620, 'dark', 1.25], [470, 610, 'light', 1.25], [360, 540, 'dark', 1]]) {
      window.setContentSize(width, height)
      window.webContents.setZoomFactor(zoom)
      await run('document.documentElement.className=' + JSON.stringify(theme))
      await delay(250)
      const overflow = await run('[...document.querySelectorAll(".tool-center,.tc-detail,.tc-controls,.tc-summary,.tc-grants")]' +
        '.filter(el=>el.scrollWidth > el.clientWidth + 1).map(el=>el.className)')
      assert.deepEqual(overflow, [])
      layouts.push({ width, height, theme, zoom })
      fs.writeFileSync(path.join(data, 'granted-' + width + '.png'), (await window.webContents.capturePage()).toPNG())
    }
    await click('外部授权')
    await click('撤销')
    await wait('!document.querySelector(".tc-grants")')
    assert.equal(client.search().total, 0)
    await assert.rejects(client.call({ ...item, args: {} }), { code: 'TOOL_UNAVAILABLE' })
    await click('工具目录')
    await grant()
    await assert.rejects(client.call({ ...item, args: {} }), { code: 'REDISCOVER_REQUIRED' })
    await click('禁用工具')
    await click('确定')
    await wait('document.body.textContent.includes("已禁用")')
    assert.equal(client.search().total, 0)
    await click('启用工具')
    await wait('document.body.textContent.includes("已启用")')
    assert.equal(client.search().total, 0)
    const view = await core.readToolCenter()
    assert.equal(view.grants.length, 0)
    assert.equal(view.tools[0].enabled, true)
    manager._process = null
    await click('刷新目录')
    await wait('!!document.querySelector("[role=alert]")')
    assert.equal(await run('!!document.querySelector(".tc-detail")'), false)
    manager._process = process
    await click('刷新目录')
    await wait('!!document.querySelector(".tc-detail")')
    assert.equal(invokeCount, 1)
    const outcome = { electron: process.versions.electron, success: true, invokeCount, calls, layouts }
    fs.writeFileSync(path.join(data, 'result.json'), JSON.stringify(outcome, null, 2))
    console.log(JSON.stringify(outcome))
  } finally {
    server.closeAllConnections()
    server.close()
    window.close()
  }
}

if (process.versions.electron) {
  exercise().then(() => require('electron').app.exit(0), error => {
    console.error(error.stack)
    require('electron').app.exit(1)
  })
} else launch()
