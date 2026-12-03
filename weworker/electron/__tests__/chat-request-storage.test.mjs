import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createChatRequestStorage } from '../chat-request-storage.js'

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ww-chat-request-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return { root, storage: createChatRequestStorage('fixture-token', root) }
}

test('shares the complete staged message across processes and consumes it once', async t => {
  const { root, storage } = await fixture(t)
  const body = { message: '\u793a'.repeat(38129), modelMessage: 'model prompt', attachments: [{ name: 'sample.txt' }] }
  const ref = await storage.stage('work-one', JSON.stringify(body))
  const backend = createChatRequestStorage('fixture-token', root)
  await assert.rejects(backend.consume('work-two', ref))
  await assert.rejects(createChatRequestStorage('other-token', root).consume('work-one', ref))
  const attempts = await Promise.allSettled([backend.consume('work-one', ref), storage.consume('work-one', ref)])
  const consumed = attempts.filter(x => x.status === 'fulfilled')
  assert.equal(consumed.length, 1)
  assert.deepEqual(consumed[0].value, body)
  await storage.release('work-one', ref)
  assert.deepEqual(await fs.readdir(root), [])
})

test('rejects invalid identifiers and removes abandoned requests after expiry', async t => {
  const { root, storage } = await fixture(t)
  await assert.rejects(storage.stage('../other', '{}'))
  await assert.rejects(storage.consume('work-one', '../other'))
  const ref = await storage.stage('work-one', '{}')
  const [name] = await fs.readdir(root)
  const pending = path.join(root, name)
  const abandoned = `${pending}.${randomUUID()}.claim`
  await fs.copyFile(pending, abandoned)
  const expired = new Date(Date.now() - 11 * 60 * 1000)
  await Promise.all([fs.utimes(pending, expired, expired), fs.utimes(abandoned, expired, expired)])
  await assert.rejects(storage.consume('work-one', ref))
  await createChatRequestStorage('next-desktop-token', root).cleanup()
  assert.deepEqual(await fs.readdir(root), [])
})
