import assert from 'node:assert/strict'
import test from 'node:test'
import { readCookies, sessionFetch } from '../browser-session.js'

const url = 'https://example.org/api/records'
const grant = { allowQueryPost: true, write: false, toolId: 'example.org.list', digest: 'a'.repeat(64), origins: ['example.org'] }
const scope = (value, hosts) => {
  const target = new URL(value)
  if (!hosts.includes(target.hostname)) throw Object.assign(Error('Scope denied'), { code: 'HOST_SCOPE_DENIED' })
  return target
}
function fixture(get = async () => [{ name: 'sid', value: 'sample==' }, { name: 'lang', value: 'en' }]) {
  const sites = [], requests = []
  const profile = {
    cookies: { async get(query) { sites.push(query); return get() } },
    async fetch(destination, options) {
      requests.push(destination)
      assert.equal(options.headers.has('cookie'), false)
      assert.equal(options.credentials, 'include')
      assert.equal(options.redirect, 'manual')
      return new Response('{}')
    },
  }
  const invoke = (headers, selected = grant, input = {}, signal = new AbortController().signal) =>
    sessionFetch(profile, { url, headers, ...input }, scope, selected, signal)
  return { sites, requests, invoke }
}
test('built-in background queries may echo a unique subset from this URL, but the session owns the actual header', async () => {
  const { invoke, sites, requests } = fixture()
  await invoke({ Cookie: 'sid=sample==' })
  await invoke({}, grant, { options: { method: 'POST', headers: { cookie: 'lang=en; sid=sample==' } } })
  assert.deepEqual(sites, [{ url }, { url }])
  assert.deepEqual(requests, [url, url])
})

test('other grants, write requests and off-scope URLs cannot trigger a cookie lookup', async () => {
  const { invoke, sites, requests } = fixture()
  for (const patch of [{ allowQueryPost: false }, { allowQueryPost: undefined }, { write: true, writeAuthorized: true },
    { digest: '' }, { toolId: undefined }]) {
    await assert.rejects(invoke({ cookie: 'sid=sample==' }, { ...grant, ...patch }), { code: 'HOST_HEADER_DENIED' })
  }
  await assert.rejects(invoke({ cookie: 'sid=sample==' }, grant, { url: 'https://elsewhere.example/' }), { code: 'HOST_SCOPE_DENIED' })
  assert.deepEqual(sites, [])
  assert.deepEqual(requests, [])
})

test('duplicate, stale, missing or malformed cookies and private header values are rejected before a request', async () => {
  const { invoke, requests } = fixture()
  for (const headers of [
    { Cookie: 'sid=wrong' }, { Cookie: 'sid=sample==; hidden=wrong' }, { cookie: 'sid=sample==; sid=sample==' },
    [['Cookie', 'lang=en'], ['cookie', 'sid=sample==']], { Cookie: 'lang=en', cookie: 'sid=sample==' },
    { cookie: 'invalid' }, { cookie: 'sid=wrong' + '\r\nOther: x' },
    { cookie: 'sid=sample==;' }, { cookie: 'sid=sample==,other=wrong' }, { cookie: 'sid=' + 'a'.repeat(32768) },
    { Authorization: 'Bearer wrong' }, { Cookie2: 'sid=sample==' }, { 'Proxy-Authorization': 'wrong' },
  ]) {
    await assert.rejects(invoke(headers), error => error.code === 'HOST_HEADER_DENIED' && !/wrong|sample==/.test(error.message))
  }
  assert.deepEqual(requests, [])
  for (const get of [
    () => [{ name: 'sid', value: 'sample==' }, { name: 'sid', value: 'sample==' }],
    () => { throw Error('private sample==') },
    () => [],
  ]) {
    const f = fixture(get)
    await assert.rejects(f.invoke({ cookie: 'sid=sample==' }), error =>
      error.code === 'HOST_HEADER_DENIED' && !error.message.includes('sample=='))
    assert.deepEqual(f.requests, [])
  }
})

test('cancellation during session lookup prevents dispatch', async () => {
  const controller = new AbortController()
  const f = fixture(() => { controller.abort(); return [{ name: 'sid', value: 'sample==' }] })
  await assert.rejects(f.invoke({ cookie: 'sid=sample==' }, grant, {}, controller.signal), { name: 'AbortError' })
  assert.deepEqual(f.requests, [])
})

const bound = {
  ...grant, cookieSite: 'portal.example.org', cookieDomains: ['portal.example.org', 'example.org'],
  pageHosts: ['portal.example.org'], origins: ['portal.example.org', 'example.org'],
}
test('legacy domain lookup narrows current URL cookies, including only visible domain cookies from the declared parent', async () => {
  const lookups = []
  const profile = { cookies: { async get(query) {
    lookups.push(query)
    return [
      { domain: 'portal.example.org', name: 'site', value: 'sample', hostOnly: true },
      { domain: '.example.org', name: 'family', value: 'sample', hostOnly: false },
      { domain: '.example.org', name: 'wrong', value: 'sample', hostOnly: true },
      { domain: 'other.example.org', name: 'sibling', value: 'sample', hostOnly: true },
    ]
  } } }
  for (const [domain, expected] of [['portal.example.org', 'site'], ['example.org', 'family']]) {
    const result = await readCookies(profile, { domain }, scope, bound)
    assert.deepEqual(result.cookies.map(row => row.name), [expected])
  }
  const filtered = await readCookies(profile, { domain: 'example.org', names: ['site'] }, scope, bound)
  assert.deepEqual(filtered.cookies, [])
  assert.deepEqual(lookups, Array.from({ length: 3 }, () => ({ url: 'https://portal.example.org/' })))
})

test('domain lookup refuses undeclared parents, sibling hosts, mixed inputs and untrusted tasks', async () => {
  let calls = 0
  const profile = { cookies: { async get() { calls++; return [] } } }
  const denied = { code: 'HOST_SCOPE_DENIED' }
  for (const domain of ['other.example.org', 'org', '.example.org', 'example.org:80', 'https://example.org', 1]) {
    await assert.rejects(readCookies(profile, { domain }, scope, bound), denied)
  }
  for (const patch of [
    { cookieDomains: [] }, { cookieSite: 'other.example.org' }, { origins: ['portal.example.org'] },
    { write: true, writeAuthorized: true }, { allowQueryPost: false }, { digest: 'invalid' },
    { homepageUrl: 'https://unrelated.example.org/' }, { pageHosts: ['*.example.org'] },
  ]) {
    await assert.rejects(readCookies(profile, { domain: 'example.org' }, scope, { ...bound, ...patch }), denied)
  }
  await assert.rejects(readCookies(profile, { url, domain: 'example.org' }, scope, bound), denied)
  assert.equal(calls, 0)
})
