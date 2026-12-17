import { fingerprint } from '../../../webcli/call-identity.js'
import type { ChannelPermissionMode } from './channels/channel-permissions.js'
import { getCatalog } from './api-query-router/tool-catalog.js'
import { checkWorkspaceCommandSites } from './workspace-site-policy.js'
import { checkFilesystemPath } from './user-directory-access.js'
import { runWithWorkspaceDirectory } from './workspace-access-context.js'
import { runWebcliCallEx } from './webcli-runner.js'
import { readDesktopProvider, readToolCenter } from '../../../webcli/tool-center.js'

export const DESKTOP_TOOL = 'mcp__weworker__weworker_call_tool'
export const useDesktopTool = '请用 weworker_call_tool 传入完整工具名 name 和业务参数对象 args。不要改用其他浏览器或重放已发出的请求。'

/** UX hint only. The executable independently enforces the desktop binding. */
export function isWebcliCall(tool: string, input: Record<string, unknown>) {
  if (!['Bash', 'PowerShell', 'mcp__weworker__weworker_powershell', 'weworker_powershell'].includes(tool)) return false
  return /(?:^|[\\/\s;|&'"(])(?:webcli|webgo)(?:\.(?:cmd|ps1|exe|sh))?["']?\s+call(?:\s|$)/i.test(String(input?.command ?? ''))
}

const connectionErrors: Record<string, string> = {
  HOST_CLI_CONNECTION_REQUIRED: '此查询还需要连接官方工具。请在工具中心核对账号和授权范围，无需重复登录网站。',
  HOST_CLI_CONNECTION_REJECTED: '官方工具未通过验证，请检查工具授权、访问范围和本机时间。无需重新登录网站。',
  HOST_CLI_CONNECTION_REVOKED: '官方工具授权已失效，请联系管理员恢复工具授权。无需重新登录网站。',
  HOST_CLI_ACCESS_DENIED: '当前账号没有查看权限，请向管理员申请权限。无需重新登录。',
  HOST_ACCESS_DENIED: '当前账号没有查看权限，请向管理员申请权限。无需重新登录。',
  HOST_CLI_IDENTITY_UNVERIFIED: '工具账号与当前身份不一致。请核对账号后再查询。',
  HOST_IDENTITY_MISMATCH: '网站返回的身份与当前账号不一致，已停止查询。',
  HOST_DEVICE_DISABLED: '本机无法使用 OA 授权，请联系管理员核实设备状态。无需重复登录。',
  HOST_DEVICE_REVOKED: 'OA 授权已撤销，本次查询已停止。请在设置 → 浏览器中检查 OA 统一登录。',
  HOST_DEVICE_EXPIRED: '未能恢复 OA 登录，查询已停止。请在设置 → 浏览器中检查 OA 统一登录。',
  HOST_DEVICE_NETWORK: '暂时无法连接网站，请检查网络。无需重新登录。',
  HOST_DEVICE_UNVERIFIED: '无法核实网站身份或业务权限，本次查询已停止。',
  HOST_DEVICE_UNAVAILABLE: '统一登录暂不可用，请在设置 → 浏览器中检查 OA 统一登录。',
  HOST_DEVICE_CANCELLED: '已取消统一登录，未继续查询。',
  HOST_LOGIN_CANCELLED: '已取消网站登录，未继续查询。',
}
function connectionIssue(value: unknown) {
  const result = value as { ok?: boolean; error?: { code?: string }; code?: string }
  if (result?.ok === true) return
  const code = result?.error?.code ?? result?.code
  if (code && Object.hasOwn(connectionErrors, code)) return { code, error: connectionErrors[code] }
}

type Selected = { revision: string; safety: 'read' | 'write'; boundRead?: boolean }
type BusinessCall = { name: string; args: Record<string, unknown> }
type DesktopView = { revision: string; tools: { id: string; enabled: boolean; available: boolean; safety: string; canGrantDesktop?: boolean }[] }

async function lookup(name: string): Promise<Selected | null> {
  const catalog = getCatalog()
  const declaration = catalog.byName.get(name)
  if (!declaration || !catalog.adapterIds.has(declaration.adapterId)) return null
  const view = await readToolCenter() as DesktopView
  const tool = view.tools.find(row => row.id === name)
  if (!tool?.enabled || !tool.available || tool.safety !== declaration.safety
    || (tool.safety !== 'read' && tool.safety !== 'write')) return null
  return { revision: view.revision, safety: tool.safety, boundRead: tool.canGrantDesktop === true }
}

function parse(input: unknown): BusinessCall {
  const { name, args } = (input || {}) as BusinessCall
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_.-]{1,199}$/i.test(name)
    || !args || typeof args !== 'object' || Array.isArray(args)
    || Object.keys(input as object).some(key => !['name', 'args'].includes(key))
    || Object.keys(args).some(key => key.startsWith('-') || ['__proto__', 'constructor', 'prototype'].includes(key))
    || Buffer.byteLength(JSON.stringify(args)) > 65536) throw new Error('Invalid desktop tool input')
  const { __confirmed: _ignored, ...business } = args
  return { name, args: structuredClone(business) }
}

function allowedInWorkspace(call: BusinessCall, directory: string | undefined) {
  if (!directory) return false
  return runWithWorkspaceDirectory(directory, () => {
    const inspect = (value: unknown, key = '', depth = 0): boolean => {
      if (depth > 32) return false
      if (typeof value === 'string') {
        if (/https?:\/\//i.test(value)) return checkWorkspaceCommandSites(value).allowed
        if (/file|path|directory|attachment/i.test(key) || /^(?:[a-z]:[\\/]|~|[\\/]|\.{1,2}[\\/])/i.test(value)) {
          return checkFilesystemPath(value).allowed
        }
      }
      if (Array.isArray(value)) return value.every(item => inspect(item, key, depth + 1))
      return !value || typeof value !== 'object'
        || Object.entries(value).every(([name, item]) => inspect(item, name, depth + 1))
    }
    return inspect(call.args)
  }, 'workspace')
}

/** A live chat turn owns its own pending invocations. Neither an MCP payload nor
 * a Shell environment can manufacture an approval or select another work. */
export class DesktopToolTurn {
  private cancelledLogin = false
  private pending = new Map<string, Selected>()
  private writes = new Set<string>()
  private used = new Set<string>()
  private lifetime = new AbortController()
  readonly signal: AbortSignal

  constructor(
    private workId: string | null,
    private mode: ChannelPermissionMode,
    private directory: string | undefined,
    signal?: AbortSignal,
    private find = lookup,
    private dispatch = runWebcliCallEx,
    private readProvider = readDesktopProvider,
  ) {
    this.signal = signal ? AbortSignal.any([this.lifetime.signal, signal]) : this.lifetime.signal
  }

  close() {
    this.lifetime.abort()
    this.pending.clear()
  }

  async canRead(input: BusinessCall, currentWork: string | null) {
    if (this.signal.aborted || !this.workId || this.workId !== currentWork || !['workspace', 'full'].includes(this.mode)) return false
    const call = parse(input)
    if (this.mode === 'workspace' && !allowedInWorkspace(call, this.directory)) return false
    return (await this.find(call.name))?.safety === 'read' && !this.signal.aborted
  }

  async prepare(input: unknown, id: string) {
    if (this.signal.aborted || !this.workId || !id || this.used.has(id) || !['full', 'workspace', 'ask'].includes(this.mode)) return null
    this.used.add(id)
    const original = parse(input)
    if (this.mode === 'workspace' && !allowedInWorkspace(original, this.directory)) return null
    const selected = await this.find(original.name)
    if (!selected || this.signal.aborted || (selected.safety === 'write' && this.mode !== 'ask')) return null
    const key = fingerprint(original)
    if (this.pending.has(key) || this.writes.has(key)) return null
    let decided = false
    return (approvedInput: unknown, approved: boolean) => {
      if (decided) return false
      decided = true
      if (this.signal.aborted || (this.mode === 'ask' && !approved) || this.pending.has(key) || this.writes.has(key)) return false
      try {
        if (fingerprint(parse(approvedInput)) !== key) return false
      } catch { return false }
      this.pending.set(key, selected)
      return true
    }
  }

  async call(input: unknown, currentWork: string | null) {
    const denied = { error: '未获当前会话授权，或工具和参数已变化。请求未派发。' }
    if (!this.workId || this.workId !== currentWork || this.signal.aborted) return denied
    const call = parse(input)
    const key = fingerprint(call)
    const selected = this.pending.get(key)
    this.pending.delete(key)
    if (!selected) return denied
    const write = selected.safety === 'write'
    if (write) this.writes.add(key)
    const latest = await this.find(call.name)
    if (this.signal.aborted || latest?.revision !== selected.revision || latest.safety !== selected.safety || latest.boundRead !== selected.boundRead
      || (this.mode === 'workspace' && !allowedInWorkspace(call, this.directory))) return denied
    if (selected.boundRead) {
      if (write) return denied
      try {
        const result = await this.readProvider({ toolId: call.name, args: call.args, revision: selected.revision, signal: this.signal })
        this.signal.throwIfAborted()
        return result
      } catch (error) {
        if ((error as {code?: string})?.code === 'AUTH_REQUIRED') {
          return { code: 'AUTH_REQUIRED', error: '请在工具中心核对官方工具账号并授权本机对话读取。无需重新登录网站或配对外部应用。' }
        }
        return connectionIssue(error) ?? { error: '读取未完成，请检查工具版本和授权状态。' }
      }
    }
    try {
      const raw = await this.dispatch(call.name, JSON.stringify(call.args), this.workId,
        { signal: this.signal, writeAuthorized: write, requireEmbedded: true, suppressDevicePrompt: this.cancelledLogin })
      this.signal.throwIfAborted()
      const output = JSON.parse(raw)
      return (!write && connectionIssue(output)) || output
    } catch (error) {
      if (!write) {
        const issue = connectionIssue(error)
        if (issue?.code === 'HOST_DEVICE_CANCELLED') {
          this.cancelledLogin = true
          return { error: issue.error }
        }
        if (issue) return issue
      }
      return write ? { code: 'OUTCOME_UNKNOWN', error: '写入结果待核实，请先检查目标状态，禁止重试。' }
        : { error: '读取未完成，请检查工具和登录状态。' }
    }
  }
}
