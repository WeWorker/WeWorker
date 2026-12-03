import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { getVisibleSites } from '../utils/site-scenarios.js'

const sites = [
  { id: 'qq-mail', name: 'QQ Mail', description: 'Mailbox', scenarios: [] },
  { id: 'itsm', name: 'ITSM', description: 'Tickets', scenarios: [] },
  {
    id: 'calendar',
    name: 'Calendar',
    description: '',
    scenarios: [{ id: 's1', title: 'Book a room', summary: 'Find a free slot', prompts: [] }],
  },
]

const ids = (list) => list.map((site) => site.id)

describe('getVisibleSites', () => {
  it('shows every site for an empty or blank query', () => {
    assert.deepEqual(ids(getVisibleSites(sites, '', null).visibleSites), ['qq-mail', 'itsm', 'calendar'])
    assert.deepEqual(ids(getVisibleSites(sites, '   ', null).visibleSites), ['qq-mail', 'itsm', 'calendar'])
  })

  it('matches the name, the description and the scenario text, ignoring case', () => {
    assert.deepEqual(ids(getVisibleSites(sites, 'itsm', null).visibleSites), ['itsm'])
    assert.deepEqual(ids(getVisibleSites(sites, 'MAILBOX', null).visibleSites), ['qq-mail'])
    assert.deepEqual(ids(getVisibleSites(sites, 'free slot', null).visibleSites), ['calendar'])
    assert.deepEqual(getVisibleSites(sites, 'nothing like this', null).visibleSites, [])
  })

  it('keeps the expanded site alone while the query still matches it', () => {
    const { focusedSite, visibleSites } = getVisibleSites(sites, 'qq', 'qq-mail')
    assert.equal(focusedSite.id, 'qq-mail')
    assert.deepEqual(ids(visibleSites), ['qq-mail'])
  })

  it('answers a new query with its own matches when the expanded site does not match it', () => {
    const { focusedSite, filtered, visibleSites } = getVisibleSites(sites, 'itsm', 'qq-mail')
    assert.equal(focusedSite, null)
    assert.deepEqual(ids(filtered), ['itsm'])
    assert.deepEqual(ids(visibleSites), ['itsm'])
  })

  it('shows no site, not the expanded one, when nothing matches the new query', () => {
    const { focusedSite, visibleSites } = getVisibleSites(sites, 'zzz', 'qq-mail')
    assert.equal(focusedSite, null)
    assert.deepEqual(visibleSites, [])
  })

  it('ignores an expanded id that is not in the list', () => {
    const { focusedSite, visibleSites } = getVisibleSites(sites, '', 'gone')
    assert.equal(focusedSite, null)
    assert.deepEqual(ids(visibleSites), ['qq-mail', 'itsm', 'calendar'])
  })
})
