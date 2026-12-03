import { normalizeContextSnapshot } from './context-snapshot.js'

const STORAGE_KEY = 'weworker.context-usage.v1'
const MAX_SESSIONS = 200

function readEntries() {
  try {
    const entries = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? '[]')
    return Array.isArray(entries) ? entries.slice(-MAX_SESSIONS).filter(entry =>
      Array.isArray(entry) && typeof entry[0] === 'string' && entry[1]?.version === 1) : []
  } catch {
    return []
  }
}

export function loadContextUsageCache() {
  return Object.fromEntries(readEntries().flatMap(([workId, entry]) => {
    const snapshot = normalizeContextSnapshot(entry)
    if (!snapshot || !Number.isFinite(snapshot.displayed_total_tokens) || snapshot.displayed_total_tokens <= 0) return []
    return [[workId, { ...snapshot, restored: true }]]
  }))
}

export function saveContextUsage(workId, snapshot) {
  try {
    const cache = new Map(readEntries())
    cache.delete(workId)
    if (snapshot) cache.set(workId, normalizeContextSnapshot(snapshot))
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify([...cache].slice(-MAX_SESSIONS)))
  } catch {
    // Storage can be unavailable without affecting live usage display.
  }
}
