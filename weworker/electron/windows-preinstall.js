import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { constants as fsConstants, createReadStream, createWriteStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { crc32 } from 'node:zlib'

const SIGNATURE = Buffer.from('377abcaf271c', 'hex')
const HEADER_SIZE = 32
const MAX_PREFIX = 4 * 1024 * 1024
const ROOT_NAME = 'WeWorker'
const PROTOCOL = 'resources/windows-update/protocol.json'
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/

// Our x64 NSIS target stores a single uncompressed embedded app-64.7z.
// Read its 7z start header; never execute the downloaded NSIS installer.
export function findEmbeddedArchive(prefix, size) {
  if (prefix.length < HEADER_SIZE || prefix.readUInt16LE(0) !== 0x5a4d) throw new Error('Expected a Windows installer')
  const candidates = []
  for (let offset = prefix.indexOf(SIGNATURE); offset !== -1; offset = prefix.indexOf(SIGNATURE, offset + 1)) {
    if (offset + HEADER_SIZE > prefix.length) break
    const header = prefix.subarray(offset, offset + HEADER_SIZE)
    if (header[6] !== 0 || crc32(header.subarray(12)) !== header.readUInt32LE(8)) continue
    const nextSize = header.readBigUInt64LE(20)
    const end = BigInt(offset + HEADER_SIZE) + header.readBigUInt64LE(12) + nextSize
    if (nextSize > 0n && end <= BigInt(size)) candidates.push({ start: offset, end: Number(end) - 1 })
  }
  if (candidates.length !== 1) throw new Error('Unsupported or ambiguous Windows update archive')
  return candidates[0]
}

async function ordinary(file, kind) {
  const stat = await fs.lstat(file)
  if (stat.isSymbolicLink() || !(kind === 'directory' ? stat.isDirectory() : stat.isFile())) throw new Error('Invalid update path')
  return stat
}

async function assertDirectory(directory) {
  await ordinary(directory, 'directory')
  if ((await fs.realpath(directory)).toLowerCase() !== path.resolve(directory).toLowerCase()) throw new Error('Linked update directory')
}

function windowsPaths(env, exePath) {
  const local = env.LOCALAPPDATA
  const system = env.SystemRoot
  const localPath = value => typeof value === 'string' && /^[A-Za-z]:\\/.test(value) && !/["*?%\r\n]/.test(value)
  if (!localPath(local) || !localPath(system)) throw new Error('Windows update paths unavailable')
  const programs = path.join(local, 'Programs')
  const install = path.join(programs, ROOT_NAME)
  if (path.join(install, 'WeWorker.exe').toLowerCase() !== exePath.toLowerCase()) {
    throw new Error('Background updates require the default per-user installation')
  }
  return { programs, install, cache: path.join(local, 'weworker-updater'), system: path.join(system, 'System32') }
}

function runTool(file, args, { cwd, capture = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, windowsHide: true, stdio: ['ignore', capture ? 'pipe' : 'ignore', 'ignore'], timeout: 15 * 60_000 })
    let output = ''
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', chunk => {
      output += chunk
      if (output.length > 4096) child.kill()
    })
    child.once('error', reject)
    child.once('close', code => code === 0 && output.length <= 4096 ? resolve(output) : reject(new Error('Windows update extraction failed')))
  })
}

// Do not recursively remove reparse targets. Node's fs.rm removes links, not their targets.
const remove = file => fs.rm(file, { recursive: true, force: true }).catch(() => {})

export async function prepareWindowsUpdate({ installer, version, onProgress, env = process.env, exePath = process.execPath,
  readManifest = archive => fs.readFile(path.join(archive, 'package.json'), 'utf8'),
}) {
  if (typeof version !== 'string' || version.length > 80 || !VERSION.test(version)) throw new Error('Invalid update version')
  const root = windowsPaths(env, exePath)
  await assertDirectory(root.install)
  await assertDirectory(root.cache)
  const pending = path.join(root.cache, 'pending')
  await assertDirectory(pending)
  if (typeof installer !== 'string' || path.dirname(installer).toLowerCase() !== pending.toLowerCase() || !installer.toLowerCase().endsWith('.exe')) throw new Error('Unexpected update download location')
  const oldUninstaller = path.join(root.install, 'Uninstall WeWorker.exe')
  await ordinary(oldUninstaller, 'file')
  const token = randomBytes(16).toString('hex')
  const transaction = path.join(root.cache, `activate-${token}`)
  const stage = path.join(root.programs, `.weworker-stage-${token}`)
  const archive = path.join(transaction, 'app.7z')
  const tar = path.join(root.system, 'tar.exe')
  await fs.mkdir(transaction)
  let stageCreated = false
  try {
    const stat = await ordinary(installer, 'file')
    const file = await fs.open(installer, 'r')
    try {
      const opened = await file.stat()
      if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size !== stat.size) throw new Error('The downloaded installer changed')
      const prefix = Buffer.alloc(Math.min(MAX_PREFIX, stat.size))
      const { bytesRead } = await file.read(prefix, 0, prefix.length, 0)
      const range = findEmbeddedArchive(prefix.subarray(0, bytesRead), stat.size)
      await pipeline(createReadStream(installer, { fd: file.fd, autoClose: false, ...range }), createWriteStream(archive, { flags: 'wx' }))
    } finally { await file.close() }
    onProgress(89)
    const marker = JSON.parse(await runTool(tar, ['-xOf', archive, PROTOCOL], { capture: true }))
    if (marker.version !== 1) throw new Error('This release does not support background preparation')
    await fs.mkdir(stage)
    stageCreated = true
    await runTool(tar, ['-xf', archive, '-C', stage])
    onProgress(98)
    for (const file of ['WeWorker.exe', 'resources/app.asar', 'resources/app-update.yml', PROTOCOL, 'resources/windows-update/switch-preinstalled-update.ps1']) {
      const target = path.join(stage, file)
      await assertDirectory(path.dirname(target))
      await ordinary(target, 'file')
    }
    // Electron's fs reads ASAR contents. Never accept a different release.
    const manifest = JSON.parse(await readManifest(path.join(stage, 'resources/app.asar')))
    if (manifest.name !== 'weworker' || manifest.version !== version) throw new Error('Prepared update version does not match download')
    // Keep the existing per-user uninstaller and shortcuts, whose canonical paths do not change.
    await fs.copyFile(oldUninstaller, path.join(stage, 'Uninstall WeWorker.exe'), fsConstants.COPYFILE_EXCL)
    await fs.unlink(archive)
    return { ...root, token, stage, transaction, version }
  } catch (error) {
    await Promise.all([stageCreated ? remove(stage) : null, remove(transaction)])
    throw error
  }
}

export async function armWindowsActivation(prepared, resourcesPath = process.resourcesPath) {
  const { install, stage, transaction, version, token, system } = prepared
  await assertDirectory(stage)
  await assertDirectory(transaction)
  const helper = path.join(transaction, 'switch.ps1')
  await fs.unlink(helper).catch(error => { if (error.code !== 'ENOENT') throw error })
  await fs.copyFile(path.join(resourcesPath, 'windows-update', 'switch-preinstalled-update.ps1'), helper, fsConstants.COPYFILE_EXCL)
  await ordinary(helper, 'file')
  const child = spawn(path.join(system, 'WindowsPowerShell/v1.0/powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper,
    '-InstallDirectory', install, '-StageDirectory', stage, '-TransactionDirectory', transaction,
    '-ParentProcessId', String(process.pid), '-Version', version, '-Token', token,
  ], { cwd: transaction, windowsHide: true, detached: true, stdio: 'ignore' })
  let finished = false
  child.once('exit', () => { finished = true })
  child.once('error', () => { finished = true })
  const ready = path.join(transaction, 'helper-ready')
  const cancel = async () => {
    if (!finished) {
      const exited = new Promise(resolve => child.once('exit', resolve))
      child.kill()
      await Promise.race([exited, delay(2000)])
    }
    if (finished) {
      await fs.unlink(ready).catch(() => {})
      await fs.unlink(path.join(transaction, 'result')).catch(() => {})
    }
  }
  try {
    for (let i = 0; i < 150 && !finished; i++) {
      if (await fs.readFile(ready, 'utf8').catch(() => '') === token && !finished) {
        return {
          cancel,
          async commit() {
            if (finished || await fs.readFile(ready, 'utf8') !== token) throw new Error('Update switcher stopped')
            await fs.writeFile(path.join(transaction, 'commit'), token, { flag: 'wx' })
            child.unref()
          },
        }
      }
      await delay(100)
    }
    throw new Error('Update switcher did not become ready')
  } catch (error) {
    await cancel()
    throw error
  }
}
