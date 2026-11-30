import { describe, expect, it } from 'vitest'
import { requestedScreenshot } from '../url-screenshot-turn.js'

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
