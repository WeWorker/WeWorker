import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import versionLayout from './version-layout.cjs'

const ARGUMENT = '--weworker-update-token='
const TOKEN = /^[0-9a-f]{32}$/

const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()

function isLocalPath(file, directory) {
  const stat = fs.lstatSync(file)
  return !stat.isSymbolicLink() && (directory ? stat.isDirectory() : stat.isFile())
    && samePath(fs.realpathSync.native(file), file)
}

/** Only a packaged Windows instance started at the installed path can commit an update. */
export function getUpdateBootConfirmation({
  packaged, platform = process.platform, execPath = process.execPath,
  localAppData = process.env.LOCALAPPDATA, argv = process.argv,
} = {}) {
  if (!packaged || platform !== 'win32' || !localAppData || !path.isAbsolute(localAppData)) return null
  const args = argv.filter(arg => arg.startsWith(ARGUMENT))
  if (args.length !== 1) return null
  const token = args[0].slice(ARGUMENT.length)
  if (!TOKEN.test(token)) return null

  const installedDir = path.join(localAppData, 'Programs', 'WeWorker')
  const runtimeForToken = () => {
    const runtime = versionLayout.classifyRuntime(installedDir, execPath)
    if (!runtime) return null
    if (runtime.mode === 'legacy') return { runtime, nativeSwitch: false }
    if (runtime.pointer.pendingToken === token) return { runtime, nativeSwitch: true }
    // A bridge package can be started by the old, flat-layout switcher.
    return runtime.pointer.pendingToken == null && runtime.pointer.previousVersion == null
      ? { runtime, nativeSwitch: false } : null
  }
  let candidate
  try { candidate = runtimeForToken() } catch { return null }
  if (!candidate) return null
  const root = candidate.nativeSwitch ? path.join(installedDir, 'updater') : path.join(localAppData, 'weworker-updater')
  const transaction = path.join(root, `activate-${token}`)
  const protocol = path.join(candidate.runtime.runtimeDir, 'resources', 'windows-update', 'protocol.json')
  const matchesToken = (name) => {
    const file = path.join(transaction, name)
    return isLocalPath(file, false) && fs.statSync(file).size === token.length
      && fs.readFileSync(file, 'utf8') === token
  }
  const validate = () => {
    try {
      const current = runtimeForToken()
      return current?.nativeSwitch === candidate.nativeSwitch && current.runtime.runtimeDir === candidate.runtime.runtimeDir
        && isLocalPath(execPath, false) && isLocalPath(root, true) && isLocalPath(transaction, true)
        && matchesToken('helper-ready') && matchesToken('commit')
        && isLocalPath(protocol, false) && fs.statSync(protocol).size <= 512
        && JSON.parse(fs.readFileSync(protocol, 'utf8')).version === 1
    } catch { return false }
  }
  if (!validate()) return null

  return () => {
    if (!validate()) return false
    // Never replace an existing marker (including a link) or create directories.
    try {
      fs.writeFileSync(path.join(transaction, 'healthy'), token, { flag: 'wx' })
      return true
    } catch { return false }
  }
}

/** Wait for the application shell, without making this check part of normal startup. */
export async function confirmHealthyUpdate({
  confirm, isReady, signal, timeoutMs = 30_000, pollMs = 200, now = () => performance.now(), sleep = delay,
}) {
  const deadline = now() + timeoutMs
  while (!signal?.aborted && now() < deadline) {
    if (await isReady()) {
      return !signal?.aborted && now() < deadline && confirm()
    }
    await sleep(pollMs)
  }
  return false
}
