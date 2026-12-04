import { zipSync } from 'fflate';

/** Encode a validated file map with stable entry order and ZIP timestamps. */
export function encodeAdapterHubArchive(files) {
  const entries = Object.create(null);
  const mtime = new Date(2000, 0, 1);
  for (const name of [...files.keys()].sort()) {
    entries[name] = [files.get(name), { mtime }];
  }
  return Buffer.from(zipSync(entries, { level: 6 }));
}
