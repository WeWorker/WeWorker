import { afterEach, expect, it, vi } from 'vitest'
import type { Express } from 'express'
import type { Settings } from '../config.js'
import type { ProviderEntry } from '../llm-egress.js'
import { resolveConversationModelSettings } from '../conversation-models.js'
import { registerExplorationModelRoutes } from '../exploration-model-settings.js'
import { publicProviderSettings, savedModelConfigurationKey } from '../model-configurations.js'
import { desktopAccountKey } from '../provider-config.js'
import { builtinProviderAccess } from '../builtin-provider.js'
import { resolveWebwrightUpstreamConfig } from '../webwright-model-config.js'

vi.mock('../builtin-provider.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../builtin-provider.js')>()
  return { ...actual, builtinProviderAccess: vi.fn(() => { throw new Error('Unselected built-in must not be resolved') }) }
})

// Optional providers need not be present in the build running this suite.
vi.mock('../provider-config.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../provider-config.js')>()
  const baseUrl = 'http://127.0.0.1:54321/v1'
  const provider: ProviderEntry = { id: 'fixture-account', name: 'Example account', desktopAccount: true,
    models: ['example-model'], defaultModel: 'example-model', authType: 'auth_token',
    weworker: { baseUrl, protocol: 'anthropic_messages' },
    webwright: { baseUrl, protocol: 'anthropic_messages', modelClass: 'anthropic', structuredOutput: 'anthropic_tool' } }
  return { ...actual, CONFIGURED_PROVIDERS: [...actual.CONFIGURED_PROVIDERS, provider], desktopAccountKey: vi.fn(actual.desktopAccountKey) }
})

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks() })

const account = { provider: 'example-account-config', model: 'example-model' }
const other = { provider: 'example-custom', model: 'example-custom-model' }
function fixture() {
  const common = { base_url: 'https://example.org/v1', openai_base_url: '', context_limit: 128000, auth_type: 'api_key' as const }
  return { active_provider: 'fixture-account', active_model_configuration: account.provider, model: account.model,
    api_key: 'placeholder-stale-active-key', context_limit: 128000, model_configurations: {
      [account.provider]: { ...common, provider_id: 'fixture-account', model: account.model, api_key: 'placeholder-binding' },
      [other.provider]: { ...common, provider_id: 'custom', model: other.model, api_key: 'placeholder-custom-key' },
    } } as Settings
}

function routes(initialSettings = fixture()) {
  let settings = initialSettings
  const handlers = new Map<string, Function>()
  const app = Object.fromEntries(['get', 'post'].map(method => [method,
    (route: string, handler: Function) => handlers.set(`${method} ${route}`, handler)])) as unknown as Express
  registerExplorationModelRoutes(app, { getSettings: () => settings, updateSettings: patch => (settings = { ...settings, ...patch }),
    fetchImpl: async () => Response.json({ content: [{ type: 'tool_use', name: 'connection_check', input: { status: 'ok' } }] }) })
  return async (method: 'get' | 'post', path = '', body?: unknown, query?: unknown) => {
    const res = { json: vi.fn(), status: vi.fn().mockReturnThis() }
    await handlers.get(`${method} /settings/exploration-model${path}`)!({ body, query }, res)
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('placeholder-')
    return { status: res.status.mock.calls[0]?.[0] || 200, data: res.json.mock.calls[0][0] }
  }
}

it('binds only the selected account for runtime; neither target may reveal it', () => {
  vi.stubEnv('WEWORKER_MODEL_ACCOUNT_NONCE', 'placeholder-nonce')
  const settings = fixture()
  expect(publicProviderSettings(settings)[account.provider].has_key).toBe(true)
  expect(desktopAccountKey).not.toHaveBeenCalled()
  expect(resolveConversationModelSettings(settings, account).api_key).toBe('placeholder-nonce.placeholder-binding')
  expect(resolveWebwrightUpstreamConfig(settings)).toMatchObject({ provider_id: 'fixture-account',
    api_key: 'placeholder-nonce.placeholder-binding', base_url: 'http://127.0.0.1:54321/v1' })
  for (const target of ['weworker', 'webwright'] as const) {
    expect(() => savedModelConfigurationKey(settings, account.provider, target)).toThrow(/不支持查看/)
    expect(() => savedModelConfigurationKey(settings, 'fixture-account', target)).toThrow(/不支持查看/)
  }
  const activePreset = { ...settings, active_model_configuration: '', api_key: 'placeholder-old-nonce.placeholder-binding' }
  expect(resolveWebwrightUpstreamConfig(activePreset).api_key).toBe('placeholder-nonce.placeholder-binding')
})

it('can list, probe and switch out of a disconnected selected account without resolving unrelated credentials', async () => {
  vi.stubEnv('WEWORKER_MODEL_ACCOUNT_NONCE', '')
  const call = routes()
  const { data, status } = await call('get')
  expect(status).toBe(200)
  expect(data).toMatchObject({ selected_provider: account.provider, effective_model: '', status: 'pending' })
  expect(data.providers.find((p: { id: string }) => p.id === account.provider)).toMatchObject({ has_key: false, configured: false })
  expect(data.providers.find((p: { id: string }) => p.id === other.provider)).toMatchObject({ configured: true })
  expect(await call('post', '/resolve', { selection: account })).toMatchObject({ status: 400, data: { detail: expect.any(String) } })
  vi.mocked(desktopAccountKey).mockClear()
  for (const prefix of ['', '__exploration__:']) {
    const selection = { ...other, provider: prefix + other.provider }
    expect(await call('post', '/resolve', { selection })).toMatchObject({ status: 200, data: { selection, effective_model: other.model } })
  }
  expect(await call('post', '/probe', other)).toMatchObject({ status: 200, data: { ok: true } })
  expect(await call('post', '/selection', other)).toMatchObject({ status: 200, data: { selected_provider: other.provider } })
  expect(await call('get', '', undefined, { configuration: 'missing' })).toMatchObject({ status: 400, data: { detail: expect.any(String) } })
  expect(desktopAccountKey).not.toHaveBeenCalled()
  expect(builtinProviderAccess).not.toHaveBeenCalled()
})

it('keeps a different configuration selectable when an optional deployment URL is invalid', async () => {
  vi.stubEnv('WEWORKER_BANK_CODING_BASE_URL', 'not-a-url')
  vi.stubEnv('WEWORKER_PROVIDER_DEPLOYMENTS_FILE', 'missing-example-deployment.json')
  const call = routes({ ...fixture(), active_provider: 'bank_coding', active_model_configuration: '' })
  expect(await call('get')).toMatchObject({ status: 200, data: { unavailable: true, selected_provider: 'bank_coding' } })
  expect(await call('post', '/resolve', { selection: other })).toMatchObject({ status: 200, data: { effective_model: other.model } })
})

it('never borrows the active credential for a named account with no stored binding', () => {
  vi.stubEnv('WEWORKER_MODEL_ACCOUNT_NONCE', 'placeholder-nonce')
  const settings = fixture()
  settings.model_configurations![account.provider].api_key = ''
  expect(publicProviderSettings(settings)[account.provider].has_key).toBe(false)
  expect(resolveConversationModelSettings(settings, account).api_key).toBe('')
  expect(() => resolveWebwrightUpstreamConfig(settings)).toThrow(/API Key/)
})
