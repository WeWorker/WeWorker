import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => ({ root: '' }))
vi.mock('../config.js', () => ({
  getConfigDirectory: () => fixture.root,
  ensureUserDirectory: () => fixture.root,
  getUserDirectory: () => fixture.root,
  ensureProjectsDirectory: () => {
    const directory = path.join(fixture.root, 'projects')
    fs.mkdirSync(directory, { recursive: true })
    return directory
  },
  ensureProjectDirectory: (...segments: string[]) => {
    const directory = path.join(fixture.root, 'projects', ...segments)
    fs.mkdirSync(directory, { recursive: true })
    return directory
  },
  expandHomePath: (value: string) => value,
  getSettings: () => ({ channels: { wecom: {}, weixin: {} } }),
}))
vi.mock('../agent.js', () => ({ clearStoredConversationCompaction: vi.fn() }))
vi.mock('../adapter-parser.js', () => ({ parseAllAdapters: () => new Map() }))
vi.mock('../dedicated-agents/agent-channel.js', () => ({
  getAgentChannelStatus: () => ({ status: 'stopped' }),
  agentChannelKey: (id: string) => `agent:${id}`,
  startAgentChannel: vi.fn(), stopAgentChannel: vi.fn(), restartAgentChannel: vi.fn(),
}))
vi.mock('../dedicated-agents/agent-runtime.js', () => ({ removeAgentRuntime: vi.fn() }))
vi.mock('../dedicated-agents/skill-import.js', () => ({}))
vi.mock('../dedicated-agents/skill-updates.js', () => ({ listSkillUpdates: () => [], updateSkillWithHistory: vi.fn() }))
// Keep cron statics real, but never leave timers behind in the test process.
vi.mock('../scheduler.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../scheduler.js')>(),
  scheduler: { register: vi.fn(), unregister: vi.fn() },
}))

import { registerDedicatedAgentRoutes } from '../dedicated-agents/routes.js'
import { setMasterKeyForTests } from '../secret-store.js'
import * as works from '../works-store.js'

let handlers: Map<string, Function>
let libraryDir: string
beforeEach(() => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'weworker-agent-skill-package-'))
  vi.stubEnv('WEWORKER_DEDICATED_AGENTS_FILE', path.join(fixture.root, 'agents.json'))
  setMasterKeyForTests('00112233445566778899aabbccddeeff')
  works._initTestDb()
  libraryDir = path.join(fixture.root, 'skill-library')
  handlers = new Map()
  const app = Object.fromEntries(['get', 'post', 'put', 'patch', 'delete'].map(method => [method,
    (route: string, handler: Function) => handlers.set(`${method} ${route}`, handler)]))
  registerDedicatedAgentRoutes(app as any, {
    skillLocations: () => ({ runtimeSkillsDir: path.join(fixture.root, 'runtime-skills'), libraryDir }),
  })
})
afterEach(() => {
  vi.unstubAllEnvs()
  setMasterKeyForTests(null)
  fs.rmSync(fixture.root, { recursive: true, force: true })
})

async function call(route: string, body = {}, params = {}) {
  let code = 200
  let data: any
  const response = { status(value: number) { code = value; return this }, json(value: unknown) { data = value } }
  await handlers.get(route)!({ body, params, query: {} }, response)
  return { code, data }
}

const markdown = '---\nname: invoice-self-check-helper\ndescription: fixture\n---\n\n# 发票自查助手\n'

it('installs a skill package with resource files and reads them back', async () => {
  const created = await call('post /dedicated-agents/skills', {
    skill_name: 'invoice-self-check-helper',
    markdown,
    files: { 'scripts/verify.js': 'const a = 1;\n', 'notes/data.txt': 'hello' },
  })
  expect(created.code).toBe(200)
  expect(fs.readFileSync(path.join(libraryDir, 'invoice-self-check-helper', 'scripts', 'verify.js'), 'utf8')).toBe('const a = 1;\n')
  expect(fs.readFileSync(path.join(libraryDir, 'invoice-self-check-helper', 'notes', 'data.txt'), 'utf8')).toBe('hello')

  const read = await call('get /dedicated-agents/skills/:name', {}, { name: 'invoice-self-check-helper' })
  expect(read.code).toBe(200)
  expect(read.data.markdown).toContain('# 发票自查助手')
  expect(read.data.files).toEqual({ 'scripts/verify.js': 'const a = 1;\n', 'notes/data.txt': 'hello' })
})

it('still creates a plain SKILL.md skill when no files are sent', async () => {
  const created = await call('post /dedicated-agents/skills', { skill_name: 'plain-skill', markdown: '# 正文\n' })
  expect(created.code).toBe(200)
  expect(fs.existsSync(path.join(libraryDir, 'plain-skill', 'SKILL.md'))).toBe(true)
  const read = await call('get /dedicated-agents/skills/:name', {}, { name: 'plain-skill' })
  expect(read.data.files).toEqual({})
})

it('omits binary resources when reading a skill back', async () => {
  const created = await call('post /dedicated-agents/skills', {
    skill_name: 'with-binary', markdown: '# x\n', files: { 'scripts/run.js': 'const a = 1;\n' },
  })
  expect(created.code).toBe(200)
  fs.writeFileSync(path.join(libraryDir, 'with-binary', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00]))
  const read = await call('get /dedicated-agents/skills/:name', {}, { name: 'with-binary' })
  expect(read.data.files).toEqual({ 'scripts/run.js': 'const a = 1;\n' })
})

it('rejects unsafe resource paths, oversized files and non-text content', async () => {
  const traversal = await call('post /dedicated-agents/skills', {
    skill_name: 'bad-path', markdown: '# x\n', files: { '../escape.js': 'x' },
  })
  expect(traversal.code).toBe(400)
  expect(fs.existsSync(path.join(fixture.root, 'escape.js'))).toBe(false)
  expect(fs.existsSync(path.join(libraryDir, 'bad-path'))).toBe(false)

  const oversized = await call('post /dedicated-agents/skills', {
    skill_name: 'big-file', markdown: '# x\n', files: { 'big.txt': 'a'.repeat(256 * 1024 + 1) },
  })
  expect(oversized.code).toBe(400)

  const nonText = await call('post /dedicated-agents/skills', {
    skill_name: 'non-text', markdown: '# x\n', files: { 'x.js': 1 },
  })
  expect(nonText.code).toBe(400)
})
