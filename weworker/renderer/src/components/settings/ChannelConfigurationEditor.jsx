import { showNotification, updateNotification } from '../../store/notifications.js'
import React, { useState, useRef, useCallback, useEffect } from 'react'
import QRCode from 'qrcode'
import { useSettingsStore } from '../../store/settings.js'
import { normalizeOwnerUserId, validateOwnerUserId, getOwnerPermissionSelection, hasUnsavedOwnerPermission } from '../../utils/owner-user-id.js'
import { API, backendFetch } from '../../api/http.js'
import { ArrowLeftOutlined, EditOutlined } from '@ant-design/icons'
import { CHANNEL_TYPES } from '../../utils/channel-configurations.js'
import WecomQrConnect from './WecomQrConnect.jsx'
import WecomOwnerBinding from './WecomOwnerBinding.jsx'
import AppBotQrSetup from './AppBotQrSetup.jsx'
import AppDropdownSelect from '../common/AppDropdownSelect.jsx'
import { ChannelProbeButton, ChannelProbeChecklist, useChannelProbe } from './ChannelProbe.jsx'
import { registerModelSwitchCanceler } from '../../utils/model-switch-cancel.js'


const OWNER_PERMISSION_OPTIONS = [
  { value: 'qa_only', label: '问答权限', hint: '仅知识问答，与访客相同' },
  { value: 'no_bash', label: '禁用原生命令', hint: '可使用标准 Skill 和文件工具，不能执行 Adapter 或其他 Bash／PowerShell 命令' },
  { value: 'full', label: '完全权限', hint: '包含 Bash 与全部 Agent 能力' },
]

export default function ChannelConfigurationEditor({ type, profileId, onBusyChange, onBack }) {
  const store = useSettingsStore()
  const profile = store.channels.configurations?.[profileId]
  const channels = { [type]: profile?.config || {} }
  const currentChannel = CHANNEL_TYPES.find(item => item.id === type)
  const pending = store.channelProfileQrPending[profileId]
  const wecomQrPending = type === 'wecom' ? pending : null
  const qrSaving = store.channelProfileQrSaving[profileId]
  const appBotQrPending = { [type]: type === 'qq' || type === 'feishu' ? pending : null }
  const saveWecomQr = credentials => store.saveChannelProfileQr(profileId, credentials)
  const saveChannels = payload => store.channelProfileAction(type, 'save', profileId, { config: payload[type] })
  const qq = channels?.qq ?? {}
  const weixin = channels?.weixin ?? {}

  const [form, setForm] = useState({
    app_id: qq.app_id ?? '',
    app_secret: '',
    owner_user_id: qq.owner_user_id ?? '',
    owner_permission_level: getOwnerPermissionSelection(qq.owner_user_id, qq.owner_permission_level),
  })
  const [wxForm, setWxForm] = useState({
    token: '',
    base_url: weixin.base_url ?? '',
    owner_user_id: weixin.owner_user_id ?? '',
    owner_permission_level: getOwnerPermissionSelection(weixin.owner_user_id, weixin.owner_permission_level),
  })
  const wecom = channels?.wecom ?? {}
  const feishu = channels?.feishu ?? {}
  const [wecomForm, setWecomForm] = useState({
    bot_id: wecom.bot_id ?? '',
    secret: '',
    owner_user_id: wecom.owner_user_id ?? '',
    owner_permission_level: getOwnerPermissionSelection(wecom.owner_user_id, wecom.owner_permission_level),
  })
  const [feishuForm, setFeishuForm] = useState({
    app_id: feishu.app_id ?? '',
    app_secret: '',
    owner_user_id: feishu.owner_user_id ?? '',
    owner_permission_level: getOwnerPermissionSelection(feishu.owner_user_id, feishu.owner_permission_level),
  })
  const [saving, setSaving] = useState(false)
  const [nameDraft, setNameDraft] = useState(null)
  const [nameSaving, setNameSaving] = useState(false)
  const mutationRef = useRef(false)
  const cancelNameRef = useRef(false)
  const saveName = async () => {
    if (nameDraft === null || mutationRef.current || cancelNameRef.current || controlsBusy || pending) return
    const name = nameDraft.trim()
    if (!name) { setSaveMessage({ ok: false, text: '机器人名称不能为空' }); return }
    if (name === profile?.name) { setNameDraft(null); return }
    mutationRef.current = true
    setNameSaving(true)
    try {
      await store.channelProfileAction(type, 'rename', profileId, { name })
      setNameDraft(null)
      setSaveMessage(null)
    } catch (error) { setSaveMessage({ ok: false, text: error.message || '重命名失败，请重试' }) }
    finally { mutationRef.current = false; setNameSaving(false) }
  }
  const [appBotQrBusy, setAppBotQrBusy] = useState({})
  const changeAppBotQrBusy = useCallback((channel, busy) => setAppBotQrBusy(current => current[channel] === busy ? current : { ...current, [channel]: busy }), [])
  const appBotQrActive = Object.values(appBotQrBusy).some(Boolean)
  const [wecomQrBusy, setWecomQrBusy] = useState(false)
  const [wecomPairingBusy, setWecomPairingBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const savedTimer = useRef(null)
  useEffect(() => () => clearTimeout(savedTimer.current), [])
  const saveNotice = useRef(null)
  const setSaveMessage = message => {
    if (!message) return
    const options = { type: message.ok ? 'success' : 'error', duration: message.ok ? 5000 : 8000 }
    if (saveNotice.current !== null) updateNotification(saveNotice.current, message.text, options)
    else showNotification(message.text, options)
    saveNotice.current = null
  }
  const [ownerIdErrors, setOwnerIdErrors] = useState({ qq: '', weixin: '', wecom: '', feishu: '' })

  // WeChat QR login state
  const [qrData, setQrData] = useState(null) // raw URL content to encode as QR
  const [qrStatus, setQrStatus] = useState('') // '' | 'loading' | 'waiting' | 'scaned' | 'confirmed' | 'expired' | 'error'
  const [qrMsg, setQrMsg] = useState('')
  const wxQrCanCancel = ['loading', 'waiting', 'scaned'].includes(qrStatus)
  const wxQrBusy = wxQrCanCancel || qrStatus === 'saving'
  const channelProbe = useChannelProbe({ [type]: { ...({ qq: form, feishu: feishuForm, wecom: wecomForm, weixin: wxForm }[type]), profile_id: profileId } }, channels)
  const probeState = channelProbe.get(currentChannel?.id)
  const qrRunRef = useRef(null)
  const pollRef = useRef(null)
  const unregisterQrCancelRef = useRef(null)
  const canvasRef = useRef(null)

  const controlsBusy = saving || nameSaving || wxQrBusy || wecomQrBusy || wecomPairingBusy || appBotQrActive || Boolean(qrSaving || probeState?.running)
  useEffect(() => { onBusyChange?.(controlsBusy) }, [controlsBusy, onBusyChange])
  useEffect(() => () => onBusyChange?.(false), [onBusyChange])
  const stopPolling = useCallback(() => {
    qrRunRef.current = null
    unregisterQrCancelRef.current?.()
    unregisterQrCancelRef.current = null
    if (pollRef.current) {
      clearInterval(pollRef.current)
      pollRef.current = null
    }
  }, [])
  const cancelQrLogin = useCallback(async (run = qrRunRef.current) => {
    if (!run || run.confirmed) return
    run.cancelled = true
    stopPolling()
    setQrStatus('')
    setQrMsg('')
    setQrData(null)
    if (run.sessionId) {
      await backendFetch(`${API}/settings/weixin/qr-cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: run.sessionId }) })
    }
  }, [stopPolling])
  useEffect(() => () => { void cancelQrLogin() }, [cancelQrLogin])

  useEffect(() => {
    setForm((current) => ({
      ...current,
      app_id: qq.app_id ?? '',
      owner_user_id: qq.owner_user_id ?? '',
      owner_permission_level: getOwnerPermissionSelection(qq.owner_user_id, qq.owner_permission_level),
    }))
    setWxForm((current) => ({
      ...current,
      base_url: weixin.base_url ?? '',
      owner_user_id: weixin.owner_user_id ?? '',
      owner_permission_level: getOwnerPermissionSelection(weixin.owner_user_id, weixin.owner_permission_level),
    }))
    setWecomForm((current) => ({
      ...current,
      bot_id: wecom.bot_id ?? '',
    }))
    setFeishuForm((current) => ({
      ...current,
      app_id: feishu.app_id ?? '',
      owner_user_id: feishu.owner_user_id ?? '',
      owner_permission_level: getOwnerPermissionSelection(feishu.owner_user_id, feishu.owner_permission_level),
    }))
  }, [qq.app_id, qq.owner_user_id, qq.owner_permission_level, weixin.base_url, weixin.owner_user_id, weixin.owner_permission_level, wecom.bot_id, feishu.app_id, feishu.owner_user_id, feishu.owner_permission_level])

  // Binding polls must not discard unsaved credentials.
  useEffect(() => {
    setWecomForm(current => ({ ...current, owner_user_id: wecom.owner_user_id ?? '', owner_permission_level: getOwnerPermissionSelection(wecom.owner_user_id, wecom.owner_permission_level) }))
  }, [wecom.owner_user_id, wecom.owner_permission_level])

  // Render QR code to canvas when data changes
  useEffect(() => {
    if (qrData && canvasRef.current) {
      QRCode.toCanvas(canvasRef.current, qrData, { width: 200, margin: 2 }, (err) => {
        if (err) console.error('[weixin] QR render error:', err)
      })
    }
  }, [qrData])

  const startQrLogin = useCallback(async () => {
    if (qrRunRef.current || mutationRef.current) return
    const run = { polling: false, cancelled: false, sessionId: null, confirmed: false }
    qrRunRef.current = run
    unregisterQrCancelRef.current = registerModelSwitchCanceler(() => cancelQrLogin(run))
    setQrStatus('loading')
    setQrMsg('')
    setQrData(null)
    try {
      const res = await backendFetch(`${API}/settings/weixin/qr-start`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile_id: profileId }) })
      const data = await res.json()
      run.sessionId = data.session_id
      if (run.cancelled) {
        if (run.sessionId) await backendFetch(`${API}/settings/weixin/qr-cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: run.sessionId }) })
        return
      }
      if (qrRunRef.current !== run) return
      if (!res.ok) { stopPolling(); setQrStatus('error'); setQrMsg(data.detail || '获取二维码失败'); return }
      setQrData(data.qrcode_url)
      setQrStatus('waiting')
      setQrMsg('请使用微信扫描二维码')

      // Start polling
      pollRef.current = setInterval(async () => {
        if (qrRunRef.current !== run || run.polling) return
        run.polling = true
        try {
          const r = await backendFetch(`${API}/settings/weixin/qr-poll`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: data.session_id }) })
          const d = await r.json()
          if (qrRunRef.current !== run) return
          if (!r.ok) { stopPolling(); setQrStatus('error'); setQrMsg(d.detail || '扫码失败'); setQrData(null); return }
          if (d.status === 'confirmed') {
            run.confirmed = true
            setQrStatus('saving')
            setQrMsg('正在同步机器人配置…')
            setQrData(null)
            setWxForm(f => ({ ...f, token: '' }))
            try { await useSettingsStore.getState().load() }
            finally {
              if (qrRunRef.current === run) {
                stopPolling()
                setQrStatus('confirmed')
                setQrMsg('')
              }
            }
          } else if (d.status === 'expired') {
            stopPolling()
            setQrStatus('expired')
            setQrMsg('二维码已过期，请重新生成')
            setQrData(null)
          } else if (d.status === 'scaned') {
            setQrStatus('scaned')
            setQrMsg('已扫码，请在微信确认')
          }
        } catch {
          // A transient poll failure can be retried for this session only.
        } finally { run.polling = false }
      }, 3000)
    } catch (e) {
      if (qrRunRef.current !== run) return
      stopPolling()
      setQrStatus('error')
      setQrMsg(e.message || '网络错误')
    }
  }, [stopPolling, profileId, cancelQrLogin])

  const handleSave = async () => {
    if (mutationRef.current || controlsBusy || pending) return
    const nextErrors = {
      qq: validateOwnerUserId('qq', form.owner_user_id) || '',
      weixin: validateOwnerUserId('weixin', wxForm.owner_user_id) || '',
      wecom: '',
      feishu: validateOwnerUserId('feishu', feishuForm.owner_user_id) || '',
    }
    setOwnerIdErrors(nextErrors)
    const firstError = nextErrors.qq || nextErrors.weixin || nextErrors.wecom || nextErrors.feishu
    if (firstError) {
      setSaveMessage({ ok: false, text: firstError })
      return
    }

    mutationRef.current = true
    setSaving(true)
    saveNotice.current = showNotification('正在保存通道配置…', { type: 'loading', duration: 0 })
    const payload = {
      qq: {
        app_id: form.app_id,
        owner_user_id: normalizeOwnerUserId(form.owner_user_id),
        owner_permission_level: normalizeOwnerUserId(form.owner_user_id) ? form.owner_permission_level : 'qa_only',
      },
      weixin: {
        base_url: wxForm.base_url,
        owner_user_id: normalizeOwnerUserId(wxForm.owner_user_id),
        owner_permission_level: normalizeOwnerUserId(wxForm.owner_user_id) ? wxForm.owner_permission_level : 'qa_only',
      },
      wecom: {
        bot_id: wecomForm.bot_id,
        owner_permission_level: normalizeOwnerUserId(wecomForm.owner_user_id) ? wecomForm.owner_permission_level : 'qa_only',
      },
      feishu: {
        app_id: feishuForm.app_id,
        owner_user_id: normalizeOwnerUserId(feishuForm.owner_user_id),
        owner_permission_level: normalizeOwnerUserId(feishuForm.owner_user_id) ? feishuForm.owner_permission_level : 'qa_only',
      },
    }
    if (form.app_secret) payload.qq.app_secret = form.app_secret
    if (wxForm.token.trim()) payload.weixin.token = wxForm.token.trim()
    if (wecomForm.secret) payload.wecom.secret = wecomForm.secret
    if (feishuForm.app_secret) payload.feishu.app_secret = feishuForm.app_secret
    try {
      await saveChannels(payload)
      setForm(current => ({ ...current, app_secret: '' }))
      setWxForm(current => ({ ...current, token: '' }))
      setWecomForm(current => ({ ...current, secret: '' }))
      setFeishuForm(current => ({ ...current, app_secret: '' }))
      const latestChannels = useSettingsStore.getState().channels
      const latestConfig = latestChannels.configurations?.[profileId]?.config
      const enabled = latestChannels.active_ids?.[type] === profileId && latestConfig?.enabled
      let text = '已保存。返回机器人列表可启用此机器人。'
      if (enabled) {
        if (latestConfig.owner_user_id) text = `已保存。${currentChannel.name}的主人 ID 已生效，下方权限级别对该 ID 生效。`
        else if (type === 'wecom') text = '已保存。请发送下方绑定指令完成主人绑定。'
        else text = '已保存。未配置主人 ID 时，所有用户仅有问答权限。'
      }
      setSaved(true)
      setSaveMessage({ ok: true, text })
      clearTimeout(savedTimer.current)
      savedTimer.current = setTimeout(() => setSaved(false), 2000)
    } catch (err) {
      setSaveMessage({ ok: false, text: err.message || '保存失败' })
    } finally {
      mutationRef.current = false
      setSaving(false)
    }
  }

  return (
      <section className="channel-settings-detail" aria-label="机器人配置">
        <header className="channel-settings-toolbar">
          <div className="channel-profile-heading">
            {onBack && <button type="button" className="channel-profile-heading__edit" aria-label="返回机器人列表" title="返回机器人列表"
              disabled={controlsBusy} onClick={() => { if (!mutationRef.current) onBack() }}><ArrowLeftOutlined aria-hidden="true" /></button>}
            {nameDraft !== null ? <input className="channel-profile-heading__input" aria-label="编辑机器人名称" autoFocus maxLength={60}
              value={nameDraft} disabled={nameSaving} onFocus={event => event.target.select()}
              onChange={event => setNameDraft(event.target.value)} onBlur={saveName}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void saveName() }
                if (event.key === 'Escape') { event.preventDefault(); cancelNameRef.current = true; setNameDraft(null) }
              }} />
              : <><h4 className="channel-profile-heading__name" title={profile?.name}>{profile?.name || currentChannel?.name}</h4>
                <button type="button" className="channel-profile-heading__edit" title="修改机器人名称" aria-label="修改机器人名称"
                  disabled={controlsBusy || !!pending} onClick={() => { cancelNameRef.current = false; setNameDraft(profile?.name || currentChannel?.name || '') }}>
                  <EditOutlined aria-hidden="true" />
                </button></>}
          </div>
          {currentChannel && <div className="channel-settings-toolbar-actions">
            <ChannelProbeButton state={probeState} disabled={controlsBusy || !!pending} onClick={() => channelProbe.run(currentChannel.id)} />
            <button data-app-button="action" type="button" onClick={handleSave} disabled={controlsBusy || !!pending} className="settings-btn settings-btn-primary">
              {saving ? '保存中…' : saved ? '已保存' : '保存配置'}
            </button>
          </div>}
        </header>
        <div className="channel-settings-body">
          {currentChannel && <p className="channel-profile-type">机器人类型：{currentChannel.name}</p>}
          <ChannelProbeChecklist state={probeState} onChange={patch => channelProbe.update(currentChannel.id, patch)} />
      {/* QQ Bot Card */}
      {type === 'qq' && <div className="settings-channel-card">
        <div className="channel-settings-group channel-settings-group--config" role="group" aria-label="通道信息">
        <AppBotQrSetup profileId={profileId} channel="qq" disabled={controlsBusy} onBusyChange={changeAppBotQrBusy} onSaved={() => setForm(f => ({ ...f, app_secret: '' }))} />
        <Field label="AppID">
          <input className="settings-input" disabled={appBotQrBusy.qq || !!appBotQrPending.qq} value={appBotQrPending.qq?.app_id ?? form.app_id} onChange={e => setForm(f => ({ ...f, app_id: e.target.value }))} placeholder="你的 AppID" />
        </Field>
        <Field label="AppSecret" hint={qq.has_app_secret ? '已设置（留空保持不变）' : '未设置'}>
          <input className="settings-input" type="password" disabled={appBotQrBusy.qq || !!appBotQrPending.qq} value={form.app_secret} onChange={e => setForm(f => ({ ...f, app_secret: e.target.value }))} placeholder={qq.has_app_secret ? '••••••••••••' : '输入 AppSecret'} />
        </Field>
        <OwnerIdField
          channel="qq"
          savedConfig={qq}
          label="主人 ID"
          hint="留空则所有用户仅有问答权限"
          value={form.owner_user_id}
          error={ownerIdErrors.qq}
          permissionLevel={form.owner_permission_level}
          onChange={(owner_user_id) => {
            setOwnerIdErrors((current) => ({ ...current, qq: '' }))
            setForm((f) => ({ ...f, owner_user_id, owner_permission_level: getOwnerPermissionSelection(owner_user_id, f.owner_permission_level) }))
          }}
        />
        <OwnerPermissionLevelField
          name="qq-owner-permission-level"
          value={form.owner_permission_level}
          disabled={!form.owner_user_id.trim()}
          onChange={(owner_permission_level) => setForm((f) => ({ ...f, owner_permission_level }))}
        />
        </div>
        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
          在 <a href="https://q.qq.com/" target="_blank" rel="noreferrer" style={{ color: 'var(--accent)' }}>QQ 开放平台</a> 创建频道机器人后获取凭证。
          用户在频道中 @ 机器人即可对话，发送 /new 开启新对话，发送 /myid 查看用户 ID。
          未配置主人 ID 时所有用户仅有问答权限；配置后可为主人选择权限级别。
        </div>
      </div>}

      {/* Feishu Card */}
      {type === 'feishu' && <div className="settings-channel-card">
        <div className="channel-settings-group channel-settings-group--config" role="group" aria-label="通道信息">
        <AppBotQrSetup profileId={profileId} channel="feishu" disabled={controlsBusy} onBusyChange={changeAppBotQrBusy} onSaved={() => setFeishuForm(f => ({ ...f, app_secret: '' }))} />
        <Field label="App ID">
          <input className="settings-input" disabled={appBotQrBusy.feishu || !!appBotQrPending.feishu} value={appBotQrPending.feishu?.app_id ?? feishuForm.app_id} onChange={e => setFeishuForm(f => ({ ...f, app_id: e.target.value }))} placeholder="飞书应用 App ID" />
        </Field>
        <Field label="App Secret" hint={feishu.has_app_secret ? '已设置（留空保持不变）' : '未设置'}>
          <input className="settings-input" type="password" disabled={appBotQrBusy.feishu || !!appBotQrPending.feishu} value={feishuForm.app_secret} onChange={e => setFeishuForm(f => ({ ...f, app_secret: e.target.value }))} placeholder={feishu.has_app_secret ? '••••••••••••' : '输入飞书应用 App Secret'} />
        </Field>
        <OwnerIdField
          channel="feishu"
          savedConfig={feishu}
          label="主人 ID"
          hint="留空则所有用户仅有问答权限"
          value={feishuForm.owner_user_id}
          error={ownerIdErrors.feishu}
          permissionLevel={feishuForm.owner_permission_level}
          onChange={(owner_user_id) => {
            setOwnerIdErrors((current) => ({ ...current, feishu: '' }))
            setFeishuForm((f) => ({ ...f, owner_user_id, owner_permission_level: getOwnerPermissionSelection(owner_user_id, f.owner_permission_level) }))
          }}
        />
        <OwnerPermissionLevelField
          name="feishu-owner-permission-level"
          value={feishuForm.owner_permission_level}
          disabled={!feishuForm.owner_user_id.trim()}
          onChange={(owner_permission_level) => setFeishuForm((f) => ({ ...f, owner_permission_level }))}
        />
        </div>
        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
          在 <a href="https://open.feishu.cn/app" target="_blank" rel="noreferrer" style={{ color: 'var(--accent)' }}>飞书开放平台</a> 创建企业自建应用，启用机器人并配置事件订阅的长连接模式，获取 App ID 和 App Secret。
          用户在飞书中私聊机器人或在群聊中 @ 机器人即可对话，发送 /new 开启新对话，发送 /myid 查看用户 ID。
          未配置主人 ID 时所有用户仅有问答权限；配置后可为主人选择权限级别。
        </div>
      </div>}

      {/* WeChat Card */}
      {type === 'weixin' && <div className="settings-channel-card">
        <div className="channel-settings-group channel-settings-group--config" role="group" aria-label="通道信息">

        <Field label="服务地址" hint="留空使用微信官方地址；仅支持已允许的服务地址">
          <input className="settings-input" aria-label="微信服务地址" disabled={wxQrBusy || saving}
            value={wxForm.base_url} onChange={e => setWxForm(f => ({ ...f, base_url: e.target.value }))}
            placeholder="留空使用官方服务" />
        </Field>
        <Field label="Token" hint={weixin.has_token ? '已设置（留空保持不变）' : '可手动填写，或通过下方扫码获取'}>
          <input className="settings-input" type="password" aria-label="微信 Token" autoComplete="new-password" disabled={wxQrBusy || saving}
            value={wxForm.token} onChange={e => setWxForm(f => ({ ...f, token: e.target.value }))}
            placeholder={weixin.has_token ? '已设置，留空保持不变' : '输入微信 ClawBot Token'} />
        </Field>

        {/* QR Login */}
        <div className="channel-weixin-qr">
          <button data-app-button="action" onClick={startQrLogin} disabled={controlsBusy} style={{ ...btnSmallStyle, marginBottom: 8 }}>
            {qrStatus === 'loading' ? '获取中...' : weixin.has_token ? '重新扫码登录' : '扫码登录'}
          </button>

          {wxQrCanCancel && <button data-app-button="action" type="button" className="settings-btn settings-btn-secondary" onClick={() => { void cancelQrLogin() }}>取消扫码</button>}
          {qrData && (
            <div style={{ textAlign: 'center', padding: 12, background: '#fff', borderRadius: 8, marginBottom: 8 }}>
              <canvas ref={canvasRef} />
            </div>
          )}

          {qrMsg && qrStatus !== 'confirmed' && (
            <div style={{ fontSize: 12, color: qrStatus === 'error' || qrStatus === 'expired' ? '#ef4444' : 'var(--text-secondary)', marginTop: 4 }}>
              {qrMsg}
            </div>
          )}
        </div>

        <OwnerIdField
          channel="weixin"
          savedConfig={weixin}
          label="主人 ID"
          hint="留空则所有用户仅有问答权限"
          value={wxForm.owner_user_id}
          error={ownerIdErrors.weixin}
          permissionLevel={wxForm.owner_permission_level}
          onChange={(owner_user_id) => {
            setOwnerIdErrors((current) => ({ ...current, weixin: '' }))
            setWxForm((f) => ({ ...f, owner_user_id, owner_permission_level: getOwnerPermissionSelection(owner_user_id, f.owner_permission_level) }))
          }}
        />
        <OwnerPermissionLevelField
          name="weixin-owner-permission-level"
          value={wxForm.owner_permission_level}
          disabled={!wxForm.owner_user_id.trim()}
          onChange={(owner_permission_level) => setWxForm((f) => ({ ...f, owner_permission_level }))}
        />

        </div>
        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
          通过微信 ClawBot 插件连接。扫码后微信用户发消息给 ClawBot 即可与 WeWorker 对话，发送 /new 开启新对话，发送 /myid 查看用户 ID。
          未配置主人 ID 时所有用户仅有问答权限；配置后可为主人选择权限级别。
        </div>
      </div>}

      {/* WeCom Card */}
      {type === 'wecom' && <div className="settings-channel-card">
        <div className="channel-settings-group channel-settings-group--config" role="group" aria-label="通道信息">
        {wecomQrPending && <div role="status" className="channel-settings-feedback">
          {qrSaving ? '正在保存机器人配置…' : '机器人已创建，配置尚未保存。请重试保存，无需重新扫码。'}
          {!qrSaving && <button data-app-button="action" type="button" className="settings-btn settings-btn-secondary" onClick={async () => {
            setSaveMessage(null)
            try {
              await saveWecomQr()
              setWecomForm(current => ({ ...current, secret: '' }))
              setSaveMessage({ ok: true, text: '机器人配置已保存。' })
            }
            catch (error) { setSaveMessage({ ok: false, text: error.message }) }
          }}>重试保存</button>}
        </div>}
        <WecomQrConnect bindingConfig={wecom} disabled={!!wecomQrPending || controlsBusy} onBusyChange={setWecomQrBusy} onImport={async credentials => {
          setSaveMessage(null)
          try {
            await saveWecomQr(credentials)
            setWecomForm(current => ({ ...current, secret: '' }))
            setSaveMessage({ ok: true, text: '机器人配置已自动保存并启用。' })
          }
          finally { setWecomQrBusy(false) }
        }} />
        <Field label="BotID">
          <input className="settings-input" disabled={wecomQrBusy || !!wecomQrPending} value={wecomQrPending?.bot_id ?? wecomForm.bot_id} onChange={e => setWecomForm(f => ({ ...f, bot_id: e.target.value }))} placeholder="智能机器人 BotID" />
        </Field>
        <Field label="Secret" hint={wecom.has_secret ? '已设置（留空保持不变）' : '未设置'}>
          <input className="settings-input" type="password" disabled={wecomQrBusy || !!wecomQrPending} value={wecomForm.secret} onChange={e => setWecomForm(f => ({ ...f, secret: e.target.value }))} placeholder={wecom.has_secret || wecomQrPending ? '••••••••••••' : '输入长连接专用 Secret'} />
        </Field>
        {type === 'wecom' && <WecomOwnerBinding
          profileId={profileId}
          config={wecom}
          active={store.channels.active_ids?.wecom === profileId}
          disabled={saving || nameSaving || wecomQrBusy || !!probeState?.running || !!wecomQrPending || wecomForm.bot_id.trim() !== (wecom.bot_id || '') || !!wecomForm.secret}
          onBusyChange={setWecomPairingBusy}
          onAction={action => store.channelProfileAction('wecom', action, profileId)}
          onRefresh={() => store.refreshChannelOwnerBinding(profileId)}
        />}
        <OwnerPermissionLevelField
          name="wecom-owner-permission-level"
          value={wecomForm.owner_permission_level}
          disabled={!wecomForm.owner_user_id.trim()}
          disabledHint="请先发送绑定码完成主人绑定；未绑定时所有用户仅有问答权限"
          onChange={(owner_permission_level) => setWecomForm((f) => ({ ...f, owner_permission_level }))}
        />
        </div>
        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
          在 <a href="https://work.weixin.qq.com/" target="_blank" rel="noreferrer" style={{ color: 'var(--accent)' }}>企业微信管理后台</a> 创建智能机器人，开启长连接 API 模式后获取 BotID 和 Secret。
          主人绑定：私聊机器人发送上方绑定指令，成功后无需填写用户 ID。发送 /new 开启新对话。
          未绑定时所有用户仅有问答权限；绑定后可为主人选择权限级别。
        </div>
      </div>}

        </div>
      </section>
  )
}

function OwnerIdField({ channel, label, hint, value, error, permissionLevel, savedConfig, onChange }) {
  const trimmed = normalizeOwnerUserId(value)
  const validationError = error || validateOwnerUserId(channel, value)
  const configured = trimmed && !validationError
  const pending = hasUnsavedOwnerPermission(value, permissionLevel, savedConfig)
  const permissionLabel = OWNER_PERMISSION_OPTIONS.find((option) => option.value === permissionLevel)?.label || '问答权限'

  return (
    <Field label={label} hint={hint}>
      <input
        className="settings-input"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="发送 /myid 获取你的用户 ID"
        style={validationError && trimmed ? { borderColor: 'var(--error, #ef4444)' } : undefined}
      />
      {validationError && trimmed && (
        <div style={{ fontSize: 11, color: 'var(--error, #ef4444)', marginTop: 6 }}>{validationError}</div>
      )}
      {!validationError && (configured || pending) && (
        <div role="status" style={{ fontSize: 11, color: pending ? 'var(--text-secondary)' : 'var(--success, #22c55e)', marginTop: 6 }}>
          {pending ? '权限更改待保存，请点击右上角“保存配置”后生效。' : `已保存：该主人拥有${permissionLabel}，其他用户仅有问答权限。`}
        </div>
      )}
    </Field>
  )
}

function OwnerPermissionLevelField({ value, onChange, disabled, disabledHint }) {
  const selectedValue = disabled ? 'qa_only' : value
  const selected = OWNER_PERMISSION_OPTIONS.find(option => option.value === selectedValue) || OWNER_PERMISSION_OPTIONS[0]
  return (
    <Field label="主人拥有的权限级别" hint={disabled ? (disabledHint || '请先填写主人 ID；留空保存后所有用户仅有问答权限') : undefined}>
      <AppDropdownSelect
        ariaLabel="主人权限级别"
        className="channel-permission-select"
        minMenuWidth={200}
        value={selected.value}
        options={OWNER_PERMISSION_OPTIONS}
        disabled={disabled}
        onChange={onChange}
      />
      <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 6 }}>{selected.hint}</div>
    </Field>
  )
}

function Field({ label, hint, children }) {
  return (
    <div className="channel-settings-field">
      <label className="channel-settings-field__label">
        {label}
        {hint && <span style={{ color: 'var(--text-muted)', fontWeight: 400, marginLeft: 6 }}>{hint}</span>}
      </label>
      <div className="channel-settings-field__control">{children}</div>
    </div>
  )
}

const btnSmallStyle = {
  border: '1px solid var(--border)',
  borderRadius: 7,
  color: 'var(--text-primary)',
  cursor: 'pointer',
  padding: '6px 14px',
  fontSize: 12,
  fontWeight: 500,
  background: 'var(--bg-secondary)',
}
