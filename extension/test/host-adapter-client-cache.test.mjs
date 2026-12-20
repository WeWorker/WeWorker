import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHostAdapterClient } from '../background/host-adapter-client.js';

function catalogFixture(version = '1.0.0') {
  return {
    profile: 'public',
    revision: 1,
    managedNames: ['demo.example.com'],
    available: true,
    adapters: [{
      name: 'demo.example.com',
      version,
      match: ['demo.example.com'],
      _hostSnapshot: { profile: 'public', digest: 'a'.repeat(64), source: 'builtin' },
      commands: [{ id: 'list', runtime: 'extension', module: 'extension/commands/list.js' }],
    }],
  };
}

test('the host catalog is fetched once across manifest, tools, tool and merge lookups', async () => {
  let requests = 0;
  const client = createHostAdapterClient(async () => {
    requests += 1;
    return { ok: true, result: catalogFixture() };
  });
  await client.manifest('demo.example.com');
  await client.tools([]);
  await client.tool('demo.example.com.list');
  await client.merge([]);
  assert.equal(requests, 1);
});

test('invalidate() makes the next lookup read the host again', async () => {
  let requests = 0;
  let version = '1.0.0';
  const client = createHostAdapterClient(async () => {
    requests += 1;
    return { ok: true, result: catalogFixture(version) };
  });
  assert.equal((await client.manifest('demo.example.com')).manifest.version, '1.0.0');
  version = '1.1.0';
  client.invalidate();
  assert.equal((await client.manifest('demo.example.com')).manifest.version, '1.1.0');
  assert.equal(requests, 2);
});

test('a response that started before invalidate() does not repopulate the cache', async () => {
  let requests = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const client = createHostAdapterClient(async () => {
    requests += 1;
    if (requests === 1) await gate;
    return { ok: true, result: catalogFixture(`1.${requests}.0`) };
  });
  const first = client.manifest('demo.example.com');
  client.invalidate();
  release();
  await first;
  // The first answer arrived after the invalidation: the next lookup must not see it.
  assert.equal((await client.manifest('demo.example.com')).manifest.version, '1.2.0');
  assert.equal(requests, 2);
});

test('an unavailable or failed catalog is not cached', async () => {
  let requests = 0;
  const client = createHostAdapterClient(async () => {
    requests += 1;
    if (requests === 1) return { ok: true, result: { ...catalogFixture(), available: false } };
    if (requests === 2) return null;
    return { ok: true, result: catalogFixture() };
  });
  await client.merge([]);
  await client.merge([]);
  assert.equal((await client.manifest('demo.example.com')).manifest.name, 'demo.example.com');
  assert.equal(requests, 3);
});
