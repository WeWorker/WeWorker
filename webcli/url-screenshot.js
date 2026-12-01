import fs from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { connectSharedBrowser } from './shared-browser-client.js';
import { createCdpWebSocket } from './cdp-websocket.js';

const fail = (code, message) => Object.assign(new Error(message), { code });
const WIDTH = 1440;
const HEIGHT = 900;
const MAX_PIXELS = 40_000_000;

export function screenshotOptions(args) {
  for (const key of Object.keys(args)) {
    if (!['url', 'path', 'ready-selector'].includes(key)) throw fail('INVALID_ARGUMENT', '未知截图参数：' + key);
  }
  let url;
  try { url = new URL(args.url); } catch { throw fail('INVALID_ARGUMENT', '需要 --url=https://example.com/page'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw fail('INVALID_ARGUMENT', '需要无内嵌凭据的 HTTP(S) 地址');
  if (args.path !== undefined && (typeof args.path !== 'string' || !path.isAbsolute(args.path))) throw fail('INVALID_ARGUMENT', '--path 需要绝对路径');
  const selector = args['ready-selector'];
  if (selector !== undefined && (typeof selector !== 'string' || !selector.trim())) throw fail('INVALID_ARGUMENT', '--ready-selector 需要 CSS 选择器');
  return { url: url.href, destination: args.path, selector };
}

// Executed in an isolated world so application scripts cannot replace DOM getters.
function pageState(selector) {
  const body = document.body;
  let element;
  try { element = selector && document.querySelector(selector); } catch { return { invalid: true }; }
  const text = body?.innerText.trim() || '';
  const shown = el => el?.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const loading = /^(?:正在|努力|数据|页面)?加载中[.…。！!\s]*$|^loading[.…\s]*$/im.test(text) ||
    Array.from(document.querySelectorAll('[aria-busy="true"], .el-loading-mask, .ant-spin-spinning'))
      .some(el => shown(el) && getComputedStyle(el).opacity !== '0');
  return {
    url: location.href, title: document.title, login: Array.from(document.querySelectorAll('input[type=password]')).some(shown),
    emptyText: document.readyState === 'complete' && document.contentType === 'text/plain' && !text,
    ready: !loading && document.readyState === 'complete' && document.fonts.status === 'loaded' &&
      (selector ? shown(element) : Boolean(text || body?.querySelector('img,svg,canvas,video'))),
    width: innerWidth, height: document.documentElement.scrollHeight, chars: text.length,
  };
}

async function captureAttempt(cdp, client, leaseId, { url, selector }, deadline) {
  // Every step observes the same deadline. Target cleanup uses a separate short budget.
  const send = (method, params, sessionId) => {
    const left = deadline - Date.now();
    if (left <= 0) throw fail('SCREENSHOT_TIMEOUT', '页面未在截图时限内就绪');
    return cdp.send(method, params, sessionId, Math.min(left, 8000));
  };
  const marker = 'about:blank#screenshot-' + randomUUID();
  let targetId;
  try {
    ({ targetId } = await send('Target.createTarget', { url: marker, background: true, newWindow: true, left: -32000, top: -32000, width: WIDTH, height: HEIGHT }));
    await client.request('claim', { leaseId, targetId }, { timeout: Math.max(1, Math.min(4000, deadline - Date.now())), keepConnection: true });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const page = (method, params = {}) => send(method, params, sessionId);
    await page('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, screenWidth: WIDTH,
      screenHeight: HEIGHT, deviceScaleFactor: 1, mobile: false });
    await page('Emulation.setScrollbarsHidden', { hidden: true });
    await page('Network.enable');
    let status;
    const unsubscribe = cdp.onEvent(event => {
      if (event.sessionId === sessionId && event.method === 'Network.responseReceived' &&
          event.params.frameId === targetId && event.params.type === 'Document') status = event.params.response.status;
    });
    try {
      const nav = await page('Page.navigate', { url });
      if (nav.errorText || nav.isDownload) throw fail('SCREENSHOT_NAVIGATION_FAILED', '目标页面未能打开：' + (nav.errorText || '下载地址'));
      while ((await page('Page.getFrameTree')).frameTree.frame.url === marker) await delay(60);
      const { executionContextId } = await page('Page.createIsolatedWorld', { frameId: nav.frameId, worldName: 'weworker-screenshot' });
      const state = async () => {
        const { result, exceptionDetails } = await page('Runtime.evaluate', { contextId: executionContextId,
          expression: '(' + pageState.toString() + ')(' + JSON.stringify(selector || '') + ')', returnByValue: true });
        if (exceptionDetails || !result.value) throw fail('SCREENSHOT_PAGE_CHANGED', '截图期间页面已切换');
        if (result.value.invalid) throw fail('INVALID_ARGUMENT', '无效的 CSS 选择器');
        if (status >= 400) throw fail('SCREENSHOT_HTTP_ERROR', '目标页面返回 HTTP ' + status);
        if (result.value.login) throw fail('SCREENSHOT_LOGIN_REQUIRED', '专用浏览器需要先登录此页面');
        if (result.value.url !== url) throw fail('SCREENSHOT_REDIRECTED', '页面已跳转，请检查登录状态或使用最终页面地址');
        if (result.value.emptyText) throw fail('SCREENSHOT_EMPTY_RESPONSE', '目标地址返回空白文本，没有可截图的页面内容。请在专用浏览器中核对链接。');
        return result.value;
      };
      let previous, stableSince = Date.now(), current;
      for (;;) {
        current = await state();
        const fingerprint = JSON.stringify(current);
        if (!current.ready || fingerprint !== previous) stableSince = Date.now();
        if (current.ready && Date.now() - stableSince >= 700) break;
        previous = fingerprint;
        await delay(200);
      }
      const { cssContentSize } = await page('Page.getLayoutMetrics');
      const width = Math.ceil(cssContentSize.width), height = Math.ceil(cssContentSize.height);
      if (current.width !== WIDTH) throw fail('SCREENSHOT_LAYOUT_CHANGED', '页面未达到指定排版宽度');
      if (!(width > 0 && height > 0 && width * height <= MAX_PIXELS)) throw fail('SCREENSHOT_TOO_LARGE', '整页超出截图尺寸上限');
      const { data } = await page('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, fromSurface: true, captureBeyondViewport: true,
        clip: { x: 0, y: 0, width, height, scale: 1 } });
      const png = Buffer.from(data, 'base64');
      if (png.length < 33 || png.readUInt32BE(0) !== 0x89504e47 || png.toString('ascii', 12, 16) !== 'IHDR' ||
          png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height ||
          png.toString('ascii', png.length - 8, png.length - 4) !== 'IEND') throw fail('SCREENSHOT_DIMENSION_MISMATCH', '截图像素与页面尺寸不一致');
      if (JSON.stringify(await state()) !== JSON.stringify(current)) throw fail('SCREENSHOT_LAYOUT_CHANGED', '截图期间页面布局发生变化');
      return { png, width, height, title: current.title };
    } finally { unsubscribe(); }
  } finally {
    try {
      // A create reply can be lost after Chrome has created the tab.
      if (!targetId) {
        const { targetInfos } = await cdp.send('Target.getTargets', {}, undefined, 1500);
        targetId = targetInfos.find(t => t.type === 'page' && t.url === marker)?.targetId;
      }
      if (targetId && !(await cdp.send('Target.closeTarget', { targetId }, undefined, 2000)).success) throw Error('close failed');
    } catch { throw fail('SCREENSHOT_CLEANUP_FAILED', '无法确认临时截图页已关闭'); }
  }
}

export async function screenshotUrl(options, bridge) {
  const root = process.env.WEWORKER_USER_FILES_DIR || path.join(homedir(), '.weworker', 'user-files');
  if (!options.destination) await fs.mkdir(root, { recursive: true });
  const destination = options.destination || path.join(root, 'screenshot-' + randomUUID() + '.png');
  const client = await connectSharedBrowser({ url: bridge, timeoutMs: 30000 });
  let cdp;
  try {
    const { leaseId, cdpUrl } = await client.request('acquire', { visible: false });
    client.onLost(() => cdp?.close());
    let primaryError;
    const deadline = Date.now() + 30000;
    for (let attempt = 1; attempt <= 2; attempt++) {
      let shot;
      try {
        if (attempt === 1) {
          cdp = await createCdpWebSocket(cdpUrl, { timeoutMs: 4000 });
          shot = await captureAttempt(cdp, client, leaseId, options, deadline - 19000);
        } else {
          const budgetMs = Math.max(1, deadline - Date.now() - 2100);
          const result = await client.request('screenshot-fallback', { leaseId, url: options.url, selector: options.selector, budgetMs }, { timeout: budgetMs + 2000 });
          shot = { ...result, png: Buffer.from(result.data, 'base64') };
        }
      } catch (error) {
        const terminal = ['INVALID_ARGUMENT', 'SCREENSHOT_REDIRECTED', 'SCREENSHOT_LOGIN_REQUIRED', 'SCREENSHOT_HTTP_ERROR',
          'SCREENSHOT_EMPTY_RESPONSE', 'SCREENSHOT_TOO_LARGE', 'SCREENSHOT_NAVIGATION_FAILED', 'SCREENSHOT_CLEANUP_FAILED'].includes(error.code);
        if (attempt === 1 && !terminal && deadline - Date.now() > 2500) {
          primaryError = error.code || 'CDP_FAILED';
          continue;
        }
        if (primaryError) error.message = '主路径 ' + primaryError + '；兜底：' + error.message;
        throw error;
      }
      // Publish only complete files. A concurrent caller cannot overwrite an existing destination.
      const temp = path.join(path.dirname(destination), '.screenshot-' + randomUUID() + '.tmp');
      const handle = await fs.open(temp, 'wx', 0o600);
      try {
        try { await handle.writeFile(shot.png); } finally { await handle.close(); }
        await fs.link(temp, destination);
      } finally { await fs.unlink(temp); }
      return { path: destination, mimeType: 'image/png', width: shot.width, height: shot.height, bytes: shot.png.length,
        title: shot.title, attempts: attempt, captureMs: Date.now() - (deadline - 30000), engine: attempt === 1 ? 'cdp' : 'browser.screenshot', ...(primaryError ? { primaryError } : {}) };
    }
  } finally { cdp?.close(); client.close(); } // Bridge releases connection-owned claims on disconnect.
}
