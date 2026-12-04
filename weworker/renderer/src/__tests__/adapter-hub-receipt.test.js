import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, mock, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

const preview = { upload_id: 'private-stage', name: 'sample', version: '2.1.0', description: 'Preview only', commands: [{ id: 'lookup' }] }
const detailUrl = 'https://hub.example.org/adapterhub/sites/sample'
const receipt = { name: preview.name, version: preview.version, userid: 'publisher', detailUrl, token: 'private-token' }
const savedGlobals = new Map()
let dom, server, Publisher, createRoot, root, published, returnedReceipt

before(async () => {
  dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' })
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true, fetch: globalThis.fetch })) {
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
  let listener
  const pending = Promise.withResolvers()
  returnedReceipt = receipt
  window.electronAPI = {
    onAdapterHubPublishConfirmation(fn) { listener = fn; return () => { listener = null } },
    publishAdapterHubWithSession(uploadId) {
      listener({ uploadId, confirmationId: 'once', userid: receipt.userid, name: preview.name, version: preview.version })
      return pending.promise
    },
    async respondAdapterHubPublishConfirmation() { pending.resolve(returnedReceipt); return true },
    cancelAdapterHubSessionPublish: mock.fn(async () => true),
    openExternal: mock.fn(async () => {}),
  }
  globalThis.fetch = async (_url, { method }) => {
    assert.equal(method, 'DELETE') // Preview cleanup, never a network call to the returned detail URL.
    return new Response(null, { status: 204 })
  }
  root = createRoot(document.getElementById('root'))
  published = mock.fn()
})
afterEach(async () => { await act(async () => root.unmount()) })

const renderPreview = (source = { preview }) => act(async () => root.render(React.createElement(Publisher, { source, onPublished: published, onClose() {} })))
const link = () => document.querySelector('dialog a[href]')

test('command preview starts collapsed and expands to code blocks with separate descriptions', async () => {
  await renderPreview({ preview: { ...preview, commands: [{ id: 'lookup', description: 'Find an item' }, { id: 'list', description: 'List items' }] } })
  const section = document.querySelector('[aria-label="命令预览"]')
  assert.equal(section.tagName, 'DETAILS')
  assert.equal(section.open, false)
  const toggle = section.querySelector('summary')
  assert.match(toggle.textContent, /命令预览.*2 条/)
  await act(async () => toggle.click())
  assert.equal(section.open, true)
  assert.deepEqual([...section.querySelectorAll('pre > code')].map(el => el.textContent), ['webcli call sample.lookup', 'webcli call sample.list'])
  assert.deepEqual([...section.querySelectorAll('li > p')].map(el => el.textContent), ['Find an item', 'List items'])
  assert.equal(published.mock.callCount(), 0)
})
async function publish() {
  await renderPreview()
  assert.equal(link(), null)
  assert.match(document.querySelector('dl').textContent, /Preview only/)
  const click = label => act(async () => [...document.querySelectorAll('dialog button')].find(el => el.textContent === label).click())
  if (window.electronAPI) await click('下一步')
  await click('确认发布')
  assert.equal(published.mock.callCount(), 1)
  assert.equal(document.querySelector('dialog dl'), null)
  assert.equal(document.activeElement, document.querySelector('dialog h2'))
  assert.doesNotMatch(document.querySelector('dialog').innerHTML, /Preview only|private-stage|private-token/)
}

test('Passport receipt displays the actual detail address and opens only that address in the system browser', async () => {
  await publish()
  assert.equal(link().textContent, detailUrl)
  assert.equal(link().href, detailUrl)
  assert.equal(window.electronAPI.openExternal.mock.callCount(), 0)
  const { publishedAdapterUser } = await server.ssrLoadModule('/src/utils/adapter-publish-attribution.js')
  assert.equal(publishedAdapterUser(preview.name, preview.version), receipt.userid)
  assert.equal(publishedAdapterUser(preview.name, '0.0.1'), undefined)
  const event = new window.MouseEvent('click', { bubbles: true, cancelable: true })
  await act(async () => link().dispatchEvent(event))
  assert.equal(event.defaultPrevented, true)
  assert.deepEqual(window.electronAPI.openExternal.mock.calls.map(call => call.arguments), [[detailUrl]])
})

test('device upload including an existing version uses a no-referrer browser link without Electron', async () => {
  delete window.electronAPI
  const httpDetail = 'http://localhost:3000/sites/sample'
  globalThis.fetch = async (url, { method = 'GET' }) => {
    const path = new URL(url).pathname
    if (method === 'GET' && path === '/adapter-hub/publisher') return Response.json({ available: true, userid: 'publisher' })
    if (method === 'POST' && path === '/adapter-hub/publisher/upload') return Response.json({ ...receipt, duplicate: true, detailUrl: httpDetail })
    assert.equal(method, 'DELETE')
    return new Response(null, { status: 204 })
  }
  await publish()
  assert.match(document.querySelector('[role="status"]').textContent, /该版本已存在/)
  assert.equal(link().href, httpDetail)
  assert.equal(link().textContent, httpDetail)
  assert.equal(link().target, '_blank')
  assert.ok(link().relList.contains('noreferrer') && link().relList.contains('noopener'))
})

test('a duplicate receipt does not claim the original release for the current account', async () => {
  const { rememberPublishedAdapter, publishedAdapterUser } = await server.ssrLoadModule('/src/utils/adapter-publish-attribution.js')
  const first = { name: 'fixture-attribution', version: '1.0.0', userid: 'fixture-original' }
  rememberPublishedAdapter(first)
  rememberPublishedAdapter({ ...first, userid: 'fixture-current', duplicate: true })
  assert.equal(publishedAdapterUser(first.name, first.version), 'fixture-original')
  assert.equal(publishedAdapterUser(first.name, '2.0.0'), undefined)
})

for (const [label, unsafeUrl] of Object.entries({ absent: undefined, malformed: 'invalid', relative: '/sites/sample',
  script: 'javascript:alert(1)', file: 'file:///private-token', credentials: 'https://user:private-token@hub.example.org/sites/sample',
  query: `${detailUrl}?access_token=private-token`, hash: `${detailUrl}#private-token` })) {
  test(`a confirmed publication with a ${label} address never offers an unsafe or invented link`, async () => {
    returnedReceipt = { ...receipt, detailUrl: unsafeUrl }
    await publish()
    assert.match(document.querySelector('[role="status"]').textContent, /上传成功/)
    assert.match(document.body.textContent, /未收到可用的详情链接/)
    assert.equal(link(), null)
    assert.equal(window.electronAPI.openExternal.mock.callCount(), 0)
  })
}

test('external-open failure retains the copyable URL and allows retry without republishing or exposing diagnostics', async () => {
  await publish()
  const open = window.electronAPI.openExternal
  open.mock.mockImplementationOnce(async () => { throw new Error('private-token') })
  await act(async () => link().click())
  assert.match(document.querySelector('[role="alert"]').textContent, /请复制上方链接/)
  assert.doesNotMatch(document.body.textContent, /private-token/)
  assert.equal(link().textContent, detailUrl)
  await act(async () => link().click())
  assert.equal(document.querySelector('[role="alert"]'), null)
  assert.equal(open.mock.callCount(), 2)
  assert.equal(published.mock.callCount(), 1)
})

test('replacing the source discards the old link and ignores its late browser error', async () => {
  const opening = Promise.withResolvers()
  window.electronAPI.openExternal = () => opening.promise
  await publish()
  await act(async () => link().click())
  await renderPreview({ preview: { ...preview, name: 'next', upload_id: 'next-stage' } })
  await act(async () => opening.reject(new Error('private-token')))
  assert.equal(link(), null)
  assert.equal(document.querySelector('[role="alert"]'), null)
  assert.doesNotMatch(document.body.textContent, /上传成功/)
})
