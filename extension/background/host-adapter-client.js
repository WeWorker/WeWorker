import { v2CommandDef } from './v2-loader.js';

/** The desktop host owns selection. Legacy packaged assets remain a migration input. */
export function createHostAdapterClient(request) {
  const managedNames = new Set();
  let pending = null;
  // The host rebuilds its catalog by reading and hashing every package, so the extension
  // keeps the last good answer in memory. invalidate() runs when the host reports an
  // Adapter state change, when the Bridge connection changes, and on an explicit refresh.
  // A stale snapshot fails closed: every call pins the digest it was given, and the host
  // rejects a bundle whose package no longer matches that digest.
  let cached = null;
  let epoch = 0;
  async function catalog() {
    if (cached) return cached;
    if (pending) return pending;
    const startedEpoch = epoch;
    pending = (async () => {
      try {
        const response = await request({ type: 'adapter_catalog' }, 10000);
        const result = response?.result;
        if (!response?.ok || !Array.isArray(result?.adapters) || !Array.isArray(result?.managedNames)) return null;
        for (const name of result.managedNames) managedNames.add(name);
        return result;
      } catch { return null; }
    })();
    try {
      const result = await pending;
      // An unavailable catalog is an inspection error, not an answer: keep retrying it.
      if (result && result.available !== false && startedEpoch === epoch) cached = result;
      return result;
    } finally { pending = null; }
  }
  return {
    catalog,
    invalidate() { cached = null; epoch += 1; },
    async manifest(name) {
      const result = await catalog();
      if (result?.available === false) return { managed: true, manifest: null };
      return { managed: managedNames.has(name), manifest: result?.adapters.find((entry) => entry.name === name) || null };
    },
    async merge(legacy) {
      const result = await catalog();
      if (result?.available === false) return [];
      return [...legacy.filter((entry) => entry.schema_version !== 2 && !managedNames.has(entry.id)), ...(result?.adapters || [])];
    },
    async tools(legacy) {
      const result = await catalog();
      if (result?.available === false) return [];
      return [
        ...legacy.filter((tool) => ![...managedNames].some((name) => tool.adapterId === name || tool.name?.startsWith(name + '.'))),
        ...(result?.adapters || []).flatMap((manifest) => manifest.commands.filter((command) => command.runtime === 'extension').map((command) => v2CommandDef(manifest, command))),
      ];
    },
    async tool(toolName) {
      const result = await catalog();
      if (result?.available === false) throw new Error('Adapter catalog requires inspection before execution.');
      const key = toolName.toLowerCase();
      const name = [...managedNames].sort((a, b) => b.length - a.length).find((item) => key.startsWith(item.toLowerCase() + '.'));
      if (name) {
        const manifest = result?.adapters.find((entry) => entry.name === name);
        if (!manifest) throw new Error('Selected Adapter command is unavailable; refresh the catalog.');
        const callId = toolName.slice(name.length + 1);
        const command = manifest.commands.find((entry) => entry.id === callId || entry.aliases?.includes(callId));
        if (command && toolName.startsWith(name + '.')) return { managed: true, manifest, command };
        // A case variant of a qualified name is not a legacy entry point.
        const foldedId = key.slice(name.toLowerCase().length + 1);
        if (manifest.commands.some(item => String(item.id).toLowerCase() === foldedId || item.aliases?.some(alias => alias.toLowerCase() === foldedId))) {
          throw new Error('Selected Adapter command is unavailable; refresh the catalog.');
        }
      }
      let legacy;
      for (const manifest of result?.adapters || []) {
        for (const command of manifest.commands) {
          if (!command.legacyNames?.some(alias => alias.toLowerCase() === key)) continue;
          if (legacy) throw new Error('Ambiguous legacy Adapter command; use a qualified command name.');
          legacy = { managed: true, manifest, command };
        }
      }
      if (legacy) return legacy;
      if (name) throw new Error('Selected Adapter command is unavailable; refresh the catalog.');
      return { managed: false };
    },
    async bundle(manifest) {
      const snapshot = manifest?._hostSnapshot;
      if (!snapshot) throw new Error('Adapter host snapshot unavailable.');
      const response = await request({ type: 'adapter_bundle', payload: {
        name: manifest.name, digest: snapshot.digest, profile: snapshot.profile,
      } }, 15000);
      const result = response?.result;
      if (!response?.ok || result?.name !== manifest.name || result?.digest !== snapshot.digest || result?.profile !== snapshot.profile) {
        throw new Error(response?.error || 'Adapter execution snapshot unavailable.');
      }
      return result;
    },
  };
}
