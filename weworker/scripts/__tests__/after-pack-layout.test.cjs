const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')

const appRoot = path.resolve(__dirname, '../..')
const source = fs.readFileSync(path.join(appRoot, 'scripts/after-pack.cjs'), 'utf8')
const stopSource = fs.readFileSync(path.join(appRoot, 'scripts/stop-installed-app.ps1'), 'utf8')

test('Windows afterPack emits the legacy bridge layout without copying the full payload', () => {
  assert.match(source, /path\.join\(appOutDir, 'versions', version\)/)
  assert.match(source, /renameSync\(generatedRuntime, path\.join\(versionRoot, 'WeWorker\.exe'\)\)/)
  assert.match(source, /schemaVersion: 1, version, directory: `versions\/\$\{version\}`, previousVersion: null/)
  assert.match(source, /\/target:winexe/)
  assert.match(source, /\/langversion:5/)
  assert.match(source, /\/r:System\.Web\.Extensions\.dll/)
  assert.match(source, /\/r:System\.Windows\.Forms\.dll/)
  assert.match(source, /win32icon/)
  for (const relative of ['app.asar', 'app-update.yml', 'windows-update/protocol.json', 'windows-update/switch-preinstalled-update.ps1']) {
    assert.match(source, new RegExp(`['"]${relative.replaceAll('.', '\\.') }['"]`))
  }
  assert.doesNotMatch(source, /cpSync\([^\n]+recursive:\s*true/)
})

test('launcher embeds a 256px splash icon instead of only the small associated icon', () => {
  const icon = fs.readFileSync(path.join(appRoot, 'asset/icon-256.png'))
  assert.equal(icon.readUInt32BE(16), 256)
  assert.equal(icon.readUInt32BE(20), 256)
  assert.equal(icon.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.match(source, /asset['"], ['"]icon-256\.png/)
  assert.match(source, /\/resource:.*WeWorkerSplash\.png/)
  const launcher = fs.readFileSync(path.join(appRoot, 'scripts/bootstrap/WeWorkerLauncher.cs'), 'utf8')
  assert.match(launcher, /GetManifestResourceStream\("WeWorkerSplash\.png"\)/)
  assert.match(launcher, /InterpolationMode\.HighQualityBicubic/)
})

test('installer shutdown includes versioned runtime processes', () => {
  assert.match(stopSource, /versionsPrefix/)
  assert.match(stopSource, /StartsWith\(\$versionsPrefix, \[StringComparison\]::OrdinalIgnoreCase\)/)
})
