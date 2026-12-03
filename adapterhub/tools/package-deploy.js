#!/usr/bin/env node
import { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(scriptDir, '..')

function option(name, fallback) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : fallback
}

function required(relative) {
  const file = path.join(projectRoot, relative)
  if (!existsSync(file)) throw new Error(`Missing deployment input: ${relative}`)
  return file
}

function copyTree(relative, targetRoot) {
  const source = required(relative)
  cpSync(source, path.join(targetRoot, relative), { recursive: true, dereference: true })
}

function checkpointDatabase(file) {
  const db = new DatabaseSync(file)
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } finally { db.close() }
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

const dataDir = required('data')
const dbFile = required(path.join('data', 'adapterhub.db'))
const output = path.resolve(option('--output', path.join(projectRoot, '..', `adapterhub-deploy-linux-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.tar.gz`)))
const stage = mkdtempSync(path.join(tmpdir(), 'adapterhub-deploy-'))
const bundleRoot = path.join(stage, 'weworker-adapterhub')

try {
  required(path.join('dist', 'index.html'))
  required(path.join('data', 'artifacts'))
  checkpointDatabase(dbFile)

  for (const relative of ['dist', 'server', 'lib', 'deploy']) copyTree(relative, bundleRoot)
  copyTree(path.join('node_modules', 'fflate'), bundleRoot)
  for (const relative of ['package.json', 'package-lock.json']) {
    mkdirSync(bundleRoot, { recursive: true })
    cpSync(required(relative), path.join(bundleRoot, relative))
  }
  mkdirSync(path.join(bundleRoot, 'data'), { recursive: true })
  cpSync(dbFile, path.join(bundleRoot, 'data', 'adapterhub.db'))
  cpSync(dataDir + path.sep + 'artifacts', path.join(bundleRoot, 'data', 'artifacts'), { recursive: true, dereference: true })

  const manifest = {
    package: 'weworker-adapterhub',
    generated_at: new Date().toISOString(),
    node: '>=22',
    data: { sqlite: 'data/adapterhub.db', artifacts: 'data/artifacts/' },
    web: 'dist/',
    server: 'server/index.js',
  }
  writeFileSync(path.join(bundleRoot, 'DEPLOYMENT.json'), `${JSON.stringify(manifest, null, 2)}\n`)

  mkdirSync(path.dirname(output), { recursive: true })
  // A relative archive name avoids GNU tar's host:path syntax on Windows.
  const archive = spawnSync('tar', ['-czf', './' + path.basename(output), '-C', stage, 'weworker-adapterhub'], {
    cwd: path.dirname(output), stdio: 'inherit', shell: false,
  })
  if (archive.error || archive.status !== 0) throw new Error(`tar failed (${archive.error?.message || archive.status})`)
  console.log(JSON.stringify({ output, bytes: statSync(output).size, sha256: sha256(output) }, null, 2))
} finally {
  rmSync(stage, { recursive: true, force: true })
}
