import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSettingsStore } from '../../store/settings.js'
import { modelSelectionPayload } from '../../store/conversation-models.js'
import { useWebsiteExplorationStore } from '../../store/website-exploration.js'
import { BASIC_OPTIONS } from '../../utils/thinking-effort.js'
import { createModelHealthStore } from '../../store/model-health.js'
import * as api from '../../api/website-exploration-api.js'
import ContextPanel from '../chat/ContextPanel.jsx'
import { SessionModelSelector } from '../chat/ModelSelector.jsx'

const GLM_EFFORTS = [{ value: 'off', label: '关' }, { value: 'high', label: '开' }]
const HIGH_ONLY = GLM_EFFORTS.slice(1)

export default function ExplorationModelSelector({ disabled, usage, conversationId, draftModelKey = 'site/new/instruction/model', onPendingChange, onReadyChange, children }) {
  const loaded = useSettingsStore(s => s.loaded)
  const activeProvider = useSettingsStore(s => s.activeProvider)
  const mainModel = useSettingsStore(s => s.model)
  const revision = useSettingsStore(s => s.modelSelectionRevision)
  const providers = useSettingsStore(s => s.providers)
  const fallback = useMemo(() => modelSelectionPayload({ provider: activeProvider, model: mainModel, selection_revision: revision }), [activeProvider, mainModel, revision])
  const [selection, setSelection] = useState(null)
  const [config, setConfig] = useState(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [pending, setPending] = useState(false)
  const [connection, setConnection] = useState(null)
  const [retry, setRetry] = useState(0)
  const version = useRef(0)
  const scope = conversationId ? `exploration:${conversationId}` : `draft:${draftModelKey}`

  const apply = useCallback(async (value, request, persist) => {
    const result = await api.resolveExplorationSessionModel(modelSelectionPayload(value))
    const isCurrent = () => version.current === request && revision === useSettingsStore.getState().modelSelectionRevision
    if (!isCurrent()) return
    if (!conversationId) useWebsiteExplorationStore.getState().setDraft(draftModelKey, result.selection)
    else if (persist) await api.saveExplorationSessionModel(conversationId, result.selection)
    if (!isCurrent()) return
    setSelection(result.selection); setConfig(result); setError(''); setConnection(null)
  }, [conversationId, draftModelKey, revision])

  useEffect(() => {
    const request = ++version.current
    setConfig(null); setConnection(null); setSelection(null); setError(''); setLoading(true); setPending(false)
    if (!loaded) return
    ;(async () => {
      const saved = conversationId ? (await api.getExplorationSessionModel(conversationId)).model_selection
        : useWebsiteExplorationStore.getState().drafts[draftModelKey]
      let value = saved && (!revision || saved.selection_revision === revision) ? saved : fallback
      // Only legacy unqualified references need the old exploration default.
      if (value.provider === '__exploration__') value = { ...value, provider: (await api.getExplorationModel()).active_provider }
      else if (value.provider?.startsWith('__exploration__:')) value = { ...value, provider: value.provider.slice('__exploration__:'.length) }
      if (request !== version.current) return
      setSelection(value)
      if (!value.provider || !value.model) throw new Error('请先选择可用的模型')
      await apply(value, request, value !== saved)
    })().catch(e => { if (request === version.current) setError(e.message) })
      .finally(() => { if (request === version.current) setLoading(false) })
    return () => { ++version.current }
  }, [loaded, conversationId, draftModelKey, fallback, revision, apply])

  const save = async value => {
    const request = ++version.current
    setPending(true)
    try { await apply(value, request, true) }
    finally { if (request === version.current) { setPending(false); setLoading(false) } }
  }
  useEffect(() => {
    let alive = true
    setConnection(null)
    if (config) api.checkExplorationModel(retry > 0, config.selection)
      .then(value => { if (alive) setConnection(value) })
      .catch(e => { if (alive) setConnection({ ok: false, detail: e.message }) })
    return () => { alive = false }
  }, [config, providers, retry])
  useEffect(() => { onPendingChange?.(loading || pending) }, [loading, pending, onPendingChange])
  useEffect(() => { onReadyChange?.(!loading && !pending && Boolean(config && connection?.ok)) }, [loading, pending, config, connection, onReadyChange])

  const current = selection || fallback
  const effortOptions = /^glm-5\.3/i.test(current.model) ? HIGH_ONLY : /^glm-/i.test(current.model) ? GLM_EFFORTS : BASIC_OPTIONS
  const useHealth = useMemo(() => createModelHealthStore({ probe: api.probeExplorationModel }), [current.provider, config?.health_scope, providers])
  const changeEffort = value => { void save({ ...current, thinking_effort: value }).catch(e => setError(e.message)) }
  const tokens = usage?.input_tokens
  const snapshot = Number.isFinite(tokens) ? { context_limit: usage.context_limit, displayed_total_tokens: tokens,
    actual_input_tokens: tokens, token_source: 'provider_calibrated', categories: [] } : null
  return <>
    <div className="wx-composer-context"><ContextPanel snapshot={snapshot} contextLimit={config?.context_limit || usage?.context_limit} usageOnly /></div>
    <div className="chat-input-toolbar-actions wx-chat-controls">
      <SessionModelSelector session={{ selection: current, loading, loaded: !loading, pending, error }} conversationScope={scope}
        disabled={disabled} onSave={save} onPendingChange={setPending} useHealth={useHealth} protocolLabel="网站探索接口"
        thinkingEffort={effortOptions === HIGH_ONLY ? 'high' : current.thinking_effort || 'off'} effortOptions={effortOptions} onThinkingEffortChange={changeEffort} />
      {children}
    </div>
    {connection && !connection.ok && <span className="wx-composer-error" role="alert">{connection.detail || '当前会话模型连接失败'} <button type="button" className="wx-quiet" disabled={disabled || loading || pending} onClick={() => setRetry(value => value + 1)}>重试</button></span>}
  </>
}
