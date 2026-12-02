import { timingSafeEqual } from 'node:crypto'
import type { Settings } from './config.js'
import { assertAllowedLlmBaseUrl, isOpenAiProtocol, normalizeLlmUrlInput, type LlmProtocol } from './llm-egress.js'
import { normalizeCompactionMaxAttempts, normalizeCompactionRatio } from './context/conversation-compaction.js'
import { defaultConversationModel, explorationProviderId, resolveConversationModelSettings, type ConversationModel } from './conversation-models.js'
import { buildRuntimeAllowedLlmBaseUrls, getProvider } from './provider-registry.js'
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
  const selection = selected || defaultConversationModel(saved)
  const id = explorationProviderId(saved, selection) || selection.provider
  const configuration = saved.model_configurations?.[id]
  const provider = getProvider(configuration?.provider_id || id)
  const legacy = saved as unknown as Record<string, string>
  const configured = provider?.fixedModel ? provider.defaultModel : configuration?.model || legacy[`model_${id}`]
  return {
    ...selection,
    model: (selected ? selection.model || configured : configured || selection.model) || provider?.defaultModel || '',
    thinking_effort: selected?.thinking_effort || saved.exploration_thinking_effort || 'off',
  }
}

export function resolveWebwrightUpstreamConfig(saved: Settings, pinnedSelection?: ConversationModel): ResolvedWebwrightUpstreamConfig {
  const selection = pinnedSelection ?? defaultWebwrightModelSelection(saved)
  if (selection.provider === '__independent__') {
    throw new Error('旧独立配置已停用，请在模型配置中选择可用模型')
  }
  const id = selection.provider === '__exploration__' || selection.provider.startsWith('__exploration__:')
    ? explorationProviderId(saved, selection) : selection.provider
  const provider = getProvider(saved.model_configurations?.[id]?.provider_id || id)
  if (!provider) throw new Error('请在模型配置中选择可用的模型')
  const model = selection.model || provider.defaultModel
  if (!model) throw new Error('请先在模型配置中配置 API Key 和模型')
  const main = resolveConversationModelSettings(saved, { provider: id, model })
  if (!main.api_key) throw new Error('请先在模型配置中配置 API Key 和模型')
  if (!main.base_url) throw new Error('请在模型配置中填写接口地址')
  const fullUrl = provider.id === 'custom' && main.base_url_is_full === true
  const protocol = main.active_weworker_protocol || 'anthropic_messages'
  return {
    provider_id: provider.id,
    protocol,
    model: provider.builtin && pinnedSelection ? model : main.model,
    base_url: fullUrl ? normalizeLlmUrlInput(main.base_url, true)
      : assertAllowedLlmBaseUrl(main.base_url, buildRuntimeAllowedLlmBaseUrls(provider.id === 'custom' || provider.builtin ? main.base_url : undefined)),
    base_url_is_full: fullUrl,
    api_key: main.api_key,
    auth_type: isOpenAiProtocol(protocol) ? 'auth_token' : main.active_auth_type || 'api_key',
    context_limit: main.context_limit,
    compaction_ratio: normalizeCompactionRatio(saved.compaction_ratio),
    compaction_max_attempts: normalizeCompactionMaxAttempts(saved.compaction_max_attempts),
    thinking_effort: normalizeExplorationThinking(selection.thinking_effort || saved.exploration_thinking_effort),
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
    structured_output: 'anthropic_tool' as const,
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
