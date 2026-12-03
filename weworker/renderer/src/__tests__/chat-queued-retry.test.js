import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

const workId = 'queue-retry-fixture'
const text = '示例原文\n'.repeat(7625) + '最后一行'
const attachment = { path: 'C:/fixtures/story.txt', name: 'story.txt' }

test('an idle queue shows the send error and immediately retries the complete long message', async t => {
  const dom = new JSDOM('<div id="test"></div>', { url: 'http://localhost/', pretendToBeVisual: true })
  const globals = new Map()
  for (const [name, value] of Object.entries({
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    localStorage: dom.window.localStorage, HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element, Node: dom.window.Node, ShadowRoot: dom.window.ShadowRoot,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    ResizeObserver: class { observe() {} disconnect() {} }, IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  }
  dom.window.HTMLElement.prototype.scrollIntoView = () => {}
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
  let root, server
  t.after(async () => {
    if (root) await act(() => root.unmount())
    await server?.close()
    dom.window.close()
    for (const [name, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete globalThis[name]
    }
  })

  const staged = new Map()
  const submitted = []
  let ready = false
  let attempts = 0
  let stops = 0
  window.electronAPI = {
    platform: 'win32',
    async stageChatRequest(id, body) {
      assert.equal(id, workId)
      const ref = randomUUID()
      staged.set(ref, JSON.parse(body))
      return ref
    },
    async releaseChatRequest(id, ref) {
      assert.equal(id, workId)
      staged.delete(ref)
    },
  }
  const prior = { id: 'prior-reply', role: 'assistant', content: [{ type: 'text', text: 'Previous reply' }] }
  t.mock.method(console, 'error', (...args) => {
    if (!String(args[0]).includes('后端连接失败 net-error')) throw new Error(args.join(' '))
  })
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const path = new URL(url).pathname
    if (path === '/background-chat-runs') return Response.json([])
    if (path === `/works/${workId}`) return Response.json({ messages: [prior] })
    if (path.endsWith('/warmup')) return Response.json({})
    if (path === `/works/${workId}/chat/stop`) { stops++; return Response.json({ status: 'idle' }) }
    if (path !== `/works/${workId}/chat`) throw new Error(`Unexpected request: ${path}`)
    attempts++
    const envelope = JSON.parse(options.body)
    assert.deepEqual(Object.keys(envelope), ['chatRequestRef'])
    assert.ok(Buffer.byteLength(options.body, 'utf8') < 2048)
    if (!ready) throw new TypeError('Failed to fetch')
    const payload = staged.get(envelope.chatRequestRef)
    assert.ok(payload, 'The reference must be available when the backend receives it')
    submitted.push(payload)
    const saved = { id: 'saved-long-message', role: 'user', content: [{ type: 'text', text: payload.message }] }
    return new Response(`data: ${JSON.stringify({ type: 'user_message_saved', message: saved })}\n\ndata: [DONE]\n\n`, {
      headers: { 'Content-Type': 'text/event-stream' },
    })
  })

  const { createRoot } = await import('react-dom/client')
  server = await createServer({
    configFile: false, root: fileURLToPath(new URL('../../', import.meta.url)),
    define: { __BUILD_DEPLOYMENT_CONFIG__: '{}' }, appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  })
  const { default: ChatView } = await server.ssrLoadModule('/src/components/chat/ChatView.jsx')
  const { useWorksStore } = await server.ssrLoadModule('/src/store/works.js')
  const { useSettingsStore } = await server.ssrLoadModule('/src/store/settings.js')
  const { useChatDraftStore } = await server.ssrLoadModule('/src/store/chat-drafts.js')
  const { useConversationModelsStore } = await server.ssrLoadModule('/src/store/conversation-models.js')
  const { getMessageQueue } = await server.ssrLoadModule('/src/store/message-queue.js')
  useWorksStore.setState({ messages: { [workId]: [prior] } })
  useSettingsStore.setState({ loaded: true })
  const scope = `work:${workId}`
  useConversationModelsStore.setState({ selections: { [scope]: { provider: 'custom', model: 'fixture-model', thinking_effort: 'off' } } })
  useChatDraftStore.setState({ drafts: { [scope]: { text, attachments: [attachment] } } })
  const host = document.getElementById('test')
  root = createRoot(host)
  await act(() => root.render(React.createElement(ChatView, { workId, embedded: true })))

  const send = host.querySelector('button[aria-label="发送消息"]')
  assert.ok(send && !send.disabled)
  await act(() => send.click())
  const queue = getMessageQueue(workId)
  assert.equal(queue.snapshot().running, false)
  assert.equal(useWorksStore.getState().streamingWorkIds.has(workId), false)
  assert.deepEqual(useWorksStore.getState().messages[workId], [prior])
  assert.match(host.querySelector('.message-queue__notice').textContent, /无法连接 WeWorker 后端/)
  assert.equal(queue.snapshot().items[0].text, text)
  assert.deepEqual(queue.snapshot().items[0].files, [attachment])
  assert.equal(attempts, 1)
  assert.equal(staged.size, 0)

  const sendNow = host.querySelector('button[aria-label="立即发送第 1 条消息"]')
  assert.ok(sendNow && !sendNow.disabled)
  ready = true
  await act(() => sendNow.click())
  assert.equal(attempts, 2)
  assert.equal(stops, 0)
  assert.equal(submitted.length, 1)
  assert.equal(submitted[0].message, text)
  assert.deepEqual(submitted[0].attachments, [attachment])
  assert.equal(staged.size, 0)
  assert.equal(queue.snapshot().items.length, 0)
  assert.equal(queue.snapshot().pausedReason, null)
  assert.equal(host.querySelector('.message-queue'), null)
  assert.deepEqual(useWorksStore.getState().messages[workId].filter(message => message.role === 'user').map(message => message.id), ['saved-long-message'])
})
