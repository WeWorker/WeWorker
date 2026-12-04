import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const main = readFileSync(new URL('../main.js', import.meta.url), 'utf8')
const picker = main.slice(main.indexOf('let adapterPickerOpen ='), main.indexOf('const webwrightModelToken ='))
function fixture(overrides = {}) {
  let pick
  const input = Buffer.from('fixture ZIP bytes'), reference = 'fixture-reference', calls = []
  const preview = { upload_id: 'fixture-preview', name: 'example.adapter' }
  const context = {
    ipcMain: { handle: (_name, handler) => { pick = handler } }, mainWindow: {},
    confirmation: { accepts: () => true }, servicePorts: { backend: 8765 },
    pythonManager: { getStatus: () => 'running', getUrl: () => 'http://127.0.0.1:8765' },
    dialog: { showOpenDialog: async () => ({ filePaths: ['example.zip'] }) },
    fs: { promises: { open: async () => ({
      stat: async () => ({ isFile: () => true, size: input.length }), close: async () => {},
      read: async (buffer, offset, length) => ({ bytesRead: input.copy(buffer, offset, offset, offset + length) }),
    }) } },
    chatRequestStorage: {
      stage: async (...args) => { calls.push(['stage', ...args]); return reference },
      release: async (...args) => { calls.push(['release', ...args]) },
    },
    httpAuthToken: 'fixture-auth', AbortSignal, URL, Buffer,
    fetch: async (url, init) => { calls.push(['fetch', url.href, init]); return Response.json(preview) },
    ...overrides,
  }
  runInNewContext(picker, context)
  return { pick: () => pick({}), context, calls, preview, input, reference }
}

test('native picker stages bytes locally and passes only a one-use reference to the owned backend', async () => {
  const f = fixture()
  assert.deepEqual(await f.pick(), f.preview)
  const [stage, request, release] = f.calls
  assert.deepEqual(stage, ['stage', 'adapter-hub-preview', JSON.stringify({ zip: f.input.toString('base64') })])
  assert.equal(request[1], 'http://127.0.0.1:8765/adapter-hub/publisher/preview-local')
  assert.equal(request[2].redirect, 'error')
  assert.deepEqual(JSON.parse(request[2].body), { reference: f.reference })
  assert.deepEqual(release, ['release', 'adapter-hub-preview', f.reference])
})

test('picker ignores concurrent dialogs and rechecks the requesting frame after native selection', async () => {
  let resolveDialog, allowed = true
  const f = fixture({ dialog: { showOpenDialog: () => new Promise(resolve => { resolveDialog = resolve }) },
    confirmation: { accepts: () => allowed } })
  const pending = f.pick()
  assert.equal(await f.pick(), null)
  allowed = false; resolveDialog({ filePaths: ['example.zip'] })
  await assert.rejects(pending, /关闭/)
  await assert.rejects(f.pick(), /本地服务/)
  assert.deepEqual(f.calls, [])
})

test('picker rejects a foreign endpoint and releases its reference even when preview delivery fails', async () => {
  for (const url of ['https://example.com', 'http://127.0.0.1:9000', 'http://127.0.0.1:8765']) {
    const f = fixture({ pythonManager: { getStatus: () => 'running', getUrl: () => url },
      fetch: async () => { assert.equal(url, 'http://127.0.0.1:8765'); return Response.json({}, { status: 400 }) } })
    await assert.rejects(f.pick(), /地址无效|无法读取/)
    assert.deepEqual(f.calls.at(-1), ['release', 'adapter-hub-preview', f.reference])
  }
})
