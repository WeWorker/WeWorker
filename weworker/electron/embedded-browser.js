import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { bindSession, digest, downloadGrantedFile, fail, guardWebsite, readCookies, readGrantedFile, sessionFetch } from './browser-session.js'
import { captureWebsite, rejectAuthenticationScreen } from './browser-screenshot.js'
import { runAdapterPage } from './browser-page.js'

const helpers = ['backend_fetch', 'browser_fetch', 'cookies_get', 'main_world_eval', 'storage_get',
  'network_capture_start', 'network_capture_read', 'set_file_input', 'backend_file_read', 'download']
const commands = ['doctor', 'help', 'open', 'state', 'extract', 'screenshot']
const loginPath = /(?:^|\/)(?:login|sign[-_]?in|passport|oauth\/authorize)(?:[/.]|$)/i
const originOf = url => { try { return new URL(url).origin } catch { return '' } }
// A fixed, script-free document. No request URL, site message or credentials
// are interpolated into the offline page. Only an explicit click retries.
const loginOffline = 'data:text/html;charset=utf-8,' + encodeURIComponent(
  '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">' +
  '<style>body{font:15px system-ui;text-align:center;margin:25vh auto;color-scheme:light dark}a{display:inline-block;padding:10px 20px;border-radius:8px;background:#365cca;color:white;text-decoration:none}</style>' +
  '<h2>无法加载登录页</h2><p>请检查网络连接后重试，或关闭此页取消登录。</p><a href="about:blank#retry">重新加载</a>')

export class EmbeddedTask {
  constructor({ electron, scope, grant, isCurrent, verify }) {
    this.electron = electron
    this.scope = scope
    this.grant = grant
    this.isCurrent = isCurrent
    this.verify = verify
    this.id = randomUUID()
    this.phase = 'running'
    // Anonymous pages must neither share the previous task's identity nor
    // create an orphaned persistent partition for every exploration.
    this.bindings = [grant.profile || 'public', grant.accountId || this.id]
    this.revision = 0
    this.redirects = 0
    this.released = false
  }

  // A task that carries a device login state keeps its candidate in a partition
  // of its own, never in the one a drawer shares. Called before first use.
  isolate() {
    this.isolated = true
    this.bindings = [this.grant.profile || 'public', this.id]
  }

  get session() {
    return this._session ??= bindSession(this.electron.session, this.bindings, Boolean(this.grant.accountId) && !this.isolated)
  }

  get contents() { return this.view?.webContents }
  get visible() { return this.window?.isVisible() === true }
  status() {
    const { sessionId, siteName, toolId, tool } = this.grant
    return { id: this.id, sessionId, phase: this.phase, visible: this.visible, message: this.message,
      siteName: siteName || toolId || tool, accountLabel: this.grant.accountLabel,
      origin: originOf(this.contents?.getURL()) || originOf(this.grant.loginUrl),
      hasPage: !!this.contents && !this.offscreen, redirects: this.redirects }
  }

  show() {
    if (!this.isCurrent()) fail('HOST_SESSION_CHANGED', '请切换到任务所属的对话。')
    if (!this.window) fail('HOST_NO_PAGE', '此任务未打开网页。')
    if (this.offscreen) fail('HOST_NO_PAGE', '截图不支持人工控制。')
    this.window.setEnabled(this.phase === 'manual' || this.phase === 'login')
    this.window.show()
  }

  hide() { this.window?.hide() }

  closePage() {
    const win = this.window
    const contents = this.contents
    this.window = this.view = undefined
    if (contents && !contents.isDestroyed()) contents.close({ waitForBeforeUnload: false })
    if (win && !win.isDestroyed()) win.destroy()
  }

  release() {
    if (this.released) return
    this.released = true
    this.closePage()
    this.resolveLogin?.(false)
    this.continue?.()
  }

  // Whether anything may still be asked of the site for this task. A task that
  // uses the device authorization is asked before each request sent for it,
  // the first of the CLI and every later one, whether what it began with still
  // stands: what ended meanwhile is refused before it is sent, never only once
  // its answer comes back. Any other task is never asked.
  admit() {
    if (this.deviceCurrent && !this.deviceCurrent()) fail('HOST_BINDING_CHANGED', '当前任务已变化。')
  }

  // A trusted host may install a device-provided login state into this task's
  // isolated partition. Chromium alone decides which requests carry it. Page
  // scripts cannot read it and adapters never receive any cookie from it,
  // neither the device ticket nor the session the site issued.
  async installDeviceSession(cookies, names) {
    const session = this.session
    for (const cookie of cookies) await session.cookies.set(cookie)
    this.deviceCookies = new Set(names)
  }

  validate(value) {
    const patterns = this.phase === 'login' ? this.grant.loginHosts || this.grant.origins
      : this.grant.pageHosts || this.grant.origins
    const loginUrl = this.phase !== 'login' && this.grant.loginUrl ? new URL(this.grant.loginUrl) : null
    const isLogin = loginUrl && value.split(/[?#]/)[0] === loginUrl.href.split(/[?#]/)[0]
    let url
    try { url = this.scope(value, patterns) } catch (error) {
      if (isLogin) fail('AUTH_REQUIRED', '请在真实网站完成登录。')
      throw error
    }
    // A number of sites use the same root URL before and after login.
    if (this.phase !== 'login' && (loginPath.test(url.pathname) || (isLogin && loginUrl.pathname !== '/' && this.grant.homepageUrl !== loginUrl.href))) {
      fail('AUTH_REQUIRED', '请在真实网站完成登录。')
    }
    return url
  }

  createPage() {
    if (this.released) fail('HOST_CANCELLED', 'Task closed.')
    if (this.view) return this.contents
    const { BaseWindow, WebContentsView, BrowserWindow } = this.electron
    const options = { show: false, width: 1050, height: 760, autoHideMenuBar: true }
    const webPreferences = {
      session: this.session, nodeIntegration: false, nodeIntegrationInSubFrames: false, sandbox: true,
      contextIsolation: true, webSecurity: true, webviewTag: false, disableDialogs: true,
      allowRunningInsecureContent: false, devTools: false, backgroundThrottling: false,
    }
    // A hidden WebContentsView has no compositor surface on some Windows hosts.
    // Offscreen rendering provides frames without ever showing an operator window.
    const offscreen = this.offscreen = ['browser.screenshot', 'screenshot'].includes(this.grant.tool)
    const single = offscreen || this.grant.tool === 'website.target'
    const win = this.window = single ? new BrowserWindow({ ...options, useContentSize: true, width: 1440, height: 900, webPreferences: { ...webPreferences, offscreen } })
      : new BaseWindow(options)
    const view = this.view = single ? win : new WebContentsView({ webPreferences })
    const contents = view.webContents
    if (!single) {
      win.contentView.addChildView(view)
      const resize = () => {
        const [width, height] = win.getContentSize()
        view.setBounds({ x: 0, y: 0, width, height })
      }
      resize()
      win.on('resize', resize)
    }
    win.on('close', event => {
      if (this.window !== win) return
      event.preventDefault()
      this.close()
    })
    guardWebsite(contents, value => {
      if (this.loginOffline && (value === loginOffline || value === 'about:blank#retry')) return
      this.validate(value)
    }, error => {
      this.violation ||= error?.code === 'AUTH_REQUIRED' ? 'AUTH_REQUIRED' : 'HOST_SCOPE_DENIED'
      contents.stop()
    }, this.grant.tool === 'website.target' ? url => this.scope(url, this.grant.origins) : undefined)
    contents.on('did-start-navigation', (_event, _url, inPlace, isMainFrame) => {
      if (!inPlace && isMainFrame) this.revision++
    })
    contents.on('will-redirect', (_event, _url, _inPlace, isMainFrame) => {
      if (isMainFrame !== false) this.redirects++
    })
    contents.on('did-navigate', (_event, url) => {
      if (win.isDestroyed()) return
      if (this.loginOffline) return win.setTitle('无法加载登录页 · WeWorker')
      const label = this.phase === 'login' ? '网站登录' : '当前任务'
      win.setTitle(label + ' · ' + originOf(url) + ' · WeWorker')
    })
    contents.on('did-stop-loading', () => {
      if (this.loginOffline && contents.getURL() === 'about:blank#retry' && this.phase === 'login' && !this.released && this.isCurrent()) {
        void this.loadLogin().catch(() => this.resolveLogin(false))
      }
    })
    contents.on('render-process-gone', () => this.close())
    return contents
  }

  async navigate(value) {
    // A page load asks the site as a request does.
    this.admit()
    const url = this.validate(value)
    const page = this.createPage()
    const deadline = Date.now() + 15000
    try {
      await page.loadURL(url.href)
      let revision
      do {
        revision = this.revision
        await delay(180, undefined, { signal: this.signal })
        if (Date.now() > deadline) fail('HOST_PAGE_NOT_READY', 'Page kept navigating.')
      } while (page.isLoadingMainFrame() || revision !== this.revision)
    } catch (error) {
      if (this.violation) fail(this.violation, 'Navigation declined.')
      if (error?.code === 'HOST_PAGE_NOT_READY') throw error
      fail('HOST_NAVIGATION_FAILED', '无法在内置浏览器打开该网站，请检查登录方式或手动切换浏览器模式。')
    }
    await rejectAuthenticationScreen(page, this.assertPage())
  }

  assertPage() {
    const page = this.contents
    const revision = this.revision
    const check = () => {
      this.signal.throwIfAborted()
      // Each step asked of a page between requests is a request of the site as well.
      this.admit()
      if (this.violation) fail(this.violation, 'Navigation declined.')
      if (this.released || !page || page !== this.contents || page.isDestroyed() || this.revision !== revision) {
        fail('HOST_DOCUMENT_CHANGED', 'The active document changed.')
      }
      if (this.phase !== 'running') fail('HOST_BUSY', 'The page is under manual control.')
      this.validate(page.getURL())
    }
    check()
    return check
  }

  async fileSelection(action, payload, grant, check) {
    if (!this.selectFiles) return {}
    if (this.filesDenied || (this.selections ?? 0) >= 32) fail('HOST_FILE_DENIED', 'File request declined.')
    this.selections = (this.selections || 0) + 1
    try { return await this.selectFiles(this, action, payload, grant, check) }
    catch (error) { this.filesDenied = true; throw error }
  }

  async helper(action, payload, grant, check = () => this.assertPage()()) {
    // Every helper is a request of the site, or a step before one.
    this.admit()
    if (this.official && (action !== 'cookies_get' || payload.url !== this.official.origin + '/')) {
      fail('HOST_SCOPE_DENIED', '此工具只能核实指定网站身份。')
    }
    if (this.deviceRead || this.deviceSession?.read) {
      if (action === 'cookies_get') return { cookies: [] }
      if (action !== 'backend_fetch') fail('HOST_SCOPE_DENIED', 'Unsupported operation.')
      const url = this.scope(payload.url, grant.origins)
      const options = { ...(payload.options ?? payload), signal: this.signal }
      if (this.deviceRead) return this.deviceRead(url, options)
      // The provider can restrict this request, never select a different
      // target or supply session credentials. Chromium still owns transport.
      return this.deviceSession.read(url, options, () => {
        this.admit()
        return sessionFetch(this.session, payload, this.scope, grant, this.signal)
      })
    }
    if (action === 'backend_fetch' || (action === 'browser_fetch' && !this.contents)) return sessionFetch(this.session, payload, this.scope, grant, this.signal)
    if (action === 'cookies_get') {
      const { cookies } = await readCookies(this.session, payload, this.scope, grant)
      return { cookies: this.deviceCookies ? [] : cookies }
    }
    if (action === 'download') {
      const { destination } = await this.fileSelection(action, payload, grant, check)
      return downloadGrantedFile(this.session, payload, this.scope, grant, this.signal, destination)
    }
    if (action === 'backend_file_read') {
      const { files } = await this.fileSelection(action, payload, grant, check)
      return readGrantedFile(payload, files ? { ...grant, files } : grant)
    }
    if (!this.contents && !this.revision && ['main_world_eval', 'storage_get'].includes(action)) {
      fail('PAGE_CONTEXT_REQUIRED', 'This task has no page context.')
    }
    check()
    if (action === 'main_world_eval') {
      if (typeof payload.expression !== 'string' || payload.expression.length > 256 * 1024) fail('INVALID_ARGS', 'Invalid expression.')
      const value = await this.contents.executeJavaScript(payload.expression)
      check()
      return { value }
    }
    if (action === 'storage_get') {
      if (!payload.key || typeof payload.key !== 'string' || payload.key.length > 256) fail('INVALID_ARGS', 'Invalid key.')
      const origin = new URL(this.contents.getURL())
      if ((payload.url && originOf(payload.url) !== origin.origin)
        || (payload.host && payload.host !== origin.hostname)) fail('HOST_SCOPE_DENIED', 'Storage origin mismatch.')
      const store = payload.area === 'session' ? 'sessionStorage' : 'localStorage'
      const value = await this.contents.executeJavaScriptInIsolatedWorld(101, [{ code: store + '.getItem(' + JSON.stringify(payload.key) + ')' }])
      check()
      return { value }
    }
    if (action === 'browser_fetch') {
      const url = this.scope(payload.url, grant.origins)
      const method = String(payload.options?.method || 'GET').toUpperCase()
      if (url.origin !== originOf(this.contents.getURL()) || !['GET', 'HEAD'].includes(method)) fail('HOST_SCOPE_DENIED', 'Cross-origin page fetch denied.')
      const code = '(async()=>{const r=await fetch(' + JSON.stringify(url.href) + ',{method:' + JSON.stringify(method)
        + ',credentials:"same-origin",redirect:"error"});const body=await r.text();if(body.length>4000000)throw Error();return {ok:r.ok,status:r.status,body,url:r.url}})()'
      const result = await this.contents.executeJavaScriptInIsolatedWorld(101, [{ code }])
      check()
      return result
    }
    fail('HOST_UNSUPPORTED_HELPER', 'Helper unsupported.')
  }

  async browser(command, args, grant) {
    if (command === 'doctor' || command === 'help') {
      return { protocol: 1, commands, adapterCapabilities: { helpers, page: true, background: true, siteValidation: 'unverified' } }
    }
    if (!commands.includes(command)) fail('HOST_UNSUPPORTED_COMMAND', 'Browser command unavailable.')
    const started = Date.now()
    if (args.url) await this.navigate(this.scope(args.url, grant.pageHosts || grant.origins).href)
    const check = this.assertPage()
    let result
    if (command === 'screenshot') {
      result = await captureWebsite({ contents: this.contents, args, check, signal: this.signal, started,
        destination: grant.tool === 'screenshot' ? grant.destination : undefined })
    } else {
      const max = Math.min(100000, Math.max(1, Number(args.maxChars) || 12000))
      const code = '({title:document.title,text:document.body.innerText.slice(0,' + max + ')})'
      result = await this.contents.executeJavaScriptInIsolatedWorld(101, [{ code }])
      await rejectAuthenticationScreen(this.contents, check)
    }
    check()
    return result
  }

  async invoke(message, grant, signal) {
    signal.throwIfAborted()
    if (this.released || this.phase !== 'running') fail('HOST_BUSY', 'This task is not ready.')
    if (grant.resumed && !this.isCurrent()) fail('HOST_BINDING_CHANGED', '登录后任务已变化。')
    this.signal = signal
    // Before anything is dispatched for this request of the channel.
    this.admit()
    if (this.official && (message.operation !== 'adapter.helper' || !this.isCurrent())) fail('HOST_SCOPE_DENIED', '此工具仅支持后台读取。')
    const dispatch = async () => {
      if ((this.deviceRead || this.deviceSession?.read) && message.operation !== 'adapter.helper') {
        if (message.operation === 'adapter.fetch') return this.helper('backend_fetch', message, grant)
        fail('HOST_SCOPE_DENIED', 'Unsupported operation.')
      }
      if (message.operation === 'browser') return this.browser(message.command, message.args || {}, grant)
      if (message.operation === 'adapter.fetch') return sessionFetch(this.session, message, this.scope, grant, signal)
      if (message.operation === 'adapter.helper') return this.helper(message.action, message.payload || {}, grant)
      this.scope(message.initialUrl, grant.pageHosts)
      const result = await runAdapterPage({
        contents: this.createPage(), request: message, grant, signal, scope: this.scope,
        selectFiles: (payload, check) => this.fileSelection('set_file_input', payload, grant, check),
        navigate: url => this.navigate(this.scope(url, grant.pageHosts).href),
        assertPage: () => this.assertPage(), helper: (action, payload, check) => this.helper(action, payload, grant, check),
      })
      await rejectAuthenticationScreen(this.contents, this.assertPage())
      return result
    }
    this.pending = dispatch()
    try {
      const result = await this.pending
      if (this.pause) await this.pause
      signal.throwIfAborted()
      if (this.released) fail('HOST_CANCELLED', 'Task closed.')
      return result
    } finally { this.pending = undefined }
  }

  async fingerprint() {
    const url = this.validate(this.contents.getURL())
    const cookies = await this.session.cookies.get({ url: url.href })
    return digest([url.href, this.revision, cookies.map(row => [row.name, row.value]).sort()])
  }

  async action(action) {
    if (action === 'stop') return this.close()
    if (action === 'hide') return this.hide()
    if (action === 'show') return this.show()
    if (action === 'verify' && this.phase === 'login') {
      if (this.loginOffline || this.openingLogin) return false
      this.verifying ??= this.verifyLogin().finally(() => { this.verifying = undefined })
      return this.verifying
    }
    if (action === 'takeover' && this.phase === 'running' && this.contents && !this.offscreen && !this.pause && !this.deviceCookies) {
      this.pause = new Promise(resolve => { this.continue = resolve })
      try {
        await this.pending
        const check = this.assertPage()
        this.snapshot = await this.fingerprint()
        check()
        if (!this.isCurrent()) fail('HOST_SESSION_CHANGED', '请先切换到任务所属会话。')
        this.restoreAccount = this.beginManual?.()
        this.phase = 'manual'
        this.show()
        return true
      } catch (error) {
        this.phase = 'running'
        this.continue()
        this.pause = null
        throw error
      }
    }
    if (action === 'resume' && this.phase === 'manual') {
      this.window.setEnabled(false)
      if (this.violation || this.snapshot !== await this.fingerprint() || this.released || !this.isCurrent()) {
        this.phase = 'paused'
        this.message = '网页或登录状态发生变化，已暂停。请停止该任务并重新检查目标。'
        return false
      }
      this.restoreAccount?.()
      this.restoreAccount = undefined
      this.phase = 'running'
      this.continue()
      this.pause = null
      return true
    }
    fail('HOST_INVALID_TASK', '当前操作不可用。')
  }

  async verifyLogin() {
    if (!this.contents || !(await this.verify(this))) {
      this.message = '等待网站确认登录状态，验证成功后将继续查询。'
      return false
    }
    if (this.released || !this.isCurrent() || this.phase !== 'login') return false
    this.resolveLogin(true)
    return true
  }

  async loadLogin() {
    const url = this.validate(this.grant.loginUrl)
    const page = this.createPage()
    const interactive = this.grant.sessionId === 'settings' || this.needsLogin === true
    this.loginOffline = false
    this.openingLogin = true
    try {
      if (interactive) this.show()
      try {
        await page.loadURL(url.href)
      } catch (error) {
        if (!interactive || this.violation || this.released || page.isDestroyed()) throw error
        // A new same-scope navigation can supersede the initial load.
        if (error.code === 'ERR_ABORTED' && page.isLoadingMainFrame()) return
        this.loginOffline = true
        await page.loadURL(loginOffline)
        return
      }
      if (this.violation) fail('HOST_SCOPE_DENIED', 'Login navigation declined.')
      if (!this.contents) return
      this.validate(page.getURL())
      if (!interactive && this.isCurrent()) this.show()
    } finally { this.openingLogin = false }
  }

  async login(autoVerify = false) {
    if (this.grant.write || !this.grant.loginUrl || this.pending || this.phase !== 'running' || this.released) fail('HOST_LOGIN_UNAVAILABLE', 'No login flow available.')
    this.closePage()
    this.violation = undefined
    this.phase = 'login'
    const finished = new Promise(resolve => { this.resolveLogin = resolve })
    try {
      await this.loadLogin()
      if (autoVerify && this.contents) {
        // Login pages can complete in place. Only a successful read-only
        // check may resume the task, never navigation or a cookie alone.
        const poll = async () => {
          while (!this.released && this.phase === 'login' && this.isCurrent()) {
            await delay(4000, undefined, { signal: this.signal })
            if (!this.isCurrent() || this.released || this.phase !== 'login') return
            // Wait for the identity page to return before checking the site.
            try { this.scope(this.contents.getURL(), this.official ? [new URL(this.grant.loginUrl).origin] : this.grant.pageHosts) } catch { continue }
            if (await this.action('verify')) return
          }
        }
        void poll().catch(() => {})
      }
      return await finished
    } finally {
      this.closePage()
      this.phase = 'paused'
    }
  }
}
