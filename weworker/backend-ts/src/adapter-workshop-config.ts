import type { ModelConfiguration } from './model-configurations.js'
import { isOpenAiProtocol, normalizeLlmUrlInput } from './llm-egress.js'
import { validateProviderConnection } from './provider-model-services.js'

type WorkshopAddress = Pick<ModelConfiguration, 'openai_base_url' | 'openai_base_url_is_full'>
export type WorkshopPatch = Partial<Pick<ModelConfiguration,
  'openai_base_url' | 'openai_base_url_is_full' | 'openai_api_key' | 'openai_model' | 'workshop_auto_configured'>>

/** Legacy helper kept for callers deriving an OpenAI Chat Completions address. */
export function sharedOpenAiWorkshopAddress(configuration: Pick<ModelConfiguration,
  'base_url' | 'base_url_is_full' | 'weworker_protocol'>): WorkshopAddress | undefined {
  const { base_url: baseUrl, weworker_protocol: protocol } = configuration
  const fullUrl = configuration.base_url_is_full === true
  if (!baseUrl || !isOpenAiProtocol(protocol)) return undefined
  try {
    let address = normalizeLlmUrlInput(baseUrl, fullUrl)
    if (fullUrl && protocol === 'openai_responses') {
      const endpoint = new URL(address)
      if (!/\/responses\/?$/.test(endpoint.pathname)) return undefined
      endpoint.pathname = endpoint.pathname.replace(/\/responses\/?$/, '/chat/completions')
      address = endpoint.href
    }
    return { openai_base_url: address, openai_base_url_is_full: fullUrl }
  } catch { return undefined }
}

/** With unified anthropic_messages + local OpenAI relay, validating the primary connection is sufficient. */
export async function detectValidatedWorkshop(configuration: ModelConfiguration, fetchImpl: typeof fetch = fetch, timeoutMs = 6000) {
  const validation = await validateProviderConnection(configuration, fetchImpl, timeoutMs, true)
  return { validation, workshop: {} as WorkshopPatch, preset: false }
}

export function workshopSettingsEdited(current: ModelConfiguration, next: ModelConfiguration): boolean {
  return (current.openai_base_url || '') !== (next.openai_base_url || '')
    || Boolean(current.openai_base_url_is_full) !== Boolean(next.openai_base_url_is_full)
    || (current.openai_api_key || '') !== (next.openai_api_key || '')
    || ((current.openai_model || '') !== (next.openai_model || '')
      && Boolean(current.openai_model || next.openai_model !== next.model))
    || (current.openai_models_url || '') !== (next.openai_models_url || '')
    || (Boolean(current.openai_models_url || next.openai_models_url)
      && (current.openai_models_url_is_full ?? true) !== (next.openai_models_url_is_full ?? true))
}

export function hasIndependentWorkshopSettings(configuration: ModelConfiguration): boolean {
  return configuration.workshop_auto_configured !== true && Boolean(configuration.openai_base_url
    || configuration.openai_api_key || configuration.openai_models_url
    || (configuration.openai_model && configuration.openai_model !== configuration.model))
}

export async function automaticWorkshopUpdate(
  _current: ModelConfiguration,
  _next: ModelConfiguration,
  _input: Record<string, unknown>,
  _fetchImpl: typeof fetch = fetch,
): Promise<WorkshopPatch> {
  return {}
}
