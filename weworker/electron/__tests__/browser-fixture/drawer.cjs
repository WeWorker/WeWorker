// Run with Node. Real hidden Electron window, synthetic sites only.
const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { promisify } = require('node:util')
const desktop = path.resolve(__dirname, '../../..')

async function launch() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'drawer-'))
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (/^(?:WEBCLI_|WEWORKER_|ELECTRON_|NODE_OPTIONS|NODE_PATH)/i.test(key)) delete env[key]
  Object.assign(env, { HOME: home, USERPROFILE: home, DRAWER_HOME: home, WEWORKER_METRICS_TEST_BUILD: '1',
    WEWORKER_DISABLE_LOGIN_ITEM: '1', WEBCLI_METRICS_UPLOAD: 'off' })
  for (const key of ['LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP']) fs.mkdirSync(env[key] = path.join(home, key))
  require('esbuild').buildSync({
    stdin: { loader: 'jsx', resolveDir: path.join(desktop, 'renderer/src'), contents: [
      "import React from 'react'",
      "import { createRoot } from 'react-dom/client'",
      "import Toolbar from './components/layout/WorkspaceToolbar.jsx'",
      "import Drawer from './components/site-login/BrowserDrawerButton.jsx'",
      "import './index.css'; import './workspace-theme.css'; import './workspace-refresh.css'",
      "const root = createRoot(document.querySelector('#root'))",
      "function Selection({id}) { React.useLayoutEffect(() => { void window.electronAPI.browserSelectSession(id) }, [id]); return null }",
      "window.render = (id,key=id) => root.render(<><Toolbar><Drawer key={key} sessionId={id}/></Toolbar><Selection id={id}/></>)",
      "window.render('')",
    ].join('\n') },
    bundle: true, platform: 'browser', outfile: path.join(home, 'drawer.js'),
    loader: { '.ttf': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl', '.svg': 'dataurl', '.png': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  fs.writeFileSync(path.join(home, 'index.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="drawer.css"><div style="height:38px"></div><div id="root"></div><script src="drawer.js"></script>')
  const { stdout } = await promisify(execFile)(require('electron'), [__filename], { env, timeout: 45000, windowsHide: true })
  assert.ok(JSON.parse(stdout.trim()).success)
  console.log(stdout.trim(), home)
}

async function run() {
  const electron = require('electron')
  const { app, ipcMain, BrowserWindow, webContents } = electron
  const home = process.env.DRAWER_HOME
  app.setPath('userData', home)
  app.setPath('sessionData', home)
  app.disableHardwareAcceleration()
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND')
  await app.whenReady()
  const { createBrowserDrawer } = await import('../../browser-drawer.js')
  const { EmbeddedTask } = await import('../../embedded-browser.js')
  const { scopedBrowserUrl } = await import('../../../../webcli/browser-host.js')
  const window = new BrowserWindow({ show: false, useContentSize: true, width: 1080, height: 760, webPreferences: {
    nodeIntegration: false, contextIsolation: true, preload: path.join(desktop, 'electron/preload.js'),
  } })
  let page, login, visits = 0, offline = 0
  const session = {
    fromPartition(name) {
      const profile = electron.session.fromPartition(name)
      assert.ok(!name.startsWith('persist:'))
      profile.protocol.handle('http', request => {
        const url = new URL(request.url)
        assert.equal(url.host, 'portal.test:8080')
        if (url.pathname === '/asset.js') return new Response('document.title = "ready"', { headers: { 'content-type': 'text/javascript' } })
        return new Response('<script src="/asset.js"></script>', { headers: { 'content-type': 'text/html' } })
      })
      profile.protocol.handle('https', request => {
        const url = new URL(request.url)
        assert.equal(url.hostname, 'example.com')
        if ((url.pathname === '/offline' && ++offline === 1) || (url.pathname === '/login' && ++visits === 1)) return Response.error()
        return new Response('<a href="/next?private=fixture#token">Next</a><input/><button onclick="this.textContent=42">Press</button>', { headers: { 'content-type': 'text/html' } })
      })
      return profile
    },
  }
  function HiddenWindow(options) {
    const win = new electron.BaseWindow({ ...options, show: false })
    win.show = () => { login = true }
    return win
  }
  const host = { session, BaseWindow: HiddenWindow, WebContentsView: electron.WebContentsView }
  const drawer = createBrowserDrawer(host, window, () => new Map([
    ['site', { match: ['example.com'], homepage_url: 'https://example.com/' }],
    ['portal', { match: ['portal.test'], homepage_url: 'http://portal.test:8080/start' }],
  ]))
  ipcMain.handle('browser:drawer', (event, request) => {
    assert.equal(event.sender, window.webContents)
    assert.equal(event.senderFrame, event.sender.mainFrame)
    return drawer.command(request)
  })
  ipcMain.handle('browser:select', (_event, id) => drawer.select(id))
  await window.loadFile(path.join(home, 'index.html'))
  const ui = code => window.webContents.executeJavaScript(code)
  const click = label => ui('document.querySelector(\'[aria-label="' + label + '"]\').click()')
  const wait = async (check, label) => {
    for (let n = 0; n < 150; n++) {
      if (await check()) return
      await delay(30)
    }
    throw Error('Timed out: ' + label + ' ' + await ui('document.body.innerText'))
  }
  const shot = async name => fs.writeFileSync(path.join(home, name + '.png'), (await window.webContents.capturePage()).toPNG())
  const open = async () => {
    await click('打开内置浏览器')
    await wait(() => ui('Boolean(document.querySelector("select option[value] + option"))'), 'shortcuts')
    page = webContents.getAllWebContents().find(item => item !== window.webContents)
    assert.equal(BrowserWindow.getAllWindows().length, 1)
    assert.equal(await ui('document.activeElement.tagName'), 'INPUT')
  }
  const navigate = url => ui('(() => {const field=document.querySelector("input");field.value=' + JSON.stringify(url) + ';field.form.requestSubmit()})()')
  const loaded = path => wait(() => page.getURL().startsWith('https://example.com' + path) && !page.isLoading() && !page.isDestroyed(), path)
  await open()
  await shot('start')
  await navigate('file:///blocked')
  await wait(() => ui('Boolean(document.querySelector("[role=alert]"))'), 'reject file')
  assert.equal(await ui('document.querySelector("input").value'), 'file:///blocked')
  await ui('const list=document.querySelector("select");list.selectedIndex=1;list.dispatchEvent(new Event("change",{bubbles:true}))')
  await loaded('/')
  const view = window.contentView.children.find(item => item.webContents === page)
  await wait(() => view.getVisible(), 'visible')
  assert.equal(await page.executeJavaScript('typeof window.electronAPI+":"+typeof process+":"+typeof require'), 'undefined:undefined:undefined')
  await page.executeJavaScript('document.querySelector("button").click();document.cookie="test=fixture";document.querySelector("a").click()', true)
  await loaded('/next')
  await wait(() => ui('document.querySelector("input").value==="https://example.com/next"'), 'sanitized URL')
  await wait(() => ui('!document.querySelector("[aria-label=后退]").disabled'), 'can go back')
  await click('后退')
  await wait(() => page.getURL() === 'https://example.com/' && !page.isLoading(), 'back')
  await click('前进')
  await loaded('/next')
  await click('刷新')
  await delay(100)
  await loaded('/next')
  await click('收起内置浏览器')
  await wait(() => !view.getVisible(), 'collapse')
  await click('打开内置浏览器')
  await wait(() => view.getVisible(), 'reopen')
  assert.equal(await page.executeJavaScript('document.cookie'), 'test=fixture')
  await page.executeJavaScript('document.querySelector("input").value="unfinished"')
  await ui("window.render('first','')")
  await delay(120)
  assert.equal(await page.executeJavaScript('document.querySelector("input").value'), 'unfinished')
  await ui('document.body.appendChild(document.createElement("dialog")).showModal()')
  await wait(() => !view.getVisible(), 'modal')
  await ui('document.querySelector("dialog").close()')
  await wait(() => view.getVisible(), 'restore')
  window.setContentSize(480, 540)
  window.webContents.setZoomFactor(1.25)
  await delay(250)
  await wait(() => view.getBounds().width <= 480 && view.getBounds().y > 175 && view.getVisible(), 'resize')
  await shot('narrow')
  await navigate('example.com/offline')
  await wait(() => ui('Boolean(document.querySelector("[role=alert]"))'), 'offline')
  assert.equal(await ui('document.querySelector("input").value'), 'https://example.com/offline')
  await click('刷新')
  await wait(() => offline === 2 && !page.isLoading() && !page.isDestroyed(), 'reload')
  await wait(() => ui('!document.querySelector("[role=alert]")'), 'recovered')
  await navigate('example.com/again')
  await loaded('/again')
  const old = page
  await click('关闭网页并结束浏览')
  await wait(() => old.isDestroyed(), 'closed')
  await ui("window.electronAPI.browserSelectSession('chat').then(()=>window.render('chat'))")
  await delay(80)
  await open()
  await ui('const picker=document.querySelector("select");picker.selectedIndex=2;picker.dispatchEvent(new Event("change",{bubbles:true}))')
  await wait(() => page.getURL() === 'http://portal.test:8080/start' && page.getTitle() === 'ready', 'HTTP shortcut and script')
  await navigate('portal.test:8080/next?private=fixture')
  await wait(() => page.getURL().includes('/next?private=fixture') && !page.isLoading(), 'bare host and port')
  await wait(() => ui('document.querySelector("input").value==="http://portal.test:8080/next"'), 'sanitized HTTP URL')
  await navigate('example.com/other')
  await loaded('/other')
  assert.equal(await page.executeJavaScript('document.cookie'), '')
  await ui("window.electronAPI.browserSelectSession('other')")
  await wait(() => page.isDestroyed(), 'switch')
  const task = new EmbeddedTask({ electron: host, scope: scopedBrowserUrl, isCurrent: () => true, verify: async () => true,
    grant: { sessionId: 'settings', tool: 'example.login', loginUrl: 'https://example.com/login', loginHosts: ['example.com'] } })
  task.close = () => task.release()
  const pending = task.login()
  await wait(() => login && task.loginOffline && !task.openingLogin, 'login failure')
  assert.equal(await task.action('verify'), false)
  await task.contents.executeJavaScript('document.querySelector("a").click()', true)
  await wait(() => visits === 2 && !task.openingLogin && task.contents.getURL() === task.grant.loginUrl, 'retry')
  assert.equal(await task.action('verify'), true)
  assert.equal(await pending, true)
  await wait(() => webContents.getAllWebContents().length === 1, 'dispose')
  console.log(JSON.stringify({ success: true, electron: process.versions.electron, offline, visits, windows: BrowserWindow.getAllWindows().length }))
}

if (process.versions.electron) {
  run().then(() => require('electron').app.exit(0), error => { console.error(error.stack); require('electron').app.exit(1) })
} else launch().catch(error => { console.error(error.stderr || error.stack); process.exitCode = 1 })
