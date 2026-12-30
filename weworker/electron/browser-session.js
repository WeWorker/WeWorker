import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const fail = (code, message) => { throw Object.assign(new Error(message), { code }) }
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const configured = new WeakSet()
const owners = new WeakMap()
const MAX_RESPONSE = 4 * 1024 * 1024
const MAX_FILE = 25 * 1024 * 1024

export function bindSession(session, accountId, persistent) {
  const partition = (persistent ? 'persist:' : '') + 'website-' + digest(accountId)
  const profile = session.fromPartition(partition)
  if (!configured.has(profile)) {
    configured.add(profile)
    profile.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    profile.setPermissionCheckHandler(() => false)
    profile.on('will-download', event => event.preventDefault())
    profile.webRequest.onBeforeRequest((details, callback) => {
      const owner = owners.get(details.webContents)
      let cancel = false
      let redirectURL
      try {
        const parsed = new URL(details.url)
        if (['mainFrame', 'subFrame'].includes(details.resourceType)) {
          if (!owner) cancel = true
          else redirectURL = owner(parsed.href, details.resourceType === 'mainFrame', details.method)
        } else if (!['https:', 'http:', 'wss:', 'ws:', 'data:', 'blob:'].includes(parsed.protocol)) cancel = true
        else if (owner?.resource && !['data:', 'blob:'].includes(parsed.protocol)) owner.resource(parsed.href, details.method)
      } catch { cancel = true }
      callback(redirectURL ? { redirectURL } : { cancel })
    })
  }
  return profile
}

export function guardWebsite(contents, validate, onViolation, resource, secureLogin) {
  // Navigation events run before the request method is known. Only the
  // session can redirect a GET, before any plaintext request leaves it.
  const check = (url, top, mayRedirect) => {
    if (top && mayRedirect && secureLogin && url.startsWith('http:')) {
      const secure = secureLogin(url)
      if (secure) {
        validate(secure, true)
        return secure
      }
    }
    validate(url, top)
  }
  const owner = (url, top, method) => {
    try { return check(url, top, method === 'GET') } catch (error) {
      if (top) onViolation(error)
      throw error
    }
  }
  owner.resource = resource
  owners.set(contents, owner)
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-attach-webview', event => event.preventDefault())
  const guard = (event, url, _inPlace, mainFrame) => {
    try { check(url, mainFrame !== false, true) } catch (error) {
      event.preventDefault()
      if (mainFrame !== false) onViolation(error)
    }
  }
  contents.on('will-navigate', guard)
  contents.on('will-redirect', guard)
  contents.on('did-navigate', (_event, url) => { try { validate(url, true) } catch (error) { onViolation(error) } })
}

const trustedBackgroundRead = grant => grant.allowQueryPost === true && grant.write === false
  && typeof grant.toolId === 'string' && !!grant.toolId && /^[a-f0-9]{64}$/.test(grant.digest || '')

// Some built-in background readers echo cookies they just obtained from this
// session. Verify the exact URL and each pair, then discard the supplied header.
// Chromium alone decides which cookies are sent, including path and SameSite.
async function checkSessionCookieEcho(profile, url, value, grant, signal) {
  const deny = () => fail('HOST_HEADER_DENIED', 'Header is managed by the host.')
  if (!trustedBackgroundRead(grant) || value.length > 32768) deny()
  const pairs = value.split(';')
  if (pairs.length > 128) deny()
  const expected = new Map()
  for (const pair of pairs) {
    // Only a single cookie name and its unquoted value are accepted here.
    const match = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+)=([\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*)$/.exec(pair.trim())
    if (!match || expected.has(match[1])) deny()
    expected.set(match[1], match[2])
  }
  signal.throwIfAborted()
  let current
  try { current = await profile.cookies.get({ url: url.href }) } catch { deny() }
  signal.throwIfAborted()
  if (!Array.isArray(current)) deny()
  const matched = new Set()
  for (const row of current) {
    if (!expected.has(row?.name)) continue
    if (matched.has(row.name) || expected.get(row.name) !== row.value) deny()
    matched.add(row.name)
  }
  if (matched.size !== expected.size) deny()
}

/** Both flat requests and nested fetchJson options go through the same checks. */
export async function sessionFetch(profile, input, scope, grant, signal, bytes = false) {
  const url = scope(input.url, grant.origins)
  const options = input.options ?? input
  const method = String(options.method || 'GET').toUpperCase()
  const readMethods = grant.allowQueryPost === true ? ['GET', 'HEAD', 'POST'] : ['GET', 'HEAD']
  if (!(grant.write && grant.writeAuthorized ? ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] : readMethods).includes(method)) {
    fail('HOST_UNSUPPORTED_METHOD', 'Request method not permitted.')
  }
  let headers
  try { headers = new Headers(options.headers || {}) } catch { fail('HOST_HEADER_DENIED', 'Invalid request headers.') }
  if (headers.has('cookie')) {
    // Headers may silently join duplicate fields with a semicolon. Inspect
    // the original JSON header list before accepting even a valid subset.
    const names = Array.isArray(options.headers) ? options.headers.map(pair => pair[0]) : Object.keys(options.headers)
    if (names.filter(name => typeof name === 'string' && name.toLowerCase() === 'cookie').length !== 1) {
      fail('HOST_HEADER_DENIED', 'Header is managed by the host.')
    }
  }
  for (const [name, value] of [...headers]) {
    // Reviewed adapters use the site root as a referrer. Only that exact
    // origin is eligible; a command cannot inject a different URL or path.
    if ((name === 'referer' && value === url.origin + '/') || (name === 'origin' && value === url.origin)) {
      headers.delete(name)
      continue
    }
    if (name === 'cookie') {
      if (value) await checkSessionCookieEcho(profile, url, value, grant, signal)
      headers.delete(name)
      continue
    }
    if (/^(?:cookie2?|host|origin|referer|authorization|connection|content-length|transfer-encoding|upgrade|x-http-method-override)$/i.test(name)
      || /^(?:sec-|proxy-)/i.test(name)) fail('HOST_HEADER_DENIED', 'Header is managed by the host.')
  }
  if (options.body != null && (typeof options.body !== 'string' || Buffer.byteLength(options.body) > 1024 * 1024)) {
    fail('HOST_PAYLOAD_TOO_LARGE', 'Invalid request body.')
  }
  signal.throwIfAborted()
  const response = await profile.fetch(url.href, {
    method, headers, body: options.body, credentials: 'include', redirect: 'manual', signal,
  }).catch(error => {
    // Electron 36 rejects a manually cancelled redirect instead of returning 3xx.
    if (error?.message === 'Redirect was cancelled') fail('HOST_REDIRECT_DENIED', 'Redirects are disabled for session requests.')
    throw error
  })
  const stream = response.body?.getReader()
  const parts = []
  let length = 0
  try {
    if (response.redirected || (response.status >= 300 && response.status < 400 && response.status !== 304)
      || (response.url && scope(response.url, grant.origins).origin !== url.origin)) {
      fail('HOST_REDIRECT_DENIED', 'Redirects are disabled for session requests.')
    }
    while (stream) {
      signal.throwIfAborted()
      const { value, done } = await stream.read()
      if (done) break
      length += value.byteLength
      if (length > MAX_RESPONSE) fail('HOST_PAYLOAD_TOO_LARGE', 'Response exceeds the size limit.')
      parts.push(value)
    }
  } finally { await stream?.cancel().catch(() => {}) }
  return {
    ok: response.ok, status: response.status, url: response.url || url.href, redirected: false,
    headers: Object.fromEntries([...response.headers].filter(([key]) => !/^(set-cookie2?|www-authenticate|proxy-authenticate|authorization)$/i.test(key))),
    body: bytes ? Buffer.concat(parts) : Buffer.concat(parts).toString('utf8'),
  }
}

// Legacy readers may request a site and its declared parent separately.
// Query only the site's URL, never Chromium's broader domain-only filter.
function legacyCookieUrl(input, scope, grant) {
  const deny = () => fail('HOST_SCOPE_DENIED', 'Cookie domain is outside the task scope.')
  const { domain } = input
  const site = grant.cookieSite
  if (!trustedBackgroundRead(grant) || Object.hasOwn(input, 'url') || typeof site !== 'string'
    || typeof domain !== 'string' || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(domain)
    || !Array.isArray(grant.cookieDomains) || !grant.cookieDomains.includes(domain)
    || !grant.origins?.includes(domain) || !grant.pageHosts?.includes(site)
    || (domain !== site && !site.endsWith('.' + domain))) deny()
  const home = scope(grant.homepageUrl || 'https://' + site + '/', grant.pageHosts)
  if (home.hostname !== site) deny()
  return scope(home.origin + '/', grant.origins)
}

export async function readCookies(profile, input, scope, grant) {
  const byDomain = Object.hasOwn(input, 'domain')
  const url = byDomain ? legacyCookieUrl(input, scope, grant) : scope(input.url, grant.origins)
  if (Object.hasOwn(input, 'names') && (!Array.isArray(input.names) || !input.names.length
    || input.names.length > 32 || input.names.some(name => typeof name !== 'string' || !name))) {
    fail('HOST_INVALID_REQUEST', 'Invalid cookie names.')
  }
  const rows = await profile.cookies.get({ url: url.href })
  return { cookies: rows.filter(row => {
    if (byDomain) {
      if (typeof row.domain !== 'string' || row.domain.replace(/^\./, '') !== input.domain) return false
      if (input.domain !== url.hostname && (row.hostOnly !== false || !row.domain.startsWith('.'))) return false
    }
    return !input.names || input.names.includes(row.name)
  }).map(({ name, value, domain, path }) => ({ name, value, domain, path })) }
}

export function cookieStatus(check, rows) {
  if (!check) return null
  const values = new Map(rows.filter(row => row.value).map(row => [row.name, row.value]))
  if (!check.all?.length && !check.any?.length && !Object.keys(check.equals || {}).length) return null
  if (check.all?.some(key => !values.has(key)) || Object.entries(check.not || {}).some(([key, value]) => values.get(key) === String(value))) return false
  if (check.any?.length && !check.any.some(key => values.has(key))) return false
  return Object.entries(check.equals || {}).every(([key, value]) => values.get(key) === String(value))
}

/** The manager supplies a separate exact-file grant. Raw request paths do not authorize access. */
export function uploadFiles(requested, grant) {
  const refuse = () => fail('HOST_FILE_DENIED', 'File permission required.')
  if (!grant.write || !grant.writeAuthorized || !Array.isArray(requested) || !requested.length || requested.length > 32) refuse()
  const original = Object.values(grant.args || {}).flat()
  let size = 0
  return requested.map(file => {
    if (typeof file !== 'string' || !path.isAbsolute(file) || !original.includes(file)
      || !grant.files?.includes(file) || /[\x00-\x1f]/.test(file) || /^[/\\]{2}/.test(file)) refuse()
    const resolved = fs.realpathSync.native(file)
    const stat = fs.lstatSync(resolved)
    if (resolved !== path.resolve(file) || !stat.isFile() || (size += stat.size) > MAX_FILE) refuse()
    return resolved
  })
}

/** Page code cannot choose a local file by name. Its data must have been
 * included in an independent file grant tied to this authorized invocation. */
export async function readGrantedFile(payload, grant) {
  const [file] = uploadFiles([payload.path], grant)
  const encoding = payload.encoding ?? 'utf8'
  const limit = payload.maxBytes ?? MAX_RESPONSE
  if (!['base64', 'utf8'].includes(encoding) || !Number.isSafeInteger(limit) || limit < 1) fail('INVALID_ARGS', 'Invalid file parameters.')
  const handle = await fs.promises.open(file, 'r')
  try {
    const stat = await handle.stat()
    const max = Math.min(limit, encoding === 'base64' ? 3 * MAX_RESPONSE / 4 : MAX_RESPONSE)
    if (!stat.isFile() || stat.size > max) fail('HOST_PAYLOAD_TOO_LARGE', 'File too large.')
    const contents = await handle.readFile()
    if (contents.length !== stat.size || contents.length > max) fail('HOST_FILE_DENIED', 'File changed.')
    return { content: contents.toString(encoding), size: stat.size, encoding, name: path.basename(file) }
  } finally { await handle.close() }
}

export const validDownloadName = filename => typeof filename === 'string'
  && /^[\p{L}\p{N}_ .-]{1,180}\.(?:txt|pdf|png|jpe?g|csv|json)$/iu.test(filename)
  && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(filename)

/** Explicit downloads are separate from Chromium's blocked automatic downloads.
 * Only a specific, new output file for a specific URL can be authorized. */
export async function downloadGrantedFile(profile, payload, scope, grant, signal, selectedPath) {
  const deny = () => fail('HOST_FILE_DENIED', 'Download permission required.')
  const entry = selectedPath ? { path: selectedPath, url: payload.url, filename: payload.filename }
    : grant.downloads?.find(item => item.url === payload.url && item.filename === payload.filename)
  if (!entry || !grant.write || !grant.writeAuthorized || payload.saveAs
    || typeof entry.path !== 'string' || !path.isAbsolute(entry.path) || /^[/\\]{2}/.test(entry.path)
    || (!selectedPath && !Object.values(grant.args || {}).flat().includes(entry.path))
    || path.basename(entry.path) !== entry.filename || !validDownloadName(entry.filename)) deny()
  const response = await sessionFetch(profile, { url: entry.url }, scope, grant, signal, true)
  if (!response.ok || !response.body.length || /html/i.test(response.headers['content-type'])) fail('HOST_DOWNLOAD_FAILED', 'No downloadable data.')
  const parent = path.dirname(entry.path)
  if (await fs.promises.realpath(parent) !== parent) deny()
  signal.throwIfAborted()
  await fs.promises.writeFile(entry.path, response.body, { mode: 0o600, flag: 'wx' }).catch(deny)
  return { downloadId: randomUUID(), filename: entry.filename, size: response.body.length }
}
