import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

test('sidebar New Bot creates separate visible drafts and restores the original wizard progress', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost', pretendToBeVisual: true })
  const { window } = dom
  window.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })
  const globals = { window, document: window.document, localStorage: window.localStorage,
    Element: window.Element, HTMLElement: window.HTMLElement, SVGElement: window.SVGElement, ShadowRoot: window.ShadowRoot,
    getComputedStyle: window.getComputedStyle.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  }
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  let server, root
  try {
    server = await createServer({ root: fileURLToPath(new URL('../../', import.meta.url)), configFile: false,
      define: { __BUILD_DEPLOYMENT_CONFIG__: '{}' }, server: { middlewareMode: true, hmr: false, ws: false, watch: null },
      optimizeDeps: { noDiscovery: true, include: [] }, appType: 'custom' })
    const { default: Page } = await server.ssrLoadModule('/src/components/dedicated-agents/DedicatedAgentsPage.jsx')
    const { useSitesStore } = await server.ssrLoadModule('/src/store/sites.js')
    const { useDedicatedAgentsStore } = await server.ssrLoadModule('/src/store/dedicated-agents.js')
    useSitesStore.setState({ sites: [{ id: 'example', name: '示例网站', enabled: true }] })
    useDedicatedAgentsStore.setState({ loaded: true, loadAgents: async () => [] })
    const { createRoot } = await import('react-dom/client')
    root = createRoot(document.getElementById('root'))
    await act(async () => root.render(React.createElement(Page, { sidebarWidth: 260 })))

    const sidebar = document.querySelector('.dedicated-agents-sidebar')
    const rows = () => [...sidebar.querySelectorAll('[role="button"]')]
    const button = (scope, text) => [...scope.querySelectorAll('button')].find(el => el.textContent.includes(text))
    const newBot = button(sidebar, '新建WeWorker Bot')
    const custom = () => button(document, '自定义创建')
    const site = () => document.querySelector('[role="option"]')
    const click = async el => { assert.ok(el, 'expected a clickable element'); await act(async () => el.click()) }
    const current = () => rows().find(row => row.getAttribute('aria-current') === 'true')

    // The automatic landing draft becomes a real work in progress via the wizard.
    await click(custom())
    await click(site())
    assert.equal(site().getAttribute('aria-selected'), 'true')
    const original = current()
    assert.match(original.textContent, /示例网站助手/)
    assert.equal(rows().length, 1)

    await click(newBot)
    assert.equal(rows().length, 2, 'an explicit blank draft must immediately appear alongside the original')
    const second = current()
    assert.ok(second && second !== original)
    assert.match(second.textContent, /配置中/)
    assert.ok(custom(), 'new draft opens at the creation mode chooser')

    await click(original)
    assert.equal(current(), original)
    assert.equal(site().getAttribute('aria-selected'), 'true', 'original site selection survived the switch')
    await click(second)
    assert.ok(custom(), 'second draft did not inherit the first draft’s progress')

    // Even when the active explicit draft is still untouched, New means another draft.
    await click(newBot)
    assert.equal(rows().length, 3)
    const third = current()
    assert.ok(third && third !== original && third !== second)
    assert.ok(rows().includes(original) && rows().includes(second))
    assert.ok(rows().every(row => row.textContent.includes('配置中')))
    await click(custom())
    assert.equal(site().getAttribute('aria-selected'), 'false')
    await click(second)
    assert.ok(custom(), 'editing the third draft did not advance the second')
  } finally {
    if (root) await act(async () => root.unmount())
    await server?.close()
    window.close()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
})
