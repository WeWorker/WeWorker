import { randomUUID } from 'node:crypto';
import { fingerprint, businessDigest } from './call-identity.js';
import { businessArgs, businessSchema } from './business-args.js';
import { normalizeHostArguments } from './host-cli-arguments.js';
import { createHostRuntime } from './host-runtime.js';
import { sanitizeToolOutput } from './tool-output.js';

export const failure = code => Object.assign(new Error(code === 'OUTCOME_UNKNOWN'
  ? 'Check the target before continuing. The operation was not retried.'
  : 'Tool request could not be completed.'), { code });
const deny = code => { throw failure(code); };
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const idPattern = /^[A-Za-z0-9_-]{1,96}$/;
// The colon deliberately keeps this outside the external registration namespace.
export const DESKTOP_CHAT = 'desktop:chat';
export function toolIdentity(tool) {
  const { id, version, source, digest, profile, safety, runner, auth, schema } = tool;
  return fingerprint({ id, version, source, digest, profile, safety, runner, auth, schema });
}

function validate(value, schema = {}, depth = 0) {
  if (depth > 32) deny('INVALID_ARGS');
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) deny('INVALID_ARGS');
  if (typeof value === 'number' && (value < schema.minimum || value > schema.maximum)) deny('INVALID_ARGS');
  if (typeof value === 'string' && (value.length < schema.minLength || value.length > schema.maxLength)) deny('INVALID_ARGS');
  if (Array.isArray(value)) {
    if (value.length < schema.minItems || value.length > schema.maxItems) deny('INVALID_ARGS');
    for (const item of value) validate(item, schema.items, depth + 1);
  } else if (plain(value)) {
    for (const key of schema.required || []) if (!Object.hasOwn(value, key)) deny('INVALID_ARGS');
    for (const [key, item] of Object.entries(value)) {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) deny('INVALID_ARGS');
      const known = Object.hasOwn(schema.properties || {}, key);
      if (!known && schema.additionalProperties === false && !(depth === 0 && key === 'dry-run')) deny('INVALID_ARGS');
      validate(item, known ? schema.properties[key] : undefined, depth + 1);
    }
  }
}

export function prepareArguments(args, schema) {
  if (!plain(args) || Buffer.byteLength(JSON.stringify(args)) > 65536) deny('INVALID_ARGS');
  const clean = businessSchema(schema);
  const normalized = normalizeHostArguments(businessArgs(args), clean);
  validate(normalized, clean);
  return createHostRuntime('', '').validateArgs(normalized, clean);
}

export function resultStatus(result) {
  if (result?.partial === true || result?.complete === false) return 'partial';
  if (result?.ok === false || result?.success === false || result?.error) return 'failed';
  const list = [result, result?.items, result?.rows, result?.data].find(Array.isArray);
  return list?.length === 0 ? 'empty' : 'ok';
}

// An application binds the principal once. Request data has no route to
// registration, account selection, credential creation or write approval.
export function createToolSession({ snapshot, agentId, accountId, sessionId = randomUUID(),
  authorizeWrite, reserveWrite, timeoutMs = 45000, clock = Date.now, signal, audit }) {
  if ((agentId !== DESKTOP_CHAT && !(typeof agentId === 'string' && idPattern.test(agentId)))
    || ![accountId, sessionId].every(x => typeof x === 'string' && idPattern.test(x))) deny('INVALID_CALLER');
  const writes = new Set();
  const record = (id, status) => { try { audit?.(id, status); } catch { /* Ignore diagnostics failure. */ } };
  const visible = () => {
    signal?.throwIfAborted();
    const { tools, grants, revision } = snapshot();
    const authorized = new Map();
    for (const grant of grants) {
      if (grant.agentId !== agentId || grant.accountId !== accountId || !(Date.parse(grant.expiresAt) > clock())) continue;
      const tool = tools.find(item => item.id === grant.toolId);
      if (!tool?.enabled || !tool.available || tool.safety !== grant.safety || !['write','read'].includes(tool.safety)
          || toolIdentity(tool) !== grant.identity) continue;
      const ref = fingerprint({ agentId, accountId, sessionId, revision, grantId: grant.id, identity: grant.identity, expiresAt: grant.expiresAt });
      authorized.set(tool.id, { tool, ref, grant });
    }
    return authorized;
  };
  const select = ({ id, ref }) => {
    const row = visible().get(id);
    if (!row) deny('TOOL_UNAVAILABLE');
    if (row.ref !== ref) deny('REDISCOVER_REQUIRED');
    return row;
  };
  const brief = ({ tool, ref }) => ({
    id: tool.id, ref, description: tool.description, safety: tool.safety, version: tool.version,
    runner: tool.runner, auth: tool.auth, needsPage: tool.needsPage, needsBrowserSession: tool.needsBrowserSession,
  });
  const session = Object.freeze({
    search({ query = '', offset = 0, limit = 10 } = {}) {
      if (typeof query !== 'string' || query.length > 200 || !Number.isSafeInteger(offset) || offset < 0
        || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) deny('INVALID_ARGS');
      const words = query.toLowerCase().trim().split(/\s+/);
      const rows = [...visible().values()].filter(({ tool }) => {
        const text = [tool.id, tool.description, ...(tool.aliases || [])].join(' ').toLowerCase();
        return words.every(word => text.includes(word));
      });
      return { items: rows.slice(offset, offset + limit).map(brief), total: rows.length,
        next: offset + limit < rows.length ? offset + limit : null };
    },
    describe(input) {
      const item = select(input);
      return { ...brief(item), schema: structuredClone(businessSchema(item.tool.schema)), source: item.tool.source,
        siteValidation: 'unverified', platform: process.platform, output: item.tool.output || 'json' };
    },
    authStatus(input) {
      const { tool, grant } = select(input);
      return { authorized: true, auth: tool.auth, expiresAt: grant.expiresAt, verified: false };
    },
    // The compatibility call has no reference argument. Resolve it only
    // inside the authenticated session, pinned to the caller's catalog.
    async readProvider({ id, digest, profile, args }, cancel) {
      const row = visible().get(id);
      if (!row || row.tool.runner !== 'provider' || row.tool.needsBrowserSession
          || row.tool.safety !== 'read' || !row.tool.accountRequired) deny('TOOL_UNAVAILABLE');
      if (row.tool.digest !== digest || row.tool.profile !== profile) deny('REDISCOVER_REQUIRED');
      return (await session.call({ id, ref: row.ref, args }, cancel)).data;
    },
    async call(input, cancel) {
      const { id, ref, requestId, args = {} } = input;
      const { tool, grant } = select({ id, ref });
      const original = prepareArguments(structuredClone(args), tool.schema);
      const digest = businessDigest(original);
      const write = tool.safety === 'write';
      const controller = new AbortController();
      const abort = () => controller.abort(failure('CANCELLED'));
      const signals = [signal, cancel].filter(Boolean);
      if (signals.some(s => s.aborted)) deny('CANCELLED');
      for (const s of signals) s.addEventListener('abort', abort, { once: true });
      const deadline = Number.isSafeInteger(input.timeoutMs) && input.timeoutMs > 0
        ? Math.min(input.timeoutMs, timeoutMs) : timeoutMs;
      const timer = setTimeout(() => controller.abort(failure('TIMEOUT')), deadline);
      let dispatched = false;
      const check = () => {
        controller.signal.throwIfAborted();
        select({ id, ref });
        if (businessDigest(original) !== digest) deny('ARGUMENTS_CHANGED');
      };
      const markWriteDispatched = () => {
        check();
        if (!write || dispatched) deny('ALREADY_DISPATCHED');
        dispatched = true;
      };
      const run = async () => {
        if (write) {
          if (typeof requestId !== 'string' || !idPattern.test(requestId) || !authorizeWrite) deny('WRITE_NOT_AUTHORIZED');
          if (writes.has(requestId)) deny('ALREADY_DISPATCHED');
          writes.add(requestId);
          if (await authorizeWrite({ id, accountId, requestId, argsDigest: digest, args: structuredClone(original) }, controller.signal) !== true)
            deny('WRITE_NOT_AUTHORIZED');
          check();
          reserveWrite?.({ agentId, accountId, requestId, digest, id });
        }
        check();
        return tool.invoke({ args: original, signal: controller.signal, accountId, sessionId,
          check, markWriteDispatched: write ? markWriteDispatched : undefined });
      };
      try {
        const cancelled = new Promise((_, reject) => controller.signal.addEventListener('abort',
          () => reject(controller.signal.reason), { once: true }));
        const data = sanitizeToolOutput(await Promise.race([run(), cancelled]), { sessionId });
        check();
        if (write && !dispatched) deny('OUTCOME_UNKNOWN');
        const status = resultStatus(data);
        record(grant.id, status);
        return { id, source: tool.source, version: tool.version, status, data };
      } catch (error) {
        const code = dispatched ? 'OUTCOME_UNKNOWN' : error?.code;
        // Rejecting a duplicate is not a new business result. In particular,
        // do not replace an uncertain dispatch with an apparent failure.
        if (code !== 'ALREADY_DISPATCHED') record(grant.id, code === 'OUTCOME_UNKNOWN' ? 'unknown' : 'failed');
        throw failure(/^(?:TOOL_UNAVAILABLE|REDISCOVER_REQUIRED|WRITE_NOT_AUTHORIZED|ALREADY_DISPATCHED|TIMEOUT|CANCELLED|OUTCOME_UNKNOWN|AUTH_REQUIRED|HOST_CLI_[A-Z_]+)$/.test(code) ? code : 'TOOL_FAILED');
      } finally {
        clearTimeout(timer);
        for (const s of signals) s.removeEventListener('abort', abort);
      }
    },
  });
  return session;
}
