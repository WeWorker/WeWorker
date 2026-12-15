import { randomBytes, verify } from 'node:crypto';
import { agentVerificationKey, openToolSession } from './tool-center.js';
import { failure } from './tool-session.js';

const str = { type: 'string', minLength: 1 };
const reference = { id: str, ref: str };
const operation = (name, description, properties, required = []) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
});
const tools = [
  operation('search_tools', 'Search allowed tools and get current references.', {
    query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 }, offset: { type: 'integer', minimum: 0 },
  }),
  operation('describe_tool', 'Inspect the current input schema and requirements.', reference, ['id', 'ref']),
  operation('get_auth_status', 'Check the current grant. This does not sign in.', reference, ['id', 'ref']),
  operation('call_tool', 'Run a reviewed tool once. Never repeat an uncertain write.', {
    ...reference, args: { type: 'object' }, requestId: str, timeoutMs: { type: 'integer', minimum: 1, maximum: 45000 },
  }, ['id', 'ref', 'args']),
];
const methods = { search_tools: 'search', describe_tool: 'describe', call_tool: 'call', get_auth_status: 'authStatus' };
const record = value => value && typeof value === 'object' && !Array.isArray(value);
function checkInput(name, args) {
  const schema = tools.find(tool => tool.name === name)?.inputSchema;
  if (!schema || !record(args) || schema.required.some(key => !Object.hasOwn(args, key))
      || Object.keys(args).some(key => !Object.hasOwn(schema.properties, key))) throw failure('INVALID_ARGS');
  for (const [key, value] of Object.entries(args)) {
    const spec = schema.properties[key];
    if ((spec.type === 'string' && (typeof value !== 'string' || value.length < spec.minLength))
      || (spec.type === 'integer' && (!Number.isSafeInteger(value) || value < spec.minimum || value > spec.maximum))
      || (spec.type === 'object' && !record(value))) throw failure('INVALID_ARGS');
  }
}
const safeError = error => ({ code: /^[A-Z][A-Z_]{1,64}$/.test(error?.code) ? error.code : 'TOOL_FAILED',
  message: error?.code === 'OUTCOME_UNKNOWN' ? 'Check the target. Do not retry.' : 'The tool request failed.' });

// The trusted launcher holds a signing service. Only an ephemeral proof crosses
// the inherited IPC channel. No principal is selected by argv or environment.
export function sessionProof({ challenge, agentId, accountId, sessionId }) {
  return Buffer.from(JSON.stringify(['webcli/session/1', challenge, agentId, accountId, sessionId]));
}
export function approvalProof({ challenge, agentId, accountId, sessionId, id, requestId, argsDigest }) {
  return Buffer.from(JSON.stringify(['webcli/approval/1', challenge, agentId, accountId, sessionId, id, requestId, argsDigest]));
}

function confirmIntent(principal, publicKey, input, signal) {
  if (!process.connected || signal?.aborted) return false;
  const challenge = randomBytes(32).toString('hex');
  const request = { ...principal, ...input, challenge };
  return new Promise(resolve => {
    const finish = approved => {
      process.off('message', receive);
      signal?.removeEventListener('abort', cancel);
      clearTimeout(timer);
      resolve(approved);
    };
    const receive = message => {
      if (message?.type !== 'webcli:approval' || message.challenge !== challenge) return;
      const signature = message.signature;
      finish(typeof signature === 'string' && signature.length <= 256 &&
        verify(null, approvalProof(request), publicKey, Buffer.from(signature, 'base64')));
    };
    const cancel = () => finish(false);
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(cancel, 30000);
    timer.unref?.();
    process.on('message', receive);
    process.send({ type: 'webcli:confirm', ...request }, error => { if (error) finish(false); });
  });
}

export async function connectLauncher() {
  if (!process.send || !process.connected) throw failure('CALLER_REQUIRED');
  const challenge = randomBytes(32).toString('hex');
  const reply = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(failure('AUTH_TIMEOUT')), 5000);
    process.once('message', message => { clearTimeout(timer); resolve(message); });
    process.send({ type: 'webcli:challenge', challenge });
  });
  const { agentId, accountId, sessionId, signature } = reply || {};
  const publicKey = agentVerificationKey(agentId);
  if (!publicKey || typeof signature !== 'string' || signature.length > 256
      || !verify(null, sessionProof({ challenge, agentId, accountId, sessionId }), publicKey, Buffer.from(signature, 'base64')))
    throw failure('CALLER_REQUIRED');
  const controller = new AbortController();
  if (!process.connected) throw failure('CALLER_REQUIRED');
  process.once('disconnect', () => {
    controller.abort();
    process.stdin.destroy();
  });
  return openToolSession({ agentId, accountId, sessionId, signal: controller.signal,
    authorizeWrite: (input, signal) => confirmIntent({ agentId, accountId, sessionId }, publicKey, input, signal) });
}

export async function readProviderFromLauncher(request) {
  if (!process.connected || !process.send) throw failure('AUTH_REQUIRED');
  try {
    const session = await connectLauncher();
    return await session.readProvider(request);
  } finally {
    if (process.connected) process.disconnect();
  }
}

export async function invokeAgent(session, name, args, signal) {
  checkInput(name, args);
  const data = await session[methods[name]](args, signal);
  if (!data) throw failure('TOOL_FAILED');
  if (Buffer.byteLength(JSON.stringify(data)) > 2 * 1024 * 1024) throw failure('RESULT_TOO_LARGE');
  return data;
}

async function* frames(input) {
  let pending = '';
  input.setEncoding('utf8');
  for await (const chunk of input) {
    pending += chunk;
    let boundary;
    while ((boundary = pending.indexOf('\n')) >= 0) {
      const frame = pending.slice(0, boundary);
      pending = pending.slice(boundary + 1);
      if (Buffer.byteLength(frame) > 128 * 1024) throw failure('FRAME_TOO_LARGE');
      if (frame.trim()) yield frame;
    }
    if (Buffer.byteLength(pending) > 128 * 1024) throw failure('FRAME_TOO_LARGE');
  }
  if (pending.trim()) yield pending;
}

export async function serveToolMcp(session, { input = process.stdin, output = process.stdout } = {}) {
  let initialized = false, ready = false, closed = false;
  const active = new Map();
  const send = (id, content) => {
    if (!closed && !output.destroyed) output.write(JSON.stringify({ jsonrpc: '2.0', id, ...content }) + '\n');
  };
  const error = (id, code, message) => send(id, { error: { code, message } });
  function disconnect() {
    closed = true;
    for (const { controller } of active.values()) controller.abort();
  }
  const stop = () => { disconnect(); input.destroy(); };
  output.once('close', stop);
  output.on('error', stop);
  try {
    for await (const line of frames(input)) {
      let request;
      try { request = JSON.parse(line); } catch { error(null, -32700, 'Parse error'); continue; }
      if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
        error(null, -32600, 'Invalid request'); continue;
      }
      const { id, method, params } = request;
      if (id === undefined) {
        if (initialized && method === 'notifications/initialized') ready = true;
        if (method === 'notifications/cancelled') active.get(params?.requestId)?.controller.abort();
        continue;
      }
      if ((!Number.isSafeInteger(id) && typeof id !== 'string') || active.has(id)) {
        error(null, -32600, 'Invalid request ID'); continue;
      }
      if (method === 'initialize' && !initialized) {
        initialized = true;
        const versions = ['2025-06-18','2025-03-26','2024-11-05'];
        send(id, { result: { protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
          capabilities: { tools: {} }, serverInfo: { name: 'webcli-tools', version: '1.0.0' } } });
      } else if (method === 'ping') send(id, { result: {} });
      else if (!ready) error(id, -32002, 'Initialize before calling tools');
      else if (method === 'tools/list') send(id, { result: { tools } });
      else if (method !== 'tools/call') error(id, -32601, 'Method not found');
      else if (active.size >= 16) error(id, -32000, 'Too many active requests');
      else {
        const controller = new AbortController();
        const task = invokeAgent(session, params?.name, params?.arguments ?? {}, controller.signal)
          .then(data => send(id, { result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data } }))
          .catch(cause => send(id, { result: { isError: true, content: [{ type: 'text', text: JSON.stringify(safeError(cause)) }] } }))
          .finally(() => active.delete(id));
        active.set(id, { controller, task });
      }
    }
  } catch (cause) {
    // Closing inherited IPC destroys stdin, unblocking the frame reader.
    // A malformed frame or a still-connected client's I/O error is distinct.
    if (cause?.code !== 'ERR_STREAM_PREMATURE_CLOSE' || (process.connected && !closed)) throw cause;
  } finally {
    output.off('close', stop);
    output.off('error', stop);
    disconnect();
    await Promise.allSettled([...active.values()].map(({ task }) => task));
  }
}

export async function runAgentEntry(argv) {
  try {
    if (argv[1] === '--help' || argv[1] === '-h') {
      const { cliName } = await import('./cli-name.js');
      const bin = cliName();
      process.stdout.write([
        bin + ' tools search|describe|status|call',
        bin + ' serve-mcp',
        'Use a trusted launcher with inherited IPC. Send one JSON request on stdin for tools, or JSON-RPC lines for serve-mcp.',
        'Search returns permitted IDs and references. Describe before calling. Never retry an uncertain write.',
      ].join('\n') + '\n');
      return;
    }
    if (argv[0] === 'serve-mcp' && argv.length !== 1) throw failure('INVALID_ARGS');
    const session = await connectLauncher();
    if (argv[0] === 'serve-mcp') return await serveToolMcp(session);
    const action = { search: 'search_tools', describe: 'describe_tool', call: 'call_tool', status: 'get_auth_status' }[argv[1]];
    if (!action || argv.length !== 2) throw failure('INVALID_ARGS');
    for await (const line of frames(process.stdin)) {
      const data = await invokeAgent(session, action, JSON.parse(line));
      process.stdout.write(JSON.stringify(data) + '\n');
      return;
    }
    throw failure('INVALID_ARGS');
  } catch (error) {
    process.stderr.write(JSON.stringify(safeError(error)) + '\n');
    process.exitCode = 1;
  } finally { if (process.connected) process.disconnect(); }
}
