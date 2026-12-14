import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { JSDOM } from 'jsdom'
import { isShellLanguage, remarkChatMarkdown } from '../utils/chat-markdown.js'
import { remarkCodeFilenames } from '../utils/code-block.js'

function render(markdown) {
  const html = renderToStaticMarkup(React.createElement(ReactMarkdown, {
    remarkPlugins: [remarkGfm, remarkCodeFilenames, remarkChatMarkdown],
  }, markdown))
  return new JSDOM(html).window.document
}

test('distinguishes inline code by meaning and preserves its literal text', () => {
  const examples = [
    ['C:\\Users\\example\\My Files', 'path'],
    ['\\\\server\\share\\draft.txt', 'path'],
    ['./draft.txt', 'path'],
    ['/home/example/report.md', 'path'],
    ['draft.txt', 'file'],
    ['.md', 'file'],
    ['Get-ChildItem -File', 'command'],
    ['git status', 'command'],
    ['files', 'literal'],
  ]
  const document = render(examples.map(([value]) => `\`${value}\``).join(' '))
  assert.deepEqual([...document.querySelectorAll('code')].map(code => [code.textContent, code.dataset.inlineKind]), examples)
})

test('keeps fenced code metadata and GFM table and task semantics', () => {
  const document = render([
    '```powershell filename=example.ps1', 'Get-ChildItem -File', '```', '',
    '| 文件 | 大小 |', '| --- | --- |', '| `draft.txt` | 0 字节 |', '',
    '- [x] 已核对', '- [ ] 待检查', '', '~~已跳过~~',
  ].join('\n'))
  const block = document.querySelector('pre code')
  assert.equal(block.className, 'language-powershell')
  assert.equal(block.dataset.codeFilename, 'example.ps1')
  assert.equal(block.dataset.inlineKind, undefined)
  assert.equal(block.textContent, 'Get-ChildItem -File\n')
  assert.equal(document.querySelector('td code').dataset.inlineKind, 'file')
  assert.equal(document.querySelectorAll('input[disabled]').length, 2)
  assert.equal(document.querySelectorAll('input:checked').length, 1)
  assert.equal(document.querySelector('del').textContent, '已跳过')
  assert.equal(isShellLanguage('PowerShell'), true)
  assert.equal(isShellLanguage('javascript'), false)
  assert.equal(isShellLanguage(undefined), false)
})

test('styles explicit note and warning markers without changing plain quotes', () => {
  const document = render([
    '> [!NOTE]', '> **当前工作区**', '',
    '> [!WARNING]', '>', '> 先核对正文。', '',
    '> 普通引用', '',
    '> [!NOTE] 这一行仍是普通引用。',
  ].join('\n'))
  const quotes = [...document.querySelectorAll('blockquote')]
  assert.deepEqual(quotes.map(quote => quote.dataset.callout), ['note', 'warning', undefined, undefined])
  assert.equal(quotes[0].querySelector('strong').textContent, '当前工作区')
  assert.equal(quotes[1].textContent.trim(), '先核对正文。')
  assert.equal(quotes[3].textContent.trim(), '[!NOTE] 这一行仍是普通引用。')
})
