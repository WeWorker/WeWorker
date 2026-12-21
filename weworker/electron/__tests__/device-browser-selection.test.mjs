import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { deviceBrowserSelected } from '../browser-service.js'

const selected = { WEWORKER_DEMO_SHARED_SESSION: '1' }
const testBuild = { WEWORKER_METRICS_TEST_BUILD: '1' }

test('website sessions follow the device login only when a launch selects them for the embedded browser of a checkout or a test build', () => {
  assert.equal(deviceBrowserSelected({ packaged: false, mode: 'embedded', env: {} }), false)
  assert.equal(deviceBrowserSelected({ packaged: false, mode: 'embedded', env: testBuild }), false)
  assert.equal(deviceBrowserSelected({ packaged: false, mode: 'dedicated', env: selected }), false)
  assert.equal(deviceBrowserSelected({ packaged: false, mode: 'system', env: { ...selected, ...testBuild } }), false)
  assert.equal(deviceBrowserSelected({ packaged: false, mode: 'embedded', env: { WEWORKER_DEMO_SHARED_SESSION: 'true' } }), false)
  assert.equal(deviceBrowserSelected({ packaged: false, mode: 'embedded', env: selected }), true)
  // A package is a demonstration only when its launcher also marks it as a test build.
  assert.equal(deviceBrowserSelected({ packaged: true, mode: 'embedded', env: { ...selected, ...testBuild } }), true)
  assert.equal(deviceBrowserSelected({ packaged: true, mode: 'embedded', env: selected }), false)
})

test('the main process hands the desktop browser the selection of its launch and nothing else', () => {
  const source = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8')
  assert.match(source, /deviceBrowser: deviceBrowserSelected\(\{ packaged: app\.isPackaged, mode: browserMode \}\)/)
  assert.equal(source.split('deviceBrowserSelected').length - 1, 2)
})
