import { randomUUID } from 'node:crypto'
import { desktopInvocation } from '../../../webcli/desktop-invocation.js'

// Keep the issuing capability in this module. Shell, model and CLI children
// may only receive the limited environment of one allocated invocation.
const endpoint = process.env.WEBCLI_DESKTOP_ENDPOINT
const token = process.env.WEBCLI_DESKTOP_TOKEN
delete process.env.WEBCLI_DESKTOP_ENDPOINT
delete process.env.WEBCLI_DESKTOP_TOKEN
export const desktopHostConfigured = () => endpoint !== undefined || token !== undefined
const denied = (code: string) => Object.assign(new Error(code), { code })

interface ResponseData {
  id?: string
  env?: Record<string, string>
  mode?: string
  deviceRead?: boolean
  legacy?: boolean
  verified?: boolean
  ok?: boolean
  error?: {code?: string}
}

async function broker(body: object, signal?: AbortSignal, timeoutMs = 5000): Promise<ResponseData> {
  if (!endpoint || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/webcli\/desktop\/v1$/.test(endpoint)
      || !/^[a-f0-9]{64}$/.test(token || '')) throw denied('HOST_CONFIG_INVALID')
  const deadline = AbortSignal.timeout(timeoutMs)
  const response = await fetch(endpoint, {
    method: 'POST', redirect: 'error',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw denied('HOST_UNAVAILABLE')
  const result = await response.json() as ResponseData
  if (result?.ok === false) throw denied(result.error?.code || 'HOST_UNAVAILABLE')
  return result
}

export async function desktopEmbedded() {
  if (!desktopHostConfigured()) return false
  const { mode } = await broker({ status: true })
  if (!mode || !['embedded', 'dedicated', 'system'].includes(mode)) throw denied('HOST_PROTOCOL_ERROR')
  return mode === 'embedded'
}

function loginNeeded(stdout?: string) {
  try {
    const result = JSON.parse(stdout || '')
    return (result?.error?.code ?? result?.code ?? result?.result?.code) === 'AUTH_REQUIRED'
  } catch { return false }
}

interface Request {
  name: string
  argsJson?: string
  workId?: string | null
  signal?: AbortSignal
  writeAuthorized?: boolean
  requireEmbedded?: boolean
  suppressDevicePrompt?: boolean
  screenshotDirectory?: string
}

type Run<T> = (env: Record<string, string>) => Promise<T>
export async function withDesktopHost<T extends { stdout: string }>(request: Request, run: Run<T>): Promise<T> {
  const { name, argsJson, workId, signal, writeAuthorized, screenshotDirectory } = request
  if (!desktopHostConfigured() || !(await desktopEmbedded())) {
    if (request.requireEmbedded) throw denied('HOST_BINDING_CHANGED')
    return run({})
  }
  signal?.throwIfAborted()
  const args = argsJson ? JSON.parse(argsJson) : {}
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw denied('INVALID_ARGS')
  const grant = name === 'screenshot' && screenshotDirectory
    ? { ...(await import('../../../webcli/desktop-grant.js')).desktopScreenshotGrant(args), trustedDirectory: screenshotDirectory }
    : desktopInvocation(name, args, writeAuthorized === true)
  if (!grant) return run({ WEBCLI_DESKTOP_REQUIRED: '1' })
  const sessionId = workId || randomUUID()
  // Only approved foreground chat writes can request a native file picker.
  const interactiveFiles = Boolean(workId && request.requireEmbedded && writeAuthorized && grant.write
    && (grant.runner === 'page' || grant.runner === 'background'))
  const readTimeout = 360000
  let lease = await broker({ ...grant, sessionId, taskId: randomUUID(), interactiveFiles,
    ...(request.suppressDevicePrompt && { suppressDevicePrompt: true }) }, signal, grant.write ? 5000 : readTimeout)
  for (let attempt = 0; ; attempt++) {
    if (!lease.id) throw denied('HOST_BINDING_CHANGED')
    const id = lease.id
    try {
      if (!lease.env?.WEBCLI_HOST_ENDPOINT || !lease.env.WEBCLI_HOST_TOKEN) throw denied('HOST_BINDING_CHANGED')
      const env: Record<string, string> = { WEBCLI_HOST_ENDPOINT: lease.env.WEBCLI_HOST_ENDPOINT,
        WEBCLI_HOST_TOKEN: lease.env.WEBCLI_HOST_TOKEN, WEBCLI_HOST_CONTEXT_V1: '1' }
      if (lease.env.WEBCLI_HOST_STATE_DIR) env.WEBCLI_HOST_STATE_DIR = lease.env.WEBCLI_HOST_STATE_DIR
      if (grant.runner === 'provider' && !grant.write && lease.env.WEBCLI_HOST_USER_READ === '1') env.WEBCLI_HOST_USER_READ = '1'
      if (grant.runner === 'toolkit') {
        for (const channel of ['TARGET', 'MODE']) {
          const urlKey = 'WEBCLI_' + channel + '_ENDPOINT'
          const key = 'WEBCLI_' + channel + '_TOKEN'
          const url = lease.env[urlKey]
          if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/webcli\/(?:target|mode)\/v1$/.test(url)
            || !url.endsWith('/' + channel.toLowerCase() + '/v1') || !/^[a-f0-9]{64}$/.test(lease.env[key])) {
            throw denied('HOST_UNSUPPORTED_RUNTIME')
          }
          env[urlKey] = url
          env[key] = lease.env[key]
        }
      }
      if (lease.deviceRead && !grant.write) {
        signal?.throwIfAborted()
        // A website or adapter cannot request consent via its output. Check
        // the original host's observation even if an adapter masked a 401.
        const result = await run(env).then(output => ({ output }), (error: unknown) => {
          const e = error as { signal?: string; code?: string; stdout?: string }
          if (!e?.stdout || e.signal || e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error
          return { error }
        })
        signal?.throwIfAborted()
        const next = await broker({ finishDevice: id }, signal, readTimeout)
        if (!next.id) {
          if (!next.ok) throw denied('HOST_BINDING_CHANGED')
          if ('error' in result) throw result.error
          return result.output
        }
        if (attempt || !next.deviceRead || next.id === id) throw denied('HOST_BINDING_CHANGED')
        lease = next
        continue
      }
      try {
        signal?.throwIfAborted()
        const output = await run(env)
        if (attempt || grant.write || !loginNeeded(output.stdout)) return output
      } catch (cause) {
        const e = cause as {stdout?: string; signal?: string; code?: string}
        if (grant.write && (e.signal || signal?.aborted || e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')) {
          throw denied('OUTCOME_UNKNOWN')
        }
        if (attempt || grant.write || !loginNeeded(e.stdout)) throw cause
      }
      // Only the host can renew a read, while the original account is still
      // pinned. Never reacquire by site name after the first lease is released.
      lease = await broker({ login: id, resumeRead: true }, signal, 300000)
      if (!lease.verified) throw denied('AUTH_REQUIRED')
      if (!lease.id || lease.id === id) throw denied('HOST_BINDING_CHANGED')
    } finally {
      // A cleanup channel failure may never turn success into a retry.
      await broker({ release: id }).catch(() => undefined)
    }
  }
}
