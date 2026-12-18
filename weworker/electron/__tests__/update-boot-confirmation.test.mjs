import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { confirmHealthyUpdate, getUpdateBootConfirmation } from '../update-boot-confirmation.js'

const token = '0123456789abcdef0123456789abcdef'

function fixture(t) {
  const localAppData = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'update-boot-fixture-')))
  t.after(() => fs.rmSync(localAppData, { recursive: true, force: true }))
  const installed = path.join(localAppData, 'Programs', 'WeWorker')
  const protocol = path.join(installed, 'resources', 'windows-update', 'protocol.json')
  const transaction = path.join(localAppData, 'weworker-updater', `activate-${token}`)
  const execPath = path.join(installed, 'WeWorker.exe')
  const ready = path.join(transaction, 'helper-ready')
  const commit = path.join(transaction, 'commit')
  const healthy = path.join(transaction, 'healthy')
  fs.mkdirSync(path.dirname(protocol), { recursive: true })
  fs.mkdirSync(transaction, { recursive: true })
  fs.writeFileSync(execPath, 'fake executable')
  fs.writeFileSync(protocol, '{"version":1}')
  fs.writeFileSync(ready, token)
  fs.writeFileSync(commit, token)
  return { args: { packaged: true, platform: 'win32', localAppData, execPath, argv: [`--weworker-update-token=${token}`] }, protocol, ready, commit, healthy, transaction }
}

test('only the canonical packaged Windows installation with exactly one valid token may confirm', t => {
  const { args, healthy } = fixture(t)
  for (const override of [
    { packaged: false }, { platform: 'darwin' }, { execPath: path.join(args.localAppData, 'WeWorker.exe') },
    { argv: [] }, { argv: [...args.argv, ...args.argv] }, { argv: ['--weworker-update-token=../invalid'] },
  ]) assert.equal(getUpdateBootConfirmation({ ...args, ...override }), null)
  assert.equal(fs.existsSync(healthy), false)
  const confirm = getUpdateBootConfirmation(args)
  assert.ok(confirm)
  assert.equal(confirm(), true)
  assert.equal(fs.readFileSync(healthy, 'utf8'), token)
  assert.equal(confirm(), false, 'does not overwrite an existing healthy marker')
})

test('checks both transaction markers and the protocol again before writing the marker', t => {
  const { args, protocol, ready, commit, healthy } = fixture(t)
  const confirm = getUpdateBootConfirmation(args)
  fs.writeFileSync(ready, 'wrong token')
  assert.equal(confirm(), false)
  assert.equal(getUpdateBootConfirmation(args), null)
  fs.writeFileSync(ready, token)
  fs.writeFileSync(commit, '')
  assert.equal(confirm(), false)
  assert.equal(getUpdateBootConfirmation(args), null)
  fs.writeFileSync(commit, token)
  fs.writeFileSync(protocol, '{"version":2}')
  assert.equal(confirm(), false)
  assert.equal(getUpdateBootConfirmation(args), null)
  assert.equal(fs.existsSync(healthy), false)
})

test('rejects an updater transaction reached through a junction', t => {
  const { args, transaction } = fixture(t)
  fs.renameSync(transaction, `${transaction}-real`)
  fs.symlinkSync(`${transaction}-real`, transaction, 'junction')
  assert.equal(getUpdateBootConfirmation(args), null)
  assert.equal(fs.existsSync(path.join(transaction, 'healthy')), false)
})

test('waits for readiness, then confirms once', async () => {
  let elapsed = 0
  let confirms = 0
  assert.equal(await confirmHealthyUpdate({
    isReady: async () => elapsed >= 400, confirm: () => ++confirms === 1,
    now: () => elapsed, sleep: async ms => { elapsed += ms },
  }), true)
  assert.equal(elapsed, 400)
  assert.equal(confirms, 1)
})

test('does not confirm before readiness, on timeout, or after renderer death', async () => {
  let elapsed = 0
  const confirm = () => assert.fail('unexpected healthy marker')
  assert.equal(await confirmHealthyUpdate({ isReady: async () => false, confirm,
    now: () => elapsed, sleep: async ms => { elapsed += ms }, timeoutMs: 500 }), false)

  const abort = new AbortController()
  assert.equal(await confirmHealthyUpdate({ signal: abort.signal, confirm,
    isReady: async () => { abort.abort(); return true },
  }), false)
})
