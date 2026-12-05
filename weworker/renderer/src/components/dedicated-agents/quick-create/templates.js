// BotHub 模板入口：从仓库根 bothub/ 加载蓝图包（blueprint.json + intro.md + skill/ 技能包），
// 渲染与校验逻辑统一在 blueprint-engine.js（纯函数，node --test 直接可测）。
// 新增/修改内置 Bot：见 bothub/README.md（一个 Bot 一个文件夹，无需改代码）。
import {
  buildDailyCron,
  buildTemplateDescription,
  buildTemplateExamples,
  buildTemplateSiteIds,
  buildTemplateTasks,
  compileSkillMarkdown,
  describeCron,
  findTemplateIn,
  isQuestionEmpty,
  loadBlueprints,
  normalizeAliyunCredential,
  normalizeQccKey,
  normalizeTencentCredential,
  parseMembers,
  renderSkillFiles,
  renderTemplateSkill,
  templateQuestions,
  validateTemplateAnswers,
  validateTemplateQuestion,
  visibleTemplateQuestions,
} from './blueprint-engine.js'

export {
  buildDailyCron,
  buildTemplateDescription,
  buildTemplateExamples,
  buildTemplateSiteIds,
  buildTemplateTasks,
  compileSkillMarkdown,
  describeCron,
  findTemplateIn,
  isQuestionEmpty,
  normalizeAliyunCredential,
  normalizeQccKey,
  normalizeTencentCredential,
  parseMembers,
  renderSkillFiles,
  renderTemplateSkill,
  templateQuestions,
  validateTemplateAnswers,
  validateTemplateQuestion,
  visibleTemplateQuestions,
}

/**
 * 把一个蓝图包组装成蓝图对象：skill/SKILL.md 编译为行数组，skill/ 下的其他文件作为资源，
 * intro.md 作为介绍页。文件内容按「目录名 → 内容」映射传入（Vite 走 import.meta.glob，node 测试走 fs）。
 */
export function assembleBlueprintPackage({ blueprint, skill, files, intro }) {
  if (!blueprint) throw new Error('缺少 blueprint.json')
  if (typeof skill !== 'string' || !skill.trim()) throw new Error('缺少 skill/SKILL.md（技能正文文件是必需的）')
  return {
    ...blueprint,
    skill: compileSkillMarkdown(skill),
    skillFiles: files && typeof files === 'object' ? files : {},
    ...(typeof intro === 'string' && intro.trim() ? { introMarkdown: intro } : {}),
  }
}

// Vite 在编译期把 import.meta.glob(...) 调用展开为静态 import（构建产物即包含蓝图）；
// node 环境该 API 不存在，调用抛错被捕获后得到空清单（测试直接从
// blueprint-engine.js + bothub/ 磁盘加载，见 __tests__/quick-create-templates.test.js）。
function globBothub() {
  try {
    // 注意：import.meta.glob 的模式必须是字符串字面量（Vite 编译期静态分析）。
    const blueprints = import.meta.glob('../../../../../../bothub/*/blueprint.json', { eager: true, import: 'default' })
    const intros = import.meta.glob('../../../../../../bothub/*/intro.md', { eager: true, query: '?raw', import: 'default' })
    const skillFiles = import.meta.glob('../../../../../../bothub/*/skill/**/*', { eager: true, query: '?raw', import: 'default' })
    const index = import.meta.glob('../../../../../../bothub/index.json', { eager: true, import: 'default' })
    return { blueprints, intros, skillFiles, index }
  } catch {
    return null
  }
}

function dirOf(globKey) {
  // '…/bothub/<bot-id>/blueprint.json' → '<bot-id>'
  const match = /bothub\/([^/]+)\/[^/]+$/.exec(String(globKey))
  return match ? match[1] : ''
}

/** '…/bothub/<bot-id>/skill/<相对路径>' → { botId, relative }；SKILL.md 是正文，其余是资源。 */
function splitSkillKey(globKey) {
  const match = /bothub\/([^/]+)\/skill\/(.+)$/.exec(String(globKey))
  return match ? { botId: match[1], relative: match[2] } : null
}

const globbed = globBothub()
const rawBlueprints = (() => {
  if (!globbed) return []
  const byDir = new Map()
  for (const [key, value] of Object.entries(globbed.blueprints)) byDir.set(dirOf(key), { blueprint: value })
  for (const [key, value] of Object.entries(globbed.intros)) {
    const entry = byDir.get(dirOf(key))
    if (entry) entry.intro = value
  }
  for (const [key, value] of Object.entries(globbed.skillFiles)) {
    const split = splitSkillKey(key)
    const entry = split && byDir.get(split.botId)
    if (!entry) continue
    if (split.relative === 'SKILL.md') entry.skill = value
    else (entry.files ??= {})[split.relative] = value
  }
  // 展示顺序以 index.json 的 order 为准（glob 返回按路径字母序）。
  const order = Object.values(globbed.index)[0]?.order
  const dirs = Array.isArray(order) ? order : [...byDir.keys()].sort()
  const assembled = []
  const errors = []
  for (const dir of dirs) {
    try {
      assembled.push(assembleBlueprintPackage(byDir.get(dir) || {}))
    } catch (error) {
      errors.push(`${dir}: ${error.message}`)
    }
  }
  if (errors.length) console.warn('[bothub] 蓝图包加载失败：', errors.join('；'))
  return assembled
})()

const { templates: loadedTemplates, errors: blueprintErrors } = loadBlueprints(rawBlueprints)
if (blueprintErrors.length) console.warn('[bothub] 蓝图加载失败：', blueprintErrors.join('；'))

/** 内置模板清单（展示顺序即 bothub/index.json 的 order）。 */
export const BUILT_IN_TEMPLATES = loadedTemplates

export function findTemplate(templateId) {
  return findTemplateIn(BUILT_IN_TEMPLATES, templateId)
}
