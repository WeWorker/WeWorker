import test, { after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, server, root, SidePanel, store, openPanel
const originalWindow = globalThis.window
const originalFetch = globalThis.fetch

test.before(async () => {
  dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost', pretendToBeVisual: true })
  dom.window.Element.prototype.animate ||= () => ({ cancel() {} })
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, getComputedStyle: dom.window.getComputedStyle.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  })
  const { createRoot } = await import('react-dom/client')
  server = await createServer({ configFile: false, root: fileURLToPath(new URL('../../', import.meta.url)),
    define: { __BUILD_DEPLOYMENT_CONFIG__: '{}' }, server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] }, appType: 'custom' })
  SidePanel = (await server.ssrLoadModule('/src/components/files/UserFilesSidePanel.jsx')).default
  const loaded = await server.ssrLoadModule('/src/store/user-files.js')
  store = loaded.useUserFilesStore
  openPanel = () => store.getState().openPanel()
  root = createRoot(document.getElementById('root'))
})

test.after(async () => {
  if (root) await act(async () => root.unmount())
  await server?.close()
  dom?.window.close()
  globalThis.window = originalWindow
  globalThis.fetch = originalFetch
  delete globalThis.document
  delete globalThis.IS_REACT_ACT_ENVIRONMENT
  delete globalThis.requestAnimationFrame
})

beforeEach(() => {
  globalThis.fetch = async () => Response.json({
    directory: 'C:/Users/example/.weworker/user-files',
    files: [
      { name: 'jjjgg', path: 'C:/Users/example/.weworker/user-files/jjjgg', is_directory: true, children: [] },
      { name: 'A deliberately long file name with many readable characters.txt', path: 'C:/Users/example/.weworker/user-files/long.txt', is_directory: false },
    ],
  })
  store.setState({
    open: false, directory: 'C:/Users/example/.weworker/user-files', workspaceScope: null,
    workspaceProjectId: null, workspaceWorkId: null, files: [], expandedPaths: [],
    expandedPathsInitialized: false, loading: false, error: null, externalDragActive: false,
    dragTargetPath: '', clipboard: null,
  })
})

test('file and folder labels retain descenders inside taller readable rows', async () => {
  await act(async () => openPanel())
  await act(async () => root.render(React.createElement(SidePanel, { width: 320 })))
  const folder = [...document.querySelectorAll('[role=treeitem]')].find(row => row.dataset?.name === 'jjjgg' || row.textContent.includes('jjjgg'))
  assert.ok(folder)
  assert.equal(folder.style.height, '30px')
  const text = [...folder.querySelectorAll('span')].find(span => span.textContent === 'jjjgg')
  assert.ok(text)
  assert.equal(text.style.whiteSpace, 'nowrap')
  assert.equal(text.style.textOverflow, 'ellipsis')
  assert.equal(text.title, '')
  assert.notEqual(getComputedStyle(text).lineHeight, '13px', 'do not collapse text line boxes to the font size')
  const longRow = [...document.querySelectorAll('[role=treeitem]')].find(row => row.textContent.includes('A deliberately long file name'))
  const longName = [...longRow.querySelectorAll('span')].find(span => span.textContent.includes('A deliberately long file name'))
  assert.ok(longName)
  assert.equal(longName.style.textOverflow, 'ellipsis')
  assert.ok(longRow.title.includes('long.txt'))
})
