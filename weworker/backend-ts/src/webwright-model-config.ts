import { timingSafeEqual } from 'node:crypto'
import type { Settings } from './config.js'
import { assertAllowedLlmBaseUrl, isOpenAiProtocol, normalizeLlmUrlInput, type LlmProtocol, type ProviderEntry } from './llm-egress.js'
import { normalizeCompactionMaxAttempts, normalizeCompactionRatio } from './context/conversation-compaction.js'
import { DEFAULT_BUILTIN_CONTEXT_LIMIT, normalizeContextLimit } from './context-window.js'
import { defaultConversationModel, explorationProviderId, resolveConversationModelSettings, type ConversationModel } from './conversation-models.js'
import { buildRuntimeAllowedLlmBaseUrls, getProvider } from './provider-registry.js'
import { builtinProviderAccess } from './builtin-provider.js'
import { getModelConfiguration } from './model-configurations.js'
export { explorationResetPatch } from './provider-config.js'

export type WebwrightRelayResolver = (target: {
  baseUrl: string
  fullUrl: boolean
  protocol: 'openai_chat_completions' | 'openai_responses'
  model: string
}) => string

export interface ResolvedWebwrightUpstreamConfig {
  provider_id: string
  protocol: LlmProtocol
  base_url: string
  base_url_is_full: boolean
  model: string
  api_key: string
  auth_type: 'api_key' | 'auth_token'
  context_limit: number
  compaction_ratio: number
  compaction_max_attempts: number
  thinking_effort: 'off' | 'low' | 'medium' | 'high'
}

export function builtinExplorationAccess(provider: ProviderEntry) {
  try {
    const access = builtinProviderAccess(provider)
    if (access.anthropicBaseUrl) return access
  } catch { /* An incomplete deployment is unavailable. */ }
}

// Adapter Workshop shares the same canonical model configuration as chat.
export function modelSettingsExplorationEntry(saved: Settings, id: string) {
  const configuration = getModelConfiguration(saved, id)
  const provider = getProvider(configuration?.provider_id || id)
  if (!provider || provider.builtin) return undefined
  const legacy = saved as unknown as Record<string, string>
  const activeModel = id === (saved.active_model_configuration || saved.active_provider) ? saved.model : ''
  const legacyModel = legacy[`model_${id}`] || activeModel
  const mainModel = configuration?.model ?? legacyModel
  const model = provider.fixedModel ? provider.defaultModel : (mainModel || provider.defaultModel)
  const main = resolveConversationModelSettings(saved, { provider: id, model: model || 'unconfigured' })
  return {
    api_key: main.api_key,
    model,
    base_url: main.base_url,
    base_url_is_full: main.base_url_is_full === true,
    protocol: main.active_weworker_protocol || 'anthropic_messages',
    auth_type: main.active_auth_type || provider.authType || 'api_key' as const,
    use_main_key: true,
    shared: true,
    models_url: configuration ? configuration.models_url : id === 'custom' ? saved.models_url_custom : undefined,
    models_url_is_full: configuration ? configuration.models_url_is_full : id === 'custom' ? saved.models_url_is_full_custom : undefined,
    models_auth_type: configuration ? configuration.models_auth_type : id === 'custom' ? saved.models_auth_type_custom : undefined,
  }
}

export function isAuthorizedModelConfigRequest(authorization: string | undefined, expectedToken: string): boolean {
  const actual = authorization?.startsWith('Bearer ') ? authorization.slice(7) : ''
  if (!actual || !expectedToken) return false
  const actualBuffer = Buffer.from(actual)
  const expectedBuffer = Buffer.from(expectedToken)
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer)
}

function normalizeExplorationThinking(effort: ConversationModel['thinking_effort'] | undefined): 'off' | 'low' | 'medium' | 'high' {
  if (effort === 'xhigh' || effort === 'max') return 'high'
  if (effort === 'low' || effort === 'medium' || effort === 'high') return effort
  return 'off'
}

// Selections persist a reference and optional session model, never a second
// endpoint or credential. Old sentinel records resolve the same canonical source.
export function defaultWebwrightModelSelection(saved: Settings): ConversationModel {
  const stored = saved.exploration_model_selection
  const selected = !saved.model_selection_revision || stored?.selection_revision === saved.model_selection_revision ? stored : undefined
  if (selected) {
    const id = selected.provider.startsWith('__exploration__') ? explorationProviderId(saved, selected) || selected.provider : selected.provider
    const entry = modelSettingsExplorationEntry(saved, id)
    return {
      ...selected,
      ...(entry?.shared && !selected.model ? { model: entry.model } : {}),
      thinking_effort: selected.thinking_effort || saved.exploration_thinking_effort || 'off',
    }
  }
  const main = defaultConversationModel(saved)
  return {
    ...main,
    model: modelSettingsExplorationEntry(saved, main.provider)?.model || main.model,
    thinking_effort: saved.exploration_thinking_effort || 'off',
  }
}

export function resolveWebwrightUpstreamConfig(saved: Settings, pinnedSelection?: ConversationModel): ResolvedWebwrightUpstreamConfig {
  const selection = pinnedSelection ?? defaultWebwrightModelSelection(saved)
  if (selection.provider === '__independent__') {
    throw new Error('旧独立配置已停用，请在模型配置中选择可用模型')
  }
  const id = selection.provider === '__exploration__' || selection.provider.startsWith('__exploration__:')
    ? explorationProviderId(saved, selection) : selection.provider
  const configuration = getModelConfiguration(saved, id)
  const provider = getProvider(configuration?.provider_id || id)
  if (!provider) {
    throw new Error('请在模型配置中选择可用的模型')
  }
  const common = {
    provider_id: provider.id,
    compaction_ratio: normalizeCompactionRatio(saved.compaction_ratio),
    compaction_max_attempts: normalizeCompactionMaxAttempts(saved.compaction_max_attempts),
    thinking_effort: normalizeExplorationThinking(selection.thinking_effort || saved.exploration_thinking_effort),
  }
  const selectedModel = pinnedSelection?.model ?? (provider.fixedModel ? provider.defaultModel : selection.model)
  if (provider.builtin) {
    const access = builtinExplorationAccess(provider)
    if (!access || !selectedModel) throw new Error('免费模型服务尚未配置，请联系应用提供方或选择其他模型')
    return {
      ...common,
      protocol: access.provider.weworker.protocol,
      model: selectedModel,
      base_url: assertAllowedLlmBaseUrl(access.anthropicBaseUrl, buildRuntimeAllowedLlmBaseUrls(access.anthropicBaseUrl)),
      base_url_is_full: false,
      api_key: access.apiKey,
      auth_type: access.anthropicAuthType,
      context_limit: normalizeContextLimit(saved.builtin_context_limits?.[provider.id], DEFAULT_BUILTIN_CONTEXT_LIMIT),
    }
  }

  const entry = modelSettingsExplorationEntry(saved, id)
  const model = provider.fixedModel ? provider.defaultModel : (pinnedSelection?.model || selection.model || entry?.model || '')
  if (!entry?.api_key || !model) throw new Error('请先在模型配置中配置 API Key 和模型')
  if (!entry.base_url) throw new Error('请在模型配置中填写接口地址')
  const main = resolveConversationModelSettings(saved, { provider: id, model })
  const custom = provider.id === 'custom'
  const baseUrl = custom && entry.base_url_is_full
    ? normalizeLlmUrlInput(entry.base_url, true)
    : assertAllowedLlmBaseUrl(entry.base_url, buildRuntimeAllowedLlmBaseUrls(custom ? entry.base_url : undefined))
  return {
    ...common,
    protocol: entry.protocol,
    model,
    base_url: baseUrl,
    base_url_is_full: custom && entry.base_url_is_full === true,
    api_key: entry.api_key,
    auth_type: isOpenAiProtocol(entry.protocol) ? 'auth_token' : entry.auth_type,
    context_limit: main.context_limit,
  }
}

export function resolveWebwrightModelConfig(
  saved: Settings,
  pinnedSelection?: ConversationModel,
  options?: { resolveOpenAiRelayBaseUrl?: WebwrightRelayResolver },
) {
  const upstream = resolveWebwrightUpstreamConfig(saved, pinnedSelection)
  const needsRelay = isOpenAiProtocol(upstream.protocol)
  const baseUrl = needsRelay && options?.resolveOpenAiRelayBaseUrl
    ? options.resolveOpenAiRelayBaseUrl({
        baseUrl: upstream.base_url,
        fullUrl: upstream.base_url_is_full,
        protocol: upstream.protocol as 'openai_chat_completions' | 'openai_responses',
        model: upstream.model,
      })
    : upstream.base_url
  const baseUrlIsFull = needsRelay && options?.resolveOpenAiRelayBaseUrl ? false : upstream.base_url_is_full
  return {
    provider_id: upstream.provider_id,
    protocol: 'anthropic_messages' as const,
    model_class: 'anthropic' as const,
    structured_output: 'anthropic_json_prompt' as const,
    auth_type: needsRelay ? ('auth_token' as const) : upstream.auth_type,
    model: upstream.model,
    base_url: baseUrl,
    base_url_is_full: baseUrlIsFull,
    api_key: upstream.api_key,
    context_limit: upstream.context_limit,
    compaction_ratio: upstream.compaction_ratio,
    compaction_max_attempts: upstream.compaction_max_attempts,
    thinking_effort: upstream.thinking_effort,
  }
}
