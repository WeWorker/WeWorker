import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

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
  const expectedExe = path.join(installedDir, 'WeWorker.exe')
  if (!samePath(execPath, expectedExe)) return null
  const root = path.join(localAppData, 'weworker-updater')
  const transaction = path.join(root, `activate-${token}`)
  const protocol = path.join(installedDir, 'resources', 'windows-update', 'protocol.json')
  const matchesToken = (name) => {
    const file = path.join(transaction, name)
    return isLocalPath(file, false) && fs.statSync(file).size === token.length
      && fs.readFileSync(file, 'utf8') === token
  }
  const validate = () => {
    try {
      return isLocalPath(expectedExe, false) && isLocalPath(root, true) && isLocalPath(transaction, true)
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
