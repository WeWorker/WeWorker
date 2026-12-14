import assert from 'node:assert/strict'
import { after, before, beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, server, root, Component, store, dialogs, notifications, previous
let renderKey = 0
const calls = []

function profile(id, type, name, enabled = false) {
  return { id, type, name, config: { enabled } }
}

before(async () => {
  dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost', pretendToBeVisual: true })
  const globals = {
    window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, ShadowRoot: dom.window.ShadowRoot,
    IS_REACT_ACT_ENVIRONMENT: true, requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window), ResizeObserver: class { observe() {} disconnect() {} },
    fetch: async () => { throw new Error('Unexpected network call in synthetic fixture') },
  }
  previous = Object.fromEntries(Object.entries(globals).map(([key, value]) => {
    const before = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    return [key, before]
  }))
  server = await createServer({ configFile: false, root: fileURLToPath(new URL('../../', import.meta.url)), define: { __BUILD_DEPLOYMENT_CONFIG__: '{}' },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true, include: [] }, appType: 'custom' })
  Component = (await server.ssrLoadModule('/src/components/settings/ChannelsTab.jsx')).default
  store = (await server.ssrLoadModule('/src/store/settings.js')).useSettingsStore
  dialogs = (await server.ssrLoadModule('/src/store/dialog.js')).useDialogStore
  notifications = (await server.ssrLoadModule('/src/store/notifications.js')).useNotificationsStore
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.getElementById('root'))
})

after(async () => {
  await act(async () => root?.unmount())
  await server?.close()
  dom?.window.close()
  for (const [key, descriptor] of Object.entries(previous || {})) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else delete globalThis[key]
  }
})

beforeEach(async () => {
  calls.length = 0
  await act(async () => {
    store.setState({ channels: { configurations: {
      q1: profile('q1', 'qq', 'Example QQ', true),
      q2: profile('q2', 'qq', 'Spare QQ', true),
      f1: profile('f1', 'feishu', 'Example Feishu'),
      c1: profile('c1', 'wecom', 'Example WeCom'),
      w1: profile('w1', 'weixin', 'Example WeChat'),
    }, active_ids: { qq: 'q1', weixin: 'w1' } }, channelProfileAction: async (...args) => { calls.push(args) } })
    notifications.setState({ notices: [] })
    root.render(React.createElement(Component, { key: ++renderKey }))
  })
})

const label = (role, name) => document.querySelector(`[role="${role}"][aria-label="${name}"]`)
const button = name => [...document.querySelectorAll('button')].find(item => (item.getAttribute('aria-label') ?? item.textContent.trim()) === name)
const profiles = () => [...document.querySelectorAll('section[aria-label="机器人管理"] article')].map(item => item.getAttribute('aria-label'))
const click = target => act(async () => target.click())

test('opens on all profile cards; each switch needs both the active id and enabled flag', async () => {
  assert.deepEqual(profiles(), ['Example QQ', 'Spare QQ', 'Example Feishu', 'Example WeCom', 'Example WeChat'])
  assert.equal(document.querySelectorAll('[role="switch"]').length, 5)
  assert.deepEqual([...document.querySelectorAll(':checked')].map(item => item.getAttribute('aria-label')), ['启用 Example QQ'])
  assert.equal(document.querySelector('article.is-active')?.getAttribute('aria-label'), 'Example QQ')
  assert.equal(document.querySelector('.channel-types .model-settings-sidebar__count'), null)
  assert.equal(document.querySelector('button[aria-pressed="true"] .channel-settings-status'), null)
  const countFor = name => [...document.querySelectorAll('.channel-settings-item')].find(item => item.textContent.includes(name))?.querySelector('.channel-settings-status')?.textContent
  assert.equal(countFor('QQ'), '2')
  assert.equal(countFor('飞书'), '1')
  assert.equal(countFor('企业微信'), '1')
  assert.equal(countFor('微信'), '1')
  await click(button('打开 Example Feishu 配置'))
  assert.equal(document.querySelector('section[aria-label="机器人配置"] h4').textContent, 'Example Feishu')
  await click(button('返回机器人列表'))
  assert.deepEqual(profiles(), ['Example QQ', 'Spare QQ', 'Example Feishu', 'Example WeCom', 'Example WeChat'])
  await click([...document.querySelectorAll('.channel-settings-item')].find(item => item.textContent.includes('QQ') && !item.textContent.includes('全部')))
  assert.deepEqual(profiles(), ['Example QQ', 'Spare QQ'])
  assert.equal(document.querySelector('aside [role="switch"]'), null)
  await click(button('全部机器人'))
  assert.equal(profiles().length, 5)
})

test('renames directly on the card without opening configuration or toggling it', async () => {
  const editor = () => document.querySelector('input[aria-label="机器人名称"]')
  const press = key => act(async () => editor().dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true })))
  await click(button('重命名 Example QQ'))
  assert.equal(editor().value, 'Example QQ')
  assert.equal(document.querySelector('[aria-label="机器人配置"]'), null)
  await press('Escape')
  assert.equal(editor(), null)
  assert.deepEqual(calls, [])

  await click(button('重命名 Example QQ'))
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(editor(), '  Work QQ  ')
    editor().dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await press('Enter')
  assert.deepEqual(calls, [['qq', 'rename', 'q1', { name: 'Work QQ' }]])
  assert.equal(editor(), null)
  assert.equal(label('switch', '启用 Example QQ').checked, true)
})

test('switches wait for backend confirmation, use exact ids, and lock competing actions', async () => {
  let settle
  await act(async () => store.setState({ channelProfileAction: (...args) => {
    calls.push(args)
    return new Promise((resolve, reject) => { settle = { resolve, reject } })
  } }))
  await click(label('switch', '启用 Example Feishu'))
  assert.deepEqual(calls, [['feishu', 'activate', 'f1']])
  assert.equal(label('switch', '启用 Example Feishu').checked, false)
  assert.equal(label('switch', '启用 Example QQ').checked, true)
  assert.ok([...document.querySelectorAll('[role="switch"]')].every(item => item.disabled))
  assert.ok(button('添加机器人').disabled && button('打开 Spare QQ 配置').disabled && button('删除 Spare QQ').disabled)
  await click(label('switch', '启用 Example QQ'))
  assert.equal(calls.length, 1)

  await act(async () => {
    const { channels } = store.getState()
    store.setState({ channels: { configurations: { ...channels.configurations,
      q1: profile('q1', 'qq', 'Example QQ'), f1: profile('f1', 'feishu', 'Example Feishu', true),
    }, active_ids: { feishu: 'f1' } } })
    settle.resolve()
  })
  assert.equal(label('switch', '启用 Example QQ').checked, false)
  assert.equal(label('switch', '启用 Example Feishu').checked, true)
  await click(label('switch', '启用 Example Feishu'))
  assert.deepEqual(calls[1], ['feishu', 'deactivate', 'f1'])
  await act(async () => settle.reject(new Error('Fixture switch failure')))
  assert.equal(label('switch', '启用 Example Feishu').checked, true)
  assert.equal(label('switch', '启用 Example Feishu').disabled, false)
  assert.equal(notifications.getState().notices.at(-1).message, 'Fixture switch failure')
})

test('can edit disabled profiles and create one via any type, without duplicate switches', async () => {
  await click(button('编辑 Example WeChat'))
  assert.equal(document.querySelector('section[aria-label="机器人配置"] h4').textContent, 'Example WeChat')
  assert.ok(button('扫码登录'))
  assert.equal(document.querySelector('[role="switch"]'), null)
  await click(button('返回机器人列表'))
  assert.equal(profiles().length, 5)

  await act(async () => store.setState({ channelProfileAction: async (...args) => {
    calls.push(args)
    const { channels } = store.getState()
    store.setState({ channels: { ...channels, configurations: { ...channels.configurations, newProfile: profile('newProfile', 'wecom', 'Example New') } } })
    return 'newProfile'
  } }))
  await click(button('添加机器人'))
  const options = [...document.querySelectorAll('[role="menuitem"]')]
  assert.deepEqual(options.map(item => item.textContent.trim()), ['QQ', '飞书', '企业微信', '微信'])
  await click(options[2])
  assert.deepEqual(calls, [['wecom', 'add']])
  assert.equal(document.querySelector('section[aria-label="机器人配置"] h4').textContent, 'Example New')
  assert.ok(button('修改机器人名称'))
  await click(button('保存配置'))
  assert.deepEqual(calls[1], ['wecom', 'save', 'newProfile', { config: { bot_id: '', owner_permission_level: 'qa_only' } }])
})

test('locks all profile actions while delete confirmation is open', async () => {
  await click(button('删除 Example QQ'))
  assert.match(dialogs.getState().queue[0].message, /该机器人会停止使用/)
  assert.ok(label('switch', '启用 Spare QQ').disabled)
  assert.deepEqual(calls, [])
  await act(async () => dialogs.getState().resolve(false))
  assert.equal(label('switch', '启用 Spare QQ').disabled, false)
  await click(button('删除 Spare QQ'))
  assert.doesNotMatch(dialogs.getState().queue[0].message, /该机器人会停止使用/)
  await act(async () => dialogs.getState().resolve(true))
  assert.deepEqual(calls, [['qq', 'delete', 'q2']])
})
