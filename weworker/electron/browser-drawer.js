import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { bindSession, guardWebsite } from './browser-session.js'

const invalid = () => { throw new Error('无法打开该网址。') }
const blocked = '网址无效，请输入 HTTP 或 HTTPS 网页地址。'
const failed = '网页加载失败，请检查网络或网址后重试。'
// What the host wants the user to know about the page it bound, said as long as that page is shown and nothing more urgent came up.
const notices = { unverified: '无法确认此页面的登录状态，已按临时浏览打开。查询前请先在「网站连接」中核实账号。' }

export function drawerUrl(value) {
  if (typeof value !== 'string' || value.length > 8192 || /[\u0000-\u001f\\]/.test(value)
    || !/^https?:\/\/[^/]/i.test(value)) invalid()
  const url = new URL(value)
  if (!url.hostname || url.username || url.password || url.hostname.includes('*')) invalid()
  return url
}

function siteUrl(value) {
  try { return drawerUrl(value) } catch { return null }
}

// These are address suggestions for manual browsing, never automation grants.
export function drawerSites(sites) {
  const shortcuts = new Set()
  const protocols = new Map()
  for (const site of sites.values()) {
    if (site.enabled === false) continue
    const hosts = [...(site.match || []), ...(site.domains || [])]
      .filter(name => typeof name === 'string' && !name.includes('*'))
      .map(name => siteUrl(name.includes('://') ? name : 'http://' + name)).filter(Boolean)
    const first = hosts[0]
    if (!first) continue
    // A manifest homepage can point at the adapter's project documentation.
    const home = siteUrl(site.homepage_url)
    const login = siteUrl(site.auth?.login_url)
    // A site that declares no homepage and signs in on an HTTPS host of its own is reached over HTTPS as well; one with an HTTP sign-in, or none, keeps its first host as written.
    const secure = login?.protocol === 'https:' && !first.port ? siteUrl('https://' + first.host + first.pathname) : first
    const target = home && hosts.some(host => host.hostname === home.hostname) ? home
      : login?.hostname === first.hostname ? new URL(login.origin) : secure
    shortcuts.add(target.origin + target.pathname)
    for (const host of hosts) protocols.set(host.hostname, target.protocol)
  }
  function resolve(value) {
    if (typeof value !== 'string' || /[\u0000-\u001f]/.test(value)) invalid()
    const input = value.trim()
    if (/^https?:\/\//i.test(input)) return drawerUrl(input)
    // A colon in a bare host:port must not be treated as a URL scheme.
    if (/^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i.test(input)
      || /^(?:https?|javascript|data|file|blob|ftp|about|mailto|ws|wss):/i.test(input)) invalid()
    const url = drawerUrl('https://' + input)
    const local = !url.hostname.includes('.') || isIP(url.hostname) || url.hostname.endsWith('.local')
    const protocol = protocols.get(url.hostname) || (local ? 'http:' : 'https:')
    // Reparse the original text so a typed :443 isn't lost on an HTTP site.
    return protocol === 'https:' ? url : drawerUrl(protocol + '//' + input)
  }
  // A link of a conversation names a site of the application. An http address of one the application reaches over HTTPS carries none of its login, so it is opened as the site is; what a person types keeps the scheme it was given.
  function link(value) {
    const url = resolve(value)
    if (url.protocol === 'http:' && !url.port && protocols.get(url.hostname) === 'https:') return drawerUrl('https://' + url.host + url.pathname + url.search + url.hash)
    return url
  }
  return { shortcuts: [...shortcuts], hosts: [...protocols.keys()], resolve, link }
}

function boundsFor(win, bounds) {
  if (!bounds || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(bounds[key]))) return null
  const zoom = win.webContents.getZoomFactor()
  const [width, height] = win.getContentSize()
  const x = Math.ceil(bounds.x * zoom)
  const y = Math.ceil(bounds.y * zoom)
  const right = Math.min(width, Math.floor((bounds.x + bounds.width) * zoom))
  const bottom = Math.min(height, Math.floor((bounds.y + bounds.height) * zoom))
  return x >= 0 && y >= 64 && right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null
}

// The main process chooses the Session. No account ID, automation capability
// or preload script is exposed to either the website or the renderer.
export function createBrowserDrawer(electron, win, builtinSites, bindDrawer) {
  let selected = ''
  let current
  let consent
  function createView(session) {
    return new electron.WebContentsView({ webPreferences: {
      session, sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false,
      webSecurity: true, webviewTag: false, devTools: false, disableDialogs: true, allowRunningInsecureContent: false,
    } })
  }

  // Temporarily cover the manual drawer without navigating its page or
  // mixing profiles. Only layout and cancellation are available to the UI.
  function authorize(controller) {
    controller.signal.throwIfAborted()
    if (consent || win.isDestroyed()) invalid()
    const id = randomUUID()
    const entry = consent = { id, controller }
    const publish = state => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send('browser:drawer-state', { id, consent: true, ...state })
      }
    }
    const cancel = () => controller.abort()
    function finish() {
      if (entry !== consent) return
      consent = null
      controller.signal.removeEventListener('abort', finish)
      if (entry.view) {
        if (!win.isDestroyed()) win.contentView.removeChildView(entry.view)
        const page = entry.view.webContents
        page.removeListener('destroyed', cancel)
        if (!page.isDestroyed()) page.close({ waitForBeforeUnload: false })
      }
      publish({ closed: true })
      layout()
    }
    controller.signal.addEventListener('abort', finish, { once: true })
    layout()
    publish({ loading: true })
    return {
      close: finish,
      load(value, origins, fingerprint, revoked = false) {
        if (entry !== consent || entry.view || !/^[a-f0-9]{16,64}$/i.test(fingerprint)) invalid()
        const check = value => {
          const url = drawerUrl(value)
          if (url.protocol !== 'https:' || !origins.includes(url.origin)) invalid()
        }
        check(value)
        const view = entry.view = createView(bindSession(electron.session, ['consent', id], false))
        const page = view.webContents
        guardWebsite(page, check, cancel)
        page.on('before-input-event', (event, input) => {
          if (input.type === 'keyDown' && input.key === 'Escape' && !input.isComposing) {
            event.preventDefault()
            cancel()
          }
        })
        page.once('render-process-gone', cancel)
        page.once('destroyed', cancel)
        page.once('did-finish-load', () => {
          if (entry !== consent) return
          entry.ready = true
          publish({ loading: false, fingerprint, revoked })
          layout()
        })
        view.setVisible(false)
        win.contentView.addChildView(view)
        publish({ loading: true, fingerprint, revoked })
        page.loadURL(value).catch(error => {
          if (entry === consent && !(error.code === 'ERR_ABORTED' && page.isLoadingMainFrame())) cancel()
        })
      },
    }
  }
  function close() {
    const entry = current
    if (!entry) return
    current = null
    // Nobody waits for a proof of the host any more.
    entry.pending?.cancel?.()
    entry.binding?.close()
    if (!win.isDestroyed()) win.contentView.removeChildView(entry.view)
    if (!entry.page.isDestroyed()) entry.page.close({ waitForBeforeUnload: false })
  }
  function select(id) {
    if (id !== selected) close()
    selected = typeof id === 'string' ? id : ''
  }
  function layout() {
    if (win.isDestroyed()) return
    if (consent?.view) {
      const bounds = boundsFor(win, consent.bounds)
      if (bounds) consent.view.setBounds(bounds)
      consent.view.setVisible(Boolean(bounds && consent.ready))
    }
    if (!current) return
    const bounds = boundsFor(win, current.bounds)
    if (bounds) current.view.setBounds(bounds)
    current.view.setVisible(Boolean(bounds) && !current.busy && !consent)
  }
  function open(id, binding, bounds, sites = drawerSites(builtinSites())) {
    const session = binding?.session || bindSession(electron.session, ['drawer', randomUUID()], false)
    const view = createView(session)
    const page = view.webContents
    const entry = current = { id, view, page, sites, binding, bounds, address: '', message: '', loading: false }
    const publish = () => {
      if (entry !== current || win.isDestroyed() || page.isDestroyed()) return
      win.webContents.send('browser:drawer-state', {
        id, address: entry.address, loading: entry.loading, shared: Boolean(entry.binding), busy: Boolean(entry.busy),
        message: entry.busy ? '对话正在使用此网站，任务结束后可继续浏览。' : entry.message || notices[entry.binding?.notice] || '',
        shortcuts: entry.address ? [] : sites.shortcuts,
        back: page.navigationHistory.canGoBack(), forward: page.navigationHistory.canGoForward(),
      })
    }
    entry.error = message => {
      entry.loading = false
      entry.message = message
      publish()
    }
    entry.refresh = publish
    entry.changed = state => {
      if (current !== entry) return
      if (state === 'retired') {
        close()
        open(id)
        current.error('网站账号已更改，请重新打开网址。')
        return
      }
      entry.busy = state === 'busy'
      layout()
      publish()
    }
    guardWebsite(page, (value, top) => {
      const url = drawerUrl(value)
      if (top && binding && !binding.allowsNavigation(url)) invalid()
    }, () => entry.error(binding ? '链接不属于此网站或其登录页，请从地址栏打开。' : blocked),
      undefined, value => binding?.secureLogin?.(drawerUrl(value)))
    page.on('did-start-navigation', (_event, _url, inPlace, top) => {
      if (!top || inPlace) return
      entry.message = ''
      entry.loading = true
      publish()
    })
    const committed = (_event, value) => {
      try {
        const url = drawerUrl(value)
        entry.pendingUrl = null
        entry.address = url.origin + url.pathname
        entry.message = ''
        publish()
      } catch { entry.error(blocked) }
    }
    page.on('did-navigate', committed)
    page.on('did-navigate-in-page', (event, url, top) => { if (top) committed(event, url) })
    page.on('did-stop-loading', () => { entry.loading = false; publish() })
    page.on('did-fail-load', (_event, code, _description, _url, top) => {
      if (top && code !== -3 && !entry.message) entry.error(code === -20 ? blocked : failed)
    })
    page.on('render-process-gone', () => entry.error('网页意外停止，请重新打开网址。'))
    page.on('destroyed', () => { if (current === entry) close() })
    view.setVisible(false)
    win.contentView.addChildView(view)
    if (bounds) layout()
    publish()
    return entry
  }
  function command({ action, sessionId, id, value }) {
    // Which sites the application knows, for a link of a conversation to be opened here. Nothing about sessions or accounts.
    if (action === 'sites') return drawerSites(builtinSites()).hosts
    if (consent && id === consent.id) {
      if (action === 'close') return consent.controller.abort()
      if (action !== 'layout') invalid()
      consent.bounds = value
      return layout()
    }
    if (sessionId !== selected || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) invalid()
    if (consent && !['close', 'layout'].includes(action)) return false
    if (action === 'open' && !current) open(id)
    if (!current || current.id !== id) invalid()
    let entry = current
    const { page } = entry
    const history = page.navigationHistory
    if ((entry.busy || entry.verifying) && !['open', 'close', 'layout', 'submitDraft'].includes(action)) return false
    switch (action) {
      case 'open': return
      case 'submitDraft':
        if (selected || typeof value !== 'string' || !value || value.length > 512) invalid()
        selected = value
        return
      case 'close': return close()
      case 'layout':
        entry.bounds = value
        return layout()
      case 'link':
      case 'navigate': {
        let url
        try { url = (action === 'link' ? entry.sites.link : entry.sites.resolve)(value) } catch { return entry.error(blocked) }
        const load = () => {
          entry.address = url.origin + url.pathname
          entry.pendingUrl = url.href
          entry.loading = true
          entry.message = ''
          entry.page.loadURL(url.href).catch(error => {
            if (error.code !== 'ERR_ABORTED' && !entry.message && entry.pendingUrl === url.href) entry.error(failed)
          })
        }
        // A page of another site, or one the host says may be bound again, asks for a binding. The binding the page has is passed along.
        if (bindDrawer && (!entry.binding?.matches(url) || entry.binding.renew?.(url))) {
          const { bounds, sites } = entry
          let binding
          const refused = error => error.code === 'HOST_BUSY' ? '请等待网站任务结束后重试。'
            : error.code === 'HOST_BINDING_CHANGED' ? '网站账号已更改，请重新打开网址。' : '请先在网站连接中核实或选择账号。'
          try {
            binding = bindDrawer(url, state => entry.changed(state), entry.binding)
            if (binding?.then) {
              // The host may have to prove an account first. No page of this
              // site loads until it has. A drawer that stops waiting, closed or
              // in another conversation, asks the host to end the proof; a late
              // answer binds nothing.
              const waiting = entry
              waiting.pending = binding
              entry.verifying = true
              entry.loading = true
              entry.message = ''
              entry.pendingUrl = url.href
              entry.refresh()
              const settled = () => {
                entry.verifying = false
                waiting.pending = undefined
                return current === entry && entry.pendingUrl === url.href
              }
              binding.then(value => {
                // Nobody waits for the answer any more. The binding is closed, unless it is the one the page still has.
                if (!settled()) { if (value && value !== entry.binding) value.close(); return }
                try {
                  // The account the page already has keeps the page. Another one, or none, opens a page of its own.
                  if ((value || entry.binding) && value !== entry.binding) {
                    close()
                    entry = open(id, value, bounds, sites)
                  }
                } catch (error) {
                  value?.close()
                  if (!current) entry = open(id)
                  return entry.error(refused(error))
                }
                load()
              }, error => { if (settled()) entry.error(refused(error)) })
              return true
            }
            if ((binding || entry.binding) && binding !== entry.binding) {
              close()
              entry = open(id, binding, bounds, sites)
            }
          } catch (error) {
            binding?.close?.()
            binding?.then?.(value => value?.close(), () => {})
            if (!current) entry = open(id)
            return entry.error(refused(error))
          }
        }
        load()
        return true
      }
      case 'back': if (history.canGoBack()) history.goBack(); return
      case 'forward': if (history.canGoForward()) history.goForward(); return
      case 'reload':
        if (entry.pendingUrl) return command({ action: 'navigate', id, sessionId, value: entry.pendingUrl })
        return page.reload()
      case 'stop': return page.stop()
      default: invalid()
    }
  }
  win.on('resize', layout)
  function dispose() { consent?.controller.abort(); close() }
  win.on('closed', dispose)
  win.webContents.on('render-process-gone', dispose)
  win.webContents.on('did-start-navigation', (_event, _url, inPlace, top) => {
    if (!inPlace && top) {
      dispose()
      selected = ''
    }
  })
  return { command, select, authorize, close: dispose }
}
