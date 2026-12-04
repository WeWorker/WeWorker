// The publish invoke returns the receipt; the separate confirmation invoke only
// acknowledges a decision. Either can settle first, but neither alone is success.
const CANCELED = '已取消发布。'
const LOST = '发布确认未被接受。请检查 AdapterHub 中的版本后重新选择 Adapter。'

export class ConfirmationError extends Error {}

export async function publishConfirmedHubPreview(api, preview, signal, showReview, showPhase) {
  if (['publishAdapterHubWithSession', 'cancelAdapterHubSessionPublish', 'onAdapterHubPublishConfirmation',
    'respondAdapterHubPublishConfirmation'].some(method => typeof api?.[method] !== 'function')) {
    throw new ConfirmationError('当前桌面版本不支持发布确认。请更新 WeWorker 后重试。')
  }
  signal.throwIfAborted()
  const id = preview.upload_id
  let active = true, started = false, challenge, decision, ack, unsubscribe
  let interrupt
  const interrupted = new Promise((_, reject) => { interrupt = reject })
  const cancelSession = async () => {
    try { await api.cancelAdapterHubSessionPublish(id) } catch { /* best effort */ }
  }
  const refuse = async confirmationId => {
    try { await api.respondAdapterHubPublishConfirmation(id, confirmationId, false) } catch { /* best effort */ }
  }
  function abort() {
    if (challenge && decision === undefined) void refuse(challenge.confirmationId)
    if (started) void cancelSession()
    interrupt(signal.reason)
  }
  function receive(data) {
    // A different upload is not ours to answer. Never replace a live challenge
    // with a replay, including while the response invoke is still in flight.
    if (!active || !started || signal.aborted || data?.uploadId !== id || challenge) return
    if (typeof data.confirmationId !== 'string' || !data.confirmationId.trim() ||
        data.name !== preview.name || data.version !== preview.version ||
        typeof data.userid !== 'string' || !data.userid.trim() || data.userid.length > 160 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(data.userid)) {
      active = false
      void cancelSession()
      interrupt(new ConfirmationError('发布信息与预览不符。请重新选择 Adapter。'))
      return
    }
    challenge = data
    showReview({ userid: data.userid, name: data.name, version: data.version, respond })
  }
  function respond(approved) {
    if (!active || signal.aborted || !challenge || decision !== undefined) return
    decision = approved
    showPhase(approved ? 'approving' : 'declining')
    ack = (async () => {
      let accepted = false
      try { accepted = await api.respondAdapterHubPublishConfirmation(id, challenge.confirmationId, approved) } catch { /* no ack */ }
      if (!active || signal.aborted) return false
      if (accepted !== true) {
        void cancelSession()
        interrupt(new ConfirmationError(LOST))
        return false
      }
      if (approved) showPhase('uploading')
      else interrupt(new ConfirmationError('已取消发布。如需发布，请重新选择 Adapter。'))
      return true
    })()
  }
  signal.addEventListener('abort', abort, { once: true })
  try {
    unsubscribe = api.onAdapterHubPublishConfirmation(receive)
    if (typeof unsubscribe !== 'function') throw new ConfirmationError('无法接收发布确认。请更新 WeWorker 后重试。')
    started = true
    const publish = async () => {
      let uploaded
      try { uploaded = await api.publishAdapterHubWithSession(id) } catch (failure) {
        // In particular, a declined publish can be canceled before its ack arrives.
        if (ack) await ack
        throw failure
      }
      if (decision !== true || !await ack || uploaded?.name !== preview.name || uploaded.version !== preview.version ||
          uploaded.userid !== challenge.userid) throw new Error('Invalid Passport receipt')
      return uploaded
    }
    return await Promise.race([interrupted, publish()])
  } catch (failure) {
    if (failure?.message?.endsWith(CANCELED)) throw new ConfirmationError('已取消发布。如需发布，请重新选择 Adapter。')
    throw failure
  } finally {
    active = false
    signal.removeEventListener('abort', abort)
    if (typeof unsubscribe === 'function') unsubscribe()
  }
}
