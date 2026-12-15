// Offline example. A build-time integration imports registerExample and supplies
// its trusted Adapter digest. These file names never come from request arguments.
import { fileURLToPath } from 'node:url';
import { bindProviderArguments, inventoryProvider, runProviderChild, snapshotProviderFiles } from '../provider-sdk.js';

export const metadata = {
  provider: 'example', version: '1.0.0',
  commands: [{ path: ['records', 'list'], description: 'List sample records',
    options: [
      { name: 'projectId', flag: '--project-id', required: true, schema: { type: 'string' } },
      { name: 'limit', flag: '--limit', schema: { type: 'integer', default: 1, minimum: 1, maximum: 10 } },
    ],
  }],
};
export const approvals = {
  'cli-records-list': { safety: 'read', fingerprint: 'eb7743d0c881bb1db41f086f07060bf6cd4bd6d508eedda3235f2c727413e7e7' },
};

export function registerExample(digest) {
  const inventory = inventoryProvider(metadata, approvals);
  const files = { 'records.cjs': 'e1146d909d0202ade973bd9458a81a9c75e33f972cbd3a5318133bc04d29ebe4' };
  return {
    ...inventory, adapterName: 'example.com', auth: 'none', needsBrowserSession: false, digest,
    commands: inventory.commands.map(row => ({ ...row, accountRequired: false })),
    async execute({ command, args, signal }) {
      const root = fileURLToPath(new URL('./', import.meta.url));
      const assets = snapshotProviderFiles(root, { version: inventory.version, expectedVersion: '1.0.0',
        platforms: ['win32', 'darwin', 'linux'], files });
      const row = inventory.commands.find(item => item.id === command.id);
      const argv = bindProviderArguments(row, args);
      const result = await runProviderChild({ bootstrap: assets['records.cjs'], input: { argv }, signal });
      if (result.code !== 0) throw Error('Example CLI failed.');
      return JSON.parse(result.stdout);
    },
  };
}
