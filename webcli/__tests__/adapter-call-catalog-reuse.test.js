import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const builds = vi.hoisted(() => ({ count: 0 }));
vi.mock('../adapter-catalog.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    buildAdapterCatalog: (...args) => {
      builds.count += 1;
      return actual.buildAdapterCatalog(...args);
    },
  };
});

const { installAdapter } = await import('../adapter-install-store.js');
const { WebSocketBridge } = await import('../bridge.js');

let root;
function files(version = '1.0.0', source = 'first') {
  return new Map([
    ['manifest.json', JSON.stringify({
      schema_version: 2, name: 'demo', version, description: 'Fixture Adapter', match: ['example.com'],
      commands: [{ id: 'list', runtime: 'extension', module: 'extension/commands/list.js',
        description: 'Read fixture', schema: { type: 'object', properties: {} } }],
    })],
    ['extension/commands/list.js', source],
  ]);
}
function install(version, source) {
  return installAdapter({ files: files(version, source), origin: { kind: 'local' } });
}

/** A Bridge instance with every method the client-request path touches, but no sockets. */
function bridgeFixture() {
  const bridge = {
    _profiles: { state: { defaultContextId: 'ctx' }, connections: new Map() },
    _callCatalogs: [],
    _callTimings: new Map(),
    _extensionCapabilities: ['adapter_catalog_v1'],
    _ensureBrowser: async () => {},
    _runInProfile: (msg, ws, fn) => fn(),
    responses: [],
    _reply: (ws, message) => bridge.responses.push(message),
    _request: vi.fn(async () => ({ rows: [] })),
    _emitTraceEvent: vi.fn(),
  };
  for (const method of [
    '_routeClientRequest', '_handleClientRequest', 'callTool', '_callToolWithLogin', '_callToolInner',
    '_scheduleLoginWatchdog', '_beginCallTiming', '_finishCallTiming', '_beginCallCatalogScope',
    '_extractQrcodeToFile', '_handleAdapterSnapshot',
  ]) {
    bridge[method] = WebSocketBridge.prototype[method];
  }
  return bridge;
}

const call = (bridge, toolName = 'demo.list') => WebSocketBridge.prototype._routeClientRequest.call(
  bridge, { type: 'call_tool', toolName, args: {}, id: 'cli-1', traceID: 'trace-1' }, {},
);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'adapter-call-catalog-'));
  vi.stubEnv('WEWORKER_BUILD_PROFILE', 'public');
  vi.stubEnv('WEWORKER_BUILTIN_ADAPTERS_DIR', join(root, 'builtin'));
  vi.stubEnv('WEWORKER_USER_ADAPTERS_DIR', join(root, 'user'));
  vi.stubEnv('WEBCLI_ADAPTERS_DIR', join(root, 'user'));
  vi.stubEnv('WEWORKER_ADAPTER_DATA_DIR', join(root, 'data'));
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

describe('one Adapter catalog per call', () => {
  it('reuses the call snapshot for resolution, watchdog, site login and host snapshot requests', async () => {
    const installed = install();
    builds.count = 0;
    const bridge = bridgeFixture();
    const hostReplies = [];
    // The extension asks the host for the catalog and for the package while it executes.
    bridge._request = vi.fn(async () => {
      for (const message of [
        { type: 'adapter_catalog', id: 'cat-1' },
        { type: 'adapter_bundle', id: 'bun-1', payload: { name: 'demo', digest: installed.digest, profile: 'public' } },
      ]) {
        WebSocketBridge.prototype._handleAdapterSnapshot.call(bridge, message, {
          send: (text) => hostReplies.push(JSON.parse(text)),
        });
      }
      return { rows: [] };
    });

    await call(bridge);

    expect(builds.count).toBe(1);
    expect(bridge._callCatalogs).toEqual([]);
    expect(hostReplies.map((reply) => [reply.type, reply.ok])).toEqual([
      ['adapter_catalog_result', true],
      ['adapter_bundle_result', true],
    ]);
    expect(hostReplies[1].result.files['extension/commands/list.js']).toBe('first');
  });

  it('does not reuse a snapshot across calls', async () => {
    install('1.0.0', 'first');
    builds.count = 0;
    const bridge = bridgeFixture();
    await call(bridge);
    expect(builds.count).toBe(1);

    const upgraded = install('1.1.0', 'second');
    builds.count = 0;
    let forwarded = null;
    bridge._request = vi.fn(async (request) => { forwarded = request; return { rows: [] }; });
    await call(bridge);

    expect(builds.count).toBe(1);
    expect(forwarded.adapterSnapshot).toMatchObject({ name: 'demo', digest: upgraded.digest });
  });
});
