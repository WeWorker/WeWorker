#!/usr/bin/env node
/**
 * 导入 v2 adapter（仓库 adapters/ 目录）到 AdapterHub：确定性打包 → 制品落盘 → 元数据入库。
 * 用法：node tools/import-adapters.js [--source <dir>] [--data-dir <dir>] [--db <file>]
 * 确定性：createAdapt 固定 mtime + 排序条目；同源码同字节。
 */
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAdapt, readAdapterPackage } from '../lib/adapt-package.js'
import { importAdapter, loadOfficialScenarios, openCatalog } from '../server/db.js'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptDir, '..', '..')

function option(name, fallback) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : fallback
}

const sourceDir = path.resolve(option('--source', path.join(repoRoot, 'adapters')))
const dataDir = path.resolve(option('--data-dir', path.join(repoRoot, 'adapterhub', 'data')))
const dbFile = path.resolve(option('--db', path.join(dataDir, 'adapterhub.db')))
mkdirSync(dataDir, { recursive: true })

function listFiles(root, relative = '', out = []) {
  for (const entry of readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const rel = relative ? `${relative}/${entry.name}` : entry.name
    if (entry.isDirectory()) listFiles(root, rel, out)
    else if (entry.isFile()) out.push(rel)
  }
  return out
}

const db = openCatalog(dbFile)
let imported = 0
for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  const adapterRoot = path.join(sourceDir, entry.name)
  const manifestPath = path.join(adapterRoot, 'manifest.json')
  let manifest
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) } catch { continue }
  if (manifest?.schema_version !== 2) continue

  const files = {}
  for (const rel of listFiles(adapterRoot)) files[rel] = readFileSync(path.join(adapterRoot, rel))
  const bytes = createAdapt(files)
  const pkg = readAdapterPackage(bytes) // 打包即校验：不合格直接失败
  if (pkg.manifest.name !== entry.name) throw new Error(`Adapter name/directory mismatch: ${entry.name}`)

  const artifactDir = path.join(dataDir, 'artifacts', 'adapters', pkg.manifest.name)
  mkdirSync(artifactDir, { recursive: true })
  const artifactPath = path.join(artifactDir, `${pkg.manifest.version}.adapt`)
  writeFileSync(artifactPath, bytes)
  if (!statSync(artifactPath).size) throw new Error(`Empty artifact for ${pkg.manifest.name}`)

  importAdapter(db, {
    name: pkg.manifest.name,
    display: pkg.manifest.name,
    description: pkg.manifest.description,
    match: pkg.manifest.match || [],
    version: pkg.manifest.version,
    commands: pkg.manifest.commands,
    manifest: pkg.manifest,
    // 官方推荐场景基线（scenarios.default.json 按 domain 浅合并）优先，回退 manifest 自带 scenarios
    scenarios: loadOfficialScenarios()[pkg.manifest.name] ?? pkg.manifest.scenarios ?? [],
    artifactPath: path.relative(dataDir, artifactPath).replace(/\\/g, '/'),
    artifactSha256: pkg.sha256,
    artifactSize: bytes.length,
  })
  console.log(`imported ${pkg.manifest.name}@${pkg.manifest.version} (${pkg.manifest.commands.length} cmd, ${bytes.length} bytes)`)
  imported += 1
}
console.log(`done: ${imported} adapter(s) imported from ${sourceDir}`)
db.close()
