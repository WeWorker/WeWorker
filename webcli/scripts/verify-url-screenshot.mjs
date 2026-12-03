// Run against an isolated Bridge, browser profile and generated extension.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { connectSharedBrowser } from '../shared-browser-client.js';
import { createCdpWebSocket } from '../cdp-websocket.js';
const exec = promisify(execFile);
const cwd = fileURLToPath(new URL('../', import.meta.url));
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'url-screenshot-check-'));
const probe = net.createServer();
await new Promise(r => probe.listen(0, '127.0.0.1', r));
const port = probe.address().port;
await new Promise(r => probe.close(r));
const extension = path.join(root, 'extension');
await fs.cp(path.join(cwd, '../weworker/build/extension-dist'), extension, { recursive: true });
const worker = path.join(extension, 'background/service-worker.js');
await fs.writeFile(worker, (await fs.readFile(worker, 'utf8')).replaceAll('3711', String(port)));
const testHome = path.join(root, 'home');
await fs.mkdir(path.join(testHome, '.webcli'), { recursive:true });
const env = { ...process.env, USERPROFILE: testHome, HOME: testHome, WEBCLI_BRIDGE_PORT: String(port), WEWORKER_WEBCLI_DISTRIBUTION: 'desktop',
  WEWORKER_BROWSER_MODE: 'dedicated', WEWORKER_RESOURCES_PATH: root, WEWORKER_BUILTIN_ADAPTERS_DIR: path.join(cwd, '../weworker/build/builtin-adapters'), WEWORKER_BROWSER_HOME: path.join(root, 'browser'),
  WEWORKER_USER_FILES_DIR: path.join(root, 'images'), WEWORKER_USER_ADAPTERS_DIR: path.join(root, 'adapters'), WEBCLI_METRICS: 'off' };
let flaky = 0;
const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.setHeader('set-cookie', 'screenshot_fixture=active; Path=/; HttpOnly; SameSite=Lax');
  if (req.url === '/private' && !req.headers.cookie?.includes('screenshot_fixture=active')) { res.writeHead(403); res.end(); return; }
  if (req.url === '/sso') { res.writeHead(302, {location:'/login'}); res.end(); return; }
  if (req.url === '/login') { res.end('<input type=password>'); return; }
  if (req.url === '/missing') { res.writeHead(404); res.end('Not found'); return; }
  if (req.url === '/empty') { res.writeHead(200, {'content-type':'text/plain'}); res.end(); return; }
  const pending = req.url === '/retry' && ++flaky === 1;
  res.end('<!doctype html><title>工单详情</title><style>body{font:20px Arial;margin:60px;color:#19324b}article{height:1400px}</style><article><h1>工单详情</h1><p>测试页面 · 等待处理</p></article><footer '+ (pending ? '' : 'id="ready"') +'>最后一条明细</footer>');
});
await new Promise(r => server.listen(0,'127.0.0.1',r));
const url = 'http://127.0.0.1:' + server.address().port;
const bundled = process.argv.includes('--bundled');
const cliEntry = bundled ? path.join(cwd, '../weworker/build/webcli-dist/webcli.cjs') : 'index.js';
const bridge = spawn(process.execPath, bundled ? [path.join(cwd, '../weworker/build/bridge-dist/bridge.cjs'), '--service'] : ['--input-type=module','-e',"import { WebSocketBridge } from './bridge.js'; new WebSocketBridge();"], { cwd, env, windowsHide:true, stdio:['ignore','ignore','pipe'] });
let log = '';
bridge.stderr.on('data', b => { log = (log+b).slice(-8000); });
const bridgeUrl = 'ws://127.0.0.1:' + port;
let control, cdp;
async function cli(route, flags = [], ok = true) {
  const start = performance.now();
  let result;
  try { result = await exec(process.execPath, [cliEntry,'call','screenshot','--url='+url+route,...flags], { cwd, env, timeout:75000 }); }
  catch(e) { if (!e.stdout) throw e; result = e; }
  const output = JSON.parse(result.stdout);
  assert.equal(output.ok, ok, JSON.stringify(output));
  return { ...output, ms: Math.round(performance.now()-start) };
}
async function verify() {
  for (let i=0;i<80;i++) {
    try { control = await connectSharedBrowser({url:bridgeUrl}); break; } catch { await delay(150); }
  }
  assert.ok(control, log);
  const first = await cli('/');
  console.log('cold', first);
  assert.equal(first.data.width,1440);
  assert.ok(first.data.height >= 1400);
  const { leaseId, cdpUrl } = await control.request('acquire');
  cdp = await createCdpWebSocket(cdpUrl);
  const targets = async () => (await cdp.send('Target.getTargets')).targetInfos.filter(t=>t.type==='page').map(t=>t.targetId).sort();
  const baseline = await targets();
  const saved = await fs.readFile(first.data.path);
  assert.equal(saved.readUInt32BE(16),1440);
  for (const [route, code] of [['/login','SCREENSHOT_LOGIN_REQUIRED'],['/missing','SCREENSHOT_HTTP_ERROR'],['/sso','SCREENSHOT_LOGIN_REQUIRED']]) {
    assert.equal((await cli(route,[],false)).error.code,code);
  }
  const empty = await cli('/empty', [], false);
  assert.equal(empty.error.code, 'SCREENSHOT_EMPTY_RESPONSE');
  assert.ok(empty.ms < 11000);
  assert.equal((await cli('/private')).ok,true);
  const retry = await cli('/retry',['--ready-selector=#ready']);
  assert.equal(retry.data.engine,'browser.screenshot');
  console.log('recovery', retry);
  const stalled = await cli('/',['--ready-selector=#never-ready'],false);
  assert.ok(['SCREENSHOT_TIMEOUT','CDP_TIMEOUT'].includes(stalled.error.code),JSON.stringify(stalled));
  assert.ok(stalled.ms < 36000,'both screenshot engines have bounded timeouts');
  assert.deepEqual(await targets(),baseline);
  console.log('both engines timed out and released pages',stalled.ms);
  const primary = [], fallback = [];
  for (let i=0;i<3;i++) {
    const shot = await cli('/');
    assert.equal(shot.data.engine,'cdp');
    primary.push({cliMs:shot.ms, engineMs:shot.data.captureMs});
    const start = performance.now();
    const other = await control.request('screenshot-fallback',{ leaseId, url:url+'/', budgetMs:12000 });
    assert.equal(other.width,shot.data.width);
    assert.equal(other.height,shot.data.height);
    fallback.push(Math.round(performance.now()-start));
  }
  // Optional comparison with the Playwright runtime used by the website exploration agent.
  if (process.env.SCREENSHOT_BENCH_PYTHON) {
    const benchmark = `from playwright.sync_api import sync_playwright
import sys, time, json
start = time.perf_counter()
samples = []
with sync_playwright() as pw:
    browser = pw.chromium.connect_over_cdp(sys.argv[1])
    for i in range(1):
        t = time.perf_counter()
        page = browser.contexts[0].new_page()
        try:
            page.set_viewport_size({"width":1440,"height":900})
            page.goto(sys.argv[2],wait_until="load")
            page.locator("#ready").wait_for()
            page.wait_for_timeout(800)
            page.screenshot(full_page=True)
        finally:
            page.close()
        samples.append(round(1000*(time.perf_counter()-t)))
print(json.dumps({"warmPlaywrightMs":samples,"includingStartupMs":round(1000*(time.perf_counter()-start))}))`;
    const samples = [];
    for (let i=0; i<3; i++) {
      const started = performance.now();
      const run = await exec(process.env.SCREENSHOT_BENCH_PYTHON, ['-c', benchmark, cdpUrl, url], {timeout:30000});
      samples.push({processMs: Math.round(performance.now()-started), ...JSON.parse(run.stdout)});
    }
    console.log({playwright:samples});
  }
  const concurrent = await Promise.all([cli('/'),cli('/')]);
  assert.notEqual(concurrent[0].data.path,concurrent[1].data.path);
  await cli('/',['--path='+first.data.path],false);
  assert.deepEqual(await fs.readFile(first.data.path),saved);
  assert.deepEqual(await targets(),baseline);
  if (bundled) assert.equal(JSON.parse(await fs.readFile(path.join(testHome,'.webcli/service.owner.json'),'utf8')).port,port);
  console.log({primaryCliMs:primary,extensionRpcMs:fallback,root});
}
try { await verify(); } catch(error) { console.error(log); throw error; }
finally { cdp?.close(); control?.close(); bridge.kill(); server.closeAllConnections(); server.close(); }
