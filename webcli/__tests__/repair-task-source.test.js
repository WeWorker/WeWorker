import { describe, it, expect } from 'vitest'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadTask, saveTask } from '../repair/task.js'
import { adapterIdOfTool, tasksFromErrDetail, tasksFromPatrol, tasksFromPatrolReport, isNativePatrolReport, fetchErrDetail } from '../repair/task-source.js'

const ERRDETAIL = {
  rows: [
    { err: 'lowpkg boom', tools: [ { tool: 'lowpkg.two', calls: 5 } ] },
    // 脏数据:open_browser 把 URL 记进工具名,派生的 adapterId 含非法字符 → 跳过
    { err: 'Toolkit Adapter exited with code 1', tools: [
      { tool: 'open.https:\\tasks.example.com/list', calls: 1 }, { tool: 'articles.list-articles', calls: 6 }, { tool: 'articles.get-article', calls: 8 }, { tool: 'articles.probe-charset', calls: 3 } ] },
    { err: 'Toolkit Adapter exited with code 1', tools: [ { tool: 'lowpkg.one', calls: 2 } ] },
  ],
}
// minCalls 边界:lowpkg 总失败数恰好等于阈值
const ERRDETAIL2 = {
  rows: [
    { err: 'lowpkg boom', tools: [ { tool: 'lowpkg.two', calls: 5 } ] },
  ],
}

describe('adapterIdOfTool', () => {
  it('取最后一个点之前;无点返回 null', () => {
    expect(adapterIdOfTool('articles.get-article')).toBe('articles')
    expect(adapterIdOfTool('example-portal-tools.check-subsys-process')).toBe('example-portal-tools')
    expect(adapterIdOfTool('open_browser')).toBe(null)
  })
})

describe('tasksFromErrDetail', () => {
  it('按 adapter 聚合、阈值过滤(minCalls=3)、failures 降序', () => {
    const tasks = tasksFromErrDetail(ERRDETAIL, { minCalls: 3, now: Date.parse('2026-11-23T00:00:00Z') })
    // lowpkg 行在 rows 中排最前,tasks[0] 仍是 articles:鉴别「总失败数降序」排序确实生效
    expect(tasks).toHaveLength(2)
    expect(tasks[0].adapterId).toBe('articles')
    expect(tasks[0].source).toBe('errdetail')
    expect(tasks[0].failures.map((f) => f.tool)).toEqual(['articles.get-article', 'articles.list-articles', 'articles.probe-charset'])
    expect(tasks[0].failures[0].count).toBe(8)
    expect(tasks[0].failures[0].lastErr).toContain('exited with code 1')
    expect(tasks[1].adapterId).toBe('lowpkg')
  })

  it('minCalls 边界:总失败数恰好等于阈值时通过', () => {
    const tasks = tasksFromErrDetail(ERRDETAIL2, { minCalls: 5, now: Date.parse('2026-11-23T00:00:00Z') })
    expect(tasks).toHaveLength(1)
    expect(tasks[0].adapterId).toBe('lowpkg')
  })

  it('入参异常/rows 为空时返回空数组', () => {
    expect(tasksFromErrDetail(null)).toEqual([])
    expect(tasksFromErrDetail({})).toEqual([])
    expect(tasksFromErrDetail({ rows: [] })).toEqual([])
  })
})

describe('fetchErrDetail', () => {
  it('缺 endpoint 抛错;缺 token 抛错;带 Bearer 请求正确 URL 并返回 JSON', async () => {
    await expect(fetchErrDetail({ registry: null, token: 't' })).rejects.toThrow(/METRICS_STATS_ENDPOINT/)
    await expect(fetchErrDetail({ token: null, registry: 'http://example.test' })).rejects.toThrow(/METRICS_STATS_TOKEN/)
    let called = null
    const fetchImpl = async (url, opts) => {
      called = { url, opts }
      return { ok: true, json: async () => ({ rows: [] }) }
    }
    const data = await fetchErrDetail({ token: 't', since: '7d', registry: 'http://example.test', fetchImpl })
    expect(called.url).toBe('http://example.test/v1/stats?by=errdetail&kind=adapter&since=7d')
    expect(called.opts.headers.authorization).toBe('Bearer t')
    expect(data).toEqual({ rows: [] })
  })
})

describe('tasksFromPatrol', () => {
  const report = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'patrol-report.json'), 'utf8'))
  it('degraded → 任务 failures;needs-regeneration 记入 task.patrol;login-blocked/ok 跳过', () => {
    const tasks = tasksFromPatrol(report, { now: Date.parse('2026-11-26T00:00:00Z') })
    expect(tasks).toHaveLength(2)
    const catalog = tasks.find((t) => t.adapterId === 'catalog.example.com')
    expect(catalog.source).toBe('patrol')
    expect(catalog.runtime).toBe('extension')
    expect(catalog.failures.map((f) => f.tool)).toEqual([
      'catalog.example.com.list-records',
      'catalog.example.com.get-document-detail',
    ])
    expect(catalog.failures[0].lastErr).toContain('degraded')
    expect(catalog.failures[1].lastErr).toContain('needs-regeneration')
    expect(catalog.patrol.runId).toBe('patrol-20261126-0800')
    expect(catalog.patrol.needsRegenerationTools).toEqual(['catalog.example.com.get-document-detail'])
    const workspace = tasks.find((t) => t.adapterId === 'demo-workspace')
    expect(workspace).toBeUndefined() // 只有 login-blocked/ok → 无 degraded/needs-regen → 不生成任务
  })
  it('空 entries / 非法报告 → 空数组', () => {
    expect(tasksFromPatrol({})).toEqual([])
    expect(tasksFromPatrol(null)).toEqual([])
    expect(tasksFromPatrol({ adapters: [{ adapterId: 'x', entries: [] }] })).toEqual([])
  })
  it('脏 adapterId(URL 形)跳过', () => {
    const dirty = { adapters: [{ adapterId: 'open.https:\\x.com', entries: [{ tool: 'open.https:\\x.com/a', verdict: 'degraded', diff: 'd' }] }] }
    expect(tasksFromPatrol(dirty)).toEqual([])
  })
})

/**
 * 构造 patrol report 的**原生形状**（与 patrol/report.js 的 buildReport 输出一致）：
 * results: [{adapterId, tool, verdict, kind, details, escalated}]
 * reEvidence: [{adapterId, tool, reason, evidence}]
 */
function patrolReport() {
  return {
    runId: 'patrol-123',
    results: [
      { adapterId: 'a.com', tool: 'a.search', verdict: 'failed', kind: 'site_changed', details: { missing: [{ path: 'items' }] }, escalated: false },
      { adapterId: 'a.com', tool: 'a.detail', verdict: 'failed', kind: 'content_degraded', details: { emptied: ['title'] }, escalated: true },
      { adapterId: 'a.com', tool: 'a.list', verdict: 'failed', kind: 'content_degraded', details: { emptied: ['rows'] }, escalated: false },
      { adapterId: 'b.com', tool: 'b.x', verdict: 'uncovered', kind: 'login_required', details: { reason: 'login_required' } },
    ],
    reEvidence: [
      { adapterId: 'a.com', tool: 'a.search', reason: 'site_changed', evidence: { missing: [{ path: 'items' }] } },
      { adapterId: 'a.com', tool: 'a.detail', reason: 'content_degraded', evidence: { emptied: ['title'] } },
    ],
  }
}

describe('tasksFromPatrolReport', () => {
  it('site_changed 与升级的 content_degraded 生成任务，按 adapter 分组', () => {
    const tasks = tasksFromPatrolReport(patrolReport())
    expect(tasks).toHaveLength(1)
    expect(tasks[0].adapterId).toBe('a.com')
    expect(tasks[0].source).toBe('patrol')
    // a.search 在 reEvidence 与 results 各出现一次、a.detail 既在 reEvidence 又是
    // escalated——按工具去重后只应剩两条失败
    expect(tasks[0].failures.map((f) => f.tool).sort()).toEqual(['a.detail', 'a.search'])
  })

  it('failures 字段：count=1，lastErr 带 [patrol:kind] 前缀与截断的 details', () => {
    const tasks = tasksFromPatrolReport(patrolReport())
    const search = tasks[0].failures.find((f) => f.tool === 'a.search')
    expect(search.count).toBe(1)
    expect(search.lastErr).toBe(`[patrol:site_changed] ${JSON.stringify({ missing: [{ path: 'items' }] }).slice(0, 180)}`)
  })

  it('patrol 元数据带 runId 与需重新生成的工具清单', () => {
    const tasks = tasksFromPatrolReport(patrolReport())
    expect(tasks[0].patrol).toEqual({ runId: 'patrol-123', needsRegenerationTools: ['a.search', 'a.detail'] })
  })

  it('单次 content_degraded（未升级）不生成任务', () => {
    const tasks = tasksFromPatrolReport({
      runId: 'r',
      results: [{ adapterId: 'a.com', tool: 'a.list', verdict: 'failed', kind: 'content_degraded', details: { emptied: ['rows'] }, escalated: false }],
      reEvidence: [],
    })
    expect(tasks).toHaveLength(0)
  })

  it('非法 adapterId 被过滤（SAFE_ADAPTER_ID 同款规则）', () => {
    const tasks = tasksFromPatrolReport({
      runId: 'r',
      results: [{ adapterId: '../evil', tool: 'x', verdict: 'failed', kind: 'site_changed', details: {} }],
      reEvidence: [{ adapterId: '../evil', tool: 'x', reason: 'site_changed', evidence: {} }],
    })
    expect(tasks).toHaveLength(0)
  })

  it('多 adapter 各生成一个任务', () => {
    const tasks = tasksFromPatrolReport({
      runId: 'r',
      results: [
        { adapterId: 'a.com', tool: 'a.s', verdict: 'failed', kind: 'site_changed', details: {} },
        { adapterId: 'b.com', tool: 'b.s', verdict: 'failed', kind: 'site_changed', details: {} },
      ],
      reEvidence: [
        { adapterId: 'a.com', tool: 'a.s', reason: 'site_changed', evidence: {} },
        { adapterId: 'b.com', tool: 'b.s', reason: 'site_changed', evidence: {} },
      ],
    })
    expect(tasks.map((t) => t.adapterId).sort()).toEqual(['a.com', 'b.com'])
  })

  it('产物是 RepairTask 契约形状:id/status/createdAt/updatedAt/runtime 齐备', () => {
    const tasks = tasksFromPatrolReport(patrolReport(), { now: Date.parse('2026-11-27T00:00:00Z') })
    expect(tasks).toHaveLength(1)
    const task = tasks[0]
    expect(task.id).toBe('rt-2026-11-27-a.com')
    expect(task.status).toBe('open')
    expect(task.createdAt).toBe('2026-11-27T00:00:00.000Z')
    expect(task.updatedAt).toBe(task.createdAt)
    expect(task.runtime).toBeNull()
    expect(task.source).toBe('patrol')
    expect(task.adapterId).toBe('a.com')
    expect(task.failures.map((f) => f.tool).sort()).toEqual(['a.detail', 'a.search'])
    expect(task.patrol).toEqual({ runId: 'patrol-123', needsRegenerationTools: ['a.search', 'a.detail'] })
  })

  it('saveTask 可直接落盘并读回（与 errdetail/契约 patrol 任务同库存同去重守卫）', () => {
    const [task] = tasksFromPatrolReport(patrolReport(), { now: Date.parse('2026-11-27T00:00:00Z') })
    const dir = mkdtempSync(join(tmpdir(), 'repair-tasks-'))
    const file = saveTask(task, dir)
    expect(existsSync(file)).toBe(true)
    expect(loadTask(task.id, dir)).toEqual(task)
  })
})

describe('isNativePatrolReport（CLI patrol 分流谓词）', () => {
  it('results/reEvidence 任一存在即原生形状;契约版与空值走 tasksFromPatrol', () => {
    expect(isNativePatrolReport(patrolReport())).toBe(true)
    expect(isNativePatrolReport({ reEvidence: [] })).toBe(true)
    expect(isNativePatrolReport({ adapters: [{ adapterId: 'x', entries: [] }] })).toBe(false)
    expect(isNativePatrolReport({})).toBe(false)
    expect(isNativePatrolReport(null)).toBe(false)
  })
})
