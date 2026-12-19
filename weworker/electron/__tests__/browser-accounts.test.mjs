import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { websiteAccounts } from '../browser-accounts.js'
import { sanitizeSiteAuthRequest } from '../site-auth-ipc.js'

const site = 'example.com'
const denied = { code: 'HOST_ACCOUNT_UNAVAILABLE' }

test('a brief file lock retries the same account snapshot and a lasting lock never switches identity', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'account-lock-'))
  const accounts = websiteAccounts(root, 'public')
  const first = accounts.pending(site)
  const second = accounts.pending(site)
  accounts.verify(site, first)
  accounts.verify(site, second)
  const rename = fs.renameSync
  const moved = []
  let locked = 2
  t.mock.method(fs, 'renameSync', (src, dest) => {
    moved.push(src)
    if (locked-- > 0) throw Object.assign(new Error('fixture busy'), { code: 'EBUSY' })
    return rename(src, dest)
  })
  accounts.select(site, first)
  assert.equal(moved.length, 3)
  assert.equal(new Set(moved).size, 1)
  assert.equal(websiteAccounts(root, 'public').active(site), first)
  locked = Infinity
  assert.throws(() => accounts.select(site, second), denied)
  assert.ok(moved.length <= 7)
  assert.equal(accounts.active(site), first)
  assert.equal(websiteAccounts(root, 'public').active(site), first)
})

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
  assert.throws(() => reopened.active(site), denied)
  assert.equal(reopened.verify(site, first, 'fixture'), true)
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

test('interrupted login and a different identity keep the partition blocked across restart and reselection', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-recheck-'))
  const store = websiteAccounts(directory, 'public')
  const id = store.pending(site)
  assert.equal(store.verify(site, id, 'original'), true)
  store.suspend(site, id)
  const reopened = websiteAccounts(directory, 'public')
  assert.throws(() => reopened.active(site), denied)
  reopened.select(site, id)
  assert.throws(() => reopened.active(site), denied)
  assert.equal(reopened.describe(site, () => 'logged_in').accounts[0].state, 'unknown')
  assert.equal(reopened.verify(site, id, 'other'), false)
  assert.equal(reopened.verify(site, id), false)
  assert.throws(() => reopened.active(site), denied)
  assert.equal(reopened.verify(site, id, 'original'), true)
  assert.equal(websiteAccounts(directory, 'public').active(site), id)
  assert.equal(reopened.verify(site, id, 'other'), false)
  assert.throws(() => websiteAccounts(directory, 'public').active(site), denied)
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

test('a device-managed entry keeps its verified identity across restart and only the host forgets it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-managed-'))
  const accounts = websiteAccounts(root, 'public')
  const id = accounts.pending(site)
  assert.equal(accounts.isManaged(site, id), false)
  assert.equal(accounts.verify(site, id, 'subject', { device: true }), true)
  assert.equal(accounts.isManaged(site, id), true)
  assert.equal(accounts.active(site), id)
  // A different subject pauses reuse; the bound identity is never replaced.
  assert.equal(accounts.verify(site, id, 'other', { device: true }), false)
  assert.throws(() => accounts.active(site), denied)
  assert.equal(accounts.isManaged(site, id), true)
  const reopened = websiteAccounts(root, 'public')
  assert.throws(() => reopened.active(site), denied)
  assert.equal(reopened.isManaged(site, id), true)
  assert.equal(reopened.verify(site, id, 'subject', { device: true }), true)
  assert.equal(reopened.active(site), id)
  // Ordinary entries are never forgotten; an unrelated account stays.
  const other = reopened.pending(site)
  assert.equal(reopened.verify(site, other, 'manual'), true)
  assert.equal(reopened.isManaged(site, other), false)
  reopened.forget(site, other)
  reopened.forget('other.example.com', id)
  assert.equal(reopened.describe(site, () => 'unknown').accounts.length, 2)
  reopened.select(site, id)
  reopened.forget(site, id)
  assert.throws(() => reopened.active(site), denied)
  reopened.select(site, other)
  assert.equal(reopened.active(site), other)
  assert.equal(reopened.describe(site, () => 'unknown').accounts.length, 1)
  reopened.disconnect(site, other)
  assert.throws(() => websiteAccounts(root, 'public').active(site), denied)
  // Forgetting the last managed entry lets the site start over.
  const fresh = websiteAccounts(root, 'public')
  const again = fresh.pending(site)
  assert.equal(fresh.verify(site, again, 'subject', { device: true }), true)
  fresh.forget(site, again)
  assert.equal(websiteAccounts(root, 'public').active(site), undefined)
  const [name] = fs.readdirSync(root)
  const file = path.join(root, name)
  assert.equal(fs.readFileSync(file, 'utf8').includes('subject'), false)
  fs.writeFileSync(file, JSON.stringify({ version: 1, profile: 'public', records: [[site, { sequence: 1, selected: id,
    entries: [{ id, number: 1, identity: 'a'.repeat(64), device: 'yes' }] }]] }))
  assert.throws(() => websiteAccounts(root, 'public'), denied)
})

test('a temporary anonymous browse yields to the host; a chosen or verified one is an independent account', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-temporary-'))
  const accounts = websiteAccounts(root, 'public')
  // The first drawer page of a site is a temporary browse, not an account.
  const page = accounts.browse(site, accounts.pending(site))
  assert.equal(accounts.isTemporary(site, page), true)
  assert.equal(accounts.active(site), page)
  assert.equal(websiteAccounts(root, 'public').isTemporary(site, page), true)
  // The user chooses it, or a login is proved in it: an independent account.
  const chosen = accounts.browse('chosen.example.org', accounts.pending('chosen.example.org'))
  accounts.select('chosen.example.org', chosen)
  assert.equal(accounts.isTemporary('chosen.example.org', chosen), false)
  const proved = accounts.browse('proved.example.org', accounts.pending('proved.example.org'))
  accounts.verify('proved.example.org', proved)
  assert.equal(accounts.isTemporary('proved.example.org', proved), false)
  // Only the host drops a temporary browse. An independent account is never forgotten.
  accounts.forget(site, page)
  assert.equal(accounts.describe(site, () => 'unknown').accounts.length, 0)
  assert.equal(accounts.active(site), undefined)
  accounts.forget('chosen.example.org', chosen)
  assert.equal(accounts.describe('chosen.example.org', () => 'unknown').accounts.length, 1)
  // A temporary browse carries neither an identity nor a device binding.
  const [name] = fs.readdirSync(root)
  const file = path.join(root, name)
  for (const entry of [{ id: page, number: 1, temporary: true, identity: 'a'.repeat(64) },
    { id: page, number: 1, temporary: true, device: true }, { id: page, number: 1, temporary: 'yes' }]) {
    fs.writeFileSync(file, JSON.stringify({ version: 1, profile: 'public', records: [[site, { sequence: 1, selected: page, entries: [entry] }]] }))
    assert.throws(() => websiteAccounts(root, 'public'), denied)
  }
})

test('the device bindings of a site are every managed entry, selected or not', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-device-entries-'))
  const accounts = websiteAccounts(root, 'public')
  const first = accounts.pending(site), own = accounts.pending(site), second = accounts.pending(site)
  accounts.verify(site, first, 'subject', { device: true })
  accounts.verify(site, own, 'manual')
  accounts.verify(site, second, 'subject', { device: true })
  accounts.select(site, own)
  assert.equal(accounts.active(site), own)
  assert.deepEqual(accounts.deviceEntries(site), [first, second])
  assert.deepEqual(accounts.deviceEntries('other.example.com'), [])
  // A confirmed logout ends both, and only them.
  for (const id of accounts.deviceEntries(site)) accounts.forget(site, id)
  assert.deepEqual(accounts.describe(site, () => 'unknown').accounts.map(row => row.browserProfile), [own])
  assert.equal(accounts.active(site), own)
  assert.deepEqual(accounts.deviceEntries(site), [])
})

test('a record from before the disconnect was flagged reads as a site the user disconnected and stays that when the host forgets the managed account it kept; a site never connected, one with an account selected and one only the host cleared do not', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-older-record-'))
  // The record of one site as stored, changed by `edit` and written back.
  const stored = (name, edit) => {
    const [file] = fs.readdirSync(root)
    const target = path.join(root, file)
    const data = JSON.parse(fs.readFileSync(target, 'utf8'))
    edit(data.records.find(([site]) => site === name)[1])
    fs.writeFileSync(target, JSON.stringify(data))
  }
  const accounts = websiteAccounts(root, 'public')
  const managed = accounts.pending(site), own = accounts.pending(site)
  accounts.verify(site, managed, 'subject', { device: true })
  accounts.verify(site, own, 'manual')
  // The user disconnected the selected independent account; the managed one the site keeps is not selected.
  accounts.select(site, own)
  accounts.disconnect(site, own)
  // As an earlier version stored it: with nothing that says the user disconnected the site.
  stored(site, record => { assert.equal(record.selected, ''); delete record.declined })
  const state = () => 'unknown'
  const older = websiteAccounts(root, 'public')
  assert.deepEqual([older.describe(site, state).disconnected, older.unconnected(site), older.deviceEntries(site)], [true, false, [managed]])
  assert.throws(() => older.active(site), denied)
  // The host forgets the managed account the site kept, as a revocation does: the site stays one the user disconnected.
  older.forget(site, managed)
  const again = websiteAccounts(root, 'public')
  assert.deepEqual([again.describe(site, state).disconnected, again.unconnected(site)], [true, false])
  assert.throws(() => again.active(site), denied)
  // A site no account was ever connected to.
  assert.deepEqual([again.describe('never.example', state).disconnected, again.unconnected('never.example')], [false, true])
  // A site with an account selected.
  const chosen = again.pending('chosen.example')
  assert.equal(again.verify('chosen.example', chosen, 'subject', { device: true }), true)
  const selected = websiteAccounts(root, 'public')
  assert.deepEqual([selected.describe('chosen.example', state).disconnected, selected.active('chosen.example')], [false, chosen])
  // A site the user never disconnected, whose selected account the host alone clears: it starts over, as before.
  selected.forget('chosen.example', chosen)
  const cleared = websiteAccounts(root, 'public')
  assert.deepEqual([cleared.describe('chosen.example', state).disconnected, cleared.unconnected('chosen.example')], [false, true])
})
