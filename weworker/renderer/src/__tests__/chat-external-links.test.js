import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { handleChatLinkClick } from '../utils/chat-links.js'
import { useDialogStore } from '../store/dialog.js'

const originalWindow = globalThis.window

afterEach(() => {
  globalThis.window = originalWindow
  useDialogStore.setState({ queue: [] })
})

function linkEvent(href, button = 0) {
  return {
    button,
    defaultPrevented: false,
    currentTarget: { getAttribute: () => href },
    preventDefault() { this.defaultPrevented = true },
  }
}

test('desktop links cancel navigation and send the complete URL to the default browser', async () => {
  const opened = []
  globalThis.window = { electronAPI: { openExternal: async url => opened.push(url) } }
  for (const button of [0, 1]) {
    const event = linkEvent('https://example.com/docs?q=hello#section', button)
    const pending = handleChatLinkClick(event)
    assert.equal(event.defaultPrevented, true, 'navigation must stop before IPC resolves')
    await pending
  }
  assert.deepEqual(opened, Array(2).fill('https://example.com/docs?q=hello#section'))
})

test('web preview uses the native new-tab fallback', async () => {
  globalThis.window = {}
  const event = linkEvent('https://example.com/')
  await handleChatLinkClick(event)
  assert.equal(event.defaultPrevented, false)
})

test('invalid, local and executable URLs never navigate or reach the system shell', async () => {
  globalThis.window = { electronAPI: { openExternal: () => assert.fail('unexpected external launch') } }
  for (const href of ['', undefined, '/relative', 'javascript:alert(1)', 'data:text/html,example', 'file:///example.txt', 'weworker-file://example']) {
    const event = linkEvent(href)
    await handleChatLinkClick(event)
    assert.equal(event.defaultPrevented, true, String(href))
  }
})

test('right click and document anchors do not launch the browser', async () => {
  globalThis.window = { electronAPI: { openExternal: () => assert.fail('unexpected external launch') } }
  for (const event of [linkEvent('https://example.com/', 2), linkEvent('#section')]) {
    await handleChatLinkClick(event)
    assert.equal(event.defaultPrevented, false)
  }
})

test('browser launch failure keeps the chat intact and reports a retryable error', async () => {
  globalThis.window = { electronAPI: { openExternal: async () => { throw new Error('Example failure') } } }
  const event = linkEvent('https://example.com/')
  await handleChatLinkClick(event)
  assert.equal(event.defaultPrevented, true)
  assert.equal(useDialogStore.getState().queue.length, 1)
  assert.match(useDialogStore.getState().queue[0].message, /浏览器/)
})

test('a link to a page of one of the application’s own sites opens in the built-in browser of the conversation', async t => {
  const { onDrawerNavigation } = await import('../utils/drawer-request.js')
  const opened = [], asked = [], requests = []
  globalThis.window = { electronAPI: {
    openExternal: async url => opened.push(url),
    browserDrawer: async request => { asked.push(request); return ['todo.example.com'] },
  } }
  t.after(onDrawerNavigation(url => requests.push(url)))
  for (const href of ['https://todo.example.com/inbox/all?page=2', 'https://example.org/docs', 'https://todo.example.com.evil.org/']) {
    const event = linkEvent(href)
    await handleChatLinkClick(event)
    assert.equal(event.defaultPrevented, true)
  }
  assert.deepEqual(requests, ['https://todo.example.com/inbox/all?page=2'])
  assert.deepEqual(opened, ['https://example.org/docs', 'https://todo.example.com.evil.org/'])
  assert.deepEqual(asked, [{ action: 'sites' }, { action: 'sites' }, { action: 'sites' }])
})

test('links go to the default browser when the built-in browser cannot answer, and a request without a drawer is dropped', async t => {
  const { onDrawerNavigation } = await import('../utils/drawer-request.js')
  const opened = []
  globalThis.window = { electronAPI: {
    openExternal: async url => opened.push(url),
    browserDrawer: async () => { throw new Error('当前浏览器模式不支持此操作。') },
  } }
  await handleChatLinkClick(linkEvent('https://todo.example.com/'))
  assert.deepEqual(opened, ['https://todo.example.com/'])
  assert.equal(useDialogStore.getState().queue.length, 0)

  globalThis.window = { electronAPI: {
    openExternal: async url => opened.push(url),
    browserDrawer: async () => ['todo.example.com'],
  } }
  await handleChatLinkClick(linkEvent('https://todo.example.com/'))
  assert.deepEqual(opened, ['https://todo.example.com/'], 'nothing is opened outside when no drawer listens')

  let heard
  const listen = onDrawerNavigation(url => { heard = url })
  t.after(listen)
  await handleChatLinkClick(linkEvent('https://todo.example.com/'))
  assert.equal(heard, 'https://todo.example.com/')
})
