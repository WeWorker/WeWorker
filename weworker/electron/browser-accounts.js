import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { digest, fail } from './browser-session.js'

const validId = id => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
const invalid = () => fail('HOST_ACCOUNT_UNAVAILABLE', '无法确认当前网站账号，请在网站连接中重新核实。')
const name = number => '账号 ' + number
const empty = () => ({ sequence: 0, selected: '', entries: [] })

function replaceSnapshot(tmp, target) {
  // A scanner can briefly hold either file just after close on Windows.
  // Retry only the same local rename, never the login or upstream request.
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, target)
      return
    } catch (error) {
      const busy = error.code === 'EBUSY' || (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code))
      if (!busy || attempt >= 3) invalid()
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * (2 ** attempt))
    }
  }
}

/** Website connections are local, profile-specific references. Removing a
 * reference retires its partition. No browser data is copied or erased. */
export function websiteAccounts(directory, profile) {
  const target = directory && path.join(directory, 'accounts-' + digest(profile) + '.json')
  let records = new Map()
  if (target && fs.existsSync(target)) {
    try {
      const stat = fs.lstatSync(target)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) invalid()
      const data = JSON.parse(fs.readFileSync(target, 'utf8'))
      if (data.version !== 1 || data.profile !== profile || !Array.isArray(data.records)) invalid()
      for (const [site, record] of data.records) {
        if (typeof site !== 'string' || !site || records.has(site) || !Number.isSafeInteger(record.sequence)
          || record.sequence < 0 || !Array.isArray(record.entries) || record.entries.length > 32
          || (record.declined !== undefined && record.declined !== true)) invalid()
        const seen = new Set()
        for (const item of record.entries) {
          if (!validId(item.id) || seen.has(item.id) || !Number.isSafeInteger(item.number) || item.number < 1
            || item.number > record.sequence || (item.identity && !/^[a-f0-9]{64}$/.test(item.identity))
            || (item.requiresCheck !== undefined && item.requiresCheck !== true)
            || (item.device !== undefined && item.device !== true)
            || (item.manualCheck !== undefined && (item.manualCheck !== true || !item.requiresCheck || !item.identity))
            || (item.temporary !== undefined && (item.temporary !== true || item.identity || item.device === true))) invalid()
          seen.add(item.id)
        }
        if (record.selected !== '' && !seen.has(record.selected)) invalid()
        // A record from before the flag below existed shows a site that was connected and selects nothing. It is read as one the user disconnected, never as one that may sign in by itself once its last account is gone.
        if (record.sequence && !record.selected && record.declined === undefined) record.declined = true
        records.set(site, record)
      }
    } catch { invalid() }
  }
  const read = site => records.get(site) || empty()
  const save = (site, record) => {
    const next = new Map(records).set(site, record)
    if (target) {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
      const tmp = target + '.' + randomUUID()
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, profile, records: [...next] }), { mode: 0o600, flag: 'wx' })
      replaceSnapshot(tmp, target)
    }
    records = next
  }
  const current = site => {
    const { entries, selected } = read(site)
    return entries.find(entry => entry.id === selected)
  }
  // Manual sign-in may replace the cookies even when the user later cancels.
  // Keep the original identity binding, but never reuse an unchecked partition.
  const suspend = (site, id, manualCheck = false) => {
    const record = read(site)
    const entry = record.entries.find(row => row.id === id)
    if (!entry || (entry.requiresCheck && (!entry.manualCheck || manualCheck))) return
    const blocked = { id, number: entry.number, identity: entry.identity, requiresCheck: true,
      ...(entry.device && { device: true }),
      ...(manualCheck ? { manualCheck: true } : {}) }
    save(site, { ...record, entries: record.entries.map(row => row === entry ? blocked : row) })
    // Only the task that initiated an unchanged handoff can restore its own
    // binding. A replacement, recheck or disconnect invalidates this callback.
    return () => {
      const latest = read(site)
      if (latest.selected !== id || !latest.entries.includes(blocked)) invalid()
      save(site, { ...latest, entries: latest.entries.map(row => row === blocked ? entry : row) })
    }
  }
  const select = (site, id, disconnect) => {
    const record = read(site)
    if (!validId(id) || !record.entries.some(row => row.id === id)) invalid()
    // An account the user chooses is no longer a temporary browse.
    const entries = disconnect ? record.entries.filter(entry => entry.id !== id)
      : record.entries.map(entry => entry.id === id && entry.temporary ? { id, number: entry.number } : entry)
    const selected = disconnect ? record.selected === id ? '' : record.selected : id
    const next = { ...record, entries, selected }
    // A site the user left with no account selected keeps that, whatever the
    // host forgets of it later. One an account is chosen for is not left.
    if (selected) delete next.declined
    else if (disconnect) next.declined = true
    save(site, next)
  }
  return {
    // A disconnected site must not silently choose another stored account.
    active(site) {
      const record = read(site)
      if ((record.sequence && !record.selected) || current(site)?.requiresCheck) invalid()
      return record.selected || undefined
    },
    // A site no account was ever connected to. One whose last account was
    // disconnected keeps its sequence and never falls back to another choice.
    unconnected(site) { return !read(site).sequence },
    // A site that was connected and selects nothing now: the user disconnected
    // the selected account, or the host forgot it while others stayed. Unlike
    // one never connected it does not start over on its own; the settings page
    // keeps it, and only the user reconnects it.
    disconnected(site) { const record = read(site); return Boolean(record.sequence) && !record.selected },
    suspend,
    // Opening a built-in site reserves a browser profile, not proof of login.
    // A disconnected or suspended account must never fall back to another ID.
    browse(site, initialId) {
      const record = read(site)
      if (!record.sequence) {
        if (!validId(initialId)) invalid()
        // Until a login is proved in it or the user chooses it, the page is only
        // a temporary browse, not an independent account.
        save(site, { sequence: 1, selected: initialId, entries: [{ id: initialId, number: 1, temporary: true }] })
        return initialId
      }
      const entry = current(site)
      if (!entry || (entry.requiresCheck && !entry.manualCheck)) invalid()
      if (entry.identity) suspend(site, entry.id, true)
      return entry.id
    },
    manualCheck(site) {
      const entry = current(site)
      return entry?.manualCheck ? entry.id : undefined
    },
    isManaged(site, id) {
      return read(site).entries.some(entry => entry.id === id && entry.device === true)
    },
    // Every entry bound to the device authorization of a site, selected or not.
    deviceEntries(site) {
      return read(site).entries.filter(entry => entry.device === true).map(entry => entry.id)
    },
    isTemporary(site, id) {
      return read(site).entries.some(entry => entry.id === id && entry.temporary === true)
    },
    // A login proved in a temporary page makes it an independent account.
    keep(site, id) {
      const record = read(site)
      if (!record.entries.some(entry => entry.id === id && entry.temporary === true)) return
      save(site, { ...record, entries: record.entries.map(entry => entry.id === id ? { id, number: entry.number } : entry) })
    },
    guardManual(site, id) {
      const entry = current(site)
      if (entry?.id === id && entry.identity && !entry.requiresCheck) suspend(site, id, true)
    },
    pending(site) {
      if (read(site).entries.length >= 32) fail('HOST_ACCOUNT_LIMIT', '该网站的账号数量已达上限。')
      return randomUUID()
    },
    verify(site, id, identity, flags = {}) {
      if (!validId(id)) invalid()
      const record = read(site)
      const entry = record.entries.find(row => row.id === id)
      const proof = identity ? digest([profile, site, id, identity]) : undefined
      const device = flags.device === true || entry?.device === true
      if (entry?.identity && entry.identity !== proof) {
        suspend(site, id)
        return false
      }
      if (entry) {
        if (entry.requiresCheck || entry.temporary === true || (!entry.identity && proof)) {
          const verified = { id, number: entry.number, identity: proof, ...(device && { device: true }) }
          save(site, { ...record, entries: record.entries.map(row => row === entry ? verified : row) })
        }
        return true
      }
      if (record.entries.length >= 32) invalid()
      const number = record.sequence + 1
      save(site, { sequence: number, selected: id, entries: [...record.entries, { id, number, identity: proof, ...(device && { device: true }) }] })
      return true
    },
    select(site, id) { select(site, id, false) },
    disconnect(site, id) { select(site, id, true) },
    // Only the host revokes a device-managed entry or a temporary browse. A
    // site without any entry starts over; unrelated accounts and their partitions stay.
    // One the user left with no account selected does not start over when its
    // last entry is forgotten: it stays a site the user disconnected, and only
    // the user connects it again.
    forget(site, id) {
      const record = read(site)
      if (!record.entries.some(entry => entry.id === id && (entry.device === true || entry.temporary === true))) return
      const entries = record.entries.filter(entry => entry.id !== id)
      // Accounts of the site stay. The site is as it was, without the one forgotten and without a selection if that was it.
      if (entries.length) {
        save(site, { ...record, entries, selected: record.selected === id ? '' : record.selected })
        return
      }
      // Nothing is left. The forgotten account was the selected one: the site starts over, as no user disconnected it.
      if (record.selected === id) return save(site, empty())
      // Nothing was selected. One the user disconnected stays that; any other starts over.
      if (record.declined === true) return save(site, { sequence: record.sequence, selected: '', entries: [], declined: true })
      save(site, empty())
    },
    describe(site, state) {
      const record = read(site)
      const selected = current(site)
      return {
        canManageAccounts: true,
        browserProfile: selected?.id,
        accountLabel: selected && name(selected.number),
        disconnected: Boolean(record.sequence) && !record.selected,
        accounts: record.entries.map(entry => ({
          browserProfile: entry.id, accountLabel: name(entry.number), selected: entry.id === selected?.id,
          state: entry.requiresCheck ? 'unknown' : state(entry.id),
        })),
      }
    },
  }
}
