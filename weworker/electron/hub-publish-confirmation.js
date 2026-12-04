import { randomUUID } from 'node:crypto'

const channel = 'adapter-hub:publish-confirmation'

// Only the application's own top-level document may receive or answer a prompt.
// A hash change does not make another document trusted; navigation still cancels
// the in-flight publish in hub-passport, including during the final /me recheck.
export function createHubPublishConfirmation({ getWindow, rendererURL, timeoutMs = 2 * 60_000 }) {
  let pending = null
  const documentURL = raw => {
    const url = new URL(raw)
    url.hash = ''
    return url.href
  }
  const expectedURL = documentURL(rendererURL)
  function currentFrame() {
    try {
      const window = getWindow()
      if (!window || window.isDestroyed()) return null
      const contents = window.webContents
      if (contents.isDestroyed() || contents.isLoadingMainFrame()) return null
      const frame = contents.mainFrame
      return frame && !frame.detached && documentURL(frame.url) === expectedURL ? frame : null
    } catch { return null } // A WebFrameMain may already be disposed.
  }
  function accepts(event) {
    const frame = currentFrame()
    return !!frame && event.sender === getWindow().webContents && event.senderFrame === frame
  }

  function confirm({ userid }, { name, version }, signal, uploadId) {
    const frame = currentFrame()
    if (!frame || pending || signal.aborted) return false
    const confirmationId = randomUUID()
    return new Promise(resolve => {
      const finish = approved => {
        pending = null
        clearTimeout(timer)
        signal.removeEventListener('abort', deny)
        resolve(approved)
      }
      const deny = () => finish(false)
      const timer = setTimeout(deny, timeoutMs)
      pending = { uploadId, confirmationId, frame, finish }
      signal.addEventListener('abort', deny, { once: true })
      try { frame.send(channel, { uploadId, confirmationId, userid, name, version }) } catch { deny() }
    })
  }

  function respond(event, uploadId, confirmationId, approved) {
    if (!pending || pending.uploadId !== uploadId || pending.confirmationId !== confirmationId ||
        typeof approved !== 'boolean' || !accepts(event) || event.senderFrame !== pending.frame) return false
    pending.finish(approved) // Consume synchronously, before resuming the publish.
    return true
  }
  return { accepts, confirm, respond }
}
