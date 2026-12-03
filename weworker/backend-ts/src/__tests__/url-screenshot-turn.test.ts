import { afterEach, describe, expect, it, vi } from 'vitest'
import { requestedScreenshot, screenshotTurn } from '../url-screenshot-turn.js'

import * as sites from '../workspace-site-policy.js'
import * as workspace from '../workspace-context.js'
import { resolvePendingAskUser } from '../ask-user-pending.js'

afterEach(() => vi.restoreAllMocks())

const url = 'https://example.com/#/publish/overview'
describe('URL screenshot request', () => {
  it.each(['帮我截一下这个页面：', '请帮我截个图 ', '帮我个图：', '给我张图 ', '截图：'])('recognizes %s', prefix => {
    expect(requestedScreenshot(prefix + url)).toBe(url)
  })
  it.each(['不要截图 ', '截图怎么实现 ', '打开这个页面 ', ''])('keeps other intentions in chat: %s', prefix => {
    expect(requestedScreenshot(prefix + url)).toBeUndefined()
  })
  it('leaves multi-step requests and multiple URLs in chat', () => {
    expect(requestedScreenshot('截图 ' + url + ' 然后发到群里')).toBeUndefined()
    expect(requestedScreenshot('截图 ' + url + ' ' + url)).toBeUndefined()
  })
})

describe('screenshot permission at the execution boundary', () => {
  it.each(['qa_only', 'no_bash'] as const)('returns a permission explanation for %s', async mode => {
    const turn = screenshotTurn(url, new AbortController().signal, { mode })
    expect((await turn.next()).value).toMatchObject({ type: 'text_delta', content: expect.stringContaining('通道权限') })
    expect((await turn.next()).value).toEqual({ type: 'done' })
  })

  it('checks the workspace origin and saves only within the selected workspace', async () => {
    const allowed = new Set<string>()
    vi.spyOn(sites, 'getWorkspaceAllowedOrigins').mockReturnValue(allowed)
    const resolve = vi.spyOn(workspace, 'resolveAgentWorkspaceDirectory').mockReturnValue(process.cwd())
    const start = () => screenshotTurn(url, new AbortController().signal, { mode: 'workspace', workId: 'fixture' })
    expect((await start().next()).value).toMatchObject({ type: 'text_delta', content: expect.stringContaining('白名单') })
    expect(resolve).not.toHaveBeenCalled()
    allowed.add(new URL(url).origin)
    const turn = start()
    expect((await turn.next()).value).toMatchObject({ type: 'tool_call_start' })
    expect(resolve).toHaveBeenCalledWith('fixture', 'workspace')
    await turn.return(undefined)
  })

  it.each(['拒绝', '允许本次'])('waits for the matching desktop confirmation: %s', async answer => {
    const turn = screenshotTurn(url, new AbortController().signal, {
      mode: 'ask', workId: 'fixture', onChoice(event) {
        expect(resolvePendingAskUser('fixture', answer, 'permission-unrelated')).toBe(false)
        expect(resolvePendingAskUser('fixture', answer, event.id)).toBe(true)
      },
    })
    expect((await turn.next()).value).toMatchObject({ type: answer === '拒绝' ? 'text_delta' : 'tool_call_start' })
    await turn.return(undefined)
  })
})
