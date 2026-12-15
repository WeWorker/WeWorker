import { expect, test } from 'vitest';
import { desktopScopes } from '../desktop-invocation.js';
import { scopedBrowserUrl } from '../browser-host.js';

function site(host, extra = {}) {
  return { source: 'builtin', manifest: { match: [host], homepage_url: 'http://' + host + '/', ...extra } };
}

test('plain HTTP requires a pinned, selected origin with separate page and helper authority', () => {
  const selected = site('one.example.com', { runtime_allowed_hosts: ['two.example.com', 'api.example.com'] });
  const linked = site('two.example.com', { homepage_url: 'http://two.example.com:8500/login' });
  const { origins, pageHosts } = desktopScopes(selected, [selected, linked],
    ['http://api.example.com', 'http://other.example.com']);
  const permitted = (url, scope) => () => scopedBrowserUrl(url, scope);
  expect(permitted('http://one.example.com/path', pageHosts)).not.toThrow();
  expect(permitted('http://two.example.com:8500/list', origins)).not.toThrow();
  expect(permitted('http://api.example.com/', origins)).not.toThrow();
  for (const url of ['http://two.example.com:8500/', 'http://api.example.com/']) expect(permitted(url, pageHosts)).toThrow();
  for (const url of ['http://one.example.com:8080/', 'http://two.example.com/', 'http://other.example.com/']) {
    expect(permitted(url, origins)).toThrow();
  }
});

test('user replacements, unrelated pages and untrusted homepage strings cannot add HTTP origins', () => {
  const selected = site('one.example.com', { runtime_allowed_hosts: ['two.example.com'] });
  const replacement = { ...site('two.example.com'), source: 'user' };
  expect(desktopScopes(selected, [selected, replacement]).origins).not.toContain('http://two.example.com');
  for (const malicious of ['http://user@one.example.com/', 'http://invalid.example.com/', 'bad-url']) {
    const entry = site('one.example.com', { homepage_url: malicious });
    expect(desktopScopes(entry, [entry]).origins).toEqual(['one.example.com']);
  }
  expect(desktopScopes(replacement, [selected, replacement], ['http://two.example.com']).origins).toEqual(['two.example.com']);
});
