import { createHash, randomUUID } from 'node:crypto'
import { Entry } from '@napi-rs/keyring'
import profile from '../../../webcli/adapterhub-profile.json' with { type: 'json' }
import { prepareAdapterPublishPackage, prepareInstalledAdapterPublishPackage } from './adapter-publish-package.js'

export const MAX_PUBLISH_BYTES = 32 * 1024 * 1024
const PREVIEW_TTL = 15 * 60_000
const PAT = /^ahd_[A-Za-z0-9_-]{32}$/

export class PublisherError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

export function createAdapterHubPublisher(endpoint = profile.endpoint, request = fetch, credential?: Pick<Entry, 'getPassword' | 'setPassword' | 'deletePassword'>) {
  const hub = new URL(endpoint)
  const secure = hub.protocol === 'https:' && !hub.username && !hub.password && !hub.search && !hub.hash
  const base = hub.href.replace(/\/+$/, '') + '/'
  const keyring = () => credential ?? new Entry('WeWorker AdapterHub Publisher', createHash('sha256').update(base).digest('hex'))
  type Package = Awaited<ReturnType<typeof prepareAdapterPublishPackage>>
  let staged: { id: string; pkg: Package; expires: number } | undefined
  let pending: { code: string; expires: number } | undefined
  let generation = 0
  let publishing = false

  async function call(route: string, init: RequestInit = {}, token?: string) {
    if (!secure) throw new PublisherError(503, '发布需要 HTTPS AdapterHub。')
    let response: Response
    try {
      const headers = new Headers(init.headers)
      headers.set('Accept', 'application/json')
      if (token) headers.set('Authorization', `Bearer ${token}`)
      response = await request(new URL(`api/v1/${route}`, base), {
        ...init, headers, redirect: 'error', signal: AbortSignal.timeout(30_000),
      })
    } catch {
      throw new PublisherError(502, '无法连接 AdapterHub，请稍后重试。')
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      const messages: Record<number, string> = {
        400: 'AdapterHub 拒绝了此包或请求。', 401: '请登录 AdapterHub 后发布。',
        403: '当前账号没有发布权限。', 404: '当前 AdapterHub 未开放桌面发布。',
        409: '此版本与远端记录冲突，请检查当前版本。', 429: '请求过于频繁，请稍后重试。',
      }
      throw new PublisherError(messages[response.status] ? response.status : 502, messages[response.status] ?? 'AdapterHub 暂时无法处理发布请求。')
    }
    if (!/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel().catch(() => {})
      throw new PublisherError(404, '当前 AdapterHub 未开放桌面发布。')
    }
    try { return await response.json() }
    catch { throw new PublisherError(502, 'AdapterHub 返回的数据无效。') }
  }

  const json = (value: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) })
  function token() {
    const value = keyring().getPassword()
    return typeof value === 'string' && PAT.test(value) ? value : undefined
  }
  function cancelPending() { generation++; pending = undefined }

  return {
    hubBase: base,
    async status() {
      if (!secure) return { available: false }
      const saved = token()
      try {
        const result = await call('desktop/session', {}, saved)
        if (typeof result?.userid === 'string' && Number.isFinite(result.expires_at)) {
          return { available: true, userid: result.userid, expires_at: result.expires_at }
        }
        return { available: result?.available === true }
      } catch (error) {
        if (error instanceof PublisherError && error.status === 404) return { available: false }
        if (error instanceof PublisherError && error.status === 401) return { available: true }
        throw error
      }
    },
    async start() {
      cancelPending()
      const attempt = generation
      const result = await call('desktop/device/start', { method: 'POST' })
      if (generation !== attempt) throw new PublisherError(409, '扫码请求已取消。')
      if (typeof result?.device_code !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(result.device_code)
        || typeof result.user_code !== 'string' || !/^[A-Z0-9-]{4,16}$/.test(result.user_code)
        || typeof result.verification_uri_complete !== 'string'
        || !Number.isFinite(result.expires_in) || result.expires_in <= 0 || result.expires_in > 600
        || !Number.isFinite(result.interval) || result.interval < 1 || result.interval > 60) {
        throw new PublisherError(502, 'AdapterHub 返回了无效的扫码信息。')
      }
      const verification = new URL(result.verification_uri_complete, base)
      const expected = new URL('api/v1/desktop/device/verify', base)
      if (verification.origin !== expected.origin || verification.pathname !== expected.pathname || verification.username || verification.password || verification.hash) {
        throw new PublisherError(502, 'AdapterHub 返回了无效的扫码地址。')
      }
      pending = { code: result.device_code, expires: Date.now() + result.expires_in * 1000 }
      return { user_code: result.user_code, verification_uri_complete: verification.href, expires_in: result.expires_in, interval: result.interval }
    },
    async poll() {
      const current = pending
      if (!current || current.expires <= Date.now()) { cancelPending(); return { status: 'expired' } }
      const result = await call('desktop/device/poll', json({ device_code: current.code }))
      if (pending !== current) {
        if (result?.status === 'confirmed' && typeof result.token === 'string' && PAT.test(result.token)) {
          await call('desktop/session', { method: 'DELETE' }, result.token).catch(() => {})
        }
        return { status: 'expired' }
      }
      if (result?.status === 'confirmed') {
        if (typeof result.token !== 'string' || !PAT.test(result.token) || typeof result.userid !== 'string'
          || !Number.isFinite(result.expires_at) || result.expires_at <= Date.now()) {
          cancelPending()
          throw new PublisherError(502, 'AdapterHub 返回了无效的登录凭证。')
        }
        cancelPending()
        try { keyring().setPassword(result.token) }
        catch {
          await call('desktop/session', { method: 'DELETE' }, result.token).catch(() => {})
          throw new PublisherError(503, '无法保存 AdapterHub 凭证，请检查系统凭据库。')
        }
        return { status: 'confirmed', userid: result.userid, expires_at: result.expires_at }
      }
      if (result?.status === 'expired') cancelPending()
      if (['pending', 'slow_down', 'expired'].includes(result?.status)) return { status: result.status }
      throw new PublisherError(502, 'AdapterHub 返回了未知的扫码状态。')
    },
    cancelPending,
    async logout() {
      cancelPending()
      const saved = token()
      if (saved) {
        try { await call('desktop/session', { method: 'DELETE' }, saved) }
        catch (error) { if (!(error instanceof PublisherError && error.status === 401)) throw error }
        keyring().deletePassword()
      }
      return { ok: true }
    },
    async preview(input: Buffer | string) {
      if (publishing) throw new PublisherError(409, '已有 Adapter 正在发布。')
      let pkg: Package
      try { pkg = await (typeof input === 'string' ? prepareInstalledAdapterPublishPackage(input) : prepareAdapterPublishPackage(input)) }
      catch { throw new PublisherError(400, '无法解析此 Adapter 包，请检查 ZIP 和 manifest.json。') }
      const id = randomUUID()
      staged = { id, pkg, expires: Date.now() + PREVIEW_TTL }
      const { name, version, description, commands } = pkg
      return { upload_id: id, name, version, description, commands }
    },
    discard(id: unknown) { if (staged?.id === id) staged = undefined },
    takeSessionPackage(id: unknown) {
      const selected = staged
      if (publishing || !selected || selected.id !== id || selected.expires <= Date.now()) {
        throw new PublisherError(409, '预览已失效，请重新选择 Adapter。')
      }
      staged = undefined
      return selected.pkg
    },
    async publish(id: unknown) {
      if (publishing) throw new PublisherError(409, '已有 Adapter 正在发布。')
      const selected = staged
      if (!selected || selected.id !== id || selected.expires <= Date.now()) throw new PublisherError(409, '预览已失效，请重新选择 Adapter。')
      const saved = token()
      if (!saved) throw new PublisherError(401, '请登录 AdapterHub 后发布。')
      publishing = true
      try {
        const { name, version, bytes, sha256 } = selected.pkg
        const check = await call('adapters/publish-preflight', json({ items: [{ name, version, sha256, size: bytes.length }] }), saved)
        if (staged !== selected) throw new PublisherError(409, '发布已取消。')
        const item = check?.items?.[0]
        if (item?.status === 'forbidden') throw new PublisherError(403, '当前账号没有发布此 Adapter 的权限。')
        if (!check?.authorized || item?.name !== name || item.version !== version || !['publishable', 'duplicate'].includes(item.status)) {
          throw new PublisherError(409, '发布预检未通过，请检查 Adapter 版本。')
        }
        const published = await call('adapters', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Uint8Array(bytes) }, saved)
        if (!published?.ok || published.name !== name || published.version !== version) throw new PublisherError(502, 'AdapterHub 返回了无效的发布结果。')
        staged = undefined
        return { name, version, duplicate: published.duplicate === true,
          ...(typeof published.owner === 'string' ? { userid: published.owner } : {}),
          detailUrl: new URL(`sites/${encodeURIComponent(name)}`, base).href }
      } finally { publishing = false }
    },
  }
}
