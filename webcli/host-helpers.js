import { createHash, randomUUID } from 'node:crypto';
import { invokeHostCli } from './host-cli-runtime.js';
import { executeHostCli } from './host-cli-provider.js';
import { resolveAdapterCall } from './adapter-host.js';
import { hostError } from './host-client.js';
import { adapterHelperPatterns, adapterPrimaryHost, hostMatchesPattern } from './host-scope.js';

/** Reuse the reviewed provider gate; the browser host supplies only scoped cookies. */
export function createHostHelpers(match, args, send, controller = new AbortController()) {
  const dispatch = send;
  send = payload => dispatch(payload, controller.signal);
  const parentId = randomUUID();
  const ws = {};
  const pendingRequests = new Map([[parentId, { ws, controller,
    hostCall: { toolName: `${match.adapter.name}.${match.command.id}`, snapshot: match.snapshot, originalArgs: structuredClone(args) } }]]);
  const abort = () => controller.abort();
  const message = value => { if (value?.type === 'webcli:cancel') abort(); };
  process.on('message', message);
  const request = async (action, payload = {}) => {
    controller.signal.throwIfAborted();
    if (action === 'host_cli_call') {
      try {
        // Resolve the trusted catalog after the synchronous Adapter VM frame returns.
        await Promise.resolve();
        controller.signal.throwIfAborted();
        return await invokeHostCli({ parentId, ws, payload, pendingRequests, resolveAdapterCall, execute: executeHostCli,
          credentials: async request => {
            let url;
            try { url = new URL(request?.url); } catch { throw hostError('HOST_CLI_CONTEXT_INVALID', 'Invalid credential scope.'); }
            const named = Object.hasOwn(request, 'names');
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash
              || !adapterHelperPatterns(match.adapter.manifest).some(pattern => hostMatchesPattern(url.hostname, pattern))
              || Object.keys(request).some(key => !['url', 'names'].includes(key))
              || (named && (!Array.isArray(request.names) || !request.names.length || request.names.length > 32))
              || (!named && url.hostname !== adapterPrimaryHost(match.adapter.manifest)
                && !(match.adapter.manifest.runtime_allowed_hosts || []).includes(url.hostname))) {
              throw hostError('HOST_CLI_CONTEXT_INVALID', 'Invalid credential scope.');
            }
            return (await send({ operation: 'adapter.helper', action: 'cookies_get', payload: request })).cookies;
          } });
      } catch (error) {
        const code = /^(HOST_CLI_[A-Z_]+|AUTH_REQUIRED)$/.test(error?.code) ? error.code : 'HOST_CLI_FAILED';
        const message = {
          HOST_CLI_CONNECTION_REQUIRED: '请先连接官方工具，无需重新登录网站。',
          HOST_CLI_CONNECTION_REVOKED: '官方工具授权已失效，请核实工具授权。',
          HOST_CLI_ACCESS_DENIED: '当前账号没有访问权限，无需重新登录。',
          AUTH_REQUIRED: 'Sign in to the service before retrying.',
        }[code];
        throw hostError(code, message || 'Host CLI operation failed; it was not retried.');
      }
    }
    if (['backend_file_read', 'backend_xlsx_read'].includes(action)) {
      // File inputs must originate in the invocation, not in a site response.
      const paths = Object.values(args).flat().filter(value => typeof value === 'string');
      if (!paths.includes(payload.path)) throw hostError('HOST_FILE_DENIED', 'The file must be supplied in the original command arguments.');
      if (process.env.WEBCLI_HOST_CONTEXT_V1 === '1') {
        // The desktop, not the Adapter, owns file selection. Parse spreadsheets
        // only from the approved bytes. Never reopen a path in this process.
        const read = await send({ operation: 'adapter.helper', action: 'backend_file_read', payload: {
          path: payload.path, encoding: action === 'backend_xlsx_read' || payload.encoding === 'base64' ? 'base64' : 'utf8',
          maxBytes: payload.maxBytes,
        } });
        if (action === 'backend_file_read') {
          const md5 = payload.hash === 'md5' ? createHash('md5').update(Buffer.from(read.content, read.encoding)).digest('hex') : undefined;
          return { ...read, path: payload.path, ...(md5 && { md5 }) };
        }
        const { default: XLSX } = await import('xlsx');
        const book = XLSX.read(read.content, { type: 'base64', cellDates: false });
        const sheetName = payload.sheet || book.SheetNames[0];
        if (!sheetName || !Object.hasOwn(book.Sheets, sheetName)) throw hostError('HOST_FILE_DENIED', 'Worksheet unavailable.');
        const rows = XLSX.utils.sheet_to_json(book.Sheets[sheetName], { header: 1, defval: '', raw: false });
        return { path: payload.path, sheetName, rows, size: read.size };
      }
      const helpers = await import('./bridge.js');
      return action === 'backend_file_read' ? helpers.handleBackendRuntimeFileRead(payload) : helpers.handleBackendRuntimeXlsxRead(payload);
    }
    if (action === 'backend_fetch') return send({ ...payload, operation: 'adapter.fetch' });
    if (['cookies_get', 'storage_get', 'main_world_eval', 'browser_fetch', 'download'].includes(action)) {
      return send({ operation: 'adapter.helper', action, payload });
    }
    throw hostError('HOST_UNSUPPORTED_HELPER', `Host helper is unsupported: ${action}`);
  };
  return { request, close() { pendingRequests.clear(); controller.abort(); process.off('message', message); } };
}
