import { buildAdapterCatalog, assertAdapterIdentity, managedAdapterNames, matchCatalogCommand } from './adapter-catalog.js';
import { readPackageDirectory, adapterError } from './adapter-package-files.js';

export function resolveAdapterCall(toolName, options = {}) {
  const catalog = options.catalog ?? buildAdapterCatalog(options);
  if (catalog.diagnostics.some((entry) => !entry.name && !entry.names)) {
    throw adapterError('ADAPTER_CATALOG_UNAVAILABLE', 'Adapter catalog requires inspection before execution.');
  }
  const match = matchCatalogCommand(toolName, catalog, true);
  return match && { ...match, snapshot: { name: match.adapter.name, digest: match.adapter.digest, profile: catalog.profile } };
}

/** Host messages expose package metadata, never local filesystem locations. */
export function describeAdapterCatalog(options = {}) {
  // Hosts may pass a catalog they already built for the same read (resolveCatalogTool does the same).
  const catalog = options.catalog || buildAdapterCatalog(options);
  const managedNames = managedAdapterNames(catalog);
  return {
    profile: catalog.profile, revision: catalog.revision, managedNames: [...managedNames].sort(),
    available: !catalog.diagnostics.some((entry) => !entry.name && !entry.names),
    diagnostics: catalog.diagnostics,
    adapters: catalog.effective.map((entry) => ({
      ...entry.manifest, id: entry.name,
      _hostSnapshot: { profile: catalog.profile, digest: entry.digest, source: entry.source },
      ...(entry.iconUrl ? { iconUrl: entry.iconUrl } : {}),
      ...(options.includeGuidance ? { _hostGuidance: entry.guidance } : {}),
    })),
  };
}

/** Read every source from one verified package. A changed selection requires rediscovery. */
export function readAdapterBundle(payload, options = {}) {
  const name = assertAdapterIdentity(payload?.name);
  if (!/^[a-f0-9]{64}$/.test(payload?.digest || '') || typeof payload.profile !== 'string') {
    throw adapterError('INVALID_ADAPTER_SNAPSHOT', 'An explicit Adapter snapshot is required.');
  }
  // Hosts may pass a catalog they already built for the same read (resolveAdapterCall
  // and describeAdapterCatalog do the same). The package itself is still re-read and
  // digest-checked below, so a changed package still fails here.
  const catalog = options.catalog ?? buildAdapterCatalog(options);
  const adapter = catalog.effective.find((entry) => entry.name === name);
  if (catalog.profile !== payload.profile || !adapter || adapter.digest !== payload.digest) {
    throw adapterError('STALE_ADAPTER_SNAPSHOT', 'Adapter selection changed; refresh its catalog before execution.');
  }
  const pkg = readPackageDirectory(adapter.root);
  if (pkg.digest !== adapter.digest) throw adapterError('ADAPTER_CONTENT_CHANGED', 'Adapter changed while reading its execution snapshot.');
  return {
    name, digest: pkg.digest, profile: catalog.profile, manifest: pkg.manifest,
    files: Object.fromEntries([...pkg.files].filter(([path]) => path.startsWith('extension/')).map(([path, bytes]) => [path, bytes.toString('utf8')])),
  };
}
