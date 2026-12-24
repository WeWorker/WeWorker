import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

async function mountNotice(t) {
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
  return { calls, event, scope, onEvent, finishRefresh: result => finishRefresh(result) }
}

test('the shared dialog actions still control the scoped QR login', async (t) => {
  const { calls, event, scope, onEvent, finishRefresh } = await mountNotice(t)
  await act(async () => onEvent(event))
  const card = document.querySelector('.weworker-dialog.site-login-notice')
  const buttons = [...card.querySelectorAll('footer button[data-app-button="action"]')]
  assert.deepEqual(buttons.map(button => button.textContent), ['刷新二维码', '显示浏览器', '取消登录'])
  assert.match(card.querySelector('img.is-qr').getAttribute('src'), /[?&]v=1$/)
  const imageEvent = type => act(async () => card.querySelector('img').dispatchEvent(new window.Event(type)))
  await imageEvent('load')
  assert.equal(card.querySelector('img').hidden, false)
  await act(async () => buttons[0].click())
  assert.equal(buttons[0].disabled, true)
  assert.ok(card.querySelector('.site-login-notice__image-loading'))
  assert.equal(card.querySelector('img').hidden, true)
  assert.equal(card.querySelector('img').getAttribute('alt'), '示例站点 登录二维码')
  await act(async () => onEvent({ ...event, qr: { available: true }, screenshot: 'full-login-page.jpg' }))
  assert.equal(card.querySelector('img'), null)
  assert.equal(buttons[0].disabled, true)
  await act(async () => finishRefresh({ refreshed: true }))
  assert.ok(card.querySelector('.site-login-notice__spinner'))
  assert.equal(card.querySelector('img'), null)
  await act(async () => onEvent({ ...event, qr: { ...event.qr, imageVersion: 2 } }))
  assert.ok(card.querySelector('.site-login-notice__spinner'))
  await imageEvent('load')
  assert.equal(buttons[0].disabled, false)
  assert.match(card.querySelector('img').getAttribute('src'), /[?&]v=2$/)
  assert.equal(card.querySelector('.site-login-notice__image-loading'), null)
  assert.equal(card.querySelector('[role="alert"]'), null)
  await act(async () => buttons[0].click())
  assert.ok(card.querySelector('.site-login-notice__spinner'))
  await act(async () => finishRefresh({ refreshed: false, reason: 'QR_UNCHANGED' }))
  assert.match(card.querySelector('[role="alert"]').textContent, /二维码未变化/)
  assert.equal(card.querySelector('.site-login-notice__image-loading'), null)
  assert.equal(card.querySelector('img').hidden, false)
  assert.equal(buttons[0].disabled, false)
  // A successful IPC reply must not expose the previous QR while the new event is in flight.
  await act(async () => buttons[0].click())
  await act(async () => finishRefresh({ refreshed: true }))
  assert.equal(card.querySelector('img').hidden, true)
  assert.ok(card.querySelector('.site-login-notice__spinner'))
  await act(async () => onEvent({ ...event, qr: { ...event.qr, imageVersion: 3 } }))
  await imageEvent('error')
  assert.match(card.querySelector('[role="alert"]').textContent, /未能获取二维码/)
  assert.equal(card.querySelector('img').hidden, true)
  await act(async () => buttons[0].click())
  await act(async () => onEvent({ ...event, qr: { ...event.qr, imageVersion: 4 } }))
  await imageEvent('load')
  assert.equal(card.querySelector('img').hidden, true)
  await act(async () => finishRefresh({ refreshed: true }))
  assert.equal(card.querySelector('img').hidden, false)
  assert.equal(card.querySelector('[role="alert"]'), null)
  await act(async () => buttons[1].click())
  await act(async () => buttons[2].click())
  assert.deepEqual(calls, [...Array(4).fill(['refresh_qr', scope]), ['show_login', scope], ['cancel', scope]])
  assert.equal(document.querySelector('.site-login-notice'), null)
})

test('QR login keeps loading without showing the page preview while the QR is pending', async t => {
  const { event, onEvent } = await mountNotice(t)
  const send = patch => act(async () => onEvent({ ...event, ...patch }))
  await send({ qr: { available: true }, screenshot: 'fixture-page.jpg', screenshotVersion: 1 })
  const card = document.querySelector('.site-login-notice')
  const image = () => card.querySelector('img')
  const loading = () => Boolean(card.querySelector('.site-login-notice__spinner'))
  const loaded = () => act(async () => image().dispatchEvent(new window.Event('load')))
  assert.equal(image(), null)
  assert.equal(loading(), true)

  await send({ screenshot: 'fixture-page.jpg', screenshotVersion: 1 })
  await loaded()
  assert.equal(image().hidden, false)
  assert.equal(loading(), false)

  // A later server update has detected the QR but has not extracted its image
  // yet. Keep the loading state; do not fall back to the full login page.
  await send({ qr: { available: true }, screenshot: 'fixture-page.jpg', screenshotVersion: 2 })
  assert.equal(image(), null)
  assert.equal(loading(), true)
  assert.equal(card.querySelector('.site-login-notice__image-wrap').getAttribute('aria-busy'), 'true')

  await send({ qr: { available: true, image: 'fixture.png', imageVersion: 2 }, screenshotVersion: 2 })
  assert.equal(loading(), true)
  await loaded()
  assert.equal(loading(), false)
  assert.equal(image().hidden, false)
  assert.match(image().getAttribute('src'), /[?&]v=2$/)
  assert.equal(image().getAttribute('alt'), '示例站点 登录二维码')
})
