import React, { useRef, useState } from 'react'
import { AppstoreAddOutlined, DeleteOutlined, EditOutlined, MessageOutlined, QqOutlined, SendOutlined, WechatOutlined, WechatWorkOutlined } from '@ant-design/icons'
import { useSettingsStore } from '../../store/settings.js'
import { showConfirm } from '../../store/dialog.js'
import { showNotification } from '../../store/notifications.js'
import { CHANNEL_TYPES } from '../../utils/channel-configurations.js'
import AppSwitch from '../common/AppSwitch.jsx'
import { DropdownMenuPortal, useDropdownDismiss } from '../common/DropdownMenuPortal.jsx'
import ChannelConfigurationEditor from './ChannelConfigurationEditor.jsx'
import './channel-profiles.css'

function ChannelIcon({ id }) {
  const Icon = { qq: QqOutlined, feishu: SendOutlined, wecom: WechatWorkOutlined, weixin: WechatOutlined }[id] || MessageOutlined
  return <Icon aria-hidden="true" />
}

export default function ChannelsTab() {
  const { channels, channelProfileAction } = useSettingsStore()
  const profiles = Object.values(channels.configurations || {})
  const [filter, setFilter] = useState('all')
  const [editingId, setEditingId] = useState(null)
  const [rename, setRename] = useState(null)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [editorBusy, setEditorBusy] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const addRef = useRef(null)
  const menuRef = useRef(null)
  useDropdownDismiss(addOpen, () => setAddOpen(false), addRef, menuRef)

  const current = editingId ? channels.configurations?.[editingId] : null
  const filteredType = CHANNEL_TYPES.find(item => item.id === filter)
  const entries = filteredType ? profiles.filter(item => item.type === filter) : profiles
  const locked = busy || editorBusy
  const isActive = entry => channels.active_ids?.[entry.type] === entry.id && Boolean(entry.config?.enabled)

  const run = async operation => {
    if (busyRef.current || editorBusy) return
    busyRef.current = true
    setBusy(true)
    try { await operation() }
    catch (error) { showNotification(error.message || '操作失败，请重试', { type: 'error' }) }
    finally { busyRef.current = false; setBusy(false) }
  }
  const saveName = entry => {
    const name = rename.name.trim()
    if (!name) { showNotification('机器人名称不能为空', { type: 'error' }); return }
    if (name === entry.name) { setRename(null); return }
    void run(async () => {
      await channelProfileAction(entry.type, 'rename', entry.id, { name })
      setRename(null)
    })
  }
  const add = type => run(async () => {
    setAddOpen(false)
    const id = await channelProfileAction(type, 'add')
    if (filter !== 'all' && filter !== type) setFilter(type)
    setEditingId(id)
  })
  const remove = entry => run(async () => {
    const activeNotice = isActive(entry) ? '该机器人会停止使用。' : ''
    if (await showConfirm(`删除“${entry.name}”的本地配置？${activeNotice}平台上的机器人不会被删除。`, '删除机器人', { danger: true })) {
      await channelProfileAction(entry.type, 'delete', entry.id)
    }
  })

  return <div className="model-settings-layout channel-settings-layout channel-profiles-layout">
    <aside className="model-settings-sidebar channel-types" aria-label="机器人类型">
      <div className="model-settings-sidebar__header">
        <div>
          <div className="model-settings-sidebar__title">机器人</div>
        </div>
      </div>
      <div className="model-settings-provider-list" aria-label="筛选机器人">
        {[{ id: 'all', name: '全部机器人' }, ...CHANNEL_TYPES].map(item => <button key={item.id} type="button"
          className={`channel-settings-item${filter === item.id ? ' is-selected' : ''}`} aria-pressed={filter === item.id} disabled={locked}
          onClick={() => { setFilter(item.id); setEditingId(null); setRename(null); setAddOpen(false) }}>
          <ChannelIcon id={item.id} /><span>{item.name}</span>
          {item.id !== 'all' && <span className="channel-settings-status">{profiles.filter(profile => profile.type === item.id).length}</span>}
        </button>)}
      </div>
    </aside>
    <section className="channel-profiles-workspace" aria-label="机器人管理">
      {current ? <ChannelConfigurationEditor key={current.id} type={current.type} profileId={current.id}
        onBusyChange={setEditorBusy} onBack={() => { if (!locked) setEditingId(null) }} />
        : <>
          <header className="channel-settings-toolbar channel-cards-toolbar">
            <div>
              <h4>{filteredType ? `${filteredType.name}机器人` : '全部机器人'}</h4>
              <p>同一时间只能启用一个外部消息机器人</p>
            </div>
            <button ref={addRef} type="button" className="settings-btn settings-btn-primary" aria-haspopup="menu" aria-expanded={addOpen} disabled={locked}
              onClick={() => setAddOpen(value => !value)} onKeyDown={event => { if (event.key === 'Escape') setAddOpen(false) }}>
              <AppstoreAddOutlined aria-hidden="true" /> 添加机器人
            </button>
            <DropdownMenuPortal ref={menuRef} open={addOpen} anchorRef={addRef} align="end" minWidth={170}>
              <div role="menu" aria-label="选择机器人类型" onKeyDown={event => { if (event.key === 'Escape') { setAddOpen(false); addRef.current?.focus() } }}>
                {CHANNEL_TYPES.map(item => <button key={item.id} type="button" role="menuitem" disabled={locked || !addOpen}
                  className="app-dropdown-menu-item" onClick={() => add(item.id)}>
                  <ChannelIcon id={item.id} /><span className="app-dropdown-menu-item__label">{item.name}</span>
                </button>)}
              </div>
            </DropdownMenuPortal>
          </header>
          <div className="channel-profiles-content" aria-busy={busy}>
            {entries.length ? <div className="channel-profile-grid">
              {entries.map(entry => {
                const enabled = isActive(entry)
                const channelName = CHANNEL_TYPES.find(item => item.id === entry.type)?.name
                return <article key={entry.id} className={`channel-profile-card${enabled ? ' is-active' : ''}`} aria-label={entry.name}>
                  <div className="channel-profile-card__identity">
                    <div className="channel-profile-card__summary">
                      <button type="button" className="channel-profile-card__open" aria-label={`打开 ${entry.name} 配置`} aria-disabled={locked} disabled={locked}
                        onClick={() => { if (!busyRef.current) { setRename(null); setEditingId(entry.id) } }} />
                      <span className="channel-profile-card__icon"><ChannelIcon id={entry.type} /></span>
                      <div className="channel-profile-card__details">
                        <div className="channel-profile-card__name">
                          {rename?.id === entry.id ? <input className="channel-profile-heading__input" aria-label="机器人名称" title="Enter 保存，Esc 取消" autoFocus maxLength={60} disabled={locked}
                            value={rename.name} onFocus={event => event.target.select()} onChange={event => setRename({ id: entry.id, name: event.target.value })}
                            onKeyDown={event => {
                              if (event.nativeEvent.isComposing) return
                              if (event.key === 'Enter') { event.preventDefault(); saveName(entry) }
                              if (event.key === 'Escape') { event.preventDefault(); setRename(null) }
                            }} onBlur={() => { if (!busyRef.current) setRename(null) }} /> : <>
                            <h5 title={entry.name}>{entry.name}</h5>
                            <button type="button" className="channel-profile-heading__edit" title="修改机器人名称" aria-label={`重命名 ${entry.name}`} disabled={locked}
                              onClick={() => setRename({ id: entry.id, name: entry.name })}><EditOutlined aria-hidden="true" /></button>
                          </>}
                        </div>
                        <p>{channelName}</p>
                      </div>
                    </div>
                    <AppSwitch aria-label={`启用 ${entry.name}`} checked={enabled} disabled={locked}
                      onChange={event => { void run(() => channelProfileAction(entry.type, event.target.checked ? 'activate' : 'deactivate', entry.id)) }} />
                  </div>
                  <div className="channel-profile-card__footer">
                    <span className={`channel-profile-card__state${enabled ? ' is-active' : ''}`}>{enabled ? '使用中' : '未启用'}</span>
                    <div className="channel-profile-card__actions">
                      <button type="button" className="settings-btn settings-btn-secondary" aria-label={`编辑 ${entry.name}`} disabled={locked}
                        onClick={() => { if (!busyRef.current) setEditingId(entry.id) }}><EditOutlined aria-hidden="true" /> 配置</button>
                      <button type="button" className="settings-btn settings-btn-secondary channel-profile-card__delete" title="删除机器人"
                        aria-label={`删除 ${entry.name}`} disabled={locked} onClick={() => remove(entry)}><DeleteOutlined aria-hidden="true" /></button>
                    </div>
                  </div>
                </article>
              })}
            </div> : <div className="channel-settings-empty">
              <MessageOutlined aria-hidden="true" />
              <h4>{filteredType ? `暂无${filteredType.name}机器人` : '尚未添加机器人'}</h4>
              <p>选择“添加机器人”并完成配置后，机器人会显示在这里。</p>
            </div>}
          </div>
        </>}
    </section>
  </div>
}
