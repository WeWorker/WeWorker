import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'

test('DeepSeek uses the saved key to fetch models and saves the selected model before continuing', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost', pretendToBeVisual: true })
  const globals = { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element, Node: dom.window.Node, ShadowRoot: dom.window.ShadowRoot,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    ResizeObserver: class { observe() {} disconnect() {} },
  }
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, writable: true, configurable: true })
  const originalFetch = globalThis.fetch
  const calls = []
  let server, root
  try {
    server = await createServer({ configFile: false, root: fileURLToPath(new URL('../../', import.meta.url)),
      define: { __BUILD_DEPLOYMENT_CONFIG__: '{}' },
      server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true, include: [] }, appType: 'custom' })
    const { default: InitialSetup } = await server.ssrLoadModule('/src/components/onboarding/InitialSetup.jsx')
    const { useSettingsStore } = await server.ssrLoadModule('/src/store/settings.js')
    useSettingsStore.setState({ providers: { deepseek: { has_key: true, model: 'stale-model' } },
      saveProvider: async (provider, patch) => calls.push({ provider, ...patch }) })
    globalThis.fetch = async (url, options) => {
      assert.equal(new URL(url).pathname, '/settings/provider/models')
      calls.push(JSON.parse(options.body))
      return Response.json({ source: 'remote', models: ['deepseek-fixture-one', 'deepseek-fixture-two'] })
    }
    const { createRoot } = await import('react-dom/client')
    root = createRoot(document.getElementById('root'))
    await act(async () => root.render(React.createElement(InitialSetup, { onComplete: async provider => calls.push({ complete: provider }) })))
    assert.deepEqual(calls, [])
    const select = name => document.querySelector(`button[aria-label="${name}"]`)
    const option = name => [...document.querySelectorAll('[role="option"]')].find(item => item.textContent.includes(name))
    await act(async () => select('选择模型配置').click())
    await act(async () => option('DeepSeek').click())
    assert.match(select('选择模型').textContent, /deepseek-fixture-one/)
    await act(async () => select('选择模型').click())
    await act(async () => option('deepseek-fixture-two').click())
    const next = [...document.querySelectorAll('button')].find(item => item.textContent === '下一步')
    await act(async () => next.click())
    assert.deepEqual(calls, [{ provider: 'deepseek' }, { provider: 'deepseek', model: 'deepseek-fixture-two' }, { complete: 'deepseek' }])
  } finally {
    if (root) await act(async () => root.unmount())
    await server?.close()
    globalThis.fetch = originalFetch
    dom.window.close()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
})

test('first launch appends and labels imported configurations without replacing presets', async () => {
  const server = await createServer({ configFile: false, root: fileURLToPath(new URL('../../', import.meta.url)),
    define: { __BUILD_DEPLOYMENT_CONFIG__: '{}' },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true, include: [] }, appType: 'custom' })
  try {
    const { providerOptions } = await server.ssrLoadModule('/src/components/onboarding/InitialSetup.jsx')
    const presets = providerOptions({})
    assert.ok(presets.some(option => option.value === 'builtin'))
    const options = providerOptions({
      'detected-ready': { external_source_id: 'fixture-a', has_key: true, base_url: 'https://example.com', name: 'Fixture app', model: 'fixture-model' },
      'detected-incomplete': { external_source_id: 'fixture-b', has_key: true, base_url: 'https://example.org', name: 'Incomplete' },
      'manual-config': { name: 'Manual', has_key: true, model: 'manual-model' },
    })
    assert.deepEqual(options.slice(0, presets.length), presets)
    assert.deepEqual(options.slice(presets.length), [
      { value: 'detected-ready', label: 'Fixture app（本地识别）', description: 'fixture-model', disabled: false, discovered: true },
      { value: 'detected-incomplete', label: 'Incomplete（本地识别）', description: '未识别到模型名称', disabled: true, discovered: true },
    ])
  } finally {
    await server.close()
  }
})
