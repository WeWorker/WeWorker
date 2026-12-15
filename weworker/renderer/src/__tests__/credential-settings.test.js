import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, server, SettingsPage, createRoot, root
const previous = new Map()
before(async () => {
  dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' })
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage,
    ShadowRoot: dom.window.ShadowRoot, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async () => { throw new Error('Network disabled for settings tests') },
  })) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  ;({ createRoot } = await import('react-dom/client'))
  server = await createServer({ configFile: false, root: fileURLToPath(new URL('../../', import.meta.url)),
    define: { __BUILD_DEPLOYMENT_CONFIG__: '{}' }, appType: 'custom', optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } })
  SettingsPage = (await server.ssrLoadModule('/src/components/settings/SettingsModal.jsx')).default
})
beforeEach(async () => {
  root = createRoot(document.getElementById('root'))
  await act(async () => root.render(React.createElement(SettingsPage)))
})
afterEach(async () => {
  if (root) await act(async () => root.unmount())
  delete window.electronAPI
})
after(async () => {
  await server?.close()
  dom?.window.close()
  for (const [key, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else delete globalThis[key]
  }
})

const button = (label, parent = document) => [...parent.querySelectorAll('button')].find(el => el.textContent === label)
const click = el => act(async () => el.click())
const status = () => document.querySelector('[role="status"]').textContent

test('advanced settings opens a standalone AdapterHub status row and refreshes it', async () => {
  const entry = button('登录凭证')
  const group = entry.closest('.settings-nav-group')
  assert.equal(group.querySelector('.settings-nav-group__label').textContent, '高级设置')
  assert.equal(entry.previousElementSibling, button('浏览器', group))
  assert.equal(entry.nextElementSibling, button('网络', group))

  let resolveStatus
  let calls = 0
  window.electronAPI = { getAdapterHubSessionStatus() {
    calls++
    return new Promise(resolve => { resolveStatus = resolve })
  } }
  await click(entry)
  assert.equal(entry.getAttribute('aria-current'), 'page')
  assert.equal(document.querySelector('h3').textContent, '登录凭证')
  assert.equal(document.querySelector('.settings-row-title').textContent, 'AdapterHub')
  assert.equal(status(), '正在读取凭证状态…')
  assert.equal(button('刷新').disabled, true)
  await act(async () => resolveStatus({ authenticated: true, userid: 'fixture-private-id' }))
  assert.equal(status(), '已存在凭证')
  assert.doesNotMatch(document.body.textContent, /fixture-private-id/)
  await click(button('刷新'))
  assert.equal(calls, 2)
  assert.equal(status(), '正在读取凭证状态…')
  await act(async () => resolveStatus({ authenticated: false }))
  assert.equal(status(), '暂无凭证')
})

test('logout next to refresh is opt-in, preserves a canceled login and refreshes after confirmation', async () => {
  let authenticated = true, calls = 0
  window.electronAPI = {
    getAdapterHubSessionStatus: async () => ({ authenticated }),
    logoutAdapterHubSession: async () => { calls++; authenticated = false; return true },
  }
  const { useDialogStore } = await server.ssrLoadModule('/src/store/dialog.js')
  await click(button('登录凭证'))
  const actions = document.querySelector('.settings-row-control .settings-btn-group')
  assert.ok(actions)
  assert.deepEqual([...actions.children], [button('刷新'), button('退出发布账号')])
  await click(button('退出发布账号'))
  assert.equal(calls, 0)
  await act(async () => useDialogStore.getState().resolve(false))
  assert.equal(status(), '已存在凭证')
  await click(button('退出发布账号'))
  await act(async () => useDialogStore.getState().resolve(true))
  assert.equal(calls, 1)
  assert.equal(status(), '暂无凭证')
  assert.equal(button('退出发布账号'), undefined)
})

test('public Electron queries device credentials and revokes only on confirmed logout', async t => {
  window.electronAPI = { openExternal() {} }
  let authenticated = true
  const methods = []
  t.mock.method(globalThis, 'fetch', async (url, { method = 'GET' }) => {
    assert.equal(new URL(url).pathname, '/adapter-hub/publisher')
    methods.push(method)
    if (method === 'DELETE') { authenticated = false; return new Response(null, { status: 204 }) }
    return Response.json(authenticated ? { available: true, userid: 'fixture-device-user' } : { available: true })
  })
  await click(button('登录凭证'))
  assert.equal(status(), '已存在凭证')
  assert.doesNotMatch(document.body.textContent, /fixture-device-user/)
  const { useDialogStore } = await server.ssrLoadModule('/src/store/dialog.js')
  await click(button('退出发布账号'))
  await act(async () => useDialogStore.getState().resolve(false))
  assert.deepEqual(methods, ['GET'])
  await click(button('退出发布账号'))
  await act(async () => useDialogStore.getState().resolve(true))
  assert.deepEqual(methods, ['GET', 'DELETE', 'GET'])
  assert.equal(status(), '暂无凭证')
  assert.equal(button('退出发布账号'), undefined)
})

test('incomplete Passport bridge, invalid response and rejected query never imply missing credentials', async t => {
  const device = t.mock.method(globalThis, 'fetch', async () => Response.json({ available: true }))
  window.electronAPI = { publishAdapterHubWithSession: async () => {} }
  await click(button('登录凭证'))
  assert.equal(status(), '当前环境不支持查看凭证状态')
  window.electronAPI = { getAdapterHubSessionStatus: async () => { throw new Error('fixture-private-error') } }
  await click(button('刷新'))
  assert.equal(status(), '无法读取凭证状态，请刷新重试')
  assert.doesNotMatch(document.body.textContent, /fixture-private-error/)
  window.electronAPI.getAdapterHubSessionStatus = async () => ({ authenticated: 'false' })
  await click(button('刷新'))
  assert.equal(status(), '无法读取凭证状态，请刷新重试')
  window.electronAPI.getAdapterHubSessionStatus = async () => ({ authenticated: true })
  await click(button('刷新'))
  assert.equal(status(), '已存在凭证')
  assert.equal(device.mock.callCount(), 0)
})
