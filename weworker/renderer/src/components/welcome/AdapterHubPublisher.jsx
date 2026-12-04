import React, { useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown } from 'lucide-react'
import QRCode from 'qrcode'
import { rememberPublishedAdapter } from '../../utils/adapter-publish-attribution.js'
import { ConfirmationError, publishConfirmedHubPreview } from './passport-publish.js'
import {
  cancelHubPublisher, discardHubAdapterPreview, fetchHubPublisher, pollHubPublisher, previewHubAdapter, previewInstalledHubAdapter,
  startHubPublisher, uploadHubAdapter, usesAdapterHubPassport,
} from '../../api/adapter-hub-api.js'

const MAX_UPLOAD_BYTES = 32 * 1024 * 1024
const DEFAULT_POLL_SECONDS = 5
const SLOW_DOWN_SECONDS = 5
const EXPIRED_MESSAGE = '二维码已过期，请重新获取。'

async function makeVerificationQr(data) {
  const url = new URL(data.verification_uri_complete)
  if (url.protocol !== 'https:' || url.username || url.password || !data.user_code?.trim()
      || !Number.isFinite(data.expires_in) || data.expires_in <= 0) {
    throw new Error('无效的授权信息')
  }
  const image = await QRCode.toDataURL(url.href, { errorCorrectionLevel: 'M', scale: 5 })
  return { url, code: data.user_code, image }
}

class PreviewInputError extends Error {}

function previewPackage(source, signal) {
  if (source.preview) return source.preview
  if (source.id) return previewInstalledHubAdapter(source.id, signal)
  const { file } = source
  if (!/\.(adapt|zip)$/i.test(file.name) || !file.size) throw new PreviewInputError('请选择非空的 .zip 或 .adapt 文件。')
  if (file.size > MAX_UPLOAD_BYTES) throw new PreviewInputError('文件不能超过 32 MiB。')
  return previewHubAdapter(file, signal)
}

const uploadErrors = {
  400: 'Adapter 包无效或不符合发布要求，请检查文件后重试。',
  401: '发布授权已失效，请重新扫码登录。',
  403: '当前账号无权上传此 Adapter。',
  409: '预览已失效、版本冲突或已有上传正在处理。请检查版本并重新选择 Adapter。',
  413: '文件不能超过 32 MiB。',
  429: '请求过于频繁，请稍后重试。',
  502: 'AdapterHub 暂不可用，请稍后重试。',
  503: 'AdapterHub 暂不可用，请稍后重试。',
}

// A public AdapterHub detail page needs only an origin and path, never session data.
function publicDetailUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\s\\?#]/u.test(value)) return null
  try {
    const url = new URL(value)
    return url.hostname && !url.username && !url.password ? url.href : null
  } catch {
    return null
  }
}

function publishReceipt(uploaded) {
  rememberPublishedAdapter(uploaded)
  return {
    name: uploaded.name, version: uploaded.version,
    userid: typeof uploaded.userid === 'string' ? uploaded.userid : null,
    duplicate: uploaded.duplicate === true,
    detailUrl: publicDetailUrl(uploaded.detailUrl),
  }
}

function stopAttempt(attempt) {
  const current = attempt.current
  if (!current) return false
  attempt.current = null
  clearTimeout(current.pollTimer)
  clearTimeout(current.expiryTimer)
  current.controller.abort()
  return true
}

export default function AdapterHubPublisher({ source, onClose, onPublished }) {
  const titleId = useId()
  const heading = useRef(null)
  const dialog = useRef(null)
  const lifetime = useRef(null)
  const attempt = useRef(null)
  const operation = useRef(null)
  const [busy, setBusy] = useState('preview')
  const [preview, setPreview] = useState(null)
  const [publisher, setPublisher] = useState(null)
  const [verification, setVerification] = useState(null)
  const [error, setError] = useState('')
  const [result, setResult] = useState(null)

  const [review, setReview] = useState(null)
  const cancelButton = useRef(null)
  const hasPassport = usesAdapterHubPassport(window.electronAPI)

  useLayoutEffect(() => {
    if (review) cancelButton.current?.focus()
  }, [review])

  useLayoutEffect(() => {
    // Invalidate the old source before a new preview can receive clicks.
    setBusy('preview')
    setPreview(null)
    setResult(null)
    setReview(null)
    setPublisher(null)
    setVerification(null)
    setError('')
    const controller = new AbortController()
    const element = dialog.current
    lifetime.current = controller
    element.showModal()
    const onPageHide = () => controller.abort()
    window.addEventListener('pagehide', onPageHide)
    let uploadId
    const load = async () => {
      try {
        const data = await previewPackage(source, controller.signal)
        uploadId = data?.upload_id
        if (controller.signal.aborted) {
          if (uploadId) void discardHubAdapterPreview(uploadId).catch(() => {})
          return
        }
        if (!data?.upload_id || !data.name || !data.version || !Array.isArray(data.commands)) {
          throw new PreviewInputError('无法读取 Adapter 包元数据。')
        }
        setPreview(data)
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure instanceof PreviewInputError ? failure.message : uploadErrors[failure?.status] || '无法预览 Adapter 包。')
      } finally {
        if (!controller.signal.aborted) setBusy('')
      }
    }
    // React may replay the effect in development before the preview starts.
    queueMicrotask(() => { if (!controller.signal.aborted) void load() })
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      controller.abort()
      if (operation.current === controller.signal) operation.current = null
      if (stopAttempt(attempt)) void cancelHubPublisher().catch(() => {})
      if (uploadId) void discardHubAdapterPreview(uploadId).catch(() => {})
      element.close()
    }
  }, [source])

  useLayoutEffect(() => {
    // The confirm button disappears on publication; keep keyboard focus in the receipt.
    if (result) heading.current?.focus()
  }, [result])

  async function run(action, work, fallback) {
    const { signal } = lifetime.current
    if (signal.aborted || operation.current) return
    operation.current = signal
    setBusy(action)
    setError('')
    try {
      await work(signal)
    } catch (failure) {
      if (!signal.aborted) setError(uploadErrors[failure.status] || fallback)
    } finally {
      if (operation.current === signal) operation.current = null
      if (!signal.aborted) setBusy('')
    }
  }

  async function start(signal) {
    const current = { controller: new AbortController() }
    attempt.current = current
    try {
      const data = await startHubPublisher(current.controller.signal)
      if (attempt.current !== current || signal.aborted) return
      const expiry = Date.now() + data.expires_in * 1000
      let interval = Number.isFinite(data.interval) && data.interval > 0 ? data.interval : DEFAULT_POLL_SECONDS
      const qr = await makeVerificationQr(data)
      if (attempt.current !== current) return
      setVerification(qr)

      function finish(message) {
        if (!stopAttempt(attempt)) return
        setVerification(null)
        setError(message)
      }

      function schedulePoll() {
        if (Date.now() + interval * 1000 < expiry) current.pollTimer = setTimeout(poll, interval * 1000)
      }

      async function poll() {
        if (Date.now() >= expiry) return finish(EXPIRED_MESSAGE)
        try {
          const outcome = await pollHubPublisher(current.controller.signal)
          if (attempt.current !== current) return
          if (outcome.status === 'expired') return finish(EXPIRED_MESSAGE)
          if (outcome.status === 'confirmed') {
            finish('')
            setPublisher({ available: true, userid: outcome.userid, expires_at: outcome.expires_at, authorized: true })
            return run('uploading', publish, '无法完成发布，请稍后重试。')
          }
          if (outcome.status === 'slow_down') interval += SLOW_DOWN_SECONDS
          else if (outcome.status !== 'pending') return finish('无法查询登录状态，请重新获取二维码。')
          setError('')
        } catch (failure) {
          if (attempt.current !== current) return
          if (failure.status === 429) interval += SLOW_DOWN_SECONDS
          else setError('暂时无法查询登录状态，将自动重试。')
        }
        schedulePoll()
      }

      current.expiryTimer = setTimeout(() => finish(EXPIRED_MESSAGE), Math.max(0, expiry - Date.now()))
      schedulePoll()
    } catch (failure) {
      if (attempt.current !== current) return
      stopAttempt(attempt)
      void cancelHubPublisher().catch(() => {})
      throw failure
    }
  }

  async function publish(signal) {
    setBusy('uploading')
    try {
      const uploaded = await uploadHubAdapter(preview.upload_id, signal)
      if (signal.aborted) return
      if (uploaded?.name !== preview.name || uploaded.version !== preview.version) throw new Error('Invalid upload result')
      setResult(publishReceipt(uploaded))
      onPublished?.()
    } catch (failure) {
      if (!signal.aborted && failure.status === 401) setPublisher({ available: true })
      throw failure
    }
  }

  async function publishWithPassport(signal) {
    try {
      const uploaded = await publishConfirmedHubPreview(window.electronAPI, preview, signal, details => {
        setReview(details)
        setBusy('review')
      }, setBusy)
      if (signal.aborted) return
      setResult(publishReceipt(uploaded))
    } catch (failure) {
      if (!signal.aborted) {
        // A failed or canceled Passport flow may already have consumed the staged upload.
        setPreview(null)
        setError(failure instanceof ConfirmationError ? failure.message
          : '无法确认 Passport 发布结果。请检查 AdapterHub 中的版本后重新选择 Adapter。')
      }
      return
    } finally {
      if (!signal.aborted) setReview(null)
    }
    onPublished?.()
  }

  function confirm() {
    if (!preview || attempt.current || result) return
    if (hasPassport) return run('passport', publishWithPassport, '无法完成 Passport 发布。')
    return run('checking', async signal => {
      const data = await fetchHubPublisher(signal)
      if (signal.aborted) return
      if (typeof data?.available !== 'boolean') throw new Error('Invalid publisher status')
      setPublisher(data)
      if (!data.available) {
        setError('AdapterHub 发布暂不可用。')
        return
      }
      if (data.userid != null) return publish(signal)
      setBusy('starting')
      try {
        await start(signal)
      } catch {
        if (!signal.aborted) setError('无法获取登录二维码，请重试。')
      }
    }, '无法完成发布，请稍后重试。')
  }

  async function openVerification() {
    const current = attempt.current
    if (!current || !verification) return
    try {
      await window.electronAPI.openExternal(verification.url.href)
    } catch {
      if (attempt.current === current) setError('无法打开浏览器，请使用手机扫码。')
    }
  }

  async function openDetail(event) {
    if (typeof window.electronAPI?.openExternal !== 'function') return // Use the protected native anchor.
    event.preventDefault()
    const { signal } = lifetime.current
    setError('')
    try {
      if (await window.electronAPI.openExternal(result.detailUrl) === false) throw new Error()
    } catch {
      if (!signal.aborted) setError('无法打开详情页。请复制上方链接，在浏览器中打开。')
    }
  }

  const canClose = !['approving', 'declining', 'uploading'].includes(busy)
  const close = () => {
    if (!canClose) return
    lifetime.current?.abort()
    onClose()
  }
  const authorized = publisher?.authorized || publisher?.userid != null
  return createPortal(
    <dialog ref={dialog} className="weworker-dialog adapter-hub-publisher" aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); close() }}>
      <header className="adapter-hub-publisher__header">
        <h2 ref={heading} id={titleId} tabIndex={-1}>{result ? 'Adapter 发布结果' : review ? '确认发布 Adapter' : '发布 Adapter'}</h2>
      </header>
      <div className="adapter-hub-publisher__body">
        {busy === 'preview' && <p role="status">正在读取 Adapter 包…</p>}
        {review && <>
          <p>{busy === 'review' ? '请核对发布信息。确认后，此版本将以以下账号发布到 AdapterHub。' : '本次发布信息'}</p>
          <dl className="adapter-hub-publisher__metadata adapter-hub-publisher__detail">
            <dt>发布账号</dt><dd><strong>{review.userid}</strong></dd>
            <dt>Adapter 名称</dt><dd>{review.name}</dd>
            <dt>版本</dt><dd>{review.version}</dd>
          </dl>
        </>}
        {preview && !review && !result && <>
          <dl className="adapter-hub-publisher__metadata">
            <dt>名称</dt><dd><strong>{preview.name}</strong></dd>
            <dt>版本</dt><dd>{preview.version}</dd>
            <dt>描述</dt><dd>{preview.description || '未提供'}</dd>
          </dl>
          <details key={preview.upload_id} className="adapter-hub-publisher__commands" aria-label="命令预览">
            <summary>命令预览 <span className="adapter-hub-publisher__count">{preview.commands.length} 条</span><ChevronDown size={14} className="adapter-hub-publisher__chevron" aria-hidden="true" /></summary>
            {preview.commands.length ? <ul>{preview.commands.map(command => (
              <li key={command.id}>
                <pre><code><span>webcli call</span>{` ${preview.name}.${command.id}`}</code></pre>
                {command.description && <p>{command.description}</p>}
              </li>
            ))}</ul> : <p>没有可预览的命令。</p>}
          </details>
          {!verification && !busy && <p>请确认包内没有密钥、账号或私人数据。{hasPassport
            ? '下一步将核对发布账号、名称和版本。' : '确认发布后，文件将发送到 AdapterHub。'}</p>}
        </>}
        {verification && <div className="adapter-hub-publisher__verification">
          <img src={verification.image} alt="AdapterHub 登录二维码" width="168" height="168" />
          <div>
            <p>授权范围：仅上传和发布 Adapter。请核对网页上的代码与下方一致，再确认授权。</p>
            <code className="adapter-hub-publisher__code">{verification.code}</code>
            <p>授权网站：{verification.url.host}</p>
            {typeof window.electronAPI?.openExternal === 'function' && <Action onClick={openVerification}>在浏览器中打开授权页</Action>}
            <p role="status">正在等待确认。授权后将自动发布已预览的 Adapter。</p>
          </div>
        </div>}
        {busy === 'passport' && <p role="status">正在获取发布账号并检查发布权限。如需登录，请在 Passport 窗口中完成登录。</p>}
        {busy === 'approving' && <p role="status">正在提交发布确认…</p>}
        {busy === 'declining' && <p role="status">正在取消发布…</p>}
        {busy === 'uploading' && <p role="status">正在向 AdapterHub 上传，请稍候…</p>}
        {authorized && <p>已取得发布授权{publisher.userid != null ? `（${publisher.userid}）` : ''}</p>}
        {result && <>
          <p role="status" className="adapter-hub-publisher__receipt"><strong>{result.duplicate ? '该版本已存在' : '上传成功'}：{result.name} {result.version}</strong>{result.userid && <span>本次发布账号：{result.userid}</span>}</p>
          <section className="adapter-hub-publisher__detail">
            <h3>AdapterHub 详情页</h3>
            {result.detailUrl
              ? <a href={result.detailUrl} target="_blank" rel="noopener noreferrer" onClick={openDetail}>{result.detailUrl}</a>
              : <p>未收到可用的详情链接。可在 AdapterHub 中按名称查找此版本。</p>}
          </section>
        </>}
        {error && <p className="adapter-hub-publisher__error" role="alert">{error}</p>}
      </div>
      <footer>
        <Action buttonRef={cancelButton} onClick={review ? () => review.respond(false) : close} disabled={!canClose}>
          {verification || busy === 'starting' ? '取消登录' : result || !preview ? '关闭' : '取消'}
        </Action>
        {review ? <Action primary onClick={() => review.respond(true)} disabled={busy !== 'review'}>确认发布</Action>
          : preview && !verification && !result && <Action primary onClick={confirm} disabled={!!busy}>
            {busy === 'passport' ? '等待发布信息…' : busy === 'uploading' ? '正在上传…' : busy === 'starting' ? '正在获取二维码…' : busy === 'checking' ? '正在检查授权…' : hasPassport ? '下一步' : '确认发布'}
          </Action>}
      </footer>
    </dialog>, document.body,
  )
}

function Action({ primary, children, buttonRef, ...props }) {
  return <button ref={buttonRef} data-app-button="action" type="button" className={`weworker-dialog__button${primary ? ' is-primary' : ''}`} {...props}>{children}</button>
}
