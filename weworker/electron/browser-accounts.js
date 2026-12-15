import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { digest, fail } from './browser-session.js'

const validId = id => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
const invalid = () => fail('HOST_ACCOUNT_UNAVAILABLE', '无法确认当前网站账号，请在网站连接中重新核实。')
const name = number => '账号 ' + number
const empty = () => ({ sequence: 0, selected: '', entries: [] })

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
          || record.sequence < 0 || !Array.isArray(record.entries) || record.entries.length > 32) invalid()
        const seen = new Set()
        for (const item of record.entries) {
          if (!validId(item.id) || seen.has(item.id) || !Number.isSafeInteger(item.number) || item.number < 1
            || item.number > record.sequence || (item.identity && !/^[a-f0-9]{64}$/.test(item.identity))) invalid()
          seen.add(item.id)
        }
        if (record.selected !== '' && !seen.has(record.selected)) invalid()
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
      fs.renameSync(tmp, target)
    }
    records = next
  }
  const current = site => {
    const { entries, selected } = read(site)
    return entries.find(entry => entry.id === selected)
  }
  const select = (site, id, disconnect) => {
    const record = read(site)
    if (!validId(id) || !record.entries.some(row => row.id === id)) invalid()
    const entries = disconnect ? record.entries.filter(entry => entry.id !== id) : record.entries
    const selected = disconnect ? record.selected === id ? '' : record.selected : id
    save(site, { ...record, entries, selected })
  }
  return {
    // A disconnected site must not silently choose another stored account.
    active(site) {
      const record = read(site)
      if (record.sequence && !record.selected) invalid()
      return record.selected || undefined
    },
    pending(site) {
      if (read(site).entries.length >= 32) fail('HOST_ACCOUNT_LIMIT', '该网站的账号数量已达上限。')
      return randomUUID()
    },
    verify(site, id, identity) {
      if (!validId(id)) invalid()
      const record = read(site)
      const entry = record.entries.find(row => row.id === id)
      const proof = identity ? digest([profile, site, id, identity]) : undefined
      if (entry?.identity && entry.identity !== proof) return false
      if (entry) {
        if (!entry.identity && proof) save(site, { ...record, entries: record.entries.map(row => row.id === id ? { ...row, identity: proof } : row) })
        return true
      }
      if (record.entries.length >= 32) invalid()
      const number = record.sequence + 1
      save(site, { sequence: number, selected: id, entries: [...record.entries, { id, number, identity: proof }] })
      return true
    },
    select(site, id) { select(site, id, false) },
    disconnect(site, id) { select(site, id, true) },
    describe(site, state) {
      const selected = current(site)
      return {
        canManageAccounts: true,
        browserProfile: selected?.id,
        accountLabel: selected && name(selected.number),
        accounts: read(site).entries.map(entry => ({
          browserProfile: entry.id, accountLabel: name(entry.number), selected: entry.id === selected?.id,
          state: state(entry.id),
        })),
      }
    },
  }
}
