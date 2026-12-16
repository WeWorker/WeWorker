import type { AddressInfo, Server } from 'node:net'
import express from 'express'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createToolCenterRouter } from '../tool-center-routes.js'

const state = {
  revision: 'v1',
  tools: [
    { id: 'example.list', safety: 'read', enabled: true, canPreview: true, executable: 'hidden-path' },
    { id: 'example.save', safety: 'write', enabled: true, canPreview: true },
  ],
  agents: [{ id: 'reader', name: '示例应用', token: 'placeholder-unavailable' }],
  accounts: [{ id: 'demo', label: '示例账号', credential: 'placeholder-credential' }],
  grants: [{ id: 'grant', toolId: 'example.list', safety: 'read', agentId: 'reader', accountId: 'demo', expiresAt: '2030-01-01T00:00:00Z' }],
}
const token = 'test-placeholder'
const headers = { 'X-WeWorker-Auth': 'placeholder-http', 'X-WeWorker-Management': token, 'Content-Type': 'application/json' }
const change = { action: 'grant', revision: 'v1', toolId: 'example.list', agentId: 'reader', accountId: 'demo', safety: 'read', expiresAt: new Date(Date.now() + 60000).toISOString() }
const servers: Server[] = []
async function setup(secret = token, initial = state) {
  const core = {
    readToolCenter: vi.fn(async () => initial),
    changeToolCenter: vi.fn(async () => state),
    previewTool: vi.fn(async () => ({ status: 'empty', count: 0, rows: ['private'] })),
  }
  const app = express()
  app.use('/tool-center', createToolCenterRouter(secret, core))
  const server = app.listen(0, '127.0.0.1')
  servers.push(server)
  await new Promise<void>(resolve => server.once('listening', resolve))
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/tool-center'
  return {
    ...core, url, get: (extra = {}) => fetch(url, { headers: { ...headers, ...extra } }),
    post: (data: unknown) => fetch(url, { method: 'POST', headers, body: JSON.stringify(data) }),
  }
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

describe('desktop tool management', () => {
  it('requires desktop auth even in standalone development mode and pins the UI origin', async () => {
    const api = await setup()
    expect((await api.get({ 'X-WeWorker-Management': 'other' })).status).toBe(401)
    expect((await api.get({ Origin: 'https://example.org' })).status).toBe(403)
    expect((await api.get({ Origin: '' })).status).toBe(403)
    expect((await api.get({ Origin: 'null' })).status).toBe(403)
    expect(api.readToolCenter).not.toHaveBeenCalled()
    expect((await (await setup('')).get()).status).toBe(401)
  })

  it('accepts a desktop caller only for eligible account-bound read tools', async () => {
    const grant = { ...change, agentId: 'desktop:chat' }
    expect((await (await setup()).post(grant)).status).toBe(409)
    const api = await setup(token, { ...state, tools: state.tools.map(tool => ({
      ...tool, accountRequired: true, canGrantDesktop: true,
    })) })
    expect((await api.post({ ...grant, toolId: 'example.save', safety: 'write' })).status).toBe(409)
    expect((await api.post(grant)).status).toBe(200)
    expect(api.changeToolCenter).toHaveBeenCalledTimes(1)
  })

  it('restricts responses to display fields and clears cache eligibility', async () => {
    const api = await setup()
    const response = await api.get()
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const text = await response.text()
    expect(text).toContain('example.list')
    expect(text).not.toMatch(/placeholder|credential|hidden-path/)
  })

  it('rejects stale, tampered and unaudited grants before mutation', async () => {
    const api = await setup()
    for (const patch of [
      { revision: 'v0' }, { safety: 'write' }, { accountId: 'not-registered' },
      { agentId: 'guest' }, { toolId: 'example.missing' }, { expiresAt: '2000-01-01T00:00:00Z' },
    ]) expect((await api.post({ ...change, ...patch })).status).toBe(409)
    for (const patch of [{ __confirmed: true }, { action: 'install' }, { path: 'unexpected' }]) {
      expect((await api.post({ ...change, ...patch })).status).toBe(400)
    }
    expect(api.changeToolCenter).not.toHaveBeenCalled()
    for (const request of [
      change, { action: 'disable', revision: 'v1', toolId: change.toolId },
      { action: 'enable', revision: 'v1', toolId: change.toolId },
      { action: 'revoke', revision: 'v1', grantId: 'grant' },
    ]) {
      expect((await api.post(request)).status).toBe(200)
      expect(api.changeToolCenter).toHaveBeenLastCalledWith(request)
    }
    expect(api.changeToolCenter).toHaveBeenCalledTimes(4)
  })

  it('never tries a write, forwards no arbitrary arguments and returns no raw results', async () => {
    const api = await setup()
    const request = { action: 'preview', revision: 'v1', toolId: 'example.list', accountId: 'demo' }
    expect((await api.post({ ...request, toolId: 'example.save' })).status).toBe(403)
    expect((await api.post({ ...request, args: {} })).status).toBe(400)
    expect(await (await api.post(request)).json()).toEqual({ status: 'empty', count: 0 })
    expect(api.previewTool).toHaveBeenCalledTimes(1)
    expect(api.changeToolCenter).not.toHaveBeenCalled()
  })

  it('never retries or echoes confidential Core errors', async () => {
    const api = await setup()
    api.changeToolCenter.mockRejectedValueOnce(new Error('placeholder-secret'))
    const response = await api.post(change)
    expect(response.status).toBe(409)
    expect(await response.text()).not.toContain('placeholder-secret')
    expect(api.changeToolCenter).toHaveBeenCalledTimes(1)
  })
})
