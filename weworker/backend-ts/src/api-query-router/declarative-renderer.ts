/**
 * 声明式渲染器（详见 docs/intelligent_routing_design.md §3.2「渲染能力边界」）。
 *
 * 配置即渲染：`renderers.json` 的 schema 描述「取哪个数组、显示哪几列、每列怎么格式化、
 * 最多几行」。支持 `text` / `number` / `date` / `status` / `link` / `action` 六类列、分节、
 * 行数截断与「仅显示前 N 条」尾注；`dataSource` 指向单个对象时按单行渲染（详情页场景），
 * 且单行对象不追加「（1 条）」计数后缀。**不支持**任意脚本、跨行计算、条件分支渲染——需要
 * 这些的工具应走通用渲染或落回 LLM，不允许在渲染层写代码。
 *
 * `action` 列输出 `weworker-action://send?text=…` 链接，桌面 Renderer 会把它渲染成按钮，
 * 点击后只是把 `text` 作为一条普通用户消息发回聊天，**不直接调用工具**；因此动作本身仍要
 * 经过路由、只读准入与权限校验，不能借渲染层绕过写操作确认。
 *
 * 本模块是纯函数：输入（schema, 原始返回值, 当前时间），输出 markdown 或 null（不适用）。
 * 返回 null 时调用方回退到通用渲染，绝不因为「schema 不匹配」抛错或输出半成品。
 */

import type { RouterRenderColumn, RouterRenderSchema } from '../router-config/types.js'

const DEFAULT_MAX_ROWS = 50
const CELL_MAX_CHARS = 80
/** action 列发回聊天的消息上限，与 Renderer 侧 chatActionFromHref 的接收上限保持一致。 */
const ACTION_TEXT_MAX_CHARS = 2000
/** 超过这个长度的 href 归入「埋点 URL」处理，见 `compactHref`。 */
const LINK_HREF_MAX_CHARS = 200
/**
 * 列表查完但零条时的兜底话术。
 *
 * 空数组是「查完了，就是没有」这一**事实**，不是「没答出来」——它必须变成一句给用户看的
 * 友好回答（各 schema 可用 `emptyMessage` 写得更贴合业务），而不是静默丢回模型重查一遍。
 * 真正的失败（空文本 / 错误信封 / 鉴权 / 超时）在派发层就被拦下了，走不到这里。
 */
export const DEFAULT_EMPTY_ANSWER = '经查询，没有符合条件的数据。'

export type RenderSchemaContext = {
  /** 用于相对日期与时间格式化的「今天」；注入以便测试固定时钟 */
  now: Date
}

/** 从对象按 `a.b[0].c` 形式的路径取值；任一段缺失返回 undefined。 */
export function getFieldValue(source: unknown, path: string): unknown {
  if (!path) return undefined
  let cursor: unknown = source
  for (const rawSegment of path.split('.')) {
    if (cursor == null) return undefined
    const arrayMatch = /^(.*?)\[(\d+)\]$/.exec(rawSegment)
    const key = arrayMatch ? arrayMatch[1] : rawSegment
    if (key) {
      if (typeof cursor !== 'object' || Array.isArray(cursor)) return undefined
      cursor = (cursor as Record<string, unknown>)[key]
    }
    if (arrayMatch) {
      if (!Array.isArray(cursor)) return undefined
      cursor = cursor[Number(arrayMatch[2])]
    }
  }
  return cursor
}

/**
 * 主数组定位：显式 dataSource 优先；否则按「裸数组 / 首个对象数组字段」探测。
 * 显式路径指向单个对象时按单行处理，供详情类 schema 复用同一套列渲染。
 */
export function locateRows(source: unknown, dataSource?: string): unknown[] | null {
  if (dataSource) {
    const value = getFieldValue(source, dataSource)
    if (Array.isArray(value)) return value
    if (value && typeof value === 'object') return [value]
    return null
  }
  if (Array.isArray(source)) return source
  if (!source || typeof source !== 'object') return null
  for (const value of Object.values(source as Record<string, unknown>)) {
    if (Array.isArray(value)) return value
  }
  return null
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

/** `YYYY-MM-DD` / ISO 串 / 毫秒时间戳统一成 `YYYY-MM-DD[ HH:mm]`；无法识别时原样返回。 */
export function formatDate(value: unknown, withTime: boolean): string {
  if (value == null || value === '') return ''
  if (value instanceof Date) {
    const base = `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`
    return withTime ? `${base} ${pad2(value.getHours())}:${pad2(value.getMinutes())}` : base
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return formatDate(new Date(value), withTime)
  }
  const text = String(value)
  const match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s](\d{1,2}):(\d{2}))?/.exec(text)
  if (!match) return text
  const base = `${match[1]}-${pad2(Number(match[2]))}-${pad2(Number(match[3]))}`
  if (!withTime || match[4] === undefined) return base
  return `${base} ${pad2(Number(match[4]))}:${match[5]}`
}

function escapeCell(value: unknown, maxChars = CELL_MAX_CHARS): string {
  let text: string
  if (value == null || value === '') text = ''
  else if (typeof value === 'object') {
    try {
      text = JSON.stringify(value)
    } catch {
      text = String(value)
    }
  } else text = String(value)
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').slice(0, maxChars)
}

/** 单列字符上限；配置缺省或非法时保持旧的 80 字，上限 2000 防止塞进整段长文。 */
function columnMaxChars(column: RouterRenderColumn): number {
  const raw = Number(column.maxChars)
  if (!Number.isFinite(raw) || raw <= 0) return CELL_MAX_CHARS
  return Math.min(Math.trunc(raw), 2000)
}

/** markdown 链接目标里的 ! ' ( ) * 会让括号/强调破坏解析，连同 `%` 一起保持可还原编码。 */
function encodeActionText(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

/**
 * 链接列的 href 收敛：超长 URL 基本都是埋点参数（例：今日头条热榜的 `log_pb` 单条 775 字符，
 * 20 行表格因此从 ~2.7k 字符涨到 18k，直接顶穿内联上限、退回落盘指针，比不渲染还差）。
 * 去掉 query/hash 后剩下的规范链接照样能点开，表格也回到可读宽度。
 *
 * 只有路径本身带定位信息（不只是域名根）时才敢删 query——那种「id 全在 query 里」的超长 URL
 * 删了就是坏链接，宁可原样保留，把体积交给内联上限兜底。
 */
export function compactHref(url: string): string {
  if (url.length <= LINK_HREF_MAX_CHARS) return url
  const cut = url.search(/[?#]/)
  if (cut < 0) return url
  const base = url.slice(0, cut)
  const path = base.replace(/^https?:\/\/[^/]*/i, '').replace(/\/+$/, '')
  return path.length >= 4 ? base : url
}

/**
 * 正文是不是已经用标题打过头了。渲染链路里「渲染配置的标题」「schema 标题」「节标题」三层
 * 常常是同一个词，重复输出会让用户看到两行一模一样的标题。节标题带 `（N 条）` 后缀，因此
 * 比对时把「完全相等」和「标题 + 括号/空格后缀」都算命中。
 */
export function hasTitleHeading(body: string, title: string | undefined): boolean {
  if (!title) return false
  const firstLine = body.split('\n', 1)[0]
  return (
    firstLine === `### ${title}` ||
    firstLine.startsWith(`### ${title}（`) ||
    firstLine.startsWith(`### ${title} `)
  )
}

/** 单元格取值：列类型决定展示形态；链接列输出 markdown 链接。 */
export function renderCell(column: RouterRenderColumn, row: unknown): string {
  const raw = getFieldValue(row, column.key)
  const maxChars = columnMaxChars(column)
  switch (column.type) {
    case 'date':
      return escapeCell(formatDate(raw, false), maxChars)
    case 'number': {
      if (raw == null || raw === '') return ''
      const num = Number(raw)
      return Number.isFinite(num) ? String(num) : escapeCell(raw, maxChars)
    }
    case 'status': {
      if (raw == null || raw === '') return ''
      const text = escapeCell(raw, maxChars)
      return `\`${text}\``
    }
    case 'link': {
      if (raw == null || raw === '') return ''
      const url = String(raw)
      if (!/^https?:\/\//i.test(url)) return escapeCell(url, maxChars)
      const href = compactHref(url)
      const label = escapeCell(getFieldValue(row, `${column.key}_label`) ?? href, maxChars)
      return `[${label}](${href})`
    }
    case 'action': {
      if (raw == null || raw === '') return ''
      const message = String(column.message ?? '')
        .replaceAll(`{${column.key}}`, () => String(raw))
        .trim()
        .slice(0, ACTION_TEXT_MAX_CHARS)
      if (!message) return ''
      const label = escapeCell(column.label ?? column.title ?? '查看', maxChars)
      if (!label) return ''
      return `[${label}](weworker-action://send?text=${encodeActionText(message)})`
    }
    case 'text':
    default:
      return escapeCell(raw, maxChars)
  }
}

type ResolvedColumns = {
  headers: string[]
  cells: (row: unknown) => string[]
}

function resolveColumns(schema: RouterRenderSchema, rows: readonly unknown[]): ResolvedColumns | null {
  const declared = schema.columns ?? []
  if (declared.length) {
    return {
      headers: declared.map((column) => column.title ?? column.key),
      cells: (row) => declared.map((column) => renderCell(column, row)),
    }
  }
  // 未声明列：按首行对象字段自动成列（上限 8 列，保持与通用渲染一致的可读宽度）。
  const first = rows.find((row) => row && typeof row === 'object' && !Array.isArray(row))
  if (!first) return null
  const keys = Object.keys(first as Record<string, unknown>).slice(0, 8)
  if (!keys.length) return null
  const columns: RouterRenderColumn[] = keys.map((key) => ({ type: 'text', key }))
  return {
    headers: keys,
    cells: (row) => columns.map((column) => renderCell(column, row)),
  }
}

function renderTable(rows: readonly unknown[], schema: RouterRenderSchema): string | null {
  const columns = resolveColumns(schema, rows)
  if (!columns) {
    return rows.map((row, index) => `${index + 1}. ${escapeCell(row)}`).join('\n')
  }
  const maxRows = Number.isFinite(schema.maxRows) ? Math.max(0, Number(schema.maxRows)) : DEFAULT_MAX_ROWS
  const shown = rows.slice(0, maxRows)
  const lines = [
    `| ${columns.headers.join(' | ')} |`,
    `| ${columns.headers.map(() => '---').join(' | ')} |`,
    ...shown.map((row) => `| ${columns.cells(row).join(' | ')} |`),
  ]
  if (rows.length > shown.length) {
    lines.push('', `*（仅显示前 ${shown.length} 条，共 ${rows.length} 条）*`)
  }
  return lines.join('\n')
}

/**
 * 分组查完但零条时的兜底话术。
 *
 * 多分组查询要能让用户看出「这一类我们查了，确实没有」——所以空分组**保留标题并写一句「无」**，
 * 而不是整节消失（消失会让人以为漏查了）。各 schema 可用 `emptyMessage` 写得更具体
 * （如「当前暂无问题单」）。只有整份都没有数据时才收敛成一句总述，避免一屏十行「无」。
 */
export const DEFAULT_SECTION_EMPTY_ANSWER = '无'

function renderSection(
  section: RouterRenderSchema,
  source: unknown,
  ctx: RenderSchemaContext,
): string | null {
  const rows = locateRows(source, section.dataSource)
  if (!rows) return null
  const body = rows.length
    ? renderTable(rows, section)
    : (section.emptyMessage ?? DEFAULT_SECTION_EMPTY_ANSWER)
  if (!body) return null
  // 详情对象按单行渲染时，「（1 条）」是噪声；数组来源仍保留计数，提示截断风险。
  const located = section.dataSource ? getFieldValue(source, section.dataSource) : undefined
  const singleObject = !!located && typeof located === 'object' && !Array.isArray(located)
  const count = rows.length && !singleObject ? `（${rows.length} 条）` : ''
  const heading = section.title ? `### ${section.title}${count}\n\n` : ''
  return `${heading}${body}`
}

/**
 * 按 schema 渲染。返回 null 表示「该 schema 不适用于这份返回值」——调用方须回退通用渲染。
 * 永不抛错：任何内部异常都退化为 null。
 *
 * 空结果的两种落法：有数据时，空分组也保留（标题 + 「无」），让用户看到每一类都查过；
 * 整份都没有数据时收敛成 schema 的 `emptyMessage`（缺省 `DEFAULT_EMPTY_ANSWER`）。
 */
export function renderFromSchema(
  schema: RouterRenderSchema | undefined,
  source: unknown,
  ctx: RenderSchemaContext,
): string | null {
  if (!schema) return null
  try {
    if (source == null) return null

    const parts: string[] = []
    if (Array.isArray(schema.sections) && schema.sections.length) {
      let anyRows = false
      for (const section of schema.sections) {
        const rows = locateRows(source, section.dataSource)
        // 返回值里根本没有这个分组（接口没带该字段）→ 不显示，这不是「查了没有」。
        if (!rows) continue
        if (rows.length) anyRows = true
        const rendered = renderSection(section, source, ctx)
        if (rendered) parts.push(rendered)
      }
      if (!parts.length) return null
      // 整份都没有数据 → 一句总述，不堆一屏「无」。
      if (!anyRows) {
        const head = schema.title ? `### ${schema.title}\n\n` : ''
        return `${head}${schema.emptyMessage ?? DEFAULT_EMPTY_ANSWER}`
      }
    } else {
      const single = renderSection(schema, source, ctx)
      if (!single) return null
      parts.push(single)
    }

    // 单节 schema 的节标题就是 schema 标题（节还要带条数后缀），照搬会导致用户看到两行一样的标题。
    const body = parts.join('\n\n')
    const head = schema.title ? `### ${schema.title}\n\n` : ''
    return hasTitleHeading(body, schema.title) ? body : `${head}${body}`
  } catch {
    return null
  }
}
