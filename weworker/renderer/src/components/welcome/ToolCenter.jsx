import React, { useEffect, useId, useRef, useState } from 'react'
import { requestToolCenter } from '../../api/tool-center.js'
import { showConfirm } from '../../store/dialog.js'
import SiteLoginSettings from '../site-login/SiteLoginSettings.jsx'
import './tool-center.css'

const resultLabels = {
  ok: '读取成功', empty: '读取成功，暂无结果', partial: '仅获取部分结果',
  login_required: '需要登录', denied: '等待授权', unavailable: '当前环境不支持',
  failed: '执行失败', unknown: '结果待核实', success: '执行成功', cancelled: '已取消',
}
const modes = { read: '只读', write: '写入' }
const sources = { builtin: '客户端内置', user: '本地安装' }
const sections = { tools: '工具目录', grants: '工具授权', sites: '网站连接' }
const desktopChat = { id: 'desktop:chat', name: '本机对话' }

function toolState(tool) {
  if (!tool.enabled) return '已禁用'
  if (tool.available === false) return '当前环境不支持'
  return '已启用'
}

function GrantList({ grants, agents, accounts, tools, busy, apply }) {
  const [checkedAt, setCheckedAt] = useState(Date.now)
  useEffect(() => {
    let timer
    const tick = () => {
      const now = Date.now()
      setCheckedAt(now)
      const future = grants.map(grant => Date.parse(grant.expiresAt)).filter(time => time > now)
      if (future.length) timer = setTimeout(tick, Math.min(Math.min(...future) - now + 1, 2147483647))
    }
    tick()
    return () => clearTimeout(timer)
  }, [grants])
  return grants.length ? (
    <ul className="tc-grants">
      {grants.map(grant => {
        const expired = Date.parse(grant.expiresAt) <= checkedAt
        const tool = tools.find(item => item.id === grant.toolId)
        const agent = grant.agentId === desktopChat.id ? desktopChat.name : agents.find(item => item.id === grant.agentId)?.name || '调用方已移除'
        const account = accounts.find(item => item.id === grant.accountId)?.label || '账号不可用'
        return (
          <li key={grant.id}>
            <div>
              <strong>{agent}</strong>
              <span> · {account}</span>
              <p>{grant.toolId} · {modes[grant.safety]}</p>
              <p>{expired ? '已到期' : !tool?.enabled ? '工具已禁用' : '有效至'} {new Date(grant.expiresAt).toLocaleString()}
                {' · '}最近结果 {resultLabels[grant.lastResult] || '暂无记录'}
              </p>
            </div>
            <button type="button" aria-label={'撤销 ' + agent + ' · ' + account + ' · ' + grant.toolId} disabled={busy}
              onClick={() => apply({ action: 'revoke', grantId: grant.id })}>撤销</button>
          </li>
        )
      })}
    </ul>
  ) : <p>暂无工具授权。</p>
}

function ToolDetail({ tool, data, busy, apply, result, id }) {
  const [agentId, setAgentId] = useState('')
  const [accountId, setAccountId] = useState('')
  const [hours, setHours] = useState(1)
  const grants = data.grants.filter(item => item.toolId === tool.id)
  const callers = tool.canGrantDesktop && tool.accountRequired && tool.safety === 'read'
    ? [desktopChat, ...data.agents] : data.agents
  const agent = callers.find(item => item.id === agentId)
  const accounts = data.accounts.filter(item => item.id !== 'local' || !tool.accountRequired)
  const account = accounts.find(item => item.id === accountId)
  const writes = tool.safety === 'write'
  const grant = async () => {
    if (!agent || !account || busy) return
    const scope = agent.name + ' 将可以使用 ' + account.label + ' 的「' + tool.id + '」' + modes[tool.safety] + '能力，持续 ' + hours + ' 小时。'
    const boundary = agent === desktopChat ? ' 在有效期内，本机对话可按各自权限读取。切换账号前请先撤销旧授权。'
      : writes ? ' 写入可能改变真实业务数据。' : ''
    if (!await showConfirm(scope + boundary, '确认授权范围', { danger: writes })) return
    const expiresAt = new Date(Date.now() + hours * 3600000).toISOString()
    await apply({ action: 'grant', toolId: tool.id, agentId, accountId, safety: tool.safety, expiresAt })
  }
  const toggle = async () => {
    if (tool.enabled && !await showConfirm('禁用「' + tool.id + '」后，相关工具授权将被撤销。重新启用时需重新授权。已发出的写入请先核实结果。', '禁用工具')) return
    await apply({ action: tool.enabled ? 'disable' : 'enable', toolId: tool.id })
  }
  return (
    <div className="tc-detail" id={id}>
      <p>{tool.description || '暂无用途说明'}</p>
      <p>来源 {sources[tool.source] || tool.source || '待核实'} · 版本 {tool.previousVersion && tool.previousVersion !== tool.version ? tool.previousVersion + ' → ' : ''}{tool.version || '待检查'}</p>
      <p role="status">{(tool.loginRequired ?? tool.accountRequired) ? (tool.canGrantDesktop ? '需要官方工具授权' : '使用时检查登录状态') : '无需登录'} · 站点验证 {result || '待检查'}</p>
      {tool.reason && <p>{tool.reason}</p>}
      <button type="button" disabled={busy} onClick={toggle}>{tool.enabled ? '禁用工具' : '启用工具'}</button>
      {tool.enabled && (
        <>
          <h4>{tool.canGrantDesktop ? '本机与外部应用授权' : '外部应用授权'}</h4>
          {!accounts.length ? <p>{tool.canGrantDesktop ? '尚未连接官方工具账号。请联系管理员开通后，再授权本机对话读取。' : '暂无可授权账号。本机查询无需配对外部应用。'}</p> : (
            <div className="tc-controls">
              <label>账号
                <select value={accountId} disabled={busy} onChange={event => setAccountId(event.target.value)}>
                  <option value="">选择账号</option>
                  {accounts.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
                </select>
              </label>
              {tool.canPreview && !writes && <button type="button" disabled={busy || !account || tool.available === false}
                onClick={() => apply({ action: 'preview', toolId: tool.id, accountId })}>试用只读操作</button>}
            </div>
          )}
          {!callers.length ? <p>尚未配对外部应用。本机查询无需配对。</p> : accounts.length > 0 && (
            <div className="tc-controls">
              <label>{tool.canGrantDesktop ? '授权对象' : '外部应用'}
                <select value={agentId} disabled={busy} onChange={event => setAgentId(event.target.value)}>
                  <option value="">选择应用</option>
                  {callers.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>
              <label>授权时长
                <select value={hours} disabled={busy} onChange={event => setHours(Number(event.target.value))}>
                  <option value={1}>1 小时</option>
                  <option value={24}>1 天</option>
                  <option value={168}>7 天</option>
                </select>
              </label>
              <button type="button" className="tc-authorize" disabled={busy || !agent || !account || tool.available === false} onClick={grant}>
                授予{modes[tool.safety]}权限
              </button>
            </div>
          )}
        </>
      )}
      <GrantList {...data} grants={grants} busy={busy} apply={apply} />
    </div>
  )
}

export default function ToolCenter() {
  const detailId = useId()
  const [section, setSection] = useState('tools')
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(30)
  const [current, setCurrent] = useState('')
  const [data, setData] = useState(null)
  const [preview, setPreview] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef(null)

  const refresh = async (command) => {
    if (pending.current) return
    const request = new AbortController()
    pending.current = request
    setBusy(true)
    setError('')
    try {
      const next = await requestToolCenter(command, request.signal)
      if (request.signal.aborted) return
      if (command?.action === 'preview') {
        const result = resultLabels[next.status] + (next.count == null ? '' : '，' + next.count + ' 条')
        setPreview({ toolId: command.toolId, accountId: command.accountId, revision: command.revision, result })
      } else {
        setData(next)
        setPreview(previous => previous?.revision === next.revision ? previous : null)
      }
    } catch (cause) {
      if (request.signal.aborted) return
      setData(null)
      setPreview(null)
      setError(cause.message || '暂时无法确认状态，请刷新工具目录。')
    } finally {
      if (pending.current === request) {
        pending.current = null
        setBusy(false)
      }
    }
  }
  useEffect(() => {
    const read = () => { void refresh() }
    read()
    window.addEventListener('focus', read)
    return () => {
      window.removeEventListener('focus', read)
      pending.current?.abort()
      pending.current = null
    }
  }, [])

  const apply = command => refresh({ ...command, revision: data.revision })
  const search = query.trim().toLowerCase()
  const tools = (data?.tools || []).filter(tool =>
    [tool.id, tool.title, tool.description, tool.source].some(value => value?.toLowerCase().includes(search)))
  return (
    <section className="tool-package-list-page tool-center" aria-label="工具中心" aria-busy={busy}>
      <div className="tc-toolbar">
        <nav aria-label="工具中心视图">
          {Object.entries(sections).map(([id, title]) => (
            <button key={id} type="button" aria-pressed={section === id} onClick={() => setSection(id)}>{title}</button>
          ))}
        </nav>
        {section !== 'sites' && <button type="button" disabled={busy} onClick={() => refresh()}>{busy ? '处理中…' : '刷新目录'}</button>}
      </div>
      {section === 'sites' ? <SiteLoginSettings manageApps={() => setSection('grants')} /> : (
        <>
          {error && <p role="alert">{error}</p>}
          {section === 'tools' && data && (
            <>
              <input type="search" className="adapter-hub__search" aria-label="搜索工具" placeholder="搜索名称、用途、来源或工具 ID"
                value={query} onChange={event => { setQuery(event.target.value); setLimit(30) }} />
              <p role="status">共 {tools.length} 项。官方工具随客户端更新。启用后可单独授权，登录状态请查看网站连接。</p>
              <ul className="tc-list">
                {tools.slice(0, limit).map(tool => {
                  const expanded = tool.id === current
                  const account = preview?.toolId === tool.id && data.accounts.find(entry => entry.id === preview.accountId)
                  return (
                    <li key={tool.id}>
                      <button className="tc-summary" type="button" aria-expanded={expanded} aria-controls={expanded ? detailId : undefined}
                        onClick={() => setCurrent(expanded ? '' : tool.id)}>
                        <span><strong>{tool.title || tool.id}</strong>{tool.title && <small>{tool.id}</small>}</span>
                        <span className="tc-meta">{modes[tool.safety]} · {toolState(tool)}</span>
                        <span aria-hidden="true">{expanded ? '−' : '+'}</span>
                      </button>
                      {expanded && <ToolDetail key={data.revision} id={detailId} tool={tool} data={data} apply={apply} busy={busy}
                        result={account && account.label + ' ' + preview.result} />}
                    </li>
                  )
                })}
              </ul>
              {tools.length > limit && <button type="button" onClick={() => setLimit(limit + 30)}>显示更多工具</button>}
            </>
          )}
          {section === 'grants' && data && (
            <>
              <p>在工具目录中选择工具和授权对象。外部应用的权限与本机对话分开管理。</p>
              <GrantList {...data} busy={busy} apply={apply} />
            </>
          )}
        </>
      )}
    </section>
  )
}
