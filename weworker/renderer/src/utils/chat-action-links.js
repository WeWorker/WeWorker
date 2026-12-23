/**
 * 声明式渲染 `action` 列产出的动作链接（`weworker-action://send?text=...`）。
 *
 * 点击后只把 text 作为一条普通用户消息发回聊天，不直接调用工具；是否执行、执行什么
 * 仍由后端路由和权限决定。只认这一种固定形态，其余自定义 scheme 继续按外链白名单拒绝。
 */
export const CHAT_ACTION_SCHEME = 'weworker-action:'
const MAX_ACTION_TEXT_CHARS = 2000

/** href → 可执行的聊天动作；不合法（scheme/动作/长度）返回 null。 */
export function chatActionFromHref(href) {
  if (typeof href !== 'string' || !href) return null
  let url
  try {
    url = new URL(href)
  } catch {
    return null
  }
  if (url.protocol !== CHAT_ACTION_SCHEME) return null
  if (url.hostname !== 'send' || url.pathname !== '' || url.hash) return null
  const text = String(url.searchParams.get('text') ?? '').trim()
  if (!text || text.length > MAX_ACTION_TEXT_CHARS) return null
  return { type: 'send', text }
}

/** react-markdown 的 urlTransform：只为动作链接保留原始 href，其余沿用默认安全过滤。 */
export function chatActionUrlTransform(href, defaultTransform) {
  return chatActionFromHref(href) ? href : defaultTransform(href)
}
