import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cancelWeixinQrSession } from '../weixin-qr-cancel.js'
import { changeChannelConfiguration, createChannelMutationQueue, getChannelConfiguration, isChannelType, publicChannelSettings } from '../channels/channel-configurations.js'
import { DEFAULT_CHANNEL_TYPES } from '../channels/channel-types.js'
import { hasDefaultChannelCredentials, syncDefaultChannels } from '../channels/sync-default-channels.js'
import { normalizeOwnerPermissionLevel, validateOwnerUserId } from '../channels/channel-permissions.js'
import { resolveWeixinToken } from '../channels/sync-weixin-channel.js'
import { assertAllowedWeixinBaseUrl, buildAllowedWeixinBaseUrls } from '../channel-egress.js'

// Execute the real route bodies without starting the rest of the backend (or
// connecting to any messaging service). The persistence and queue are real.
const paths = new Set(['/settings/channels', '/settings/channels/configuration', '/settings/weixin/qr-start', '/settings/weixin/qr-poll', '/settings/weixin/qr-cancel'])
const functions = new Set(['assertWecomBotNotUsedByAgent', 'assertWeixinTokenNotUsedByAgent', 'syncChannelSettings', 'applyChannelProfile', 'startConfiguredChannels'])
const tree = ts.createSourceFile('server.ts', fs.readFileSync(new URL('../server.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true)
const routeSource = ts.transpileModule(tree.statements.filter(statement => {
  if (ts.isFunctionDeclaration(statement)) return functions.has(statement.name?.text ?? '')
  if (ts.isVariableStatement(statement)) return statement.declarationList.declarations.some(declaration => ['queueChannelMutation', '_weixinQrState'].includes(declaration.name.getText(tree)))
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false
  const [route] = statement.expression.arguments
  return statement.expression.expression.getText(tree) === 'app.post' && route && ts.isStringLiteral(route) && paths.has(route.text)
}).map(statement => statement.getText(tree)).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText

let config: typeof import('../config.js')
let fixtureDir: string
beforeEach(async () => {
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weworker-default-channel-'))
  vi.spyOn(os, 'homedir').mockReturnValue(fixtureDir)
  vi.stubEnv('WEWORKER_TEST_MASTER_KEY', '0123456789abcdef0123456789abcdef')
  vi.resetModules()
  config = await import('../config.js')
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  fs.rmSync(fixtureDir, { recursive: true, force: true })
})

type Response = { status: (code: number) => Response; json: (body: unknown) => void; setHeader: () => void }
function harness() {
  const routes = new Map<string, (req: { body: unknown }, res: Response) => Promise<void>>()
  let unblockStop: () => void = () => {}
  const stopGate = new Promise<void>(resolve => { unblockStop = resolve })
  const running = new Set<string>(['agent:fixture'])
  const events: string[] = []
  const start = (type: string) => async () => {
    expect([...running].filter(name => !name.startsWith('agent:') && name !== type)).toEqual([])
    running.add(type)
    events.push(`start:${type}`)
  }
  const context = vm.createContext({
    app: { post: (url: string, handler: (req: { body: unknown }, res: Response) => Promise<void>) => routes.set(url, handler) },
    getSettings: config.getSettings, updateSettings: config.updateSettings,
    cancelWeixinQrSession, changeChannelConfiguration, createChannelMutationQueue, getChannelConfiguration, isChannelType, publicChannelSettings,
    DEFAULT_CHANNEL_TYPES, hasDefaultChannelCredentials, syncDefaultChannels,
    normalizeOwnerPermissionLevel, validateOwnerUserId, resolveWeixinToken, assertAllowedWeixinBaseUrl,
    ALLOWED_WEIXIN_BASE_URLS: buildAllowedWeixinBaseUrls(''),
    findAgentByBotId: () => null, findAgentByWeixinToken: () => null,
    channelQrId: () => 'fixture-session',
    fetchQRCode: async () => ({ qrcode: 'fixture-qr', qrcode_img_content: 'fixture-image' }),
    pollQRStatus: async () => ({ status: 'confirmed', bot_token: 'fixture-weixin-token' }),
    channelLog: { error: vi.fn() },
    channelManager: { unregister: async (type: string) => {
      if (!running.has(type)) return
      events.push(`stop:${type}`)
      if (type === 'feishu') await stopGate
      running.delete(type)
      events.push(`stopped:${type}`)
    } },
    startAllDedicatedAgents: async () => { events.push('dedicated-start') },
    syncAppBotChannel: (type: string) => start(type)(), syncWecomChannel: start('wecom'), syncWeixinChannel: start('weixin'),
  })
  vm.runInContext(routeSource, context)
  async function post(url: string, body: unknown = {}) {
    let code = 200
    let payload: unknown
    const res: Response = { status: value => { code = value; return res }, json: value => { payload = value }, setHeader: () => {} }
    await routes.get(url)!({ body }, res)
    return { code, payload }
  }
  return { post, unblockStop, running, events, start: () => vm.runInContext('startConfiguredChannels()', context) }
}

it('retains credentials and starts only the first complete enabled default on restart', async () => {
  const settingsPath = path.join(fixtureDir, '.weworker', 'settings.json')
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
  fs.writeFileSync(settingsPath, JSON.stringify({ channels: {
    wecom: { enabled: true, bot_id: 'fixture-wecom', secret: 'fixture-wecom-secret' },
    feishu: { enabled: true, app_id: 'fixture-feishu', app_secret: 'fixture-feishu-secret' },
    qq: { enabled: true, app_id: 'fixture-incomplete-qq' },
  } }))
  await config.initSettings()
  const h = harness()
  await h.start()
  expect(h.events).toEqual(['start:feishu', 'dedicated-start'])
  config.resetSettingsStateForTests()
  await config.initSettings()
  const settings = config.getSettings()
  expect(settings.channels.wecom).toMatchObject({ enabled: false, secret: '' })
  expect(settings.channels.qq).toMatchObject({ enabled: false, app_id: '' })
  expect(settings.channel_configurations?.['legacy-qq'].config).toMatchObject({ enabled: false, app_id: 'fixture-incomplete-qq' })
  expect(settings.active_channel_configurations).toEqual({ feishu: 'legacy-feishu' })
  expect(settings.channel_configurations?.['legacy-wecom'].config).toMatchObject({ enabled: false, secret: 'fixture-wecom-secret' })
  expect(fs.readFileSync(settingsPath, 'utf8')).not.toContain('fixture-wecom-secret')
})

it('resolves multiple explicit legacy enables in card order and preserves both profiles', async () => {
  await config.initSettings()
  const h = harness()
  expect((await h.post('/settings/channels', {
    wecom: { enabled: true, bot_id: 'fixture-wecom', secret: 'fixture-wecom-secret' },
    qq: { enabled: true, app_id: 'fixture-qq', app_secret: 'fixture-qq-secret' },
  })).code).toBe(200)
  expect([...h.running]).toEqual(['agent:fixture', 'qq'])
  const settings = config.getSettings()
  expect(settings.channels.wecom).toMatchObject({ enabled: false, secret: '' })
  expect(settings.channel_configurations?.['legacy-wecom'].config).toMatchObject({ enabled: false, secret: 'fixture-wecom-secret' })
  expect(settings.active_channel_configurations).toEqual({ qq: 'legacy-qq' })
})

it.each([false, true])('serializes legacy changes and WeChat QR completion (profile-bound: %s)', async profileBound => {
  await config.initSettings()
  const h = harness()
  const channels = '/settings/channels'
  expect((await h.post(channels, { feishu: { enabled: true, app_id: 'fixture-feishu', app_secret: 'fixture-feishu-secret' } })).code).toBe(200)
  expect((await h.post(channels, { qq: { enabled: true } })).code).toBe(400)
  expect([...h.running]).toEqual(['agent:fixture', 'feishu'])
  const profile = profileBound ? (await h.post(`${channels}/configuration`, { channel: 'weixin', action: 'add' })).payload as { selected_id: string } : undefined
  expect((await h.post('/settings/weixin/qr-start', { profile_id: profile?.selected_id })).code).toBe(200)
  h.events.length = 0
  const legacy = h.post(channels, { qq: { enabled: true, app_id: 'fixture-qq', app_secret: 'fixture-qq-secret' } })
  await vi.waitFor(() => expect(h.events).toEqual(['stop:feishu']))
  const qr = h.post('/settings/weixin/qr-poll', { session_id: 'fixture-session' })
  expect(config.getSettings().channels.weixin.enabled).toBe(false)
  h.unblockStop()
  expect((await legacy).code).toBe(200)
  expect(await qr).toMatchObject({ code: 200, payload: { status: 'confirmed' } })
  expect(h.events).toEqual(['stop:feishu', 'stopped:feishu', 'start:qq', 'stop:qq', 'stopped:qq', 'start:weixin'])
  expect([...h.running]).toEqual(['agent:fixture', 'weixin'])
  const settings = config.getSettings()
  expect(settings.channels.qq).toMatchObject({ enabled: false, app_secret: '' })
  expect(settings.channels.feishu).toMatchObject({ enabled: false, app_secret: '' })
  expect(settings.channel_configurations?.['legacy-qq'].config).toMatchObject({ enabled: false, app_secret: 'fixture-qq-secret' })
  expect(settings.channel_configurations?.['legacy-feishu'].config).toMatchObject({ enabled: false, app_secret: 'fixture-feishu-secret' })
  expect(settings.channels.weixin).toMatchObject({ enabled: true, token: 'fixture-weixin-token' })
  expect((await h.post(channels, { weixin: { enabled: false } })).code).toBe(200)
  expect([...h.running]).toEqual(['agent:fixture'])
})
