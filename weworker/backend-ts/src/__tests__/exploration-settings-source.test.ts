import { describe, expect, it } from 'vitest'
import type { Express } from 'express'
import type { Settings } from '../config.js'
import { createExplorationModelService, defaultExplorationModel, registerExplorationModelRoutes } from '../exploration-model-settings.js'
import { resolveAnthropicEndpoint } from '../llm-egress.js'
import { getProvider } from '../provider-registry.js'
import { resolveWebwrightModelConfig } from '../webwright-model-config.js'
import { resolveConversationModelSettings } from '../conversation-models.js'

function settings(): Settings {
  return {
    active_provider: 'builtin', model: 'ark-code-latest', context_limit: 200000,
    model_configurations: {
      'configured-custom': { provider_id: 'custom', name: 'Example exploration', api_key: 'placeholder-chat-key',
        model: 'chat-model', base_url: 'https://example.com/chat', auth_type: 'api_key', context_limit: 128000,
        models_url: 'https://example.com/catalog', models_url_is_full: true,
        openai_base_url: 'https://example.org/explore/v1', openai_api_key: 'placeholder-explore-key', openai_model: 'explore-model',
        openai_models_url: 'https://example.org/catalog', openai_models_url_is_full: true },
      'chat-only': { provider_id: 'custom', name: 'Chat only', api_key: 'placeholder-chat-only-key', model: 'chat-model',
        base_url: 'https://example.com/chat', auth_type: 'api_key', context_limit: 200000, openai_base_url: '' },
    },
    exploration_active_provider: 'custom',
    exploration_providers: { custom: { api_key: 'placeholder-stale-key', model: 'stale-model',
      base_url: 'https://example.com/stale', protocol: 'anthropic_messages', auth_type: 'api_key' },
      'configured-custom': { api_key: 'placeholder-stale-key', model: 'stale-model',
        base_url: 'https://example.com/stale', protocol: 'anthropic_messages', auth_type: 'api_key' } },
  } as unknown as Settings
}

describe('exploration reads the unified primary model configuration', () => {
  it.each(['glm', 'deepseek'])('shares the fixed %s supplier key and Anthropic protocol across chat and exploration', id => {
    const saved = { ...settings(), [`api_key_${id}`]: 'placeholder-shared-supplier-key', [`model_${id}`]: '' }
    const before = structuredClone(saved)
    expect(resolveConversationModelSettings(saved, { provider: id, model: 'fixture-session-model' })).toMatchObject({
      api_key: 'placeholder-shared-supplier-key', active_weworker_protocol: 'anthropic_messages',
    })
    expect(resolveWebwrightModelConfig({ ...saved, exploration_model_selection: { provider: `__exploration__:${id}`, model: 'fixture-session-model' } }))
      .toMatchObject({ api_key: 'placeholder-shared-supplier-key', protocol: 'anthropic_messages', model: 'fixture-session-model' })
    expect(saved).toEqual(before)
  })

  it('marks fixed supplier entries for display and treats single-interface custom configurations as configured', () => {
    const providers = createExplorationModelService().status(settings()).providers
    for (const id of ['glm', 'deepseek', 'openai', 'qwen']) {
      expect(providers.find(item => item.id === id)).toMatchObject({ fixed_provider: true, configured: false, has_key: false })
    }
    expect(providers.find(item => item.id === 'chat-only')).toMatchObject({ fixed_provider: false, configured: true })
  })

  it.each(['configured-custom', '__exploration__:configured-custom', '__exploration__'])('resolves %s from primary model settings only', provider => {
    const saved = { ...settings(), exploration_active_provider: 'configured-custom',
      exploration_model_selection: { provider, model: 'session-model' } }
    expect(resolveConversationModelSettings(saved, saved.exploration_model_selection)).toMatchObject({
      api_key: 'placeholder-chat-key', base_url: 'https://example.com/chat', model: 'session-model',
    })
    expect(resolveWebwrightModelConfig(saved)).toMatchObject({
      api_key: 'placeholder-chat-key',
      base_url: 'https://example.com/chat',
      protocol: 'anthropic_messages',
      model: 'session-model',
    })
  })

  it('defaults to the active primary model configuration and ignores retired defaults', () => {
    const saved = { ...settings(), active_provider: 'custom', active_model_configuration: 'configured-custom' }
    expect(defaultExplorationModel(saved)).toMatchObject({ provider: 'configured-custom', model: 'chat-model' })
    expect(resolveWebwrightModelConfig(saved)).toMatchObject({ model: 'chat-model', api_key: 'placeholder-chat-key' })
    expect(createExplorationModelService().status(saved, 'configured-custom')).toMatchObject({
      configured_model: 'chat-model', configured_base_url: 'https://example.com/chat', protocol: 'anthropic_messages' })
  })

  it('uses a chat-only Anthropic configuration directly without requiring an OpenAI address', () => {
    const saved = { ...settings(), exploration_model_selection: { provider: 'chat-only', model: 'session-model' } }
    expect(resolveWebwrightModelConfig(saved)).toMatchObject({
      protocol: 'anthropic_messages',
      model_class: 'anthropic',
      base_url: 'https://example.com/chat',
      api_key: 'placeholder-chat-only-key',
      model: 'session-model',
    })
  })

  it('uses the preset primary key and Anthropic endpoint even when stale exploration fields exist', () => {
    const saved = settings()
    saved.model_configurations!['preset'] = { ...saved.model_configurations!['configured-custom'], provider_id: 'deepseek' }
    expect(resolveWebwrightModelConfig({ ...saved, exploration_model_selection: { provider: 'preset', model: 'deepseek-chat' } }))
      .toMatchObject({ protocol: 'anthropic_messages', api_key: 'placeholder-chat-key', base_url: getProvider('deepseek')!.weworker.baseUrl })
  })

  it('lists configured primary interfaces by their settings name and excludes unconfigured entries', () => {
    const saved = settings(), before = structuredClone(saved)
    const providers = createExplorationModelService().status(saved).providers.filter(item => item.configured)
    expect(providers.find(item => item.id === 'configured-custom')).toMatchObject({ name: 'Example exploration',
      model: 'chat-model', base_url: 'https://example.com/chat', selection_provider: '__exploration__:configured-custom' })
    expect(providers.find(item => item.id === 'chat-only')).toMatchObject({ name: 'Chat only', configured: true })
    expect(providers.some(item => item.id === 'custom')).toBe(false)
    expect(JSON.stringify(providers)).not.toContain('placeholder-')
    expect(saved).toEqual(before)
  })

  it('uses the selected primary interface key, protocol, model and context despite stale independent settings', () => {
    const saved = settings()
    const selection = { provider: '__exploration__:configured-custom', model: 'explore-session', thinking_effort: 'high' as const }
    expect(resolveWebwrightModelConfig({ ...saved, exploration_model_selection: selection })).toMatchObject({
      base_url: 'https://example.com/chat', api_key: 'placeholder-chat-key', protocol: 'anthropic_messages',
      model: 'explore-session', context_limit: 128000, thinking_effort: 'high',
    })
    saved.model_configurations!['configured-custom'].api_key = 'placeholder-updated-key'
    expect(resolveWebwrightModelConfig({ ...saved, exploration_model_selection: selection }).api_key).toBe('placeholder-updated-key')
    saved.model_configurations!['configured-custom'].base_url = ''
    saved.base_url_custom = 'https://example.org/unrelated'
    expect(() => resolveWebwrightModelConfig({ ...saved, exploration_model_selection: selection })).toThrow(/接口地址/)
  })

  it('supports the legacy custom primary settings fields without reading the independent custom entry', () => {
    const saved = { ...settings(), api_key_custom: 'placeholder-custom-chat', model_custom: 'custom-chat',
      base_url_custom: 'https://example.org/exact/messages?version=1', base_url_is_full_custom: true }
    expect(createExplorationModelService().status(saved).providers.find(item => item.id === 'custom')).toMatchObject({
      configured: true, model: 'custom-chat' })
    expect(resolveWebwrightModelConfig({ ...saved, exploration_model_selection: { provider: '__exploration__:custom', model: 'custom-chat' } }))
      .toMatchObject({ base_url: saved.base_url_custom, base_url_is_full: true, api_key: 'placeholder-custom-chat', protocol: 'anthropic_messages' })
  })

  it('detects and runs the built-in model through its primary Anthropic endpoint', async () => {
    const saved = { ...settings(), api_key: '', active_provider: 'builtin', active_model_configuration: '', model: 'ark-code-latest' }
    const selection = { provider: 'builtin', model: 'ark-code-latest' }
    const candidate = { ...saved, exploration_model_selection: selection }
    const config = resolveWebwrightModelConfig(candidate)
    const provider = getProvider('builtin')!
    expect(config).toMatchObject({ protocol: 'anthropic_messages', model_class: 'anthropic',
      base_url: provider.weworker.baseUrl, model: provider.defaultModel, structured_output: 'anthropic_tool' })
    const requests: Array<{ url: string; headers: Headers; body: any }> = []
    const fetchImpl: typeof fetch = async (url, options) => {
      requests.push({ url: String(url), headers: new Headers(options?.headers), body: JSON.parse(String(options?.body)) })
      return Response.json({ content: [{ type: 'tool_use', name: 'connection_check', input: { status: 'ok' } }] })
    }
    expect((await createExplorationModelService(fetchImpl).check(candidate, true)).ok).toBe(true)
    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe(resolveAnthropicEndpoint({ base_url: provider.weworker.baseUrl }))
    expect(requests[0].headers.has('x-api-key')).toBe(false)
    expect(requests[0].headers.get('authorization')).toMatch(/^Bearer /)
    expect(requests[0].body).toMatchObject({ model: provider.defaultModel, stream: false })
  })

  it('lists a fresh fixed supplier catalog before any model is selected', async () => {
    const saved = { ...settings(), model: '', model_deepseek: '', api_key_deepseek: 'placeholder-preset-key' }
    const before = structuredClone(saved)
    const requests: Array<{ url: string; authorization: string | null; body: unknown }> = []
    const handlers = new Map<string, Function>()
    registerExplorationModelRoutes({ get() {}, post: (route: string, handler: Function) => handlers.set(route, handler) } as unknown as Express,
      { getSettings: () => saved, updateSettings: () => { throw new Error('must not write settings') },
        fetchImpl: async (url, options) => {
          requests.push({ url: String(url), authorization: new Headers(options?.headers).get('authorization'), body: options?.body })
          return Response.json({ data: [{ id: 'fixture-preset-model' }] })
        } })
    let data: any, status = 200
    const response = { json(value: unknown) { data = value; return this }, status(value: number) { status = value; return this } }
    await handlers.get('/settings/exploration-model/models')!({ body: { provider: '__exploration__:deepseek' } }, response)
    expect(status).toBe(200)
    expect(data.models).toEqual(['fixture-preset-model'])
    expect(requests).toEqual([{ url: expect.stringMatching(/\/models$/), authorization: 'Bearer placeholder-preset-key', body: undefined }])
    expect(saved).toEqual(before)
  })

  it('uses the shared chat catalog before a model is selected and ignores obsolete Workshop catalog fields', async () => {
    const saved = settings()
    const configuration = saved.model_configurations!['configured-custom']
    Object.assign(configuration, { model: '', weworker_protocol: 'openai_chat_completions',
      base_url: 'https://example.com/infer', base_url_is_full: true,
      models_url: 'https://example.com/catalog', models_url_is_full: true })
    const before = structuredClone(saved)
    const requests: Array<{ url: string; key: string | null }> = []
    const handlers = new Map<string, Function>()
    registerExplorationModelRoutes({ get() {}, post: (route: string, handler: Function) => handlers.set(route, handler) } as unknown as Express,
      { getSettings: () => saved, updateSettings: () => { throw new Error('must not write settings') },
        fetchImpl: async (url, options) => {
          requests.push({ url: String(url), key: new Headers(options?.headers).get('authorization') })
          return Response.json({ data: [{ id: 'fixture-shared-model' }] })
        } })
    let data: unknown, status = 200
    const response = { json(value: unknown) { data = value; return this }, status(value: number) { status = value; return this } }
    await handlers.get('/settings/exploration-model/models')!({ body: { provider: '__exploration__:configured-custom' } }, response)
    expect(status).toBe(200)
    expect(data).toMatchObject({ models: ['fixture-shared-model'], source: 'remote' })
    expect(requests).toEqual([{ url: 'https://example.com/catalog', key: 'Bearer placeholder-chat-key' }])
    expect(saved).toEqual(before)
  })

  it('probes and lists models with the primary credentials and its explicit catalog URL', async () => {
    const saved = settings(), before = structuredClone(saved), requests: Array<{ url: string; key: string | null }> = []
    const fetchImpl: typeof fetch = async (url, options) => {
      const headers = new Headers(options?.headers)
      requests.push({ url: String(url), key: headers.get('x-api-key') || headers.get('authorization') })
      return String(url).endsWith('/catalog') ? Response.json({ data: [{ id: 'explore-next' }] })
        : Response.json({ content: [{ type: 'tool_use', name: 'connection_check', input: { status: 'ok' } }] })
    }
    const selection = { provider: '__exploration__:configured-custom', model: 'chat-model' }
    expect((await createExplorationModelService(fetchImpl).check({ ...saved, exploration_model_selection: selection })).ok).toBe(true)
    const handlers = new Map<string, Function>()
    registerExplorationModelRoutes({ get() {}, post: (route: string, handler: Function) => handlers.set(route, handler) } as unknown as Express,
      { getSettings: () => saved, updateSettings: () => { throw new Error('must not write settings') }, fetchImpl })
    let data: any
    const response = { json(value: unknown) { data = value; return this }, status() { return this } }
    await handlers.get('/settings/exploration-model/models')!({ body: selection }, response)
    expect(data.models).toContain('explore-next')
    expect(requests).toEqual([
      { url: 'https://example.com/chat/v1/messages', key: 'placeholder-chat-key' },
      { url: 'https://example.com/catalog', key: 'placeholder-chat-key' },
    ])
    expect(saved).toEqual(before)
  })
})
