import { WebSocket } from 'ws';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { bridgeUrl, resolveBridgeInstance } from './bridge-instance.js';

/** A persistent local control connection. No CDP traffic is proxied here. */
export async function connectSharedBrowser({ url = bridgeUrl(resolveBridgeInstance()), timeoutMs = 45000 } = {}) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let onLost = () => {};
  const fail = () => {
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(new Error('共享浏览器连接已断开；请检查执行结果，不自动重试')); }
    pending.clear(); onLost();
  };
  socket.on('close', fail);
  socket.on('error', () => {});
  socket.on('message', raw => {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { return; }
    if (message.type === 'browser_lease_lost') { fail(); socket.close(); return; }
    if (message.type !== 'shared_browser_result') return;
    const item = pending.get(message.id);
    if (!item) return;
    clearTimeout(item.timer); pending.delete(message.id);
    if (message.ok) item.resolve(message.data);
    else item.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.terminate(); reject(new Error('Bridge connection timed out')); }, 3000);
    socket.once('open', () => { clearTimeout(timer); resolve(); });
    socket.once('error', error => { clearTimeout(timer); reject(error); });
  });
  return {
    onLost(callback) { onLost = callback; },
    request(action, params = {}, { timeout: requestTimeoutMs = timeoutMs, keepConnection = false } = {}) {
      if (socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('Bridge connection closed'));
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          if (!keepConnection) socket.terminate();
          reject(Object.assign(new Error('Browser control timed out'), { code: 'BROWSER_CONTROL_TIMEOUT' }));
        }, requestTimeoutMs);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ type: 'shared_browser', id, action, params }));
      });
    },
    close() { socket.close(); },
    terminate() { fail(); socket.terminate(); },
  };
}

export async function desktopControlMode(env = process.env) {
  if (env.WEBCLI_MODE_ENDPOINT === undefined && env.WEBCLI_MODE_TOKEN === undefined) {
    if (env.WEBCLI_TARGET_ENDPOINT || env.WEBCLI_TARGET_TOKEN) throw new Error('缺少桌面浏览器模式查询通道');
    return null;
  }
  if (!/^http:\/\/127\.0\.0\.1:\d+\/webcli\/mode\/v1$/.test(env.WEBCLI_MODE_ENDPOINT) || !/^[a-f0-9]{64}$/.test(env.WEBCLI_MODE_TOKEN)) throw new Error('无效的桌面浏览器模式查询通道');
  const result = await fetch(env.WEBCLI_MODE_ENDPOINT, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.WEBCLI_MODE_TOKEN },
    body: '{}', redirect: 'error', signal: AbortSignal.timeout(3000),
  });
  const data = result.ok ? await result.json() : null;
  if (!['embedded', 'dedicated', 'system'].includes(data?.mode)) throw new Error('无法核实桌面浏览器模式');
  return data.mode;
}

function desktopTargetClient(onLost) {
  const { WEBCLI_TARGET_ENDPOINT: endpoint, WEBCLI_TARGET_TOKEN: token } = process.env;
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/webcli\/target\/v1$/.test(endpoint) || !/^[a-f0-9]{64}$/.test(token)) {
    throw Object.assign(new Error('网站探索目标通道未绑定。'), { code: 'HOST_UNSUPPORTED_RUNTIME' });
  }
  let leaseId;
  let timer;
  const send = async (action, params) => {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ action, params }), redirect: 'error', signal: AbortSignal.timeout(action === 'acquire' ? 44000 : 3500),
    });
    if (!response.ok) throw new Error('网站探索目标通道已关闭。');
    const body = await response.json();
    if (body?.ok === false) throw Object.assign(new Error('无法使用该网站目标，请检查任务和账号。'), { code: body.error?.code });
    return body;
  };
  const close = async () => {
    clearInterval(timer);
    const current = leaseId;
    leaseId = undefined;
    if (current) await send('release', { leaseId: current }).catch(() => {});
  };
  return {
    async request(action, params = {}) {
      if (action === 'acquire' && leaseId) throw new Error('此连接已持有网站任务。');
      if (['release', 'claim'].includes(action) && (!leaseId || params.leaseId !== leaseId)) throw new Error('网站任务占用已失效。');
      const body = await send(action, params);
      if (action === 'acquire') {
        leaseId = body.leaseId;
        timer = setInterval(() => send('renew', { leaseId }).catch(() => {
          if (leaseId) onLost();
        }), 5000);
        timer.unref();
      } else if (action === 'release') { clearInterval(timer); leaseId = undefined; }
      return body;
    },
    close, terminate: close,
  };
}

export async function runBrowserControlStdio({
  ensureBridgeRunning,
  checkRunning,
  stdin = process.stdin,
  stdout = process.stdout,
  connect = connectSharedBrowser,
  parentPid = Number(process.env.WEWORKER_TOOLKIT_PARENT_PID),
  parentPollMs = 1000,
} = {}) {
  const input = createInterface({ input: stdin });
  let client;
  let aborted = false;
  let chain = Promise.resolve();
  const write = value => {
    if (!stdout.destroyed) stdout.write(JSON.stringify(value) + '\n');
  };
  const abortNow = () => {
    if (aborted) return;
    aborted = true;
    try { write({ event: 'disconnected' }); } catch {}
    client?.terminate?.();
    input.close();
    if (!stdin.destroyed) stdin.destroy();
  };
  const parentTimer = Number.isInteger(parentPid) && parentPid > 0 ? setInterval(() => {
    try { process.kill(parentPid, 0); } catch (error) {
      if (error.code === 'ESRCH') abortNow();
    }
  }, parentPollMs) : null;
  const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM'];
  for (const signal of signals) process.on(signal, abortNow);
  input.on('line', line => {
    chain = chain.then(async () => {
      if (aborted) return;
      let message;
      try {
        message = JSON.parse(line);
        if (!['status', 'acquire', 'claim', 'release'].includes(message.action)) throw new Error('Invalid browser control action');
        if (!client) {
          const mode = await desktopControlMode();
          if (mode === 'embedded' && process.env.WEBCLI_TARGET_ENDPOINT) {
            client = desktopTargetClient(abortNow);
            write({ id: message.id, ok: true, data: await client.request(message.action, message.params) }); return;
          }
          if (mode === 'embedded') {
            if (message.action === 'status') {
              write({ id: message.id, ok: true, data: { mode: 'embedded', status: 'stopped', cdpReady: false } }); return;
            }
            throw Object.assign(new Error('此操作需要浏览器级调试接口。请在设置中选择独立的 WeWorker 浏览器后重新发起。'), { code: 'HOST_UNSUPPORTED_RUNTIME' });
          }
          if (message.action === 'status') {
            if (!await checkRunning()) {
              write({ id: message.id, ok: true, data: { status: 'stopped', cdpReady: false } }); return;
            }
          } else {
            await ensureBridgeRunning();
          }
          if (aborted) return;
          client = await connect();
          if (aborted) { client.terminate?.(); return; }
          client.onLost(() => { write({ event: 'disconnected' }); input.close(); if (!stdin.destroyed) stdin.destroy(); });
        }
        write({ id: message.id, ok: true, data: await client.request(message.action, message.params) });
      } catch (error) {
        if (!aborted) write({ id: message?.id, ok: false, error: { code: error.code || 'BROWSER_CONTROL_FAILED', message: error.message } });
      }
    });
  });
  await new Promise(resolve => input.once('close', resolve));
  clearInterval(parentTimer);
  for (const signal of signals) process.off(signal, abortNow);
  if (aborted) {
    client?.terminate?.();
    return;
  }
  await chain;
  await client?.close();
}
