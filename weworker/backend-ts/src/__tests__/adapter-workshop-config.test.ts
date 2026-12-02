import { describe, expect, it, vi } from 'vitest'
import type { ModelConfiguration } from '../model-configurations.js'
import { detectValidatedWorkshop, sharedOpenAiWorkshopAddress, automaticWorkshopUpdate } from '../adapter-workshop-config.js'

const configuration = (patch: Partial<ModelConfiguration> = {}): ModelConfiguration => ({
  provider_id: 'custom', api_key: 'fixture-api-key', model: 'fixture-model',
  base_url: 'https://example.com/gateway', weworker_protocol: 'anthropic_messages',
  openai_base_url: '', auth_type: 'api_key', context_limit: 200000, ...patch,
})
const success = () => Response.json({ choices: [{ message: { content: '{"ok":true}' } }] })

const validSource = () => Response.json({ data: [{ id: 'fixture-model' }] })
const probe = (fallback: typeof fetch): typeof fetch => (url, init) =>
  /\/v1\/models\?limit=1$/.test(String(url)) || String(url).endsWith('/messages')
    ? Promise.resolve(String(url).endsWith('/messages') ? Response.json({ content: [{ type: 'tool_use', name: 'connection_check', input: { status: 'ok' } }] }) : validSource())
    : fallback(url, init)
async function discoverWorkshopConfig(input: ModelConfiguration, fetchImpl: typeof fetch) {
  return (await detectValidatedWorkshop(input, probe(fetchImpl))).workshop
}

describe('unified single-interface Adapter workshop configuration', () => {
  it.each([
    ['https://example.com/gateway', false],
    ['https://example.com/gateway/v1/', false],
    ['https://example.com/gateway/v1/messages', true],
  ])('validates Anthropic %s once without probing a second OpenAI endpoint', async (base_url, full) => {
    const fetchImpl = vi.fn(async () => { throw new Error('must not probe a second OpenAI endpoint') }) as typeof fetch
    const result = await detectValidatedWorkshop(configuration({ base_url, base_url_is_full: full }), probe(fetchImpl))
    expect(result.validation.ok).toBe(true)
    expect(result.workshop).toEqual({})
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it.each([401, 403, 404, 405, 500])('does not infer OpenAI availability from HTTP %s', async status => {
    expect(await discoverWorkshopConfig(configuration(), async () => new Response('{}', { status }))).toEqual({})
  })

  it('returns empty workshop overrides on save without extra network probes', async () => {
    const fetchImpl = vi.fn()
    const current = configuration()
    expect(await automaticWorkshopUpdate(current, { ...current, model: 'fixture-next-model' }, { model: 'fixture-next-model' }, fetchImpl)).toEqual({})
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it.each(['openai_chat_completions', 'openai_responses'] as const)('copies %s chat settings without changing the chat protocol', async protocol => {
    const input = configuration({ weworker_protocol: protocol, base_url: 'https://example.org/v1' })
    const fetchImpl = vi.fn()
    expect(sharedOpenAiWorkshopAddress(input)).toMatchObject({
      openai_base_url: 'https://example.org/v1',
    })
    expect(input.weworker_protocol).toBe(protocol)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('maps a full Responses endpoint to the workshop Chat Completions endpoint', async () => {
    expect(sharedOpenAiWorkshopAddress(configuration({ base_url: 'https://example.org/v1/responses?version=1&route=a%2Fb',
      weworker_protocol: 'openai_responses', base_url_is_full: true }))).toMatchObject({
      openai_base_url: 'https://example.org/v1/chat/completions?version=1&route=a%2Fb', openai_base_url_is_full: true,
    })
  })
})
