import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, mock, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

const preview = { upload_id: 'stage-a', name: 'demo', version: '1.2.0', commands: [] }
const receipt = { name: preview.name, version: preview.version, userid: 'alice', duplicate: false }
const challenge = { uploadId: preview.upload_id, confirmationId: 'once', userid: 'alice', name: 'demo', version: '1.2.0' }
let listener, unsubscribe
const prefix = '/adapter-hub/publisher'
let dom, server, Publisher, createRoot, root, ipc, pending, requests, published, closed
const savedGlobals = new Map()

before(async () => {
  dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' })
  const globals = { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true, fetch: globalThis.fetch }
  for (const [key, value] of Object.entries(globals)) {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false }
  server = await createServer({ root: fileURLToPath(new URL('../../', import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true, include: [] }, appType: 'custom' })
  Publisher = (await server.ssrLoadModule('/src/components/welcome/AdapterHubPublisher.jsx')).default
  ;({ createRoot } = await import('react-dom/client'))
})

after(async () => {
  await server?.close()
  dom?.window.close()
  for (const [key, original] of savedGlobals) {
    if (original) Object.defineProperty(globalThis, key, original)
    else delete globalThis[key]
  }
})

beforeEach(() => {
  pending = Promise.withResolvers()
  listener = null
  unsubscribe = mock.fn(() => { listener = null })
  ipc = window.electronAPI = {
    onAdapterHubPublishConfirmation: fn => { listener = fn; return unsubscribe },
    respondAdapterHubPublishConfirmation: mock.fn(async () => true),
    publishAdapterHubWithSession: mock.fn(() => { assert.ok(listener); return pending.promise }),
    cancelAdapterHubSessionPublish: mock.fn(async () => true),
    logoutAdapterHubSession: mock.fn(async () => true),
  }
  published = mock.fn()
  closed = mock.fn()
  requests = []
  globalThis.fetch = async (url, options) => {
    const path = new URL(url).pathname, method = options.method || 'GET'
    requests.push([method, path])
    if (method === 'DELETE' && path.startsWith(`${prefix}/preview/`)) return new Response(null, { status: 204 })
    if (method === 'GET' && path === prefix) return Response.json({ available: true, userid: 'browser-account' })
    if (method === 'POST' && path === `${prefix}/upload`) {
      assert.deepEqual(JSON.parse(options.body), { upload_id: preview.upload_id })
      return Response.json({ name: preview.name, version: preview.version })
    }
    throw new Error(`Unexpected request: ${method} ${path}`)
  }
  root = createRoot(document.getElementById('root'))
})
afterEach(async () => { if (root) await act(async () => root.unmount()) })

const render = (source = { preview }) => act(async () => {
  root.render(React.createElement(Publisher, { source, onPublished: published, onClose: closed }))
})
const button = label => [...document.querySelectorAll('dialog button')].find(el => el.textContent === label)
const click = label => act(async () => {
  const el = button(label)
  assert.ok(el && !el.disabled, `expected enabled button: ${label}`)
  el.click()
})
const args = fn => fn.mock.calls.map(call => call.arguments)

test('desktop confirm sends only the staged ID, waits for explicit confirmation and shows the publishing account', async () => {
  await render()
  assert.equal(button('退出发布账号'), undefined)
  const dialog = document.querySelector('dialog')
  await click('下一步')
  assert.deepEqual(args(ipc.publishAdapterHubWithSession), [[preview.upload_id]])
  assert.match(document.querySelector('[role="status"]').textContent, /Passport.*登录/)
  assert.equal(button('等待发布信息…').disabled, true)
  assert.equal(button('确认发布'), undefined)
  await act(async () => listener({ ...challenge, uploadId: 'stale' }))
  assert.equal(button('确认发布'), undefined)
  const receive = listener
  await act(async () => { receive(challenge); receive({ ...challenge, userid: 'other', confirmationId: 'other' }) })
  assert.equal(document.querySelectorAll('dialog').length, 1)
  assert.equal(document.querySelector('dialog'), dialog)
  assert.equal(document.activeElement, button('取消'))
  assert.equal(dialog.querySelector('dl').textContent, '发布账号aliceAdapter 名称demo版本1.2.0')
  const response = Promise.withResolvers()
  ipc.respondAdapterHubPublishConfirmation.mock.mockImplementation(() => response.promise)
  const approve = button('确认发布')
  await act(async () => { approve.click(); approve.click(); receive(challenge) })
  assert.deepEqual(args(ipc.respondAdapterHubPublishConfirmation), [[preview.upload_id, 'once', true]])
  assert.match(document.querySelector('[role="status"]').textContent, /正在提交发布确认/)
  assert.equal(published.mock.callCount(), 0)
  await act(async () => response.resolve(true))
  assert.match(document.querySelector('[role="status"]').textContent, /正在向 AdapterHub 上传/)
  assert.equal(button('取消').disabled, true)
  await act(async () => pending.resolve(receipt))
  assert.equal(unsubscribe.mock.callCount(), 1)
  await act(async () => receive(challenge))
  assert.match(document.querySelector('[role="status"]').textContent, /上传成功：demo 1\.2\.0本次发布账号：alice/)
  assert.equal(published.mock.callCount(), 1)
  assert.equal(button('退出发布账号'), undefined)
  assert.deepEqual(args(ipc.logoutAdapterHubSession), [])
  await click('关闭')
  assert.deepEqual(args(ipc.cancelAdapterHubSessionPublish), [])
  assert.deepEqual(requests, [])
})

for (const [code, message] of [
  ['VERSION_CONFLICT', /相同版本.*包内容不同/], ['PREFLIGHT_FAILED', /预检未通过/],
  ['LOGIN_REQUIRED', /登录已失效/], ['FORBIDDEN', /没有发布此 Adapter 的权限/],
  ['UNSUPPORTED_ICON', /icon\.png/], ['UNSUPPORTED_GUIDANCE', /guidance\.md/],
  ['INVALID_PACKAGE', /拒绝了此包/], ['unexpected', /无法确认 Passport 发布结果/],
]) {
  test(`Passport ${code} shows a safe diagnostic rather than a receipt`, async () => {
    await render()
    await click('下一步')
    if (code.startsWith('UNSUPPORTED_') || code === 'INVALID_PACKAGE') {
      await act(async () => listener(challenge))
      await click('确认发布')
    }
    await act(async () => pending.resolve({ ok: false, code, message: 'private diagnostic' }))
    assert.match(document.querySelector('[role="alert"]').textContent, message)
    assert.doesNotMatch(document.body.textContent, /private diagnostic|上传成功/)
    assert.equal(published.mock.callCount(), 0)
    assert.equal(button('确认发布'), undefined)
    assert.deepEqual(requests, [])
  })
}

test('Passport duplicate refreshes the catalog and reports an existing version', async () => {
  await render()
  await click('下一步')
  await act(async () => listener(challenge))
  await click('确认发布')
  await act(async () => pending.resolve({ ...receipt, duplicate: true }))
  assert.match(document.querySelector('[role="status"]').textContent, /该版本已存在：demo 1\.2\.0/)
  assert.equal(published.mock.callCount(), 1)
  assert.deepEqual(requests, [])
})

for (const [label, settle] of [
  ['failure', () => pending.reject(new Error('private diagnostic'))],
  ['Passport login canceled', () => pending.reject(new Error('已取消发布。'))],
  ['wrong account', () => pending.resolve({ ...receipt, userid: 'bob' })],
  ['wrong name', () => pending.resolve({ ...receipt, name: 'wrong' })],
  ['wrong version', () => pending.resolve({ ...receipt, version: '0' })],
  ['missing account', () => pending.resolve({ ...receipt, userid: ' ' })],
]) {
  test(`Passport ${label} cannot report success, reuse a consumed preview, or start device authorization`, async () => {
    await render()
    await click('下一步')
    if (!['failure', 'Passport login canceled'].includes(label)) {
      await act(async () => listener(challenge))
      await click('确认发布')
    }
    await act(async () => settle())
    assert.match(document.querySelector('[role="alert"]').textContent, label === 'Passport login canceled' ? /已取消发布/ : /重新选择 Adapter/)
    assert.doesNotMatch(document.body.textContent, /private diagnostic|上传成功/)
    assert.equal(button('确认发布'), undefined)
    assert.equal(published.mock.callCount(), 0)
    assert.deepEqual(requests, [])
  })
}

for (const action of ['close', 'escape', 'pagehide', 'unmount', 'replace']) {
  test(`${action} cancels only the pending preview and ignores its late receipt`, async () => {
    await render()
    await click('下一步')
    const receive = listener
    if (action !== 'close') await act(async () => receive(challenge))
    if (action === 'pagehide') {
      await act(async () => window.dispatchEvent(new window.Event('pagehide')))
    } else if (action === 'escape') {
      await act(async () => document.querySelector('dialog').dispatchEvent(new window.Event('cancel', { cancelable: true })))
      assert.equal(closed.mock.callCount(), 1)
    } else if (action === 'close') {
      await click('取消')
      assert.equal(closed.mock.callCount(), 1)
    } else if (action === 'unmount') {
      await act(async () => root.unmount())
      root = null
    } else {
      const nextPreview = Promise.withResolvers()
      await render({ preview: nextPreview.promise })
      assert.equal(button('确认发布'), undefined)
      await act(async () => nextPreview.resolve({ ...preview, upload_id: 'stage-b', name: 'second' }))
      assert.ok(button('下一步'))
    }
    assert.deepEqual(args(ipc.cancelAdapterHubSessionPublish), [[preview.upload_id]])
    assert.equal(unsubscribe.mock.callCount(), 1)
    assert.deepEqual(args(ipc.respondAdapterHubPublishConfirmation), action === 'close' ? [] : [[preview.upload_id, 'once', false]])
    await act(async () => { receive({ ...challenge, userid: 'late' }); pending.resolve(receipt) })
    assert.equal(published.mock.callCount(), 0)
    assert.doesNotMatch(document.body.textContent, /上传成功|late/)
    assert.ok(requests.every(([method, path]) => method === 'DELETE' && path === `${prefix}/preview/${preview.upload_id}`))
  })
}

test('final Cancel declines exactly once and never shows a late receipt', async () => {
  await render()
  await click('下一步')
  await act(async () => listener(challenge))
  await click('取消')
  assert.deepEqual(args(ipc.respondAdapterHubPublishConfirmation), [[preview.upload_id, 'once', false]])
  assert.match(document.querySelector('[role="alert"]').textContent, /已取消发布/)
  await act(async () => pending.resolve(receipt))
  assert.equal(published.mock.callCount(), 0)
  assert.deepEqual(requests, [])
})

for (const action of ['确认发布', '取消']) {
  test(`${action}: a lost acknowledgment fails closed even if publish settled first`, async () => {
    const response = Promise.withResolvers()
    ipc.respondAdapterHubPublishConfirmation.mock.mockImplementation(() => response.promise)
    await render()
    await click('下一步')
    await act(async () => listener(challenge))
    await click(action)
    await act(async () => action === '确认发布' ? pending.resolve(receipt) : pending.reject(new Error('已取消发布。')))
    assert.equal(published.mock.callCount(), 0)
    await act(async () => response.resolve(false))
    assert.match(document.querySelector('[role="alert"]').textContent, /确认未被接受/)
    assert.equal(button('确认发布'), undefined)
    assert.deepEqual(args(ipc.cancelAdapterHubSessionPublish), [[preview.upload_id]])
    assert.equal(unsubscribe.mock.callCount(), 1)
    assert.deepEqual(requests, [])
  })
}

for (const [key, value] of [['userid', ' '], ['name', 'other'], ['version', '3'], ['confirmationId', '']]) {
  test(`rejects an invalid ${key} for the active preview`, async () => {
    await render()
    await click('下一步')
    await act(async () => listener({ ...challenge, [key]: value }))
    assert.match(document.querySelector('[role="alert"]').textContent, /发布信息与预览不符/)
    assert.deepEqual(args(ipc.respondAdapterHubPublishConfirmation), [])
    assert.deepEqual(args(ipc.cancelAdapterHubSessionPublish), [[preview.upload_id]])
    assert.equal(button('确认发布'), undefined)
  })
}

test('ignores a receipt without a user decision', async () => {
  await render()
  await click('下一步')
  await act(async () => pending.resolve(receipt))
  assert.equal(published.mock.callCount(), 0)
  assert.match(document.querySelector('[role="alert"]').textContent, /重新选择 Adapter/)
})

test('incomplete Electron bridge neither starts Passport nor falls back to device authorization', async () => {
  delete ipc.respondAdapterHubPublishConfirmation
  await render()
  await click('下一步')
  assert.match(document.querySelector('[role="alert"]').textContent, /更新 WeWorker/)
  assert.deepEqual(args(ipc.publishAdapterHubWithSession), [])
  assert.deepEqual(requests, [])
})

for (const environment of ['browser', 'public Electron']) {
  test(`${environment} without Passport uses device authorization to publish the staged preview`, async () => {
    if (environment === 'browser') delete window.electronAPI
    else window.electronAPI = { openExternal: mock.fn() }
    await render()
    await click('确认发布')
    assert.deepEqual(requests, [['GET', prefix], ['POST', `${prefix}/upload`]])
    assert.match(document.body.textContent, /已取得发布授权（browser-account）.*上传成功/)
    assert.equal(published.mock.callCount(), 1)
  })
}
