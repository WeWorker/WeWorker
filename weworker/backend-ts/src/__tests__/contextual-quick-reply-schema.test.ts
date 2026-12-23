import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tryContextualQuickReply } from '../contextual-quick-reply.js'

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  displayCommit: vi.fn(),
  currentDisplay: vi.fn(),
}))
vi.mock('../desktop-webcli-context.js', () => ({
  currentDesktopDisplay: mocks.currentDisplay,
  recordWebcliReceipt: vi.fn(),
  commitDeliveredDisplay: mocks.displayCommit,
  clearDesktopDisplay: vi.fn(),
}))
vi.mock('../api-query-router/tool-catalog.js', () => ({
  getCatalog: () => ({
    byName: new Map([['example.com.item', {
      name: 'example.com.item', adapterId: 'example.com', direct: true, safety: 'read', requiresConfirmation: false,
      parameters: { type: 'object', properties: { id: { type: 'integer', minimum: 1 } }, required: ['id'], additionalProperties: false },
    }]]),
    adapterIds: new Set(['example.com']),
  }),
  isReadOnlyTool: (tool: { safety?: string; requiresConfirmation?: boolean }) => tool.safety === 'read' && tool.requiresConfirmation !== true,
}))
vi.mock('../works-store.js', () => ({ appendMessage: vi.fn() }))
vi.mock('../work-log-file.js', () => ({ appendWorkLog: vi.fn() }))
vi.mock('node:child_process', () => ({ execFile: vi.fn() }))
vi.mock('../webcli-path.js', () => ({ resolveWebcliEntry: () => 'webcli-entry.js' }))
vi.mock('../webcli-runner.js', () => ({
  runWebcliCallEx: mocks.execute,
  WebcliTimeoutError: class WebcliTimeoutError extends Error {},
}))

const display = {
  contextId: 'ctx-1', epoch: 'e1', revision: 5, roundId: 'round-1', snapshotId: 'snap-1',
  displayVersion: 'dv-1', orderedEntityRefs: ['ref-1', 'ref-2'], identities: ['id-alpha', 'id-beta'],
  completeness: 'complete' as const, turnId: 't0', registeredAt: Date.now(),
}

const envelope = {
  contextProtocolVersion: 1, kind: 'resolved', decisionId: 'd1', roundId: 'round-2',
  executionEligibility: 'read_only_allowed',
  selection: { snapshotId: 'snap-1', sourceRoundId: 'round-1', displayVersion: 'dv-1', entityRefs: ['ref-2'], actionId: 'detail' },
  steps: [{
    stepId: 's1', tool: 'example.com.item', args: { id: 42 },
    invocation: { command: 'call', tool: 'example.com.item', args: { id: 42 }, decision: 'd1', step: 's1' },
  }],
  context: { id: 'ctx-1', epoch: 'e1', revision: 6 },
}

let previousConfigDir: string | undefined
let tempDir = ''

beforeEach(() => {
  previousConfigDir = process.env.WEWORKER_ROUTER_CONFIG_DIR
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weworker-router-render-'))
  fs.writeFileSync(path.join(tempDir, 'manifest.json'), JSON.stringify({ schemaVersion: 1, layers: {} }))
  fs.writeFileSync(path.join(tempDir, 'patterns.json'), JSON.stringify({
    configs: {
      'example.com.item': {
        patterns: [{ type: 'keyword', keywords: ['示例'], examples: ['示例'], weight: 1 }],
        render: { type: 'schema', schemaId: 'example-detail' },
      },
    },
  }))
  fs.writeFileSync(path.join(tempDir, 'renderers.json'), JSON.stringify({
    schemas: {
      'example-detail': {
        title: '示例详情',
        sections: [{
          title: '基本信息',
          dataSource: 'item',
          columns: [
            { type: 'text', key: 'id', title: '编号' },
            { type: 'text', key: 'title', title: '标题' },
          ],
        }],
      },
    },
  }))
  process.env.WEWORKER_ROUTER_CONFIG_DIR = tempDir
  process.env.WEWORKER_ROUTER_CONFIG_USER_DIR = path.join(tempDir, 'user')

  mocks.execute.mockReset().mockImplementation(async (_tool: string, _args: string, _work: string | null | undefined, options: { onReceipt?: (r: unknown) => void }) => {
    options.onReceipt?.({
      contextProtocolVersion: 1, contextId: 'ctx-1', epoch: 'e1', decisionId: 'd1', stepId: 's1',
      roundId: 'round-2', toolOutcome: 'read_success', contextPersistence: 'committed',
    })
    return JSON.stringify({ ok: true, item: { id: 42, title: '示例详情标题' } })
  })
  mocks.displayCommit.mockReset().mockResolvedValue(true)
  mocks.currentDisplay.mockReset().mockReturnValue(display)
})

afterEach(() => {
  if (previousConfigDir === undefined) delete process.env.WEWORKER_ROUTER_CONFIG_DIR
  else process.env.WEWORKER_ROUTER_CONFIG_DIR = previousConfigDir
  delete process.env.WEWORKER_ROUTER_CONFIG_USER_DIR
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true })
})

describe('contextual quick reply rendering', () => {
  it('uses the tool render schema for a detail answer instead of a truncated generic KV', async () => {
    const persisted: string[] = []
    const outcome = await tryContextualQuickReply({
      message: '查看第二条',
      workId: 'work',
      turnId: 't1',
      chatStartTime: 0,
      send: vi.fn(),
      enabledAdapterIds: new Set(['example.com']),
      route: vi.fn().mockResolvedValue({ stdout: JSON.stringify(envelope), stderr: '' }),
      persistAssistantMessage: (_workId, text) => { persisted.push(text) },
    })
    expect(outcome.handled).toBe(true)
    expect(persisted).toHaveLength(1)
    expect(persisted[0]).toContain('### 示例详情')
    expect(persisted[0]).toContain('### 基本信息')
    expect(persisted[0]).toContain('示例详情标题')
    expect(persisted[0]).not.toContain('**item**')
  })
})
