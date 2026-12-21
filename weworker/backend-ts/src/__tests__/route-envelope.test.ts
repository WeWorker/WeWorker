import { describe, expect, it } from 'vitest'
import { renderGeneric } from '../api-query-router/generic-renderer.js'
import { classifyDispatchPayload } from '../api-query-router/route-dispatch.js'
import type { RouterRenderSchema } from '../router-config/types.js'

// `webcli call --output-format=json` wraps every result in its protocol envelope.
const wrap = (result: unknown) => JSON.stringify({ schemaVersion: 1, ok: true, result })
const schema: RouterRenderSchema = {
  title: '会议室', dataSource: 'rooms', maxRows: 60, emptyMessage: '经查询，当前没有符合条件的空闲会议室。',
  columns: [{ type: 'text', key: 'display', title: '会议室' }, { type: 'text', key: 'capacity', title: '容量' }],
} as RouterRenderSchema
const lookupSchema = (id: string) => (id === 'example-rooms' ? schema : undefined)
const rooms = {
  ok: true, status: 200, url: 'https://example.invalid/api/rooms', query: { workplace: '示例职场' },
  count: 1, rooms: [{ display: '示例会议室 16-01', capacity: 8, available: true }], raw: { code: 0 },
}

describe('the desktop WebCLI protocol envelope', () => {
  it('is unwrapped before a declarative schema and the generic rendering see the payload', () => {
    const table = renderGeneric(wrap(rooms), '会议室', { schemaId: 'example-rooms' }, { lookupSchema })
    expect(table).toContain('示例会议室 16-01')
    expect(table).not.toContain('schemaVersion')
    const generic = renderGeneric(wrap({ count: 2, items: [{ name: '甲' }, { name: '乙' }] }))
    expect(generic).toContain('甲')
    expect(generic).not.toContain('schemaVersion')
  })

  it('shows the empty message of the schema for a wrapped empty list', () => {
    const empty = renderGeneric(wrap({ ok: true, count: 0, rooms: [] }), '会议室', { schemaId: 'example-rooms' }, { lookupSchema })
    expect(empty).toContain('没有符合条件的空闲会议室')
  })

  it('keeps a business field of the same name that is not the protocol tag', () => {
    const kept = renderGeneric(JSON.stringify({ schemaVersion: 3, result: { kept: true } }))
    expect(kept).toContain('schemaVersion')
  })

  it('lets the dispatch judgement see a failure wrapped by the protocol', () => {
    expect(classifyDispatchPayload(wrap({ ok: false, msg: 'login required' }))).toMatchObject({ kind: 'authentication' })
    expect(classifyDispatchPayload(wrap({ error: 'Example failure' }))).toMatchObject({ kind: 'error_payload' })
    expect(classifyDispatchPayload(wrap(rooms))).toBeNull()
    expect(classifyDispatchPayload(JSON.stringify({ schemaVersion: 1, ok: false, error: { code: 'HOST_BUSY', message: 'Example' } }))).toMatchObject({ kind: 'error_payload' })
  })
})
