import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom
let server
let MessageItem
let createRoot

const actionHref = `weworker-action://send?text=${encodeURIComponent('查看条目 24122689 的详情')}`

before(async () => {
  dom = new JSDOM('<div id="test"></div>', { url: 'http://localhost', pretendToBeVisual: true })
  for (const name of ['window', 'document', 'MouseEvent']) globalThis[name] = name === 'window' ? dom.window : dom.window[name]
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window)
  globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window)
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator })
  ;({ createRoot } = await import('react-dom/client'))
  server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL('../../', import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: 'custom',
  })
  MessageItem = (await server.ssrLoadModule('/src/components/chat/MessageItem.jsx')).default
})

after(async () => {
  await server?.close()
  dom?.window.close()
  for (const name of ['window', 'document', 'MouseEvent', 'navigator', 'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT']) {
    delete globalThis[name]
  }
})

async function mount(t, text, props = {}) {
  const root = createRoot(document.getElementById('test'))
  t.after(async () => act(async () => root.unmount()))
  await act(async () => root.render(React.createElement(MessageItem, {
    message: { id: 'example', role: 'assistant', content: [{ type: 'text', text }] },
    ...props,
  })))
  return root
}

test('action cell renders a button and sends the encoded message through onQuickAction', async (t) => {
  const actions = []
  await mount(t, [
    '| 条目编号 | 标题 | 操作 |',
    '| --- | --- | --- |',
    `| 24122689 | 示例条目 | [查看详情](${actionHref}) |`,
  ].join('\n'), { onQuickAction: action => actions.push(action) })

  const button = document.querySelector('button.chat-markdown__action')
  assert.ok(button, 'action link must render as a button')
  assert.equal(button.textContent, '查看详情')
  assert.equal(document.querySelector('table a'), null)

  await act(async () => {
    button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, button: 0 }))
  })
  assert.deepEqual(actions, [{ type: 'send', text: '查看条目 24122689 的详情' }])
})

test('ordinary links stay anchors and unsafe links never become action buttons', async (t) => {
  const actions = []
  await mount(t, [
    '[示例](https://example.com/docs)',
    '[脚本](javascript:alert(1))',
  ].join('\n\n'), { onQuickAction: action => actions.push(action) })

  assert.equal(document.querySelector('button.chat-markdown__action'), null)
  const anchor = document.querySelector('a')
  assert.equal(anchor?.getAttribute('href'), 'https://example.com/docs')
  assert.deepEqual(actions, [])
})
