import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

test('packages the deployment into a separate output directory with spaces', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'adapterhub-pack-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of ['tools', 'dist', 'server', 'lib', 'deploy', 'data/artifacts', 'node_modules/fflate']) {
    mkdirSync(path.join(root, dir), { recursive: true })
  }
  const script = path.join(root, 'tools/package-deploy.js')
  cpSync(new URL('../tools/package-deploy.js', import.meta.url), script)
  writeFileSync(path.join(root, 'package.json'), '{"type":"module"}')
  writeFileSync(path.join(root, 'package-lock.json'), '{}')
  writeFileSync(path.join(root, 'dist/index.html'), '<title>Example</title>')
  writeFileSync(path.join(root, 'deploy/start.sh'), '#!/bin/sh\n')
  new DatabaseSync(path.join(root, 'data/adapterhub.db')).close()

  const output = path.join(root, 'output directory', 'example package.tar.gz')
  const receipt = JSON.parse(execFileSync(process.execPath, [script, '--output', output], { encoding: 'utf8' }))
  assert.equal(receipt.output, output)
  const members = execFileSync('tar', ['-tzf', './' + path.basename(output)], { cwd: path.dirname(output), encoding: 'utf8' }).split(/\r?\n/)
  assert.ok(members.includes('weworker-adapterhub/deploy/start.sh'))
  assert.ok(members.includes('weworker-adapterhub/data/adapterhub.db'))
})
