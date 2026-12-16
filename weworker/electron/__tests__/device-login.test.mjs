import test from 'node:test'
import assert from 'node:assert/strict'
import { deviceLogin } from '../device-login.js'

function fixture(state = 'none', response = 1) {
  const calls = []
  const dialog = { showMessageBox: async () => { calls.push('prompt'); return { response } } }
  const driver = {
    status: async () => state,
    async fingerprint() { calls.push('fingerprint'); return '0123456789abcdef' },
    async authorize() { calls.push('consent'); state = 'active' },
    rule: site => site.name === 'example.org' ? {} : null,
    async open() { calls.push('ticket'); return async () => 'verified' },
  }
  const device = deviceLogin(driver, dialog)
  const bind = (changes = {}, current = () => true) => device.bind({ name: 'example.org' },
    { runner: 'background', write: false, ...changes }, new AbortController().signal, current)
  return { calls, device, bind, driver }
}

test('passive status has no side effects, concurrent first use shares one consent, later reads reuse it', async () => {
  const { calls, device, bind } = fixture()
  assert.deepEqual(await device.status(), { state: 'none' })
  assert.deepEqual(calls, [])
  const readers = await Promise.all([bind(), bind()])
  assert.equal(await readers[0](), 'verified')
  assert.equal(await (await bind())(), 'verified')
  assert.deepEqual(calls, ['fingerprint', 'prompt', 'consent', 'ticket', 'ticket', 'ticket'])
})
test('writes, providers and pages do not enter the device flow', async () => {
  const { calls, bind } = fixture()
  for (const input of [{ write: true }, { runner: 'provider' }, { runner: 'page' }]) assert.equal(await bind(input), undefined)
  assert.deepEqual(calls, [])
})
test('refusal and account changes cannot resume a read', async () => {
  const denied = fixture('expired', 0)
  await assert.rejects(denied.bind(), { code: 'HOST_DEVICE_CANCELLED' })
  assert.deepEqual(denied.calls, ['fingerprint', 'prompt'])
  const { bind, device } = fixture('active')
  let current = true
  const read = await bind({}, () => current)
  current = false
  await assert.rejects(read(), { code: 'HOST_BINDING_CHANGED' })
  const second = await bind()
  device.cancel()
  await assert.rejects(second(), { code: 'HOST_BINDING_CHANGED' })
})
test('revoked or disabled devices, unavailable network and missing tools never prompt', async () => {
  for (const state of ['revoked', 'disabled', 'missing', 'update', 'unavailable']) {
    const { calls, bind } = fixture(state)
    await assert.rejects(bind(), { code: ['revoked', 'disabled'].includes(state) ? 'HOST_DEVICE_REVOKED' : 'HOST_DEVICE_UNAVAILABLE' })
    assert.deepEqual(calls, [])
  }
})
test('cancelling a pending authorization blocks dispatch even if the driver later reports success', async () => {
  const { device, driver, bind, calls } = fixture()
  driver.authorize = async () => device.cancel()
  await assert.rejects(bind())
  assert.equal(calls.includes('ticket'), false)
})
