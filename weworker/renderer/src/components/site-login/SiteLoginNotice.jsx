import React, { useCallback, useEffect, useRef, useState } from 'react'
import { CheckCircleOutlined, CloseOutlined, ExclamationCircleOutlined, LoginOutlined, QrcodeOutlined } from '@ant-design/icons'
import { useChatInputFillStore } from '../../store/chat-input-fill.js'
import { describeLoginEvent, LOGIN_ACTION_LABELS, loginContinueText } from '../../utils/site-login.js'
import AutoLoginDialog from './AutoLoginDialog.jsx'
import './site-login-notice.css'

function noticeIcon(event, tone) {
  if (event.status === 'waiting_user') return event.qr?.available ? QrcodeOutlined : LoginOutlined
  if (tone === 'ok') return CheckCircleOutlined
  if (tone === 'warn' || tone === 'error') return ExclamationCircleOutlined
  return LoginOutlined
}

function loginImageUrl(screenshot, version = 0) {
  if (typeof screenshot !== 'string' || !screenshot) return null
  return `weworker-login-image://login?path=${encodeURIComponent(screenshot)}&v=${encodeURIComponent(String(version))}`
}

function noticeKey(site, contextId) {
  return `${contextId || 'default'}:${site || ''}`
}

function qrUrl(event) {
  return loginImageUrl(event.qr?.image, event.qr?.imageVersion)
}

// Each image version gets a fresh load state. A refresh reply can arrive
// before the matching login event, and neither guarantees the image has loaded.
function QrPreview({ src, name, refreshing, awaitingQr, refreshError }) {
  const [imageState, setImageState] = useState('loading')
  const [timedOut, setTimedOut] = useState(false)
  const waiting = !refreshing && !refreshError && (awaitingQr || imageState === 'loading')
  useEffect(() => {
    setTimedOut(false)
    if (!waiting) return
    const timer = setTimeout(() => setTimedOut(true), 20_000)
    return () => clearTimeout(timer)
  }, [waiting])
  const loading = Boolean(refreshing) || (waiting && !timedOut)
  const failed = !loading && !refreshError && (timedOut || imageState === 'error')
  return (
    <div className="site-login-notice__image-wrap" aria-busy={loading}>
      {src && (
        <img src={src} alt={`${name} 登录二维码`} className="site-login-notice__image is-qr"
          hidden={loading || failed || imageState !== 'ready'}
          onLoad={() => setImageState('ready')} onError={() => setImageState('error')} />
      )}
      {loading && (
        <div className="site-login-notice__image-loading">
          <span className="site-login-notice__spinner" aria-hidden="true" />
          <span>正在获取二维码…</span>
        </div>
      )}
      {failed && <p role="alert" className="site-login-notice__error">未能获取二维码，请重试或点击「显示浏览器」。</p>}
    </div>
  )
}

function LoginPreview({ notice }) {
  const { event, name, site, refreshing, awaitingQr, refreshError } = notice
  if (event.qr?.available || refreshing || awaitingQr) {
    const src = qrUrl(event)
    return <QrPreview key={src} src={src} name={name || site} refreshing={refreshing}
      awaitingQr={awaitingQr} refreshError={refreshError} />
  }
  const src = loginImageUrl(event.screenshot, event.screenshotVersion)
  return src && <img src={src} alt={`${name || site} 登录页`} className="site-login-notice__image" />
}

/** Login progress from WeWorker's login flow, one card per website and browser profile. */
export default function SiteLoginNotice() {
  const [notices, setNotices] = useState([])
  const [dialog, setDialog] = useState(null)
  const [showing, setShowing] = useState('')
  const timers = useRef(new Map())
  const requestFill = useChatInputFillStore((state) => state.requestFill)

  const dismiss = useCallback((key) => {
    clearTimeout(timers.current.get(key))
    timers.current.delete(key)
    setNotices((current) => current.filter((entry) => entry.key !== key))
  }, [])

  useEffect(() => {
    const api = window.electronAPI
    if (!api?.onSiteAuthEvent) return undefined
    const unsubscribe = api.onSiteAuthEvent((event) => {
      const view = describeLoginEvent(event)
      if (!view) return
      const key = noticeKey(event.site, event.contextId)
      setNotices((current) => {
        const previous = current.find(entry => entry.key === key)
        const refreshing = event.status === 'waiting_user' && previous?.refreshing
        const awaitingQr = event.status === 'waiting_user' && previous?.awaitingQr && !qrUrl(event)
        const next = { key, site: event.site, name: event.name, event, view, refreshing, awaitingQr }
        return [next, ...current.filter(entry => entry.key !== key)].slice(0, 3)
      })
      clearTimeout(timers.current.get(key))
      if (view.autoDismissMs > 0) timers.current.set(key, setTimeout(() => dismiss(key), view.autoDismissMs))
    })
    const pending = timers.current
    return () => {
      unsubscribe?.()
      for (const timer of pending.values()) clearTimeout(timer)
    }
  }, [dismiss])

  const control = (action, payload) => window.electronAPI.siteAuthControl(action, payload).catch(() => null)
  const run = async (notice, action) => {
    const { site, name, event } = notice
    const scoped = { site, ...(event.contextId ? { contextId: event.contextId } : {}) }
    if (action === 'show') {
      setShowing(notice.key)
      try { await control('show_login', scoped) } finally { setShowing((current) => current === notice.key ? '' : current) }
    }
    if (action === 'cancel') { void control('cancel', scoped); dismiss(notice.key) }
    if (action === 'refresh_qr') {
      const request = Symbol('refresh_qr')
      setNotices(current => current.map(entry => entry === notice
        ? { ...entry, refreshing: request, awaitingQr: false, refreshError: '' } : entry))
      const result = await control('refresh_qr', scoped)
      const refreshError = result?.refreshed ? ''
        : result?.reason === 'NO_WAITING_LOGIN' ? '本次登录已结束，请重新发起登录。'
          : result?.reason === 'QR_UNCHANGED' ? '二维码未变化，可在浏览器中查看登录页。'
            : '未能获取新二维码，请重试或点击「显示浏览器」。'
      setNotices(current => current.map(entry => {
        if (entry.refreshing !== request) return entry
        const awaitingQr = !refreshError && (!qrUrl(entry.event) || qrUrl(entry.event) === qrUrl(event))
        return { ...entry, refreshing: false, awaitingQr, refreshError }
      }))
    }
    if ((action === 'update_password' || action === 'enable_autologin') && event.autologinMode !== 'off') {
      setDialog({ site, name, contextId: event.contextId, autologinMode: event.autologinMode })
    }
    if (action === 'disable_autologin') { void control('set_autologin', { ...scoped, enabled: false }); dismiss(notice.key) }
    if (action === 'dismiss_autologin') { void control('set_autologin', { ...scoped, enabled: false, dismissed: true }); dismiss(notice.key) }
    if (action === 'continue') { requestFill(loginContinueText(name)); dismiss(notice.key) }
  }

  if (!notices.length && !dialog) return null
  return (
    <>
      <div className="site-login-notices" aria-live="polite">
        {notices.map((notice) => {
          const Icon = noticeIcon(notice.event, notice.view.tone)
          const tone = notice.event.status === 'waiting_user' ? 'pending' : notice.view.tone
          return (
            <div key={notice.key} role="status" className="weworker-dialog site-login-notice">
              <header>
                <Icon className={`site-login-notice__icon is-${tone}`} aria-hidden="true" />
                <h2>{notice.view.title}</h2>
                <button type="button" aria-label="关闭提示" onClick={() => dismiss(notice.key)} className="site-login-notice__close">
                  <CloseOutlined aria-hidden="true" />
                </button>
              </header>
              {notice.view.text && <p>{notice.view.text}</p>}
              {notice.event.status === 'waiting_user' && <LoginPreview notice={notice} />}
              {notice.refreshError && <p role="alert" className="site-login-notice__error">{notice.refreshError}</p>}
              {notice.view.actions.length > 0 && (
                <footer>
                  {notice.view.actions.map((action) => {
                    const opening = action === 'show' && showing === notice.key
                    const refreshingNow = action === 'refresh_qr' && Boolean(notice.refreshing)
                    return (
                      <button data-app-button="action" key={action} type="button" className="weworker-dialog__button" disabled={opening || refreshingNow}
                        onClick={() => { void run(notice, action) }}>
                        {opening ? '正在打开…' : refreshingNow ? '刷新中…' : LOGIN_ACTION_LABELS[action]}
                      </button>
                    )
                  })}
                </footer>
              )}
            </div>
          )
        })}
      </div>
      {dialog && (
        <AutoLoginDialog
          site={dialog.site}
          name={dialog.name}
          autologinMode={dialog.autologinMode}
          contextId={dialog.contextId}
          onClose={() => setDialog(null)}
          onSaved={() => dismiss(noticeKey(dialog.site, dialog.contextId))}
        />
      )}
    </>
  )
}
