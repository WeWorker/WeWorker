// The publish invoke returns the receipt; the separate confirmation invoke only
// acknowledges a decision. Either can settle first, but neither alone is success.
const CANCELED = '已取消发布。'
const LOST = '发布确认未被接受。请检查 AdapterHub 中的版本后重新选择 Adapter。'
const publishErrors = new Map([
  ['VERSION_CONFLICT', 'AdapterHub 已有相同版本，但包内容不同。请核对原包；如需发布修改，请递增版本号。'],
  ['DOWNGRADE_BLOCKED', 'AdapterHub 已有更新版本，不允许降级。请检查版本号。'],
  ['LOGIN_REQUIRED', 'AdapterHub 登录已失效，请重新登录后再选择 Adapter。'],
  ['FORBIDDEN', '当前账号没有发布此 Adapter 的权限，请联系归属人或管理员。'],
  ['UNSUPPORTED_ICON', '当前 AdapterHub 不支持包根目录的图标（icon.png 或 icon.svg）。请使用兼容包或联系管理员升级。'],
  ['UNSUPPORTED_GUIDANCE', '当前 AdapterHub 不支持包根目录的 guidance.md。请使用兼容包或联系管理员升级。'],
  ['INVALID_PACKAGE', 'AdapterHub 拒绝了此包，请检查包结构及兼容性。'],
  ['PREFLIGHT_FAILED', '发布预检未通过，未上传文件。请检查账号权限及版本后重新选择 Adapter。'],
  ['NOT_SENT', '未能完成发布准备，未上传文件。请检查网络并重新选择 Adapter。'],
])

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
      try {
        uploaded = await api.publishAdapterHubWithSession(id)
        if (uploaded?.ok === false) {
          const message = publishErrors.get(uploaded.code)
          if (message) throw new ConfirmationError(message)
          throw new Error('Unknown Passport failure')
        }
      } catch (failure) {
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
