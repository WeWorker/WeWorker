import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { createAccessToken, desktopSessionFromAccessToken, revokeAccessToken } from './db.js'

const ROOT = '/api/v1/desktop'
const REQUEST_TTL_MS = 5 * 60_000
const TOKEN_TTL_MS = 30 * 24 * 60 * 60_000
const INTERVAL_MS = 5_000
const MAX_REQUESTS = 512
const MAX_ATTEMPTS = 5
const MAX_BODY_BYTES = 1024
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
const REQUEST_ID = /^[A-Za-z0-9_-]{22}$/
const DEVICE_CODE = /^[A-Za-z0-9_-]{43}$/
const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
}

function readBody(req) {
  return new Promise((resolve) => {
    let bytes = 0
    const chunks = []
    req.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > MAX_BODY_BYTES) resolve(null)
      else chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => resolve(null))
    req.on('aborted', () => resolve(null))
  })
}

function html(res, status, body) {
  res.writeHead(status, PAGE_HEADERS)
  res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>AdapterHub 桌面授权</title></head><body><main><h1>AdapterHub 桌面授权</h1>${body}</main></body></html>`)
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
}

function sameOrigin(req) {
  // Fetch Metadata reflects the browser-visible origin, including through a reverse proxy.
  const site = req.headers['sec-fetch-site']
  if (site != null) return site === 'same-origin'
  // Older browsers send Origin on form POST. The form also requires a signed CSRF token.
  try {
    const origin = new URL(req.headers.origin)
    const localOrigin = new URL(`${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}`)
    return origin.origin === localOrigin.origin && origin.origin === req.headers.origin
  } catch {
    return false
  }
}

export function createDesktopDeviceRoutes({ db, auth, sendJson, now = Date.now }) {
  const devices = new Map()
  const approvals = new Map()
  const csrfKey = randomBytes(32)
  const json = (res, status, body) => sendJson(res, status, body, { 'cache-control': 'no-store' })
  const fail = (res, status, code, message) => json(res, status, { error: { code, message } })
  function drop(record) {
    devices.delete(record.deviceCode)
    approvals.delete(record.requestId)
  }
  function active(record, time) {
    if (record && record.expiresAt > time) return record
    if (record) drop(record)
    return null
  }
  function csrf(record, userid) {
    return createHmac('sha256', csrfKey).update(JSON.stringify([record.requestId, userid])).digest('base64url')
  }
  function verifyPage(res, record, userid, mismatch = false) {
    html(res, mismatch ? 400 : 200, `
      <p>当前账号：<strong>${escapeHtml(userid)}</strong></p>
      <p>授权后，发起请求的桌面端可以在 30 天内以你的身份发布 Adapter。你可以在访问令牌设置中撤销授权。</p>
      <p>只授权你亲自发起的请求。请输入你自己桌面端上显示的授权码。</p>
      ${mismatch ? '<p role="alert">授权码不匹配，请重新核对。</p>' : ''}
      <form method="post">
        <input type="hidden" name="csrf" value="${csrf(record, userid)}">
        <label>桌面授权码 <input name="user_code" maxlength="9" required autocomplete="off" autocapitalize="characters"></label>
        <button type="submit">授权桌面端发布</button>
      </form>`)
  }

  return async (req, res, url) => {
    if (!auth.configured || !url.pathname.startsWith(`${ROOT}/`)) return false
    const method = req.method
    if (url.pathname === `${ROOT}/device/start` && method === 'POST') {
      req.resume()
      const time = now()
      for (const record of devices.values()) active(record, time)
      if (devices.size >= MAX_REQUESTS) {
        fail(res, 429, 'DEVICE_REQUEST_LIMIT', '当前授权请求过多，请稍后再试')
        return true
      }
      const deviceCode = randomBytes(32).toString('base64url')
      const requestId = randomBytes(16).toString('base64url')
      const code = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('')
      const record = { deviceCode, requestId, code, expiresAt: time + REQUEST_TTL_MS, nextPollAt: time, attempts: 0, userid: null }
      devices.set(deviceCode, record)
      approvals.set(requestId, record)
      json(res, 200, {
        device_code: deviceCode,
        user_code: `${code.slice(0, 4)}-${code.slice(4)}`,
        verification_uri_complete: `api/v1/desktop/device/verify?request=${requestId}`,
        expires_in: REQUEST_TTL_MS / 1000,
        interval: INTERVAL_MS / 1000,
      })
      return true
    }

    if (url.pathname === `${ROOT}/device/poll` && method === 'POST') {
      const body = await readBody(req)
      let code
      try { code = JSON.parse(body)?.device_code } catch { /* Invalid JSON is handled below. */ }
      if (typeof code !== 'string' || !DEVICE_CODE.test(code)) {
        fail(res, 400, 'BAD_REQUEST', '需要有效的 device_code')
        return true
      }
      const time = now()
      const record = active(devices.get(code), time)
      if (!record) json(res, 200, { status: 'expired' })
      else if (time < record.nextPollAt) json(res, 200, { status: 'slow_down' })
      else if (!record.userid) {
        record.nextPollAt = time + INTERVAL_MS
        json(res, 200, { status: 'pending' })
      } else {
        // No async work between issuing and consuming. Concurrent polls can redeem only once.
        const { token, expires_at } = createAccessToken(db, record.userid, 'AdapterHub 桌面发布', TOKEN_TTL_MS, { desktop: true })
        drop(record)
        json(res, 200, { status: 'confirmed', token, expires_at, userid: record.userid })
      }
      return true
    }

    if (url.pathname === `${ROOT}/device/verify` && (method === 'GET' || method === 'POST')) {
      const requestId = url.searchParams.get('request') || ''
      const record = REQUEST_ID.test(requestId) && active(approvals.get(requestId), now())
      if (!record) {
        html(res, 410, '<p>授权请求已失效。请在桌面端重新发起授权。</p>')
        return true
      }
      if (!req.headers.authorization) await auth.attachUser(req)
      const userid = req.oaUser?.userid
      if (!userid) {
        html(res, 401, '<p>请先在 <a href="../../../../" target="_blank" rel="noopener noreferrer">AdapterHub</a> 登录，然后回到这个页面并刷新。</p>')
        return true
      }
      if (method === 'GET') {
        verifyPage(res, record, userid)
        return true
      }
      if (!sameOrigin(req) || !/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
        html(res, 403, '<p>无法验证授权操作。请刷新页面后重试。</p>')
        return true
      }
      const body = await readBody(req)
      if (!active(approvals.get(requestId), now())) {
        html(res, 410, '<p>授权请求已失效。请在桌面端重新发起授权。</p>')
        return true
      }
      const form = new URLSearchParams(body || '')
      const supplied = Buffer.from(form.get('csrf') || '')
      const expected = Buffer.from(csrf(record, userid))
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        html(res, 403, '<p>无法验证授权操作。请刷新页面后重试。</p>')
        return true
      }
      if ((form.get('user_code') || '').trim().toUpperCase().replace('-', '') !== record.code) {
        record.attempts += 1
        if (record.attempts >= MAX_ATTEMPTS) {
          drop(record)
          html(res, 410, '<p>授权码尝试次数已达上限。请在桌面端重新发起授权。</p>')
        } else verifyPage(res, record, userid, true)
        return true
      }
      record.userid = userid
      approvals.delete(requestId)
      html(res, 200, '<p>授权已确认，可以返回桌面端。</p>')
      return true
    }

    if (url.pathname === `${ROOT}/session` && (method === 'GET' || method === 'DELETE')) {
      const authorization = req.headers.authorization
      const token = /^Bearer\s+(\S+)$/i.exec(authorization || '')?.[1]
      if (method === 'GET' && authorization == null) {
        json(res, 200, { available: true })
        return true
      }
      const session = token && desktopSessionFromAccessToken(db, token)
      if (!session) fail(res, 401, 'UNAUTHORIZED', '桌面发布会话无效或已过期')
      else if (method === 'GET') json(res, 200, { userid: session.userid, expires_at: session.expires_at })
      else {
        revokeAccessToken(db, session.userid, session.id)
        json(res, 200, { ok: true })
      }
      return true
    }

    return false
  }
}
