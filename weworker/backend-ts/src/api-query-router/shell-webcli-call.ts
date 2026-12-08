/**
 * 从一次 Shell 工具调用里认出「这条命令就是一次 webcli 只读查询」。
 *
 * 为什么需要它：桌面回合里 Agent 经常用 Shell 执行 `webcli call <tool> …`，而不是结构化
 * `weworker_read_query`。这类执行没有后端签发的回执，但它仍然是「一次真实发生过的查询」。
 * 本模块只做一件事：**严格**判断命令是不是一次没有 shell 拼接/重定向/变量展开的 `webcli call`，
 * 并取出工具名与 JSON 参数。
 *
 * 边界（宁可少认，也不要认错）：
 *   - 只接受 `webcli` / `webcli.cmd` / `webcli.exe` 作为第一个 token；
 *   - 拒绝 `&&` `||` `;` `|` `>` `<` `&` 反引号、`$(`、未加引号的 `$`（变量展开）、子 shell；
 *   - 参数接受 CLI 自己的三种形态：`--key=value`、`--args '<json>'`、一个裸 JSON 对象 token；
 *     `--args-file` 要读文件，一律拒绝；其它位置只允许不影响查询目标的输出类开关；
 *   - 工具名必须带 `.`，最终是否只读/可直调由调用方用 catalog 复核。
 *
 * 取出的东西**不是执行凭证**：它只用来发起一条候选，真正启用前仍要跑一次服务端只读测试
 * 并经过用户确认。`shellQuerySucceeded` 只做「明显失败」的排除，不负责业务语义。
 */

export type ShellWebcliCall = { tool: string; args: Record<string, unknown> }

const BINARIES = new Set(['webcli', 'webcli.cmd', 'webcli.exe'])
const TOOL = /^[A-Za-z0-9][A-Za-z0-9._-]{2,199}$/
const OUTPUT_FLAGS = new Set(['--output-format', '--output'])
const BOOLEAN_FLAGS = new Set(['--verbose', '-v'])
/** `--key=value`：key 就是工具参数名，这是 webcli 对 Agent 声明的官方调用形态。 */
const FLAG = /^--([A-Za-z_][A-Za-z0-9_-]{0,63})=([\s\S]*)$/

/** 与 webcli 的 `inferType` 一致：JSON 字面量与布尔取类型，其余都是字符串。 */
function inferType(value: string): unknown {
  const trimmed = value.trim()
  const first = trimmed[0]
  const last = trimmed[trimmed.length - 1]
  if ((first === '{' && last === '}') || (first === '[' && last === ']')) {
    try { return JSON.parse(trimmed) } catch { /* 非法字面量按字符串处理 */ }
  }
  if (value === 'true') return true
  if (value === 'false') return false
  return value
}

/** 按空白切分并去掉引号；任何未加引号的 shell 元字符都让整条命令不可信。 */
function tokenize(command: string): string[] | null {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (const char of command) {
    if (quote) {
      if (char === quote) { quote = null; continue }
      if (quote === '"' && char === '$') return null
      current += char
      continue
    }
    if (char === '"' || char === "'") { quote = char; continue }
    if (/\s/u.test(char)) {
      if (current) { tokens.push(current); current = '' }
      continue
    }
    if ('`|;&<>()'.includes(char) || char === '$') return null
    current += char
  }
  if (quote) return null
  if (current) tokens.push(current)
  return tokens
}

export function parseShellWebcliCall(command: unknown): ShellWebcliCall | null {
  if (typeof command !== 'string') return null
  const text = command.trim()
  if (!text || text.length > 2000 || text.includes('\n')) return null
  const tokens = tokenize(text)
  if (!tokens || tokens.length < 3) return null
  const [binary, verb, tool, ...rest] = tokens
  if (!BINARIES.has(binary.toLowerCase())) return null
  if (verb.toLowerCase() !== 'call') return null
  if (!TOOL.test(tool) || !tool.includes('.')) return null

  let structured: Record<string, unknown> | null = null
  const flags: Record<string, unknown> = {}
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]
    if (token.startsWith('{')) {
      if (structured) return null
      try {
        const parsed: unknown = JSON.parse(token)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
        structured = parsed as Record<string, unknown>
      } catch { return null }
      continue
    }
    if (!token.startsWith('-')) return null
    const [flag, inline] = token.split('=', 2)
    if (OUTPUT_FLAGS.has(flag)) {
      if (inline !== undefined) continue
      const value = rest[index + 1]
      if (value === undefined || value.startsWith('-')) return null
      index += 1
      continue
    }
    if (BOOLEAN_FLAGS.has(flag) && inline === undefined) continue
    // `--args '<json>'` 是唯一的结构化入口；`--args-file` 会在调用时读文件，绝不回放成路由。
    if (flag === '--args') {
      if (structured) return null
      const value = inline !== undefined ? inline : rest[index + 1]
      if (value === undefined) return null
      if (inline === undefined) index += 1
      let parsed: unknown
      try { parsed = JSON.parse(value) } catch { return null }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      structured = parsed as Record<string, unknown>
      continue
    }
    if (flag === '--args-file') return null
    // `--key=value`：同名参数 CLI 会聚合成数组，这里不猜，直接放弃这条候选。
    const match = FLAG.exec(token)
    if (!match) return null
    const [, key, value] = match
    if (Object.hasOwn(flags, key) || Object.hasOwn(structured ?? {}, key)) return null
    flags[key] = inferType(value)
  }
  const args: Record<string, unknown> = { ...flags }
  for (const [key, value] of Object.entries(structured ?? {})) {
    if (Object.hasOwn(args, key)) return null
    args[key] = value
  }
  return { tool, args }
}

/**
 * CLI 只推断布尔和 JSON 字面量，数字参数到后端还是字符串（`--pageSize=100` 得到 `"100"`）。
 * 候选要通过服务端的 schema 校验，这里按工具声明的类型把**类型完全对得上**的值补齐；
 * 对不上的一律原样保留，交给校验拒绝，不猜任何值。
 */
export function conformShellArgs(args: Record<string, unknown>, parameters: unknown): Record<string, unknown> {
  const properties = parameters && typeof parameters === 'object' && !Array.isArray(parameters)
    ? (parameters as Record<string, unknown>).properties
    : undefined
  const specs = properties && typeof properties === 'object' && !Array.isArray(properties)
    ? properties as Record<string, unknown>
    : {}
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    const spec = specs[key]
    const type = spec && typeof spec === 'object' && !Array.isArray(spec)
      ? (spec as Record<string, unknown>).type
      : undefined
    const text = typeof value === 'string' ? value.trim() : ''
    if (typeof value === 'string' && type === 'integer' && /^-?\d{1,15}$/.test(text)) {
      const numeric = Number(text)
      out[key] = Number.isSafeInteger(numeric) ? numeric : value
      continue
    }
    if (typeof value === 'string' && type === 'number' && /^-?\d{1,15}(?:\.\d{1,15})?$/.test(text)) {
      const numeric = Number(text)
      out[key] = Number.isFinite(numeric) ? numeric : value
      continue
    }
    if (typeof value === 'string' && type === 'boolean' && (value === 'true' || value === 'false')) {
      out[key] = value === 'true'
      continue
    }
    out[key] = value
  }
  return out
}

/**
 * webcli 把「Adapter 有更新」这类提示写到 **stderr**，而桌面 Shell 会把 stderr 合进结果字符串，
 * 于是业务 JSON 前面多了几行 `[webcli] adapter …`。只剥掉这种 CLI 自己的提示行（`[名字] …`），
 * 其余噪声一律不认——宁可少认，也不要把半截输出当查询成功。
 */
const CLI_NOTICE = /^\[[A-Za-z][A-Za-z0-9_-]*\][^\n]*$/u

function payloadOf(text: string): unknown | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { return JSON.parse(trimmed) } catch { /* 提示行在前，继续往下剥 */ }
  }
  const lines = trimmed.split(/\r?\n/)
  let index = 0
  while (index < lines.length && (lines[index]!.trim() === '' || CLI_NOTICE.test(lines[index]!.trim()))) index += 1
  if (index === 0 || index >= lines.length) return null
  const rest = lines.slice(index).join('\n').trim()
  if (!rest.startsWith('{') && !rest.startsWith('[')) return null
  try { return JSON.parse(rest) } catch { return null }
}

/**
 * 仅排除「明显失败」：非 JSON 文本、`error` 非空、`ok/success === false`、`code` 不是 200。
 * 兼容 WeWorker Shell 的 `{output, exitCode}` 信封与 MCP 的 `{content:[{text}]}` 形态。
 * 不判断业务含义，也不替调用方推断结果结构。
 */
export function shellQuerySucceeded(result: unknown, depth = 0): boolean {
  if (depth > 3) return false
  let value = result
  if (typeof value === 'string') {
    const parsed = payloadOf(value)
    if (parsed === null) return false
    value = parsed
  }
  if (Array.isArray(value)) return value.length > 0
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  if (typeof record.exitCode === 'number' && record.exitCode !== 0) return false
  // WeWorker Shell envelope: the business output is nested.
  if (typeof record.output === 'string') return shellQuerySucceeded(record.output, depth + 1)
  // MCP content envelope.
  if (Array.isArray(record.content)) {
    const text = record.content
      .map(item => (item && typeof item === 'object' ? (item as Record<string, unknown>).text : undefined))
      .filter((item): item is string => typeof item === 'string')
      .join('')
    return shellQuerySucceeded(text, depth + 1)
  }
  if (record.error != null && record.error !== false) return false
  if (record.ok === false || record.success === false) return false
  if ('code' in record && record.code !== 200 && record.code !== '200') return false
  return true
}
