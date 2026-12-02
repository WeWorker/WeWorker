import assert from 'node:assert/strict'
import test from 'node:test'
import { readBackendJson } from '../api/http.js'
import { fetchProviderModels } from '../api/provider-models.js'
import { checkExplorationModel, getExplorationSessionModel } from '../api/website-exploration-api.js'

for (const [name, call] of [
  ['provider catalog', () => fetchProviderModels({ provider: 'fixture' })],
  ['exploration check', () => checkExplorationModel(true)],
  ['exploration session model', () => getExplorationSessionModel('fixture')],
]) {
  test(`${name} rejects a gateway page without exposing its body or a JSON syntax error`, async t => {
    const originalWindow = globalThis.window
    globalThis.window = {}
    t.after(() => { if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow })
    t.mock.method(globalThis, 'fetch', async () => new Response('<html>fixture gateway</html>', { status: 502 }))
    await assert.rejects(call, error => {
      assert.equal(error.status, 502)
      assert.equal(error.code, 'INVALID_JSON')
      assert.match(error.message, /HTTP 502/)
      assert.doesNotMatch(error.message, /fixture gateway|<html>|Unexpected token/i)
      return true
    })
  })
}

test('non-OK JSON preserves backend business messages, codes and structured detail', async () => {
  const detail = { message: '模型配置已改变，请重新检测', revision: 3 }
  for (const [body, message, code] of [
    [{ detail: detail.message }, detail.message, 'HTTP_ERROR'],
    [{ detail, code: 'STALE' }, detail.message, 'STALE'],
    [{ error: { message: '配置不存在', code: 'NOT_FOUND' } }, '配置不存在', 'NOT_FOUND'],
    [{ message: '不可用' }, '不可用', 'HTTP_ERROR'],
    [{ ok: true }, '请求失败（HTTP 409）', 'HTTP_ERROR'],
  ]) {
    await assert.rejects(readBackendJson(Response.json(body, { status: 409 })), {
      message, status: 409, code, detail: body.detail,
    })
  }
})

test('successful HTTP checks keep negative probe results; invalid or empty success bodies reject', async () => {
  const probe = { ok: false, detail: '模型不可用', elapsed_ms: 30 }
  assert.deepEqual(await readBackendJson(Response.json(probe)), probe)
  for (const body of ['<html>login</html>', '{', '']) {
    await assert.rejects(readBackendJson(new Response(body)), { status: 200, code: 'INVALID_JSON' })
  }
})

test('cancellation while reading the response is not reported as malformed JSON', async () => {
  const abort = new DOMException('Cancelled', 'AbortError')
  const response = new Response(new ReadableStream({ start(controller) { controller.error(abort) } }))
  await assert.rejects(readBackendJson(response), error => error === abort)
})
