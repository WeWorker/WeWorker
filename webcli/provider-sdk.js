import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { normalizeHostArguments } from './host-cli-arguments.js';

const error = code => Object.assign(new Error('Official tool request could not be completed.'), { code });
const invalid = () => { throw error('HOST_CLI_INVALID_ARGUMENT'); };
const field = /^[a-zA-Z][a-zA-Z0-9_-]{0,100}$/;
const token = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/;
const digest = /^[a-f0-9]{64}$/;
const plain = value => value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const safeField = name => typeof name === 'string' && field.test(name) && !Object.hasOwn(Object.prototype, name);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Offline tooling only. A parser supplies normalized metadata, never executable
// code, from a vetted command tree. Review pins the exact parser output.
export function inventoryProvider({ provider, version, commands }, approvals = {}) {
  if (typeof provider !== 'string' || !token.test(provider) || !/^\d+\.\d+\.\d+([+-][\w.-]+)?$/.test(version)
      || !Array.isArray(commands) || commands.length > 4096) invalid();
  const names = new Set();
  const rows = commands.map(raw => {
    const { path, description = '', options = [], positionals = [], aliases = [] } = raw;
    if (!Array.isArray(path) || !path.length || path.length > 8 || path.some(x => typeof x !== 'string' || !token.test(x))
        || !Array.isArray(options) || !Array.isArray(positionals) || options.length + positionals.length > 256) invalid();
    const id = raw.id || 'cli-' + path.join('-');
    if (!safeField(id) || !Array.isArray(aliases)) invalid();
    for (const name of [id, ...aliases]) {
      if (!safeField(name) || names.has(name)) invalid();
      names.add(name);
    }
    const properties = {}, bindings = {}, required = [], flags = new Set();
    const add = (parameter, positional) => {
      const { name, schema, flag } = parameter;
      if (!safeField(name) || Object.hasOwn(properties, name) || !plain(schema)
          || !['string', 'integer', 'number', 'boolean', 'object', 'array'].includes(schema.type)) invalid();
      if (!positional && (!/^--[a-zA-Z][\w-]*$/.test(flag) || flags.has(flag))) invalid();
      if (!positional) flags.add(flag);
      properties[name] = structuredClone(schema);
      bindings[name] = positional ? null : flag;
      if (parameter.required) required.push(name);
    };
    positionals.forEach(p => add(p, true));
    options.forEach(p => add(p, false));
    const schema = { type: 'object', properties, required, additionalProperties: false };
    const command = { id, path, aliases, description, schema, bindings };
    const fingerprint = sha256(JSON.stringify({ provider, version, command }));
    const approval = Object.hasOwn(approvals, id) ? approvals[id] : null;
    const safety = approval?.fingerprint === fingerprint && ['read', 'write', 'management'].includes(approval.safety)
      ? approval.safety : 'disabled';
    return { ...structuredClone(command), fingerprint, safety };
  });
  return { provider, version, commands: rows.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) };
}

export function diffProvider(previous, next) {
  const before = new Map(previous.commands.map(row => [row.id, row]));
  const after = new Map(next.commands.map(row => [row.id, row]));
  const added = [], removed = [], changed = [];
  for (const [id, row] of after) {
    if (!before.has(id)) { added.push(id); continue; }
    const fields = ['path', 'aliases', 'schema', 'bindings', 'safety', 'auth', 'description']
      .filter(key => JSON.stringify(before.get(id)[key]) !== JSON.stringify(row[key]));
    if (fields.length) changed.push({ id, fields });
  }
  for (const id of before.keys()) if (!after.has(id)) removed.push(id);
  return { from: previous.version, to: next.version, added, removed, changed };
}

// For approved, simple JSON CLI contracts. Providers with bespoke argument
// rules keep their own planners. Files require a separate host grant and snapshot.
export function bindProviderArguments(command, args) {
  if (!['read', 'write'].includes(command?.safety) || !plain(args)) invalid();
  const { schema, bindings } = command;
  const input = normalizeHostArguments(args, schema);
  if (Object.keys(input).some(key => !Object.hasOwn(bindings, key))
      || schema.required.some(key => !Object.hasOwn(input, key))) invalid();
  const argv = [...command.path];
  let skippedPositional = false;
  for (const [key, flag] of Object.entries(bindings)) {
    const def = schema.properties[key];
    if (!Object.hasOwn(input, key)) {
      if (!flag) skippedPositional = true;
      continue;
    }
    const value = input[key];
    if ((def.enum && !def.enum.includes(value)) || value < def.minimum || value > def.maximum) invalid();
    if (typeof value === 'boolean' && flag) {
      if (value) argv.push(flag);
      continue;
    }
    const items = Array.isArray(value) ? value : [value];
    if (!items.length || items.length > 128) invalid();
    for (const item of items) {
      if (Array.isArray(value) && def.items?.enum && !def.items.enum.includes(item)) invalid();
      const string = typeof item === 'object' ? JSON.stringify(item) : String(item);
      if (!string.trim() || /[\x00-\x1f\x7f]/.test(string) || (!flag && (skippedPositional || string.startsWith('-')))) invalid();
      argv.push(flag ? flag + '=' + string : string);
    }
  }
  if (Buffer.byteLength(JSON.stringify(argv)) > 65536) invalid();
  return argv;
}

// Validate before accessing credentials. Execute only the returned snapshot,
// never reopen a previously verified executable by path.
export function snapshotProviderFiles(root, { platforms, files, version, expectedVersion }) {
  if (!Array.isArray(platforms) || !platforms.includes(process.platform)) throw error('HOST_CLI_UNSUPPORTED_PLATFORM');
  if (version !== expectedVersion || !version || !plain(files) || !Object.keys(files).length) throw error('HOST_CLI_ASSET_INVALID');
  try {
    if (!isAbsolute(root) || lstatSync(root).isSymbolicLink()) throw Error();
    const base = realpathSync(root);
    return Object.fromEntries(Object.entries(files).map(([name, hash]) => {
      let current = base;
      for (const part of name.split('/')) {
        if (!/^[\w@.-]+$/.test(part) || ['.', '..'].includes(part)) throw Error();
        current = join(current, part);
        if (lstatSync(current).isSymbolicLink()) throw Error();
      }
      const rel = relative(base, realpathSync(current));
      const stat = lstatSync(current);
      if (!stat.isFile() || stat.size > 32 * 1024 * 1024 || !rel || isAbsolute(rel)
          || rel.startsWith('..' + sep) || !digest.test(hash)) throw Error();
      const bytes = readFileSync(current);
      if (sha256(bytes) !== hash) throw Error();
      return [name, bytes];
    }));
  } catch { throw error('HOST_CLI_ASSET_INVALID'); }
}

// Build-time registration only. No runtime loader, caller-selected package,
// path or catch-all provider. Core still checks grants and active snapshots.
export function createProviderRegistry(providers) {
  const registry = new Map();
  for (const definition of providers) {
    const { adapterName, provider, version, execute, commands, auth, needsBrowserSession } = definition;
    if (!adapterName || registry.has(adapterName) || typeof provider !== 'string' || !token.test(provider) || !version
        || typeof execute !== 'function' || !digest.test(definition.digest)) invalid();
    const reviewed = new Map();
    for (const { id, safety, ...info } of commands) {
      if (safety === 'management' || safety === 'disabled') continue;
      if (!safeField(id) || !['read', 'write'].includes(safety) || reviewed.has(id)) invalid();
      reviewed.set(id, Object.freeze({ adapterName, commandId: id, provider, version, safety, digest: definition.digest,
        auth: info.auth ?? auth, needsBrowserSession: info.needsBrowserSession ?? needsBrowserSession,
        needsPage: false, accountRequired: info.accountRequired !== false }));
    }
    registry.set(adapterName, { execute, reviewed, digest: definition.digest, legacy: new Map(definition.legacy || []) });
  }
  const describe = (name, id) => registry.get(name)?.reviewed.get(id) ?? null;
  return Object.freeze({
    describe,
    list(catalog) {
      const result = [];
      for (const adapter of catalog.effective) {
        if (adapter.source !== 'builtin') continue;
        for (const command of adapter.commands) {
          const row = describe(adapter.name, command.id);
          if (row && adapter.digest === row.digest && row.safety === command.safety) {
            result.push({ ...row, profile: catalog.profile, description: command.description, schema: structuredClone(command.schema) });
          }
        }
      }
      return result;
    },
    async execute(request) {
      const { adapter, command, signal } = request;
      const entry = registry.get(adapter?.name);
      const row = describe(adapter?.name, command?.id);
      const safety = row?.safety ?? entry?.legacy.get(command?.id);
      if (!entry || entry.digest !== adapter.digest || !safety || safety !== command?.safety) {
        throw error('HOST_CLI_UNAVAILABLE');
      }
      if (!signal || signal.aborted) throw error('HOST_CLI_CANCELLED');
      return entry.execute({ ...request, allowCredentialCreation: request.allowCredentialCreation === true });
    },
  });
}

// The trusted provider supplies verified bootstrap bytes. All request data,
// including business arguments and secrets, travels over stdin.
export async function runProviderChild({ bootstrap, input, signal, timeoutMs = 30000, limit = 8 * 1024 * 1024,
  markWriteDispatched, write = false }) {
  if (!Buffer.isBuffer(bootstrap) || !bootstrap.length || bootstrap.length > 24000
      || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000
      || !Number.isInteger(limit) || limit < 1 || limit > 32 * 1024 * 1024
      || write && typeof markWriteDispatched !== 'function') invalid();
  const payload = JSON.stringify(input);
  if (typeof payload !== 'string' || Buffer.byteLength(payload) > 220 * 1024 * 1024) invalid();
  const env = { NO_COLOR: '1' };
  for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  if (signal?.aborted) throw error('HOST_CLI_CANCELLED');
  if (write) {
    markWriteDispatched();
    // A synchronous host callback can also revoke the request. There is
    // still time to stop before the child sees any input.
    if (signal?.aborted) throw error('HOST_CLI_CANCELLED');
  }
  let child;
  try {
    child = spawn(process.execPath, ['-e', bootstrap.toString('utf8')], {
      env, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch { throw error(write ? 'HOST_CLI_OUTCOME_UNKNOWN' : 'HOST_CLI_FAILED'); }
  let reason, size = 0;
  const chunks = [];
  const stop = code => {
    if (reason) return;
    reason = code;
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === 'win32' && env.SystemRoot) {
      const kill = spawn(join(env.SystemRoot, 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'],
        { shell: false, windowsHide: true, stdio: 'ignore', env });
      kill.once('error', () => child.kill());
      kill.once('close', () => child.kill());
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill(); }
    }
  };
  const abort = () => stop('HOST_CLI_CANCELLED');
  const timer = setTimeout(() => stop('HOST_CLI_TIMEOUT'), timeoutMs);
  const close = new Promise(resolve => {
    child.once('error', () => stop('HOST_CLI_FAILED'));
    child.once('close', resolve);
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('error', () => stop('HOST_CLI_FAILED'));
    stream.on('data', chunk => {
      size += chunk.length;
      if (size > limit) stop('HOST_CLI_OUTPUT_LIMIT');
      else if (stream === child.stdout) chunks.push(chunk);
    });
  }
  child.stdin.on('error', () => {});
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  child.stdin.end(payload);
  const code = await close;
  clearTimeout(timer);
  signal?.removeEventListener('abort', abort);
  if (reason || code === null || write && code !== 0) {
    throw error(write ? 'HOST_CLI_OUTCOME_UNKNOWN' : reason || 'HOST_CLI_FAILED');
  }
  return { code, stdout: Buffer.concat(chunks).toString('utf8') };
}
