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
 *   - 参数只接受一个 JSON 对象 token；其余位置只允许不影响查询目标的输出类开关；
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

  let args: Record<string, unknown> | null = null
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]
    if (token.startsWith('{')) {
      if (args) return null
      try {
        const parsed: unknown = JSON.parse(token)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
        args = parsed as Record<string, unknown>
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
    return null
  }
  return { tool, args: args ?? {} }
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
    const text = value.trim()
    if (!text || (!text.startsWith('{') && !text.startsWith('['))) return false
    try { value = JSON.parse(text) } catch { return false }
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
