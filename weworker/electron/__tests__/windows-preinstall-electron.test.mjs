import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { prepareWindowsUpdate } from '../windows-preinstall.js'

// Run this file directly with ELECTRON_RUN_AS_NODE=1 and a trusted Windows
// installer (WEWORKER_TEST_INSTALLER) plus its WEWORKER_TEST_VERSION. Nothing
// from the installer is executed; all work is confined to a fresh fixture.
const installer = process.env.WEWORKER_TEST_INSTALLER
const version = process.env.WEWORKER_TEST_VERSION
test('Electron validates the physical ASAR, reads its manifest and rejects a different release', {
  skip: process.platform !== 'win32' || !process.versions.electron || !installer
    ? 'requires Windows, Electron and WEWORKER_TEST_INSTALLER' : false,
}, async t => {
  assert.ok(process.versions.electron, 'Run with Electron, not plain Node')
  assert.ok(version && version !== '0.0.0', 'Set the expected nonzero release version')
  const disk = createRequire(import.meta.url)('original-fs').promises
  const root = await disk.mkdtemp(path.join(tmpdir(), 'weworker-preinstall-'))
  t.after(() => disk.rm(root, { recursive: true, force: true }))
  const programs = path.join(root, 'Programs')
  const install = path.join(programs, 'WeWorker')
  const cache = path.join(root, 'weworker-updater')
  const pending = path.join(cache, 'pending')
  await disk.mkdir(install, { recursive: true })
  await disk.mkdir(pending, { recursive: true })
  await disk.writeFile(path.join(install, 'Uninstall WeWorker.exe'), 'fixture')
  const fixture = path.join(pending, 'fixture.exe')
  await disk.copyFile(installer, fixture)
  const options = {
    env: { SystemRoot: process.env.SystemRoot, LOCALAPPDATA: root },
    exePath: path.join(install, 'WeWorker.exe'), installer: fixture, onProgress: () => {},
  }
  await assert.rejects(prepareWindowsUpdate({ ...options, version: '0.0.0' }), /version does not match/)
  assert.deepEqual(await disk.readdir(programs), ['WeWorker'])
  assert.deepEqual(await disk.readdir(cache), ['pending'])
  const result = await prepareWindowsUpdate({ ...options, version })
  const archive = path.join(result.stage, 'resources', 'app.asar')
  assert.ok((await disk.lstat(archive)).isFile())
  assert.equal(result.version, version)
  assert.equal(await disk.readFile(path.join(result.stage, 'Uninstall WeWorker.exe'), 'utf8'), 'fixture')
  // A cached Electron archive handle would also prevent promotion on Windows.
  await disk.rename(result.stage, path.join(programs, 'verified-stage'))
})
