import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

const base = '/adapter-hub/publisher'
const url = 'https://example.com/device?user_code=ABCD-EFGH'
const staged = { name: 'example.adapter', version: '1.0.0', description: 'Example package', commands: [{ id: 'list', description: 'List items' }], upload_id: 'placeholder-staged-id' }
let dom, vite, createRoot, AdapterHub, AdapterManagement, siteStore

before(async () => {
  dom = new JSDOM('<div id="test"></div>', { url: 'http://localhost' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false }
  ;({ createRoot } = await import('react-dom/client'))
  vite = await createServer({
    configFile: false, root: fileURLToPath(new URL('../../', import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] }, appType: 'custom',
  })
  AdapterHub = (await vite.ssrLoadModule('/src/components/welcome/AdapterHub.jsx')).default
  AdapterManagement = (await vite.ssrLoadModule('/src/components/welcome/AdapterManagement.jsx')).default
  siteStore = (await vite.ssrLoadModule('/src/store/sites.js')).useSitesStore
})

after(async () => {
  await vite?.close()
  dom?.window.close()
  for (const key of ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT']) delete globalThis[key]
})

async function mount(t, respond, component = AdapterHub, electron = {}) {
  const root = createRoot(document.getElementById('test'))
  const originalFetch = globalThis.fetch
  const calls = []
  const opened = []
  window.electronAPI = {
    getHttpAuthToken: () => 'placeholder-local-auth',
    openExternal: async uri => { opened.push(uri) },
    ...electron,
  }
  globalThis.fetch = async (url, options) => {
    const path = new URL(url).pathname
    if (path === '/adapter-hub') return Response.json({ page: 1, hasMore: false, items: [] })
    if (path === '/adapter-hub/install-progress') return Response.json({ items: [] })
    const call = { path, method: options.method || 'GET', ...options }
    calls.push(call)
    assert.equal(call.headers.get('X-WeWorker-Auth'), 'placeholder-local-auth')
    if (path === `${base}/preview/${staged.upload_id}` && call.method === 'DELETE') return new Response(null, { status: 204 })
    return respond(call)
  }
  t.after(async () => {
    await act(async () => root.unmount())
    globalThis.fetch = originalFetch
  })
  await act(async () => root.render(React.createElement(component)))
  return { calls, opened }
}

function button(label) {
  return [...document.querySelectorAll('button')].find(el => el.textContent === label)
}

async function click(label) {
  assert.ok(button(label), `missing button ${label}`)
  await act(async () => button(label).click())
}

async function choose(file) {
  const input = document.querySelector('.adapter-hub input[type=file]')
  Object.defineProperty(input, 'files', { configurable: true, value: [file] })
  await act(async () => input.dispatchEvent(new window.Event('change', { bubbles: true })))
}

async function until(predicate) {
  const deadline = Date.now() + 2000
  while (!predicate() && Date.now() < deadline) await act(() => delay(15))
  assert.ok(predicate())
}

function startResponse(overrides) {
  return Response.json({ user_code: 'ABCD-EFGH', verification_uri_complete: url, expires_in: 180, interval: 0.1, ...overrides })
}

const zip = new File([new Uint8Array([0, 1, 2, 255])], 'example.zip')

test('browser previews a ZIP before sign-in, shows its metadata and sends only its staged ID after QR confirmation', async t => {
  let polls = 0
  const { calls, opened } = await mount(t, async ({ path, method, body, headers }) => {
    if (path === `${base}/preview`) {
      assert.equal(method, 'POST')
      assert.deepEqual([...new Uint8Array(await body.arrayBuffer())], [0, 1, 2, 255])
      assert.equal(headers.get('Content-Type'), 'application/octet-stream')
      return Response.json(staged)
    }
    if (path === base && method === 'GET') return Response.json({ available: true })
    if (path === `${base}/start`) return startResponse()
    if (path === `${base}/poll`) return Response.json(++polls === 1 || opened.length === 0 ? { status: 'pending' } : { status: 'confirmed', userid: 'example-user' })
    if (path === `${base}/upload`) {
      assert.equal(method, 'POST')
      assert.deepEqual(JSON.parse(body), { upload_id: staged.upload_id })
      return Response.json({ name: staged.name, version: staged.version, duplicate: true })
    }
    if (path === base && method === 'DELETE') return new Response(null, { status: 204 })
    assert.fail(`Unexpected ${method} ${path}`)
  })
  await choose(zip)
  assert.match(document.querySelector('dialog').textContent, /example\.adapter.*1\.0\.0.*Example package.*list.*List items/)
  assert.deepEqual(calls.map(({ path }) => path), [`${base}/preview`])
  await click('确认发布')
  await until(() => document.querySelector('dialog img'))
  assert.match(document.querySelector('dialog').textContent, /授权范围：仅上传和发布 Adapter/)
  assert.equal(document.querySelector('dialog .adapter-hub-publisher__code').textContent, 'ABCD-EFGH')
  assert.match(document.querySelector('dialog img').src, /^data:image\/png;/)
  assert.equal(calls.some(({ path }) => path === `${base}/upload`), false)
  await click('在浏览器中打开授权页')
  assert.deepEqual(opened, [url])
  await until(() => document.querySelector('dialog [role=status]')?.textContent.includes('该版本已存在'))
  assert.ok(polls >= 2)
  assert.match(document.querySelector('dialog [role=status]').textContent, /该版本已存在：example\.adapter 1\.0\.0/)
  assert.match(document.querySelector('dialog').textContent, /已取得发布授权（example-user）/)
  // Credential revocation now lives in Settings, outside the publish result.
  assert.equal(button('撤销授权'), undefined)
  assert.equal(calls.some(({ path, method }) => path === base && method === 'DELETE'), false)
})

test('native picker cancellation is silent, then signed-in confirmation publishes the native preview without polling', async t => {
  let picks = 0
  const { calls } = await mount(t, ({ path, method, body }) => {
    if (path === base && method === 'GET') return Response.json({ available: true, userid: 'example-user' })
    if (path === `${base}/upload`) {
      assert.deepEqual(JSON.parse(body), { upload_id: staged.upload_id })
      return Response.json({ name: staged.name, version: staged.version })
    }
    assert.fail(`Unexpected ${method} ${path}`)
  }, AdapterHub, { pickAdapterHubPackage: async (...args) => {
    assert.deepEqual(args, [])
    return ++picks === 1 ? null : staged
  } })
  await click('上传')
  assert.equal(document.querySelector('dialog'), null)
  await click('上传')
  assert.match(document.querySelector('dialog').textContent, /Example package/)
  assert.deepEqual(calls, [])
  await click('确认发布')
  assert.match(document.querySelector('dialog [role=status]').textContent, /上传成功/)
  assert.deepEqual(calls.map(({ path }) => path), [base, `${base}/upload`])
})

test('cancelled login discards the pending authorization and staged package even with a late confirmation', async t => {
  let resolvePoll
  let pollSignal
  const { calls } = await mount(t, ({ path, method, signal }) => {
    if (path === `${base}/preview`) return Response.json(staged)
    if (path === base) return Response.json({ available: true })
    if (path === `${base}/start`) return startResponse({ interval: 0.02 })
    if (path === `${base}/poll`) {
      pollSignal = signal
      return new Promise(resolve => { resolvePoll = resolve })
    }
    if (path === `${base}/pending` && method === 'DELETE') return new Response(null, { status: 204 })
    assert.fail(`Unexpected ${method} ${path}`)
  })
  await choose(zip)
  await click('确认发布')
  await act(() => delay(80))
  assert.ok(pollSignal)
  await click('取消登录')
  assert.equal(pollSignal.aborted, true)
  await act(async () => resolvePoll(Response.json({ status: 'confirmed', userid: 'example-user' })))
  assert.equal(document.querySelector('dialog'), null)
  assert.deepEqual(calls.filter(({ method }) => method === 'DELETE').map(({ path }) => path), [`${base}/pending`, `${base}/preview/${staged.upload_id}`])
  assert.equal(calls.some(({ path }) => path === `${base}/upload`), false)
})

test('rejects non-HTTPS approval and never launches or polls it', async t => {
  const { calls, opened } = await mount(t, ({ path, method }) => {
    if (path === `${base}/preview`) return Response.json(staged)
    if (path === base) return Response.json({ available: true })
    if (path === `${base}/start`) return startResponse({ verification_uri_complete: 'http://example.com/device' })
    if (path === `${base}/pending` && method === 'DELETE') return new Response(null, { status: 204 })
    assert.fail(`Unexpected ${method} ${path}`)
  })
  await choose(zip)
  await click('确认发布')
  assert.match(document.querySelector('dialog [role=alert]').textContent, /无法获取登录二维码/)
  assert.equal(document.querySelector('dialog img'), null)
  assert.deepEqual(opened, [])
  assert.equal(calls.some(({ path }) => path === `${base}/poll`), false)
})

test('installed cards with confirmed Hub absence open the shared package preview', async t => {
  siteStore.setState({ sites: [{ id: 'example.adapter', name: 'Example' }, { id: 'unknown.adapter', name: 'Unknown' }] })
  const { calls } = await mount(t, ({ path, method }) => {
    if (path === '/adapter-updates') return Response.json({ status: 'ready', items: {
      'example.adapter': { status: 'unlisted', hubMissing: true }, 'unknown.adapter': { status: 'unlisted' },
    } })
    if (path === `${base}/installed/example.adapter/preview` && method === 'POST') return Response.json(staged)
    assert.fail(`Unexpected ${method} ${path}`)
  }, AdapterManagement)
  assert.equal(document.querySelector('[aria-label="上传 Example"]').textContent, '上传')
  assert.equal(document.querySelector('[aria-label="检测 Unknown 最新版本"]').textContent, '检测')
  await click('上传')
  assert.match(document.querySelector('dialog').textContent, /Example package/)
  assert.deepEqual(calls.map(({ path }) => path), ['/adapter-updates', `${base}/installed/example.adapter/preview`])
})
