import { describe, expect, it } from 'vitest'
import {
  DesktopRouteCandidateStore, isStandaloneDesktopRouteQuestion, normalizeObservedQuestion,
  type DesktopCandidateTurn,
} from '../desktop-route-candidates.js'

const input = (overrides: Partial<DesktopCandidateTurn> = {}): DesktopCandidateTurn => ({
  source: 'desktop', workspaceKey: 'workspace-a', workId: 'work-a', turnId: 'turn-a',
  question: 'List available records?', directRoute: { status: 'miss' },
  plainQuestion: true, eligibleAgentTurn: true, ...overrides,
})

function observe(store: DesktopRouteCandidateStore, overrides: Partial<DesktopCandidateTurn> = {}) {
  const turn = store.begin(input(overrides))!
  turn.event({ type: 'tool_call_start', id: 'call-1', name: 'Bash', args: {} })
  turn.event({ type: 'tool_call_start', id: 'call-1', name: 'Bash', args: {
    command: 'webcli call sample.read --args-file C:/secret-path',
  } })
  turn.structuredIdentity({ source: 'backend_execution_receipt', toolUseId: 'call-1', adapterId: 'sample', toolId: 'read' })
  turn.event({ type: 'tool_call_result', id: 'call-1', result: 'private response not stored', isError: false })
  turn.event({ type: 'text_delta', content: 'Here are the records.' })
  return turn
}

function observeVerified(store: DesktopRouteCandidateStore, overrides: Partial<DesktopCandidateTurn> = {},
  receiptOverrides: Record<string, unknown> = {}) {
  const turn = store.begin(input(overrides))!
  turn.event({ type: 'tool_call_start', id: 'call-verified', name: 'weworker_read_query', args: { untrusted: 'ignore' } })
  turn.verifiedExecution({ adapterId: 'sample', toolId: 'read', toolUseId: 'call-verified',
    args: { query: { limit: 2, filter: ['public'] } }, businessSuccess: true, ...receiptOverrides })
  turn.event({ type: 'tool_call_result', id: 'call-verified', result: { private: 'never persist' }, isError: false })
  turn.event({ type: 'text_delta', content: 'Here are the records.' })
  return turn
}

const finish = { completed: true, finalAnswerVisible: true, cancelled: false }

describe('desktop-only volatile candidate observation', () => {
  it('rejects isolated conversational replies and commands at both reusable and observation boundaries', () => {
    for (const question of [
      '继续', '继续。', '好的', '好', '确认', '是', '取消', '  是？ ', '不是', '不需要',
      '下一步', '重试', '再来一次', '请继续', '继续吧', '确认一下', '取消了',
      '然后呢', '接下来怎么办', '同意', 'OK', 'yes', 'No.', 'Continue!', 'Cancel', 'Try again',
      '查一下', '再查', '看看', '帮我查一下', '继续查询订单', '按刚才的', '同上',
      '查这个', '那个订单是什么', '把上面那条导出', '查询其中的记录',
      '第一条订单的状态', '刚才的查询再来一次', '它的状态是什么',
      'look up this item', 'show those records', 'same as before',
    ]) {
      expect(isStandaloneDesktopRouteQuestion(question), question).toBe(false)
      expect(new DesktopRouteCandidateStore().begin(input({ question })), question).toBeNull()
    }
  })

  it('keeps independent short and detailed queries eligible', () => {
    for (const question of [
      '订单', '订单列表', '查订单', '查2025年订单', '查询这个月订单',
      '查询上个月订单', '查询第一季度订单', '列出所有待处理订单',
      'List available records?', 'Show invoices from 2025',
    ]) {
      expect(isStandaloneDesktopRouteQuestion(question), question).toBe(true)
      expect(new DesktopRouteCandidateStore().begin(input({ question })), question).not.toBeNull()
    }
  })
  it('requires an actual ordinary desktop miss and untouched standalone question', () => {
    const store = new DesktopRouteCandidateStore()
    for (const overrides of [
      { source: 'desktop' as const, directRoute: { status: 'failed' as const, reason: 'authentication_required' } },
      { directRoute: { status: 'skipped' as const, reason: 'gate_history' } },
      { plainQuestion: false }, { eligibleAgentTurn: false }, { workspaceKey: '' },
      { question: ' ' }, { source: 'channel' as 'desktop' },
    ]) expect(store.begin(input(overrides))).toBeNull()
    expect(store.list('workspace-a')).toEqual([])
  })

  it('does not parse Shell text or treat exit-success as structured execution proof', () => {
    const store = new DesktopRouteCandidateStore()
    const turn = store.begin(input())!
    turn.event({ type: 'tool_call_start', id: 'shell-1', name: 'Bash', args: {
      command: 'webcli call sample.read; webcli call sample.write --token placeholder-secret',
    } })
    turn.event({ type: 'tool_call_result', id: 'shell-1', result: 'successful-looking result', isError: false })
    expect(turn.finish({ completed: true, finalAnswerVisible: true, cancelled: false })).toBeNull()
    expect(store.list('workspace-a')).toEqual([])
  })

  it('only records a narrow unverified identity with no args, response, or shell text', () => {
    const store = new DesktopRouteCandidateStore()
    const turn = observe(store)
    const candidate = turn.finish({ completed: true, finalAnswerVisible: true, cancelled: false })!
    expect(candidate).toMatchObject({
      question: 'List available records?', tool: { adapterId: 'sample', toolId: 'read' },
      status: 'needs_safe_test', evidence: 'identity_only_unverified', runnableArgs: null,
      workId: 'work-a', turnId: 'turn-a', toolUseId: 'call-1',
    })
    expect(JSON.stringify(candidate)).not.toMatch(/secret-path|private response|command|placeholder-secret/)
    expect(store.list('workspace-b')).toEqual([])
    const list = store.list('workspace-a')
    list[0].tool.toolId = 'write'
    expect(store.list('workspace-a')[0].tool.toolId).toBe('read')
    expect(turn.finish({ completed: true, finalAnswerVisible: true, cancelled: false })).toBeNull()
  })

  it('rejects extra calls, unknown result IDs and mismatched receipts', () => {
    const store = new DesktopRouteCandidateStore()
    const multiple = observe(store)
    multiple.event({ type: 'tool_call_start', id: 'call-2', name: 'Bash' })
    expect(multiple.finish({ completed: true, finalAnswerVisible: true, cancelled: false })).toBeNull()
    const unmatched = observe(store)
    unmatched.event({ type: 'tool_call_result', id: 'unknown', isError: false })
    expect(unmatched.finish({ completed: true, finalAnswerVisible: true, cancelled: false })).toBeNull()
    const mismatched = store.begin(input())!
    mismatched.event({ type: 'tool_call_start', id: 'call-1', name: 'Bash' })
    mismatched.structuredIdentity({ source: 'backend_execution_receipt', toolUseId: 'call-2', adapterId: 'sample', toolId: 'read' })
    expect(mismatched.finish({ completed: true, finalAnswerVisible: true, cancelled: false })).toBeNull()
  })

  it('ignores recommendation events but never treats them as execution evidence', () => {
    const store = new DesktopRouteCandidateStore()
    const turn = observe(store)
    turn.event({ type: 'tool_call_start', id: 'webcli-route-1', name: 'webcli_route' })
    turn.event({ type: 'tool_call_result', id: 'webcli-route-1', result: 'recommended', isError: false })
    expect(turn.finish({ completed: true, finalAnswerVisible: true, cancelled: false })).not.toBeNull()
    const recommendationOnly = store.begin(input({ question: 'Another question?' }))!
    recommendationOnly.event({ type: 'tool_call_start', id: 'webcli-route-2', name: 'webcli_route' })
    expect(recommendationOnly.finish({ completed: true, finalAnswerVisible: true, cancelled: false })).toBeNull()
  })

  it('drops incomplete, cancelled, errored or image-bearing turns', () => {
    for (const status of ['incomplete', 'cancelled', 'no-answer', 'errored', 'image'] as const) {
      const store = new DesktopRouteCandidateStore()
      const turn = observe(store)
      if (status === 'errored') turn.event({ type: 'error' })
      if (status === 'image') turn.event({ type: 'tool_call_image', id: 'call-1' })
      expect(turn.finish({ completed: status !== 'incomplete', cancelled: status === 'cancelled', finalAnswerVisible: status !== 'no-answer' })).toBeNull()
    }
  })

  it('accepts domain-named adapters when receipt and post-query answer are present', () => {
    const store = new DesktopRouteCandidateStore()
    const turn = store.begin(input())!
    turn.event({ type: 'tool_call_start', id: 'verified', name: 'weworker_read_query' })
    turn.event({ type: 'tool_call_result', id: 'verified', isError: false })
    turn.verifiedExecution({ adapterId: 'example.com', toolId: 'list', toolUseId: 'verified', args: {}, businessSuccess: true })
    turn.event({ type: 'text_delta', content: 'Found matching records.' })
    expect(turn.finish(finish)).toMatchObject({ tool: { adapterId: 'example.com', toolId: 'list' }, verification: 'verified' })
  })

  it('requires a final answer after the verified query instead of only a pre-query preamble', () => {
    const store = new DesktopRouteCandidateStore()
    const turn = store.begin(input())!
    turn.event({ type: 'text_delta', content: 'I will look it up.' })
    turn.event({ type: 'tool_call_start', id: 'verified', name: 'weworker_read_query' })
    turn.event({ type: 'tool_call_result', id: 'verified', isError: false })
    turn.verifiedExecution({ adapterId: 'example.com', toolId: 'list', toolUseId: 'verified', args: {}, businessSuccess: true })
    expect(turn.finish(finish)).toBeNull()
  })

  it('records receipt-verified read-only calls while keeping fixed arguments private', () => {
    const store = new DesktopRouteCandidateStore()
    const source = { query: { limit: 2, filter: ['public'] } }
    const turn = store.begin(input())!
    turn.event({ type: 'tool_call_start', id: 'call-verified', name: 'weworker_read_query',
      args: { query: 'malicious SDK args not used' } })
    turn.verifiedExecution({ adapterId: 'sample', toolId: 'read', toolUseId: 'call-verified',
      args: source, businessSuccess: true })
    source.query.limit = 999
    source.query.filter.push('mutated')
    turn.event({ type: 'tool_call_result', id: 'call-verified', isError: false, result: 'secret-result' })
    turn.event({ type: 'text_delta', content: 'Records are available.' })
    const candidate = turn.finish(finish)!
    expect(candidate).toMatchObject({ verification: 'verified', evidence: 'verified_read_query',
      status: 'needs_safe_test', runnableArgs: {}, tool: { adapterId: 'sample', toolId: 'read' } })
    expect(JSON.stringify(store.list('workspace-a'))).not.toMatch(/limit|filter|secret-result|malicious/)
    expect(store.getVerified('workspace-b', candidate.id)).toBeNull()
    const privateCandidate = store.getVerified('workspace-a', candidate.id)!
    expect(privateCandidate.args).toEqual({ query: { limit: 2, filter: ['public'] } })
    ;(privateCandidate.args.query as { limit: number }).limit = 1000
    expect(store.getVerified('workspace-a', candidate.id)!.args).toEqual({ query: { limit: 2, filter: ['public'] } })
    expect(store.consumeVerified('workspace-b', candidate.id)).toBeNull()
    expect(store.consumeVerified('workspace-a', candidate.id)!.args).toEqual({ query: { limit: 2, filter: ['public'] } })
    expect(store.consumeVerified('workspace-a', candidate.id)).toBeNull()
    expect(store.list('workspace-a')).toEqual([])
  })

  it('records a shell-observed query as runnable but never receipt-verified', () => {
    const store = new DesktopRouteCandidateStore()
    const observation = {
      workspaceKey: 'workspace-a', workId: 'work-a', turnId: 'turn-a',
      question: 'How many tokens are left?', toolUseId: 'call-shell',
      adapterId: 'example.com', toolId: 'quota', args: { scope: 'mine' },
    }
    const candidate = store.recordShellCall(observation)!
    expect(candidate).toMatchObject({
      verification: 'observed_shell', evidence: 'shell_read_query', status: 'needs_safe_test',
      runnableArgs: {}, tool: { adapterId: 'example.com', toolId: 'quota' },
    })
    expect(store.list('workspace-a')).toHaveLength(1)
    expect(JSON.stringify(store.list('workspace-a'))).not.toContain('mine')
    // Runnable (so the guarded test can run) but never treated as a trusted receipt.
    expect(store.getVerified('workspace-a', candidate.id)).toBeNull()
    expect(store.getRunnable('workspace-a', candidate.id)?.args).toEqual({ scope: 'mine' })
    expect(store.getRunnable('workspace-b', candidate.id)).toBeNull()
    expect(store.recordShellCall({ ...observation, toolUseId: 'call-shell-2' })).toBeNull()
    expect(store.recordShellCall({ ...observation, question: 'Other question?', adapterId: 'bad id' })).toBeNull()
    expect(store.recordShellCall({ ...observation, question: 'Another question?', args: [] as unknown as Record<string, unknown> })).toBeNull()
    expect(store.consumeRunnable('workspace-a', candidate.id)?.args).toEqual({ scope: 'mine' })
    expect(store.list('workspace-a')).toEqual([])
  })

  it('refuses to promote identity-only shell observations or false, mismatched and competing receipt claims', () => {
    const store = new DesktopRouteCandidateStore()
    const legacy = observe(store).finish(finish)!
    expect(legacy.verification).toBe('identity_only_unverified')
    expect(store.getVerified('workspace-a', legacy.id)).toBeNull()
    for (const receipt of [{ businessSuccess: false }, { toolUseId: 'other' }, { adapterId: 'bad id' }]) {
      expect(observeVerified(store, { question: `Rejected ${JSON.stringify(receipt)}` }, receipt).finish(finish)).toBeNull()
    }
    const wrongName = store.begin(input({ question: 'Wrong SDK name' }))!
    wrongName.event({ type: 'tool_call_start', id: 'call-verified', name: 'Bash' })
    wrongName.verifiedExecution({ adapterId: 'sample', toolId: 'read', toolUseId: 'call-verified',
      args: {}, businessSuccess: true })
    wrongName.event({ type: 'tool_call_result', id: 'call-verified' })
    expect(wrongName.finish(finish)).toBeNull()
    const extra = observeVerified(store, { question: 'Extra tool call' })
    extra.event({ type: 'tool_call_start', id: 'another', name: 'Other' })
    expect(extra.finish(finish)).toBeNull()
    const recommendation = observeVerified(store, { question: 'Extra recommendation' })
    recommendation.event({ type: 'tool_call_start', id: 'webcli-route-1', name: 'webcli_route' })
    expect(recommendation.finish(finish)).toBeNull()
    const failure = observeVerified(store, { question: 'Tool error' })
    failure.event({ type: 'tool_call_result', id: 'call-verified', isError: true })
    expect(failure.finish(finish)).toBeNull()
  })

  it('keeps each workspace isolated and refuses to overwrite same normalized question', () => {
    const store = new DesktopRouteCandidateStore()
    expect(normalizeObservedQuestion('A B?')).toBe('ab?')
    expect(normalizeObservedQuestion('A B!')).not.toBe(normalizeObservedQuestion('A B?'))
    expect(observe(store).finish({ completed: true, finalAnswerVisible: true, cancelled: false })).not.toBeNull()
    expect(observe(store, { question: 'list available RECORDS?' }).finish({ completed: true, finalAnswerVisible: true, cancelled: false })).toBeNull()
    expect(observe(store, { workspaceKey: 'workspace-b' }).finish({ completed: true, finalAnswerVisible: true, cancelled: false })).not.toBeNull()
    expect(store.list('workspace-a')).toHaveLength(1)
    expect(store.list('workspace-b')).toHaveLength(1)
  })
})
