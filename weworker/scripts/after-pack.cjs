const { execFileSync } = require('child_process')
const path = require('path')
const { validatePackagedClaude } = require('./validate-claude-native.cjs')
const { validatePackagedNode } = require('./prepare-node-runtime.cjs')
const { configureSharedPlaywrightNode } = require('./shared-playwright-node.cjs')
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')

function buildAdHocSignCommands(appPath) {
  return [
    ['--force', '--deep', '--sign', '-', appPath],
    ['--verify', '--deep', '--strict', '--verbose=4', appPath],
  ]
}

function installVersionedBootstrap(appOutDir, version, projectDir = null) {
  require('../electron/version-layout.cjs').assertVersion(version)
  const versionRoot = path.join(appOutDir, 'versions', version)
  if (fs.existsSync(path.join(appOutDir, 'versions')) || fs.existsSync(path.join(appOutDir, 'current.json'))) {
    throw new Error('Expected a fresh, flat Windows build directory')
  }
  fs.mkdirSync(versionRoot, { recursive: true })
  const entries = fs.readdirSync(appOutDir, { withFileTypes: true })
    .filter(entry => entry.name !== 'versions' && entry.name !== 'current.json' && entry.name !== 'WeWorker.exe' && entry.name !== 'Uninstall WeWorker.exe')
  const generatedRuntime = path.join(appOutDir, 'WeWorker.exe')
  if (!fs.existsSync(generatedRuntime)) throw new Error('Packaged WeWorker.exe is missing')
  fs.renameSync(generatedRuntime, path.join(versionRoot, 'WeWorker.exe'))
  for (const entry of entries) fs.renameSync(path.join(appOutDir, entry.name), path.join(versionRoot, entry.name))
  fs.writeFileSync(path.join(appOutDir, 'current.json'), `${JSON.stringify({ schemaVersion: 1, version, directory: `versions/${version}`, previousVersion: null }, null, 2)}\n`)
  const sources = fs.readdirSync(path.join(__dirname, 'bootstrap'))
    .filter(name => name.toLowerCase().endsWith('.cs'))
    .sort()
    .map(name => path.join(__dirname, 'bootstrap', name))
  if (sources.length === 0) throw new Error('C# bootstrap sources are missing')
  const launcher = path.join(appOutDir, 'WeWorker.exe')
  const csc = [path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'), path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET/Framework/v4.0.30319/csc.exe')].find(fs.existsSync)
  if (!csc) throw new Error('Windows C# compiler is required to build the version bootstrap')
  // In normal electron-builder output projectDir is provided by the caller; the
  // icon is passed explicitly there so the small launcher retains product identity.
  // The splash uses a 256px PNG resource instead of the 32px associated-icon
  // frame, avoiding blur when the launcher is rendered at higher DPI.
  const icon = projectDir ? path.join(projectDir, 'asset', 'icon.ico') : null
  const splashIcon = projectDir ? path.join(projectDir, 'asset', 'icon-256.png') : null
  const resourcesPath = path.join(versionRoot, 'resources')
  const result = spawnSync(csc, [
    '/nologo', '/target:winexe', '/langversion:5', '/codepage:65001', '/optimize+',
    '/r:System.Web.Extensions.dll', '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll',
    ...(icon && fs.existsSync(icon) ? [`/win32icon:${icon}`] : []),
    ...(splashIcon && fs.existsSync(splashIcon) ? [`/resource:${splashIcon},WeWorkerSplash.png`] : []),
    `/out:${launcher}`, ...sources,
  ], { stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`Bootstrap compiler exited with ${result.status}`)

  // The old preinstall verifier looks only at resources/ beneath the install
  // root. Keep a deliberately small compatibility surface; the complete app
  // resources remain in versions/<version>/resources and are not duplicated.
  const rootResources = path.join(appOutDir, 'resources')
  fs.mkdirSync(path.join(rootResources, 'windows-update'), { recursive: true })
  for (const relative of [
    'app.asar',
    'app-update.yml',
    'windows-update/protocol.json',
    'windows-update/switch-preinstalled-update.ps1',
  ]) {
    const source = path.join(resourcesPath, relative)
    if (!fs.existsSync(source)) throw new Error(`Packaged compatibility resource is missing: ${relative}`)
    fs.copyFileSync(source, path.join(rootResources, relative))
  }
}

function afterPack(context, run = execFileSync, validate = validatePackagedClaude, validateNode = validatePackagedNode, configureNode = configureSharedPlaywrightNode) {
  const arch = typeof context.arch === 'string'
    ? context.arch : { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' }[context.arch]
  const resourcesPath = context.electronPlatformName === 'darwin'
    ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : path.join(context.appOutDir, 'resources')
  validate(resourcesPath, context.electronPlatformName, arch)
  validateNode(resourcesPath, context.electronPlatformName, arch)
  configureNode(resourcesPath, context.electronPlatformName, arch)
  if (context.electronPlatformName === 'win32') {
    // Unit callers may provide only the validation surface; electron-builder
    // always creates the executable before afterPack, so skip layout synthesis
    // only when the fixture output directory is absent.
    if (fs.existsSync(context.appOutDir) && context.packager.projectDir) {
      const packageJson = JSON.parse(require('node:fs').readFileSync(path.join(context.packager.projectDir, 'package.json'), 'utf8'))
      installVersionedBootstrap(context.appOutDir, packageJson.version, context.packager.projectDir)
    }
  }
  if (context.electronPlatformName !== 'darwin') return

  const appPath = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
  )
  for (const args of buildAdHocSignCommands(appPath)) {
    run('/usr/bin/codesign', args, { stdio: 'inherit' })
  }
}

module.exports = afterPack
module.exports.buildAdHocSignCommands = buildAdHocSignCommands
module.exports.installVersionedBootstrap = installVersionedBootstrap
