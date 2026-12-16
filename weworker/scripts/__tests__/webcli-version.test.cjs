const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const { spawnSync } = require('node:child_process')
const esbuild = require('esbuild')

test('bundled CLI reports the source CLI version from another cwd', async () => {
  const repo = path.resolve(__dirname, '../../..')
  const version = JSON.parse(fs.readFileSync(path.join(repo, 'webcli/package.json'))).version
  const scriptFile = path.join(__dirname, '../bundle-webcli.cjs')
  const script = fs.readFileSync(scriptFile, 'utf8')
  const scriptRequire = createRequire(scriptFile)
  let options
  const captured = new Error('build configuration captured')
  // The bundler builds the browser host first. Stop before copying package assets.
  await assert.rejects(vm.runInNewContext(script, {
    __dirname: path.dirname(scriptFile), process: { env: {}, execPath: process.execPath },
    console: { error(error) { throw error } },
    require(name) {
      if (name === 'esbuild') return { async build(value) {
        if (path.basename(value.outfile) === 'browser-host.mjs') return
        assert.equal(path.basename(value.outfile), 'webcli.cjs')
        assert.equal(value.entryPoints[0], path.join(repo, 'webcli/index.js'))
        options = value
        throw captured
      } }
      if (name === 'fs') return { ...fs, existsSync: () => false }
      if (name === 'node:child_process') return { execFileSync() {} }
      return scriptRequire(name)
    },
  }), error => error === captured)
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'webcli-version-'))
  await esbuild.build({ ...options, outfile: path.join(output, 'webcli.cjs') })
  for (const args of [[path.join(repo, 'webcli/index.js'), '--version'], [path.join(output, 'webcli.cjs'), '--version']]) {
    const result = spawnSync(process.execPath, args, { cwd: os.tmpdir(), encoding: 'utf8', windowsHide: true })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), `webcli ${version}`)
  }
})
