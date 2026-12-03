#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAdapt, normalizeCommandName, normalizeDomain, sha256 } from '../lib/adapt-package.js'
import { getOrCreateCommandId, getOrCreateSiteId, importSite, openCatalog } from '../server/db.js'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptDir, '..', '..')

function option(name, fallback) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : fallback
}

const sourceDir = path.resolve(option('--source', path.join(repoRoot, 'extension', 'adapters')))
const dataDir = path.resolve(option('--data-dir', path.join(repoRoot, 'adapterhub', 'data')))
const webcli = path.resolve(option('--webcli', path.join(repoRoot, 'webcli', 'index.js')))

function readJson(file, fallback = null) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return fallback }
}

function discoverCatalog() {
  const fakeHome = mkdtempSync(path.join(tmpdir(), 'adapterhub-import-'))
  const emptyToolkit = path.join(fakeHome, 'toolkits')
  mkdirSync(emptyToolkit)
  try {
    const result = spawnSync(process.execPath, [webcli, 'adapter', 'list', '--json'], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, WEWORKER_ADAPTERS_DIR: emptyToolkit },
      maxBuffer: 64 * 1024 * 1024,
    })
    if (result.status !== 0) throw new Error(result.stderr || 'webcli adapter list failed')
    return JSON.parse(result.stdout).filter((adapter) => adapter.adapter_type === 'extension' && adapter.source !== 'user')
  } finally {
    const resolved = path.resolve(fakeHome)
    if (resolved.startsWith(path.resolve(tmpdir()) + path.sep)) rmSync(resolved, { recursive: true, force: true })
  }
}

function listFiles(root, current = root) {
  const result = []
  if (!existsSync(current)) return result
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const absolute = path.join(current, entry.name)
    if (entry.isSymbolicLink()) throw new Error(`Symlink is not allowed: ${absolute}`)
    if (entry.isDirectory()) result.push(...listFiles(root, absolute))
    else if (entry.isFile()) result.push(path.relative(root, absolute).replace(/\\/g, '/'))
  }
  return result.sort()
}

function commandSource(adapterDir, fullName, commandName) {
  const generatedDir = path.join(adapterDir, 'webcli-generated', 'tools')
  for (const relative of listFiles(generatedDir)) {
    if (!relative.endsWith('.js')) continue
    const absolute = path.join(generatedDir, relative)
    const source = readFileSync(absolute)
    if (source.includes(Buffer.from(fullName))) return source
  }
  return Buffer.from(`/* AdapterHub command descriptor for legacy site base. */\nwindow.__weworkerAdapterHubCommand = ${JSON.stringify({ name: fullName, commandName })};\n`)
}

function siteEntry(adapterDir) {
  const file = path.join(adapterDir, 'index.js')
  return existsSync(file) ? readFileSync(file) : Buffer.from('/* Adapter metadata only; no site entry. */\n')
}

function existingSkill(adapterDir, manifest, tools) {
  for (const name of ['SKILL.md', 'SKILL.generated.md']) {
    const file = path.join(adapterDir, name)
    if (existsSync(file)) return readFileSync(file)
  }
  return Buffer.from(`# ${manifest.name || manifest.id}\n\n${manifest.description || ''}\n\n${tools.map((tool) => `- \`${tool.name}\`: ${tool.description || ''}`).join('\n')}\n`)
}

function baseHash(files) {
  const chunks = []
  for (const [name, bytes] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    chunks.push(Buffer.from(name), Buffer.from([0]), Buffer.from(bytes), Buffer.from([0]))
  }
  return sha256(Buffer.concat(chunks))
}

function artifactPath(scope, id, version, digest) {
  const release = String(version).replace(/[^a-zA-Z0-9._-]/g, '_')
  return path.posix.join('artifacts', scope, id, release, `${digest.slice(7)}.adapt`)
}

function writeArtifact(relative, bytes) {
  const target = path.join(dataDir, ...relative.split('/'))
  mkdirSync(path.dirname(target), { recursive: true })
  if (!existsSync(target)) writeFileSync(target, bytes)
  else if (sha256(readFileSync(target)) !== sha256(bytes)) throw new Error(`Immutable artifact changed: ${relative}`)
}

function importAdapter(db, adapter) {
  const adapterDir = path.join(sourceDir, adapter.id)
  const sourceManifest = readJson(path.join(adapterDir, 'manifest.json'), {})
  if (!existsSync(adapterDir) || !statSync(adapterDir).isDirectory()) throw new Error(`Missing built-in Adapter directory: ${adapter.id}`)
  const domain = normalizeDomain(sourceManifest.match?.[0] || adapter.id)
  const siteId = getOrCreateSiteId(db, domain)
  const version = String(sourceManifest.version || '1.0.0')
  const seen = new Set()
  const tools = (adapter.tools || []).map((tool) => {
    const raw = tool.name.startsWith(`${adapter.id}.`) ? tool.name.slice(adapter.id.length + 1) : tool.name.split('.').at(-1)
    const commandName = normalizeCommandName(raw)
    if (seen.has(commandName)) throw new Error(`Duplicate normalized command: ${domain}/${commandName}`)
    seen.add(commandName)
    return {
      hubId: getOrCreateCommandId(db, siteId, commandName),
      commandName,
      fullName: tool.name,
      description: tool.description || '',
      runtime: 'extension',
      parametersSchema: tool.parameters || { type: 'object', properties: {} },
      resultSchema: tool.result_schema || { type: 'object' },
      version,
    }
  })

  const baseFiles = { 'extension/site-entry.js': siteEntry(adapterDir) }
  const supportFiles = Array.isArray(sourceManifest.support_files) ? sourceManifest.support_files : []
  for (const relative of supportFiles) {
    const safe = String(relative).replace(/\\/g, '/')
    const source = path.resolve(adapterDir, relative)
    if (!source.startsWith(`${path.resolve(adapterDir)}${path.sep}`) || !existsSync(source) || !statSync(source).isFile()) continue
    if (safe.includes('/tools/')) continue
    baseFiles[`extension/shared/${path.posix.basename(safe)}`] = readFileSync(source)
  }
  const computedBaseHash = baseHash(baseFiles)
  const runtimes = { extension: { api_version: 1, entry: 'extension/site-entry.js' } }
  const baseManifest = {
    scope: 'base', hub_id: siteId, id: adapter.id, name: sourceManifest.name || adapter.name || adapter.id,
    domain, description: sourceManifest.description || adapter.description || '', version,
    allowed_domains: sourceManifest.match || [domain], runtimes, base_hash: computedBaseHash, tools: [],
  }
  const basePackage = createAdapt({ 'manifest.json': JSON.stringify(baseManifest, null, 2) + '\n', ...baseFiles })
  const baseSha = sha256(basePackage)
  const basePath = artifactPath('base', siteId, version, baseSha)
  writeArtifact(basePath, basePackage)

  const packagedTools = []
  const commandRecords = []
  const commandFiles = {}
  for (const tool of tools) {
    const module = `commands/extension/${tool.commandName}.js`
    const moduleBytes = commandSource(adapterDir, tool.fullName, tool.commandName)
    const artifactHash = sha256(moduleBytes)
    const descriptor = { hub_id: tool.hubId, id: tool.commandName, name: tool.fullName, command_name: tool.commandName,
      description: tool.description, version: tool.version, runtime: 'extension', module, artifact_hash: artifactHash,
      parameters_schema: tool.parametersSchema, result_schema: tool.resultSchema }
    const commandManifest = { scope: 'command', site: { hub_id: siteId, domain, base_hash: computedBaseHash }, command: descriptor }
    const commandPackage = createAdapt({ 'manifest.json': JSON.stringify(commandManifest, null, 2) + '\n', [module]: moduleBytes })
    const commandSha = sha256(commandPackage)
    const commandPath = artifactPath('command', tool.hubId, version, commandSha)
    writeArtifact(commandPath, commandPackage)
    packagedTools.push(descriptor)
    commandFiles[module] = moduleBytes
    commandRecords.push({ ...tool, artifactHash, artifactPath: commandPath, artifactSha256: commandSha,
      artifactSize: commandPackage.length, manifest: commandManifest })
  }

  const siteManifest = { ...baseManifest, scope: 'site', tools: packagedTools }
  const sitePackage = createAdapt({ 'manifest.json': JSON.stringify(siteManifest, null, 2) + '\n', 'SKILL.md': existingSkill(adapterDir, sourceManifest, tools), ...baseFiles, ...commandFiles })
  const siteSha = sha256(sitePackage)
  const sitePath = artifactPath('site', siteId, version, siteSha)
  writeArtifact(sitePath, sitePackage)
  importSite(db, { hubId: siteId, domain, name: siteManifest.name, description: siteManifest.description,
    allowedDomains: siteManifest.allowed_domains, runtimes, version, baseHash: computedBaseHash,
    basePath, baseSha256: baseSha, sitePath, siteSha256: siteSha, siteSize: sitePackage.length, commands: commandRecords })
  return { domain, siteId, commands: commandRecords.length }
}

mkdirSync(dataDir, { recursive: true })
const db = openCatalog(path.join(dataDir, 'adapterhub.db'))
try {
  const catalog = discoverCatalog()
  const results = catalog.map((adapter) => importAdapter(db, adapter))
  const expected = catalog.reduce((sum, adapter) => sum + (adapter.tools?.length || 0), 0)
  const imported = results.reduce((sum, site) => sum + site.commands, 0)
  if (expected !== imported) throw new Error(`Inventory mismatch: expected ${expected}, imported ${imported}`)
  const expectedNames = catalog.flatMap((adapter) => (adapter.tools || []).map((tool) => tool.name)).sort()
  const importedNames = db.prepare('SELECT full_name FROM commands WHERE listed=1 ORDER BY full_name').all().map((row) => row.full_name)
  if (JSON.stringify(expectedNames) !== JSON.stringify(importedNames)) throw new Error('Imported command names do not match the WebCLI built-in catalog')
  process.stdout.write(`${JSON.stringify({ sites: results.length, commands: imported, dataDir }, null, 2)}\n`)
} finally {
  db.close()
}
