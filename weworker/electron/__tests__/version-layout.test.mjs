import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import layout from '../version-layout.cjs'
import { getUpdateBootConfirmation } from '../update-boot-confirmation.js'
import { matchPreparedTree } from '../windows-preinstall.js'

const token = 'a'.repeat(32)
const pointer = { schemaVersion: 1, version: '1.2.3', directory: 'versions/1.2.3', previousVersion: null }
function fixture(t) {
  const local = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ww-version-')))
  t.after(() => fs.rmSync(local, { recursive: true, force: true, maxRetries: 3 }))
  const root = path.join(local, 'Programs', 'WeWorker')
  const launcher = path.join(root, 'WeWorker.exe')
  const runtime = path.join(root, 'versions', '1.2.3')
  const exe = path.join(runtime, 'WeWorker.exe')
  const protocol = path.join(runtime, 'resources', 'windows-update', 'protocol.json')
  fs.mkdirSync(path.dirname(protocol), { recursive: true })
  fs.writeFileSync(protocol, '{"version":1}')
  fs.writeFileSync(exe, 'runtime')
  fs.writeFileSync(launcher, 'launcher')
  const write = patch => fs.writeFileSync(path.join(root, 'current.json'), JSON.stringify({ ...pointer, ...patch }))
  const markers = native => {
    const dir = path.join(native ? path.join(root, 'updater') : path.join(local, 'weworker-updater'), `activate-${token}`)
    fs.mkdirSync(dir, { recursive: true })
    for (const file of ['commit', 'helper-ready']) fs.writeFileSync(path.join(dir, file), token)
    return path.join(dir, 'healthy')
  }
  const confirm = () => getUpdateBootConfirmation({ platform: 'win32', packaged: true, localAppData: local, execPath: exe, argv: [`--weworker-update-token=${token}`] })
  return { local, root, launcher, runtime, exe, write, markers, confirm }
}

test('flat installs retain the old path; login switches to the stable launcher for a verified version', t => {
  const { root, launcher, exe, write } = fixture(t)
  assert.equal(layout.readPointer(root), null)
  assert.equal(layout.classifyRuntime(root, launcher).mode, 'legacy')
  assert.equal(layout.resolveLauncher(exe, 'win32'), exe)
  write({})
  assert.equal(layout.readPointer(root).runtimePath, exe)
  assert.equal(layout.resolveLauncher(exe, 'win32'), launcher)
  assert.equal(layout.resolveLauncher(exe, 'darwin'), exe)
  assert.equal(layout.classifyRuntime(root, path.join(root, 'versions', '1.2.4', 'WeWorker.exe')), null)
  for (const bad of [{ directory: 'versions/../1.2.3' }, { directory: 'versions/1.2.4' }, { version: '../1.2.3' }, { schemaVersion: 2 }, { pendingToken: token }, { previousVersion: '1.2.3' }]) {
    write(bad)
    assert.throws(() => layout.readPointer(root))
  }
})

test('legacy bridge confirms only the old updater transaction', t => {
  const { write, markers, confirm } = fixture(t)
  write({})
  const native = markers(true)
  assert.equal(confirm(), null)
  const legacy = markers(false)
  assert.equal(confirm()(), true)
  assert.equal(fs.readFileSync(legacy, 'utf8'), token)
  assert.equal(fs.existsSync(native), false)
})

test('version activation and rollback health are bound to the live pointer and rechecked at commit', t => {
  const { write, markers, confirm } = fixture(t)
  write({ previousVersion: '1.2.2', pendingToken: token })
  markers(false)
  assert.equal(confirm(), null)
  const healthy = markers(true)
  const finish = confirm()
  assert.ok(finish)
  write({ previousVersion: '1.2.2', pendingToken: 'b'.repeat(32) })
  assert.equal(finish(), false)
  assert.equal(confirm(), null)
  write({ previousVersion: '1.2.4', pendingToken: token })
  assert.equal(confirm()(), true)
  assert.equal(fs.readFileSync(healthy, 'utf8'), token)
})

test('reuse of prepared payload requires exact bytes and no linked or additional entries', async t => {
  const { runtime, local } = fixture(t)
  const copy = path.join(local, 'copy')
  fs.cpSync(runtime, copy, { recursive: true })
  assert.equal(await matchPreparedTree(runtime, copy), true)
  fs.writeFileSync(path.join(copy, 'WeWorker.exe'), 'altered')
  assert.equal(await matchPreparedTree(runtime, copy), false)
  fs.writeFileSync(path.join(copy, 'WeWorker.exe'), 'runtime')
  fs.writeFileSync(path.join(copy, 'extra'), 'extra')
  assert.equal(await matchPreparedTree(runtime, copy), false)
  const link = path.join(local, 'junction')
  fs.symlinkSync(copy, link, 'junction')
  try {
    await assert.rejects(matchPreparedTree(runtime, link), /Invalid update path|Linked update directory/)
  } finally {
    if (process.platform === 'win32') fs.rmdirSync(link)
    else fs.unlinkSync(link)
  }
  assert.equal(fs.readFileSync(path.join(copy, 'extra'), 'utf8'), 'extra')
})
