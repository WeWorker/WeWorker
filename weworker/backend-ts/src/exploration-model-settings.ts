import { createHash } from 'node:crypto'
import type { Express } from 'express'
import type { Settings } from './config.js'
import { isOpenAiProtocol, type ProviderEntry } from './llm-egress.js'
import { probeMainConnection, listProviderModels, type ProtocolProbeResult } from './provider-model-services.js'
import { builtinExplorationAccess, defaultWebwrightModelSelection, modelSettingsExplorationEntry, resolveWebwrightModelConfig, resolveWebwrightUpstreamConfig } from './webwright-model-config.js'
import { resolveConversationModelSettings, parseConversationModel, type ConversationModel } from './conversation-models.js'
import { getProvider, PROVIDERS } from './provider-registry.js'
import { buildModelConfigurationNames, getModelConfiguration } from './model-configurations.js'

export function explorationConversationSettings(settings: Settings, input?: unknown): Settings {
  if (input === undefined || input === null) return settings
  const parsed = parseConversationModel(input)
  const selection = settings.model_selection_revision && parsed.selection_revision !== settings.model_selection_revision
    ? defaultWebwrightModelSelection({ ...settings, exploration_model_selection: undefined }) : parsed
  if (selection.provider === '__independent__') throw new Error('旧独立配置已停用，请重新选择模型配置中的 Adapter 工坊接口')
  return { ...settings, exploration_model_selection: selection }
}

export function defaultExplorationModel(settings: Settings): ConversationModel {
  return defaultWebwrightModelSelection(settings)
}

function fingerprint(settings: Settings): string {
  try { return createHash('sha256').update(JSON.stringify(resolveWebwrightModelConfig(settings))).digest('hex') }
  catch { return 'invalid' }
}

function transactionFingerprint(settings: Settings): string {
  return createHash('sha256').update(JSON.stringify([
    settings.exploration_active_provider,
    PROVIDERS.map(provider => modelSettingsExplorationEntry(settings, provider.id)),
    settings.exploration_model_selection,
    settings.active_provider, settings.active_model_configuration, settings.model_configurations,
    settings.model_selection_revision,
    settings.api_key, settings.base_url, settings.model,
  ])).digest('hex')
}

export function createExplorationModelService(fetchImpl: typeof fetch = fetch) {
  let verified = ''
  const pending = new Map<string, Promise<ProtocolProbeResult>>()
  function status(settings: Settings, configurationId?: string) {
    let effective: ReturnType<typeof resolveWebwrightModelConfig> | undefined
    try { effective = resolveWebwrightModelConfig(settings) } catch { /* Keep incomplete configurations editable. */ }
    const selection = defaultExplorationModel(settings)
    const reference = configurationId || selection.provider
    const selectedExplorationProvider = reference === '__exploration__'
      ? settings.exploration_active_provider || '' : reference.replace(/^__exploration__:/, '')
    const configuration = getModelConfiguration(settings, selectedExplorationProvider)
    const formProvider = getProvider(configuration?.provider_id || selectedExplorationProvider)
    const saved = modelSettingsExplorationEntry(settings, selectedExplorationProvider)
    let formMain: Settings | undefined
    try { formMain = resolveConversationModelSettings(settings, { provider: selectedExplorationProvider,
      model: saved?.model || formProvider?.defaultModel || selection.model }) } catch { /* Incomplete configuration. */ }
    const builtin = formProvider?.builtin ? builtinExplorationAccess(formProvider) : undefined
    const candidateUrl = saved?.base_url || builtin?.anthropicBaseUrl || ''
    const scoped = configurationId ? { ...settings, exploration_model_selection: {
      provider: configurationId, model: saved?.model || formProvider?.defaultModel || '', thinking_effort: 'off' as const,
      ...(settings.model_selection_revision ? { selection_revision: settings.model_selection_revision } : {}),
    } } : settings
    if (configurationId) {
      try { effective = resolveWebwrightModelConfig(scoped) } catch { effective = undefined }
    }
    let upstream: ReturnType<typeof resolveWebwrightUpstreamConfig> | undefined
    try { upstream = resolveWebwrightUpstreamConfig(scoped) } catch { upstream = undefined }
    const names = buildModelConfigurationNames(settings)
    return {
      model_selection_revision: settings.model_selection_revision || '',
      health_scope: effective ? createHash('sha256').update(JSON.stringify([
        effective.provider_id, upstream?.protocol || effective.protocol, effective.base_url, effective.base_url_is_full, effective.api_key, effective.auth_type,
      ])).digest('hex') : '',
      selected_provider: selection.provider,
      effective_model: effective?.model || '',
      model_class: effective?.model_class || '',
      context_limit: effective?.context_limit || settings.context_limit,
      thinking_effort: settings.exploration_model_selection?.thinking_effort || settings.exploration_thinking_effort || 'off',
      base_url: effective?.base_url || '',
      base_url_is_full: effective?.base_url_is_full === true,
      candidate_url: candidateUrl,
      suggested: false,
      configured_base_url: candidateUrl,
      has_independent_key: false,
      main_model: formMain?.model || settings.model,
      use_main_key: true,
      has_key: Boolean(effective?.api_key),
      status: verified === fingerprint(scoped) ? 'connected' : 'pending',
      active_provider: selectedExplorationProvider,
      configuration_id: configurationId,
      fixed_provider: Boolean(formProvider && formProvider.id !== 'custom'),
      fixed_model: formProvider?.fixedModel === true,
      builtin: formProvider?.builtin === true,
      protocol: upstream?.protocol || saved?.protocol || formProvider?.weworker.protocol || 'anthropic_messages',
      auth_type: upstream?.auth_type || saved?.auth_type || formProvider?.authType || 'api_key',
      candidate_url_is_full: saved?.base_url_is_full === true,
      configured_model: saved?.model || (formProvider?.builtin ? formProvider.defaultModel : ''),
      configured_base_url_is_full: saved?.base_url_is_full === true,
      providers: [...PROVIDERS.filter(provider => !provider.hidden).map(provider => ({ id: provider.id, provider })),
        ...Object.keys(settings.model_configurations || {}).flatMap(id => {
          const configuration = getModelConfiguration(settings, id)
          const provider = configuration && getProvider(configuration.provider_id)
          return provider && !PROVIDERS.some(p => p.id === id) ? [{ id, provider }] : []
        })].map(({ id, provider }) => {
        const saved = modelSettingsExplorationEntry(settings, id)
        const builtin = provider.builtin ? builtinExplorationAccess(provider) : undefined
        return {
          id, name: names[id] || provider.name, selection_provider: provider.builtin ? id : `__exploration__:${id}`,
          models: [...new Set([saved?.model, ...(getModelConfiguration(settings, id)?.custom_models || []), ...provider.models].filter(Boolean))],
          default_model: provider.defaultModel, model: provider.fixedModel ? provider.defaultModel : saved ? saved.model || getModelConfiguration(settings, id)?.model
            || (settings as unknown as Record<string, string>)[`model_${id}`] || settings.model : provider.defaultModel,
          fixed_model: provider.fixedModel === true,
          fixed_provider: id === provider.id && provider.fixed === true,
          builtin: provider.builtin === true,
          saved_exploration: Boolean(saved),
          base_url: provider.builtin ? builtin?.anthropicBaseUrl || '' : saved?.base_url || provider.weworker.baseUrl,
          protocol: provider.builtin ? builtin?.provider.weworker.protocol || provider.weworker.protocol : saved?.protocol || provider.weworker.protocol,
          base_url_is_full: saved?.base_url_is_full === true,
          auth_type: provider.builtin ? builtin?.anthropicAuthType || provider.authType || 'auth_token' : saved?.auth_type || provider.authType || 'api_key',
          has_key: Boolean(builtin || saved?.api_key),
          configured: Boolean(names[id] && (builtin?.model || (saved?.api_key && saved.model && saved.base_url))),
        }
      }),
    }
  }
  async function check(settings: Settings, force = false): Promise<ProtocolProbeResult> {
    const id = fingerprint(settings)
    const upstream = resolveWebwrightUpstreamConfig(settings)
    if (!force && verified === id) return { ok: true, target: 'webwright', protocol: upstream.protocol, model: upstream.model }
    if (pending.has(id)) return pending.get(id)!
    const baseProvider = getProvider(upstream.provider_id)
    const provider: ProviderEntry = {
      id: baseProvider && baseProvider.id !== 'custom' ? baseProvider.id : 'custom',
      name: 'Adapter工坊·探索模型', models: [], defaultModel: '',
      weworker: { protocol: upstream.protocol, baseUrl: upstream.base_url },
      webwright: { protocol: 'anthropic_messages', baseUrl: upstream.base_url, modelClass: 'anthropic', structuredOutput: 'anthropic_json_prompt' },
    }
    const openai = isOpenAiProtocol(upstream.protocol)
    const request = probeMainConnection({
      provider, apiKey: upstream.api_key, model: upstream.model,
      weworkerProtocol: upstream.protocol, weworkerBaseUrl: upstream.base_url, weworkerFullUrl: upstream.base_url_is_full === true,
      anthropicBaseUrl: openai ? undefined : upstream.base_url,
      anthropicFullUrl: !openai && upstream.base_url_is_full === true,
      openaiBaseUrl: openai ? upstream.base_url : undefined,
      openaiFullUrl: openai && upstream.base_url_is_full === true,
      anthropicAuthType: upstream.auth_type,
      autoAuth: false,
    }, fetchImpl)
      .then(result => {
        const mapped: ProtocolProbeResult = { ...result, target: 'webwright' }
        if (mapped.ok) verified = id
        else if (verified === id) verified = ''
        return mapped
      })
      .finally(() => pending.delete(id))
    pending.set(id, request)
    return request
  }
  return { status, check }
}

export function registerExplorationModelRoutes(app: Express, deps: {
  getSettings: () => Settings
  updateSettings: (patch: Partial<Settings>) => Settings
  fetchImpl?: typeof fetch
}) {
  const service = createExplorationModelService(deps.fetchImpl)
  app.get('/settings/exploration-model', (req, res) => {
    const id = req.query?.configuration
    if (id !== undefined && (typeof id !== 'string' || (!getProvider(id) && !getModelConfiguration(deps.getSettings(), id)))) {
      res.status(400).json({ detail: '模型配置不存在' }); return
    }
    res.json(service.status(deps.getSettings(), id as string | undefined))
  })
  app.post('/settings/exploration-model/resolve', (req, res) => {
    try {
      const settings = explorationConversationSettings(deps.getSettings(), req.body?.selection)
      resolveWebwrightModelConfig(settings)
      res.json({ ...service.status(settings), selection: defaultExplorationModel(settings) })
    } catch (error) { res.status(400).json({ detail: error instanceof Error ? error.message : '探索模型无效' }) }
  })
  app.post('/settings/exploration-model/selection', (req, res) => {
    try {
      const settings = explorationConversationSettings(deps.getSettings(), req.body)
      resolveWebwrightModelConfig(settings)
      res.json(service.status(deps.updateSettings({ exploration_model_selection: settings.exploration_model_selection })))
    } catch (error) { res.status(400).json({ detail: error instanceof Error ? error.message : '探索模型切换失败' }) }
  })
  app.post('/settings/exploration-model/check', async (req, res) => {
    try {
      const original = deps.getSettings()
      const transaction = transactionFingerprint(original)
      const settings = explorationConversationSettings(original, req.body?.selection || defaultExplorationModel(original))
      const result = await service.check(settings, req.body?.force === true)
      if (transaction !== transactionFingerprint(deps.getSettings())) {
        res.status(409).json({ detail: '模型配置已改变，请重新检测' }); return
      }
      res.json({ ...result, ...service.status(settings) })
    } catch (error) { res.status(400).json({ detail: error instanceof Error ? error.message : '请先配置模型' }) }
  })
  app.post('/settings/exploration-model/probe', async (req, res) => {
    const started = Date.now()
    try {
      const body = req.body || {}
      const original = deps.getSettings()
      const transaction = transactionFingerprint(original)
      const settings = explorationConversationSettings(original, { ...body, ...(original.model_selection_revision ? { selection_revision: original.model_selection_revision } : {}) })
      const result = await service.check(settings, true)
      if (transaction !== transactionFingerprint(deps.getSettings())) {
        res.status(409).json({ detail: '模型配置已改变，请重新检测' }); return
      }
      res.json({ ...result, elapsed_ms: Math.max(1, Date.now() - started), checked_at: Date.now() })
    } catch (error) { res.status(400).json({ detail: error instanceof Error ? error.message : '探索模型检测失败' }) }
  })
  // The model settings APIs own interface edits. Reject obsolete clients so
  // they cannot silently save an unused second set of credentials.
  for (const route of ['/settings/exploration-model', '/settings/exploration-model/activate']) {
    app.post(route, (_req, res) => {
      res.status(410).json({ detail: '独立探索配置已停用，请在设置 → 模型配置中编辑 Adapter 工坊接口' })
    })
  }
  app.post('/settings/exploration-model/models', async (req, res) => {
    try {
      const settings = deps.getSettings()
      const reference = typeof req.body?.provider === 'string' ? req.body.provider : ''
      const id = reference.replace(/^__exploration__:/, '')
      const configuration = getModelConfiguration(settings, id)
      const provider = getProvider(configuration?.provider_id || id)
      if (!provider) throw new Error('请选择有效的网站探索供应商')
      if (provider.builtin && provider.fixedModel) { res.json({ models: [provider.defaultModel], source: 'fallback' }); return }
      const saved = modelSettingsExplorationEntry(settings, id)
      if (!saved?.api_key) throw new Error('请先在模型配置中保存 API Key')
      // Catalog discovery needs endpoint credentials before the user has a
      // model. This temporary resolver value is never saved or sent to a model.
      const upstream = resolveWebwrightUpstreamConfig(settings, {
        provider: `__exploration__:${id}`, model: req.body?.model || saved.model || configuration?.model || settings.model || 'model-catalog',
      })
      const openai = isOpenAiProtocol(upstream.protocol)
      const entry: ProviderEntry = {
        ...provider,
        id: provider.id === 'custom' ? 'custom' : provider.id,
        weworker: { protocol: upstream.protocol, baseUrl: upstream.base_url },
        webwright: { protocol: 'anthropic_messages', baseUrl: upstream.base_url, modelClass: 'anthropic', structuredOutput: 'anthropic_json_prompt' },
      }
      const catalog = await listProviderModels({
        provider: entry,
        apiKey: upstream.api_key,
        openaiApiKey: upstream.api_key,
        target: 'weworker',
        weworkerProtocol: upstream.protocol,
        weworkerBaseUrl: upstream.base_url,
        weworkerFullUrl: upstream.base_url_is_full,
        anthropicBaseUrl: openai ? undefined : upstream.base_url,
        anthropicFullUrl: !openai && upstream.base_url_is_full,
        openaiBaseUrl: openai ? upstream.base_url : undefined,
        openaiFullUrl: openai && upstream.base_url_is_full,
        anthropicAuthType: upstream.auth_type,
        modelsUrl: saved.models_url,
        modelsUrlIsFull: saved.models_url_is_full,
        modelsAuthType: saved.models_auth_type,
      }, deps.fetchImpl)
      const redact = (value: string) => value.split(upstream.api_key).join('[REDACTED]')
      res.json({ ...catalog, models: catalog.models.map(redact), ...(catalog.warning ? { warning: redact(catalog.warning) } : {}) })
    } catch (error) { res.status(400).json({ detail: error instanceof Error ? error.message : '获取模型列表失败' }) }
  })
}
