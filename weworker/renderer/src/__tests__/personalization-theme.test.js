import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

const darkQuery = '(prefers-color-scheme: dark)'
const click = element => act(async () => element.click())

// Start a fresh renderer, including its module state, with a real Storage and a controllable OS theme.
async function openRenderer(t, { saved, dark = false } = {}) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' })
  const { window } = dom
  if (saved) window.localStorage.setItem('theme', saved)
  const media = Object.assign(new window.EventTarget(), { media: darkQuery, matches: dark })
  window.matchMedia = query => query === darkQuery ? media : Object.assign(new window.EventTarget(), { media: query, matches: false })

  const previous = new Map()
  for (const [key, value] of Object.entries({ window, document: window.document, localStorage: window.localStorage,
    ShadowRoot: window.ShadowRoot, getComputedStyle: window.getComputedStyle.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async () => { throw new Error('Network disabled for settings tests') },
  })) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  let root, server
  t.after(async () => {
    if (root) await act(async () => root.unmount())
    await server?.close()
    window.close()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  })
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.getElementById('root'))
  server = await createServer({ configFile: false, root: fileURLToPath(new URL('../../', import.meta.url)),
    define: { __BUILD_DEPLOYMENT_CONFIG__: '{}' }, appType: 'custom', optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null } })
  const { useThemePreference } = await server.ssrLoadModule('/src/hooks/useThemePreference.js')
  // Observe from a second subscriber, as the app shell does, rather than reading only the card's state.
  function AppTheme() {
    const { theme } = useThemePreference()
    return React.createElement('output', { id: 'app-theme' }, theme)
  }
  return {
    server,
    render: Component => act(async () => root.render(React.createElement(React.Fragment, null,
      React.createElement(AppTheme), React.createElement(Component)))),
    setSystemDark: matches => act(async () => {
      if (media.matches === matches) return
      media.matches = matches
      media.dispatchEvent(Object.assign(new window.Event('change'), { matches, media: darkQuery }))
    }),
  }
}

function checkTheme(preference, effective) {
  assert.equal(document.querySelector('input[type="radio"]:checked')?.value, preference, 'selected theme card')
  assert.equal(document.getElementById('app-theme').textContent, effective, 'app-wide effective theme')
}

function card(value) {
  const input = document.querySelector(`input[type="radio"][value="${value}"]`)
  const label = input?.labels[0]
  assert.ok(label, `clickable card label for ${value}`)
  assert.ok(label.textContent.includes({ system: '跟随系统', light: '浅色', dark: '深色' }[value]))
  return label
}

test('个性化 contains 主题 and the original 应用偏好 page; the workspace toolbar toggle is gone', async t => {
  const appSource = readFileSync(new URL('../App.jsx', import.meta.url), 'utf8')
  assert.doesNotMatch(appSource, /app-theme-toggle|切换到(?:浅色|深色)模式/)
  const { server, render } = await openRenderer(t)
  const { default: SettingsPage } = await server.ssrLoadModule('/src/components/settings/SettingsModal.jsx')
  const { useSettingsStore } = await server.ssrLoadModule('/src/store/settings.js')
  useSettingsStore.setState({ loaded: true })
  await render(SettingsPage)
  const group = [...document.querySelectorAll('nav .settings-nav-group')]
    .find(element => element.querySelector('.settings-nav-group__label')?.textContent === '个性化')
  assert.ok(group, 'personalization navigation group')
  const entries = [...group.querySelectorAll('button')]
  assert.deepEqual(entries.map(entry => entry.textContent), ['主题', '应用偏好'])
  await click(entries[0])
  assert.equal(entries[0].getAttribute('aria-current'), 'page')
  assert.deepEqual([...document.querySelectorAll('input[type="radio"]')].map(input => input.value), ['system', 'light', 'dark'])
  await click(entries[1])
  assert.equal(entries[1].getAttribute('aria-current'), 'page')
  assert.ok(document.querySelector('[aria-label="新增自定义风格"]'), 'existing preference editor is still reachable')
})

test('theme cards persist the choice, and only system mode tracks OS appearance changes', async t => {
  const { render, server, setSystemDark } = await openRenderer(t)
  const { default: ThemeSettings } = await server.ssrLoadModule('/src/components/settings/ThemeSettings.jsx')
  await render(ThemeSettings)
  checkTheme('system', 'light')
  await setSystemDark(true)
  checkTheme('system', 'dark')
  await click(card('light'))
  assert.equal(localStorage.getItem('theme'), 'light')
  await setSystemDark(false)
  await setSystemDark(true)
  checkTheme('light', 'light')
  await click(card('dark'))
  assert.equal(localStorage.getItem('theme'), 'dark')
  await setSystemDark(false)
  checkTheme('dark', 'dark')
  await click(card('system'))
  checkTheme('system', 'light')
  await setSystemDark(true)
  checkTheme('system', 'dark')
  assert.equal(localStorage.getItem('theme'), 'system', 'persist the choice, not the current OS color')
})

for (const saved of ['light', 'dark']) {
  test(`restores legacy saved ${saved} even when the OS has the opposite appearance`, async t => {
    const { render, server } = await openRenderer(t, { saved, dark: saved === 'light' })
    const { default: ThemeSettings } = await server.ssrLoadModule('/src/components/settings/ThemeSettings.jsx')
    await render(ThemeSettings)
    checkTheme(saved, saved)
  })
}
