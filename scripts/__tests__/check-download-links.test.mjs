import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { validateDownloadLinks } from '../check-download-links.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

const FILES = [
  'weworker/package.json',
  'officialWeb/package.json',
  'officialWeb/src/lib/downloadConfig.js',
  'officialWeb/src/lib/siteConfig.js',
  'officialWeb/public/downloads/README.md',
  'README.md',
  'README_CN.md',
]

// A copy of just the files the check reads, so each test can break one thing.
function fixture(mutate = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weworker-download-links-'))
  for (const file of FILES) {
    const target = path.join(root, file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    let text = fs.readFileSync(path.join(repoRoot, file), 'utf8')
    if (mutate[file]) text = mutate[file](text)
    fs.writeFileSync(target, text)
  }
  return root
}

test('the repository download names and links are consistent', async () => {
  assert.deepEqual(await validateDownloadLinks(repoRoot), [])
})

test('a website filename that does not match the build output is reported with file and platform', async () => {
  const root = fixture({
    'officialWeb/src/lib/downloadConfig.js': (t) => t.replaceAll('-mac-arm64.dmg', '-macos-arm64.dmg'),
  })
  const errors = await validateDownloadLinks(root)
  assert.ok(errors.some((e) => e.includes('downloadConfig.js [mac-arm64]') && e.includes('the build produces WeWorker-')), errors.join('\n'))
  assert.ok(!errors.some((e) => e.includes('[win-x64]')))
})

test('a download link that does not use the Releases latest entry is reported', async () => {
  const root = fixture({
    'officialWeb/src/lib/downloadConfig.js': (t) => t.replace('/latest/download/', '/download/'),
  })
  const errors = await validateDownloadLinks(root)
  assert.equal(errors.filter((e) => e.includes('href is')).length, 3, errors.join('\n'))
})

test('a version drift between the website and the app is reported through the filenames', async () => {
  const root = fixture({
    'weworker/package.json': (t) => t.replace(/"version": "[^"]+"/, '"version": "9.9.9"'),
  })
  const errors = await validateDownloadLinks(root)
  for (const platform of ['win-x64', 'mac-x64', 'mac-arm64']) {
    assert.ok(errors.some((e) => e.includes(`[${platform}]`) && e.includes('9.9.9')), errors.join('\n'))
  }
})

test('a changed artifact name template in the build config is reported', async () => {
  const root = fixture({
    'weworker/package.json': (t) => t.replace('-win-${arch}', '-windows-${arch}'),
  })
  const errors = await validateDownloadLinks(root)
  assert.ok(errors.some((e) => e.includes('[win-x64]') && e.includes('the build produces WeWorker-1')), errors.join('\n'))
  assert.ok(errors.some((e) => e.includes('downloads/README.md [win-x64]')), errors.join('\n'))
})

test('a missing platform in a README list is reported', async () => {
  const root = fixture({ 'README.md': (t) => t.replace('- macOS Apple Silicon: arm64 `.dmg`\n', '') })
  const errors = await validateDownloadLinks(root)
  assert.deepEqual(errors, ['README.md [mac-arm64]: the download list does not mention arm64 `.dmg`'])
})

test('a missing platform entry on the website is reported', async () => {
  const root = fixture({
    'officialWeb/src/lib/downloadConfig.js': (t) => t.replace("platform: 'mac-x64'", "platform: 'mac-intel'"),
  })
  const errors = await validateDownloadLinks(root)
  assert.ok(errors.some((e) => e.includes('no download entry for platform mac-x64')))
  assert.ok(errors.some((e) => e.includes('unexpected platform mac-intel')))
})
