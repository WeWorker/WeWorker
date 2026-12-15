import { resolveAdapterCall } from './adapter-host.js';
import { adapterHelperPatterns, adapterPagePatterns } from './host-scope.js';
import { assertToolEnabled, planTool } from './tool-center.js';
import { businessArgs } from './business-args.js';
import { failure } from './tool-session.js';

// Only a selected, digest-checked catalog entry contributes network scope.
// Browser commands and management operations have separate entry points.
export function desktopInvocation(name, original, writeAuthorized) {
  const match = resolveAdapterCall(name);
  if (!match) throw failure('HOST_UNSUPPORTED_COMMAND');
  const { adapter, command, snapshot } = match;
  const toolId = adapter.name + '.' + command.id;
  assertToolEnabled(toolId);
  const args = businessArgs(original);
  const plan = planTool(adapter, command, args);
  const write = command.safety === 'write';
  if (command.safety !== 'read' && (!write || writeAuthorized !== true)) throw failure('WRITE_NOT_AUTHORIZED');
  if (!plan.needsBrowserSession) return null;
  if (command.runtime !== 'extension') throw failure('HOST_UNSUPPORTED_RUNTIME');
  const manifest = adapter.manifest;
  return {
    tool: name, toolId, args, write, writeAuthorized: write && writeAuthorized === true,
    profile: snapshot.profile, digest: snapshot.digest, siteName: adapter.name,
    origins: adapterHelperPatterns(manifest), pageHosts: adapterPagePatterns(manifest),
    allowQueryPost: !write && adapter.source === 'builtin' && plan.runner === 'background',
  };
}
