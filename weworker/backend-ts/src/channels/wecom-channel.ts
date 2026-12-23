import { resolveWorkModelSettings } from '../conversation-models.js'
/**
 * 企业微信智能机器人通道 — WebSocket 长连接模式
 *
 * 协议文档: https://developer.work.weixin.qq.com/document/path/101463
 *
 * 流程:
 *   1. WebSocket 连接 wss://openws.work.weixin.qq.com
 *   2. 发送 aibot_subscribe 订阅请求（BotID + Secret）
 *   3. 接收 aibot_msg_callback / aibot_event_callback
 *   4. 通过 aibot_respond_msg 回复消息（支持流式）
 *   5. 通过 aibot_send_msg 主动推送消息
 *   6. 每 30 秒发送 ping 心跳
 */

import WebSocket from 'ws'
import { ProbeError, probeExistingWecomSocket } from './channel-probe.js'
import { randomUUID } from 'node:crypto'
import crypto from 'node:crypto'

import type { Channel, ChannelImage, ChannelStatus } from './channel-manager.js'
import { siteAuthChannelNotifier } from './site-auth-notifier.js'
import { requestedScreenshot, screenshotTurn } from '../url-screenshot-turn.js'
import { streamChat } from '../agent.js'
import { createChannelUserMedia, userFileBlock } from '../user-media.js'
import { resolveStyleId } from '../style-settings.js'
import { CHANNEL_MYID_HINT, CHANNEL_EMPTY_REPLY_FALLBACK, getChannelPermissionMode } from './channel-permissions.js'
import type { ChannelPermissionMode } from './channel-permissions.js'
import { parseChannelCommand } from './channel-profile.js'
import type { ChannelAccessDecision, ChannelProfile, ChannelProfileChatOptions } from './channel-profile.js'
import { resolveToolDisplayName } from '../tools.js'
import { getSettings } from '../config.js'
import { generateTitle, generateTitleWithLLM } from '../title-utils.js'
import * as store from '../works-store.js'
import { createLogger } from '../logger.js'
import { createTurnTimingLedger } from '../turn-timing.js'
import { historyBeforeLastUser, tryRoutedTurn } from '../routed-turn.js'
import { beginDesktopTurn, clearDesktopDisplay, discardDesktopTurn } from '../desktop-webcli-context.js'
import { getEnabledAdapterIdSet } from '../enabled-adapters.js'
import { stripChannelActionColumns } from './channel-text.js'
import { looksLikeContextFollowUp, tryContextualQuickReply } from '../contextual-quick-reply.js'
import { createWecomOwnerPairing, WECOM_PAIRING_HINT } from './wecom-owner-pairing.js'
import { chatTurns } from '../chat-turn-lifecycle.js'
import { trackBackgroundChatRun } from '../background-chat-progress.js'

const log = createLogger('wecom')

const WS_URL = 'wss://openws.work.weixin.qq.com'
const HEARTBEAT_INTERVAL_MS = 30_000
const RECONNECT_DELAY_MS = 5_000
const MAX_MSG_LEN = 4000

function splitMessage(text: string): string[] {
  if (text.length <= MAX_MSG_LEN) return [text]
  const chunks: string[] = []
  for (let i = 0; i < text.length; i += MAX_MSG_LEN) {
    chunks.push(text.slice(i, i + MAX_MSG_LEN))
  }
  return chunks
}

function stripAtMention(content: string): string {
  // Group callbacks prefix the robot mention. Do not remove later @ tokens:
  // filenames and package coordinates commonly contain forms such as name@prod.
  return content.replace(/^\s*@[^\s@]+\s+/, '').trim()
}

/** 按内容魔数推断扩展名；回调里没有原始文件名。 */
function inferExtension(buf: Buffer): string {
  const head4 = buf.subarray(0, 4).toString('latin1')
  if (head4 === '%PDF') return 'pdf'
  if (head4 === 'PK\x03\x04') return 'zip'
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png'
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpg'
  if (head4.startsWith('GIF')) return 'gif'
  if (head4 === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp'
  if (buf[0] === 0x1f && buf[1] === 0x8b) return 'gz'
  if (head4.startsWith('Rar!')) return 'rar'
  if (head4 === 'OggS') return 'ogg'
  if (buf[0] === 0x25 && buf[1] === 0x21 && buf.subarray(2, 4).toString('latin1') === 'PS') return 'ps'
  return 'bin'
}

function guessMimeForExtension(ext: string): string {
  const table: Record<string, string> = {
    pdf: 'application/pdf', zip: 'application/zip', png: 'image/png', jpg: 'image/jpeg',
    gif: 'image/gif', webp: 'image/webp', gz: 'application/gzip', rar: 'application/vnd.rar',
    ogg: 'audio/ogg', ps: 'application/postscript',
  }
  return table[ext] ?? 'application/octet-stream'
}

/**
 * 确定性路由已作答时用它顶掉 `streamChat`：空流让整段模型回合一次都不执行，
 * 而回合收尾（持久化 / 停流 / 图片）仍走同一条路径，不必复制第二份发送逻辑。
 */
async function* noModelEvents(): AsyncGenerator<never> {
  // 无事件。
}

export { parseChannelCommand, type ChannelCommand } from './channel-profile.js'

export interface WecomChannelConfig {
  enabled: boolean
  bot_id: string
  secret: string
}

/** Aliases kept for callers written against the WeCom-only profile. */
export type WecomAccessDecision = ChannelAccessDecision
export type WecomProfileChatOptions = ChannelProfileChatOptions
export type WecomChannelProfile = ChannelProfile

export function createDefaultWecomProfile(identity?: Pick<WecomChannelConfig, 'bot_id' | 'secret'>): WecomChannelProfile {
  const pairOwner = identity ? createWecomOwnerPairing(identity) : null
  return {
    channelKey: 'wecom',
    titleLabel: (chatType) => (chatType === 'group' ? '企微群聊' : '企微'),
    welcomeText: () => `你好！我是 WeWorker 智能助手。\n\n首次使用，请在 WeWorker「设置 → 通道 → 企业微信」查看六位绑定码，私聊发送该绑定码即可自动绑定主人。已绑定后，直接发送任务即可。\n\n发送 /new 开启新对话，发送 /stop 停止当前任务。`,
    authorize: (userId, text, context) => pairOwner?.(userId, text, context?.chatType) ?? ({ kind: 'allow', mode: getChannelPermissionMode('wecom', userId) }),
    memoryScope: (userId) => ({ user: `wecom:${userId}` }),
    chatOptions: () => ({}),
  }
}

export class WecomChannel implements Channel {
  private _config: WecomChannelConfig
  private _profile: WecomChannelProfile

  private _ws: WebSocket | null = null
  private _subscribeReqId: string | null = null
  // In-flight agent turns per user, so /new and /stop can interrupt them
  private _activeTurns = new Map<string, AbortController>()
  private _running = false
  private _status: ChannelStatus = { status: 'starting' }
  private _heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private _reconnectTimer: ReturnType<typeof setTimeout> | null = null
  // Track last user who messaged (for sendNotification)
  private _lastUserId: string | null = null
  private _lastChatId: string | null = null
  private _lastChatType: number = 1 // 1=single, 2=group
  // Pending ask_user resolvers: userId → resolve function
  private _pendingChoiceResolvers = new Map<string, (answer: string) => void>()
  // Pending WebSocket request resolvers: reqId → resolve function
  private _pendingWsRequests = new Map<string, (resp: Record<string, unknown>) => void>()
  // Recently seen msgids for callback dedup (WeCom may redeliver)
  private _seenMsgids = new Set<string>()

  constructor(config: WecomChannelConfig, profile: WecomChannelProfile = createDefaultWecomProfile(config)) {
    this._config = config
    this._profile = profile
  }

  getBotId(): string {
    return this._config.bot_id
  }

  getStatus(): ChannelStatus {
    return this._status
  }

  async probeConnection(config: { bot_id: string; secret: string }): Promise<void> {
    if (config.bot_id !== this._config.bot_id || config.secret !== this._config.secret) {
      throw new ProbeError('企业微信凭证已修改，请先保存再检测，避免中断正在使用的连接')
    }
    if (!this._ws || this._status.status !== 'connected') {
      throw new ProbeError('企业微信尚未连接，请检查凭证和网络后重试')
    }
    await probeExistingWecomSocket(this._ws)
  }

  async start(): Promise<void> {
    this._running = true
    this._status = { status: 'starting' }

    // Restore persisted notify target from DB
    const saved = store.getLatestChannelNotifyTarget(this._profile.channelKey)
    if (saved?.user_id) {
      this._lastUserId = saved.user_id
      if (saved.extra?.chat_type) this._lastChatType = parseInt(saved.extra.chat_type, 10) || 1
      log.info(`restored notify target: ${saved.user_id}`)
    }

    this._connect()
  }

  async stop(): Promise<void> {
    this._running = false
    for (const controller of this._activeTurns.values()) controller.abort()
    if (this._heartbeatTimer) { clearInterval(this._heartbeatTimer); this._heartbeatTimer = null }
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null }
    if (this._ws) {
      this._ws.removeAllListeners()
      this._ws.close()
      this._ws = null
    }
    this._status = { status: 'error', error: 'stopped' }
  }

  async sendNotification(text: string): Promise<void> {
    if (!this._lastUserId) {
      throw new Error('没有可用的企业微信用户，无法发送通知（需要用户先跟机器人对话过）')
    }
    await this.sendNotificationToTarget({ id: this._lastUserId, chatType: this._lastChatType as 1 | 2 }, text)

    // Persist to work
    try {
      const { work, created } = store.getOrCreateChannelWork(this._profile.channelKey, this._lastUserId, '', this._profile.projectId?.() ?? null)
      if (created) this._profile.onWorkCreated?.(work.id)
      store.appendMessage(work.id, 'assistant', [{ type: 'text', text }])
      store.markExternalWrite()
    } catch (e) {
      log.error('failed to persist notification to work:', e)
    }
  }

  async sendNotificationToTarget(target: { id: string; chatType: 1 | 2 }, text: string): Promise<void> {
    const chatId = String(target?.id ?? '').trim()
    if (!chatId) throw new Error('通知目标无效')
    if (target.chatType !== 1 && target.chatType !== 2) throw new Error('通知目标类型无效')
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) throw new Error('企业微信 WebSocket 未连接')
    for (const chunk of splitMessage(text)) {
      const reqId = randomUUID()
      const response = await this._wsRequest({
        cmd: 'aibot_send_msg',
        headers: { req_id: reqId },
        body: {
          chatid: chatId,
          chat_type: target.chatType,
          msgtype: 'markdown',
          markdown: { content: chunk },
        },
      }, reqId)
      if (!response) throw new Error('企业微信发送通知超时，未收到确认')
      if (response.errcode !== 0) {
        const detail = typeof response.errmsg === 'string' && response.errmsg ? `：${response.errmsg}` : ''
        throw new Error(`企业微信发送通知失败（errcode=${String(response.errcode ?? 'unknown')}）${detail}`)
      }
    }
    log.info(`notification sent to explicit target (${target.chatType})`)
  }

  async sendImageToTarget(target: { id: string; chatType: 1 | 2 }, image: ChannelImage): Promise<void> {
    const chatId = String(target?.id ?? '').trim()
    if (!chatId) throw new Error('图片通知目标无效')
    if (target.chatType !== 1 && target.chatType !== 2) throw new Error('图片通知目标类型无效')
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) throw new Error('企业微信 WebSocket 未连接')
    if (!Buffer.isBuffer(image.data) || image.data.length === 0) throw new Error('图片内容为空')
    const mediaId = await this._uploadImage(image.data.toString('base64'), image.filename)
    if (!mediaId) throw new Error('图片上传失败')
    this._send({
      cmd: 'aibot_send_msg',
      headers: { req_id: randomUUID() },
      body: {
        chatid: chatId,
        chat_type: target.chatType,
        msgtype: 'image',
        image: { media_id: mediaId },
      },
    })
    log.info(`image notification sent to explicit target (${target.chatType}), media_id=${mediaId}`)
  }

  private _send(data: object): void {
    if (this._ws && this._ws.readyState === WebSocket.OPEN) {
      this._ws.send(JSON.stringify(data))
    }
  }

  /**
   * Upload a base64 image to WeChat Work temporary media via WebSocket.
   * Returns the media_id on success, null on failure.
   *
   * Flow: aibot_upload_media_init → aibot_upload_media_chunk(s) → aibot_upload_media_finish
   */
  private async _uploadImage(base64Data: string, filename = `screenshot_${Date.now()}.jpg`): Promise<string | null> {
    const imgBuf = Buffer.from(base64Data, 'base64')
    const safeFilename = filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120) || `screenshot_${Date.now()}.jpg`
    const md5 = crypto.createHash('md5').update(imgBuf).digest('hex')
    const totalSize = imgBuf.length
    const CHUNK_SIZE = 128 * 1024 // 128KB raw → ~170KB base64 (conservative for WS frame limits)
    const totalChunks = Math.ceil(totalSize / CHUNK_SIZE)

    log.info(`uploading image: size=${totalSize}, chunks=${totalChunks}, md5=${md5}`)

    // Step 1: Init upload
    const initReqId = randomUUID()
    const initResult = await this._wsRequest({
      cmd: 'aibot_upload_media_init',
      headers: { req_id: initReqId },
      body: {
        type: 'image',
        filename: safeFilename,
        total_size: totalSize,
        total_chunks: totalChunks,
        md5,
      },
    }, initReqId)

    log.info(`upload init result:`, JSON.stringify(initResult)?.slice(0, 200))

    const uploadId = (initResult?.body as Record<string, unknown>)?.upload_id as string
    if (!uploadId) {
      log.error('upload init failed — no upload_id:', initResult)
      return null
    }

    // Step 2: Upload chunks — must wait for each chunk response before sending next
    for (let i = 0; i < totalChunks; i++) {
      const start = i * CHUNK_SIZE
      const end = Math.min(start + CHUNK_SIZE, totalSize)
      const chunkBase64 = imgBuf.subarray(start, end).toString('base64')
      const chunkReqId = randomUUID()

      log.info(`uploading chunk ${i + 1}/${totalChunks}, size=${end - start}`)

      const chunkResult = await this._wsRequest({
        cmd: 'aibot_upload_media_chunk',
        headers: { req_id: chunkReqId },
        body: {
          upload_id: uploadId,
          chunk_index: i,
          base64_data: chunkBase64,
        },
      }, chunkReqId)

      log.info(`chunk ${i + 1} result:`, JSON.stringify(chunkResult)?.slice(0, 200))

      if (chunkResult?.errcode !== 0 && chunkResult?.errcode !== undefined) {
        log.error(`upload chunk ${i + 1} failed:`, chunkResult)
        return null
      }
    }

    // Step 3: Finish upload
    const finishReqId = randomUUID()
    const finishResult = await this._wsRequest({
      cmd: 'aibot_upload_media_finish',
      headers: { req_id: finishReqId },
      body: { upload_id: uploadId },
    }, finishReqId)

    log.info(`upload finish result:`, JSON.stringify(finishResult)?.slice(0, 200))

    const mediaId = (finishResult?.body as Record<string, unknown>)?.media_id as string
    if (!mediaId) {
      log.error('upload finish failed:', finishResult)
      return null
    }

    log.info(`image uploaded: media_id=${mediaId}, size=${totalSize}`)
    return mediaId
  }

  /** Upload a file from disk and return media_id */
  private async _uploadMedia(filePath: string, type: 'image' | 'file'): Promise<string | null> {
    const fs = await import('node:fs')
    const path = await import('node:path')

    if (!fs.existsSync(filePath)) {
      log.error(`file not found: ${filePath}`)
      return null
    }

    const imgBuf = fs.readFileSync(filePath)
    const md5 = crypto.createHash('md5').update(imgBuf).digest('hex')
    const totalSize = imgBuf.length
    const filename = path.basename(filePath)
    const CHUNK_SIZE = 128 * 1024
    const totalChunks = Math.ceil(totalSize / CHUNK_SIZE)

    log.info(`uploading ${type}: ${filename}, size=${totalSize}, chunks=${totalChunks}`)

    const initReqId = randomUUID()
    const initResult = await this._wsRequest({
      cmd: 'aibot_upload_media_init',
      headers: { req_id: initReqId },
      body: { type, filename, total_size: totalSize, total_chunks: totalChunks, md5 },
    }, initReqId)

    const uploadId = (initResult?.body as Record<string, unknown>)?.upload_id as string
    if (!uploadId) {
      log.error('upload init failed:', initResult)
      return null
    }

    for (let i = 0; i < totalChunks; i++) {
      const start = i * CHUNK_SIZE
      const end = Math.min(start + CHUNK_SIZE, totalSize)
      const chunkBase64 = imgBuf.subarray(start, end).toString('base64')
      const chunkReqId = randomUUID()

      const chunkResult = await this._wsRequest({
        cmd: 'aibot_upload_media_chunk',
        headers: { req_id: chunkReqId },
        body: { upload_id: uploadId, chunk_index: i, base64_data: chunkBase64 },
      }, chunkReqId)

      if (chunkResult?.errcode !== 0 && chunkResult?.errcode !== undefined) {
        log.error(`upload chunk ${i + 1} failed:`, chunkResult)
        return null
      }
    }

    const finishReqId = randomUUID()
    const finishResult = await this._wsRequest({
      cmd: 'aibot_upload_media_finish',
      headers: { req_id: finishReqId },
      body: { upload_id: uploadId },
    }, finishReqId)

    const mediaId = (finishResult?.body as Record<string, unknown>)?.media_id as string
    if (!mediaId) {
      log.error('upload finish failed:', finishResult)
      return null
    }

    log.info(`${type} uploaded: media_id=${mediaId}, file=${filename}`)
    return mediaId
  }

  /** Send a file from disk to one chat (the chat of the turn that asked for it). */
  private async _sendFileToChat(filePath: string, chatId: string, chatType: number): Promise<{ success: boolean; error?: string }> {
    if (!this._ws || this._ws.readyState !== WebSocket.OPEN) return { success: false, error: 'WebSocket 未连接' }

    const mediaId = await this._uploadMedia(filePath, 'file')
    if (!mediaId) return { success: false, error: '文件上传失败' }

    this._send({
      cmd: 'aibot_send_msg',
      headers: { req_id: randomUUID() },
      body: {
        chatid: chatId,
        chat_type: chatType,
        msgtype: 'file',
        file: { media_id: mediaId },
      },
    })
    log.info(`file sent: ${filePath}, media_id=${mediaId}`)
    return { success: true }
  }

  /**
   * Send a WebSocket message and wait for the response with matching req_id.
   */
  private _wsRequest(data: object, reqId: string, timeoutMs = 15000): Promise<Record<string, unknown> | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._pendingWsRequests.delete(reqId)
        log.error(`ws request timeout: ${reqId}`)
        resolve(null)
      }, timeoutMs)

      this._pendingWsRequests.set(reqId, (resp) => {
        clearTimeout(timer)
        this._pendingWsRequests.delete(reqId)
        resolve(resp)
      })

      this._send(data)
    })
  }

  private _connect(): void {
    if (!this._running) return

    try {
      this._ws = new WebSocket(WS_URL)
    } catch (e) {
      log.error('WebSocket creation error:', e)
      this._scheduleReconnect()
      return
    }

    this._ws.on('open', () => {
      log.info(`[${this._profile.channelKey}] WebSocket connected, subscribing...`)
      this._subscribeReqId = randomUUID()
      this._send({
        cmd: 'aibot_subscribe',
        headers: { req_id: this._subscribeReqId },
        body: {
          bot_id: this._config.bot_id,
          secret: this._config.secret,
        },
      })
    })

    this._ws.on('message', (raw: Buffer | string) => {
      try {
        const data = JSON.parse(raw.toString())
        this._handleFrame(data)
      } catch (e) {
        log.error('failed to parse message:', e)
      }
    })

    this._ws.on('close', (code, reason) => {
      log.info(`WebSocket closed: ${code} ${reason}`)
      this._stopHeartbeat()
      if (this._running) {
        this._status = { status: 'error', error: `连接断开 (${code})` }
        this._scheduleReconnect()
      }
    })

    this._ws.on('error', (err) => {
      log.error('WebSocket error:', err.message)
      this._status = { status: 'error', error: err.message }
    })
  }

  private _scheduleReconnect(): void {
    if (!this._running) return
    if (this._reconnectTimer) return
    log.info(`reconnecting in ${RECONNECT_DELAY_MS / 1000}s...`)
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null
      this._connect()
    }, RECONNECT_DELAY_MS)
  }

  private _startHeartbeat(): void {
    this._stopHeartbeat()
    this._heartbeatTimer = setInterval(() => {
      this._send({ cmd: 'ping', headers: { req_id: randomUUID() } })
    }, HEARTBEAT_INTERVAL_MS)
  }

  private _stopHeartbeat(): void {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer)
      this._heartbeatTimer = null
    }
  }

  private _handleFrame(data: Record<string, unknown>): void {
    const cmd = data.cmd as string | undefined
    const errcode = data.errcode as number | undefined
    const headers = data.headers as Record<string, string> | undefined
    const reqId = headers?.req_id

    // Debug: log all frames when there are pending upload requests
    if (this._pendingWsRequests.size > 0) {
      const summary = JSON.stringify(data).slice(0, 300)
      log.info(`frame (${this._pendingWsRequests.size} pending): ${summary}`)
    }

    // Resolve any pending WebSocket request (upload init/chunk/finish responses)
    if (reqId && this._pendingWsRequests.has(reqId)) {
      log.info(`resolving pending ws request ${reqId.slice(0, 8)}, errcode=${errcode}`)
      this._pendingWsRequests.get(reqId)!(data)
      return
    }

    // Error responses without req_id — resolve the oldest pending request
    if (!reqId && errcode !== undefined && errcode !== 0 && this._pendingWsRequests.size > 0) {
      const [firstKey, firstResolver] = this._pendingWsRequests.entries().next().value!
      log.info(`resolving pending ws request (no req_id, error) ${firstKey.slice(0, 8)}, errcode=${errcode}`)
      this._pendingWsRequests.delete(firstKey)
      firstResolver(data)
      return
    }

    // Subscribe response (ping acks share this shape, so match the subscribe req_id)
    if (reqId && errcode !== undefined && !cmd) {
      // Pings only start after a successful subscribe, so before that any ack is the subscribe reply.
      const isSubscribeReply = reqId === this._subscribeReqId || this._status.status !== 'connected'
      if (!isSubscribeReply) return
      this._subscribeReqId = null
      if (errcode === 0) {
        log.info(`[${this._profile.channelKey}] subscribe success`)
        this._status = { status: 'connected' }
        this._startHeartbeat()
      } else {
        log.error(`[${this._profile.channelKey}] subscribe failed: ${data.errmsg}`)
        this._status = { status: 'error', error: `订阅失败: ${data.errmsg}` }
      }
      return
    }

    switch (cmd) {
      case 'aibot_msg_callback':
        this._onMessage(data).catch(e => log.error('message handler error:', e))
        break
      case 'aibot_event_callback':
        this._onEvent(data).catch(e => log.error('event handler error:', e))
        break
      default:
        // ping response or unknown — ignore
        break
    }
  }

  private async _onEvent(data: Record<string, unknown>): Promise<void> {
    const headers = data.headers as Record<string, string>
    const body = data.body as Record<string, unknown>
    const event = body?.event as Record<string, string> | undefined

    if (event?.eventtype === 'enter_chat') {
      // Reply welcome message
      this._send({
        cmd: 'aibot_respond_welcome_msg',
        headers: { req_id: headers.req_id },
        body: {
          msgtype: 'text',
          text: { content: this._profile.welcomeText() },
        },
      })
    } else if (event?.eventtype === 'disconnected_event') {
      log.info('received disconnected event (new connection replaced this one)')
    }
  }

  private async _onMessage(data: Record<string, unknown>): Promise<void> {
    const headers = data.headers as Record<string, string>
    const body = data.body as Record<string, unknown>
    const reqId = headers?.req_id
    if (!reqId) return

    const userId = (body.from as Record<string, string>)?.userid ?? ''
    if (!userId) return

    const chatType = body.chattype as string // 'single' | 'group'
    const chatId = body.chatid as string | undefined

    // Callback dedup by msgid (WeCom may redeliver on network retries)
    const msgid = typeof body.msgid === 'string' ? body.msgid : ''
    if (msgid) {
      if (this._seenMsgids.has(msgid)) return
      this._seenMsgids.add(msgid)
      if (this._seenMsgids.size > 1000) {
        this._seenMsgids.delete(this._seenMsgids.values().next().value!)
      }
    }

    // Extract text content; file/image payloads are downloaded, decrypted and
    // saved under the conversation workspace so the agent can reference them.
    let text = ''
    const attachments: store.ContentBlock[] = []
    const msgtype = body.msgtype as string
    if (msgtype === 'text') {
      text = ((body.text as Record<string, string>)?.content ?? '').trim()
    } else if (msgtype === 'file') {
      const file = body.file as { url?: string; aeskey?: string } | undefined
      if (!file?.url || !file.aeskey) {
        this._send({
          cmd: 'aibot_respond_msg',
          headers: { req_id: reqId },
          body: { msgtype: 'stream', stream: { id: randomUUID(), finish: true, content: '文件消息缺少下载地址或解密密钥，无法接收' } },
        })
        return
      }
      let saved: { name: string; path: string; size: number }
      try {
        saved = await this._receiveFileMedia(file.url, file.aeskey, msgid, userId)
      } catch (e) {
        log.error('failed to receive file message:', e)
        this._send({
          cmd: 'aibot_respond_msg',
          headers: { req_id: reqId },
          body: { msgtype: 'stream', stream: { id: randomUUID(), finish: true, content: `文件接收失败：${e instanceof Error ? e.message : String(e)}` } },
        })
        return
      }
      attachments.push(userFileBlock({ name: saved.name, path: saved.path, size: saved.size, mime: guessMimeForExtension(saved.name.split('.').pop() ?? 'bin') }))
      text = `（收到文件：${saved.name}，已保存至 ${saved.path}）`
    } else if (msgtype === 'mixed') {
      // Concat text parts; download file/image attachment items instead of dropping them
      const parts: string[] = []
      const items = ((body.mixed as Record<string, unknown>)?.msg_item ?? []) as Array<Record<string, unknown>>
      for (const item of items) {
        const itemType = item.msgtype as string
        if (itemType === 'text') {
          const content = ((item.text as Record<string, string>)?.content ?? '').trim()
          if (content) parts.push(content)
        } else if (itemType === 'file' || itemType === 'image') {
          const media = item[itemType] as { url?: string; aeskey?: string } | undefined
          if (!media?.url || !media.aeskey) continue
          try {
            const saved = await this._receiveFileMedia(media.url, media.aeskey, `${msgid}:${attachments.length}`, userId)
            attachments.push(userFileBlock({ name: saved.name, path: saved.path, size: saved.size, mime: guessMimeForExtension(saved.name.split('.').pop() ?? 'bin') }))
            parts.push(`（${itemType === 'file' ? '收到文件' : '收到图片'}：${saved.name}，已保存至 ${saved.path}）`)
          } catch (e) {
            log.error(`failed to receive ${itemType} in mixed message:`, e)
            parts.push(`（${itemType === 'file' ? '文件' : '图片'}接收失败）`)
          }
        }
      }
      text = parts.join('\n').trim()
    } else {
      // Unsupported message type — inform user
      this._send({
        cmd: 'aibot_respond_msg',
        headers: { req_id: reqId },
        body: { msgtype: 'stream', stream: { id: randomUUID(), finish: true, content: '目前支持文本、图文混排和文件消息，暂不支持该消息类型' } },
      })
      return
    }

    // Strip @mention in group chats
    if (chatType === 'group') {
      text = stripAtMention(text)
    }
    if (!text) return

    const replyOnce = (content: string) => this._send({
      cmd: 'aibot_respond_msg',
      headers: { req_id: reqId },
      body: { msgtype: 'stream', stream: { id: randomUUID(), finish: true, content } },
    })

    const access = this._profile.authorize(userId, text, { chatType })
    const channelKey = this._profile.channelKey
    if (access.kind === 'reply') {
      if (access.ownerPaired && chatType === 'single') {
        this._lastUserId = userId
        this._lastChatType = 1
        try { store.saveChannelNotifyTarget(this._profile.channelKey, userId, { chat_type: '1', user_id: userId }) }
        catch { log.warn('owner paired, but notification target could not be persisted') }
      }
      // A dedicated agent's pairing message replies instead of allowing, but
      // it is still the owner's first contact: record the chat so quick-create
      // can register scheduled tasks for it right after pairing. Main channels
      // keep recording authorized messages only.
      if (this._profile.dedicatedAgentId) {
        store.saveChannelNotifyTarget(channelKey, chatType === 'single' ? userId : (chatId ?? userId), {
          chat_type: chatType === 'single' ? '1' : '2',
          user_id: userId,
        })
      }
      replyOnce(access.text)
      return
    }

    // Cache user info for sendNotification
    this._lastUserId = chatType === 'single' ? userId : (chatId ?? userId)
    this._lastChatType = chatType === 'single' ? 1 : 2
    store.saveChannelNotifyTarget(channelKey, this._lastUserId, {
      chat_type: String(this._lastChatType),
      user_id: userId,
    })

    // Commands take priority over a pending ask_user question, so /new always works.
    const command = parseChannelCommand(text)
    log.info(`[${channelKey}] message from ${userId.slice(0, 4)}…${command ? ` command=${command}` : ''}`)

    if (command === '/help' && this._profile.helpText) {
      replyOnce(this._profile.helpText())
      return
    }

    if (command === '/new' || command === '/stop') {
      const interrupted = this._interruptUser(userId)
      if (command === '/stop') {
        replyOnce(interrupted ? '已停止当前任务。' : '当前没有正在执行的任务。')
        return
      }
      const fresh = store.resetChannelWork(channelKey, userId, '', this._profile.projectId?.() ?? null)
      this._profile.onWorkCreated?.(fresh.id)
      store.markExternalWrite()
      log.info(`[${channelKey}] new conversation ${fresh.id.slice(0, 8)}${interrupted ? ' (previous task stopped)' : ''}`)
      replyOnce(interrupted ? '已停止上一个任务，并开启新对话 ✓' : '已开启新对话 ✓')
      return
    }

    // Check if there's a pending ask_user choice for this user
    const pendingResolver = this._pendingChoiceResolvers.get(userId)
    if (pendingResolver && !command) {
      this._pendingChoiceResolvers.delete(userId)
      pendingResolver(text.trim())
      return
    }

    if (command === '/id') {
      const existing = store.getOrCreateChannelWork(channelKey, userId, '')
      if (existing.created) this._profile.onWorkCreated?.(existing.work.id)
      const shortId = existing.work.id.slice(0, 8)
      this._send({
        cmd: 'aibot_respond_msg',
        headers: { req_id: reqId },
        body: { msgtype: 'stream', stream: { id: randomUUID(), finish: true, content: `当前对话 ID: ${shortId}` } },
      })
      return
    }

    if (command === '/targetid') {
      const targetId = chatType === 'single' ? userId : (chatId ?? userId)
      const targetLabel = chatType === 'group' ? '当前群聊' : '当前单聊'
      this._send({
        cmd: 'aibot_respond_msg',
        headers: { req_id: reqId },
        body: { msgtype: 'stream', stream: { id: randomUUID(), finish: true, content: `${targetLabel} ID：${targetId}\n可在 WeWorker「WeWorker Bot → 任务」中将它授权为定时消息通知目标。` } },
      })
      return
    }

    if (command === '/myid') {
      this._send({
        cmd: 'aibot_respond_msg',
        headers: { req_id: reqId },
        body: { msgtype: 'stream', stream: { id: randomUUID(), finish: true, content: `你的用户 ID：${userId}\n${this._profile.dedicatedAgentId ? CHANNEL_MYID_HINT : WECOM_PAIRING_HINT}` } },
      })
      return
    }

    // Normal message — process with AI
    let settings = getSettings()
    if (!settings.api_key) {
      this._send({
        cmd: 'aibot_respond_msg',
        headers: { req_id: reqId },
        body: { msgtype: 'stream', stream: { id: randomUUID(), finish: true, content: 'WeWorker 尚未配置 API Key，请在设置中配置后重试。' } },
      })
      return
    }

    if (this._activeTurns.has(userId)) {
      replyOnce('⏳ 上一个请求还在处理中。发送 /stop 可停止它，发送 /new 可停止并开启新对话。')
      return
    }
    const { work, created } = store.getOrCreateChannelWork(channelKey, userId, '', this._profile.projectId?.() ?? null)
    settings = resolveWorkModelSettings(work.id, settings)
    const active = chatTurns.start(work.id)
    if (!active) {
      replyOnce('该对话正在执行任务，请等待完成或在 WeWorker 中停止后重试。')
      return
    }
    const abortController = active.controller
    const pendingMessage = { id: randomUUID(), work_id: work.id, role: 'assistant', created_at: new Date().toISOString() }
    let pendingContent: () => store.ContentBlock[] | null = () => []
    const untrack = trackBackgroundChatRun(work.id, pendingMessage.id, 'channel', () => {
      const content = pendingContent()
      return content === null ? null : { ...pendingMessage, content }
    })
    this._activeTurns.set(userId, abortController)
    try {
      if (created) this._profile.onWorkCreated?.(work.id)
      await this._runTurn({ reqId, userId, chatType, chatId, text, settings, mode: access.mode, abortController, work,
        setPending: reader => { pendingContent = reader },
        ...(attachments.length ? { attachments } : {}),
      })
    } finally {
      untrack()
      active.finish()
      if (this._activeTurns.get(userId) === abortController) this._activeTurns.delete(userId)
    }
  }

  /** Abort the user's running turn and drop a pending ask_user question. */
  private _interruptUser(userId: string): boolean {
    this._pendingChoiceResolvers.delete(userId)
    const active = this._activeTurns.get(userId)
    if (!active) return false
    active.abort()
    return true
  }

  /**
   * Download and decrypt a WeCom media payload (file/image callback).
   *
   * Long-connection callbacks carry `url` (valid 5 min) + per-url `aeskey`;
   * the payload is AES-256-CBC encrypted, PKCS#7-padded to a 32-byte multiple,
   * IV = first 16 bytes of the key. Saved under `<work>/received/` so the
   * dedicated agent can access it with its regular file tools.
   */
  private async _receiveFileMedia(url: string, aeskey: string, msgid: string, userId: string): Promise<{ name: string; path: string; size: number }> {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`下载失败（HTTP ${response.status}）`)
    const cipherBuf = Buffer.from(await response.arrayBuffer())

    const key = Buffer.from(aeskey, 'base64')
    if (key.length !== 32) throw new Error('解密密钥长度无效')
    let plain: Buffer
    try {
      const decipher = crypto.createDecipheriv('aes-256-cbc', key, key.subarray(0, 16))
      plain = Buffer.concat([decipher.update(cipherBuf), decipher.final()])
    } catch (e) {
      throw new Error(`解密失败：${e instanceof Error ? e.message : String(e)}`)
    }

    const ext = inferExtension(plain)
    const shortId = crypto.createHash('md5').update(msgid).digest('hex').slice(0, 8)

    const channelKey = this._profile.channelKey
    const { work } = store.getOrCreateChannelWork(channelKey, userId, '', this._profile.projectId?.() ?? null)
    const workspaceDir = store.getWorkspaceDirectoryForWork(work.id)
    if (!workspaceDir) throw new Error('会话工作目录不可用')

    const fs = await import('node:fs')
    const path = await import('node:path')
    const receivedDir = path.join(workspaceDir, 'received')
    fs.mkdirSync(receivedDir, { recursive: true })

    let dest = path.join(receivedDir, `received-${shortId}.${ext}`)
    let i = 1
    while (fs.existsSync(dest)) {
      dest = path.join(receivedDir, `received-${shortId} (${i}).${ext}`)
      i += 1
    }
    fs.writeFileSync(dest, plain)
    log.info(`saved received media: ${dest} (${plain.length} bytes)`)
    return { name: path.basename(dest), path: dest, size: plain.length }
  }

  private async _runTurn(turn: {
    reqId: string
    userId: string
    chatType: string
    chatId: string | undefined
    text: string
    settings: ReturnType<typeof getSettings>
    mode: ChannelPermissionMode
    abortController: AbortController
    work: store.Work
    setPending: (reader: () => store.ContentBlock[] | null) => void
    attachments?: store.ContentBlock[]
  }): Promise<void> {
    const { reqId, userId, chatType, chatId, text, settings } = turn
    const channelKey = this._profile.channelKey
    const { work } = turn
    store.appendMessage(work.id, 'user', [{ type: 'text', text }, ...(turn.attachments ?? [])])
    store.markExternalWrite()

    // Auto-title
    const sourceLabel = this._profile.titleLabel(chatType === 'group' ? 'group' : 'single')
    if (!work.title) {
      store.updateTitle(work.id, `（${sourceLabel}）${generateTitle(text)}`)
      generateTitleWithLLM(text, settings).then(llmTitle => {
        if (llmTitle) {
          store.updateTitle(work.id, `（${sourceLabel}）${llmTitle}`)
          store.markExternalWrite()
        }
      })
    }

    const wm = store.getWorkWithMessages(work.id)!

    // Send initial streaming response
    const streamId = randomUUID()
    this._send({
      cmd: 'aibot_respond_msg',
      headers: { req_id: reqId },
      body: { msgtype: 'stream', stream: { id: streamId, finish: false, content: '正在思考...' } },
    })

    // ── Stream AI chat directly (real-time text delivery to WeCom) ──
    // Instead of runChannelChat (which waits for completion), we iterate
    // streamChat events directly so we can push text to the user as it arrives.
    const assistantContent: store.ContentBlock[] = []
    const toolCallMap = new Map<string, { name: string; args: unknown; thinkMs?: number }>()
    let fullText = ''
    let displayText = ''
    let separateNextModelText = false
    let currentTextChunk = ''
    let assistantPersisted = false
    turn.setPending(() => assistantPersisted ? null : [
      ...assistantContent,
      ...(currentTextChunk ? [{ type: 'text' as const, text: currentTextChunk }] : []),
    ])
    const images: string[] = []
    let lastStreamTime = Date.now()
    const STREAM_INTERVAL_MS = 800 // send text update at most every 800ms

    // Per-turn timing (mirrors server.ts / task-executor.ts so 企微 turns are observable).
    // llm 与 exec 互不重叠：llm + exec === total，缺 tool_call_result 的工具不会计进 llm。
    const turnTiming = createTurnTimingLedger()
    let stepIndex = 0
    const seenToolIds = new Set<string>()

    // Helper: flush accumulated text to WeCom stream
    const flushText = () => {
      if (!displayText) return
      this._send({
        cmd: 'aibot_respond_msg',
        headers: { req_id: reqId },
        body: { msgtype: 'stream', stream: { id: streamId, finish: false, content: displayText } },
      })
      lastStreamTime = Date.now()
    }

    const authTarget = {
      id: chatType === 'single' ? userId : (chatId ?? userId),
      chatType: chatType === 'single' ? 1 as const : 2 as const,
    }
    const authTurn = siteAuthChannelNotifier.registerTurn({
      channelKey,
      sendText: async (message) => {
        displayText += `${displayText ? '\n\n' : ''}${message}`
        separateNextModelText = true
        flushText()
      },
      sendImage: (image) => this.sendImageToTarget(authTarget, image),
    })

    // Set up ask_user handler for channel mode
    const askUserHandler = async (question: string, options: Array<{ label: string; description?: string }>) => {
      const lines = [`${question}`]
      options.forEach((opt, i) => {
        lines.push(`${i + 1}. ${opt.label}${opt.description ? ` — ${opt.description}` : ''}`)
      })
      lines.push('', '回复数字选择，或直接输入你的答案')

      const choiceStreamId = randomUUID()
      this._send({
        cmd: 'aibot_respond_msg',
        headers: { req_id: reqId },
        body: { msgtype: 'stream', stream: { id: choiceStreamId, finish: true, content: lines.join('\n') } },
      })

      return new Promise<string>((resolve) => {
        const signal = turn.abortController.signal
        const finish = (answer: string) => {
          clearTimeout(timer)
          signal.removeEventListener('abort', onAbort)
          if (this._pendingChoiceResolvers.get(userId) === onAnswer) this._pendingChoiceResolvers.delete(userId)
          resolve(answer)
        }
        const onAbort = () => finish('')
        const onAnswer = (answer: string) => {
          const num = parseInt(answer, 10)
          finish(num >= 1 && num <= options.length ? options[num - 1].label : answer)
        }
        const timer = setTimeout(() => finish(options[0]?.label ?? '1'), 3 * 60 * 1000)
        this._pendingChoiceResolvers.set(userId, onAnswer)
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) onAbort()
      })
    }

    const channelPermissionMode = turn.mode
    const styleId = resolveStyleId(work, settings)
    let chatFailure: unknown = null

    // 确定性路由（共享入口见 routed-turn.ts）：纯查询直接由只读工具作答，省掉整轮模型。
    // `qa_only` 回合在共享入口内被跳过（那些回合不注册任何工具）；WeWorker Bot 回合也跳过
    // ——它有自己的站点/技能边界，路由可能换成别的站点作答。
    const screenshotUrl = !this._profile.dedicatedAgentId &&
      wm.messages.at(-1)?.content.every(block => block.type === 'text') ? requestedScreenshot(text) : undefined
    // 渠道与桌面共用 WebCLI 多轮关联：仅在开关打开、非专属 Bot、非访客问答时采集展示，
    // 让「查看第二条」这类追问也能直连详情；专属 Bot 有自己的站点边界，不能接入。
    const turnId = randomUUID()
    const contextualEnabled = settings.webcli_route_enabled === true
      && !this._profile.dedicatedAgentId && !screenshotUrl && channelPermissionMode !== 'qa_only'
      && !turn.attachments?.length
    if (contextualEnabled) beginDesktopTurn(work.id, turnId)
    const directStartTime = Date.now()
    let directHandled = false
    let routed: Awaited<ReturnType<typeof tryRoutedTurn>> | null = null
    try {
      routed = this._profile.dedicatedAgentId || screenshotUrl
        ? null
        : await tryRoutedTurn({
            message: text,
            workId: work.id,
            ...(contextualEnabled ? { turnId, webcliContext: { enabled: true, signal: turn.abortController.signal } } : {}),
            chatStartTime: directStartTime,
            persist: false,
            channelPermissionMode,
            // 追问闸门（闸门①b）需要「本轮之前」的历史。
            history: historyBeforeLastUser(wm.messages),
            log: (m: string) => log.info(m),
          })
      if (routed?.handled) {
        directHandled = true
        const answer = stripChannelActionColumns(routed.text)
        fullText = answer
        displayText = answer
        assistantContent.push({ type: 'text', text: answer })
        // 路由的 timing 自带 routeTool；不再叠加模型计时。
        if (routed.timing) assistantContent.push({ type: 'timing', ...routed.timing })
        log.info(`routed turn — tool=${routed.timing?.routeTool ?? '?'} total=${((routed.timing?.totalMs ?? 0) / 1000).toFixed(2)}s`)
        if (contextualEnabled) discardDesktopTurn(work.id, turnId)
      } else if (contextualEnabled) {
        if (looksLikeContextFollowUp(text)) {
          const quickAnswer: { text?: string; timing?: Record<string, unknown> } = {}
          const quick = await tryContextualQuickReply({
            message: text,
            workId: work.id,
            turnId,
            chatStartTime: directStartTime,
            send: () => {},
            signal: turn.abortController.signal,
            enabledAdapterIds: getEnabledAdapterIdSet(),
            persistAssistantMessage: (_workId, answer, timing) => { quickAnswer.text = answer; quickAnswer.timing = timing },
          }).catch(() => ({ handled: false }))
          if (quick.handled && quickAnswer.text) {
            directHandled = true
            const answer = stripChannelActionColumns(quickAnswer.text)
            fullText = answer
            displayText = answer
            assistantContent.push({ type: 'text', text: answer })
            if (quickAnswer.timing) assistantContent.push({ type: 'timing', ...quickAnswer.timing } as store.ContentBlock)
            log.info(`contextual direct — tool=${String(quickAnswer.timing?.routeTool ?? '?')} total=${((Number(quickAnswer.timing?.totalMs ?? 0)) / 1000).toFixed(2)}s`)
          }
        }
        discardDesktopTurn(work.id, turnId)
        // 未直答的回合交给模型：新回答可能带新的列表，旧展示关联不再可信。
        if (!directHandled) clearDesktopDisplay(work.id)
      }

      const profileOptions = this._profile.chatOptions(userId)
      for await (const event of directHandled || turn.abortController.signal.aborted ? noModelEvents() : screenshotUrl ? screenshotTurn(screenshotUrl, turn.abortController.signal, { mode: channelPermissionMode }) : streamChat(wm.messages, settings, turn.abortController, {
        ...profileOptions,
        directRoute: routed?.directRoute ?? { status: 'skipped', reason: 'dedicated_agent' },
        // send_image_to_user / send_file_to_user answer this chat, not the last bot user.
        userMedia: createChannelUserMedia(images, assistantContent, async (file) => {
          const sent = await this._sendFileToChat(file.path, chatType === 'single' ? userId : (chatId ?? userId), chatType === 'single' ? 1 : 2)
          if (!sent.success) throw new Error(sent.error || '文件发送失败')
          assistantContent.push(userFileBlock(file))
        }),
        streaming: true,
        workId: work.id,
        styleId,
        channelPermissionMode,
        memoryScope: this._profile.memoryScope(userId),
        channelAskUserHandler: askUserHandler,
      })) {
        if (event.type === 'skill_context' && event.skillContext) {
          assistantContent.push(event.skillContext)
        } else if (event.type === 'text_delta' && event.content) {
          fullText += event.content
          if (separateNextModelText) {
            displayText += '\n\n'
            separateNextModelText = false
          }
          displayText += event.content
          currentTextChunk += event.content
          // Flush to WeCom periodically to avoid flooding
          if (Date.now() - lastStreamTime >= STREAM_INTERVAL_MS) {
            flushText()
          }
        } else if (event.type === 'tool_call_start' && event.id) {
          // Save any pending text before the tool call
          if (currentTextChunk.trim()) {
            assistantContent.push({ type: 'text', text: currentTextChunk })
            currentTextChunk = ''
          }
          authTurn.observeToolCall(event.id, event.name, event.args)
          const cleanName = resolveToolDisplayName(event.name ?? '')
          // Dedup + capture think time (streaming emits tool_call_start twice per call)
          const isNew = !seenToolIds.has(event.id)
          let thinkMs: number | undefined
          if (isNew) {
            seenToolIds.add(event.id)
            stepIndex++
            thinkMs = turnTiming.toolStarted(event.id)
          }
          toolCallMap.set(event.id, {
            ...toolCallMap.get(event.id),
            name: cleanName,
            args: event.args,
            ...(thinkMs !== undefined ? { thinkMs } : {}),
          })
          const existing = assistantContent.find(block => block.type === 'tool_use' && block.id === event.id)
          const updated = { type: 'tool_use' as const, id: event.id, name: cleanName, args: event.args ?? {}, status: 'running',
            ...(toolCallMap.get(event.id)?.thinkMs !== undefined ? { thinkMs: toolCallMap.get(event.id)!.thinkMs } : {}),
          }
          if (existing) Object.assign(existing, updated)
          else assistantContent.push(updated)
          // Send tool call hint to user
          flushText()
          this._send({
            cmd: 'aibot_respond_msg',
            headers: { req_id: reqId },
            body: { msgtype: 'stream', stream: { id: streamId, finish: false, content: displayText + `\n🔧 ${cleanName}...` } },
          })
          lastStreamTime = Date.now()
        } else if (event.type === 'tool_call_result' && event.id) {
          const started = toolCallMap.get(event.id)
          const toolDuration = turnTiming.toolSettled(event.id)
          authTurn.finishToolCall(event.id)
          const existing = assistantContent.find(block => block.type === 'tool_use' && block.id === event.id) as Extract<store.ContentBlock, { type: 'tool_use' }> | undefined
          const updated: store.ContentBlock = {
            ...existing, type: 'tool_use', id: event.id,
            name: started?.name ?? existing?.name ?? '', args: started?.args ?? existing?.args ?? {},
            result: event.result ?? '', status: event.isError ? 'failed' : 'done',
            ...(toolDuration !== undefined ? { execMs: toolDuration } : {}),
            ...(started?.thinkMs !== undefined ? { thinkMs: started.thinkMs } : {}),
          }
          if (existing) Object.assign(existing, updated)
          else assistantContent.push(updated)
        } else if (event.type === 'tool_call_image' && event.data) {
          // 只回图片的工具没有 result 事件：同样结算，避免其耗时漏进 llm。
          const imageToolDuration = event.id ? turnTiming.toolObserved(event.id) : undefined
          if (event.id) authTurn.finishToolCall(event.id)
          images.push(event.data)
          if (event.id) {
            const existing = assistantContent.find(block => block.type === 'tool_use' && block.id === event.id) as Extract<store.ContentBlock, { type: 'tool_use' }> | undefined
            if (existing) {
              existing.image = event.data
              existing.status = 'done'
              if (imageToolDuration !== undefined) existing.execMs = imageToolDuration
            } else {
              const started = toolCallMap.get(event.id)
              assistantContent.push({ type: 'tool_use', id: event.id, name: started?.name ?? '', args: started?.args ?? {}, image: event.data, status: 'done', ...(imageToolDuration !== undefined ? { execMs: imageToolDuration } : {}), ...(started?.thinkMs !== undefined ? { thinkMs: started.thinkMs } : {}) })
            }
          }
        } else if (event.type === 'error' && event.content) {
          chatFailure = new Error(event.content)
          break
        } else if (event.type === 'done') {
          break
        }
        if (turn.abortController.signal.aborted) break
      }
    } catch (e) {
      if (!turn.abortController.signal.aborted) {
        log.error('chat error:', e)
        chatFailure = e
      }
    } finally {
      authTurn.close()
    }
    const snapshot = turnTiming.finish()
    for (const block of assistantContent) {
      if (block.type === 'tool_use') {
        block.execMs = turnTiming.toolExecutionMs(block.id) ?? block.execMs
        if (block.status === 'running') block.status = turn.abortController.signal.aborted ? 'cancelled' : chatFailure ? 'failed' : 'done'
      }
    }
    if (turn.abortController.signal.aborted) {
      if (currentTextChunk.trim()) assistantContent.push({ type: 'text', text: currentTextChunk })
      assistantContent.push({ type: 'text', text: '（已停止）' })
      store.appendMessage(work.id, 'assistant', assistantContent)
      assistantPersisted = true
      store.markExternalWrite()
      this._send({
        cmd: 'aibot_respond_msg',
        headers: { req_id: reqId },
        body: { msgtype: 'stream', stream: { id: streamId, finish: true, content: `${displayText ? `${displayText}\n\n` : ''}（已停止）` } },
      })
      return
    }
    if (chatFailure) {
      const e = chatFailure
      const errorText = `处理失败：${e instanceof Error ? e.message : String(e)}`
      if (currentTextChunk.trim()) assistantContent.push({ type: 'text', text: currentTextChunk })
      assistantContent.push({ type: 'error', text: errorText })
      store.appendMessage(work.id, 'assistant', assistantContent)
      assistantPersisted = true
      store.markExternalWrite()
      this._send({
        cmd: 'aibot_respond_msg',
        headers: { req_id: reqId },
        body: { msgtype: 'stream', stream: { id: streamId, finish: true, content: `${displayText ? `${displayText}\n\n` : ''}${errorText}` } },
      })
      return
    }

    // Save any remaining text chunk
    if (currentTextChunk.trim()) {
      const suffix = fullText.slice((assistantContent
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('') + currentTextChunk).length)
      assistantContent.push({ type: 'text', text: currentTextChunk + suffix })
      currentTextChunk = ''
    } else if (fullText) {
      const existingText = assistantContent
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('')
      const suffix = fullText.slice(existingText.length)
      if (suffix) assistantContent.push({ type: 'text', text: suffix })
    }

    // Persist assistant response (tool calls interleaved with text for desktop view)
    if (assistantContent.length > 0) {
      // 路由回合的 timing 已带 routeTool，用它自己的口径；再叠一条模型计时会把来源抹掉。
      if (!directHandled) {
        assistantContent.push({ type: 'timing', totalMs: snapshot.totalMs, llmMs: snapshot.llmMs, execMs: snapshot.execMs, remainingModelMs: turnTiming.remainingModelMs(), steps: stepIndex })
      }
      store.appendMessage(work.id, 'assistant', assistantContent)
      assistantPersisted = true
      store.markExternalWrite()
    }

    // Send final response via stream finish. Login notices are display-only and
    // deliberately excluded from the persisted model response above.
    if (displayText) {
      // For long messages, split and send as stream updates
      const chunks = splitMessage(displayText)
      for (let i = 0; i < chunks.length; i++) {
        const isLast = i === chunks.length - 1 && images.length === 0
        this._send({
          cmd: 'aibot_respond_msg',
          headers: { req_id: reqId },
          body: { msgtype: 'stream', stream: { id: streamId, finish: isLast, content: chunks.slice(0, i + 1).join('') } },
        })
      }
    } else if (images.length === 0) {
      this._send({
        cmd: 'aibot_respond_msg',
        headers: { req_id: reqId },
        body: { msgtype: 'stream', stream: { id: streamId, finish: true, content: CHANNEL_EMPTY_REPLY_FALLBACK } },
      })
    }

    // Send images via upload + aibot_send_msg (stream mode only supports text)
    if (images.length > 0) {
      // Finish the stream first if still open
      if (!displayText) {
        this._send({
          cmd: 'aibot_respond_msg',
          headers: { req_id: reqId },
          body: { msgtype: 'stream', stream: { id: streamId, finish: true, content: '请查看图片 👇' } },
        })
      }
      for (const imgBase64 of images) {
        try {
          const mediaId = await this._uploadImage(imgBase64)
          if (mediaId) {
            this._send({
              cmd: 'aibot_send_msg',
              headers: { req_id: randomUUID() },
              body: {
                chatid: chatType === 'single' ? userId : (chatId ?? userId),
                chat_type: chatType === 'single' ? 1 : 2,
                msgtype: 'image',
                image: { media_id: mediaId },
              },
            })
            log.info(`image sent via media_id=${mediaId}`)
          }
        } catch (e) {
          log.error('image upload/send error:', e)
        }
      }
    }
  }
}
