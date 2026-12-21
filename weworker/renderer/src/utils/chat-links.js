import { showAlert } from '../store/dialog.js'
import { requestDrawerNavigation } from './drawer-request.js'

// A page of one of the application's own sites opens in the built-in browser
// of this conversation, where it can use the website connection; every other
// link goes to the default browser.
async function opensInDrawer(url) {
  const drawer = window.electronAPI?.browserDrawer
  if (typeof drawer !== 'function' || !/^https?:$/.test(url.protocol)) return false
  const hosts = await drawer({ action: 'sites' }).catch(() => null)
  return Array.isArray(hosts) && hosts.includes(url.hostname)
}

export async function handleChatLinkClick(event) {
  if (event.button != null && event.button !== 0 && event.button !== 1) return
  const href = event.currentTarget.getAttribute('href')
  if (href?.startsWith('#')) return

  let url
  try {
    url = new URL(href)
  } catch {
    event.preventDefault()
    return
  }
  if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) {
    event.preventDefault()
    return
  }

  if (typeof window.electronAPI?.openExternal !== 'function') return
  // Cancel navigation synchronously, before waiting for the main process.
  event.preventDefault()
  try {
    if (await opensInDrawer(url)) requestDrawerNavigation(url.href)
    else await window.electronAPI.openExternal(href)
  } catch {
    void showAlert('无法打开默认浏览器，请稍后重试。')
  }
}
