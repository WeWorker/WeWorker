import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ZipFile } from 'yazl'
import { buffer } from 'node:stream/consumers'
import { validatePackageFiles } from '../../../../webcli/adapter-package-files.js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { describeDesktopAdapters, readDesktopAdapterCatalogInputs, toggleDesktopAdapter } from '../../../../webcli/adapter-desktop.js'
import { installAdapter } from '../../../../webcli/adapter-install-store.js'
import { createAdapterUpdateSource } from '../adapter-update-source.js'
import { adapterUpdateErrorMessage, createAdapterUpdates } from '../adapter-updates.js'
import { prepareAdapterPublishPackage, prepareInstalledAdapterPublishPackage } from '../adapter-publish-package.js'

const service = 'https://example.com/adapterhub'
const id = 'demo.example.com'
const origin = { kind: 'hub', service } as const
let root: string

function files(version: string, match = ['example.com'], name = id) {
  return new Map([
    ['manifest.json', JSON.stringify({ schema_version: 2, name, version, match, description: 'Fixture',
      commands: [{ id: 'list', runtime: 'extension', module: 'extension/commands/list.js', description: 'List', schema: { type: 'object' } }] })],
    ['extension/commands/list.js', '// Fixture source'],
  ])
}

// The production updater reads real .adapt ZIP bytes and commits into an isolated store.
function feed(pkg = files('1.1.0'), official = true) {
  const zip = new ZipFile()
  for (const [name, text] of pkg) zip.addBuffer(Buffer.from(text), name)
  const bytes = buffer(zip.outputStream)
  zip.end()
  const release = async () => ({ version: '1.1.0', official, uploader: official ? '官方' : 'example-user',
    sha256: 'sha256:' + createHash('sha256').update(await bytes).digest('hex') })
  const catalog = vi.fn(async () => [{ name: id, version: '1.1.0', official, hasPublishedPackage: true, release: await release() }])
  return { service, canSwitchSource: () => true, index: vi.fn(async () => new Map([[id, await release()]])), catalog,
    catalogPage: vi.fn(async (page: number) => ({ items: await catalog(), page, hasMore: false })),
    detail: vi.fn(async (name: string) => ({ name, commands: [] })),
    download: vi.fn(async () => bytes) }
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'adapter-updates-'))
  const builtin = path.join(root, 'builtin')
  fs.mkdirSync(builtin)
  fs.writeFileSync(path.join(builtin, '.profile.json'), JSON.stringify({ schema_version: 1, profile: 'public', adapters: [], legacy: [] }))
  vi.stubEnv('WEWORKER_BUILD_PROFILE', 'public')
  vi.stubEnv('WEWORKER_BUILTIN_ADAPTERS_DIR', builtin)
  vi.stubEnv('WEWORKER_USER_ADAPTERS_DIR', path.join(root, 'user'))
  vi.stubEnv('WEBCLI_ADAPTERS_DIR', path.join(root, 'user'))
  vi.stubEnv('WEWORKER_ADAPTER_DATA_DIR', path.join(root, 'data'))
})
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }) })

it('keeps the selected root archive byte-for-byte through validation and Passport handoff', async () => {
  const input = await feed().download()
  const original = Buffer.from(input)
  const { createAdapterHubPublisher } = await import('../adapter-hub-publisher.js')
  const request = vi.fn<typeof fetch>()
  const publisher = createAdapterHubPublisher(service, request)
  const pending = publisher.preview(input)
  input.fill(0) // caller cannot change the preview while the ZIP is being validated
  const preview = await pending
  const staged = publisher.takeSessionPackage(preview.upload_id)
  expect(staged.bytes.equals(original)).toBe(true)
  expect(staged.sha256).toBe('sha256:' + createHash('sha256').update(original).digest('hex'))
  expect(() => publisher.takeSessionPackage(preview.upload_id)).toThrow()
  expect(request).not.toHaveBeenCalled()
})

it('still rejects unvalidated files and missing commands in a root archive', async () => {
  const extra = files('1.0.0')
  extra.set('unexpected.txt', 'fixture')
  const missing = files('1.0.0')
  missing.delete('extension/commands/list.js')
  for (const pkg of [extra, missing]) {
    await expect(prepareAdapterPublishPackage(await feed(pkg).download())).rejects.toThrow()
  }
})

it('previews a wrapped ZIP and an installed Adapter as the same publishable package', async () => {
  const pkg = files('1.0.0')
  const wrapped = new Map([...pkg].map(([name, data]) => [`fixture/${name}`, data]))
  const preview = await prepareAdapterPublishPackage(await feed(wrapped).download())
  expect(preview).toMatchObject({ name: id, version: '1.0.0', commands: [{ id: 'list', description: 'List' }] })
  installAdapter({ files: pkg, origin })
  const local = await prepareInstalledAdapterPublishPackage(id)
  expect(local.bytes.equals(preview.bytes)).toBe(true)
  expect(local.sha256).toBe('sha256:' + createHash('sha256').update(local.bytes).digest('hex'))
  await expect(prepareAdapterPublishPackage(Buffer.from('not a zip'))).rejects.toThrow()
  await expect(prepareInstalledAdapterPublishPackage('../outside')).rejects.toThrow()
})

it('reads Hub detail and commands from the configured remote source', async () => {
  const request = vi.fn<typeof fetch>(async url => {
    const endpoint = String(url)
    if (endpoint === `${service}/api/v1/adapters/${id}`) return Response.json({ name: id, origin: 'user', publishedBy: 'example-publisher', author: 'example-owner', domains: ['example.com'], scenarios: [] })
    if (endpoint === `${service}/api/v1/adapters/${id}/commands`) return Response.json({ items: [{ commandName: 'list' }] })
    throw new Error('Unexpected request')
  })
  const updater = createAdapterUpdates({ source: createAdapterUpdateSource(service, request) })
  await expect(updater.detail(id)).resolves.toMatchObject({ name: id, uploader: 'example-publisher', domains: ['example.com'], commands: [{ commandName: 'list' }] })
  expect(request).toHaveBeenCalledTimes(2)
})

it('coalesces checks and updates a disabled Hub Adapter without enabling it', async () => {
  installAdapter({ files: files('1.0.0'), origin })
  expect(toggleDesktopAdapter(id)).toBe(false)
  const source = feed()
  const installed = vi.fn()
  const updater = createAdapterUpdates({ source, onInstalled: installed })
  expect(updater.snapshot().status).toBe('idle')
  const check = updater.startCheck()
  expect(updater.snapshot().status).toBe('checking')
  expect(updater.startCheck()).toBe(check)
  await check
  expect(source.index).toHaveBeenCalledTimes(1)
  expect(updater.snapshot().items[id]).toEqual({ currentVersion: '1.0.0', latestVersion: '1.1.0', status: 'available' })
  expect((await updater.apply(id, '1.1.0')).items[id].status).toBe('current')
  expect(source.download).toHaveBeenCalledWith(id, '1.1.0', expect.any(Function))
  expect(updater.updateTransfer()).toBeNull()
  expect(installed).toHaveBeenCalledWith(expect.objectContaining({ name: id }))
  expect(readDesktopAdapterCatalogInputs().state.selections[id]).toEqual({ source: 'disabled', resumeSource: 'user' })
  expect(toggleDesktopAdapter(id)).toBe(true)
})

it('reports real bytes for an installed Adapter update and clears failed transfers', async () => {
  installAdapter({ files: files('1.0.0'), origin })
  const source = feed()
  const download = vi.fn<ReturnType<typeof createAdapterUpdateSource>['download']>(async (_id, _version, report) => {
    report?.({ received: 760, total: 1000, elapsedMs: 500, bytesPerSecond: 1520 })
    throw new Error('Interrupted download')
  })
  const updater = createAdapterUpdates({ source: { ...source, download } })
  await updater.startCheck()
  const result = updater.apply(id, '1.1.0')
  expect(updater.updateTransfer()).toMatchObject({ name: id, status: 'downloading', receivedBytes: 760, totalBytes: 1000 })
  await expect(result).rejects.toThrow('Interrupted download')
  expect(updater.updateTransfer()).toBeNull()
})

it('accepts permission changes from the official channel and keeps a disabled built-in disabled', async () => {
  const pkg = files('1.0.0')
  const { digest } = validatePackageFiles(pkg)
  const builtin = path.join(root, 'builtin')
  for (const [relative, content] of pkg) {
    const target = path.join(builtin, id, relative)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }
  fs.writeFileSync(path.join(builtin, '.profile.json'), JSON.stringify({ schema_version: 1, profile: 'public', adapters: [{ name: id, version: '1.0.0', digest }], legacy: [] }))
  expect(toggleDesktopAdapter(id)).toBe(false)
  const untrusted = createAdapterUpdates({ source: feed(undefined, false) })
  await untrusted.startCheck()
  expect(untrusted.snapshot().items[id].status).toBe('unlisted')
  const expanded = createAdapterUpdates({ source: feed(files('1.1.0', ['example.com', 'example.org'])) })
  await expanded.startCheck()
  expect((await expanded.apply(id, '1.1.0')).items[id].currentVersion).toBe('1.1.0')
  expect(readDesktopAdapterCatalogInputs().state.installations[id]?.grants).toContain('host:example.org')
  expect(readDesktopAdapterCatalogInputs().state.selections[id]).toEqual({ source: 'disabled', resumeSource: 'user' })
  const untrustedAfterUpdate = createAdapterUpdates({ source: feed(undefined, false) })
  await untrustedAfterUpdate.startCheck()
  expect(untrustedAfterUpdate.snapshot().items[id].status).toBe('unlisted')
})

it('accepts permission changes when updating an installed package from Hub', async () => {
  installAdapter({ files: files('1.0.0'), origin })
  const updater = createAdapterUpdates({ source: feed(files('1.1.0', ['example.com', 'example.org'])) })
  await expect(updater.installFromHub(id, '1.1.0')).resolves.toEqual({ name: id, version: '1.1.0' })
  expect(readDesktopAdapterCatalogInputs().state.installations[id]?.grants).toContain('host:example.org')
  expect(describeDesktopAdapters().adapters.find(adapter => adapter.id === id)?.uploader).toBe('官方')
})

it.each([true, false])('switches a reviewed local copy to Hub and preserves enabled=%s', async enabled => {
  const local = installAdapter({ files: files('1.0.0'), origin: { kind: 'local' } })
  if (!enabled) toggleDesktopAdapter(id)
  const source = feed(undefined, false)
  const onInstalled = vi.fn()
  const updater = createAdapterUpdates({ source, onInstalled })
  await updater.startCheck()
  const item = updater.snapshot().items[id]
  expect(item).toMatchObject({ status: 'source-change', currentVersion: '1.0.0', latestVersion: '1.1.0',
    sourceChange: { service, uploader: 'example-user', localDigest: local.digest } })
  expect(await updater.listHub()).toMatchObject([{ action: null, unavailableReason: expect.stringContaining('已安装 Adapter') }])
  await expect(updater.installFromHub(id, '1.1.0')).rejects.toThrow('不可安装')
  const approval = { ...item.sourceChange, confirmed: true }
  for (const invalid of [undefined, true, item.sourceChange, { ...approval, confirmed: 'true' },
    { ...approval, service: 'https://other.example.org' }, { ...approval, uploader: 'someone-else' },
    { ...approval, sha256: 'wrong' }, { ...approval, localDigest: 'wrong' }, { ...approval, revision: -1 }]) {
    await expect(updater.apply(id, '1.1.0', invalid)).rejects.toThrow('确认切换')
  }
  expect(source.download).not.toHaveBeenCalled()
  const result = await updater.apply(id, '1.1.0', approval)
  expect(result.items[id]).toEqual({ currentVersion: '1.1.0', latestVersion: '1.1.0', status: 'current' })
  expect(readDesktopAdapterCatalogInputs().state.installations[id]?.origin).toEqual(origin)
  expect(describeDesktopAdapters().adapters[0]).toMatchObject({ uploader: 'example-user', managed: { enabled } })
  await expect(updater.apply(id, '1.1.0', approval)).rejects.toThrow()
  expect(source.download).toHaveBeenCalledOnce()
  expect(onInstalled).toHaveBeenCalledOnce()
  const newer = feed(files('1.2.0'), false)
  const next = createAdapterUpdates({ source: { ...newer, index: async () => {
    const release = (await newer.index()).get(id)!
    return new Map([[id, { ...release, version: '1.2.0' }]])
  } } })
  await next.startCheck()
  expect(next.snapshot().items[id].status).toBe('available')
  expect((await next.apply(id, '1.2.0')).items[id].status).toBe('current')
})

it('blocks stale reviews before download and protects edits made during download', async () => {
  const local = installAdapter({ files: files('1.0.0'), origin: { kind: 'local' } })
  const source = feed()
  const updater = createAdapterUpdates({ source })
  await updater.startCheck()
  const approval = () => ({ ...updater.snapshot().items[id].sourceChange, confirmed: true })
  const stale = approval()
  toggleDesktopAdapter(id)
  await expect(updater.apply(id, '1.1.0', stale)).rejects.toThrow('确认切换')
  expect(source.download).not.toHaveBeenCalled()
  const target = path.join(root, 'user', id, 'extension/commands/list.js')
  const download = source.download.getMockImplementation()!
  source.download.mockImplementation(async () => { fs.writeFileSync(target, '// edited'); return download() })
  const current = approval()
  await expect(updater.apply(id, '1.1.0', current)).rejects.toThrow('安装文件已变化')
  await expect(updater.apply(id, '1.1.0', current)).rejects.toThrow('安装文件已变化')
  expect(source.download).toHaveBeenCalledOnce()
  expect(fs.readFileSync(target, 'utf8')).toBe('// edited')
  expect(readDesktopAdapterCatalogInputs().state.installations[id]?.digest).toBe(local.digest)
})

it('refuses a source switch if the reviewed release or selection changes while downloading', async () => {
  installAdapter({ files: files('1.0.0'), origin: { kind: 'local' } })
  const source = feed()
  const updater = createAdapterUpdates({ source })
  await updater.startCheck()
  const approval = { ...updater.snapshot().items[id].sourceChange, confirmed: true }
  const download = source.download.getMockImplementation()!
  source.download.mockImplementation(async () => {
    source.index.mockImplementationOnce(feed(undefined, false).index)
    await updater.startCheck()
    return download()
  })
  await expect(updater.apply(id, '1.1.0', approval)).rejects.toThrow('状态已变化')
  expect(readDesktopAdapterCatalogInputs().state.installations[id]?.origin?.kind).toBe('local')
})

it.each(['permissions', 'checksum'])('keeps the original source on a failed %s check', async failure => {
  const local = installAdapter({ files: files('1.0.0'), origin: { kind: 'local' } })
  const source = feed(files('1.1.0', ['example.com', 'example.org']))
  if (failure === 'checksum') source.download.mockResolvedValue(Buffer.from('invalid'))
  const updater = createAdapterUpdates({ source })
  await updater.startCheck()
  const approval = { ...updater.snapshot().items[id].sourceChange, confirmed: true }
  const result = updater.apply(id, '1.1.0', approval)
  if (failure === 'permissions') await expect(result).rejects.toMatchObject({ code: 'ADAPTER_PERMISSION_CHANGE' })
  else await expect(result).rejects.toThrow('校验失败')
  expect(readDesktopAdapterCatalogInputs().state.installations[id]).toMatchObject({ digest: local.digest, origin: { kind: 'local' } })
  expect(updater.updateTransfer()).toBeNull()
})

it('does not switch equal, newer, other-Hub or development installs', async () => {
  const source = feed()
  const updater = createAdapterUpdates({ source })
  await updater.startCheck()
  for (const [version, from] of [['1.1.0', { kind: 'local' }], ['2.0.0', { kind: 'local' }],
    ['1.0.0', { kind: 'hub', service: 'https://other.example.org' }], ['1.0.0', { kind: 'development' }]] as const) {
    installAdapter({ files: files(version), origin: from, allowSourceChange: true, allowDowngrade: true })
    expect(updater.snapshot().items[id].sourceChange).toBeUndefined()
    await expect(updater.apply(id, '1.1.0', { confirmed: true })).rejects.toThrow()
  }
  expect(source.download).not.toHaveBeenCalled()
})

it('offers a local switch with catalog fallback only on a configured transport', async () => {
  installAdapter({ files: files('1.0.0'), origin: { kind: 'local' } })
  const request = vi.fn<typeof fetch>(async url => {
    if (String(url).startsWith('https:') || String(url).includes('/index?')) throw new Error('unavailable')
    return Response.json({ page: 1, pageSize: 100, total: 1, items: [{ name: id, version: '1.1.0',
      installable: true, artifact: { sha256: 'sha256:' + 'a'.repeat(64) } }] })
  })
  for (const protocol of ['https', 'http']) {
    const source = createAdapterUpdateSource(`${protocol}://example.com/hub`, request)
    const updater = createAdapterUpdates({ source })
    await updater.startCheck()
    expect(updater.snapshot().items[id].status).toBe(protocol === 'http' ? 'source-change' : 'unsupported')
  }
})

it('does not replace local sources or downgrade a newer installed version', async () => {
  const updater = createAdapterUpdates({ source: feed() })
  installAdapter({ files: files('1.0.0'), origin: { kind: 'generated' } })
  await updater.startCheck()
  expect(updater.snapshot().items[id].status).toBe('unsupported')
  await expect(updater.apply(id, '1.1.0')).rejects.toThrow()
  installAdapter({ files: files('2.0.0'), origin, allowSourceChange: true })
  expect(updater.snapshot().items[id].status).toBe('local-newer')
  await expect(updater.apply(id, '1.1.0')).rejects.toThrow()
})

it.each([
  ['different name', () => feed(files('1.1.0', undefined, 'other.example.com'))],
  ['different version', () => feed(files('1.2.0'))],
  ['wrong checksum', () => { const source = feed(); source.download.mockResolvedValue(Buffer.from('wrong')); return source }],
] as const)('keeps the original Adapter when a package has %s', async (_label, makeSource) => {
  const original = installAdapter({ files: files('1.0.0'), origin })
  const updater = createAdapterUpdates({ source: makeSource() })
  await updater.startCheck()
  await expect(updater.apply(id, '1.1.0')).rejects.toThrow()
  expect(readDesktopAdapterCatalogInputs().state.installations[id]?.digest).toBe(original.digest)
})

it('installs a Hub Adapter alongside an enabled package for the same host', async () => {
  const existing = 'existing.example.com'
  const peer = installAdapter({ files: files('1.0.0', ['example.com'], existing), origin: { kind: 'generated' } })
  const updater = createAdapterUpdates({ source: feed() })
  await expect(updater.installFromHub(id, '1.1.0')).resolves.toEqual({ name: id, version: '1.1.0' })
  expect(describeDesktopAdapters().adapters).toMatchObject([
    { id, managed: { enabled: true, version: '1.1.0', diagnostics: [] } },
    { id: existing, managed: { enabled: true, version: '1.0.0', digest: peer.digest, diagnostics: [] } },
  ])
  expect(readDesktopAdapterCatalogInputs().state.installations[existing]?.origin).toEqual({ kind: 'generated' })
})

it('rejects an update if the local selection changes during download', async () => {
  const original = installAdapter({ files: files('1.0.0'), origin })
  const source = feed()
  const download = source.download.getMockImplementation()!
  source.download.mockImplementation(async () => { toggleDesktopAdapter(id); return download() })
  const updater = createAdapterUpdates({ source })
  await updater.startCheck()
  await expect(updater.apply(id, '1.1.0')).rejects.toThrow('状态已变化')
  expect(readDesktopAdapterCatalogInputs().state.installations[id]?.digest).toBe(original.digest)
})

it('reports a failed check and retries without a stale available release', async () => {
  installAdapter({ files: files('1.0.0'), origin })
  const source = feed()
  const updater = createAdapterUpdates({ source })
  await updater.startCheck()
  source.index.mockRejectedValueOnce(new Error('network'))
  source.catalog.mockRejectedValueOnce(new Error('network'))
  await updater.startCheck()
  expect(updater.snapshot()).toMatchObject({ status: 'error', items: {} })
  await expect(updater.apply(id, '1.1.0')).rejects.toThrow('先检测')
  await updater.startCheck()
  expect(updater.snapshot().items[id].status).toBe('available')
})

it('lists and installs the selected Hub release, then reports it installed', async () => {
  const source = feed()
  const installed = vi.fn()
  const updater = createAdapterUpdates({ source, onInstalled: installed })
  expect(await updater.listHub()).toMatchObject([{ name: id, version: '1.1.0', action: 'install' }])
  await expect(updater.installFromHub(id, '1.0.0')).rejects.toThrow('不可安装')
  expect(source.download).not.toHaveBeenCalled()
  expect(await updater.installFromHub(id, '1.1.0')).toEqual({ name: id, version: '1.1.0' })
  expect(await updater.listHub()).toMatchObject([{ name: id, installedVersion: '1.1.0', action: null }])
  expect(readDesktopAdapterCatalogInputs().state.installations[id]?.origin).toEqual(origin)
  expect(installed).toHaveBeenCalledOnce()
})

it('runs three Hub downloads, reports progress, and drains the queue in order after failure', async () => {
  const names = Array.from({ length: 5 }, (_, i) => `queued-${i}.example.com`)
  const fixtures = new Map(await Promise.all(names.map(async name => {
    const bytes = await feed(files('1.1.0', [name], name)).download()
    const release = { version: '1.1.0', official: true, sha256: 'sha256:' + createHash('sha256').update(bytes).digest('hex') }
    return [name, { bytes, release }] as const
  })))
  const gates = new Map<string, () => void>()
  const source = {
    ...createAdapterUpdateSource(service),
    catalog: async () => [...fixtures].map(([name, { release }]) => ({ name, ...release, hasPublishedPackage: true, release })),
    download: vi.fn<ReturnType<typeof createAdapterUpdateSource>['download']>(async (name, _version, report) => {
      report?.({ received: 512, total: 1024, elapsedMs: 500, bytesPerSecond: 1024 })
      await new Promise<void>(resolve => gates.set(name, resolve))
      if (name === names[0]) throw new Error('fixture transfer failed')
      return fixtures.get(name)!.bytes
    }),
  }
  const updater = createAdapterUpdates({ source })
  const jobs = names.map(name => updater.installFromHub(name, '1.1.0'))
  const results = Promise.allSettled(jobs)
  await expect(updater.installFromHub(names[3], '1.1.0')).rejects.toThrow('已在下载队列')
  await vi.waitFor(() => expect([...gates.keys()]).toEqual(names.slice(0, 3)))
  expect(updater.hubTransfers()).toMatchObject([
    ...names.slice(0, 3).map(name => ({ name, status: 'downloading', receivedBytes: 512, totalBytes: 1024, bytesPerSecond: 1024, elapsedMs: 500 })),
    ...names.slice(3).map((name, index) => ({ name, status: 'queued', queuePosition: index + 1 })),
  ])
  gates.get(names[0])!()
  await vi.waitFor(() => expect([...gates.keys()]).toEqual(names.slice(0, 4)))
  gates.get(names[1])!()
  await vi.waitFor(() => expect([...gates.keys()]).toEqual(names))
  for (const name of names.slice(2)) gates.get(name)!()
  const settled = await results
  expect(settled.slice(1).flatMap(result => result.status === 'rejected' ? [String(result.reason)] : [])).toEqual([])
  expect(settled[0].status).toBe('rejected')
  expect(updater.hubTransfers()).toEqual([])
})

it('blocks replacing local packages or installing a mismatched Hub archive', async () => {
  const source = feed(files('1.1.0', undefined, 'other.example.com'))
  const updater = createAdapterUpdates({ source })
  await expect(updater.installFromHub(id, '1.1.0')).rejects.toThrow('名称或版本')
  expect(readDesktopAdapterCatalogInputs().state.installations[id]).toBeUndefined()
  const original = installAdapter({ files: files('1.0.0'), origin: { kind: 'generated' } })
  expect(await updater.listHub()).toMatchObject([{ name: id, installedVersion: '1.0.0', action: null }])
  await expect(updater.installFromHub(id, '1.1.0')).rejects.toThrow('不可安装')
  expect(readDesktopAdapterCatalogInputs().state.installations[id]?.digest).toBe(original.digest)
})

it('reads the WebCLI catalog across pages and keeps placeholders read-only', async () => {
  const digest = 'sha256:' + 'a'.repeat(64)
  const item = { name: id, display: 'Demo', version: '1.1.0', origin: 'official', publisherRole: 'admin',
    installable: true, artifact: { sha256: digest } }
  const request = vi.fn<typeof fetch>()
  request.mockResolvedValueOnce(Response.json({ page: 1, pageSize: 1, total: 2, items: [item] }))
  request.mockResolvedValueOnce(Response.json({ page: 2, pageSize: 1, total: 2, items: [
    { ...item, name: 'placeholder.example.com', installable: false },
  ] }))
  const source = createAdapterUpdateSource(service, request)
  expect(await source.catalog()).toMatchObject([
    { name: id, displayName: 'Demo', hasPublishedPackage: true, release: { sha256: digest, official: true } },
    { name: 'placeholder.example.com', hasPublishedPackage: false },
  ])
  expect(request.mock.calls[1][0]).toBe(service + '/api/v1/adapters?page_size=100&page=2&sort=name')
  expect(request).toHaveBeenCalledTimes(2)
})

it('hides unpublished Hub packages without dropping later pages or published local versions', async () => {
  installAdapter({ files: files('2.0.0'), origin })
  const placeholder = { name: 'placeholder.example.com', version: '0.0.0', origin: 'official', installable: false }
  const published = { name: id, version: '1.1.0', origin: 'official', publisherRole: 'admin',
    installable: true, artifact: { sha256: 'sha256:' + 'a'.repeat(64) } }
  const request = vi.fn<typeof fetch>(async url => {
    const params = new URL(String(url)).searchParams
    const page = Number(params.get('page'))
    const searching = params.get('q') === placeholder.name
    return Response.json({ page, pageSize: 1, total: searching ? 1 : 2,
      items: page === 1 ? [placeholder] : [published] })
  })
  const updater = createAdapterUpdates({ source: createAdapterUpdateSource(service, request) })
  await expect(updater.listHubPage(1, '')).resolves.toEqual({ items: [], page: 1, hasMore: true })
  await expect(updater.listHubPage(2, '')).resolves.toMatchObject({ page: 2, hasMore: false,
    items: [{ name: id, installedVersion: '2.0.0', action: null, unavailableReason: '本地版本更新，无需降级' }] })
  await expect(updater.listHubPage(1, placeholder.name)).resolves.toEqual({ items: [], page: 1, hasMore: false })
  expect((await updater.listHub()).map(item => item.name)).toEqual([id])
})

it('marks a local name missing only after a complete HTTPS catalog scan', async () => {
  const missing = 'missing.example.org'
  installAdapter({ files: files('1.0.0'), origin: { kind: 'generated' } })
  installAdapter({ files: files('1.0.0', ['example.org'], missing), origin: { kind: 'generated' } })
  const placeholder = { name: id, version: '0.0.0', installable: false }
  const listed = { name: 'other.example.net', version: '1.0.0', installable: false }
  let secondPage = listed
  const request = vi.fn<typeof fetch>(async input => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/index')) return Response.json({ channel: 'desktop', items: [] })
    const page = Number(url.searchParams.get('page'))
    return Response.json({ page, pageSize: 1, total: 2, items: [page === 1 ? placeholder : secondPage] })
  })
  const updater = createAdapterUpdates({ source: createAdapterUpdateSource(service, request) })
  await updater.startCheck()
  expect(updater.snapshot().items[id]).toEqual({ currentVersion: '1.0.0', status: 'unsupported' })
  expect(updater.snapshot().items[missing]).toMatchObject({ hubMissing: true, status: 'unsupported' })
  secondPage = placeholder
  await updater.startCheck()
  expect(updater.snapshot().status).toBe('ready')
  expect(updater.snapshot().items[missing].hubMissing).toBeUndefined()
})

it('falls back to a trusted catalog and applies a newer version from it', async () => {
  installAdapter({ files: files('1.0.0'), origin })
  const source = feed()
  source.index.mockRejectedValueOnce(new Error('old Hub'))
  const updater = createAdapterUpdates({ source })
  await updater.startCheck()
  expect(updater.snapshot().items[id]).toMatchObject({ latestVersion: '1.1.0', status: 'available' })
  expect((await updater.apply(id, '1.1.0')).items[id].status).toBe('current')
})

it('tries HTTPS and falls back to the configured HTTP Hub for catalog and release downloads', async () => {
  const endpoint = 'http://example.com/hub'
  installAdapter({ files: files('1.0.0'), origin: { kind: 'hub', service: endpoint } })
  const archive = await feed().download()
  const digestForArchive = 'sha256:' + createHash('sha256').update(archive).digest('hex')
  const releaseEntry = { name: id, version: '1.1.0', origin: 'official', publisherRole: 'admin', installable: true, artifact: { sha256: digestForArchive } }
  const request = vi.fn<typeof fetch>()
    .mockRejectedValueOnce(new Error('TLS unavailable'))
    .mockResolvedValueOnce(Response.json({ page: 1, pageSize: 100, total: 1,
      items: [releaseEntry],
    }))
    .mockResolvedValueOnce(Response.json({ page: 1, pageSize: 100, total: 1,
      items: [releaseEntry],
    }))
    .mockResolvedValueOnce(new Response(new Uint8Array(archive)))
  const updater = createAdapterUpdates({ source: createAdapterUpdateSource(endpoint, request) })
  expect(await updater.listHub()).toMatchObject([{ name: id, action: 'update', version: '1.1.0' }])
  await expect(updater.installFromHub(id, '1.1.0')).resolves.toMatchObject({ name: id, version: '1.1.0' })
  expect(request.mock.calls.map(call => String(call[0]))).toEqual([
    'https://example.com/hub/api/v1/adapters?page_size=100&page=1&sort=name',
    'http://example.com/hub/api/v1/adapters?page_size=100&page=1&sort=name',
    'http://example.com/hub/api/v1/adapters?page_size=100&page=1&sort=name',
    `http://example.com/hub/api/v1/adapters/${id}/download?version=1.1.0`,
  ])
})

it('allows a complete explicitly configured HTTP catalog for preview but rejects a silent downgrade', async () => {
  const request = vi.fn<typeof fetch>(async url => {
    if (String(url).startsWith('https:')) throw new Error('TLS unavailable')
    return Response.json({ page: 1, pageSize: 100, total: 1, items: [{ name: id, installable: false }] })
  })
  await expect(createAdapterUpdateSource('http://example.com/hub', request).catalogNames()).resolves.toEqual(new Set([id]))
  await expect(createAdapterUpdateSource('https://example.com/hub', request).catalogNames()).rejects.toThrow('Incomplete Adapter catalog')
})

it('reuses a matching ETag and refuses the website HTML fallback', async () => {
  const request = vi.fn<typeof fetch>()
  request.mockResolvedValueOnce(Response.json({ channel: 'desktop', items: [] }, { headers: { etag: '"index"' } }))
  request.mockResolvedValueOnce(new Response(null, { status: 304 }))
  request.mockResolvedValueOnce(new Response('<html></html>', { headers: { 'content-type': 'text/html' } }))
  const source = createAdapterUpdateSource(service, request)
  expect(await source.index()).toEqual(new Map())
  expect(await source.index()).toEqual(new Map())
  expect(request).toHaveBeenLastCalledWith(service + '/api/v1/adapters/index?channel=desktop', expect.objectContaining({
    headers: { 'If-None-Match': '"index"' }, redirect: 'error',
  }))
  await expect(source.index()).rejects.toThrow('release index')
})
