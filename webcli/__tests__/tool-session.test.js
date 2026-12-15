import { expect, test, vi, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fork } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { sign, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { createToolSession, toolIdentity } from '../tool-session.js';
import { sessionProof } from '../agent-transport.js';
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

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'tool-channel-'));
  const server = createServer((_req, res) => {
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
    const child = fork(resolve('index.js'), args, { silent: true, windowsHide: true, execArgv: [] });
    cleanups.push(() => { if (child.exitCode === null) child.stdin.end(); });
    child.once('message', ({ challenge }) => child.send({ ...identity,
      signature: sign(null, sessionProof({ ...identity, challenge }), privateKey).toString('base64') }));
    return child;
  };
  return { start, grant, update };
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
