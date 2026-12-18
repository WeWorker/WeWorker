import React, { useEffect, useRef, useState } from 'react'
import Tooltip from '../Tooltip.jsx'

// The main process owns the update across layout changes and settings navigation.
export function useUpdateState() {
  const [state, setState] = useState({ status: 'idle' })
  const pending = useRef(null)
  const revision = useRef(0)

  useEffect(() => {
    const api = window.electronAPI
    let active = true
    const initial = revision.current
    const unsubscribe = api?.onUpdateState?.(next => {
      if (!active || !next) return
      revision.current++
      setState(next)
    })
    api?.getUpdateState?.().then(next => {
      if (active && next && revision.current === initial) setState(next)
    }).catch(() => {})
    return () => {
      active = false
      unsubscribe?.()
    }
  }, [])

  const run = async (stage, method) => {
    if (pending.current === stage || !method) return
    pending.current = stage
    const startedAt = ++revision.current
    const status = { check: 'checking', download: 'downloading', install: 'installing' }[stage]
    setState(prev => ({ ...prev, status, progress: null, error: '', errorStage: null }))
    try {
      const next = await method()
      // Never let a delayed IPC reply overwrite a newer progress/completion event.
      if (next && revision.current === startedAt) setState(next)
    } catch {
      if (revision.current === startedAt) {
        const error = { check: '检查更新失败', download: '下载失败，请重试', install: '重启失败，请重试' }[stage]
        setState({ ...state, status: stage === 'install' ? 'downloaded' : 'error', errorStage: stage, error })
      }
    } finally {
      if (pending.current === stage) pending.current = null
    }
  }
  return { state, run }
}

export function UpdateAction({ state, run, settings = false }) {
  const { status, latestVersion, errorStage } = state
  if (status === 'downloading') {
    const value = Number(state.progress?.percent)
    const progress = Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : 0
    return (
      <div className="weworker-update-pill is-downloading" role="progressbar" aria-label={state.phase === 'preparing' ? '正在后台预装更新' : '正在下载更新'}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}>
        <span className="weworker-update-pill__fill" style={{ width: `${progress}%` }} aria-hidden="true" />
        <span className="weworker-update-pill__value" aria-hidden="true">{progress}%</span>
      </div>
    )
  }

  const installing = status === 'installing'
  const ready = status === 'downloaded'
  const retry = status === 'error' && errorStage === 'download'
  if (!installing && !ready && !retry && status !== 'available') return null

  const label = installing ? '重启中' : ready ? '重启' : retry ? '重试' : '更新'
  const version = latestVersion ? ` v${latestVersion}` : ''
  const title = installing ? '正在安装更新并重启'
    : ready ? (errorStage === 'install' ? '重启失败，点击重启重试' : state.platform === 'win32' ? `重启并切换到已预装版本${version}` : `重启并安装更新${version}`)
      : retry ? state.error || '更新准备失败，点击重试' : `下载更新${version}`
  const activate = () => ready
    ? run('install', window.electronAPI?.installUpdate)
    : run('download', window.electronAPI?.downloadUpdate)
  return (
    <Tooltip text={title}>
      <button type="button" className={settings ? 'settings-btn settings-btn-primary settings-update-action' : 'weworker-update-pill'}
        data-app-button={settings ? 'action' : undefined} onClick={activate} disabled={installing} aria-label={title}>
        {label}
      </button>
    </Tooltip>
  )
}

export default function UpdatePrompt() {
  const update = useUpdateState()
  return <UpdateAction {...update} />
}
