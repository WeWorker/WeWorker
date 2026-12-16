import { createPublicKey, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync, mkdirSync, openSync, closeSync, fsyncSync, writeFileSync } from 'node:fs';
import { resolveAdapterPaths } from './paths.js';
import { assertManagedFile } from './adapter-package-files.js';
import { withAdapterStoreLock, writeManagedJson } from './adapter-state.js';
import { buildAdapterCatalog } from './adapter-catalog.js';
import { resolveAdapterCall } from './adapter-host.js';
import { describeHostCli, executeHostCli } from './host-cli-provider.js';
import { usesBackgroundExecution } from './conditional-execution.js';
import { DESKTOP_CHAT, createToolSession, failure, prepareArguments, resultStatus, toolIdentity } from './tool-session.js';
import { fingerprint } from './call-identity.js';

const file = 'tool-access.json';
const fail = code => { throw failure(code); };
const safeId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,96}$/.test(id);
function read(paths) {
  const location = assertManagedFile(paths.stateDir, file);
  if (!existsSync(location)) return { version: 1, serial: 0, disabled: [], agents: [], accounts: [], grants: [], versions: {} };
  if (!statSync(location).isFile() || statSync(location).size > 4 * 1024 * 1024) fail('INVALID_POLICY');
  const policy = JSON.parse(readFileSync(location, 'utf8'));
  if (policy.version !== 1 || !Number.isSafeInteger(policy.serial)
    || !['agents','accounts','disabled','grants'].every(key => Array.isArray(policy[key]))) fail('INVALID_POLICY');
  return policy;
}

export function assertToolEnabled(id) {
  if (read(resolveAdapterPaths()).disabled.includes(id)) fail('TOOL_DISABLED');
}

export function planTool(adapter, command, args = {}) {
  const official = adapter.source === 'builtin' ? describeHostCli(adapter.name, command.id) : null;
  if (official && (official.digest !== adapter.digest || official.safety !== command.safety)) fail('PROVIDER_CONTENT_CHANGED');
  if (official) return { ...official, runner: 'provider' };
  const http = command.runtime === 'http';
  const toolkit = command.runtime === 'wewright';
  const session = http ? !!command.http?.cookies : true;
  return { runner: toolkit ? 'toolkit' : http ? 'http' : usesBackgroundExecution(command, args) ? 'background' : 'page',
    auth: http && !session ? (command.http?.auth ? 'http' : 'none') : 'browser',
    needsBrowserSession: session, needsPage: !http && !usesBackgroundExecution(command, args), accountRequired: session,
    loginRequired: http ? session || !!command.http?.auth : adapter.manifest?.requires_auth !== false };
}

export async function runOfficial(match, args, { signal, accountId, credentials, markWriteDispatched, check } = {}) {
  const { command, adapter, snapshot } = match;
  const plan = planTool(adapter, command, args);
  if (plan.runner !== 'provider' || !usesBackgroundExecution(command, args)) fail('HOST_CLI_UNAVAILABLE');
  if (plan.needsBrowserSession && !credentials) fail('AUTH_REQUIRED');
  if (plan.accountRequired && !accountId && !credentials) fail('HOST_CLI_CONNECTION_REQUIRED');
  if (command.safety === 'write' && !markWriteDispatched) fail('WRITE_NOT_AUTHORIZED');
  const id = adapter.name + '.' + command.id;
  const input = prepareArguments(args, command.schema);
  const active = () => {
    check?.();
    signal?.throwIfAborted();
    assertToolEnabled(id);
    const latest = resolveAdapterCall(id);
    if (latest?.adapter.source !== 'builtin' || latest.snapshot.profile !== snapshot.profile
      || latest.snapshot.digest !== snapshot.digest || latest.command.safety !== command.safety) fail('REDISCOVER_REQUIRED');
  };
  active();
  let dispatched = false;
  try {
    const output = await executeHostCli({
      adapter: Object.freeze({ ...snapshot }), command: Object.freeze({ id: command.id, safety: command.safety }),
      args: input, accountId, credentials, allowCredentialCreation: false, signal: signal ?? AbortSignal.timeout(55000),
      markWriteDispatched: command.safety === 'write' ? () => {
        active();
        if (dispatched) fail('ALREADY_DISPATCHED');
        markWriteDispatched();
        dispatched = true;
      } : undefined,
    });
    if (command.safety === 'write' && !dispatched) fail('OUTCOME_UNKNOWN');
    active();
    return output;
  } catch (error) {
    if (dispatched) fail('OUTCOME_UNKNOWN');
    throw error;
  }
}

function snapshot(policy, host = {}) {
  const catalog = buildAdapterCatalog();
  if (catalog.diagnostics.some(item => !item.name && !item.names)) fail('ADAPTER_CATALOG_UNAVAILABLE');
  const tools = [];
  for (const adapter of catalog.effective) for (const command of adapter.commands) {
    if (!['read','write'].includes(command.safety)) continue;
    const id = adapter.name + '.' + command.id;
    let plan;
    try { plan = planTool(adapter, command); }
    catch { plan = { runner: 'blocked', auth: 'unknown' }; }
    const direct = plan.runner === 'provider' && !plan.needsBrowserSession;
    const http = plan.runner === 'http' && !plan.needsBrowserSession && plan.auth === 'none' && command.safety === 'read';
    const available = plan.runner !== 'blocked' && (direct || http || !!host.invokeBound || host.desktop === true);
    const enabled = !policy.disabled.includes(id);
    const tool = { ...plan, id, version: plan.version || adapter.manifest.version || '0', source: plan.provider || adapter.source,
      profile: catalog.profile, digest: adapter.digest, schema: command.schema || {}, aliases: command.aliases || [],
      title: command.title || command.id, description: command.description || '', enabled, available, safety: command.safety,
      previousVersion: policy.versions[id],
      reason: !available ? (plan.runner === 'blocked' ? '版本不兼容' : '当前环境无法运行此工具') : undefined,
      canPreview: direct && plan.auth === 'none' && command.safety === 'read' && !command.schema?.required?.length,
      canGrantDesktop: direct && plan.accountRequired === true && command.safety === 'read',
      async invoke(context) {
        const match = resolveAdapterCall(id);
        if (match?.snapshot.digest !== adapter.digest || match.snapshot.profile !== catalog.profile
          || match.adapter.source !== adapter.source) fail('REDISCOVER_REQUIRED');
        context.check();
        if (direct) return runOfficial(match, context.args, { ...context, accountId: boundAccount(policy, context.accountId) });
        if (http) {
          const { runHttpTool } = await import('./http-runner.js');
          context.check();
          const completed = await runHttpTool(match, context.args, { signal: context.signal });
          if (completed.exitCode) fail('TOOL_FAILED');
          return completed.result;
        }
        if (!host.invokeBound) fail('TOOL_UNAVAILABLE');
        return host.invokeBound({ ...context, id, plan: planTool(adapter, command, context.args), snapshot: match.snapshot });
      } };
    tools.push(tool);
  }
  const revision = fingerprint([policy.serial, tools.map(toolIdentity)]);
  return { revision, tools, grants: policy.grants };
}
function boundAccount(policy, id) {
  if (id === 'local') return undefined;
  const account = policy.accounts.find(account => account.id === id);
  if (!account) fail('ACCOUNT_UNAVAILABLE');
  return account.subject;
}
function view(policy) {
  const { tools, revision } = snapshot(policy, { desktop: true });
  const agents = policy.agents.map(({ id, name }) => ({ id, name }));
  const accounts = [{ id: 'local', label: '本机免登录工具' }, ...policy.accounts.map(({ id, label }) => ({ id, label }))];
  return { revision, agents, accounts,
    tools: tools.map(({ id, title, description, source, version, previousVersion, safety, enabled, available, reason, canPreview, accountRequired, loginRequired, canGrantDesktop }) =>
      ({ id, title, description, source, version, previousVersion, safety, enabled, available, reason, canPreview, accountRequired, loginRequired, canGrantDesktop })),
    grants: policy.grants.filter(grant => tools.some(tool => tool.id === grant.toolId && grant.identity === toolIdentity(tool)))
      .map(({ identity, ...grant }) => grant) };
}
export async function readToolCenter() { return view(read(resolveAdapterPaths())); }

function mutate(update) {
  const paths = resolveAdapterPaths();
  return withAdapterStoreLock(paths, () => {
    const policy = read(paths);
    update(policy);
    policy.serial++;
    writeManagedJson(paths.stateDir, file, policy);
    return view(policy);
  });
}

function addAccount(policy, account) {
  if (!safeId(account?.id) || account.id === 'local' || typeof account.subject !== 'string' || !account.subject.trim()
      || account.subject.length > 256 || policy.accounts.some(a => a.id === account.id)) fail('INVALID_ACCOUNT');
  policy.accounts.push({ id: account.id, subject: account.subject, label: '账号 ••••' + account.id.slice(-4) });
}
// Host SDK only. Pin a previously verified account without enrolling an external
// agent or creating, reading or rotating credentials.
export function registerToolAccount(account) {
  return mutate(policy => addAccount(policy, account));
}

// Host SDK only. A public verification key cannot sign a session. The account
// subject stays in the trusted store, separate from the label sent to the UI.
export function registerToolAgent({ id, name, publicKey, account }) {
  if (!safeId(id) || !name || typeof name !== 'string' || name.length > 120
    || createPublicKey(publicKey).asymmetricKeyType !== 'ed25519') fail('INVALID_CALLER');
  return mutate(policy => {
    if (policy.agents.some(a => a.id === id)) fail('ALREADY_REGISTERED');
    policy.agents.push({ id, name, publicKey: createPublicKey(publicKey).export({ type: 'spki', format: 'pem' }) });
    if (account) addAccount(policy, account);
  });
}
export async function changeToolCenter(input) {
  return mutate(policy => {
    const { revision, tools } = snapshot(policy, { desktop: true });
    if (input.revision !== revision) fail('REDISCOVER_REQUIRED');
    if (input.action === 'revoke') {
      const before = policy.grants.length;
      policy.grants = policy.grants.filter(g => g.id !== input.grantId);
      if (policy.grants.length === before) fail('INVALID_GRANT');
      return;
    }
    const tool = tools.find(t => t.id === input.toolId);
    if (!tool) fail('TOOL_UNAVAILABLE');
    policy.versions[tool.id] = tool.version;
    if (input.action === 'disable' || input.action === 'enable') {
      policy.disabled = policy.disabled.filter(id => id !== tool.id);
      if (input.action === 'disable') {
        policy.disabled.push(tool.id);
        policy.grants = policy.grants.filter(g => g.toolId !== tool.id);
      }
      return;
    }
    const { agentId, accountId, safety, expiresAt } = input;
    const chat = agentId === DESKTOP_CHAT;
    if (input.action !== 'grant' || !tool.available || !tool.enabled || tool.safety !== safety
        || !(chat ? tool.canGrantDesktop : policy.agents.some(a => a.id === agentId)) || (tool.accountRequired && accountId === 'local')
        || !(Date.parse(expiresAt) > Date.now())) fail('INVALID_GRANT');
    boundAccount(policy, accountId);
    if (chat && policy.grants.some(g => g.agentId === DESKTOP_CHAT && g.toolId === tool.id && g.accountId !== accountId
      && g.identity === toolIdentity(tool) && Date.parse(g.expiresAt) > Date.now())) fail('INVALID_GRANT');
    policy.grants = policy.grants.filter(g => !(g.toolId === tool.id && g.agentId === agentId && g.accountId === accountId));
    policy.grants.push({ id: randomUUID(), toolId: tool.id, agentId, accountId, safety, expiresAt, identity: toolIdentity(tool) });
  });
}

export async function previewTool({ revision, toolId, accountId }) {
  const policy = read(resolveAdapterPaths());
  const current = snapshot(policy);
  if (revision !== current.revision) fail('REDISCOVER_REQUIRED');
  const tool = current.tools.find(t => t.id === toolId);
  if (!tool?.canPreview || !tool.enabled || !tool.available) fail('TOOL_UNAVAILABLE');
  const result = await tool.invoke({ args: {}, signal: AbortSignal.timeout(15000), accountId,
    check: () => assertToolEnabled(toolId) });
  return { status: resultStatus(result), ...(Array.isArray(result) ? { count: result.length } : {}) };
}

// A durable, exclusive claim is made before dispatch. Even an interrupted
// process cannot authorize a second execution for the same request.
function claimWrite(paths, { agentId, accountId, requestId, digest, id }) {
  const name = 'request-' + fingerprint([agentId, accountId, requestId]) + '.json';
  const dir = assertManagedFile(paths.stateDir, 'approved-writes');
  mkdirSync(dir, { recursive: true });
  const target = assertManagedFile(dir, name);
  let fd;
  try { fd = openSync(target, 'wx', 0o600); }
  catch (error) { fail(error.code === 'EEXIST' ? 'ALREADY_DISPATCHED' : 'POLICY_UNAVAILABLE'); }
  try {
    writeFileSync(fd, JSON.stringify({ tool: id, digest, approvedAt: new Date().toISOString() }));
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function recordCategory(paths, grantId, category) {
  try {
    withAdapterStoreLock(paths, () => {
      const policy = read(paths);
      const grant = policy.grants.find(row => row.id === grantId);
      if (!grant || grant.lastResult === category) return;
      grant.lastResult = category;
      writeManagedJson(paths.stateDir, file, policy);
    });
  } catch { /* Audit contention cannot change or replay a business result. */ }
}

// Called only by the approved desktop turn. No account, principal or provider
// path comes from model input. A policy change invalidates the pending read.
export async function readDesktopProvider({ toolId, revision, args, signal }) {
  const paths = resolveAdapterPaths();
  const current = () => {
    const state = snapshot(read(paths));
    if (revision !== state.revision) fail('REDISCOVER_REQUIRED');
    return state;
  };
  const { tools, grants } = current();
  const tool = tools.find(t => t.id === toolId);
  if (!tool?.enabled || !tool.available || !tool.canGrantDesktop) fail('TOOL_UNAVAILABLE');
  const allowed = grants.filter(g => g.agentId === DESKTOP_CHAT && g.toolId === toolId && g.safety === 'read'
    && g.identity === toolIdentity(tool) && Date.parse(g.expiresAt) > Date.now());
  if (allowed.length !== 1 || allowed[0].accountId === 'local') fail('HOST_CLI_CONNECTION_REQUIRED');
  const session = createToolSession({ agentId: DESKTOP_CHAT, accountId: allowed[0].accountId,
    signal, snapshot: current, audit: (id, category) => recordCategory(paths, id, category) });
  return session.readProvider({ id: toolId, profile: tool.profile, digest: tool.digest, args });
}

export function openToolSession({ agentId, accountId, sessionId, host, ...options }) {
  if (agentId === DESKTOP_CHAT) fail('INVALID_CALLER');
  const paths = resolveAdapterPaths();
  return createToolSession({ ...options, agentId, accountId, sessionId,
    reserveWrite: request => claimWrite(paths, request),
    audit: (id, category) => { recordCategory(paths, id, category); options.audit?.(id, category); },
    snapshot: () => snapshot(read(paths), host) });
}

export function agentVerificationKey(id) {
  if (!safeId(id)) return undefined;
  return read(resolveAdapterPaths()).agents.find(agent => agent.id === id)?.publicKey;
}
