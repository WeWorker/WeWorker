import fs from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'
import { resolveDesktopChatPermission } from '../chat-permission-mode.js'

// Execute the actual HTTP handler branches with isolated dispatchers. Importing
// the server would start listeners and load the developer's application data.
const source = fs.readFileSync(new URL('../server.ts', import.meta.url), 'utf8')
const tree = ts.createSourceFile('server.ts', source, ts.ScriptTarget.Latest, true)

function dispatchBranch(condition: string): string {
  let found: ts.IfStatement | undefined
  const visit = (node: ts.Node) => {
    if (ts.isIfStatement(node) && node.expression.getText(tree).includes(condition)) found = node
    ts.forEachChild(node, visit)
  }
  visit(tree)
  if (!found) throw new Error(`Missing chat dispatch branch: ${condition}`)
  return ts.transpileModule(`(async () => { ${found.getText(tree)} })()`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
}

describe.each([
  // The legacy profile-query branch is retired; retired-profile-route.test.ts
  // asserts it is no longer wired into server.ts.
  ['deterministic query', 'message?.trim()', false],
  ['embedded deterministic query', 'message?.trim()', true],
  ['website exploration', 'exploration?.dispatch', false],
] as const)('desktop %s dispatch', (_name, condition, embedded) => {
  it.each((['ask', 'workspace', 'full'] as const).flatMap(mode =>
    [false, true].flatMap(webcliRouteEnabled => [false, true].map(generation => ({ mode, webcliRouteEnabled, generation }))),
  ))('respects $mode with WebCLI routing=$webcliRouteEnabled, generation=$generation', async ({ mode, webcliRouteEnabled, generation }) => {
    const dispatch = vi.fn(async () => true)
    const tracked = vi.fn()
    const createDesktopTrackedDispatch = vi.fn(() => tracked)
    const desktopReadRoute = vi.fn(() => ({ cancelled: () => false }))
    const context = vm.createContext({
      desktopEmbedded: async () => embedded, desktopRead: undefined,
      desktopReadRoute, createDesktopTrackedDispatch,
      desktopPermission: resolveDesktopChatPermission(mode), dedicatedAgent: null,
      settings: { webcli_route_enabled: webcliRouteEnabled },
      // 生产派生的夹具镜像：webcliRouteEnabled && !dedicatedAgent(null) && !retryCompaction(false) && full|workspace
      contextualEnabled: webcliRouteEnabled === true && ['full', 'workspace'].includes(mode),

      message: 'Public fixture request', workId: 'fixture-work', turnId: 'fixture-turn', chatStartTime: 0,
      // The shared routing branch reads these request-scoped values; keep the
      // fixture attachment-free so the scenario hint stays disabled.
      modelInputMessage: 'Public fixture request', importedAttachments: [], scenario: undefined,
      send: vi.fn(), appendWorkLog: vi.fn(), chatLog: { info: vi.fn() }, tag: 'fixture', getSettings: () => ({}),
      finished: false, res: { off: vi.fn(), end: vi.fn() }, onClose: vi.fn(), broadcastSSE: vi.fn(),
      screenshotUrl: undefined, retryCompaction: false, workWithMessages: { messages: [] }, savedUserMessage: undefined,
      discardDesktopTurn: vi.fn(),
      tryRoutedTurn: async () => ({ handled: await dispatch() }),
      generationWork: generation ? { workId: 'fixture-work' } : undefined,
      exploration: generation ? null : { dispatch: true, startUrl: 'https://example.com', query: 'Public query', reason: 'explicit' },
      siteGate: { reason: 'covered' }, abortController: new AbortController(),
      checkWebwrightHealth: async () => ({ ok: true }), tier4Task: null, tier4Source: null,
      openTier4Turn: async () => ({ ok: await dispatch(), taskId: 'fixture-task', run: null }),
      recordWorkLogStream: vi.fn(async function* () {}),
      modelMessages: [],
    })
    await vm.runInContext(dispatchBranch(condition), context)
    // Ask must fall through to the model's per-tool approval path. Automatic
    // query/exploration dispatch has no operation confirmation callback.
    const skip = generation || mode === 'ask' || (condition === 'exploration?.dispatch' && webcliRouteEnabled)
    expect(dispatch).toHaveBeenCalledTimes(skip ? 0 : 1)
    expect(desktopReadRoute).toHaveBeenCalledTimes(embedded && !skip ? 1 : 0)
    expect(createDesktopTrackedDispatch).toHaveBeenCalledTimes(embedded && !skip && webcliRouteEnabled ? 1 : 0)
    if (embedded && !skip) {
      expect(desktopReadRoute).toHaveBeenCalledWith(context.abortController.signal, webcliRouteEnabled ? tracked : undefined)
      if (webcliRouteEnabled) expect(createDesktopTrackedDispatch).toHaveBeenCalledWith(
        context.workId, context.turnId, context.abortController.signal, true)
    }
  })
})
