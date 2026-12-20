import assert from 'node:assert/strict';
import { test } from 'node:test';
import { batchInjectionSources } from '../background/v2-loader.js';
import { createManagedBackgroundRuntime } from '../background/managed-background-runtime.js';

const iife = (id) => `(function () {\n  __webcliRegisterCommand("${id}", async function (params) { return params; });\n})();`;

test('self-contained IIFE sources are concatenated into one script', () => {
  const batched = batchInjectionSources([
    '/* v2 adapter bootstrap */\n(function boot() {})();\n',
    iife('internal'),
    iife('list'),
  ]);
  assert.equal(typeof batched, 'string');
  assert.ok(batched.includes(iife('internal')));
  assert.ok(batched.includes(iife('list')));
  assert.ok(batched.includes('\n;\n'));
});

test('a statement-level directive or declaration keeps the per-file loop', () => {
  for (const source of [
    "'use strict';\n(function () {})();",
    '"use strict";\n(function () {})();',
    'function helper() {}',
    'var shared = 1;',
    '  const value = 1;',
    '',
  ]) {
    assert.equal(batchInjectionSources([iife('a'), source]), null, JSON.stringify(source));
  }
  assert.equal(batchInjectionSources([iife('a'), 42]), null);
  assert.equal(batchInjectionSources([]), '');
});

test('a package with several files is injected in one evaluate', async () => {
  const state = {};
  const sent = [];
  const runtime = createManagedBackgroundRuntime({
    api: fakeApi(state, sent),
    bundle: async () => PACKAGE,
    request: async () => ({}),
    exclusive: (fn) => fn(),
    timeoutMs: 10_000,
  });
  const result = await runtime.execute(PACKAGE.manifest, PACKAGE.manifest.commands[0], {});
  assert.deepEqual(result, { done: true });
  // One evaluate for runtime bootstrap + every package file, one for the invocation.
  assert.equal(sent.length, 2);
  const injected = sent[0];
  assert.ok(injected.includes('__webcliRegisterCommand("internal"'));
  assert.ok(injected.includes('__webcliRegisterCommand("list"'));
  assert.ok(injected.includes('__webcliRegisterCommand("detail"'));
});

test('a package that cannot be batched still runs every file in order', async () => {
  const state = {};
  const sent = [];
  const strictPackage = {
    ...PACKAGE,
    files: {
      'extension/internal/shared.js': "'use strict';\n(function () { window.__order = ['internal']; })();",
      'extension/commands/list.js': iife('list'),
      'extension/commands/detail.js': iife('detail'),
    },
  };
  const runtime = createManagedBackgroundRuntime({
    api: fakeApi(state, sent),
    bundle: async () => strictPackage,
    request: async () => ({}),
    exclusive: (fn) => fn(),
    timeoutMs: 10_000,
  });
  assert.deepEqual(await runtime.execute(strictPackage.manifest, strictPackage.manifest.commands[0], {}), { done: true });
  // runtime init + bootstrap + 3 files + invocation
  assert.equal(sent.length, 6);
});

const PACKAGE = {
  name: 'demo.example.com',
  files: {
    'extension/internal/shared.js': iife('internal'),
    'extension/commands/list.js': iife('list'),
    'extension/commands/detail.js': iife('detail'),
  },
  manifest: {
    name: 'demo.example.com',
    commands: [
      { id: 'list', runtime: 'extension', module: 'extension/commands/list.js', safety: 'read', execution: { type: 'api', runtime: 'background' } },
      { id: 'detail', runtime: 'extension', module: 'extension/commands/detail.js', safety: 'read', execution: { type: 'api', runtime: 'background' } },
    ],
  },
};

function fakeApi(state, sent = []) {
  return {
    runtime: {
      id: 'test-extension-id',
      getURL: (path) => `chrome-extension://test-extension-id/${path}`,
      getContexts: async () => [],
    },
    offscreen: {
      createDocument: async ({ url }) => { state.url = url; },
      closeDocument: async () => {},
    },
    debugger: {
      getTargets: async () => (state.url ? [{ id: 'target-1', url: state.url }] : []),
      attach: async () => {},
      detach: async () => {},
      sendCommand: async (_target, _method, params) => {
        sent.push(String(params?.expression || ''));
        if (String(params?.expression || '').includes('__weworkerManagedInvoke')) {
          return { result: { value: { ok: true, result: { done: true } } } };
        }
        return { result: { value: undefined } };
      },
    },
  };
}
