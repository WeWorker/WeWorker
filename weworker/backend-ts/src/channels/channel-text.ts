/**
 * IM 渠道的展示后处理：声明式 `action` 列是桌面端的按钮语义（`weworker-action://send`），
 * 企微/QQ/飞书/微信等纯文本渠道无法点击。列表发送前去掉这类列，保留其他列（含序号），
 * 渠道用户用「查看第N条」继续追问。
 */
function splitCells(line: string): string[] {
  const trimmed = line.trim()
  const body = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed
  const inner = body.endsWith('|') ? body.slice(0, -1) : body
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < inner.length; i += 1) {
    const char = inner[i]
    if (char === '\\' && inner[i + 1] === '|') {
      current += '\\|'
      i += 1
    } else if (char === '|') {
      cells.push(current)
      current = ''
    } else {
      current += char
    }
  }
  cells.push(current)
  return cells
}

function joinCells(cells: readonly string[]): string {
  return `| ${cells.map(cell => cell.trim()).join(' | ')} |`
}

export function stripChannelActionColumns(text: string): string {
  const lines = String(text ?? '').split('\n')
  const output: string[] = []
  let inFence = false
  for (let index = 0; index < lines.length;) {
    const line = lines[index]
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence
      output.push(line)
      index += 1
      continue
    }
    if (inFence || !line.trimStart().startsWith('|')) {
      output.push(line)
      index += 1
      continue
    }
    const start = index
    while (index < lines.length && lines[index].trimStart().startsWith('|')) index += 1
    const block = lines.slice(start, index)
    const parsed = block.map(splitCells)
    const actionColumns = new Set<number>()
    for (const cells of parsed) {
      cells.forEach((cell, column) => {
        if (cell.includes('weworker-action://send?')) actionColumns.add(column)
      })
    }
    if (!actionColumns.size) output.push(...block)
    else output.push(...parsed.map(cells => joinCells(cells.filter((_, column) => !actionColumns.has(column)))))
  }
  return output.join('\n')
}
