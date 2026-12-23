import test from 'node:test'
import assert from 'node:assert/strict'
import { defaultUrlTransform } from 'react-markdown'
import { chatActionFromHref, chatActionUrlTransform } from '../utils/chat-action-links.js'

const valid = `weworker-action://send?text=${encodeURIComponent('查看条目 24122689 的详情')}`

test('parses only the fixed send action shape', () => {
  assert.deepEqual(chatActionFromHref(valid), { type: 'send', text: '查看条目 24122689 的详情' })
  for (const href of [
    '',
    'https://example.com/',
    'javascript:alert(1)',
    'weworker-action://open?text=example',
    'weworker-action://send?text=',
    'weworker-action://send',
    'weworker-action://send?text=%20%20',
    `weworker-action://send?text=${'x'.repeat(2001)}`,
  ]) {
    assert.equal(chatActionFromHref(href), null, String(href).slice(0, 60))
  }
})

test('url transform keeps action links and delegates everything else to react-markdown defaults', () => {
  assert.equal(chatActionUrlTransform(valid, defaultUrlTransform), valid)
  assert.equal(chatActionUrlTransform('https://example.com/docs', defaultUrlTransform), 'https://example.com/docs')
  assert.equal(chatActionUrlTransform('javascript:alert(1)', defaultUrlTransform), '')
  assert.equal(chatActionUrlTransform('weworker-action://send?text=', defaultUrlTransform), '')
})
