/**
 * 「快捷路由」展示行：把各层配置 + 本地已批准路由 + 最近一次真实执行参数，
 * 归一成前端能直接渲染的「问法 → 命令」两列表格。
 *
 * 三条约束（对应 UI 设计稿 §2）：
 *   1. 只展示当前真正可派发的工具（`routableTools`：存在 + 可直调 + 只读）；
 *   2. 一行只表达一个入口：同一工具的不同层/不同参数不合并（`!别名`、固定参数、模板参数各占一行）；
 *   3. 槽位的示例值一律来自**最近一次真实执行**（work 里落库的 timing.routeArgs），
 *      没有真实值就显示 `<name>` 占位，绝不把配置里的示例当成默认值。
 *
 * 本模块纯函数、无 IO：catalog / 配置 / 最近执行都由调用方传入，便于单测。
 */

import type {
  CompiledScenarioRoute,
  PatternConfigEntry,
  RouterConfigBundle,
} from '../router-config/types.js'
import type { LocalApprovedRoute } from './local-approved-routes.js'

export type FastRouteArgKind = 'none' | 'fixed' | 'slot'
export type FastRouteTrigger = 'question' | 'alias' | 'shortcut' | 'pattern' | 'scenario' | 'local'

export type FastRouteSlot = { name: string; sample: string }

export type FastRouteRow = {
  /** 稳定的展示 key（不是路由 id，前端只用来做列表 key） */
  id: string
  title: string
  /** 站点（adapter id），分组用 */
  siteName: string
  /** 站点展示名；缺省时前端只显示域名 */
  siteLabel?: string
  source: 'system' | 'local'
  trigger: FastRouteTrigger
  /** 左列：可以照着说的原文；槽位未取值时写成 `<name>` */
  question: string
  /** 右列：命中后执行的命令，`webcli call <tool> --key=value …`；槽位未取值时值是 `<name>` */
  command: string
  tool: string
  args?: Record<string, unknown>
  argKind: FastRouteArgKind
  slots?: FastRouteSlot[]
  /** 原始 JSON 模板：槽位永远保持 `<name>`，不写示例值 */
  argsTemplate?: string
  /** 导出用：已按 shell 规则整条转义好的 `--key=value` 命令，前端不再自己拼引号 */
  commandTemplate?: string
  readOnly: true
  status?: 'ready' | 'suspended'
  reason?: string
  revision?: number
  /** 本地路由的真实 id（行 id 带 `local:` 前缀，删除接口要原始 id） */
  localRouteId?: string
}

export type FastRouteBuildInput = {
  bundle: RouterConfigBundle
  scenarioRoutes?: readonly CompiledScenarioRoute[]
  local?: readonly { route: LocalApprovedRoute; status: 'ready' | 'suspended'; reason: string }[]
  /** 本地路由存储版本：前端删除时原样回传，避免「列表没给 revision 就永远删不掉」 */
  localRevision?: number
  routableTools: ReadonlySet<string>
  /** 工具 → 最近一次真实执行的参数（来自 work 的 timing.routeArgs） */
  usage?: ReadonlyMap<string, Record<string, unknown>>
  /** adapter id → 展示名 */
  siteLabels?: ReadonlyMap<string, string>
}

const SLOT = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g

function adapterOf(tool: string): string {
  const dot = tool.lastIndexOf('.')
  return dot > 0 ? tool.slice(0, dot) : tool
}

function scalars(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) continue
    if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') out[key] = item
  }
  return out
}

function slotNamesOf(sources: readonly string[]): string[] {
  const out: string[] = []
  for (const source of sources) {
    if (typeof source !== 'string') continue
    for (const match of source.matchAll(SLOT)) {
      if (!out.includes(match[1])) out.push(match[1])
    }
  }
  return out
}

function renderTemplate(expression: string, values: Record<string, unknown> | undefined): string {
  return String(expression).replace(SLOT, (_all, name: string) => {
    const value = values?.[name]
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? String(value)
      : `<${name}>`
  })
}

/** 场景模板的槽位名由 manifest 声明，可能是中文或包含 `/`，不能用标识符正则。 */
function renderAnyTemplate(expression: string, values: Record<string, unknown> | undefined): string {
  return String(expression).replace(/\$\{([^}]+)\}/g, (_all, name: string) => {
    const value = values?.[name]
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? String(value)
      : `<${name}>`
  })
}

function templateArgs(args: Record<string, unknown>, slots: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) out[key] = slots.includes(key) ? `<${key}>` : value
  for (const name of slots) if (!(name in out)) out[name] = `<${name}>`
  return out
}

/**
 * 同一工具的多条路由只在**各自声明的可替换参数**上取最近一次执行值。
 * 路由自己写死的 `args` 永远优先：否则一条固定查 `open`、一条固定查 `closed` 的
 * 两条快捷路由，会因为「最近一次查的是 closed」而双双变成 `closed`。
 */
function routeArgs(
  fixed: Record<string, unknown>,
  slots: readonly string[],
  real: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...fixed }
  for (const name of slots) {
    const value = real?.[name]
    if (value !== undefined) out[name] = value
  }
  return out
}

/** 命令文本：没有最近值的槽位保留 `<name>`，不让命令悄悄带上别的问法的参数。 */
function commandArgs(args: Record<string, unknown>, slots: readonly string[]): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = { ...args }
  for (const name of slots) if (!(name in out)) out[name] = `<${name}>`
  return Object.keys(out).length ? out : undefined
}

/**
 * POSIX shell 单引号字面量：`'` 必须收尾、转义、再开。
 * 直接把 `'${json}'` 拼出来的命令遇到 `O'Brien` 这种普通姓名就会引号不配对，
 * 复制到 bash/zsh 后参数整体错位。
 */
export function shellQuote(text: string): string {
  return `'${String(text).replace(/'/g, `'\\''`)}'`
}

/**
 * 命令里的一个参数值：能裸写就裸写，否则整段单引号包裹。
 * `--keywords=abc` / `--month='<month>'` / `--query='a b'`；`'` 仍然走 `'\''`，
 * 所以带撇号的值复制到 bash/zsh 也不会断。
 */
function shellValue(text: string): string {
  return BARE_VALUE.test(text) ? text : shellQuote(text)
}

/** 裸写安全的值：没有空白、没有 shell 元字符（含 PowerShell 的 `$`）。 */
const BARE_VALUE = /^[\p{L}\p{N}_@%+=:,./-]+$/u

function flagOf(key: string, value: unknown): string | null {
  if (typeof value === 'string') return `--${key}=${shellValue(value)}`
  if (typeof value === 'number' && Number.isFinite(value)) return `--${key}=${value}`
  if (typeof value === 'boolean') return `--${key}=${value}`
  if (value === null || value === undefined) return null
  // 对象/数组：CLI 对 `{`/`[` 开头的值会做 JSON 解析。
  return `--${key}=${shellQuote(JSON.stringify(value))}`
}

/**
 * 复制用的命令必须是 `webcli call <tool> --key=value …`：CLI 只认 flag 形态与 `--args`，
 * 把参数当成裸 JSON 位置参数会被 `Unexpected positional argument` 直接拒掉。
 */
function commandOf(tool: string, args: Record<string, unknown> | undefined): string {
  const flags = args
    ? Object.entries(args).map(([key, value]) => flagOf(key, value)).filter((flag): flag is string => !!flag)
    : []
  return flags.length ? `webcli call ${tool} ${flags.join(' ')}` : `webcli call ${tool}`
}

function hasValues(args: Record<string, unknown> | undefined): boolean {
  return !!args && Object.keys(args).length > 0
}

/** 最近一次执行留下的参数只取标量：对象/数组既展示不了，也不该出现在一行命令里。 */
function usageArgs(usage: ReadonlyMap<string, Record<string, unknown>>, tool: string): Record<string, unknown> | undefined {
  const raw = usage.get(tool)
  if (!raw) return undefined
  const values = scalars(raw)
  return hasValues(values) ? values : undefined
}

function withSiteLabels(rows: FastRouteRow[], siteLabels?: ReadonlyMap<string, string>): FastRouteRow[] {
  if (!siteLabels) return rows
  return rows.map((row) => {
    const label = siteLabels.get(row.siteName)
    return label ? { ...row, siteLabel: label } : row
  })
}

/** 同一工具的多条入口一律分行，只有「同层同问法同命令」的完全重复才去掉。 */
function dedupe(rows: FastRouteRow[]): FastRouteRow[] {
  const seen = new Set<string>()
  const out: FastRouteRow[] = []
  for (const row of rows) {
    const key = `${row.source}\u0000${row.trigger}\u0000${row.question}\u0000${row.command}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(row)
  }
  return out
}

function routeRows(input: FastRouteBuildInput): FastRouteRow[] {
  const rows: FastRouteRow[] = []
  for (const entry of input.bundle.routes?.routes ?? []) {
    if (!entry || entry.enabled === false || typeof entry.id !== 'string' || typeof entry.tool !== 'string') continue
    if (!input.routableTools.has(entry.tool)) continue
    const args = scalars(entry.args)
    const question = entry.examples?.find((item) => typeof item === 'string' && item.trim())
      || entry.title
      || entry.id
    if (!question) continue
    rows.push({
      id: `question:${entry.id}`,
      title: entry.title || question,
      siteName: adapterOf(entry.tool),
      source: 'system',
      trigger: 'question',
      question,
      command: commandOf(entry.tool, hasValues(args) ? args : undefined),
      tool: entry.tool,
      ...(hasValues(args) ? { args } : {}),
      argKind: hasValues(args) ? 'fixed' : 'none',
      readOnly: true,
    })
  }
  return rows
}

function aliasRows(input: FastRouteBuildInput): FastRouteRow[] {
  const rows: FastRouteRow[] = []
  for (const entry of input.bundle.aliases?.aliases ?? []) {
    if (!entry || entry.enabled === false || typeof entry.id !== 'string' || typeof entry.tool !== 'string') continue
    if (!input.routableTools.has(entry.tool)) continue
    const args = scalars(entry.args)
    const alias = typeof entry.alias === 'string' && entry.alias.trim() ? entry.alias.trim() : `!${entry.id}`
    rows.push({
      id: `alias:${entry.id}`,
      title: alias,
      siteName: adapterOf(entry.tool),
      source: 'system',
      trigger: 'alias',
      question: alias,
      command: commandOf(entry.tool, hasValues(args) ? args : undefined),
      tool: entry.tool,
      ...(hasValues(args) ? { args } : {}),
      argKind: hasValues(args) ? 'fixed' : 'none',
      readOnly: true,
    })
  }
  return rows
}

function shortcutRows(input: FastRouteBuildInput, usage: ReadonlyMap<string, Record<string, unknown>>): FastRouteRow[] {
  const rows: FastRouteRow[] = []
  for (const entry of input.bundle.shortcuts?.shortcuts ?? []) {
    if (!entry || entry.enabled === false || typeof entry.id !== 'string' || typeof entry.tool !== 'string') continue
    if (!input.routableTools.has(entry.tool)) continue
    const names = (entry.extract ?? []).map((rule) => rule?.arg).filter((arg): arg is string => typeof arg === 'string' && !!arg)
    const real = usageArgs(usage, entry.tool)
    // Only the extracted slots may take a value from the last execution; configured fixed
    // args stay exactly as written, so two shortcuts on one tool keep their own meaning.
    const args = routeArgs(scalars(entry.args), names, real)
    const question = entry.examples?.find((item) => typeof item === 'string' && item.trim()) || entry.id
    const slots: FastRouteSlot[] = names.map((name) => ({ name, sample: valueText(args[name]) }))
    const template = names.length ? templateArgs(args, names) : undefined
    rows.push({
      id: `shortcut:${entry.id}`,
      title: question,
      siteName: adapterOf(entry.tool),
      source: 'system',
      trigger: 'shortcut',
      question,
      command: commandOf(entry.tool, commandArgs(args, names)),
      tool: entry.tool,
      ...(hasValues(args) ? { args } : {}),
      argKind: names.length ? 'slot' : hasValues(args) ? 'fixed' : 'none',
      ...(slots.length ? { slots } : {}),
      ...(template ? { argsTemplate: JSON.stringify(template), commandTemplate: commandOf(entry.tool, template) } : {}),
      readOnly: true,
    })
  }
  return rows
}

function valueText(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : ''
}

function patternRows(input: FastRouteBuildInput, usage: ReadonlyMap<string, Record<string, unknown>>): FastRouteRow[] {
  const rows: FastRouteRow[] = []
  for (const [tool, config] of Object.entries(input.bundle.patterns?.configs ?? {})) {
    if (!config || typeof config !== 'object' || (config as PatternConfigEntry).enabled === false) continue
    if (!input.routableTools.has(tool)) continue
    const entry = config as PatternConfigEntry
    const templates = (entry.patterns ?? [])
      .filter((rule) => rule?.type === 'template' && typeof rule.expression === 'string' && !!rule.expression.trim())
      .map((rule) => String(rule.expression))
    const names = Array.from(new Set([
      ...slotNamesOf(templates),
      ...(entry.arg_extractors ?? []).map((rule) => rule?.arg).filter((arg): arg is string => typeof arg === 'string' && !!arg),
    ]))
    const real = usageArgs(usage, tool)
    const defaults = scalars(entry.default_args)
    const args = routeArgs(defaults, names, real)
    const example = (entry.patterns ?? [])
      .flatMap((rule) => (Array.isArray(rule?.examples) ? rule.examples : []))
      .find((item) => typeof item === 'string' && item.trim())
    const question = templates.length
      ? renderTemplate(templates[0], args)
      : example || tool
    const slots: FastRouteSlot[] = names.map((name) => ({ name, sample: valueText(args[name]) }))
    const template = names.length ? templateArgs(args, names) : undefined
    rows.push({
      id: `pattern:${tool}`,
      title: question,
      siteName: adapterOf(tool),
      source: 'system',
      trigger: 'pattern',
      question,
      command: commandOf(tool, commandArgs(args, names)),
      tool,
      ...(hasValues(args) ? { args } : {}),
      argKind: names.length ? 'slot' : hasValues(args) ? 'fixed' : 'none',
      ...(slots.length ? { slots } : {}),
      ...(template ? { argsTemplate: JSON.stringify(template), commandTemplate: commandOf(tool, template) } : {}),
      readOnly: true,
    })
  }
  return rows
}

/**
 * 场景路由：编译产物里的 `tool` 可能是相对名（`top`），必须补回 adapter 前缀才能和
 * 路由面 / 最近执行参数对上；问法优先用 manifest 编译进来的 `promptTemplates`，
 * 没有模板才退回 scenarioId（那时候它只是个标识，不是一句话）。
 */
function scenarioRows(input: FastRouteBuildInput, usage: ReadonlyMap<string, Record<string, unknown>>): FastRouteRow[] {
  const rows: FastRouteRow[] = []
  for (const route of input.scenarioRoutes ?? []) {
    if (!route || route.enabled === false || route.optout || typeof route.tool !== 'string' || !route.tool) continue
    const tool = route.tool.includes('.') ? route.tool : `${route.adapter}.${route.tool}`
    if (!input.routableTools.has(tool)) continue
    const specs = route.args && typeof route.args === 'object' ? route.args : {}
    const real = usageArgs(usage, tool)
    const staticArgs: Record<string, unknown> = {}
    const slotKeys: { key: string; name: string }[] = []
    const slotValues: Record<string, unknown> = {}
    const template: Record<string, unknown> = {}
    for (const [key, spec] of Object.entries(specs)) {
      if (!spec || typeof spec !== 'object') continue
      const slot = typeof spec.slot === 'string' && spec.slot ? spec.slot : null
      if (slot) {
        template[key] = `<${slot}>`
        slotKeys.push({ key, name: slot })
        if (real?.[key] !== undefined) slotValues[slot] = real[key]
      } else if (spec.const !== undefined) {
        staticArgs[key] = spec.const
        template[key] = spec.const
      }
    }
    // Static consts stay as configured; only declared slots take the last execution value.
    const args: Record<string, unknown> = { ...staticArgs }
    for (const { key } of slotKeys) if (real?.[key] !== undefined) args[key] = real[key]
    const commandValues = { ...args }
    for (const { key } of slotKeys) if (!(key in commandValues)) commandValues[key] = template[key]
    const templates = Array.isArray(route.promptTemplates) ? route.promptTemplates.filter((item) => typeof item === 'string' && item.trim()) : []
    const question = templates.length ? renderAnyTemplate(templates[0], { ...staticArgs, ...slotValues }) : route.scenarioId
    const templateArgsValue = Object.keys(template).length ? template : undefined
    const slots: FastRouteSlot[] = slotKeys.map(({ key, name }) => ({ name, sample: valueText(args[key]) }))
    rows.push({
      id: `scenario:${route.adapter}:${route.scenarioId}`,
      title: question,
      siteName: route.adapter,
      source: 'system',
      trigger: 'scenario',
      question,
      command: commandOf(tool, hasValues(commandValues) ? commandValues : undefined),
      tool,
      ...(hasValues(args) ? { args } : {}),
      argKind: slots.length ? 'slot' : hasValues(args) ? 'fixed' : 'none',
      ...(slots.length ? { slots } : {}),
      ...(templateArgsValue ? {
        argsTemplate: JSON.stringify(templateArgsValue),
        commandTemplate: commandOf(tool, templateArgsValue),
      } : {}),
      readOnly: true,
    })
  }
  return rows
}

function localRows(input: FastRouteBuildInput): FastRouteRow[] {
  const rows: FastRouteRow[] = []
  for (const item of input.local ?? []) {
    const route = item?.route
    if (!route || typeof route.tool !== 'string' || typeof route.id !== 'string') continue
    const args = scalars(route.args)
    rows.push({
      id: `local:${route.id}`,
      title: route.question,
      siteName: adapterOf(route.tool),
      source: 'local',
      trigger: 'local',
      question: route.question,
      command: commandOf(route.tool, hasValues(args) ? args : undefined),
      tool: route.tool,
      ...(hasValues(args) ? { args } : {}),
      argKind: hasValues(args) ? 'fixed' : 'none',
      readOnly: true,
      status: item.status,
      reason: item.reason,
      localRouteId: route.id,
      ...(typeof input.localRevision === 'number' ? { revision: input.localRevision } : {}),
    })
  }
  return rows
}

/**
 * 行的顺序即前端分组后的行顺序：本地 → 配置路由 → 别名 → 短路 → 提示词模板 → 场景。
 * 站点分组由前端按 `siteName` 做，前端不再二次排序。
 */
export function buildFastRouteRows(input: FastRouteBuildInput): FastRouteRow[] {
  const usage = input.usage ?? new Map<string, Record<string, unknown>>()
  const rows = [
    ...localRows(input),
    ...routeRows(input),
    ...aliasRows(input),
    ...shortcutRows(input, usage),
    ...patternRows(input, usage),
    ...scenarioRows(input, usage),
  ]
  return withSiteLabels(dedupe(rows), input.siteLabels)
}
