import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { ExplorationService } from '../exploration-service.js';

vi.mock('node:fs', async importOriginal => {
  const original = await importOriginal();
  const renameSync = vi.fn(original.renameSync);
  return { ...original, renameSync, default: { ...original.default, renameSync } };
});

afterEach(() => fs.renameSync.mockReset());

it('retries only replacement of the saved task and never dispatches during recovery', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-lock-'));
  const requestExtension = vi.fn();
  const service = new ExplorationService({ rootDir, requestExtension });
  const run = { schemaVersion: 1, taskId: randomUUID(), events: [], writeExecutions: [
    { status: 'dispatching', dispatched: true },
  ] };
  const busy = Object.assign(new Error('busy'), { code: 'EPERM' });
  fs.renameSync.mockImplementationOnce(() => { throw busy; });
  service.update(run, 'verifying_write', 'pending');
  expect(fs.renameSync.mock.calls[1]).toEqual(fs.renameSync.mock.calls[0]);
  expect(run.sequence).toBe(1);
  const recovered = new ExplorationService({ rootDir, requestExtension }).runs.get(run.taskId);
  expect(recovered.status).toBe('interrupted');
  expect(recovered.writeExecutions[0].status).toBe('uncertain');
  expect(requestExtension).not.toHaveBeenCalled();

  fs.renameSync.mockClear().mockImplementation(() => { throw busy; });
  expect(() => service.save(run)).toThrow(busy);
  expect(fs.renameSync).toHaveBeenCalledTimes(5);
  expect(JSON.parse(fs.readFileSync(path.join(rootDir, run.taskId + '.json'), 'utf8'))).toEqual(recovered);
});

it('reuses the same knowledge snapshot without adding the note twice', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-lock-'));
  const store = new ExplorationService({ rootDir, requestExtension: vi.fn() }).knowledge;
  const site = 'example.com';
  fs.renameSync.mockImplementationOnce(() => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); });
  const result = store.save(site, {
    expectedHash: store.read(site).hash, verifiedAt: new Date().toISOString(),
    packageDigest: 'example', endpoints: [], commands: {}, notes: 'fixture',
  });
  expect(fs.renameSync.mock.calls[1]).toEqual(fs.renameSync.mock.calls[0]);
  expect(result.knowledge.notes).toHaveLength(1);
});
