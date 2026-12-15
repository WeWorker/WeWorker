import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { fail } from './browser-session.js'

// Playwright uses a browser transport, even when it controls just one page.
// Model the browser/target operations locally. Only the listed page operations
// may reach the task's own webContents.debugger, never an Electron CDP port.
const operations = new Set([
  'Runtime.enable', 'Runtime.disable', 'Runtime.runIfWaitingForDebugger',
  'Runtime.evaluate', 'Runtime.callFunctionOn', 'Runtime.getProperties',
  'Runtime.releaseObject', 'Runtime.releaseObjectGroup', 'Runtime.addBinding',
  'Runtime.removeBinding', 'Runtime.discardConsoleEntries',
  'Page.getFrameTree', 'Page.enable', 'Page.disable', 'Page.navigate', 'Page.reload',
  'Page.setLifecycleEventsEnabled', 'Page.addScriptToEvaluateOnNewDocument',
  'Page.removeScriptToEvaluateOnNewDocument', 'Page.createIsolatedWorld',
  'Page.getLayoutMetrics', 'Page.captureScreenshot', 'Page.bringToFront',
  'Page.setInterceptFileChooserDialog', 'Page.handleJavaScriptDialog', 'Page.stopLoading',
  'DOM.enable', 'DOM.disable', 'DOM.describeNode', 'DOM.resolveNode', 'DOM.getContentQuads',
  'DOM.getBoxModel', 'DOM.scrollIntoViewIfNeeded', 'DOM.getFrameOwner', 'DOM.getDocument',
  'DOM.querySelector', 'DOM.querySelectorAll', 'DOM.focus', 'DOM.requestNode',
  'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText',
  'Emulation.setFocusEmulationEnabled', 'Emulation.setDeviceMetricsOverride',
  'Emulation.clearDeviceMetricsOverride', 'Emulation.setEmulatedMedia',
  'Network.enable', 'Network.disable', 'Log.enable', 'Log.disable',
  'Accessibility.enable', 'Accessibility.disable', 'Accessibility.getFullAXTree',
])

const events = new Set([
  'Runtime.executionContextCreated', 'Runtime.executionContextDestroyed',
  'Runtime.executionContextsCleared', 'Runtime.bindingCalled',
  'Page.frameAttached', 'Page.frameDetached', 'Page.frameNavigated',
  'Page.frameStartedLoading', 'Page.frameStoppedLoading', 'Page.lifecycleEvent',
  'Page.navigatedWithinDocument', 'Page.domContentEventFired', 'Page.loadEventFired',
  'Page.frameRequestedNavigation', 'Page.javascriptDialogOpening', 'Page.javascriptDialogClosed',
  'Network.requestWillBeSent', 'Network.responseReceived', 'Network.loadingFinished', 'Network.loadingFailed',
])
const denied = () => fail('HOST_SCOPE_DENIED', 'Target unavailable.')
const version = () => ({ protocolVersion: '1.3', product: 'Chrome/' + process.versions.chrome,
  revision: '@0', jsVersion: process.versions.v8, userAgent: 'Mozilla/5.0 Chrome/' + process.versions.chrome })

function connect(socket, entry, changed) {
  const target = entry.task.contents
  const api = target.debugger
  const sessions = new Set()
  const browsers = new Set()
  const parents = new Map()
  const networks = new Set()
  const responses = new Set()
  let primary
  let subscribed = false
  let discovery = false
  const send = data => {
    if (socket.readyState !== 1) return
    const text = JSON.stringify(data)
    if (socket.bufferedAmount + Buffer.byteLength(text) > 16 * 1024 * 1024) socket.terminate()
    else socket.send(text)
  }
  const info = () => ({ targetId: entry.id, browserContextId: entry.id, type: 'page', title: target.getTitle(), url: target.getURL(),
    attached: sessions.size > 0, canAccessOpener: false })
  const emit = (method, params, sessionId) => send({ method, params, sessionId })
  const bind = parent => {
    if (sessions.size >= 8) denied()
    const sessionId = randomUUID()
    sessions.add(sessionId)
    if (!primary) primary = sessionId
    parents.set(sessionId, parent)
    emit('Target.attachedToTarget', { sessionId, targetInfo: info(), waitingForDebugger: false }, parent)
    return sessionId
  }
  const onEvent = (_event, method, params, nested) => {
    if (nested || !primary || !events.has(method) || entry.task.violation) return
    // Never expose ambient headers or alternate targets. Only a response
    // observed by this lease at the granted origin is eligible for capture.
    if (method === 'Network.requestWillBeSent') {
      if (!entry.permitted(params.request?.url)) return
      const { url, method: verb } = params.request
      params = { ...params, request: { url, method: verb, headers: {} }, redirectResponse: undefined,
        initiator: { type: 'other' }, hasExtraInfo: false }
    } else if (method === 'Network.responseReceived') {
      if (!entry.permitted(params.response?.url)) return
      const { url, status, statusText, mimeType, protocol } = params.response
      params = { ...params, response: { url, status, statusText, mimeType, protocol, headers: {} }, hasExtraInfo: false }
      if (['Fetch', 'XHR'].includes(params.type)) {
        if (responses.size >= 100) responses.delete(responses.values().next().value)
        responses.add(params.requestId)
      }
    }
    emit(method, params, primary)
    if (method.startsWith('Network.')) for (const id of networks) if (id !== primary) emit(method, params, id)
    if (method === 'Page.frameNavigated' && !params.frame.parentId && discovery) emit('Target.targetInfoChanged', { targetInfo: info() })
  }
  const onDetach = () => socket.terminate()
  api.attach('1.3')
  api.on('message', onEvent)
  api.once('detach', onDetach)
  socket.once('close', () => {
    api.off('detach', onDetach)
    api.off('message', onEvent)
    if (!target.isDestroyed() && api.isAttached()) api.detach()
    changed()
  })
  socket.on('error', () => socket.terminate())

  const handle = async ({ method, params = {}, sessionId }) => {
    if (entry.task.released || entry.task.violation || target.isDestroyed()) denied()
    if (sessionId && !sessions.has(sessionId) && !browsers.has(sessionId)) denied()
    if (params.targetId && params.targetId !== entry.id) denied()
    if (method === 'Target.getTargetInfo') return { targetInfo: info() }
    if (method === 'Target.setAutoAttach') {
      if (!sessionId && params.autoAttach && !subscribed) {
        subscribed = true
        if (entry.opened) bind()
      }
      return {}
    }
    if (!sessionId || browsers.has(sessionId)) {
      switch (method) {
        case 'Browser.getVersion': return version()
        case 'Browser.getWindowForTarget': return { windowId: 1, bounds: { width: 1440, height: 900, windowState: 'normal' } }
        case 'Target.getBrowserContexts': return { browserContextIds: [] }
        case 'Target.attachToBrowserTarget': {
          if (sessionId || browsers.size >= 4) denied()
          const client = randomUUID()
          browsers.add(client)
          emit('Target.attachedToTarget', { sessionId: client, targetInfo: { targetId: 'browser', type: 'browser' }, waitingForDebugger: false })
          return { sessionId: client }
        }
        case 'Target.getTargets': return { targetInfos: entry.opened ? [info()] : [] }
        case 'Target.setDiscoverTargets':
          discovery = params.discover === true
          if (entry.opened && discovery) emit('Target.targetCreated', { targetInfo: info() })
          return {}
        case 'Target.attachToTarget':
          if (!entry.opened || params.targetId !== entry.id || !sessionId) denied()
          return { sessionId: bind(sessionId) }
        case 'Target.detachFromTarget':
          if (!sessionId && browsers.delete(params.sessionId)) {
            for (const [id, parent] of parents) if (parent === params.sessionId) {
              sessions.delete(id)
              networks.delete(id)
              parents.delete(id)
            }
            emit('Target.detachedFromTarget', { sessionId: params.sessionId, targetId: 'browser' })
            return {}
          }
          if (parents.get(params.sessionId) !== sessionId || !sessions.delete(params.sessionId)) denied()
          parents.delete(params.sessionId)
          networks.delete(params.sessionId)
          if (primary === params.sessionId) primary = undefined
          emit('Target.detachedFromTarget', { sessionId: params.sessionId, targetId: entry.id }, sessionId)
          return {}
        case 'Target.activateTarget':
          if (params.targetId !== entry.id) denied()
          return {}
        default: denied()
      }
    }
    if (method === 'Network.getResponseBody') {
      if (!networks.has(sessionId) || !responses.has(params.requestId)) denied()
      const check = entry.task.assertPage()
      const result = await api.sendCommand(method, { requestId: params.requestId })
      check()
      if (Buffer.byteLength(result.body, result.base64Encoded ? 'base64' : 'utf8') > 4 * 1024 * 1024) denied()
      return result
    }
    if (!operations.has(method) || !entry.opened) denied()
    if (method === 'Network.enable') {
      networks.add(sessionId)
      params = { maxTotalBufferSize: 16 * 1024 * 1024, maxResourceBufferSize: 4 * 1024 * 1024 }
    }
    if (method === 'Network.disable') {
      networks.delete(sessionId)
      if (networks.size) return {}
    }
    if (method === 'Page.navigate' && !entry.permitted(params.url)) denied()
    if (method === 'Page.createIsolatedWorld') params = { ...params, grantUniveralAccess: false }
    if (method === 'Page.captureScreenshot') {
      const privateScreen = await target.executeJavaScriptInIsolatedWorld(101, [{
        code: '!!document.querySelector("input[type=password],input[autocomplete=one-time-code]") || /扫码登录|验证码登录|sign in with (?:a )?qr/i.test(document.body.innerText)',
      }])
      if (privateScreen) denied()
    }
    if (target.getURL() !== 'about:blank') entry.task.assertPage()
    return api.sendCommand(method, params)
  }
  let active = 0
  socket.on('message', async raw => {
    let message
    try { message = JSON.parse(raw.toString()) } catch { socket.terminate(); return }
    const { id, sessionId } = message || {}
    if (!Number.isSafeInteger(id) || ++active > 96) { socket.terminate(); return }
    try {
      send({ id, sessionId, result: await handle(message) })
    } catch {
      send({ id, sessionId, error: { code: -32000, message: 'Scoped page operation unavailable.' } })
    } finally { active-- }
  })
}

/** A random loopback endpoint with a separate header credential per lease.
 * No capability in a URL, target descriptor or user-facing browser status. */
export async function taskTargetTransport({ WebSocketServer, entry }) {
  const key = randomBytes(32).toString('hex')
  const expected = Buffer.from('Bearer ' + key)
  const allowed = req => {
    const actual = Buffer.from(req.headers.authorization || '')
    return !req.headers.origin && !req.headers['sec-fetch-site'] && req.method === 'GET'
      && req.headers.host === '127.0.0.1:' + server.address()?.port
      && actual.length === expected.length && timingSafeEqual(actual, expected)
  }
  const ws = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024, perMessageDeflate: false })
  let socket
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10000, headersTimeout: 5000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    if (!allowed(req) || entry.task.released || entry.task.violation) return res.writeHead(403).end()
    res.setHeader('Content-Type', 'application/json')
    const debuggerUrl = 'ws://' + req.headers.host + '/target'
    const route = req.url.replace(/\/$/, '')
    if (route === '/json/version') return res.end(JSON.stringify({ Browser: version().product, webSocketDebuggerUrl: debuggerUrl }))
    if (route === '/json/list') return res.end(JSON.stringify(entry.opened ? [entry.view()] : []))
    if (route === '/json/activate/' + entry.id && entry.opened) return res.end('{}')
    res.writeHead(404).end()
  })
  server.on('upgrade', (req, stream, head) => {
    if (socket || !allowed(req) || req.url !== '/target' || entry.task.released) return stream.destroy()
    ws.handleUpgrade(req, stream, head, client => {
      socket = client
      try { connect(client, entry, () => { socket = undefined }) } catch { client.terminate() }
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    cdpUrl: 'http://127.0.0.1:' + server.address().port, key,
    close() { socket?.terminate(); ws.close(); server.close(); server.closeAllConnections() },
  }
}
