import { createHash } from 'node:crypto';
import { businessArgs } from './business-args.js';
import { hostError } from './host-client.js';

function canonical(value, depth = 0) {
  if (depth > 32) throw hostError('INVALID_ARGS', 'Input exceeds the nesting limit.');
  if (Array.isArray(value)) return value.map(item => canonical(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key], depth + 1)]));
  }
  if (value === null || ['boolean', 'string'].includes(typeof value) || Number.isFinite(value)) return value;
  throw hostError('INVALID_ARGS', 'Expected a JSON value.');
}

export function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

export const businessDigest = args => fingerprint(businessArgs(args));

// Legacy hosts can still prepare reads. A write needs a task-bound response
// from a host which captured the original arguments before starting the CLI.
export async function prepareHostCall(send, request, args) {
  const argsDigest = businessDigest(args);
  const receipt = await send({ ...request, argsDigest, confirmed: false });
  if (request.write && (receipt?.writeAuthorized !== true || receipt.argsDigest !== argsDigest)) {
    throw hostError('HOST_WRITE_AUTHORIZATION_REQUIRED', 'Use a host with task-bound write authorization. No write was sent.');
  }
  return request.write;
}
