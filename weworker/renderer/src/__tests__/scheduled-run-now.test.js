import test, { before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'

let server, dom, root, createRoot, View, store, settings, dialogs, notices, calls, task, runResponse, patchResponse, running
const globals = new Map()
before(async () => {
  dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
  for (const [name, value] of Object.entries({ window: dom.window, document: dom.window.document,
    navigator: dom.window.navigator, localStorage: dom.window.localStorage,
    ShadowRoot: dom.window.ShadowRoot, IS_REACT_ACT_ENVIRONMENT: true })) {
    globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  }
  globals.set('fetch', Object.getOwnPropertyDescriptor(globalThis, 'fetch'))
  ;({ createRoot } = await import('react-dom/client'))
  server = await createServer({ root: fileURLToPath(new URL('../../', import.meta.url)), configFile: false,
    plugins: [react()], server: { middlewareMode: true, hmr: false, watch: null }, appType: 'custom', logLevel: 'silent' })
  View = (await server.ssrLoadModule('/src/components/scheduled/TaskConfigView.jsx')).default
  store = (await server.ssrLoadModule('/src/store/scheduled-tasks.js')).useScheduledTasksStore
  dialogs = (await server.ssrLoadModule('/src/store/dialog.js')).useDialogStore
  notices = (await server.ssrLoadModule('/src/store/notifications.js')).useNotificationsStore
  settings = (await server.ssrLoadModule('/src/store/settings.js')).useSettingsStore
})
beforeEach(() => {
  calls = []; running = false
  task = { id: 'fixture-task', title: 'Example task', cron_expression: '0 9 * * 1,2',
    prompt_template: 'Summarize example data', notify_channels: [], enabled: false }
  store.setState({ tasks: [task], executions: { [task.id]: [] }, startingTasks: {}, runningTasks: {}, configDrafts: {}, configSaveErrors: {} })
  dialogs.setState({ queue: [] })
  notices.setState({ notices: [] })
  settings.setState({ channels: { wecom: { enabled: true } } })
  runResponse = async () => { running = true; return Response.json({ status: 'started' }, { status: 202 }) }
  patchResponse = async (patch) => { task = { ...task, ...patch }; return Response.json(task) }
  globalThis.fetch = async (url, options = {}) => {
    const patch = options.method === 'PATCH' ? JSON.parse(options.body) : undefined
    calls.push({ path: new URL(url).pathname, method: options.method || 'GET', patch })
    if (options.method === 'PATCH') return patchResponse(patch)
    if (options.method === 'POST') return runResponse()
    return Response.json({ task, running, executions: running ? [{ id: 'fixture-run', status: 'running' }] : [] })
  }
  root = createRoot(document.getElementById('root'))
})
afterEach(async () => { await act(async () => root.unmount()) })
after(async () => {
  await server?.close(); dom?.window.close()
  for (const [name, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else delete globalThis[name]
  }
})
const button = text => [...document.querySelectorAll('button')].find(el => el.textContent.trim() === text)
async function render() { await act(async () => root.render(React.createElement(View, { taskId: task.id }))) }

test('disabled task can run immediately, refresh history, and display running state without PATCHing schedule', async () => {
  await render()
  assert.ok(button('立即执行'))
  await act(async () => button('立即执行').click())
  assert.equal(button('执行中…').disabled, true)
  assert.equal(calls.filter(call => call.method === 'POST').length, 1)
  assert.equal(calls.some(call => call.method === 'PATCH'), false)
  assert.equal(store.getState().tasks[0].enabled, false)
  assert.equal(store.getState().executions[task.id][0].id, 'fixture-run')
  await act(async () => { running = false; await store.getState().loadExecutions(task.id) })
  assert.equal(button('立即执行').disabled, false)
})

test('immediate execution saves pending changes before starting', async () => {
  await render()
  assert.equal(button('保存'), undefined)
  await act(async () => button('每小时').click())
  await act(async () => button('立即执行').click())
  const writes = calls.filter(call => call.method !== 'GET')
  assert.deepEqual(writes.map(call => call.method), ['PATCH', 'POST'])
  assert.deepEqual(writes[0].patch, { cron_expression: '0 * * * 1,2' })
  assert.equal(notices.getState().notices.at(-1).message, '定时任务已保存')
})

test('coalesces edits and saves their latest values after leaving the task page', async () => {
  await render()
  const textarea = document.querySelector('textarea[aria-label="任务描述"]')
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
  await act(async () => button('每小时').click())
  for (const value of ['First draft', 'Final draft']) {
    await act(async () => {
      setValue.call(textarea, value)
      textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
  }
  await act(async () => document.querySelector('[aria-label="通过企业微信发送通知"]').click())
  assert.equal(calls.some(call => call.method === 'PATCH'), false)
  await act(async () => root.render(null))
  await new Promise(resolve => setTimeout(resolve, 750))
  assert.deepEqual(calls.filter(call => call.method === 'PATCH').map(call => call.patch), [
    { cron_expression: '0 * * * 1,2', prompt_template: 'Final draft', notify_channels: ['wecom'] },
  ])
  assert.equal(store.getState().configDrafts[task.id], undefined)
  assert.equal(notices.getState().notices.at(-1).type, 'success')
})

test('keeps failed edits and lets the user retry without starting the old configuration', async () => {
  patchResponse = async () => Response.json({ error: 'Fixture save rejection' }, { status: 500 })
  await render()
  await act(async () => button('每小时').click())
  await act(async () => button('立即执行').click())
  assert.equal(calls.some(call => call.method === 'POST'), false)
  assert.equal(store.getState().configDrafts[task.id].cron_expression, '0 * * * 1,2')
  assert.match(notices.getState().notices.at(-1).message, /定时任务保存失败/)
  patchResponse = async (patch) => { task = { ...task, ...patch }; return Response.json(task) }
  await act(async () => button('重试').click())
  assert.equal(button('重试'), undefined)
  assert.equal(store.getState().configDrafts[task.id], undefined)
})

test('waits for a newer edit when immediate execution overlaps a save', async () => {
  const save = patchResponse
  let releaseFirstSave
  let firstSaveStarted
  const firstSave = new Promise(resolve => { firstSaveStarted = resolve })
  patchResponse = async (patch) => {
    if (patch.prompt_template === 'First edit') {
      await new Promise(resolve => {
        releaseFirstSave = resolve
        firstSaveStarted()
      })
    }
    return save(patch)
  }

  store.getState().queueTaskConfig(task.id, { prompt_template: 'First edit' })
  const saving = store.getState().flushTaskConfig(task.id)
  await firstSave
  store.getState().queueTaskConfig(task.id, { prompt_template: 'Latest edit' })
  const runningNow = store.getState().runTask(task.id)
  assert.deepEqual(calls.map(call => call.method), ['PATCH'])
  releaseFirstSave()
  await Promise.all([saving, runningNow])

  const writes = calls.filter(call => call.method !== 'GET')
  assert.deepEqual(writes.map(call => call.method), ['PATCH', 'PATCH', 'POST'])
  assert.deepEqual(writes[1].patch, { prompt_template: 'Latest edit' })
  assert.equal(store.getState().configDrafts[task.id], undefined)
  assert.equal(notices.getState().notices.length, 1)
})

test('failed start reports an error and permits retry', async () => {
  runResponse = async () => Response.json({ error: 'Fixture rejection' }, { status: 409 })
  await render()
  await act(async () => button('立即执行').click())
  assert.equal(button('立即执行').disabled, false)
  assert.equal(dialogs.getState().queue[0].message, 'Fixture rejection')
})

test('rapid repeated starts send only one request', async () => {
  let finish
  runResponse = () => new Promise(resolve => { finish = () => { running = true; resolve(Response.json({ status: 'started' }, { status: 202 })) } })
  const first = store.getState().runTask(task.id)
  await new Promise(resolve => setImmediate(resolve))
  await store.getState().runTask(task.id)
  assert.equal(calls.filter(call => call.method === 'POST').length, 1)
  finish(); await first
})
