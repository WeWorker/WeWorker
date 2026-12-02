import fs from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import type { Settings } from '../config.js'
import { automaticWorkshopUpdate, workshopSettingsEdited } from '../adapter-workshop-config.js'
import { getModelConfiguration, updateModelConfiguration, publicModelConfigurations,
  renameModelConfiguration } from '../model-configurations.js'
import { getProvider } from '../provider-registry.js'
import { configuredModel, explorationResetPatch } from '../provider-config.js'
import { isBuiltinProvider } from '../builtin-provider.js'
import { isLlmProtocol, normalizeLlmUrlInput } from '../llm-egress.js'
import { isAnthropicAuthType } from '../anthropic-auth.js'
import { MODEL_CONTEXT_LIMIT_ERROR, parseModelContextLimit } from '../context-window.js'
import { modelCatalogConfigPatch } from '../model-catalog-config.js'
import { resolveWebwrightModelConfig } from '../webwright-model-config.js'

function fixture(fetchImpl: typeof fetch) {
  let state = { active_provider: 'custom', active_model_configuration: 'fixture', added_providers: [],
    model_configurations: { fixture: { provider_id: 'custom', name: 'Fixture',
      api_key: 'fixture-key', model: 'fixture-model', base_url: 'https://example.com/gateway',
      openai_base_url: '', auth_type: 'api_key', context_limit: 200000, weworker_protocol: 'anthropic_messages' } },
  } as unknown as Settings
  let handler: (req: any, res: any) => Promise<void>
  const source = fs.readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
  const start = source.indexOf("app.post('/settings/provider',")
  const end = source.indexOf('\napp.post(', start + 1)
  vm.runInNewContext(ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, {
    app: { post: (_path: string, callback: typeof handler) => { handler = callback } },
    getSettings: () => state, updateSettings: (patch: Partial<Settings>) => (state = { ...state, ...patch }),
    buildSettingsResponse: (s: Settings) => ({ providers: publicModelConfigurations(s) }),
    getModelConfiguration, updateModelConfiguration, renameModelConfiguration,
    automaticWorkshopUpdate: (current: any, next: any, input: any) => automaticWorkshopUpdate(current, next, input, fetchImpl),
    workshopSettingsEdited,
    ALLOWED_PROVIDER_IDS: new Set(['custom']), getProvider, configuredModel, explorationResetPatch,
    isBuiltinProvider, isLlmProtocol, normalizeLlmUrlInput, isAnthropicAuthType, parseModelContextLimit, MODEL_CONTEXT_LIMIT_ERROR, modelCatalogConfigPatch,
  })
  return {
    state: () => state,
    async save(input: Record<string, unknown>, provider = 'fixture') {
      const res = { status: vi.fn().mockReturnThis(), json: vi.fn() }
      await handler!({ body: { provider, ...input } }, res)
      expect(res.status).not.toHaveBeenCalled()
      return res.json.mock.calls[0][0]
    },
  }
}

describe('saving main model uses unified single-interface configuration for Adapter workshop', () => {
  it('keeps single-interface Anthropic saves clean without probing a second OpenAI endpoint', async () => {
    const f = fixture(async () => { throw new Error('must not probe a second OpenAI endpoint') })
    const response = await f.save({ base_url: 'https://example.com/gateway', model: 'fixture-model', api_key: '' })
    expect(f.state().model_configurations!.fixture).toMatchObject({
      weworker_protocol: 'anthropic_messages',
      base_url: 'https://example.com/gateway',
      model: 'fixture-model',
    })
    expect(f.state().active_weworker_protocol).toBe('anthropic_messages')
    expect(resolveWebwrightModelConfig(f.state())).toMatchObject({
      protocol: 'anthropic_messages',
      model_class: 'anthropic',
      base_url: 'https://example.com/gateway',
      api_key: 'fixture-key',
    })
    expect(JSON.stringify(response)).not.toContain('fixture-key')
  })

  it('keeps the main save working when OpenAI is unavailable without adding a guessed endpoint', async () => {
    const f = fixture(async () => new Response('{}', { status: 401 }))
    await f.save({ base_url: 'https://example.org/anthropic', model: 'fixture-next-model' })
    expect(f.state().model_configurations!.fixture).toMatchObject({ model: 'fixture-next-model', openai_base_url: '' })
  })

  it('configures OpenAI chat directly and routes Workshop via the local Anthropic relay', async () => {
    const f = fixture(async () => { throw new Error('no probe needed') })
    await f.save({ base_url: 'https://example.org/v1', weworker_protocol: 'openai_chat_completions' })
    expect(f.state().model_configurations!.fixture.openai_base_url).toBe('')
    expect(resolveWebwrightModelConfig(f.state(), undefined, {
      resolveOpenAiRelayBaseUrl: () => 'http://127.0.0.1:8765/internal/webwright/llm-relay/abcdef0123456789abcdef0123456789',
    })).toMatchObject({
      protocol: 'anthropic_messages',
      base_url: 'http://127.0.0.1:8765/internal/webwright/llm-relay/abcdef0123456789abcdef0123456789',
      api_key: 'fixture-key',
      model: 'fixture-model',
    })
    expect(f.state().active_weworker_protocol).toBe('openai_chat_completions')
  })

  it('also handles the legacy custom configuration path without second-protocol probing', async () => {
    const f = fixture(async () => { throw new Error('no probe needed') })
    f.state().active_model_configuration = ''
    await f.save({ api_key: 'fixture-legacy-key', model: 'fixture-model',
      base_url: 'https://example.org/anthropic', weworker_protocol: 'anthropic_messages' }, 'custom')
    expect(f.state()).toMatchObject({
      base_url_custom: 'https://example.org/anthropic',
      api_key_custom: 'fixture-legacy-key',
      model_custom: 'fixture-model',
      active_weworker_protocol: 'anthropic_messages',
    })
    expect(resolveWebwrightModelConfig(f.state())).toMatchObject({
      protocol: 'anthropic_messages',
      base_url: 'https://example.org/anthropic',
      api_key: 'fixture-legacy-key',
      model: 'fixture-model',
    })
  })
})
