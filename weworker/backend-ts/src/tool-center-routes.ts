import express from 'express'
import { z } from 'zod'
import { isAuthorizedHttpRequest } from './http-security.js'

// Only deployment-owned IDs can cross this boundary. Creating accounts, installing
// binaries and changing command bindings are deliberately outside this API.
const id = z.string().min(1).max(512).regex(/^[\w.:@-]+$/)
const safety = z.enum(['read', 'write'])
const expiresAt = z.string().datetime()
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('enable'), revision: id, toolId: id }),
  z.strictObject({ action: z.literal('disable'), revision: id, toolId: id }),
  z.strictObject({ action: z.literal('revoke'), revision: id, grantId: id }),
  z.strictObject({ action: z.literal('grant'), revision: id, toolId: id, agentId: id, accountId: id, safety, expiresAt }),
  z.strictObject({ action: z.literal('preview'), revision: id, toolId: id, accountId: id }),
])

// Strip everything else, in particular credential handles, raw results, argv and
// host-only configuration. A display label for an account must already be masked.
const label = z.string().max(1024)
const snapshot = z.object({
  revision: id,
  tools: z.array(z.object({
    id, title: label.optional(), description: z.string().max(16384).optional(),
    source: label.optional(), version: label.optional(), previousVersion: label.optional(),
    safety, enabled: z.boolean(), available: z.boolean().optional(), reason: label.optional(),
    canPreview: z.boolean().optional(), accountRequired: z.boolean().optional(), canGrantDesktop: z.boolean().optional(),
  })),
  agents: z.array(z.object({ id, name: label })),
  accounts: z.array(z.object({ id, label })),
  grants: z.array(z.object({
    id, toolId: id, agentId: id, accountId: id, safety, expiresAt,
    lastResult: z.string().regex(/^[a-zA-Z_]+$/).max(64).optional().catch(undefined),
  })),
})
const preview = z.object({
  status: z.enum(['ok', 'empty', 'partial', 'login_required', 'denied', 'unavailable', 'failed']),
  count: z.number().int().nonnegative().optional(),
})

interface Management {
  readToolCenter(): Promise<unknown>
  changeToolCenter(request: Exclude<z.infer<typeof command>, {action: 'preview'}>): Promise<unknown>
  previewTool(request: { revision: string; toolId: string; accountId: string }): Promise<unknown>
}

export function createToolCenterRouter(
  token: string,
  core: Management,
) {
  const router = express.Router()
  router.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store')
    // The legacy backend also supports unauthenticated CLI development. That
    // compatibility mode must never make grant administration publicly usable.
    if (!token || !isAuthorizedHttpRequest(req.get('X-WeWorker-Management'), token)) {
      res.status(401).json({ detail: '请从桌面客户端管理工具。' })
      return
    }
    if (req.get('Origin') !== undefined) {
      res.status(403).json({ detail: '请在桌面客户端内操作。' })
      return
    }
    next()
  })

  router.get('/', async (_req, res) => {
    try {
      res.json(snapshot.parse(await core.readToolCenter()))
    } catch {
      res.status(503).json({ detail: '无法读取工具目录，请检查本机工具配置。' })
    }
  })

  router.post('/', express.json({ limit: '8kb' }), async (req, res) => {
    const parsed = command.safeParse(req.body)
    if (!parsed.success || !req.is('application/json')) {
      res.status(400).json({ detail: '请求无效，请重新选择工具和账号。' })
      return
    }
    const request = parsed.data
    try {
      const state = snapshot.parse(await core.readToolCenter())
      const tool = 'toolId' in request && state.tools.find(item => item.id === request.toolId)
      const invalidAccount = 'accountId' in request && (!state.accounts.some(account => account.id === request.accountId)
        || (tool && tool.accountRequired && request.accountId === 'local'))
      if (request.revision !== state.revision || ('toolId' in request && !tool)
        || invalidAccount || (request.action === 'revoke' && !state.grants.some(grant => grant.id === request.grantId))
        || (request.action === 'grant' && (!tool || !tool.enabled || tool.available === false || tool.safety !== request.safety
          || (request.agentId === 'desktop:chat'
            ? !tool.canGrantDesktop || !tool.accountRequired || request.safety !== 'read'
            : !state.agents.some(agent => agent.id === request.agentId))
          || Date.parse(request.expiresAt) <= Date.now()))) {
        res.status(409).json({ detail: '工具或授权已变化，请刷新后重新选择。' })
        return
      }
      if (request.action === 'preview') {
        if (!tool || !tool.enabled || tool.available === false || tool.safety !== 'read' || !tool.canPreview) {
          res.status(403).json({ detail: '此工具不支持只读试用。' })
          return
        }
        const { revision, toolId, accountId } = request
        res.json(preview.parse(await core.previewTool({ revision, toolId, accountId })))
        return
      }
      // Core rechecks revision and bindings atomically at the point of mutation.
      res.json(snapshot.parse(await core.changeToolCenter(request)))
    } catch {
      res.status(409).json({ detail: '未能确认操作结果，请刷新并核实当前状态。' })
    }
  })
  router.use((_err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(400).json({ detail: '请求内容无效。' })
  })
  return router
}
