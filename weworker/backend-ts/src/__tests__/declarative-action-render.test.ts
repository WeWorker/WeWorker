import { describe, expect, it } from 'vitest'
import { locateRows, renderCell, renderFromSchema } from '../api-query-router/declarative-renderer.js'
import { validateRenderersFile } from '../router-config/validate.js'
import { stripChannelActionColumns } from '../channels/channel-text.js'
import {
  _resetDesktopWebcliContextForTests,
  beginDesktopTurn,
  numberDesktopResult,
  recordWebcliReceipt,
} from '../desktop-webcli-context.js'

describe('declarative action columns', () => {
  it('renders a send link with the row field substituted and URI encoded', () => {
    const cell = renderCell(
      { type: 'action', key: 'id', title: '操作', label: '查看详情', action: 'send', message: '查看条目 {id} 的详情' },
      { id: 24122689 },
    )
    expect(cell).toBe(`[查看详情](weworker-action://send?text=${encodeURIComponent('查看条目 24122689 的详情')})`)
  })

  it('escapes markdown-breaking characters in the encoded action text', () => {
    const cell = renderCell(
      { type: 'action', key: 'title', label: '查看', action: 'send', message: '查看 {title} 详情' },
      { title: 'A(B)!*$&' },
    )
    const url = /^\[查看\]\((.+)\)$/.exec(cell)?.[1]
    expect(url).toBeDefined()
    expect(url).not.toMatch(/[!'()*]/)
    expect(new URL(url!).searchParams.get('text')).toBe('查看 A(B)!*$& 详情')
  })

  it('omits the action when the row has no value or the template is empty', () => {
    const column = { type: 'action' as const, key: 'id', label: '查看详情', action: 'send' as const, message: '查看条目 {id}' }
    expect(renderCell(column, { id: '' })).toBe('')
    expect(renderCell(column, {})).toBe('')
    expect(renderCell({ ...column, message: '   ' }, { id: 42 })).toBe('')
  })

  it('applies maxChars per column without changing the 80 character default', () => {
    const value = 'x'.repeat(300)
    expect(renderCell({ type: 'text', key: 'value', maxChars: 500 }, { value })).toHaveLength(300)
    expect(renderCell({ type: 'text', key: 'value' }, { value })).toHaveLength(80)
    expect(renderCell({ type: 'text', key: 'value', maxChars: 5000 }, { value: 'y'.repeat(2500) })).toHaveLength(2000)
  })
})

describe('single object render sources', () => {
  it('locates an explicit object as one row', () => {
    expect(locateRows({ todo: { id: 42 } }, 'todo')).toEqual([{ id: 42 }])
    expect(locateRows({ todo: [{ id: 42 }] }, 'todo')).toEqual([{ id: 42 }])
    expect(locateRows({ todo: 'not-an-object' }, 'todo')).toBeNull()
  })

  it('renders a detail object without a one-row count suffix but keeps array section counts', () => {
    const schema = {
      title: '条目详情',
      sections: [
        {
          title: '基本信息',
          dataSource: 'todo',
          columns: [
            { type: 'text' as const, key: 'id', title: '条目编号' },
            { type: 'text' as const, key: 'title', title: '标题' },
          ],
        },
        {
          title: '申请内容',
          dataSource: 'todo.fields',
          columns: [
            { type: 'text' as const, key: 'label', title: '字段' },
            { type: 'text' as const, key: 'value', title: '内容', maxChars: 500 },
          ],
        },
      ],
    }
    const md = renderFromSchema(
      schema,
      { ok: true, todo: { id: 42, title: '示例申请', fields: [{ label: '事由', value: '示例内容' }] } },
      { now: new Date() },
    )
    expect(md).toContain('### 条目详情')
    expect(md).toContain('### 基本信息\n\n| 条目编号 | 标题 |')
    expect(md).not.toContain('基本信息（1 条）')
    expect(md).toContain('### 申请内容（1 条）')
    expect(md).toContain('示例内容')
  })
})

describe('IM action column stripping', () => {
  it('removes action columns from channel markdown while keeping numbering and escaped pipes', () => {
    const href = `weworker-action://send?text=${encodeURIComponent('查看条目 24122689 的详情')}`
    const md = [
      '### 我的示例列表',
      '',
      '| 序号 | 条目编号 | 标题 | 操作 |',
      '| --- | --- | --- | --- |',
      `| 1 | 24122689 | 示例\\|标题 | [查看详情](${href}) |`,
      `| 2 | 24122690 | 示例二 | [查看详情](${href}) |`,
      '',
      '说明保留。',
    ].join('\n')
    const stripped = stripChannelActionColumns(md)
    expect(stripped).toContain('| 序号 | 条目编号 | 标题 |')
    expect(stripped).toContain('| 1 | 24122689 | 示例\\|标题 |')
    expect(stripped).toContain('| 2 | 24122690 | 示例二 |')
    expect(stripped).not.toContain('weworker-action')
    expect(stripped).not.toContain('操作')
    expect(stripped).toContain('说明保留。')
  })

  it('leaves tables without action links untouched', () => {
    const md = '| 名称 | 状态 |\n| --- | --- |\n| 示例 | 正常 |'
    expect(stripChannelActionColumns(md)).toBe(md)
  })
})

describe('numbered list with action columns', () => {
  it('numbers rows by displayed identity while the action column is present', () => {
    _resetDesktopWebcliContextForTests()
    beginDesktopTurn('work-todo', 'turn-todo')
    recordWebcliReceipt('work-todo', 'turn-todo', {
      contextProtocolVersion: 1, contextId: 'ctx-todo', contextPersistence: 'committed',
      displayState: 'staged', toolOutcome: 'read_success', epoch: 'e1', revision: 1, roundId: 'r1',
      snapshotId: 'snap-todo',
      displayManifest: {
        orderedEntityRefs: ['e1', 'e2'], completeness: 'complete', capturedCount: 2, resultCount: 2,
        markdown: '| 序号 | 对象 | 标题 | 状态 |\n| --- | --- | --- | --- |\n| 1 | 24122689 | 示例一 |  |\n| 2 | 24122690 | 示例二 |  |',
      },
    } as never)
    const table = [
      '| 条目编号 | 标题 | 操作 |',
      '| --- | --- | --- |',
      `| 24122689 | 示例一 | [查看详情](weworker-action://send?text=${encodeURIComponent('查看条目 24122689 的详情')}) |`,
      `| 24122690 | 示例二 | [查看详情](weworker-action://send?text=${encodeURIComponent('查看条目 24122690 的详情')}) |`,
    ].join('\n')
    const numbered = numberDesktopResult('work-todo', 'turn-todo', table)
    expect(numbered).toContain('| 序号 | 条目编号 | 标题 | 操作 |')
    expect(numbered).toContain('| 1 | 24122689 | 示例一 |')
    expect(numbered).toContain('| 2 | 24122690 | 示例二 |')
    const channelText = stripChannelActionColumns(numbered)
    expect(channelText).not.toContain('操作')
    expect(channelText).not.toContain('weworker-action')
    expect(channelText).toContain('| 2 | 24122690 | 示例二 |')
    _resetDesktopWebcliContextForTests()
  })
})

describe('action column config validation', () => {
  it('accepts a complete action column', () => {
    expect(validateRenderersFile({
      schemas: {
        list: {
          columns: [
            { type: 'text', key: 'title', title: '标题' },
            { type: 'action', key: 'id', title: '操作', label: '查看详情', action: 'send', message: '查看条目 {id} 的详情' },
          ],
        },
      },
    })).toEqual([])
  })

  it('rejects incomplete or unsupported action columns', () => {
    const errors = validateRenderersFile({
      schemas: {
        list: {
          columns: [
            { type: 'action', key: 'id', action: 'open' },
            { type: 'action', key: 'id', label: '查看', action: 'send', message: '查看' , maxChars: -1 },
          ],
        },
      },
    }).join('\n')
    expect(errors).toMatch(/action must be "send"/)
    expect(errors).toMatch(/label is required/)
    expect(errors).toMatch(/message is required/)
    expect(errors).toMatch(/maxChars must be a positive finite number/)
  })
})
