import fs from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { importDiscoveredProviders, publicDiscoveredProviders } from '../provider-discovery.js'
import { activateModelConfiguration, getModelConfiguration, publicModelConfigurations, savedModelConfigurationKey } from '../model-configurations.js'
import { getProvider } from '../provider-registry.js'
import { isBuiltinProvider } from '../builtin-provider.js'
import { configuredModel } from '../provider-config.js'
import type { Settings } from '../config.js'

const source = fs.readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
function fixture() {
  let state = { active_provider: 'anthropic', api_key: 'fixture-current-key', model_configurations: {} } as Settings
  const discoverLocalProviders = vi.fn(async () => ({ providers: [{ sourceId: 'fixture-source', product: 'Claude Code',
    configuration: { name: 'Claude Code', provider_id: 'custom', model: 'fixture-model',
      api_key: 'fixture-imported-key', base_url: 'https://example.com', auth_type: 'api_key',
      external_source_id: 'fixture-source' } }, { sourceId: 'fixture-second', product: 'Codex',
    configuration: { name: 'Codex', provider_id: 'custom', model: 'fixture-second-model',
      api_key: 'fixture-second-key', base_url: 'https://example.org', auth_type: 'auth_token',
      external_source_id: 'fixture-second' } }], issues: [] }))
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  const updateSettings = vi.fn(patch => { state = { ...state, ...patch }; return state })
  const context = vm.createContext({
    discoverLocalProviders, importDiscoveredProviders, publicDiscoveredProviders, savedModelConfigurationKey, getSettings: () => state, updateSettings,
    activateModelConfiguration, getModelConfiguration, getProvider, isBuiltinProvider, configuredModel,
    buildSettingsResponse: (settings: Settings) => ({ providers: publicModelConfigurations(settings) }),
    app: { post: (url: string, handler: any) => routes.set(url, handler) },
  })
  const from = source.indexOf('async function detectLocalProviders(')
  const to = source.indexOf("app.post('/settings/provider/add'", from)
  vm.runInContext(ts.transpileModule(source.slice(from, to), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, context)
  const switchFrom = source.indexOf("app.post('/settings/extensions/model-discovery'")
  const switchTo = source.indexOf("app.post('/settings/permissions'", switchFrom)
  vm.runInContext(ts.transpileModule(source.slice(switchFrom, switchTo), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, context)
  const onboardingFrom = source.indexOf("app.post('/settings/onboarding/complete'")
  const onboardingTo = source.indexOf('\napp.post(', onboardingFrom + 1)
  vm.runInContext(ts.transpileModule(source.slice(onboardingFrom, onboardingTo), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, context)
  const response = () => ({ json: vi.fn(), status: vi.fn().mockReturnThis(), setHeader: vi.fn() })
  return { context, discoverLocalProviders, updateSettings, routes, response, state: () => state }
}

describe('provider discovery API and startup', () => {
  it('offers startup imports and activates only the model chosen during onboarding', async () => {
    const f = fixture()
    Object.assign(f.state(), { onboarding_completed: false, api_key: '' })
    const scan = f.response()
    await f.routes.get('/settings/provider/detect-and-import')!({}, scan)
    expect(f.state().onboarding_completed).toBe(false)
    expect(f.state().active_model_configuration).toBeUndefined()
    expect(scan.json.mock.calls[0][0].providers['model-discovered-fixture-second']).toMatchObject({
      external_source_id: 'fixture-second', model: 'fixture-second-model', has_key: true,
    })

    const complete = f.response()
    await f.routes.get('/settings/onboarding/complete')!({ body: { provider: 'model-discovered-fixture-second' } }, complete)
    expect(complete.status).not.toHaveBeenCalled()
    expect(f.state()).toMatchObject({
      onboarding_completed: true, active_model_configuration: 'model-discovered-fixture-second', model: 'fixture-second-model',
    })
  })

  it('completes a preset only after its selected model has been saved', async () => {
    const f = fixture()
    f.state().api_key_deepseek = 'fixture-deepseek-key'
    f.state().model_deepseek = 'deepseek-fixture-model'
    const res = f.response()
    await f.routes.get('/settings/onboarding/complete')!({ body: { provider: 'deepseek' } }, res)
    expect(res.status).not.toHaveBeenCalled()
    expect(f.state()).toMatchObject({ active_provider: 'deepseek', model: 'deepseek-fixture-model', onboarding_completed: true })
  })

  it('rejects a preset onboarding completion without a selected model', async () => {
    const f = fixture()
    f.state().api_key_deepseek = 'fixture-deepseek-key'
    const res = f.response()
    await f.routes.get('/settings/onboarding/complete')!({ body: { provider: 'deepseek' } }, res)
    expect(res.status).toHaveBeenCalledWith(400)
  })

  it('reveals the saved configuration key rather than rescanning a changed source', async () => {
    const f = fixture()
    f.state().model_configurations = { 'model-fixture': {
      provider_id: 'custom', api_key: 'fixture-saved-edited-key', openai_api_key: 'fixture-exploration-key',
    } as any }
    const route = f.routes.get('/settings/provider/reveal-key')!
    const res = f.response()
    await route({ body: { provider: 'model-fixture' } }, res)
    expect(res.json).toHaveBeenCalledWith({ api_key: 'fixture-saved-edited-key' })
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store')
    const exploration = f.response()
    await route({ body: { provider: 'model-fixture', target: 'webwright' } }, exploration)
    expect(exploration.json).toHaveBeenCalledWith({ api_key: 'fixture-exploration-key' })
    expect(f.discoverLocalProviders).not.toHaveBeenCalled()
    expect(f.updateSettings).not.toHaveBeenCalled()
  })

  it('rejects built-in keys, ambiguous requests, invalid targets and missing configurations', async () => {
    const f = fixture()
    const route = f.routes.get('/settings/provider/reveal-key')!
    for (const body of [{ provider: 'builtin' }, { provider: 'missing' },
      { provider: 'anthropic', target: 'other' }, { provider: 'anthropic', source_id: 'fixture-source' }]) {
      const res = f.response()
      await route({ body }, res)
      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json.mock.calls[0][0]).not.toHaveProperty('api_key')
    }
    const empty = f.response()
    await route({ body: { provider: 'anthropic' } }, empty)
    expect(empty.status).toHaveBeenCalledWith(404)
    f.state().api_key_anthropic = 'fixture-legacy-key'
    const legacy = f.response()
    await route({ body: { provider: 'anthropic' } }, legacy)
    expect(legacy.json).toHaveBeenCalledWith({ api_key: 'fixture-legacy-key' })
    expect(f.discoverLocalProviders).not.toHaveBeenCalled()
  })

  it('scans without writing settings or returning credentials', async () => {
    const f = fixture()
    const res = f.response()
    await f.routes.get('/settings/provider/detect')!({}, res)
    expect(f.updateSettings).not.toHaveBeenCalled()
    const data = res.json.mock.calls[0][0]
    expect(data.candidates).toHaveLength(2)
    expect(data.candidates[0]).toMatchObject({ source_id: 'fixture-source', imported: false })
    expect(JSON.stringify(data)).not.toContain('fixture-imported-key')
    expect(JSON.stringify(data)).not.toContain('fixture-second-key')
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store')
  })

  it('automatically imports a validated preset during an interactive scan and shows failed candidates', async () => {
    const f = fixture()
    const discovered = await f.discoverLocalProviders()
    const providers = [
      { ...discovered.providers[0], presetWorkshop: true, validation: { ok: true, reason: '', detail: '' } },
      { ...discovered.providers[1], validation: { ok: false, reason: 'auth', detail: 'Fixture auth failure' } },
    ]
    f.discoverLocalProviders.mockResolvedValue({ ...discovered, providers })
    const res = f.response()
    await f.routes.get('/settings/provider/detect')!({}, res)
    expect(f.updateSettings).toHaveBeenCalledOnce()
    const data = res.json.mock.calls[0][0]
    expect(data.candidates).toMatchObject([
      { imported: true, preset_workshop: true },
      { imported: false, validation: { ok: false, reason: 'auth' } },
    ])
    expect(data.settings).toBeDefined()
    expect(JSON.stringify(data)).not.toContain('fixture-imported-key')
  })

  it('imports only the selected source and handles concurrent duplicate requests once', async () => {
    const f = fixture()
    const responses = [f.response(), f.response()]
    await Promise.all(responses.map(res => f.routes.get('/settings/provider/import')!({ body: { source_id: 'fixture-source', api_key: 'fixture-untrusted-key' } }, res)))
    expect(f.updateSettings).toHaveBeenCalledOnce()
    expect(Object.keys(f.state().model_configurations!)).toHaveLength(1)
    expect(responses[0].json.mock.calls[0][0].imported_provider).toBe('model-discovered-fixture-source')
    expect(responses[1].json.mock.calls[0][0].imported_provider).toBe('model-discovered-fixture-source')
    expect(Object.values(f.state().model_configurations!)[0].api_key).toBe('fixture-imported-key')
    expect(f.state().active_provider).toBe('anthropic')
    expect(JSON.stringify(responses.map(res => res.json.mock.calls))).not.toContain('fixture-imported-key')
    expect(responses[0].setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store')
    const scan = f.response()
    await f.routes.get('/settings/provider/detect')!({}, scan)
    expect(scan.json.mock.calls[0][0].candidates[0].imported).toBe(true)
    expect(scan.json.mock.calls[0][0].candidates[1].imported).toBe(false)
  })

  it('rejects missing or stale source IDs without importing any configuration', async () => {
    const f = fixture()
    const invalid = f.response()
    await f.routes.get('/settings/provider/import')!({ body: {} }, invalid)
    expect(invalid.status).toHaveBeenCalledWith(400)
    expect(f.discoverLocalProviders).not.toHaveBeenCalled()
    const stale = f.response()
    await f.routes.get('/settings/provider/import')!({ body: { source_id: 'fixture-gone' } }, stale)
    expect(stale.status).toHaveBeenCalledWith(404)
    expect(f.updateSettings).not.toHaveBeenCalled()
  })

  it('persists only boolean startup discovery settings', async () => {
    const f = fixture()
    const route = f.routes.get('/settings/extensions/model-discovery')!
    const invalid = f.response()
    await route({ body: { model_discovery_enabled: 'false' } }, invalid)
    expect(invalid.status).toHaveBeenCalledWith(400)
    expect(f.updateSettings).not.toHaveBeenCalled()
    for (const enabled of [false, true]) {
      await route({ body: { model_discovery_enabled: enabled } }, f.response())
      expect(f.state().model_discovery_enabled).toBe(enabled)
    }
  })

  it('does not return filesystem errors or credential values', async () => {
    const f = fixture()
    f.discoverLocalProviders.mockRejectedValueOnce(new Error('fixture-sensitive-path-and-key'))
    const res = f.response()
    await f.routes.get('/settings/provider/detect')!({}, res)
    expect(res.status).toHaveBeenCalledWith(500)
    expect(res.json).toHaveBeenCalledWith({ detail: '自动识别暂时失败，请稍后重试' })
    expect(f.updateSettings).not.toHaveBeenCalled()
  })

  it.each([undefined, true, false].flatMap(enabled =>
    ['none', 'recovered', 'error'].map(recovery => ({ enabled, recovery })),
  ))('honors discovery=$enabled with scheduled task recovery=$recovery', async ({ enabled, recovery }) => {
    const order: string[] = []
    const recoverInterruptedScheduledTasks = vi.fn(() => {
      order.push('recover')
      if (recovery === 'error') throw new Error('fixture recovery failure')
      return recovery === 'recovered' ? { failed: 3, pruned: 3 } : { failed: 0, pruned: 0 }
    })
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const server = { on: vi.fn() }
    const context = vm.createContext({
      initSettings: async () => order.push('init'),
      detectLocalProviders: async () => { order.push('detect'); throw new Error('fixture failure') },
      store: {
        recoverInterruptedScheduledTasks,
        ensureScheduledTaskHistoryProject: () => { order.push('history'); return { project: null } },
      },
      getSettings: () => ({ model_discovery_enabled: enabled, scheduled_task_history_limit: 50 }),
      startConfiguredChannels: async () => order.push('channels'),
      app: { listen: (_port: unknown, _host: unknown, callback: () => void) => { order.push('listen'); callback(); return server } },
      PORT: 0, log, scheduler: { start: () => order.push('scheduler') },
      adapterUpdates: { startCheck: async () => order.push('adapter-update-check') },
    })
    const from = source.indexOf('async function bootstrap():')
    const to = source.indexOf('\nbootstrap().catch', from)
    vm.runInContext(ts.transpileModule(source.slice(from, to), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText, context)
    await context.bootstrap()
    expect(server.on).toHaveBeenCalledExactlyOnceWith('error', expect.any(Function))
    expect(order).toEqual([
      'init', ...(enabled === false ? [] : ['detect']),
      'recover', 'history', 'channels', 'listen', 'scheduler', 'adapter-update-check',
    ])
    expect(server.on).toHaveBeenCalledWith('error', expect.any(Function))
    expect(recoverInterruptedScheduledTasks).toHaveBeenCalledExactlyOnceWith(50)
    if (recovery === 'recovered') {
      expect(log.warn).toHaveBeenCalledExactlyOnceWith('scheduled task recovery', {
        interrupted_executions: 3, pruned_conversations: 3,
      })
    } else {
      expect(log.warn).not.toHaveBeenCalled()
    }
    if (recovery === 'error') {
      expect(log.error).toHaveBeenCalledExactlyOnceWith('scheduled task recovery failed', expect.stringContaining('fixture recovery failure'))
    } else {
      expect(log.error).not.toHaveBeenCalled()
    }
  })
})


describe('one-click discovery import', () => {
  it('imports new connections once, preserves selection, and never returns credentials', async () => {
    const f = fixture()
    const route = f.routes.get('/settings/provider/detect-and-import')!
    const responses = [f.response(), f.response()]
    await Promise.all(responses.map(res => route({}, res)))
    expect(f.updateSettings).toHaveBeenCalledOnce()
    expect(responses[0].json.mock.calls[0][0].discovery).toMatchObject({ imported: 2, existing: 0, skipped: 0 })
    expect(responses[1].json.mock.calls[0][0].discovery.imported).toBe(0)
    expect(f.state().active_provider).toBe('anthropic')
    expect(JSON.stringify(responses.map(res => res.json.mock.calls))).not.toContain('fixture-imported-key')
  })

  it('reports invalid candidates and read failures without importing them', async () => {
    const f = fixture()
    const original = await f.discoverLocalProviders()
    f.discoverLocalProviders.mockResolvedValueOnce({ providers: original.providers.map(item => ({ ...item,
      validation: { ok: false, reason: 'auth', detail: 'fixture failure' },
    })), issues: ['CodeBuddy'] } as any)
    const res = f.response()
    await f.routes.get('/settings/provider/detect-and-import')!({}, res)
    expect(f.updateSettings).not.toHaveBeenCalled()
    expect(res.json.mock.calls[0][0].discovery).toMatchObject({ imported: 0, skipped: 2, issues: ['CodeBuddy'] })
  })
})
