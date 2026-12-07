import { prepareExplorationConversation, listExplorationConversations, excludeExplorationConversations, markExplorationDeleted, explorationConversation, isExplorationConversation } from './exploration-conversations.js'
import { selectGenerationModel } from './exploration-generation-model.js'
import { workspaceDirectoryForContext } from './workspace-context.js'
import { createSkillManagementRouter, sanitizeSkillDirectoryName } from './skill-management.js'
import { officialSkillBuildTime } from './skill-build-time.js'
import { randomUUID as channelQrId, createHash } from 'node:crypto'
import { changeChannelConfiguration, createChannelMutationQueue, getChannelConfiguration, isChannelType, publicChannelSettings, type ChannelType } from './channels/channel-configurations.js'
import express from 'express'
import { chatTurns as sharedChatTurns } from './chat-turn-lifecycle.js'
import { listScheduledTaskRuns } from './scheduled-task-progress.js'
import { listBackgroundChatRuns } from './background-chat-progress.js'
import { createAssistantSegments } from './chat-assistant-segments.js'
import { createChatRequestStorage } from '../../electron/chat-request-storage.js'
import cors from 'cors'
import { createWebsiteExplorationRouter } from './website-exploration.js'
import { createWebsiteExplorationAdapterRouter } from './website-exploration-adapters.js'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createLogger } from './logger.js'
import { appendWorkLog, configureWorkLogs, readWorkLog, recordWorkLogStream } from './work-log-file.js'
import { registerFileChangeRoutes } from './file-change-access.js'
import { readRouteDiagnostics } from './route-diagnostics-projection.js'
import { z } from 'zod'
import { bridgeStatus } from './bridge-status.js'
import { createAdapterStateRefreshHandler } from './adapter-state-refresh.js'
import { bridgeRpcClient } from './bridge-rpc-client.js'
import { wireWebcliTraceLogging } from './webcli-trace-logger.js'
import { digestWorkLog } from './work-log-digest.js'
import { explorationAgentCoordinator } from './exploration-agent.js'
import {
  expandHomePath,
  getSettings,
  initSettings,
  getUserDirectory,
  getDownloadDirectory,
  getDownloadSubdirectory,
  getUserDirectoryBlacklist,
  getPasteTextAttachmentThreshold,
  getWelcomeFeaturedSiteLimit,
  normalizeMaxChatAttachments,
  normalizePasteTextAttachmentThreshold,
  normalizeWelcomeFeaturedSiteLimit,
  updateSettings,
  getSiteEnabled,
  toggleSite,
  getSiteVisible,
  setSiteVisibility,
  setAllEnabledSitesWelcomeVisibility,
  DEFAULT_RESOURCE_PREVIEW_EXTENSIONS,
  getResourcePreviewExtensions,
  isResourcePreviewExtensionsCustomized,
  updateResourcePreviewExtensions,
  resetResourcePreviewExtensions,
  getOpenBrowserAllowedOrigins,
  normalizeOpenBrowserAllowedOrigin,
  normalizeOpenBrowserAllowedOrigins,
  DEFAULT_MEMORY_BUDGETS,
  DEFAULT_SCHEDULED_TASK_HISTORY_LIMIT,
  normalizeMemoryBudgets,
  normalizeScheduledTaskHistoryLimit,
  type MemoryBudgets,
  type Settings,
} from './config.js'
import { normalizeDownloadSubdirectory } from './download-directory.js'
import {
  normalizeUserDirectoryBlacklist,
  countInvalidBlacklistEntries,
  type UserDirectoryBlacklistEntry,
} from './user-directory-blacklist.js'
import { isAllowedHost, isAllowedOrigin, isAuthorizedHttpRequest, LOCAL_HTTP_PORT, redactSensitive } from './http-security.js'
import { isLlmProtocol, isOpenAiProtocol, normalizeLlmUrlInput, resolveAnthropicEndpoint } from './llm-egress.js'
import {
  ALLOWED_PROVIDER_IDS,
  PROVIDER_BASE_URLS,
  findProviderByWeWorkerBaseUrl,
  PROVIDERS,
  getProvider,
} from './provider-registry.js'
import { listProviderModels, probeTimedMainConnection, probeProviderProtocol, type ProbeTarget } from './provider-model-services.js'
import { modelCatalogConfigPatch, resolveModelCatalogConfig } from './model-catalog-config.js'
import { registerExplorationModelRoutes, explorationConversationSettings } from './exploration-model-settings.js'
import { conversationModels, currentConversationModel, defaultConversationModel, initialConversationContextLimit, parseConversationModel, registerConversationModelRoutes, resolveConversationModelSettings, resolveWorkModelSettings, workModelSelection, type ConversationModel } from './conversation-models.js'
import { activateCheckedModelSettings, prepareCheckedModelSave, type ModelActivationCheck } from './model-settings-activation.js'
import { resolveThinkingEffort } from './thinking-effort.js'
import { activateModelConfiguration, createModelConfiguration, getModelConfiguration, updateModelConfiguration, updatePresetConfiguration, publicProviderSettings, renameModelConfiguration, deleteModelConfiguration, savedModelConfigurationKey } from './model-configurations.js'
import { discoverLocalProviders, importDiscoveredProviders, publicDiscoveredProviders } from './provider-discovery.js'
import { automaticWorkshopUpdate, sharedOpenAiWorkshopAddress, workshopSettingsEdited } from './adapter-workshop-config.js'
import { buildAnthropicAuthHeaders, isAnthropicAuthType } from './anthropic-auth.js'
import { activateBuiltinProvider, builtinProviderAccess, isBuiltinProvider } from './builtin-provider.js'
import { configuredModel, desktopAccountKey } from './provider-config.js'
import { DEFAULT_CONTEXT_LIMIT, MODEL_CONTEXT_LIMIT_ERROR, parseModelContextLimit } from './context-window.js'
import { explorationResetPatch, isAuthorizedModelConfigRequest, resolveWebwrightModelConfig } from './webwright-model-config.js'
import { createOpenAiRelayRegistry } from './anthropic-openai-compat.js'
import { assertAllowedWeixinBaseUrl, buildAllowedWeixinBaseUrls } from './channel-egress.js'
import { agentConversationPermission, resolveDesktopChatPermission } from './chat-permission-mode.js'
import { cancelWeixinQrSession } from './weixin-qr-cancel.js'
import { resolveWeixinToken, syncWeixinChannel } from './channels/sync-weixin-channel.js'
import { isProbeChannel, probeChannel } from './channels/channel-probe.js'
import { normalizeOwnerPermissionLevel, validateOwnerUserId } from './channels/channel-permissions.js'
import { clearAdapterCache, getRegistryDefaultIcon, getRegistryIconById, parseAllAdapters } from './adapter-parser.js'
import type { StaticToolDef } from './adapter-parser.js'
import { toggleDesktopAdapter } from '../../../webcli/adapter-desktop.js'
import { getDesktopAdapterCatalog, refreshDesktopAdapterSkillsIfStale } from './adapter-catalog-cache.js'
import { adapterUpdateErrorMessage, createAdapterUpdates } from './adapter-updates.js'
import { createAdapterHubPublisher, MAX_PUBLISH_BYTES, PublisherError } from './adapter-hub-publisher.js'
import { findAdaptersDirectory, resolveToolsForAdapter } from './adapter-tool-list.js'
import { getOfficialScenarioDefs, resolveSiteScenarios } from './site-scenarios.js'
import { createUserScenario, deleteUserScenario, getCustomScenariosForSite, hasOfficialScenario, resetUserScenario, saveUserScenario } from './user-scenarios.js'
import type { ScenarioResetField } from './user-scenarios.js'
import {
  importCustomSkillResources,
  importSkillDirectoryResources,
  listCustomSkills,
  readResourceFilePreview,
  resolveCustomSkillAssetDir,
  saveCustomSkills,
  DuplicateSkillNameError,
} from './custom-skills.js'
import { resolveWebcliEntry } from './webcli-path.js'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { getSiteMemory, listSiteMemories, saveSiteMemoryFromActionCapture, saveSiteMemoryFromWorkflow } from './site-memory.js'
import * as store from './works-store.js'
import { listArchivedWorkIds } from './conversation-archive.js'
import { getCompactionStatus } from './compaction-status.js'
import { disposeChatSession, disposeIdleChatSession, getSteerableChatSession, hasChatSession, hasSpareChatSession, isChatSessionBusy } from './chat-session.js'
import { buildConfiguredModelEnv, messagePromptText, streamChat, type SSEEvent } from './agent.js'
import { matchSiteAdapter, resolveSiteToolkitPrompt } from './site-gate.js'
import { listToolkitSkills, resolveToolkitSkillPrompt, toolkitGateCandidates } from './toolkit-skills.js'
import { requestedScreenshot, screenshotTurn } from './url-screenshot-turn.js'
import { buildKnownHosts, decideExplorationDispatch, openTier4Turn } from './tier4-dispatch.js'
import { collectSiteCoverage } from './exploration-coverage.js'
import { checkWebwrightHealth, fetchWebwrightTask } from './webwright-client.js'
import { graduationHint, recordTier4HostUsage, shouldSuggestGraduation } from './tier4-graduation.js'
import { computeRoutableSitesFromConfig, getScopedRouterConfig } from './router-config/index.js'
import { listAliasTexts } from './api-query-router/aliases.js'
import { createLocalApprovedRouteService, LocalRouteError } from './api-query-router/local-approved-routes.js'
import { DesktopRouteCandidateStore, isStandaloneDesktopRouteQuestion } from './desktop-route-candidates.js'
import { READ_QUERY_TOOL_NAME } from './read-query-receipts.js'
import { getCatalog, isReadOnlyTool } from './api-query-router/tool-catalog.js'
import type { LocalRouteBase } from './api-query-router/local-approved-routes.js'
import { buildFastRouteRows } from './api-query-router/fast-route-rows.js'
import { parseShellWebcliCall, shellQuerySucceeded } from './api-query-router/shell-webcli-call.js'
import { getRouteEngine, planRouteDecision } from './api-query-router/index.js'
import { loadScenarioRoutes } from './api-query-router/scenario-routes.js'
import { isFollowUpMessage } from './api-query-router/gates.js'
import { tryRoutedTurn } from './routed-turn.js'
import { tryContextualQuickReply } from './contextual-quick-reply.js'
import { beginDesktopTurn, clearDesktopDisplay, commitDeliveredDisplay, createDesktopTrackedDispatch, currentDesktopContextId, currentDesktopDisplay, discardDesktopTurn, forgetDesktopContext, recordWebcliReceipt } from './desktop-webcli-context.js'
import type { DirectRouteOutcome } from './webcli-route.js'
import { prepareModelRuntime } from './anthropic-endpoint-relay.js'
import { ensureRuntimeSkillsDir } from './runtime-skills-dir.js'
import { importSkillZip, importSkillZipFile } from './skill-zip-import.js'
import { renderPrompt } from './prompt-loader.js'
import {
  configureAdapterRuntimeReload,
  scheduleAdapterRuntimeReload,
} from './adapter-runtime-reload.js'
import {
  resolveStyleId,
  sanitizeStyleSettingsPatch,
  sanitizeWorkStylePatch,
} from './style-settings.js'
import { processMemoryEvent } from './memory/memory-lifecycle.js'
import { automaticMemoryEnabled } from './memory/automatic-memory.js'
import { runWithTurnExecutionContext } from './memory/turn-execution-context.js'
import { buildMemoryEventContext } from './memory/memory-event-context.js'
import { planCompletedChatMemoryEvents, applyAdmissionToCandidate } from './memory/memory-event-planner.js'
import { isMemoryProtocolFailure } from './memory/memory-protocol.js'
import type { MemoryParseOutcome } from './memory/memory-extractor.js'
import { getMemoryStore, type MemoryStore } from './memory/memory-store.js'
import {
  enforceConfiguredMemoryBudget,
  resolveMemoryBudgetKey,
  summarizeMemoryBudgetUsage,
  type MemoryBudgetKey,
  type MemoryBudgetUsage,
} from './memory/memory-capacity.js'
import type { MemoryUpdateCandidate } from './memory/memory-types.js'
import { buildAgentFilesystemSettings, createUnifiedToolGuard } from './user-directory-access.js'
import { resolvePendingAskUser, resolveToolDisplayName } from './tools.js'
import { createDesktopUserMedia } from './user-media.js'
import { inferTerminalShell, onTerminalEvent, runWeWorkerPowerShell, stopTerminalSession } from './powershell-runner.js'
import { createTurnTimingLedger } from './turn-timing.js'
import { channelManager } from './channels/channel-manager.js'
import { QqQrService, FeishuQrService } from './channels/app-bot-qr.js'
import { syncAppBotChannel } from './channels/sync-app-bot-channel.js'
import { QQChannel } from './channels/qq-channel.js'
import { WeixinChannel, fetchQRCode, pollQRStatus } from './channels/weixin-channel.js'
import { WecomChannel } from './channels/wecom-channel.js'
import { WecomQrService } from './channels/wecom-qr.js'
import { syncWecomChannel } from './channels/sync-wecom-channel.js'
import { FeishuChannel } from './channels/feishu-channel.js'
import { registerDedicatedAgentRoutes } from './dedicated-agents/routes.js'
import { buildDesktopAgentTurnOptions, startAllDedicatedAgents } from './dedicated-agents/agent-channel.js'
import { findAgentByBotId, findAgentByWeixinToken, findAgentByWorkId, listAgentProjectIds } from './dedicated-agents/agent-store.js'
import { scheduler, Scheduler } from './scheduler.js'
import { broadcastSSE, registerSSEClient, unregisterSSEClient } from './notifier.js'
import {
  createUserFile,
  createUserFolder,
  deleteUserItem,
  getUserFileImportJob,
  importChatAttachments,
  importUserFiles,
  listUserFiles,
  pasteUserItem,
  renameUserItem,
  startUserFileImportJob,
} from './user-files.js'

configureWorkLogs(path.join(process.env.WEWORK_LOG_FILE
  ? path.dirname(process.env.WEWORK_LOG_FILE)
  : path.join(os.homedir(), '.weworker', 'logs'), 'conversations'))

const log = createLogger('server')
const chatLog = createLogger('chat')
const channelLog = createLogger('channels')

// Prevent Claude Agent SDK's internal async errors from crashing the process
// (e.g. writing to a closed transport after abort)
process.on('uncaughtException', (err) => {
  const msg = err.message || ''
  if (msg.includes('aborted') || msg.includes('Operation aborted') || msg.includes('ABORT_ERR')) {
    log.info('Ignoring abort-related uncaught exception:', msg)
    return
  }
  log.error('uncaughtException:', msg)
  log.error(err.stack || '')
  process.exit(1)
})
process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason)
  if (msg?.includes('aborted') || msg?.includes('Operation aborted') || msg?.includes('ABORT_ERR')) {
    log.info('Ignoring abort-related unhandled rejection:', msg)
    return
  }
  log.error('unhandledRejection:', msg)
})

// Set process.resourcesPath for packaged app
if (process.env.WEWORKER_PACKAGED && process.env.WEWORKER_RESOURCES_PATH) {
  ;(process as NodeJS.Process & { resourcesPath?: string }).resourcesPath = process.env.WEWORKER_RESOURCES_PATH
}

// 桌面端登录等待锚定 75 秒：独立 CLI 的默认值（脚本/AI 立即返回）不适用于桌面
// agent 的工具调用。环境变量由本进程注入、agent 的 shell 子进程自动继承，
// 使桌面行为与 Bridge 未传 loginWaitMs 时的默认（75 秒自动继续）逐毫秒等价，
// 且不随独立 CLI 默认值变化。
process.env.WEBCLI_LOGIN_WAIT_SECONDS = process.env.WEBCLI_LOGIN_WAIT_SECONDS || '75'

const SKILLS_DIR = ensureRuntimeSkillsDir()

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * Run the webcli CLI as a child process, picking the correct interpreter and
 * entry file for the current runtime.
 *
 * - Packaged app: the user has no system Node.js, so we reuse the Electron
 *   binary as a Node runtime (ELECTRON_RUN_AS_NODE=1) and run the esbuild
 *   bundle `webcli.cjs` (the source `index.js` is not shipped 鈥?it is merged
 *   into webcli.cjs at build time).
 * - Dev mode: use the system `node` to run the source entry `index.js`.
 *
 * The previous implementation hard-coded `execFile('node', [.../index.js])`,
 * which failed in packaged builds (no `node` on PATH, and `index.js` absent),
 * silently leaving the runtime skills directory empty.
 */
function runWebcli(extraArgs: string[], cb: (err: Error | null) => void = () => {}): void {
  const isPackaged = !!process.env.WEWORKER_PACKAGED

  const nodeBin = isPackaged
    ? (process.env.WEWORKER_EXEC_PATH || process.execPath)
    : 'node'

  const webcliEntry = resolveWebcliEntry()

  const env = {
    ...process.env,
    ...(isPackaged ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    WEWORKER_ALLOWED_OPEN_BROWSER_ORIGINS: getOpenBrowserAllowedOrigins().join(','),
    WEBCLI_EMBEDDED: '1', // 桌面端内嵌 webcli:关闭版本自检与 npm 升级(随应用更新)
    WEBCLI_CLI_NAME: 'webgo', // 桌面端内嵌统一品牌:运行时输出/help 显示 webgo(WebGo)
  }

  log.info(`Running webcli: ${nodeBin} ${webcliEntry} ${extraArgs.join(' ')}`)
  execFile(nodeBin, [webcliEntry, ...extraArgs], { env }, (err, stdout, stderr) => {
    if (err) log.error(`webcli ${extraArgs.join(' ')} failed: ${err.message} ${stderr}`)
    else if (stdout?.trim()) log.info(`webcli ${extraArgs.join(' ')}: ${stdout.trim()}`)
    cb(err)
  })
}

function runWebcliAsync(extraArgs: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    runWebcli(extraArgs, (err) => err ? reject(err) : resolve())
  })
}

configureAdapterRuntimeReload((siteKey) => (
  runWebcliAsync(['install', '--skills', siteKey, '--target', SKILLS_DIR])
))

bridgeStatus.onAdapterScaffoldGenerated(({ siteKey }) => {
  void scheduleAdapterRuntimeReload(siteKey).catch((e) => {
    log.error(`Failed to hot-reload generated adapter ${siteKey}: ${e instanceof Error ? e.message : String(e)}`)
  })
})
const handleAdapterStateRefresh = createAdapterStateRefreshHandler({
  clearCache: clearAdapterCache,
  broadcast: (event) => {
    if (!event.hubInstall) {
      broadcastSSE(event)
      return
    }
    broadcastSSE({ ...event, sites: describeSites(new Set(event.adapters)) })
  },
})

bridgeStatus.onAdapterStateChanged(handleAdapterStateRefresh)
const adapterUpdates = createAdapterUpdates({
  getCatalog: () => getDesktopAdapterCatalog(),
  onInstalled: ({ name, ...event }) => handleAdapterStateRefresh({ ...event, adapters: [name] }),
})

const app = express()
const HTTP_AUTH_TOKEN = process.env.WEWORKER_HTTP_TOKEN || ''
const chatRequestStorage = createChatRequestStorage(HTTP_AUTH_TOKEN)
const BACKEND_INSTANCE_ID = process.env.WEWORKER_BACKEND_INSTANCE_ID || ''
const MODEL_CONFIG_TOKEN = process.env.WEWORKER_MODEL_CONFIG_TOKEN || ''

function requireHttpAuth(req: express.Request, res: express.Response, next: express.NextFunction): void {
  const token = req.header('X-WeWorker-Auth')
  if (!isAuthorizedHttpRequest(token, HTTP_AUTH_TOKEN)) {
    res.status(401).json({ detail: 'Unauthorized' })
    return
  }
  next()
}

app.use((req, res, next) => {
  if (!isAllowedHost(req.headers.host, LOCAL_HTTP_PORT)) {
    res.status(403).json({ detail: 'Forbidden host' })
    return
  }
  if (!isAllowedOrigin(req.headers.origin)) {
    res.status(403).json({ detail: 'Forbidden origin' })
    return
  }
  next()
})

app.use(cors({
  origin(origin, cb) {
    cb(null, isAllowedOrigin(origin) ? (origin || false) : false)
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'X-WeWorker-Auth'],
  maxAge: 600,
}))

const workshopRelayRegistry = createOpenAiRelayRegistry()

app.post('/internal/webwright/llm-relay/:routeId/v1/messages', (req, res) => {
  const routeId = String(req.params.routeId || '')
  if (!/^[a-f0-9]{32}$/.test(routeId) || !workshopRelayRegistry.handle(routeId, req, res)) {
    res.status(404).end()
  }
})

app.get('/internal/webwright/model-config', (req, res) => {
  if (!isAuthorizedModelConfigRequest(req.header('Authorization'), MODEL_CONFIG_TOKEN)) {
    res.status(401).json({ detail: 'Unauthorized' })
    return
  }
  try {
    const header = req.header('X-WeWorker-Model-Selection')
    if (header && header.length > 2048) throw new Error('会话模型配置无效')
    const selection = header ? JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) : undefined
    const config = resolveWebwrightModelConfig(explorationConversationSettings(getSettings(), selection), undefined, {
      resolveOpenAiRelayBaseUrl: ({ baseUrl, fullUrl, protocol, model }) => {
        const port = req.socket.localPort
        if (!port) throw new Error('本地模型中转端口不可用')
        const routeId = workshopRelayRegistry.register({ baseUrl, fullUrl, protocol, options: { model } })
        return `http://127.0.0.1:${port}/internal/webwright/llm-relay/${routeId}`
      },
    })
    res.setHeader('Cache-Control', 'no-store')
    res.json(config)
  } catch (error) {
    res.status(409).json({ detail: error instanceof Error ? error.message : String(error) })
  }
})
app.use(requireHttpAuth)
app.use(express.json({ limit: '50mb' }))
app.use('/api/website-exploration', createWebsiteExplorationAdapterRouter({
  onListDevelopmentChats: () => listExplorationConversations(),
  onDevelopmentHandoff: (input, sourceSelection) => {
    const result = prepareExplorationConversation(input, {
      selectModel: () => selectGenerationModel(getSettings(), sourceSelection),
    })
    broadcastSSE({ type: 'works_changed', workId: result.work.id })
    return result
  },
  onInstalled: ({ name, revision, profile }) => {
    clearAdapterCache()
    broadcastSSE({ type: 'adapter_state_changed', profile, revision, adapters: [name] })
  },
}))
app.use('/api/website-exploration', createWebsiteExplorationRouter({
  getSettings,
  beforeDelete: explorationId => {
    if (listExplorationConversations().some(session => session.explorationId === explorationId && isChatSessionBusy(session.workId))) {
      throw new Error('适配器正在生成，请停止后再删除')
    }
  },
  afterDelete: explorationId => markExplorationDeleted(explorationId),
}))
registerDedicatedAgentRoutes(app)
app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  const detail = err instanceof Error ? err.message : String(err || '')
  const status = typeof (err as { status?: unknown })?.status === 'number'
    ? (err as { status: number }).status
    : 500
  const type = String((err as { type?: unknown })?.type || '')
  if (status === 413 || type === 'entity.too.large') {
    res.status(413).json({ detail: '上传内容过大，请拆分资源文件或压缩后再上传' })
    return
  }
  next(err)
})

const PORT = LOCAL_HTTP_PORT

// 鈹€鈹€ Status 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

app.get('/status', (_req, res) => {
  res.json({
    service: 'weworker-backend',
    runtime_mode: BACKEND_INSTANCE_ID ? 'managed' : 'standalone',
    backend_instance_id: BACKEND_INSTANCE_ID,
    bridge: bridgeStatus.isConnected() ? 'running' : 'disconnected',
    extension: bridgeStatus.isExtensionConnected() ? 'connected' : 'disconnected',
    extension_version: bridgeStatus.getExtensionVersion(),
    extension_instance: bridgeStatus.getExtensionInstance(),
    external_write: store.getLastExternalWrite(),
    channels: channelManager.getStatuses(),
  })
})

// 鈹€鈹€ Settings 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

const ALLOWED_WEIXIN_BASE_URLS = buildAllowedWeixinBaseUrls()

function hostToOpenBrowserOrigins(rawHost: string): string[] {
  const host = String(rawHost || '').trim()
  if (!host || host.includes('*')) return []
  const candidates = /^https?:\/\//i.test(host)
    ? [host]
    : [`https://${host}`, `http://${host}`]
  return candidates
    .map((candidate) => normalizeOpenBrowserAllowedOrigin(candidate))
    .filter((origin): origin is string => Boolean(origin))
}

function buildDefaultOpenBrowserAllowedOrigins(): string[] {
  const origins = new Set<string>()
  for (const [adapterId, adapter] of parseAllAdapters()) {
    if (!getSiteEnabled(adapterId, adapter.defaultEnabled, adapter.managed?.enabled)) continue
    const homepageOrigin = normalizeOpenBrowserAllowedOrigin(adapter.homepageUrl)
    if (homepageOrigin) origins.add(homepageOrigin)
    for (const match of adapter.match || []) {
      for (const origin of hostToOpenBrowserOrigins(match)) origins.add(origin)
    }
  }
  return [...origins].sort()
}

function buildSettingsResponse(s: ReturnType<typeof getSettings>) {
  return {
    active_provider: s.active_model_configuration || s.active_provider,
    model_selection_revision: s.model_selection_revision || '',
    onboarding_completed: s.onboarding_completed === true,
    user_directory: s.user_directory,
    download_subdirectory: getDownloadSubdirectory(),
    download_directory: getDownloadDirectory(),
    max_chat_attachments: s.max_chat_attachments,
    webcli_route_enabled: s.webcli_route_enabled !== false,
    model_discovery_enabled: s.model_discovery_enabled !== false,
    paste_text_attachment_threshold: getPasteTextAttachmentThreshold(),
    welcome_featured_site_limit: getWelcomeFeaturedSiteLimit(),
    resource_preview_extensions: getResourcePreviewExtensions(),
    resource_preview_extensions_customized: isResourcePreviewExtensionsCustomized(),
    default_resource_preview_extensions: [...DEFAULT_RESOURCE_PREVIEW_EXTENSIONS],
    user_directory_blacklist: getUserDirectoryBlacklist(),
    default_open_browser_allowed_origins: buildDefaultOpenBrowserAllowedOrigins(),
    open_browser_allowed_origins: getOpenBrowserAllowedOrigins(),
    base_url: isBuiltinProvider(s.active_provider) ? '' : s.base_url,
    model: s.model,
    context_limit: s.context_limit,
    compaction_ratio: s.compaction_ratio ?? 80,
    compaction_max_attempts: s.compaction_max_attempts ?? 3,
    has_api_key: !!s.api_key,
    providers: publicProviderSettings(s),
    zcf_default_role: s.zcf_default_role,
    zcf_enabled_roles: s.zcf_enabled_roles,
    zcf_custom_roles: s.zcf_custom_roles,
    // 长期记忆按档位预算（估算 token）；Renderer 设置页读取。
    memory_budgets: normalizeMemoryBudgets(s.memory_budgets),
  }
}

function saveDirectorySetting(rawValue: string | undefined, key: 'user_directory' | 'download_directory'): ReturnType<typeof getSettings> {
  const raw = (rawValue || '').trim()
  if (!raw) throw new Error(`${key} is required`)
  const dir = path.resolve(expandHomePath(raw))
  fs.mkdirSync(dir, { recursive: true })
  if (!fs.statSync(dir).isDirectory()) throw new Error(`${key} must be a directory`)
  return updateSettings({ [key]: dir } as Partial<Settings>)
}

app.get('/settings', (_req, res) => {
  try { res.json(buildSettingsResponse(getSettings())) }
  catch { res.status(500).json({ detail: '无法读取设置' }) }
})

// Complete the first-run model setup. Built-in providers need no user input;
// predefined providers must already have a saved API key.
app.post('/settings/onboarding/complete', (req, res) => {
  const provider = typeof req.body?.provider === 'string' ? req.body.provider.trim() : ''
  const current = getSettings()
  const isPredefined = getProvider(provider)?.fixed === true
  const savedConfiguration = getModelConfiguration(current, provider)
  const isDiscovered = Boolean(savedConfiguration?.external_source_id)
  if (!isBuiltinProvider(provider) && !isPredefined && !isDiscovered) {
    res.status(400).json({ detail: '请选择免费模型、预定义供应商或本地识别的模型配置' })
    return
  }

  try {
    let updates: Partial<Settings>
    if (isDiscovered || (isPredefined && savedConfiguration)) {
      updates = activateModelConfiguration(current, provider)
    } else if (isBuiltinProvider(provider)) {
      const builtin = getProvider(provider)
      if (!builtin) throw new Error('免费模型在当前构建中不可用')
      updates = activateBuiltinProvider(builtin)
    } else {
      const apiKey = provider === 'anthropic' ? current.api_key_anthropic
        : provider === 'bank_coding' ? current.api_key_bank_coding || ''
        : provider === 'glm' ? current.api_key_glm
          : current.api_key_deepseek
      if (!apiKey?.trim()) {
        res.status(400).json({ detail: '请先填写并保存 API Key' })
        return
      }
      const model = configuredModel(provider, provider === 'anthropic' ? current.model_anthropic
        : provider === 'bank_coding' ? current.model_bank_coding || ''
        : provider === 'glm' ? current.model_glm
          : current.model_deepseek)
      if (!model?.trim()) throw new Error('请先选择并保存模型')
      updates = {
        active_provider: provider,
        active_model_configuration: '',
        active_auth_type: getProvider(provider)?.authType || 'api_key',
        api_key: apiKey,
        model,
        context_limit: provider === 'anthropic' ? current.context_limit_anthropic
          : provider === 'bank_coding' ? current.context_limit_bank_coding || DEFAULT_CONTEXT_LIMIT
          : provider === 'glm' ? current.context_limit_glm
            : current.context_limit_deepseek,
        base_url: getProvider(provider)?.weworker.baseUrl || '',
        base_url_is_full: false,
      }
    }
    res.json(buildSettingsResponse(updateSettings({ ...updates, onboarding_completed: true })))
  } catch (error) {
    res.status(400).json({ detail: error instanceof Error ? error.message : String(error) })
  }
})

app.post('/settings/user-directory', (req, res) => {
  const { user_directory } = req.body as { user_directory?: string }
  try {
    res.json(buildSettingsResponse(saveDirectorySetting(user_directory, 'user_directory')))
  } catch (e) {
    res.status(400).json({ detail: e instanceof Error ? e.message : 'failed to create directory' })
  }
})

function saveDownloadSubdirectorySetting(rawValue: string | undefined): ReturnType<typeof getSettings> {
  const userRoot = getUserDirectory()
  const subpath = normalizeDownloadSubdirectory(rawValue, userRoot)
  const fullPath = path.join(userRoot, subpath)
  fs.mkdirSync(fullPath, { recursive: true })
  if (!fs.statSync(fullPath).isDirectory()) throw new Error('download_subdirectory must be a directory')
  return updateSettings({ download_directory: subpath })
}

app.post('/settings/download-directory', (req, res) => {
  const { download_subdirectory, download_directory } = req.body as {
    download_subdirectory?: string
    download_directory?: string
  }
  try {
    res.json(buildSettingsResponse(saveDownloadSubdirectorySetting(download_subdirectory ?? download_directory)))
  } catch (e) {
    res.status(400).json({ detail: e instanceof Error ? e.message : 'failed to create directory' })
  }
})

app.post('/settings/chat-attachments', (req, res) => {
  const { max_chat_attachments } = req.body as { max_chat_attachments?: number }
  const next = normalizeMaxChatAttachments(max_chat_attachments)
  res.json(buildSettingsResponse(updateSettings({ max_chat_attachments: next })))
})

app.post('/settings/paste-text-attachment-threshold', (req, res) => {
  const { paste_text_attachment_threshold } = req.body as { paste_text_attachment_threshold?: number }
  const next = normalizePasteTextAttachmentThreshold(paste_text_attachment_threshold)
  res.json(buildSettingsResponse(updateSettings({ paste_text_attachment_threshold: next })))
})

app.post('/settings/welcome-featured-sites', (req, res) => {
  const { welcome_featured_site_limit } = req.body as { welcome_featured_site_limit?: number }
  const next = normalizeWelcomeFeaturedSiteLimit(welcome_featured_site_limit)
  res.json(buildSettingsResponse(updateSettings({ welcome_featured_site_limit: next })))
})

app.post('/settings/resource-preview-extensions', (req, res) => {
  const { resource_preview_extensions, reset } = req.body as {
    resource_preview_extensions?: string[]
    reset?: boolean
  }
  if (reset) {
    res.json(buildSettingsResponse(resetResourcePreviewExtensions()))
    return
  }
  if (!Array.isArray(resource_preview_extensions)) {
    res.status(400).json({ detail: 'resource_preview_extensions must be an array' })
    return
  }
  res.json(buildSettingsResponse(updateResourcePreviewExtensions(resource_preview_extensions)))
})

app.post('/settings/user-directory-blacklist', (req, res) => {
  const { user_directory_blacklist } = req.body as { user_directory_blacklist?: UserDirectoryBlacklistEntry[] }
  const entries = Array.isArray(user_directory_blacklist) ? user_directory_blacklist : []
  const sanitized = normalizeUserDirectoryBlacklist(entries)
  const dropped = countInvalidBlacklistEntries(entries)
  const response = buildSettingsResponse(updateSettings({
    user_directory_blacklist: sanitized,
  }))
  res.json({ ...response, blacklist_dropped: dropped })
})

app.post('/settings/compaction', (req, res) => {
  const body = req.body || {}
  const patch: Partial<Settings> = {}
  if ('compaction_ratio' in body) {
    const ratio = body.compaction_ratio
    if (typeof ratio !== 'number' || !Number.isInteger(ratio) || ratio < 1 || ratio > 99) {
      res.status(400).json({ detail: '压缩比例请输入 1-99 之间的整数' })
      return
    }
    patch.compaction_ratio = ratio
  }
  if ('compaction_max_attempts' in body) {
    const attempts = body.compaction_max_attempts
    if (typeof attempts !== 'number' || !Number.isInteger(attempts) || attempts < 1 || attempts > 10) {
      res.status(400).json({ detail: '压缩尝试次数请输入 1-10 之间的整数' })
      return
    }
    patch.compaction_max_attempts = attempts
  }
  if (!Object.keys(patch).length) {
    res.status(400).json({ detail: '请提供压缩设置' })
    return
  }
  res.json(buildSettingsResponse(updateSettings(patch)))
})

app.post('/settings/extensions/webcli-route', (req, res) => {
  const enabled = req.body?.webcli_route_enabled
  if (typeof enabled !== 'boolean') {
    res.status(400).json({ detail: 'webcli_route_enabled must be a boolean' })
    return
  }
  res.json(buildSettingsResponse(updateSettings({ webcli_route_enabled: enabled })))
})

app.post('/settings/extensions/model-discovery', (req, res) => {
  const enabled = req.body?.model_discovery_enabled
  if (typeof enabled !== 'boolean') {
    res.status(400).json({ detail: 'model_discovery_enabled must be a boolean' })
    return
  }
  res.json(buildSettingsResponse(updateSettings({ model_discovery_enabled: enabled })))
})

app.post('/settings/permissions', (req, res) => {
  const { open_browser_allowed_origins } = req.body as { open_browser_allowed_origins?: string[] }
  if (!Array.isArray(open_browser_allowed_origins)) {
    res.status(400).json({ detail: 'open_browser_allowed_origins must be an array' })
    return
  }
  const sanitized = normalizeOpenBrowserAllowedOrigins(open_browser_allowed_origins)
  res.json(buildSettingsResponse(updateSettings({
    open_browser_allowed_origins: sanitized,
  })))
})

// 风格设置（默认 / 预定义内置 / 自定义）。沿用既有 zcf_* 键名以避免数据迁移。
app.post('/settings/styles', (req, res) => {
  const { zcf_enabled_roles, zcf_custom_roles, zcf_default_role } = req.body as {
    zcf_enabled_roles?: string[]
    zcf_custom_roles?: Array<{ id?: string; label: string; prompt: string }>
    zcf_default_role?: string
  }
  const updates: Partial<Settings> = sanitizeStyleSettingsPatch({
    ...(typeof zcf_default_role === 'string' ? { zcf_default_role } : {}),
    ...(Array.isArray(zcf_enabled_roles) ? { zcf_enabled_roles } : {}),
    ...(Array.isArray(zcf_custom_roles) ? { zcf_custom_roles: zcf_custom_roles as Settings['zcf_custom_roles'] } : {}),
  }, getSettings())
  res.json(buildSettingsResponse(updateSettings(updates)))
})

async function detectLocalProviders() {
  const discovered = await discoverLocalProviders()
  const result = importDiscoveredProviders(getSettings(), discovered.providers)
  const settings = Object.keys(result.updates).length ? updateSettings(result.updates) : getSettings()
  return { ...buildSettingsResponse(settings), discovery: {
    imported: result.imported.length, existing: result.existing, issues: discovered.issues,
    merged: result.merged, updated: result.updated,
    skipped: discovered.providers.filter(item => item.validation?.ok === false || item.workshopUnavailable).length,
    names: result.imported.map(id => settings.model_configurations?.[id]?.name || '自定义配置'),
  } }
}

app.post('/settings/provider/detect-and-import', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  try { res.json(await detectLocalProviders()) }
  catch { res.status(500).json({ detail: '检测未完成，请检查本地服务后重试。' }) }
})

app.post('/settings/provider/detect', async (_req, res) => {
  try {
    res.setHeader('Cache-Control', 'no-store')
    const discovered = await discoverLocalProviders()
    const current = getSettings()
    const result = importDiscoveredProviders(current, discovered.providers.filter(item => item.presetWorkshop))
    const changed = Object.keys(result.updates).length > 0
    const settings = changed ? updateSettings(result.updates) : current
    res.json({ candidates: publicDiscoveredProviders(settings, discovered.providers), issues: discovered.issues,
      ...(changed ? { settings: buildSettingsResponse(settings) } : {}),
    })
  } catch {
    res.status(500).json({ detail: '自动识别暂时失败，请稍后重试' })
  }
})

app.post('/settings/provider/reveal-key', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  if (req.body?.provider !== undefined) {
    const { provider, target = 'weworker' } = req.body
    if (typeof provider !== 'string' || !provider || provider.length > 100 ||
        !['weworker', 'webwright'].includes(target) || req.body.source_id !== undefined) {
      res.status(400).json({ detail: '请选择要查看的模型配置' })
      return
    }
    try {
      const key = savedModelConfigurationKey(getSettings(), provider, target)
      if (!key) { res.status(404).json({ detail: '尚未保存 API Key' }); return }
      res.json({ api_key: key })
    } catch {
      res.status(400).json({ detail: '该模型配置不支持查看 API Key' })
    }
    return
  }
  const sourceId = req.body?.source_id
  if (typeof sourceId !== 'string' || !sourceId || sourceId.length > 100) {
    res.status(400).json({ detail: '请选择要查看的模型配置' })
    return
  }
  try {
    res.setHeader('Cache-Control', 'no-store')
    // 只在用户点「眼睛」时读取一次；列表响应里始终只有打码提示。
    const discovered = await discoverLocalProviders({ validate: false })
    const candidate = discovered.providers.find(item => item.sourceId === sourceId)
    if (!candidate) {
      res.status(404).json({ detail: '该配置已不可用，请重新识别' })
      return
    }
    res.json({ api_key: candidate.configuration.api_key })
  } catch {
    res.status(500).json({ detail: '读取 API Key 失败' })
  }
})

app.post('/settings/provider/import', async (req, res) => {
  const sourceId = req.body?.source_id
  if (typeof sourceId !== 'string' || !sourceId || sourceId.length > 100) {
    res.status(400).json({ detail: '请选择要导入的模型配置' })
    return
  }
  try {
    res.setHeader('Cache-Control', 'no-store')
    // Resolve credentials again on the backend; the preview and import request
    // never carry keys, paths or a caller-supplied configuration.
    const discovered = await discoverLocalProviders()
    const candidate = discovered.providers.find(item => item.sourceId === sourceId)
    if (!candidate) {
      res.status(404).json({ detail: '该配置已不可用，请重新识别' })
      return
    }
    // 校验失败的来源也允许用户手动导入：识别是识别，导入由用户决定。
    const result = importDiscoveredProviders(getSettings(), [candidate], true)
    const settings = Object.keys(result.updates).length ? updateSettings(result.updates) : getSettings()
    const configuration = publicDiscoveredProviders(settings, [candidate])[0]
    res.json({ ...buildSettingsResponse(settings), imported_provider: configuration.configuration_id })
  } catch {
    res.status(500).json({ detail: '导入模型配置失败，请重新识别后重试' })
  }
})

// Save config for a specific provider (does NOT switch active provider)
app.post('/settings/provider/add', (req, res) => {
  try {
    const { id, updates } = createModelConfiguration(getSettings(), req.body.provider)
    res.json({ ...buildSettingsResponse(updateSettings(updates)), created_provider: id })
  } catch (error) {
    res.status(400).json({ detail: error instanceof Error ? error.message : String(error) })
  }
})

app.post('/settings/provider/delete', (req, res) => {
  try {
    const provider = typeof req.body?.provider === 'string' ? req.body.provider : ''
    res.json(buildSettingsResponse(updateSettings(deleteModelConfiguration(getSettings(), provider))))
  } catch (error) {
    res.status(400).json({ detail: error instanceof Error ? error.message : String(error) })
  }
})

app.post('/settings/provider', async (req, res) => {
  if (req.body?.activate === true) {
    const modelChecks: ModelActivationCheck[] = []
    try {
      const before = getSettings()
      const patch = await prepareCheckedModelSave(before, req.body.provider, req.body)
      const settings = await activateCheckedModelSettings(req.body.provider, patch, { getSettings, updateSettings, onCheck: check => modelChecks.push(check) }, before)
      res.json({ ...buildSettingsResponse(settings), model_checks: modelChecks })
    } catch (error) {
      res.status(400).json({ detail: error instanceof Error ? error.message : String(error), model_checks: modelChecks })
    }
    return
  }
  const { provider, name, api_key, openai_api_key, model, openai_model, context_limit, base_url, base_url_is_full, openai_base_url, openai_base_url_is_full, auth_type, weworker_protocol, added } = req.body as {
    provider: string; name?: unknown; api_key?: string; openai_api_key?: string; model?: string; openai_model?: string; context_limit?: unknown; base_url?: string; base_url_is_full?: boolean; openai_base_url?: string; openai_base_url_is_full?: boolean; auth_type?: unknown; weworker_protocol?: unknown; added?: boolean
  }
  let nameUpdates: Partial<Settings> = {}
  if (name !== undefined) {
    try {
      nameUpdates = renameModelConfiguration(getSettings(), provider, name)
      if (Object.keys(req.body).every(key => key === 'provider' || key === 'name')) {
        res.json(buildSettingsResponse(updateSettings(nameUpdates)))
        return
      }
    } catch (error) {
      res.status(400).json({ detail: error instanceof Error ? error.message : String(error) })
      return
    }
  }
  if (getModelConfiguration(getSettings(), provider)) {
    try {
      const settings = getSettings()
      const current = getModelConfiguration(settings, provider)!
      const pending = updateModelConfiguration(settings, provider, req.body)
      const automatic = await automaticWorkshopUpdate(current, pending.model_configurations![provider], req.body)
      // Re-read after the network probe so another configuration saved meanwhile is preserved.
      const latest = getSettings()
      if (JSON.stringify(getModelConfiguration(latest, provider)) !== JSON.stringify(current)) {
        throw new Error('模型配置已变更，请重试保存')
      }
      res.json(buildSettingsResponse(updateSettings(updateModelConfiguration(latest, provider, req.body, automatic))))
    } catch (error) {
      res.status(400).json({ detail: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (!ALLOWED_PROVIDER_IDS.has(provider)) {
    res.status(400).json({ detail: `Provider '${provider}' is not allowed in this build` })
    return
  }
  if (provider === 'openai' || provider === 'qwen') {
    try { res.json(buildSettingsResponse(updateSettings(updatePresetConfiguration(getSettings(), provider, req.body)))) }
    catch (error) { res.status(400).json({ detail: error instanceof Error ? error.message : String(error) }) }
    return
  }
  if (isBuiltinProvider(provider)) {
    if (Object.keys(req.body).some(key => !['provider', 'name', 'context_limit'].includes(key))) {
      res.status(403).json({ detail: '免费模型仅支持修改名称和上下文窗口' })
      return
    }
    const limit = parseModelContextLimit(context_limit)
    if (limit === null) {
      res.status(400).json({ detail: MODEL_CONTEXT_LIMIT_ERROR })
      return
    }
    const current = getSettings()
    res.json(buildSettingsResponse(updateSettings({
      ...nameUpdates,
      builtin_context_limits: { ...current.builtin_context_limits, [provider]: limit },
    })))
    return
  }
  if (getProvider(provider)?.fixedModel && model !== undefined && model !== configuredModel(provider, model)) {
    res.status(400).json({ detail: '此配置使用固定模型，不支持修改模型' })
    return
  }
  let allowedBaseUrl: string | undefined
  let allowedOpenAiBaseUrl: string | undefined
  if (provider === 'custom' && base_url_is_full !== undefined && typeof base_url_is_full !== 'boolean') {
    res.status(400).json({ detail: '使用完整 URL 必须为布尔值' })
    return
  }
  if (provider === 'custom' && (base_url !== undefined || base_url_is_full !== undefined)) {
    try {
      const value = base_url ?? getSettings().base_url_custom
      if (value || base_url !== undefined) allowedBaseUrl = normalizeLlmUrlInput(value, base_url_is_full ?? getSettings().base_url_is_full_custom ?? false)
    } catch (e) {
      res.status(400).json({ detail: e instanceof Error ? e.message : String(e) })
      return
    }
  }
  if (provider === 'custom' && openai_base_url_is_full !== undefined && typeof openai_base_url_is_full !== 'boolean') {
    res.status(400).json({ detail: '使用完整 URL 必须为布尔值' })
    return
  }
  if (provider === 'custom' && (openai_base_url !== undefined || openai_base_url_is_full !== undefined)) {
    try {
      const value = openai_base_url ?? getSettings().openai_base_url_custom
      allowedOpenAiBaseUrl = value.trim() ? normalizeLlmUrlInput(value, openai_base_url_is_full ?? getSettings().openai_base_url_is_full_custom ?? false) : ''
    } catch (e) {
      res.status(400).json({ detail: e instanceof Error ? e.message : String(e) })
      return
    }
  }
  if (provider === 'custom' && auth_type !== undefined && !isAnthropicAuthType(auth_type)) {
    res.status(400).json({ detail: "auth_type must be 'auth_token' or 'api_key'" })
    return
  }
  if (provider === 'custom' && weworker_protocol !== undefined && !isLlmProtocol(weworker_protocol)) {
    res.status(400).json({ detail: 'WeWorker 对话协议无效' })
    return
  }
  const parsedContextLimit = context_limit === undefined ? undefined : parseModelContextLimit(context_limit)
  if (context_limit !== undefined && parsedContextLimit === null) {
    res.status(400).json({ detail: MODEL_CONTEXT_LIMIT_ERROR })
    return
  }
  const updates: Partial<ReturnType<typeof getSettings>> = { ...nameUpdates }
  if (provider === 'custom') {
    try {
      const current = getSettings()
      const catalog = modelCatalogConfigPatch(req.body, {
        models_url: current.models_url_custom, models_url_is_full: current.models_url_is_full_custom,
        openai_models_url: current.openai_models_url_custom, openai_models_url_is_full: current.openai_models_url_is_full_custom,
      })
      if (catalog.models_url !== undefined) updates.models_url_custom = catalog.models_url
      if (catalog.models_url_is_full !== undefined) updates.models_url_is_full_custom = catalog.models_url_is_full
      if (catalog.models_auth_type !== undefined) updates.models_auth_type_custom = catalog.models_auth_type
      if (catalog.openai_models_url !== undefined) updates.openai_models_url_custom = catalog.openai_models_url
      if (catalog.openai_models_url_is_full !== undefined) updates.openai_models_url_is_full_custom = catalog.openai_models_url_is_full
    } catch (error) {
      res.status(400).json({ detail: error instanceof Error ? error.message : String(error) })
      return
    }
  }
  if (api_key) {
    if (provider === 'anthropic') updates.api_key_anthropic = api_key
    else if (provider === 'bank_coding') updates.api_key_bank_coding = api_key
    else if (provider === 'glm') updates.api_key_glm = api_key
    else if (provider === 'deepseek') updates.api_key_deepseek = api_key
    else if (provider === 'custom') updates.api_key_custom = api_key
  }
  if (openai_api_key && provider === 'custom') updates.openai_api_key_custom = openai_api_key
  if (model) {
    if (provider === 'anthropic') updates.model_anthropic = model
    else if (provider === 'bank_coding') updates.model_bank_coding = model
    else if (provider === 'glm') updates.model_glm = model
    else if (provider === 'deepseek') updates.model_deepseek = model
    else if (provider === 'custom') updates.model_custom = model
  }
  if (openai_model && provider === 'custom') updates.openai_model_custom = openai_model.trim()
  if (parsedContextLimit !== undefined && parsedContextLimit !== null) {
    if (provider === 'anthropic') updates.context_limit_anthropic = parsedContextLimit
    else if (provider === 'bank_coding') updates.context_limit_bank_coding = parsedContextLimit
    else if (provider === 'glm') updates.context_limit_glm = parsedContextLimit
    else if (provider === 'deepseek') updates.context_limit_deepseek = parsedContextLimit
    else if (provider === 'custom') updates.context_limit_custom = parsedContextLimit
  }
  if (provider === 'custom' && base_url !== undefined) updates.base_url_custom = allowedBaseUrl
  if (provider === 'custom' && base_url_is_full !== undefined) updates.base_url_is_full_custom = base_url_is_full
  if (provider === 'custom' && openai_base_url !== undefined) updates.openai_base_url_custom = allowedOpenAiBaseUrl
  if (provider === 'custom' && openai_base_url_is_full !== undefined) updates.openai_base_url_is_full_custom = openai_base_url_is_full
  if (provider === 'custom' && isAnthropicAuthType(auth_type)) updates.custom_auth_type = auth_type
  if (provider === 'custom' && isLlmProtocol(weworker_protocol)) updates.weworker_protocol_custom = weworker_protocol
  if (provider === 'custom') {
    const settings = getSettings()
    const legacy = (value: Settings) => ({ provider_id: 'custom', api_key: value.api_key_custom || '',
      model: value.model_custom || '', base_url: value.base_url_custom || '',
      base_url_is_full: value.base_url_is_full_custom, weworker_protocol: value.weworker_protocol_custom,
      openai_base_url: value.openai_base_url_custom || '', openai_base_url_is_full: value.openai_base_url_is_full_custom,
      openai_api_key: value.openai_api_key_custom, openai_model: value.openai_model_custom,
      auth_type: value.custom_auth_type, context_limit: value.context_limit_custom,
      openai_models_url: value.openai_models_url_custom, openai_models_url_is_full: value.openai_models_url_is_full_custom,
      workshop_auto_configured: value.workshop_auto_configured_custom,
    })
    const previous = legacy(settings)
    const next = legacy({ ...settings, ...updates })
    const automatic = await automaticWorkshopUpdate(previous, next, req.body)
    if (JSON.stringify(legacy(getSettings())) !== JSON.stringify(previous)) {
      res.status(409).json({ detail: '模型配置已变更，请重试保存' })
      return
    }
    if (automatic.workshop_auto_configured !== undefined || workshopSettingsEdited(previous, next)) {
      updates.workshop_auto_configured_custom = automatic.workshop_auto_configured ?? false
    }
    if (automatic.openai_base_url !== undefined) updates.openai_base_url_custom = automatic.openai_base_url
    if (automatic.openai_base_url_is_full !== undefined) updates.openai_base_url_is_full_custom = automatic.openai_base_url_is_full
    if (automatic.openai_api_key !== undefined) updates.openai_api_key_custom = automatic.openai_api_key
    if (automatic.openai_model !== undefined) updates.openai_model_custom = automatic.openai_model
  }
  // If this provider is currently active, also update the active key/model/url
  const current = getSettings()
  if (added === true) {
    updates.added_providers = current.added_providers.includes(provider)
      ? current.added_providers
      : [...current.added_providers, provider]
  }
  if (current.active_provider === provider && !current.active_model_configuration) {
    if (provider === 'custom' && isAnthropicAuthType(auth_type)) updates.active_auth_type = auth_type
    if (api_key) updates.api_key = api_key
    if (model) updates.model = model
    if (parsedContextLimit !== undefined && parsedContextLimit !== null) updates.context_limit = parsedContextLimit
    if (provider === 'custom' && base_url !== undefined) updates.base_url = allowedBaseUrl
    if (provider === 'custom' && base_url_is_full !== undefined) updates.base_url_is_full = base_url_is_full
    if (provider === 'custom' && isLlmProtocol(weworker_protocol)) updates.active_weworker_protocol = weworker_protocol
    Object.assign(updates, explorationResetPatch(provider))
  }
  res.json(buildSettingsResponse(updateSettings(updates)))
})

// Switch which provider is active
app.post('/settings/provider/activate', async (req, res) => {
  const modelChecks: ModelActivationCheck[] = []
  try {
    const provider = typeof req.body?.provider === 'string' ? req.body.provider : ''
    const settings = await activateCheckedModelSettings(provider, {}, { getSettings, updateSettings, onCheck: check => modelChecks.push(check) })
    res.json({ ...buildSettingsResponse(settings), model_checks: modelChecks })
  } catch (error) {
    res.status(400).json({ detail: error instanceof Error ? error.message : String(error), model_checks: modelChecks })
  }

})


type ProviderRequestBody = {
  provider?: string
  api_key?: string
  openai_api_key?: string
  model?: string
  openai_model?: string
  base_url?: string
  base_url_is_full?: boolean
  openai_base_url?: string
  openai_base_url_is_full?: boolean
  auth_type?: unknown
  weworker_protocol?: unknown
  target?: ProbeTarget
  auto_auth?: boolean
  probe_timeout_seconds?: number
}

function resolveProviderAccess(body: ProviderRequestBody) {
  const settings = getSettings()
  const configuration = getModelConfiguration(settings, body.provider)
  const provider = getProvider(configuration?.provider_id || body.provider || '')
  if (!provider) throw new Error(`Provider '${body.provider || ''}' is not allowed in this build`)
  if (isBuiltinProvider(provider.id)) return builtinProviderAccess(provider)
  const weworkerProtocol = provider.id === 'custom'
    ? body.weworker_protocol === undefined
      ? configuration?.weworker_protocol || settings.weworker_protocol_custom || 'anthropic_messages'
      : isLlmProtocol(body.weworker_protocol) ? body.weworker_protocol : (() => { throw new Error('WeWorker 对话协议无效') })()
    : provider.weworker.protocol
  const savedApiKey =
    configuration?.api_key ?? (provider.id === 'anthropic' ? settings.api_key_anthropic :
      provider.id === 'bank_coding' ? settings.api_key_bank_coding || '' :
      provider.id === 'glm' ? settings.api_key_glm :
      provider.id === 'deepseek' ? settings.api_key_deepseek : provider.id === 'custom' ? settings.api_key_custom : '')
  const apiKey = body.api_key?.trim() || savedApiKey || (provider.id === 'custom' && !configuration && settings.active_provider === 'custom' && !settings.active_model_configuration ? settings.api_key : '')
  const savedOpenAiApiKey = configuration?.openai_api_key || (configuration ? apiKey : provider.id === 'custom' ? settings.openai_api_key_custom || apiKey : apiKey)
  const anthropicFullUrl = provider.id === 'custom'
    && (body.base_url_is_full ?? (configuration ? configuration.base_url_is_full ?? false : settings.base_url_is_full_custom ?? false))
  if (typeof anthropicFullUrl !== 'boolean') throw new Error('使用完整 URL 必须为布尔值')
  const anthropicUrl = body.base_url ?? configuration?.base_url ?? (settings.base_url_custom ||
    (provider.id === 'custom' && settings.active_provider === 'custom' && !settings.active_model_configuration ? settings.base_url : ''))
  const sharedWorkshop = provider.id === 'custom' && isOpenAiProtocol(weworkerProtocol)
  const sharedAddress = sharedWorkshop ? sharedOpenAiWorkshopAddress({
    base_url: anthropicUrl, base_url_is_full: anthropicFullUrl, weworker_protocol: weworkerProtocol,
  }) : undefined
  const openaiFullUrl = provider.id === 'custom' && (sharedWorkshop ? sharedAddress?.openai_base_url_is_full === true
    : body.openai_base_url_is_full ?? (configuration ? configuration.openai_base_url_is_full ?? false : settings.openai_base_url_is_full_custom ?? false))
  if (typeof openaiFullUrl !== 'boolean') throw new Error('使用完整 URL 必须为布尔值')
  const openaiUrl = sharedWorkshop ? sharedAddress?.openai_base_url
    : body.openai_base_url ?? configuration?.openai_base_url ?? settings.openai_base_url_custom
  const weworkerUrl = body.target === 'weworker' && provider.id === 'custom' ? anthropicUrl : undefined
  return {
    provider,
    target: body.target,
    weworkerProtocol,
    ...(provider.desktopAccount ? { weworkerBaseUrl: provider.weworker.baseUrl } : weworkerUrl?.trim() ? { weworkerBaseUrl: normalizeLlmUrlInput(weworkerUrl, anthropicFullUrl) } : {}),
    ...(body.target === 'weworker' ? { weworkerFullUrl: anthropicFullUrl } : {}),
    apiKey: provider.desktopAccount ? desktopAccountKey(apiKey) : apiKey,
    openaiApiKey: provider.desktopAccount ? desktopAccountKey(body.openai_api_key || savedOpenAiApiKey) : sharedWorkshop ? apiKey : body.openai_api_key?.trim() || savedOpenAiApiKey,
    anthropicBaseUrl: provider.id === 'custom'
      ? anthropicUrl?.trim() ? normalizeLlmUrlInput(anthropicUrl, anthropicFullUrl) : undefined
      : provider.weworker.baseUrl,
    anthropicFullUrl,
    openaiBaseUrl: provider.id === 'custom'
      ? openaiUrl?.trim() ? normalizeLlmUrlInput(openaiUrl, openaiFullUrl) : undefined
      : provider.webwright.baseUrl,
    openaiFullUrl,
    anthropicAuthType: provider.id === 'custom'
      ? (body.auth_type === undefined
          ? configuration?.auth_type ?? settings.custom_auth_type
          : isAnthropicAuthType(body.auth_type)
            ? body.auth_type
            : (() => { throw new Error("auth_type must be 'auth_token' or 'api_key'") })())
      : provider.authType,
  }
}

function resolveProviderRequest(body: ProviderRequestBody) {
  const access = resolveProviderAccess(body)
  if (isBuiltinProvider(access.provider.id)) return { ...access, model: access.provider.defaultModel }
  const settings = getSettings()
  const configuration = getModelConfiguration(settings, body.provider)
  const savedModel = configuration?.model ?? (
    access.provider.id === 'anthropic' ? settings.model_anthropic :
    access.provider.id === 'bank_coding' ? settings.model_bank_coding || '' :
    access.provider.id === 'glm' ? settings.model_glm :
    access.provider.id === 'deepseek' ? settings.model_deepseek : access.provider.id === 'custom' ? settings.model_custom ||
      (settings.active_provider === 'custom' && !settings.active_model_configuration ? settings.model : '') : '')
  const savedOpenAiModel = (configuration ? configuration.openai_model : access.provider.id === 'custom' ? settings.openai_model_custom : '') || savedModel
  const model = configuredModel(access.provider.id, body.model === undefined ? savedModel : body.model.trim())
  const sharedWorkshop = access.provider.id === 'custom' && 'weworkerProtocol' in access && isOpenAiProtocol(access.weworkerProtocol)
  return {
    ...access,
    model,
    openaiModel: sharedWorkshop ? model : configuredModel(access.provider.id, body.openai_model === undefined ? savedOpenAiModel : body.openai_model.trim()),
  }
}

app.post('/settings/provider/models', async (req, res) => {
  try {
    const settings = getSettings()
    const configuration = getModelConfiguration(settings, req.body.provider)
    if ((configuration?.provider_id || req.body.provider) === 'custom') {
      const saved = configuration || {
        models_url: settings.models_url_custom, models_auth_type: settings.models_auth_type_custom,
        models_url_is_full: settings.models_url_is_full_custom,
        openai_models_url: settings.openai_models_url_custom,
        openai_models_url_is_full: settings.openai_models_url_is_full_custom,
      }
      const protocol = req.body.weworker_protocol ?? configuration?.weworker_protocol ?? settings.weworker_protocol_custom
      const target = req.body.target === 'webwright' && isOpenAiProtocol(protocol) ? 'weworker' : req.body.target
      const catalog = resolveModelCatalogConfig({ ...req.body,
        ...(target === 'weworker' ? { openai_models_url: '', openai_models_url_is_full: true } : {}),
        ...(target === 'webwright' ? { models_url: '', models_url_is_full: true, models_auth_type: 'inherit' } : {}),
      }, saved)
      const input = resolveProviderAccess({ ...req.body, target,
        ...(catalog.models_url || target === 'webwright' ? { base_url: '', base_url_is_full: false } : {}),
        ...(catalog.openai_models_url || target === 'weworker' ? { openai_base_url: '', openai_base_url_is_full: false } : {}),
      })
      res.json(await listProviderModels({ ...input, modelsUrl: catalog.models_url,
        modelsUrlIsFull: catalog.models_url_is_full, openaiModelsUrlIsFull: catalog.openai_models_url_is_full,
        modelsAuthType: catalog.models_auth_type, openaiModelsUrl: catalog.openai_models_url }))
    } else res.json(await listProviderModels(resolveProviderAccess(req.body as ProviderRequestBody)))
  } catch (error) {
    res.status(400).json({ detail: error instanceof Error ? error.message : String(error) })
  }
})

app.post('/settings/provider/probe', async (req, res) => {
  try {
    const body = req.body as ProviderRequestBody
    const timeoutSeconds = body.probe_timeout_seconds === undefined ? 30 : body.probe_timeout_seconds
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 120) {
      res.status(400).json({ detail: 'probe_timeout_seconds must be an integer from 1 to 120' })
      return
    }
    if (body.target !== 'weworker' && body.target !== 'webwright') {
      res.status(400).json({ detail: "target must be 'weworker' or 'webwright'" })
      return
    }
    const input = resolveProviderRequest(body)
    const stream = req.get('accept') === 'application/x-ndjson'
    let attemptStarted = performance.now()
    let retryCount = 0
    const options = {
      ...input, timeoutMs: timeoutSeconds * 1000, timeoutRetries: 3,
      onProbeAttempt: (attempt: number) => {
        attemptStarted = performance.now()
        if (attempt > 0) retryCount += 1
        if (stream && !res.destroyed) res.write(JSON.stringify({ type: 'attempt', retry_count: retryCount }) + '\n')
      },
    }
    if (stream) {
      res.type('application/x-ndjson')
      res.set('Cache-Control', 'no-store')
      res.flushHeaders()
    }
    const result = body.target === 'weworker'
      ? await probeTimedMainConnection({ ...options, autoAuth: body.auto_auth === true })
      : await probeProviderProtocol({ ...options, target: body.target, verifyResponse: true })
    if (!stream) res.json(result)
    else if (!res.destroyed) res.end(JSON.stringify({ type: 'result', result: {
      ...result, retry_count: retryCount, attempt_elapsed_ms: Math.round(performance.now() - attemptStarted),
    } }) + '\n')
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    if (res.destroyed) return
    if (res.headersSent) res.end(JSON.stringify({ type: 'result', result: { ok: false, detail } }) + '\n')
    else res.status(400).json({ detail })
  }
})

registerExplorationModelRoutes(app, { getSettings, updateSettings })
registerConversationModelRoutes(app, {
  getSettings,
  hasWork: id => Boolean(store.getWork(id)),
  isBusy: id => isChatSessionBusy(id) || sharedChatTurns.isActive(id),
  onContextLimitChanged: id => disposeIdleChatSession(id, 'context_limit_changed'),
})

app.get('/settings/channels', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json(publicChannelSettings(getSettings()))
})

const queueChannelMutation = createChannelMutationQueue()

// A WeCom bot serves either the main channel or exactly one dedicated agent.
function assertWecomBotNotUsedByAgent(botId: string | undefined): void {
  const agent = botId ? findAgentByBotId(botId) : null
  if (agent) throw new Error(`该企业微信机器人已被WeWorker Bot「${agent.name}」使用，一个机器人只能连接一个 Agent`)
}

// Same rule for WeChat bots, identified by their login token.
function assertWeixinTokenNotUsedByAgent(token: string | undefined): void {
  const agent = token ? findAgentByWeixinToken(token) : null
  if (agent) throw new Error(`该微信机器人已被WeWorker Bot「${agent.name}」使用，一个机器人只能连接一个 Agent`)
}

async function syncChannelSettings(previous: Settings, updated: Settings) {
  await syncAppBotChannel('qq', channelManager, previous.channels.qq, updated.channels.qq,
    config => new QQChannel(config), () => channelLog.error('QQ channel start failed'))
  await syncAppBotChannel('feishu', channelManager, previous.channels.feishu, updated.channels.feishu,
    config => new FeishuChannel(config), () => channelLog.error('Feishu channel start failed'))
  await syncWecomChannel(channelManager, previous.channels.wecom, updated.channels.wecom,
    config => new WecomChannel(config), () => channelLog.error('WeCom channel start failed'))
  await syncWeixinChannel(channelManager, previous.channels.weixin, updated.channels.weixin,
    config => new WeixinChannel(config), () => channelLog.error('Weixin channel start failed'))
}

async function mutateChannelProfile(type: ChannelType, action: string, id: unknown, input: Record<string, unknown> = {}) {
  return queueChannelMutation('settings', async () => {
    const previous = getSettings()
    if (type === 'weixin' && action === 'save' && input.base_url !== undefined) {
      if (typeof input.base_url !== 'string') throw new Error('微信服务地址格式无效')
      input = { ...input, base_url: assertAllowedWeixinBaseUrl(input.base_url, ALLOWED_WEIXIN_BASE_URLS) }
    }
    const change = changeChannelConfiguration(previous, type, action, id, input)
    if (action === 'save' || action === 'activate' || action === 'qr-import') {
      const entry = change.updates.channel_configurations[change.id]
      if (type === 'wecom') assertWecomBotNotUsedByAgent(entry ? (entry.config as { bot_id?: string }).bot_id : '')
      if (type === 'weixin') assertWeixinTokenNotUsedByAgent(entry ? (entry.config as { token?: string }).token : '')
    }
    const updated = updateSettings(change.updates)
    await syncChannelSettings(previous, updated)
    return { ...publicChannelSettings(getSettings()), selected_id: change.id }
  })
}

app.post('/settings/channels/configuration', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  const { channel, action, id, config = {}, name } = req.body || {}
  if (!isChannelType(channel) || !config || typeof config !== 'object' || Array.isArray(config)) return res.status(400).json({ detail: '机器人配置格式无效' })
  try { res.json(await mutateChannelProfile(channel, action, id, action === 'rename' ? { name } : config)) }
  catch (error) { res.status(400).json({ detail: error instanceof Error ? error.message : '机器人操作失败' }) }
})

const channelProbesInFlight = new Set<string>()
app.post('/settings/channels/probe', async (req, res) => {
  const { channel, config = {}, profile_id } = req.body || {}
  if (!isProbeChannel(channel) || !config || typeof config !== 'object' || Array.isArray(config)) {
    return res.status(400).json({ detail: '通道或配置格式无效' })
  }
  if (channelProbesInFlight.has(channel)) return res.status(409).json({ detail: '该通道正在检测，请稍后重试' })
  channelProbesInFlight.add(channel)
  try {
    const settings = getSettings()
    const saved = profile_id === undefined ? settings.channels[channel] : getChannelConfiguration(settings, channel, profile_id).config
    const isActive = profile_id === undefined || settings.active_channel_configurations?.[channel] === profile_id
    const active = channel === 'wecom' && isActive ? channelManager.getChannel('wecom') : undefined
    const wxUser = channel === 'weixin' && isActive ? store.getLatestChannelNotifyTarget('weixin') : null
    const result = await probeChannel(channel, config, { ...saved }, {
      allowedWeixinUrls: ALLOWED_WEIXIN_BASE_URLS,
      activeWecom: active instanceof WecomChannel ? active : undefined,
      weixinUser: wxUser?.user_id ? { id: wxUser.user_id, contextToken: wxUser.extra?.context_token } : undefined,
    })
    res.json(result)
  } catch {
    res.status(500).json({ detail: '通道检测失败，请稍后重试' })
  } finally {
    channelProbesInFlight.delete(channel)
  }
})

app.post('/settings/channels', async (req, res) => {
  try { await queueChannelMutation('settings', async () => {
  const { qq, weixin, wecom, feishu } = req.body as {
    qq?: { enabled?: boolean; app_id?: string; app_secret?: string; owner_user_id?: string; owner_permission_level?: string }
    weixin?: { enabled?: boolean; token?: string; base_url?: string; owner_user_id?: string; owner_permission_level?: string }
    wecom?: { enabled?: boolean; bot_id?: string; secret?: string; owner_user_id?: string; owner_permission_level?: string }
    feishu?: { enabled?: boolean; app_id?: string; app_secret?: string; owner_user_id?: string; owner_permission_level?: string }
  }
  const s = getSettings()
  const nextOwnerIds = {
    qq: qq?.owner_user_id ?? s.channels.qq.owner_user_id,
    weixin: weixin?.owner_user_id ?? s.channels.weixin.owner_user_id,
    wecom: wecom?.owner_user_id ?? s.channels.wecom.owner_user_id,
    feishu: feishu?.owner_user_id ?? s.channels.feishu.owner_user_id,
  }
  for (const channel of ['qq', 'weixin', 'wecom', 'feishu'] as const) {
    const error = validateOwnerUserId(channel, nextOwnerIds[channel])
    if (error) return res.status(400).json({ detail: error })
  }
  try {
    assertWecomBotNotUsedByAgent(String(wecom?.bot_id ?? s.channels.wecom.bot_id ?? '').trim())
  } catch (e) {
    return res.status(409).json({ detail: e instanceof Error ? e.message : String(e) })
  }
  let nextWeixinBaseUrl: string
  let nextWeixinToken: string
  try {
    nextWeixinToken = resolveWeixinToken(weixin?.token, s.channels.weixin.token)
    nextWeixinBaseUrl = assertAllowedWeixinBaseUrl(weixin?.base_url ?? s.channels.weixin.base_url, ALLOWED_WEIXIN_BASE_URLS)
  } catch (e) {
    res.status(400).json({ detail: e instanceof Error ? e.message : String(e) })
    return
  }
  try {
    assertWeixinTokenNotUsedByAgent(nextWeixinToken)
  } catch (e) {
    return res.status(409).json({ detail: e instanceof Error ? e.message : String(e) })
  }

  const updated = updateSettings({
    channels: {
      qq: {
        enabled: qq?.enabled ?? s.channels.qq.enabled,
        app_id: qq?.app_id ?? s.channels.qq.app_id,
        app_secret: qq?.app_secret ?? s.channels.qq.app_secret,
        owner_user_id: nextOwnerIds.qq,
        owner_permission_level: normalizeOwnerPermissionLevel(qq?.owner_permission_level ?? s.channels.qq.owner_permission_level),
      },
      weixin: {
        enabled: weixin?.enabled ?? s.channels.weixin.enabled,
        token: nextWeixinToken,
        base_url: nextWeixinBaseUrl,
        owner_user_id: nextOwnerIds.weixin,
        owner_permission_level: normalizeOwnerPermissionLevel(weixin?.owner_permission_level ?? s.channels.weixin.owner_permission_level),
      },
      wecom: {
        enabled: wecom?.enabled ?? s.channels.wecom.enabled,
        bot_id: wecom?.bot_id ?? s.channels.wecom.bot_id,
        secret: wecom?.secret ?? s.channels.wecom.secret,
        owner_user_id: nextOwnerIds.wecom,
        owner_permission_level: normalizeOwnerPermissionLevel(wecom?.owner_permission_level ?? s.channels.wecom.owner_permission_level),
      },
      feishu: {
        enabled: feishu?.enabled ?? s.channels.feishu.enabled,
        app_id: feishu?.app_id ?? s.channels.feishu.app_id,
        app_secret: feishu?.app_secret ?? s.channels.feishu.app_secret,
        owner_user_id: nextOwnerIds.feishu,
        owner_permission_level: normalizeOwnerPermissionLevel(feishu?.owner_permission_level ?? s.channels.feishu.owner_permission_level),
      },
    },
  })

  // Dynamic channel start/stop based on new settings
  if (qq) await syncAppBotChannel('qq', channelManager, s.channels.qq, updated.channels.qq,
    config => new QQChannel(config), () => channelLog.error('QQ channel start failed'))

  // WeChat
  await syncWeixinChannel(channelManager, s.channels.weixin, updated.channels.weixin,
    config => new WeixinChannel(config), () => channelLog.error('Weixin channel start failed'))

  // WeCom (浼佷笟寰俊)
  await syncWecomChannel(channelManager, s.channels.wecom, updated.channels.wecom,
    config => new WecomChannel(config), () => channelLog.error('WeCom channel start failed'))

  if (feishu) await syncAppBotChannel('feishu', channelManager, s.channels.feishu, updated.channels.feishu,
    config => new FeishuChannel(config), () => channelLog.error('Feishu channel start failed'))

  res.json(publicChannelSettings(updated))
  }) } catch { res.status(500).json({ detail: '保存机器人配置失败，请重试' }) }
})

// 鈹€鈹€ WeChat QR Login 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

// These credential-bearing responses must never be cached or logged.
for (const [type, service] of [['qq', new QqQrService()], ['feishu', new FeishuQrService()]] as const) {
  app.post(`/settings/${type}/qr-start`, async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    try { res.json(await service.start()) }
    catch { res.status(502).json({ detail: '获取二维码失败，请稍后重试或手动配置' }) }
  })
  app.post(`/settings/${type}/qr-poll`, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    if (typeof req.body?.session_id !== 'string') { res.status(400).json({ detail: '请先获取二维码' }); return }
    try { res.json(await service.poll(req.body.session_id)) }
    catch { res.status(502).json({ detail: '获取扫码结果失败，请重新扫码或手动配置' }) }
  })
  app.post(`/settings/${type}/qr-cancel`, (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    if (typeof req.body?.session_id === 'string') service.cancel(req.body.session_id)
    res.json({ ok: true })
  })
}

// In-memory QR login state
const wecomQr = new WecomQrService()
app.post('/settings/wecom/qr-start', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  try { res.json(await wecomQr.start()) }
  catch { res.status(502).json({ detail: '获取企业微信二维码失败，请稍后重试' }) }
})
app.post('/settings/wecom/qr-poll', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  if (typeof req.body?.session_id !== 'string') { res.status(400).json({ detail: '请先获取二维码' }); return }
  try { res.json(await wecomQr.poll(req.body.session_id)) }
  catch { res.status(502).json({ detail: '获取扫码结果失败，请重新扫码或手动填写' }) }
})
app.post('/settings/wecom/qr-cancel', (req, res) => {
  if (typeof req.body?.session_id === 'string') wecomQr.cancel(req.body.session_id)
  res.json({ ok: true })
})

let _weixinQrState: { qrcode: string; qrcodeUrl: string; startedAt: number; profileId?: string; sessionId: string; completing?: boolean } | null = null

app.post('/settings/weixin/qr-start', async (req, res) => {
  try {
    const s = getSettings()
    const profileId = req.body?.profile_id
    const saved = profileId === undefined ? s.channels.weixin : getChannelConfiguration(s, 'weixin', profileId).config as typeof s.channels.weixin
    const baseUrl = assertAllowedWeixinBaseUrl(saved.base_url, ALLOWED_WEIXIN_BASE_URLS)
    const qr = await fetchQRCode(baseUrl)
    _weixinQrState = { qrcode: qr.qrcode, qrcodeUrl: qr.qrcode_img_content, startedAt: Date.now(), profileId, sessionId: channelQrId() }
    res.json({ ok: true, qrcode_url: qr.qrcode_img_content, session_id: _weixinQrState.sessionId })
  } catch (e) {
    res.status(500).json({ detail: e instanceof Error ? e.message : String(e) })
  }
})

app.post('/settings/weixin/qr-poll', async (req, res) => {
  if (!_weixinQrState) {
    res.status(400).json({ detail: '请先发起扫码登录' })
    return
  }
  const run = _weixinQrState
  if (run.completing) return res.json({ status: 'waiting', message: '正在保存配置…' })
  if ((run.profileId && req.body?.session_id !== run.sessionId) || (req.body?.session_id && req.body.session_id !== run.sessionId)) return res.status(409).json({ detail: '二维码已被替换，请重新扫码' })
  // Expire after 5 minutes
  if (Date.now() - _weixinQrState.startedAt > 5 * 60_000) {
    _weixinQrState = null
    res.json({ status: 'expired', message: '二维码已过期，请重新生成' })
    return
  }
  try {
    const s = getSettings()
    const saved = run.profileId ? getChannelConfiguration(s, 'weixin', run.profileId).config as typeof s.channels.weixin : s.channels.weixin
    const baseUrl = assertAllowedWeixinBaseUrl(saved.base_url, ALLOWED_WEIXIN_BASE_URLS)
    const status = await pollQRStatus(baseUrl, run.qrcode)
    if (_weixinQrState !== run) return res.status(409).json({ detail: '二维码已更新，请重新扫码' })

    if (status.status === 'confirmed' && status.bot_token) {
      if (run.completing) return res.json({ status: 'waiting', message: '正在保存配置…' })
      run.completing = true
      const config = {
        enabled: true, token: status.bot_token,
        base_url: assertAllowedWeixinBaseUrl(status.baseurl || saved.base_url, ALLOWED_WEIXIN_BASE_URLS),
        owner_user_id: saved.token === status.bot_token ? saved.owner_user_id : '',
        owner_permission_level: saved.token === status.bot_token ? normalizeOwnerPermissionLevel(saved.owner_permission_level) : 'qa_only',
      }
      if (run.profileId) await mutateChannelProfile('weixin', 'save', run.profileId, config)
      else await queueChannelMutation('settings', async () => {
        assertWeixinTokenNotUsedByAgent(config.token)
        const previous = getSettings()
        const updated = updateSettings({ channels: { ...previous.channels, weixin: { ...previous.channels.weixin, ...config, owner_permission_level: normalizeOwnerPermissionLevel(config.owner_permission_level) } } })
        await syncChannelSettings(previous, updated)
      })
      if (_weixinQrState === run) _weixinQrState = null

      res.json({ status: 'confirmed', message: '微信连接成功' })
    } else if (status.status === 'expired') {
      _weixinQrState = null
      res.json({ status: 'expired', message: '二维码已过期，请重新生成' })
    } else {
      res.json({ status: status.status, message: status.status === 'scaned' ? '已扫码，请在微信确认' : '等待扫码…' })
    }
  } catch (e) {
    run.completing = false
    res.status(500).json({ detail: e instanceof Error ? e.message : String(e) })
  }
})

app.post('/settings/weixin/qr-cancel', (req, res) => {
  _weixinQrState = cancelWeixinQrSession(_weixinQrState, req.body?.session_id)
  res.setHeader('Cache-Control', 'no-store')
  res.json({ ok: true })
})

// 鈹€鈹€ Skills 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

app.use(createSkillManagementRouter(SKILLS_DIR, (name) => officialSkillBuildTime(name,
  (id) => parseAllAdapters().get(id)?.managed?.source === 'builtin',
), () => refreshDesktopAdapterSkillsIfStale(SKILLS_DIR)))

app.post('/skills/import-zip', express.raw({ type: ['application/zip', 'application/x-zip-compressed'], limit: '50mb' }), async (req, res) => {
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    res.status(400).json({ detail: '请选择 ZIP 文件' })
    return
  }
  try {
    const archiveName = typeof req.query.name === 'string' && req.query.name
      ? req.query.name
      : 'imported-skill.zip'
    const skills = await importSkillZip(req.body, SKILLS_DIR, archiveName)
    res.json({ ok: true, skills })
  } catch (error) {
    res.status(400).json({ detail: error instanceof Error ? error.message : '导入 Skill ZIP 失败' })
  }
})

app.post('/skills/import-zip-path', async (req, res) => {
  const archivePath = typeof req.body?.path === 'string' ? req.body.path : ''
  if (!archivePath) {
    res.status(400).json({ detail: '请选择 ZIP 文件' })
    return
  }
  try {
    const skills = await importSkillZipFile(archivePath, SKILLS_DIR)
    res.json({ ok: true, skills })
  } catch (error) {
    res.status(400).json({ detail: error instanceof Error ? error.message : '导入 Skill ZIP 失败' })
  }
})

app.post('/skills/:name/resources/import', (req, res) => {
  const safeName = sanitizeSkillDirectoryName(req.params.name)
  const dir = path.join(SKILLS_DIR, safeName)
  if (!fs.existsSync(dir)) {
    res.status(404).json({ detail: 'Skill not found' })
    return
  }
  try {
    const paths = Array.isArray(req.body?.paths) ? req.body.paths : []
    const parentRelativePath = typeof req.body?.parentRelativePath === 'string' ? req.body.parentRelativePath : ''
    const resources = importSkillDirectoryResources(dir, paths, parentRelativePath)
    res.json({ ok: true, name: safeName, resources })
  } catch (e: any) {
    res.status(400).json({ detail: e.message || 'import failed' })
  }
})

app.get('/skills/:name/resources/preview', (req, res) => {
  const safeName = sanitizeSkillDirectoryName(req.params.name)
  const dir = path.join(SKILLS_DIR, safeName)
  if (!fs.existsSync(dir)) {
    res.status(404).json({ detail: 'Skill not found' })
    return
  }
  const relativePath = typeof req.query.path === 'string' ? req.query.path : ''
  try {
    const preview = readResourceFilePreview(dir, relativePath)
    res.json({ ok: true, ...preview })
  } catch (e) {
    res.status(400).json({ detail: e instanceof Error ? e.message : 'failed to preview resource' })
  }
})

app.get('/skills/:name/directory', (req, res) => {
  const safeName = sanitizeSkillDirectoryName(req.params.name)
  const dir = path.join(SKILLS_DIR, safeName)
  if (!fs.existsSync(dir)) {
    res.status(404).json({ detail: 'Skill not found' })
    return
  }
  res.json({ ok: true, path: dir })
})

app.delete('/skills/:name', (req, res) => {
  const safeName = sanitizeSkillDirectoryName(req.params.name)
  try {
    fs.rmSync(path.join(SKILLS_DIR, safeName), { recursive: true, force: true })
    res.json({ ok: true })
  } catch {
    res.status(404).json({ detail: 'Skill not found' })
  }
})

// 鈹€鈹€ Debug 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

app.post('/debug/chat', async (_req, res) => {
  const settings = getSettings()
  const { query } = await import('@anthropic-ai/claude-agent-sdk')
  const { buildMcpServer } = await import('./tools.js')
  const mcpServer = buildMcpServer()
  log.debug(' static adapter tools:', [...parseAllAdapters().values()].flatMap(a => a.tools).map(t => t.name))
  const msgs: string[] = []
  let runtime: Awaited<ReturnType<typeof prepareModelRuntime>> | undefined
  try {
    runtime = await prepareModelRuntime(settings)
    for await (const msg of query({
      prompt: '浣犲ソ',
      options: {
        model: settings.model,
        permissionMode: 'default',
        canUseTool: createUnifiedToolGuard(),
        settings: buildAgentFilesystemSettings(getUserDirectory()),
        mcpServers: { weworker: mcpServer },
        env: buildConfiguredModelEnv(runtime.settings),
      },
    })) {
      msgs.push(msg.type)
      if ((msg as { type: string }).type === 'assistant') {
        const content = (msg as { message?: { content?: unknown[] } }).message?.content
        res.json({ ok: true, msgs, content })
        return
      }
    }
  } catch (e) {
    res.json({ ok: false, error: e instanceof Error ? e.message : String(e), msgs })
    return
  } finally {
    await runtime?.close()
  }
  res.json({ ok: false, msgs, note: 'no assistant message' })
})

// 鈹€鈹€ Sites & Tools 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

app.get('/registry-icons', (_req, res) => {
  res.json({
    defaultIcon: getRegistryDefaultIcon(),
    byId: getRegistryIconById(),
  })
})

function formatAdapterToolsForApi(tools: StaticToolDef[]) {
  return tools.map((t) => {
    const params = t.parameters as Record<string, unknown>
    const props = (params?.properties as Record<string, { type?: string; description?: string }>) ?? {}
    const required = (params?.required as string[]) ?? []
    const patchedProps = { ...props }
    const patchedRequired = [...required]
    if (props.file_base64) {
      patchedProps.file_path = {
        type: 'string',
        description: '本地文件的绝对路径（与 file_base64 二选一）',
      }
      const idx = patchedRequired.indexOf('file_base64')
      if (idx >= 0) patchedRequired.splice(idx, 1)
    }
    return {
      name: t.name,
      description: t.description,
      parameters: Object.entries(patchedProps).map(([name, def]) => ({
        name,
        type: def.type ?? 'string',
        description: def.description ?? '',
        required: patchedRequired.includes(name),
      })),
    }
  })
}

function describeSites(onlyIds?: Set<string>) {
  const allAdapters = parseAllAdapters()
  const adaptersDir = findAdaptersDirectory()
  const settings = getSettings()
  const customTP = settings.custom_test_prompts || {}
  const sites = [...allAdapters.values()].filter(a => !onlyIds || onlyIds.has(a.id)).map(a => {
    const enabled = getSiteEnabled(a.id, a.defaultEnabled, a.managed?.enabled)
    // Visibility: user setting takes precedence; if no user setting, use registry default
    const userToggle = settings.site_toggles[a.id]
    const visible = userToggle === undefined
      ? (enabled && !a.hidden)  // No user setting: use registry hidden default
      : (userToggle !== false && userToggle !== 'hidden')  // User has set: respect it
    const officialScenarioDefs = getOfficialScenarioDefs(a)
    const officialScenarios = resolveSiteScenarios(
      a,
      a.registryScenarios?.length ? officialScenarioDefs : undefined,
    )
    const customScenarioDefs = getCustomScenariosForSite(allAdapters, a.id)
    const customScenarios = customScenarioDefs.length
      ? resolveSiteScenarios(a, customScenarioDefs).map((scenario) => ({ ...scenario, source: 'user' as const }))
      : []
    const scenarios = [...officialScenarios, ...customScenarios]
    const customSkills = listCustomSkills(a.id)
    const resolvedTools = resolveToolsForAdapter(a, adaptersDir)
    return {
    id: a.id,
    name: a.name,
    icon: a.icon,
    iconUrl: a.iconUrl,
    promptVarDisplay: a.promptVarDisplay,
    description: a.description,
    detailDescription: a.detailDescription,
    toolCount: resolvedTools.length,
    customSkillCount: customSkills.length,
    scenarioCount: scenarios.length,
    enabled,
    clientEnabled: a.clientEnabled,
    visible: enabled && visible,
    hidden: a.hidden,
    managed: a.managed,
    uploader: a.uploader,
    domains: a.displayDomains ?? a.match,
    version: a.managed?.version ?? null,
    testPrompts: customTP[a.id] != null ? customTP[a.id] : a.testPrompts,
    customSkills,
    scenarios: scenarios.map((sc) => ({
      id: sc.id,
      title: sc.title,
      summary: sc.summary,
      steps: sc.steps,
      toolNames: sc.toolNames,
      prompts: sc.prompts,
      updated_at: sc.updated_at,
      source: sc.source,
    })),
    tools: formatAdapterToolsForApi(resolvedTools),
  }})
  // 路由直达徽标（第 3/4 层之上的配置面）：只对**已启用**站点计算，且条目必须落在当前
  // Adapter 集合内（作用域过滤），因此站点被禁用或它的路由条目引用了不存在的工具时，
  // 徽标会如实熄灭，而不是留下一个「配置里还写着」的假亮。
  // 坏配置不能让只读接口 500：加载失败一律退化为「全部不可直达」。
  const enabledIds = new Set([...allAdapters.values()]
    .filter(a => getSiteEnabled(a.id, a.defaultEnabled, a.managed?.enabled)).map(a => a.id))
  const { routable: routableIds, entryCount: routeEntryCount } = computeRoutableSitesFromConfig(enabledIds)
  return sites.map((site) => ({
    ...site,
    routable: routableIds.has(site.id),
    routeEntryCount: routeEntryCount.get(site.id) ?? 0,
  }))
}

app.get('/sites', (_req, res) => res.json(describeSites()))

// 当前生效的 `!别名` 清单（`router-config/aliases.json` + 用户覆盖层，经作用域过滤）。
// 输入框据此判断「`!xxx` 是路由命令还是 shell 命令」，从而与后端别名**同源**——
// 改配置后前端不需要跟着改硬编码清单，避免两边漂移。
app.get('/router/aliases', (_req, res) => {
  try {
    const enabledIds = new Set(
      [...parseAllAdapters().values()]
        .filter(a => getSiteEnabled(a.id, a.defaultEnabled, a.managed?.enabled))
        .map(a => a.id),
    )
    res.json({ aliases: listAliasTexts(getScopedRouterConfig(enabledIds).bundle.aliases?.aliases) })
  } catch (error) {
    log.warn('router aliases unavailable', error)
    res.json({ aliases: [] })
  }
})

// A work ID is resolved on the server; the client cannot nominate another workspace.
const pendingFastRoutes = new DesktopRouteCandidateStore()
const localFastRoutes = createLocalApprovedRouteService()
/** Native command tools plus the WeWorker Shell fallback. */
const SHELL_TOOL_NAMES = new Set(['bash', 'powershell', 'weworker_powershell'])
function fastRouteScope(req: express.Request): { workId: string; workspaceId: string } | null {
  const workId = typeof req.query.workId === 'string' ? req.query.workId : ''
  const work = workId ? store.getWork(workId) : null
  return work ? { workId, workspaceId: work.workspace_directory } : null
}
function candidateBase(scope: { workId: string; workspaceId: string }, candidateId: string): LocalRouteBase | null {
  const verified = pendingFastRoutes.getRunnable(scope.workspaceId, candidateId)
  if (!verified || verified.candidate.workId !== scope.workId) return null
  return { workspaceId: scope.workspaceId, scope: 'machine', question: verified.candidate.question,
    tool: `${verified.candidate.tool.adapterId}.${verified.candidate.tool.toolId}`, args: { ...verified.args } }
}
function candidateKeys(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 8) return null
  if (value.some(key => typeof key !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(key))) return null
  return new Set(value).size === value.length ? value as string[] : null
}
function fastRouteReserved(question: string): boolean {
  if (!isStandaloneDesktopRouteQuestion(question)) return true
  try {
    const { plan } = planRouteDecision({ message: question, workId: 'local-route-check' })
    return !!plan.blocked || plan.steps.length > 0
  } catch { return true }
}
/** 最近一次真实执行参数：只用来展示「上次你实际用的值」，不参与派发决策。 */
function recentUsageFor(workId: string): Map<string, Record<string, unknown>> {
  const usage = new Map<string, Record<string, unknown>>()
  for (const item of store.listRecentRouteTimings(workId)) {
    if (usage.has(item.tool)) continue
    try {
      const parsed: unknown = JSON.parse(item.args)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) usage.set(item.tool, parsed as Record<string, unknown>)
    } catch { /* malformed timing is ignored, never guessed */ }
  }
  return usage
}
const FAST_ROUTE_TEST_ERRORS: Partial<Record<LocalRouteError['reason'], string>> = {
  unsafe: '测试结果里有不能展示的字段，已拒绝写入',
  unavailable: '这条工具当前不可用（未启用、非只读或需要确认）',
  dispatch_failed: '只读查询失败或超时，请稍后重试',
  conflict: '这句话已经被系统路由占用，不能再加本地路由',
  invalid: '本地路由存储状态异常，请检查后重试',
}
app.get('/router/fast-routes', (req, res) => {
  const scope = fastRouteScope(req)
  if (!scope) { res.status(400).json({ detail: '请先打开一个对话工作区' }); return }
  const local = localFastRoutes.list(scope.workspaceId, { isReserved: fastRouteReserved })
  const candidates = pendingFastRoutes.list(scope.workspaceId).map(candidate => {
    const tool = `${candidate.tool.adapterId}.${candidate.tool.toolId}`
    const runnable = candidate.verification !== 'identity_only_unverified'
    return {
      id: candidate.id, title: candidate.question, siteName: candidate.tool.adapterId, tool,
      description: candidate.verification === 'verified'
        ? '来自一次结构化只读查询；先测试确认展示字段，再启用'
        : candidate.verification === 'observed_shell'
          ? '来自一次成功的 webcli 命令；先测试确认参数与字段，再启用'
          : '只发现了路由身份，没有可信的固定参数，不能测试或启用',
      verification: candidate.verification,
      // The guarded preview/approve endpoints exist now; fixed args stay server-private and
      // are only reachable through those two endpoints.
      runnableArgs: runnable ? {} : null,
      displayFields: [],
    }
  })
  const system = loadScenarioRoutes()
  const engine = getRouteEngine()
  // A broken adapter directory must not 500 this read-only page; the domain still shows.
  let siteLabels: Map<string, string> | undefined
  try { siteLabels = new Map([...parseAllAdapters().values()].map(adapter => [adapter.id, adapter.name])) } catch { siteLabels = undefined }
  const rows = buildFastRouteRows({
    bundle: engine.bundle,
    scenarioRoutes: system,
    local: local.routes,
    localRevision: local.revision,
    routableTools: engine.routableTools,
    usage: recentUsageFor(scope.workId),
    siteLabels,
  })
  res.setHeader('Cache-Control', 'no-store')
  res.json({ candidates, routes: rows, status: local.status })
})
app.post('/router/fast-routes/candidates/:id/test', async (req, res) => {
  const scope = fastRouteScope(req)
  if (!scope) { res.status(400).json({ detail: '请先打开一个对话工作区' }); return }
  const base = candidateBase(scope, req.params.id)
  // Shell tool-use events have no trustworthy fixed-argument execution receipt.
  // Never guess an executable command from their text or replay unverified data.
  if (!base) { res.status(404).json({ detail: '候选不存在，或缺少可信的只读查询回执' }); return }
  const keys = candidateKeys(req.body?.displayFields)
  if (!keys) { res.status(400).json({ detail: '展示字段格式无效' }); return }
  try {
    const preview = await localFastRoutes.previewFields(base, keys, { workId: scope.workId, isReserved: fastRouteReserved })
    const revision = preview.revision ?? localFastRoutes.snapshot().revision
    res.json({ ok: true, previewMarkdown: preview.markdown, previewToken: preview.token, revision,
      displayFields: preview.fields.map(field => ({ key: field.key, label: field.key })) })
  } catch (error) {
    const reason = error instanceof LocalRouteError ? error.reason : 'dispatch_failed'
    res.status(409).json({ detail: FAST_ROUTE_TEST_ERRORS[reason] ?? '只读测试失败，未做任何改动' })
  }
})
app.post('/router/fast-routes/candidates/:id/approve', (req, res) => {
  const scope = fastRouteScope(req)
  if (!scope) { res.status(400).json({ detail: '请先打开一个对话工作区' }); return }
  if (!candidateBase(scope, req.params.id)) {
    res.status(404).json({ detail: '候选不存在，或缺少可信的只读查询回执' }); return
  }
  const keys = candidateKeys(req.body?.displayFields)
  const token = typeof req.body?.previewToken === 'string' ? req.body.previewToken : ''
  const revision = Number.isSafeInteger(req.body?.expectedRevision) ? req.body.expectedRevision as number : -1
  if (!keys || !token || revision < 0) { res.status(400).json({ detail: '请先完成只读测试再启用' }); return }
  try {
    const route = localFastRoutes.approveStored(token, revision, keys, { isReserved: fastRouteReserved })
    pendingFastRoutes.consumeRunnable(scope.workspaceId, req.params.id)
    res.json({ ok: true, route: { id: route.id, revision: localFastRoutes.snapshot().revision } })
  } catch (error) {
    const reason = error instanceof LocalRouteError ? error.reason : 'preview_required'
    res.status(409).json({ detail: FAST_ROUTE_TEST_ERRORS[reason]
      ?? (reason === 'stale' ? '列表已变化，请刷新后重新测试' : '预览已失效，请重新测试')
    })
  }
})
app.post('/router/fast-routes/candidates/:id/ignore', (req, res) => {
  const scope = fastRouteScope(req)
  if (!scope) { res.status(400).json({ detail: '请先打开一个对话工作区' }); return }
  res.json({ ok: pendingFastRoutes.ignore(scope.workspaceId, req.params.id) })
})
app.delete('/router/fast-routes/local/:id', (req, res) => {
  const scope = fastRouteScope(req)
  if (!scope) { res.status(400).json({ detail: '请先打开一个对话工作区' }); return }
  try {
    const expected = Number(req.body?.expectedRevision)
    localFastRoutes.remove(req.params.id, scope.workspaceId,
      Number.isSafeInteger(expected) ? expected : localFastRoutes.snapshot().revision)
    res.json({ ok: true })
  } catch (error) {
    res.status(error instanceof LocalRouteError && error.reason === 'unavailable' ? 404 : 409).json({ detail: '本地路由不存在或状态已变化' })
  }
})

const hubPublisher = createAdapterHubPublisher()

function publisherRoute(run: (req: express.Request) => unknown | Promise<unknown>): express.RequestHandler {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    try {
      res.json(await run(req))
    } catch (error) {
      res.status(error instanceof PublisherError ? error.status : 502)
        .json({ detail: error instanceof PublisherError ? error.message : 'AdapterHub 发布操作失败，请稍后重试。' })
    }
  }
}

app.get('/adapter-hub/publisher', publisherRoute(() => hubPublisher.status()))
app.post('/adapter-hub/publisher/start', publisherRoute(() => hubPublisher.start()))
app.post('/adapter-hub/publisher/poll', publisherRoute(() => hubPublisher.poll()))
app.delete('/adapter-hub/publisher/pending', publisherRoute(() => { hubPublisher.cancelPending(); return { ok: true } }))
app.delete('/adapter-hub/publisher', publisherRoute(() => hubPublisher.logout()))
app.post('/adapter-hub/publisher/preview', express.raw({ type: 'application/octet-stream', limit: MAX_PUBLISH_BYTES, inflate: false }), publisherRoute(req => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new PublisherError(400, '请选择有效的 Adapter ZIP 包。')
  return hubPublisher.preview(req.body)
}))
app.post('/adapter-hub/publisher/preview-local', publisherRoute(async req => {
  let zip: unknown
  try { ({ zip } = await chatRequestStorage.consume('adapter-hub-preview', req.body?.reference)) }
  catch { throw new PublisherError(400, '所选 ZIP 已失效，请重新选择。') }
  if (typeof zip !== 'string' || zip.length > Math.ceil(MAX_PUBLISH_BYTES / 3) * 4) {
    throw new PublisherError(400, '请选择有效的 Adapter ZIP 包。')
  }
  const bytes = Buffer.from(zip, 'base64')
  if (!bytes.length || bytes.length > MAX_PUBLISH_BYTES) throw new PublisherError(400, 'Adapter ZIP 包大小无效。')
  return hubPublisher.preview(bytes)
}))
app.post('/adapter-hub/publisher/installed/:id/preview', publisherRoute(req => {
  const id = req.params.id
  if (typeof id !== 'string' || !adapterUpdates.snapshot().items[id]?.hubMissing) {
    throw new PublisherError(409, '请先检测远端状态，只有尚未收录的本地 Adapter 可从此处上传。')
  }
  return hubPublisher.preview(id)
}))
app.delete('/adapter-hub/publisher/preview/:id', publisherRoute(req => { hubPublisher.discard(req.params.id); return { ok: true } }))
// The desktop main process consumes exactly the package the user previewed. No Hub credentials pass through this endpoint.
app.post('/adapter-hub/publisher/session-package', (req, res) => {
  try {
    const pkg = hubPublisher.takeSessionPackage(req.body?.upload_id)
    res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'application/octet-stream',
      'X-Adapter-Hub-Base': hubPublisher.hubBase, 'X-Adapter-Name': pkg.name,
      'X-Adapter-Version': pkg.version, 'X-Adapter-SHA256': pkg.sha256 }).send(pkg.bytes)
  } catch (error) {
    res.status(error instanceof PublisherError ? error.status : 400).json({ detail: '无法使用此预览，请重新选择 Adapter。' })
  }
})
app.post('/adapter-hub/publisher/upload', publisherRoute(async req => {
  const result = await hubPublisher.publish(req.body?.upload_id)
  void adapterUpdates.startCheck()
  return result
}))

app.get('/adapter-hub', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  const rawPage = req.query.page ?? '1'
  const q = req.query.q ?? ''
  if (typeof rawPage !== 'string' || !/^[1-9]\d{0,3}$/.test(rawPage) || typeof q !== 'string') {
    res.status(400).json({ detail: 'AdapterHub 查询参数无效。' })
    return
  }
  try {
    res.json(await adapterUpdates.listHubPage(Number(rawPage), q.trim().slice(0, 100)))
  } catch {
    res.status(503).json({ detail: 'AdapterHub 暂不可用，请稍后重试。' })
  }
})

app.get('/adapter-hub/:id/detail', async (req, res) => {
  try {
    res.json(await adapterUpdates.detail(req.params.id))
  } catch {
    res.status(503).json({ detail: '无法读取 AdapterHub 详情。' })
  }
})

app.get('/adapter-hub/install-progress', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json({ items: adapterUpdates.hubTransfers() })
})

app.post('/adapter-hub/:id/install', async (req, res) => {
  try {
    const installed = await adapterUpdates.installFromHub(req.params.id, req.body?.version)
    const [site] = describeSites(new Set([installed.name]))
    res.json({ ...installed, site })
  } catch (error) {
    res.status(409).json({ detail: adapterUpdateErrorMessage(error) })
  }
})

app.get('/adapter-updates', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json(adapterUpdates.snapshot())
})

app.get('/adapter-updates/progress', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json({ transfer: adapterUpdates.updateTransfer() })
})

app.post('/adapter-updates/check', async (_req, res) => {
  await adapterUpdates.startCheck()
  res.json(adapterUpdates.snapshot())
})

app.post('/adapter-updates/:id/apply', async (req, res) => {
  try {
    res.json(await adapterUpdates.apply(req.params.id, req.body?.version))
  } catch (error) {
    res.status(409).json({ detail: adapterUpdateErrorMessage(error) })
  }
})

app.post('/sites/:id/toggle', async (req, res) => {
  const adapterId = req.params.id
  let enabled: boolean
  try {
    if (!parseAllAdapters().has(adapterId)) {
      res.status(404).json({ detail: 'Site not found' })
      return
    }
    enabled = toggleDesktopAdapter(adapterId) ?? toggleSite(adapterId)
    await scheduleAdapterRuntimeReload(adapterId)
  } catch (error) {
    res.status(409).json({ detail: error instanceof Error ? error.message : 'Adapter selection could not be refreshed' })
    return
  }
  res.json({ id: adapterId, enabled })
})

app.post('/sites/welcome-visibility', (req, res) => {
  const { visible, ids } = req.body as { visible?: boolean; ids?: string[] }
  const allAdapters = parseAllAdapters()
  const adapterIds = Array.isArray(ids)
    ? ids.filter((id) => allAdapters.has(id))
    : [...allAdapters.keys()]
  const managedStates = new Map([...allAdapters.values()].filter(a => a.managed).map(a => [a.id, a.managed!.enabled]))
  setAllEnabledSitesWelcomeVisibility(adapterIds, visible === true, managedStates)
  res.json({ ok: true, visible: visible === true, ids: adapterIds })
})

app.post('/sites/:id/visibility', (req, res) => {
  const adapterId = req.params.id
  const { visible } = req.body as { visible: boolean }
  const allAdapters = parseAllAdapters()
  if (!allAdapters.has(adapterId)) {
    res.status(404).json({ detail: 'Site not found' })
    return
  }
  setSiteVisibility(adapterId, visible, allAdapters.get(adapterId)?.managed?.enabled)
  res.json({ id: adapterId, visible })
})

app.put('/sites/:id/scenarios/:scenarioId', (req, res) => {
  const siteId = req.params.id
  const scenarioId = req.params.scenarioId
  const allAdapters = parseAllAdapters()
  if (!allAdapters.has(siteId)) {
    res.status(404).json({ detail: 'Site not found' })
    return
  }
  if (hasOfficialScenario(allAdapters, siteId, scenarioId)) {
    res.status(403).json({ detail: '官方场景不可编辑' })
    return
  }
  const saved = saveUserScenario(allAdapters, siteId, scenarioId, req.body)
  if (!saved) {
    res.status(404).json({ detail: 'Scenario not found' })
    return
  }
  res.json({ ok: true, scenario: saved })
})

app.post('/sites/:id/scenarios', (req, res) => {
  const siteId = req.params.id
  const allAdapters = parseAllAdapters()
  if (!allAdapters.has(siteId)) {
    res.status(404).json({ detail: 'Site not found' })
    return
  }
  const scenarioId = typeof req.body?.id === 'string' ? req.body.id.trim() : ''
  const created = createUserScenario(allAdapters, siteId, scenarioId, req.body)
  if (!created) {
    res.status(409).json({ detail: '场景名称已存在或无效' })
    return
  }
  res.json({ ok: true, scenario: created })
})

app.delete('/sites/:id/scenarios/:scenarioId', (req, res) => {
  const siteId = req.params.id
  const scenarioId = req.params.scenarioId
  const allAdapters = parseAllAdapters()
  if (!allAdapters.has(siteId)) {
    res.status(404).json({ detail: 'Site not found' })
    return
  }
  if (hasOfficialScenario(allAdapters, siteId, scenarioId)) {
    res.status(403).json({ detail: '官方场景不可删除' })
    return
  }
  if (!deleteUserScenario(allAdapters, siteId, scenarioId)) {
    res.status(404).json({ detail: 'Scenario not found' })
    return
  }
  res.json({ ok: true })
})

app.post('/sites/:id/scenarios/:scenarioId/reset', (req, res) => {
  const siteId = req.params.id
  const scenarioId = req.params.scenarioId
  const allowedFields = new Set<ScenarioResetField>(['title', 'summary', 'steps', 'prompts'])
  const fields = Array.isArray(req.body?.fields)
    ? req.body.fields.filter((field: unknown): field is ScenarioResetField => typeof field === 'string' && allowedFields.has(field as ScenarioResetField))
    : undefined
  const allAdapters = parseAllAdapters()
  if (!allAdapters.has(siteId)) {
    res.status(404).json({ detail: 'Site not found' })
    return
  }
  if (hasOfficialScenario(allAdapters, siteId, scenarioId)) {
    res.status(403).json({ detail: '官方场景不可编辑' })
    return
  }
  const restored = resetUserScenario(allAdapters, siteId, scenarioId, fields)
  if (!restored) {
    res.status(404).json({ detail: 'Official scenario not found' })
    return
  }
  res.json({ ok: true, scenario: restored })
})

app.put('/sites/:id/custom-skills', (req, res) => {
  const siteId = req.params.id
  const allAdapters = parseAllAdapters()
  if (!allAdapters.has(siteId)) {
    res.status(404).json({ detail: 'Site not found' })
    return
  }
  const skills = Array.isArray(req.body?.skills) ? req.body.skills : []
  try {
    const saved = saveCustomSkills(siteId, skills)
    runWebcli(['install', '--skills', siteId, '--target', SKILLS_DIR])
    res.json({ ok: true, skills: saved })
  } catch (e) {
    if (e instanceof DuplicateSkillNameError) {
      res.status(e.statusCode).json({ detail: e.message })
      return
    }
    res.status(500).json({ detail: e instanceof Error ? e.message : 'failed to save custom skills' })
  }
})

app.post('/sites/:id/custom-skills/:skillId/resources/import', (req, res) => {
  const siteId = req.params.id
  const skillId = req.params.skillId
  const allAdapters = parseAllAdapters()
  if (!allAdapters.has(siteId)) {
    res.status(404).json({ detail: 'Site not found' })
    return
  }
  try {
    const paths = Array.isArray(req.body?.paths) ? req.body.paths : []
    const parentRelativePath = typeof req.body?.parentRelativePath === 'string' ? req.body.parentRelativePath : ''
    const skill = importCustomSkillResources(siteId, skillId, paths, parentRelativePath)
    runWebcli(['install', '--skills', siteId, '--target', SKILLS_DIR])
    res.json({ ok: true, skill })
  } catch (e) {
    res.status(400).json({ detail: e instanceof Error ? e.message : 'failed to import custom skill resources' })
  }
})

app.get('/sites/:id/custom-skills/:skillId/resources/preview', (req, res) => {
  const siteId = req.params.id
  const skillId = req.params.skillId
  const allAdapters = parseAllAdapters()
  if (!allAdapters.has(siteId)) {
    res.status(404).json({ detail: 'Site not found' })
    return
  }
  const relativePath = typeof req.query.path === 'string' ? req.query.path : ''
  try {
    const preview = readResourceFilePreview(resolveCustomSkillAssetDir(siteId, skillId), relativePath)
    res.json({ ok: true, ...preview })
  } catch (e) {
    res.status(400).json({ detail: e instanceof Error ? e.message : 'failed to preview resource' })
  }
})

app.get('/sites/:id/custom-skills/:skillId/directory', (req, res) => {
  const siteId = req.params.id
  const skillId = req.params.skillId
  const allAdapters = parseAllAdapters()
  if (!allAdapters.has(siteId)) {
    res.status(404).json({ detail: 'Site not found' })
    return
  }
  res.json({ ok: true, path: resolveCustomSkillAssetDir(siteId, skillId) })
})


// 鈹€鈹€ Test Prompts CRUD 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

app.post('/sites/:id/test-prompts', (req, res) => {
  const siteId = req.params.id
  const { prompt } = req.body as { prompt: string }
  if (!prompt?.trim()) {
    res.status(400).json({ detail: 'prompt required' })
    return
  }
  const s = getSettings()
  const allAdapters = parseAllAdapters()
  const adapter = allAdapters.get(siteId)
  const custom = { ...s.custom_test_prompts }
  if (custom[siteId] == null) {
    custom[siteId] = [...(adapter?.testPrompts ?? [])]
  }
  custom[siteId] = [...custom[siteId]!, prompt.trim()]
  updateSettings({ custom_test_prompts: custom })
  res.json({ ok: true, prompts: custom[siteId] })
})

app.put('/sites/:id/test-prompts/:index', (req, res) => {
  const siteId = req.params.id
  const index = parseInt(req.params.index, 10)
  const { prompt } = req.body as { prompt: string }
  if (isNaN(index) || index < 0 || !prompt?.trim()) {
    res.status(400).json({ detail: 'invalid request' })
    return
  }
  const s = getSettings()
  const allAdapters = parseAllAdapters()
  const adapter = allAdapters.get(siteId)
  const custom = { ...s.custom_test_prompts }
  if (custom[siteId] == null) {
    custom[siteId] = [...(adapter?.testPrompts ?? [])]
  }
  const list = [...custom[siteId]!]
  if (index >= list.length) {
    res.status(404).json({ detail: 'prompt not found' })
    return
  }
  list[index] = prompt.trim()
  custom[siteId] = list
  updateSettings({ custom_test_prompts: custom })
  res.json({ ok: true })
})

app.delete('/sites/:id/test-prompts/:index', (req, res) => {
  const siteId = req.params.id
  const index = parseInt(req.params.index, 10)
  if (isNaN(index) || index < 0) {
    res.status(400).json({ detail: 'invalid index' })
    return
  }
  const s = getSettings()
  const allAdapters = parseAllAdapters()
  const adapter = allAdapters.get(siteId)
  const custom = { ...s.custom_test_prompts }
  if (custom[siteId] == null) {
    custom[siteId] = [...(adapter?.testPrompts ?? [])]
  }
  const list = [...custom[siteId]!]
  if (index >= list.length) {
    res.status(404).json({ detail: 'prompt not found' })
    return
  }
  list.splice(index, 1)
  custom[siteId] = list
  updateSettings({ custom_test_prompts: custom })
  res.json({ ok: true })
})

// Reset test prompts to manifest defaults
app.post('/sites/:id/reset-prompts', (req, res) => {
  const siteId = req.params.id
  const { type } = req.body as { type?: string }
  if (type && type !== 'test') {
    res.status(400).json({ detail: 'type must be "test"' })
    return
  }
  const s = getSettings()
  const custom = { ...s.custom_test_prompts }
  custom[siteId] = null as unknown as string[]
  updateSettings({ custom_test_prompts: custom } as Partial<Settings>)
  res.json({ ok: true })
})

app.get('/tools', (_req, res) => {
  const allAdapters = parseAllAdapters()
  const adaptersDir = findAdaptersDirectory()
  const tools = [...allAdapters.values()]
    .filter(a => getSiteEnabled(a.id, a.defaultEnabled, a.managed?.enabled))
    .flatMap(a => resolveToolsForAdapter(a, adaptersDir))
  res.json({ tools })
})

app.get('/system-tools', (_req, res) => {
  const userDir = getUserDirectory()
  const tools = [
    { name: 'open_browser', description: '打开 Chrome 浏览器并导航到指定 URL', parameters: [{ name: 'url', type: 'string', description: '要打开的完整 URL', required: true }] },
    { name: 'capture_screenshot', description: '截取当前浏览器标签页的屏幕截图', parameters: [{ name: 'fullPage', type: 'boolean', description: '是否截取整个页面', required: false }] },
    { name: 'list_files', description: `列出指定目录中的文件（默认用户目录 ${userDir}，按修改时间倒序）`, parameters: [{ name: 'directory', type: 'string', description: `目录路径（默认 ${userDir}）`, required: false }, { name: 'keyword', type: 'string', description: '按文件名关键字过滤', required: false }, { name: 'limit', type: 'number', description: '最大返回数量（默认 50）', required: false }] },
    { name: 'ask_user', description: '向用户提出选择题，等待用户回答', parameters: [{ name: 'question', type: 'string', description: '问题内容', required: true }, { name: 'options', type: 'array', description: '选项列表', required: true }] },
    { name: 'create_scheduled_task', description: '创建定时任务，按 cron 表达式周期执行', parameters: [{ name: 'title', type: 'string', description: '任务标题', required: true }, { name: 'cron_expression', type: 'string', description: 'Cron 表达式', required: true }, { name: 'prompt_template', type: 'string', description: '任务指令', required: true }] },
    { name: 'list_scheduled_tasks', description: '列出所有定时任务及执行状态', parameters: [] },
    { name: 'send_file_to_user', description: '把文件发给当前对话的用户（桌面端显示为附件，机器人对话发回该会话）', parameters: [{ name: 'file_path', type: 'string', description: '文件绝对路径', required: true }] },
    { name: 'send_image_to_user', description: '把图片发给当前对话的用户（桌面端直接显示，机器人对话发回该会话）', parameters: [{ name: 'file_path', type: 'string', description: '图片绝对路径', required: true }] },
    ...(process.platform === 'win32' ? [
      { name: 'check_file_encryption', description: '检查文件是否被 DLP 加密（仅 Windows）', parameters: [{ name: 'file_path', type: 'string', description: '文件绝对路径', required: true }] },
      { name: 'decrypt_file', description: '解密被 DLP 加密的文件（仅 Windows）', parameters: [{ name: 'file_path', type: 'string', description: '文件或文件夹路径', required: true }] },
    ] : []),
  ]
  res.json(tools)
})

// 鈹€鈹€ Explore APIs (deprecated 鈥?use webcli call directly) 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

app.get('/exploration/capabilities', (_req, res) => {
  const state = bridgeRpcClient.getCapabilities()
  res.json({
    ...state,
    passiveExploration: state.capabilities.includes('passive_exploration_v1'),
    safeApiProbe: state.capabilities.includes('safe_api_probe_v1'),
    apiReplay: state.capabilities.includes('api_replay_v1'),
    actionCapture: state.capabilities.includes('action_capture_v1'),
    clientAgent: true,
    generationHarness: state.capabilities.includes('generation_harness_v1'),
  })
})

app.get('/exploration/tabs', async (_req, res) => {
  try {
    const state = bridgeRpcClient.getCapabilities()
    if (!state.bridgeConnected) {
      res.status(503).json({ detail: 'BRIDGE_DISCONNECTED' })
      return
    }
    if (!state.extensionConnected) {
      res.status(503).json({ detail: 'EXTENSION_DISCONNECTED' })
      return
    }
    if (!state.capabilities.includes('passive_exploration_v1')) {
      res.status(409).json({ detail: 'EXTENSION_CAPABILITY_MISSING' })
      return
    }
    res.json({ tabs: await bridgeRpcClient.listExplorableTabs() })
  } catch (error) {
    res.status(502).json({ detail: error instanceof Error ? error.message : String(error) })
  }
})

const explorationRunInputSchema = z.object({
  goal: z.string().trim().min(1).max(2_000),
  tabId: z.number().int().nonnegative(),
})

app.post('/exploration/runs', async (req, res) => {
  const parsed = explorationRunInputSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ detail: parsed.error.issues[0]?.message || 'Invalid exploration request' })
    return
  }
  try {
    const tabs = await bridgeRpcClient.listExplorableTabs()
    const tab = tabs.find((item) => item.id === parsed.data.tabId)
    if (!tab) {
      res.status(404).json({ detail: 'TARGET_TAB_NOT_FOUND' })
      return
    }
    res.status(202).json(explorationAgentCoordinator.start(parsed.data.goal, tab))
  } catch (error) {
    res.status(502).json({ detail: error instanceof Error ? error.message : String(error) })
  }
})

app.get('/exploration/runs/:taskId', (req, res) => {
  const run = explorationAgentCoordinator.get(req.params.taskId)
  if (!run) {
    res.status(404).json({ detail: 'EXPLORATION_RUN_NOT_FOUND' })
    return
  }
  res.json(run)
})

app.post('/exploration/runs/:taskId/cancel', (req, res) => {
  const run = explorationAgentCoordinator.cancel(req.params.taskId)
  if (!run) {
    res.status(404).json({ detail: 'EXPLORATION_RUN_NOT_FOUND' })
    return
  }
  res.json(run)
})

app.post('/exploration/runs/:taskId/save', (req, res) => {
  try {
    res.json(explorationAgentCoordinator.saveMemory(req.params.taskId))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    res.status(message === 'EXPLORATION_RUN_NOT_FOUND' ? 404 : 409).json({ detail: message })
  }
})

app.post('/exploration/runs/:taskId/scaffold', async (req, res) => {
  try {
    const run = await explorationAgentCoordinator.startGeneration(req.params.taskId, undefined, 'quick')
    res.status(202).json({ run })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    res.status(message === 'EXPLORATION_RUN_NOT_FOUND' ? 404 : 409).json({ detail: message })
  }
})

const explorationGenerationInputSchema = z.object({
  goal: z.string().trim().min(1).max(2_000).optional(),
  mode: z.enum(['auto', 'agent', 'classic', 'quick']).optional(),
})

const explorationGenerationResumeInputSchema = z.object({
  answer: z.string().trim().min(1).max(4_000),
})

const explorationActionCaptureInputSchema = z.object({
  actionName: z.string().trim().min(1).max(200),
  mode: z.enum(['observe', 'intercept']).optional(),
  timeoutSeconds: z.number().int().min(5).max(300).optional(),
  pattern: z.string().max(500).optional(),
})

app.post('/exploration/runs/:taskId/action-capture', async (req, res) => {
  const parsed = explorationActionCaptureInputSchema.safeParse(req.body || {})
  if (!parsed.success) {
    res.status(400).json({ detail: parsed.error.issues[0]?.message || 'Invalid action capture request' })
    return
  }
  try {
    res.status(202).json(await explorationAgentCoordinator.startActionCapture(req.params.taskId, parsed.data))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    res.status(message === 'EXPLORATION_RUN_NOT_FOUND' ? 404 : 409).json({ detail: message })
  }
})

app.get('/exploration/runs/:taskId/action-capture', async (req, res) => {
  try {
    res.json(await explorationAgentCoordinator.getActionCapture(req.params.taskId))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    res.status(message === 'EXPLORATION_RUN_NOT_FOUND' ? 404 : 409).json({ detail: message })
  }
})

app.post('/exploration/runs/:taskId/action-capture/analyze', async (req, res) => {
  try {
    res.status(202).json(await explorationAgentCoordinator.retryActionCaptureAnalysis(req.params.taskId))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    res.status(message === 'EXPLORATION_RUN_NOT_FOUND' ? 404 : 409).json({ detail: message })
  }
})

app.post('/exploration/runs/:taskId/action-capture/stop', async (req, res) => {
  try {
    res.json(await explorationAgentCoordinator.stopActionCapture(req.params.taskId))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    res.status(message === 'EXPLORATION_RUN_NOT_FOUND' ? 404 : 409).json({ detail: message })
  }
})

const explorationActionCandidateSchema = z.object({
  candidateIndex: z.number().int().min(0),
})

app.post('/exploration/runs/:taskId/action-capture/select', async (req, res) => {
  const parsed = explorationActionCandidateSchema.safeParse(req.body || {})
  if (!parsed.success) {
    res.status(400).json({ detail: parsed.error.issues[0]?.message || 'Invalid candidate selection' })
    return
  }
  try {
    res.json(await explorationAgentCoordinator.selectActionCaptureCandidate(req.params.taskId, parsed.data.candidateIndex))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    res.status(message === 'EXPLORATION_RUN_NOT_FOUND' ? 404 : 409).json({ detail: message })
  }
})

app.post('/exploration/runs/:taskId/action-capture/clear', async (req, res) => {
  try {
    res.json(await explorationAgentCoordinator.clearActionCapture(req.params.taskId))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    res.status(message === 'EXPLORATION_RUN_NOT_FOUND' ? 404 : 409).json({ detail: message })
  }
})

app.post('/exploration/runs/:taskId/generation', async (req, res) => {
  const parsed = explorationGenerationInputSchema.safeParse(req.body || {})
  if (!parsed.success) {
    res.status(400).json({ detail: parsed.error.issues[0]?.message || 'Invalid generation request' })
    return
  }
  try {
    res.status(202).json(await explorationAgentCoordinator.startGeneration(req.params.taskId, parsed.data.goal, parsed.data.mode))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    res.status(message === 'EXPLORATION_RUN_NOT_FOUND' ? 404 : 409).json({ detail: message })
  }
})

app.post('/exploration/runs/:taskId/generation/resume', async (req, res) => {
  const parsed = explorationGenerationResumeInputSchema.safeParse(req.body || {})
  if (!parsed.success) {
    res.status(400).json({ detail: parsed.error.issues[0]?.message || 'Invalid generation resume request' })
    return
  }
  try {
    res.status(202).json(await explorationAgentCoordinator.resumeGeneration(req.params.taskId, parsed.data.answer))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    res.status(message === 'EXPLORATION_RUN_NOT_FOUND' ? 404 : 409).json({ detail: message })
  }
})

app.get('/exploration/runs/:taskId/generation', async (req, res) => {
  try {
    res.json(await explorationAgentCoordinator.getGeneration(req.params.taskId))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    res.status(message === 'EXPLORATION_RUN_NOT_FOUND' ? 404 : 409).json({ detail: message })
  }
})

app.post('/exploration/runs/:taskId/generation/cancel', async (req, res) => {
  try {
    res.json(await explorationAgentCoordinator.cancelGeneration(req.params.taskId))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    res.status(message === 'EXPLORATION_RUN_NOT_FOUND' ? 404 : 409).json({ detail: message })
  }
})

app.post('/exploration/runs/:taskId/generation/publish', async (req, res) => {
  try {
    const approval = z.object({ reviewId: z.string().regex(/^[a-f0-9]{64}$/).optional(), acceptChanges: z.boolean().optional() }).strict().parse(req.body || {})
    const run = await explorationAgentCoordinator.publishGeneration(req.params.taskId, approval)
    const siteKey = typeof run.generationRun?.siteKey === 'string' ? run.generationRun.siteKey : ''
    if (siteKey && run.generationRun?.status === 'completed') await scheduleAdapterRuntimeReload(siteKey)
    res.json(run)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    res.status(message === 'EXPLORATION_RUN_NOT_FOUND' ? 404 : 409).json({ detail: message })
  }
})

app.post('/explore/state', (_req, res) => {
  res.status(410).json({ detail: 'Use `webcli call inspect_page_state` instead' })
})

app.post('/explore/network', (_req, res) => {
  res.status(410).json({ detail: 'Use `webcli call inspect_network_requests` instead' })
})

app.post('/explore/eval', (_req, res) => {
  res.status(410).json({ detail: 'Use `webcli call evaluate_in_page` instead' })
})

app.post('/explore/analyze', (_req, res) => {
  res.status(410).json({ detail: 'Use `webcli call explore_site` instead' })
})

app.post('/explore/workflow', (_req, res) => {
  res.status(410).json({ detail: 'Use `webcli call explore_site_workflow` instead' })
})

app.post('/explore/action-capture', (_req, res) => {
  res.status(410).json({ detail: 'Use `webcli call capture_site_action_workflow` instead' })
})

app.get('/explore/site-memory', (req, res) => {
  const site = typeof req.query.site === 'string' ? req.query.site : ''
  if (!site) {
    res.json(listSiteMemories())
    return
  }
  const result = getSiteMemory(site)
  if (!result) {
    res.status(404).json({ detail: 'site memory not found' })
    return
  }
  res.json(result)
})

app.post('/explore/scaffold', async (req, res) => {
  try {
    const { site } = req.body as { site?: string }
    if (!site?.trim()) {
      res.status(400).json({ detail: 'site required' })
      return
    }
    const memory = getSiteMemory(site)
    if (!memory) {
      res.status(404).json({ detail: 'site memory not found' })
      return
    }
    const run = await bridgeRpcClient.startGenerationRun({ siteKey: memory.siteKey, memory: memory as unknown as Record<string, unknown>, goal: '快速生成并验证查询工具', tabId: null, mode: 'quick' })
    res.status(202).json({ run, pendingInstallation: true })
  } catch (e) {
    res.status(500).json({ detail: e instanceof Error ? e.message : String(e) })
  }
})

// 鈹€鈹€ Works 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

app.get('/works', (_req, res) => {
  // Dedicated agent conversations share the same work records and are visible in the main list.
  try {
    const archivedIds = new Set(listArchivedWorkIds())
    res.json(excludeExplorationConversations(store.listWorks()).map((work) => ({ ...work, archived: archivedIds.has(work.id) })))
  } catch (error) {
    res.status(500).json({ detail: error instanceof Error ? error.message : 'Failed to load conversations' })
  }
})

app.get('/works/archived', (_req, res) => {
  try {
    res.json(excludeExplorationConversations(store.listArchivedWorks()))
  } catch (error) {
    res.status(500).json({ detail: error instanceof Error ? error.message : 'Failed to load archived conversations' })
  }
})

app.patch('/works/:id/archive', (req, res) => {
  const archived = (req.body as { archived?: unknown })?.archived
  if (typeof archived !== 'boolean') {
    res.status(400).json({ detail: 'archived must be a boolean' })
    return
  }
  try {
    const work = store.archiveWork(req.params.id, archived)
    if (!work) { res.status(404).json({ detail: 'Not found' }); return }
    // 归档只是把对话移出侧栏，不能连带删除它所在的项目；项目由用户显式删除。
    broadcastSSE({ type: 'works_changed', workId: work.id })
    res.json({ ...work, archived })
  } catch (error) {
    res.status(500).json({ detail: error instanceof Error ? error.message : 'Failed to update conversation archive state' })
  }
})

app.get('/projects', (_req, res) => {
  // WeWorker Bot folders are generated from the Agent name: flag them so the
  // renderer can hide the manual rename entry.
  const agentProjectIds = listAgentProjectIds()
  res.json(store.listProjects().map((project) => (
    agentProjectIds.has(project.id) ? { ...project, dedicated_agent: true } : project
  )))
})

app.post('/projects', (req, res) => {
  try {
    const { name, folder_path } = req.body as { name?: string; folder_path?: string }
    res.status(201).json(store.createProject(name || '', folder_path))
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    res.status(message.includes('already exists') ? 409 : 400).json({ detail: message })
  }
})

app.patch('/projects/:id', (req, res) => {
  try {
    if (listAgentProjectIds().has(req.params.id)) {
      res.status(400).json({ detail: '这个文件夹由WeWorker Bot 自动维护，改名请直接修改 Agent 名称' })
      return
    }
    const { name } = req.body as { name?: string }
    const project = store.renameProject(req.params.id, name || '')
    if (!project) { res.status(404).json({ detail: 'Not found' }); return }
    res.json(project)
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    res.status(message.includes('already exists') ? 409 : 400).json({ detail: message })
  }
})

app.delete('/projects/:id', (req, res) => {
  try {
    store.deleteProject(req.params.id)
    res.json({ ok: true })
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    if (message === 'project not found') { res.status(404).json({ detail: message }); return }
    res.status(409).json({ detail: message })
  }
})

app.post('/works', (req, res) => {
  const { project_id, zcf_role } = req.body as { project_id?: string | null; zcf_role?: string | null }
  if (project_id && store.getProject(project_id)?.name === '定时任务') {
    res.status(400).json({ detail: '定时任务对话只能由定时任务自动创建' })
    return
  }
  let selection: ConversationModel | undefined
  let contextLimit: number
  try {
    const defaults = getSettings()
    if (req.body.model_selection) {
      selection = currentConversationModel(defaults, parseConversationModel(req.body.model_selection))
    } else if (defaults.model) selection = defaultConversationModel(defaults)
    contextLimit = initialConversationContextLimit(defaults, selection)
  } catch (error) { res.status(400).json({ detail: error instanceof Error ? error.message : '会话模型无效' }); return }
  const work = store.createWork('', project_id ?? null)
  try {
    if (selection) conversationModels.set(work.id, selection, contextLimit)
    else conversationModels.setContextLimit(work.id, contextLimit)
  } catch (error) {
    store.deleteWork(work.id)
    res.status(500).json({ detail: error instanceof Error ? error.message : '上下文预算保存失败' })
    return
  }
  if (zcf_role !== undefined) {
    const prefs = sanitizeWorkStylePatch({ zcf_role }, getSettings())
    const updated = store.updateWorkStyle(work.id, prefs)
    broadcastSSE({ type: 'works_changed', workId: work.id })
    res.json(updated ?? work)
    return
  }
  broadcastSSE({ type: 'works_changed', workId: work.id })
  res.json(work)
})

app.patch('/works/:id/style', (req, res) => {
  const { zcf_role } = req.body as { zcf_role?: string | null }
  const prefs = sanitizeWorkStylePatch({ zcf_role }, getSettings())
  const updated = store.updateWorkStyle(req.params.id, prefs)
  if (!updated) { res.status(404).json({ detail: 'Not found' }); return }
  res.json(updated)
})

registerFileChangeRoutes(app, { workExists: id => !!store.getWork(id) })

app.get('/works/:id', (req, res) => {
  const work = store.getWorkWithMessages(req.params.id)
  if (!work) { res.status(404).json({ detail: 'Not found' }); return }
  res.json(work)
})

app.patch('/works/:id', (req, res) => {
  const { title, preserveOrder } = req.body as { title: string; preserveOrder?: boolean }
  if (preserveOrder) {
    store.updateTitlePreserveOrder(req.params.id, title)
  } else {
    store.updateTitle(req.params.id, title)
  }
  res.json({ ok: true })
})

app.delete('/works/:id', (req, res) => {
  const previous = store.getWork(req.params.id)
  store.deleteWork(req.params.id)
  forgetDesktopContext(req.params.id)
  if (previous?.project_id && !listAgentProjectIds().has(previous.project_id)) {
    store.cleanupProjectIfNoVisibleWorks(previous.project_id)
  }
  disposeChatSession(req.params.id, 'work_deleted')
  broadcastSSE({ type: 'works_changed', workId: req.params.id })
  res.json({ ok: true })
})

app.patch('/works/:id/label', (req, res) => {
  const { label } = req.body as { label: string | null }
  const valid = [null, 'red', 'orange', 'yellow', 'green', 'blue', 'purple']
  if (!valid.includes(label)) {
    res.status(400).json({ detail: 'Invalid label color' })
    return
  }
  store.updateLabel(req.params.id, label as store.LabelColor)
  res.json({ ok: true })
})

app.get('/settings/label-names', (_req, res) => {
  res.json(getSettings().label_names || {})
})

app.post('/settings/label-names', (req, res) => {
  const names = req.body as Record<string, string>
  updateSettings({ label_names: names })
  res.json(names)
})

app.get('/user-files', (req, res) => {
  try {
    res.json(listUserFiles(workspaceDirectoryForContext(
      String(req.query.work_id || '') || undefined,
      String(req.query.project_id || '') || undefined,
      String(req.query.workspace_scope || '') || undefined,
    )))
  } catch (e) {
    res.status(500).json({ detail: e instanceof Error ? e.message : 'failed to list user files' })
  }
})

app.post('/user-files/folder', (req, res) => {
  const { parent_path, name, work_id, project_id, workspace_scope } = req.body as { parent_path?: string; name?: string; work_id?: string; project_id?: string; workspace_scope?: string }
  try {
    res.json(createUserFolder(parent_path, name || '', workspaceDirectoryForContext(work_id, project_id, workspace_scope)))
  } catch (e) {
    res.status(400).json({ detail: e instanceof Error ? e.message : 'failed to create folder' })
  }
})

app.post('/user-files/file', (req, res) => {
  const { parent_path, name, work_id, project_id, workspace_scope } = req.body as { parent_path?: string; name?: string; work_id?: string; project_id?: string; workspace_scope?: string }
  try {
    res.json(createUserFile(parent_path, name || '', workspaceDirectoryForContext(work_id, project_id, workspace_scope)))
  } catch (e) {
    res.status(400).json({ detail: e instanceof Error ? e.message : 'failed to create file' })
  }
})

app.post('/user-files/rename', (req, res) => {
  const { target_path, name, work_id, project_id, workspace_scope } = req.body as { target_path?: string; name?: string; work_id?: string; project_id?: string; workspace_scope?: string }
  try {
    res.json(renameUserItem(target_path, name || '', workspaceDirectoryForContext(work_id, project_id, workspace_scope)))
  } catch (e) {
    res.status(400).json({ detail: e instanceof Error ? e.message : 'failed to rename item' })
  }
})

app.post('/user-files/delete', (req, res) => {
  const { target_path, work_id, project_id, workspace_scope } = req.body as { target_path?: string; work_id?: string; project_id?: string; workspace_scope?: string }
  try {
    res.json(deleteUserItem(target_path, workspaceDirectoryForContext(work_id, project_id, workspace_scope)))
  } catch (e) {
    res.status(400).json({ detail: e instanceof Error ? e.message : 'failed to delete item' })
  }
})

app.post('/user-files/paste', (req, res) => {
  const { source_path, target_parent_path, mode, work_id, project_id, workspace_scope } = req.body as { source_path?: string; target_parent_path?: string; mode?: 'copy' | 'cut'; work_id?: string; project_id?: string; workspace_scope?: string }
  try {
    res.json(pasteUserItem(source_path, target_parent_path, mode, workspaceDirectoryForContext(work_id, project_id, workspace_scope)))
  } catch (e) {
    res.status(400).json({ detail: e instanceof Error ? e.message : 'failed to paste item' })
  }
})

app.post('/user-files/import', (req, res) => {
  const { paths, target_parent_path, work_id, project_id, workspace_scope } = req.body as { paths?: string[]; target_parent_path?: string; work_id?: string; project_id?: string; workspace_scope?: string }
  try {
    res.json(importUserFiles(paths, target_parent_path, workspaceDirectoryForContext(work_id, project_id, workspace_scope)))
  } catch (e) {
    res.status(400).json({ detail: e instanceof Error ? e.message : 'failed to import files' })
  }
})

app.post('/user-files/import-jobs', (req, res) => {
  const { paths, target_parent_path, work_id, project_id, workspace_scope } = req.body as { paths?: string[]; target_parent_path?: string; work_id?: string; project_id?: string; workspace_scope?: string }
  try {
    res.json(startUserFileImportJob(paths, target_parent_path, workspaceDirectoryForContext(work_id, project_id, workspace_scope)))
  } catch (e) {
    res.status(400).json({ detail: e instanceof Error ? e.message : 'failed to start import job' })
  }
})

app.get('/user-files/import-jobs/:id', (req, res) => {
  const job = getUserFileImportJob(req.params.id)
  if (!job) {
    res.status(404).json({ detail: 'import job not found' })
    return
  }
  res.json(job)
})

app.post('/works/:id/messages/delete', (req, res) => {
  const { messageIds } = req.body as { messageIds: string[] }
  if (!messageIds?.length) { res.status(400).json({ detail: 'messageIds required' }); return }
  store.deleteMessages(messageIds)
  res.json({ ok: true, deleted: messageIds.length })
})

// 鈹€鈹€ Scheduled Tasks 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

const CreateTaskSchema = z.object({
  title: z.string().min(1),
  cron_expression: z.string().min(1),
  prompt_template: z.string().default(''),
  notify_channels: z.array(z.string()).optional().default([]),
  enabled: z.boolean().optional().default(true),
})

const UpdateTaskSchema = z.object({
  title: z.string().min(1).optional(),
  cron_expression: z.string().min(1).optional(),
  prompt_template: z.string().optional(),
  enabled: z.boolean().optional(),
  notify_channels: z.array(z.string()).optional(),
})

app.get('/scheduled-task-runs', (_req, res) => {
  res.json(listScheduledTaskRuns())
})

app.get('/background-chat-runs', (_req, res) => {
  res.json(listBackgroundChatRuns())
})

app.get('/scheduled-tasks', (_req, res) => {
  const tasks = store.listScheduledTasks()
  res.json({ tasks })
})

app.post('/scheduled-tasks', (req, res) => {
  const parsed = CreateTaskSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid request body' })
    return
  }
  const { title, cron_expression, prompt_template, notify_channels, enabled } = parsed.data

  const validation = Scheduler.validateCron(cron_expression)
  if (!validation.valid) {
    res.status(400).json({ error: validation.error ?? 'Invalid cron expression' })
    return
  }

  const task = store.createScheduledTask({
    title,
    cron_expression,
    prompt_template,
    enabled,
    notify_channels,
  })
  if (enabled) {
    scheduler.register(task.id, task.cron_expression)
  }
  res.json(task)
})

app.get('/scheduled-tasks/:id', (req, res) => {
  const task = store.getScheduledTask(req.params.id)
  if (!task) {
    res.status(404).json({ error: 'Task not found' })
    return
  }
  const executions = store.listTaskExecutions(task.id)
  const nextRun = Scheduler.getNextRun(task.cron_expression)
  res.json({
    task,
    executions,
    running: scheduler.isRunning(task.id),
    next_run: nextRun ? nextRun.toISOString() : undefined,
  })
})

app.post('/scheduled-tasks/:id/run', (req, res) => {
  const result = scheduler.runNow(req.params.id)
  if (result === 'not_found') { res.status(404).json({ error: '任务不存在' }); return }
  if (result === 'running') { res.status(409).json({ error: '任务正在执行，请勿重复启动' }); return }
  if (result === 'empty_prompt') { res.status(400).json({ error: '请先填写并保存任务描述' }); return }
  res.status(202).json({ status: 'started' })
})

app.patch('/scheduled-tasks/:id', (req, res) => {
  const existing = store.getScheduledTask(req.params.id)
  if (!existing) {
    res.status(404).json({ error: 'Task not found' })
    return
  }

  const parsed = UpdateTaskSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid request body' })
    return
  }
  const updates = parsed.data

  if (updates.cron_expression) {
    const validation = Scheduler.validateCron(updates.cron_expression)
    if (!validation.valid) {
      res.status(400).json({ error: validation.error ?? 'Invalid cron expression' })
      return
    }
  }

  const updated = store.updateScheduledTask(req.params.id, updates)
  if (!updated) {
    res.status(404).json({ error: 'Task not found' })
    return
  }

  // Sync scheduler based on enabled state and cron changes
  if (updates.enabled === false) {
    scheduler.unregister(updated.id)
  } else if (updates.enabled === true) {
    scheduler.register(updated.id, updated.cron_expression)
  } else if (updates.cron_expression && updated.enabled) {
    // cron changed but enabled wasn't explicitly set 鈥?re-register if task is enabled
    scheduler.register(updated.id, updated.cron_expression)
  }

  res.json(updated)
})

app.delete('/scheduled-tasks/:id', (req, res) => {
  const task = store.getScheduledTask(req.params.id)
  if (!task) {
    res.status(404).json({ error: 'Task not found' })
    return
  }
  scheduler.unregister(task.id)
  store.deleteScheduledTask(task.id)
  res.status(204).end()
})

// 鈹€鈹€ Health Check 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

import { analyzeWorkTools, saveResults, loadResults, type HealthCheckResults } from './health-check.js'

// Analyze a health check work's tool calls
app.post('/health-check/analyze', (req, res) => {
  const { workId, siteId } = req.body as { workId: string; siteId: string }
  if (!workId || !siteId) { res.status(400).json({ detail: 'workId and siteId required' }); return }

  const tools = analyzeWorkTools(workId, siteId)

  // Persist results (merge with existing)
  const existing = loadResults() || { lastRun: '', results: {} }
  existing.lastRun = new Date().toISOString()
  existing.results[siteId] = { tools, workId }
  saveResults(existing)

  res.json({ tools })
})

app.get('/health-check/results', (_req, res) => {
  const results = loadResults()
  res.json(results || null)
})

// Get test prompts for all adapters
app.get('/health-check/test-prompts', (_req, res) => {
  const allAdapters = parseAllAdapters()
  const settings = getSettings()
  const customTP = settings.custom_test_prompts || {}
  const prompts: Array<{ siteId: string; siteName: string; prompt: string; toolCount: number; toolNames: string[] }> = []
  for (const [id, adapter] of allAdapters) {
    if (!getSiteEnabled(id, adapter.defaultEnabled, adapter.managed?.enabled)) continue
    const testPrompts = customTP[id] != null ? customTP[id]! : adapter.testPrompts
    if (testPrompts.length === 0) continue
    // Return all test prompts for each site
    for (const prompt of testPrompts) {
      prompts.push({
        siteId: id,
        siteName: adapter.name,
        prompt,
        toolCount: adapter.tools.length,
        toolNames: adapter.tools.map(t => t.name),
      })
    }
  }
  res.json(prompts)
})

// 鈹€鈹€ SSE Events 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

app.get('/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.flushHeaders()

  registerSSEClient(res)

  req.on('close', () => {
    unregisterSSEClient(res)
  })
})

// 鈹€鈹€ User Choice (answer to ask_user) 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

app.post('/works/:id/user-choice', (req, res) => {
  const workId = req.params.id
  const { answer, choiceId } = req.body as { answer: string; choiceId?: string }

  if (!answer?.trim()) {
    res.status(400).json({ detail: 'answer required' })
    return
  }

  const resolved = resolvePendingAskUser(workId, answer, typeof choiceId === 'string' ? choiceId : undefined)
  if (!resolved) {
    res.status(404).json({ detail: 'No pending choice for this work' })
    return
  }

  res.json({ ok: true })
})

app.post('/terminal/run', async (req, res) => {
  const { command, cwd, shell, outputEncoding, workId } = req.body as {
    command?: string
    cwd?: string
    shell?: 'bash' | 'powershell'
    outputEncoding?: string
    workId?: string
  }
  try {
    const startedAt = Date.now()
    const result = await runWeWorkerPowerShell({
      command: command || '',
      cwd,
      shell,
      outputEncoding,
      workId,
      source: 'user',
    })
    if (workId && store.getWork(workId)) {
      const toolId = `terminal-${result.sessionId}`
      store.appendMessage(workId, 'user', [{ type: 'text', text: `!${result.command}` }])
      store.appendMessage(workId, 'assistant', [{
        type: 'tool_use',
        id: toolId,
        name: 'weworker_powershell',
        args: { command: result.command, shell: result.shell },
        result: JSON.stringify({ output: result.output || '', exitCode: result.exitCode ?? null }),
        status: result.exitCode === 0 ? 'done' : 'failed',
        execMs: Date.now() - startedAt,
      }])
    }
    res.json({
      ok: result.exitCode === 0,
      sessionId: result.sessionId,
      shell: result.shell,
      outputEncoding: result.outputEncoding,
      exitCode: result.exitCode,
      signal: result.signal,
      output: result.output,
      cwd: result.cwd,
    })
  } catch (e) {
    if (workId && command?.trim() && store.getWork(workId)) {
      store.appendMessage(workId, 'user', [{ type: 'text', text: `!${command.trim()}` }])
      store.appendMessage(workId, 'assistant', [{
        type: 'tool_use',
        id: `terminal-error-${Date.now().toString(36)}`,
        name: 'weworker_powershell',
        args: { command: command.trim(), shell: inferTerminalShell(command.trim(), shell) },
        result: e instanceof Error ? e.message : String(e),
        status: 'failed',
      }])
    }
    res.status(400).json({ detail: e instanceof Error ? e.message : String(e) })
  }
})

app.post('/terminal/stop', (req, res) => {
  const { sessionId } = req.body as { sessionId?: string }
  const stopped = stopTerminalSession(sessionId)
  res.json({ ok: stopped })
})

function extractAnthropicText(payload: unknown): string {
  const data = payload as { content?: Array<{ type?: string; text?: string }> }
  return (data.content || [])
    .filter((item) => item?.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('\n')
    .trim()
}

function parseTerminalAssistJson(text: string): {
  title: string
  message: string
  bullets: string[]
  command: string
} {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1]
  const raw = (fenced || text).trim()
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) {
    const [first, ...rest] = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    return {
      title: (first || '我理解了你的终端请求。').slice(0, 240),
      message: rest.join('\n').slice(0, 800),
      bullets: [],
      command: '',
    }
  }
  let parsed: Partial<{
    title: unknown
    message: unknown
    bullets: unknown
    command: unknown
  }>
  try {
    parsed = JSON.parse(raw.slice(start, end + 1)) as Partial<{
      title: unknown
      message: unknown
      bullets: unknown
      command: unknown
    }>
  } catch {
    const clean = raw.replace(/```(?:json)?|```/gi, '').trim()
    const [first, ...rest] = clean.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    return {
      title: (first || '我理解了你的终端请求。').slice(0, 240),
      message: rest.join('\n').slice(0, 800),
      bullets: [],
      command: '',
    }
  }
  return {
    title: String(parsed.title || '我理解了你的终端请求。').trim().slice(0, 240),
    message: String(parsed.message || '').trim().slice(0, 800),
    bullets: Array.isArray(parsed.bullets)
      ? parsed.bullets.map((item) => String(item || '').trim()).filter(Boolean).slice(0, 6)
      : [],
    command: String(parsed.command || '').trim().replace(/\r?\n/g, ' && ').slice(0, 500),
  }
}

app.post('/terminal/assist', async (req, res) => {
  const { input, cwd, shell, context } = req.body as {
    input?: string
    cwd?: string
    shell?: 'bash' | 'powershell'
    context?: string
  }
  const prompt = String(input || '').trim()
  if (!prompt) {
    res.status(400).json({ detail: 'input required' })
    return
  }

  const settings = getSettings()
  if (!settings.api_key) {
    res.status(400).json({ detail: 'API key not configured' })
    return
  }

  let endpoint: string
  try {
    endpoint = resolveAnthropicEndpoint(settings)
  } catch (e) {
    res.status(400).json({ detail: e instanceof Error ? e.message : String(e) })
    return
  }
  const effectiveProviderId = settings.active_provider === 'custom'
    ? findProviderByWeWorkerBaseUrl(settings.base_url)?.id || settings.active_provider
    : settings.active_provider

  const terminalPrompt = renderPrompt('terminal', {})
  const system = terminalPrompt.endsWith('\n') ? terminalPrompt.slice(0, -1) : terminalPrompt
  const user = [
    `当前 shell: ${inferTerminalShell('', shell)}`,
    `当前目录: ${cwd || getUserDirectory()}`,
    context ? `最近终端上下文:\n${String(context).slice(-3000)}` : '',
    `用户输入: ${prompt}`,
  ].filter(Boolean).join('\n\n')

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        ...buildAnthropicAuthHeaders(settings.api_key, effectiveProviderId, settings.active_auth_type ?? settings.custom_auth_type),
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: settings.model,
        max_tokens: 700,
        system,
        messages: [{ role: 'user', content: user }],
      }),
      signal: AbortSignal.timeout(30000),
    })
    const data = await response.json().catch(() => ({}))
    if (!response.ok) {
      const detail = (data as { error?: { message?: string } }).error?.message || 'AI assistant failed'
      res.status(400).json({ detail })
      return
    }
    const text = extractAnthropicText(data)
    const parsed = parseTerminalAssistJson(text)
    res.json({
      input: prompt,
      cwd: cwd || getUserDirectory(),
      shell: shell === 'powershell' ? 'powershell' : 'bash',
      ...parsed,
    })
  } catch (e) {
    res.status(500).json({ detail: e instanceof Error ? e.message : 'AI assistant failed' })
  }
})

// 鈹€鈹€ Chat (SSE streaming) 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

import { generateTitle, generateTitleWithLLM } from './title-utils.js'

async function streamConversationCompaction(
  workId: string,
  messages: store.Message[],
  settings: ReturnType<typeof getSettings>,
  send: (event: object) => void,
): Promise<{ status: 'completed' | 'skipped'; reason?: string }> {
  let completed = false
  let skipped = false
  let skipReason = ''
  let failureReason = ''
  for await (const event of streamChat(messages, settings, undefined, {
    workId,
    forceCompaction: true,
    compactionOnly: true,
  })) {
    if (event.type === 'context_compaction_start' || event.type === 'context_compaction_end') {
      send(event)
      if (event.type === 'context_compaction_end' && event.compaction?.status === 'completed') {
        completed = true
        skipped = false
        failureReason = ''
      }
      if (event.type === 'context_compaction_end' && event.compaction?.status === 'skipped') {
        completed = false
        skipped = true
        skipReason = event.compaction.reason || 'no_droppable_history'
      }
      if (event.type === 'context_compaction_end' && event.compaction?.status === 'failed') {
        completed = false
        skipped = false
        failureReason = event.compaction.error || '摘要器未完成压缩'
      }
    }
    if (event.type === 'context_snapshot') send(event)
    if (event.type === 'usage') send(event)
    if (event.type === 'error') {
      completed = false
      skipped = false
      failureReason = event.content || '压缩请求返回错误'
      break
    }
  }
  if (completed) return { status: 'completed' }
  if (skipped) return { status: 'skipped', reason: skipReason }
  const detail = failureReason || '对话压缩未完成'
  chatLog.error('conversation compaction failed', { workId, detail })
  throw new Error(detail)
}

// 压缩是否还在推进：前端据此区分「压缩中」和「卡住」，而不是只转圈。
app.get('/works/:id/compaction', (req, res) => {
  try {
    res.json(getCompactionStatus(req.params.id))
  } catch (error) {
    res.status(500).json({ detail: error instanceof Error ? error.message : 'Failed to read compaction status' })
  }
})

app.post('/works/:id/compact', async (req, res) => {
  const workId = req.params.id
  const work = store.getWorkWithMessages(workId)
  if (!work) {
    res.status(404).json({ detail: 'Work not found' })
    return
  }
  const events: object[] = []
  try {
    const settings = resolveWorkModelSettings(workId, getSettings())
    const result = await streamConversationCompaction(workId, work.messages, settings, (event) => {
      events.push(event)
    })
    // The next turn must start from the compacted history, not the live session's full context.
    if (result.status === 'completed') disposeIdleChatSession(workId, 'manual_compaction')
    res.json({ ok: true, ...result, events })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    chatLog.error('conversation compaction route failed', { workId, detail })
    res.status(500).json({ ok: false, detail })
    return
  }
})


// ── Chat pre-start: start the Claude Code CLI while the user is typing ─────────
// Options must match the /works/:id/chat call below so the first turn's
// configuration fingerprint equals the warm session's (see chat-session.ts).
const chatWarmupsInFlight = new Set<string>()
const SPARE_WARMUP_KEY = '\u0000spare'
type ThinkingEffortInput = 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined

async function prewarmChatSession(input: {
  key: string
  workId: string | null
  zcf: { zcf_role?: string | null }
  messages: store.Message[]
  thinkingEffort: ThinkingEffortInput
  modelSelection?: ConversationModel
  dedicatedAgentOptions?: ReturnType<typeof buildDesktopAgentTurnOptions>
}): Promise<void> {
  if (chatWarmupsInFlight.has(input.key)) return
  chatWarmupsInFlight.add(input.key)
  try {
    const defaults = getSettings()
    const selection = input.workId ? workModelSelection(input.workId, defaults) : currentConversationModel(defaults, input.modelSelection)
    const settings = input.workId ? resolveWorkModelSettings(input.workId, defaults) : {
      ...resolveConversationModelSettings(defaults, selection), context_limit: initialConversationContextLimit(defaults, selection),
    }
    const styleId = resolveStyleId(input.zcf, settings)
    for await (const event of streamChat(input.messages, settings, undefined, {
      ...(input.workId ? { workId: input.workId } : {}),
      styleId,
      thinkingEffort: resolveThinkingEffort(settings.active_provider, settings.model, selection.thinking_effort ?? input.thinkingEffort),
      reuseSession: true,
      warmupOnly: true,
      ...(input.dedicatedAgentOptions ?? {}),
    })) {
      if (event.type === 'error') chatLog.warn('chat warm-up skipped', event.content)
    }
  } catch (error) {
    chatLog.warn('chat warm-up failed', error instanceof Error ? error.message : String(error))
  } finally {
    chatWarmupsInFlight.delete(input.key)
  }
}

// Existing work (including dedicated-agent conversations): warm its own session.
app.post('/works/:id/warmup', (req, res) => {
  const workId = req.params.id
  const { thinkingEffort } = (req.body ?? {}) as { thinkingEffort?: ThinkingEffortInput }
  const work = store.getWorkWithMessages(workId)
  if (!work) {
    res.status(404).json({ detail: 'Work not found' })
    return
  }
  if (isExplorationConversation(workId)) {
    res.json({ status: 'skipped' })
    return
  }
  if (hasChatSession(workId) || chatWarmupsInFlight.has(workId)) {
    res.json({ status: 'ready' })
    return
  }
  let dedicatedAgentOptions: ReturnType<typeof buildDesktopAgentTurnOptions> | undefined
  const dedicatedAgent = findAgentByWorkId(workId)
  if (dedicatedAgent) {
    try {
      dedicatedAgentOptions = buildDesktopAgentTurnOptions(dedicatedAgent)
    } catch {
      res.json({ status: 'skipped' })
      return
    }
  }
  res.json({ status: 'starting' })
  void prewarmChatSession({ key: workId, workId, zcf: work, messages: work.messages, thinkingEffort, dedicatedAgentOptions })
})

// Welcome screen: no work exists until the first send; keep one spare session.
app.post('/chat/warmup', (req, res) => {
  const { thinkingEffort, zcfRole, modelSelection } = (req.body ?? {}) as {
    thinkingEffort?: ThinkingEffortInput
    zcfRole?: string | null
    modelSelection?: ConversationModel
  }
  if (hasSpareChatSession() || chatWarmupsInFlight.has(SPARE_WARMUP_KEY)) {
    res.json({ status: 'ready' })
    return
  }
  res.json({ status: 'starting' })
  void prewarmChatSession({
    key: SPARE_WARMUP_KEY,
    workId: null,
    zcf: { zcf_role: zcfRole ?? null },
    messages: [],
    thinkingEffort,
    modelSelection,
  })
})

const chatTurns = sharedChatTurns
const chatSteeringListeners = new Map<string, {
  checkpoint: () => store.Message | undefined
  notify: (message: store.Message, requestId?: string, previousAssistant?: store.Message) => void
}>()
app.post('/works/:id/chat/steer', (req, res) => {
  const { message, attachments, requestId } = req.body ?? {}
  if (requestId !== undefined && (typeof requestId !== 'string' || requestId.length > 100)) {
    res.status(400).json({ detail: 'invalid requestId' })
    return
  }
  if ((typeof message !== 'string' || !message.trim()) && (!Array.isArray(attachments) || !attachments.length)) {
    res.status(400).json({ detail: 'message or attachments required' })
    return
  }
  const session = getSteerableChatSession(req.params.id)
  const listener = chatSteeringListeners.get(req.params.id)
  if (!session || !listener || !store.getWork(req.params.id)) {
    res.status(409).json({ code: 'steering_unavailable', detail: '当前回复暂不支持接收补充指令，消息保留在队列中' })
    return
  }
  let files: store.ContentBlock[]
  try { files = Array.isArray(attachments) ? importChatAttachments(attachments, store.getWorkspaceDirectoryForWork(req.params.id) || undefined) : [] }
  catch (error) { res.status(400).json({ detail: error instanceof Error ? error.message : 'failed to import attachments' }); return }
  // Synchronous checkpoint + user append: no stream event can cross this boundary.
  const previousAssistant = listener.checkpoint()
  const saved = store.appendMessage(req.params.id, 'user', [
    ...files, ...(typeof message === 'string' && message.trim() ? [{ type: 'text' as const, text: message }] : []),
  ])
  session.steer({ type: 'user', uuid: channelQrId(), session_id: '', parent_tool_use_id: null,
    message: { role: 'user', content: messagePromptText(saved) },
  }, { id: saved.id, role: saved.role, digest: createHash('sha256').update(JSON.stringify(saved.content)).digest('hex') },
  previousAssistant ? { id: previousAssistant.id, role: previousAssistant.role, digest: createHash('sha256').update(JSON.stringify(previousAssistant.content)).digest('hex') } : undefined)
  listener.notify(saved, requestId, previousAssistant)
  res.json({ status: 'accepted', message: saved, previousAssistant })
})

app.post('/works/:id/chat/stop', async (req, res) => {
  const status = await chatTurns.stop(req.params.id)
  res.status(status === 'timeout' ? 409 : 200).json({
    status,
    ...(status === 'timeout' ? { detail: '当前回复尚未停止，请稍后重试；排队消息已保留' } : {}),
  })
})

app.post('/works/:id/chat', async (req, res) => {
  const workId = req.params.id
  const turnId = channelQrId()
  const startedAt = Date.now()
  await runWithTurnExecutionContext({ workId, turnId }, async () => {
    const body = req.body ?? {}
    const message = typeof body.message === 'string' ? body.message : ''
    const modelMessage = typeof body.modelMessage === 'string' ? body.modelMessage : ''
    const attachments = Array.isArray(body.attachments) ? body.attachments.length : 0
    chatLog.info(`request_received messageChars=${message.length} modelMessageChars=${modelMessage.length} attachments=${attachments} retryCompaction=${body.retryCompaction === true}`)

    const turn = chatTurns.start(workId)
    if (!turn) {
      chatLog.warn('request_rejected reason=turn_in_progress')
      res.status(409).json({ detail: '当前对话仍在处理上一条消息，请稍后重试' })
      return
    }
    const onDisconnect = () => { if (!res.writableEnded) turn.controller.abort() }
    res.on('close', onDisconnect)
    try {
      if (Object.hasOwn(body, 'chatRequestRef')) {
        try {
          if (Object.keys(body).length !== 1) throw new Error('Invalid staged request envelope')
          req.body = await chatRequestStorage.consume(workId, body.chatRequestRef)
        } catch {
          if (!res.destroyed && !res.writableEnded) res.status(400).json({ detail: '待发送消息已失效，请点击立即发送重试' })
          return
        }
        if (turn.controller.signal.aborted) {
          if (!res.destroyed && !res.writableEnded) res.status(409).json({ detail: '发送已取消' })
          return
        }
        chatLog.info(`staged_request_loaded messageChars=${typeof req.body.message === 'string' ? req.body.message.length : 0}`)
      }
      chatLog.info('request_handler_started')
      await handleChatRequest(req, res, turn.controller, turnId)
    } catch (error) {
      chatLog.error('request_handler_failed', error)
      throw error
    } finally {
      chatLog.info(`request_completed status=${res.statusCode} durationMs=${Date.now() - startedAt}`)
      chatSteeringListeners.delete(workId)
      res.off('close', onDisconnect)
      turn.finish()
    }
  })
})

async function handleChatRequest(req: express.Request<{ id: string }>, res: express.Response, abortController: AbortController, requestTurnId?: string) {
  const workId = req.params.id
  const { message, modelMessage, attachments, scenario, retryCompaction, thinkingEffort, permissionMode } = req.body as {
    message: string;
    modelMessage?: string;
    attachments?: Array<{ path?: string; name?: string }>;
    scenario?: unknown;
    retryCompaction?: boolean;
    thinkingEffort?: 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    permissionMode?: 'ask' | 'workspace' | 'full';
  }

  if (!message?.trim() && (!Array.isArray(attachments) || attachments.length === 0)) {
    res.status(400).json({ detail: 'message or attachments required' })
    return
  }

  const work = store.getWork(workId)
  if (!work) {
    res.status(404).json({ detail: 'Work not found' })
    return
  }
  let settings: ReturnType<typeof getSettings>
  let generationWork: ReturnType<typeof explorationConversation>
  try {
    generationWork = explorationConversation(workId)
    settings = resolveWorkModelSettings(workId, getSettings(), generationWork)
  }
  catch (error) { res.status(400).json({ detail: error instanceof Error ? error.message : '会话模型无效' }); return }
  const dedicatedAgent = findAgentByWorkId(workId)
  let dedicatedAgentOptions: ReturnType<typeof buildDesktopAgentTurnOptions> | undefined
  if (dedicatedAgent) {
    try {
      dedicatedAgentOptions = buildDesktopAgentTurnOptions(dedicatedAgent)
    } catch (e) {
      res.status(500).json({ detail: `WeWorker Bot 运行环境准备失败：${e instanceof Error ? e.message : String(e)}` })
      return
    }
  }

  let userContent: store.ContentBlock[] = []
  let importedAttachments: store.ContentBlock[] = []
  let savedUserMessage: store.Message | null = null
  if (retryCompaction === true) {
    const existingWork = store.getWorkWithMessages(workId)
    if (!existingWork) {
      res.status(404).json({ detail: 'Work not found' })
      return
    }
    savedUserMessage = [...existingWork.messages].reverse().find((msg) => msg.role === 'user') ?? null
    if (!savedUserMessage) {
      res.status(400).json({ detail: '没有可重试的用户消息' })
      return
    }
    userContent = savedUserMessage.content
  } else {
    try {
      importedAttachments = Array.isArray(attachments) ? importChatAttachments(attachments, store.getWorkspaceDirectoryForWork(workId) || undefined) : []
      userContent = [
        ...importedAttachments,
        ...(message?.trim() ? [{ type: 'text' as const, text: message }] : []),
      ]
    } catch (e) {
      res.status(400).json({ detail: e instanceof Error ? e.message : 'failed to import attachments' })
      return
    }

    // Save user message
    savedUserMessage = store.appendMessage(workId, 'user', userContent)
  }

  // Auto-title from first message: immediate fallback, then async LLM refinement
  const isFirstMessage = !generationWork && !work.title
  const titleSource = message?.trim() || importedAttachments.map((block) => block.type === 'file_attachment' ? block.name : '').filter(Boolean).join(', ')
  if (isFirstMessage && retryCompaction !== true) {
    const title = generateTitle(titleSource)
    store.updateTitle(workId, title)
    broadcastSSE({ type: 'title_update', title, workId })
  }

  const workWithMessages = store.getWorkWithMessages(workId)!
  const modelInputMessage = typeof modelMessage === 'string' && modelMessage.trim() ? modelMessage : message
  const modelMessages = modelInputMessage === message
    ? workWithMessages.messages
    : workWithMessages.messages.map((msg) => (
        msg.id === savedUserMessage.id
          ? {
              ...msg,
              content: [
                ...importedAttachments,
                { type: 'text' as const, text: modelInputMessage },
              ],
            }
          : msg
      ))
  const desktopPermission = resolveDesktopChatPermission(permissionMode)
  // WeWorker Bot 会话与其 IM 路径一致按 full 运行（见 agentConversationPermission 注释）；
  // 主聊天的 workspace URL 白名单与路径围栏不适用于 Bot。
  const conversationPermission = dedicatedAgent ? agentConversationPermission() : desktopPermission
  const styleId = resolveStyleId(work, settings)

  // SSE headers
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.flushHeaders()

  // Listen on the response (not request) for client disconnect.
  // req.on('close') fires when the request body stream ends (i.e. right
  // after express.json() consumes the POST body), NOT when the TCP
  // connection drops. res.on('close') fires when the underlying socket
  // is closed, which is what we actually want.
  let finished = false
  const onClose = () => {
    chatLog.info(` res.close fired — finished=${finished}, workId=${workId}`)
    if (!finished) {
      chatLog.info('client disconnected while streaming, aborting')
      abortController.abort()
    }
  }
  res.on('close', onClose)

  // Accumulate assistant content for persistence
  const assistantContent: store.ContentBlock[] = []
  let currentText = ''
  const toolCallMap = new Map<string, { name: string; args: unknown }>()
  let memoryCandidateIndex = 0
  const memoryCandidates: MemoryUpdateCandidate[] = []

  const send = (event: object) => {
    if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`)
  }
  let steeringSession: ReturnType<typeof getSteerableChatSession>
  const segments = createAssistantSegments(workId, assistantContent, message => {
    steeringSession?.refreshSteeredAssistant({
      id: message.id, role: message.role, digest: createHash('sha256').update(JSON.stringify(message.content)).digest('hex'),
    })
  })
  const flushText = () => {
    if (!currentText) return
    assistantContent.push({ type: 'text', text: currentText })
    currentText = ''
  }
  chatSteeringListeners.set(workId, {
    checkpoint: () => {
      steeringSession = getSteerableChatSession(workId)
      flushText()
      return segments.checkpoint()
    },
    notify: (message, requestId, previousAssistant) => send({ type: 'steering_message_saved', message, requestId, previousAssistant }),
  })

  const processMemoryCandidate = (candidate: MemoryUpdateCandidate) => {
    memoryCandidateIndex += 1
    memoryCandidates.push(candidate)
    chatLog.info(`${tag} memory_candidate_received`, {
      candidate_index: memoryCandidateIndex,
      candidate_action: candidate.action,
      candidate_memory_type: candidate.memory_type,
    })
  }

  if (retryCompaction !== true) {
    send({ type: 'user_message_saved', message: savedUserMessage })
  }

  // Fire async LLM title generation (non-blocking)
  if (isFirstMessage) {
    generateTitleWithLLM(titleSource, settings).then(llmTitle => {
      if (llmTitle) {
        store.updateTitle(workId, llmTitle)
        send({ type: 'title_update', title: llmTitle, workId })
        broadcastSSE({ type: 'title_update', title: llmTitle, workId })
        broadcastSSE({ type: 'works_changed', workId })
      }
    })
  }

  const chatStartTime = Date.now()
  const turnId = requestTurnId ?? Math.random().toString(36).slice(2, 8)
  let stepIndex = 0
  let lastToolName = ''
  // Per-turn timing accumulators. `llmMs` (all LLM generation segments) and
  // `execMs` (tool execution) are disjoint by construction, so
  // llmMs + execMs === totalMs — including tools that never emit a
  // `tool_call_result` event (see turn-timing.ts).
  const turnTiming = createTurnTimingLedger({ startedAt: chatStartTime })
  /** 回合结束时的冻结快照（turn_end 与持久化 timing 共用同一口径）。 */
  let turnTimingResult: ReturnType<typeof turnTiming.finish> | null = null

  const tag = `[${workId}][${turnId}]`

  // All configured direct routes now use the shared router safety and fallback gates.
  // The retired profile hook no longer preempts card or explicit-alias routing.
  // Deterministic routing layers (weworker/router-config, see
  // docs/intelligent_routing_architecture.md). Every layer answers "not mine" when
  // unsure and the shared entry returns `handled: false`, so a message that no
  // layer claims continues into the normal LLM pipeline below — exactly the
  // pre-routing behaviour. `WEWORKER_API_QUERY_ROUTE=0` turns the whole layer
  // off. Skipped on retry-with-compaction, which must re-run the turn through
  // the model rather than replay the same routed answer.
  // `persist: true` keeps the router's own `store.appendMessage`, so desktop
  // persistence is byte-identical to the pre-shared-entry behaviour.
  const screenshotUrl = !generationWork && !dedicatedAgent && !retryCompaction &&
    !scenario && !importedAttachments.length && modelInputMessage === message ? requestedScreenshot(message || '') : undefined

  const contextualEnabled = settings.webcli_route_enabled === true && !dedicatedAgent && !retryCompaction
    && ['full', 'workspace'].includes(desktopPermission.channelPermissionMode)
  if (contextualEnabled) beginDesktopTurn(workId, turnId)
  else forgetDesktopContext(workId)
  let directRoute: DirectRouteOutcome = { status: 'skipped', reason: dedicatedAgent ? 'dedicated_agent'
    : retryCompaction === true ? 'retry_compaction'
    : desktopPermission.channelPermissionMode === 'ask' ? 'ask_permission' : 'no_text' }
  if (!generationWork && !screenshotUrl && !dedicatedAgent && desktopPermission.channelPermissionMode !== 'ask' && retryCompaction !== true && message?.trim()) {
    const routed = await tryRoutedTurn({
      message,
      // A hint is never authority: the compiled server-side template must reconstruct
      // this exact user-visible message, then normal read-only tool gates still apply.
      scenario: importedAttachments.length === 0 && modelInputMessage === message ? scenario : undefined,
      workId,
      turnId,
      chatStartTime,
      onEvent: send,
      persist: true,
      log: (m: string) => chatLog.info(`${tag} ${m}`),
      // Messages *before* the current turn: the follow-up gate needs them to
      // tell "那第二个呢" apart from a fresh query.
      history: workWithMessages.messages.filter((msg) => msg.id !== savedUserMessage?.id),
      // 桌面多轮关联：仅普通桌面聊天采集快照回执；渠道/定时任务不传，行为不变。
      // 外层条件已排除 ask 权限，无需重复检查。
      ...(contextualEnabled
        ? { webcliContext: { enabled: true, signal: abortController.signal } }
        : {}),
    })
    directRoute = routed.directRoute ?? { status: 'miss' }
    if (routed.handled) {
      discardDesktopTurn(workId, turnId)
      finished = true
      res.off('close', onClose)
      broadcastSSE({ type: 'works_changed', workId })
      res.end()
      return
    }
  } else {
    const reason = dedicatedAgent ? 'dedicated_agent'
      : desktopPermission.channelPermissionMode === 'ask' ? 'permission_requires_confirmation'
      : retryCompaction === true ? 'compaction_retry' : 'empty_message'
    appendWorkLog(workId, 'route_diagnostic', { phase: 'route_skipped', reason, fallback: 'llm' }, turnId)
    appendWorkLog(workId, 'route_diagnostic', { phase: 'route_complete', engine: 'deterministic', status: 'skipped', reason, fallback: 'llm', visible: false }, turnId)
    chatLog.info(`${tag} route diagnostic route_skipped reason=${reason}`)
  }

  // Locally approved exact questions are a last deterministic option, never a
  // replacement for a blocked gate, attachment, explicit alias or system route.
  const plainDesktopQuestion = !generationWork && !screenshotUrl && !dedicatedAgent && retryCompaction !== true
    && process.env.WEWORKER_API_QUERY_ROUTE !== '0'
    && desktopPermission.channelPermissionMode !== 'ask' && importedAttachments.length === 0
    && modelInputMessage === message && !!message.trim() && !scenario
    && !isFollowUpMessage(message, workWithMessages.messages.filter(msg => msg.id !== savedUserMessage?.id))
  if (plainDesktopQuestion && directRoute.status === 'miss' && !fastRouteReserved(message)) {
    const workspaceId = workWithMessages.workspace_directory
    const match = localFastRoutes.lookup(message, workspaceId, { isReserved: fastRouteReserved })
    if (match.route) {
      const began = Date.now()
      const answer = await localFastRoutes.execute(match.route, {
        workId, isReserved: fastRouteReserved,
        ...(contextualEnabled ? { dispatch: createDesktopTrackedDispatch(workId, turnId, abortController.signal) } : {}),
      })
      if (answer && !abortController.signal.aborted) {
        const totalMs = Date.now() - chatStartTime
        const timing = { totalMs, llmMs: 0, execMs: Date.now() - began, steps: 1,
          routeTool: match.route.tool, routeSource: 'local-approved' }
        // Commit before any visible output: a storage failure must not yield a
        // partial routed answer followed by an independent Agent answer.
        store.appendMessage(workId, 'assistant', [{ type: 'text', text: answer }, { type: 'timing', ...timing }])
        send({ type: 'turn_start', turnId, workId })
        send({ type: 'text_delta', content: answer })
        appendWorkLog(workId, 'route_diagnostic', { phase: 'render_succeeded', source: 'local-approved', tool: match.route.tool }, turnId)
        appendWorkLog(workId, 'route_diagnostic', { phase: 'route_finished', handled: true, fallback: 'none' }, turnId)
        send({ type: 'turn_end', turnId, workId, ...timing })
        if (contextualEnabled && !await commitDeliveredDisplay(workId, turnId, answer, { signal: abortController.signal })) clearDesktopDisplay(workId)
        discardDesktopTurn(workId, turnId)
        finished = true
        res.off('close', onClose)
        broadcastSSE({ type: 'works_changed', workId })
        res.end()
        return
      }
      directRoute = { status: 'failed', reason: 'local_route_failed' }
      appendWorkLog(workId, 'route_diagnostic', { phase: 'dispatch_failed', category: 'local_route_failed', fallback: 'llm' }, turnId)
    }
  }

  // Conservative observer: this turn is a provable router miss only if planning
  // itself produced no candidates. The SDK Shell event stream supplies no trusted
  // webcli argument receipt; never synthesize one from command text or output.
  const learningEligible = plainDesktopQuestion && directRoute.status === 'miss'
    && !fastRouteReserved(message) && !localFastRoutes.lookup(message, workWithMessages.workspace_directory).route
  const observation = learningEligible ? pendingFastRoutes.begin({
    source: 'desktop', workspaceKey: workWithMessages.workspace_directory, workId, turnId,
    question: message, directRoute, plainQuestion: true, eligibleAgentTurn: true,
  }) : null

  const unsubscribeTerminalEvents = onTerminalEvent((event) => {
    if (event.workId !== workId) return
    send({ type: 'terminal_event', data: event })
  })
  // 桌面多轮：Agent 结构化只读查询的回执旁路；取消后到达的回执不得开启任何能力。
  const recordDesktopReceiptForTurn = (wid: string, tid: string, receipt: import('./webcli-runner.js').WebcliContextReceipt): void => {
    if (!abortController.signal.aborted) recordWebcliReceipt(wid, tid, receipt)
  }

  let turnSucceeded = false
  let contextualFinished = false
  let streamFailed = false
  // Each assistant response owns an independent memory decision. Keep every
  // decision; a later response must not overwrite an earlier one.
  const memoryParseOutcomes: MemoryParseOutcome[] = []
  let memoryAdapters: Array<{ id: string; name: string; match: string[] }> = []
  let enabledAdapterIds = new Set<string>()
  let initialMemoryScope = { user: 'local' }
  try {
    chatLog.info(`${tag} ▶ turn start`)
    // Send turnId to frontend so users can correlate logs
    send({ type: 'turn_start', turnId, workId })
    // Build the set of enabled adapter IDs from config
    const allAdapters = parseAllAdapters()
    enabledAdapterIds = new Set(
      [...allAdapters.entries()].filter(([id, a]) => getSiteEnabled(id, a.defaultEnabled, a.managed?.enabled)).map(([id]) => id)
    )
    memoryAdapters = [...allAdapters.values()].map((adapter) => ({
      id: adapter.id,
      name: adapter.name,
      match: adapter.match,
    }))
    initialMemoryScope = buildMemoryEventContext({
      baseScope: { user: 'local' },
      userMessage: message,
      adapters: memoryAdapters,
      toolCalls: [],
    }).scope as { user: string }
    // siteGate（第3层聚焦，第14行）：确定性快路未命中后，按保守站点信号预注入该 adapter 工具清单，
    // 省「激活 Skill」一整轮推理；未命中维持现状（漏判免费）。已毕业 toolkit skill 并入候选：
    // 已毕业站点同样回第3层并预注入 toolkit 工具清单，不再被第4层重复探索。
    const toolkitSkills = listToolkitSkills()
    const toolkitById = new Map(toolkitSkills.map((skill) => [skill.id, skill]))
    const siteGate = matchSiteAdapter(
      message,
      [...allAdapters.values(), ...toolkitGateCandidates(toolkitSkills)],
      // toolkit skill 不在站点设置里，恒视为启用；不动 enabledAdapterIds 本体。
      new Set([...enabledAdapterIds, ...toolkitById.keys()]),
    )
    const toolkitHit = siteGate.adapterId ? toolkitById.get(siteGate.adapterId) : undefined
    const siteToolkit = siteGate.adapterId && !fs.existsSync(path.join(SKILLS_DIR, `webcli-${siteGate.adapterId}`, 'SKILL.md.disabled'))
      ? (toolkitHit ? resolveToolkitSkillPrompt(toolkitHit) : resolveSiteToolkitPrompt(siteGate.adapterId))
      : null
    if (siteGate.reason !== 'miss') {
      chatLog.info(
        `${tag} sitegate: ${siteGate.reason}` +
          (siteGate.adapterId ? ` adapter=${siteGate.adapterId}` : '') +
          (siteGate.signals.length ? ` signals=${siteGate.signals.join(',')}` : '') +
          (siteToolkit ? ` tools=${siteToolkit.toolCount}/${siteToolkit.total}` : ''),
      )
    }
    // 桌面多轮快捷直答：现有确定性层（含本地批准路由）都没答出后、文本 Agent 之前。
    // 只在进程内仍有可信展示登记时尝试；不能直答时把参考结果带给 Agent。
    let quickReplyOutcome: import('./webcli-route.js').QuickReplyForAgent | undefined
    let precomputedWebcliRoute: import('./webcli-route.js').WebcliRouteOutcome | undefined
    if (!abortController.signal.aborted && contextualEnabled && importedAttachments.length === 0
      && !/^\s*!/.test(message)
      && !siteGate.adapterId
      && modelInputMessage === message && !scenario && !!message.trim()
      && currentDesktopDisplay(workId)) {
      const quick = await tryContextualQuickReply({
        message,
        workId,
        turnId,
        chatStartTime,
        send: event => { if ((event as { type?: string }).type !== 'turn_start') send(event) },
        signal: abortController.signal,
        enabledAdapterIds,
        persistAssistantMessage: (wid, text, timing) => {
          store.appendMessage(wid, 'assistant', [{ type: 'text', text }, { type: 'timing', ...timing } as store.ContentBlock])
        },
      })
      if (quick.handled || abortController.signal.aborted) {
        contextualFinished = true
        discardDesktopTurn(workId, turnId)
        finished = true
        res.off('close', onClose)
        broadcastSSE({ type: 'works_changed', workId })
        res.end()
        return
      }
      quickReplyOutcome = quick.forAgent
      if (quick.forAgent?.kind === 'needs_input') {
        // Do not let a later route implicitly resume CLI-owned clarification.
        forgetDesktopContext(workId)
        beginDesktopTurn(workId, turnId)
      }
      precomputedWebcliRoute = quick.precomputedRecommendation
      if (quickReplyOutcome) {
        appendWorkLog(workId, 'route_diagnostic', { phase: 'contextual_fallback_llm', kind: quickReplyOutcome.kind,
          ...(quickReplyOutcome.reasonCode ? { reason: quickReplyOutcome.reasonCode } : {}) }, turnId)
      }
    }
    // 第4层即时执行（第15行）：显式探索指令（`网站 <URL> 直接查询：<问题>` 或 `!explore ...`）
    // + 站点未被 adapter/toolkit 覆盖 + 网站探索agent健康 + 建任务成功 → 该轮转交网站探索agent，
    // 事件源换成第4层流；任一条件不过 → 第3层 streamChat（今天的行为，漏判免费）。
    // 急停 WEWORKER_TIER4=0 时判定直接返回不转发；WEWORKER_EXPLORATION_TRIGGER=legacy 回滚到
    // 旧的「消息含未注册站点 URL」启发式（语义与改动前一致）。
    let tier4Task: { taskId: string; startUrl: string; startedAt: number } | null = null
    let tier4Source: AsyncGenerator<SSEEvent> | null = null
    const exploration = generationWork ? null : decideExplorationDispatch({
      message,
      siteGate,
      // 覆盖集同时看已安装 adapter 与探索固化出的 toolkit：两者任一接管该站点都不再重探，
      // 否则探索成功后的固化会替换用户已有的工具目录。
      coverage: collectSiteCoverage({ adapters: allAdapters.values(), toolkitSkills }),
      knownHosts: buildKnownHosts(allAdapters),
    })
    // With WebCLI routing enabled, every direct miss must reach the Agent with
    // its recommendation. The Agent can still request website exploration.
    if (screenshotUrl) {
      tier4Source = recordWorkLogStream(workId, screenshotTurn(screenshotUrl, abortController.signal, {
        mode: desktopPermission.channelPermissionMode, workId, onChoice: send,
      }), { messages: modelMessages, source: 'screenshot' }, abortController.signal)
    } else if (settings.webcli_route_enabled === false && !dedicatedAgent && desktopPermission.channelPermissionMode !== 'ask' && exploration?.dispatch && exploration.startUrl) {
      const health = await checkWebwrightHealth()
      if (!health.ok) {
        chatLog.info(`${tag} tier4: unavailable reason=health(${health.reason || 'down'})`)
      } else {
        // 执行器拿到的是解析出的问题正文；legacy 模式下落回整条消息（与改动前一致）。
        const opened = await openTier4Turn({
          message: exploration.query ?? message,
          startUrl: exploration.startUrl,
          abortSignal: abortController.signal,
        })
        if (opened.ok) {
          tier4Task = { taskId: opened.taskId, startUrl: exploration.startUrl, startedAt: Date.now() }
          tier4Source = recordWorkLogStream(workId, opened.run, { messages: modelMessages, source: 'exploration' }, abortController.signal)
          chatLog.info(
            `${tag} tier4: task=${opened.taskId} provider=${exploration.providerId} url=${exploration.startUrl} reason=${exploration.reason}`,
          )
        } else {
          chatLog.info(`${tag} tier4: unavailable reason=create-${opened.code}${opened.message ? ` (${opened.message})` : ''}`)
        }
      }
    } else if (exploration && siteGate.reason === 'miss') {
      // miss 时 siteGate 无日志行，这里补观测：为什么没走第4层。
      chatLog.info(`${tag} tier4: skip reason=${settings.webcli_route_enabled !== false ? 'webcli_route_to_agent' : exploration.reason}`)
    }
    for await (const ev of tier4Source ?? streamChat(modelMessages, settings, abortController, {
      ...(generationWork ? {} : { directRoute }),
      enabledAdapterIds,
      ...(precomputedWebcliRoute ? { precomputedWebcliRoute } : {}),
      ...(quickReplyOutcome ? { quickReply: quickReplyOutcome } : {}),
      desktopWebcliContext: contextualEnabled
        ? {
            contextId: () => currentDesktopContextId(workId),
            onReceipt: receipt => recordDesktopReceiptForTurn(workId, turnId, receipt),
          }
        : null,
      workId,
      styleId,
      thinkingEffort: resolveThinkingEffort(settings.active_provider, settings.model, thinkingEffort),
      channelPermissionMode: conversationPermission.channelPermissionMode,
      permissionMode: conversationPermission.sdkPermissionMode,
      allowDangerouslySkipPermissions: conversationPermission.allowDangerouslySkipPermissions,
      memoryScope: initialMemoryScope,
      ...(siteToolkit ? { siteToolkitPrompt: siteToolkit.prompt } : {}),
      onAskUser: (event) => send(event),
      // send_image_to_user / send_file_to_user show their media in this desktop conversation.
      userMedia: createDesktopUserMedia({
        append: (block) => {
          if (currentText) {
            assistantContent.push({ type: 'text', text: currentText })
            currentText = ''
          }
          assistantContent.push(block)
        },
        send,
      }),
      // Keep this work's Claude Code process between turns (skips the CLI cold start).
      reuseSession: true,
      ...(dedicatedAgentOptions ?? {}),
    })) {
      if (ev.type === 'tool_call_start') observation?.event({ type: ev.type, id: ev.id,
        name: ev.name === READ_QUERY_TOOL_NAME ? 'weworker_read_query' : ev.name, args: ev.args })
      else if (ev.type === 'tool_call_result') {
        observation?.event({ type: ev.type, id: ev.id, isError: ev.isError, result: ev.result })
        if (observation && ev.id && ev.verifiedReadQuery) {
          const dot = ev.verifiedReadQuery.tool.lastIndexOf('.')
          if (dot > 0) observation.verifiedExecution({
            toolUseId: ev.id, adapterId: ev.verifiedReadQuery.tool.slice(0, dot),
            toolId: ev.verifiedReadQuery.tool.slice(dot + 1), args: ev.verifiedReadQuery.fixedArgs,
            businessSuccess: true,
          })
        }
      }
      else if (ev.type === 'tool_call_image') observation?.event({ type: ev.type, id: ev.id })
      else if (ev.type === 'text_delta') observation?.event({ type: ev.type, content: ev.content })
      else if (ev.type === 'error') observation?.event({ type: ev.type, content: ev.content })
      if (ev.type === 'skill_context' && ev.skillContext) {
        assistantContent.push(ev.skillContext)
      } else if (ev.type === 'text_delta' && ev.content) {
        send(ev)
        currentText += ev.content
      } else if (ev.type === 'memory_candidate' && ev.candidate) {
        processMemoryCandidate(ev.candidate)
      } else if (ev.type === 'memory_parse' && ev.memoryParse) {
        memoryParseOutcomes.push(ev.memoryParse.outcome)
      } else if (ev.type === 'context_compaction_start' || ev.type === 'context_compaction_end') {
        send(ev)
      } else if (ev.type === 'tool_call_start' && ev.id) {
        // Deduplicate: streaming mode sends tool_call_start twice (stream_event + assistant message)
        const isUpdate = toolCallMap.has(ev.id)
        let thinkMs: number | undefined
        if (!isUpdate) {
          stepIndex++
          thinkMs = turnTiming.toolStarted(ev.id)
        }
        // Resolve SDK tool name back to original adapter name
        const cleanName = resolveToolDisplayName(ev.name ?? '')
        lastToolName = cleanName
        if (!isUpdate) {
          chatLog.info(`${tag} 🔧 step ${stepIndex}: ${cleanName} (think=${(thinkMs! / 1000).toFixed(2)}s)`)
        }
        // Send cleaned name + LLM think time to frontend via SSE
        send({ ...ev, name: cleanName, ...(thinkMs !== undefined ? { thinkMs } : {}) })
        flushText()
        // If this tool id already exists (args update from full assistant message), merge instead of duplicating
        const existingIdx = assistantContent.findIndex(b => b.type === 'tool_use' && (b as { id: string }).id === ev.id)
        if (existingIdx >= 0) {
          assistantContent[existingIdx] = {
            ...(assistantContent[existingIdx] as object),
            args: ev.args ?? (assistantContent[existingIdx] as { args?: unknown }).args,
            name: cleanName || (assistantContent[existingIdx] as { name?: string }).name,
          } as store.ContentBlock
          segments.refresh(existingIdx)
        } else {
          toolCallMap.set(ev.id, { name: cleanName, args: ev.args })
          assistantContent.push({ type: 'tool_use', id: ev.id, name: cleanName, args: ev.args, status: 'running', ...(thinkMs !== undefined ? { thinkMs } : {}) })
        }
      } else if (ev.type === 'tool_call_result' && ev.id) {
        const settledDuration = turnTiming.toolSettled(ev.id)
        const idx = assistantContent.findIndex(b => b.type === 'tool_use' && (b as { id: string }).id === ev.id)
        const previous = idx >= 0 ? assistantContent[idx] as Extract<store.ContentBlock, { type: 'tool_use' }> : undefined
        // A tool can emit several result parts: only the first settles the timer.
        const toolDuration = settledDuration ?? previous?.execMs
        chatLog.info(`${tag} ✅ step ${stepIndex}: ${lastToolName} done (exec=${((toolDuration ?? 0) / 1000).toFixed(2)}s)`)
        send({ ...ev, ...(toolDuration !== undefined ? { execMs: toolDuration } : {}) })
        if (idx >= 0) {
          assistantContent[idx] = { ...previous, result: ev.result, status: ev.isError ? 'failed' : 'done', ...(toolDuration !== undefined ? { execMs: toolDuration } : {}) } as store.ContentBlock
          segments.refresh(idx)
        } else {
          assistantContent.push({ type: 'tool_use', id: ev.id, name: '', args: {}, result: ev.result, status: ev.isError ? 'failed' : 'done', ...(toolDuration !== undefined ? { execMs: toolDuration } : {}) })
        }
      } else if (ev.type === 'tool_call_image' && ev.id) {
        // 只回图片的工具（例如读图片的 Read）没有 tool_call_result 事件：
        // 按同一口径在这里结算它的执行时间，避免这段时间被算进 llmMs。
        const imageToolDuration = turnTiming.toolObserved(ev.id)
        send({ ...ev, ...(imageToolDuration !== undefined ? { execMs: imageToolDuration } : {}) })
        const idx = assistantContent.findIndex(b => b.type === 'tool_use' && (b as { id: string }).id === ev.id)
        if (idx >= 0) {
          const currentStatus = (assistantContent[idx] as Extract<store.ContentBlock, { type: 'tool_use' }>).status
          assistantContent[idx] = {
            ...(assistantContent[idx] as object),
            image: ev.data,
            status: currentStatus === 'failed' ? 'failed' : 'done',
            ...(imageToolDuration !== undefined ? { execMs: imageToolDuration } : {}),
          } as store.ContentBlock
          segments.refresh(idx)
        } else {
          assistantContent.push({ type: 'tool_use', id: ev.id, name: 'capture_screenshot', args: {}, image: ev.data, status: 'done', ...(imageToolDuration !== undefined ? { execMs: imageToolDuration } : {}) })
        }
      } else {
        if (ev.type === 'error') streamFailed = true
        send(ev)
      }
    }
    // 第4层回合收尾（第16行）：只观测 + 毕业提示，不改写本轮结果。
    if (tier4Task) {
      const tier4View = await fetchWebwrightTask(tier4Task.taskId)
      chatLog.info(
        `${tag} tier4: done task=${tier4Task.taskId} status=${tier4View?.status ?? 'unknown'}` +
          ` steps=${tier4View?.current_step ?? 0} ms=${Date.now() - tier4Task.startedAt}` +
          ` final_chars=${(tier4View?.final_response ?? '').length}`,
      )
      // 毕业引导：同 host 第 N 次成功探索后提示可固化为本地 Toolkit（只提示，不自动生成）。
      if (tier4View?.status === 'succeeded') {
        try {
          const host = new URL(tier4Task.startUrl).hostname.toLowerCase()
          const count = recordTier4HostUsage(host)
          if (shouldSuggestGraduation(count)) {
            const hint = graduationHint(host, count)
            send({ type: 'text_delta', content: hint })
            currentText += hint
            chatLog.info(`${tag} tier4: graduation host=${host} count=${count}`)
          }
        } catch {
          // 计数落盘失败不影响本轮结果——毕业提示只是锦上添花。
        }
      }
    }
    turnSucceeded = !streamFailed && !abortController.signal.aborted
  } catch (e) {
    // Silently ignore abort errors (user cancelled)
    const isAbort = e instanceof Error && (
      e.name === 'AbortError' ||
      e.message?.includes('aborted') ||
      e.message?.includes('Operation aborted')
    )
    if (!isAbort) {
      chatLog.info(`${tag} streamChat error: ${e instanceof Error ? e.message : String(e)}`)
      send({ type: 'error', content: e instanceof Error ? e.message : String(e) })
    } else {
      chatLog.info(`${tag} streamChat aborted (user cancelled)`)
    }
  } finally {
    unsubscribeTerminalEvents()
    if (!contextualFinished && !res.writableEnded) {
      // Close the turn: trailing LLM text generation is whatever is left after
      // every tool interval; tools without a result event are settled here so
      // their time is never charged to llmMs.
      turnTimingResult = turnTiming.finish()
      // Sync credited (non-overlapping) tool durations, including unfinished tools.
      for (let index = 0; index < assistantContent.length; index++) {
        const block = assistantContent[index]
        if (block.type !== 'tool_use') continue
        const execMs = turnTiming.toolExecutionMs(block.id)
        if (execMs === undefined) continue
        if (block.execMs !== execMs || block.status === 'running') {
          assistantContent[index] = { ...block, execMs, status: block.status === 'running' ? (turnSucceeded ? 'done' : 'cancelled') : block.status }
          segments.refresh(index)
          send({ type: 'tool_timing_final', id: block.id, execMs })
        }
      }
      // Mark as finished so that the subsequent res.end() → close event
      // does not trigger abort on the already-completed query.
      chatLog.info(
        `${tag} ◼ turn end — total=${(turnTimingResult.totalMs / 1000).toFixed(2)}s` +
          `, llm=${(turnTimingResult.llmMs / 1000).toFixed(2)}s` +
          `, exec=${(turnTimingResult.execMs / 1000).toFixed(2)}s, steps=${stepIndex}`,
      )
      send({ type: 'turn_end', turnId, workId, totalMs: turnTimingResult.totalMs, llmMs: turnTimingResult.llmMs, execMs: turnTimingResult.execMs, remainingModelMs: turnTiming.remainingModelMs(), steps: stepIndex })
      finished = true
      res.off('close', onClose)
    }
  }

  // Finalize text
  flushText()
  // 桌面多轮：用最终可见正文核对结构化查询回执并登记展示；失败/取消回合一律不登记。
  const deliveredAssistantText = assistantContent
    .filter((block): block is Extract<store.ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('\n')
  if (turnSucceeded && deliveredAssistantText.trim() && contextualEnabled && !res.destroyed) {
    await commitDeliveredDisplay(workId, turnId, deliveredAssistantText, { signal: abortController.signal }).catch(() => {})
  } else {
    clearDesktopDisplay(workId)
  }
  discardDesktopTurn(workId, turnId)
  // Stop/error must also settle tools in segments saved before a steering message.
  for (let index = 0; index < assistantContent.length; index++) {
    const block = assistantContent[index]
    if (!turnSucceeded && block.type === 'tool_use' && block.status === 'running') {
      assistantContent[index] = { ...block, status: 'cancelled' }
      segments.refresh(index)
    }
  }

  // 1) A privately redeemed read-query receipt correlated with this SDK tool-use ID is
  //    authoritative and yields a verified candidate.
  observation?.finish({ completed: turnSucceeded,
    finalAnswerVisible: assistantContent.some(block => block.type === 'text' && !!block.text.trim()),
    cancelled: abortController.signal.aborted })

  // Persist assistant message
  if (assistantContent.length > 0) {
    const timing = turnTimingResult ?? turnTiming.finish()
    assistantContent.push({ type: 'timing', totalMs: timing.totalMs, llmMs: timing.llmMs, execMs: timing.execMs, remainingModelMs: turnTiming.remainingModelMs(), steps: stepIndex })
    segments.checkpoint()
  }

  // No automatic memory processing or protocol status for opted-out runs.
  // 2) Shell candidate pass (desktop only), placed before the opt-out early return below:
  //    the turn's **last** executed tool was a shell `webcli call <tool>` with an obviously
  //    successful JSON result. The args are a proposal, not a receipt — enabling still
  //    requires the guarded read-only test and explicit user approval of the previewed fields.
  if (learningEligible && turnSucceeded && !abortController.signal.aborted) {
    const lastTool = [...assistantContent].reverse().find(block => block.type === 'tool_use')
    if (lastTool?.type === 'tool_use' && lastTool.status === 'done'
      && SHELL_TOOL_NAMES.has(String(lastTool.name || '').toLowerCase())) {
      const command = lastTool.args && typeof lastTool.args === 'object'
        ? (lastTool.args as Record<string, unknown>).command
        : undefined
      const parsed = parseShellWebcliCall(command)
      const catalog = getCatalog()
      const target = parsed ? catalog.byName.get(parsed.tool) : undefined
      const dot = parsed ? parsed.tool.lastIndexOf('.') : -1
      if (parsed && dot > 0 && target && target.direct && isReadOnlyTool(target)
        && !target.requiresConfirmation && !target.navigateBefore
        && catalog.adapterIds.has(target.adapterId) && shellQuerySucceeded(lastTool.result)) {
        pendingFastRoutes.recordShellCall({
          workspaceKey: workWithMessages.workspace_directory, workId, turnId,
          question: message ?? '', toolUseId: lastTool.id,
          adapterId: parsed.tool.slice(0, dot), toolId: parsed.tool.slice(dot + 1), args: parsed.args,
        })
      }
    }
  }
  if (dedicatedAgent || !automaticMemoryEnabled()) {
    store.markExternalWrite()
    broadcastSSE({ type: 'works_changed', workId })
    res.end()
    return
  }

  const toolCallsForMemory = assistantContent
    .filter((block): block is Extract<store.ContentBlock, { type: 'tool_use' }> => block.type === 'tool_use')
    .map((block) => ({ name: block.name, args: block.args, status: block.status }))
  const memoryParseOutcome = memoryParseOutcomes.length > 0
    ? memoryParseOutcomes.includes('present_parse_error')
      ? 'present_parse_error'
      : memoryParseOutcomes.includes('present_ok')
        ? 'present_ok'
        : memoryParseOutcomes.includes('present_ignore')
          ? 'present_ignore'
          : 'missing'
    : 'missing' as MemoryParseOutcome
  // 准入被拒时也必须给出状态：否则模型会照旧对用户宣称「已写入」，而界面什么都不显示。
  const memoryAdmitReasons: string[] = []
  const plannedMemoryEvents = memoryCandidates.flatMap((candidate, index) => {
    const planned = planCompletedChatMemoryEvents({
      baseEventId: `${savedUserMessage.id}:model-${index + 1}`,
      baseScope: { user: 'local' },
      userMessage: message,
      adapters: memoryAdapters,
      enabledAdapterIds,
      toolCalls: toolCallsForMemory,
      turnSucceeded,
      candidate,
    })
    chatLog.info(`${tag} memory_candidate_plan`, {
      candidate_index: index + 1,
      candidate_action: candidate.action,
      candidate_memory_type: candidate.memory_type,
      admit_reason: planned.admitReason,
      event_count: planned.events.length,
    })
    if (planned.events.length === 0 && planned.admitReason) memoryAdmitReasons.push(planned.admitReason)
    return planned.events.map((event) => ({ event, candidate }))
  })

  const protocolCheck = isMemoryProtocolFailure({
    toolCalls: toolCallsForMemory,
    parseOutcome: memoryParseOutcome,
    aborted: abortController.signal.aborted,
  })

  chatLog.info(`${tag} memory_plan`, {
    has_candidate: memoryCandidateIndex > 0,
    candidate_count: memoryCandidateIndex,
    parse_outcome: memoryParseOutcome,
    turn_succeeded: turnSucceeded,
    has_terminal_shell: protocolCheck.hasTerminalShell,
    protocol_violation: protocolCheck.violated ? protocolCheck.code : undefined,
  })

  if (protocolCheck.violated) {
    const protocolEventId = `${savedUserMessage.id}:protocol-${protocolCheck.code}`
    chatLog.info(`${tag} memory_protocol_violation`, {
      code: protocolCheck.code,
      parse_outcome: memoryParseOutcome,
    })
    send({
      type: 'memory_status',
      status: 'failed',
      workId,
      eventId: protocolEventId,
      error: protocolCheck.code === 'memory_block_parse_error'
        ? 'AI 返回的长期记忆候选不符合协议，未写入长期记忆'
        : '本回合执行了命令，但记忆协议未返回，未写入长期记忆',
    })
    broadcastSSE({
      type: 'memory_status',
      status: 'failed',
      workId,
      eventId: protocolEventId,
      error: protocolCheck.code === 'memory_block_parse_error'
        ? 'AI 返回的长期记忆候选不符合协议，未写入长期记忆'
        : '本回合执行了命令，但记忆协议未返回，未写入长期记忆',
    })
  }

  if (plannedMemoryEvents.length > 0) {
    for (const { event } of plannedMemoryEvents) {
      send({ type: 'memory_status', status: 'processing', workId, eventId: event.eventId })
    }
    broadcastSSE({ type: 'works_changed', workId })
    res.end()
    setImmediate(() => {
      let memoryStore: ReturnType<typeof getMemoryStore>
      try {
        memoryStore = getMemoryStore()
      } catch (error) {
        chatLog.info(`${tag} memory store unavailable: ${error instanceof Error ? error.message : String(error)}`)
        for (const { event } of plannedMemoryEvents) {
          broadcastSSE({ type: 'memory_status', workId, eventId: event.eventId, status: 'failed' })
        }
        return
      }
      for (const { event, candidate } of plannedMemoryEvents) {
        const patched = applyAdmissionToCandidate(candidate, event)
        void processMemoryEvent({
          eventId: event.eventId,
          scope: event.scope,
          expectedMemoryType: event.expectedMemoryType,
          store: memoryStore,
          candidate: patched,
        }).then((memoryResult) => {
          broadcastSSE({
            type: 'memory_status',
            workId,
            eventId: event.eventId,
            status: memoryResult.status,
            ...(memoryResult.status === 'failed' ? { error: memoryResult.error } : {}),
          })
          if (memoryResult.status === 'saved') {
            enforceMemoryBudgetAfterWrite(memoryStore, event.expectedMemoryType, tag)
          }
        }).catch(() => {
          broadcastSSE({ type: 'memory_status', workId, eventId: event.eventId, status: 'failed' })
        })
      }
    })
    return
  }

  // 候选被准入层拒绝时也要如实告知：模型已经回答过用户，界面若不显示状态，
  // 用户会以为记忆已保存（"写入了却查不到"的真实成因）。
  if (memoryCandidates.length > 0
    && plannedMemoryEvents.length === 0
    && memoryAdmitReasons.some((reason) => reason !== 'ignore')) {
    const rejectionText: Record<string, string> = {
      execution_evidence_insufficient: '本轮没有实际执行动作，不构成任务记忆',
      task_assessment_insufficient: '任务结果信息不完整',
      declarative_invalid: '缺少可核验的执行证据',
      unknown_site: '目标站点不在当前支持范围内',
      disabled_site: '目标站点的 Adapter 已停用',
      missing_site: '缺少站点信息',
      turn_failed: '本轮未成功完成',
      no_candidate: '内容不满足长期记忆的保存条件',
    }
    const reason = memoryAdmitReasons.find((item) => item !== 'ignore') || 'no_candidate'
    const error = `${rejectionText[reason] || '内容不满足长期记忆的保存条件'}，本次未写入长期记忆`
    const rejectionEventId = `${savedUserMessage.id}:admission-rejected`
    send({ type: 'memory_status', status: 'failed', workId, eventId: rejectionEventId, error })
    broadcastSSE({ type: 'memory_status', status: 'failed', workId, eventId: rejectionEventId, error })
  }

  chatLog.info(` sending res.end() for workId=${workId}`)
  broadcastSSE({ type: 'works_changed', workId })
  res.end()
}

// ── Long-term memory management (Renderer) ─────────────────────────────────

/** /memory/records 单次返回上限。 */
const MEMORY_RECORDS_LIMIT = 200
const MEMORY_TYPE_FILTERS: MemoryBudgetKey[] = ['user_usage', 'task_execution', 'other', 'extension']

function buildMemorySettingsResponse(): {
  budgets: MemoryBudgets
  defaults: MemoryBudgets
  usage: Record<MemoryBudgetKey, MemoryBudgetUsage>
  scheduled_task_history_limit: number
  scheduled_task_history_limit_default: number
} {
  return {
    budgets: normalizeMemoryBudgets(getSettings().memory_budgets),
    defaults: { ...DEFAULT_MEMORY_BUDGETS },
    usage: summarizeMemoryBudgetUsage(getMemoryStore()),
    scheduled_task_history_limit: normalizeScheduledTaskHistoryLimit(getSettings().scheduled_task_history_limit),
    scheduled_task_history_limit_default: DEFAULT_SCHEDULED_TASK_HISTORY_LIMIT,
  }
}

/**
 * 记忆写入成功后的容量执行：① 融合近重复 → ② 按价值淘汰，全部用 supersede 保留审计。
 * 任何异常都被吞掉并记日志，绝不能让记忆写入或聊天响应失败；
 * 日志只记录数量与用量，不记录记忆正文。
 */
function enforceMemoryBudgetAfterWrite(
  memoryStore: MemoryStore,
  memoryType: string | undefined,
  tag: string,
): void {
  enforceConfiguredMemoryBudget(memoryStore, memoryType, getSettings().memory_budgets, (payload) => {
    chatLog.info(`${tag} memory_budget_enforced`, payload)
  })
}

app.get('/memory/settings', (_req, res) => {
  try {
    res.json(buildMemorySettingsResponse())
  } catch (error) {
    res.status(500).json({ detail: error instanceof Error ? error.message : String(error) })
  }
})

app.post('/memory/settings', (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? req.body as Record<string, unknown>
    : null
  const raw = body?.memory_budgets
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    res.status(400).json({ detail: 'memory_budgets must be an object' })
    return
  }
  try {
    const historyLimit = body?.scheduled_task_history_limit === undefined
      ? getSettings().scheduled_task_history_limit
      : normalizeScheduledTaskHistoryLimit(body.scheduled_task_history_limit)
    updateSettings({
      memory_budgets: normalizeMemoryBudgets(raw),
      scheduled_task_history_limit: historyLimit,
    })
    const scheduledProject = store.getProjectByName('定时任务')
    const prunedWorkIds = scheduledProject
      ? store.pruneScheduledTaskWorks(scheduledProject.id, historyLimit)
      : []
    if (prunedWorkIds.length > 0) broadcastSSE({ type: 'works_changed', workId: prunedWorkIds[0] })
    res.json(buildMemorySettingsResponse())
  } catch (error) {
    res.status(500).json({ detail: error instanceof Error ? error.message : String(error) })
  }
})

app.get('/memory/records', (req, res) => {
  const requested = typeof req.query.type === 'string' ? req.query.type.trim() : ''
  if (requested && !MEMORY_TYPE_FILTERS.includes(requested as MemoryBudgetKey)) {
    res.status(400).json({ detail: 'unsupported memory type' })
    return
  }
  const filter = (requested || undefined) as MemoryBudgetKey | undefined
  try {
    const records = getMemoryStore().listActiveAll()
      .filter((memory) => !filter || resolveMemoryBudgetKey(memory.type) === filter)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, MEMORY_RECORDS_LIMIT)
      // 只返回公开字段：绝不暴露 facts 或任何内部字段。
      .map((memory) => ({
        id: memory.id,
        type: memory.type,
        key: memory.key,
        content: memory.content,
        confidence: memory.confidence,
        status: memory.status,
        createdAt: memory.createdAt,
        updatedAt: memory.updatedAt,
      }))
    res.json({ records })
  } catch (error) {
    res.status(500).json({ detail: error instanceof Error ? error.message : String(error) })
  }
})

app.delete('/memory/records/:id', (req, res) => {
  const id = String(req.params.id || '').trim()
  try {
    const memoryStore = getMemoryStore()
    if (!id || !memoryStore.get(id)) {
      res.status(404).json({ detail: 'memory not found' })
      return
    }
    memoryStore.setStatus(id, 'superseded')
    res.json({ ok: true })
  } catch (error) {
    res.status(500).json({ detail: error instanceof Error ? error.message : String(error) })
  }
})

// 鈹€鈹€ Logs 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

const LOG_FILE = process.env.WEWORK_LOG_FILE || path.join(os.homedir(), 'Library', 'Logs', 'WeWork', 'main.log')

app.get('/logs', (req, res) => {
  const lines = parseInt(req.query.lines as string, 10) || 500
  try {
    if (!fs.existsSync(LOG_FILE)) {
      res.json({ lines: [], path: LOG_FILE })
      return
    }
    const content = fs.readFileSync(LOG_FILE, 'utf8')
    const allLines = content.split('\n').filter(l => l.trim())
    const tail = allLines.slice(-lines).map(redactSensitive)
    res.json({ lines: tail, path: LOG_FILE, total: allLines.length })
  } catch (e) {
    res.status(500).json({ detail: e instanceof Error ? e.message : String(e) })
  }
})

// Only the allowlisted projection is exposed to the in-chat diagnostics panel.
app.get('/works/:id/route-diagnostics', (req, res) => {
  const work = store.getWork(req.params.id)
  if (!work) { res.status(404).json({ detail: 'Not found' }); return }
  try {
    res.setHeader('Cache-Control', 'no-store')
    res.json(readRouteDiagnostics(work.id))
  } catch {
    res.status(500).json({ detail: '路由诊断暂不可用' })
  }
})

// Both copy and download use the same full conversation diagnostic export.
// `?format=digest` returns the human-readable digest generated from it on the fly.
app.get('/works/:id/logs.txt', (req, res) => {
  const work = store.getWorkWithMessages(req.params.id)
  if (!work) { res.status(404).json({ detail: 'Not found' }); return }
  try {
    const text = readWorkLog(work)
    const digest = req.query.format === 'digest'
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.setHeader('Content-Disposition', `attachment; filename="weworker-work-${work.id.slice(0, 8)}-logs${digest ? '-digest' : ''}.txt"`)
    res.send(digest ? digestWorkLog(text, work.id) : text)
  } catch {
    res.status(500).json({ detail: '对话日志文件读取失败，请检查日志目录权限和磁盘空间。' })
  }
})

// 鈹€鈹€ Start 鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€鈹€

bridgeStatus.start()
bridgeRpcClient.start()
// webcli call 阶段事件 → 对话执行日志（含扩展侧日志的完成/卡住快照拉取）
wireWebcliTraceLogging()

// Install adapter skills via webcli at startup
runWebcli(['install', '--skills', '--target', SKILLS_DIR], (err) => {
  if (!err) log.info('Skills installed at startup')
})

async function startConfiguredChannels(): Promise<void> {
  const s0 = getSettings()

  if (s0.channels.qq.enabled && s0.channels.qq.app_id && s0.channels.qq.app_secret) {
    const qqChannel = new QQChannel(
      { app_id: s0.channels.qq.app_id, app_secret: s0.channels.qq.app_secret },
    )
    channelManager.register('qq', qqChannel)
    channelManager.startAll().catch(e => channelLog.error('start error:', e))
  }

  if (s0.channels.weixin.enabled && s0.channels.weixin.token) {
    try {
      const wxChannel = new WeixinChannel(
        { token: s0.channels.weixin.token, base_url: assertAllowedWeixinBaseUrl(s0.channels.weixin.base_url, ALLOWED_WEIXIN_BASE_URLS) },
      )
      channelManager.register('weixin', wxChannel)
      wxChannel.start().catch(e => channelLog.error('start error:', e))
    } catch (e) {
      channelLog.error('weixin channel blocked:', e instanceof Error ? e.message : String(e))
    }
  }

  if (s0.channels.wecom.enabled && s0.channels.wecom.bot_id && s0.channels.wecom.secret) {
    const wecomChannel = new WecomChannel(
      { enabled: true, bot_id: s0.channels.wecom.bot_id, secret: s0.channels.wecom.secret },
    )
    channelManager.register('wecom', wecomChannel)
    wecomChannel.start().catch(e => channelLog.error('start error:', e))
  }

  if (s0.channels.feishu.enabled && s0.channels.feishu.app_id && s0.channels.feishu.app_secret) {
    const feishuChannel = new FeishuChannel({
      enabled: true,
      app_id: s0.channels.feishu.app_id,
      app_secret: s0.channels.feishu.app_secret,
    })
    channelManager.register('feishu', feishuChannel)
    feishuChannel.start().catch(e => channelLog.error('start error:', e))
  }

  await startAllDedicatedAgents()
}

async function bootstrap(): Promise<void> {
  await initSettings()
  if (getSettings().model_discovery_enabled !== false) {
    try { await detectLocalProviders() } catch { /* Local discovery must not prevent startup. */ }
  }
  // 上一进程若被强杀，遗留的 pending/running 执行永远不会结束，会一直把对应
  // 会话当作“仍在运行”，导致定时任务历史无法被清理。启动时统一收尾。
  try {
    const recovered = store.recoverInterruptedScheduledTasks(getSettings().scheduled_task_history_limit)
    if (recovered.failed > 0 || recovered.pruned > 0) {
      log.warn('scheduled task recovery', {
        interrupted_executions: recovered.failed,
        pruned_conversations: recovered.pruned,
      })
    }
  } catch (error) {
    log.error('scheduled task recovery failed', error instanceof Error ? error.message : String(error))
  }
  const taskHistory = store.ensureScheduledTaskHistoryProject(getSettings().scheduled_task_history_limit)
  if (taskHistory.project && (taskHistory.movedCount > 0 || taskHistory.prunedIds.length > 0)) {
    log.info('scheduled task history initialized', {
      moved_conversations: taskHistory.movedCount,
      pruned_conversations: taskHistory.prunedIds.length,
      history_limit: getSettings().scheduled_task_history_limit,
    })
  }
  await startConfiguredChannels()
  const server = app.listen(PORT, '127.0.0.1', () => {
    log.info(`WeWorker backend running on http://127.0.0.1:${PORT}`)
    scheduler.start()
    void adapterUpdates.startCheck()
  })
  // 端口被占用（常见：上次异常退出遗留的旧后端进程）时给出可搜索的中文结论，而不是只留裸堆栈。
  // 设置-日志搜「端口监听失败」或「port-bind-failed」即可定位。
  server.on('error', (error: NodeJS.ErrnoException) => {
    const detail = error instanceof Error ? error.message : String(error)
    log.error(`端口监听失败 port-bind-failed：127.0.0.1:${PORT} 无法监听（${detail}）。常见原因：端口被上次遗留的旧后端进程或其他程序占用。Windows 用 netstat -ano | findstr :${PORT} 查占用，占用的若是 WeWorker 旧进程可在任务管理器结束后重启应用`)
    process.exit(1)
  })
}

bootstrap().catch((error) => {
  log.error('Failed to start backend:', error instanceof Error ? error.message : String(error))
  process.exit(1)
})
