import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { bindSession, guardWebsite } from './browser-session.js'

const invalid = () => { throw new Error('无法打开该网址。') }
const blocked = '仅支持使用标准端口的公开 HTTPS 网站和受信的内置网站。'
const failed = '网页加载失败，请检查网络或网址后重试。'

export function drawerUrl(value, typed = false) {
  if (typeof value !== 'string' || !value || value.length > 8192 || /[\u0000-\u001f\\]/.test(value)) invalid()
  const input = value.trim()
  const url = new URL(typed && !/^[a-z][a-z0-9+.-]*:/i.test(input) ? 'https://' + input : input)
  if (url.protocol !== 'https:' || url.port || url.username || url.password || isIP(url.hostname)
    || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname)
    || /\.(?:localhost|local|arpa)$/.test(url.hostname)) invalid()
  return url
}

// Never treat a wildcard or a user-provided URL as permission for a private
// network. A dependency is accessible only as a resource of its own site.
export function drawerPolicy(sites) {
  const shortcuts = new Set()
  const groups = []
  const origins = entries => {
    const result = new Set()
    for (const entry of entries) {
      if (typeof entry !== 'string' || entry.includes('*')) continue
      try { result.add(drawerUrl(entry, true).origin) } catch { /* Not eligible for manual browsing. */ }
    }
    return result
  }
  for (const site of sites.values()) {
    if (site.enabled === false) continue
    const pages = origins([...(site.match || []), ...(site.domains || []), site.auth?.login_url])
    const first = pages.values().next().value
    if (first) shortcuts.add(first)
    for (const login of origins(site.auth?.login_hosts || [])) pages.add(login)
    groups.push({ pages, dependencies: origins(site.runtime_allowed_hosts || []) })
  }
  return {
    shortcuts: [...shortcuts],
    allows(origin, details) {
      if (details.resourceType === 'mainFrame') return groups.some(site => site.pages.has(origin))
      const owner = new URL(details.webContents.getURL() || 'about:blank').origin
      const frame = details.frame?.url && new URL(details.frame.url).origin
      return groups.some(({ pages, dependencies }) => pages.has(owner) && (!frame || pages.has(frame))
        && (pages.has(origin) || dependencies.has(origin)))
    },
  }
}

function allowedAddress(address, trusted) {
  switch (isIP(address)) {
    case 4: {
      const [a, b, c] = address.split('.').map(Number)
      if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
        || (a === 100 && b >= 64 && b <= 127)) return trusted
      return a > 0 && a < 224 && a !== 127 && !(a === 169 && b === 254)
        && !(a === 192 && [0, 88].includes(b))
        && !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
        && !(a === 203 && b === 0 && c === 113)
    }
    case 6:
      if (/^f[cd]/i.test(address)) return trusted
      return /^[23]/.test(address) && !/^200(?:2:|1:(?:0*:|0?db8:))/i.test(address)
    default: return false
  }
}

export async function allowDrawerRequest(profile, details, policy) {
  const { url, resourceType } = details
  if (/^(?:blob|data):/.test(url)) return !['mainFrame', 'subFrame'].includes(resourceType)
  const { origin, hostname } = drawerUrl(resourceType === 'webSocket' ? url.replace(/^wss:/, 'https:') : url)
  const trusted = policy.allows(origin, details)
  const { endpoints } = await profile.resolveHost(hostname)
  return endpoints.length > 0 && endpoints.every(endpoint => allowedAddress(endpoint.address, trusted))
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

// This view belongs only to the main window and never gets an automation
// channel, account binding, preload script or a separately focusable window.
export function createBrowserDrawer(electron, win, builtinSites) {
  let selected = ''
  let current
  function close() {
    const entry = current
    if (!entry) return
    current = null
    if (!win.isDestroyed()) win.contentView.removeChildView(entry.view)
    if (!entry.page.isDestroyed()) entry.page.close({ waitForBeforeUnload: false })
  }
  function select(id) {
    if (id !== selected) close()
    selected = typeof id === 'string' ? id : ''
  }
  function layout() {
    if (!current || win.isDestroyed()) return
    const bounds = boundsFor(win, current.bounds)
    if (bounds) current.view.setBounds(bounds)
    current.view.setVisible(Boolean(bounds))
  }
  function open(id) {
    const policy = drawerPolicy(builtinSites())
    const session = bindSession(electron.session, ['drawer', randomUUID()], false,
      (profile, details) => allowDrawerRequest(profile, details, policy))
    const view = new electron.WebContentsView({ webPreferences: {
      session, sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false,
      webSecurity: true, webviewTag: false, devTools: false, disableDialogs: true, allowRunningInsecureContent: false,
    } })
    const page = view.webContents
    const entry = current = { id, view, page, address: '', message: '', loading: false }
    const publish = () => {
      if (entry !== current || win.isDestroyed() || page.isDestroyed()) return
      win.webContents.send('browser:drawer-state', {
        id, address: entry.address, loading: entry.loading, message: entry.message,
        shortcuts: entry.address ? [] : policy.shortcuts,
        back: page.navigationHistory.canGoBack(), forward: page.navigationHistory.canGoForward(),
      })
    }
    entry.error = message => {
      entry.loading = false
      entry.message = message
      publish()
    }
    guardWebsite(page, value => drawerUrl(value), () => entry.error(blocked))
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
      if (top && code !== -3) entry.error(code === -20 ? blocked : failed)
    })
    page.on('render-process-gone', () => entry.error('网页意外停止，请重新打开网址。'))
    page.on('destroyed', () => { if (current === entry) close() })
    view.setVisible(false)
    win.contentView.addChildView(view)
    publish()
  }
  function command({ action, sessionId, id, value }) {
    if (sessionId !== selected || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) invalid()
    if (action === 'open' && !current) open(id)
    if (!current || current.id !== id) invalid()
    const entry = current
    const { page } = entry
    const history = page.navigationHistory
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
      case 'navigate': {
        let url
        try { url = drawerUrl(value, true) } catch { return entry.error(blocked) }
        entry.address = url.origin + url.pathname
        entry.pendingUrl = url.href
        entry.loading = true
        entry.message = ''
        page.loadURL(url.href).catch(error => {
          if (error.code !== 'ERR_ABORTED' && !entry.message && entry.pendingUrl === url.href) entry.error(failed)
        })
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
  win.on('closed', close)
  win.webContents.on('render-process-gone', close)
  win.webContents.on('did-start-navigation', (_event, _url, inPlace, top) => {
    if (!inPlace && top) {
      close()
      selected = ''
    }
  })
  return { command, select, close }
}
