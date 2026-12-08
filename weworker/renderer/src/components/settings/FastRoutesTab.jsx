import React, { useEffect, useMemo, useRef, useState } from 'react'
import MessageItem from '../chat/MessageItem.jsx'
import { showConfirm } from '../../store/dialog.js'
import {
  listFastRoutes, testFastRouteCandidate, approveFastRouteCandidate,
  ignoreFastRouteCandidate, deleteLocalFastRoute,
} from '../../api/fast-routes.js'
import './fast-routes.css'

const runnable = (candidate) => (candidate.verification === 'verified' || candidate.verification === 'observed_shell')
  && candidate.runnableArgs != null
  && typeof candidate.runnableArgs === 'object'
  && !Array.isArray(candidate.runnableArgs)

function safeFields(candidate) {
  return Array.isArray(candidate.displayFields)
    ? candidate.displayFields.filter((field) => typeof field?.key === 'string' && typeof field?.label === 'string')
    : []
}

const TRIGGER_LABEL = {
  question: '关键词命中',
  alias: '命令别名',
  shortcut: '抽取式短路',
  pattern: '模板命中',
  scenario: '场景匹配',
  local: '精确问法',
}

const SOURCE_LABEL = { system: '系统内置', local: '我的' }

const REASON_LABEL = {
  missing: '匹配记录缺失',
  suspended: '工具已停用或参数已变化',
  conflict: '与系统路由冲突',
  invalid: '本地存储不可读',
}

function normalizeRoute(route) {
  const question = typeof route.question === 'string' && route.question.trim()
    ? route.question
    : (typeof route.title === 'string' ? route.title : '')
  const command = typeof route.command === 'string' && route.command.trim()
    ? route.command
    : (typeof route.tool === 'string' ? `webcli call ${route.tool}` : '')
  return {
    ...route,
    // Local rows are addressed by the stored route id, not by the display key.
    id: route.source === 'local' && typeof route.localRouteId === 'string' ? route.localRouteId : route.id,
    question,
    command,
    // Already-escaped command with `<name>` placeholders, produced by the backend.
    commandTemplate: typeof route.commandTemplate === 'string' && route.commandTemplate.trim() ? route.commandTemplate : '',
    tool: typeof route.tool === 'string' ? route.tool : '',
    siteName: typeof route.siteName === 'string' && route.siteName ? route.siteName : '未标注站点',
    slots: Array.isArray(route.slots)
      ? route.slots.filter((slot) => typeof slot?.name === 'string' && slot.name)
      : [],
  }
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Split text into plain / slot-part pieces so the same value is highlighted on both sides. */
function slotParts(text, slots) {
  const source = String(text ?? '')
  const values = [...new Set((slots ?? [])
    .map((slot) => (slot.sample ? String(slot.sample) : `<${slot.name}>`))
    .filter(Boolean))]
  if (!values.length) return [{ text: source, slot: false }]
  const pattern = new RegExp(`(${values.map(escapeRegExp).join('|')})`, 'g')
  return source.split(pattern).filter((part) => part !== '').map((part) => ({ text: part, slot: values.includes(part) }))
}

function SlotText({ text, slots }) {
  const parts = slotParts(text, slots)
  return <>{parts.map((part, index) => (part.slot
    ? <span className="fr-slot" key={`${part.text}-${index}`}>{part.text}</span>
    : <React.Fragment key={`${part.text}-${index}`}>{part.text}</React.Fragment>))}</>
}

function CommandText({ command, slots }) {
  const prefix = 'webcli call '
  const body = command.startsWith(prefix) ? command.slice(prefix.length) : command
  // Keep the tool and its parameters as separate units: commands are
  // `webcli call <tool> --key=value …` (older rows may still carry a quoted JSON word),
  // and breaking inside either produces nonsense like 「free- / rooms」 or 「研发中 / 心」.
  const splits = [body.indexOf(' --'), body.indexOf(" '")].filter((index) => index > 0)
  const split = splits.length ? Math.min(...splits) : -1
  const tool = split > 0 ? body.slice(0, split) : body
  const args = split > 0 ? body.slice(split) : ''
  return (
    <>
      <span className="fr-command__call">
        {command.startsWith(prefix) && <span className="fr-command__bin">webcli call </span>}
        <SlotText text={tool} slots={slots} />
      </span>
      {args && <span className="fr-command__args"><SlotText text={args} slots={slots} /></span>}
    </>
  )
}

async function writeClipboard(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return
    }
  } catch {
    // Fall through to the legacy path (file:// and old Electron builds).
  }
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.appendChild(area)
  area.select()
  try { document.execCommand('copy') } catch { /* clipboard unavailable */ }
  area.remove()
}

function markdownOf(rows) {
  const groups = new Map()
  for (const row of rows) {
    if (!groups.has(row.siteName)) groups.set(row.siteName, [])
    groups.get(row.siteName).push(row)
  }
  const lines = ['# 快捷路由速查表', '']
  for (const [site, items] of groups) {
    lines.push(`## ${items[0]?.siteLabel ? `${items[0].siteLabel}（${site}）` : site}`, '')
    for (const row of items) {
      // The backend already escaped the whole command; never re-wrap its payload here,
      // or a value containing a single quote breaks the pasted command.
      lines.push(`- ${row.question} → \`${row.commandTemplate || row.command}\``)
    }
    lines.push('')
  }
  return lines.join('\n')
}

export default function FastRoutesTab() {
  const [data, setData] = useState({ candidates: [], routes: [] })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [tested, setTested] = useState({})
  const [selected, setSelected] = useState({})
  const [availableFields, setAvailableFields] = useState({})
  const [query, setQuery] = useState('')
  const [source, setSource] = useState('all')
  const [site, setSite] = useState('all')
  const [collapsed, setCollapsed] = useState({})
  const [whyOpen, setWhyOpen] = useState(false)
  const [toast, setToast] = useState('')
  const mounted = useRef(true)
  const inFlight = useRef(false)
  const toastTimer = useRef(null)

  useEffect(() => {
    mounted.current = true
    void refresh()
    return () => { mounted.current = false; if (toastTimer.current) clearTimeout(toastTimer.current) }
  }, [])

  async function refresh() {
    setLoading(true)
    setError('')
    try {
      const next = await listFastRoutes()
      if (mounted.current) {
        setData(next)
        setTested({})
        setSelected({})
        setAvailableFields({})
      }
    } catch (cause) {
      if (mounted.current) setError(cause?.message || '加载快捷路由失败')
    } finally {
      if (mounted.current) setLoading(false)
    }
  }

  function flash(text) {
    setToast(text)
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => { if (mounted.current) setToast('') }, 1600)
  }

  async function copy(text, label) {
    await writeClipboard(text)
    flash(label)
  }

  async function action(key, callback, success, reload = false) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(key)
    setError('')
    try {
      const result = await callback()
      if (!mounted.current) return
      if (reload) await refresh()
      if (mounted.current) flash(success)
      return result
    } catch (cause) {
      if (mounted.current) setError(cause?.message || '操作失败')
      return null
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy('')
    }
  }

  const routes = useMemo(
    () => (Array.isArray(data.routes) ? data.routes : []).map(normalizeRoute),
    [data.routes],
  )

  const groups = useMemo(() => {
    const map = new Map()
    for (const row of routes) {
      if (!map.has(row.siteName)) map.set(row.siteName, { site: row.siteName, label: row.siteLabel || '', rows: [] })
      map.get(row.siteName).rows.push(row)
    }
    return [...map.values()]
  }, [routes])

  const filtered = useMemo(() => {
    const text = query.trim().toLowerCase()
    return groups
      .filter((group) => site === 'all' || group.site === site)
      .map((group) => ({
        ...group,
        rows: group.rows.filter((row) => {
          if (source !== 'all' && row.source !== source) return false
          if (!text) return true
          return row.question.toLowerCase().includes(text)
            || row.command.toLowerCase().includes(text)
            || row.tool.toLowerCase().includes(text)
        }),
      }))
      .filter((group) => group.rows.length > 0)
  }, [groups, query, site, source])

  const mineCount = routes.filter((row) => row.source === 'local').length

  const test = async (candidate) => {
    if (!runnable(candidate) || inFlight.current) return
    const chosen = selected[candidate.id] ?? safeFields(candidate).map((field) => field.key)
    // An initial empty list asks the backend to discover safe defaults. After that,
    // an empty selection cannot be previewed or approved.
    if (availableFields[candidate.id] && chosen.length === 0) return
    setTested((current) => ({ ...current, [candidate.id]: null }))
    await action(`test:${candidate.id}`, async () => {
      const result = await testFastRouteCandidate(candidate.id, chosen)
      if (result.ok !== true || typeof result.previewMarkdown !== 'string'
        || typeof result.previewToken !== 'string' || !result.previewToken
        || !Number.isSafeInteger(result.revision) || result.revision < 0
        || !Array.isArray(result.displayFields)) throw new Error('测试未返回有效的只读预览凭证')
      if (candidate.revision != null && result.revision !== candidate.revision) throw new Error('候选路由已变化，请刷新列表后重新测试')
      const fields = safeFields(result)
      if (fields.length !== result.displayFields.length || fields.some((field) => !field.key)) throw new Error('测试返回的展示字段无效')
      if (chosen.length && (fields.length !== chosen.length || chosen.some((key) => !fields.some((field) => field.key === key)))) {
        throw new Error('测试预览字段与所选字段不一致')
      }
      if (mounted.current) {
        setAvailableFields((current) => ({ ...current, [candidate.id]: current[candidate.id] ?? (safeFields(candidate).length ? safeFields(candidate) : fields) }))
        setSelected((current) => ({ ...current, [candidate.id]: current[candidate.id] ?? fields.map((field) => field.key) }))
        setTested((current) => ({ ...current, [candidate.id]: {
          candidateId: candidate.id, revision: result.revision, token: result.previewToken,
          fields: chosen.length ? chosen : fields.map((field) => field.key), preview: result.previewMarkdown,
        } }))
      }
    }, '只读测试完成。请检查结果后决定是否启用。')
  }

  const enable = async (candidate) => {
    const receipt = tested[candidate.id]
    const selectedKeys = selected[candidate.id] ?? []
    if (!runnable(candidate) || !receipt?.token || receipt.candidateId !== candidate.id
      || !Number.isSafeInteger(receipt.revision) || (candidate.revision != null && receipt.revision !== candidate.revision)
      || selectedKeys.length === 0 || selectedKeys.length !== receipt.fields.length
      || selectedKeys.some((key) => !receipt.fields.includes(key))) return
    await action(`approve:${candidate.id}`, () => approveFastRouteCandidate(candidate.id, selectedKeys, receipt.token, receipt.revision), '快捷路由已启用', true)
  }

  const ignore = async (candidate) => {
    await action(`ignore:${candidate.id}`, () => ignoreFastRouteCandidate(candidate.id), '已忽略候选路由', true)
  }

  const remove = async (route) => {
    if (route.source !== 'local') return
    if (!await showConfirm(`确定删除本地快捷路由“${route.question || route.id}”吗？此操作不会删除系统路由。`, '删除本地快捷路由', { danger: true })) return
    if (!Number.isSafeInteger(route.revision) || route.revision < 0) {
      setError('本地路由缺少版本信息，请刷新列表后重试')
      return
    }
    await action(`delete:${route.id}`, () => deleteLocalFastRoute(route.id, route.revision), '本地快捷路由已删除', true)
  }

  const toggleField = (candidate, key) => {
    if (inFlight.current) return
    const initial = (availableFields[candidate.id] ?? safeFields(candidate)).map((field) => field.key)
    setSelected((current) => {
      const values = current[candidate.id] ?? initial
      return { ...current, [candidate.id]: values.includes(key) ? values.filter((value) => value !== key) : [...values, key] }
    })
    // A token is bound to the exact fields previewed. Any edit requires re-test.
    setTested((current) => ({ ...current, [candidate.id]: null }))
  }

  const candidates = Array.isArray(data.candidates) ? data.candidates : []

  return (
    <div className="fast-routes">
      <section className={`fr-pending${candidates.length ? ' has-cand' : ''}`} aria-label="待审核路由">
        <div className="fr-pending__bar">
          <span className="fr-pending__title">待审核</span>
          <span className={`fr-pill${candidates.length ? ' fr-pill--accent' : ''}`}>{candidates.length}</span>
          {candidates.length === 0
            ? <span className="fr-pending__hint">没有候选：一轮里最后执行的命令是一次成功的只读查询，且这句问法还没被记录时，才会出现在这里。</span>
            : <span className="fr-pending__hint">先跑一次真实只读测试，检查预览并选择展示字段，测试本身不会启用路由。</span>}
          <span className="fr-pending__spacer" />
          {candidates.length === 0 && (
            <button type="button" className="fr-link" aria-expanded={whyOpen} onClick={() => setWhyOpen((open) => !open)}>
              {whyOpen ? '收起' : '为什么是空的？'}
            </button>
          )}
        </div>
        {whyOpen && candidates.length === 0 && (
          <div className="fr-why">
            <div className="fr-why__card"><b>会记候选</b>Agent 用 <code>weworker_read_query</code> 查询成功；或者这一轮<strong>最后执行的命令</strong>是一次成功的 <code>webcli call &lt;tool&gt;</code>。</div>
            <div className="fr-why__card"><b>仍不会记</b>命令里有管道、重定向或变量展开；输出不是成功的 JSON；或者最后一条命令不是查询（例如又去读了文件）。</div>
          </div>
        )}
        {candidates.map((candidate) => {
          const fields = availableFields[candidate.id] ?? safeFields(candidate)
          const canTest = runnable(candidate)
          const preview = tested[candidate.id]
          const chosen = selected[candidate.id] ?? fields.map((field) => field.key)
          const canEnable = Boolean(preview?.token && preview.candidateId === candidate.id
            && (candidate.revision == null || preview.revision === candidate.revision)
            && chosen.length > 0 && chosen.length === preview.fields.length
            && chosen.every((key) => preview.fields.includes(key)))
          const tool = runnable(candidate) && typeof candidate.tool === 'string' && candidate.tool
            ? candidate.tool
            : ''
          return (
            <article className="fr-cand" key={candidate.id}>
              <div className="fr-cand__map">
                <div className="fr-cand__question">
                  <div className="fr-question">{candidate.title || candidate.id}</div>
                  <div className="fr-cand__meta">
                    <span className={`fr-tag ${candidate.verification === 'observed_shell' ? 'fr-tag--param' : 'fr-tag--sys'}`}>
                      {candidate.verification === 'observed_shell' ? '来自命令' : candidate.verification === 'verified' ? '来自结构化查询' : '仅身份'}
                    </span>
                    <span>{candidate.description || '等待只读测试'}</span>
                  </div>
                </div>
                <div className="fr-arrow" aria-hidden="true">→</div>
                <div className="fr-command">
                  {tool
                    ? <span className="fr-command__static"><code className="fr-command__text"><CommandText command={`webcli call ${tool}`} slots={[]} /></code></span>
                    : <span className="fr-command__empty">尚未取得固定命令</span>}
                </div>
              </div>
              <ol className="fr-steps">
                <li className={`fr-step${preview ? ' is-done' : ' is-active'}`}><span className="fr-step__dot">1</span>运行只读测试</li>
                <li className={`fr-step${preview ? ' is-active' : ''}`}><span className="fr-step__dot">2</span>检查预览与展示字段</li>
                <li className="fr-step"><span className="fr-step__dot">3</span>确认启用</li>
              </ol>
              {!canTest && <p className="fr-warning">仅发现路由身份，尚无已核实的固定参数，暂无法测试或启用。</p>}
              {preview && (
                <div className="fr-preview" aria-label="只读测试结果">
                  <div className="fr-preview__head"><strong>只读测试预览</strong></div>
                  {preview.preview
                    ? <MessageItem message={{ role: 'assistant', content: [{ type: 'text', text: preview.preview }] }} />
                    : <p>测试成功，结果为空。</p>}
                </div>
              )}
              {fields.length > 0 && (
                <fieldset className="fr-fields">
                  <legend>展示字段（只列后端确认可展示的安全字段）</legend>
                  {fields.map((field) => (
                    <label key={field.key}>
                      <input type="checkbox" checked={chosen.includes(field.key)} disabled={Boolean(busy)} onChange={() => toggleField(candidate, field.key)} />
                      {field.label}
                    </label>
                  ))}
                  {availableFields[candidate.id] && !preview && <p className="fr-fields__note">展示字段已更改，请重新运行只读测试。</p>}
                  {chosen.length === 0 && <p className="fr-fields__note">请至少选择一个展示字段。</p>}
                </fieldset>
              )}
              <div className="fr-actions">
                <button type="button" className="settings-btn settings-btn-primary" disabled={Boolean(busy) || !canEnable} onClick={() => enable(candidate)}>
                  {busy === `approve:${candidate.id}` ? '启用中…' : '确认启用'}
                </button>
                <button type="button" className="settings-btn settings-btn-secondary" disabled={Boolean(busy) || !canTest || (Boolean(availableFields[candidate.id]) && chosen.length === 0)} onClick={() => test(candidate)}>
                  {busy === `test:${candidate.id}` ? '测试中…' : preview ? '重新测试' : '运行只读测试'}
                </button>
                <span className="fr-actions__spacer" />
                <button type="button" className="settings-btn settings-btn-ghost" disabled={Boolean(busy)} onClick={() => ignore(candidate)}>
                  {busy === `ignore:${candidate.id}` ? '忽略中…' : '忽略'}
                </button>
              </div>
            </article>
          )
        })}
      </section>

      <section className="fr-intro" aria-label="使用说明">
        <span className="fr-intro__mark" aria-hidden="true">→</span>
        <div>
          <p className="fr-intro__title">左边照说，右边照抄</p>
          <p className="fr-intro__text">照左列说一句，Agent 不再经过模型推理，直接执行右列这条只读命令。灰色 JSON 是写死的参数，<span className="fr-slot">蓝色片段</span>随你的问法变化。</p>
        </div>
      </section>

      <div className="fr-toolbar">
        <label className="fr-search">
          <span className="fr-search__icon" aria-hidden="true">⌕</span>
          <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索问法或命令…" aria-label="搜索问法或命令" />
        </label>
        <div className="fr-seg" role="group" aria-label="来源筛选">
          {[['all', '全部'], ['system', '系统内置'], ['local', '我的']].map(([value, label]) => (
            <button key={value} type="button" className={source === value ? 'is-active' : ''} onClick={() => setSource(value)}>{label}</button>
          ))}
        </div>
        <label className="fr-select">
          <select value={site} onChange={(event) => setSite(event.target.value)} aria-label="按站点筛选">
            <option value="all">全部站点</option>
            {groups.map((group) => <option key={group.site} value={group.site}>{group.site}</option>)}
          </select>
        </label>
        <span className="fr-toolbar__spacer" />
        <div className="fr-stats"><b>{groups.length}</b> 个站点 <span>·</span> <b>{routes.length}</b> 条路由 <span>·</span> <b>{mineCount}</b> 条我的</div>
        <button type="button" className="settings-btn settings-btn-secondary" onClick={() => copy(markdownOf(routes), `已复制 ${routes.length} 条路由（Markdown）`)}>复制全部</button>
      </div>

      <div className="fr-cols" aria-hidden="true">
        <span>问题 · 你可以直接这样说</span>
        <span />
        <span>快捷命令 · 命中后执行</span>
      </div>

      {loading && <p className="fr-note" role="status">正在加载快捷路由…</p>}
      {error && <div className="settings-background-section__error" role="alert">{error} <button type="button" disabled={Boolean(busy)} onClick={refresh}>重试</button></div>}
      {!loading && data.status === 'invalid' && (
        <div className="settings-background-section__error" role="alert">本地快捷路由文件不可读，已停止读取，不会覆盖原文件。修好后点「重试」。</div>
      )}

      {!loading && filtered.length === 0 && (
        <div className="fr-empty">
          {routes.length === 0
            ? '这个工作区还没有可展示的快捷路由。启用站点并配置 routes / aliases / patterns 后，这里会按站点列出问法与对应命令。'
            : '没有匹配的路由，试试清空搜索或切换站点。'}
        </div>
      )}

      {!loading && filtered.map((group) => {
        const isCollapsed = collapsed[group.site]
        return (
          <section className="fr-site" key={group.site} aria-label={`${group.site} 的快捷路由`}>
            <header className="fr-site__head">
              <span className="fr-site__mark" aria-hidden="true">{(group.site[0] || '?').toUpperCase()}</span>
              <span className="fr-site__name">{group.site}</span>
              {group.label && <span className="fr-site__label">{group.label}</span>}
              <span className="fr-pill">{group.rows.length}</span>
              <span className="fr-site__spacer" />
              <button type="button" className="settings-btn settings-btn-ghost" onClick={() => copy(markdownOf(group.rows), `已复制 ${group.site} 的 ${group.rows.length} 条`)}>复制本站点</button>
              <button type="button" className="fr-site__toggle" aria-expanded={!isCollapsed} aria-label={isCollapsed ? `展开 ${group.site}` : `收起 ${group.site}`}
                onClick={() => setCollapsed((current) => ({ ...current, [group.site]: !current[group.site] }))}>
                {isCollapsed ? '▸' : '▾'}
              </button>
            </header>
            {!isCollapsed && group.rows.map((row) => {
              const reason = REASON_LABEL[row.reason]
              return (
                <div className={`fr-row${row.status === 'suspended' ? ' is-suspended' : ''}`} key={row.id}>
                  <div className="fr-question">
                    <div className="fr-question__line">
                      {row.trigger === 'alias'
                        ? <code className="fr-question__alias">{row.question}</code>
                        : <span className="fr-question__text"><SlotText text={row.question} slots={row.slots} /></span>}
                      <button type="button" className="fr-icon-btn" title="复制这句话" aria-label={`复制问法：${row.question}`}
                        onClick={() => copy(row.question, '已复制问法')}>⧉</button>
                    </div>
                    <div className="fr-meta">
                      <span className="fr-tag">{TRIGGER_LABEL[row.trigger] || row.trigger}</span>
                      {row.argKind === 'fixed' && <span className="fr-tag">固定参数</span>}
                      {row.argKind === 'slot' && <span className="fr-tag fr-tag--param">可替换参数</span>}
                      <span className={`fr-tag ${row.source === 'local' ? 'fr-tag--mine' : 'fr-tag--sys'}`}>{SOURCE_LABEL[row.source] || row.source}</span>
                      {row.status === 'suspended' && <span className="fr-tag fr-tag--warn">已暂停</span>}
                      {reason && <span className="fr-meta__text">· {reason}</span>}
                      {row.source === 'local' && (
                        <button type="button" className="fr-delete" disabled={Boolean(busy)} onClick={() => remove(row)}>
                          {busy === `delete:${row.id}` ? '删除中…' : '删除'}
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="fr-arrow" aria-hidden="true">→</div>
                  <div className="fr-command">
                    {row.command
                      ? <button type="button" className="fr-command__button" title="复制命令" aria-label={`复制命令：${row.command}`} onClick={() => copy(row.command, '已复制命令')}>
                          <code className="fr-command__text"><CommandText command={row.command} slots={row.slots} /></code>
                          <span className="fr-command__copy" aria-hidden="true">⧉</span>
                        </button>
                      : <span className="fr-command__empty">无命令</span>}
                  </div>
                </div>
              )
            })}
          </section>
        )
      })}

      <div className={`fr-toast${toast ? ' is-on' : ''}`} role="status" aria-live="polite">{toast}</div>
    </div>
  )
}
