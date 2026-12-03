import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

// Checks that the installer names and links agree across the build config, the website,
// and the READMEs. It reads local files only: no network, no installers.
//   node scripts/check-download-links.mjs

const PLATFORMS = [
  { platform: 'win-x64', os: 'win', arch: 'x64', ext: 'exe', readmeWord: '.exe' },
  { platform: 'mac-x64', os: 'mac', arch: 'x64', ext: 'dmg', readmeWord: 'x64 `.dmg`' },
  { platform: 'mac-arm64', os: 'mac', arch: 'arm64', ext: 'dmg', readmeWord: 'arm64 `.dmg`' },
]

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function expand(template, vars) {
  return template.replace(/\$\{(\w+)\}/g, (_, key) => (key in vars ? vars[key] : `\${${key}}`))
}

export async function validateDownloadLinks(repoRoot) {
  const errors = []
  const pkg = readJson(path.join(repoRoot, 'weworker', 'package.json'))
  const build = pkg.build || {}
  const productName = build.productName
  const version = pkg.version

  // 1. What the installer build produces (electron-builder artifactName).
  const expected = {}
  for (const p of PLATFORMS) {
    const template = build[p.os]?.artifactName
    if (!template) {
      errors.push(`weworker/package.json: build.${p.os}.artifactName is missing (platform ${p.platform})`)
      continue
    }
    expected[p.platform] = expand(template, { productName, version, arch: p.arch, ext: p.ext })
  }

  // 2. What the website offers.
  const configPath = path.join(repoRoot, 'officialWeb', 'src', 'lib', 'downloadConfig.js')
  let downloads
  let siteConfig
  try {
    const stamp = `?t=${Date.now()}`
    downloads = (await import(pathToFileURL(configPath).href + stamp)).DOWNLOADS
    siteConfig = await import(pathToFileURL(path.join(repoRoot, 'officialWeb', 'src', 'lib', 'siteConfig.js')).href + stamp)
  } catch (error) {
    errors.push(`officialWeb/src/lib/downloadConfig.js cannot be loaded: ${error.message}`)
    return errors
  }
  const latest = `${siteConfig.GITHUB_RELEASES}/latest/download/`
  for (const p of PLATFORMS) {
    const entry = downloads.find((d) => d.platform === p.platform)
    if (!entry) {
      errors.push(`officialWeb/src/lib/downloadConfig.js: no download entry for platform ${p.platform}`)
      continue
    }
    if (expected[p.platform] && entry.filename !== expected[p.platform]) {
      errors.push(`officialWeb/src/lib/downloadConfig.js [${p.platform}]: filename is ${entry.filename}, the build produces ${expected[p.platform]}`)
    }
    if (entry.href !== `${latest}${entry.filename}`) {
      errors.push(`officialWeb/src/lib/downloadConfig.js [${p.platform}]: href is ${entry.href}, expected ${latest}${entry.filename}`)
    }
  }
  for (const entry of downloads) {
    if (!PLATFORMS.some((p) => p.platform === entry.platform)) {
      errors.push(`officialWeb/src/lib/downloadConfig.js: unexpected platform ${entry.platform}`)
    }
  }

  // 3. The naming table in officialWeb/public/downloads/README.md.
  const dlReadmePath = 'officialWeb/public/downloads/README.md'
  const dlReadme = fs.readFileSync(path.join(repoRoot, dlReadmePath), 'utf8')
  for (const p of PLATFORMS) {
    if (!expected[p.platform]) continue
    const pattern = expected[p.platform].replace(version, '{版本}')
    if (!dlReadme.includes(`\`${pattern}\``)) {
      errors.push(`${dlReadmePath} [${p.platform}]: expected the naming pattern \`${pattern}\``)
    }
  }

  // 4. The platform lists in both READMEs.
  for (const readme of ['README.md', 'README_CN.md']) {
    const text = fs.readFileSync(path.join(repoRoot, readme), 'utf8')
    for (const p of PLATFORMS) {
      if (!text.includes(p.readmeWord)) {
        errors.push(`${readme} [${p.platform}]: the download list does not mention ${p.readmeWord}`)
      }
    }
    if (!text.includes(`${siteConfig.GITHUB_REPO}/releases`)) {
      errors.push(`${readme}: does not link to ${siteConfig.GITHUB_REPO}/releases`)
    }
  }

  return errors
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const errors = await validateDownloadLinks(repoRoot)
  if (errors.length) {
    console.error('Download link check failed:')
    for (const error of errors) console.error(`- ${error}`)
    process.exit(1)
  }
  console.log('Download links are consistent across the build config, website and READMEs.')
}
