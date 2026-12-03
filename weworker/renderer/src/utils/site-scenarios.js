/**
 * Site scenarios — consumed from GET /sites `scenarios` field (backend-resolved).
 */

import { formatPromptForFill } from './prompt-var-display.js'

/**
 * Normalize API scenario payload for UI (snake_case → camelCase).
 * @param {{ scenarios?: Array<object>, promptVarDisplay?: object }} site
 */
export function normalizeSiteScenarios(site) {
  const list = site.scenarios
  if (!Array.isArray(list) || list.length === 0) return []
  return list.map((sc) => ({
    id: sc.id,
    title: sc.title,
    summary: sc.summary,
    steps: sc.steps,
    prompts: Array.isArray(sc.prompts) ? sc.prompts : [],
    updatedAt: sc.updated_at || '',
    source: sc.source || 'registry',
  }))
}

/**
 * Text to put in the chat input when user picks a scenario.
 */
export function getScenarioPromptText(site, scenario) {
  const varDisplay = site.promptVarDisplay || {}
  const prompt = scenario.prompts?.find((item) => item?.text?.trim())
  if (prompt?.text?.trim()) {
    return formatPromptForFill(prompt.text, varDisplay)
  }
  return scenario.summary?.trim() || scenario.title?.trim() || ''
}

/**
 * Sites to show for a search query, and the expanded site when it still matches.
 * An expanded site that no longer matches the query is dropped, so a new query
 * is never answered with the site that was open before it.
 * @param {Array<object>} sites
 * @param {string} query
 * @param {string|null} focusedId id of the expanded site, if any
 */
export function getVisibleSites(sites, query, focusedId) {
  const q = query.trim().toLowerCase()
  const filtered = !q
    ? sites
    : sites.filter((site) => {
        if (site.name.toLowerCase().includes(q)) return true
        if (site.description?.toLowerCase().includes(q)) return true
        return normalizeSiteScenarios(site).some(
          (sc) => sc.title.toLowerCase().includes(q) || sc.summary.toLowerCase().includes(q),
        )
      })
  const focusedSite = focusedId ? filtered.find((site) => site.id === focusedId) || null : null
  return { filtered, focusedSite, visibleSites: focusedSite ? [focusedSite] : filtered }
}
