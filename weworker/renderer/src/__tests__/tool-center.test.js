import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, createRoot, ToolCenter, BrowserTasks, dialog

before(async () => {
  dom = new JSDOM('<div id="test"></div>', { url: 'http://localhost', pretendToBeVisual: true })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.ShadowRoot = dom.window.ShadowRoot
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  ;({ createRoot } = await import('react-dom/client'))
  vite = await createServer({
    configFile: false, root: fileURLToPath(new URL('../../', import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] }, appType: 'custom',
  })
  ToolCenter = (await vite.ssrLoadModule('/src/components/welcome/ToolCenter.jsx')).default
  BrowserTasks = (await vite.ssrLoadModule('/src/components/site-login/BrowserTasks.jsx')).default
  dialog = (await vite.ssrLoadModule('/src/store/dialog.js')).useDialogStore
})

after(async () => {
  await vite?.close()
  dom?.window.close()
  for (const name of ['window', 'document', 'ShadowRoot', 'IS_REACT_ACT_ENVIRONMENT']) delete globalThis[name]
})

const snapshot = {
  revision: 'v1',
  tools: [
    { id: 'example.list', title: '查询示例', source: '示例', version: '1.2.0', previousVersion: '1.1.0', description: '搜索记录', canPreview: true, safety: 'read', enabled: true },
    { id: 'example.submit', title: '提交示例', version: '1.0.0', canPreview: true, safety: 'write', enabled: true },
  ],
  accounts: [{ id: 'first', label: '账号一' }],
  agents: [{ id: 'demo', name: '示例 Agent' }],
  grants: [],
}

function button(text) {
  return [...document.querySelectorAll('button')].find(element => element.textContent.trim() === text)
}

const click = element => act(async () => element.click())

test('the drawer distinguishes shared login, a paused view and temporary browsing', async t => {
  const Drawer = (await vite.ssrLoadModule('/src/components/site-login/BrowserDrawerButton.jsx')).default
  const requests = []
  let publish
  window.electronAPI = {
    browserDrawer: async request => { requests.push(request) },
    onBrowserDrawerState: handler => { publish = handler; return () => { publish = null } },
  }
  globalThis.ResizeObserver = class { observe() {} disconnect() {} }
  globalThis.MutationObserver = window.MutationObserver
  t.after(() => {
    delete globalThis.ResizeObserver
    delete globalThis.MutationObserver
  })
  await mount(t, () => React.createElement('div', { className: 'workspace-toolbar' },
    React.createElement(Drawer, { sessionId: 'one' })))
  await click(document.querySelector('[aria-label="打开内置浏览器"]'))
  const { id } = requests.find(request => request.action === 'open')
  const show = state => act(async () => publish({ id, address: 'https://example.org/', ...state }))
  await show({ shared: true })
  assert.match(document.querySelector('aside header').textContent, /与对话共享登录/)
  await show({ shared: true, busy: true, message: '对话正在使用此网站' })
  assert.ok(document.querySelector('aside form[inert]'))
  assert.equal(document.querySelector('aside [role="status"]').textContent, '对话正在使用此网站')
  await show({ shared: false })
  assert.equal(document.querySelector('aside form[inert]'), null)
  assert.match(document.querySelector('aside header').textContent, /临时浏览/)
  await click(document.querySelector('[aria-label="关闭网页并结束浏览"]'))
  assert.equal(requests.at(-1).action, 'close')
  assert.equal(publish, null)
})

test('a link of a chat answer opens the drawer on that page, also from a collapsed drawer, and asks only once', async t => {
  const Drawer = (await vite.ssrLoadModule('/src/components/site-login/BrowserDrawerButton.jsx')).default
  const { requestDrawerNavigation } = await vite.ssrLoadModule('/src/utils/drawer-request.js')
  const requests = []
  window.electronAPI = {
    browserDrawer: async request => { requests.push(request); return true },
    onBrowserDrawerState: () => () => {},
  }
  globalThis.ResizeObserver = class { observe() {} disconnect() {} }
  globalThis.MutationObserver = window.MutationObserver
  t.after(() => {
    delete globalThis.ResizeObserver
    delete globalThis.MutationObserver
  })
  await mount(t, () => React.createElement('div', { className: 'workspace-toolbar' },
    React.createElement(Drawer, { sessionId: 'one' })))
  assert.equal(document.querySelector('aside[aria-label="内置浏览器"]'), null)
  await act(async () => requestDrawerNavigation('https://example.org/inbox'))
  assert.ok(document.querySelector('aside[aria-label="内置浏览器"]'))
  await act(async () => requestDrawerNavigation('https://example.org/other'))
  await click(document.querySelector('[aria-label="收起内置浏览器"]'))
  assert.equal(document.querySelector('aside[aria-label="内置浏览器"]'), null)
  await act(async () => requestDrawerNavigation('https://example.org/third'))
  assert.ok(document.querySelector('aside[aria-label="内置浏览器"]'), 'the drawer expands again for the new page')
  const pages = () => requests.filter(request => ['open', 'navigate'].includes(request.action))
    .map(request => [request.action, request.sessionId, request.value])
  assert.deepEqual(pages(), [['open', 'one', undefined], ['navigate', 'one', 'https://example.org/inbox'],
    ['navigate', 'one', 'https://example.org/other'], ['navigate', 'one', 'https://example.org/third']])
})
async function mount(t, Component, props = {}) {
  const root = createRoot(document.getElementById('test'))
  const render = next => act(async () => root.render(React.createElement(Component, next)))
  t.after(async () => {
    await act(async () => root.unmount())
    delete window.electronAPI
  })
  await render(props)
  return render
}

function installApi(t, handler) {
  const requests = []
  window.electronAPI = {
    toolCenter: async body => {
      requests.push(body)
      const response = await handler(body)
      const data = await response.json()
      return response.ok ? { ok: true, data } : { ok: false, error: data.detail }
    },
  }
  return requests
}

async function select(index, value) {
  const field = document.querySelectorAll('select')[index]
  await act(async () => {
    field.value = value
    field.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
}

test('a desktop read is a separate, explicit grant even with no external clients', async t => {
  const view = { ...snapshot, agents: [], tools: [{ ...snapshot.tools[0], canPreview: false,
    accountRequired: true, canGrantDesktop: true }], accounts: [...snapshot.accounts, { id: 'local', label: '免登录' }] }
  const requests = installApi(t, body => Response.json(body?.action === 'grant'
    ? { ...view, revision: 'v2', grants: [{ ...body, id: 'desktop-grant' }] } : view))
  await mount(t, ToolCenter)
  await click(document.querySelector('.tc-summary'))
  assert.equal(button('授予只读权限').disabled, true)
  assert.equal(document.querySelector('option[value="local"]'), null)
  await select(0, 'first')
  await select(1, 'desktop:chat')
  await click(button('授予只读权限'))
  assert.equal(requests.length, 1)
  await act(async () => dialog.getState().resolve(true))
  assert.equal(requests[1].agentId, 'desktop:chat')
  assert.equal(requests[1].accountId, 'first')
  assert.match(document.querySelector('.tc-grants').textContent, /本机对话/)
  await click(button('撤销'))
  assert.deepEqual(requests[2], { action: 'revoke', grantId: 'desktop-grant', revision: 'v2' })
})

test('shows exact versions, searches locally, previews only eligible reads and requires an explicit grant scope', async t => {
  const requests = installApi(t, request => {
    if (request?.action === 'preview') return Response.json({ status: 'empty', count: 0 })
    if (request?.action === 'grant') return Response.json({ ...snapshot, revision: 'v2', grants: [{ ...request, id: 'g1' }] })
    return Response.json(snapshot)
  })
  await mount(t, ToolCenter)
  const search = document.querySelector('input[type="search"]')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(search, '记录')
    search.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  assert.equal(document.querySelectorAll('.tc-summary').length, 1)
  await click(document.querySelector('.tc-summary'))
  assert.match(document.body.textContent, /1\.1\.0 → 1\.2\.0/)
  assert.equal(button('授予只读权限').disabled, true)
  assert.equal(button('试用只读操作').disabled, true)
  await select(0, 'first')
  await click(button('试用只读操作'))
  assert.match(document.body.textContent, /账号一 读取成功，暂无结果，0 条/)
  await select(1, 'demo')
  await click(button('授予只读权限'))
  assert.equal(requests.length, 2)
  await act(async () => dialog.getState().resolve(true))
  assert.equal(requests[2].safety, 'read')
  assert.equal(requests[2].agentId, 'demo')
  assert.equal(requests[2].accountId, 'first')
  assert.ok(Date.parse(requests[2].expiresAt) > Date.now())
  await click(button('工具授权'))
  assert.match(document.body.textContent, /示例 Agent · 账号一/)
  await click(button('撤销'))
  assert.deepEqual(requests[3], { action: 'revoke', grantId: 'g1', revision: 'v2' })
  assert.equal(button('撤销'), undefined)
})

test('does not treat a confirmation or stale state as a successful mutation', async t => {
  const requests = installApi(t, request => request
    ? Response.json({ detail: '请刷新目录' }, { status: 409 })
    : Response.json(snapshot))
  await mount(t, ToolCenter)
  await click(document.querySelectorAll('.tc-summary')[1])
  assert.equal(button('试用只读操作'), undefined)
  await select(0, 'first')
  await select(1, 'demo')
  await click(button('授予写入权限'))
  assert.equal(dialog.getState().queue[0].danger, true)
  await act(async () => dialog.getState().resolve(false))
  assert.equal(requests.length, 1)
  await click(button('禁用工具'))
  await act(async () => dialog.getState().resolve(true))
  assert.equal(requests.length, 2)
  assert.equal(document.querySelector('[role="alert"]').textContent, '请刷新目录')
  assert.equal(document.querySelector('.tc-detail'), null)
})

test('binds page actions to the active conversation and excludes other tasks and raw remote messages', async t => {
  const calls = []
  const task = { id: 't1', sessionId: 'one', siteName: '示例网站', phase: 'running', message: 'not for display' }
  window.electronAPI = {
    browserSelectSession: async id => calls.push(id),
    browserTasks: async () => [task, { id: 't2', sessionId: 'two', siteName: '其他对话', phase: 'login' }],
    browserTaskAction: async (id, action) => {
      calls.push([id, action])
      if (action === 'takeover') task.phase = 'manual'
      if (action === 'resume') task.phase = 'unknown'
    },
  }
  const render = await mount(t, BrowserTasks, { sessionId: 'one' })
  assert.doesNotMatch(document.body.textContent, /其他对话|not for display/)
  await click(button('接管'))
  await click(button('继续'))
  assert.match(document.body.textContent, /结果待核实/)
  assert.equal(button('继续'), undefined)
  await render({ sessionId: 'two' })
  assert.doesNotMatch(document.body.textContent, /示例网站/)
  await click(button('我已登录'))
  await click(button('取消登录'))
  assert.deepEqual(calls, ['one', ['t1', 'takeover'], ['t1', 'resume'], '', 'two', ['t2', 'verify'], ['t2', 'stop']])
})

test('ignores the old session response if it resolves after switching', async t => {
  let release
  let first = true
  const pending = new Promise(resolve => { release = resolve })
  window.electronAPI = {
    browserSelectSession: async () => {},
    browserTasks: async () => {
      if (first) { first = false; return pending }
      return [{ id: 'b', sessionId: 'b', siteName: '新会话', phase: 'running' }]
    },
    browserTaskAction: async () => {},
  }
  const render = await mount(t, BrowserTasks, { sessionId: 'a' })
  await render({ sessionId: 'b' })
  await act(async () => release([{ id: 'a', sessionId: 'a', siteName: '旧会话', phase: 'running' }]))
  assert.match(document.body.textContent, /新会话/)
  assert.doesNotMatch(document.body.textContent, /旧会话/)
})

test('one device connection, passive status, independent account management and external grants', async t => {
  installApi(t, () => Response.json(snapshot))
  let state = 'expired'
  const calls = []
  window.electronAPI.siteAuthControl = async action => {
    if (action === 'status') return {
      mode: 'embedded', device: { state },
      sites: [{ site: 'example.org', name: '未使用的网站', accounts: [] }],
    }
    calls.push(action)
    state = action === 'logout_device' ? 'revoked' : 'active'
    return { ok: true }
  }
  await mount(t, ToolCenter)
  await click(button('网站连接'))
  assert.deepEqual(calls, [])
  assert.match(document.body.textContent, /授权到期/)
  assert.doesNotMatch(document.body.textContent, /未使用的网站|登记宿主|外部 Agent/)
  await click(button('连接 OA'))
  assert.deepEqual(calls, ['connect_device'])
  await click(button('退出登录'))
  assert.match(document.body.textContent, /设备授权已撤销/)
  await click(button('连接 OA'))
  assert.deepEqual(calls, ['connect_device', 'logout_device', 'connect_device'])
  assert.match(document.body.textContent, /已连接/)
  await click(button('管理授权'))
  assert.match(document.body.textContent, /分开管理/)
})

test('keeps signed-in tools separate from account-free grants and uses the existing login interface', async t => {
  installApi(t, () => Response.json({
    ...snapshot, accounts: [{ id: 'local', label: '免登录' }],
    tools: [{ ...snapshot.tools[0], accountRequired: true, canPreview: false }],
  }))
  const steps = []
  let flow = false
  window.electronAPI.siteAuthControl = async (action, input) => {
    if (action === 'status') return {
      mode: 'embedded', sites: [{ site: 'example.org', name: '示例站点', flow, accountLabel: '账号 ••••1111',
        autologin: { supported: true, configured: true } }],
    }
    steps.push([action, input.site])
    if (action === 'login') flow = true
    if (action === 'cancel') flow = false
    return { ok: true }
  }
  await mount(t, ToolCenter)
  await click(document.querySelector('.tc-summary'))
  assert.match(document.body.textContent, /暂无可授权账号/)
  assert.equal(button('授予只读权限'), undefined)
  assert.equal(document.querySelector('select'), null)
  await click(button('网站连接'))
  assert.match(document.body.textContent, /账号 ••••1111/)
  assert.doesNotMatch(document.body.textContent, /密码|自动登录/)
  await click(button('重新验证'))
  await click(button('登录'))
  await click(button('查看网页'))
  await click(button('取消登录'))
  assert.deepEqual(steps.map(([name]) => name), ['check', 'login', 'show_login', 'cancel'])
  assert.ok(steps.every(([, site]) => site === 'example.org'))
})

test('keeps background tasks page-free and does not resume a changed document', async t => {
  window.electronAPI = {
    browserSelectSession: async () => {},
    browserTasks: async () => [
      { id: 'background', sessionId: 'chat', phase: 'running', hasPage: false },
      { id: 'changed', sessionId: 'chat', phase: 'paused', hasPage: true },
    ],
    browserTaskAction: async () => {},
  }
  await mount(t, BrowserTasks, { sessionId: 'chat' })
  const rows = document.querySelectorAll('.browser-task')
  assert.equal(rows.length, 2)
  assert.doesNotMatch(rows[0].textContent, /接管|查看网页|继续/)
  assert.match(rows[1].textContent, /页面已变化/)
  assert.equal(button('继续'), undefined)
})

test('new website accounts require verification, switching and disconnecting bind one displayed account', async t => {
  installApi(t, () => Response.json(snapshot))
  const site = 'example.org'
  const profiles = [{ browserProfile: 'opaque-one', accountLabel: '账号 1', state: 'logged_in' }]
  let current = profiles[0]
  let flow = null
  const calls = []
  window.electronAPI.siteAuthControl = async (action, input) => {
    if (action === 'status') return { mode: 'embedded', sites: [{
      site, name: '示例站点', canManageAccounts: true, flow, ...current,
      accounts: profiles.map(profile => ({ ...profile, selected: profile === current })),
    }] }
    calls.push([action, input])
    if (action === 'add_account') {
      flow = 'waiting_user'
      return { site, status: flow }
    }
    if (action === 'check') {
      current = { browserProfile: 'opaque-two', accountLabel: '账号 2', state: 'logged_in' }
      profiles.push(current)
      flow = null
      return true
    }
    if (action === 'select_account') {
      current = profiles.find(profile => profile.browserProfile === input.browserProfile)
      return { site, status: 'selected' }
    }
    if (action === 'disconnect') {
      profiles.splice(profiles.findIndex(profile => profile.browserProfile === input.browserProfile), 1)
      current = null
      return { site, status: 'disconnected' }
    }
    throw new Error('unexpected action')
  }
  const confirm = answer => act(async () => dialog.getState().resolve(answer))
  await mount(t, ToolCenter)
  await click(button('网站连接'))
  await click(button('添加账号'))
  assert.match(dialog.getState().queue[0].message, /验证成功/)
  await confirm(false)
  assert.equal(calls.length, 0)
  await click(button('添加账号'))
  await confirm(true)
  assert.equal(button('添加账号').disabled, true)
  assert.equal(button('断开连接').disabled, true)
  assert.match(document.body.textContent, /账号 1 · 已登录 · 当前账号/)
  await click(button('我已登录'))
  assert.match(document.body.textContent, /账号 2 · 已登录 · 当前账号/)
  await click(document.querySelector('[aria-label="切换到 账号 1"]'))
  await confirm(true)
  assert.match(document.body.textContent, /账号 1 · 已登录 · 当前账号/)
  await click(document.querySelector('[aria-label="断开 账号 1"]'))
  assert.equal(dialog.getState().queue[0].danger, true)
  assert.match(dialog.getState().queue[0].message, /仍保留/)
  await confirm(true)
  assert.match(document.body.textContent, /未选择账号/)
  assert.doesNotMatch(document.body.textContent, /当前账号$|账号 1|opaque-/)
  assert.equal(button('重新验证'), undefined)
  assert.ok(document.querySelector('[aria-label="切换到 账号 2"]'))
  assert.deepEqual(calls, [
    ['add_account', { site }], ['check', { site }],
    ['select_account', { site, browserProfile: 'opaque-one' }],
    ['disconnect', { site, browserProfile: 'opaque-one' }],
  ])
})

test('a website the user disconnected stays listed with both ways back, and the unified login reconnects it only on a confirmation for that website', async t => {
  installApi(t, () => Response.json(snapshot))
  const site = 'example.org'
  const selected = (id, label) => ({ browserProfile: id, accountLabel: label, accounts: [{ browserProfile: id, accountLabel: label, selected: true, state: 'logged_in' }] })
  const disconnected = () => ({ browserProfile: undefined, accountLabel: undefined, accounts: [], disconnected: true, deviceReconnect: true })
  let current = selected('opaque-one', '账号 1')
  let answer
  const calls = []
  window.electronAPI.hasDeviceLogin = true
  window.electronAPI.siteAuthControl = async (action, input) => {
    if (action === 'status') return { mode: 'embedded', device: { state: 'active' }, sites: [
      { site, name: '示例站点', canManageAccounts: true, flow: null, ...current },
      { site: 'unused.example', name: '未使用的网站', canManageAccounts: true, accounts: [] },
    ] }
    calls.push([action, input])
    if (action === 'disconnect') { current = disconnected(); return { site, status: 'disconnected' } }
    // The host proves an account first: the request is answered once it has.
    if (action === 'reconnect_site') return new Promise(resolve => { answer = resolve })
    throw new Error('unexpected action ' + action)
  }
  const confirm = choice => act(async () => dialog.getState().resolve(choice))
  const panel = () => document.querySelector('.website-connections')
  await mount(t, ToolCenter)
  await click(button('网站连接'))
  // A website with a selected account is not offered a way to reconnect.
  assert.equal(button('使用统一登录'), undefined)
  await click(document.querySelector('[aria-label="断开 账号 1"]'))
  await confirm(true)
  // The website the user disconnected keeps its place: marked as disconnected, with an account to add and the unified login to reconnect with. One never used is still not listed.
  assert.match(panel().textContent, /示例站点/)
  assert.match(panel().textContent, /已断开/)
  assert.ok(button('添加账号'))
  assert.ok(button('使用统一登录'))
  assert.doesNotMatch(panel().textContent, /未使用的网站/)
  // Leaving the page and coming back shows the same, from the host's state.
  await click(button('工具目录'))
  await click(button('网站连接'))
  assert.deepEqual([button('添加账号') !== undefined, button('使用统一登录') !== undefined, /已断开/.test(panel().textContent)], [true, true, true])
  // Reconnecting takes a confirmation that names the website.
  await click(button('使用统一登录'))
  const ask = dialog.getState().queue[0]
  assert.deepEqual([ask.title, ask.danger], ['示例站点 · 使用统一登录', false])
  assert.match(ask.message, /统一登录/)
  await confirm(false)
  assert.deepEqual(calls, [['disconnect', { site, browserProfile: 'opaque-one' }]])
  assert.equal(button('使用统一登录').disabled, false)
  // Nothing else is sent while the host proves the account, and both ways back wait.
  await click(button('使用统一登录'))
  await confirm(true)
  assert.deepEqual(calls.at(-1), ['reconnect_site', { site }])
  assert.equal(button('使用统一登录').disabled, true)
  await click(button('使用统一登录'))
  await click(button('添加账号'))
  assert.equal(calls.length, 2)
  current = selected('opaque-two', '账号 2')
  // The host proves an account first, and names it in its answer by the reference the status shows.
  await act(async () => answer({ site, status: 'connected', browserProfile: 'opaque-two' }))
  assert.match(panel().textContent, /已使用统一登录连接「示例站点」/)
  assert.equal(button('使用统一登录'), undefined)
  assert.match(panel().textContent, /账号 2 · 已登录 · 当前账号/)
  assert.equal(button('添加账号').disabled, false)
})

test('a reconnect that cannot proceed says why and the website stays disconnected; a website that may not use the unified login offers only an account to add', async t => {
  installApi(t, () => Response.json(snapshot))
  const site = 'example.org'
  const selected = { browserProfile: 'opaque-one', accountLabel: '账号 1', accounts: [{ browserProfile: 'opaque-one', accountLabel: '账号 1', selected: true, state: 'logged_in' }] }
  const disconnected = { browserProfile: undefined, accountLabel: undefined, accounts: [], disconnected: true, deviceReconnect: true }
  let current = { ...disconnected }
  let reply
  let refreshed
  const calls = []
  window.electronAPI.hasDeviceLogin = true
  window.electronAPI.onSiteAuthEvent = listen => { refreshed = listen; return () => {} }
  window.electronAPI.siteAuthControl = async (action, input) => {
    if (action === 'status') return { mode: 'embedded', device: { state: 'none' }, sites: [{ site, name: '示例站点', canManageAccounts: true, flow: null, ...current }] }
    calls.push([action, input])
    if (reply instanceof Error) throw reply
    return reply
  }
  const confirm = choice => act(async () => dialog.getState().resolve(choice))
  const panel = () => document.querySelector('.website-connections')
  await mount(t, ToolCenter)
  await click(button('网站连接'))
  for (const [label, answer, expected] of [
    ['the unified login is not connected', { site, status: 'authorization' }, /点击上方「连接 OA」/],
    ['the proof fails', { site, status: 'unverified' }, /仍保持断开/],
    ['the host refuses', Object.assign(new Error('host-only-detail'), { code: 'HOST_BUSY' }), /仍保持断开/],
    ['the answer is for another website', { site: 'other.example', status: 'connected' }, /未能核实/],
  ]) {
    reply = answer
    await click(button('使用统一登录'))
    await confirm(true)
    assert.deepEqual(calls.at(-1), ['reconnect_site', { site }], label)
    assert.match(panel().textContent, expected, label)
    assert.doesNotMatch(panel().textContent, /host-only-detail/, label)
    // The website is still listed as disconnected, with both ways back.
    assert.match(panel().textContent, /已断开/, label)
    assert.ok(button('使用统一登录') && button('添加账号'), label)
    assert.equal(button('使用统一登录').disabled, false, label)
  }
  // The website changed while the confirmation was open: nothing is sent.
  reply = { site, status: 'connected' }
  await click(button('使用统一登录'))
  current = selected
  await act(async () => refreshed())
  const sent = calls.length
  await confirm(true)
  assert.match(panel().textContent, /账号或登录任务已变化/)
  assert.equal(calls.length, sent)
  assert.equal(button('使用统一登录'), undefined)
  assert.match(panel().textContent, /账号 1 · 已登录 · 当前账号/)
  // A website the host says may not use the unified login offers no such way back. An account can still be added.
  current = { ...disconnected, deviceReconnect: undefined, accounts: [{ browserProfile: 'opaque-two', accountLabel: '账号 2', state: 'unknown' }] }
  await act(async () => refreshed())
  assert.equal(button('使用统一登录'), undefined)
  assert.ok(button('添加账号'))
  assert.match(panel().textContent, /未选择账号/)
  // Without the unified login tool, a disconnected website is listed as before and offers only an account to add.
  current = { ...disconnected, deviceReconnect: undefined }
  await click(button('工具目录'))
  delete window.electronAPI.hasDeviceLogin
  await click(button('网站连接'))
  assert.match(panel().textContent, /已断开/)
  assert.equal(button('使用统一登录'), undefined)
  assert.ok(button('添加账号'))
})

test('a reconnect the unified login cannot serve names the state the page shows and never a button that is not there; one refused because the website changed speaks of the account selected now', async t => {
  installApi(t, () => Response.json(snapshot))
  const Settings = (await vite.ssrLoadModule('/src/components/site-login/SiteLoginSettings.jsx')).default
  // The real request check of the desktop, in front of a synthetic host: what the page sends is what the Bridge would receive.
  const { sanitizeSiteAuthRequest } = await import('../../../electron/site-auth-ipc.js')
  const site = 'example.org'
  const selected = (id, label) => ({ browserProfile: id, accountLabel: label, accounts: [{ browserProfile: id, accountLabel: label, selected: true, state: 'logged_in' }] })
  const disconnected = () => ({ browserProfile: undefined, accountLabel: undefined, accounts: [], disconnected: true, deviceReconnect: true })
  const host = { state: 'active', row: disconnected(), reply: () => ({ site, status: 'authorization' }) }
  const sent = []
  window.electronAPI.hasDeviceLogin = true
  window.electronAPI.siteAuthControl = async (action, payload) => {
    const request = sanitizeSiteAuthRequest(action, payload)
    if (request.action === 'status') return { mode: 'embedded', device: { state: host.state }, sites: [{ site, name: '示例站点', canManageAccounts: true, flow: null, ...host.row }] }
    assert.equal(request.action, 'reconnect_site')
    sent.push(request.extra)
    return host.reply()
  }
  const panel = () => document.querySelector('.website-connections')
  const notice = () => panel().querySelector('[role="alert"]')?.textContent ?? panel().querySelector('[role="status"]')?.textContent ?? ''
  await mount(t, Settings, { browserMode: 'embedded' })
  // The unified login is not connected in any of these states, so the host answers every reconnect the same way. Only where the page offers the button does the notice tell of clicking it.
  const seen = []
  for (const state of ['none', 'expired', 'revoked', 'missing', 'update', 'disabled', 'unavailable']) {
    host.state = state
    host.row = disconnected()
    host.reply = () => ({ site, status: 'authorization' })
    await click(button('刷新状态'))
    const offered = Boolean(button('连接 OA'))
    await click(button('使用统一登录'))
    await act(async () => dialog.getState().resolve(true))
    seen.push([state, offered, /点击上方「连接 OA」/.test(notice()), /仍保持断开/.test(notice()), /已断开/.test(panel().textContent), button('使用统一登录').disabled, notice()])
  }
  // Where the button is not offered, the notice says what the unified login row says and what to do about it.
  const says = { missing: /缺少登录工具.*管理员安装/, update: /版本不匹配.*管理员/, disabled: /设备不可用.*设备登记/, unavailable: /暂时无法连接.*检查网络/ }
  assert.deepEqual(seen.map(([state, offered, told, kept, listed, disabled, text]) => [state, offered, told, kept, listed, disabled, says[state] ? says[state].test(text) : null]),
    [
      ['none', true, true, true, true, false, null], ['expired', true, true, true, true, false, null], ['revoked', true, true, true, true, false, null],
      ['missing', false, false, true, true, false, true], ['update', false, false, true, true, false, true],
      ['disabled', false, false, true, true, false, true], ['unavailable', false, false, true, true, false, true],
    ], JSON.stringify(seen.map(row => [row[0], row[6]])))
  assert.deepEqual(sent, Array.from({ length: 7 }, () => ({ site })))
  // The host refuses a request because the website changed meanwhile. What the page says comes from what it reads afterwards: an account selected now is named, not reported as still disconnected.
  host.state = 'active'
  const refused = []
  for (const [label, now, reply] of [
    ['an account is selected now, the request is refused', selected('opaque-two', '账号 2'), () => { throw Object.assign(new Error('网站账号已变化。'), { code: 'HOST_BINDING_CHANGED' }) }],
    ['still disconnected, the request is refused', disconnected(), () => { throw Object.assign(new Error('网站账号已变化。'), { code: 'HOST_BINDING_CHANGED' }) }],
    ['an account is selected now, the proof failed', selected('opaque-two', '账号 2'), () => ({ site, status: 'unverified' })],
    ['still disconnected, the proof failed', disconnected(), () => ({ site, status: 'unverified' })],
  ]) {
    host.row = disconnected()
    host.reply = () => { host.row = now; return reply() }
    await click(button('刷新状态'))
    await click(button('使用统一登录'))
    await act(async () => dialog.getState().resolve(true))
    refused.push([label, /当前为账号 2/.test(notice()), /仍保持断开/.test(notice()), /已断开/.test(panel().textContent), Boolean(button('使用统一登录')), /网站账号已变化。/.test(notice())])
  }
  assert.deepEqual(refused, [
    ['an account is selected now, the request is refused', true, false, false, false, false],
    ['still disconnected, the request is refused', false, true, true, true, false],
    ['an account is selected now, the proof failed', true, false, false, false, false],
    ['still disconnected, the proof failed', false, true, true, true, false],
  ])
  assert.equal(sent.length, 11)
})

test('a reconnect is reported from the one status read after it, never from the page as it was before and never from the answer alone: the authorization, the website and its account are read together', async t => {
  installApi(t, () => Response.json(snapshot))
  const Settings = (await vite.ssrLoadModule('/src/components/site-login/SiteLoginSettings.jsx')).default
  // The real request check of the desktop, in front of a synthetic host.
  const { sanitizeSiteAuthRequest } = await import('../../../electron/site-auth-ipc.js')
  const site = 'example.org', name = '示例站点'
  const selected = (id, label) => ({ browserProfile: id, accountLabel: label, accounts: [{ browserProfile: id, accountLabel: label, selected: true, state: 'logged_in' }] })
  const disconnected = () => ({ browserProfile: undefined, accountLabel: undefined, accounts: [], disconnected: true, deviceReconnect: true })
  const host = { state: 'none', row: disconnected(), reply: () => ({ site, status: 'authorization' }), fail: false, event: null, onStatus: null }
  const sent = []
  window.electronAPI.hasDeviceLogin = true
  window.electronAPI.onSiteAuthEvent = listen => { host.event = listen; return () => {} }
  window.electronAPI.siteAuthControl = async (action, payload) => {
    const request = sanitizeSiteAuthRequest(action, payload)
    if (request.action === 'status') {
      host.onStatus?.()
      if (host.fail) throw new Error('status unavailable')
      return { mode: 'embedded', device: { state: host.state }, sites: [{ site, name, canManageAccounts: true, flow: null, ...host.row }] }
    }
    assert.equal(request.action, 'reconnect_site')
    sent.push(request.extra)
    return host.reply()
  }
  const panel = () => document.querySelector('.website-connections')
  // The message under the website rows: an alert, or a status line. The unified login row carries a status of its own.
  const notice = () => panel().querySelector('[role="alert"]')?.textContent ?? panel().querySelector('.settings-row > [role="status"]')?.textContent ?? ''
  // Reads the status once, then confirms a reconnect. The host changes in between are made by each case, with no refresh of the page in between.
  const reconnect = async () => { await click(button('使用统一登录')); await act(async () => dialog.getState().resolve(true)); await act(async () => {}) }
  const page = async state => { host.state = state; await click(button('刷新状态')) }
  await mount(t, Settings, { browserMode: 'embedded' })
  const says = { missing: /缺少登录工具.*管理员安装/, update: /版本不匹配.*管理员/, disabled: /设备不可用.*设备登记/, unavailable: /暂时无法连接.*检查网络/ }
  // The page read that the unified login was never connected, and offers its button. Before the next click the authorization is one the page offers no button for.
  const gone = []
  for (const state of ['missing', 'update', 'disabled', 'unavailable']) {
    await page('none')
    assert.ok(button('连接 OA'))
    host.state = state
    host.reply = () => ({ site, status: 'authorization' })
    await reconnect()
    gone.push([state, Boolean(button('连接 OA')), /点击上方「连接 OA」/.test(notice()), /仍保持断开/.test(notice()), says[state].test(notice())])
  }
  assert.deepEqual(gone, ['missing', 'update', 'disabled', 'unavailable'].map(state => [state, false, false, true, true]), JSON.stringify(gone))
  // The other way round: the page read a state with no button, and the authorization is one the page offers the button for.
  const back = []
  for (const state of ['none', 'expired', 'revoked']) {
    await page('missing')
    assert.equal(button('连接 OA'), undefined)
    host.state = state
    host.reply = () => ({ site, status: 'authorization' })
    await reconnect()
    back.push([state, Boolean(button('连接 OA')), /点击上方「连接 OA」/.test(notice())])
  }
  assert.deepEqual(back, ['none', 'expired', 'revoked'].map(state => [state, true, true]), JSON.stringify(back))
  // The host answers connected, but the authorization is revoked before the page reads the status: no account is left, and the page does not report a connection.
  await page('active')
  host.reply = () => { host.state = 'revoked'; host.row = { ...disconnected(), deviceReconnect: true }; return { site, status: 'connected' } }
  await reconnect()
  assert.match(notice(), /未能核实/)
  assert.doesNotMatch(notice(), /已使用统一登录连接|仍保持断开/)
  // The status cannot be read once the request ended.
  await page('revoked')
  host.reply = () => ({ site, status: 'connected' })
  host.fail = true
  await reconnect()
  host.fail = false
  assert.match(notice(), /未能核实/)
  assert.doesNotMatch(notice(), /已使用统一登录连接|仍保持断开/)
  // A newer refresh supersedes the one after the request: its answer is not used, and the page shows what the newer one read.
  await page('active')
  host.reply = () => ({ site, status: 'connected' })
  host.onStatus = () => { host.onStatus = null; host.row = selected('opaque-two', '账号 2'); act(() => host.event()) }
  await reconnect()
  assert.match(notice(), /未能核实/)
  assert.doesNotMatch(notice(), /已使用统一登录连接|仍保持断开/)
  assert.match(panel().textContent, /账号 2 · 已登录 · 当前账号/)
  // A refresh that says the website has an account now, after an answer that left it disconnected, names that account and does not say it is still disconnected.
  host.state = 'active'
  host.row = disconnected()
  await click(button('刷新状态'))
  host.reply = () => { host.row = selected('opaque-three', '账号 3'); return { site, status: 'unverified' } }
  await reconnect()
  assert.deepEqual([/当前为账号 3/.test(notice()), /仍保持断开/.test(notice())], [true, false])
  // As before: a connection the refresh confirms, a site too busy to reconnect that the refresh shows as disconnected, and a confirmation cancelled.
  host.row = disconnected()
  await click(button('刷新状态'))
  host.reply = () => { host.row = selected('opaque-four', '账号 4'); return { site, status: 'connected', browserProfile: 'opaque-four' } }
  await reconnect()
  assert.deepEqual([/已使用统一登录连接「示例站点」/.test(notice()), Boolean(button('使用统一登录'))], [true, false])
  host.row = disconnected()
  await click(button('刷新状态'))
  host.reply = () => { throw Object.assign(new Error('host-only-detail'), { code: 'HOST_BUSY' }) }
  await reconnect()
  assert.deepEqual([/仍保持断开/.test(notice()), /host-only-detail/.test(panel().textContent), button('使用统一登录').disabled], [true, false, false])
  const count = sent.length
  await click(button('使用统一登录'))
  await act(async () => dialog.getState().resolve(false))
  assert.equal(sent.length, count)
  // Four requests with the button gone, three with it back, and one for each of the six cases after.
  assert.deepEqual(sent, Array.from({ length: 13 }, () => ({ site })))
})

test('a reconnect the host answers connected is a connection only where the status read after it shows the unified login valid and the account the host published for that request selected now: an authorization not valid by then, or another account chosen meanwhile, is not a success, and a success is no longer shown once a later read contradicts it', async t => {
  installApi(t, () => Response.json(snapshot))
  const Settings = (await vite.ssrLoadModule('/src/components/site-login/SiteLoginSettings.jsx')).default
  // The real request check of the desktop, in front of a synthetic host.
  const { sanitizeSiteAuthRequest } = await import('../../../electron/site-auth-ipc.js')
  const site = 'example.org', name = '示例站点'
  const account = (id, label) => ({ browserProfile: id, accountLabel: label, accounts: [{ browserProfile: id, accountLabel: label, selected: true, state: 'logged_in' }] })
  const disconnected = () => ({ browserProfile: undefined, accountLabel: undefined, accounts: [], disconnected: true, deviceReconnect: true })
  // The opaque reference of the account the host published for the request.
  const published = 'opaque-two'
  const host = { state: 'active', row: disconnected(), reply: () => ({ site, status: 'connected', browserProfile: published }), event: null, fail: false }
  window.electronAPI.hasDeviceLogin = true
  window.electronAPI.onSiteAuthEvent = listen => { host.event = listen; return () => {} }
  window.electronAPI.siteAuthControl = async (action, payload) => {
    const request = sanitizeSiteAuthRequest(action, payload)
    if (request.action === 'status') {
      if (host.fail) throw new Error('status unavailable')
      return { mode: 'embedded', device: { state: host.state }, sites: [{ site, name, canManageAccounts: true, flow: null, ...host.row }] }
    }
    assert.equal(request.action, 'reconnect_site')
    return host.reply()
  }
  const panel = () => document.querySelector('.website-connections')
  // The message under the website rows: an alert, or a status line. The unified login row carries a status of its own.
  const notice = () => panel().querySelector('[role="alert"]')?.textContent ?? panel().querySelector('.settings-row > [role="status"]')?.textContent ?? ''
  // Reads the status with the website disconnected and the unified login valid, then confirms a reconnect. The host changes in between are made by each case, with no refresh of the page in between.
  const reconnect = async () => { host.state = 'active'; host.row = disconnected(); await click(button('刷新状态')); await click(button('使用统一登录')); await act(async () => dialog.getState().resolve(true)); await act(async () => {}) }
  await mount(t, Settings, { browserMode: 'embedded' })
  const seen = []
  // The reconnect returns connected, the page reads the status, and nothing changed meanwhile: a connection.
  host.reply = () => { host.row = account(published, '账号 2'); return { site, status: 'connected', browserProfile: published } }
  await reconnect()
  seen.push(['nothing changed', /已使用统一登录连接「示例站点」/.test(notice())])
  // A status event later says the authorization expired: the success of before is not shown any more.
  host.state = 'expired'; host.row = account(published, '账号 2')
  await act(async () => host.event())
  seen.push(['the authorization expires later', /已使用统一登录连接/.test(notice())])
  // The authorization is not valid as the page reads the status after a connected answer. The account is there; the unified login it needs is not. The notice says so and names the state.
  const says = { none: /未连接/, expired: /授权到期/, missing: /缺少登录工具/, update: /版本不匹配/, unavailable: /暂时无法连接/ }
  for (const state of Object.keys(says)) {
    host.reply = () => { host.state = state; host.row = account(published, '账号 2'); return { site, status: 'connected', browserProfile: published } }
    await reconnect()
    seen.push([state, /已使用统一登录连接/.test(notice()), /未能核实/.test(notice()), says[state].test(notice())])
  }
  // The user chose the independent account the website kept while the request ran: the read after it shows that account selected now.
  host.reply = () => { host.row = account('opaque-nine', '账号 9'); return { site, status: 'connected', browserProfile: published } }
  await reconnect()
  seen.push(['another account is selected', /已使用统一登录连接/.test(notice()), /账号已变化.*当前为账号 9/.test(notice())])
  // The answer names no account: the read shows one selected, but nothing says it is the one this request connected.
  host.reply = () => { host.row = account(published, '账号 2'); return { site, status: 'connected' } }
  await reconnect()
  seen.push(['the answer names no account', /已使用统一登录连接/.test(notice()), /未能核实/.test(notice())])
  assert.deepEqual(seen, [
    ['nothing changed', true], ['the authorization expires later', false],
    ...Object.keys(says).map(state => [state, false, true, true]),
    ['another account is selected', false, true], ['the answer names no account', false, true],
  ], JSON.stringify(seen))
})

test('stale account confirmation and a busy site do not switch or retry', async t => {
  installApi(t, () => Response.json(snapshot))
  let refreshed
  let active = 'first'
  const calls = []
  window.electronAPI.onSiteAuthEvent = listen => { refreshed = listen }
  window.electronAPI.siteAuthControl = async (action, input) => {
    if (action === 'status') return { mode: 'embedded', sites: [{
      site: 'example.org', name: '示例站点', canManageAccounts: true, browserProfile: active,
      accounts: ['first', 'second'].map((id, index) => ({ browserProfile: id, selected: id === active, accountLabel: '账号 ' + (index + 1) })),
    }] }
    calls.push([action, input])
    throw new Error('host-only-detail')
  }
  await mount(t, ToolCenter)
  await click(button('网站连接'))
  await click(button('切换'))
  active = 'second'
  await act(async () => refreshed())
  await act(async () => dialog.getState().resolve(true))
  assert.match(document.body.textContent, /账号或登录任务已变化/)
  assert.equal(calls.length, 0)
  await click(button('切换'))
  await act(async () => dialog.getState().resolve(true))
  assert.match(document.body.textContent, /正在进行的任务/)
  assert.doesNotMatch(document.body.textContent, /host-only-detail/)
  assert.equal(calls.length, 1)
})

test('allows stopping a pending takeover, discards its late error and does not dispatch twice', async t => {
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  const calls = []
  window.electronAPI = {
    browserSelectSession: async () => {},
    browserTasks: async () => calls.includes('stop') ? [] : [{ id: 'a', sessionId: 'a', phase: 'running' }],
    browserTaskAction: async (id, action) => {
      calls.push(action)
      if (action === 'takeover') return pending
      return { ok: true }
    },
  }
  await mount(t, BrowserTasks, { sessionId: 'a' })
  await click(button('接管'))
  assert.equal(button('接管').disabled, true)
  assert.equal(button('停止').disabled, false)
  await click(button('停止'))
  await act(async () => finish({ ok: false }))
  assert.deepEqual(calls, ['takeover', 'stop'])
  assert.equal(document.querySelector('.browser-tasks'), null)
})

test('device capability is visible on first render while the live check is still pending', async t => {
  const Settings = (await vite.ssrLoadModule('/src/components/site-login/SiteLoginSettings.jsx')).default
  let finish
  window.electronAPI = { hasDeviceLogin: true, siteAuthControl: async () => new Promise(resolve => { finish = resolve }) }
  await mount(t, Settings, { browserMode: 'embedded' })
  assert.match(document.body.textContent, /OA 统一登录/)
  assert.match(document.body.textContent, /正在检查/)
  assert.equal(button('退出登录'), undefined)
  await act(async () => finish({ mode: 'embedded', device: { state: 'active' }, sites: [] }))
  assert.ok(button('退出登录'))
})

test('consent drawer has no address input, can close before load and ignores stale close events', async t => {
  const { ConsentDrawer } = await vite.ssrLoadModule('/src/components/site-login/BrowserDrawerButton.jsx')
  const requests = []
  let publish
  window.electronAPI = {
    browserDrawer: async request => { requests.push(request) },
    onBrowserDrawerState: handler => { publish = handler; return () => {} },
  }
  await mount(t, ConsentDrawer)
  await act(async () => publish({ id: 'one', loading: true, consent: true }))
  await act(async () => publish({ id: 'other', closed: true, consent: true }))
  const drawer = document.querySelector('aside[aria-label="OA 统一登录"]')
  assert.match(drawer.textContent, /正在打开官方授权页/)
  assert.equal(drawer.querySelector('input'), null)
  await click(drawer.querySelector('[aria-label="关闭授权页并取消连接"]'))
  assert.equal(requests.at(-1).action, 'close')
  await act(async () => publish({ id: 'one', closed: true, consent: true }))
  assert.equal(document.querySelector('aside'), null)
})
