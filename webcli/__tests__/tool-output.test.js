import { expect, test } from 'vitest';
import { sanitizeToolOutput } from '../tool-output.js';
import { createToolSession, toolIdentity } from '../tool-session.js';
import { invokeAgent } from '../agent-transport.js';

test('protects model results, errors and header pairs without modifying provider data', () => {
  const env = { WEBCLI_HOST_TOKEN: 'example-host-credential', WEBCLI_MODE_TOKEN: 'example-mode-credential',
    WEBCLI_TARGET_TOKEN: 'example-target-credential' };
  const data = {
    headers: { 'Set-Cookie': ['example-cookie'], authorization: 'example-auth', 'X-API-Key': 'example-client' },
    pairs: [{ name: 'x-csrf-token', value: 'example-csrf' }, { name: 'Content-Type', value: 'text/plain' }],
    nested: [{ accessToken: 'example-access', session_id: 'example-session', password: 'example-password' }],
    error: 'Failed for Bearer example-other at C:\\Users\\Example\\private\\input.txt',
    stderr: 'Authorization: Basic Zm9vOmJhcg==\nCookie: sid=example-cookie',
    message: 'Access /Users/Example/private/report.txt',
    url: 'https://example.com/items?api_key=example-api&pageToken=0012',
    body: JSON.stringify({ id: '009', apiKey: 'example-escaped"value' }),
    [env.WEBCLI_HOST_TOKEN]: [env.WEBCLI_MODE_TOKEN, env.WEBCLI_TARGET_TOKEN],
  };
  const initial = structuredClone(data);
  const safe = sanitizeToolOutput(data, { env });
  expect(JSON.stringify(safe)).not.toMatch(/example-|private|Zm9vOmJhcg|escaped/i);
  expect(safe.pairs[1]).toEqual(data.pairs[1]);
  expect(safe.url).toBe('https://example.com/items?api_key=[REDACTED]&pageToken=0012');
  expect(JSON.parse(safe.body)).toEqual({ id: '009', apiKey: '[REDACTED]' });
  expect(data).toEqual(initial);
});

test('preserves normal pagination, business IDs, nested values, file names and public URLs', () => {
  const data = { page: 2, more: false, rows: [{ id: '0009', title: 'Basic setup', count: 0, missing: null }],
    nextPageToken: 'next-page', next_token: 'next', tokenCount: 4, tokenUsage: 0,
    cookieCount: 0, cookie: '', cookies: [], authorizationRequired: true, session: 'task-name', password: null,
    url: 'https://example.com/home/guide?nextToken=123', filename: 'notes.txt' };
  expect(sanitizeToolOutput(data, { env: {} })).toStrictEqual(data);
});

test('SDK and Agent transports share redaction before serializing model-visible output', async () => {
  const principal = { agentId: 'example', accountId: 'local', sessionId: 'example-ephemeral-session' };
  const tool = { id: 'example.read', enabled: true, available: true, version: '1', digest: 'a'.repeat(64),
    source: 'fixture', runner: 'provider', profile: 'example', auth: 'none', safety: 'read', schema: { type: 'object' },
    invoke: ({ sessionId }) => ({ items: [{ id: '0042', authorization: 'example-auth' }], note: 'private: ' + sessionId }) };
  const grant = { ...principal, id: 'grant', toolId: tool.id, identity: toolIdentity(tool), safety: 'read',
    expiresAt: new Date(Date.now() + 60000).toISOString() };
  const sdk = createToolSession({ ...principal, snapshot: () => ({ revision: '1', tools: [tool], grants: [grant] }) });
  const { id, ref } = sdk.search().items[0];
  const input = { id, ref, args: {} };
  const actual = await sdk.call(input);
  expect(actual.data).toEqual({ items: [{ id: '0042', authorization: '[REDACTED]' }], note: 'private: [REDACTED]' });
  expect(await invokeAgent(sdk, 'call_tool', input)).toStrictEqual(actual);
});
