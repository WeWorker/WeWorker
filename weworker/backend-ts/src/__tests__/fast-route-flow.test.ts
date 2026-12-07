import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DesktopRouteCandidateStore } from '../desktop-route-candidates.js'
import { createLocalApprovedRouteService } from '../api-query-router/local-approved-routes.js'
import type { CatalogTool, ToolCatalog } from '../api-query-router/tool-catalog.js'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-route-flow-'))
  dirs.push(dir)
  const tool: CatalogTool = {
    name: 'example.com.quota', adapterId: 'example.com', description: '',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    safety: 'read', direct: true, requiresConfirmation: false, aliases: [],
  }
  const catalog: ToolCatalog = {
    tools: [tool], directTools: [tool], adapterIds: new Set(['example.com']), byName: new Map([[tool.name, tool]]),
  }
  return { service: createLocalApprovedRouteService(path.join(dir, 'approved.json')), catalog, dir }
}

/** Mirrors a real business envelope: an aggregate list under `rows` with no ok/code flag. */
const RESPONSE = JSON.stringify({
  count: 2,
  note: 'aggregate only',
  rows: [
    { label: 'First', remaining: 453495163, usagePercent: 24.42, resetTime: '2026-12-01 14:55:58' },
    { label: 'Second', remaining: 598331618, usagePercent: 0.28, resetTime: '2026-12-02 14:51:28' },
  ],
  trace_id: 'fixture-trace',
})

describe('shell-observed candidate to enabled fast route', () => {
  it('runs test → preview → approve → execute for a rows envelope', async () => {
    const { service, catalog } = fixture()
    const candidates = new DesktopRouteCandidateStore()
    const candidate = candidates.recordShellCall({
      workspaceKey: 'workspace-a', workId: 'work-a', turnId: 'turn-a',
      question: 'How much quota is left?', toolUseId: 'call-shell',
      adapterId: 'example.com', toolId: 'quota', args: {},
    })!
    expect(candidate.verification).toBe('observed_shell')

    const runnable = candidates.getRunnable('workspace-a', candidate.id)!
    let calls = 0
    const dispatch = async () => { calls += 1; return RESPONSE }
    const preview = await service.previewFields({
      workspaceId: 'workspace-a', scope: 'machine', question: candidate.question,
      tool: 'example.com.quota', args: { ...runnable.args },
    }, [], { workId: 'work-a', catalog, dispatch })

    expect(calls).toBe(1)
    expect(preview.fields.map((field) => field.key)).toEqual(['label', 'remaining', 'usagePercent', 'resetTime'])
    expect(preview.markdown).toContain('First')
    expect(preview.markdown).toContain('453495163')

    // The UI approves exactly the field set that was previewed; narrowing it requires a re-test.
    const keys = preview.fields.map((field) => field.key)
    const route = service.approveStored(preview.token, preview.revision!, keys, { catalog })
    expect(route.question).toBe('How much quota is left?')

    const answer = await service.execute(route, { workId: 'work-a', catalog, dispatch })
    expect(answer).toContain('| label | remaining | usagePercent | resetTime |')
    expect(answer).toContain('| First | 453495163 |')
    expect(calls).toBe(2)
  })

  it('rejects a narrowed field set on the same preview token', async () => {
    const { service, catalog } = fixture()
    const preview = await service.previewFields({
      workspaceId: 'workspace-a', scope: 'machine', question: 'How much quota is left?',
      tool: 'example.com.quota', args: {},
    }, [], { workId: 'work-a', catalog, dispatch: async () => RESPONSE })
    expect(() => service.approveStored(preview.token, preview.revision!, ['label'], { catalog }))
      .toThrowError()
  })

  it('refuses an envelope with two arrays even from a shell-observed candidate', async () => {
    const { service, catalog } = fixture()
    const ambiguous = JSON.stringify({ rows: [{ label: 'A' }], items: [{ label: 'B' }] })
    await expect(service.previewFields({
      workspaceId: 'workspace-a', scope: 'machine', question: 'Which rows?',
      tool: 'example.com.quota', args: {},
    }, [], { workId: 'work-a', catalog, dispatch: async () => ambiguous }))
      .rejects.toMatchObject({ reason: 'unsafe' })
  })
})
