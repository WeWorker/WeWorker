/**
 * Browser Host SDK. The host authenticates the task BEFORE allocating a channel.
 * Child processes receive capability for one invocation, never the issuing key.
 * No Electron imports, profile lookup or service startup on import.
 */
import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { businessDigest } from './call-identity.js'
import { HOST_MAX_BYTES, hostError } from './host-client.js'
import { hostMatchesPattern } from './host-scope.js'
import { buildAdapterCatalog } from './adapter-catalog.js'
export { WebSocketServer } from 'ws'

/** Use the same selection and profile digest checks as a normal call.
 * No locally substituted package is granted a built-in login target. */
function enabledBuiltins(env, requireLogin) {
  const catalog = buildAdapterCatalog({ env })
  const sites = new Map()
  for (const { manifest, source, digest } of catalog.effective) {
    if (source === 'builtin' && (!requireLogin || manifest.auth?.login_url) && manifest.enabled !== false) {
      sites.set(manifest.name, { ...manifest, profile: catalog.profile, digest })
    }
  }
  return sites
}

export const builtinBrowserSites = env => enabledBuiltins(env, true)
export const builtinDrawerSites = env => enabledBuiltins(env, false)

const deny = (code, message) => { throw hostError(code, message) }
const record = value => value && typeof value === 'object' && !Array.isArray(value)
const accessDenied = () => deny('HOST_SCOPE_DENIED', 'The target is outside this task’s grant.')

/** A host string permits HTTPS on the standard port. Plain HTTP, ports and loopback
 * always require an exact origin in the trusted grant, including the scheme. */
export function scopedBrowserUrl(value, grants) {
  let url
  try { url = new URL(value) } catch { return accessDenied() }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hostname.endsWith('.')) return accessDenied()
  const match = grants?.some(pattern => pattern === url.origin
    || (url.protocol === 'https:' && !url.port && !/^(localhost|127\.|\[|0\.0\.0\.0)/.test(url.hostname)
      && typeof pattern === 'string' && hostMatchesPattern(url.hostname, pattern)))
  if (!match) return accessDenied()
  return url
}

export async function listenBrowserHost(pathname, handle, { maxBytes = HOST_MAX_BYTES, onDisconnect } = {}) {
  const token = randomBytes(32).toString('hex')
  const expected = Buffer.from('Bearer ' + token)
  let closed = false
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 15000, headersTimeout: 5000 }, async (req, res) => {
    const auth = Buffer.from(req.headers.authorization || '')
    const forbidden = closed || req.method !== 'POST' || req.url !== pathname
      || req.headers.host !== '127.0.0.1:' + server.address()?.port
      || req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined
      || !/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '')
      || auth.length !== expected.length || !timingSafeEqual(auth, expected)
    res.setHeader('content-type', 'application/json')
    res.setHeader('cache-control', 'no-store')
    if (forbidden) return res.writeHead(403).end('{}')
    if (Number(req.headers['content-length']) > maxBytes) return res.writeHead(413).end('{}')
    const controller = new AbortController()
    res.once('close', () => {
      if (!res.writableEnded) { controller.abort(); onDisconnect?.() }
    })
    try {
      const chunks = []
      let length = 0
      for await (const chunk of req) {
        length += chunk.length
        if (length > maxBytes) return res.writeHead(413).end('{}')
        chunks.push(chunk)
      }
      let value
      try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
      if (!record(value)) return res.writeHead(400).end('{}')
      controller.signal.throwIfAborted()
      const body = JSON.stringify(await handle(value, controller.signal))
      if (Buffer.byteLength(body) > maxBytes) deny('HOST_PAYLOAD_TOO_LARGE', 'Response too large.')
      res.end(body)
    } catch (error) {
      if (res.destroyed) return
      const code = /^(?:HOST_[A-Z_]+|AUTH_REQUIRED|PAGE_CONTEXT_REQUIRED|INVALID_ARGS|RESULT_UNKNOWN|ADAPTER_EXECUTION_FAILED)$/.test(error?.code)
        ? error.code : 'HOST_CALL_FAILED'
      // Do not relay exception messages, URLs, private paths or request data.
      res.end(JSON.stringify({ schemaVersion: 1, ok: false, error: { code, message: 'Browser operation failed (' + code + ').' } }))
    }
  })
  server.maxConnections = 32
  server.keepAliveTimeout = 1000
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    endpoint: 'http://127.0.0.1:' + server.address().port + pathname, token,
    close() {
      if (closed) return
      closed = true
      server.close()
      server.closeAllConnections()
    },
  }
}

/** A child may narrow, but never expand, its caller's grant. */
function narrow(grants, patterns) {
  if (!Array.isArray(patterns) || !patterns.length || patterns.length > 128) return accessDenied()
  return [...new Set(patterns.flatMap(pattern => {
    if (typeof pattern !== 'string' || !/^(?:\*\.)?[a-z0-9.-]+$/.test(pattern)) return accessDenied()
    return grants.filter(grant => {
      if (grant === pattern) return true
      if (grant.includes('://')) return hostMatchesPattern(scopedBrowserUrl(grant, [grant]).hostname, pattern)
      return !pattern.startsWith('*.') && hostMatchesPattern(pattern, grant)
    }).map(grant => grant.includes('://') ? grant : pattern)
  }))]
}

export async function createBrowserHost({ invocation, driver, signal, timeoutMs = 120000, onRelease }) {
  const grant = structuredClone(invocation)
  if (!record(grant) || !grant.sessionId || !grant.taskId || !grant.tool || !Array.isArray(grant.origins)
    || grant.origins.some(value => typeof value !== 'string') || !record(grant.args ?? {})) {
    deny('HOST_INVALID_TASK', 'Missing trusted task context.')
  }
  const argsDigest = businessDigest(grant.args ?? {})
  const abort = new AbortController()
  const stop = () => abort.abort()
  signal?.throwIfAborted()
  signal?.addEventListener('abort', stop, { once: true })
  let prepared = false
  let dispatched = false
  let busy = false
  let total = 0
  let authority
  const serve = async message => {
    abort.signal.throwIfAborted()
    if (message.schemaVersion !== 1) deny('HOST_PROTOCOL_ERROR', 'Unsupported protocol version.')
    if (busy || ++total > 256) deny('HOST_BUSY', 'Task is busy or request limit exceeded.')
    busy = true
    try {
      if (message.operation === 'browser') {
        const discovery = (message.command === 'doctor' && grant.tool === 'host.catalog') || message.command === 'help'
        const expected = grant.tool === 'screenshot' ? 'screenshot' : 'browser.' + message.command
        if (!discovery && (grant.tool !== expected || (grant.tool === 'screenshot' && message.command !== 'screenshot')
          || businessDigest(message.args || {}) !== argsDigest)) {
          return accessDenied()
        }
        if (dispatched) deny('HOST_ALREADY_DISPATCHED', 'Invocation already dispatched.')
        dispatched = true
      } else if (message.operation === 'adapter.prepare') {
        if (prepared || dispatched) deny('HOST_ALREADY_DISPATCHED', 'Invocation already prepared.')
        if (message.invokedCommand !== grant.tool || (grant.toolId || grant.tool) !== message.name + '.' + message.commandId
          || grant.tool.startsWith('browser.') || message.argsDigest !== argsDigest
          || (grant.digest !== undefined && grant.digest !== message.digest)
          || (grant.profile !== undefined && grant.profile !== message.profile)
          || message.write !== (grant.write === true) || (message.write && grant.writeAuthorized !== true)) {
          deny('HOST_AUTHORIZATION_DENIED', 'Invocation does not match the host grant.')
        }
        authority = { ...grant, origins: narrow(grant.origins, message.hosts),
          pageHosts: narrow(grant.pageHosts || grant.origins, message.pageHosts || message.hosts) }
        if (!authority.origins.length) return accessDenied()
        prepared = true
        return { ready: true, argsDigest, writeAuthorized: message.write === true }
      } else {
        if (!prepared || !['adapter.fetch', 'adapter.helper', 'adapter.page'].includes(message.operation)) return accessDenied()
        if (message.operation === 'adapter.page') {
          if (dispatched) deny('HOST_ALREADY_DISPATCHED', 'Page already dispatched.')
          dispatched = true
        }
      }
      return await driver.invoke(message, authority || grant, abort.signal)
    } finally { busy = false }
  }
  let channel
  try {
    channel = await listenBrowserHost('/webcli/v1', async message => ({
      schemaVersion: 1, ok: true, result: await serve(message),
    }), { onDisconnect: stop })
  } catch (error) {
    signal?.removeEventListener('abort', stop)
    throw error
  }
  const timer = setTimeout(stop, timeoutMs)
  timer.unref()
  const release = () => {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
    channel.close()
    driver.release?.()
    onRelease?.()
  }
  abort.signal.addEventListener('abort', release, { once: true })
  if (abort.signal.aborted) { release(); abort.signal.throwIfAborted() }
  return { env: { WEBCLI_HOST_ENDPOINT: channel.endpoint, WEBCLI_HOST_TOKEN: channel.token }, close: stop, signal: abort.signal }
}
