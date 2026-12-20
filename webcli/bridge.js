import { businessArgs } from './business-args.js';
import { usesWorkflowOrigins } from './page-workflow-origins.js';
import { requiresWorkflowFrameCapability } from './page-workflow-frames.js';
import { usesWorkflowControl } from './page-workflow-control.js';
/**
 * WebSocket Bridge
 *
 * 本地 WebSocket server，作为 webcli 和浏览器扩展之间的通信通道。
 *
 * 架构：
 *   webcli call / service ---> ws://localhost:3711 <--- Chrome Extension (service worker)
 *
 * WeWorker 浏览器（默认模式）也由 Bridge 管理：需要浏览器时按需启动独立 profile 的
 * Chrome（见 dedicated-browser.js），桌面端和 webcli 只通过 `browser_control` 消息控制它。
 */

import { WebSocketServer } from "ws";
import { EventEmitter } from "events";
import { AsyncLocalStorage } from 'node:async_hooks';
import { BrowserProfiles, profileError } from './browser-profiles.js';
import { usesNavigationQuery, usesNavigationHash } from './page-navigation-parameters.js';
import { GenerationRunStore } from './generation-harness/run-store.js';
import { createGenerationRunTransportSnapshot } from './generation-transport.js';
import { execFile } from "child_process";
import { promisify } from "util";
import { prepareUploadFiles } from './prepare-upload-files.js';
import fs from "fs";
import os from "os";
import path from "path";
import { createHash, randomUUID } from "crypto";
import XLSX from "xlsx";
import { resolveAdaptersDir, resolveAdapterPaths, resolveExtensionDir, resolveUserAdaptersDir } from "./paths.js";
import { BrowserHost } from "./dedicated-browser.js";
import { SiteLoginCoordinator, DEFAULT_LOGIN_WAIT_MS, MAX_LOGIN_WAIT_MS } from "./site-login.js";
import { CredentialVault } from "./credential-vault.js";
import { executeHostCli } from './host-cli-provider.js';
import { invokeHostCli } from './host-cli-runtime.js';
import { hostArgumentDiagnostic } from './host-cli-arguments.js';
import { usesBackgroundExecution } from './conditional-execution.js';
import { adapterHelperPatterns, adapterPrimaryHost, hostMatchesPattern } from './host-scope.js';
import { watchAdapterState } from './adapter-state-watch.js';
import { describeAdapterCatalog, readAdapterBundle, resolveAdapterCall } from './adapter-host.js';
import { buildAdapterCatalog } from './adapter-catalog.js';
import { reportMetric, buildUploadConfig, loadIdentityCache, saveIdentityCache } from "./metrics.js";
import {
  assertAllowedOpenBrowserUrl,
  buildAllowedOpenBrowserOrigins,
  loadAdapterManifests,
} from "./open-browser-policy.js";
import { isAllowedBridgeOrigin, isBrowserExtensionOrigin } from "./websocket-origin-policy.js";
import {
  analyzeActionCaptureResult,
  resolveActionCaptureModelConfig,
  analyzeExplorationResult,
  getAiConfigPath,
  readAiConfig,
  saveAiConfig,
  testAiConfig,
} from "./ai-analyzer.js";
import { resolveToolCallTimeout } from "./tool-timeouts.js";
import { GenerationWorkerController } from './generation-worker-controller.js';
import { buildApiSourceEvidence, normalizeRequestBodyEvidence, normalizeResponseBodyEvidence } from './generation-harness/source-evidence.js';
import { buildPreviousFailureContext } from './generation-harness/failure-attribution.js';
import { modelOutputErrorDetails } from './generation-harness/model-output-policy.js';
import { TabOperationLocks } from './tab-operation-locks.js';
import { assertReadRequest } from './exploration-host.js';
import { resolveBridgeInstance } from './bridge-instance.js';

const execFileAsync = promisify(execFile);
function safeRequiredFields(details) {
  const fields = details?.missingFields;
  if (!Array.isArray(fields) || !fields.length || fields.length > 50 ||
      fields.some(value => typeof value !== 'string' || !value.length || value.length > 270 || /[\u0000-\u001f\u007f-\u009f]/.test(value) || /api[_-]?key|cookie|authorization|password|secret|token/i.test(value))) return undefined;
  return { missingFields: [...fields] };
}
const DEFAULT_INSTANCE = resolveBridgeInstance();
const WS_PORT = DEFAULT_INSTANCE.port;

const SAFE_ADAPTER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const SAFE_ADAPTER_WRITE_FILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/;

// 登录看门狗：命令可能在很长一段时间里既不成功也不失败（例如特权 fetch 的 Promise
// 不 settle），此时「失败后再提示登录」的路径永远走不到。看门狗在调用开始后短暂延迟
// 做一次声明式登录检查，只有服务端明确返回未登录时才提前打开登录页。
const LOGIN_WATCHDOG_DELAY_MS = 2_500;
const LOGIN_WATCHDOG_COOLDOWN_MS = 10 * 60_000;

/**
 * Adapter catalog scope of the `call_tool` request currently being served.
 * Reading and hashing every Adapter package costs about half a second on Windows, and one
 * request used to resolve the tool again for the watchdog, the execution and the host
 * snapshot requests the extension makes. Everything in one request reuses one snapshot;
 * the scope is released when the request settles, so it never outlives that call.
 * Tolerant of a partial `this` because focused tests call these methods with fixtures.
 */
function currentCallScope(bridge) {
  const scopes = bridge?._callCatalogs;
  return Array.isArray(scopes) && scopes.length ? scopes[scopes.length - 1] : null;
}

/** Resolve a tool inside the call scope (memoized), or against a fresh catalog outside one. */
function resolveToolInScope(bridge, toolName, scope = null) {
  const active = scope || currentCallScope(bridge);
  if (!active) return resolveAdapterCall(toolName);
  if (!active.resolved.has(toolName)) active.resolved.set(toolName, resolveAdapterCall(toolName, { catalog: active.catalog }));
  return active.resolved.get(toolName);
}

/** Catalog of the request being served, for host snapshot requests; null outside a call. */
function currentCallCatalog(bridge) {
  return currentCallScope(bridge)?.catalog || null;
}
const ADAPTER_ROOT_WRITABLE_FILES = new Set([
  'index.js',
  'manifest.json',
  'SKILL.md',
  'SKILL.generated.md',
  'WEBCLI_KNOWLEDGE.md',
  'WEBCLI_KNOWLEDGE.json',
]);
const GENERATED_WRITABLE_FILE_RE = /^webcli-generated\/[a-zA-Z0-9._/-]+\.(?:js|json|md|txt)$/;
const API_REPLAY_BODY_LIMIT = 2 * 1024 * 1024;
const API_REPLAY_TIMEOUT_MS = 30000;
const SCREENSHOT_TARGET_TIMEOUT_MS = 10000;
// Read by the model: the desktop user opens the browser from the app, not from a terminal.
const SCREENSHOT_FAILURE_HINT = "可以请用户直接在浏览器里查看这个页面（WeWorker 桌面端：点击左侧栏底部的浏览器图标），不要让桌面端用户运行命令";
const API_REPLAY_CURL_BODY_LIMIT = 8 * 1024 * 1024;
const API_REPLAY_ALLOWED_HEADER_RE = /^[!#$%&'*+\-.^_`|~0-9a-zA-Z]+$/;
const API_REPLAY_BLOCKED_HEADERS = new Set([
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
  'sec-fetch-user',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function ts() {
  return new Date().toISOString().slice(11, 23); // HH:mm:ss.SSS
}

const TRACE_PREVIEW_LIMIT = 3000;
const TRACE_RESPONSE_PREVIEW_LIMIT = 5000;
const SENSITIVE_HEADER_OR_FIELD = /api[_-]?key|cookie|authorization|token|ticket|session|password|passwd|secret|csrf|credential/i;

function truncateTraceText(value, limit = TRACE_PREVIEW_LIMIT) {
  const text = value == null ? '' : String(value);
  return text.length > limit ? `${text.slice(0, limit)}...[truncated ${text.length - limit} chars]` : text;
}

function sanitizeTraceValue(value, key = '') {
  if (value == null) return value;
  if (SENSITIVE_HEADER_OR_FIELD.test(String(key))) {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return text ? `[redacted length=${text.length}]` : '';
  }
  if (typeof value === 'string') return truncateTraceText(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeTraceValue(item, key));
  if (isPlainObject(value)) {
    const result = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      result[childKey] = sanitizeTraceValue(childValue, childKey);
    }
    return result;
  }
  return value;
}

function summarizeTraceBody(body, encoding, limit = TRACE_PREVIEW_LIMIT) {
  if (body == null) return undefined;
  if (encoding === 'base64') {
    return `[base64 length=${String(body).length}]`;
  }
  const text = String(body);
  try {
    return truncateTraceText(JSON.stringify(sanitizeTraceValue(JSON.parse(text))), limit);
  } catch {
    return truncateTraceText(text, limit);
  }
}

function writeTrace(traceID, message) {
  if (!traceID) return;
  process.stderr.write(`[${ts()}] [${traceID}] ${message}\n`);
}

export async function handleBackendRuntimeFetch(payload = {}, traceID = null) {
  const url = String(payload.url || '');
  if (!url) throw new Error('url is required');
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are allowed');
  }

  const requestOptions = isPlainObject(payload.options) ? payload.options : payload;
  const method = String(requestOptions.method || 'GET').toUpperCase();
  const headers = isPlainObject(requestOptions.headers) ? requestOptions.headers : undefined;
  const requestBody = requestOptions.bodyEncoding === 'base64'
    ? Buffer.from(String(requestOptions.body || ''), 'base64')
    : requestOptions.body != null ? String(requestOptions.body) : undefined;
  if (payload.backgroundPreviewRead === true) {
    if (parsed.username || parsed.password || parsed.hash || requestOptions.bodyEncoding === 'base64'
      || Object.keys(headers || {}).some(key => /method.override|^x-http-method$/i.test(key))) throw new Error('Background preview request is not a supported read.');
    assertReadRequest({ url, method: method === 'HEAD' ? 'GET' : method, headers, body: requestBody }, parsed.origin, []);
    const normalized = normalizeReplayRequest({ url, method, headers, body: requestBody, redirect: 'manual',
      timeoutMs: 30000, responseEncoding: 'base64', maxResponseBytes: 4 * 1024 * 1024 });
    // One bounded request, no curl/browser retry, no credential/body traces.
    const result = await performApiReplayRequestViaFetch(normalized, fetch);
    if (!result.ok) throw new Error('Background preview request failed; no retry was sent.');
    const response = result.response;
    if (response.status >= 300 && response.status < 400) throw new Error('Background preview does not follow redirects.');
    return { status: response.status, ok: response.status >= 200 && response.status < 300,
      headers: response.headers, body: Buffer.from(response.body, 'base64').toString('utf8'), url,
      redirected: false, replay: response.replay };
  }
  writeTrace(traceID, `[BridgeRuntime] backend_fetch request ${JSON.stringify({
    method,
    url,
    headers: sanitizeTraceValue(headers || {}),
    body: payload.redactBodyInTrace === true ? '[redacted]' : summarizeTraceBody(requestOptions.body, requestOptions.bodyEncoding),
  })}`);
  const replay = await performApiReplayRequest({
    url,
    method,
    headers,
    body: requestBody,
    redirect: payload.singleAttempt === true ? 'manual' : requestOptions.redirect,
    timeoutMs: requestOptions.timeoutMs,
    responseEncoding: requestOptions.responseEncoding,
    maxResponseBytes: requestOptions.maxResponseBytes,
    singleAttempt: payload.singleAttempt === true,
  });
  if (!replay.ok || !replay.response) {
    const error = replay.error || 'backend fetch failed';
    writeTrace(traceID, `[BridgeRuntime] backend_fetch error ${payload.redactBodyInTrace === true ? '[redacted]' : error}`);
    if (payload.redactBodyInTrace === true) throw new Error('Backend fetch failed; sensitive details redacted.');
    throw new Error(`Backend fetch failed: ${url} (${error})`);
  }
  const response = replay.response;
  const responseBody = response.body ?? '';
  const responseHeaders = response.headers || {};
  writeTrace(traceID, `[BridgeRuntime] backend_fetch response ${JSON.stringify({
    status: response.status,
    ok: response.status >= 200 && response.status < 300,
    headers: sanitizeTraceValue(responseHeaders),
    body: payload.redactBodyInTrace === true ? '[redacted]' : summarizeTraceBody(responseBody, response.bodyEncoding, TRACE_RESPONSE_PREVIEW_LIMIT),
    transport: response.replay?.transport || '',
  })}`);
  return {
    status: response.status,
    ok: response.status >= 200 && response.status < 300,
    headers: responseHeaders,
    body: responseBody,
    ...(response.bodyEncoding ? { bodyEncoding: response.bodyEncoding, size: response.size } : {}),
    url: response.url || url,
    redirected: Boolean(response.redirected),
    replay: response.replay,
  };
}

function formatBackendFetchError(url, error) {
  const cause = error?.cause || error;
  const code = cause?.code || error?.code || '';
  const message = cause?.message || error?.message || String(error);
  const detail = code ? `${code}: ${message}` : message;
  return `Backend fetch failed: ${url} (${detail})`;
}

export async function handleBackendRuntimeFileRead(payload = {}) {
  const filePath = resolveRequiredFilePath(payload.path);
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error(`path is not a file: ${filePath}`);
  const maxBytes = Number(payload.maxBytes || 50 * 1024 * 1024);
  if (stat.size > maxBytes) throw new Error(`file is too large: ${stat.size} bytes`);
  const encoding = payload.encoding === 'base64' ? 'base64' : 'utf8';
  const buffer = fs.readFileSync(filePath);
  return {
    path: filePath,
    encoding,
    content: encoding === 'base64' ? buffer.toString('base64') : buffer.toString('utf8'),
    size: buffer.length,
    ...(payload.hash === 'md5' ? { md5: createHash('md5').update(buffer).digest('hex') } : {}),
  };
}

export async function handleBackendRuntimeXlsxRead(payload = {}) {
  const filePath = resolveRequiredFilePath(payload.path);
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error(`path is not a file: ${filePath}`);
  const maxBytes = Number(payload.maxBytes || 20 * 1024 * 1024);
  if (stat.size > maxBytes) throw new Error(`file is too large: ${stat.size} bytes`);

  const workbook = XLSX.readFile(filePath, { cellDates: false });
  const sheetName = payload.sheet || workbook.SheetNames[0];
  if (!sheetName || !workbook.Sheets[sheetName]) {
    throw new Error(`worksheet not found: ${sheetName || '<first>'}`);
  }
  const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], {
    header: 1,
    defval: '',
    raw: false,
  });
  return { path: filePath, sheetName, rows, size: stat.size };
}

export async function handleBackendRuntimeFileWrite(payload = {}) {
  const filePath = resolveRequiredFilePath(payload.path);
  const encoding = payload.encoding === 'base64' ? 'base64' : 'utf8';
  const content = String(payload.content ?? '');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, encoding);
  const buffer = fs.readFileSync(filePath);
  return {
    path: filePath,
    size: buffer.length,
  };
}

function resolveRequiredFilePath(value) {
  if (!value || typeof value !== 'string') throw new Error('path is required');
  return path.resolve(value);
}

function isPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function normalizeAdapterWriteFilename(filename) {
  const normalized = String(filename || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('..') || !SAFE_ADAPTER_WRITE_FILE_RE.test(normalized)) {
    throw new Error(`Invalid adapter filename: ${filename}`);
  }
  if (ADAPTER_ROOT_WRITABLE_FILES.has(normalized)) return normalized;
  if (GENERATED_WRITABLE_FILE_RE.test(normalized)) return normalized;
  throw new Error(`Adapter file is not writable from extension: ${normalized}`);
}

function normalizeReplayHeaders(headers = {}) {
  const result = {};
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return result;
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = String(rawName || '').trim();
    const lowerName = name.toLowerCase();
    if (!name || !API_REPLAY_ALLOWED_HEADER_RE.test(name) || API_REPLAY_BLOCKED_HEADERS.has(lowerName)) continue;
    if (rawValue === undefined || rawValue === null) continue;
    result[name] = Array.isArray(rawValue) ? rawValue.join(', ') : String(rawValue);
  }
  return result;
}

function normalizeReplayRequest(request = {}) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('api replay request must be an object');
  }

  const url = new URL(String(request.url || ''));
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error(`Unsupported api replay protocol: ${url.protocol}`);
  }

  const method = String(request.method || 'GET').toUpperCase();
  if (!/^[A-Z]+$/.test(method)) {
    throw new Error(`Invalid api replay method: ${request.method}`);
  }

  const body = request.body === undefined || request.body === null
    ? undefined
    : Buffer.isBuffer(request.body) ? request.body : String(request.body);
  const bodySize = Buffer.isBuffer(body) ? body.length : Buffer.byteLength(body || '', 'utf8');
  if (body !== undefined && bodySize > API_REPLAY_BODY_LIMIT) {
    throw new Error(`api replay body exceeds ${API_REPLAY_BODY_LIMIT} bytes`);
  }

  const responseEncoding = request.responseEncoding ?? 'utf8';
  if (!['utf8', 'base64'].includes(responseEncoding)) throw new Error('Unsupported responseEncoding');
  const maxResponseBytes = request.maxResponseBytes ?? 8 * 1024 * 1024;
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > 50 * 1024 * 1024) throw new Error('maxResponseBytes must be an integer from 1 to 52428800');
  return {
    responseEncoding, maxResponseBytes,
    url: url.toString(),
    method,
    headers: normalizeReplayHeaders(request.headers),
    body,
    redirect: request.singleAttempt === true || request.redirect === 'manual' ? 'manual' : 'follow',
    timeoutMs: Math.max(1000, Math.min(Number(request.timeoutMs || API_REPLAY_TIMEOUT_MS), 120000)),
  };
}

export async function performApiReplayRequest(request = {}, options = {}) {
  const normalized = normalizeReplayRequest(request);
  const fetchResult = await performApiReplayRequestViaFetch(normalized, options.fetchImpl || fetch);
  if (fetchResult.ok || fetchResult.retryable === false || request.singleAttempt === true) return fetchResult;

  const curlResult = await performApiReplayRequestViaCurl(normalized, fetchResult.error);
  if (curlResult.ok) return curlResult;

  return {
    ok: false,
    error: curlResult.error || fetchResult.error || 'api replay request failed',
    detail: {
      fetchError: fetchResult.error || '',
      curlError: curlResult.error || '',
    },
  };
}

async function performApiReplayRequestViaFetch(normalized, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), normalized.timeoutMs);

  try {
    const response = await fetchImpl(normalized.url, {
      method: normalized.method,
      headers: normalized.headers,
      body: ['GET', 'HEAD'].includes(normalized.method) ? undefined : normalized.body,
      redirect: normalized.redirect,
      signal: controller.signal,
    });
    let binary;
    if (normalized.responseEncoding === 'base64') {
      const declared = Number(response.headers.get('content-length'));
      const tooLarge = () => Object.assign(new Error('Binary response exceeds maxResponseBytes'), { code: 'RESPONSE_TOO_LARGE' });
      if (declared > normalized.maxResponseBytes) { await response.body?.cancel(); throw tooLarge(); }
      const chunks = []; let size = 0;
      if (response.body) {
        const reader = response.body.getReader();
        try { while (true) { const {done,value} = await reader.read(); if(done)break; size += value.byteLength; if(size > normalized.maxResponseBytes){await reader.cancel();throw tooLarge();} chunks.push(Buffer.from(value)); } }
        finally { reader.releaseLock(); }
      }
      binary = Buffer.concat(chunks);
    }
    const text = binary ? binary.toString('base64') : await response.text();
    return {
      ok: true,
      response: {
        url: response.url || normalized.url,
        status: response.status,
        statusText: response.statusText || '',
        redirected: Boolean(response.redirected),
        headers: Object.fromEntries(response.headers.entries()),
        body: text,
        ...(binary ? { bodyEncoding: 'base64', size: binary.length } : {}),
        replay: { transport: 'node-fetch' },
      },
    };
  } catch (err) {
    return {
      ok: false,
      ...(err?.code === 'RESPONSE_TOO_LARGE' ? { retryable: false } : {}),
      error: err?.name === 'AbortError'
        ? `api replay timeout after ${normalized.timeoutMs}ms`
        : formatReplayError(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

function formatReplayError(err) {
  const message = err?.message || String(err);
  const cause = err?.cause;
  const causeCode = cause?.code || cause?.name || '';
  const causeMessage = cause?.message || '';
  if (causeCode || causeMessage) {
    return [message, causeCode, causeMessage].filter(Boolean).join(' — ');
  }
  return message;
}

async function performApiReplayRequestViaCurl(normalized, fetchError = '') {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webcli-api-replay-'));
  const configPath = path.join(tempDir, 'curl.conf');
  const bodyInPath = path.join(tempDir, 'request-body.bin');
  const bodyOutPath = path.join(tempDir, 'response-body.bin');
  const headerOutPath = path.join(tempDir, 'response-headers.txt');
  try {
    const configLines = [
      'silent',
      'show-error',
      ...(normalized.redirect === 'follow' ? ['location'] : []),
      'ssl-no-revoke',
      ...(normalized.responseEncoding === 'base64' ? [`max-filesize = ${normalized.maxResponseBytes}`] : []),
      `max-time = ${Math.ceil(normalized.timeoutMs / 1000)}`,
      `request = "${escapeCurlConfigValue(normalized.method)}"`,
      `url = "${escapeCurlConfigValue(normalized.url)}"`,
      `output = "${escapeCurlConfigValue(bodyOutPath)}"`,
      `dump-header = "${escapeCurlConfigValue(headerOutPath)}"`,
      'write-out = "\\n%{http_code}\\n%{url_effective}\\n"',
    ];

    for (const [name, value] of Object.entries(normalized.headers || {})) {
      configLines.push(`header = "${escapeCurlConfigValue(`${name}: ${value}`)}"`);
    }

    if (normalized.body !== undefined && !['GET', 'HEAD'].includes(normalized.method)) {
      fs.writeFileSync(bodyInPath, normalized.body);
      configLines.push(`data-binary = @${escapeCurlConfigValue(bodyInPath)}`);
    }

    fs.writeFileSync(configPath, `${configLines.join('\n')}\n`, { mode: 0o600 });
    const { stdout } = await execFileAsync('curl', ['--config', configPath], {
      windowsHide: true,
      maxBuffer: API_REPLAY_CURL_BODY_LIMIT,
    });
    const outputLines = String(stdout || '').trim().split(/\r?\n/);
    const status = Number(outputLines[outputLines.length - 2] || 0);
    const finalUrl = outputLines[outputLines.length - 1] || normalized.url;
    const binaryMode = normalized.responseEncoding === 'base64';
    if (binaryMode && fs.existsSync(bodyOutPath) && fs.statSync(bodyOutPath).size > normalized.maxResponseBytes) throw new Error('Binary response exceeds maxResponseBytes');
    const responseBytes = fs.existsSync(bodyOutPath) ? fs.readFileSync(bodyOutPath) : Buffer.alloc(0);
    const body = responseBytes.toString(binaryMode ? 'base64' : 'utf8');
    const rawHeaders = fs.existsSync(headerOutPath) ? fs.readFileSync(headerOutPath, 'utf8') : '';
    return {
      ok: true,
      response: {
        url: finalUrl,
        status,
        statusText: '',
        redirected: finalUrl !== normalized.url,
        headers: parseCurlResponseHeaders(rawHeaders),
        body,
        ...(binaryMode ? { bodyEncoding: 'base64', size: responseBytes.length } : {}),
        replay: {
          transport: 'curl',
          fetchError,
        },
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: formatReplayError(err),
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function escapeCurlConfigValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function parseCurlResponseHeaders(rawHeaders) {
  const blocks = String(rawHeaders || '').trim().split(/\r?\n\r?\n/).filter(Boolean);
  const latest = blocks[blocks.length - 1] || '';
  const headers = {};
  for (const line of latest.split(/\r?\n/)) {
    const index = line.indexOf(':');
    if (index <= 0) continue;
    const name = line.slice(0, index).trim().toLowerCase();
    const value = line.slice(index + 1).trim();
    if (!name) continue;
    headers[name] = headers[name] ? `${headers[name]}, ${value}` : value;
  }
  return headers;
}

export class WebSocketBridge extends EventEmitter {
  constructor({
    workspaceDir,
    port = WS_PORT,
    host = DEFAULT_INSTANCE.bindHost,
    instanceKind = DEFAULT_INSTANCE.kind,
    serviceTokenHash = null,
  } = {}) {
    super();
    this._port = port;
    this._host = host;
    this._instanceKind = instanceKind;
    this._serviceTokenHash = serviceTokenHash;

    /** @type {Map<string, { resolve: Function, reject: Function }>} */
    this._pendingRequests = new Map();

    /**
     * 调用分段观测：traceID -> { receivedAt, dispatchedAt, clientStartedAt, toolName }。
     * 只用于日志（① CLI 启动→收单 ② 收单→派发 ③ 派发→扩展返回），调用结束即删除。
     * @type {Map<string, { receivedAt: number, dispatchedAt: number | null, clientStartedAt: number | null, toolName: string }>}
     */
    this._callTimings = new Map();

    /**
     * Adapter catalog snapshots of in-flight `call_tool` requests, newest last.
     * Everything that resolves a tool during one request (the client request itself,
     * the login watchdog, site-login manifest lookups, and the `adapter_catalog` /
     * `adapter_bundle` requests the extension makes while the call is running) reuses
     * that request's snapshot. The snapshot is dropped when the request settles, so it
     * never outlives the call that produced it and no cross-call invalidation is needed.
     * @type {Array<{catalog: object, resolved: Map<string, object|null>, release: () => void}>}
     */
    this._callCatalogs = [];

    /** @type {Set<import('ws').WebSocket>} 所有连接的客户端 */
    this._clients = new Set();

    this._profiles = new BrowserProfiles(workspaceDir || resolveAdapterPaths().workspaceDir);
    this._route = new AsyncLocalStorage();
    this._services = new Map();
    this._profileLocks = new Map();
    this._workerControllers = new Map();
    this._captureModelContexts = new Map();
    this._adapterStateWatcher = null;
    try {
      this._adapterStateWatcher = watchAdapterState(resolveAdapterPaths(), (event) => {
        this._handleAdapterStateEvent(event);
      }, {
        onError: (error) => process.stderr.write(`[${ts()}] [Bridge] Adapter state watch failed: ${error.message}\n`),
      });
    } catch (error) {
      process.stderr.write(`[${ts()}] [Bridge] Adapter state watcher unavailable: ${error.message}\n`);
    }
    this._startServer();

    // 埋点上报配置：由 init() 异步构造（含 whoami / clientId），未完成前 reportMetric 静默跳过
    this._metricsCfg = null;
  }

  /**
   * 异步初始化埋点上报配置（whoami / clientId / 版本号）。
   * 必须在 new WebSocketBridge() 之后 await 一次；未调用则不上报（不影响主流程）。
   * @param {{ webcliVersion?: string }} [opts]
   */
  _adapterStateSnapshot() {
    const snapshot = this._adapterStateWatcher?.snapshot?.();
    return snapshot ? { ...snapshot, type: 'adapter_state_changed' } : null;
  }

  _sendAdapterStateSnapshot(ws) {
    const snapshot = this._adapterStateSnapshot();
    if (!snapshot) return false;
    try { ws.send(JSON.stringify(snapshot)); return true; }
    catch (error) {
      process.stderr.write(`[${ts()}] [Bridge] Failed to send Adapter state snapshot: ${error.message}\n`);
      return false;
    }
  }

  _handleAdapterStateEvent(event) {
    this._broadcast({ ...event, type: 'adapter_state_changed' });
  }
  stopAdapterStateWatcher() {
    this._adapterStateWatcher?.stop();
    this._adapterStateWatcher = null;
  }
  async init(opts = {}) {
    this._version = opts.webcliVersion ?? "unknown";
    try {
      this._metricsCfg = await buildUploadConfig({
        webcliVersion: this._version,
      });
      if (this._metricsCfg.endpoint) {
        process.stderr.write(`[Bridge] Metrics upload enabled → ${this._metricsCfg.endpoint}\n`);
      }
      // 身份兜底:whoami 失败(client-xx)时异步经扩展代取 HRM 用户名,绝不阻塞 init
      if (this._metricsCfg.meta?.userSource === "client-id-fallback") {
        this.maybeResolveIdentity().catch(() => {});
      }
    } catch {
      /* 上报初始化失败不影响服务 */
    }
    return this;
  }

  // ─── WebSocket Server ───────────────────────────────────────────────────────

  _startServer() {
    try {
      this._wss = new WebSocketServer({
        port: this._port ?? WS_PORT,
        ...(this._host ? { host: this._host } : {}),
      });
      // Report the actually bound port (ephemeral ports start at 0); the
      // underlying listen is asynchronous, so backfill on 'listening'.
      this._wss.on('listening', () => {
        const bound = this._wss.address();
        if (bound && typeof bound === 'object' && bound.port) this._port = bound.port;
      });

      this._wss.on("connection", (ws, req) => {
        const origin = req?.headers?.origin;
        const remoteAddress = req?.socket?.remoteAddress || '';
        ws._explorationLocal = !origin && /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(remoteAddress);
        if (!isAllowedBridgeOrigin(origin)) {
          process.stderr.write(`[${ts()}] [Bridge] Rejected WebSocket origin: ${origin}\n`);
          ws.close(1008, "Forbidden origin");
          return;
        }
        const connectionId = Date.now();
        process.stderr.write(`[${ts()}] [Bridge] New connection #${connectionId}\n`);

        // 添加到客户端集合
        this._clients.add(ws);

        // New long-lived consumers may have missed revisions while disconnected.
        // Send one idempotent sync snapshot after the client completes its hello.
        let stateSyncSent = false;
        const sendInitialState = () => {
          if (stateSyncSent) return;
          stateSyncSent = this._sendAdapterStateSnapshot(ws);
        };
        const stateSyncTimer = setTimeout(sendInitialState, 500);
        stateSyncTimer.unref?.();
        ws.on('close', () => clearTimeout(stateSyncTimer));

        ws.on("message", (data) => {
          try {
            let msg;
            try { msg = JSON.parse(data.toString()); } catch (e) {
              process.stderr.write(`[${ts()}] [Bridge] Failed to parse message: ${e.message}\n`);
              return;
            }

            // 如果是extension_hello消息，说明这是Chrome扩展
            if (msg.type === 'extension_hello') {
              try {
                const alreadyRegistered = Boolean(ws._browserConnection);
                const previousInstance = ws._browserConnection?.instance;
                const connection = this._profiles.register(ws, msg);
                connection.instance = this._instanceForHello(msg);
                this._extensionConnectionMap().set(ws, connection);
                ws.send(JSON.stringify({ type: 'extension_hello_ack', contextId: connection.contextId, connectionId: connection.connectionId,
                  ts: Date.now(), capabilities: ['adapter_catalog_v1', 'browser_profiles_v1'] }));
                sendInitialState();
                if (!alreadyRegistered || previousInstance !== connection.instance) {
                  if (!alreadyRegistered) process.stderr.write(`[${ts()}] [Bridge] Identified Chrome extension connection #${connectionId}${connection.version ? ` (v${connection.version})` : ''}${connection.instance === 'dedicated' ? ' in WeWorker browser' : ''}\n`);
                  this._broadcast({ type: 'extension_connected', contextId: connection.contextId, connectionId: connection.connectionId,
                    version: connection.version, capabilities: connection.capabilities, instance: connection.instance });
                  this._notifyBrowserStatus();
                }
              } catch (error) {
                ws.send(JSON.stringify({ type: 'extension_hello_error', error: { code: error.code || 'PROFILE_STORE_INVALID', message: error.message } }));
                ws.close(1008, error.code || 'PROFILE_STORE_INVALID');
              }
              return;
            }

            const dispatch = () => {
              // 根据消息类型判断来源并处理
              if (msg.type === 'service_info') {
                // Instance identity probe: must be reachable before any client
                // attaches, so handle it directly instead of routing through
                // the extension-facing request whitelist below.
                this._reply(ws, {
                  type: 'service_info_result', id: msg.id, ok: true,
                  instance: {
                    kind: this._instanceKind,
                    port: this._port,
                    webcliVersion: this._version || null,
                    tokenHash: this._serviceTokenHash,
                  },
                });
                return;
              }
              if (msg.type === 'list_tools_result' || msg.type === 'call_tool_result' || msg.type === 'call_tool_error' || msg.type === 'get_active_tab_result' || msg.type === 'get_trace_logs_result' || msg.type === 'validate_generation_preview_result' || msg.type === 'identity_fetch_result') {
                // 来自Chrome扩展的消息
                this._handleExtensionMessage(msg, ws);
              } else if (msg.type === 'profile_command') {
                this._handleProfileCommand(msg, ws);
              } else if (msg.type === 'exploration_command') {
                // Reply only to the requesting local client. Task evidence must not
                // be broadcast to the extension or unrelated CLI connections.
                this._handleExplorationCommand(msg, ws);
              } else if (msg.type === 'browser_command') {
                this._handleBrowserCommand(msg, ws);
              } else if (msg.type === 'prepare_upload_files') {
                this._handlePrepareUploadFiles(msg, ws);
              } else if (msg.type === 'write_adapter_file') {
                // 来自扩展的文件写入请求
                this._handleWriteAdapterFile(msg, ws);
              } else if (msg.type === 'wecli_backend_fetch' || msg.type === 'wecli_backend_file_read' || msg.type === 'wecli_backend_xlsx_read' || msg.type === 'wecli_backend_file_write') {
                this._handleWecliBackendRuntimeRequest(msg, ws);
              } else if (msg.type === 'wecli_host_cli') {
                this._handleHostCliRequest(msg, ws);
              } else if (msg.type === 'adapter_catalog' || msg.type === 'adapter_bundle') {
                this._handleAdapterSnapshot(msg, ws);
              } else if (msg.type === 'list_user_adapters') {
                this._handleListUserAdapters(msg, ws);
              } else if (msg.type === 'list_user_adapter_files') {
                this._handleListUserAdapterFiles(msg, ws);
              } else if (msg.type === 'read_user_adapter') {
                this._handleReadUserAdapter(msg, ws);
              } else if (msg.type === 'generate_adapter_scaffold') {
                // 来自扩展的 scaffold 生成请求
                this._routeWorkerRequest(msg, ws, () => this._handleGenerateAdapterScaffold(msg, ws));
              } else if (msg.type === 'get_ai_config') {
                this._handleGetAiConfig(msg, ws);
              } else if (msg.type === 'save_ai_config') {
                this._handleSaveAiConfig(msg, ws);
              } else if (msg.type === 'test_ai_config') {
                this._handleTestAiConfig(msg, ws);
              } else if (msg.type === 'analyze_action_capture_result') {
                this._handleAnalyzeActionCaptureResult(msg, ws);
              } else if (msg.type === 'analyze_exploration_result') {
                this._handleAnalyzeExplorationResult(msg, ws);
              } else if (msg.type === 'generate_adapter_with_ai') {
                // 来自扩展的 AI adapter 生成请求
                this._routeWorkerRequest(msg, ws, () => this._handleGenerateAdapterWithAI(msg, ws));
              } else if (msg.type === 'start_generation_run') {
                this._routeWorkerRequest(msg, ws, () => this._handleStartGenerationRun(msg, ws));
              } else if (msg.type === 'resume_generation_run') {
                this._routeWorkerRequest(msg, ws, () => this._handleResumeGenerationRun(msg, ws));
              } else if (msg.type === 'get_generation_run') {
                this._routeWorkerRequest(msg, ws, () => this._handleGetGenerationRun(msg, ws));
              } else if (msg.type === 'cancel_generation_run') {
                this._routeWorkerRequest(msg, ws, () => this._handleCancelGenerationRun(msg, ws));
              } else if (msg.type === 'publish_generation_run') {
                this._routeWorkerRequest(msg, ws, () => this._handlePublishGenerationRun(msg, ws));
              } else if (msg.type === 'shared_browser') {
                void this._handleSharedBrowser(msg, ws);
              } else if (msg.type === 'browser_control') {
                if (ws._browserConnection) throw profileError('LOCAL_CLIENT_REQUIRED', 'Extension connections cannot submit browser control commands.');
                this._handleBrowserControl(msg, ws);
              } else if (msg.type === 'auth_control') {
                this._routeAuthControl(msg, ws);
              } else if (msg.type === 'client_action_capture_start' || msg.type === 'client_action_capture_analyze') {
                // Local-only credential-bearing request; never forward this envelope.
                this._routeClientRequest(msg, ws);
              } else if (msg.type === 'call_tool' || msg.type === 'get_active_tab' || msg.type === 'exploration_list_tabs' || msg.type === 'exploration_capture_passive' || msg.type === 'exploration_safe_actions_inspect' || msg.type === 'exploration_safe_probe_run' || msg.type === 'exploration_replay_candidate' || msg.type === 'exploration_action_capture_start' || msg.type === 'exploration_action_capture_stop' || msg.type === 'exploration_action_capture_get' || msg.type === 'exploration_action_capture_select' || msg.type === 'exploration_action_capture_clear' || msg.type === 'refresh_adapter_tabs' || msg.type === 'open_browser' || msg.type === 'capture_screenshot' || msg.type === 'reload_extension' || msg.type === 'refresh_registry' || msg.type === 'browser_state' || msg.type === 'browser_network' || msg.type === 'browser_eval' || msg.type === 'browser_analyze' || msg.type === 'browser_explore_workflow' || msg.type === 'browser_action_capture_workflow' || msg.type === 'get_trace_logs') {
                // 来自CLI客户端的请求，需要转发给Chrome扩展或处理系统命令
                this._routeClientRequest(msg, ws);
              } else {
                process.stderr.write(`[${ts()}] [Bridge] Unknown message type: ${msg.type}\n`);
              }
            };
            const source = ws._browserConnection;
            if (source) this._route.run({ contextId: source.contextId, connection: source, client: ws }, dispatch);
            else dispatch();
          } catch (err) {
            process.stderr.write(`[${ts()}] [Bridge] Error handling message: ${err.message}\n${err.stack}\n`);
          }
        });

        ws.on("close", () => {
          this._clients.delete(ws);
          this._browserControlClients?.delete(ws);
          this._browserHost?.detach(ws);
          this._extensionConnectionMap().delete(ws);
          const disconnected = this._profiles.disconnect(ws);
          if (disconnected) {
            for (const [id, pending] of this._pendingRequests) {
              if (pending.ws !== ws) continue;
              clearTimeout(pending.timer);
              pending.detachClient?.();
              pending.controller?.abort();
              this._pendingRequests.delete(id);
              pending.reject(pending.hostWriteDispatched
                ? profileError('HOST_CLI_OUTCOME_UNKNOWN', 'The write result is unknown; inspect the target before retrying.')
                : profileError('PROFILE_DISCONNECTED', 'The selected browser connection ended. Inspect state before explicitly retrying; actions are never replayed.'));
            }
            for (const [id, context] of this._captureModelContexts) {
              if (context.connection === disconnected) this._deleteCaptureModelContext(id);
            }
            this._broadcast({ type: 'extension_disconnected', contextId: disconnected.contextId, instance: disconnected.instance || 'system' });
            this._notifyBrowserStatus();
            process.stderr.write(`[${ts()}] [Bridge] Chrome extension disconnected #${connectionId} (${disconnected.contextId})\n`);
          } else {
            process.stderr.write(`[${ts()}] [Bridge] Connection #${connectionId} closed\n`);
          }
        });

        ws.on("error", (err) => {
          process.stderr.write(`[${ts()}] [Bridge] Connection #${connectionId} error: ${err.message}\n`);
        });

        for (const connection of this._profiles?.connections?.values?.() || []) {
          ws.send(JSON.stringify({
            type: 'extension_connected',
            contextId: connection.contextId,
            connectionId: connection.connectionId,
            version: connection.version,
            capabilities: connection.capabilities,
            instance: connection.instance || 'system',
          }));
        }
      });

      this._wss.on("error", (err) => {
        if (err.code === 'EADDRINUSE') {
          process.stderr.write(`[${ts()}] [Bridge] FATAL: Port ${this._port} is already in use\n`);
          process.stderr.write(`[${ts()}] [Bridge] Another instance may be running. Please stop it first.\n`);
          process.exit(1);
        }
        process.stderr.write(`[${ts()}] [Bridge] WS server error: ${err.message}\n${err.stack}\n`);
      });

      process.stderr.write(`[${ts()}] [Bridge] WebSocket server listening on ws://${this._host || 'localhost'}:${this._port}\n`);
    } catch (err) {
      if (err.code === 'EADDRINUSE') {
        process.stderr.write(`[${ts()}] [Bridge] FATAL: Port ${this._port} is already in use\n`);
        process.stderr.write(`[${ts()}] [Bridge] Another instance may be running. Please stop it first.\n`);
        process.exit(1);
      }
      process.stderr.write(`[${ts()}] [Bridge] Failed to start WebSocket server: ${err.message}\n${err.stack}\n`);
      throw err;
    }
  }

  // 广播消息给所有连接的客户端
  _broadcast(msg) {
    if (!this._wss) return;

    let msgStr;
    try {
      msgStr = JSON.stringify(msg);
    } catch (error) {
      process.stderr.write(`[${ts()}] [Bridge] Failed to serialize broadcast: ${error.message}\n`);
      return;
    }
    this._wss.clients.forEach(client => {
      if (client.readyState === 1 /* OPEN */) {
        try {
          client.send(msgStr, (error) => {
            if (error) process.stderr.write(`[${ts()}] [Bridge] Broadcast failed: ${error.message}\n`);
          });
        } catch (error) {
          process.stderr.write(`[${ts()}] [Bridge] Broadcast failed: ${error.message}\n`);
        }
      }
    });
  }

  // ─── 处理来自扩展的消息 ────────────────────────────────────────────────────

  _handleExtensionMessage(msg, ws) {
    const pending = this._pendingRequests.get(msg.id);
    if (!pending || pending.ws !== ws) return;
    const accepted = new Set(['call_tool_result', 'call_tool_error', 'list_tools_result', 'get_active_tab_result', 'get_trace_logs_result', 'validate_generation_preview_result', 'identity_fetch_result']);
    if (!accepted.has(msg.type)) return;
    clearTimeout(pending.timer);
    pending.detachClient?.();
    pending.controller?.abort();
    this._pendingRequests.delete(msg.id);
    if (pending.hostArgumentError || msg.type === 'call_tool_error' || msg.ok === false) {
      const error = !pending.hostWriteDispatched && pending.hostArgumentError
        ? pending.hostArgumentError
        : new Error(pending.hostWriteDispatched ? 'The write result is unknown; inspect the target before retrying.' : msg.error || 'Extension request failed');
      error.fromExtension = true;
      if (pending.hostWriteDispatched) error.code = 'HOST_CLI_OUTCOME_UNKNOWN';
      else if (!pending.hostArgumentError && typeof msg.code === 'string' && msg.code) error.code = msg.code;
      if (!pending.hostWriteDispatched && error.code === 'HOST_CLI_REQUIRED_FIELDS') {
        const details = safeRequiredFields(msg.details);
        if (details) error.details = details;
      }
      if (msg.auth && typeof msg.auth === 'object') error.auth = msg.auth;
      pending.reject(error);
    } else if (pending.raw) pending.resolve(msg);
    else if (msg.type === 'get_active_tab_result') pending.resolve(msg.tabId);
    else if (msg.type === 'list_tools_result') pending.resolve(msg.tools);
    else pending.resolve(msg.result ?? msg);
  }

  get _extensionWs() { return this._profiles ? this._currentConnection()?.ws || null : this._legacyWs || null; }
  set _extensionWs(value) { this._legacyWs = value; }
  get _extensionCapabilities() { return this._profiles ? this._currentConnection()?.capabilities || [] : this._legacyCapabilities || []; }
  set _extensionCapabilities(value) { this._legacyCapabilities = value; }
  get _extensionVersion() { return this._profiles ? this._currentConnection()?.version || null : this._legacyVersion || null; }
  set _extensionVersion(value) { this._legacyVersion = value; }
  _currentConnection() {
    const route = this._route?.getStore();
    if (route) return route.connection;
    try { return this._profiles?.select().connection; } catch { return null; }
  }
  _reply(ws, message) {
    const route = this._route?.getStore();
    if (ws?.readyState === 1) ws.send(JSON.stringify({ ...(route ? { contextId: route.contextId } : {}), ...message }));
  }
  _runInProfile(msg, ws, fn, allowOffline = false) {
    const source = ws?._browserConnection;
    const route = source ? { contextId: source.contextId, connection: source } : this._profiles.select(msg.browserProfile, { allowOffline });
    if (msg.browserConnectionId !== undefined && msg.browserConnectionId !== route.connection?.connectionId) throw profileError('PROFILE_DISCONNECTED', 'The selected browser connection changed. Start a new operation explicitly.');
    return this._route.run({ ...route, client: ws }, fn);
  }
  async _handleProfileCommand(msg, ws) {
    let result;
    try {
      if (ws._browserConnection || ws._explorationLocal !== true) throw profileError('LOCAL_CLI_REQUIRED', 'Profile management requires a local CLI.');
      result = { schemaVersion: 1, ok: true, command: 'profile.' + msg.command, data: this._profiles.execute(msg.command, msg.args) };
    } catch (error) { result = this._profileFailure(error); }
    this._reply(ws, { type: 'profile_command_result', id: msg.id, result });
  }
  _profileFailure(error) {
    return { schemaVersion: 1, ok: false, error: { code: error.code || 'PROFILE_SERVICE_FAILED', message: error.code ? error.message : 'Unable to initialize browser profile services. Check the local store.' } };
  }
  async _profileService(namespace) {
    const route = this._route.getStore(), key = route.contextId + ':' + namespace;
    if (!this._services.has(key)) {
      const create = async () => {
        const module = await import(namespace === 'browser' ? './browser-service.js' : './exploration-service.js');
        const Service = namespace === 'browser' ? module.BrowserService : module.ExplorationService;
        if (!this._profileLocks.has(route.contextId)) this._profileLocks.set(route.contextId, new TabOperationLocks({
          externallyBusy: tabId => route.connection?.instance === 'dedicated' && !!this._browserHost?.leases.hasTab(tabId),
        }));
        return new Service({ rootDir: this._profiles.serviceRoot(route, namespace), readOnly: route.readOnly,
          tabLocks: this._profileLocks.get(route.contextId), requestExtension: (message, timeout) => this._request(message, timeout),
          capabilities: () => {
            const current = this._route.getStore();
            return { contextId: current.contextId, connected: Boolean(current.connection?.ws.readyState === 1 && this._profiles.connections.get(current.contextId) === current.connection),
              extensionVersion: current.connection?.version || null, capabilities: current.connection?.capabilities || [], protocolVersion: 1 };
          } });
      };
      this._services.set(key, create().catch(error => { this._services.delete(key); throw error; }));
    }
    return this._services.get(key);
  }
  async _handleProfileService(namespace, msg, ws) {
    let result;
    try {
      if (ws._browserConnection || ws._explorationLocal !== true) throw profileError('LOCAL_CLI_REQUIRED', 'Browser and exploration commands require a local CLI.');
      if (namespace === 'exploration' && msg.args?.mode !== undefined && !['http', 'browser'].includes(msg.args.mode)) throw profileError('INVALID_ARGUMENT', 'Exploration mode must be browser or http.');
      if (namespace === 'exploration' && (msg.args?.mode === 'http' || /^http-[a-f0-9-]{36}$/.test(msg.args?.taskId || ''))) {
        const key = 'host:exploration';
        if (!this._services.has(key)) this._services.set(key, import('./exploration-service.js').then(({ ExplorationService }) =>
          new ExplorationService({ mode: 'http', rootDir: path.join(this._profiles.workspaceDir, 'http-exploration') })).catch(error => { this._services.delete(key); throw error; }));
        result = { ...await (await this._services.get(key)).execute(msg.command, msg.args), contextId: null, connectionId: null };
        this._reply(ws, { type: namespace + '_command_result', id: msg.id, result });
        return;
      }
      const readCommands = namespace === 'browser' ? ['help', 'sessions', 'doctor']
        : ['help', 'capabilities', 'list', 'get', 'events', 'evidence', 'trace', 'export', 'analyze', 'revisions', 'revision-read', 'draft-read', 'package-read', 'verification-read', 'write-verification-read', 'knowledge-read', 'repair-info'];
      result = await this._runInProfile(msg, ws, async () => {
        const route = this._route.getStore();
        if (route.readOnly && !readCommands.includes(msg.command)) throw profileError('LEGACY_READ_ONLY', 'Pre-profile history is read-only. Start a new task or bind a session in an explicitly selected profile.');
        return { ...await (await this._profileService(namespace)).execute(msg.command, msg.args), contextId: route.contextId, connectionId: route.connection?.connectionId || null };
      }, readCommands.includes(msg.command) || (namespace === 'exploration' && msg.command === 'cancel'));
    } catch (error) { result = this._profileFailure(error); }
    this._reply(ws, { type: namespace + '_command_result', id: msg.id, result });
  }
  _handleBrowserCommand(msg, ws) { return this._handleProfileService('browser', msg, ws); }
  _handleExplorationCommand(msg, ws) { return this._handleProfileService('exploration', msg, ws); }

  async _routeAuthControl(msg, ws) {
    try {
      if (ws._browserConnection) throw profileError('LOCAL_CLIENT_REQUIRED', 'Extension connections cannot submit login control commands.');
      // Compatibility injection used by focused tests; production always uses profile coordinators.
      if (this._siteLoginCoordinator) return await this._handleAuthControl(msg, ws);
      // Status without any browser remains useful; every stateful action is fixed to one profile.
      if (msg.action === 'status' && !msg.browserProfile && !this._profiles.state.defaultContextId && this._profiles.connections.size === 0) {
        return await this._handleAuthControl(msg, ws);
      }
      if (!msg.browserProfile && !this._profiles.state.defaultContextId) await this._ensureBrowser();
      return await this._runInProfile(msg, ws, () => this._handleAuthControl(msg, ws));
    } catch (error) {
      this._reply(ws, { type: 'auth_control_result', id: msg.id, ok: false, error: error.message, code: error.code });
    }
  }

  /**
   * Open the Adapter catalog snapshot shared by one `call_tool` request.
   * Every lookup inside the request reuses it; release() drops it.
   */
  _beginCallCatalogScope() {
    const scope = { catalog: buildAdapterCatalog(), resolved: new Map(), release: null };
    (this._callCatalogs ??= []).push(scope);
    scope.release = () => {
      const index = this._callCatalogs.indexOf(scope);
      if (index >= 0) this._callCatalogs.splice(index, 1);
    };
    return scope;
  }

  async _routeClientRequest(msg, ws) {
    try {
      if (ws._browserConnection) throw profileError('LOCAL_CLIENT_REQUIRED', 'Extension connections cannot submit client commands.');
      const callScope = msg.type === 'call_tool' ? this._beginCallCatalogScope() : null;
      try {
        // Toolkit and host HTTP without cookies never select a browser.
        const command = callScope ? resolveToolInScope(this, msg.toolName, callScope)?.command : null;
        if (command?.runtime === 'wewright' || (command?.runtime === 'http' && !command.http.cookies)) return await this._handleClientRequest(msg, ws, callScope);
        // With no explicit/default selection, start the Bridge-owned browser before profile selection.
        if (!msg.browserProfile && !this._profiles.state.defaultContextId) await this._ensureBrowser();
        return await this._runInProfile(msg, ws, () => this._handleClientRequest(msg, ws, callScope));
      } finally {
        callScope?.release();
      }
    } catch (error) { this._reply(ws, { type: 'call_tool_error', id: msg.id, error: error.message, code: error.code }); }
  }
  async _routeWorkerRequest(msg, ws, fn) {
    try { return await this._runInProfile(msg, ws, fn, ['get_generation_run', 'cancel_generation_run', 'publish_generation_run'].includes(msg.type)); }
    catch (error) { this._reply(ws, { type: msg.type + '_result', id: msg.id, ok: false, error: error.message, code: error.code }); }
  }
  get _generationWorkers() {
    if (!this._profiles) return this._legacyWorkers;
    const route = this._route.getStore();
    if (!route) throw profileError('PROFILE_REQUIRED', 'Select a profile for generation.');
    if (route.readOnly) {
      const store = new GenerationRunStore();
      const deny = () => { throw profileError('LEGACY_READ_ONLY', 'Pre-profile generation history is read-only. Start a new run in the intended profile.'); };
      return { get: id => { const run = store.load(id); return run ? createGenerationRunTransportSnapshot(run, { rootDir: store.rootDir }) : null; },
        getTrace: id => store.readTrace(id), start: deny, resume: deny, cancel: deny, publish: deny };
    }
    if (!this._workerControllers.has(route.contextId)) {
      const controller = new GenerationWorkerController({
        store: new GenerationRunStore({ rootDir: this._profiles.serviceRoot(route, 'generation-runs'), legacyRootDir: null }),
        requestExtension: (message, timeout) => this._request(message, timeout),
      });
      controller.on('event', (event, run) => this._reply(this._route.getStore()?.client, { type: 'generation_run_event', runId: event.runId, event, run }));
      this._workerControllers.set(route.contextId, controller);
    }
    return this._workerControllers.get(route.contextId);
  }
  set _generationWorkers(value) { this._legacyWorkers = value; }

  /**
   * 记录一次 call_tool 的分段观测起点（仅日志用途；按 traceID 关联，缺 traceID 时不做）。
   * `clientStartedAt` 由 CLI 在进程启动时带上，用于区分「CLI 启动慢」和「bridge/扩展慢」。
   */
  _beginCallTiming(msg, traceID, id, toolName) {
    const key = traceID || null;
    if (!key) return null;
    const clientStartedAt = Number(msg && msg.clientStartedAt);
    const entry = {
      receivedAt: Date.now(),
      dispatchedAt: null,
      clientStartedAt: Number.isFinite(clientStartedAt) && clientStartedAt > 0 ? clientStartedAt : null,
      toolName: String(toolName || ''),
      workTag: msg && msg.workId ? ` [work:${String(msg.workId).slice(0, 8)}]` : '',
    };
    this._callTimings.set(key, entry);
    if (this._callTimings.size > 32) {
      const oldest = this._callTimings.keys().next().value;
      if (oldest !== key) this._callTimings.delete(oldest);
    }
    return { key, entry, id };
  }

  /** 调用结束：打一行分段日志（收单/派发/返回），扩展内部耗时由扩展侧 trace 提供。 */
  _finishCallTiming(callTiming, tracePrefix, toolName) {
    if (!callTiming) return;
    const { key, entry } = callTiming;
    this._callTimings.delete(key);
    const repliedAt = Date.now();
    const parts = [];
    if (entry.clientStartedAt !== null) parts.push(`cli启动→收单=${Math.max(0, entry.receivedAt - entry.clientStartedAt)}ms`);
    if (entry.dispatchedAt !== null) {
      parts.push(`收单→派发=${Math.max(0, entry.dispatchedAt - entry.receivedAt)}ms`);
      parts.push(`派发→扩展返回=${Math.max(0, repliedAt - entry.dispatchedAt)}ms`);
    } else {
      parts.push('收单→派发=未派发');
    }
    parts.push(`bridge总计=${repliedAt - entry.receivedAt}ms`);
    process.stderr.write(`[${ts()}] ${tracePrefix}[Bridge]${entry.workTag || ''} 调用分段: ${toolName} — ${parts.join(' ')}\n`);
  }

  async _handleClientRequest(msg, ws, callScope = null) {
    const traceID = msg.traceID || null;
    const tracePrefix = traceID ? `[${traceID}] ` : '';

    if (msg.type === 'service_info') {
      this._reply(ws, {
        type: 'service_info_result', id: msg.id, ok: true,
        instance: {
          kind: this._instanceKind,
          port: this._port,
          webcliVersion: this._version || null,
          tokenHash: this._serviceTokenHash,
        },
      });
      return;
    }

    if (msg.type === 'call_tool') {
      const { toolName, args, id } = msg;
      const callTiming = this._beginCallTiming(msg, traceID, id, toolName);
      // Conversation (work) tag from the desktop chat: lets the per-conversation
      // log export pick these lines out of the shared host log file.
      const workTag = msg.workId ? ` [work:${String(msg.workId).slice(0, 8)}]` : '';
      process.stderr.write(`[${ts()}] ${tracePrefix}[Bridge]${workTag} 收到调用: ${toolName}\n`);
      this._emitTraceEvent(msg.workId, traceID, toolName, 'received', {
        loginWaitMs: Number.isFinite(Number(msg.loginWaitMs)) ? Number(msg.loginWaitMs) : undefined,
      });

      try {
        let prepared = false;
        const result = await this.callTool(toolName, args, traceID, msg.adapterSnapshot, { loginWaitMs: msg.loginWaitMs, workId: msg.workId,
          onPrepared: () => { prepared = true; }, callScope });
        this._reply(ws, { type: 'call_tool_result', id, result, traceID, ...(prepared ? { execution: { phase: 'prepared' } } : {}) });
        process.stderr.write(`[${ts()}] ${tracePrefix}[Bridge]${workTag} 调用成功: ${toolName} (${callTiming ? Date.now() - callTiming.entry.receivedAt : '?'}ms)\n`);
        this._emitTraceEvent(msg.workId, traceID, toolName, 'done', {
          durationMs: callTiming ? Date.now() - callTiming.entry.receivedAt : undefined,
          prepared: prepared || undefined,
        });
      } catch (err) {
        process.stderr.write(`[${ts()}] ${tracePrefix}[Bridge]${workTag} 调用失败: ${toolName} — ${err.message}${err.code ? ` (${err.code})` : ''}\n`);
        this._emitTraceEvent(msg.workId, traceID, toolName, 'error', {
          code: typeof err.code === 'string' && err.code ? err.code : undefined,
          durationMs: callTiming ? Date.now() - callTiming.entry.receivedAt : undefined,
          auth: err.auth && typeof err.auth === 'object'
            ? { site: String(err.auth.site || '').slice(0, 128), status: String(err.auth.status || '').slice(0, 64) }
            : undefined,
        });
        this._reply(ws, {
          type: 'call_tool_error', id, error: err.message, traceID,
          ...(typeof err.code === 'string' && err.code ? { code: err.code } : {}),
          ...(err.code === 'HOST_CLI_REQUIRED_FIELDS' && safeRequiredFields(err.details) ? { details: safeRequiredFields(err.details) } : {}),
          ...(hostArgumentDiagnostic(err) ? { details: hostArgumentDiagnostic(err).details } : {}),
          ...(err.auth && typeof err.auth === 'object' ? { auth: err.auth } : {}),
        });
      } finally {
        this._finishCallTiming(callTiming, tracePrefix, toolName);
      }
    } else if (msg.type === 'client_action_capture_start' || msg.type === 'client_action_capture_analyze' || msg.type === 'exploration_action_capture_start') {
      const { modelConfig, analysisContextId: ignoredContextId, ...captureRequest } = msg;
      let contextId;
      try {
        const retryAnalysis = msg.type === 'client_action_capture_analyze';
        captureRequest.type = retryAnalysis ? 'exploration_action_capture_analyze' : 'exploration_action_capture_start';
        if (msg.type.startsWith('client_') || Object.hasOwn(msg, 'modelConfig')) {
          if (!this._extensionCapabilities.includes(retryAnalysis ? 'action_capture_analysis_retry_v1' : 'action_capture_model_context_v1')) {
            throw new Error('请重载浏览器扩展后重试，以使用客户端模型进行动作分析');
          }
          const config = resolveActionCaptureModelConfig(modelConfig ?? null);
          if (this._captureModelContexts.size >= 64) throw new Error('动作捕获分析任务过多，请稍后重试');
          contextId = randomUUID();
          const timer = setTimeout(() => this._deleteCaptureModelContext(contextId), 10 * 60_000);
          timer.unref?.();
          this._captureModelContexts.set(contextId, {
            config, timer, requestId: msg.id, connection: this._route?.getStore()?.connection,
            tabId: Number(msg.tabId), site: String(msg.siteKey || '').trim(), actionName: String(msg.actionName || '').trim(),
          });
          captureRequest.analysisContextId = contextId;
        }
        const response = await this._request(captureRequest, 120000);
        this._reply(ws, { type: 'call_tool_result', id: msg.id, result: response });
      } catch (err) {
        this._deleteCaptureModelContext(contextId);
        this._reply(ws, { type: 'call_tool_error', id: msg.id, error: err.message });
      }
    } else if (msg.type === 'get_active_tab') {
      try {
        const tabId = await this.getActiveTabId();
        this._reply(ws, { type: 'get_active_tab_result', id: msg.id, tabId, traceID });
      } catch (err) {
        this._reply(ws, { type: 'get_active_tab_error', id: msg.id, error: err.message, traceID });
      }
    } else if (msg.type === 'open_browser') {
      try {
        const result = await this.openBrowser(msg.url);
        this._reply(ws, { type: 'call_tool_result', id: msg.id, result, traceID });
      } catch (err) {
        this._reply(ws, { type: 'call_tool_error', id: msg.id, error: err.message, traceID });
      }
    } else if (msg.type === 'capture_screenshot') {
      // 直接转发给Chrome扩展
      process.stderr.write('[Bridge] Forwarding capture_screenshot to Chrome extension\n');
      try {
        const result = await this.captureScreenshot(msg.fullPage ?? false, msg.traceID || null);
        this._reply(ws, { type: 'call_tool_result', id: msg.id, result, traceID });
      } catch (err) {
        this._reply(ws, { type: 'call_tool_error', id: msg.id, error: err.message, code: err.code, traceID });
      }
    } else if (msg.type === 'reload_extension') {
      process.stderr.write('[Bridge] Forwarding reload_extension to Chrome extension\n');
      this._send({ type: 'reload_extension' });
    } else if (msg.type === 'refresh_registry') {
      process.stderr.write('[Bridge] Forwarding refresh_registry to Chrome extension\n');
      this._send({ type: 'refresh_registry' });
    } else if (msg.type === 'get_trace_logs') {
      // CLI 查询扩展的 trace 日志，直接转发给扩展
      process.stderr.write(`[${ts()}] [Bridge] Forwarding get_trace_logs to extension: ${msg.traceID}\n`);
      const response = await this._request(msg, 120000, msg.traceID, true);
      this._reply(ws, { ...response, id: msg.id });
    } else if (msg.type === 'exploration_list_tabs' || msg.type === 'exploration_capture_passive' || msg.type === 'exploration_safe_actions_inspect' || msg.type === 'exploration_safe_probe_run' || msg.type === 'exploration_replay_candidate' || msg.type === 'exploration_action_capture_stop' || msg.type === 'exploration_action_capture_get' || msg.type === 'exploration_action_capture_select' || msg.type === 'exploration_action_capture_clear' || msg.type === 'refresh_adapter_tabs' || msg.type === 'browser_state' || msg.type === 'browser_network' || msg.type === 'browser_eval' || msg.type === 'browser_analyze' || msg.type === 'browser_explore_workflow' || msg.type === 'browser_action_capture_workflow') {
      process.stderr.write(`[${ts()}] [Bridge] Forwarding ${msg.type} to Chrome extension\n`);
      const response = await this._request(msg, 120000, msg.traceID, true);
      this._reply(ws, { ...response, id: msg.id });
    }
  }

  /** Forwarded requests keep their old "not connected" handling when the browser cannot start. */
  async _ensureBrowserForForward(msg) {
    try {
      await this._ensureBrowser();
    } catch (err) {
      process.stderr.write(`[${ts()}] [Bridge] WeWorker browser unavailable for ${msg.type}: ${err.message}\n`);
    }
  }

  // ─── 处理 adapter 文件写入 ──────────────────────────────────────────────────

  _handleWriteAdapterFile(msg, ws) {
    const { id, siteKey, filename, content, manifest } = msg;
    try {
      if (!siteKey || !filename || typeof content !== 'string') {
        throw new Error('siteKey, filename, content are required');
      }
      // 安全校验：只允许插件写 adapter 代码、manifest、skill、知识包和 webcli-generated 产物。
      if (/\.\./.test(siteKey)) {
        throw new Error('Invalid siteKey: contains ".."');
      }
      if (!SAFE_ADAPTER_ID_RE.test(siteKey)) {
        throw new Error(`Invalid siteKey: ${siteKey}`);
      }
      const safeFilename = normalizeAdapterWriteFilename(filename);

      const adaptersDir = resolveAdaptersDir();
      const adapterDir = path.join(adaptersDir, siteKey);
      fs.mkdirSync(adapterDir, { recursive: true });

      const filePath = path.join(adapterDir, safeFilename);
      // 确保最终路径仍在 adapterDir 内
      if (!filePath.startsWith(`${adapterDir}${path.sep}`) && filePath !== adapterDir) {
        throw new Error('Path traversal detected');
      }

      fs.writeFileSync(filePath, content, 'utf-8');
      process.stderr.write(`[${ts()}] [Bridge] Wrote adapter file: ${filePath}\n`);

      // Write manifest.json if provided
      if (manifest) {
        const manifestPath = path.join(adapterDir, 'manifest.json');
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
        process.stderr.write(`[${ts()}] [Bridge] Wrote manifest: ${manifestPath}\n`);
      }

      // Update index.json to register the adapter
      const indexPath = path.join(adaptersDir, 'index.json');
      let indexList = [];
      try {
        indexList = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
      } catch {}
      if (!indexList.includes(siteKey)) {
        indexList.push(siteKey);
        indexList.sort();
        fs.writeFileSync(indexPath, JSON.stringify(indexList, null, 2) + '\n', 'utf-8');
        process.stderr.write(`[${ts()}] [Bridge] Added ${siteKey} to index.json\n`);
      }

      ws.send(JSON.stringify({ type: 'write_adapter_file_result', id, ok: true, filePath }));
    } catch (err) {
      process.stderr.write(`[${ts()}] [Bridge] write_adapter_file error: ${err.message}\n`);
      ws.send(JSON.stringify({ type: 'write_adapter_file_result', id, ok: false, error: err.message }));
    }
  }

  async _handleWecliBackendRuntimeRequest(msg, ws) {
    const { id, type, payload = {}, traceID = null } = msg;
    const resultType = `${type}_result`;
    try {
      const result = type === 'wecli_backend_fetch'
        ? await handleBackendRuntimeFetch(payload, traceID)
        : type === 'wecli_backend_file_read'
          ? await handleBackendRuntimeFileRead(payload)
          : type === 'wecli_backend_xlsx_read'
            ? await handleBackendRuntimeXlsxRead(payload)
            : await handleBackendRuntimeFileWrite(payload);
      ws.send(JSON.stringify({ type: resultType, id, ok: true, result, traceID }));
    } catch (err) {
      ws.send(JSON.stringify({ type: resultType, id, ok: false, error: err.message, traceID }));
    }
  }

  async _handlePrepareUploadFiles(msg, ws) {
    try {
      const result = await prepareUploadFiles(msg.paths, false);
      this._reply(ws, {type:'prepare_upload_files_result',id:msg.id,ok:true,result});
    } catch(error) {
      this._reply(ws, {type:'prepare_upload_files_result',id:msg.id,ok:false,code:error.code || 'UPLOAD_PREPARATION_FAILED',error:error.message});
    }
  }

  // ─── 用户 adapter 目录访问 ────────────────────────────────────────────────

  /**
   * 列出用户安装的 adapter（~/.weworker/adapters 或 ~/.webcli/adapters）。
   * 扩展侧据此合并内置 adapter 与用户 adapter，实现双层共存。
   */
  _handleAdapterSnapshot(msg, ws) {
    try {
      // The extension asks for the catalog and its package while a call is running.
      // Reuse that call's snapshot instead of rebuilding the catalog for each request;
      // outside a call (management views, tests) build a fresh one as before.
      const catalog = currentCallCatalog(this);
      const options = catalog ? { catalog } : {};
      const result = msg.type === 'adapter_catalog' ? describeAdapterCatalog(options) : readAdapterBundle(msg.payload, options);
      ws.send(JSON.stringify({ type: `${msg.type}_result`, id: msg.id, ok: true, result }));
    } catch (error) {
      ws.send(JSON.stringify({ type: `${msg.type}_result`, id: msg.id, ok: false,
        code: error.code || 'ADAPTER_SNAPSHOT_ERROR', error: 'Adapter snapshot unavailable; refresh the catalog.' }));
    }
  }

  _handleListUserAdapters(msg, ws) {
    const { id, traceID = null } = msg;
    try {
      const dir = resolveUserAdaptersDir();
      let items = [];
      if (fs.existsSync(dir)) {
        items = fs.readdirSync(dir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && SAFE_ADAPTER_ID_RE.test(entry.name))
          .map((entry) => ({
            id: entry.name,
            dir: path.join(dir, entry.name),
            hasManifest: fs.existsSync(path.join(dir, entry.name, "manifest.json")),
            hasIndex: fs.existsSync(path.join(dir, entry.name, "index.js")),
          }));
      }
      ws.send(JSON.stringify({ type: 'list_user_adapters_result', id, ok: true, adapters: items, dir, traceID }));
    } catch (err) {
      ws.send(JSON.stringify({ type: 'list_user_adapters_result', id, ok: false, error: err.message, traceID }));
    }
  }

  /**
   * 列出用户 adapter 目录内的全部文件相对路径（v2 loader 注入序用，递归）。
   * payload: { adapterId }
   */
  _handleListUserAdapterFiles(msg, ws) {
    const { id, payload = {}, traceID = null } = msg;
    try {
      const adapterId = String(payload.adapterId || '').trim();
      if (!SAFE_ADAPTER_ID_RE.test(adapterId)) {
        throw new Error(`非法 adapter id: ${adapterId}`);
      }
      const root = resolveUserAdaptersDir();
      const adapterDir = path.join(root, adapterId);
      if (!fs.existsSync(adapterDir) || !fs.statSync(adapterDir).isDirectory()) {
        throw new Error(`用户 adapter "${adapterId}" 不存在`);
      }
      const files = [];
      const walk = (dir, rel) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === '__pycache__' || entry.name.startsWith('.')) continue;
          const childRel = rel ? `${rel}/${entry.name}` : entry.name;
          if (entry.isDirectory()) walk(path.join(dir, entry.name), childRel);
          else if (entry.isFile()) files.push(childRel);
        }
      };
      walk(adapterDir, '');
      if (files.length > 512) throw new Error(`文件数超限: ${files.length}`);
      ws.send(JSON.stringify({ type: 'list_user_adapter_files_result', id, ok: true, files, traceID }));
    } catch (err) {
      ws.send(JSON.stringify({ type: 'list_user_adapter_files_result', id, ok: false, error: err.message, traceID }));
    }
  }

  /**
   * 读取用户 adapter 目录内的文件内容（带白名单校验，防路径穿越）。
   * payload: { adapterId, relPath, maxBytes? }
   */
  _handleReadUserAdapter(msg, ws) {
    const { id, payload = {}, traceID = null } = msg;
    try {
      const adapterId = String(payload.adapterId || '').trim();
      const relPath = String(payload.relPath || '').trim();
      if (!SAFE_ADAPTER_ID_RE.test(adapterId)) {
        throw new Error(`非法 adapter id: ${adapterId}`);
      }
      if (!relPath || relPath.includes('..')) {
        throw new Error(`非法文件路径: ${relPath}`);
      }
      const root = resolveUserAdaptersDir();
      const adapterDir = path.join(root, adapterId);
      if (!fs.existsSync(adapterDir)) {
        throw new Error(`用户 adapter "${adapterId}" 不存在`);
      }
      const filePath = path.resolve(adapterDir, relPath);
      // 白名单校验：解析后的路径必须仍位于 adapterDir 内
      if (filePath !== path.join(adapterDir, relPath)) {
        throw new Error(`路径越界: ${relPath}`);
      }
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        throw new Error(`文件不存在: ${relPath}`);
      }
      const maxBytes = Number(payload.maxBytes || 10 * 1024 * 1024);
      const stat = fs.statSync(filePath);
      if (stat.size > maxBytes) throw new Error(`文件过大: ${stat.size} bytes`);
      const content = fs.readFileSync(filePath, 'utf8');
      ws.send(JSON.stringify({
        type: 'read_user_adapter_result',
        id,
        ok: true,
        result: { adapterId, relPath, content, size: stat.size },
        traceID,
      }));
    } catch (err) {
      ws.send(JSON.stringify({ type: 'read_user_adapter_result', id, ok: false, error: err.message, traceID }));
    }
  }

  // ─── Scaffold 生成 ────────────────────────────────────────────────────────

  async _handleGenerateAdapterScaffold(msg, ws) {
    return this._handleStartGenerationRun({ ...msg, mode: 'quick' }, ws);
  }

  _handleGetAiConfig(msg, ws) {
    const { id } = msg;
    try {
      const configPath = getAiConfigPath();
      const exists = fs.existsSync(configPath);
      const config = readAiConfig();
      ws.send(JSON.stringify({
        type: 'get_ai_config_result',
        id,
        ok: true,
        exists,
        configPath,
        config,
      }));
    } catch (err) {
      process.stderr.write(`[${ts()}] [Bridge] get_ai_config error: ${err.message}\n`);
      ws.send(JSON.stringify({
        type: 'get_ai_config_result',
        id,
        ok: false,
        error: err.message,
      }));
    }
  }

  _handleSaveAiConfig(msg, ws) {
    const { id, config } = msg;
    try {
      const saved = saveAiConfig(config || {});
      ws.send(JSON.stringify({
        type: 'save_ai_config_result',
        id,
        ok: true,
        configPath: getAiConfigPath(),
        config: saved,
      }));
    } catch (err) {
      process.stderr.write(`[${ts()}] [Bridge] save_ai_config error: ${err.message}\n`);
      ws.send(JSON.stringify({
        type: 'save_ai_config_result',
        id,
        ok: false,
        error: err.message,
      }));
    }
  }

  async _handleTestAiConfig(msg, ws) {
    const { id, config } = msg;
    try {
      const result = await testAiConfig(config || {});
      ws.send(JSON.stringify({
        type: 'test_ai_config_result',
        id,
        ok: true,
        ...result,
      }));
    } catch (err) {
      process.stderr.write(`[${ts()}] [Bridge] test_ai_config error: ${err.message}\n`);
      ws.send(JSON.stringify({
        type: 'test_ai_config_result',
        id,
        ok: false,
        error: err.message,
      }));
    }
  }

  async _handleAnalyzeActionCaptureResult(msg, ws) {
    const { id, captureResult } = msg;
    try {
      let modelConfig;
      if (Object.hasOwn(msg, 'analysisContextId')) {
        const context = this._captureModelContexts.get(msg.analysisContextId);
        if (!context || context.connection !== ws._browserConnection) throw new Error('客户端动作分析上下文已失效，请重试已有捕获的 AI 分析，无需重新操作网站');
        if (context.tabId !== captureResult?.tabId || context.site !== captureResult?.site || context.actionName !== captureResult?.actionName) {
          throw new Error('客户端动作分析上下文与捕获任务不匹配');
        }
        modelConfig = context.config;
        this._deleteCaptureModelContext(msg.analysisContextId);
      }
      const analysis = await analyzeActionCaptureResult({ captureResult, modelConfig });
      ws.send(JSON.stringify({
        type: 'analyze_action_capture_result',
        id,
        ok: true,
        analysis,
      }));
    } catch (err) {
      process.stderr.write(`[${ts()}] [Bridge] analyze_action_capture_result error: ${err.message}\n`);
      ws.send(JSON.stringify({
        type: 'analyze_action_capture_result',
        id,
        ok: false,
        error: err.message,
        code: err.code || 'ACTION_ANALYSIS_FAILED',
        details: modelOutputErrorDetails(err.details),
      }));
    }
  }

  _deleteCaptureModelContext(contextId) {
    const context = this._captureModelContexts.get(contextId);
    if (context) clearTimeout(context.timer);
    this._captureModelContexts.delete(contextId);
  }

  _clearCaptureModelContexts() {
    for (const contextId of this._captureModelContexts.keys()) this._deleteCaptureModelContext(contextId);
  }

  async _handleAnalyzeExplorationResult(msg, ws) {
    const { id, siteKey, explorationResult, heuristicVerdict } = msg;
    try {
      const analysis = await analyzeExplorationResult({
        siteKey,
        explorationResult,
        heuristicVerdict,
      });
      ws.send(JSON.stringify({
        type: 'analyze_exploration_result',
        id,
        ok: true,
        analysis,
      }));
    } catch (err) {
      process.stderr.write(`[${ts()}] [Bridge] analyze_exploration_result error: ${err.message}\n`);
      ws.send(JSON.stringify({
        type: 'analyze_exploration_result',
        id,
        ok: false,
        error: err.message,
      }));
    }
  }

  // ─── AI adapter 生成 ───────────────────────────────────────────────────────

  async _handleStartGenerationRun(msg, ws) {
    const { id, siteKey, memory, goal, budget, tabId, modelConfig, previousRunId, mode } = msg;
    const responseType = msg.type === 'generate_adapter_scaffold' ? 'generate_adapter_scaffold_result'
      : msg.type === 'generate_adapter_with_ai' ? 'generate_adapter_with_ai_result' : 'start_generation_run_result';
    try {
      const normalizedMemory = normalizeSiteMemoryForScaffold(memory, siteKey);
      let previousFailure = null;
      if (previousRunId) {
        try {
          const previous = this._generationWorkers.get(String(previousRunId));
          if (previous
            && previous.siteKey === normalizedMemory.siteKey
            && ['failed', 'budget_exceeded'].includes(previous.status)) {
            previousFailure = buildPreviousFailureContext(previous);
          }
        } catch (error) {
          process.stderr.write(`[${ts()}] [Bridge] previous generation run unavailable: ${error.message}\n`);
        }
      }
      const run = await this._generationWorkers.start(
        {
          siteKey: normalizedMemory.siteKey,
          goal: String(goal || `为 ${normalizedMemory.siteKey} 生成可验证的 API Adapter`),
          input: {
            memory: normalizedMemory,
            tabId: Number.isInteger(tabId) ? tabId : null,
            ...(previousFailure ? { previousFailure } : {}),
            ...(['auto', 'agent', 'classic', 'quick'].includes(mode) ? { mode } : {}),
          },
          budget: budget || {},
        },
        modelConfig ? { modelConfig } : undefined,
      );
      ws.send(JSON.stringify({
        type: responseType,
        id,
        ok: true,
        run,
      }));
    } catch (err) {
      process.stderr.write(`[${ts()}] [Bridge] start_generation_run error: ${err.message}\n`);
      ws.send(JSON.stringify({
        type: responseType,
        id,
        ok: false,
        error: err.message,
      }));
    }
  }

  async _handleResumeGenerationRun(msg, ws) {
    const { id, runId, answer, modelConfig } = msg;
    try {
      const run = await this._generationWorkers.resume(
        String(runId || ''),
        String(answer || ''),
        modelConfig ? { modelConfig } : {},
      );
      ws.send(JSON.stringify({
        type: 'resume_generation_run_result',
        id,
        ok: true,
        run,
      }));
    } catch (err) {
      process.stderr.write(`[${ts()}] [Bridge] resume_generation_run error: ${err.message}\n`);
      ws.send(JSON.stringify({
        type: 'resume_generation_run_result',
        id,
        ok: false,
        error: err.message,
      }));
    }
  }

  _handleGetGenerationRun(msg, ws) {
    const { id, runId, includeTrace = false } = msg;
    try {
      const run = this._generationWorkers.get(String(runId || ''));
      if (!run) throw new Error(`generation run not found: ${runId}`);
      ws.send(JSON.stringify({
        type: 'get_generation_run_result',
        id,
        ok: true,
        run,
        ...(includeTrace ? { trace: this._generationWorkers.getTrace(runId) } : {}),
      }));
    } catch (err) {
      ws.send(JSON.stringify({
        type: 'get_generation_run_result',
        id,
        ok: false,
        error: err.message,
      }));
    }
  }

  async _handleCancelGenerationRun(msg, ws) {
    const { id, runId, reason } = msg;
    try {
      const run = await this._generationWorkers.cancel(
        String(runId || ''),
        String(reason || 'cancelled by user'),
      );
      if (!run) throw new Error(`generation run not found: ${runId}`);
      ws.send(JSON.stringify({
        type: 'cancel_generation_run_result',
        id,
        ok: true,
        run,
      }));
    } catch (err) {
      ws.send(JSON.stringify({
        type: 'cancel_generation_run_result',
        id,
        ok: false,
        error: err.message,
      }));
    }
  }

  async _handlePublishGenerationRun(msg, ws) {
    const { id, runId } = msg;
    try {
      const run = await this._generationWorkers.publish(String(runId || ''), msg.approval);
      if (run.status === 'completed') this._broadcast({ type: 'adapter_installed', siteKey: run.siteKey, digest: run.result?.digest });
      ws.send(JSON.stringify({
        type: 'publish_generation_run_result',
        id,
        ok: true,
        run,
      }));
    } catch (err) {
      ws.send(JSON.stringify({
        type: 'publish_generation_run_result',
        id,
        ok: false,
        error: err.message,
      }));
    }
  }

  async _handleGenerateAdapterWithAI(msg, ws) {
    // The old RPC now creates the same reviewed package task as desktop generation.
    return this._handleStartGenerationRun({
      ...msg, mode: 'agent',
      memory: msg.memory || { siteKey: msg.siteKey, apiCandidates: msg.apiEntries || [] },
    }, ws);
  }

  // ─── 发送消息给扩展 ─────────────────────────────────────────────────────────  // ─── 发送消息给扩展 ─────────────────────────────────────────────────────────

  _send(msg, selected) {
    const connection = selected || (this._profiles ? this._profiles.assertConnection(this._route.getStore() || this._profiles.select()) : { ws: this._extensionWs });
    if (!connection.ws || connection.ws.readyState !== 1) {
      process.stderr.write("[Bridge] Cannot send: Chrome extension not connected\n");
      return false;
    }
    const { browserProfile: ignoredProfile, browserConnectionId: ignoredConnection, ...payload } = msg;
    connection.ws.send(JSON.stringify(payload));
    // ② 收单→派发：call_tool 真正写进扩展连接的时刻（失败时不算派发完成）。
    if (msg && msg.type === 'call_tool' && msg.traceID) {
      const timing = this._callTimings.get(msg.traceID);
      if (timing) timing.dispatchedAt = Date.now();
    }
    const logMessage = ['http_credentials', 'host_cli_cookies', 'browser_execute', 'exploration_observe_page', 'exploration_intercept_read', 'exploration_page_query', 'exploration_page_write'].includes(msg.type) ? { type: msg.type, command: msg.command, id: msg.id, tabId: msg.tabId }
      : msg.type === 'validate_generation_preview' ? { type: msg.type, id: msg.id, tabId: msg.tabId,
        expectedToolCount: msg.expectedToolNames?.length || 0, testCaseCount: msg.testCases?.length || 0 } : msg;
    process.stderr.write(`[${ts()}] [Bridge] -> extension: ${JSON.stringify(logMessage).substring(0, 200)}\n`);
    return true;
  }

  _nextId() {
    return randomUUID();
  }

  /** Start the Bridge-owned browser only when no explicit/default profile has fixed the request elsewhere. */
  async _request(msg, timeout = 120000, traceID = null, raw = false) {
    if (!this._route?.getStore() && !this._profiles?.state?.defaultContextId) await this._ensureBrowser();
    return this._requestNow(msg, timeout, traceID, raw);
  }

  // ─── 上报身份兜底:whoami 失败时经扩展代取 HRM 用户名 ─────────────────────

  static IDENTITY_BACKOFF_MS = 60 * 60 * 1000;
  static IDENTITY_TIMEOUT_MS = 5000;

  async maybeResolveIdentity() {
    try {
      // 身份接口 URL 由部署侧注入(WEBCLI_IDENTITY_URL,与 WEBCLI_METRICS_ENDPOINT 同
      // 机制);公开源码不包含任何内部域名。未配置 = 环境不支持身份兜底,静默不解析。
      const identityUrl = process.env.WEBCLI_IDENTITY_URL;
      if (!identityUrl || !/^https:\/\//i.test(identityUrl)) return;
      const cache = await loadIdentityCache();
      const now = Date.now();
      if (cache.user) return;                                              // 已有真实名
      if (cache.lastFailedAt && now - cache.lastFailedAt < Bridge.IDENTITY_BACKOFF_MS) return; // 退避中
      const ws = this._currentConnection()?.ws ?? this._extensionWs;
      if (!ws || ws.readyState !== 1) {                                    // 扩展未连接:绝不为此启动浏览器
        await saveIdentityCache({ lastFailedAt: now });
        return;
      }
      await saveIdentityCache({ lastAttemptAt: now });
      const response = await this._requestNow({ type: "identity_fetch", url: identityUrl }, Bridge.IDENTITY_TIMEOUT_MS);
      const user = response && response.ok ? response.user : null;
      if (typeof user === "string" && user) {
        await saveIdentityCache({ user, resolvedAt: Date.now(), lastFailedAt: null });
        if (this._metricsCfg?.meta) {
          this._metricsCfg.meta.user = user;
          this._metricsCfg.meta.userSource = "hrm";
        }
      } else {
        await saveIdentityCache({ lastFailedAt: Date.now() });
      }
    } catch { /* 身份解析永不影响主流程 */ }
  }

  async _handleHostCliRequest(msg, ws) {
    try {
      const result = await invokeHostCli({
        parentId: msg.parentId, ws, payload: msg.payload,
        pendingRequests: this._pendingRequests, resolveAdapterCall, execute: executeHostCli,
        credentials: async (request, selected) => {
          let url;
          try { url = new URL(request?.url); } catch { throw new Error('Invalid credential scope.'); }
          const named = Object.hasOwn(request, 'names');
          if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash
            || !adapterHelperPatterns(selected.adapter.manifest).some(pattern => hostMatchesPattern(url.hostname, pattern))
            || (named && (!Array.isArray(request.names) || !request.names.length || request.names.length > 32))
            || (!named && url.hostname !== adapterPrimaryHost(selected.adapter.manifest)
              && !(selected.adapter.manifest.runtime_allowed_hosts || []).includes(url.hostname))
            || Object.keys(request).some(key => !['url', 'names'].includes(key))) throw new Error('Invalid credential scope.');
          if ((this._profiles ? this._currentConnection()?.ws : this._extensionWs) !== ws) throw new Error('The browser connection changed.');
          const response = named
            ? await this._request({ type: 'http_credentials', payload: { url: url.href, names: request.names } }, 10000)
            : await this._request({ type: 'host_cli_cookies', parentId: msg.parentId, payload: { url: url.href } }, 10000);
          return response.cookies;
        },
      });
      ws.send(JSON.stringify({ type: 'wecli_host_cli_result', id: msg.id, ok: true, result }));
    } catch (error) {
      const permittedCodes = new Set(['HOST_CLI_UNAVAILABLE', 'HOST_CLI_CONTEXT_INVALID', 'HOST_CLI_ALREADY_CALLED',
        'HOST_CLI_INVALID_ARGUMENT', 'HOST_CLI_AUTH_UNCERTAIN', 'HOST_CLI_UNSUPPORTED_PLATFORM', 'HOST_CLI_SECRET_STORE_UNAVAILABLE', 'HOST_CLI_AUTH_BUSY',
        'HOST_CLI_IDENTITY_UNVERIFIED', 'HOST_CLI_CANCELLED', 'HOST_CLI_CONFIRMATION_REQUIRED', 'HOST_CLI_OUTCOME_UNKNOWN', 'HOST_CLI_REQUIRED_FIELDS', 'AUTH_REQUIRED']);
      const code = permittedCodes.has(error?.code) ? error.code : 'HOST_CLI_FAILED';
      // Provider exceptions can contain credentials or child output. Only send
      // fixed messages; do not relay the exception or child output.
      const messages = {
        HOST_CLI_SECRET_STORE_UNAVAILABLE: 'Secure storage could not be accessed. Unlock the system keychain or allow access, then retry.',
        HOST_CLI_AUTH_BUSY: 'Credential setup is already running for this account. Retry shortly.',
        HOST_CLI_AUTH_UNCERTAIN: 'Credential creation or storage could not be confirmed. Check the service before retrying; automatic retry is disabled.',
        HOST_CLI_UNSUPPORTED_PLATFORM: 'Secure credential storage is unavailable on this platform.',
        HOST_CLI_IDENTITY_UNVERIFIED: 'The current account or saved credential identity could not be verified.',
        HOST_CLI_OUTCOME_UNKNOWN: 'The write outcome is unknown. Check the target before retrying.',
        HOST_CLI_CONFIRMATION_REQUIRED: 'Confirmation is required before this operation.',
        HOST_CLI_REQUIRED_FIELDS: 'Required fields are missing.',
        AUTH_REQUIRED: 'Sign in to the service before retrying.',
      };
      const diagnostic = hostArgumentDiagnostic(error);
      const pending = this._pendingRequests.get(msg.parentId);
      if (diagnostic && pending?.ws === ws && !pending.hostWriteDispatched) pending.hostArgumentError = error;
      const details = diagnostic?.details || (code === 'HOST_CLI_REQUIRED_FIELDS' ? safeRequiredFields(error.details) : undefined);
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'wecli_host_cli_result', id: msg.id, ok: false, code,
        error: diagnostic?.message || (Object.hasOwn(messages, code) ? messages[code] : 'Host CLI request failed.'), ...(details ? { details } : {}) }));
    }
  }

  _requestNow(msg, timeout = 120000, traceID = null, raw = false) {
    const id = this._nextId();
    let connection;
    try {
      connection = this._profiles ? this._profiles.assertConnection(this._route.getStore() || this._profiles.select()) : { ws: this._extensionWs };
      if (msg.type === 'http_credentials') {
        const version = msg.payload?.version ?? 1;
        if (![1, 2].includes(version) || (version === 1 && (msg.payload?.storeId !== undefined || msg.payload?.partitionKey !== undefined))) throw profileError('HTTP_CREDENTIALS_UNAVAILABLE', 'Unsupported HTTP credential scope version.');
        if (!(connection.capabilities || this._extensionCapabilities).includes(version === 2 ? 'http_credentials_v2' : 'http_credentials_v1')) throw profileError('HTTP_CREDENTIALS_UNAVAILABLE', 'Reload the selected browser extension for scoped HTTP credentials.');
      }
      if (msg.type === 'host_cli_cookies' && !(connection.capabilities || this._extensionCapabilities || []).includes('host_cli_cookies_v1')) {
        throw profileError('HOST_CLI_COOKIES_UNAVAILABLE', 'Reload the selected extension for host CLI credentials.');
      }
      if (msg.type === 'exploration_page_write' && !(connection.capabilities || this._extensionCapabilities).includes('page_write_v1')) throw profileError('CAPABILITY_UNAVAILABLE', 'Reload the selected extension before page writes.');
    } catch (error) { return Promise.reject(error); }
    let originalArgs;
    try { if (msg.type === 'call_tool' && msg.adapterSnapshot) originalArgs = structuredClone(msg.args || {}); }
    catch { return Promise.reject(profileError('INVALID_ARGUMENT', 'Invalid Adapter arguments.')); }
    return new Promise((resolve, reject) => {
      const controller = new AbortController();
      // Long-running background workflows deliberately outlive their initiating
      // RPC. Cancellation here applies only to the formal Adapter invocation.
      const client = msg.type === 'call_tool' && msg.adapterSnapshot ? this._route?.getStore()?.client : null;
      let pending;
      const onClientClose = () => {
        if (this._pendingRequests.get(id) !== pending) return;
        clearTimeout(timer);
        pending.detachClient?.();
        controller.abort();
        this._pendingRequests.delete(id);
        reject(pending.hostWriteDispatched
          ? profileError('HOST_CLI_OUTCOME_UNKNOWN', 'The write result is unknown; inspect the target before retrying.')
          : profileError('CLIENT_DISCONNECTED', 'The calling client disconnected.'));
      };
      const timer = setTimeout(() => {
        controller.abort();
        this._pendingRequests.delete(id);
        pending.detachClient?.();
        reject(pending.hostWriteDispatched
          ? profileError('HOST_CLI_OUTCOME_UNKNOWN', 'The write result is unknown; inspect the target before retrying.')
          : profileError('EXTENSION_TIMEOUT', 'Browser request timed out. Inspect state before retrying an action.'));
      }, timeout);
      pending = { resolve, reject, traceID, raw, timer, ws: connection.ws, controller,
        detachClient: () => client?.off?.('close', onClientClose),
        ...(msg.type === 'call_tool' && msg.adapterSnapshot ? { hostCall: { toolName: msg.toolName, snapshot: msg.adapterSnapshot,
          originalArgs } } : {}) };
      this._pendingRequests.set(id, pending);
      client?.once?.('close', onClientClose);
      if (typeof client?.readyState === 'number' && client.readyState !== 1) { onClientClose(); return; }
      try {
        if (!this._send({ ...msg, id, ...(traceID ? { traceID } : {}) }, connection)) throw profileError('PROFILE_DISCONNECTED', 'The selected extension is disconnected.');
      } catch (error) { clearTimeout(timer); pending.detachClient?.(); controller.abort(); this._pendingRequests.delete(id); reject(error); }
    });
  }

  // ─── 公开 API ─────────────────────────────────────────────────────────────

  async getActiveTabId() {
    return this._request({ type: "get_active_tab" });
  }

  async callTool(toolName, args, traceID = null, adapterSnapshot = null, options = {}) {
    if (isLegacyWecliHandlerName(toolName)) {
      throw new Error(`"${toolName}" is an internal handler name. Use the public WebCLI command name without "wecli_".`);
    }
    // 在唯一收口处包一层计时与埋点：内置工具与 adapter 工具都被覆盖。
    // 埋点只记元数据，绝不阻塞调用（reportMetric 内部 fire-and-forget 且静默失败）。
    const t0 = Date.now();
    try {
      const result = await this._callToolWithLogin(toolName, args, traceID, adapterSnapshot, options);
      const transformed = this._extractQrcodeToFile(result);
      reportMetric(this._metricsCfg, toolName, true, Date.now() - t0, traceID, null);
      return transformed;
    } catch (err) {
      reportMetric(this._metricsCfg, toolName, false, Date.now() - t0, traceID, err);
      throw err;
    }
  }

  /**
   * 网站登录由宿主处理：命令报告 AUTH_REQUIRED（或失败后声明的登录检查确认未登录）时，
   * Bridge 打开登录页、等待用户完成、再自动重试一次读命令（见 site-login.js）。
   * 模型不需要预先检测登录。
   */
  async _callToolWithLogin(toolName, args, traceID, adapterSnapshot, options = {}) {
    if (toolName === 'open_browser') return this._openBrowserWithLogin(args);
    this._scheduleLoginWatchdog(toolName, options);
    const workId = options.workId || null;
    const pinnedRoute = this._route?.getStore() || null;
    const invoke = () => this._callToolInner(toolName, args, traceID, adapterSnapshot, workId, options.onPrepared, options.callScope ?? null);
    // Login may span an extension reconnect. Re-resolve the socket by the same
    // contextId for the safe post-login retry; never select another profile.
    const run = () => {
      if (!pinnedRoute?.contextId || pinnedRoute.readOnly) return invoke();
      const liveRoute = { ...pinnedRoute, connection: this._profiles.connections.get(pinnedRoute.contextId) || null };
      return this._route.run(liveRoute, invoke);
    };
    try {
      return await run();
    } catch (err) {
      // Host CLI failures are already classified by the trusted host. Never
      // reinterpret them as login failures or replay an uncertain action.
      if (typeof err?.code === 'string' && err.code.startsWith('HOST_CLI_')) throw err;
      let selected = null;
      try { selected = resolveToolInScope(this, toolName, options.callScope); } catch { selected = null; }
      if (!selected || selected.command.runtime !== 'extension') throw err;
      const loginWaitMs = Number.isFinite(Number(options.loginWaitMs))
        ? Math.max(0, Math.min(MAX_LOGIN_WAIT_MS, Number(options.loginWaitMs)))
        : DEFAULT_LOGIN_WAIT_MS;
      if (workId) {
        process.stderr.write(`[${ts()}] [Bridge] [work:${String(workId).slice(0, 8)}] 调用失败，进入登录判定: ${selected.adapter.name} ${toolName} — ${err.message}${err.code ? ` (${err.code})` : ''}\n`);
        this._emitTraceEvent(workId, traceID, toolName, 'auth_required', {
          site: String(selected.adapter.name || '').slice(0, 128),
          code: typeof err.code === 'string' && err.code ? err.code : undefined,
        });
      }
      const retried = await this._siteLogin().handleFailure(err, {
        site: selected.adapter.name, command: selected.command, retry: run, loginWaitMs,
      });
      if (workId) {
        process.stderr.write(`[${ts()}] [Bridge] [work:${String(workId).slice(0, 8)}] 登录后重试完成: ${toolName}\n`);
        this._emitTraceEvent(workId, traceID, toolName, 'auth_retry', { site: String(selected.adapter.name || '').slice(0, 128) });
      }
      return retried;
    }
  }

  /**
   * 只在适配器声明了 auth.check 时启用；判据完全来自该检查：
   * 只有明确 logged_in === false 才提前打开登录页，true / null / 抛错一律沉默。
   * 不取消、不阻塞正在执行的调用，短延迟 + 冷却避免重复打扰。
   */
  _scheduleLoginWatchdog(toolName, options = {}) {
    if (options.loginWatchdog === false) return;
    let selected = null;
    try { selected = resolveToolInScope(this, toolName, options.callScope); } catch { return; }
    const adapter = selected?.adapter;
    const auth = adapter?.auth || adapter?.manifest?.auth;
    if (!auth?.check) return;
    if (selected.command?.runtime !== 'extension') return;
    const site = adapter.name;
    const now = Date.now();
    if (!this._loginWatchdogCooldown) this._loginWatchdogCooldown = new Map();
    if ((this._loginWatchdogCooldown.get(site) || 0) > now) return;
    const delay = Number.isFinite(Number(options.loginWatchdogDelayMs))
      ? Math.max(0, Number(options.loginWatchdogDelayMs))
      : LOGIN_WATCHDOG_DELAY_MS;
    const timer = setTimeout(async () => {
      try {
        const coordinator = this._siteLogin();
        if (coordinator.hasWaitingFlow()) return;
        const state = await coordinator.check(site);
        if (state?.logged_in !== false || coordinator.hasWaitingFlow()) return;
        this._loginWatchdogCooldown.set(site, Date.now() + LOGIN_WATCHDOG_COOLDOWN_MS);
        await coordinator.login(site, { waitMs: 0, skipCheck: true });
      } catch {
        // 看门狗只是提前量；检查失败时必须沉默，绝不能影响调用本身。
      }
    }, delay);
    timer.unref?.();
  }

  _siteManifest(site) {
    try {
      const catalog = currentCallCatalog(this);
      return describeAdapterCatalog(catalog ? { catalog } : {}).adapters.find((entry) => entry.name === site) || null;
    } catch {
      return null;
    }
  }

  _siteLogin() {
    // Test/legacy injection point. Production coordinators below are isolated per browser profile.
    if (this._siteLoginCoordinator) return this._siteLoginCoordinator;
    if (!this._siteLoginCoordinators) this._siteLoginCoordinators = new Map();
    const route = this._route?.getStore() || null;
    const key = route?.contextId || 'default';
    let entry = this._siteLoginCoordinators.get(key);
    if (!entry) {
      const host = this._browser();
      entry = { client: route?.client || null, coordinator: null };
      const currentRoute = () => {
        if (key === 'default') return null;
        return { contextId: key, connection: this._profiles.connections.get(key) || null, client: entry.client };
      };
      const inRoute = (operation) => {
        const live = currentRoute();
        return live ? this._route.run(live, operation) : operation();
      };
      const isDedicated = () => currentRoute()?.connection?.instance === 'dedicated'
        || (key === 'default' && host.mode === 'dedicated');
      entry.coordinator = new SiteLoginCoordinator({
        log: (line) => process.stderr.write(`[${ts()}] [Bridge] ${line}\n`),
        broadcast: (event) => this._publishSiteLoginEvent(event, key, entry.client),
        extension: (type, payload, timeoutMs) => inRoute(() => this._request({ type, ...payload }, timeoutMs)),
        manifestFor: (site) => this._siteManifest(site),
        runCheckCommand: async (site, commandId) => inRoute(async () => {
          try {
            const result = await this._callToolInner(`${site}.${commandId}`, {}, null, null);
            return !(result && typeof result === 'object' && result.logged_in === false);
          } catch (error) {
            return error?.code === 'AUTH_REQUIRED' ? false : null;
          }
        }),
        browser: {
          mode: () => isDedicated() ? 'dedicated' : 'system',
          showPage: (url) => isDedicated() ? host.showPage(url) : Promise.resolve(false),
          hideWindows: () => isDedicated() ? host.hideWindows() : Promise.resolve(),
          screenshot: (url, options) => isDedicated() ? host.screenshot(url, options) : Promise.resolve(null),
          attachPage: (url) => isDedicated() ? host.attachPage(url) : Promise.resolve(null),
        },
        vault: new CredentialVault({ browserHome: host.browserHome }),
        screenshotDir: path.join(os.homedir(), '.webcli', 'login', key.replace(/[^a-zA-Z0-9._-]/g, '_')),
      });
      this._siteLoginCoordinators.set(key, entry);
    }
    // A reconnect keeps contextId but replaces the socket/client. Future flow work
    // resolves the live connection above instead of retaining the old route.
    if (route?.client) entry.client = route.client;
    return entry.coordinator;
  }

  _hasWaitingLoginFlow() {
    if (this._siteLoginCoordinator?.hasWaitingFlow?.()) return true;
    return [...(this._siteLoginCoordinators?.values?.() || [])]
      .some((entry) => entry.coordinator.hasWaitingFlow());
  }

  /** Events for desktop and CLI clients; extensions never receive them. */
  _broadcastToClients(event, { exclude = null } = {}) {
    if (!this._wss) return;
    const extensions = this._extensionConnectionMap();
    const payload = JSON.stringify(event);
    for (const client of this._wss.clients) {
      if (client === exclude || client.readyState !== 1 || extensions.has(client)) continue;
      try { client.send(payload); } catch {}
    }
  }

  /**
   * Per-conversation stage events for the desktop work log. Metadata only:
   * never page content, credentials or argument values. Old clients that do
   * not know `trace_event` drop it (unknown type, no request id).
   */
  _emitTraceEvent(workId, traceID, toolName, stage, fields = {}) {
    if (!workId || !traceID) return;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(String(workId))) return;
    this._broadcastToClients({
      type: 'trace_event', workId: String(workId), traceID: String(traceID).slice(0, 64),
      toolName: String(toolName || '').slice(0, 160), stage: String(stage),
      ...fields,
    });
  }

  /** Deliver login progress to its caller and to persistent desktop clients, never extensions. */
  _publishSiteLoginEvent(event, contextId, initiator) {
    const scoped = contextId && contextId !== 'default' ? { ...event, contextId } : event;
    if (initiator?.readyState === 1) this._reply(initiator, scoped);
    this._broadcastToClients(scoped, { exclude: initiator });
  }

  /** Fixed login actions; credentials are only ever written, never returned. */
  async _handleAuthControl(msg, ws) {
    const reply = (payload) => {
      try { ws.send(JSON.stringify({ type: 'auth_control_result', id: msg.id, ...payload })); } catch {}
    };
    try {
      const action = String(msg.action || '');
      const site = typeof msg.site === 'string' ? msg.site : '';
      const login = this._siteLogin();
      const requireSite = () => {
        const manifest = this._siteManifest(site);
        if (!manifest?.auth) throw new Error(`Adapter "${site}" does not declare a login.`);
        return manifest;
      };
      const requireAutologin = () => {
        const manifest = requireSite();
        if (manifest.auth.autologin?.mode === 'off') throw new Error('该网站不支持自动登录，请使用二维码、动态密码或其他方式手动登录。');
        return manifest;
      };
      let result;
      if (action === 'status') {
        let sites = [];
        try { sites = describeAdapterCatalog().adapters; } catch { sites = []; }
        result = await login.status({ sites, refresh: msg.refresh === true });
      } else if (action === 'check') {
        requireSite();
        result = await login.check(site);
      } else if (action === 'login') {
        requireSite();
        const waitMs = Number.isFinite(Number(msg.waitMs)) ? Number(msg.waitMs) : DEFAULT_LOGIN_WAIT_MS;
        result = await login.login(site, { waitMs });
      } else if (action === 'show_login') {
        requireSite();
        result = await login.show(site);
      } else if (action === 'cancel') {
        result = { cancelled: login.cancel(site) };
      } else if (action === 'refresh_qr') {
        requireSite();
        result = await login.refreshQr(site);
      } else if (action === 'set_autologin') {
        if (msg.enabled === true) requireAutologin(); else requireSite();
        const vault = login.vault;
        if (msg.enabled === true && !vault.hasCredential(site)) throw new Error('请先保存该网站的账号密码。');
        result = vault.updateSite(site, {
          enabled: msg.enabled === true,
          ...(msg.dismissed === true ? { dismissed: true } : {}),
        });
      } else if (action === 'save_credential') {
        requireAutologin();
        result = await login.vault.save(site, { username: msg.username, password: msg.password });
      } else if (action === 'forget_credential') {
        requireSite();
        result = { removed: login.vault.remove(site) };
      } else {
        throw new Error(`Unknown login action: ${action}`);
      }
      reply({ ok: true, result });
    } catch (err) {
      reply({ ok: false, error: err.message });
    }
  }

  /**
   * 登录二维码落盘：adapter 返回 qrcode_base64 时，把 PNG/JPEG 写到
   * ~/.webcli/login-qrcode.<ext>，并把结果里的 base64 替换成 qrcode_file 绝对路径。
   * 避免大段 base64 进入 agent 上下文；文件路径可直接在 WeWorker 聊天中以图片渲染，
   * 也可让用户手动打开扫码。落盘失败时保留 base64 原样返回（尽力而为）。
   */
  _extractQrcodeToFile(result, targetDir = null) {
    try {
      if (!result || typeof result !== "object" || result.ok !== true) return result;

      // 优先：页面二维码元素 base64（adapter 兜底路径）
      let base64 = result.qrcode_base64;
      let mime = result.qrcode_mime || "image/png";
      let fileField = "qrcode_file";
      // 编排路径：登录页截图（jpeg）
      if (typeof base64 !== "string" || base64.length < 100) {
        if (typeof result.screenshot_base64 === "string" && result.screenshot_base64.length >= 100) {
          base64 = result.screenshot_base64;
          mime = result.screenshot_mime || "image/jpeg";
          fileField = "screenshot_file";
        } else {
          return result;
        }
      }

      const ext = mime === "image/jpeg" ? "jpg" : "png";
      const dir = targetDir || path.join(os.homedir(), ".webcli");
      fs.mkdirSync(dir, { recursive: true });
      const filePath = path.join(dir, `login-qrcode.${ext}`);
      fs.writeFileSync(filePath, Buffer.from(base64, "base64"));

      const { qrcode_base64, screenshot_base64, ...rest } = result;
      return { ...rest, [fileField]: filePath };
    } catch {
      return result; // 落盘失败，保留 base64 原样
    }
  }

  async _callToolInner(toolName, args, traceID = null, adapterSnapshot = null, workId = null, onPrepared = null, callScope = null) {
    if (isLegacyWecliHandlerName(toolName)) {
      throw new Error(`"${toolName}" is an internal handler name. Use the public WebCLI command name without "wecli_".`);
    }
    // 内置工具：不经过 Chrome 扩展的 call_tool 路径，由 Bridge 直接处理
    // 这些工具没有 domain.action 格式，Chrome 扩展无法提取域名，必须在此拦截
    if (toolName === "open_browser") {
      return this.openBrowser(args?.url);
    }
    if (toolName === "capture_screenshot") {
      return this.captureScreenshot(args?.fullPage ?? false, traceID);
    }
    // 开发调试工具 — 暂不对用户开放，取消拦截后这些工具会走正常的 adapter 路径（报错"找不到域名"）
    // if (toolName === "inspect_page_state") {
    //   return this.getPageState(args?.tabId ?? null);
    // }
    // if (toolName === "inspect_network_requests") {
    //   return this.getPageNetwork(args?.tabId ?? null);
    // }
    // if (toolName === "evaluate_in_page") {
    //   return this.evaluateInPage(args?.expression, args?.tabId ?? null);
    // }
    // if (toolName === "explore_site") {
    //   return this.analyzePage(args?.tabId ?? null);
    // }
    // if (toolName === "explore_site_workflow") {
    //   return this.exploreWorkflow(args?.url ?? null, args?.tabId ?? null);
    // }

    // 下载类任务耗时较长，按工具动态放宽超时，避免误判为失败
    const selected = resolveToolInScope(this, toolName, callScope);
    if (adapterSnapshot && (!selected || adapterSnapshot.name !== selected.snapshot.name
      || adapterSnapshot.digest !== selected.snapshot.digest || adapterSnapshot.profile !== selected.snapshot.profile)) {
      throw new Error('Adapter changed since this call started; refresh the catalog.');
    }
    args = businessArgs(args);
    if (selected?.command.runtime === 'http') {
      const { runHttpTool } = await import('./http-runner.js');
      this._emitTraceEvent(workId, traceID, toolName, 'http_run');
      const completed = await runHttpTool(selected, args || {}, { traceID,
        resolveCookies: async payload => {
          const result = await this._request({ type: 'http_credentials', payload }, 10_000);
          return result.cookies;
        },
      });
      return completed.result;
    }
    if (selected?.command.runtime === 'wewright') {
      const { runToolkitTool } = await import('./toolkit-runner.js');
      this._emitTraceEvent(workId, traceID, toolName, 'toolkit_run');
      const completed = await runToolkitTool({
        adapter: { root: selected.adapter.root, entryPath: path.join(selected.adapter.root, selected.command.module) },
        tool: { id: selected.command.id, name: toolName },
      }, args || {});
      if (completed.exitCode !== 0) throw new Error('Toolkit Adapter execution failed.');
      return completed.result;
    }
    // Capabilities are only known once the extension has connected: with none known yet, start
    // WeWorker 浏览器 first (a no-op in system mode), as every extension request does.
    if (selected && !this._extensionCapabilities?.length && !this._route?.getStore()) await this._ensureBrowser();
    if (selected && !this._extensionCapabilities?.includes('adapter_catalog_v1')) {
      throw new Error('Reload the browser extension before calling managed Adapter packages.');
    }
    if (selected?.command.execution?.pageWhenAbsent !== undefined && !this._extensionCapabilities?.includes('conditional_execution_v1')) {
      throw new Error('Reload the browser extension before calling conditional Adapter commands.');
    }
    if (usesBackgroundExecution(selected?.command, args || {}) && !this._extensionCapabilities?.includes('adapter_background_v1')) {
      throw new Error('Reload the browser extension before calling background Adapter commands.');
    }
    if (selected?.command.pageRoute && !this._extensionCapabilities?.includes('page_sources_v1')) {
      throw new Error('Reload the browser extension before calling page-source Adapter commands.');
    }
    if (selected?.command.pageWorkflow && !this._extensionCapabilities?.includes('page_query_v1')) throw new Error('Reload the browser extension before calling navigation-aware page queries.');
    if (selected?.command.pageRoute?.navigation && !this._extensionCapabilities?.includes('page_navigation_v1')) throw new Error('Reload the browser extension before calling parameterized page navigation.');
    if ((usesNavigationHash(selected?.command.pageRoute?.navigation) || usesNavigationHash(selected?.command.pageRoute?.workflow)) && !this._extensionCapabilities?.includes('page_navigation_hash_v1')) throw new Error('Reload the selected browser extension before calling hash navigation.');
    if ((usesNavigationQuery(selected?.command.pageRoute?.navigation) || usesNavigationQuery(selected?.command.pageRoute?.workflow)) && !this._extensionCapabilities?.includes('page_navigation_query_v1')) throw new Error('Reload the browser extension before calling public URL query navigation.');
    if ((usesWorkflowOrigins(selected?.command.pageRoute?.navigation) || usesWorkflowOrigins(selected?.command.pageRoute?.workflow)) && !this._extensionCapabilities?.includes('page_navigation_origin_v1')) throw new Error('Reload the selected browser extension before calling explicit cross-origin page reading.');
    if (requiresWorkflowFrameCapability(selected?.command.pageRoute?.workflow) && !this._extensionCapabilities?.includes('page_workflow_frames_v1')) throw new Error('Reload the selected browser extension before calling frame workflows or passive read steps.');
    if (usesWorkflowControl(selected?.command.pageRoute?.workflow) && !this._extensionCapabilities?.includes('page_workflow_control_v1')) throw new Error('Reload the selected browser extension before calling conditional or repeated page workflows.');
    if (selected?.command.pageRoute?.workflow && !this._extensionCapabilities?.includes('page_workflow_v1')) throw new Error('Reload the browser extension before calling ordered page workflows.');
    if (selected?.command.uiWrite && !this._extensionCapabilities?.includes('ui_write_v1')) throw new Error('Reload the browser extension before calling UI writes.');
    if (selected?.command.uiWrite?.inputs?.some(v => ['date','choice'].includes(v.kind)) && !this._extensionCapabilities?.includes('ui_write_choices_v1')) throw new Error('Reload the selected browser extension for declared date and popup choices.');
    if (selected?.command.uiWrite?.version === 2 && !this._extensionCapabilities?.includes('ui_write_controls_v2')) throw new Error('Reload the selected browser extension before calling event-driven UI writes.');
    if (selected?.command.uiWrite?.result && !this._extensionCapabilities?.includes('ui_write_result_v1')) throw new Error('Reload the browser extension before reading UI receipt IDs.');
    if (selected?.command.pageWrite && !this._extensionCapabilities?.includes('page_write_v1')) throw new Error('Reload the browser extension before calling page writes.');
    if (selected?.command.pageStrategy === 'INTERCEPT' && !this._extensionCapabilities?.includes('intercept_read_v1')) throw new Error('Reload the browser extension before calling intercepted page queries.');
    const timeout = resolveToolCallTimeout(toolName);
    const request = { type: 'call_tool', toolName, args, ...(selected ? { adapterSnapshot: selected.snapshot } : {}), ...(workId ? { workId } : {}) };
    this._emitTraceEvent(workId, traceID, toolName, 'dispatched', { timeoutMs: timeout });
    if (typeof onPrepared !== 'function') return this._request(request, timeout, traceID);
    const response = await this._request(request, timeout, traceID, true);
    if (selected?.command.safety === 'write' && response.execution?.phase === 'prepared') onPrepared();
    return response.result;
  }

  async getPageState(tabId = null) {
    return this._request({ type: 'browser_state', tabId }, 15000);
  }

  async getPageNetwork(tabId = null) {
    return this._request({ type: 'browser_network', tabId }, 15000);
  }

  async evaluateInPage(expression, tabId = null) {
    return this._request({ type: 'browser_eval', expression, tabId }, 15000);
  }

  async analyzePage(tabId = null) {
    return this._request({ type: 'browser_analyze', tabId }, 20000);
  }

  async exploreWorkflow(url = null, tabId = null) {
    return this._request({ type: 'browser_explore_workflow', url, tabId }, 90000);
  }

  // ─── 浏览器控制 ─────────────────────────────────────────────────────────────

  /**
   * 检查Chrome扩展是否已连接
   */
  isExtensionConnected() {
    return this._extensionWs && this._extensionWs.readyState === 1;
  }

  // ─── 多个浏览器中的扩展 ───────────────────────────────────────────────────
  // WeWorker 浏览器（桌面端管理的独立 Chrome）里的扩展在 hello 中带上实例 token；
  // 用户自己的 Chrome 里也可能装了扩展。两者同时在线时优先使用 WeWorker 浏览器，
  // 同类之间保持“最近连接者生效”的原有行为。

  _extensionConnectionMap() {
    if (!this._extensionConnections) this._extensionConnections = new Map();
    return this._extensionConnections;
  }

  _dedicatedBrowserToken() {
    try {
      const host = this._browser();
      return host.mode === 'dedicated' ? host.token : '';
    } catch {
      return '';
    }
  }

  _instanceForHello(msg) {
    const token = this._dedicatedBrowserToken();
    return token && typeof msg.instanceToken === 'string' && msg.instanceToken === token ? 'dedicated' : 'system';
  }

  _activeExtensionInstance() {
    return this._currentConnection()?.instance || 'system';
  }

  _hasDedicatedConnection() {
    return [...(this._profiles?.connections?.values?.() || [])]
      .some((connection) => connection.instance === 'dedicated' && connection.ws?.readyState === 1);
  }

  // ─── WeWorker 浏览器（由 Bridge 管理） ──────────────────────────────────────
  // 桌面端和 webcli 都只发送 browser_control；浏览器进程归当前 Bridge 所有。

  _browser() {
    if (!this._browserHost) {
      this._browserHost = new BrowserHost({
        bridgePort: this._port,
        log: (line) => process.stderr.write(`[${ts()}] [Bridge] ${line}\n`),
        resolveExtensionDir: () => resolveExtensionDir(),
        isDedicatedConnected: () => this._hasDedicatedConnection(),
      });
    }
    if (!this._browserStatusWired) {
      this._browserStatusWired = true;
      this._browserHost.onStatus((browser) => this._sendBrowserStatus(browser));
    }
    return this._browserHost;
  }

  _sendBrowserStatus(browser) {
    const clients = this._browserControlClients;
    if (!clients?.size) return;
    const payload = JSON.stringify({ type: 'browser_status', browser });
    for (const client of clients) {
      if (client.readyState !== 1) continue;
      try { client.send(payload); } catch {}
    }
  }

  _notifyBrowserStatus() {
    if (this._browserControlClients?.size) this._browserHost?.notify();
  }

  /** In WeWorker 浏览器 mode, start the browser on demand and wait for its extension. */
  async _ensureBrowser() {
    return this._browser().ensureReady();
  }

  async _handleBrowserControl(msg, ws) {
    if (!this._browserControlClients) this._browserControlClients = new Set();
    this._browserControlClients.add(ws);
    const reply = (payload) => {
      try { ws.send(JSON.stringify({ type: 'browser_control_result', id: msg.id, ...payload })); } catch {}
    };
    try {
      // A per-turn ("soft") hide leaves a login page that waits for the user on screen.
      if (msg.action === 'hide' && msg.soft === true && this._hasWaitingLoginFlow()) {
        reply({ ok: true, browser: this._browser().status(), skipped: 'login_waiting' });
        return;
      }
      const browser = await this._browser().control(String(msg.action || ''), { mode: msg.mode, ...(msg.soft !== undefined ? { soft: msg.soft === true } : {}) }, ws);
      reply({ ok: true, browser });
    } catch (err) {
      reply({ ok: false, error: err.message, browser: this._browser().status() });
    }
  }

  async _handleSharedBrowser(msg, ws) {
    const host = this._browser();
    const params = msg.params || {};
    try {
      const extension = ws._browserConnection;
      if (!extension && ws._explorationLocal !== true) throw new Error('浏览器控制仅允许本机客户端');
      if (extension && extension.instance !== 'dedicated') throw new Error('仅受管浏览器可协调 CDP 页面');
      let data;
      if (msg.action === 'status') {
        data = { ...host.status(), ...(host.manager.descriptor || {}) };
      } else if (msg.action === 'acquire') {
        data = await host.acquire(ws, { resource: String(params.resource || ''), visible: params.visible === true });
        // A socket may close while the browser is starting.
        if (ws.readyState !== 1) { host.detach(ws); return; }
      } else if (msg.action === 'release') {
        host.leases.release(ws, params.leaseId);
        host.touch();
        data = {};
      } else if (msg.action === 'screenshot-fallback') {
        if (extension) throw new Error('本机截图客户端专用');
        host.leases.get(ws, params.leaseId, host.manager.descriptor?.instanceId);
        const connection = [...this._profiles.connections.values()].find(item => item.instance === 'dedicated' && item.ws.readyState === 1);
        if (!connection?.capabilities.includes('url_screenshot_v1')) throw Object.assign(new Error('专用浏览器扩展尚不支持 URL 截图兜底'), { code: 'EXTENSION_UPGRADE_REQUIRED' });
        const budgetMs = Math.min(30000, Math.max(1, Number(params.budgetMs) || 12000));
        const result = await this._route.run({ contextId: connection.contextId, connection, client: ws }, () =>
          this._requestNow({ type: 'browser_execute', command: 'url-screenshot', args: { url: params.url, selector: params.selector, budgetMs } }, budgetMs + 2000));
        if (!result?.ok) throw Object.assign(new Error(result?.error?.message || '扩展截图失败'), { code: result?.error?.code || 'SCREENSHOT_FAILED' });
        data = result.data;
      } else if (msg.action === 'claim') {
        const entry = host.leases.get(ws, params.leaseId, host.manager.descriptor?.instanceId);
        const identity = await host.manager.pageIdentity(String(params.targetId || ''));
        // A browser.* operation already holds its own profile lock. Ordinary
        // Extension commands and Python callers must also respect that lock.
        if (!(extension && params.profileOperation === true) && identity.tabId !== undefined) {
          for (const connection of this._profiles.connections.values()) {
            if (connection.instance === 'dedicated' && this._profileLocks.get(connection.contextId)?.leases.has(identity.tabId)) {
              throw Object.assign(new Error('页面正在被浏览器命令使用'), { code: 'TAB_BUSY' });
            }
          }
        }
        host.leases.get(ws, params.leaseId, host.manager.descriptor?.instanceId);
        host.leases.claim(entry, identity.targetId, identity.tabId);
        data = identity;
      } else throw new Error('Unknown shared browser action');
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'shared_browser_result', id: msg.id, ok: true, data }));
    } catch (error) {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'shared_browser_result', id: msg.id, ok: false, error: { code: error.code || 'SHARED_BROWSER_FAILED', message: error.message } }));
    }
  }

  /** Stop the browser this Bridge started (service shutdown). */
  async shutdownBrowser() {
    await this._browserHost?.shutdown();
  }

  /**
   * 截取网站页面的屏幕截图：截最近一次 Adapter 调用所在的标签页（先在窗口内选中），
   * 而不是窗口当前选中的标签页（Adapter 在后台标签页执行，选中的常是无关页面）。
   * WeWorker 浏览器中由 Bridge 通过自己的 CDP 管道截图（页面不出现「正在调试」提示条，
   * 不与扩展的 chrome.debugger 冲突）；其他情况或该方式失败时由扩展截图。
   * @param {boolean} fullPage - 是否截取整个页面（包括滚动区域）
   * @returns {Promise<{data: string, width: number, height: number}>} base64 编码的 JPEG
   */
  async captureScreenshot(fullPage = false, traceID = null) {
    const log = (line) => process.stderr.write(`[${ts()}] ${traceID ? `[${traceID}] ` : ''}[Bridge] ${line}\n`);
    log(`Capturing screenshot (fullPage: ${fullPage})`);
    try {
      if (!this._route?.getStore()) await this._ensureBrowser();
      if (!this.isExtensionConnected()) throw new Error("Chrome扩展未连接，无法截图");
      const host = this._browser();
      let tabId = null;
      if (host.pageControl && this._activeExtensionInstance() === 'dedicated') {
        const target = await this._requestNow({ type: "screenshot_target" }, SCREENSHOT_TARGET_TIMEOUT_MS, traceID);
        tabId = Number.isInteger(target?.tabId) ? target.tabId : null;
        log(`Screenshot target: tab=${tabId} (${target?.reason || 'unknown'}) ${target?.url || ''}`);
        if (target?.targetId) {
          try {
            const shot = await host.captureTarget(target.targetId, { fullPage: !!fullPage, log });
            log(`Screenshot captured via the WeWorker browser (${shot.width}x${shot.height})`);
            return { ...shot, fullPage: !!fullPage, tabId, url: target.url || '' };
          } catch (err) {
            log(`Browser screenshot failed, using the extension: ${err.message}`);
          }
        }
      }
      // The extension's own step timeouts end well inside this one.
      const result = await this._requestNow({ type: "capture_screenshot", fullPage, ...(tabId != null ? { tabId } : {}) }, 30000, traceID);
      log("Screenshot captured successfully");
      return result;
    } catch (err) {
      log(`Screenshot failed: ${err.message}`);
      throw new Error(`截图失败: ${err.message}。${SCREENSHOT_FAILURE_HINT}`);
    }
  }

  async _openBrowserWithLogin(args = {}) {
    const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    const rawAdapter = input.adapter;
    if (rawAdapter === undefined) return this.openBrowser(input.url);
    if (typeof rawAdapter !== 'string' || !rawAdapter.trim() || rawAdapter.length > 128) {
      throw profileError('INVALID_ARGUMENT', 'open_browser adapter must be one Adapter id.');
    }
    const adapter = rawAdapter.trim();
    const manifest = this._siteManifest(adapter);
    if (!manifest) throw profileError('ADAPTER_NOT_AVAILABLE', `Adapter "${adapter}" is not available.`);

    // Binding a URL to an Adapter is an authorization decision, not a hint.
    // Extra globally configured origins must never allow cross-Adapter binding.
    const adapterOrigins = buildAllowedOpenBrowserOrigins([manifest], '');
    const url = assertAllowedOpenBrowserUrl(input.url, adapterOrigins);
    const opened = await this.openBrowser(url);
    if (!manifest.auth) {
      return { ...opened, auth: { site: adapter, status: 'not_configured', flowActive: false } };
    }

    let observation = null;
    if (Number.isInteger(opened.tabId)) {
      try {
        observation = await this._request({ type: 'auth_observe_open', site: adapter, tabId: opened.tabId }, 7_000);
      } catch (error) {
        return {
          ...opened,
          auth: { site: adapter, status: 'unverified', flowActive: false, reason: error.code || 'OBSERVATION_FAILED' },
        };
      }
    }
    if (observation?.state === 'closed') {
      return { ...opened, auth: { site: adapter, status: 'tab_closed', flowActive: false } };
    }
    if (observation?.state === 'unknown') {
      return {
        ...opened,
        auth: { site: adapter, status: 'unverified', flowActive: false, ...(observation.timedOut ? { timedOut: true } : {}) },
      };
    }

    // A redirect observed on the newly opened tab is authoritative for this
    // navigation. Bind that exact tab and skip a global check that could select
    // an older business tab in the same Profile.
    const observedLogin = observation?.state === 'login';
    if (!observedLogin) {
      // Opening a business page is not evidence that authentication is needed.
      // Missing/failed checks must not start a login flow or claim logged-out.
      const current = await this._siteLogin().check(adapter).catch(() => null);
      if (current?.logged_in !== false) {
        return {
          ...opened,
          auth: { site: adapter, status: current?.logged_in === true ? 'already_logged_in' : 'unverified', flowActive: false },
        };
      }
    }
    const auth = await this._siteLogin().login(adapter, {
      waitMs: 0,
      ...(observedLogin ? {
        skipCheck: true,
        targetTabId: opened.tabId,
        ...(observation.url ? { pageUrl: observation.url } : {}),
      } : {}),
    });
    return {
      ...opened,
      auth: { ...auth, flowActive: auth.status === 'waiting_user' },
    };
  }

  /**
   * Open a URL. Adapter-aware authentication is layered by
   * `_openBrowserWithLogin`; this method intentionally remains a pure opener.
   */
  async openBrowser(url) {
    let managed = [];
    try {
      const catalog = currentCallCatalog(this);
      managed = describeAdapterCatalog(catalog ? { catalog } : {}).adapters;
    }
    catch { /* The legacy allowlist remains available if the managed catalog cannot be read. */ }
    const allowedOrigins = buildAllowedOpenBrowserOrigins([...loadAdapterManifests(), ...managed]);
    const allowedUrl = assertAllowedOpenBrowserUrl(url, allowedOrigins);
    url = allowedUrl;

    // A selected browser operation must never fall back to another browser or replay.
    if (this._route?.getStore()) {
      const result = await this._request({ type: 'open_tab', url }, 5000);
      return { success: true, method: 'extension', message: `已在选定浏览器中打开: ${url}`, tabId: result.tabId };
    }
    // Without an explicit/default profile, dedicated mode always uses the Bridge-owned browser.
    if (this._browser().mode === 'dedicated') {
      const result = await this._request({ type: "open_tab", url }, 5000);
      return { success: true, method: "extension", message: `已在 WeWorker 浏览器中打开: ${url}`, tabId: result.tabId };
    }
    // 方案1：如果Chrome扩展已连接，使用扩展API打开新tab
    if (this.isExtensionConnected()) {
      try {
        process.stderr.write(`[${ts()}] [Bridge] Opening URL via Chrome extension: ${url}\n`);
        const result = await this._request({ type: "open_tab", url }, 5000);
        return {
          success: true,
          method: "extension",
          message: `已在Chrome中打开新标签页: ${url}`,
          tabId: result.tabId
        };
      } catch (err) {
        process.stderr.write(`[${ts()}] [Bridge] Failed to open via extension: ${err.message}\n`);
        // 失败则继续尝试系统命令
      }
    }

    // 方案2：使用 execFile（非 shell）打开 Chrome，避免命令注入
    process.stderr.write(`[${ts()}] [Bridge] Opening URL via system command: ${url}\n`);

    try {
      if (process.platform === "darwin") {
        await execFileAsync("open", ["-a", "Google Chrome", url]);
      } else if (process.platform === "win32") {
        // `start` is a cmd.exe built-in — must go through cmd /c
        await execFileAsync("cmd", ["/c", "start", "", "chrome", url]);
      } else {
        // Linux: try browsers in order until one succeeds
        const browsers = ["google-chrome", "chromium", "chromium-browser"];
        let opened = false;
        for (const bin of browsers) {
          try { await execFileAsync(bin, [url]); opened = true; break; } catch { /* try next */ }
        }
        if (!opened) throw new Error("找不到可用的 Chrome/Chromium 可执行文件");
      }

      // 等待 Chrome 扩展连接（最多等待 10 秒）
      process.stderr.write(`[${ts()}] [Bridge] Waiting for Chrome extension to connect...\n`);
      const startTime = Date.now();
      const timeout = 10000; // 10 秒超时

      while (!this.isExtensionConnected() && (Date.now() - startTime) < timeout) {
        await new Promise(resolve => setTimeout(resolve, 500)); // 每 500ms 检查一次
      }

      if (this.isExtensionConnected()) {
        process.stderr.write(`[${ts()}] [Bridge] Chrome extension connected after ${Date.now() - startTime}ms\n`);
        return {
          success: true,
          method: "system_command",
          message: `已使用系统命令打开Chrome: ${url}`,
          extensionConnected: true
        };
      } else {
        process.stderr.write(`[${ts()}] [Bridge] Chrome extension did not connect within ${timeout}ms\n`);
        return {
          success: true,
          method: "system_command",
          message: `已使用系统命令打开Chrome: ${url}`,
          extensionConnected: false,
          note: "Chrome扩展未在10秒内连接，请稍后再试截图功能"
        };
      }
    } catch (err) {
      throw new Error(`无法打开Chrome: ${err.message}`);
    }
  }
}

function isLegacyWecliHandlerName(toolName) {
  return typeof toolName === "string" && /\.wecli_/.test(toolName);
}

function normalizeSiteMemoryForScaffold(memory, fallbackSiteKey = '') {
  const input = memory && typeof memory === 'object' ? memory : {};
  const now = new Date().toISOString();
  const siteKey = toNonEmptyString(input.siteKey) || normalizeSiteKey(fallbackSiteKey);

  if (!siteKey) {
    throw new Error('siteKey is required');
  }

  const siteHost = toNonEmptyString(input.siteHost) || siteKey;
  const canonicalEntryUrl = firstNonEmptyString(
    input.canonicalEntryUrl,
    input.lastSourceUrl,
    input?.rawSummary?.resultPageUrl,
    input?.rawSummary?.finalPageUrl,
  );
  const canonicalResultUrl = firstNonEmptyString(
    input.canonicalResultUrl,
    input?.rawSummary?.resultPageUrl,
    input?.rawSummary?.finalPageUrl,
    canonicalEntryUrl,
  );
  const siteOrigin = firstNonEmptyString(
    input.siteOrigin,
    originFromUrl(canonicalEntryUrl),
    originFromUrl(canonicalResultUrl),
    siteHost ? `https://${siteHost}` : '',
  );
  const workflowVersion = toNonEmptyString(input.workflowVersion);
  const legacyListCandidates = Array.isArray(input.apiCandidates) ? input.apiCandidates : [];
  const listApiCandidates = normalizeListApiCandidates(
    Array.isArray(input.listApiCandidates) ? input.listApiCandidates : legacyListCandidates,
    legacyListCandidates,
  );
  const actionApiCandidates = normalizeActionApiCandidates(input.actionApiCandidates, siteKey, now);

  return {
    siteKey,
    siteHost,
    siteOrigin,
    updatedAt: toNonEmptyString(input.updatedAt) || now,
    firstCapturedAt: toNonEmptyString(input.firstCapturedAt) || now,
    captureCount: toPositiveNumber(input.captureCount),
    workflowVersion,
    workflowVersionsSeen: normalizeStringArray(input.workflowVersionsSeen, workflowVersion ? [workflowVersion] : []),
    lastSourceUrl: firstNonEmptyString(input.lastSourceUrl, canonicalEntryUrl, canonicalResultUrl),
    canonicalEntryUrl,
    canonicalResultUrl,
    verdictPattern: firstNonEmptyString(input.verdictPattern, input.pattern),
    recommendedStrategy: toNonEmptyString(input.recommendedStrategy),
    verdictReason: firstNonEmptyString(input.verdictReason, input.reason),
    search: normalizeSearchState(input.search),
    resultSignals: normalizeResultSignals(input.resultSignals),
    listApiCandidates,
    apiAnalysisV2: input.apiAnalysisV2 && typeof input.apiAnalysisV2 === 'object'
      ? input.apiAnalysisV2
      : undefined,
    actionApiCandidates,
    actionCaptureHistory: normalizeActionApiCandidates(input.actionCaptureHistory, siteKey, now),
    actionEvidenceSummary: input.actionEvidenceSummary,
    detailHints: normalizeDetailHints(input.detailHints),
    pagination: normalizePaginationState(input.pagination),
    rawSummary: normalizeRawSummary(input.rawSummary),
  };
}

function normalizeSiteKey(value) {
  const text = toNonEmptyString(value);
  if (!text) return '';
  try {
    return new URL(text).hostname;
  } catch {
    return text;
  }
}

function listCandidateKey(candidate) {
  const url = toNonEmptyString(candidate?.url);
  const method = toNonEmptyString(candidate?.method) || 'GET';
  return url ? `${method.toUpperCase()} ${url}` : '';
}

function structuralApiUrl(input) {
  const text = toNonEmptyString(input);
  if (!text) return '';
  try {
    const url = new URL(text);
    for (const key of [...url.searchParams.keys()]) url.searchParams.set(key, ':value');
    url.hash = '';
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return text.split('#', 1)[0];
  }
}

function pickRicherText(primary, secondary) {
  const left = toNonEmptyString(primary);
  const right = toNonEmptyString(secondary);
  if (!left) return right;
  if (!right) return left;
  return left.length >= right.length ? left : right;
}

function normalizeListApiCandidates(candidates, fallbackCandidates = []) {
  const usable = Array.isArray(candidates) ? candidates : [];
  const fallbackByKey = new Map(
    (Array.isArray(fallbackCandidates) ? fallbackCandidates : [])
      .map((candidate) => [listCandidateKey(candidate), candidate])
      .filter(([key]) => key),
  );
  const deduped = new Map();

  for (const candidate of usable) {
    const rawUrl = toNonEmptyString(candidate?.url);
    if (!rawUrl) continue;
    const method = toNonEmptyString(candidate?.method) || 'GET';
    const key = `${method.toUpperCase()} ${rawUrl}`;
    const fallback = fallbackByKey.get(key) || {};
    const requestBodyPreview = firstNonEmptyString(
      candidate?.requestBodyPreview,
      candidate?.requestBody,
      fallback?.requestBodyPreview,
      fallback?.requestBody,
    );
    const requestEvidence = normalizeRequestBodyEvidence({
      ...fallback,
      ...candidate,
      requestBodyPreview,
    });
    const normalized = {
      url: structuralApiUrl(rawUrl),
      method,
      status: Number.isFinite(Number(candidate?.status ?? fallback?.status))
        ? Number(candidate?.status ?? fallback?.status)
        : undefined,
      requestEvidence,
      responseEvidence: normalizeResponseBodyEvidence({ ...fallback, ...candidate, responsePreview: firstNonEmptyString(candidate?.responsePreview, candidate?.responseBodyPreview, fallback?.responsePreview, fallback?.responseBodyPreview) }),
      responseContentType: firstNonEmptyString(
        candidate?.responseContentType,
        candidate?.contentType,
        fallback?.responseContentType,
        fallback?.contentType,
      ),
      responseHints: normalizeResponseHints(candidate?.responseHints || fallback?.responseHints),
      sourceSteps: normalizeStringArray(candidate?.sourceSteps, ['extension_memory']),
      apiEvidence: candidate?.apiEvidence && typeof candidate.apiEvidence === 'object'
        ? candidate.apiEvidence
        : (fallback?.apiEvidence && typeof fallback.apiEvidence === 'object' ? fallback.apiEvidence : undefined),
    };
    if (deduped.has(key)) {
      const existing = deduped.get(key);
      if (existing.requestEvidence?.bodyOmitted && !normalized.requestEvidence?.bodyOmitted) {
        existing.requestEvidence = normalized.requestEvidence;
      }
      if (existing.responseEvidence?.bodyKind !== 'json' && normalized.responseEvidence?.bodyKind === 'json') existing.responseEvidence = normalized.responseEvidence;
      existing.responseContentType ||= normalized.responseContentType;
      existing.responseHints ||= normalized.responseHints;
      existing.apiEvidence ||= normalized.apiEvidence;
      existing.sourceSteps = normalizeStringArray([...existing.sourceSteps, ...normalized.sourceSteps]);
      continue;
    }
    deduped.set(key, normalized);
  }

  return [...deduped.values()].map((candidate) => ({
    ...candidate,
    sourceEvidence: buildApiSourceEvidence(candidate, { sourceKind: 'passive_list' }),
  }));
}

export { normalizeSiteMemoryForScaffold };

function normalizeActionApiCandidates(candidates, siteKey, fallbackCapturedAt) {
  if (!Array.isArray(candidates)) return [];

  return candidates
    .map((candidate, index) => {
      const rawUrl = toNonEmptyString(candidate?.url);
      if (!rawUrl) return null;
      const actionName = toNonEmptyString(candidate?.actionName) || `captured_action_${index + 1}`;
      const toolName = toNonEmptyString(candidate?.toolName) || `${siteKey}.${actionName}_draft`;
      const requestEvidence = normalizeRequestBodyEvidence(candidate);
      const normalized = {
        actionName,
        mode: toNonEmptyString(candidate?.mode) || 'intercept',
        toolName,
        url: structuralApiUrl(rawUrl),
        method: toNonEmptyString(candidate?.method) || 'GET',
        requestEvidence,
        responseEvidence: normalizeResponseBodyEvidence(candidate),
        responseContentType: firstNonEmptyString(candidate?.responseContentType, candidate?.contentType),
        responseHints: normalizeResponseHints(candidate?.responseHints),
        intercepted: Boolean(candidate?.intercepted),
        blockedReason: toNonEmptyString(candidate?.blockedReason),
        aiIsPrimary: Boolean(candidate?.aiIsPrimary),
        aiPurpose: toNonEmptyString(candidate?.aiPurpose),
        aiWhy: toNonEmptyString(candidate?.aiWhy),
        primarySelection: ['user', 'ai', 'heuristic'].includes(candidate?.primarySelection)
          ? candidate.primarySelection
          : '',
        capturedAt: toNonEmptyString(candidate?.capturedAt) || fallbackCapturedAt,
        sourceWorkflowVersion: toNonEmptyString(candidate?.sourceWorkflowVersion),
        apiEvidence: candidate?.apiEvidence && typeof candidate.apiEvidence === 'object'
          ? candidate.apiEvidence
          : undefined,
      };
      normalized.sourceEvidence = buildApiSourceEvidence(normalized, { sourceKind: 'action_capture' });
      return normalized;
    })
    .filter(Boolean);
}

function normalizeResponseHints(hints) {
  if (!hints || typeof hints !== 'object') return undefined;
  return {
    topLevelKeys: normalizeStringArray(hints.topLevelKeys),
    listPath: toNonEmptyString(hints.listPath),
    itemKeys: normalizeStringArray(hints.itemKeys),
    idLikeKeys: normalizeStringArray(hints.idLikeKeys),
    displayLikeKeys: normalizeStringArray(hints.displayLikeKeys),
    availabilityLikeKeys: normalizeStringArray(hints.availabilityLikeKeys),
    preferredIdKey: toNonEmptyString(hints.preferredIdKey),
    preferredDisplayKey: toNonEmptyString(hints.preferredDisplayKey),
    preferredAvailabilityKey: toNonEmptyString(hints.preferredAvailabilityKey),
  };
}

function normalizeSearchState(search) {
  const input = search && typeof search === 'object' ? search : {};
  return {
    executed: Boolean(input.executed),
    action: toNonEmptyString(input.action),
    keywordSeed: toNonEmptyString(input.keywordSeed),
  };
}

function normalizeResultSignals(resultSignals) {
  const input = resultSignals && typeof resultSignals === 'object' ? resultSignals : {};
  return {
    listCandidates: toPositiveNumber(input.listCandidates),
    paginationCandidates: toPositiveNumber(input.paginationCandidates),
  };
}

function normalizeDetailHints(detailHints) {
  const input = detailHints && typeof detailHints === 'object' ? detailHints : {};
  return {
    mode: toNonEmptyString(input.mode),
    bestCandidateHref: toNonEmptyString(input.bestCandidateHref),
    bestCandidateText: toNonEmptyString(input.bestCandidateText),
    networkDetailCandidates: normalizeStringArray(input.networkDetailCandidates),
  };
}

function normalizePaginationState(pagination) {
  const input = pagination && typeof pagination === 'object' ? pagination : {};
  return {
    attempted: Boolean(input.attempted),
    verified: Boolean(input.verified),
    mode: toNonEmptyString(input.mode),
    targetPage: toNullableNumber(input.targetPage),
    activePageBefore: toNullableNumber(input.activePageBefore),
    activePageAfter: toNullableNumber(input.activePageAfter),
    reason: toNonEmptyString(input.reason),
  };
}

function normalizeRawSummary(rawSummary) {
  const input = rawSummary && typeof rawSummary === 'object' ? rawSummary : {};
  return {
    tabId: toNullableNumber(input.tabId),
    resultPageUrl: toNonEmptyString(input.resultPageUrl),
    finalPageUrl: toNonEmptyString(input.finalPageUrl),
  };
}

function normalizeStringArray(value, fallback = []) {
  if (!Array.isArray(value)) return [...fallback];
  return value.map((item) => toNonEmptyString(item)).filter(Boolean);
}

function toPositiveNumber(value) {
  return Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0;
}

function toNullableNumber(value) {
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function toNonEmptyString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function firstNonEmptyString(...values) {
  for (const value of values) {
    const text = toNonEmptyString(value);
    if (text) return text;
  }
  return '';
}

function originFromUrl(value) {
  const text = toNonEmptyString(value);
  if (!text) return '';
  try {
    return new URL(text).origin;
  } catch {
    return '';
  }
}

function promiseWithTimeout(promise, timeoutMs, errorMessage) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(errorMessage || `operation timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
