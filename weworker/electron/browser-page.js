import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { fail, uploadFiles } from './browser-session.js'

const maxBody = 512 * 1024
const maxResult = 4 * 1024 * 1024

/** Network capture belongs to the task's webContents. It survives an allowed
 * navigation continuation, never a new task, login or manual takeover. */
function captureRequests(debuggerApi, validate) {
  let active
  const observe = async (_event, name, params) => {
    const state = active
    if (!state) return
    const id = params.requestId
    if (name === 'Network.responseReceived') {
      const { url, status } = params.response
      if (state.entries.length + state.pending.size >= 16 || !url.includes(state.pattern)) return
      try { validate(url) } catch { return }
      state.pending.set(id, { url, status })
    } else if (state.pending.has(id) && (name === 'Network.loadingFinished' || name === 'Network.loadingFailed')) {
      const entry = state.pending.get(id)
      state.pending.delete(id)
      try {
        if (name !== 'Network.loadingFinished') throw Error()
        const result = await debuggerApi.sendCommand('Network.getResponseBody', { requestId: id })
        const bytes = Buffer.from(result.body, result.base64Encoded ? 'base64' : 'utf8')
        const cap = Math.min(maxBody, state.left)
        state.left -= Math.min(bytes.length, cap)
        entry.responsePreview = bytes.subarray(0, cap).toString('utf8')
        entry.truncated = bytes.length > cap
        entry.responseBodyTruncated = entry.truncated
        entry.responseBodyFullSize = bytes.length
        entry.bodyState = entry.truncated ? 'truncated' : bytes.length ? 'complete' : 'empty'
      } catch { entry.bodyState = 'unavailable'; entry.responseBodyError = 'BODY_UNAVAILABLE' }
      if (state === active) state.entries.push(entry)
    }
  }
  debuggerApi.on('message', observe)
  return {
    async start({ pattern }) {
      if (!pattern || typeof pattern !== 'string' || pattern.length > 256) fail('INVALID_ARGS', 'Invalid network pattern.')
      active = { pattern, entries: [], pending: new Map(), left: 2 * 1024 * 1024 }
      await debuggerApi.sendCommand('Network.enable', { maxTotalBufferSize: 12 * 1024 * 1024, maxResourceBufferSize: maxResult })
      return { started: true }
    },
    async read({ waitMs = 0, finish = true }, signal) {
      if (!active) fail('CAPTURE_NOT_STARTED', 'No active capture.')
      if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > 20000) fail('INVALID_ARGS', 'Invalid wait time.')
      const deadline = Date.now() + waitMs
      while (active && !active.entries.length && Date.now() < deadline) await delay(40, undefined, { signal })
      if (!active) fail('HOST_DOCUMENT_CHANGED', 'Capture no longer active.')
      const entries = active.entries.slice()
      if (finish) { active = null; await debuggerApi.sendCommand('Network.disable') }
      return { entries }
    },
    dispose() { active = null; debuggerApi.off('message', observe) },
  }
}

// Runs only in the fresh isolated world, with a new binding for each document.
function installHelpers(binding) {
  let next = 0
  const pending = new Map()
  window.__webcliHostHelper = (action, payload = {}) => new Promise((resolve, reject) => {
    const id = ++next
    const body = JSON.stringify({ id, action, payload })
    if (body.length > 1024 * 1024 || pending.size >= 16) throw Error('Host helper limit exceeded.')
    pending.set(id, { resolve, reject })
    window[binding](body)
  })
  window.__webcliReply = (id, error, value) => {
    const call = pending.get(id)
    if (!call) return
    pending.delete(id)
    if (error) call.reject(Object.assign(Error('Host helper failed.'), { code: error }))
    else call.resolve(value)
  }
}

async function isolated(contents, script, helper, check) {
  const api = contents.debugger
  const send = (command, body) => api.sendCommand(command, body)
  const root = async () => (await send('Page.getFrameTree')).frameTree.frame
  const frame = await root()
  const nonce = randomBytes(16).toString('hex')
  const binding = 'bridge_' + nonce
  const { executionContextId: contextId } = await send('Page.createIsolatedWorld', {
    frameId: frame.id, worldName: 'adapter-' + nonce, grantUniveralAccess: false,
  })
  const evaluate = async expression => {
    check()
    if ((await root()).loaderId !== frame.loaderId) fail('HOST_DOCUMENT_CHANGED', 'Document changed.')
    const response = await send('Runtime.evaluate', { contextId, expression, awaitPromise: true, returnByValue: true })
    check()
    if (response.exceptionDetails) fail('ADAPTER_EXECUTION_FAILED', 'Isolated script failed.')
    return response.result.value
  }
  let closed = false
  let queue = Promise.resolve()
  let count = 0
  const processCall = async raw => {
    if (closed || raw.length > 1024 * 1024 || ++count > 256) return
    const { id, action, payload } = JSON.parse(raw)
    if (!Number.isSafeInteger(id)) return
    let error = null
    let result = null
    try {
      check()
      result = await helper(action, payload)
      if (Buffer.byteLength(JSON.stringify(result ?? null)) > maxResult) fail('HOST_PAYLOAD_TOO_LARGE', 'Helper response too large.')
    } catch (cause) { error = cause?.code || 'HOST_HELPER_FAILED'; result = null }
    if (!closed) await evaluate('window.__webcliReply(...' + JSON.stringify([id, error, result]) + ')')
  }
  const listener = (_event, name, params) => {
    if (name === 'Runtime.bindingCalled' && params.name === binding && params.executionContextId === contextId) {
      queue = queue.then(() => processCall(params.payload)).catch(() => {})
    }
  }
  api.on('message', listener)
  try {
    await send('Runtime.addBinding', { name: binding, executionContextId: contextId })
    await evaluate('(' + installHelpers.toString() + ')(' + JSON.stringify(binding) + ')')
    const raw = await evaluate(script)
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > maxResult) fail('HOST_INVALID_PAGE_RESULT', 'Invalid result.')
    const parsed = JSON.parse(raw)
    if (parsed?.ok !== true) fail(parsed?.error?.code || 'ADAPTER_EXECUTION_FAILED', 'Page command failed.')
    return parsed.result
  } finally {
    closed = true
    api.off('message', listener)
    await send('Runtime.removeBinding', { name: binding }).catch(() => {})
  }
}

async function setFileInput(contents, payload, grant, check) {
  const files = uploadFiles(payload.files, grant)
  if (typeof payload.selector !== 'string' || !payload.selector || payload.selector.length > 4096) fail('INVALID_ARGS', 'Invalid input selector.')
  const send = (name, body) => contents.debugger.sendCommand(name, body)
  const { root } = await send('DOM.getDocument')
  const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: payload.selector })
  const { node } = await send('DOM.describeNode', { nodeId })
  if (node.localName !== 'input' || !node.attributes.some((name, index) => index % 2 === 0 && name === 'type' && node.attributes[index + 1] === 'file')) {
    fail('HOST_FILE_DENIED', 'Expected a file input.')
  }
  check()
  await send('DOM.setFileInputFiles', { nodeId, files })
  return { count: files.length }
}

/** No browser-level debugging endpoint is enabled. The local CDP session never
 * leaves main and exposes only helpers on this task's own WebContentsView. */
export async function runAdapterPage({ contents, request, grant, signal, navigate, assertPage, helper, scope, selectFiles }) {
  if (typeof request.script !== 'string' || request.script.length > maxResult) fail('HOST_INVALID_PAGE_REQUEST', 'Invalid script.')
  const api = contents.debugger
  await navigate(request.initialUrl)
  api.attach('1.3')
  const capture = captureRequests(api, url => scope(url, grant.origins))
  let uploaded = false
  try {
    await api.sendCommand('Runtime.enable')
    let url
    for (let hop = 0; hop <= 4; hop++) {
      if (url) await navigate(url)
      const check = assertPage()
      const result = await isolated(contents, request.script, async (action, payload) => {
        switch (action) {
          case 'network_capture_start': return capture.start(payload)
          case 'network_capture_read': return capture.read(payload, signal)
          case 'set_file_input': {
            if (uploaded) fail('HOST_ALREADY_DISPATCHED', 'Upload cannot be repeated.')
            uploaded = true
            const { files } = await selectFiles(payload, check)
            return setFileInput(contents, payload, files ? { ...grant, files } : grant, check)
          }
          default: return helper(action, payload, check)
        }
      }, check)
      check()
      if (!result || typeof result !== 'object') return result
      if (['__after', '__cdp_action', '__webcli_page_query'].some(key => Object.hasOwn(result, key))) {
        fail('HOST_UNSUPPORTED_CONTINUATION', 'Unsupported continuation.')
      }
      if (!Object.hasOwn(result, '__webcli_navigation')) return result
      const next = result.__webcli_navigation
      if (next?.version !== 1 || typeof next.resume !== 'boolean') fail('HOST_INVALID_CONTINUATION', 'Invalid navigation.')
      url = scope(next.url, grant.pageHosts).href
      if (!next.resume) { await navigate(url); return next.result ?? { status: 'navigation_complete' } }
      if (grant.write) fail('HOST_WRITE_REPLAY_DENIED', 'Write commands cannot be replayed.')
    }
    fail('HOST_NAVIGATION_LIMIT', 'Too many navigation requests.')
  } finally {
    capture.dispose()
    if (!contents.isDestroyed() && api.isAttached()) api.detach()
  }
}
