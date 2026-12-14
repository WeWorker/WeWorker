const shellLanguages = new Set(['bash', 'sh', 'shell', 'shell-session', 'zsh', 'fish', 'powershell', 'pwsh', 'ps1', 'cmd', 'bat', 'batch'])

export function isShellLanguage(language) {
  return shellLanguages.has(language?.toLowerCase())
}

export function inlineCodeKind(text) {
  const value = text.trim()
  if (/^(?:[a-z]:[\\/]|\\\\[^\\/\s]+[\\/]|\.{1,2}[\\/]|~[\\/])[^\r\n]*$/i.test(value) || /^\/(?:[^\s/]+\/)+[^\r\n]*$/.test(value)) return 'path'
  if (/^(?:Get|Set|New|Remove|Select|Test|Copy|Move|Write|Read|Invoke|Start|Stop|Export|Import)-[a-z]+(?:\s|$)/i.test(value) || /^(?:git|npm|npx|pnpm|yarn|uv|pip|docker|ls|cd|pwd|cat|mkdir|curl|grep|rg|node|python)\s+\S/.test(value)) return 'command'
  if (/^(?:[^\s/\\:]+)?\.[a-z][a-z0-9]{0,11}$/i.test(value)) return 'file'
  return 'literal'
}

// Presentation metadata only. Inline code keeps its original text and behavior.
export function remarkChatMarkdown() {
  return tree => {
    function visit(node) {
      if (node.type === 'inlineCode') {
        node.data ??= {}
        node.data.hProperties = { ...node.data.hProperties, 'data-inline-kind': inlineCodeKind(node.value) }
      }
      if (node.type === 'blockquote') {
        const paragraph = node.children[0]
        const start = paragraph?.type === 'paragraph' && paragraph.children[0]
        const marker = start?.type === 'text' && /^\[!(NOTE|WARNING)\](?:\n|$)/.exec(start.value)
        const markerOnOwnLine = marker && (marker[0].endsWith('\n') || paragraph.children.length === 1)
        if (markerOnOwnLine) {
          node.data ??= {}
          node.data.hProperties = { ...node.data.hProperties, 'data-callout': marker[1].toLowerCase() }
          start.value = start.value.slice(marker[0].length)
          if (paragraph.children.length === 1 && !start.value) node.children.shift()
        }
      }
      node.children?.forEach(visit)
    }
    visit(tree)
  }
}
