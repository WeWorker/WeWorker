import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { constants as fsConstants, createReadStream, createWriteStream } from 'node:fs'
import nodeFs from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { crc32 } from 'node:zlib'
import versionLayout from './version-layout.cjs'

// Electron presents app.asar as a directory. Validate and clean up the physical
// tree without changing process.noAsar for other users of fs in the main process.
const fs = process.versions.electron ? createRequire(import.meta.url)('original-fs').promises : nodeFs

// Electron caches opened archives for the process lifetime. Read the manifest
// with our own short-lived Electron, so Windows can remove or rename the stage.
async function readArchiveManifest(archive) {
  const manifest = path.join(archive, 'package.json')
  if (!process.versions.electron) return nodeFs.readFile(manifest, 'utf8')
  const { stdout } = await promisify(execFile)(process.execPath, [
    '-e', "process.stdout.write(require('node:fs').readFileSync(process.argv[1], 'utf8'))", '--', manifest,
  ], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024, encoding: 'utf8',
  })
  return stdout
}

const SIGNATURE = Buffer.from('377abcaf271c', 'hex')
const HEADER_SIZE = 32
const MAX_PREFIX = 4 * 1024 * 1024
const ROOT_NAME = 'WeWorker'
const PROTOCOL = 'resources/windows-update/protocol.json'
const { assertVersion, classifyRuntime, readPointer } = versionLayout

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
  const runtime = classifyRuntime(install, exePath)
  if (!runtime) throw new Error('Background updates require the default per-user installation')
  return { programs, install, runtime, cache: path.join(local, 'weworker-updater'), system: path.join(system, 'System32') }
}

async function checkPayload(directory, version, readManifest) {
  for (const file of ['WeWorker.exe', 'resources/app.asar', 'resources/app-update.yml', PROTOCOL, 'resources/windows-update/switch-preinstalled-update.ps1']) {
    const target = path.join(directory, file)
    await assertDirectory(path.dirname(target))
    await ordinary(target, 'file')
  }
  const manifest = JSON.parse(await readManifest(path.join(directory, 'resources/app.asar')))
  if (manifest.name !== 'weworker' || manifest.version !== version) throw new Error('Prepared update version does not match download')
}

async function hasEntry(file) {
  try { await fs.lstat(file); return true } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

async function fileDigest(file) {
  const hash = createHash('sha256')
  const handle = await fs.open(file, 'r')
  try {
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk)
    return hash.digest('hex')
  } finally { await handle.close() }
}

// An interrupted update can leave a prepared version behind. Reuse it only if
// it byte-for-byte matches the newly verified download, including extra files.
export async function matchPreparedTree(source, existing) {
  await assertDirectory(source)
  await assertDirectory(existing)
  const names = (await fs.readdir(source)).sort()
  const other = (await fs.readdir(existing)).sort()
  if (names.length !== other.length || names.some((name, i) => name !== other[i])) return false
  for (const name of names) {
    const a = path.join(source, name)
    const b = path.join(existing, name)
    const stat = await fs.lstat(a)
    if (stat.isSymbolicLink()) throw new Error('Linked update entry')
    if (stat.isDirectory()) {
      if (!(await matchPreparedTree(a, b))) return false
    } else {
      if (!stat.isFile() || stat.size !== (await ordinary(b, 'file')).size) return false
      if (await fileDigest(a) !== await fileDigest(b)) return false
    }
  }
  return true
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
  readManifest = readArchiveManifest,
}) {
  assertVersion(version)
  const root = windowsPaths(env, exePath)
  await assertDirectory(root.install)
  await assertDirectory(root.cache)
  const pending = path.join(root.cache, 'pending')
  await assertDirectory(pending)
  if (typeof installer !== 'string' || path.dirname(installer).toLowerCase() !== pending.toLowerCase() || !installer.toLowerCase().endsWith('.exe')) throw new Error('Unexpected update download location')
  const versioned = root.runtime.mode === 'versioned'
  if (versioned && (root.runtime.pointer.pendingToken || root.runtime.pointer.version.toLowerCase() === version.toLowerCase())) {
    throw new Error('Cannot prepare an update while activation is pending or for the running version')
  }
  const versions = path.join(root.install, 'versions')
  const destination = path.join(versions, version)
  const updates = path.join(root.install, 'updater')
  const oldUninstaller = path.join(root.install, 'Uninstall WeWorker.exe')
  if (versioned) {
    await assertDirectory(versions)
    await assertDirectory(root.runtime.runtimeDir)
    await ordinary(path.join(root.install, 'WeWorker.exe'), 'file')
    await fs.mkdir(updates).catch(error => { if (error.code !== 'EEXIST') throw error })
    await assertDirectory(updates)
  } else await ordinary(oldUninstaller, 'file')
  const token = randomBytes(16).toString('hex')
  const transaction = path.join(versioned ? updates : root.cache, `activate-${token}`)
  const stage = versioned ? path.join(versions, `.staging-${token}`) : path.join(root.programs, `.weworker-stage-${token}`)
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
    if (!versioned) await checkPayload(stage, version, readManifest)
    const incoming = readPointer(stage)
    if (incoming) {
      if (incoming.version !== version || incoming.previousVersion != null || incoming.pendingToken != null) throw new Error('Invalid update package pointer')
      await checkPayload(path.dirname(incoming.runtimePath), version, readManifest)
    }
    if (versioned && !incoming) throw new Error('A versioned installation requires a versioned update package')
    if (!versioned) await fs.copyFile(oldUninstaller, path.join(stage, 'Uninstall WeWorker.exe'), fsConstants.COPYFILE_EXCL)
    await fs.unlink(archive)
    if (versioned) {
      const from = path.dirname(incoming.runtimePath)
      const current = readPointer(root.install)
      if (!current || current.pendingToken || current.version !== root.runtime.pointer.version) throw new Error('Installed version changed')
      if (await hasEntry(destination)) {
        if (!(await matchPreparedTree(from, destination))) throw new Error('Prepared version does not match update')
      } else await fs.rename(from, destination)
      await remove(stage)
    }
    return { ...root, token, stage, transaction, version, versioned,
      ...(versioned && { stage: destination, currentVersion: root.runtime.pointer.version }) }
  } catch (error) {
    await Promise.all([stageCreated ? remove(stage) : null, remove(transaction)])
    throw error
  }
}

export async function armWindowsActivation(prepared, resourcesPath = process.resourcesPath) {
  const { install, stage, transaction, version, token } = prepared
  await assertDirectory(stage)
  await assertDirectory(transaction)
  const ready = path.join(transaction, 'helper-ready')
  const canceled = path.join(transaction, 'cancel')
  for (const marker of [ready, canceled]) {
    await fs.unlink(marker).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
  const child = prepared.versioned ? spawn(path.join(install, 'WeWorker.exe'), [
    '--activate-version', token, String(process.pid), prepared.currentVersion, version,
  ], { cwd: transaction, detached: true, stdio: 'ignore' })
    : await launchLegacySwitcher(prepared, resourcesPath)
  return waitForActivation(child, transaction, token, ready, canceled)
}

async function launchLegacySwitcher(prepared, resourcesPath) {
  const { install, stage, transaction, version, token, system } = prepared
  const helper = path.join(transaction, 'switch.ps1')
  await fs.unlink(helper).catch(error => { if (error.code !== 'ENOENT') throw error })
  await fs.copyFile(path.join(resourcesPath, 'windows-update', 'switch-preinstalled-update.ps1'), helper, fsConstants.COPYFILE_EXCL)
  await ordinary(helper, 'file')
  // Directly detached Windows PowerShell can exit before executing -File.
  // Detach the command host instead, so its foreground PowerShell survives
  // Electron's exit. Only a fixed command is parsed; no paths in shell source.
  const args = { WW_PS: path.join(system, 'WindowsPowerShell/v1.0/powershell.exe'),
    WW_INSTALL: install, WW_STAGE: stage, WW_TX: transaction, WW_PARENT: String(process.pid),
    WW_VERSION: version, WW_TOKEN: token }
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (Object.hasOwn(args, key.toUpperCase())) delete env[key]
  }
  for (const value of Object.values(args)) {
    if (typeof value !== 'string' || /["\r\n\0]/.test(value)) throw new Error('Invalid switch argument')
  }
  Object.assign(env, args)
  const command = '"%WW_PS%" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\\switch.ps1 ' +
    '-InstallDirectory "%WW_INSTALL%" -StageDirectory "%WW_STAGE%" -TransactionDirectory "%WW_TX%" ' +
    '-ParentProcessId "%WW_PARENT%" -Version "%WW_VERSION%" -Token "%WW_TOKEN%"'
  return spawn(path.join(system, 'cmd.exe'), ['/d', '/v:off', '/s', '/c', `"${command}"`], {
    cwd: transaction, env, windowsVerbatimArguments: true, windowsHide: true, detached: true, stdio: 'ignore',
  })
}

async function waitForActivation(child, transaction, token, ready, canceled) {
  let finished = false
  child.once('exit', () => { finished = true })
  child.once('error', () => { finished = true })
  const cancel = async () => {
    if (!finished) {
      const exited = new Promise(resolve => child.once('exit', resolve))
      // Killing only cmd would orphan PowerShell and leave its mutex held.
      await fs.writeFile(canceled, token, { flag: 'wx' }).catch(() => {})
      await Promise.race([exited, delay(3000, undefined, { ref: false })])
      if (!finished) child.unref()
    }
    if (finished) {
      await fs.unlink(ready).catch(() => {})
      await fs.unlink(canceled).catch(() => {})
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
    throw new Error(`Update switcher did not become ready (${finished ? `exit=${child.exitCode}` : 'timeout'})`)
  } catch (error) {
    await cancel()
    throw error
  }
}
