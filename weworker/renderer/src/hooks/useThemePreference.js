import { useSyncExternalStore } from 'react'

const key = 'theme' // Existing light/dark choices remain explicit preferences.
const mediaQuery = '(prefers-color-scheme: dark)'
const changeEvent = 'weworker-theme-preference-change'
let volatilePreference

function getPreference() {
  let value = volatilePreference
  if (!value) {
    try { value = window.localStorage.getItem(key) } catch { /* No storage available. */ }
  }
  return value === 'light' || value === 'dark' ? value : 'system'
}

function setPreference(value) {
  if (!['system', 'light', 'dark'].includes(value)) return
  try {
    window.localStorage.setItem(key, value)
    volatilePreference = undefined
  } catch { volatilePreference = value }
  window.dispatchEvent(new window.Event(changeEvent))
}

function subscribePreference(notify) {
  const onStorage = event => { if (event.key === key || event.key === null) notify() }
  window.addEventListener(changeEvent, notify)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(changeEvent, notify)
    window.removeEventListener('storage', onStorage)
  }
}

function systemTheme() {
  return window.matchMedia?.(mediaQuery).matches ? 'dark' : 'light'
}

function subscribeSystem(notify) {
  const media = window.matchMedia?.(mediaQuery)
  media?.addEventListener('change', notify)
  return () => media?.removeEventListener('change', notify)
}

const noSubscription = () => () => {}
const light = () => 'light'

export function initialTheme() {
  const mode = getPreference()
  return mode === 'system' ? systemTheme() : mode
}

export function applyTheme(theme) {
  document.documentElement.classList.toggle('dark', theme === 'dark')
  document.documentElement.classList.toggle('light', theme === 'light')
}

export function useThemePreference() {
  const preference = useSyncExternalStore(subscribePreference, getPreference, () => 'system')
  const system = useSyncExternalStore(preference === 'system' ? subscribeSystem : noSubscription, preference === 'system' ? systemTheme : light, light)
  return { preference, setPreference, theme: preference === 'system' ? system : preference }
}
