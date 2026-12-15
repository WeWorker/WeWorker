import { randomUUID } from 'node:crypto'
import { fail } from './browser-session.js'
import { EmbeddedTask } from './embedded-browser.js'
import { taskTargetTransport } from './browser-target.js'

const deny = () => fail('HOST_SCOPE_DENIED', 'Website target unavailable.')
const inactive = () => fail('HOST_TARGET_EXPIRED', 'Website target expired.')
const resourceName = /^toolkit:[a-f0-9]{64}$/
const timeout = (fn, ms) => {
  const timer = setTimeout(fn, ms)
  timer.unref()
  return timer
}

/** Only this process holds the mapping to the actual WebContents. Each client
 * gets a temporary transport for a single target, with an exclusive lease.
 * A suspended page may be reclaimed by its opaque reference for a short time. */
export async function createBrowserTargets({ electron, sdk, mode, authorize, idleMs = 300000 }) {
  let instanceId = randomUUID()
  const pages = new Map()
  const leases = new Map()
  const held = new Set()
  const scoped = new Set()
  let closed = false
  const remove = entry => {
    clearTimeout(entry.expiry)
    if (entry.lease) {
      leases.delete(entry.lease)
      entry.issued?.delete(entry.lease)
      entry.transport?.close()
      held.delete(entry.key)
    }
    pages.delete(entry.id)
    entry.controller.abort()
    entry.task.release()
  }
  const release = entry => {
    if (!entry.lease) return
    leases.delete(entry.lease)
    entry.issued?.delete(entry.lease)
    entry.lease = undefined
    held.delete(entry.key)
    clearTimeout(entry.expiry)
    entry.transport?.close()
    entry.transport = undefined
    entry.task.hide()
    if (closed || entry.task.violation || !entry.claimed) remove(entry)
    else {
      if (entry.manual) {
        entry.task.phase = 'manual'
        entry.task.show()
      }
      entry.expiry = timeout(() => remove(entry), idleMs)
    }
  }
  const renew = entry => {
    clearTimeout(entry.expiry)
    entry.expiry = timeout(() => remove(entry), 20000)
  }
  async function createPage(url, key, grant) {
    if (closed || pages.size >= 16) fail('HOST_BUSY', 'Too many website targets.')
    const id = randomUUID()
    const controller = new AbortController()
    const task = new EmbeddedTask({
      electron, scope: sdk.scopedBrowserUrl, isCurrent: () => !closed,
      grant: { tool: 'website.target', taskId: id, sessionId: id, args: {},
        profile: grant?.profile, accountId: grant?.accountId || id, origins: [url.origin], pageHosts: [url.origin] },
    })
    const entry = { id, task, controller, key, siteName: grant?.siteName, origin: url.origin, opened: true,
      permitted(value) { try { return task.validate(value).origin === url.origin } catch { return false } },
      view() { return { id: entry.id, type: 'page', title: task.contents.getTitle(), url: task.contents.getURL() } },
    }
    task.signal = controller.signal
    task.close = () => remove(entry)
    pages.set(id, entry)
    try {
      await task.navigate(url.href)
      // Chromium identifies the main frame with the page target id. Playwright
      // uses that invariant when assigning execution contexts to frames.
      const api = task.contents.debugger
      api.attach('1.3')
      const { frameTree } = await api.sendCommand('Page.getFrameTree')
      api.detach()
      if (!frameTree?.frame?.id || pages.has(frameTree.frame.id)) deny()
      pages.delete(id)
      entry.id = frameTree.frame.id
      pages.set(entry.id, entry)
      return entry
    } catch (error) { remove(entry); throw error }
  }
  async function channel(grant) {
    const issued = new Set()
    let resource
    let consumed = false
    let revoked = false
    const server = await sdk.listenBrowserHost('/webcli/target/v1', async ({ action, params = {} }, signal) => {
      if (closed || revoked || mode() !== 'embedded') inactive()
      if (action === 'status') {
        const entry = params.targetId ? pages.get(params.targetId) : null
        const target = !grant && entry?.key === 'page:' + params.targetId && !entry.task.violation && !entry.lease
          ? entry.view() : undefined
        const matching = !grant && params.startUrl ? [...pages.values()].filter(value =>
          value.manual && !value.lease && !value.task.violation && value.view().url === params.startUrl,
        ).map(value => value.view()) : []
        return { instanceId, mode: 'embedded', status: 'running', cdpReady: false, scoped: true, target, matching }
      }
      if (action !== 'acquire') {
        const entry = leases.get(params.leaseId)
        if (!entry || !issued.has(params.leaseId)) inactive()
        if (action === 'release') {
          issued.delete(params.leaseId)
          release(entry)
          return { released: true }
        }
        if (action === 'renew') { renew(entry); return { ok: true } }
        if (action !== 'claim' || params.targetId !== entry.id) deny()
        entry.claimed = true
        return { claimed: true }
      }
      if (params.instanceId && params.instanceId !== instanceId) inactive()
      if (grant && !resourceName.test(params.resource)) deny()
      if (!grant && params.resource) deny()
      if (grant && (resource && resource !== params.resource || consumed)) deny()
      if (grant) resource = params.resource
      const id = params.targetId
      const key = grant ? 'tool:' + JSON.stringify([grant.profile, grant.siteName, grant.digest, grant.accountId, params.resource])
        : 'page:' + (id || randomUUID())
      let entry = grant ? [...pages.values()].find(item => item.key === key) : pages.get(id)
      if (id && (!entry || entry.id !== id || entry.key !== key)) inactive()
      if (held.has(key) || entry?.lease) fail('HOST_BUSY', 'This website is already in use.')
      held.add(key)
      try {
        if (!entry) {
          if (!params.startUrl) deny()
          const url = new URL(params.startUrl)
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 8192) deny()
          if (grant) sdk.scopedBrowserUrl(url.href, grant.pageHosts)
          const binding = grant || await authorize(url.origin)
          if (!binding) deny()
          if (signal.aborted || revoked || mode() !== 'embedded') inactive()
          entry = await createPage(url, key, binding)
          if (!grant) entry.key = 'page:' + entry.id
        } else if (params.startUrl && !entry.permitted(params.startUrl)) deny()
        if (entry.task.violation) inactive()
        clearTimeout(entry.expiry)
        entry.task.phase = 'running'
        entry.task.window.setEnabled(false)
        entry.manual = !grant && params.manual === true
        entry.lease = randomUUID()
        entry.claimed = false
        entry.transport = await taskTargetTransport({ WebSocketServer: sdk.WebSocketServer, entry })
        if (revoked || signal.aborted || closed || entry.task.released) inactive()
        if (!grant && params.visible) entry.task.show()
        leases.set(entry.lease, entry)
        if (grant?.write) consumed = true
        entry.issued = issued
        issued.add(entry.lease)
        renew(entry)
        return { instanceId, leaseId: entry.lease, targetId: entry.id,
          cdpUrl: entry.transport.cdpUrl, authorization: entry.transport.key }
      } catch (error) {
        held.delete(key)
        if (entry?.lease) remove(entry)
        throw error
      } finally { if (entry?.key !== key) held.delete(key) }
    }, { maxBytes: 64 * 1024 })
    const control = {
      env: { WEBCLI_TARGET_ENDPOINT: server.endpoint, WEBCLI_TARGET_TOKEN: server.token },
      close() {
        revoked = true
        server.close()
        scoped.delete(control)
        for (const id of issued) {
          const entry = leases.get(id)
          if (entry) remove(entry)
        }
      },
    }
    scoped.add(control)
    return control
  }
  const general = await channel()
  return {
    env: general.env, channel,
    busy: site => site ? [...pages.values()].some(entry => entry.siteName === site && entry.lease)
      : leases.size > 0 || held.size > 0,
    forget(site) { for (const entry of pages.values()) if (entry.siteName === site) remove(entry) },
    hide() { for (const entry of pages.values()) entry.task.hide() },
    invalidate() {
      instanceId = randomUUID()
      for (const entry of pages.values()) remove(entry)
    },
    close() {
      closed = true
      for (const handle of scoped) handle.close()
      for (const entry of pages.values()) remove(entry)
    },
  }
}
