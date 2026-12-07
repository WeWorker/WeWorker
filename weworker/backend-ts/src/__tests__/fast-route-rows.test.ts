import { describe, expect, it } from 'vitest'
import { buildFastRouteRows } from '../api-query-router/fast-route-rows.js'
import { emptyRouterConfigBundle, type RouterConfigBundle } from '../router-config/types.js'

function bundle(overrides: Partial<RouterConfigBundle>): RouterConfigBundle {
  return { ...emptyRouterConfigBundle(), ...overrides }
}

const routeIds = (rows: readonly { id: string }[]) => rows.map((row) => row.id)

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
      command: "webcli call example.com.list '{\"limit\":2}'",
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
    expect(rows[1]).toMatchObject({ question: '!ex', command: "webcli call example.com.list '{\"limit\":2}'", trigger: 'alias' })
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
      command: "webcli call example.com.search '{\"query\":\"上次查的词\"}'",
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
      command: "webcli call example.com.search '{\"query\":\"<query>\"}'",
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
      command: "webcli call example.com.lookup '{\"id\":42}'",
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
      command: "webcli call example.com.quota '{\"month\":\"本月\"}'",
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
      command: "webcli call example.com.quota '{\"month\":\"<month>\"}'",
      argKind: 'slot', slots: [{ name: 'month', sample: '' }],
    })
  })
})
