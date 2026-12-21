// Asks the built-in browser of the conversation to open a page. The drawer of
// the workspace listens; where there is none, the request has nowhere to go.
const listeners = new Set()

export function requestDrawerNavigation(url) {
  for (const listener of listeners) listener(url)
}

export function onDrawerNavigation(listener) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
