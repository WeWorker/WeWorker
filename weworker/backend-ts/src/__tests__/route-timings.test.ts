import { describe, expect, it } from 'vitest'
import { routeTimingsFromContents } from '../works-store.js'

const assistant = (...blocks: unknown[]) => JSON.stringify(blocks)

describe('recent route timings', () => {
  it('keeps only timing blocks that carry a tool and args', () => {
    const contents = [
      assistant({ type: 'text', text: 'answer' }, { type: 'timing', totalMs: 10, llmMs: 0, execMs: 10, steps: 1,
        routeTool: 'example.com.list', routeArgs: '{"limit":2}' }),
      assistant({ type: 'timing', totalMs: 10, llmMs: 10, execMs: 0, steps: 3 }),
      assistant({ type: 'timing', routeTool: 'example.com.list' }),
    ]
    expect(routeTimingsFromContents(contents)).toEqual([
      { tool: 'example.com.list', args: '{"limit":2}' },
    ])
  })

  it('ignores torn writes and non-array content instead of throwing', () => {
    expect(routeTimingsFromContents([
      '{"not":"closed"',
      JSON.stringify({ type: 'timing', routeTool: 'example.com.list', routeArgs: '{}' }),
      JSON.stringify([{ type: 'tool_use', id: 'x' }]),
    ])).toEqual([])
  })

  it('returns every usable timing in storage order', () => {
    const contents = [
      assistant({ type: 'timing', routeTool: 'example.com.b', routeArgs: '{"q":"b"}' }),
      assistant({ type: 'timing', routeTool: 'example.com.a', routeArgs: '{"q":"a"}' }, { type: 'timing', routeTool: 'example.com.c', routeArgs: '{}' }),
    ]
    expect(routeTimingsFromContents(contents)).toEqual([
      { tool: 'example.com.b', args: '{"q":"b"}' },
      { tool: 'example.com.a', args: '{"q":"a"}' },
      { tool: 'example.com.c', args: '{}' },
    ])
  })
})
