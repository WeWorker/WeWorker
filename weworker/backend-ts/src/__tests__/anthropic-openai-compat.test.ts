import { describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import type http from 'node:http'
import type { Settings } from '../config.js'
import { prepareModelRuntime } from '../anthropic-endpoint-relay.js'
import {
  anthropicRequestToOpenAi,
  anthropicRequestToOpenAiResponses,
  createOpenAiRelayRegistry,
  createOpenAiResponsesAnthropicEventTranslator,
  openOpenAiChatRelay,
  openAiResponsesResponseToAnthropic,
  openAiResponseToAnthropic,
  openAiStreamToAnthropicEvents,
} from '../anthropic-openai-compat.js'

describe('Anthropic to OpenAI Chat Completions compatibility', () => {
  it('maps system prompts, conversation messages, tool results and tool schemas', () => {
    const body = anthropicRequestToOpenAi({
      model: 'fixture-model',
      max_tokens: 1234,
      system: 'fixture system prompt',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Inspect the page' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tool-1', name: 'mcp__weworker__webcli_result', input: { id: 7 } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: [{ type: 'text', text: 'page data' }] }] },
      ],
      tools: [{ name: 'mcp__weworker__webcli_result', description: 'Read page data', input_schema: { type: 'object', properties: { id: { type: 'number' } } } }],
      tool_choice: { type: 'auto' },
      stream: true,
    })

    expect(body).toEqual({
      model: 'fixture-model',
      max_tokens: 1234,
      stream: true,
      messages: [
        { role: 'system', content: 'fixture system prompt' },
        { role: 'user', content: 'Inspect the page' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'tool-1', type: 'function', function: { name: 'mcp__weworker__webcli_result', arguments: '{"id":7}' } }] },
        { role: 'tool', tool_call_id: 'tool-1', content: 'page data' },
      ],
      tools: [{ type: 'function', function: { name: 'mcp__weworker__webcli_result', description: 'Read page data', parameters: { type: 'object', properties: { id: { type: 'number' } } } } }],
      tool_choice: 'auto',
    })
  })

  it('maps OpenAI assistant text and function calls to an Anthropic message', () => {
    expect(openAiResponseToAnthropic({
      id: 'chatcmpl-fixture', model: 'fixture-model',
      choices: [{ finish_reason: 'tool_calls', message: {
        content: 'I will inspect this.',
        tool_calls: [{ id: 'tool-1', type: 'function', function: { name: 'run', arguments: '{"safe":true}' } }],
      } }],
      usage: { prompt_tokens: 17, completion_tokens: 5 },
    })).toEqual({
      id: 'msg-chatcmpl-fixture', type: 'message', role: 'assistant', model: 'fixture-model',
      content: [
        { type: 'text', text: 'I will inspect this.' },
        { type: 'tool_use', id: 'tool-1', name: 'run', input: { safe: true } },
      ],
      stop_reason: 'tool_use', stop_sequence: null,
      usage: { input_tokens: 17, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    })
  })

  it('converts streamed text, streamed function arguments and final usage to Anthropic events', () => {
    const events = openAiStreamToAnthropicEvents([
      { id: 'chatcmpl-fixture', model: 'fixture-model', choices: [{ delta: { content: 'Working ' }, finish_reason: null }] },
      { id: 'chatcmpl-fixture', model: 'fixture-model', choices: [{ delta: { content: 'now.', tool_calls: [{ index: 0, id: 'tool-1', type: 'function', function: { name: 'run', arguments: '{"safe":' } }] }, finish_reason: null }] },
      { id: 'chatcmpl-fixture', model: 'fixture-model', choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'true}' } }] }, finish_reason: null }] },
      { id: 'chatcmpl-fixture', model: 'fixture-model', choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 17, completion_tokens: 5 } },
    ])

    expect(events).toEqual([
      { event: 'message_start', data: { type: 'message_start', message: { id: 'msg-chatcmpl-fixture', type: 'message', role: 'assistant', model: 'fixture-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Working ' } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'now.' } } },
      { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tool-1', name: 'run', input: {} } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"safe":true}' } } },
      { event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } },
      { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } } },
      { event: 'message_stop', data: { type: 'message_stop' } },
    ])
  })

  it('runs the compatibility relay against a real local HTTP caller and returns Anthropic SSE', async () => {
    let call: { url: string; authorization: string | null; body: Record<string, unknown> } | undefined
    const relay = await openOpenAiChatRelay('https://gateway.example/v1', false, async (url, init) => {
      call = {
        url: String(url),
        authorization: new Headers(init?.headers).get('authorization'),
        body: JSON.parse(String(init?.body)),
      }
      return new Response([
        'data: {"id":"chatcmpl-loopback","model":"fixture-model","choices":[{"delta":{"content":"ok"},"finish_reason":null}]}',
        'data: {"id":"chatcmpl-loopback","model":"fixture-model","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}',
        'data: [DONE]',
        '',
      ].join('\n\n'), { headers: { 'content-type': 'text/event-stream' } })
    })
    try {
      const response = await fetch(`${relay.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'fixture-secret' },
        body: JSON.stringify({ model: 'fixture-model', max_tokens: 40, system: 'be concise', messages: [{ role: 'user', content: 'hello' }], stream: true }),
      })
      const result = await response.text()
      expect(response.status).toBe(200)
      expect(call).toMatchObject({
        url: 'https://gateway.example/v1/chat/completions',
        authorization: 'Bearer fixture-secret',
        body: { model: 'fixture-model', max_tokens: 40, stream: true },
      })
      expect(result).toContain('event: content_block_delta')
      expect(result).toContain('"text":"ok"')
      expect(result).toContain('"stop_reason":"end_turn"')
    } finally {
      await relay.close()
    }
  })

  it('installs the OpenAI relay for an active OpenAI WeWorker configuration', async () => {
    const settings = {
      base_url: 'https://gateway.example/v1', base_url_is_full: false,
      active_weworker_protocol: 'openai_chat_completions',
    } as Settings
    const runtime = await prepareModelRuntime(settings)
    try {
      expect(runtime.settings).toMatchObject({
        active_weworker_protocol: 'openai_chat_completions',
        base_url_is_full: false,
      })
      expect(runtime.settings.base_url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//)
      expect(runtime.settings.base_url).not.toBe(settings.base_url)
    } finally {
      await runtime.close()
    }
  })

  it('answers a non-streaming request with a single JSON message, not an event stream', async () => {
    let upstreamBody: Record<string, unknown> | undefined
    const relay = await openOpenAiChatRelay('https://gateway.example/v1', false, async (_url, init) => {
      upstreamBody = JSON.parse(String(init?.body))
      return Response.json({ id: 'chatcmpl-json', model: 'fixture-model', choices: [{ finish_reason: 'stop', message: { content: 'ok' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } })
    })
    try {
      const response = await fetch(`${relay.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'fixture-key' },
        body: JSON.stringify({ model: 'fixture-model', max_tokens: 20, messages: [{ role: 'user', content: 'hello' }], stream: false }),
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('application/json')
      expect(upstreamBody).toMatchObject({ model: 'fixture-model', stream: false })
      expect(await response.json()).toMatchObject({
        type: 'message', role: 'assistant', model: 'fixture-model',
        content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
        usage: { input_tokens: 3, output_tokens: 1 },
      })
    } finally {
      await relay.close()
    }
  })

  it('pins SDK utility calls to the Workshop model with Bearer authentication', async () => {
    const relay = await openOpenAiChatRelay('https://example.org/workshop/v1', false, async (url, init) => {
      expect(url).toBe('https://example.org/workshop/v1/chat/completions')
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-workshop-key')
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'selected-workshop-model', stream: false })
      return Response.json({ id: 'chatcmpl-utility', model: 'selected-workshop-model', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
    }, 'openai_chat_completions', { model: 'selected-workshop-model' })
    try {
      const response = await fetch(`${relay.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'fixture-workshop-key' },
        body: JSON.stringify({ model: 'sdk-utility-alias', max_tokens: 20, messages: [{ role: 'user', content: 'hello' }], stream: false }),
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ content: [{ type: 'text', text: 'ok' }] })
    } finally {
      await relay.close()
    }
  })

  it('reduces an upstream that always streams into one JSON message for non-streaming requests', async () => {
    const relay = await openOpenAiChatRelay('https://gateway.example/v1', false, async () => new Response([
      'data: {"id":"chatcmpl-force-stream","model":"fixture-model","choices":[{"delta":{"content":"Hello "},"finish_reason":null}]}',
      'data: {"id":"chatcmpl-force-stream","model":"fixture-model","choices":[{"delta":{"content":"world"},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":2}}',
      'data: [DONE]',
      '',
    ].join('\n\n'), { headers: { 'content-type': 'text/event-stream' } }))
    try {
      const response = await fetch(`${relay.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'fixture-key' },
        body: JSON.stringify({ model: 'fixture-model', max_tokens: 20, messages: [{ role: 'user', content: 'hello' }], stream: false }),
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('application/json')
      expect(await response.json()).toMatchObject({
        type: 'message', content: [{ type: 'text', text: 'Hello world' }], stop_reason: 'end_turn',
        usage: { input_tokens: 4, output_tokens: 2 },
      })
    } finally {
      await relay.close()
    }
  })

  it('terminates a stalled upstream stream with an error event instead of hanging the client', async () => {
    const encoder = new TextEncoder()
    // Mimics real fetch semantics: aborting the signal makes body iteration reject.
    const stalledFetch = async (_url: unknown, init?: RequestInit) => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"id":"chatcmpl-stall","model":"fixture-model","choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\n'))
        // never closes: simulates an upstream gateway that stalls after the first chunk
        init?.signal?.addEventListener('abort', () => {
          controller.error(new DOMException('The operation was aborted.', 'AbortError'))
        }, { once: true })
      },
    }), { headers: { 'content-type': 'text/event-stream' } })
    const relay = await openOpenAiChatRelay('https://gateway.example/v1', false, stalledFetch as unknown as typeof fetch, 'openai_chat_completions', { idleTimeoutMs: 150 })
    try {
      const response = await fetch(`${relay.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': 'fixture-key' },
        body: JSON.stringify({ model: 'fixture-model', max_tokens: 20, messages: [{ role: 'user', content: 'hello' }], stream: true }),
      })
      expect(response.status).toBe(200)
      // Resolves only because the relay ends the response; the old code left it open forever.
      const text = await response.text()
      expect(text).toContain('"text":"partial"')
      expect(text).toContain('event: error')
      expect(text).toContain('OpenAI request was cancelled or timed out')
    } finally {
      await relay.close()
    }
  })
})

describe('Anthropic to OpenAI Responses compatibility', () => {
  it('maps messages, tool calls and limits to the Responses request shape', () => {
    expect(anthropicRequestToOpenAiResponses({
      model: 'fixture-model', max_tokens: 80, system: 'fixture system',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call-1', name: 'run', input: { ok: true } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'done' }] },
      ],
      tools: [{ name: 'run', input_schema: { type: 'object' } }],
      tool_choice: { type: 'tool', name: 'run' }, stream: true,
    })).toEqual({
      model: 'fixture-model', max_output_tokens: 80, stream: true,
      input: [
        { role: 'system', content: [{ type: 'input_text', text: 'fixture system' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
        { type: 'function_call', call_id: 'call-1', name: 'run', arguments: '{"ok":true}' },
        { type: 'function_call_output', call_id: 'call-1', output: 'done' },
      ],
      tools: [{ type: 'function', name: 'run', parameters: { type: 'object' } }],
      tool_choice: { type: 'function', name: 'run' },
    })
  })

  it('translates Responses output and streamed text/tool events into Anthropic messages', () => {
    expect(openAiResponsesResponseToAnthropic({
      id: 'resp-fixture', model: 'fixture-model', status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }, { type: 'function_call', call_id: 'call-1', name: 'run', arguments: '{"ok":true}' }],
      usage: { input_tokens: 12, output_tokens: 3 },
    })).toMatchObject({
      id: 'msg-resp-fixture', stop_reason: 'tool_use', usage: { input_tokens: 12, output_tokens: 3 },
      content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 'call-1', name: 'run', input: { ok: true } }],
    })
    const translator = createOpenAiResponsesAnthropicEventTranslator()
    const events = [
      ...translator.push({ type: 'response.created', response: { id: 'resp-fixture', model: 'fixture-model' } }),
      ...translator.push({ type: 'response.output_text.delta', delta: 'hello' }),
      ...translator.push({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', call_id: 'call-1', name: 'run' } }),
      ...translator.push({ type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"ok":true}' }),
      ...translator.push({ type: 'response.completed', response: { id: 'resp-fixture', model: 'fixture-model', output: [{ type: 'function_call' }], usage: { output_tokens: 3 } } }),
      ...translator.finish(),
    ]
    expect(events[0].event).toBe('message_start')
    expect(events.some(event => event.data.delta?.text === 'hello')).toBe(true)
    expect(events.some(event => event.data.delta?.partial_json === '{"ok":true}')).toBe(true)
    expect(events.at(-1)?.event).toBe('message_stop')
  })

  it('posts to /responses and translates non-streaming Responses results to Anthropic SSE', async () => {
    let call: { url: string; body: Record<string, unknown> } | undefined
    const relay = await openOpenAiChatRelay('https://gateway.example/v1', false, async (url, init) => {
      call = { url: String(url), body: JSON.parse(String(init?.body)) }
      return Response.json({ id: 'resp-fixture', model: 'fixture-model', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 2, output_tokens: 1 } })
    }, 'openai_responses')
    try {
      const response = await fetch(`${relay.baseUrl}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'fixture-key' }, body: JSON.stringify({ model: 'fixture-model', max_tokens: 20, messages: [{ role: 'user', content: 'hello' }], stream: true }) })
      const body = await response.text()
      expect(response.status).toBe(200)
      expect(call).toMatchObject({ url: 'https://gateway.example/v1/responses', body: { model: 'fixture-model', max_output_tokens: 20, stream: true } })
      expect(body).toContain('"text":"ok"')
      expect(body).toContain('"stop_reason":"end_turn"')
    } finally { await relay.close() }
  })

  it('maps jsonMode and thinking effort for both OpenAI Chat Completions and Responses', () => {
    expect(anthropicRequestToOpenAi({
      model: 'fixture-model', max_tokens: 100, stream: false,
      thinking: { type: 'adaptive' }, output_config: { effort: 'high' },
      messages: [{ role: 'user', content: 'next' }],
    }, { jsonMode: true })).toMatchObject({
      stream: false,
      response_format: { type: 'json_object' },
      reasoning_effort: 'high',
    })
    expect(anthropicRequestToOpenAi({
      model: 'fixture-model', max_tokens: 100, stream: false,
      thinking: { type: 'enabled', budget_tokens: 1024 },
      messages: [{ role: 'user', content: 'next' }],
    })).toMatchObject({
      stream: false,
      reasoning_effort: 'low',
    })
    expect(anthropicRequestToOpenAi({
      model: 'fixture-model', max_tokens: 100, stream: false,
      messages: [{ role: 'user', content: 'next' }],
    })).not.toHaveProperty('reasoning_effort')
    expect(anthropicRequestToOpenAiResponses({
      model: 'fixture-model', max_tokens: 100, stream: false,
      thinking: { type: 'enabled', budget_tokens: 4096 },
      messages: [{ role: 'user', content: 'next' }],
    }, { jsonMode: true })).toMatchObject({
      stream: false,
      text: { format: { type: 'json_object' } },
      reasoning: { effort: 'medium' },
    })
    // When Anthropic tools are present, do not attach conflicting json_object format.
    const withToolsChat = anthropicRequestToOpenAi({
      model: 'fixture-model', max_tokens: 100, stream: false,
      tools: [{ name: 'playwright_step', input_schema: { type: 'object', properties: {} } }],
      tool_choice: { type: 'auto' },
      messages: [{ role: 'user', content: 'next' }],
    }, { jsonMode: true })
    expect(withToolsChat.tools).toHaveLength(1)
    expect(withToolsChat.tool_choice).toBe('auto')
    expect(withToolsChat).not.toHaveProperty('response_format')
    const withToolsResp = anthropicRequestToOpenAiResponses({
      model: 'fixture-model', max_tokens: 100, stream: false,
      tools: [{ name: 'playwright_step', input_schema: { type: 'object', properties: {} } }],
      tool_choice: { type: 'auto' },
      messages: [{ role: 'user', content: 'next' }],
    }, { jsonMode: true })
    expect(withToolsResp.tools).toHaveLength(1)
    expect(withToolsResp.tool_choice).toBe('auto')
    expect(withToolsResp).not.toHaveProperty('text')
  })

  it('reuses registered workshop relay routes and translates X-WeWorker-Json-Mode without forwarding the internal header', async () => {
    let forwarded: { url: string; headers: Headers; body: Record<string, unknown> } | undefined
    const registry = createOpenAiRelayRegistry(async (url, init) => {
      forwarded = { url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) }
      return Response.json({
        id: 'chatcmpl-workshop', model: 'fixture-model',
        choices: [{ message: { content: '{"thought":"ok","python_code":"","done":true,"final_response":"done","user_intervention":null}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 8 },
      })
    })
    const routeA = registry.register({ baseUrl: 'https://gateway.example/v1', protocol: 'openai_chat_completions', options: { model: 'fixture-model' } })
    const routeB = registry.register({ baseUrl: 'https://gateway.example/v1', protocol: 'openai_chat_completions', options: { model: 'fixture-model' } })
    expect(routeA).toBe(routeB)

    const req = Object.assign(new EventEmitter(), {
      headers: { authorization: 'Bearer fixture-key', 'x-weworker-json-mode': 'object' },
      body: { model: 'fixture-model', max_tokens: 200, stream: false, messages: [{ role: 'user', content: 'step' }] },
    }) as unknown as http.IncomingMessage & { body?: unknown }
    let statusCode = 0
    let payload = ''
    const done = new Promise<void>(resolve => {
      const res = Object.assign(new EventEmitter(), {
        headersSent: false,
        writableEnded: false,
        writeHead(code: number) { statusCode = code; this.headersSent = true; return this },
        end(chunk?: string) { if (chunk) payload += chunk; this.writableEnded = true; resolve(); return this },
      }) as unknown as http.ServerResponse
      expect(registry.handle(routeA, req, res)).toBe(true)
      expect(registry.handle('00000000000000000000000000000000', req, res)).toBe(false)
    })
    await done
    expect(statusCode).toBe(200)
    expect(forwarded?.url).toBe('https://gateway.example/v1/chat/completions')
    expect(forwarded?.headers.get('authorization')).toBe('Bearer fixture-key')
    expect(forwarded?.headers.has('x-weworker-json-mode')).toBe(false)
    expect(forwarded?.body).toMatchObject({ stream: false, response_format: { type: 'json_object' } })
    expect(JSON.parse(payload)).toMatchObject({
      type: 'message', role: 'assistant', stop_reason: 'end_turn',
      content: [{ type: 'text', text: '{"thought":"ok","python_code":"","done":true,"final_response":"done","user_intervention":null}' }],
    })
    registry.close()
  })
})
