import assert from 'node:assert/strict'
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
