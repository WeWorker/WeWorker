import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

// Public build-shaped templates, independent of the flavor installed on the test machine.
const templates = [
  { id: 'builtin', name: '免费模型（办公VDI）', builtin: true, fixedModel: true, defaultModel: 'example-builtin' },
  { id: 'glm', name: '智谱 GLM', fixed: true }, { id: 'deepseek', name: 'DeepSeek', fixed: true },
  { id: 'example-account', name: 'Example desktop account', fixed: true, desktopAccount: true },
  { id: 'custom', name: '自定义' },
].map(p => ({ weworker: {}, models: [], defaultModel: '', ...p }))
const A = 'example-a', B = 'example-b', draftKey = 'site/example/instruction/model'
const catalog = { [A]: ['example-a1', 'example-a2'], [B]: ['example-b1'], glm: ['glm-example', 'glm-example-next'], deepseek: ['deepseek-example'] }
const selection = (provider, model, extra) => ({ provider, model, thinking_effort: 'off', ...extra })
const providerButton = 'button[aria-label="模型供应商选择"]', modelButton = 'button[aria-label="模型选择"]'
const resolvePath = '/settings/exploration-model/resolve', checkPath = '/settings/exploration-model/check'
const modelsPath = '/settings/provider/models', recordPath = '/api/website-exploration/explorations/example/model'
let dom, server, createRoot, Workshop, Chat, settings, workshop, chat, buildChatProviderOptions
const globals = new Map(), originalFetch = globalThis.fetch
before(async () => {
  dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost', pretendToBeVisual: true })
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document,
    HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, ShadowRoot: dom.window.ShadowRoot,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: callback => setTimeout(callback, 0), cancelAnimationFrame: clearTimeout,
    ResizeObserver: class { observe() {} disconnect() {} },
  })) {
    globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  server = await createServer({ configFile: false, root: fileURLToPath(new URL('../../', import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true, include: [] }, appType: 'custom',
    define: { __BUILD_PROVIDERS__: JSON.stringify(templates), __BUILD_DEFAULT_PROVIDER__: JSON.stringify('glm') } })
  ;({ createRoot } = await import('react-dom/client'))
  Workshop = (await server.ssrLoadModule('/src/components/website-exploration/ExplorationModelSelector.jsx')).default
  Chat = (await server.ssrLoadModule('/src/components/chat/ModelSelector.jsx')).default
  settings = (await server.ssrLoadModule('/src/store/settings.js')).useSettingsStore
  workshop = (await server.ssrLoadModule('/src/store/website-exploration.js')).useWebsiteExplorationStore
  chat = (await server.ssrLoadModule('/src/store/conversation-models.js')).useConversationModelsStore
  ;({ buildChatProviderOptions } = await server.ssrLoadModule('/src/utils/model-selection.js'))
})
after(async () => {
  globalThis.fetch = originalFetch
  await server?.close()
  dom?.window.close()
  for (const [key, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else delete globalThis[key]
  }
})
function fixture(t, { draft, record, unavailable } = {}) {
  const providers = {
    glm: { has_key: true, model: 'glm-example' }, deepseek: { has_key: false, model: '' },
    [A]: { provider_id: 'custom', name: 'Example A', has_key: true, base_url: 'https://a.example.org', model: catalog[A][0] },
    [B]: { provider_id: 'custom', name: 'Example B', has_key: true, base_url: 'https://b.example.org', model: catalog[B][0] },
    incomplete: { provider_id: 'custom', name: 'Missing URL', has_key: true },
  }
  settings.setState({ providers, activeProvider: 'glm', model: 'glm-example', loaded: true, modelSelectionRevision: '' })
  workshop.setState({ drafts: draft ? { [draftKey]: draft } : {} })
  chat.getState().resetForGlobalModel()
  const calls = [], unexpected = []
  const mock = { failKey: false, failCatalog: false, failSave: false, checkOk: true, record }
  globalThis.fetch = async (url, opts = {}) => {
    const path = new URL(url).pathname, body = opts.body && JSON.parse(opts.body), method = opts.method || 'GET'
    calls.push({ path, method, body })
    const fail = detail => Response.json({ detail }, { status: 400 })
    if (path === modelsPath && method === 'POST' && Object.hasOwn(catalog, body.provider)) return mock.failCatalog && body.provider === 'deepseek'
      ? fail('Example catalog unavailable') : Response.json({ models: catalog[body.provider], source: 'remote' })
    if (path === modelsPath && body.provider === 'example-account') return fail('Example account is not bound')
    if (path === '/chat/model/resolve' && method === 'POST' && mock.allowChatSave) return Response.json(body.selection)
    if (path === '/settings/provider/probe' && method === 'POST' && mock.allowChatSave) return Response.json({ ok: true })
    if (path === resolvePath && method === 'POST') {
      const { activeProvider, model, modelSelectionRevision } = settings.getState()
      const saved = body.selection || selection(activeProvider, model)
      const resolved = modelSelectionRevision && saved.selection_revision !== modelSelectionRevision
        ? selection(activeProvider, model, { selection_revision: modelSelectionRevision }) : saved
      if (resolved.provider.replace(/^__exploration__:/, '') === unavailable) return fail('Example provider unavailable')
      return Response.json({ selection: resolved, selected_provider: resolved.provider, effective_model: resolved.model,
        thinking_effort: resolved.thinking_effort, model_selection_revision: modelSelectionRevision, context_limit: 200000 })
    }
    if (path === recordPath && method === 'GET') return Response.json({ model_selection: mock.record })
    if (path === recordPath && method === 'POST') {
      if (mock.failSave) return fail('Example save failed')
      mock.record = body.model_selection
      return Response.json({ model_selection: mock.record })
    }
    if (path === checkPath && method === 'POST') return Response.json({ ok: mock.checkOk, detail: mock.checkOk ? '' : 'Example check failed' })
    if (path === '/settings/exploration-model/probe' && method === 'POST') return Response.json({ ok: true, elapsed_ms: 5 })
    if (path === '/settings/provider' && method === 'POST' && body.provider === 'deepseek') {
      if (mock.failKey) return fail('Example key save failed')
      const { activeProvider, model, providers } = settings.getState()
      return Response.json({ active_provider: activeProvider, model, providers: { ...providers, deepseek: { has_key: true, model: '' } } })
    }
    // Catch even unexpected requests whose errors the UI elects to handle.
    unexpected.push({ method, path, provider: body?.provider })
    return fail('Unexpected fixture request: ' + path)
  }
  const root = createRoot(document.getElementById('root'))
  t.after(async () => {
    await act(async () => root.unmount())
    assert.deepEqual(unexpected, [], 'must not use a second catalog, change global/chat defaults, or contact other APIs')
  })
  const render = (Component, props) => act(async () => root.render(React.createElement(Component, props)))
  return { calls, mock, renderChat: () => render(Chat, {}), renderWorkshop: props => render(Workshop, { draftModelKey: draftKey, ...props }),
    draft: () => workshop.getState().drafts[draftKey], bodies: path => calls.filter(r => r.path === path && r.method === 'POST').map(r => r.body) }
}
async function click(target) {
  const el = typeof target === 'string' ? document.querySelector(target) : target
  assert.ok(el, `Missing control: ${target}`)
  assert.equal(el.disabled, false, `${el.getAttribute('aria-label') || el.textContent} is disabled`)
  await act(async () => el.click())
}
function options(trigger) {
  const list = document.getElementById(document.querySelector(trigger).getAttribute('aria-controls'))
  assert.ok(list, `Missing open listbox: ${trigger}`)
  return [...list.querySelectorAll('[role="option"]')]
}
async function choose(trigger, label) {
  await click(trigger)
  const items = options(trigger)
  const el = items.find(o => o.textContent.trim() === label)
  assert.ok(el, `Expected ${label} among ${items.map(o => o.textContent)}`)
  await click(el)
}

test('main and workshop expose the same configured and unconfigured providers and model catalog', async t => {
  const f = fixture(t)
  const menus = []
  const expected = buildChatProviderOptions(templates, settings.getState().providers, 'glm')
  for (const render of [f.renderChat, f.renderWorkshop]) {
    const start = f.calls.length
    await render()
    await click(providerButton)
    const menu = options(providerButton).map(o => ({ label: o.textContent.trim(), configured: Boolean(o.querySelector('[aria-label="已填写 API Key"]')) }))
    assert.deepEqual(menu, expected.map(o => ({ label: o.label, configured: o.keyConfigured })))
    assert.deepEqual(menu.map(o => o.label), ['免费模型（办公VDI）', '智谱 GLM', 'DeepSeek', 'Example desktop account', 'Example A', 'Example B'])
    await click(providerButton)
    await click(modelButton)
    menus.push(options(modelButton).map(o => o.textContent.trim()))
    await click(modelButton)
    assert.ok(f.calls.slice(start).some(r => r.path === modelsPath && r.body.provider === 'glm'))
  }
  assert.deepEqual(menus, [catalog.glm, catalog.glm])
  await choose(providerButton, 'Example A')
  await choose(modelButton, 'example-a2')
  assert.deepEqual(f.draft(), selection(A, 'example-a2'))
  assert.ok(f.bodies(resolvePath).some(b => b.selection?.provider === A && b.selection.model === 'example-a2'))
  assert.ok(f.bodies(checkPath).some(b => b.selection.provider === A && b.selection.model === 'example-a2'))
  assert.equal(settings.getState().activeProvider, 'glm')
  assert.equal(settings.getState().model, 'glm-example')
  assert.deepEqual(chat.getState().selections, {})
})

test('legacy draft keeps its model; new selections and revision resets are local to the active draft', async t => {
  const f = fixture(t, { draft: selection('__exploration__:' + A, 'example-a2', { thinking_effort: 'high' }) })
  const other = selection(B, 'example-b1')
  workshop.getState().setDraft('other/model', other)
  await f.renderWorkshop()
  assert.match(document.querySelector(providerButton).textContent, /Example A/)
  assert.match(document.querySelector(modelButton).textContent, /example-a2/)
  await choose(modelButton, 'example-a1')
  assert.deepEqual(f.draft(), selection(A, 'example-a1', { thinking_effort: 'high' }))
  assert.deepEqual(f.bodies(resolvePath).at(-1).selection, f.draft())
  await act(async () => settings.setState({ modelSelectionRevision: 'example-revision' }))
  assert.deepEqual(f.draft(), selection('glm', 'glm-example', { selection_revision: 'example-revision' }))
  assert.deepEqual(workshop.getState().drafts['other/model'], other)
})

test('an unavailable existing selection can switch to A, retry a failed save and recheck without touching drafts', async t => {
  const original = selection('__exploration__:' + B, 'example-b1'), draft = selection('glm', 'glm-example')
  const f = fixture(t, { record: original, draft, unavailable: B })
  const readiness = []
  await f.renderWorkshop({ conversationId: 'example', onReadyChange: value => readiness.push(value) })
  assert.equal(readiness.at(-1), false)
  assert.deepEqual(f.mock.record, original, 'do not silently replace the unavailable preference')
  f.mock.failSave = true
  await choose(providerButton, 'Example A')
  assert.deepEqual(f.mock.record, original)
  assert.match(document.body.textContent, /Example save failed/)
  assert.equal(readiness.at(-1), false)
  f.mock.failSave = false
  f.mock.checkOk = false
  await choose(providerButton, 'Example A')
  assert.deepEqual(f.mock.record, selection(A, 'example-a1'))
  assert.deepEqual(f.bodies(recordPath).at(-1).model_selection, f.mock.record)
  assert.deepEqual(f.bodies(resolvePath).at(-1).selection, f.mock.record)
  assert.equal(readiness.at(-1), false)
  assert.match(document.body.textContent, /Example check failed/)
  f.mock.checkOk = true
  await click([...document.querySelectorAll('button')].find(b => b.textContent.trim() === '重试'))
  assert.equal(f.bodies(checkPath).at(-1).force, true)
  assert.equal(readiness.at(-1), true)
  assert.deepEqual(f.draft(), draft)
  assert.deepEqual(chat.getState().selections, {})
})

test('both pickers can leave an unbound desktop-account default without overwriting that preference', async t => {
  const id = 'example-account', f = fixture(t, { unavailable: id })
  settings.setState({ activeProvider: id, model: 'example-account-model', providers: {
    ...settings.getState().providers, [id]: { has_key: false, model: 'example-account-model' },
  } })
  f.mock.allowChatSave = true
  await f.renderChat()
  assert.match(document.querySelector(providerButton).textContent, /Example desktop account/)
  await choose(providerButton, 'Example A')
  assert.equal(chat.getState().selections.welcome.provider, A)
  f.mock.allowChatSave = false
  const ready = []
  await f.renderWorkshop({ onReadyChange: value => ready.push(value) })
  assert.match(document.querySelector(providerButton).textContent, /Example desktop account/)
  assert.equal(ready.at(-1), false)
  await choose(providerButton, 'Example A')
  assert.deepEqual(f.draft(), selection(A, 'example-a1'))
  assert.equal(ready.at(-1), true)
  assert.equal(settings.getState().activeProvider, id)
  assert.equal(settings.getState().model, 'example-account-model')
})

test('a keyless fixed provider can be configured and retried without activating or setting a global model', async t => {
  const f = fixture(t, { draft: selection(A, 'example-a2') })
  await f.renderWorkshop()
  const before = f.calls.length
  await choose(providerButton, 'DeepSeek')
  assert.equal(f.calls.length, before, 'opening the key dialog must not resolve or check the keyless preset')
  const input = document.querySelector('[role="dialog"] input[type="password"]')
  assert.ok(input)
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, 'public-fixture-value')
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
  const submit = () => click('[role="dialog"] button[type="submit"]')
  f.mock.failKey = true
  await submit()
  assert.match(document.querySelector('[role="dialog"]').textContent, /Example key save failed/)
  assert.equal(f.draft().provider, A)
  f.mock.failKey = false
  f.mock.failCatalog = true
  await submit()
  assert.match(document.querySelector('[role="dialog"]').textContent, /Example catalog unavailable/)
  assert.deepEqual(f.draft(), selection(A, 'example-a2'))
  f.mock.failCatalog = false
  await submit()
  assert.equal(document.querySelector('[role="dialog"]'), null)
  assert.deepEqual(f.draft(), selection('deepseek', 'deepseek-example'))
  assert.ok(f.bodies(modelsPath).some(b => b.provider === 'deepseek'))
  for (const b of f.bodies('/settings/provider')) assert.deepEqual(b, { provider: 'deepseek', api_key: 'public-fixture-value' })
  assert.equal(settings.getState().providers.deepseek.model, '')
  assert.equal(settings.getState().model, 'glm-example')
  assert.equal(settings.getState().activeProvider, 'glm')
})
