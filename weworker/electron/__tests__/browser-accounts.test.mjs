import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { websiteAccounts } from '../browser-accounts.js'
import { sanitizeSiteAuthRequest } from '../site-auth-ipc.js'

const site = 'example.com'
const denied = { code: 'HOST_ACCOUNT_UNAVAILABLE' }

test('only verified website partitions can be selected, and retired ones never silently return', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-accounts-'))
  const accounts = websiteAccounts(root, 'public')
  const first = accounts.pending(site)
  const second = accounts.pending(site)
  const state = id => id === second ? 'logged_in' : 'unknown'
  assert.equal(accounts.describe(site, state).accounts.length, 0)
  assert.throws(() => accounts.select(site, first), denied)
  assert.equal(accounts.verify(site, first, 'fixture'), true)
  assert.equal(accounts.verify(site, first, 'another'), false)
  assert.equal(accounts.verify(site, first), false)
  assert.equal(accounts.verify(site, second), true)
  const reopened = websiteAccounts(root, 'public')
  assert.equal(reopened.active(site), second)
  assert.equal(websiteAccounts(root, 'test').active(site), undefined)
  assert.equal(reopened.describe(site, state).accountLabel, '账号 2')
  assert.throws(() => reopened.select('other.example.com', first), denied)
  reopened.select(site, first)
  assert.equal(reopened.active(site), first)
  reopened.disconnect(site, first)
  assert.throws(() => reopened.active(site), denied)
  assert.throws(() => reopened.select(site, first), denied)
  reopened.select(site, second)
  reopened.disconnect(site, second)
  assert.equal(reopened.describe(site, state).accounts.length, 0)
  assert.throws(() => websiteAccounts(root, 'public').active(site), denied)
  const [name] = fs.readdirSync(root)
  const file = path.join(root, name)
  assert.equal(fs.readFileSync(file, 'utf8').includes('fixture'), false)
  fs.writeFileSync(file, '{}')
  assert.throws(() => websiteAccounts(root, 'public'), denied)
})

test('site account IPC forwards only the opaque selection and site', () => {
  const browserProfile = websiteAccounts(undefined, 'public').pending(site)
  for (const action of ['select_account', 'disconnect']) {
    assert.deepEqual(sanitizeSiteAuthRequest(action, { site, browserProfile, url: 'https://example.com/' }),
      { action, extra: { site, browserProfile } })
    assert.throws(() => sanitizeSiteAuthRequest(action, { site }), /Invalid/)
    assert.throws(() => sanitizeSiteAuthRequest(action, { site, browserProfile: '../' }), /Invalid/)
  }
  assert.deepEqual(sanitizeSiteAuthRequest('add_account', { site }), { action: 'add_account', extra: { site } })
  assert.throws(() => sanitizeSiteAuthRequest('add_account', { site, browserProfile }), /Invalid/)
  assert.deepEqual(sanitizeSiteAuthRequest('login', { site, contextId: browserProfile }).extra.browserProfile, browserProfile)
})
