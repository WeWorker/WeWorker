import { create } from 'zustand'
import { useWorksStore } from './works.js'
import { backendFetch } from '../api/http.js'
import { leaveWebsiteExploration } from './website-exploration.js'
import { showNotification } from './notifications.js'

const AUTOSAVE_DELAY_MS = 650
const autosaveTimers = new Map()
const autosaveRequests = new Map()
const taskWrites = new Map()

function cancelAutosave(id) {
  clearTimeout(autosaveTimers.get(id))
  autosaveTimers.delete(id)
}

function enqueueTaskWrite(id, write) {
  const previous = taskWrites.get(id)
  const next = previous ? previous.catch(() => {}).then(write) : write()
  taskWrites.set(id, next)
  const cleanup = () => {
    if (taskWrites.get(id) === next) taskWrites.delete(id)
  }
  void next.then(cleanup, cleanup)
  return next
}

function sameValue(left, right) {
  if (!Array.isArray(left)) return left === right
  return Array.isArray(right) && left.length === right.length && left.every((value, index) => value === right[index])
}

export const useScheduledTasksStore = create((set, get) => ({
  tasks: [],
  tasksStatus: 'idle',
  activeTaskId: null,
  executions: {}, // taskId -> TaskExecution[]
  runningTasks: {},
  startingTasks: {},
  configDrafts: {},
  configSaveErrors: {},

  queueTaskConfig: (id, patch) => {
    if (!get().tasks.some(task => task.id === id)) return
    set((state) => ({
      configDrafts: { ...state.configDrafts, [id]: { ...state.configDrafts[id], ...patch } },
      configSaveErrors: { ...state.configSaveErrors, [id]: undefined },
    }))
    cancelAutosave(id)
    autosaveTimers.set(id, setTimeout(() => {
      autosaveTimers.delete(id)
      void get().flushTaskConfig(id).catch(() => {})
    }, AUTOSAVE_DELAY_MS))
  },

  flushTaskConfig: async (id) => {
    cancelAutosave(id)
    const current = autosaveRequests.get(id)
    if (current) {
      try { await current.request }
      catch (error) {
        // A newer edit has its own save attempt. Do not retry an unchanged failure in a loop.
        if (get().configDrafts[id] === current.draft) throw error
      }
      return get().flushTaskConfig(id)
    }
    const draft = get().configDrafts[id]
    const task = get().tasks.find(item => item.id === id)
    if (!task || !draft) return
    const updates = Object.fromEntries(Object.entries(draft).filter(([key, value]) =>
      value !== undefined && !sameValue(value, key === 'notify_channels' ? task[key] ?? [] : task[key] ?? '')
    ))
    const request = (async () => {
      try {
        if (Object.keys(updates).length) await get().updateTask(id, updates)
        set((state) => {
          const pending = state.configDrafts[id]
          if (!pending) return state
          const remaining = Object.fromEntries(Object.entries(pending).filter(([key, value]) => !sameValue(value, draft[key])))
          return {
            configDrafts: { ...state.configDrafts, [id]: Object.keys(remaining).length ? remaining : undefined },
            configSaveErrors: { ...state.configSaveErrors, [id]: undefined },
          }
        })
        if (Object.keys(updates).length && !get().configDrafts[id] && get().tasks.some(item => item.id === id)) {
          showNotification('定时任务已保存', { type: 'success', duration: 2500 })
        }
      } catch (error) {
        if (get().configDrafts[id]) {
          const message = error.message || '请重试'
          set((state) => ({ configSaveErrors: { ...state.configSaveErrors, [id]: message } }))
          showNotification(`定时任务保存失败：${message}`, { type: 'error' })
        }
        throw error
      }
    })()
    const pendingRequest = { request, draft }
    autosaveRequests.set(id, pendingRequest)
    try { await request }
    finally { if (autosaveRequests.get(id) === pendingRequest) autosaveRequests.delete(id) }
  },

  runTask: async (id) => {
    if (get().startingTasks[id] || get().runningTasks[id]) return
    set((s) => ({ startingTasks: { ...s.startingTasks, [id]: true } }))
    try {
      while (get().configDrafts[id] && get().tasks.some(task => task.id === id)) {
        await get().flushTaskConfig(id)
      }
      const res = await backendFetch(`/scheduled-tasks/${id}/run`, { method: 'POST' })
      if (!res.ok) {
        const error = await res.json().catch(() => ({}))
        throw new Error(error.error || '启动任务失败，请重试')
      }
      set((s) => ({ runningTasks: { ...s.runningTasks, [id]: true } }))
      // A refresh failure must not turn an accepted run into a retryable start error.
      await get().loadExecutions(id).catch(() => {})
    } finally {
      set((s) => ({ startingTasks: { ...s.startingTasks, [id]: false } }))
    }
  },

  loadTasks: async () => {
    set({ tasksStatus: 'loading' })
    try {
      const res = await backendFetch('/scheduled-tasks')
      if (!res.ok) {
        set({ tasksStatus: 'error' })
        return
      }
      const data = await res.json()
      set({ tasks: Array.isArray(data.tasks) ? data.tasks : [], tasksStatus: 'ready' })
    } catch {
      set({ tasksStatus: 'error' })
    }
  },

  createTask: async (config) => {
    if (!await leaveWebsiteExploration()) return null
    const res = await backendFetch('/scheduled-tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config),
    })
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Request failed' }))
      console.error('[scheduled-tasks] createTask failed:', err)
      return null
    }
    const task = await res.json()
    set((s) => ({ tasks: [task, ...s.tasks], activeTaskId: task.id }))
    useWorksStore.setState({ activeWorkId: null })
    return task
  },

  selectTask: async (id) => {
    if (!await leaveWebsiteExploration()) return
    set({ activeTaskId: id })
    useWorksStore.setState({ activeWorkId: null })
    // Load executions for the selected task
    const res = await backendFetch(`/scheduled-tasks/${id}`)
    if (!res.ok) return
    const data = await res.json()
    set((s) => ({ executions: { ...s.executions, [id]: Array.isArray(data.executions) ? data.executions : [] } }))
  },

  updateTask: (id, updates) => enqueueTaskWrite(id, async () => {
    const res = await backendFetch(`/scheduled-tasks/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updates),
    })
    const updated = await res.json()
    if (!res.ok) throw new Error(updated.error || updated.detail || '更新定时任务失败，请重试')
    set((s) => ({
      tasks: s.tasks.map((t) => (t.id === id ? updated : t)),
    }))
    return updated
  }),

  deleteTask: (id) => enqueueTaskWrite(id, async () => {
    const res = await backendFetch(`/scheduled-tasks/${id}`, { method: 'DELETE' })
    if (!res.ok) {
      const error = await res.json().catch(() => ({}))
      throw new Error(error.error || error.detail || '删除定时任务失败，请重试')
    }
    cancelAutosave(id)
    set((s) => {
      const tasks = s.tasks.filter((t) => t.id !== id)
      const executions = { ...s.executions }
      const configDrafts = { ...s.configDrafts }
      const configSaveErrors = { ...s.configSaveErrors }
      delete executions[id]
      delete configDrafts[id]
      delete configSaveErrors[id]
      return {
        tasks,
        executions,
        configDrafts,
        configSaveErrors,
        activeTaskId: s.activeTaskId === id ? null : s.activeTaskId,
      }
    })
  }),

  loadExecutions: async (taskId) => {
    const res = await backendFetch(`/scheduled-tasks/${taskId}`)
    if (!res.ok) return
    const data = await res.json()
    set((s) => ({
      executions: { ...s.executions, [taskId]: Array.isArray(data.executions) ? data.executions : [] },
      runningTasks: { ...s.runningTasks, [taskId]: Boolean(data.running) },
    }))
  },
}))
