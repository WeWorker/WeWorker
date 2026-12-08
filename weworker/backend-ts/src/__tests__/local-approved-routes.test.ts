import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLocalApprovedRouteService, LocalRouteError, renderLocalRouteResult, type LocalRouteInput } from '../api-query-router/local-approved-routes.js'
import { approvalBinding } from '../api-query-router/fast-route-candidates.js'
import type { ToolCatalog, CatalogTool } from '../api-query-router/tool-catalog.js'

const dirs: string[] = []
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-routes-test-')); dirs.push(dir)
  const tool: CatalogTool = { name: 'example.list', adapterId: 'example', description: '', parameters: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 10 } }, required: ['limit'], additionalProperties: false }, safety: 'read', direct: true, requiresConfirmation: false, aliases: [] }
  const catalog: ToolCatalog = { tools: [tool], directTools: [tool], adapterIds: new Set(['example']), byName: new Map([[tool.name, tool]]) }
  const input: LocalRouteInput = { workspaceId: 'workspace-A', question: 'List example records?', tool: tool.name, args: { limit: 2 }, display: { columns: [{ key: 'name', type: 'text' }], maxRows: 2 } }
  return { service: createLocalApprovedRouteService(path.join(dir, 'approved.json')), input, catalog, dir, tool }
}
const response = JSON.stringify({ ok: true, items: [{ name: 'One', secret: 'hidden' }, { name: 'Two', secret: 'hidden' }] })
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })
describe('local approved exact route', () => {
  it('requires explicit successful preview, writes private versioned file, exact scope and normalized equality', async () => {
    const { service, input, catalog, dir } = fixture()
    expect(() => service.approve(input, 'not-previewed', 0, { catalog })).toThrowError(LocalRouteError)
    let calls = 0
    const preview = await service.preview(input, { workId: 'turn', catalog, dispatch: async () => { calls++; return response } })
    expect(calls).toBe(1)
    expect(preview.markdown).toContain('One')
    expect(preview.markdown).not.toContain('hidden')
    const route = service.approve(input, preview.token, 0, { catalog })
    expect(route.tool).toBe('example.list')
    expect(service.snapshot().revision).toBe(1)
    expect(service.lookup(' LIST  example RECORDS?', 'workspace-A', { catalog }).route?.id).toBe(route.id)
    expect(service.lookup('List example records!', 'workspace-A', { catalog }).route).toBeNull()
    expect(service.lookup(input.question, 'workspace-B', { catalog }).route).toBeNull()
    expect(service.lookup(input.question, 'workspace-A', { catalog, isReserved: () => true }).route).toBeNull()
    const file = JSON.parse(fs.readFileSync(path.join(dir, 'approved.json'), 'utf8'))
    expect(file.schemaVersion).toBe(1)
    expect(file.checksum).toMatch(/^[a-f0-9]{64}$/)
    expect(file.routes).toHaveLength(1)
  })

  it('keeps legacy workspace records local while explicitly scoped new routes are machine-wide', async () => {
    const { service, input, catalog, dir } = fixture()
    const preview = await service.preview(input, { workId: 'turn', catalog, dispatch: async () => response })
    const legacy = service.approve(input, preview.token, 0, { catalog })
    const globalInput: LocalRouteInput = { ...input, scope: 'machine', question: 'Show all example records?' }
    const globalPreview = await service.preview(globalInput, { workId: 'turn', catalog, dispatch: async () => response })
    const globalRoute = service.approve(globalInput, globalPreview.token, 1, { catalog })
    const reloaded = createLocalApprovedRouteService(path.join(dir, 'approved.json'))
    expect(reloaded.snapshot().status).toBe('ok')
    expect(reloaded.snapshot().routes.find(route => route.id === legacy.id)).not.toHaveProperty('scope')
    expect(reloaded.lookup(input.question, 'workspace-B', { catalog }).reason).toBe('missing')
    expect(reloaded.lookup(globalInput.question, 'workspace-B', { catalog }).route?.id).toBe(globalRoute.id)
    expect(reloaded.list('workspace-A', { catalog }).routes).toHaveLength(2)
    expect(reloaded.list('workspace-B', { catalog }).routes.map(({ route }) => route.id)).toEqual([globalRoute.id])
    const calls: string[] = []
    expect(await reloaded.execute(globalRoute, { workId: 'turn', catalog, dispatch: async name => { calls.push(name); return response } })).toContain('One')
    expect(calls).toEqual(['example.list'])
    expect(() => reloaded.remove(legacy.id, 'workspace-B', 2)).toThrowError(LocalRouteError)
    reloaded.remove(globalRoute.id, 'workspace-B', 2)
    expect(reloaded.lookup(globalInput.question, 'workspace-A', { catalog }).reason).toBe('missing')
    expect(reloaded.lookup(input.question, 'workspace-A', { catalog }).route?.id).toBe(legacy.id)
  })

  it('never widens legacy records implicitly and prevents overlapping exact questions', async () => {
    const { service, input, catalog, dir } = fixture()
    const legacyPreview = await service.preview(input, { workId: 'turn', catalog, dispatch: async () => response })
    service.approve(input, legacyPreview.token, 0, { catalog })
    const otherInput = { ...input, workspaceId: 'workspace-B' }
    const otherPreview = await service.preview(otherInput, { workId: 'turn', catalog, dispatch: async () => response })
    service.approve(otherInput, otherPreview.token, 1, { catalog })
    expect(service.lookup(input.question, 'workspace-C', { catalog }).reason).toBe('missing')
    const globalInput: LocalRouteInput = { ...input, scope: 'machine' }
    const globalPreview = await service.preview(globalInput, { workId: 'turn', catalog, dispatch: async () => response })
    expect(() => service.approve(globalInput, globalPreview.token, 2, { catalog })).toThrowError(LocalRouteError)
    const distinctGlobal: LocalRouteInput = { ...globalInput, question: 'Show different records?' }
    const distinctPreview = await service.preview(distinctGlobal, { workId: 'turn', catalog, dispatch: async () => response })
    service.approve(distinctGlobal, distinctPreview.token, 2, { catalog })
    const collidingPreview = await service.preview({ ...distinctGlobal, scope: undefined, workspaceId: 'workspace-C' }, { workId: 'turn', catalog, dispatch: async () => response })
    expect(() => service.approve({ ...distinctGlobal, scope: undefined, workspaceId: 'workspace-C' }, collidingPreview.token, 3, { catalog })).toThrowError(LocalRouteError)
    expect(service.snapshot().status).toBe('ok')
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'approved.json'), 'utf8')).schemaVersion).toBe(1)
    await expect(service.preview({ ...input, scope: 'unknown' } as unknown as LocalRouteInput, { workId: 'turn', catalog, dispatch: async () => response })).rejects.toMatchObject({ reason: 'unsafe' })
  })

  it('fails closed on corruption without wiping or replacing existing records', async () => {
    const { service, input, catalog, dir } = fixture()
    const ticket = await service.preview(input, { workId: 'turn', catalog, dispatch: async () => response })
    service.approve(input, ticket.token, 0, { catalog })
    const file = path.join(dir, 'approved.json')
    fs.writeFileSync(file, '{broken json', 'utf8')
    expect(service.snapshot().status).toBe('invalid')
    expect(service.lookup(input.question, input.workspaceId, { catalog }).route).toBeNull()
    await expect(service.preview(input, { workId: 'turn', catalog, dispatch: async () => response })).rejects.toMatchObject({ reason: 'invalid' })
    expect(() => service.remove('anything', input.workspaceId, 1)).toThrowError(LocalRouteError)
    expect(fs.readFileSync(file, 'utf8')).toBe('{broken json')
  })

  it('suspends changed, missing, disabled and unsafe tools while keeping route on disk', async () => {
    const { service, input, catalog, tool } = fixture()
    const ticket = await service.preview(input, { workId: 'turn', catalog, dispatch: async () => response })
    service.approve(input, ticket.token, 0, { catalog })
    for (const changed of [ { ...tool, safety: 'write' }, { ...tool, requiresConfirmation: true }, { ...tool, navigateBefore: 'https://example.com/' }, { ...tool, parameters: { ...tool.parameters, description: 'changed' } } ]) {
      const current = { ...catalog, byName: new Map([[tool.name, changed]]) }
      expect(service.lookup(input.question, input.workspaceId, { catalog: current }).reason).toBe('suspended')
      expect(service.snapshot().routes).toHaveLength(1)
    }
    expect(service.lookup(input.question, input.workspaceId, { catalog: { ...catalog, byName: new Map() } }).reason).toBe('suspended')
  })

  it('rejects unsafe args, unsafe field names, result secrets, and unsuccessful dispatch without writing', async () => {
    const { service, input, catalog } = fixture()
    await expect(service.preview({ ...input, args: { limit: 20 } }, { workId: 'turn', catalog, dispatch: async () => response })).rejects.toMatchObject({ reason: 'unavailable' })
    await expect(service.preview({ ...input, display: { columns: [{ key: 'secret', type: 'text' }], maxRows: 2 } }, { workId: 'turn', catalog, dispatch: async () => response })).rejects.toMatchObject({ reason: 'unsafe' })
    await expect(service.preview(input, { workId: 'turn', catalog, dispatch: async () => '{"error":"auth required"}' })).rejects.toMatchObject({ reason: 'dispatch_failed' })
    expect(() => renderLocalRouteResult('{"ok":true,"items":[{"name":"<img src=x>"}]}', input.display)).toThrowError(LocalRouteError)
    expect(service.snapshot().revision).toBe(0)
  })

  it('rejects ambiguous arrays, error envelopes, unknown list keys and unsafe hidden rows', () => {
    const { input } = fixture()
    const rejects = [
      { ok: false, items: [{ name: 'One' }] },
      { ok: true, code: 401, items: [{ name: 'One' }] },
      { ok: true, status: 'failed', items: [{ name: 'One' }] },
      { ok: true, message: 'not logged in', items: [{ name: 'One' }] },
      { ok: true, records: [{ name: 'One' }] },
      { ok: true, items: [{ name: 'One' }], records: [{ name: 'Two' }] },
      { ok: true, items: [], records: [{ name: 'Two' }] },
      { ok: true, result: { items: [{ name: 'One' }] }, data: { items: [{ name: 'Two' }] } },
      { ok: true, items: [{ name: 'One' }, { name: 'Two' }, { name: '<img src=x>' }] },
      { ok: true, items: [{ name: 'One' }, { name: 'Two' }, { name: 'token=example-placeholder' }] },
      { ok: true, items: [{ name: 'One' }, { name: 'Two' }, { name: 42 }] },
    ]
    for (const payload of rejects) expect(() => renderLocalRouteResult(JSON.stringify(payload), input.display)).toThrowError(LocalRouteError)
  })

  it('accepts a bare list envelope and projects only the declared safe columns', () => {
    const display: LocalRouteInput['display'] = { maxRows: 10, columns: [
      { key: 'label', type: 'text' }, { key: 'remaining', type: 'number' },
    ] }
    const payload = { count: 2, note: 'aggregate only', rows: [
      { label: 'First', remaining: 453_495_163, hidden: 'never rendered' },
      { label: 'Second', remaining: 598_331_618, hidden: 'never rendered' },
    ] }
    const markdown = renderLocalRouteResult(JSON.stringify(payload), display)
    expect(markdown).toContain('First')
    expect(markdown).toContain('453495163')
    expect(markdown).not.toContain('never rendered')
  })

  it('checks column types and escapes markdown instead of interpreting values', () => {
    const display: LocalRouteInput['display'] = { maxRows: 2, columns: [
      { key: 'name', type: 'text', title: 'Name' }, { key: 'count', type: 'number' },
      { key: 'day', type: 'date' }, { key: 'state', type: 'status' },
    ] }
    const row = { name: '[click](example.com) | **bold**', count: 3.5, day: '2025-02-03', state: '`active`' }
    const md = renderLocalRouteResult(JSON.stringify({ success: true, items: [row] }), display)
    expect(md).toContain('\\[click\\]\\(example\\.com\\) \\| \\*\\*bold\\*\\*')
    expect(md).toContain('\\`active\\`')
    expect(md).not.toContain('[click](example.com)')
    for (const changed of [{ ...row, count: '3' }, { ...row, count: true }, { ...row, day: 'yesterday' }, { ...row, state: false }, { ...row, count: null }]) {
      expect(() => renderLocalRouteResult(JSON.stringify({ success: true, items: [changed] }), display)).toThrowError(LocalRouteError)
    }
    expect(() => renderLocalRouteResult(JSON.stringify({ ok: true, items: [row] }), { ...display, columns: [{ key: 'name', type: 'text', title: '**Injected**' }] })).toThrowError(LocalRouteError)
  })

  it('executes only the matching persisted current read route; fails closed without chat persistence', async () => {
    const { service, input, catalog, tool } = fixture()
    const ticket = await service.preview(input, { workId: 'turn', catalog, dispatch: async () => response })
    const route = service.approve(input, ticket.token, 0, { catalog })
    const calls: string[] = []
    const dispatch = async (name: string, args: string, workId: string) => { calls.push(`${name}/${args}/${workId}`); return response }
    const options = { workId: 'turn', catalog, dispatch }
    expect(await service.execute(route, options)).toContain('One')
    expect(calls).toEqual(['example.list/{"limit":2}/turn'])
    expect(await service.execute({ ...route, args: { limit: 5 } }, options)).toBeNull()
    expect(await service.execute(route, { ...options, isReserved: () => true })).toBeNull()
    expect(await service.execute(route, { ...options, catalog: { ...catalog, byName: new Map([[tool.name, { ...tool, safety: 'write' }]]) } })).toBeNull()
    expect(calls).toHaveLength(1)
    expect(await service.execute(route, { ...options, dispatch: async () => '{"error":"not logged in"}' })).toBeNull()
    expect(await service.execute(route, { ...options, dispatch: async () => '{"ok":true,"items":[{"name":"<script>bad</script>"}]}' })).toBeNull()
    expect(service.snapshot().routes).toHaveLength(1)
  })

  it('requires revision and exact preview input; deletion only removes its own route', async () => {
    const { service, input, catalog } = fixture()
    const preview = await service.preview(input, { workId: 'turn', catalog, dispatch: async () => response })
    expect(() => service.approve({ ...input, question: 'different question' }, preview.token, 0, { catalog })).toThrowError(LocalRouteError)
    const second = await service.preview(input, { workId: 'turn', catalog, dispatch: async () => response })
    expect(() => service.approve(input, second.token, 5, { catalog })).toThrowError(LocalRouteError)
    const route = service.approve(input, second.token, 0, { catalog })
    expect(() => service.remove(route.id, input.workspaceId, 0)).toThrowError(LocalRouteError)
    expect(() => service.remove(route.id, 'workspace-B', 1)).toThrowError(LocalRouteError)
    service.remove(route.id, input.workspaceId, 1)
    expect(service.snapshot()).toMatchObject({ revision: 2, routes: [] })
  })

  it('discovers safe display fields on the first test and only approves the previewed field set', async () => {
    const { service, input, catalog } = fixture()
    const base = { workspaceId: input.workspaceId, scope: 'machine' as const, question: 'Show example rows?', tool: input.tool, args: input.args }
    const binding = approvalBinding(base, 'candidate-a')
    let calls = 0
    const preview = await service.previewFields(base, [], {
      workId: 'turn', catalog, dispatch: async () => { calls++; return response }, candidateId: 'candidate-a',
    })
    expect(calls).toBe(1)
    expect(preview.fields.map((field) => field.key)).toEqual(['name'])
    expect(preview.revision).toBe(0)
    expect(preview.markdown).toContain('One')
    expect(preview.markdown).not.toContain('hidden')
    // A different field set must not consume the ticket.
    expect(() => service.approveStored(preview.token, 0, ['secret'], { catalog }, binding)).toThrowError(LocalRouteError)
    expect(() => service.approveStored(preview.token, 0, ['name', 'other'], { catalog }, binding)).toThrowError(LocalRouteError)
    const route = service.approveStored(preview.token, 0, ['name'], { catalog }, binding)
    expect(route.display.columns.map((column) => column.key)).toEqual(['name'])
    expect(service.snapshot().revision).toBe(1)
  })

  it('rejects a preview ticket when the candidate binding does not match', async () => {
    const { service, input, catalog } = fixture()
    const base = { workspaceId: input.workspaceId, scope: 'machine' as const, question: 'Show example rows?', tool: input.tool, args: input.args }
    const preview = await service.previewFields(base, [], {
      workId: 'turn', catalog, dispatch: async () => response, candidateId: 'candidate-a',
    })
    const own = approvalBinding(base, 'candidate-a')
    const stolen = { ...own, candidateId: 'candidate-b' }
    expect(() => service.approveStored(preview.token, 0, ['name'], { catalog }, stolen)).toThrowError(LocalRouteError)
    expect(() => service.approveStored(preview.token, 0, ['name'], { catalog }, { ...own, workspaceId: 'workspace-other' })).toThrowError(LocalRouteError)
    expect(() => service.approveStored(preview.token, 0, ['name'], { catalog }, { ...own, question: 'Another question?' })).toThrowError(LocalRouteError)
    expect(() => service.approveStored(preview.token, 0, ['name'], { catalog }, { ...own, args: { ...base.args, limit: 9 } })).toThrowError(LocalRouteError)
    // The failed attempts must not consume the ticket or touch the store.
    expect(service.snapshot().revision).toBe(0)
    expect(service.snapshot().routes).toEqual([])
    const route = service.approveStored(preview.token, 0, ['name'], { catalog }, own)
    expect(route.question).toBe(base.question)
  })

  it('refuses to issue a preview ticket without a candidate binding', async () => {
    const { service, input, catalog } = fixture()
    const base = { workspaceId: input.workspaceId, scope: 'machine' as const, question: 'Show example rows?', tool: input.tool, args: input.args }
    await expect(service.previewFields(base, [], { workId: 'turn', catalog, dispatch: async () => response }))
      .rejects.toMatchObject({ reason: 'unsafe' })
  })

  it('rejects a field the backend never offered instead of silently dropping it', async () => {
    const { service, input, catalog } = fixture()
    const base = { workspaceId: input.workspaceId, scope: 'machine' as const, question: 'Show example rows?', tool: input.tool, args: input.args }
    await expect(service.previewFields(base, ['missing'], {
      workId: 'turn', catalog, dispatch: async () => response, candidateId: 'candidate-a',
    })).rejects.toMatchObject({ reason: 'unsafe' })
    await expect(service.previewFields(base, ['secret'], {
      workId: 'turn', catalog, dispatch: async () => response, candidateId: 'candidate-a',
    })).rejects.toMatchObject({ reason: 'unsafe' })
  })

  it('accepts an adapter manifest that omits additionalProperties and carries default/undefined metadata', async () => {
    // Shape copied from a real Adapter v2 manifest: no `additionalProperties`, params carry
    // `default`, and the parser leaves `x-webcli-*` placeholders as undefined keys.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-routes-test-')); dirs.push(dir)
    const parameters: Record<string, unknown> = {
      type: 'object',
      properties: {
        pageSize: { type: 'integer', description: '每页数量', minimum: 1, maximum: 100, default: 30 },
        pageIndex: { type: 'integer', description: '页码', minimum: 1, default: 1 },
      },
      required: [],
      'x-webcli-requires-confirmation': undefined,
      'x-webcli-confirmation-message': undefined,
    }
    const tool: CatalogTool = {
      name: 'example.todos', adapterId: 'example', description: '', parameters,
      safety: 'read', direct: true, requiresConfirmation: false, aliases: [],
    }
    const catalog: ToolCatalog = {
      tools: [tool], directTools: [tool], adapterIds: new Set(['example']), byName: new Map([[tool.name, tool]]),
    }
    const service = createLocalApprovedRouteService(path.join(dir, 'approved.json'))
    const base = {
      workspaceId: 'workspace-a', scope: 'machine' as const, question: '我的待办有哪些',
      tool: tool.name, args: { pageSize: 100, pageIndex: 1 },
    }
    const preview = await service.previewFields(base, [], {
      workId: 'work-a', catalog, candidateId: 'candidate-a',
      dispatch: async () => JSON.stringify({ rows: [{ name: 'First' }] }),
    })
    const route = service.approveStored(preview.token, preview.revision!,
      preview.fields.map((field) => field.key), { catalog }, approvalBinding(base, 'candidate-a'))
    expect(route.args).toEqual({ pageSize: 100, pageIndex: 1 })
    expect(route.question).toBe('我的待办有哪些')
  })
})
