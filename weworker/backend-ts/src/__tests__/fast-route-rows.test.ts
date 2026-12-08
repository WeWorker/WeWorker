import { describe, expect, it } from 'vitest'
import { buildFastRouteRows, shellQuote } from '../api-query-router/fast-route-rows.js'
import { emptyRouterConfigBundle, type RouterConfigBundle } from '../router-config/types.js'

function bundle(overrides: Partial<RouterConfigBundle>): RouterConfigBundle {
  return { ...emptyRouterConfigBundle(), ...overrides }
}

const routeIds = (rows: readonly { id: string }[]) => rows.map((row) => row.id)

/** Minimal flag reader for `webcli call <tool> --k=v …` with POSIX single-quote semantics. */
function commandArgs(command: string): Record<string, string> {
  const rest = command.replace(/^webcli call \S+\s*/u, '')
  const tokens: string[] = []
  let current = ''
  let inside = false
  for (let index = 0; index < rest.length; index += 1) {
    const char = rest[index]
    if (char === "'") {
      // `'\''` closes the literal, escapes one quote and reopens it.
      if (inside && rest.startsWith("'\\''", index)) {
        current += "'"
        index += 3
        continue
      }
      inside = !inside
      continue
    }
    if (!inside && /\s/u.test(char)) {
      if (current) { tokens.push(current); current = '' }
      continue
    }
    current += char
  }
  if (current) tokens.push(current)
  const args: Record<string, string> = {}
  for (const token of tokens) {
    const equals = token.indexOf('=')
    if (!token.startsWith('--') || equals < 0) continue
    args[token.slice(2, equals)] = token.slice(equals + 1)
  }
  return args
}

describe('fast route rows', () => {
  it('shows a configured route as question → exact command and keeps fixed args', () => {
    const rows = buildFastRouteRows({
      bundle: bundle({
        routes: { routes: [{ id: 'example-list', tool: 'example.com.list', title: '示例列表', args: { limit: 2 }, examples: ['看示例列表'] }] },
      }),
      routableTools: new Set(['example.com.list']),
      siteLabels: new Map([['example.com', '示例站']]),
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      question: '看示例列表',
      command: 'webcli call example.com.list --limit=2',
      argKind: 'fixed',
      siteName: 'example.com',
      siteLabel: '示例站',
      source: 'system',
      trigger: 'question',
    })
  })

  it('keeps the alias as its own row even when it points at the same command', () => {
    const rows = buildFastRouteRows({
      bundle: bundle({
        routes: { routes: [{ id: 'example-list', tool: 'example.com.list', title: '示例列表', examples: ['看示例列表'] }] },
        aliases: { aliases: [{ id: 'ex', alias: '!ex', tool: 'example.com.list', args: { limit: 2 }, examples: ['!ex'] }] },
      }),
      routableTools: new Set(['example.com.list']),
    })
    expect(routeIds(rows)).toEqual(['question:example-list', 'alias:ex'])
    expect(rows[1]).toMatchObject({ question: '!ex', command: 'webcli call example.com.list --limit=2', trigger: 'alias' })
  })

  it('drops entries whose tool is not routable right now', () => {
    const rows = buildFastRouteRows({
      bundle: bundle({ routes: { routes: [{ id: 'gone', tool: 'example.com.gone', examples: ['看示例'] }] } }),
      routableTools: new Set(),
    })
    expect(rows).toEqual([])
  })

  it('renders a template pattern with the real value from the last execution', () => {
    const rows = buildFastRouteRows({
      bundle: bundle({
        patterns: {
          configs: {
            'example.com.search': {
              patterns: [{ type: 'template', expression: '示例 搜一下 ${query}', examples: ['示例 搜一下 内容'] }],
              arg_extractors: [{ regex: '\\s*(.?)$', arg: 'query' }],
            },
          },
        },
      }),
      routableTools: new Set(['example.com.search']),
      usage: new Map([['example.com.search', { query: '上次查的词' }]]),
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      trigger: 'pattern',
      question: '示例 搜一下 上次查的词',
      command: 'webcli call example.com.search --query=上次查的词',
      argKind: 'slot',
      slots: [{ name: 'query', sample: '上次查的词' }],
      argsTemplate: '{"query":"<query>"}',
    })
  })

  it('falls back to a placeholder instead of inventing a value', () => {
    const rows = buildFastRouteRows({
      bundle: bundle({
        patterns: {
          configs: {
            'example.com.search': { patterns: [{ type: 'template', expression: '示例 搜一下 ${query}' }] },
          },
        },
      }),
      routableTools: new Set(['example.com.search']),
    })
    expect(rows[0]).toMatchObject({
      question: '示例 搜一下 <query>',
      command: "webcli call example.com.search --query='<query>'",
      argKind: 'slot',
      slots: [{ name: 'query', sample: '' }],
      argsTemplate: '{"query":"<query>"}',
    })
    expect(rows[0].args).toBeUndefined()
  })

  it('includes shortcut entries and marks extracted slots', () => {
    const rows = buildFastRouteRows({
      bundle: bundle({
        shortcuts: {
          shortcuts: [{
            id: 'example-lookup', tool: 'example.com.lookup', examples: ['示例查 123'],
            patterns: { positive: ['^示例查 (\\d+)$'] },
            extract: [{ regex: '^(?:示例查 )(\\d+)$', arg: 'id', type: 'integer' }],
          }],
        },
      }),
      routableTools: new Set(['example.com.lookup']),
      usage: new Map([['example.com.lookup', { id: 42 }]]),
    })
    expect(rows[0]).toMatchObject({
      trigger: 'shortcut',
      question: '示例查 123',
      command: 'webcli call example.com.lookup --id=42',
      argKind: 'slot',
      slots: [{ name: 'id', sample: '42' }],
    })
  })

  it('lists local routes with status and the store revision used for deletion', () => {
    const rows = buildFastRouteRows({
      bundle: bundle({}),
      routableTools: new Set(),
      localRevision: 7,
      local: [{
        route: {
          id: 'local-one', scope: 'machine', workspaceId: 'workspace-a', question: '我的示例额度',
          tool: 'example.com.quota', args: {}, contractHash: 'a'.repeat(64), createdAt: new Date(0).toISOString(),
          display: { columns: [{ key: 'total', type: 'number' }], maxRows: 10 },
        },
        status: 'suspended',
        reason: 'suspended',
      }],
    })
    expect(rows[0]).toMatchObject({
      id: 'local:local-one', localRouteId: 'local-one', source: 'local', trigger: 'local', question: '我的示例额度',
      command: 'webcli call example.com.quota', status: 'suspended', reason: 'suspended', revision: 7,
    })
  })

  it('keeps same-tool rows separate but drops exact duplicates', () => {
    const rows = buildFastRouteRows({
      bundle: bundle({
        routes: { routes: [
          { id: 'a', tool: 'example.com.list', examples: ['第一句'] },
          { id: 'b', tool: 'example.com.list', examples: ['第二句'] },
          { id: 'c', tool: 'example.com.list', examples: ['第一句'] },
        ] },
      }),
      routableTools: new Set(['example.com.list']),
    })
    expect(rows).toHaveLength(2)
    expect(rows.map((row) => row.question)).toEqual(['第一句', '第二句'])
  })

  it('keeps scenario routes that opt in and drops opt-out ones', () => {
    const rows = buildFastRouteRows({
      bundle: bundle({}),
      routableTools: new Set(['example.com.quota']),
      scenarioRoutes: [
        {
          adapter: 'example.com', scenarioId: 'quota-overview', tool: 'quota',
          promptTemplates: ['查看 ${month} 的额度'],
          args: { month: { slot: 'month' } },
        },
        { adapter: 'example.com', scenarioId: 'legacy', tool: 'quota', optout: true },
      ],
      usage: new Map([['example.com.quota', { month: '本月' }]]),
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      trigger: 'scenario', question: '查看 本月 的额度',
      command: 'webcli call example.com.quota --month=本月',
      argKind: 'slot', slots: [{ name: 'month', sample: '本月' }],
      argsTemplate: '{"month":"<month>"}',
    })
  })

  it('renders a scenario template placeholder when no real execution exists yet', () => {
    const rows = buildFastRouteRows({
      bundle: bundle({}),
      routableTools: new Set(['example.com.quota']),
      scenarioRoutes: [{
        adapter: 'example.com', scenarioId: 'quota-overview', tool: 'quota',
        promptTemplates: ['查看 ${month} 的额度'], args: { month: { slot: 'month' } },
      }],
    })
    expect(rows[0]).toMatchObject({
      question: '查看 <month> 的额度',
      command: "webcli call example.com.quota --month='<month>'",
      argKind: 'slot', slots: [{ name: 'month', sample: '' }],
    })
  })

  it('keeps each shortcut’s own fixed args when the same tool has a newer execution', () => {
    const rows = buildFastRouteRows({
      bundle: bundle({
        shortcuts: {
          shortcuts: [
            { id: 'open-list', tool: 'example.com.tickets', examples: ['看还没处理的'], args: { status: 'open' } },
            { id: 'closed-list', tool: 'example.com.tickets', examples: ['看已处理的'], args: { status: 'closed' } },
          ],
        },
      }),
      routableTools: new Set(['example.com.tickets']),
      usage: new Map([['example.com.tickets', { status: 'closed' }]]),
    })
    expect(rows.map((row) => row.command)).toEqual([
      'webcli call example.com.tickets --status=open',
      'webcli call example.com.tickets --status=closed',
    ])
  })

  it('fills only the declared slot from the last execution and keeps fixed args beside it', () => {
    const rows = buildFastRouteRows({
      bundle: bundle({
        shortcuts: {
          shortcuts: [{
            id: 'ticket-detail', tool: 'example.com.tickets', examples: ['看工单详情'],
            args: { status: 'open' },
            extract: [{ regex: '^(?:看工单 )(\\d+)$', arg: 'id', type: 'integer' }],
          }],
        },
      }),
      routableTools: new Set(['example.com.tickets']),
      usage: new Map([['example.com.tickets', { id: 42, status: 'closed', other: 'ignored' }]]),
    })
    expect(rows[0]).toMatchObject({
      command: 'webcli call example.com.tickets --status=open --id=42',
      argKind: 'slot',
      slots: [{ name: 'id', sample: '42' }],
      argsTemplate: '{"status":"open","id":"<id>"}',
      commandTemplate: "webcli call example.com.tickets --status=open --id='<id>'",
    })
  })

  it('keeps the slot placeholder instead of borrowing another question’s value', () => {
    const rows = buildFastRouteRows({
      bundle: bundle({
        shortcuts: {
          shortcuts: [{
            id: 'ticket-detail', tool: 'example.com.tickets', examples: ['看工单详情'],
            args: { status: 'open' },
            extract: [{ regex: '^(?:看工单 )(\\d+)$', arg: 'id' }],
          }],
        },
      }),
      routableTools: new Set(['example.com.tickets']),
      usage: new Map([['example.com.tickets', { status: 'closed' }]]),
    })
    expect(rows[0].command).toBe("webcli call example.com.tickets --status=open --id='<id>'")
    expect(rows[0].slots).toEqual([{ name: 'id', sample: '' }])
  })

  it('quotes args so a name with an apostrophe survives the paste into a shell', () => {
    const rows = buildFastRouteRows({
      bundle: bundle({
        routes: { routes: [{ id: 'search-owner', tool: 'example.com.search', examples: ['查这个人的工单'], args: { owner: "O'Brien" } }] },
      }),
      routableTools: new Set(['example.com.search']),
    })
    const command = rows[0].command
    expect(command).toBe("webcli call example.com.search --owner='O'\\''Brien'")
    expect(commandArgs(command)).toEqual({ owner: "O'Brien" })
  })

  it('escapes the exported template command the same way', () => {
    const rows = buildFastRouteRows({
      bundle: bundle({
        shortcuts: {
          shortcuts: [{
            id: 'owner-lookup', tool: 'example.com.search', examples: ['查这个人的工单'],
            args: { owner: "O'Brien" },
            extract: [{ regex: '^(?:查工单 )(\\d+)$', arg: 'id' }],
          }],
        },
      }),
      routableTools: new Set(['example.com.search']),
      usage: new Map([['example.com.search', { id: 7 }]]),
    })
    expect(rows[0].commandTemplate).toContain(`'\\''`)
    expect(commandArgs(rows[0].commandTemplate!)).toEqual({ owner: "O'Brien", id: '<id>' })
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`)
  })

  it('renders flags the CLI accepts instead of a JSON positional argument', () => {
    // `webcli call <tool> '{…}'` is rejected by the CLI (Unexpected positional argument);
    // the catalog must show the `--key=value` form the agent is told to use.
    const rows = buildFastRouteRows({
      bundle: bundle({
        routes: { routes: [{
          id: 'ticket-list', tool: 'itsm.weoa.com.list-tickets', examples: ['我的问题单'],
          args: { mode: 'event', keywords: 'a b', includeClosed: true, limit: 20 },
        }] },
      }),
      routableTools: new Set(['itsm.weoa.com.list-tickets']),
    })
    const command = rows[0].command
    expect(command).toBe("webcli call itsm.weoa.com.list-tickets --mode=event --keywords='a b' --includeClosed=true --limit=20")
    expect(commandArgs(command)).toEqual({
      mode: 'event', keywords: 'a b', includeClosed: 'true', limit: '20',
    })
  })
})
