import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { EventEmitter } from 'node:events'
import { normalizeUpdateSettings } from '../update-settings.js'

const source = fs.readFileSync(new URL('../update-manager.js', import.meta.url), 'utf8')
  .replace(/^import .*\r?\n/gm, '')
  .replace('export class UpdateManager', 'class UpdateManager')

function setup({ check, download, beforeInstall, onInstallFailure, prepare, arm, platform = 'win32', preparingAnimationMs = 0 } = {}) {
  const calls = { checks: [], downloads: [], installs: [], states: [] }
  const autoUpdater = new EventEmitter()
  autoUpdater.quitAndInstall = (...args) => calls.installs.push(args)
  let activeSource
  autoUpdater.setFeedURL = ({ url }) => { activeSource = url.includes('github.com') ? 'github' : 'mirror' }
  autoUpdater.checkForUpdates = async () => {
    calls.checks.push(activeSource)
    try {
      autoUpdater.emit('checking-for-update')
      const version = await check?.(activeSource) ?? '1.0.1'
      if (version === false) {
        autoUpdater.emit('update-not-available', { version: '1.0.0' })
        return { isUpdateAvailable: false }
      }
      autoUpdater.emit('update-available', { version })
      return { isUpdateAvailable: true, updateInfo: { version } }
    } catch (error) {
      autoUpdater.emit('error', error)
      throw error
    }
  }
  autoUpdater.downloadUpdate = async () => {
    calls.downloads.push(activeSource)
    try {
      await download?.(activeSource)
      autoUpdater.emit('update-downloaded', { version: '1.0.1', downloadedFile: 'fixture.exe' })
    } catch (error) {
      autoUpdater.emit('error', error)
      throw error
    }
  }
  const UpdateManager = vm.runInNewContext(`${source}\nUpdateManager`, {
    app: { isPackaged: true, getPath: () => '.', getVersion: () => '1.0.0', quit: () => calls.installs.push(['quit']) },
    fs: { existsSync: () => false },
    path,
    process: { platform, arch: 'x64' },
    updater: { autoUpdater },
    setTimeout, clearTimeout, setInterval, clearInterval,
    prepareWindowsUpdate: prepare || (async ({ version }) => ({ version })),
    armWindowsActivation: arm || (async () => ({ commit: async () => calls.installs.push(['commit']), cancel: async () => {} })),
    normalizeUpdateSettings,
    deploymentRaw: {
      officialUrl: 'https://example.com',
      downloadUrl: 'https://example.com/downloads/',
      updateSources: [
        { id: 'mirror', label: '镜像源', url: 'https://example.com/updates/' },
        { id: 'github', label: 'GitHub latest', url: 'https://github.com/example/example/releases/latest/download/' },
      ],
    },
    deploymentConfigModule: { normalizeDeploymentConfig: value => value },
  })
  const manager = new UpdateManager({ beforeInstall, onInstallFailure, preparingAnimationMs, getWindow: () => ({
    isDestroyed: () => false,
    webContents: { send: (_, state) => calls.states.push(state.status) },
  }) })
  manager.settings.autoCheckEnabled = false
  manager.start()
  return { manager, calls, autoUpdater }
}

test('uses the first configured source when its update check succeeds', async () => {
  const { manager, calls } = setup()
  const state = await manager.checkForUpdates()
  assert.equal(state.status, 'available')
  assert.equal(state.activeUpdateSource.id, 'mirror')
  assert.deepEqual(calls.checks, ['mirror'])
  assert.equal(state.sourceErrors.length, 0)
})

test('unavailable source falls back to the next configured source and downloads from it', async () => {
  const { manager, calls } = setup({
    check: async source => {
      if (source === 'mirror') throw Object.assign(new Error('Invalid update metadata'), { code: 'ERR_UPDATER_INVALID_VERSION' })
    },
  })
  const state = await manager.checkForUpdates()
  assert.equal(state.status, 'available')
  assert.equal(state.activeUpdateSource.id, 'github')
  assert.match(state.activeUpdateSource.metadataUrl, /\/releases\/latest\/download\/latest.yml$/)
  assert.match(state.sourceErrors[0], /ERR_UPDATER_INVALID_VERSION/)
  assert.equal((await manager.downloadUpdate()).status, 'downloaded')
  assert.deepEqual(calls.checks, ['mirror', 'github'])
  assert.deepEqual(calls.downloads, ['github'])
})

test('reports both source failures when neither update check succeeds', async () => {
  const { manager } = setup({ check: async () => { throw Object.assign(new Error('Unavailable'), { statusCode: 503 }) } })
  const state = await manager.checkForUpdates()
  assert.equal(state.status, 'error')
  assert.equal(state.sourceErrors.length, 2)
  assert.match(state.error, /镜像源 不可用（503）/)
  assert.match(state.error, /GitHub latest 不可用（503）/)
})

test('retries download from the next source when the active source installer fails', async () => {
  const { manager, calls } = setup({
    download: async source => {
      if (source === 'mirror') throw Object.assign(new Error('Installer missing'), { statusCode: 404 })
    },
  })
  await manager.checkForUpdates()
  calls.states.length = 0
  const state = await manager.downloadUpdate()
  assert.equal(calls.states.at(-1), 'downloaded')
  assert.ok(calls.states.length >= 3)
  assert.ok(calls.states.slice(0, -1).every(status => status === 'downloading'))
  assert.equal(state.status, 'downloaded')
  assert.equal(state.activeUpdateSource.id, 'github')
  assert.deepEqual(calls.checks, ['mirror', 'github'])
  assert.deepEqual(calls.downloads, ['mirror', 'github'])
  assert.match(state.sourceErrors[0], /404/)
})

test('reports failure when installers from both sources cannot be downloaded', async () => {
  const { manager, calls } = setup({ download: async () => { throw new Error('Download unavailable') } })
  await manager.checkForUpdates()
  const state = await manager.downloadUpdate()
  assert.equal(state.status, 'error')
  assert.equal(state.sourceErrors.length, 2)
  assert.match(state.error, /所有更新源下载失败/)
  assert.deepEqual(calls.downloads, ['mirror', 'github'])
})

test('download is opt-in, progress is not readiness, and checks cannot displace restart', async () => {
  let finish
  const { manager, autoUpdater, calls } = setup({ download: () => new Promise(resolve => { finish = resolve }) })
  assert.equal(autoUpdater.autoDownload, false)
  assert.equal(autoUpdater.autoInstallOnAppQuit, false)
  await manager.runScheduledCheck('startup')
  assert.deepEqual(calls.downloads, [])
  const download = manager.downloadUpdate()
  autoUpdater.emit('download-progress', { percent: 100 })
  assert.equal((await manager.installUpdate()).status, 'downloading')
  assert.equal(manager.getState().progress.percent, 45)
  await manager.downloadUpdate()
  assert.deepEqual(calls.downloads, ['mirror'])
  finish()
  await download
  await manager.runScheduledCheck('interval')
  await manager.checkForUpdates()
  autoUpdater.emit('download-progress', { percent: 12 })
  assert.equal(manager.getState().status, 'downloaded')
  assert.deepEqual(calls.checks, ['mirror'])
  assert.deepEqual(calls.installs, [])
})

test('retry rechecks the sources and skips a fallback without a newer version', async () => {
  let offline = true
  const { manager, calls } = setup({
    download: async () => { if (offline) throw new Error('offline') },
    check: source => source === 'github' ? false : '1.0.1',
  })
  await manager.checkForUpdates()
  assert.equal((await manager.downloadUpdate()).errorStage, 'download')
  await manager.runScheduledCheck('interval')
  assert.equal(manager.getState().errorStage, 'download')
  offline = false
  assert.equal((await manager.downloadUpdate()).status, 'downloaded')
  assert.deepEqual(calls.downloads, ['mirror', 'mirror'])
  assert.deepEqual(calls.checks, ['mirror', 'github', 'mirror'])
})

for (const platform of ['win32', 'darwin']) {
  test(`${platform}: only one restart after cleanup`, async () => {
    let finish
    const { manager, calls } = setup({ platform, beforeInstall: () => new Promise(resolve => { finish = resolve }) })
    await manager.checkForUpdates()
    await manager.downloadUpdate()
    const install = manager.installUpdate()
    assert.equal((await manager.installUpdate()).status, 'installing')
    await manager.runScheduledCheck('interval')
    assert.deepEqual(calls.installs, [])
    finish()
    await install
    assert.deepEqual(calls.installs, platform === 'win32' ? [['commit'], ['quit']] : [[]])
  })
}

test('failed install preparation leaves a retryable restart action', async () => {
  let fail = true
  const { manager, calls } = setup({ beforeInstall: async () => { if (fail) throw new Error('not ready') } })
  await manager.checkForUpdates()
  await manager.downloadUpdate()
  const state = await manager.installUpdate()
  assert.equal(state.status, 'downloaded')
  assert.equal(state.errorStage, 'install')
  assert.deepEqual(calls.installs, [])
  fail = false
  await manager.installUpdate()
  assert.deepEqual(calls.installs, [['commit'], ['quit']])
})

test('installer errors restore services once before enabling another restart', async () => {
  let recoveries = 0
  const { manager, autoUpdater, calls } = setup({ onInstallFailure: () => { recoveries++ } })
  await manager.checkForUpdates()
  await manager.downloadUpdate()
  await manager.installUpdate()
  autoUpdater.emit('error', new Error('installer unavailable'))
  autoUpdater.emit('error', new Error('duplicate error'))
  await manager.installUpdate()
  await manager.installRecovery
  assert.equal(recoveries, 1)
  assert.equal(manager.getState().status, 'downloaded')
  assert.equal(manager.getState().errorStage, 'install')
  assert.deepEqual(calls.installs, [['commit'], ['quit']])
})

test('Windows withholds 100 percent and restart until extraction and validation finish', async () => {
  let ready
  const { manager, calls } = setup({ preparingAnimationMs: 0, prepare: ({ installer, version, onProgress }) => {
    assert.equal(installer, 'fixture.exe')
    onProgress(100)
    return new Promise(resolve => { ready = () => resolve({ version }) })
  } })
  await manager.checkForUpdates()
  const download = manager.downloadUpdate()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(manager.getState().phase, 'preparing')
  assert.equal(manager.getState().progress.percent, 95)
  await manager.installUpdate()
  assert.deepEqual(calls.installs, [])
  ready()
  assert.equal((await download).status, 'downloaded')
  assert.equal(manager.getState().progress.percent, 100)
})

test('Windows download counts to 45 and preparation animates toward 95 before restart', async () => {
  let release
  const { manager, autoUpdater, calls } = setup({
    preparingAnimationMs: 300,
    download: async () => {
      autoUpdater.emit('download-progress', { percent: 50 })
      assert.equal(manager.getState().progress.percent, 23)
      autoUpdater.emit('download-progress', { percent: 100 })
      assert.equal(manager.getState().progress.percent, 45)
      assert.equal(manager.getState().status, 'downloading')
    },
    prepare: ({ onProgress }) => {
      onProgress(89)
      onProgress(98)
      return new Promise(resolve => { release = () => resolve({ version: '1.0.1' }) })
    },
  })
  await manager.checkForUpdates()
  const result = manager.downloadUpdate()
  await new Promise(resolve => setTimeout(resolve, 60))
  let state = manager.getState()
  assert.equal(state.phase, 'preparing')
  assert.equal(state.status, 'downloading')
  assert.ok(state.progress.percent >= 45 && state.progress.percent < 95, `expected preparing progress, got ${state.progress.percent}`)
  const first = state.progress.percent
  await new Promise(resolve => setTimeout(resolve, 100))
  state = manager.getState()
  assert.ok(state.progress.percent > first && state.progress.percent < 95, `expected progress to advance, got ${state.progress.percent}`)
  await manager.installUpdate()
  assert.deepEqual(calls.installs, [])
  release()
  const final = await result
  assert.equal(final.status, 'downloaded')
  assert.equal(final.progress.percent, 100)
})

test('an incompatible Windows target never offers restart or runs the installer', async () => {
  const { manager, calls } = setup({ prepare: async () => { throw new Error('old package') } })
  await manager.checkForUpdates()
  assert.equal((await manager.downloadUpdate()).status, 'error')
  await manager.installUpdate()
  assert.deepEqual(calls.installs, [])
})
