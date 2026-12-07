import { randomUUID } from 'node:crypto'
import type { DirectRouteOutcome } from './webcli-route.js'

/**
 * Desktop-only observation boundary. This module never dispatches a tool or persists a
 * route. Fixed arguments remain private and are returned only by workspace-scoped
 * server-side get/consume methods. The caller must pass the actual desktop turn's
 * workspace key, question and direct-route outcome; do not construct these from previous
 * log entries or renderer-provided workspace IDs.
 *
 * Two ways a candidate appears:
 *   1. a structured `weworker_read_query` receipt (verified, args are proof);
 *   2. a turn whose **last** executed command was a successful `webcli call <tool>`
 *      (observed_shell). That command is parsed by a strict, separate module and its args
 *      are treated as a proposal only — enabling still requires a server-side read-only
 *      test and explicit user approval.
 */
export interface DesktopCandidateTurn {
  source: 'desktop'
  workspaceKey: string
  workId: string
  turnId: string
  question: string
  directRoute: DirectRouteOutcome
  /** True only for the untouched current user text with no attachments. */
  plainQuestion: boolean
  /** False for ask, dedicated-agent, retries, and all other non-standard turns. */
  eligibleAgentTurn: boolean
}

export type CandidateToolEvent =
  | { type: 'tool_call_start'; id?: string; name?: string; args?: unknown }
  | { type: 'tool_call_result'; id?: string; isError?: boolean; result?: unknown }
  | { type: 'tool_call_image'; id?: string }
  | { type: 'error' | 'text_delta' | 'done'; content?: string }

export interface StructuredWebcliIdentity {
  /** Same ID as the actual Agent tool-use event. NOT a WebCLI recommendation ID. */
  toolUseId: string
  adapterId: string
  toolId: string
  /** Issued by the backend execution boundary, not parsed from a Shell command. */
  source: 'backend_execution_receipt'
}

export interface VerifiedReadQueryExecution {
  /** Redeemed by the private server receipt module, not obtained from SDK text. */
  adapterId: string
  toolId: string
  args: Readonly<Record<string, unknown>>
  toolUseId: string
  businessSuccess: boolean
}

export interface PendingDesktopCandidate {
  id: string
  question: string
  tool: { adapterId: string; toolId: string }
  workId: string
  turnId: string
  toolUseId: string
  status: 'needs_safe_test'
  evidence: 'identity_only_unverified' | 'verified_read_query' | 'shell_read_query'
  /**
   * - verified：后端签发的只读回执，参数可信；
   * - observed_shell：Turn 结束时从一条成功执行的 `webcli call` 里认出来的，参数**不是凭证**，
   *   只用于发起候选，必须再跑一次服务端只读测试并由用户确认才能启用；
   * - identity_only_unverified：只认识工具身份，没有参数，不能测试。
   */
  verification: 'identity_only_unverified' | 'verified' | 'observed_shell'
  /** Public listing never includes the fixed server-side arguments. */
  runnableArgs: null | Record<string, never>
  createdAt: number
}

export interface ShellCallObservation {
  workspaceKey: string
  workId: string
  turnId: string
  question: string
  toolUseId: string
  adapterId: string
  toolId: string
  args: Record<string, unknown>
}

export interface PrivateVerifiedCandidate {
  candidate: PendingDesktopCandidate
  /** Fixed arguments for server-side safe test and approval only. */
  args: Readonly<Record<string, unknown>>
}

interface StoredCandidate {
  public: PendingDesktopCandidate
  fixedArgs?: Readonly<Record<string, unknown>>
}

interface TurnState {
  input: DesktopCandidateTurn
  calls: Map<string, { name: string; resultSeen: boolean; errored: boolean; identity?: StructuredWebcliIdentity; verified?: VerifiedReadQueryExecution }>
  invalid: boolean
  recommendationSeen: boolean
  verifiedResultSeen: boolean
  postResultAnswerSeen: boolean
  closed: boolean
}

const MAX_QUESTION_LENGTH = 512
const MAX_CANDIDATES_PER_WORKSPACE = 40
const MAX_WORKSPACES = 64
const RECOMMENDATION_TOOL = 'webcli_route'
const VERIFIED_TOOL = 'weworker_read_query'
const WEBCLI_ID = /^[a-z][a-z0-9_-]{0,63}$/i
const ADAPTER_ID = /^[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)*$/i

/** Whitespace/case only; punctuation and other wording remain distinct. */
export function normalizeObservedQuestion(question: string): string {
  return question.replace(/\s+/gu, '').toLowerCase()
}

/**
 * Shared conservative guard for desktop candidate observation and the local route entry.
 * It has no conversation history: reject obvious acknowledgements and references rather
 * than learning a tool route whose meaning depends on an earlier assistant turn.
 * Do not use this to decide whether an independent question deserves an answer.
 */
export function isStandaloneDesktopRouteQuestion(question: string): boolean {
  const text = question.trim().replace(/^[\s，,。.!！?？、；;：:]+|[\s，,。.!！?？、；;：:]+$/gu, '').trim()
  if (!text) return false
  const compact = text.replace(/\s+/gu, '').toLowerCase()
  // Short data subjects are valid independent queries; only known conversational
  // replies are banned, rather than rejecting every short Chinese question.
  if (/^(?:请|麻烦|帮我)?(?:继续|接着|下一步|下一条|下一个|好的?|好吧|嗯|哦|行|可以|收到|明白|知道了|确认|确定|是|是的|对|对的|没错|不是|否|不用|不需要|取消|算了|停止|停|重试|再试|再来一次|再来一遍|同意|yes|no|ok(?:ay)?|sure|continue|cancel|confirm|retry)(?:一?下|吧|呢|了|即可|就行|请继续)?$/iu.test(compact)) return false
  // An operation without a stated object cannot safely be bound to a tool.
  if (/^(?:请|帮我|麻烦|能否|可以)?(?:再|继续|接着|重新)?(?:查|查询|看|看看|查看|搜|搜索|找|获取|列出|展示|导出|下载|打开|处理|执行)(?:一?下|一遍|一次|看看)?(?:吧|呢)?$/u.test(compact)) return false
  if (/^(?:请|帮我|麻烦)?(?:再|继续|接着|重新)(?:帮我)?(?:查|查询|看|查看|搜|搜索|找|获取|列出|展示|导出|下载|打开|处理|执行)/u.test(compact)) return false
  if (/^(?:然后|接下来|之后|还有)(?:呢|怎么办|怎么做|做什么)?$/u.test(compact)) return false
  if (/^(?:please\s+)?(?:continue|try\s+again|do\s+it\s+again|next\s+one)$/iu.test(text)) return false
  if (/^(?:照旧|同上|还是一样|跟之前一样|和之前一样|按之前的|按刚才的|按上次的|按原来的|接着上次|继续刚才)/u.test(compact)) return false
  // Keep legitimate self-contained time filters, e.g. “这个月订单有哪些”.
  const withoutTimeFilters = compact.replace(/这(?:个|一)(?:月|周|星期|季度|年|年度)|上(?:个|一)(?:月|周|星期|季度|年|年度)/gu, '')
  if (/这个|那个|这些|那些|这条|那条|这一条|那一条|其中|里面|上面|前面|刚才|刚刚|上次|之前|前述|上述|同上|它(?:们)?|第一[条个位项]|第\d+[条个位项]|第[一二三四五六七八九十]+[条个位项]|最后一条|最新一条|上一[条个次]/u.test(withoutTimeFilters)) return false
  if (/\b(?:this|that|these|those|it|them|above|previous|earlier|again|same\s+as\s+before)\b/iu.test(text)) return false
  return true
}

function eligible(input: DesktopCandidateTurn): boolean {
  return input.source === 'desktop' && input.directRoute.status === 'miss'
    && input.plainQuestion === true && input.eligibleAgentTurn === true
    && !!input.workspaceKey.trim() && !!input.workId.trim() && !!input.turnId.trim()
    && isStandaloneDesktopRouteQuestion(input.question) && input.question.length <= MAX_QUESTION_LENGTH
}

function copyPublic(candidate: PendingDesktopCandidate): PendingDesktopCandidate {
  return { ...candidate, tool: { ...candidate.tool },
    runnableArgs: candidate.verification === 'identity_only_unverified' ? null : {} }
}

function copyFixedArgs(args: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return structuredClone(args)
}

function freezeFixedArgs(value: unknown): void {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeFixedArgs(child)
    Object.freeze(value)
  }
}

export class DesktopRouteCandidateStore {
  private readonly pending = new Map<string, StoredCandidate[]>()

  /** Public read: never expose fixed arguments even when serialized via GET. */
  list(workspaceKey: string): PendingDesktopCandidate[] {
    if (!workspaceKey.trim()) return []
    return (this.pending.get(workspaceKey) ?? []).map(entry => copyPublic(entry.public))
  }

  /** Server-side only: identity-only candidates have no args, so they are never runnable. */
  getRunnable(workspaceKey: string, candidateId: string): PrivateVerifiedCandidate | null {
    if (!workspaceKey.trim() || !candidateId) return null
    const entry = this.pending.get(workspaceKey)?.find(item => item.public.id === candidateId)
    if (!entry || !entry.fixedArgs || entry.public.verification === 'identity_only_unverified') return null
    return { candidate: copyPublic(entry.public), args: copyFixedArgs(entry.fixedArgs) }
  }

  /** A receipt-backed candidate only. Shell-observed candidates must use {@link getRunnable}. */
  getVerified(workspaceKey: string, candidateId: string): PrivateVerifiedCandidate | null {
    const result = this.getRunnable(workspaceKey, candidateId)
    return result?.candidate.verification === 'verified' ? result : null
  }

  /** Use only after approval succeeded; wrong workspace and repeated consumption fail closed. */
  consumeRunnable(workspaceKey: string, candidateId: string): PrivateVerifiedCandidate | null {
    const result = this.getRunnable(workspaceKey, candidateId)
    if (!result || !this.ignore(workspaceKey, candidateId)) return null
    return result
  }

  consumeVerified(workspaceKey: string, candidateId: string): PrivateVerifiedCandidate | null {
    const result = this.getVerified(workspaceKey, candidateId)
    if (!result || !this.ignore(workspaceKey, candidateId)) return null
    return result
  }

  ignore(workspaceKey: string, candidateId: string): boolean {
    if (!workspaceKey.trim() || !candidateId) return false
    const current = this.pending.get(workspaceKey)
    if (!current) return false
    const remaining = current.filter(entry => entry.public.id !== candidateId)
    if (remaining.length === current.length) return false
    if (remaining.length) this.pending.set(workspaceKey, remaining)
    else this.pending.delete(workspaceKey)
    return true
  }

  begin(input: DesktopCandidateTurn): DesktopCandidateObservation | null {
    if (!eligible(input)) return null
    return new DesktopCandidateObservation(this, {
      input: { ...input }, calls: new Map(), invalid: false, recommendationSeen: false,
      verifiedResultSeen: false, postResultAnswerSeen: false, closed: false,
    })
  }

  /** Internal commit only; approvals always go through the guarded preview service. */
  record(state: TurnState): PendingDesktopCandidate | null {
    if (state.closed || state.invalid || state.calls.size !== 1) return null
    state.closed = true
    const [toolUseId, call] = [...state.calls][0]
    const identity = call.verified ?? call.identity
    if (!identity || !call.resultSeen || call.errored || !ADAPTER_ID.test(identity.adapterId)
      || !WEBCLI_ID.test(identity.toolId) || identity.toolUseId !== toolUseId) return null
    const verified = call.verified !== undefined
    if (verified && (call.name !== VERIFIED_TOOL || call.verified?.businessSuccess !== true
      || state.recommendationSeen)) return null
    const candidate: PendingDesktopCandidate = {
      id: randomUUID(), question: state.input.question,
      tool: { adapterId: identity.adapterId, toolId: identity.toolId },
      workId: state.input.workId, turnId: state.input.turnId, toolUseId,
      status: 'needs_safe_test', evidence: verified ? 'verified_read_query' : 'identity_only_unverified',
      verification: verified ? 'verified' : 'identity_only_unverified', runnableArgs: verified ? {} : null,
      createdAt: Date.now(),
    }
    return this.insert(state.input.workspaceKey, candidate, verified ? copyFixedArgs(call.verified!.args) : undefined)
  }

  /**
   * 记录一条「Turn 最后一条命令是一次成功的 webcli 查询」的候选。
   *
   * 参数来自命令本身，**不是执行凭证**：这里只负责让它出现在待审核里；启用前必须由
   * `/candidates/:id/test` 用同一组参数真跑一次只读查询并通过用户确认。
   */
  recordShellCall(input: ShellCallObservation): PendingDesktopCandidate | null {
    if (!input.workspaceKey.trim() || !input.workId.trim() || !input.turnId.trim() || !input.toolUseId) return null
    if (typeof input.question !== 'string' || !input.question.trim()
      || input.question.length > MAX_QUESTION_LENGTH || !isStandaloneDesktopRouteQuestion(input.question)) return null
    if (!ADAPTER_ID.test(input.adapterId) || !WEBCLI_ID.test(input.toolId)) return null
    if (!input.args || typeof input.args !== 'object' || Array.isArray(input.args)) return null
    const candidate: PendingDesktopCandidate = {
      id: randomUUID(), question: input.question,
      tool: { adapterId: input.adapterId, toolId: input.toolId },
      workId: input.workId, turnId: input.turnId, toolUseId: input.toolUseId,
      status: 'needs_safe_test', evidence: 'shell_read_query', verification: 'observed_shell',
      runnableArgs: {}, createdAt: Date.now(),
    }
    return this.insert(input.workspaceKey, candidate, copyFixedArgs(input.args))
  }

  /** One candidate per normalized question per workspace; fixed args are frozen before storing. */
  private insert(workspaceKey: string, candidate: PendingDesktopCandidate, fixedArgs?: Readonly<Record<string, unknown>>): PendingDesktopCandidate | null {
    const current = this.pending.get(workspaceKey) ?? []
    const normalized = normalizeObservedQuestion(candidate.question)
    // A differing tool identity for the same exact question is an ambiguity, not
    // evidence to overwrite the previous candidate.
    if (current.some(entry => normalizeObservedQuestion(entry.public.question) === normalized)) return null
    if (!this.pending.has(workspaceKey) && this.pending.size >= MAX_WORKSPACES) return null
    if (fixedArgs) freezeFixedArgs(fixedArgs)
    this.pending.set(workspaceKey, [...current.slice(-(MAX_CANDIDATES_PER_WORKSPACE - 1)), { public: candidate, fixedArgs }])
    return copyPublic(candidate)
  }
}

export class DesktopCandidateObservation {
  constructor(private readonly store: DesktopRouteCandidateStore, private readonly state: TurnState) {}

  /** SDK start can repeat with complete args; neither version is parsed or retained. */
  event(event: CandidateToolEvent): void {
    if (this.state.closed) return
    if (event.type === 'error') { this.state.invalid = true; return }
    if (event.type === 'tool_call_image') { this.state.invalid = true; return }
    if (event.type === 'text_delta') {
      if (this.state.verifiedResultSeen && event.content?.trim()) this.state.postResultAnswerSeen = true
      return
    }
    if (event.type === 'tool_call_start') {
      if (event.name === RECOMMENDATION_TOOL) { this.state.recommendationSeen = true; return }
      if (!event.id || !event.name) { this.state.invalid = true; return }
      const previous = this.state.calls.get(event.id)
      if (previous && previous.name !== event.name) { this.state.invalid = true; return }
      if (!previous) this.state.calls.set(event.id, { name: event.name, resultSeen: false, errored: false })
    } else if (event.type === 'tool_call_result') {
      if (!event.id || event.id.startsWith('webcli-route-')) return
      const call = this.state.calls.get(event.id)
      if (!call) { this.state.invalid = true; return }
      // A Shell exit status, isError=false or response body is never business proof.
      call.resultSeen = true
      call.errored ||= event.isError === true
      if (call.verified && !event.isError) this.state.verifiedResultSeen = true
    }
  }

  /** Supply only a private receipt redemption result, never SDK/tool text or model args. */
  verifiedExecution(execution: VerifiedReadQueryExecution): void {
    if (this.state.closed) return
    const call = this.state.calls.get(execution.toolUseId)
    if (!call || call.name !== VERIFIED_TOOL || call.verified || call.identity
      || !ADAPTER_ID.test(execution.adapterId) || !WEBCLI_ID.test(execution.toolId)
      || execution.businessSuccess !== true || !execution.args
      || typeof execution.args !== 'object' || Array.isArray(execution.args)) {
      this.state.invalid = true
      return
    }
    // Copy immediately: receipt issuer and caller cannot later mutate fixed arguments.
    const args = copyFixedArgs(execution.args)
    freezeFixedArgs(args)
    call.verified = {
      adapterId: execution.adapterId, toolId: execution.toolId, args,
      toolUseId: execution.toolUseId, businessSuccess: true,
    }
    if (call.resultSeen && !call.errored) this.state.verifiedResultSeen = true
  }

  /** Legacy unverified identity. Never upgrades to verified or supplies arguments. */
  structuredIdentity(identity: StructuredWebcliIdentity): void {
    if (this.state.closed) return
    const call = this.state.calls.get(identity.toolUseId)
    if (identity.source !== 'backend_execution_receipt' || !call || call.identity || call.verified
      || !ADAPTER_ID.test(identity.adapterId) || !WEBCLI_ID.test(identity.toolId)) {
      this.state.invalid = true
      return
    }
    call.identity = {
      toolUseId: identity.toolUseId, adapterId: identity.adapterId,
      toolId: identity.toolId, source: 'backend_execution_receipt',
    }
  }

  /** Call after stream completion, final user-visible answer and tool results. */
  finish(input: { completed: boolean; finalAnswerVisible: boolean; cancelled: boolean }): PendingDesktopCandidate | null {
    const hasVerifiedCall = [...this.state.calls.values()].some(call => !!call.verified)
    if (!input.completed || !input.finalAnswerVisible
      || (hasVerifiedCall && !this.state.postResultAnswerSeen) || input.cancelled) {
      this.state.closed = true
      return null
    }
    return this.store.record(this.state)
  }
}
