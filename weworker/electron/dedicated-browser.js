/**
 * WeWorker 浏览器 from the desktop side.
 *
 * The Bridge (webcli) owns the browser process: whoever runs the Bridge on
 * port 3711 starts, hides and stops it (see webcli/dedicated-browser.js).
 * The desktop app is one of its clients, like standalone `webcli`:
 * - it attaches on connect, so the browser keeps running while WeWorker runs;
 * - its UI, tray and IPC send fixed actions (status / show / hide / restart /
 *   set_mode), never URLs, paths or executables;
 * - it mirrors the status the Bridge publishes.
 * It never launches or kills a browser itself.
 */
export const BROWSER_MODES = Object.freeze(['dedicated', 'system'])
export const DEFAULT_BROWSER_MODE = 'dedicated'
export const BRIDGE_URL = 'ws://localhost:3711'
const OPEN = 1

export function normalizeBrowserMode(value) {
  return BROWSER_MODES.includes(value) ? value : DEFAULT_BROWSER_MODE
}

const disconnected = (mode, detail) => ({ mode, status: 'bridge_unavailable', browser: null, extensionLoaded: false, extensionConnected: false, detail })

export class BrowserControlClient {
  constructor({
    url = BRIDGE_URL,
    mode,
    log = () => {},
    WebSocketImpl = globalThis.WebSocket,
    reconnectMs = 2_000,
    requestTimeoutMs = 45_000,
    attachTimeoutMs = 5_000,
  } = {}) {
    this._url = url
    this._mode = mode
    this._attached = false
    this._log = log
    this._WebSocket = WebSocketImpl
    this._reconnectMs = reconnectMs
    this._requestTimeoutMs = requestTimeoutMs
    this._attachTimeoutMs = attachTimeoutMs
    this._ws = null
    this._stopped = true
    this._reconnectTimer = null
    this._pending = new Map()
    this._nextId = 0
    this._listeners = new Set()
    this._authListeners = new Set()
    this._status = disconnected(normalizeBrowserMode(mode?.()), '正在连接 Bridge')
  }

  /** Last known status; `bridge_unavailable` while the Bridge cannot be reached. */
  getStatus() {
    return { ...this._status }
  }

  onStatus(listener) {
    this._listeners.add(listener)
    return () => this._listeners.delete(listener)
  }

  /** Website login progress published by the Bridge (`auth_event`). */
  onAuthEvent(listener) {
    this._authListeners.add(listener)
    return () => this._authListeners.delete(listener)
  }

  /** One fixed website-login action (`auth_control`); resolves with its result. */
  authRequest(action, extra = {}, options = {}) {
    return this._send('auth_control', action, extra, options)
  }

  get connected() {
    return this._ws?.readyState === OPEN && (!this._mode || this._attached)
  }

  /** A user switching from embedded may select their own browser. Set that
   * choice before attaching, so attach cannot launch the old dedicated one. */
  async connectMode(mode) {
    if (!this._stopped || !BROWSER_MODES.includes(mode)) throw new Error('无法切换浏览器模式。')
    const ready = Promise.withResolvers()
    this._initial = { mode, ready }
    const timer = setTimeout(() => ready.reject(new Error('连接浏览器超时。')), this._requestTimeoutMs)
    try {
      this.start()
      await ready.promise
    } catch (error) { this.stop(); throw error }
    finally { clearTimeout(timer); this._initial = null }
  }

  /** Release the legacy browser before persisting a switch to the embedded
   * host. The compatibility Bridge stays passive, without editing CLI state. */
  async enterEmbedded() {
    const result = await this.request('set_mode', { mode: 'system' })
    if (result?.mode !== 'system') throw new Error('未能确认浏览器已停止。')
  }

  start() {
    if (!this._stopped) return
    this._stopped = false
    this._connect()
  }

  /** Detach: the Bridge then treats the browser as unused (it stops on its own when idle). */
  stop() {
    this._stopped = true
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer)
    this._reconnectTimer = null
    const ws = this._ws
    this._ws = null
    this._attached = false
    this._failPending(new Error('Bridge connection closed'))
    try { ws?.close() } catch {}
  }

  /** One fixed action; resolves with the Bridge's browser status. */
  request(action, extra = {}, options = {}) {
    return this._send('browser_control', action, extra, options)
  }

  _send(type, action, extra, { timeoutMs = this._requestTimeoutMs } = {}) {
    const attaching = type === 'browser_control' && (action === 'attach_mode' || action === 'select_mode')
    if (!this.connected && !(attaching && this._ws?.readyState === OPEN)) {
      return Promise.reject(new Error('Bridge 未连接，WeWorker 浏览器暂不可用'))
    }
    const id = `desktop-${++this._nextId}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id)
        reject(new Error('Bridge 未响应'))
      }, timeoutMs)
      timer.unref?.()
      this._pending.set(id, { resolve, reject, timer })
      try {
        this._ws.send(JSON.stringify({ type, id, action, ...extra }))
      } catch (error) {
        clearTimeout(timer)
        this._pending.delete(id)
        reject(error)
      }
    })
  }

  _connect() {
    if (this._stopped) return
    let ws
    try {
      ws = new this._WebSocket(typeof this._url === 'function' ? this._url() : this._url)
    } catch (error) {
      this._log(`[browser] bridge connection failed: ${error.message}`)
      this._scheduleReconnect()
      return
    }
    this._ws = ws
    ws.addEventListener('open', () => {
      if (this._ws !== ws) return
      const initial = this._initial
      const mode = initial?.mode ?? this._mode?.()
      // Legacy attach starts the Bridge's default browser immediately. A
      // desktop with a saved choice must never try it after a failed bind.
      const result = this._mode || initial
        ? this.request(initial ? 'select_mode' : 'attach_mode', { mode }, { timeoutMs: initial ? this._requestTimeoutMs : this._attachTimeoutMs })
          .then(status => {
            if (this._ws !== ws || status?.mode !== mode) throw new Error('桌面浏览器模式不一致。')
            this._attached = true
            this._setStatus(status)
          })
        : this.request('attach', {}, { timeoutMs: this._attachTimeoutMs })
      if (initial) result.then(initial.ready.resolve, initial.ready.reject)
      result
        .catch((error) => {
          if (this._ws !== ws) return
          // An older Bridge (for example a standalone webcli daemon) ignores browser_control.
          this._log(`[browser] bridge does not manage WeWorker browser: ${error.message}`)
          this._setStatus(disconnected(mode || this._status.mode, '当前运行的 Bridge 不支持 WeWorker 浏览器，请更新 webcli 或重启 WeWorker'))
        })
    })
    ws.addEventListener('message', (event) => {
      if (this._ws !== ws) return
      let msg
      try { msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data)) } catch { return }
      if (msg?.type === 'browser_control_result' || msg?.type === 'auth_control_result') {
        const entry = this._pending.get(msg.id)
        if (!entry) return
        if (msg.browser && this.connected) this._setStatus(msg.browser)
        this._pending.delete(msg.id)
        clearTimeout(entry.timer)
        if (msg.ok) entry.resolve(msg.type === 'auth_control_result' ? msg.result : msg.browser)
        else entry.reject(new Error(msg.error || '操作失败'))
      } else if (msg?.type === 'browser_status' && msg.browser && this.connected) {
        this._setStatus(msg.browser)
      } else if (msg?.type === 'auth_event' && typeof msg.site === 'string' && this.connected) {
        for (const listener of this._authListeners) {
          try { listener(msg) } catch {}
        }
      }
    })
    ws.addEventListener('close', () => {
      if (this._ws !== ws) return
      this._ws = null
      this._attached = false
      this._failPending(new Error('Bridge connection closed'))
      this._setStatus(disconnected(this._status.mode, 'Bridge 未运行'))
      this._scheduleReconnect()
    })
    ws.addEventListener('error', () => {})
  }

  _scheduleReconnect() {
    if (this._stopped || this._reconnectTimer) return
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null
      this._connect()
    }, this._reconnectMs)
    this._reconnectTimer.unref?.()
  }

  _failPending(error) {
    for (const { reject, timer } of this._pending.values()) {
      clearTimeout(timer)
      reject(error)
    }
    this._pending.clear()
  }

  _setStatus(status) {
    this._status = { ...status, mode: normalizeBrowserMode(status.mode) }
    for (const listener of this._listeners) {
      try { listener(this.getStatus()) } catch {}
    }
  }
}
