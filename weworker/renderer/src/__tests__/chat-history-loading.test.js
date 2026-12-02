import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let server, store, ChatView, dom, createRoot
before(async () => {
  dom = new JSDOM('<div id="chat"></div>', { url: 'http://localhost', pretendToBeVisual: true })
  dom.window.HTMLElement.prototype.scrollIntoView = () => {}
  Object.assign(globalThis, {
    ShadowRoot: dom.window.ShadowRoot, window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage,
    IntersectionObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { observe() {} disconnect() {} }, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  })
  ;({ createRoot } = await import('react-dom/client'))
  server = await createServer({
    configFile: false, root: fileURLToPath(new URL('../../', import.meta.url)),
    server: { middlewareMode: true }, optimizeDeps: { noDiscovery: true }, appType: 'custom',
  })
  store = (await server.ssrLoadModule('/src/store/works.js')).useWorksStore
  ChatView = (await server.ssrLoadModule('/src/components/chat/ChatView.jsx')).default
})
after(async () => {
  await server?.close()
  dom.window.close()
  for (const key of ['IntersectionObserver', 'ShadowRoot', 'window', 'document', 'localStorage', 'ResizeObserver', 'IS_REACT_ACT_ENVIRONMENT', 'requestAnimationFrame', 'cancelAnimationFrame']) delete globalThis[key]
})

test('cold, cached and confirmed-empty chats render the correct first frame', async t => {
  const host = document.getElementById('chat')
  const root = createRoot(host)
  t.after(async () => { await act(async () => root.unmount()) })
  const initialLoad = store.getState().loadChatHistory
  t.after(() => store.setState({ loadChatHistory: initialLoad }))
  t.mock.method(globalThis, 'fetch', async () => Response.json({}))
  store.setState({
    loadChatHistory: async () => true,
    messages: { cached: [{ id: '1', role: 'user', content: [{ type: 'text', text: 'cached-history' }] }], empty: [] },
  })
  async function render(workId) {
    await act(async () => {
      store.setState({ activeWorkId: workId })
      root.render(React.createElement(ChatView, { key: workId, workId, renderEmpty: () => 'welcome-marker' }))
    })
  }
  await render('cold')
  assert.ok(host.querySelector('.chat-history-skeleton'))
  assert.doesNotMatch(host.textContent, /welcome-marker/)
  await render('cached')
  assert.match(host.textContent, /cached-history/)
  assert.equal(host.querySelector('.chat-history-skeleton'), null)
  await act(async () => store.setState({ loadChatHistory: async () => false }))
  await render('failed')
  assert.match(host.textContent, /历史消息加载失败/)
  await act(async () => store.setState({ loadChatHistory: async id => {
    store.setState(state => ({ messages: { ...state.messages, [id]: [] } }))
    return true
  } }))
  await act(async () => host.querySelector('.chat-history-placeholder button').click())
  assert.match(host.textContent, /welcome-marker/)
  await render('empty')
  assert.match(host.textContent, /welcome-marker/)
})

test('slow A cannot replace B and duplicate loads share a request', async t => {
  const a = Promise.withResolvers()
  const sync = Promise.withResolvers()
  const calls = []
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url.split('/').pop())
    return url.endsWith('/A') ? a.promise : Response.json({ messages: [{ id: 'saved-B' }] })
  })
  store.setState({ messages: {}, syncBackgroundChatRuns: () => sync.promise })
  const { selectWork, loadChatHistory } = store.getState()
  await selectWork('A')
  const first = loadChatHistory('A')
  assert.equal(first, loadChatHistory('A'))
  await selectWork('B')
  const second = loadChatHistory('B')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(store.getState().messages.B, [{ id: 'saved-B' }])
  a.resolve(Response.json({ messages: [{ id: 'saved-A' }] }))
  sync.resolve()
  await Promise.all([first, second])
  assert.deepEqual(calls, ['A', 'B'])
  assert.equal(store.getState().activeWorkId, 'B')
  assert.deepEqual(store.getState().messages.B, [{ id: 'saved-B' }])
})

test('failed history can retry and stale history cannot replace a local turn', async t => {
  const pending = Promise.withResolvers()
  const results = [new Response('', { status: 503 }), Response.json({ messages: [] }), pending.promise]
  t.mock.method(globalThis, 'fetch', () => results.shift())
  t.mock.method(console, 'error', () => {})
  store.setState({ messages: {}, syncBackgroundChatRuns: async () => {} })
  const { loadChatHistory } = store.getState()
  assert.equal(await loadChatHistory('A'), false)
  assert.equal(store.getState().messages.A, undefined)
  assert.equal(await loadChatHistory('A'), true)
  assert.deepEqual(store.getState().messages.A, [])
  const reload = loadChatHistory('A')
  store.setState({ messages: { A: [{ id: 'local' }] } })
  pending.resolve(Response.json({ messages: [] }))
  await reload
  assert.deepEqual(store.getState().messages.A, [{ id: 'local' }])
})
