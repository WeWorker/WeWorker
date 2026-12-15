import path from 'node:path'
import { hostError } from './host-client.js'

/**
 * Call only after the desktop has approved this exact request and workspace.
 * This builds the immutable scope for one screenshot. It never authorizes it.
 */
export function desktopScreenshotGrant(args) {
  const invalid = () => { throw hostError('INVALID_ARGS', 'Expected a permitted HTTP(S) page and a new PNG destination.') }
  if (!args || typeof args !== 'object' || Array.isArray(args) || typeof args.url !== 'string'
    || Object.keys(args).some(key => !['url', 'path', 'ready-selector'].includes(key))) invalid()
  let url
  try { url = new URL(args.url) } catch { invalid() }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hostname.endsWith('.')
    || args.url.length > 8192 || /[\u0000-\u001f]/.test(args.url)) invalid()
  if (args.path !== undefined && (typeof args.path !== 'string' || !path.isAbsolute(args.path)
    || !/\.png$/i.test(args.path) || /^[/\\]{2}/.test(args.path) || /[\u0000-\u001f]/.test(args.path))) invalid()
  const selector = args['ready-selector']
  if (selector !== undefined && (typeof selector !== 'string' || !selector.trim() || selector.length > 1024)) invalid()
  return { tool: 'screenshot', toolId: 'screenshot', args: structuredClone(args),
    origins: [url.origin], pageHosts: [url.origin], write: false }
}
