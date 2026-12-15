import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { fail } from './browser-session.js'

/** Resolve the parent on both sides of the boundary. Only a new regular PNG
 * within an already authorized directory may be created. No overwrite. */
export async function screenshotDestination(directory, requested) {
  const deny = () => fail('HOST_FILE_DENIED', '截图需要在授权目录内创建新的 PNG 文件。')
  if (!directory || !path.isAbsolute(directory)) deny()
  const file = requested ?? path.join(directory, 'screenshot-' + randomUUID() + '.png')
  if (typeof file !== 'string' || !path.isAbsolute(file) || !/^[\p{L}\p{N}_ .-]{1,180}\.png$/iu.test(path.basename(file))
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(path.basename(file))
    || /^[/\\]{2}/.test(file)) deny()
  const root = await fs.realpath(directory)
  const dest = await fs.realpath(path.dirname(file))
  const relative = path.relative(root, dest)
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) deny()
  return path.join(dest, path.basename(file))
}

// Executed in the website's isolated world. Before running an Adapter, only the
// privacy verdict may leave that world, never the authentication form or URL.
function websiteState(selector, privateOnly) {
  const visible = element => element && element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden'
  const text = document.body?.innerText.trim() || ''
  const loading = /^(?:正在|努力|数据|页面)?加载中[.…。！!\s]*$|^loading[.…\s]*$/im.test(text)
    || [...document.querySelectorAll('[aria-busy=true],.el-loading-mask,.ant-spin-spinning')].some(visible)
  const privateScreen = [...document.querySelectorAll('input[type=password],input[autocomplete=one-time-code]')].some(visible)
    || /(?:扫码|扫描二维码|密码|验证码)登录|sign in with (?:a )?qr/i.test(text)
  if (privateOnly) return privateScreen
  let ready = false
  try {
    ready = !loading && document.readyState === 'complete' && document.fonts.status === 'loaded'
      && Boolean(selector ? visible(document.querySelector(selector)) : text || document.querySelector('img,svg,canvas,video'))
  } catch { return { invalid: true } }
  return { ready, privateScreen, url: location.href, title: document.title, chars: text.length,
    width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight }
}

export async function rejectAuthenticationScreen(contents, check) {
  const code = '(' + websiteState.toString() + ')("", true)'
  const blocked = await contents.executeJavaScriptInIsolatedWorld(101, [{ code }])
  check()
  if (blocked !== false) fail('AUTH_REQUIRED', 'Authentication screen cannot be automated.')
}

export async function captureWebsite({ contents, args, signal, check, destination, started }) {
  const target = contents.debugger
  target.attach('1.3')
  try {
    await target.sendCommand('Emulation.setDeviceMetricsOverride', {
      width: 1440, height: 900, mobile: false, screenWidth: 1440, screenHeight: 900, deviceScaleFactor: 1,
    })
    await target.sendCommand('Emulation.setScrollbarsHidden', { hidden: true })
    return await captureFrame({ contents, args, signal, check, destination, started, target })
  } finally { if (target.isAttached()) target.detach() }
}

async function captureFrame({ contents, args, signal, check, destination, started, target }) {
  const expected = new URL(args.url)
  const code = '(' + websiteState.toString() + ')(' + JSON.stringify(args['ready-selector'] || '') + ')'
  const observe = async () => {
    check()
    const state = await contents.executeJavaScriptInIsolatedWorld(101, [{ code }])
    check()
    if (state.invalid) fail('INVALID_ARGS', 'Invalid selector.')
    if (state.privateScreen) fail('AUTH_REQUIRED', 'Login screens cannot be captured.')
    if (state.url !== expected.href) fail('HOST_REDIRECT_DENIED', 'Page redirected.')
    return state
  }
  let previous
  let stableSince = Date.now()
  let state
  for (;;) {
    if (Date.now() - started > 22000) fail('HOST_PAGE_NOT_READY', 'Page did not settle.')
    state = await observe()
    const key = JSON.stringify(state)
    if (!state.ready || key !== previous) stableSince = Date.now()
    if (state.ready && Date.now() - stableSince >= 700) break
    previous = key
    await delay(180, undefined, { signal })
  }
  const { width, height } = state
  if (!width || !height || width * height > 40000000) fail('HOST_PAYLOAD_TOO_LARGE', 'Page too large.')
  const { data } = await target.sendCommand('Page.captureScreenshot', {
    format: 'png', fromSurface: true, captureBeyondViewport: true,
    clip: { x: 0, y: 0, scale: 1, width, height },
  })
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length < 33 || bytes.readUInt32BE(0) !== 0x89504e47
    || bytes.readUInt32BE(16) !== width || bytes.readUInt32BE(20) !== height
    || bytes.toString('ascii', bytes.length - 8, bytes.length - 4) !== 'IEND') {
    fail('HOST_INVALID_PAGE_RESULT', 'Unexpected image size.')
  }
  if (JSON.stringify(await observe()) !== JSON.stringify(state)) fail('HOST_DOCUMENT_CHANGED', 'Screenshot page changed.')
  if (!destination) {
    if (bytes.length > 6 * 1024 * 1024) fail('HOST_PAYLOAD_TOO_LARGE', 'Screenshot too large.')
    return { mimeType: 'image/png', data: bytes.toString('base64'), width, height }
  }
  signal.throwIfAborted()
  await fs.writeFile(destination, bytes, { flag: 'wx', mode: 0o600 })
  return { path: destination, mimeType: 'image/png', width, height, bytes: bytes.length,
    title: state.title, attempts: 1, captureMs: Date.now() - started, engine: 'embedded' }
}
