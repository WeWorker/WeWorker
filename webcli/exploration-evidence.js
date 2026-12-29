import { createHash } from 'node:crypto';
import { normalizeRequestBodyEvidence, normalizeResponseBodyEvidence, classifyApiCandidateRisk, bodyCaptureMetadata } from './generation-harness/source-evidence.js';

// Only structure crosses the persisted evidence boundary. Neither request headers
// nor captured scalar values are copied into task state or agent-visible output.
export function structuralUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Expected an HTTP(S) page URL without credentials.');
  url.hash = '';
  url.pathname = url.pathname.split('/').map(segment => /^\d{3,}$/.test(segment)
    || /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(segment) || /@|%40/i.test(segment) ? ':id' : segment).join('/');
  for (const key of [...url.searchParams.keys()]) {
    if (/token|cookie|auth|password|secret|session|credential|api.?key|csrf|ticket/i.test(key)) url.searchParams.delete(key);
    else url.searchParams.set(key, '<value>');
  }
  return url.href;
}

function cleanShape(shape, depth = 0) {
  if (!shape || depth > 8) return { type: 'unknown' };
  const type = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null', 'unknown'].includes(shape.type) ? shape.type : 'unknown';
  if (type === 'array') return { type, items: cleanShape(shape.items, depth + 1) };
  if (type === 'object') return { type, properties: Object.fromEntries(Object.entries(shape.properties || {}).slice(0, 100).map(([k, v]) => [k.slice(0, 100), cleanShape(v, depth + 1)])) };
  return { type };
}

function cleanBody(evidence) {
  return { version: evidence.version, bodyKind: ['none', 'json', 'form', 'opaque'].includes(evidence.bodyKind) ? evidence.bodyKind : 'opaque',
    bodyShape: evidence.bodyShape ? cleanShape(evidence.bodyShape) : null,
    bodyKeys: evidence.bodyShape ? Object.keys(cleanShape(evidence.bodyShape).properties || {}) : [],
    bodyFullSize: evidence.bodyFullSize, bodyTruncated: evidence.bodyTruncated, bodyOmitted: evidence.bodyOmitted,
    ...bodyCaptureMetadata(evidence) };
}

function listPath(shape, prefix = '', depth = 0) {
  if (!shape || depth > 6) return '';
  if (shape.type === 'array') return prefix || '$';
  for (const [key, nested] of Object.entries(shape.properties || {})) {
    const found = listPath(nested, prefix ? `${prefix}.${key}` : key, depth + 1);
    if (found) return found;
  }
  return '';
}

// Persist only operation semantics, never a captured GraphQL document/variables.
function requestSemantics(entry, pathname) {
  let body = entry.requestBodyPreview ?? entry.requestBody;
  try { if (typeof body === 'string') body = JSON.parse(body); } catch { body = null; }
  const graph = /graphql/i.test(pathname) || (body && typeof body.query === 'string' && /^\s*(query\b|mutation\b|subscription\b|\{)/.test(body.query));
  if (graph) {
    if (!body || typeof body.query !== 'string' || entry.requestBodyTruncated) return { kind: 'graphql', operation: 'unknown' };
    const document = body.query.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|#[^\n]*/g, ' ');
    const operation = /\bmutation\b/.test(document) ? 'mutation' : /\bsubscription\b/.test(document) ? 'subscription' : /^\s*(query\b|\{)/.test(document) ? 'query' : 'unknown';
    return { kind: 'graphql', operation };
  }
  if (body && ['action', 'operation', 'op'].some(key => typeof body[key] === 'string' && /delete|remove|update|create|submit|publish|save|cancel|approve|reject/i.test(body[key]))) return { kind: 'rpc', operation: 'mutation' };
  return { kind: 'http', operation: 'unknown' };
}

const compoundAction = /(?:And|Set|Send|Change|Reset|Mark|Grant|Revoke|Assign|Dispatch|Execute|Trigger|Upload|Enable|Disable|Sync|Start|Stop|Lock|Unlock|Increment|Decrement|Consume|Clear|Run|Post|Push|Toggle|Refresh|Process|Generate|Issue|Reserve|Pay|Sign|Redeem|Claim|Bind|Unbind)(?=[A-Z0-9]|$)/;
const operationKey = /(?:^|[.\[])(?:action|operation|op|_?method|mutation|command)(?:\]|$)/i;

function hasOperationSelector(value, depth = 0) {
  if (!value || typeof value !== 'object') return false;
  return depth > 8 || Object.keys(value).some(key => operationKey.test(key) || hasOperationSelector(value[key], depth + 1));
}

// Only use this hint for a completed browser capture. Host preflight also calls
// this extractor with a synthetic 200 response before sending a request.
function observedPostQuery(candidate, raw, entry) {
  if (candidate.method !== 'POST' || candidate.risk.level !== 'unknown'
    || candidate.risk.evidence.includes('system_or_telemetry_signal')
    || candidate.requestSemantics.kind !== 'http'
    || !(candidate.status >= 200 && candidate.status < 300)
    || candidate.responseEvidence.bodyKind !== 'json'
    || !['json', 'form'].includes(candidate.requestEvidence.bodyKind)) return false;

  const action = raw.pathname.replace(/\/+$/, '').split('/').pop();
  if (!/^(?:query|get|list|search|fetch|find|read)[A-Z][a-zA-Z0-9]*$/.test(action)) return false;
  // A compound action like getItemsAndSetStatus is not a simple lookup.
  if (compoundAction.test(action)) return false;

  // The stored shape omits values and can be truncated. Inspect the original
  // request before redaction and never infer a read for an RPC selector.
  if ([...raw.searchParams.keys()].some(key => operationKey.test(key))) return false;
  const body = entry.requestBodyPreview ?? entry.requestBody;
  if (typeof body === 'string' && candidate.requestEvidence.bodyKind === 'form') {
    return ![...new URLSearchParams(body).keys()].some(key => operationKey.test(key));
  }
  let value;
  try { value = typeof body === 'string' ? JSON.parse(body) : body; }
  catch { return false; }
  return value && typeof value === 'object' && !hasOperationSelector(value);
}

export function extractExplorationEvidence(capture, origin, allowedOrigins = [], { browserCapture = false } = {}) {
  const entries = [...(capture.initialNetwork?.entries || []), ...(capture.network?.entries || []), ...(capture.networkDelta?.entries || []), ...(capture.entries || [])];
  const candidates = new Map();
  for (const entry of entries.slice(0, 300)) {
    try {
      const raw = new URL(entry.url);
      // Cross-origin APIs need an explicit reviewed grant; never infer it from traffic.
      if (raw.origin !== origin && !allowedOrigins.includes(raw.origin)) continue;
      const url = structuralUrl(raw.href);
      const method = String(entry.method || 'GET').toUpperCase();
      const responseEvidence = cleanBody(normalizeResponseBodyEvidence(entry));
      const requestEvidence = cleanBody(normalizeRequestBodyEvidence(entry));
      const candidate = { url, method, status: Number.isInteger(entry.status) ? entry.status : null,
        responseContentType: String(entry.responseContentType || entry.contentType || '').split(';')[0].slice(0, 80),
        requestEvidence, responseEvidence };
      candidate.risk = classifyApiCandidateRisk(candidate);
      candidate.requestSemantics = requestSemantics(entry, raw.pathname);
      const semantics = candidate.requestSemantics;
      if (semantics.operation === 'mutation') candidate.risk = { level: 'write', confidence: 0.99, evidence: ['observed_mutation_operation'] };
      else if (semantics.kind === 'graphql' && candidate.risk.level !== 'write') candidate.risk = semantics.operation === 'query'
        ? { level: 'read', confidence: 0.92, evidence: ['observed_graphql_query'] }
        : { level: 'unknown', confidence: 0.2, evidence: ['unresolved_graphql_operation'] };
      else if (browserCapture && observedPostQuery(candidate, raw, entry)) {
        candidate.risk = { level: 'read', confidence: 0.85, evidence: ['observed_post_query'] };
      }
      candidate.responseHints = { listPath: listPath(responseEvidence.bodyShape) };
      candidate.id = createHash('sha256').update(`${method} ${url}`).digest('hex').slice(0, 16);
      candidates.set(candidate.id, candidate);
    } catch { /* Ignore malformed or non-page URLs. */ }
  }
  return [...candidates.values()].slice(0, 100);
}
