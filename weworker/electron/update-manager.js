import { app } from 'electron'
import fs from 'fs'
import path from 'path'
import updater from 'electron-updater'
import deploymentRaw from '../deployment.json' with { type: 'json' }
import deploymentConfigModule from '../deployment-config.cjs'
import { normalizeUpdateSettings } from './update-settings.js'
import { armWindowsActivation, prepareWindowsUpdate } from './windows-preinstall.js'

const DEPLOYMENT = deploymentConfigModule.normalizeDeploymentConfig(deploymentRaw)

const SUPPORTED_PLATFORMS = new Set(['win32', 'darwin'])
const UPDATE_SOURCES = DEPLOYMENT.updateSources
function normalizeError(error) {
  if (!error) return ''
  return error.message || String(error)
}

function getErrorCode(error) {
  const message = normalizeError(error)
  const candidates = [
    error?.statusCode,
    error?.status,
    error?.code,
    message.match(/\b(\d{3})\b/)?.[1],
  ]
  const code = candidates.find((item) => item !== undefined && item !== null && String(item).trim())
  return code ? String(code).trim() : '未知'
}

function summarizeSourceError(source, error) {
  return `${source.label} 不可用（${getErrorCode(error)}）`
}

function normalizeProgress(progress = {}) {
  return {
    percent: Number.isFinite(progress.percent) ? progress.percent : 0,
    transferred: Number.isFinite(progress.transferred) ? progress.transferred : 0,
    total: Number.isFinite(progress.total) ? progress.total : 0,
    bytesPerSecond: Number.isFinite(progress.bytesPerSecond) ? progress.bytesPerSecond : 0,
  }
}

function getMetadataFile(platform = process.platform) {
  return platform === 'darwin' ? 'latest-mac.yml' : 'latest.yml'
}

function getSourceDisplayUrl(source, platform = process.platform) {
  return `${source.url}${getMetadataFile(platform)}`
}

function getPublicUpdateSources(platform = process.platform) {
  return UPDATE_SOURCES.map((source) => ({
    id: source.id,
    label: source.label,
    url: source.url,
    metadataUrl: getSourceDisplayUrl(source, platform),
  }))
}

export class UpdateManager {
  constructor({ log, getWindow, beforeInstall, onInstallFailure, prepare = prepareWindowsUpdate, armActivation = armWindowsActivation, preparingAnimationMs = 6500 } = {}) {
    this.log = typeof log === 'function' ? log : () => {}
    this.getWindow = typeof getWindow === 'function' ? getWindow : () => null
    this.beforeInstall = typeof beforeInstall === 'function' ? beforeInstall : async () => {}
    this.onInstallFailure = onInstallFailure
    this.prepare = prepare
    this.armActivation = armActivation
    this.preparingAnimationMs = preparingAnimationMs
    this.prepared = null
    this.downloadInfo = null
    this.installRecovery = null
    this.supported = app.isPackaged && SUPPORTED_PLATFORMS.has(process.platform)
    this.settingsPath = path.join(app.getPath('userData'), 'update-settings.json')
    this.settings = this.loadSettings()
    this.state = {
      status: this.supported ? 'idle' : 'unsupported',
      currentVersion: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      settings: this.settings,
      latestVersion: '',
      releaseName: '',
      releaseNotes: '',
      progress: null,
      errorStage: null,
      error: this.supported ? '' : '当前平台或开发模式不支持在线更新',
      checkedAt: '',
      updateSources: getPublicUpdateSources(process.platform),
      activeUpdateSource: null,
      sourceErrors: [],
    }
    this.started = false
    this.autoUpdater = null
    this.checkTimer = null
    this.isCheckingUpdateSources = false
    this.isDownloading = false
  }

  start() {
    if (this.started) return
    this.started = true
    if (!this.supported) {
      this.log('[update] skipped: only packaged Windows/macOS builds support auto update')
      return
    }

    this.autoUpdater = updater.autoUpdater
    this.autoUpdater.autoDownload = false
    this.autoUpdater.autoInstallOnAppQuit = false
    this.applyUpdateSource(UPDATE_SOURCES[0])

    this.autoUpdater.on('checking-for-update', () => {
      if (this.isDownloading) return
      this.setState({ status: 'checking', error: '', checkedAt: new Date().toISOString() })
    })

    this.autoUpdater.on('update-available', (info) => {
      if (this.isDownloading) return
      this.setState({
        status: 'available',
        latestVersion: info?.version || '',
        releaseName: info?.releaseName || '',
        releaseNotes: info?.releaseNotes || '',
        progress: null,
        error: '',
        checkedAt: new Date().toISOString(),
      })
    })

    this.autoUpdater.on('update-not-available', (info) => {
      if (this.isDownloading) return
      this.setState({
        status: 'not-available',
        latestVersion: info?.version || '',
        releaseName: info?.releaseName || '',
        releaseNotes: '',
        progress: null,
        error: '',
        checkedAt: new Date().toISOString(),
      })
    })

    this.autoUpdater.on('download-progress', (progress) => {
      if (this.state.status !== 'downloading' || this.state.phase === 'preparing') return
      const normalized = normalizeProgress(progress)
      this.setState({
        status: 'downloading',
        progress: this.windowsPreparation ? {
          ...normalized, percent: Math.max(1, Math.min(45, 1 + normalized.percent * 0.44)),
        } : normalized,
        error: '',
      })
    })

    this.autoUpdater.on('update-downloaded', (info) => {
      if (this.state.status !== 'downloading') return
      if (this.windowsPreparation) {
        this.downloadInfo = info
        return
      }
      this.setState({
        status: 'downloaded',
        latestVersion: info?.version || this.state.latestVersion,
        releaseName: info?.releaseName || this.state.releaseName,
        releaseNotes: info?.releaseNotes || this.state.releaseNotes,
        progress: { percent: 100, transferred: 0, total: 0, bytesPerSecond: 0 },
        error: '',
      })
    })

    this.autoUpdater.on('error', (error) => {
      const message = normalizeError(error)
      this.log(`[update] error: ${message}`)
      if (this.state.status === 'installing') {
        void this.installFailed()
        return
      }
      if (this.isCheckingUpdateSources || this.isDownloading || this.state.status === 'downloaded') return
      this.setState({ status: 'error', error: message })
    })

    this.scheduleAutoChecks({ runStartupCheck: this.settings.autoCheckEnabled })
  }

  getState() {
    return {
      ...this.state,
      progress: this.state.progress ? { ...this.state.progress } : null,
      updateSources: getPublicUpdateSources(process.platform),
      activeUpdateSource: this.state.activeUpdateSource ? { ...this.state.activeUpdateSource } : null,
      sourceErrors: Array.isArray(this.state.sourceErrors) ? [...this.state.sourceErrors] : [],
    }
  }

  get windowsPreparation() { return process.platform === 'win32' }

  getSettings() {
    return { ...this.settings }
  }

  setSettings(nextSettings = {}) {
    this.settings = normalizeUpdateSettings({ ...this.settings, ...nextSettings })
    this.saveSettings()
    this.setState({ settings: this.getSettings() })
    this.scheduleAutoChecks({ runStartupCheck: false })
    return this.getSettings()
  }

  loadSettings() {
    try {
      if (!fs.existsSync(this.settingsPath)) return normalizeUpdateSettings()
      const raw = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8'))
      return normalizeUpdateSettings(raw)
    } catch (error) {
      this.log(`[update] failed to load settings: ${normalizeError(error)}`)
      return normalizeUpdateSettings()
    }
  }

  saveSettings() {
    try {
      fs.mkdirSync(path.dirname(this.settingsPath), { recursive: true })
      fs.writeFileSync(this.settingsPath, JSON.stringify(this.settings, null, 2), 'utf8')
    } catch (error) {
      this.log(`[update] failed to save settings: ${normalizeError(error)}`)
    }
  }

  scheduleAutoChecks({ runStartupCheck = false } = {}) {
    if (this.checkTimer) {
      clearInterval(this.checkTimer)
      this.checkTimer = null
    }
    if (!this.supported || !this.settings.autoCheckEnabled) return
    const intervalMs = this.settings.checkIntervalHours * 60 * 60 * 1000
    if (runStartupCheck) {
      setTimeout(() => this.runScheduledCheck('startup'), 8000)
    }
    this.checkTimer = setInterval(() => this.runScheduledCheck('interval'), intervalMs)
    if (typeof this.checkTimer.unref === 'function') this.checkTimer.unref()
  }

  async runScheduledCheck(reason) {
    try {
      await this.checkForUpdates({ silent: true, reason })
    } catch (error) {
      this.log(`[update] scheduled check failed: ${normalizeError(error)}`)
    }
  }

  async checkForUpdates({ silent = false, reason = 'manual' } = {}) {
    if (!this.supported) return this.getState()
    if (this.isDownloading || ['checking', 'downloading', 'downloaded', 'installing'].includes(this.state.status)) return this.getState()
    if (silent && this.state.errorStage === 'download') return this.getState()
    const sourceErrors = []
    try {
      this.log(`[update] checking for updates${silent ? ' (silent)' : ''} reason=${reason}`)
      for (const source of UPDATE_SOURCES) {
        this.applyUpdateSource(source)
        this.setState({
          status: 'checking',
          error: '',
          errorStage: null,
          sourceErrors: [...sourceErrors],
          checkedAt: new Date().toISOString(),
        })
        try {
          this.log(`[update] trying source=${source.id} url=${getSourceDisplayUrl(source)}`)
          this.isCheckingUpdateSources = true
          await this.autoUpdater.checkForUpdates()
          this.isCheckingUpdateSources = false
          return this.getState()
        } catch (error) {
          this.isCheckingUpdateSources = false
          const message = normalizeError(error)
          sourceErrors.push(summarizeSourceError(source, error))
          this.log(`[update] source failed source=${source.id}: ${message}`)
        }
      }
      const message = sourceErrors.length
        ? `所有更新源均不可用：${sourceErrors.join('；')}`
        : '更新检查失败'
      this.log(`[update] check failed: ${message}`)
      this.setState({
        status: 'error',
        error: message,
        sourceErrors,
        checkedAt: new Date().toISOString(),
      })
    } finally {
      this.isCheckingUpdateSources = false
    }
    return this.getState()
  }

  async downloadUpdate() {
    if (!this.supported) return this.getState()
    if (this.isDownloading || ['checking', 'downloading', 'downloaded', 'installing'].includes(this.state.status)) return this.getState()
    if (this.state.status !== 'available' && this.state.errorStage !== 'download') {
      await this.checkForUpdates()
      if (this.state.status !== 'available') return this.getState()
    }
    // A failed fallback check may have selected a different feed without
    // changing the updater's cached metadata. Recheck every source on retry.
    const first = this.state.activeUpdateSource || UPDATE_SOURCES[0]
    const retry = this.state.errorStage === 'download'
    const sources = retry ? UPDATE_SOURCES : [first, ...UPDATE_SOURCES.filter(source => source.id !== first.id)]
    const sourceErrors = []
    this.isDownloading = true
    try {
      for (const source of sources) {
        try {
          const needsCheck = retry || source.id !== first.id
          if (needsCheck) this.applyUpdateSource(source)
          this.setState({
            status: 'downloading',
            phase: 'downloading',
            progress: normalizeProgress(this.windowsPreparation ? { percent: 1 } : {}),
            error: '',
            errorStage: null,
            sourceErrors: [...sourceErrors],
          })
          if (needsCheck) {
            const result = await this.autoUpdater.checkForUpdates()
            if (!result?.isUpdateAvailable) {
              sourceErrors.push(`${source.label} 没有可下载的更新`)
              continue
            }
            this.setState({
              latestVersion: result.updateInfo.version,
              releaseName: result.updateInfo.releaseName || '',
              releaseNotes: result.updateInfo.releaseNotes || '',
            })
          }
          this.downloadInfo = null
          const files = await this.autoUpdater.downloadUpdate()
          if (this.windowsPreparation) {
            const info = this.downloadInfo
            try {
              this.prepared = await this.prepareWithProgress(
                info?.downloadedFile || files?.[0],
                info?.version || this.state.latestVersion,
              )
            } catch (error) {
              this.log(`[update] background preparation failed: ${normalizeError(error)}`)
              this.setState({
                status: 'error', phase: null, errorStage: 'download',
                progress: normalizeProgress(),
                error: '未能预装更新。请确认当前客户端安装在默认的用户目录，且目标版本支持后台预装。',
              })
              return this.getState()
            }
            this.setState({ status: 'downloaded', phase: null, latestVersion: this.prepared.version, progress: normalizeProgress({ percent: 100 }) })
          }
          return this.getState()
        } catch (error) {
          sourceErrors.push(summarizeSourceError(source, error))
          this.log(`[update] download failed source=${source.id}: ${normalizeError(error)}`)
        }
      }
      this.setState({
        status: 'error',
        phase: null,
        errorStage: 'download',
        error: `所有更新源下载失败：${sourceErrors.join('；')}`,
        sourceErrors,
      })
    } finally {
      this.isDownloading = false
    }
    return this.getState()
  }

  async prepareWithProgress(installer, version) {
    const startedAt = Date.now()
    const duration = Math.max(0, Number(this.preparingAnimationMs) || 0)
    this.setState({ phase: 'preparing', progress: normalizeProgress({ percent: 45 }) })
    let result
    let failure
    let settled = false
    const preparation = Promise.resolve()
      .then(() => this.prepare({ installer, version, onProgress: () => {} }))
      .then(
        value => { result = value; settled = true },
        error => { failure = error; settled = true },
      )
    while (!failure) {
      const fraction = duration > 0 ? Math.min(1, Math.max(0, Date.now() - startedAt) / duration) : 1
      this.setState({ progress: normalizeProgress({ percent: 45 + 50 * fraction }) })
      if (fraction >= 1) break
      await new Promise(resolve => setTimeout(resolve, 90))
    }
    if (!failure && !settled) {
      await preparation
    }
    if (failure) throw failure
    // Preparation completed; show 95% briefly, then reach 100% and expose Restart.
    this.setState({ progress: normalizeProgress({ percent: 95 }) })
    if (duration > 0) await new Promise(resolve => setTimeout(resolve, 180))
    this.setState({ progress: normalizeProgress({ percent: 100 }) })
    return result
  }

  async installUpdate() {
    if (!this.supported) return this.getState()
    if (this.state.status !== 'downloaded') return this.getState()
    this.log('[update] installing downloaded update')
    this.setState({ status: 'installing', errorStage: null, error: '' })
    let activation
    let servicesStopping = false
    try {
      if (this.windowsPreparation) {
        if (!this.prepared) throw new Error('Update has not been prepared')
        activation = await this.armActivation(this.prepared)
      }
      servicesStopping = true
      await this.beforeInstall()
      if (this.installRecovery || this.state.status !== 'installing') {
        await activation?.cancel()
        return this.getState()
      }
      if (activation) {
        await activation.commit()
        app.quit()
      }
      else this.autoUpdater.quitAndInstall()
    } catch (error) {
      await activation?.cancel()
      this.log(`[update] install failed: ${normalizeError(error)}`)
      if (servicesStopping) await this.installFailed()
      else this.setState({ status: 'downloaded', errorStage: 'install', error: '无法启动版本切换，请点击「重启」重试。' })
    }
    return this.getState()
  }

  async installFailed() {
    if (this.installRecovery) return this.installRecovery
    this.installRecovery = Promise.resolve().then(() => this.onInstallFailure?.())
      .catch(error => this.log(`[update] service recovery failed: ${normalizeError(error)}`))
      .finally(() => {
        this.installRecovery = null
        this.setState({ status: 'downloaded', errorStage: 'install', error: '安装未能启动，请点击「重启」重试。' })
      })
    return this.installRecovery
  }

  setState(patch) {
    this.state = {
      ...this.state,
      ...patch,
      currentVersion: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      settings: this.getSettings(),
      updateSources: getPublicUpdateSources(process.platform),
    }
    this.emitState()
  }

  applyUpdateSource(source) {
    if (!this.autoUpdater || !source) return
    this.autoUpdater.setFeedURL({
      provider: 'generic',
      url: source.url,
    })
    this.state.activeUpdateSource = {
      id: source.id,
      label: source.label,
      url: source.url,
      metadataUrl: getSourceDisplayUrl(source),
    }
  }

  emitState() {
    const win = this.getWindow()
    if (!win || win.isDestroyed()) return
    win.webContents.send('updates:state', this.getState())
  }
}
