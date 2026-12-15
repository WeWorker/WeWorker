import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

test('the shared dialog actions still control the scoped QR login', async (t) => {
  const dom = new JSDOM('<div id="root"></div>')
  const previous = new Map()
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.window.document, ShadowRoot: dom.window.ShadowRoot,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  let root, server
  t.after(async () => {
    if (root) await act(async () => root.unmount())
    await server?.close()
    dom.window.close()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  })

  const { createRoot } = await import('react-dom/client')
  server = await createServer({
    configFile: false, root: fileURLToPath(new URL('../../', import.meta.url)),
    appType: 'custom', optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  })
  const { default: SiteLoginNotice } = await server.ssrLoadModule('/src/components/site-login/SiteLoginNotice.jsx')
  const calls = []
  let onEvent, finishRefresh
  window.electronAPI = {
    onSiteAuthEvent(listener) { onEvent = listener },
    async siteAuthControl(action, payload) {
      calls.push([action, payload])
      if (action === 'refresh_qr') return new Promise(resolve => { finishRefresh = resolve })
    },
  }
  const scope = { site: 'example.com', contextId: 'fixture' }
  const event = { ...scope, name: '示例站点', status: 'waiting_user', qr: { available: true, image: 'fixture.png', imageVersion: 1 } }
  root = createRoot(document.getElementById('root'))
  await act(async () => root.render(React.createElement(SiteLoginNotice)))
  await act(async () => onEvent(event))
  const card = document.querySelector('.weworker-dialog.site-login-notice')
  const buttons = [...card.querySelectorAll('footer button[data-app-button="action"]')]
  assert.deepEqual(buttons.map(button => button.textContent), ['刷新二维码', '显示浏览器', '取消登录'])
  assert.match(card.querySelector('img.is-qr').getAttribute('src'), /[?&]v=1$/)
  await act(async () => buttons[0].click())
  assert.equal(buttons[0].disabled, true)
  await act(async () => onEvent({ ...event, qr: { ...event.qr, imageVersion: 2 } }))
  assert.equal(buttons[0].disabled, true)
  await act(async () => finishRefresh({ refreshed: true }))
  assert.equal(buttons[0].disabled, false)
  assert.match(card.querySelector('img').getAttribute('src'), /[?&]v=2$/)
  assert.equal(card.querySelector('[role="alert"]'), null)
  await act(async () => buttons[0].click())
  await act(async () => finishRefresh({ refreshed: false, reason: 'QR_UNCHANGED' }))
  assert.match(card.querySelector('[role="alert"]').textContent, /二维码未变化/)
  assert.equal(buttons[0].disabled, false)
  await act(async () => buttons[1].click())
  await act(async () => buttons[2].click())
  assert.deepEqual(calls, [['refresh_qr', scope], ['refresh_qr', scope], ['show_login', scope], ['cancel', scope]])
  assert.equal(document.querySelector('.site-login-notice'), null)
})
