import { test } from 'vitest';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { inventoryProvider, diffProvider, bindProviderArguments, snapshotProviderFiles, runProviderChild,
  createProviderRegistry } from '../provider-sdk.js';
import { metadata, approvals, registerExample } from '../examples/reviewed-provider.mjs';

const digest = 'a'.repeat(64);
const call = () => ({ adapter: { name: 'example.com', digest }, command: { id: 'cli-records-list', safety: 'read' },
  signal: new AbortController().signal, args: { projectId: '0042' } });
const invalid = { code: 'HOST_CLI_INVALID_ARGUMENT' };

test('review is tied to the exact version, path and options, with disabled defaults and reproducible upgrades', () => {
  const current = inventoryProvider(metadata, approvals);
  assert.deepEqual(current, inventoryProvider(metadata, approvals));
  assert.equal(current.commands[0].safety, 'read');
  const next = structuredClone(metadata);
  next.version = '1.1.0';
  next.commands[0].options.push({ name: 'mode', flag: '--mode', schema: { type: 'string' } });
  next.commands.push({ path: ['delete'] });
  const upgrade = inventoryProvider(next, approvals);
  assert.ok(upgrade.commands.every(row => row.safety === 'disabled'));
  assert.deepEqual(diffProvider(current, upgrade), {
    from: '1.0.0', to: '1.1.0', added: ['cli-delete'], removed: [],
    changed: [{ id: 'cli-records-list', fields: ['schema', 'bindings', 'safety'] }],
  });
  assert.deepEqual(diffProvider(upgrade, current).removed, ['cli-delete']);
  assert.throws(() => inventoryProvider({ ...metadata, commands: [...metadata.commands, ...metadata.commands] }), invalid);
  assert.throws(() => inventoryProvider({ ...metadata, commands: [{ path: ['--version'] }] }), invalid);
});

test('fixed flags, defaults, repeated options and numeric validation preserve string IDs', () => {
  const [row] = inventoryProvider(metadata, approvals).commands;
  assert.deepEqual(bindProviderArguments(row, { projectId: '0042' }), ['records', 'list', '--project-id=0042', '--limit=1']);
  assert.deepEqual(bindProviderArguments(row, { projectId: '--flag', limit: '2' }), ['records', 'list', '--project-id=--flag', '--limit=2']);
  for (const args of [{}, { projectId: 'a\n' }, { projectId: '' }, { projectId: '1', limit: 11 },
    { projectId: '1', command: 'replace' }, { projectId: '1', argv: [] }, { projectId: '1', env: {} }]) {
    assert.throws(() => bindProviderArguments(row, args), invalid);
  }
  const query = { ...metadata, commands: [{ path: ['lookup'], positionals: [
    { name: 'id', required: true, schema: { type: 'string' } }], options: [
    { name: 'tag', flag: '--tag', schema: { type: 'array', items: { type: 'string' } } },
    { name: 'detail', flag: '--detail', schema: { type: 'boolean' } },
    { name: 'body', flag: '--body', schema: { type: 'object' } },
  ] }] };
  const [disabled] = inventoryProvider(query).commands;
  assert.throws(() => bindProviderArguments(disabled, { id: '1' }), invalid);
  const command = { ...disabled, safety: 'read' };
  assert.throws(() => bindProviderArguments(command, { id: '--new-flag' }), invalid);
  assert.deepEqual(bindProviderArguments(command, { id: '01', tag: ['a', 'b'], detail: 'true', body: { id: '003' } }),
    ['lookup', '01', '--tag=a', '--tag=b', '--detail', '--body={"id":"003"}']);
});

test('two distinct providers share the registry with no catch-all, expired digest or wrong-source invocation', async () => {
  const first = registerExample(digest);
  const second = { ...registerExample(digest), provider: 'copy', adapterName: 'other.example.org' };
  const registry = createProviderRegistry([first, second]);
  for (const item of [first, second]) {
    const request = call();
    request.adapter.name = item.adapterName;
    assert.deepEqual(await registry.execute(request), { records: [{ projectId: '0042' }] });
  }
  const adapter = { name: first.adapterName, digest, source: 'builtin', commands: first.commands };
  assert.equal(registry.list({ profile: 'public', effective: [adapter] }).length, 1);
  assert.deepEqual(registry.list({ profile: 'public', effective: [{ ...adapter, source: 'user' }] }), []);
  assert.equal(registry.describe('unknown', 'cli-records-list'), null);
  for (const request of [{ ...call(), adapter: { name: 'unknown', digest } },
    { ...call(), adapter: { name: first.adapterName, digest: 'b'.repeat(64) } },
    { ...call(), command: { id: 'cli-records-list', safety: 'write' } }]) {
    await assert.rejects(registry.execute(request), { code: 'HOST_CLI_UNAVAILABLE' });
  }
});

test('platform, version, missing assets, traversal and tampering fail before executing', () => {
  const root = fileURLToPath(new URL('../examples/', import.meta.url));
  const def = { platforms: [process.platform], version: '1.0.0', expectedVersion: '1.0.0', files: { 'records.cjs': digest } };
  assert.throws(() => snapshotProviderFiles(root, { ...def, platforms: [] }), { code: 'HOST_CLI_UNSUPPORTED_PLATFORM' });
  for (const update of [{}, { version: '1.1.0' }, { files: { 'missing': digest } }, { files: { '../index.js': digest } }]) {
    assert.throws(() => snapshotProviderFiles(root, { ...def, ...update }), { code: 'HOST_CLI_ASSET_INVALID' });
  }
});

test('child reports text and exit code after pipe close, suppresses stderr and keeps input out of argv', async () => {
  const bootstrap = Buffer.from("process.stdin.resume();process.stdin.on('end',()=>{console.error('fixture-secret');console.log(JSON.stringify(process.argv.slice(1)));process.exitCode=3})");
  const result = await runProviderChild({ bootstrap, input: { access: 'fixture-secret' } });
  assert.equal(result.code, 3);
  assert.equal(result.stdout.trim(), '[]');
  await assert.rejects(runProviderChild({ bootstrap: Buffer.from("console.error('abcdefghij')"), input: {}, limit: 5 }),
    { code: 'HOST_CLI_OUTPUT_LIMIT' });
});

test('child timeout, early cancellation, mid-flight abort and unknown write each have one terminal outcome', async () => {
  const bootstrap = Buffer.from('setInterval(()=>{},10000)');
  const input = {};
  let sent = 0;
  const write = { bootstrap, input, write: true, markWriteDispatched: () => sent++ };
  await assert.rejects(runProviderChild({ ...write, signal: AbortSignal.abort() }), { code: 'HOST_CLI_CANCELLED' });
  assert.equal(sent, 0);
  await assert.rejects(runProviderChild({ bootstrap, input, timeoutMs: 200 }), { code: 'HOST_CLI_TIMEOUT' });
  const controller = new AbortController();
  const result = runProviderChild({ ...write, signal: controller.signal });
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(result, { code: 'HOST_CLI_OUTCOME_UNKNOWN' });
  assert.equal(sent, 1);
});

test('cancellation during the final dispatch check prevents spawning a provider', async () => {
  const controller = new AbortController();
  let checks = 0;
  await assert.rejects(runProviderChild({
    bootstrap: Buffer.from("process.stdin.resume()"), input: {}, signal: controller.signal, write: true,
    markWriteDispatched() { checks++; controller.abort(); },
  }), { code: 'HOST_CLI_CANCELLED' });
  assert.equal(checks, 1);
});
