import React, { useCallback, useEffect, useRef, useState } from 'react'
import AppSwitch from '../common/AppSwitch.jsx'
import { showConfirm } from '../../store/dialog.js'
import { describeAutologin, describeLoginState } from '../../utils/site-login.js'
import AutoLoginDialog from './AutoLoginDialog.jsx'
import './site-accounts.css'

const STATE_COLORS = { ok: 'var(--success, #22c55e)', warn: 'var(--warning, #f59e0b)', pending: 'var(--text-muted)', muted: 'var(--text-muted)' }

// How the unified login row describes each state the host reports.
const DEVICE_STATES = {
  checking: ['正在检查', '正在核实本机的 OA 登录状态…'],
  active: ['已连接', '使用支持统一登录的网站时，会自动核对当前身份。'],
  expired: ['授权到期', '重新连接后即可继续查询。'],
  none: ['未连接', '在内置浏览器的官方页面核对设备指纹并确认一次，后续查询会复用授权。'],
  waiting: ['等待确认', '请在右侧核对指纹并完成授权，关闭授权页可取消。'],
  missing: ['缺少登录工具', '请联系管理员安装企业统一登录工具，然后刷新状态。'],
  update: ['版本不匹配', '请联系管理员检查登录工具版本。'],
  revoked: ['未连接', '设备授权已撤销。点击连接 OA 重新授权。'],
  disconnecting: ['正在退出', '请稍候。'],
  disabled: ['设备不可用', '请联系管理员核实设备登记状态。'],
}
const describeDevice = state => DEVICE_STATES[state] || ['暂时无法连接', '请检查网络和登录工具后刷新。']
// The states in which the page offers "连接 OA".
const CONNECTABLE = ['none', 'expired', 'revoked']

// How to get the unified login back, by the state the page shows once a
// reconnect ended without it. "连接 OA" is on the page in three states alone;
// anywhere else the notice says what the row above says and what to do.
function connectAdvice(state, name) {
  if (state === 'checking') return '正在核实 OA 统一登录状态，请稍后刷新再重新连接。'
  if (state === 'waiting') return '请先在右侧核对指纹并完成授权，再重新连接「' + name + '」。'
  if (state === 'disconnecting') return '正在退出 OA 统一登录，请稍后刷新再重新连接。'
  if (state === 'active') return 'OA 统一登录已连接，请再次点击「使用统一登录」。'
  const [label, help] = describeDevice(state)
  return 'OA 统一登录' + label + '，' + help + '之后再次点击「使用统一登录」。'
}

/** What the page says of a reconnect request. Judged on the status read once
 * the request ended: the website, its account and the unified login come from
 * that one read, never from the page as it was before, and the answer alone
 * says neither that the website is connected nor that it is still disconnected.
 * A connected answer is a connection only where the read shows the unified
 * login valid and the account the host published for that request, by the
 * reference the page already knows it by, selected now. Judged again on every
 * status the page reads later: a success a newer read no longer confirms is
 * not shown any more. */
export function reconnectOutcome({ answer, status, site, name }) {
  const unverified = '未能核实「' + name + '」的连接结果，请刷新状态后检查。'
  // The status could not be read, or a newer read replaced it: nothing is known about the website now.
  const row = status?.sites?.find(item => item.site === site)
  if (!row) return { tone: 'error', text: unverified }
  // The answer is for this website.
  const result = answer?.site === site ? answer.status : undefined
  if (result === 'connected') {
    // An account may have been published, but it is good only while the unified login is: as the page reads it now.
    const state = status.device?.state
    if (state !== 'active') return { tone: 'error', text: '未能核实「' + name + '」的连接结果：刷新后 OA 统一登录' + describeDevice(state)[0] + '，请恢复后刷新状态检查。' }
    if (!row.browserProfile) return { tone: 'error', text: '未能核实「' + name + '」的连接结果：刷新后该网站没有当前账号，请刷新状态后检查。' }
    if (answer.browserProfile === row.browserProfile && row.disconnected !== true) return { tone: 'notice', text: '已使用统一登录连接「' + name + '」。' }
    // An account chosen meanwhile is named. An answer that names no account, or another one, confirms nothing about the account selected now.
    if (typeof answer.browserProfile === 'string') return { tone: 'error', text: '「' + name + '」的账号已变化，当前为' + row.accountLabel + '，未用统一登录重新连接。' }
    return { tone: 'error', text: '未能核实「' + name + '」的连接结果：无法确认当前为' + row.accountLabel + '的账号是本次连接发布的账号，请刷新状态后检查。' }
  }
  // An account the user chose meanwhile is named, whatever the request was answered.
  if (row.browserProfile) return { tone: 'error', text: '「' + name + '」的账号已变化，当前为' + row.accountLabel + '，未用统一登录重新连接。' }
  // The website is not shown as one the user left disconnected: nothing is asserted about it.
  if (row.disconnected !== true) return { tone: 'error', text: '「' + name + '」的账号或登录状态已变化，请刷新状态后检查。' }
  // The website is shown as one the user left disconnected, with no account selected.
  // The request did not complete: the host refused it, or it failed.
  if (!answer) return { tone: 'error', text: '未能用统一登录连接「' + name + '」，该网站仍保持断开。请确认该网站没有正在进行的任务、账号未变化，然后刷新状态后重试。' }
  // The answer is for another website, or says nothing known.
  if (!['authorization', 'unverified'].includes(result)) return { tone: 'error', text: unverified }
  if (result === 'authorization') {
    const state = status.device?.state
    // "连接 OA" is on the page in three states alone; anywhere else the notice gives that state's description and what to do.
    if (CONNECTABLE.includes(state)) return { tone: 'error', text: 'OA 统一登录未连接，该网站仍保持断开。请先点击上方「连接 OA」，完成后再重新连接「' + name + '」。' }
    return { tone: 'error', text: '该网站仍保持断开。' + connectAdvice(state, name) }
  }
  return { tone: 'error', text: '未能通过统一登录连接「' + name + '」，该网站仍保持断开。请检查 OA 统一登录状态后重试，或添加账号。' }
}

function SiteAccounts({ entry, busy, change, reconnect }) {
  const accounts = entry.accounts.filter(account => account.browserProfile && account.accountLabel)
  const disabled = busy || !!entry.flow
  return (
    <details className="website-accounts" open={!entry.browserProfile || undefined}>
      <summary>{entry.name} 的账号管理</summary>
      <p className="settings-row-desc">后续任务使用当前账号。有任务进行时，请先等待任务结束或停止任务。</p>
      {accounts.map(account => (
        <div key={account.browserProfile} className="settings-row-footer">
          <span>
            {account.accountLabel} · {describeLoginState(account).text}
            {account.selected && ' · 当前账号'}
          </span>
          <div>
            {!account.selected && (
              <button data-app-button="action" type="button" className="settings-btn settings-btn-secondary"
                aria-label={'切换到 ' + account.accountLabel} disabled={disabled} onClick={() => change('select_account', account)}>切换</button>
            )}
            <button data-app-button="action" type="button" className="settings-btn settings-btn-ghost"
              aria-label={'断开 ' + account.accountLabel} disabled={disabled} onClick={() => change('disconnect', account)}>断开连接</button>
          </div>
        </div>
      ))}
      <div className="website-accounts-add">
        <button data-app-button="action" type="button" className="settings-btn settings-btn-secondary"
          disabled={disabled} onClick={() => change('add_account')}>添加账号</button>
        {/* Offered by the host alone, for a website the user disconnected that the unified login may serve. */}
        {reconnect && (
          <button data-app-button="action" type="button" className="settings-btn settings-btn-secondary"
            disabled={disabled} onClick={reconnect}>使用统一登录</button>
        )}
      </div>
    </details>
  )
}

/** Settings → 网站登录: state per website, manual login, and auto-login preferences. */
export default function SiteLoginSettings({ manageApps, browserMode } = {}) {
  const [status, setStatus] = useState(null)
  const [error, setError] = useState('')
  // A reconnect the last status confirmed: its answer, kept to be judged again on every status the page reads afterwards.
  const [connected, setConnected] = useState(null)
  const [busy, setBusy] = useState('')
  const [dialog, setDialog] = useState(null)
  const request = useRef(0)
  const latest = useRef(null)
  // The status read in flight, the latest one asked for.
  const reading = useRef(null)
  const api = typeof window === 'undefined' ? null : window.electronAPI

  const refresh = useCallback(async (refreshChecks = false) => {
    if (!api?.siteAuthControl) return
    const number = ++request.current
    let read
    read = (async () => {
      try {
        const nextStatus = await api.siteAuthControl('status', { refresh: refreshChecks })
        if (number !== request.current) return
        latest.current = nextStatus
        setStatus(nextStatus)
        setError('')
        return nextStatus
      } catch (err) {
        if (number !== request.current) return
        latest.current = null
        setError('无法读取登录状态，请刷新。')
        return null
      }
    })().finally(() => { if (reading.current === read) reading.current = null })
    reading.current = read
    return read
  }, [api])

  // Resolves once no status read is in flight. A read that a newer one replaced
  // says nothing; what is said of an operation is said after the newest one,
  // so that the newer one does not clear it.
  const settled = async () => {
    while (reading.current) await reading.current
  }

  useEffect(() => {
    // Load the catalog without checks first so the configured login entries are
    // visible immediately. A slow or unavailable status probe must not make
    // the existing login controls look as if they were removed.
    let disposed = false
    void refresh(false).then((initialStatus) => {
      if (!disposed && initialStatus && !initialStatus.device) void refresh(true)
    })
    const unsubscribe = api?.onSiteAuthEvent?.(() => { void refresh(false) })
    return () => {
      disposed = true
      request.current++
      latest.current = null
      unsubscribe?.()
    }
  }, [api, refresh])

  useEffect(() => {
    if (status?.device?.state !== 'waiting') return
    const timer = setTimeout(() => { void refresh(false) }, 2000)
    return () => clearTimeout(timer)
  }, [status, refresh])

  if (!api?.siteAuthControl) return null
  const act = async (key, work) => {
    setBusy(key)
    setConnected(null)
    try {
      const result = await work()
      await refresh(false)
      if (key === 'connect_device' && result?.cancelled) return
      if (key === 'logout_device' && !result?.ok) setError('无法确认退出结果，请刷新 OA 状态。')
      else if (key === 'connect_device' && !result?.ok) setError('未完成统一登录，本次连接已结束。')
      else if (result === false || result?.ok === false || result?.logged_in === false) setError('请检查网站登录状态，并核对当前账号。')
    } catch (err) {
      setError(status?.mode === 'embedded'
        ? '操作未完成，请检查当前网站任务和账号。'
        : err?.message?.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') || '操作失败')
    } finally { setBusy('') }
  }
  const toggleAutologin = (entry, enabled) => {
    if (entry.autologin?.allowed === false || entry.autologin?.mode === 'off') return
    if (enabled && !entry.autologin?.configured) { setDialog({ site: entry.site, name: entry.name, autologinMode: entry.autologin?.mode }); return }
    void act(entry.site, () => api.siteAuthControl('set_autologin', { site: entry.site, enabled }))
  }
  const forget = async (entry) => {
    if (!await showConfirm(`删除为 ${entry.name} 保存的账号密码？删除后需要时会改为手动登录。`, '删除保存的密码', { danger: true })) return
    void act(entry.site, () => api.siteAuthControl('forget_credential', { site: entry.site }))
  }

  // Capability is known at preload time, independently of the CLI probe.
  const initial = api.hasDeviceLogin && (!browserMode || browserMode === 'embedded')
  const device = status?.device ?? (!status && initial ? { state: error ? 'unavailable' : 'checking' } : null)
  const connecting = busy === 'connect_device' || device?.state === 'waiting'
  const deviceState = connecting ? 'waiting' : device?.state
  const [label, help] = describeDevice(deviceState)
  // A website the user disconnected keeps its place here, though it has no account and no login going on.
  const sites = (status?.sites || []).filter(entry => !device || entry.flow || entry.accounts?.length || entry.disconnected === true)

  const embedded = status?.mode === 'embedded'
  const changeAccount = async (entry, action, account) => {
    if (busy || entry.flow || !embedded || entry.canManageAccounts !== true) return
    const disconnect = action === 'disconnect'
    const reason = disconnect
      ? '断开「' + account.accountLabel + '」的本机连接后，网站数据仍保留。' + (account.selected ? '请重新选择或添加账号后再使用。' : '')
      : action === 'add_account'
        ? '请在新打开的网站中登录。验证成功后，后续任务将使用新账号。'
        : '后续任务将使用「' + account.accountLabel + '」。请先核对目标账号。'
    if (!await showConfirm(reason, entry.name + ' · ' + (disconnect ? '断开连接' : account ? '切换账号' : '添加账号'), { danger: disconnect })) return
    const current = latest.current?.sites?.find(item => item.site === entry.site)
    if (!current?.canManageAccounts || current.flow || latest.current.mode !== 'embedded'
      || current.browserProfile !== entry.browserProfile
      || (account && !current.accounts?.some(item => item.browserProfile === account.browserProfile && item.accountLabel === account.accountLabel))) {
      setError('账号或登录任务已变化，请刷新状态后重新选择。')
      return
    }
    setBusy(entry.site)
    setConnected(null)
    try {
      const result = await api.siteAuthControl(action, { site: entry.site, ...(account ? { browserProfile: account.browserProfile } : {}) })
      const next = await refresh(false)
      const row = next?.sites?.find(item => item.site === entry.site)
      const expected = { add_account: 'waiting_user', disconnect: 'disconnected', select_account: 'selected' }[action]
      if (result?.status !== expected || result?.site !== entry.site ||
        (row && action === 'select_account' && row.browserProfile !== account.browserProfile) ||
        (row && disconnect && row.accounts?.some(item => item.browserProfile === account.browserProfile))) {
        setError('未能核实账号变更，请刷新状态后检查。')
      }
    } catch {
      await refresh(false)
      setError('账号操作未完成。请确认该网站没有正在进行的任务，再刷新状态。')
    } finally { setBusy('') }
  }
  // A website the user disconnected may be connected again by the unified
  // login. The request names the website alone: the host decides what that may
  // do, and proves the account before anything changes. Connecting OA itself
  // stays a separate step the user takes above.
  const reconnect = async (entry) => {
    if (busy || entry.flow || !embedded || entry.canManageAccounts !== true) return
    if (!await showConfirm('将用 OA 统一登录重新连接「' + entry.name + '」：已有统一登录账号时重新核对该账号，否则新增一个账号并设为当前账号。不会退出或更改 OA 统一登录，也不影响其他网站。',
      entry.name + ' · 使用统一登录')) return
    const current = latest.current?.sites?.find(item => item.site === entry.site)
    if (latest.current?.mode !== 'embedded' || !current?.disconnected || current.deviceReconnect !== true || current.flow) {
      setError('账号或登录任务已变化，请刷新状态后重新选择。')
      return
    }
    setBusy(entry.site)
    setConnected(null)
    try {
      // The request is sent with the page as it is. Whatever is said of it comes from the one status read once the request has ended: a read a newer one replaced says nothing, and the newer one has ended before anything is said.
      const answer = await api.siteAuthControl('reconnect_site', { site: entry.site }).catch(() => null)
      const status = await refresh(false)
      await settled()
      const outcome = reconnectOutcome({ answer, status, site: entry.site, name: entry.name })
      // The answer is kept with what the host gave for it: the success is judged again on every status the page reads afterwards.
      if (outcome.tone === 'notice') setConnected({ answer, site: entry.site, name: entry.name })
      else setError(outcome.text)
    } finally { setBusy('') }
  }
  // A connection is said as long as the status the page has confirms it.
  const connection = connected && reconnectOutcome({ ...connected, status })
  const notice = connection?.tone === 'notice' ? connection.text : ''
  return (
    <div className="settings-group website-connections">
      {device && (
        <div className="settings-row device-login">
          <div className="settings-row-main">
            <div className="settings-row-text">
              <div className="settings-row-title">OA 统一登录 <span role="status" data-connected={deviceState === 'active'}>{label}</span></div>
              <div className="settings-row-desc">{help}</div>
            </div>
            <div className="settings-row-control">
              {deviceState === 'checking' ? <button type="button" className="settings-btn settings-btn-secondary" disabled>检查中…</button>
                : connecting ? <button className="settings-btn settings-btn-secondary" type="button"
                onClick={() => act('cancel_device', () => api.siteAuthControl('cancel_device'))}>取消连接</button>
                : deviceState === 'active' ? <button type="button" className="settings-btn settings-btn-secondary"
                  disabled={!!busy} onClick={() => act('logout_device', () => api.siteAuthControl('logout_device'))}>退出登录</button>
                : CONNECTABLE.includes(deviceState) && <button type="button" className="settings-btn settings-btn-primary"
                  disabled={!!busy} onClick={() => act('connect_device', () => api.siteAuthControl('connect_device'))}>连接 OA</button>}
            </div>
          </div>
        </div>
      )}
      <div className="settings-row">
        <div className="settings-row-main">
          <div className="settings-row-text">
            <div className="settings-row-title">{device ? '单独连接' : '网站登录'}</div>
            <div className="settings-row-desc">
              {device ? '需要单独登录时，会在查询中打开对应网站。部分官方工具还需单独授权。' : embedded
                ? '请在内置网页完成登录。账号由网站核对，验证之前不会继续查询。'
                : '网站操作遇到未登录时，WeWorker 会自动打开登录页并在你完成后继续任务。'}
              {!embedded && status && !status.autologinSupported && ' 当前系统暂不支持保存密码，自动登录不可用。'}
            </div>
          </div>
          <div className="settings-row-control">
            <button data-app-button="action" type="button" className="settings-btn settings-btn-secondary" disabled={!!busy} onClick={() => act('refresh', () => refresh(true))}>刷新状态</button>
          </div>
        </div>
        {error && <div role="alert" style={{ marginTop: 8, fontSize: 12, color: 'var(--error, #ef4444)' }}>{error}</div>}
        {!error && notice && <div role="status" style={{ marginTop: 8, fontSize: 12, color: 'var(--text-secondary)' }}>{notice}</div>}
      </div>
      {status && !device && !sites.length && <p>当前没有配置可连接的网站。</p>}
      {device && sites.length > 0 && <details className="website-accounts" open={sites.some(entry => entry.flow) || undefined}>
        <summary>管理网站账号（{sites.length}）</summary>
        {renderSites()}
      </details>}
      {!device && renderSites()}
      {device && manageApps && <div className="settings-row"><div className="settings-row-main">
        <div className="settings-row-text"><div className="settings-row-title">外部应用访问</div>
          <div className="settings-row-desc">仅已配对并获得授权的应用可以使用工具。本机查询无需配对。</div></div>
        <button type="button" className="settings-btn settings-btn-secondary" onClick={manageApps}>管理授权</button>
      </div></div>}
      {dialog && (
        <AutoLoginDialog site={dialog.site} name={dialog.name} autologinMode={dialog.autologinMode} onClose={() => setDialog(null)} onSaved={() => { void refresh(false) }} />
      )}
    </div>
  )

  function renderSites() {
    return sites.map((entry) => {
      // A website the user disconnected is marked as such: with no account left, or with accounts none of which is selected.
      const disconnected = embedded && entry.canManageAccounts === true && entry.disconnected === true
      const state = disconnected ? { tone: 'warn', text: entry.accounts?.length ? '未选择账号' : '已断开' } : describeLoginState(entry)
      const manage = embedded && entry.canManageAccounts === true && Array.isArray(entry.accounts)
      const auto = entry.autologin || {}
      const autologinAllowed = !embedded && auto.allowed !== false && auto.mode !== 'off'
      const control = action => act(entry.site, () => api.siteAuthControl(action, {
        site: entry.site,
        ...(manage && !entry.flow && entry.browserProfile ? { browserProfile: entry.browserProfile } : {}),
      }))
      return (
        <div key={entry.site} className="settings-row">
          <div className="settings-row-main">
            <div className="settings-row-text">
              <div className="settings-row-title">
                {entry.name}
                <span style={{ marginLeft: 8, fontSize: 12, fontWeight: 500, color: STATE_COLORS[state.tone] }}>{state.text}</span>
              </div>
              <div className="settings-row-desc">{entry.site} · {embedded ? (manage && !entry.browserProfile ? (disconnected ? state.text : '未选择账号') : entry.accountLabel || '账号待核实') : describeAutologin(entry)}</div>
            </div>
            <div className="settings-row-control" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
              {embedded && entry.flow ? <>
                <button data-app-button="action" type="button" className="settings-btn settings-btn-secondary"
                  disabled={!!busy} onClick={() => control('show_login')}>查看网页</button>
                <button data-app-button="action" type="button" className="settings-btn settings-btn-secondary"
                  disabled={!!busy} onClick={() => control('check')}>我已登录</button>
                <button data-app-button="action" type="button" className="settings-btn settings-btn-ghost"
                  disabled={!!busy} onClick={() => control('cancel')}>取消登录</button>
              </> : (!manage || entry.browserProfile) && <>
                {embedded && <button data-app-button="action" type="button" className="settings-btn settings-btn-ghost" disabled={!!busy}
                  onClick={() => control('check')}>重新验证</button>}
                <button data-app-button="action" type="button" className="settings-btn settings-btn-secondary" disabled={!!busy || !!entry.flow}
                  onClick={() => control('login')}>登录</button>
              </>}
              {auto.supported && autologinAllowed && auto.configured && (
                <button data-app-button="action" type="button" className="settings-btn settings-btn-ghost" disabled={busy === entry.site}
                  onClick={() => setDialog({ site: entry.site, name: entry.name, autologinMode: auto.mode })}>更新密码</button>
              )}
              {!embedded && auto.supported && auto.configured && (
                <button data-app-button="action" data-variant="danger" type="button" className="settings-btn settings-btn-ghost" disabled={busy === entry.site} onClick={() => forget(entry)}>删除密码</button>
              )}
              {auto.supported && autologinAllowed && (
                <AppSwitch aria-label={`${entry.name} 自动登录`} checked={auto.enabled === true} disabled={busy === entry.site}
                  onChange={(event) => toggleAutologin(entry, event.target.checked)} />
              )}
            </div>
          </div>
          {manage && <SiteAccounts entry={entry} busy={!!busy} change={(action, account) => changeAccount(entry, action, account)}
            reconnect={disconnected && entry.deviceReconnect === true ? () => reconnect(entry) : undefined} />}
        </div>
      )
    })
  }
}
