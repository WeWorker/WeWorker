import { withDesktopHost } from './desktop-host.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { requestUserChoice, type UserChoiceEvent } from './ask-user-pending.js'
import type { ChannelPermissionMode } from './channels/channel-permissions.js'
import { resolveAgentWorkspaceDirectory } from './workspace-context.js'
import { runWithWorkspaceDirectory } from './workspace-access-context.js'
import { assertPathInsideUserDirectory } from './user-directory-guard.js'
import { getWorkspaceAllowedOrigins } from './workspace-site-policy.js'
import { ensureUserDirectory } from './config.js'
import { resolveWebcliEntry } from './webcli-path.js'
import { readUserImage } from './user-media.js'
import type { SSEEvent } from './agent.js'

const run = promisify(execFile)

// Match a standalone request, so explanations, quoted messages and multi-step tasks stay with the agent.
export function requestedScreenshot(text: string): string | undefined {
  const urls = text.match(/https?:\/\/[^\s<>"`，。！？]+/gi)
  if (urls?.length !== 1) return
  const url = urls[0]
  const intent = text.replace(url, '').replace(/[\s:：，。！!]/g, '')
  const shorthand = /^(?:请|麻烦)?(?:帮我|给我)(?:个|张)图$/.test(intent)
  if (!shorthand && !/^(?:请|麻烦)?(?:帮我|给我)?(?:把|将)?(?:这个|该)?(?:链接|网页|页面)?(?:截(?:一下|一张|个)?(?:图|屏)?|截图一下|截张图)(?:这个|该)?(?:网页|页面|链接)?(?:的图)?$/.test(intent)) return
  try {
    const parsed = new URL(url)
    if (!parsed.username && !parsed.password) return parsed.href
  } catch { /* invalid URL */ }
}

interface ScreenshotPermission {
  mode: ChannelPermissionMode
  workId?: string
  onChoice?: (event: UserChoiceEvent) => void
}

export async function* screenshotTurn(url: string, signal: AbortSignal, permission: ScreenshotPermission): AsyncGenerator<SSEEvent> {
  const id = randomUUID()
  const { mode, workId, onChoice } = permission
  let destination: string
  try {
    if (mode === 'ask') {
      if (!workId || !onChoice) throw new Error('当前会话无法请求截图授权。')
      const answer = await requestUserChoice({
        workId, toolCallId: 'permission-screenshot-' + id, signal, onChoice,
        question: '允许使用专用浏览器打开以下网址并将截图返回本会话吗？\n' + url,
        options: [{ label: '允许本次' }, { label: '拒绝' }],
      })
      if (answer !== '允许本次') throw new Error('本次截图未获授权。')
    } else if (mode === 'workspace') {
      if (!getWorkspaceAllowedOrigins().has(new URL(url).origin)) {
        throw new Error('截图站点不在工作区白名单中，请在权限设置中添加该站点。')
      }
    } else if (mode !== 'full') {
      throw new Error('当前通道权限不允许执行网页截图。')
    }
    if (signal.aborted) return
    const directory = mode === 'workspace' ? resolveAgentWorkspaceDirectory(workId, mode) : undefined
    destination = path.join(directory || ensureUserDirectory(), 'screenshot-' + id + '.png')
    if (mode === 'workspace') {
      runWithWorkspaceDirectory(directory, () => assertPathInsideUserDirectory(destination), mode)
    }
  } catch (error) {
    if (!signal.aborted) {
      yield { type: 'text_delta', content: error instanceof Error ? error.message : '无法校验截图权限。' }
      yield { type: 'done' }
    }
    return
  }
  yield { type: 'tool_call_start', id, name: 'webcli', args: { command: 'webcli call screenshot' } }
  try {
    const argsJson = JSON.stringify({ url, path: destination })
    const { stdout } = await withDesktopHost({ name: 'screenshot', argsJson,
      workId, signal, screenshotDirectory: path.dirname(destination) }, env => {
      const execution = run(process.env.WEWORKER_EXEC_PATH || process.execPath,
        [resolveWebcliEntry(), 'call', 'screenshot', '--args-stdin', '--output-format=json'],
        { windowsHide: true, signal, timeout: 100000, maxBuffer: 65536, env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: '1' } })
      // execFile reports an early process exit through the same promise.
      execution.child.stdin?.on('error', () => {}).end(argsJson)
      return execution
    })
    const result = JSON.parse(stdout)
    if (!result.ok || result.data?.path !== destination) throw new Error('截图命令未返回预期的图片文件')
    const image = readUserImage(destination)
    const { mimeType, width, height, bytes } = result.data
    yield { type: 'tool_call_result', id, result: JSON.stringify({ mimeType, width, height, bytes }) }
    yield { type: 'tool_call_image', id, data: image.data }
    yield { type: 'text_delta', content: '截图已完成。' }
  } catch (error) {
    if (signal.aborted) return
    let message = '截图失败，请检查专用浏览器状态。'
    try { message = JSON.parse((error as {stdout: string}).stdout).error.message || message } catch { /* no structured CLI error */ }
    yield { type: 'tool_call_result', id, isError: true, result: message }
    yield { type: 'text_delta', content: message }
  }
  yield { type: 'done' }
}
