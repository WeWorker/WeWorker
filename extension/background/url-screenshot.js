import { captureBrowserScreenshot } from './browser-screenshot.js';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const fail = (code, message) => Object.assign(new Error(message), { code });

function inspectPage(selector) {
  let match;
  try { match = selector && document.querySelector(selector); } catch { return { invalid: true }; }
  const shown = el => el?.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const text = document.body?.innerText.trim() || '';
  const loading = /^(?:正在|努力|数据|页面)?加载中[.…。！!\s]*$|^loading[.…\s]*$/im.test(text) ||
    Array.from(document.querySelectorAll('[aria-busy="true"], .el-loading-mask, .ant-spin-spinning'))
      .some(el => shown(el) && getComputedStyle(el).opacity !== '0');
  return { url: location.href, title: document.title, height: document.documentElement.scrollHeight, chars: text.length,
    login: Array.from(document.querySelectorAll('input[type=password]')).some(shown),
    emptyText: document.readyState === 'complete' && document.contentType === 'text/plain' && !text,
    ready: !loading && document.readyState === 'complete' && document.fonts.status === 'loaded' &&
      (selector ? shown(match) : Boolean(text || document.body?.querySelector('img,svg,canvas,video'))) };
}

// Only the tab created by this request can be closed, including a late create reply.
export async function captureUrlInExtension(chrome, ensureCdpAttached, { url, selector, budgetMs }) {
  const parsed = new URL(url);
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) throw fail('INVALID_ARGUMENT', '需要 HTTP(S) 地址');
  let tabId, expired = false, timer;
  let stage = 'create', unsubscribe;
  const run = async () => {
    const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    if (expired) { await chrome.tabs.remove(tab.id); throw fail('SCREENSHOT_TIMEOUT', '创建截图页超时'); }
    tabId = tab.id;
    stage = 'attach';
    await ensureCdpAttached(tabId);
    const send = (method, params) => { stage = method; return chrome.debugger.sendCommand({ tabId }, method, params); };
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, screenWidth: 1440, screenHeight: 900, deviceScaleFactor: 1, mobile: false });
    await send('Emulation.setScrollbarsHidden', { hidden: true });
    // Track the main document status independently from the page's HTML.
    let status;
    const onEvent = (source, method, params) => {
      if (source.tabId === tabId && method === 'Network.responseReceived' && params.type === 'Document' && params.response.url.split('#')[0] === url.split('#')[0]) status = params.response.status;
    };
    if (expired) throw fail('SCREENSHOT_TIMEOUT', '截图超时');
    chrome.debugger.onEvent.addListener(onEvent);
    unsubscribe = () => chrome.debugger.onEvent.removeListener(onEvent);
    try {
      const nav = await send('Page.navigate', { url });
      if (nav.errorText || nav.isDownload) throw fail('SCREENSHOT_NAVIGATION_FAILED', '目标页面未能打开');
      let previous, stableSince = Date.now();
      const read = async () => {
        stage = 'inspect';
        const [frame] = await chrome.scripting.executeScript({ target: { tabId }, func: inspectPage, args: [selector || ''] });
        const state = frame.result;
        if (state.invalid) throw fail('INVALID_ARGUMENT', '无效的 CSS 选择器');
        if (state.login) throw fail('SCREENSHOT_LOGIN_REQUIRED', '专用浏览器需要先登录此页面');
        if (state.url !== url) throw fail('SCREENSHOT_REDIRECTED', '目标页面已跳转');
        if (status >= 400) throw fail('SCREENSHOT_HTTP_ERROR', '目标页面返回 HTTP ' + status);
        if (state.emptyText) throw fail('SCREENSHOT_EMPTY_RESPONSE', '目标地址返回空白文本，没有可截图的页面内容。请在专用浏览器中核对链接。');
        return { ...state, documentId: frame.documentId };
      };
      while (!expired) {
        const tab = await chrome.tabs.get(tabId);
        if (tab.status !== 'complete' || tab.url === 'about:blank') { await pause(100); continue; }
        const state = await read();
        const key = JSON.stringify(state);
        if (!state.ready || previous !== key) stableSince = Date.now();
        if (state.ready && Date.now() - stableSince >= 700) {
          stage = 'capture';
          const shot = await captureBrowserScreenshot(chrome, tabId, { fullPage: true }, ensureCdpAttached);
          if (shot.viewport.width !== 1440 || JSON.stringify(await read()) !== key) throw fail('SCREENSHOT_LAYOUT_CHANGED', '截图期间页面布局发生变化');
          return { ...shot, title: state.title };
        }
        previous = key;
        await pause(200);
      }
      throw fail('SCREENSHOT_TIMEOUT', '截图超时');
    } finally { unsubscribe?.(); unsubscribe = undefined; }
  };
  try {
    return await Promise.race([run(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(fail('SCREENSHOT_TIMEOUT', '扩展截图超时')), Math.min(30000, Math.max(1, budgetMs || 12000)));
    })]);
  } catch (error) {
    if (error.code) throw error;
    throw fail('SCREENSHOT_EXTENSION_FAILED', stage + ': ' + error.message);
  } finally {
    expired = true;
    unsubscribe?.();
    unsubscribe = undefined;
    clearTimeout(timer);
    if (tabId !== undefined) {
      try {
        await Promise.race([chrome.tabs.remove(tabId), new Promise((_, reject) => { timer = setTimeout(reject, 1500); })]);
      } catch { throw fail('SCREENSHOT_CLEANUP_FAILED', '无法确认临时截图页已关闭'); }
      finally { clearTimeout(timer); }
    }
  }
}
