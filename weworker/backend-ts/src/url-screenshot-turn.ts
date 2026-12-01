import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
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

export async function* screenshotTurn(url: string, signal: AbortSignal): AsyncGenerator<SSEEvent> {
  const id = randomUUID()
  const destination = path.join(ensureUserDirectory(), 'screenshot-' + id + '.png')
  yield { type: 'tool_call_start', id, name: 'webcli', args: { command: 'webcli call screenshot --url=' + url } }
  try {
    const { stdout } = await run(process.env.WEWORKER_EXEC_PATH || process.execPath,
      [resolveWebcliEntry(), 'call', 'screenshot', '--url=' + url, '--path=' + destination, '--output-format=json'],
      { windowsHide: true, signal, timeout: 100000, maxBuffer: 65536, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
    const result = JSON.parse(stdout)
    if (!result.ok || result.data?.path !== destination) throw new Error('截图命令未返回预期的图片文件')
    const image = readUserImage(destination)
    yield { type: 'tool_call_result', id, result: JSON.stringify(result.data) }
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
