import test, { after, afterEach, before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'
import react from '@vitejs/plugin-react'

let server
let AppRail
let dom
let root
let listeners
const originalGlobals = new Map()
const initialUpdate = { status: 'idle', currentVersion: '1.0.0', latestVersion: '', progress: null }

before(async () => {
  dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  for (const [name, value] of Object.entries({
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    localStorage: dom.window.localStorage, ShadowRoot: dom.window.ShadowRoot,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originalGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  }
  server = await createServer({
    root: fileURLToPath(new URL('../../', import.meta.url)),
    configFile: false,
    plugins: [react()],
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: 'custom',
    logLevel: 'silent',
  })
  AppRail = (await server.ssrLoadModule('/src/components/layout/AppRail.jsx')).default
})

beforeEach(() => {
  listeners = new Set()
  window.electronAPI = {
    getStatus: async () => ({ bridge: 'running', python: 'running' }),
    getUpdateState: async () => ({ ...initialUpdate }),
    onUpdateState: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  root = createRoot(document.getElementById('root'))
})

afterEach(async () => {
  await act(async () => root.unmount())
})

after(async () => {
  await server?.close()
  dom?.window.close()
  for (const [name, descriptor] of originalGlobals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else delete globalThis[name]
  }
})

async function renderRail() {
  await act(async () => root.render(React.createElement(AppRail, { activeSection: 'conversation' })))
}

async function emitUpdate(next) {
  await act(async () => {
    for (const listener of listeners) listener(next)
  })
}

function updateButton() {
  return document.querySelector('nav[aria-label="工具"] .weworker-update-pill')
}

async function click(button) {
  assert.ok(button, 'expected an available action')
  await act(async () => button.click())
}

test('an already detected update appears above the bottom rail tools', async () => {
  window.electronAPI.getUpdateState = async () => ({ ...initialUpdate, status: 'available', latestVersion: '1.1.0' })
  await renderRail()
  assert.equal(updateButton()?.textContent, '更新')
  const settings = document.querySelector('button[aria-label="设置"]')
  assert.ok(updateButton().compareDocumentPosition(settings) & window.Node.DOCUMENT_POSITION_FOLLOWING)
})

test('the bottom update entry reacts to discovery, download progress and installation readiness', async () => {
  await renderRail()
  assert.equal(updateButton(), null)
  await emitUpdate({ status: 'available', latestVersion: '1.1.0' })
  assert.equal(updateButton()?.textContent, '更新')
  await emitUpdate({ status: 'downloading', progress: { percent: 47.4 } })
  assert.equal(updateButton()?.textContent, '47%')
  assert.equal(updateButton()?.getAttribute('role'), 'progressbar')
  assert.equal(updateButton()?.getAttribute('aria-valuenow'), '47')
  assert.equal(updateButton()?.firstElementChild.style.width, '47%')
  await emitUpdate({ status: 'downloaded', progress: { percent: 100 } })
  assert.equal(updateButton()?.textContent, '重启')
})

test('the same rail slot downloads without a dialog and restarts only on request', async () => {
  const actions = []
  let finishDownload
  window.electronAPI.downloadUpdate = async () => {
    actions.push('download')
    return new Promise(resolve => { finishDownload = resolve })
  }
  window.electronAPI.installUpdate = async () => { actions.push('install'); return { status: 'installing' } }
  await renderRail()
  await emitUpdate({ status: 'available', latestVersion: '1.1.0' })
  await click(updateButton())
  assert.equal(document.querySelector('[role="dialog"]'), null)
  assert.doesNotMatch(document.body.textContent, /稍后|下载完成后，WeWorker/)
  assert.equal(updateButton()?.textContent, '0%')
  assert.deepEqual(actions, ['download'])
  await emitUpdate({ status: 'downloading', progress: { percent: 100 } })
  assert.equal(updateButton()?.textContent, '100%')
  await emitUpdate({ status: 'downloaded' })
  assert.equal(updateButton()?.textContent, '重启')
  assert.deepEqual(actions, ['download'])
  await click(updateButton())
  assert.deepEqual(actions, ['download', 'install'])
  await act(async () => finishDownload({ status: 'downloading', progress: { percent: 1 } }))
  assert.equal(updateButton()?.textContent, '重启中')
  assert.equal(updateButton()?.disabled, true)
})

test('a failed download can be retried inline', async () => {
  let attempts = 0
  window.electronAPI.downloadUpdate = async () => ++attempts === 1
    ? { status: 'error', errorStage: 'download' }
    : { status: 'downloaded' }
  await renderRail()
  await emitUpdate({ status: 'available' })
  await click(updateButton())
  assert.equal(updateButton()?.textContent, '重试')
  await click(updateButton())
  assert.equal(updateButton()?.textContent, '重启')
  assert.equal(attempts, 2)
})

test('a rejected install request leaves the restart action available without downloading again', async () => {
  let installs = 0
  window.electronAPI.installUpdate = async () => {
    if (++installs === 1) throw new Error('fixture install failed')
    return { status: 'installing' }
  }
  await renderRail()
  await emitUpdate({ status: 'downloaded' })
  await click(updateButton())
  assert.equal(updateButton().textContent, '重启')
  assert.match(updateButton().getAttribute('aria-label'), /重试/)
  await click(updateButton())
  assert.equal(installs, 2)
  assert.equal(updateButton().disabled, true)
})

test('a late initial snapshot cannot replace the current download state', async () => {
  let resolveSnapshot
  window.electronAPI.getUpdateState = () => new Promise(resolve => { resolveSnapshot = resolve })
  await renderRail()
  await emitUpdate({ status: 'downloading', progress: { percent: 40 } })
  await act(async () => resolveSnapshot({ status: 'available' }))
  assert.equal(updateButton()?.textContent, '40%')
})

test('no update entry is displayed without a detected update or an Electron bridge', async () => {
  await renderRail()
  for (const status of ['checking', 'not-available', 'error', 'unsupported']) {
    await emitUpdate({ status })
    assert.equal(updateButton(), null)
  }
  await act(async () => root.unmount())
  delete window.electronAPI
  root = createRoot(document.getElementById('root'))
  await renderRail()
  assert.equal(updateButton(), null)
})
