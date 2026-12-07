import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DesktopRouteCandidateStore } from '../desktop-route-candidates.js'
import { createLocalApprovedRouteService } from '../api-query-router/local-approved-routes.js'
import { approvalBase, approvalBinding } from '../api-query-router/fast-route-candidates.js'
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
    const base = approvalBase(candidates, 'workspace-a', candidate.id)!
    let calls = 0
    const dispatch = async () => { calls += 1; return RESPONSE }
    const preview = await service.previewFields(base, [], {
      workId: 'work-a', catalog, dispatch, candidateId: candidate.id,
    })

    expect(calls).toBe(1)
    expect(preview.fields.map((field) => field.key)).toEqual(['label', 'remaining', 'usagePercent', 'resetTime'])
    expect(preview.markdown).toContain('First')
    expect(preview.markdown).toContain('453495163')

    // The UI approves exactly the field set that was previewed; narrowing it requires a re-test.
    const keys = preview.fields.map((field) => field.key)
    const route = service.approveStored(preview.token, preview.revision!, keys, { catalog },
      approvalBinding(base, candidate.id))
    expect(route.question).toBe('How much quota is left?')
    expect(route.tool).toBe('example.com.quota')
    expect(route.args).toEqual(runnable.args)

    const answer = await service.execute(route, { workId: 'work-a', catalog, dispatch })
    expect(answer).toContain('| label | remaining | usagePercent | resetTime |')
    expect(answer).toContain('| First | 453495163 |')
    expect(calls).toBe(2)
  })

  it('rejects a narrowed field set on the same preview token', async () => {
    const { service, catalog } = fixture()
    const base = {
      workspaceId: 'workspace-a', scope: 'machine' as const, question: 'How much quota is left?',
      tool: 'example.com.quota', args: {},
    }
    const preview = await service.previewFields(base, [], {
      workId: 'work-a', catalog, dispatch: async () => RESPONSE, candidateId: 'candidate-a',
    })
    expect(() => service.approveStored(preview.token, preview.revision!, ['label'], { catalog },
      approvalBinding(base, 'candidate-a'))).toThrowError()
  })

  it('refuses an envelope with two arrays even from a shell-observed candidate', async () => {
    const { service, catalog } = fixture()
    const ambiguous = JSON.stringify({ rows: [{ label: 'A' }], items: [{ label: 'B' }] })
    await expect(service.previewFields({
      workspaceId: 'workspace-a', scope: 'machine', question: 'Which rows?',
      tool: 'example.com.quota', args: {},
    }, [], { workId: 'work-a', catalog, dispatch: async () => ambiguous, candidateId: 'candidate-a' }))
      .rejects.toMatchObject({ reason: 'unsafe' })
  })
})

describe('candidate approval is bound to the candidate it previewed', () => {
  /** Two candidates on one tool with the same args: only the question (and id) differ. */
  function twoCandidates(store: DesktopRouteCandidateStore) {
    const first = store.recordShellCall({
      workspaceKey: 'workspace-a', workId: 'work-a', turnId: 'turn-a',
      question: 'How much quota is left?', toolUseId: 'call-1',
      adapterId: 'example.com', toolId: 'quota', args: {},
    })!
    const second = store.recordShellCall({
      workspaceKey: 'workspace-a', workId: 'work-a', turnId: 'turn-b',
      question: 'Which quota remains?', toolUseId: 'call-2',
      adapterId: 'example.com', toolId: 'quota', args: {},
    })!
    return { first, second }
  }

  it('keeps both candidates and writes nothing when a token is used for the other candidate', async () => {
    const { service, catalog } = fixture()
    const candidates = new DesktopRouteCandidateStore()
    const { first, second } = twoCandidates(candidates)
    const firstBase = approvalBase(candidates, 'workspace-a', first.id)!
    const secondBase = approvalBase(candidates, 'workspace-a', second.id)!
    // Same tool, same fixed args: the same field set and revision will be previewed for both,
    // so nothing but the candidate binding can tell them apart.
    expect({ tool: firstBase.tool, args: firstBase.args }).toEqual({ tool: secondBase.tool, args: secondBase.args })

    const preview = await service.previewFields(firstBase, [], {
      workId: 'work-a', catalog, dispatch: async () => RESPONSE, candidateId: first.id,
    })
    const keys = preview.fields.map((field) => field.key)
    expect(() => service.approveStored(preview.token, preview.revision!, keys, { catalog },
      approvalBinding(secondBase, second.id))).toThrowError()

    // Cross use must not save a route, remove a candidate or burn the ticket.
    expect(service.snapshot().routes).toEqual([])
    expect(candidates.getRunnable('workspace-a', first.id)).not.toBeNull()
    expect(candidates.getRunnable('workspace-a', second.id)).not.toBeNull()

    const route = service.approveStored(preview.token, preview.revision!, keys, { catalog },
      approvalBinding(firstBase, first.id))
    expect(route.question).toBe('How much quota is left?')
    candidates.consumeRunnable('workspace-a', first.id)
    expect(candidates.getRunnable('workspace-a', second.id)).not.toBeNull()
    expect(candidates.list('workspace-a').map((item) => item.id)).toEqual([second.id])
  })

  it('lets any conversation in the same workspace test and approve a candidate', async () => {
    const { service, catalog } = fixture()
    const candidates = new DesktopRouteCandidateStore()
    const { first } = twoCandidates(candidates)
    // The candidate was observed in work-a; the user opened work-b of the same workspace.
    const base = approvalBase(candidates, 'workspace-a', first.id)!
    expect(base.tool).toBe('example.com.quota')
    const preview = await service.previewFields(base, [], {
      workId: 'work-b', catalog, dispatch: async () => RESPONSE, candidateId: first.id,
    })
    const route = service.approveStored(preview.token, preview.revision!, preview.fields.map((field) => field.key),
      { catalog }, approvalBinding(base, first.id))
    expect(route.question).toBe(first.question)
    expect(service.snapshot().routes).toHaveLength(1)
  })

  it('still refuses a candidate from another workspace', () => {
    const candidates = new DesktopRouteCandidateStore()
    const { first } = twoCandidates(candidates)
    expect(approvalBase(candidates, 'workspace-b', first.id)).toBeNull()
  })
})
