'use strict'

const fs = process.versions.electron ? require('original-fs') : require('node:fs')
const path = require('node:path')

const POINTER_SCHEMA = 1
const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/

function assertVersion(version) {
  if (typeof version !== 'string' || version.length > 80 || !VERSION_RE.test(version)) throw new Error('Invalid runtime version')
  return version
}

function getLayout(root) {
  const installRoot = path.resolve(root)
  return {
    root: installRoot,
    versions: path.join(installRoot, 'versions'),
    current: path.join(installRoot, 'current.json'),
    runtimeName: 'WeWorker.exe',
  }
}

function readPointer(root) {
  const layout = getLayout(root)
  let stat
  try { stat = fs.lstatSync(layout.current) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error('Invalid runtime pointer file')
  const pointer = JSON.parse(fs.readFileSync(layout.current, 'utf8').replace(/^\uFEFF/, ''))
  if (pointer?.schemaVersion !== POINTER_SCHEMA) throw new Error('Unsupported runtime pointer')
  const version = assertVersion(pointer.version)
  const expected = `versions/${version}`
  if (pointer.directory !== expected) throw new Error('Runtime pointer directory mismatch')
  if (pointer.previousVersion != null && assertVersion(pointer.previousVersion).toLowerCase() === version.toLowerCase()) throw new Error('Previous runtime matches current')
  if (pointer.pendingToken != null && (typeof pointer.pendingToken !== 'string' || !/^[0-9a-f]{32}$/.test(pointer.pendingToken) || !pointer.previousVersion)) throw new Error('Invalid pending runtime')
  return { ...pointer, version, directory: expected, runtimePath: path.join(layout.root, expected, layout.runtimeName) }
}

// Paths and the pointer, not inherited launcher environment, identify an install.
function classifyRuntime(root, exePath) {
  if (typeof exePath !== 'string' || !path.isAbsolute(exePath)) return null
  const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
  const layout = getLayout(root)
  if (same(exePath, path.join(root, layout.runtimeName))) return { mode: 'legacy', runtimeDir: layout.root }
  const pointer = readPointer(root)
  if (!pointer || !same(exePath, pointer.runtimePath)) return null
  return { mode: 'versioned', pointer, runtimeDir: path.dirname(pointer.runtimePath) }
}

function resolveLauncher(exePath, platform = process.platform) {
  if (platform !== 'win32' || typeof exePath !== 'string' || !path.isAbsolute(exePath)) return exePath
  const versionDir = path.dirname(exePath)
  const versions = path.dirname(versionDir)
  if (path.basename(versions).toLowerCase() !== 'versions') return exePath
  const install = path.dirname(versions)
  try {
    const runtime = classifyRuntime(install, exePath)
    const launcher = path.join(install, 'WeWorker.exe')
    if (runtime?.mode !== 'versioned' || !fs.lstatSync(launcher).isFile()) return exePath
    return launcher
  } catch { return exePath }
}

module.exports = { POINTER_SCHEMA, VERSION_RE, assertVersion, getLayout, readPointer, classifyRuntime, resolveLauncher }
