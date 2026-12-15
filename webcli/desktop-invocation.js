import { buildAdapterCatalog } from './adapter-catalog.js';
import { reviewedHelperOrigins } from './host-cli-provider.js';
import { resolveAdapterCall } from './adapter-host.js';
import { adapterHelperPatterns, adapterPagePatterns, adapterPrimaryHost, siteDomainProblem } from './host-scope.js';
import { assertToolEnabled, planTool } from './tool-center.js';
import { businessArgs } from './business-args.js';
import { failure } from './tool-session.js';

// Bare hosts only grant standard HTTPS. An explicit scheme and port must
// come from a selected, built-in site's own homepage or a reviewed binding.
// A helper origin never grants navigation to another site's pages.
export function desktopScopes(adapter, effective, reviewed = []) {
  const origins = adapterHelperPatterns(adapter.manifest);
  const pageHosts = adapterPagePatterns(adapter.manifest);
  if (adapter.source !== 'builtin') return { origins, pageHosts };
  const helpers = new Set(adapter.manifest.runtime_allowed_hosts || []);
  const parse = value => {
    let url;
    try { url = new URL(value); } catch { return null; }
    if (url.username || url.password || !['http:', 'https:'].includes(url.protocol) ||
        url.hostname.endsWith('.') || /^(localhost$|127\.|0\.|\[)/.test(url.hostname)) return null;
    return url;
  };
  for (const other of effective) {
    if (other.source !== 'builtin' || other.manifest.enabled === false) continue;
    const url = parse(other.manifest.homepage_url);
    if (!url || !adapterPagePatterns(other.manifest).includes(url.hostname)) continue;
    if (other === adapter) pageHosts.push(url.origin);
    if (other === adapter || helpers.has(url.hostname)) origins.push(url.origin);
  }
  for (const entry of reviewed) {
    const url = parse(entry);
    if (url && helpers.has(url.hostname) && url.origin === entry) origins.push(entry);
  }
  return { origins: [...new Set(origins)], pageHosts: [...new Set(pageHosts)] };
}

// Only a selected, digest-checked catalog entry contributes network scope.
// Browser commands and management operations have separate entry points.
export function desktopInvocation(name, original, writeAuthorized) {
  const catalog = buildAdapterCatalog();
  const match = resolveAdapterCall(name, { catalog });
  if (!match) throw failure('HOST_UNSUPPORTED_COMMAND');
  const { adapter, command, snapshot } = match;
  const toolId = adapter.name + '.' + command.id;
  assertToolEnabled(toolId);
  const args = businessArgs(original);
  const plan = planTool(adapter, command, args);
  const write = command.safety === 'write';
  if (command.safety !== 'read' && (!write || writeAuthorized !== true)) throw failure('WRITE_NOT_AUTHORIZED');
  if (!plan.needsBrowserSession) return null;
  if (command.runtime !== 'extension' && plan.runner !== 'toolkit') throw failure('HOST_UNSUPPORTED_RUNTIME');
  const manifest = adapter.manifest;
  const scopes = desktopScopes(adapter, catalog.effective, adapter.source === 'builtin'
    ? reviewedHelperOrigins?.(adapter.name, snapshot.digest, command.id, args) : []);
  if (plan.runner === 'toolkit') {
    scopes.pageHosts = adapterHelperPatterns(manifest);
    if (!scopes.pageHosts.length) throw failure('HOST_SCOPE_DENIED');
  }
  const allowQueryPost = !write && adapter.source === 'builtin' && plan.runner === 'background';
  const cookieSite = allowQueryPost ? adapterPrimaryHost(manifest) : '';
  return {
    tool: name, toolId, args, write, writeAuthorized: write && writeAuthorized === true,
    profile: snapshot.profile, digest: snapshot.digest, siteName: adapter.name,
    runner: plan.runner, homepageUrl: manifest.homepage_url,
    ...scopes,
    allowQueryPost,
    ...(cookieSite && !siteDomainProblem(cookieSite) ? {
      cookieSite,
      cookieDomains: adapterHelperPatterns(manifest).filter(host =>
        !siteDomainProblem(host) && (host === cookieSite || cookieSite.endsWith('.' + host))),
    } : {}),
  };
}
