import React, { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, ArrowRight, ChevronRight, Globe, Maximize2, Minimize2, RotateCw, Square, X } from 'lucide-react'
import Tooltip from '../Tooltip.jsx'
import { onDrawerNavigation } from '../../utils/drawer-request.js'
import './browser-drawer.css'

function Tool({ label, children, ...props }) {
  return <button type="button" className="browser-drawer__tool" title={label} aria-label={label} {...props}>
    {children}
  </button>
}

// Native child views sit above DOM overlays. Keep their bounds in client
// coordinates and take them out of view while a dialog covers the workspace.
function useViewport(slot, visible, command) {
  useLayoutEffect(() => {
    const box = slot.current
    if (!visible || !box) {
      command('layout', null)
      return
    }
    let previous = ''
    const sync = () => {
      const { x, y, width, height, bottom, right } = box.getBoundingClientRect()
      const hidden = !width || !height || document.hidden
        || Array.from(document.querySelectorAll('dialog[open],[aria-modal="true"],[role="dialog"],[role="alertdialog"]'))
          .some(item => item.getClientRects().length && item.getAttribute('aria-hidden') !== 'true')
        || [[x + 1, y + 1], [right - 1, y + 1], [x + width / 2, y + height / 2], [right - 1, bottom - 1]]
          .some(([left, top]) => !box.contains(document.elementFromPoint(left, top)))
      const bounds = hidden ? null : { x, y, width, height }
      const signature = JSON.stringify(bounds)
      if (signature !== previous) {
        previous = signature
        command('layout', bounds)
      }
    }
    const resize = new ResizeObserver(sync)
    resize.observe(box)
    const overlays = new MutationObserver(sync)
    overlays.observe(document.body, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['open', 'hidden', 'aria-hidden', 'aria-modal'] })
    window.addEventListener('resize', sync)
    document.addEventListener('visibilitychange', sync)
    sync()
    return () => {
      resize.disconnect()
      overlays.disconnect()
      window.removeEventListener('resize', sync)
      document.removeEventListener('visibilitychange', sync)
    }
  }, [command, visible, slot])
}

// The host owns the URL, session and lifecycle. The renderer only presents
// the public fingerprint and the same native viewport used for browsing.
export function ConsentDrawer() {
  const [entry, setEntry] = useState(null)
  const api = window.electronAPI
  useLayoutEffect(() => api?.onBrowserDrawerState?.(next => {
    if (!next?.consent) return
    setEntry(previous => next.closed ? (previous?.id === next.id ? null : previous) : next)
  }), [api])
  return entry ? <ConsentPage key={entry.id} entry={entry} api={api} /> : null
}

function ConsentPage({ entry, api }) {
  const [wide, setWide] = useState(false)
  const slot = useRef(null)
  const command = useCallback((action, value) => {
    void api.browserDrawer({ id: entry.id, action, value }).catch(() => {})
  }, [api, entry.id])
  useViewport(slot, !entry.loading, command)
  useLayoutEffect(() => {
    const escape = event => {
      if (event.key === 'Escape' && !event.isComposing && !document.querySelector('[aria-modal="true"]')) {
        event.stopPropagation()
        command('close')
      }
    }
    window.addEventListener('keydown', escape, true)
    return () => window.removeEventListener('keydown', escape, true)
  }, [command])
  return createPortal(
    <aside className={'browser-drawer browser-drawer--consent' + (wide ? ' is-wide' : '')} aria-label="OA 统一登录">
      <header>
        <Globe size={15} aria-hidden="true" /><strong>OA 统一登录</strong>
        <div className="browser-drawer__space" />
        <Tool label={wide ? '还原宽度' : '展开到全宽'} onClick={() => setWide(!wide)}>
          {wide ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
        </Tool>
        <Tool label="关闭授权页并取消连接" onClick={() => command('close')}><X size={17} /></Tool>
      </header>
      <div className="browser-drawer__identity">
        {entry.revoked && '上次 OA 授权已撤销。'}
        {entry.fingerprint ? <>请核对设备指纹 <code>{entry.fingerprint}</code>，一致后再授权。</> : '正在准备本机授权…'}
        <div>授权成功后会自动继续等待中的查询，关闭此页可取消。</div>
      </div>
      <div className="browser-drawer__page" ref={slot} aria-busy={entry.loading}>
        {entry.loading && <div className="browser-drawer__welcome" role="status">正在打开官方授权页…</div>}
      </div>
    </aside>, document.body)
}

function BrowserDrawer({ sessionId, expanded, button, collapse, close, request, onNavigated }) {
  const [id] = useState(() => crypto.randomUUID())
  const [state, setState] = useState({})
  const [draft, setDraft] = useState(null)
  const [wide, setWide] = useState(false)
  const slot = useRef(null)
  const field = useRef(null)
  const owner = useRef(sessionId)
  const api = window.electronAPI
  const command = useCallback((action, value) => {
    return api.browserDrawer({ id, sessionId: owner.current, action, value }).catch(() => {
      setState({ message: '无法连接内置浏览器，请关闭后重新打开。' })
    })
  }, [api, id])
  useLayoutEffect(() => {
    const off = api.onBrowserDrawerState(next => {
      if (next.id === id) setState(next)
    })
    command('open')
    return () => {
      off()
      void api.browserDrawer({ id, sessionId: owner.current, action: 'close' }).catch(() => {})
    }
  }, [api, command, id])
  useLayoutEffect(() => {
    // App remounts us on every switch except the first send of this draft.
    if (!owner.current && sessionId) {
      command('submitDraft', sessionId)
      owner.current = sessionId
    }
  }, [command, sessionId])
  useViewport(slot, expanded && Boolean(state.address), command)
  useLayoutEffect(() => {
    if (expanded) field.current?.focus()
  }, [expanded])
  // A link of a chat answer opens here at the address of its site, as if that address had been entered; the host decides which account the page may use.
  useLayoutEffect(() => {
    if (!request || !expanded) return
    void command('link', request).then(onNavigated)
  }, [command, request, expanded, onNavigated])
  if (!expanded) return null
  const go = value => {
    if (!value) return field.current.focus()
    setDraft(value)
    void command('navigate', value).then(accepted => {
      if (accepted) setDraft(current => current === value ? null : current)
    })
  }
  const top = button.current.closest('.workspace-toolbar').getBoundingClientRect().bottom
  return createPortal(
    <aside className={'browser-drawer' + (wide ? ' is-wide' : '')} style={{ top }} aria-label="内置浏览器"
      onKeyDown={event => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.stopPropagation()
          collapse()
        }
      }}>
      <header>
        <Globe size={15} aria-hidden="true" /><strong>内置浏览器</strong>
        {state.address && <span>{state.shared ? '与对话共享登录' : '临时浏览'}</span>}
        <div className="browser-drawer__space" />
        <Tool label={wide ? '还原宽度' : '展开到全宽'} onClick={() => setWide(!wide)}>
          {wide ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
        </Tool>
        <Tool label="收起内置浏览器" onClick={collapse}><ChevronRight size={17} /></Tool>
        <Tool label="关闭网页并结束浏览" onClick={close}><X size={17} /></Tool>
      </header>
      <form onSubmit={event => { event.preventDefault(); go(field.current.value.trim()) }} aria-label="网页导航" inert={state.busy ? '' : undefined}>
        <Tool label="后退" disabled={!state.back} onClick={() => command('back')}><ArrowLeft size={16} /></Tool>
        <Tool label="前进" disabled={!state.forward} onClick={() => command('forward')}><ArrowRight size={16} /></Tool>
        {state.loading
          ? <Tool label="停止加载" onClick={() => command('stop')}><Square size={14} /></Tool>
          : <Tool label="刷新" disabled={!state.address} onClick={() => command('reload')}><RotateCw size={15} /></Tool>}
        <div className="browser-drawer__address">
          <input ref={field} aria-label="网址" placeholder="输入网址" autoComplete="off"
            autoCapitalize="none" spellCheck={false} maxLength={8192} inputMode="url"
            value={draft ?? state.address ?? ''} onChange={event => setDraft(event.target.value)}
            onFocus={event => event.target.select()} />
          <Tool type="submit" label="前往"><ArrowRight size={15} /></Tool>
        </div>
      </form>
      {state.message && <div className="browser-drawer__notice" role={state.busy ? 'status' : 'alert'}>{state.message}</div>}
      <div className="browser-drawer__page" ref={slot} aria-busy={Boolean(state.loading)}>
        {!state.address && <div className="browser-drawer__welcome">
          <Globe size={32} strokeWidth={1.4} aria-hidden="true" />
          <strong>在当前对话中浏览网页</strong>
          <p>在这里登录内置网站后，对话可以使用同一账号查询。网页内容不会自动发给助手。</p>
          <p>收起可保留网页。关闭或切换对话后结束浏览。</p>
          {state.shortcuts?.length > 0 && <label className="browser-drawer__sites">
            <select aria-label="打开内置网站" value="" onChange={event => go(event.target.value)}>
              <option value="" disabled>选择内置网站</option>
              {state.shortcuts.map(url => <option key={url} value={url}>{new URL(url).host}</option>)}
            </select>
          </label>}
        </div>}
      </div>
    </aside>, document.body)
}

export default function BrowserDrawerButton({ sessionId }) {
  const [mode, setMode] = useState('closed')
  const [request, setRequest] = useState(null)
  const button = useRef(null)
  const navigated = useCallback(() => setRequest(null), [])
  useLayoutEffect(() => onDrawerNavigation(url => {
    setRequest(url)
    setMode('expanded')
  }), [])
  if (!window.electronAPI?.browserDrawer || !window.electronAPI?.onBrowserDrawerState) return null
  const expanded = mode === 'expanded'
  const dismiss = next => {
    setMode(next)
    button.current?.focus()
  }
  const label = expanded ? '收起内置浏览器' : '打开内置浏览器'
  return <>
    <Tooltip text={label} placement="bottom">
      <button ref={button} type="button" aria-label={label} aria-expanded={expanded}
        className={'workspace-toolbar__button' + (expanded ? ' is-active' : '')}
        onClick={() => setMode(expanded ? 'collapsed' : 'expanded')}>
        <Globe size={16} aria-hidden="true" />
      </button>
    </Tooltip>
    {mode !== 'closed' && <BrowserDrawer button={button} sessionId={sessionId} expanded={expanded}
      request={request} onNavigated={navigated}
      collapse={() => dismiss('collapsed')} close={() => dismiss('closed')} />}
  </>
}
