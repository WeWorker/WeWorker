import { expect, test, vi, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { sign, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { createToolSession, toolIdentity } from '../tool-session.js';
import { launchToolClient } from '../examples/trusted-launcher.mjs';
import { registerToolAgent, changeToolCenter, readToolCenter, openToolSession } from '../tool-center.js';

const cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});
const expiry = () => new Date(Date.now() + 120000).toISOString();
const caller = { agentId: 'example-agent', accountId: 'local', sessionId: 'fixture-session' };

function fixture(invoke, options = {}) {
  const tool = { id: 'example.create', enabled: true, available: true, version: '1', digest: 'a'.repeat(64),
    source: 'fixture', runner: 'provider', profile: 'example', auth: 'none', safety: 'write',
    schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' },
      enabled: { type: 'boolean', default: true }, fields: { type: 'object' },
      ids: { type: 'array', items: { type: 'integer' } } }, additionalProperties: false }, invoke };
  const state = { revision: 1, tools: [tool], grants: [{ ...caller, id: 'grant', toolId: tool.id,
    identity: toolIdentity(tool), safety: 'write', expiresAt: expiry() }] };
  const host = createToolSession({ ...caller, snapshot: () => state, ...options });
  const { id, ref } = host.search().items[0];
  return { host, state, input: { id, ref, requestId: 'r1', args: { id: '0042', fields: { __confirmed: 'field' }, ids: '1,2' } } };
}

test('a compatibility read uses only the bound account and current built-in provider grant', async () => {
  const invoke = vi.fn(({ args }) => ({ id: args.id }));
  const { host, state, input } = fixture(invoke);
  const tool = state.tools[0];
  const request = { id: tool.id, profile: tool.profile, digest: tool.digest, args: input.args };
  await expect(host.readProvider(request)).rejects.toMatchObject({ code: 'TOOL_UNAVAILABLE' });
  Object.assign(tool, { safety: 'read', auth: 'official-session', accountRequired: true });
  Object.assign(state.grants[0], { identity: toolIdentity(tool), safety: 'read' });
  await expect(host.readProvider({ ...request, digest: 'b'.repeat(64) })).rejects.toMatchObject({ code: 'REDISCOVER_REQUIRED' });
  await expect(host.readProvider({ ...request, profile: 'other' })).rejects.toMatchObject({ code: 'REDISCOVER_REQUIRED' });
  tool.needsBrowserSession = true;
  await expect(host.readProvider(request)).rejects.toMatchObject({ code: 'TOOL_UNAVAILABLE' });
  tool.needsBrowserSession = false;
  expect(invoke).not.toHaveBeenCalled();
  expect(await host.readProvider({ ...request, accountId: 'other' })).toEqual({ id: '0042' });
  expect(invoke.mock.calls[0][0].accountId).toBe(caller.accountId);
  state.grants.length = 0;
  await expect(host.readProvider(request)).rejects.toMatchObject({ code: 'TOOL_UNAVAILABLE' });
  expect(invoke).toHaveBeenCalledTimes(1);
});

test('retired flags never authorize writes or change nested business fields', async () => {
  for (const args of [{}, { __confirmed: false }, { __confirmed: true }]) {
    const execute = vi.fn();
    const { host, input } = fixture(execute);
    Object.assign(input.args, args);
    await expect(host.call(input)).rejects.toMatchObject({ code: 'WRITE_NOT_AUTHORIZED' });
    expect(execute).not.toHaveBeenCalled();
  }
  const { host, input } = fixture(({ args, markWriteDispatched }) => {
    markWriteDispatched();
    return args;
  }, { authorizeWrite: () => true });
  input.args.__confirmed = true;
  expect((await host.call(input)).data).toEqual({ id: '0042', enabled: true, ids: [1,2], fields: { __confirmed: 'field' } });
});

test('concurrent and uncertain writes dispatch once, including timeout and cancellation', async () => {
  for (const action of ['disconnect', 'timeout', 'cancel']) {
    let count = 0;
    const stop = new AbortController();
    const { host, input } = fixture(async ({ markWriteDispatched }) => {
      markWriteDispatched();
      count++;
      if (action === 'disconnect') throw Error('simulated transport loss');
      if (action === 'cancel') stop.abort();
      await new Promise(() => {});
    }, { authorizeWrite: async () => true, timeoutMs: 40 });
    const first = host.call(input, stop.signal);
    await expect(host.call(input)).rejects.toMatchObject({ code: 'ALREADY_DISPATCHED' });
    await expect(first).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' });
    expect(count).toBe(1);
  }
});

test('mutation, expiry, invalid fields and revocation while queued block dispatch', async () => {
  const execute = vi.fn();
  const { state, host, input } = fixture(execute, { authorizeWrite: () => { state.grants.length = 0; return true; } });
  await expect(host.call({ ...input, args: { id: '3', argv: [] } })).rejects.toThrow();
  await expect(host.call(input)).rejects.toMatchObject({ code: 'TOOL_UNAVAILABLE' });
  expect(execute).not.toHaveBeenCalled();
  const other = fixture(execute);
  other.state.tools[0].version = '2';
  expect(other.host.search().items).toEqual([]);
  other.state.tools[0].version = '1';
  other.state.grants[0].expiresAt = '2001-01-01T00:00:00Z';
  expect(other.host.search().items).toEqual([]);
});

async function setup(onRead) {
  const root = mkdtempSync(join(tmpdir(), 'tool-channel-'));
  const server = createServer((_req, res) => {
    if (onRead) return onRead(res);
    res.setHeader('Content-Type', 'application/json');
    res.end('{"items":[{"id":"0042"}]}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const dir = join(root, 'builtin', 'example-http');
  mkdirSync(join(dir, 'http/commands'), { recursive: true });
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ schema_version: 2, name: 'example-http', version: '1.0.0',
    description: 'Example HTTP', commands: ['first', 'second'].map(id => ({ id, safety: 'read', runtime: 'http',
      module: 'http/commands/' + id + '.js', description: '查询 ' + id, schema: { type: 'object', properties: {} },
      http: { version: 1, strategy: 'PUBLIC_API', origins: [origin] } })) }));
  for (const id of ['first', 'second']) writeFileSync(join(dir, 'http/commands/' + id + '.js'),
    'module.exports = async (args, ctx) => ctx.request({url: ' + JSON.stringify(origin + '/items') + '});');
  for (const [key, value] of Object.entries({ WEBCLI_EMBEDDED: '1', WEWORKER_BUILD_PROFILE: 'public',
    WEWORKER_BUILTIN_ADAPTERS_DIR: join(root,'builtin'), WEWORKER_USER_ADAPTERS_DIR: join(root,'user'),
    WEBCLI_ADAPTERS_DIR: join(root,'user'), WEWORKER_ADAPTER_DATA_DIR: join(root,'data') })) vi.stubEnv(key,value);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  registerToolAgent({ id: caller.agentId, name: 'Fixture', publicKey: publicKey.export({ type: 'spki', format: 'pem' }) });
  const update = async args => changeToolCenter({ ...args, revision: (await readToolCenter()).revision });
  const grant = toolId => update({ ...caller, action: 'grant', toolId, safety: 'read', expiresAt: expiry() });
  await grant('example-http.first');
  const start = (args, identity = caller) => {
    const child = launchToolClient({ entry: resolve('index.js'), action: args.at(-1),
      principal: identity, sign: bytes => sign(null, bytes, privateKey) });
    cleanups.push(() => { if (child.exitCode === null) child.stdin.end(); });
    return child;
  };
  return { start, grant, update, dir, origin };
}

test('actual CLI, independent host and stdio client use one signed session and revalidate live grants', async () => {
  const { start, grant, update } = await setup();
  const cli = async (action, args) => {
    const child = start(['tools', action]);
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.stdin.end(JSON.stringify(args) + '\n');
    const [code] = await once(child, 'exit');
    expect(code, stderr).toBe(0);
    return JSON.parse(stdout);
  };
  const host = openToolSession(caller);
  const { items } = await cli('search', { query: '查询' });
  expect(items).toHaveLength(1);
  const { id, ref } = items[0];
  expect((await cli('describe', { id, ref })).id).toBe(id);
  expect((await cli('call', { id, ref, args: {} })).data.items[0].id).toBe('0042');
  expect((await host.call({ id, ref })).data.items[0].id).toBe('0042');
  expect(openToolSession({ ...caller, agentId: 'second' }).search().items).toEqual([]);
  expect(() => openToolSession({ ...caller, sessionId: 'different' }).describe({ id, ref })).toThrow();
  const child = start(['serve-mcp']);
  const responses = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let next = 0;
  const send = (method, params, notification) => child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', ...(notification ? {} : { id: ++next }), method, params,
  }) + '\n');
  const rpc = async (method, params) => {
    send(method, params);
    const response = JSON.parse((await responses.next()).value);
    expect(response.id).toBe(next);
    return response.result;
  };
  const call = (name, args) => rpc('tools/call', { name, arguments: args });
  expect((await rpc('initialize', { protocolVersion: '2025-06-18' })).capabilities.tools).toBeTruthy();
  send('notifications/initialized', {}, true);
  expect((await rpc('tools/list')).tools).toHaveLength(4);
  expect((await call('describe_tool', { id, ref })).structuredContent.id).toBe(id);
  expect((await call('call_tool', { id, ref, args: {} })).structuredContent.data.items[0].id).toBe('0042');
  expect((await call('call_tool', { id, ref, args: {}, agentId: 'second' })).isError).toBe(true);
  const after = await grant('example-http.second');
  expect((await call('call_tool', { id, ref, args: {} })).isError).toBe(true);
  const latest = (await call('search_tools', {})).structuredContent.items;
  expect(latest).toHaveLength(2);
  const second = { id: latest[1].id, ref: latest[1].ref, args: {} };
  expect((await call('call_tool', second)).structuredContent.status).toBe('ok');
  await update({ action: 'revoke', grantId: after.grants.find(g => g.toolId === second.id).id });
  expect((await call('call_tool', second)).isError).toBe(true);
  await expect(host.call(second)).rejects.toMatchObject({ code: 'TOOL_UNAVAILABLE' });
  child.stdin.end();
  expect((await once(child, 'exit'))[0]).toBe(0);
}, 45000);

test('real stdio session cancels, bounds deadlines, and releases HTTP work on pipe and identity loss', async () => {
  let observed;
  let calls = 0;
  const { start } = await setup(response => {
    calls++;
    observed(once(response, 'close'));
  });
  const { id, ref } = openToolSession(caller).search().items[0];
  for (const stop of ['timeout', 'cancel', 'stdin', 'ipc']) {
    const child = start(['serve-mcp']);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const send = request => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...request }) + '\n');
    const read = async () => JSON.parse((await lines.next()).value);
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    expect((await read()).result.capabilities.tools).toBeTruthy();
    send({ method: 'notifications/initialized' });
    const requested = Promise.withResolvers();
    observed = closed => requested.resolve({ closed });
    send({ id: 2, method: 'tools/call', params: { name: 'call_tool', arguments: {
      id, ref, args: {}, timeoutMs: stop === 'timeout' ? 2500 : 15000,
    } } });
    const { closed } = await Promise.race([
      requested.promise, new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('HTTP request not received: ' + stop)), 8000);
        requested.promise.then(() => clearTimeout(timer));
      }),
    ]);
    const exit = once(child, 'exit');
    let diagnostic = '';
    child.stderr.on('data', chunk => { diagnostic += chunk; });
    if (stop === 'ipc') child.disconnect();
    else if (stop === 'stdin') child.stdin.end();
    else {
      if (stop === 'cancel') send({ method: 'notifications/cancelled', params: { requestId: 2 } });
      const { result } = await read();
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text).code).toBe(stop === 'cancel' ? 'CANCELLED' : 'TIMEOUT');
      send({ id: 3, method: 'ping' });
      expect((await read()).id).toBe(3);
      child.stdin.end();
    }
    await closed;
    expect((await exit)[0], stop + ' ' + diagnostic).toBe(0);
  }
  expect(calls).toBe(4);
}, 45000);

test('the same signed client discovers a newly installed adapter and rejects a forged principal', async () => {
  const { start, grant, dir, origin, update } = await setup();
  const child = start(['serve-mcp']);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let sequence = 0;
  const rpc = async (method, params, notify = false) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...notify ? {} : { id: ++sequence }, method, params }) + '\n');
    if (!notify) return JSON.parse((await lines.next()).value).result;
  };
  const invoke = (name, args) => rpc('tools/call', { name, arguments: args });
  await rpc('initialize', { protocolVersion: '2025-06-18' });
  await rpc('notifications/initialized', {}, true);
  expect((await invoke('search_tools', {})).structuredContent.total).toBe(1);
  const added = resolve(dir, '../example-new');
  mkdirSync(join(added, 'http/commands'), { recursive: true });
  writeFileSync(join(added, 'http/commands/list.js'),
    'module.exports = async (args, ctx) => ctx.request({url: ' + JSON.stringify(origin + '/added') + '});');
  writeFileSync(join(added, 'manifest.json'), JSON.stringify({
    schema_version: 2, name: 'example-new', version: '1.0.0', description: 'Example',
    commands: [{ id: 'list', description: 'New items', runtime: 'http', safety: 'read', module: 'http/commands/list.js',
      schema: { type: 'object', properties: {} }, http: { version: 1, strategy: 'PUBLIC_API', origins: [origin] } }],
  }));
  expect((await invoke('search_tools', {})).structuredContent.total).toBe(1);
  const granted = await grant('example-new.list');
  const { id, ref } = (await invoke('search_tools', { query: 'New items' })).structuredContent.items[0];
  expect((await invoke('get_auth_status', { id, ref })).structuredContent.authorized).toBe(true);
  expect((await invoke('call_tool', { id, ref, args: {} })).structuredContent.data.items[0].id).toBe('0042');
  await update({ action: 'revoke', grantId: granted.grants.find(g => g.toolId === id).id });
  expect((await invoke('call_tool', { id, ref, args: {} })).isError).toBe(true);
  child.stdin.end();
  expect((await once(child, 'exit'))[0]).toBe(0);
  const unknown = start(['tools', 'search'], { ...caller, agentId: 'unregistered' });
  let error = '';
  unknown.stderr.on('data', chunk => { error += chunk; });
  unknown.stdin.end('{}\n');
  expect((await once(unknown, 'close'))[0]).toBe(1);
  expect(JSON.parse(error).code).toBe('CALLER_REQUIRED');
}, 45000);

test('a new session rejecting an already claimed write preserves the unknown audit result', async () => {
  const claimed = new Set();
  const audit = vi.fn();
  const reserveWrite = ({ requestId }) => {
    if (claimed.has(requestId)) throw Object.assign(new Error(), { code: 'ALREADY_DISPATCHED' });
    claimed.add(requestId);
  };
  const invoke = vi.fn(({ markWriteDispatched }) => { markWriteDispatched(); throw new Error('connection lost'); });
  for (const code of ['OUTCOME_UNKNOWN', 'ALREADY_DISPATCHED']) {
    const { input, host } = fixture(invoke, { audit, reserveWrite, authorizeWrite: () => true });
    await expect(host.call(input)).rejects.toMatchObject({ code });
  }
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(audit.mock.calls).toEqual([['grant', 'unknown']]);
});
