import React, { useLayoutEffect, useRef, useState } from 'react'
import '../welcome/tool-center.css'

const phases = {
  login: '请在打开的网站中登录。验证通过后会继续查询。',
  manual: '你正在接管网页，自动操作已暂停。',
  paused: '页面已变化，请先停止任务，核对网站状态。',
  running: '正在处理网站任务',
  unknown: '结果待核实，请先查看目标状态，避免重复提交。',
  error: '当前任务无法继续，请检查登录和网站访问权限。',
}

export default function BrowserTasks({ sessionId }) {
  const [tasks, setTasks] = useState([])
  const [error, setError] = useState('')
  const [readError, setReadError] = useState('')
  const [busy, setBusy] = useState('')
  const operation = useRef(null)

  useLayoutEffect(() => {
    const api = window.electronAPI
    if (!api?.browserSelectSession || !api?.browserTasks || !api?.browserTaskAction) return
    let timer
    let closed = false
    let sequence = 0
    let inFlight = ''
    let operationNumber = 0
    const load = async () => {
      const ticket = ++sequence
      clearTimeout(timer)
      try {
        const next = await api.browserTasks()
        if (closed || sequence !== ticket) return
        setTasks(next.filter(task => task.id && task.sessionId === sessionId && phases[task.phase]))
        setReadError('')
      } catch {
        if (closed || sequence !== ticket) return
        setTasks([])
        setReadError('暂时无法读取网站任务。')
      } finally {
        if (!closed && sequence === ticket) timer = setTimeout(load, 1500)
      }
    }
    const action = async (id, name) => {
      if (closed || (inFlight && (name !== 'stop' || inFlight === 'stop'))) return
      const number = ++operationNumber
      inFlight = name
      setBusy(name)
      setError('')
      try {
        const result = await api.browserTaskAction(id, name)
        if (result?.ok === false) throw new Error()
      } catch {
        if (!closed && number === operationNumber) setError('未能确认操作结果，请先查看网站状态。')
      } finally {
        if (!closed && number === operationNumber) {
          await load()
          if (!closed && number === operationNumber) {
            setBusy('')
            inFlight = ''
          }
        }
      }
    }
    setTasks([])
    setBusy('')
    setError('')
    setReadError('')
    operation.current = action
    void api.browserSelectSession(sessionId || '').then(() => {
      if (!closed && sessionId) void load()
    }).catch(() => {
      if (!closed && sessionId) setError('无法连接当前对话的网站任务。')
    })
    return () => {
      closed = true
      operation.current = null
      clearTimeout(timer)
      void api.browserSelectSession('').catch(() => {})
    }
  }, [sessionId])

  if (!sessionId || (!tasks.length && !error && !readError)) return null
  return (
    <section className="browser-tasks" aria-label="当前对话的网站任务">
      {error && <div role="alert">{error}</div>}
      {readError && <div role="alert">{readError}</div>}
      {tasks.filter(task => task.sessionId === sessionId).map(task => {
        const button = (name, text) => (
          <button type="button" disabled={Boolean(busy && (name !== 'stop' || busy === 'stop'))} onClick={() => operation.current?.(task.id, name)}>{text}</button>
        )
        return (
          <div className="browser-task" key={task.id} role="group" aria-label={(task.siteName || '网站任务') + ' ' + (task.origin || '')}>
            <div>
              <strong>{task.siteName || '网站任务'}</strong> {task.origin} {task.accountLabel}
              <small role="status">{['login', 'error', 'paused'].includes(task.phase) && task.message || phases[task.phase]}</small>
            </div>
            <div>
              {task.hasPage !== false && (task.visible ? button('hide', '收起网页') : button('show', '查看网页'))}
              {task.phase === 'login' && button('verify', '我已登录')}
              {task.phase === 'running' && task.hasPage !== false && button('takeover', '接管')}
              {task.phase === 'manual' && button('resume', '继续')}
              {button('stop', task.phase === 'login' ? '取消登录' : '停止')}
            </div>
          </div>
        )
      })}
    </section>
  )
}
