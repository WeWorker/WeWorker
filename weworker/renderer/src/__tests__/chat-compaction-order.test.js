import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let server, MessageList

before(async () => {
  server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL('../../', import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
  })
  MessageList = (await server.ssrLoadModule('/src/components/chat/MessageList.jsx')).default
})

after(async () => { await server?.close() })

function render(t, { compactionStatus, streaming = true, content = [] } = {}) {
  const messages = [
    { id: 'question', role: 'user', content: [{ type: 'text', text: 'Continue' }] },
    { id: 'reply', role: 'assistant', content },
  ]
  const dom = new JSDOM(renderToStaticMarkup(React.createElement(MessageList, { messages, streaming, compactionStatus })))
  t.after(() => dom.window.close())
  return dom.window.document
}

for (const content of [[], [{ type: 'text', text: 'Partial reply' }]]) {
  test(`puts completed compaction before the working indicator with ${content.length ? 'partial' : 'empty'} reply content`, t => {
    const document = render(t, { compactionStatus: 'completed', content })
    const divider = document.querySelector('[data-conversation-compaction-status="completed"]')
    assert.equal(divider.textContent.trim(), '上下文已压缩')
    assert.ok(divider.nextElementSibling?.matches('.working-indicator'))
    assert.equal(document.querySelectorAll('.working-indicator').length, 1)
    if (content.length) assert.equal(document.querySelector('.message-bubble--assistant').textContent.trim(), 'Partial reply')
  })
}

test('shows the compaction indicator alone while compressing', t => {
  const document = render(t, { compactionStatus: 'compacting' })
  assert.ok(document.querySelector('[data-conversation-compaction-status="compacting"] .conversation-compaction-status__shimmer'))
  assert.equal(document.querySelector('.working-indicator'), null)
})

test('shows one working indicator when streaming without compaction', t => {
  const document = render(t)
  assert.equal(document.querySelector('[data-conversation-compaction-status]'), null)
  assert.equal(document.querySelectorAll('.working-indicator').length, 1)
})

test('keeps the completed divider visible without a working indicator once streaming ends', t => {
  const document = render(t, { compactionStatus: 'completed', streaming: false })
  assert.ok(document.querySelector('[data-conversation-compaction-status="completed"]'))
  assert.equal(document.querySelector('.working-indicator'), null)
})
