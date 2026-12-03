import { createHmac, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const MAX_REQUEST_BYTES = 50 * 1024 * 1024
const REQUEST_LIFETIME_MS = 10 * 60 * 1000
const FILE_NAME = /^[a-f0-9]{64}\.json(?:\.[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.claim)?$/
const REFERENCE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

async function unlinkIfPresent(file) {
  try { await fs.unlink(file) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

export function createChatRequestStorage(token, root = path.join(os.homedir(), '.weworker', 'chat-requests')) {
  let lastCleanupAt = -Infinity

  // Bind each unguessable reference to the conversation and this desktop's auth token.
  function location(workId, reference) {
    if (!token || typeof workId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(workId)
      || typeof reference !== 'string' || !REFERENCE.test(reference)) throw new Error('消息引用无效')
    return path.join(root, createHmac('sha256', token).update(`${workId}:${reference}`).digest('hex') + '.json')
  }

  async function cleanup() {
    const now = Date.now()
    if (now - lastCleanupAt < REQUEST_LIFETIME_MS) return
    lastCleanupAt = now
    try {
      for (const entry of await fs.readdir(root, { withFileTypes: true })) {
        if (!entry.isFile() || !FILE_NAME.test(entry.name)) continue
        const file = path.join(root, entry.name)
        try {
          if (now - (await fs.lstat(file)).mtimeMs > REQUEST_LIFETIME_MS) await unlinkIfPresent(file)
        } catch { /* A stale file can be retried on the next cleanup. */ }
      }
    } catch { /* Cleanup is best effort. */ }
  }

  return {
    async stage(workId, body) {
      const reference = randomUUID()
      const file = location(workId, reference)
      if (typeof body !== 'string' || Buffer.byteLength(body, 'utf8') > MAX_REQUEST_BYTES) {
        throw new Error('消息过大，请拆分后发送')
      }
      try {
        await fs.mkdir(root, { recursive: true, mode: 0o700 })
        await cleanup()
        await fs.writeFile(file, body, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      } catch (error) {
        if (error.code !== 'EEXIST') await unlinkIfPresent(file).catch(() => {})
        throw new Error('无法暂存待发送消息，请重试')
      }
      return reference
    },
    async consume(workId, reference) {
      const file = location(workId, reference)
      const stat = await fs.lstat(file)
      if (!stat.isFile() || stat.size > MAX_REQUEST_BYTES || Date.now() - stat.mtimeMs > REQUEST_LIFETIME_MS) {
        throw new Error('消息引用已失效')
      }
      // An exclusive claim prevents two simultaneous retries from both sending the same request.
      const claim = `${file}.${randomUUID()}.claim`
      await fs.rename(file, claim)
      try {
        const raw = await fs.readFile(claim, 'utf8')
        const body = JSON.parse(raw)
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('消息格式无效')
        return body
      } finally {
        await unlinkIfPresent(claim)
      }
    },
    release(workId, reference) {
      return unlinkIfPresent(location(workId, reference))
    },
    cleanup,
  }
}
