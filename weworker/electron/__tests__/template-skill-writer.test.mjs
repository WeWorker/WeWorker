import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  TemplateSkillWriteError,
  normalizeTemplateSkillMarkdown,
  writeTemplateSkillLocally,
} from '../template-skill-writer.js'
import {
  compileSkillMarkdown,
  normalizeBlueprint,
  renderSkillFiles,
  renderTemplateSkill,
} from '../../renderer/src/components/dedicated-agents/quick-create/blueprint-engine.js'

// 运行时加载器（templates.js）依赖 Vite 的 import.meta.glob，node 下是空清单；这里直接从 bothub/ 磁盘组装蓝图。
const BOTHUB_DIR = fileURLToPath(new URL('../../../bothub', import.meta.url))
function loadPackage(id) {
  const dir = path.join(BOTHUB_DIR, id)
  const files = {}
  const walk = (current, prefix) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(path.join(current, entry.name), relative)
      else if (relative !== 'SKILL.md') files[relative] = fs.readFileSync(path.join(current, entry.name), 'utf8')
    }
  }
  walk(path.join(dir, 'skill'), '')
  return normalizeBlueprint({
    ...JSON.parse(fs.readFileSync(path.join(dir, 'blueprint.json'), 'utf8')),
    skill: compileSkillMarkdown(fs.readFileSync(path.join(dir, 'skill', 'SKILL.md'), 'utf8')),
    skillFiles: files,
  })
}

function fixtureLocations(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weworker-template-skill-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return {
    libraryDir: path.join(root, 'private'),
    runtimeSkillsDir: path.join(root, 'public'),
  }
}

test('writes an allowed built-in template Skill to the private library', t => {
  const locations = fixtureLocations(t)
  const result = writeTemplateSkillLocally({
    templateId: 'invoice-self-check-helper',
    name: 'invoice-self-check-helper',
    markdown: '---\nname: wrong-name\ndescription: fixture\n---\n\nbody',
  }, locations)

  assert.equal(result.name, 'invoice-self-check-helper')
  assert.equal(result.scope, 'private')
  assert.equal(
    fs.readFileSync(path.join(locations.libraryDir, result.name, 'SKILL.md'), 'utf8'),
    result.markdown,
  )
  assert.match(result.markdown, /^---\nname: invoice-self-check-helper$/m)
  assert.match(result.markdown, /^allowed-tools: Bash\(webcli call \*\)$/m)
})

test('allows only retry suffixes for the matching built-in template', t => {
  const locations = fixtureLocations(t)
  const result = writeTemplateSkillLocally({
    templateId: 'apikey-usage-helper',
    name: 'apikey-usage-helper-2',
    markdown: 'fixture body',
  }, locations)
  assert.equal(result.name, 'apikey-usage-helper-2')

  assert.throws(() => writeTemplateSkillLocally({
    templateId: 'apikey-usage-helper',
    name: '../outside',
    markdown: 'fixture body',
  }, locations), TemplateSkillWriteError)
  assert.throws(() => writeTemplateSkillLocally({
    templateId: 'unknown-template',
    name: 'apikey-usage-helper-3',
    markdown: 'fixture body',
  }, locations), TemplateSkillWriteError)
})

test('preserves cross-scope duplicate detection', t => {
  const locations = fixtureLocations(t)
  const publicSkill = path.join(locations.runtimeSkillsDir, 'invoice-self-check-helper')
  fs.mkdirSync(publicSkill, { recursive: true })
  fs.writeFileSync(path.join(publicSkill, 'SKILL.md'), 'fixture')

  assert.throws(() => writeTemplateSkillLocally({
    templateId: 'invoice-self-check-helper',
    name: 'invoice-self-check-helper',
    markdown: 'fixture body',
  }, locations), error => error.code === 'SKILL_EXISTS' && /已存在/.test(error.message))
})

test('measures the normalized Skill with its UTF-8 byte length', t => {
  const locations = fixtureLocations(t)
  assert.throws(() => writeTemplateSkillLocally({
    templateId: 'invoice-self-check-helper',
    name: 'invoice-self-check-helper',
    markdown: '中'.repeat(70_000),
  }, locations), error => error.code === 'SKILL_TOO_LARGE')
})

test('writes the real invoice template package without a loopback HTTP request', t => {
  const locations = fixtureLocations(t)
  const template = loadPackage('invoice-self-check-helper')
  const source = renderTemplateSkill(template, template.defaultAnswers)
  const files = renderSkillFiles(template, template.defaultAnswers)
  // 脚本拆成资源文件后 SKILL.md 变小了，整个包仍然是会触发 loopback 限制的体量。
  const packageBytes = Buffer.byteLength(source, 'utf8')
    + Object.values(files).reduce((sum, content) => sum + Buffer.byteLength(content, 'utf8'), 0)
  assert.ok(packageBytes > 32 * 1024)
  assert.deepEqual(Object.keys(files).sort(), ['scripts/verify-invoice-aliyun.js', 'scripts/verify-invoice-tencent.js'])

  const result = writeTemplateSkillLocally({
    templateId: template.id,
    name: template.skillName,
    markdown: source,
    files,
  }, locations)
  assert.equal(result.name, template.skillName)
  const skillDir = path.join(locations.libraryDir, template.skillName)
  assert.ok(fs.existsSync(path.join(skillDir, 'SKILL.md')))
  for (const [relative, content] of Object.entries(files)) {
    assert.equal(fs.readFileSync(path.join(skillDir, ...relative.split('/')), 'utf8'), content)
  }
})

test('writes resource files next to SKILL.md and allows the fannisi template', t => {
  const locations = fixtureLocations(t)
  const result = writeTemplateSkillLocally({
    templateId: 'fannisi-reimburse-helper',
    name: 'fannisi-reimburse-helper',
    markdown: 'fixture body',
    files: { 'scripts/run.js': 'const a = 1;\n', 'notes/data.txt': 'hello' },
  }, locations)
  assert.equal(result.name, 'fannisi-reimburse-helper')
  const skillDir = path.join(locations.libraryDir, result.name)
  assert.equal(fs.readFileSync(path.join(skillDir, 'scripts', 'run.js'), 'utf8'), 'const a = 1;\n')
  assert.equal(fs.readFileSync(path.join(skillDir, 'notes', 'data.txt'), 'utf8'), 'hello')
})

test('rejects unsafe resource paths, non-text content and oversized files', t => {
  const locations = fixtureLocations(t)
  const write = files => writeTemplateSkillLocally({
    templateId: 'invoice-self-check-helper',
    name: 'invoice-self-check-helper',
    markdown: 'fixture body',
    files,
  }, locations)
  assert.throws(() => write({ '../escape.js': 'x' }), TemplateSkillWriteError)
  assert.throws(() => write({ 'a/../b.js': 'x' }), TemplateSkillWriteError)
  assert.throws(() => write({ 'SKILL.md': 'x' }), TemplateSkillWriteError)
  assert.throws(() => write({ 'x.js': 1 }), TemplateSkillWriteError)
  assert.throws(() => write({ 'big.txt': 'a'.repeat(256 * 1024 + 1) }), error => error.code === 'SKILL_TOO_LARGE')
  // 任何一项不合法都不能留下半个 Skill 目录。
  assert.equal(fs.existsSync(path.join(locations.libraryDir, 'invoice-self-check-helper')), false)
})

test('accepts every Bot listed in bothub/index.json and caps the file count', t => {
  const locations = fixtureLocations(t)
  const index = JSON.parse(fs.readFileSync(path.join(BOTHUB_DIR, 'index.json'), 'utf8'))
  // 本地 IPC 写入器是白名单制：index.json 里的每个 Bot 都必须能通过它创建，否则用户会卡在最后一步。
  for (const id of index.order) {
    const result = writeTemplateSkillLocally({ templateId: id, name: id, markdown: 'fixture body' }, locations)
    assert.equal(result.name, id)
  }
  const many = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`scripts/f${i}.js`, 'x']))
  assert.throws(() => writeTemplateSkillLocally({
    templateId: 'invoice-self-check-helper',
    name: 'invoice-self-check-helper-2',
    markdown: 'fixture body',
    files: many,
  }, locations), error => error.code === 'SKILL_TOO_LARGE')
})

test('normalization matches the backend frontmatter contract', () => {
  const markdown = normalizeTemplateSkillMarkdown('plain body', 'invoice-self-check-helper')
  assert.match(markdown, /^---\nname: invoice-self-check-helper\ndescription: "invoice-self-check-helper"\nallowed-tools: Bash\(webcli call \*\)\n---\n\nplain body\n$/)
})
