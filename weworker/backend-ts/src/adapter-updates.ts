import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { buildDesktopAdapterCatalog, describeDesktopAdapters, readDesktopAdapterCatalogInputs } from '../../../webcli/adapter-desktop.js'
import type { DesktopAdapter, DesktopAdapterCatalog, DesktopAdapterPaths, DesktopAdapterState } from '../../../webcli/adapter-desktop.js'
import { compareAdapterVersions, installAdapter } from '../../../webcli/adapter-install-store.js'
import { readPackageDirectory, validatePackageFiles } from '../../../webcli/adapter-package-files.js'
import { createAdapterUpdateSource, isAdapterId, isUpdateVersion, readAdapterUpdateArchive } from './adapter-update-source.js'
import type { DownloadProgress, Release } from './adapter-update-source.js'

const HUB_DOWNLOAD_LIMIT = 3
const HUB_QUEUE_LIMIT = 100
type HubJob = { phase: 'queued' | 'preparing' | 'downloading' | 'verifying' | 'extracting' | 'writing'; progress?: DownloadProgress; totalBytes?: number }
type HubResult = { name: string; version: string }

type SourceChange = { service: string; uploader?: string; revision: number; localDigest: string; sha256: string }
type Item = { currentVersion: string; latestVersion?: string; unavailableReason?: string; hubMissing?: true; sourceChange?: SourceChange; status: 'available' | 'source-change' | 'current' | 'local-newer' | 'unlisted' | 'unsupported' }
type Status = 'idle' | 'checking' | 'ready' | 'error'
type Commit = { name: string; profile: string; previousRevision: number; revision: number; hubInstall?: boolean }

class AdapterUpdateError extends Error {}

function matchesReview(review: SourceChange | undefined, approval: unknown) {
  if (!review || !approval || typeof approval !== 'object') return false
  const input = approval as Record<string, unknown>
  return input.confirmed === true && input.service === review.service && input.uploader === review.uploader
    && input.revision === review.revision && input.localDigest === review.localDigest && input.sha256 === review.sha256
}

// The runtime uses a pinned snapshot. Check the editable installation mirror too.
function checkLocalCopy(paths: DesktopAdapterPaths, id: string, digest: string) {
  try {
    if (readPackageDirectory(join(paths.userDir, id)).digest === digest) return
  } catch { /* Missing or invalid local files must not be overwritten. */ }
  throw new AdapterUpdateError('本地安装文件已变化，请先备份并核对本地版本。')
}

export function createAdapterUpdates({
  source = createAdapterUpdateSource(),
  readInputs = readDesktopAdapterCatalogInputs,
  getCatalog = (inputs): DesktopAdapterCatalog => buildDesktopAdapterCatalog(inputs),
  onInstalled = (_commit: Commit) => {},
}: {
  source?: Omit<ReturnType<typeof createAdapterUpdateSource>, 'catalogNames'> & Partial<Pick<ReturnType<typeof createAdapterUpdateSource>, 'catalogNames'>>
  readInputs?: () => { paths: DesktopAdapterPaths; state: DesktopAdapterState }
  getCatalog?: (inputs: { paths: DesktopAdapterPaths; state: DesktopAdapterState }) => DesktopAdapterCatalog
  onInstalled?: (commit: Commit) => void
} = {}) {
  let status: Status = 'idle'
  let checkedAt: string | undefined
  let releases = new Map<string, Release>()
  let catalogVersions = new Map<string, { version: string; blockedReason?: string }>()
  let knownHubNames: Set<string> | undefined
  let checking: Promise<void> | undefined
  let activeUpdate: { name: string; job: HubJob } | undefined
  const hubJobs = new Map<string, HubJob>()
  const hubQueue: (() => Promise<void>)[] = []
  let activeHubJobs = 0
  let hubCommitChain = Promise.resolve()

  function drainHubQueue() {
    while (activeHubJobs < HUB_DOWNLOAD_LIMIT && hubQueue.length) {
      const run = hubQueue.shift()!
      activeHubJobs++
      void run().finally(() => {
        activeHubJobs--
        drainHubQueue()
      })
    }
  }

  function transfer(name: string, job: HubJob) {
    return { name, status: job.phase, receivedBytes: job.progress?.received ?? 0,
      totalBytes: job.progress?.total ?? job.totalBytes,
      elapsedMs: job.progress?.elapsedMs ?? 0, bytesPerSecond: job.progress?.bytesPerSecond ?? 0 }
  }

  function updateTransfer() {
    return activeUpdate ? transfer(activeUpdate.name, activeUpdate.job) : null
  }

  function hubTransfers() {
    let position = 0
    return [...hubJobs].map(([name, job]) => ({ ...transfer(name, job),
      ...(job.phase === 'queued' ? { queuePosition: ++position } : {}),
    }))
  }

  function inventory() {
    const inputs = readInputs()
    const catalog = getCatalog(inputs)
    const builtinIds = new Set(catalog.candidates.filter((entry) => entry.source === 'builtin').map((entry) => entry.name))
    const candidateIds = new Set(catalog.candidates.map(entry => entry.name))
    return { ...inputs, ...describeDesktopAdapters({ catalog }), builtinIds, candidateIds }
  }

  function classify(adapter: DesktopAdapter, state: DesktopAdapterState, builtinIds: Set<string>, remote?: Release): Item | undefined {
    const { version, source: kind, digest, enabled, canEnable } = adapter.managed
    if (!isUpdateVersion(version)) return undefined
    const unsupported: Item = { currentVersion: version, status: 'unsupported' }
    const installed = state.installations[adapter.id]
    // Never replace a separate installed copy just because the built-in is selected.
    if (!digest || (!enabled && !canEnable)) return unsupported
    if (kind === 'user' && installed?.origin?.kind === 'local' && installed.digest === digest && installed.version === version
      && !state.development[adapter.id] && !adapter.managed.diagnostics.length && remote && isAdapterId(adapter.id)
      && (!builtinIds.has(adapter.id) || remote.official) && source.canSwitchSource()
      && compareAdapterVersions(remote.version, version) > 0) {
      return { currentVersion: version, latestVersion: remote.version, status: 'source-change', sourceChange: {
        service: source.service, uploader: remote.uploader, revision: state.revision, localDigest: digest, sha256: remote.sha256,
      } }
    }
    if (kind === 'builtin' ? Boolean(installed) : kind !== 'user' || installed?.origin?.kind !== 'hub'
      || installed.origin.service !== source.service || installed.digest !== digest || installed.version !== version) return unsupported
    if (!remote || (builtinIds.has(adapter.id) && !remote.official)) return { currentVersion: version, status: 'unlisted' }
    const cmp = compareAdapterVersions(remote.version, version)
    return { currentVersion: version, latestVersion: remote.version, status: cmp > 0 ? 'available' : cmp < 0 ? 'local-newer' : 'current' }
  }

  function snapshot() {
    const items: Record<string, Item> = Object.create(null)
    if (status !== 'ready') return { status, checkedAt, items, ...(status === 'error' ? { error: '无法获取 Adapter 最新版本，请稍后重试。' } : {}) }
    try {
      const { adapters, state, builtinIds } = inventory()
      for (const adapter of adapters) {
        const item = classify(adapter, state, builtinIds, releases.get(adapter.id))
        if (!item) continue
        const latest = catalogVersions.get(adapter.id)
        if (!item.latestVersion && latest) {
          item.latestVersion = latest.version
          const cmp = compareAdapterVersions(latest.version, item.currentVersion)
          item.status = cmp > 0 ? 'unsupported' : cmp < 0 ? 'local-newer' : 'current'
          if (cmp > 0 && latest.blockedReason) item.unavailableReason = latest.blockedReason
        }
        if (knownHubNames && !knownHubNames.has(adapter.id) && !releases.has(adapter.id) && !latest) item.hubMissing = true
        items[adapter.id] = item
      }
      return { status, checkedAt, items }
    } catch {
      return { status: 'error' as const, checkedAt, items, error: '无法读取本地 Adapter 清单。' }
    }
  }

  function startCheck() {
    if (checking) return checking
    status = 'checking'
    knownHubNames = undefined
    checking = Promise.resolve().then(async () => {
      try {
        try {
          releases = await source.index()
          catalogVersions = new Map()
        } catch {
          const catalog = await source.catalog()
          releases = new Map(catalog.flatMap(entry => entry.release ? [[entry.name, entry.release] as const] : []))
          catalogVersions = new Map(catalog.map(entry => [entry.name, { version: entry.version, blockedReason: entry.blockedReason }]))
        }
        knownHubNames = await source.catalogNames?.(AbortSignal.timeout(10_000)).catch(() => undefined)
        checkedAt = new Date().toISOString()
        status = 'ready'
      } catch {
        status = 'error'
      }
    }).finally(() => { checking = undefined })
    return checking
  }

  async function downloadPackage(id: string, release: Release, job: HubJob) {
    const bytes = await source.download(id, release.version, progress => { job.progress = progress })
    if (job) job.phase = 'verifying'
    const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex')
    if (digest !== release.sha256) throw new AdapterUpdateError('下载包校验失败，请刷新后再试。')
    if (job) job.phase = 'extracting'
    const files = await readAdapterUpdateArchive(bytes)
    if (job) job.phase = 'verifying'
    const pkg = validatePackageFiles(files)
    if (pkg.name !== id || pkg.manifest.version !== release.version) {
      throw new AdapterUpdateError('下载包的名称或版本与索引不一致。')
    }
    return files
  }

  async function applyRelease(id: string, version: unknown, sourceChange?: unknown) {
    if (!isUpdateVersion(version)) throw new AdapterUpdateError('更新版本无效。')
    if (activeUpdate) throw new AdapterUpdateError('已有 Adapter 正在更新，请稍后重试。')
    if (status !== 'ready') throw new AdapterUpdateError('请先检测 Adapter 最新版本。')
    const before = inventory()
    const adapter = before.adapters.find((entry) => entry.id === id)
    const release = releases.get(id)
    const item = adapter && classify(adapter, before.state, before.builtinIds, release)
    if (!item || release?.version !== version) {
      throw new AdapterUpdateError('该版本当前不可更新，请重新检测。')
    }
    const switching = item.status === 'source-change'
    if (switching) {
      if (!item.sourceChange || !matchesReview(item.sourceChange, sourceChange)) {
        throw new AdapterUpdateError('请重新检测并确认切换至 AdapterHub。')
      }
      checkLocalCopy(before.paths, id, item.sourceChange.localDigest)
    } else if (item.status !== 'available' || sourceChange !== undefined) {
      throw new AdapterUpdateError('该版本当前不可更新，请重新检测。')
    }
    const job: HubJob = { phase: 'downloading', totalBytes: release.size }
    activeUpdate = { name: id, job }
    try {
      const files = await downloadPackage(id, release, job)
      job.phase = 'writing'
      await new Promise<void>(resolve => setImmediate(resolve))
      const after = inventory()
      const current = after.adapters.find((entry) => entry.id === id)
      const latest = releases.get(id)
      const next = current && classify(current, after.state, after.builtinIds, latest)
      if (status !== 'ready' || latest?.sha256 !== release.sha256 || latest.version !== version
        || latest.official !== release.official || after.revision !== before.revision || !current
        || current.managed.digest !== adapter?.managed.digest || next?.status !== item.status
        || (switching && !matchesReview(next.sourceChange, sourceChange))) {
        throw new AdapterUpdateError('Adapter 状态已变化，请重新检测后再试。')
      }
      if (item.sourceChange) checkLocalCopy(after.paths, id, item.sourceChange.localDigest)
      const installed = installAdapter({ files, origin: { kind: 'hub', service: source.service }, preserveDisabled: true,
        allowSourceChange: switching, allowPermissionChange: !switching, uploader: release.uploader,
        expectedStateRevision: before.revision, expectedSourceDigest: adapter?.managed.enabled ? adapter.managed.digest : null,
      }, { paths: before.paths })
      onInstalled({ name: id, profile: before.paths.profile, previousRevision: before.revision, revision: installed.revision })
      return snapshot()
    } finally {
      activeUpdate = undefined
    }
  }

  function hubItems(catalog: Awaited<ReturnType<typeof source.catalog>>, { adapters, state, builtinIds, candidateIds }: ReturnType<typeof inventory>) {
    const byId = new Map(adapters.map(adapter => [adapter.id, adapter]))
    return catalog.map(({ name, version, official, displayName, description, release, blockedReason }) => {
      const adapter = byId.get(name)
      const installed = Object.hasOwn(state.installations, name) ? state.installations[name] : undefined
      const installedVersion = adapter?.managed.version || installed?.version
      let action: 'install' | 'update' | null = null
      const status = adapter && release && classify(adapter, state, builtinIds, release)?.status
      if (release) {
        if (status === 'available') action = 'update'
        else if (!candidateIds.has(name) && !installed && !Object.hasOwn(state.selections, name)) action = 'install'
      }
      const localIsNewer = isUpdateVersion(installedVersion) && compareAdapterVersions(installedVersion, version) > 0
      const unavailableReason = action || installedVersion === version ? undefined
        : localIsNewer ? '本地版本更新，无需降级'
        : status === 'source-change' ? '请到「已安装 Adapter」切换来源并更新'
        : blockedReason ?? '现有 Adapter 的来源或状态不支持在线替换'
      return { name, version, official, displayName, description, installedVersion, action, unavailableReason, totalBytes: release?.size }
    })
  }

  async function listHub() {
    const entries = await source.catalog()
    return hubItems(entries.filter(entry => entry.hasPublishedPackage), inventory())
  }

  async function listHubPage(page: number, q: string) {
    const result = await source.catalogPage(page, q)
    return { ...result, items: hubItems(result.items.filter(entry => entry.hasPublishedPackage), inventory()) }
  }

  // Recheck only the target across the download; other queued installs can advance the global revision.
  function targetState(id: string, local: ReturnType<typeof inventory>) {
    return JSON.stringify([local.paths.profile, local.adapters.find(adapter => adapter.id === id)?.managed,
      local.state.installations[id], local.state.selections[id], local.builtinIds.has(id)])
  }

  async function runHubInstall(id: string, version: string, job: HubJob): Promise<HubResult> {
    job.phase = 'preparing'
    const entry = (await source.catalog()).find(item => item.name === id)
    const before = inventory()
    const item = hubItems(entry ? [entry] : [], before)[0]
    const release = entry?.release
    if (!entry || !item?.action || release?.version !== version) throw new AdapterUpdateError('此版本当前不可安装，请刷新 AdapterHub。')
    job.totalBytes = release.size
    job.phase = 'downloading'
    const files = await downloadPackage(id, release, job)
    const commit = async () => {
      job.phase = 'writing'
      // Let pending progress requests observe the phase before synchronous disk work.
      await new Promise<void>(resolve => setImmediate(resolve))
      const after = inventory()
      if (targetState(id, before) !== targetState(id, after) || hubItems([entry], after)[0].action !== item.action) {
        throw new AdapterUpdateError('Adapter 状态已变化，请刷新后再试。')
      }
      const selected = after.adapters.find(adapter => adapter.id === id)
      const installed = installAdapter({ files, origin: { kind: 'hub', service: source.service },
        uploader: release.uploader,
        preserveDisabled: item.action === 'update', allowPermissionChange: item.action === 'update',
         expectedStateRevision: after.revision,
        expectedSourceDigest: selected?.managed.enabled ? selected.managed.digest : null,
      }, { paths: after.paths })
      onInstalled({ name: id, profile: after.paths.profile, previousRevision: after.revision, revision: installed.revision, hubInstall: true })
      return { name: id, version }
    }
    const result = hubCommitChain.then(commit, commit)
    hubCommitChain = result.then(() => undefined, () => undefined)
    return result
  }

  async function installFromHub(id: string, version: unknown): Promise<HubResult> {
    if (!isAdapterId(id) || !isUpdateVersion(version)) throw new AdapterUpdateError('安装版本无效。')
    if (hubJobs.has(id)) throw new AdapterUpdateError('此 Adapter 已在下载队列中。')
    if (hubJobs.size >= HUB_QUEUE_LIMIT) throw new AdapterUpdateError('下载队列已满，请稍后再试。')
    const job: HubJob = { phase: 'queued' }
    hubJobs.set(id, job)
    return new Promise((resolve, reject) => {
      hubQueue.push(async () => {
        try { resolve(await runHubInstall(id, version, job)) }
        catch (error) { reject(error) }
        finally { hubJobs.delete(id) }
      })
      drainHubQueue()
    })
  }

  return { snapshot, startCheck, updateTransfer, apply: applyRelease, listHub, listHubPage, detail: (id: string) => source.detail(id), installFromHub, hubTransfers }
}

export function adapterUpdateErrorMessage(error: unknown) {
  if (error instanceof AdapterUpdateError) return error.message
  switch ((error as { code?: string } | null)?.code) {
    case 'ADAPTER_PERMISSION_CHANGE':
      return '更新涉及新增权限，请在可信来源中审核该版本。'
    case 'ADAPTER_ORIGIN_CHANGED':
      return '已安装 Adapter 的来源与此版本不同，无法直接更新。'
    case 'ADAPTER_BASE_CHANGED':
    case 'ADAPTER_REVIEW_CHANGED':
      return '本地 Adapter 状态已变化，请刷新列表后重试。'
    default:
      return 'Adapter 安装或更新失败，请刷新后重试。'
  }
}
