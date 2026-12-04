import assert from 'node:assert/strict'
import { EventEmitter, getEventListeners } from 'node:events'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createHubPublishConfirmation } from '../hub-publish-confirmation.js'

const rendererURL = 'file:///test/renderer/dist/index.html'
const channel = 'adapter-hub:publish-confirmation'
const who = { userid: 'validated-user', hidden: 'private' }
const what = { name: 'my.adapter', version: '1.2', bytes: Buffer.from('private') }
function fixture(options = {}) {
  const sent = []
  const frame = { url: rendererURL, send: (...args) => sent.push(args) }
  const contents = { mainFrame: frame, isDestroyed: () => false, isLoadingMainFrame: () => false }
  const owner = { webContents: contents, isDestroyed: () => false }
  const event = { sender: contents, senderFrame: frame }
  const controller = new AbortController()
  const broker = createHubPublishConfirmation({ rendererURL, getWindow: () => owner, ...options })
  const ask = () => broker.confirm(who, what, controller.signal, 'preview')
  const reply = (approved, confirmationId = sent.at(-1)[1].confirmationId) => broker.respond(event, 'preview', confirmationId, approved)
  return { broker, event, frame, contents, owner, ask, reply, sent, controller }
}

test('only a matching boolean reply from the active main frame consumes the one-use nonce', async () => {
  const f = fixture()
  const prompt = f.ask(), [[name, payload]] = f.sent, { confirmationId: nonce } = payload
  assert.equal(name, channel)
  assert.ok(typeof nonce === 'string' && nonce.length >= 32)
  assert.deepEqual(payload, { uploadId: 'preview', confirmationId: nonce, userid: who.userid, name: what.name, version: what.version })
  assert.equal(await f.ask(), false)
  assert.equal(f.broker.respond({ ...f.event, sender: {} }, 'preview', nonce, true), false)
  assert.equal(f.broker.respond({ ...f.event, senderFrame: { ...f.frame } }, 'preview', nonce, true), false)
  assert.equal(f.broker.respond(f.event, 'other-upload', nonce, true), false)
  assert.equal(f.reply(true, 'incorrect'), false)
  assert.equal(f.reply('true'), false)
  assert.equal(f.reply(false), true)
  assert.equal(f.reply(true), false)
  assert.equal(await prompt, false)
  const next = f.ask()
  assert.notEqual(f.sent[1][1].confirmationId, nonce)
  assert.equal(f.reply(true, nonce), false)
  assert.equal(f.reply(true), true)
  assert.equal(f.reply(true), false)
  assert.equal(await next, true)
  assert.equal(getEventListeners(f.controller.signal, 'abort').length, 0)
})

test('abort, failed IPC delivery, or silence deny consent and invalidate the reply', async () => {
  const f = fixture(), aborted = f.ask()
  f.controller.abort()
  assert.equal(f.reply(true), false)
  assert.equal(await aborted, false)
  assert.equal(await f.ask(), false)
  assert.equal(f.sent.length, 1)
  const g = fixture({ timeoutMs: 10 }), expired = g.ask()
  assert.equal(await expired, false)
  assert.equal(g.reply(true), false)
  assert.equal(getEventListeners(g.controller.signal, 'abort').length, 0)
  g.frame.send = () => { throw new Error('frame disposed') }
  assert.equal(await g.ask(), false)
  assert.equal(getEventListeners(g.controller.signal, 'abort').length, 0)
})

test('do not prompt or accept replies in a detached, loading, foreign, or destroyed document', async () => {
  for (const invalidate of [
    f => { f.frame.detached = true },
    f => { f.contents.isLoadingMainFrame = () => true },
    f => { f.frame.url = 'file:///test/renderer/dist/other.html' },
    f => { f.frame.url = 'https://remote.example.org/' },
    f => { f.contents.isDestroyed = () => true },
    f => { f.owner.isDestroyed = () => true },
  ]) {
    const before = fixture(); invalidate(before)
    assert.equal(await before.ask(), false); assert.equal(before.sent.length, 0)
    const f = fixture(), prompt = f.ask(); invalidate(f)
    assert.equal(f.reply(true), false)
    f.controller.abort(); assert.equal(await prompt, false)
  }
  const f = fixture(), stale = f.ask(), replacement = { ...f.frame }
  f.contents.mainFrame = replacement
  assert.equal(f.reply(true), false)
  assert.equal(f.broker.respond({ ...f.event, senderFrame: replacement }, 'preview', f.sent[0][1].confirmationId, true), false)
  f.controller.abort(); assert.equal(await stale, false)
})

test('public preload exposes the picker but not a desktop Passport publishing capability', () => {
  let api
  runInNewContext(readFileSync(new URL('../preload.js', import.meta.url), 'utf8'), {
    require: () => ({ contextBridge: { exposeInMainWorld: (_key, value) => { api = value } } }),
    window: { addEventListener() {} }, process: { platform: 'win32', argv: [] },
  })
  assert.equal(typeof api.pickAdapterHubPackage, 'function')
  for (const key of ['publishAdapterHubWithSession', 'cancelAdapterHubSessionPublish', 'onAdapterHubPublishConfirmation',
    'respondAdapterHubPublishConfirmation', 'getAdapterHubSessionStatus', 'logoutAdapterHubSession']) assert.equal(key in api, false)
})

test('preload forwards only consent data, unsubscribes its own listener, and invokes the fixed reply channel', async () => {
  let api
  const calls = [], received = [], ipcRenderer = Object.assign(new EventEmitter(), {
    invoke: async (...args) => { calls.push(args); return true },
  })
  runInNewContext(readFileSync(new URL('../preload.js', import.meta.url), 'utf8'), {
    require: () => ({ ipcRenderer, contextBridge: { exposeInMainWorld: (_key, value) => { api = value } } }),
    window: { addEventListener() {} }, process: { platform: 'win32', argv: ['--weworker-hub-passport'] },
  })
  const off = api.onAdapterHubPublishConfirmation((...args) => received.push(args))
  const ignored = api.onAdapterHubPublishConfirmation(() => assert.fail('unsubscribed listener ran'))
  ignored()
  const data = { uploadId: 'upload', confirmationId: 'nonce', userid: 'me', name: 'adapter', version: '1.2' }
  ipcRenderer.emit(channel, { sender: 'must not leak' }, { ...data, secret: 'must not leak' })
  assert.equal(received.length, 1); assert.equal(received[0].length, 1)
  assert.deepEqual({ ...received[0][0] }, data)
  off(); assert.equal(ipcRenderer.listenerCount(channel), 0)
  assert.equal(await api.respondAdapterHubPublishConfirmation('upload', 'nonce', false), true)
  assert.deepEqual(calls, [['adapter-hub:publish-confirmation-response', 'upload', 'nonce', false]])
})
