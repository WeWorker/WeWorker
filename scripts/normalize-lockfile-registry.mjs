import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

// Only the public fflate tarball needs a mirror in historical lockfiles.
const PUBLIC_MIRROR = 'https://registry.npmmirror.com'

export function normalizeLockfileRegistry(files) {
  const changed = []
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
    const lock = JSON.parse(source)
    let modified = false
    for (const [name, entry] of Object.entries(lock.packages ?? {})) {
      if (!/(?:^|\/)node_modules\/fflate$/.test(name) || !entry.resolved?.startsWith('http://')) continue
      const url = new URL(entry.resolved)
      const tarball = `/fflate/-/fflate-${entry.version}.tgz`
      if (url.pathname !== tarball || url.search || url.hash || url.username || url.password) continue
      entry.resolved = PUBLIC_MIRROR + tarball
      modified = true
    }
    if (modified) {
      fs.writeFileSync(file, JSON.stringify(lock, null, 2) + '\n')
      changed.push(file)
    }
  }
  return changed
}

function main(argv) {
  const changed = normalizeLockfileRegistry(argv)
  for (const file of changed) console.log(`normalized: ${file}`)
  console.log(`normalized ${changed.length} lockfile(s)`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2))
