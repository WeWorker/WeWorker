import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { crc32 } from 'node:zlib'
import test from 'node:test'
import { findEmbeddedArchive, prepareWindowsUpdate } from '../windows-preinstall.js'

function header(nextOffset, nextSize) {
  const bytes = Buffer.alloc(32)
  Buffer.from('377abcaf271c0004', 'hex').copy(bytes)
  bytes.writeBigUInt64LE(BigInt(nextOffset), 12)
  bytes.writeBigUInt64LE(BigInt(nextSize), 20)
  bytes.writeUInt32LE(crc32(bytes.subarray(12)), 8)
  return bytes
}

test('selects the verified embedded 7z range and excludes the installer stub and trailer', () => {
  const prefix = Buffer.alloc(512)
  prefix.write('MZ')
  const invalid = header(90, 20)
  invalid[8] ^= 1
  invalid.copy(prefix, 32)
  header(720, 100).copy(prefix, 128)
  assert.deepEqual(findEmbeddedArchive(prefix, 2048), { start: 128, end: 979 })
})

test('rejects truncated, ambiguous or unsupported installers', () => {
  const prefix = Buffer.alloc(512)
  assert.throws(() => findEmbeddedArchive(prefix, 2048), /Windows installer/)
  prefix.write('MZ')
  assert.throws(() => findEmbeddedArchive(prefix, 2048), /Unsupported/)
  header(2000, 50).copy(prefix, 32)
  assert.throws(() => findEmbeddedArchive(prefix, 1000), /Unsupported/)
  header(600, 50).copy(prefix, 128)
  assert.throws(() => findEmbeddedArchive(prefix, 4096), /ambiguous/)
})

test('never tries to prepare a Windows update from an unpacked or custom location', { skip: process.platform !== 'win32' }, async () => {
  await assert.rejects(prepareWindowsUpdate({
    exePath: 'C:\\example\\WeWorker.exe', env: { LOCALAPPDATA: 'C:\\example', SystemRoot: 'C:\\Windows' },
    version: '1.2.3', installer: 'C:\\example\\fixture.exe',
  }), /default per-user/)
})

test('Windows switcher signals ready and survives the committing parent', { skip: process.platform !== 'win32' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ww handoff & test!-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const transaction = path.join(root, 'transaction')
  const stage = path.join(root, 'stage')
  const resources = path.join(root, 'windows-update')
  for (const dir of [transaction, stage, resources]) await fs.mkdir(dir)
  // Exercise the real launch and commit protocol without touching the installed app.
  await fs.writeFile(path.join(resources, 'switch-preinstalled-update.ps1'), `
param($InstallDirectory, $StageDirectory, $TransactionDirectory, [int]$ParentProcessId, $Version, $Token)
$ErrorActionPreference = 'Stop'
if ($InstallDirectory -cne (Split-Path $TransactionDirectory -Parent)) { throw 'invalid install argument' }
$parent = Get-Process -Id $ParentProcessId
$null = $parent.Handle
[IO.File]::WriteAllText((Join-Path $TransactionDirectory 'helper-pid'), [string]$PID)
[IO.File]::WriteAllText((Join-Path $TransactionDirectory 'helper-ready'), $Token)
try {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while (!$parent.WaitForExit(100)) {
        if (Test-Path -LiteralPath (Join-Path $TransactionDirectory 'cancel')) {
            [IO.File]::WriteAllText((Join-Path $TransactionDirectory 'ack-canceled'), 'yes')
            exit 0
        }
        if ($timer.ElapsedMilliseconds -gt 20000) { throw 'parent-timeout' }
    }
    if ([IO.File]::ReadAllText((Join-Path $TransactionDirectory 'commit')) -cne $Token) { throw 'missing-commit' }
    $result = 'done'
} catch { $result = $_.Exception.Message }
[IO.File]::WriteAllText((Join-Path $TransactionDirectory 'result'), $result)
`)
  const prepared = { install: root, transaction, stage, version: '1.2.3', token: '0'.repeat(32),
    system: path.join(process.env.SystemRoot, 'System32') }
  const moduleURL = new URL('../windows-preinstall.js', import.meta.url).href
  const parent = `
    import { armWindowsActivation } from ${JSON.stringify(moduleURL)}
    import { readFile } from 'node:fs/promises'
    import { join } from 'node:path'
    const prepared = JSON.parse(process.env.WW_HANDOFF_FIXTURE)
    const first = await armWindowsActivation(prepared, prepared.install)
    await first.cancel()
    if (await readFile(join(prepared.transaction, 'ack-canceled'), 'utf8') !== 'yes') throw Error('cancel failed')
    const activation = await armWindowsActivation(prepared, prepared.install)
    await activation.commit()
  `
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', parent], {
    env: { ...process.env, WW_HANDOFF_FIXTURE: JSON.stringify(prepared) }, timeout: 25000, windowsHide: true,
  })
  const result = path.join(transaction, 'result')
  for (let attempt = 0; attempt < 100; attempt++) {
    const text = await fs.readFile(result, 'utf8').catch(() => '')
    if (text) { assert.equal(text, 'done'); return }
    await delay(50)
  }
  const pid = Number(await fs.readFile(path.join(transaction, 'helper-pid'), 'utf8'))
  let alive = true
  try { process.kill(pid, 0) } catch { alive = false }
  assert.fail(`Switcher never acknowledged commit after parent exit: alive=${alive}, files=${await fs.readdir(transaction)}`)
})
