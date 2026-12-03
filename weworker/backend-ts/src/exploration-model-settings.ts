import { createHash } from 'node:crypto'
import type { Express } from 'express'
import type { Settings } from './config.js'
import { isOpenAiProtocol, type ProviderEntry } from './llm-egress.js'
import { probeMainConnection, listProviderModels, type ProtocolProbeResult } from './provider-model-services.js'
import { defaultWebwrightModelSelection, resolveWebwrightModelConfig, resolveWebwrightUpstreamConfig } from './webwright-model-config.js'
import { parseConversationModel, type ConversationModel } from './conversation-models.js'
import { getProvider, PROVIDERS } from './provider-registry.js'
import { publicProviderSettings } from './model-configurations.js'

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

function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function transactionFingerprint(settings: Settings, input: unknown) {
  let upstream: ReturnType<typeof resolveWebwrightUpstreamConfig> | undefined
  try { upstream = resolveWebwrightUpstreamConfig(explorationConversationSettings(settings, input)) } catch { /* Unavailable. */ }
  return fingerprint([settings.active_provider, settings.active_model_configuration, settings.model_selection_revision,
    settings.exploration_model_selection, upstream])
}

export function createExplorationModelService(fetchImpl: typeof fetch = fetch) {
  let verified = ''
  const pending = new Map<string, Promise<ProtocolProbeResult>>()
  function status(settings: Settings, configurationId?: string) {
    const selection = defaultExplorationModel(settings)
    const reference = configurationId || selection.provider
    const selectedExplorationProvider = reference === '__exploration__'
      ? settings.exploration_active_provider || '' : reference.replace(/^__exploration__:/, '')
    const catalog = publicProviderSettings(settings)
    const saved = catalog[selectedExplorationProvider]
    const formProvider = getProvider(saved?.provider_id || selectedExplorationProvider)
    let upstream: ReturnType<typeof resolveWebwrightUpstreamConfig> | undefined
    try {
      upstream = resolveWebwrightUpstreamConfig(settings, configurationId
        ? { provider: configurationId, model: saved?.model || formProvider?.defaultModel || '' } : undefined)
    } catch { /* A missing or incomplete selection must not hide other configurations. */ }
    const candidateUrl = saved?.base_url ?? (formProvider?.builtin ? upstream?.base_url : formProvider?.weworker.baseUrl) ?? ''
    const ids = new Set([...PROVIDERS.filter(p => !p.hidden).map(p => p.id),
      ...Object.keys(catalog).filter(id => !getProvider(id))])
    return {
      model_selection_revision: settings.model_selection_revision || '',
      health_scope: upstream ? fingerprint([upstream.provider_id, upstream.protocol, upstream.base_url,
        upstream.base_url_is_full, upstream.api_key, upstream.auth_type]) : '',
      selected_provider: selection.provider,
      ...(!upstream ? { unavailable: true } : {}),
      effective_model: upstream?.model || '',
      model_class: upstream ? 'anthropic' : '',
      context_limit: upstream?.context_limit || settings.context_limit,
      thinking_effort: settings.exploration_model_selection?.thinking_effort || settings.exploration_thinking_effort || 'off',
      base_url: upstream?.base_url || '',
      base_url_is_full: upstream?.base_url_is_full === true,
      candidate_url: candidateUrl,
      suggested: false,
      configured_base_url: candidateUrl,
      has_independent_key: false,
      main_model: saved?.model || selection.model || settings.model,
      use_main_key: true,
      has_key: Boolean(upstream?.api_key),
      status: upstream && verified === fingerprint(upstream) ? 'connected' : 'pending',
      active_provider: selectedExplorationProvider,
      configuration_id: configurationId,
      fixed_provider: Boolean(formProvider && formProvider.id !== 'custom'),
      fixed_model: formProvider?.fixedModel === true,
      builtin: formProvider?.builtin === true,
      protocol: upstream?.protocol || saved?.weworker_protocol || formProvider?.weworker.protocol || 'anthropic_messages',
      auth_type: upstream?.auth_type || saved?.auth_type || formProvider?.authType || 'api_key',
      candidate_url_is_full: saved?.base_url_is_full === true,
      configured_model: saved?.model || (formProvider?.builtin ? formProvider.defaultModel : ''),
      configured_base_url_is_full: saved?.base_url_is_full === true,
      providers: [...ids].flatMap(id => {
        const row = catalog[id]
        const provider = getProvider(row?.provider_id || id)
        if (!provider) return []
        const selected = id === selectedExplorationProvider
        const model = row?.model || provider.defaultModel
        const baseUrl = selected && provider.builtin ? candidateUrl : row?.base_url ?? provider.weworker.baseUrl
        const hasKey = Boolean(row?.has_key)
        return [{
          id, name: row?.name || provider.name, selection_provider: provider.builtin ? id : `__exploration__:${id}`,
          models: [...new Set([model, ...(row?.custom_models || []), ...provider.models].filter(Boolean))],
          default_model: provider.defaultModel, model, fixed_model: provider.fixedModel === true,
          fixed_provider: id === provider.id && provider.fixed === true, builtin: provider.builtin === true,
          saved_exploration: !provider.builtin, base_url: baseUrl, protocol: row?.weworker_protocol || provider.weworker.protocol,
          base_url_is_full: row?.base_url_is_full === true, auth_type: row?.auth_type || provider.authType || 'api_key',
          has_key: hasKey, configured: Boolean(row?.name && hasKey && model && baseUrl && (!selected || upstream)),
          ...(selected && !upstream ? { unavailable: true } : {}),
        }]
      }),
    }
  }
  async function check(settings: Settings, force = false): Promise<ProtocolProbeResult> {
    const upstream = resolveWebwrightUpstreamConfig(settings)
    const id = fingerprint(upstream)
    if (!force && verified === id) return { ok: true, target: 'webwright', protocol: upstream.protocol, model: upstream.model }
    if (pending.has(id)) return pending.get(id)!
    const baseProvider = getProvider(upstream.provider_id)
    const provider: ProviderEntry = {
      id: baseProvider && baseProvider.id !== 'custom' ? baseProvider.id : 'custom',
      name: 'Adapter工坊·探索模型', models: [], defaultModel: '',
      weworker: { protocol: upstream.protocol, baseUrl: upstream.base_url },
      webwright: { protocol: 'anthropic_messages', baseUrl: upstream.base_url, modelClass: 'anthropic', structuredOutput: 'anthropic_tool' },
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
    try {
      const settings = deps.getSettings()
      const id = req.query?.configuration
      if (id !== undefined && (typeof id !== 'string' || !getProvider(settings.model_configurations?.[id]?.provider_id || id))) {
        res.status(400).json({ detail: '模型配置不存在' }); return
      }
      res.json(service.status(settings, id as string | undefined))
    } catch { res.status(500).json({ detail: '无法读取模型配置' }) }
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
      const input = req.body?.selection
      const transaction = transactionFingerprint(original, input)
      const settings = explorationConversationSettings(original, input)
      const result = await service.check(settings, req.body?.force === true)
      if (transaction !== transactionFingerprint(deps.getSettings(), input)) {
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
      const input = { ...body, ...(original.model_selection_revision ? { selection_revision: original.model_selection_revision } : {}) }
      const transaction = transactionFingerprint(original, input)
      const settings = explorationConversationSettings(original, input)
      const result = await service.check(settings, true)
      if (transaction !== transactionFingerprint(deps.getSettings(), input)) {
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
      const configuration = settings.model_configurations?.[id]
      const provider = getProvider(configuration?.provider_id || id)
      if (!provider) throw new Error('请选择有效的网站探索供应商')
      if (provider.builtin && provider.fixedModel) { res.json({ models: [provider.defaultModel], source: 'fallback' }); return }
      // Catalog discovery needs endpoint credentials before the user has a
      // model. This temporary resolver value is never saved or sent to a model.
      const upstream = resolveWebwrightUpstreamConfig(settings, {
        provider: `__exploration__:${id}`, model: req.body?.model || configuration?.model || settings.model || 'model-catalog',
      })
      const openai = isOpenAiProtocol(upstream.protocol)
      const entry: ProviderEntry = {
        ...provider,
        id: provider.id === 'custom' ? 'custom' : provider.id,
        weworker: { protocol: upstream.protocol, baseUrl: upstream.base_url },
        webwright: { protocol: 'anthropic_messages', baseUrl: upstream.base_url, modelClass: 'anthropic', structuredOutput: 'anthropic_tool' },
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
        modelsUrl: configuration ? configuration.models_url : id === 'custom' ? settings.models_url_custom : undefined,
        modelsUrlIsFull: configuration ? configuration.models_url_is_full : id === 'custom' ? settings.models_url_is_full_custom : undefined,
        modelsAuthType: configuration ? configuration.models_auth_type : id === 'custom' ? settings.models_auth_type_custom : undefined,
      }, deps.fetchImpl)
      const redact = (value: string) => value.split(upstream.api_key).join('[REDACTED]')
      res.json({ ...catalog, models: catalog.models.map(redact), ...(catalog.warning ? { warning: redact(catalog.warning) } : {}) })
    } catch (error) { res.status(400).json({ detail: error instanceof Error ? error.message : '获取模型列表失败' }) }
  })
}
