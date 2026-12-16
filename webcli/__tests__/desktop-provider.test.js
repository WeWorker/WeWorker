import { expect, it, vi, afterEach } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changeToolCenter, readToolCenter, openToolSession, readDesktopProvider,
  registerToolAccount, registerToolAgent } from '../tool-center.js';
import { executeHostCli } from '../host-cli-provider.js';

const { adapter, match } = vi.hoisted(() => {
  const adapter = { name: 'example.com', source: 'builtin', digest: 'a'.repeat(64), manifest: { version: '1' },
    commands: ['list', 'save', 'browser'].map(id => ({ id, safety: id === 'save' ? 'write' : 'read',
      schema: { type: 'object', properties: { record: { type: 'string' } }, additionalProperties: false },
      execution: { type: 'api', runtime: 'background' } })) };
  return { adapter, match: { adapter, command: adapter.commands[0], snapshot: { profile: 'public', digest: adapter.digest } } };
});
vi.mock('../adapter-catalog.js', () => ({
  buildAdapterCatalog: () => ({ effective: [adapter], profile: 'public', diagnostics: [] }),
}));
vi.mock('../adapter-host.js', () => ({ resolveAdapterCall: () => match }));
vi.mock('../host-cli-provider.js', () => ({
  describeHostCli: (_, id) => ({ safety: id === 'save' ? 'write' : 'read', accountRequired: true,
    auth: 'official-session', needsBrowserSession: id === 'browser', digest: adapter.digest }),
  executeHostCli: vi.fn(async () => ({ id: '0042', apiKey: 'fixture-secret' })),
}));

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });
const target = 'example.com.list';
const chat = 'desktop:chat';
const change = async input => changeToolCenter({ ...input, revision: (await readToolCenter()).revision });
const grant = (patch = {}) => change({ action: 'grant', agentId: chat, accountId: 'alpha', toolId: target,
  safety: 'read', expiresAt: new Date(Date.now() + 60000).toISOString(), ...patch });
const req = async () => ({ toolId: target, args: { record: '0042' }, revision: (await readToolCenter()).revision });

it('requires separate explicit desktop grants and never inherits a signing agent or an account argument', async () => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-read-'));
  vi.stubEnv('WEWORKER_ADAPTER_DATA_DIR', root);
  vi.stubEnv('WEWORKER_USER_ADAPTERS_DIR', join(root, 'user'));
  vi.stubEnv('WEBCLI_ADAPTERS_DIR', join(root, 'user'));
  vi.stubEnv('WEWORKER_BUILD_PROFILE', 'public');
  registerToolAccount({ id: 'alpha', subject: 'fixture-subject-A' });
  const view = registerToolAccount({ id: 'beta', subject: 'fixture-subject-B' });
  expect(JSON.stringify(view)).not.toContain('fixture-subject');
  const { publicKey } = generateKeyPairSync('ed25519');
  const caller = { name: 'Fixture', publicKey: publicKey.export({ type: 'spki', format: 'pem' }) };
  expect(() => registerToolAgent({ ...caller, id: chat })).toThrow();
  expect(() => openToolSession({ agentId: chat, accountId: 'alpha' })).toThrow();
  registerToolAgent({ ...caller, id: 'outside' });
  await grant({ agentId: 'outside' });
  await expect(readDesktopProvider(await req())).rejects.toMatchObject({ code: 'HOST_CLI_CONNECTION_REQUIRED' });
  for (const patch of [{ accountId: 'local' }, { toolId: 'example.com.save', safety: 'write' },
    { toolId: 'example.com.browser' }]) await expect(grant(patch)).rejects.toMatchObject({ code: 'INVALID_GRANT' });
  const { grants } = await grant();
  await expect(grant({ accountId: 'beta' })).rejects.toMatchObject({ code: 'INVALID_GRANT' });
  const bound = await req();
  await expect(readDesktopProvider({ ...bound, args: { accountId: 'beta' } })).rejects.toThrow();
  expect(executeHostCli).not.toHaveBeenCalled();
  expect(await readDesktopProvider({ ...bound, accountId: 'beta' })).toEqual({ id: '0042', apiKey: '[REDACTED]' });
  expect(executeHostCli).toHaveBeenCalledWith(expect.objectContaining({
    accountId: 'fixture-subject-A', allowCredentialCreation: false, args: { record: '0042' },
  }));
  const revoke = () => change({ action: 'revoke', grantId: grants.find(g => g.agentId === chat).id });
  executeHostCli.mockImplementationOnce(async () => { await revoke(); return { id: 'late' }; });
  await expect(readDesktopProvider(bound)).rejects.toMatchObject({ code: 'REDISCOVER_REQUIRED' });
  await expect(readDesktopProvider(await req())).rejects.toMatchObject({ code: 'HOST_CLI_CONNECTION_REQUIRED' });
  await grant({ accountId: 'beta' });
  await expect(readDesktopProvider(bound)).rejects.toMatchObject({ code: 'REDISCOVER_REQUIRED' });
  expect(executeHostCli).toHaveBeenCalledTimes(2);
});
