// Usage: node weworker/electron/__tests__/browser-fixture/restart.cjs
const run = require('node:util').promisify(require('node:child_process').execFile)
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const assert = require('node:assert/strict')
const executable = require('electron')
async function verify() {
  const profileId = randomUUID()
  for (const stage of ['initial', 'restart']) {
    const env = { ...process.env, WEBSITE_FIXTURE_PROFILE: profileId, WEBSITE_FIXTURE_STAGE: stage }
    delete env.ELECTRON_RUN_AS_NODE
    const { stdout } = await run(executable, [path.join(__dirname, 'run.cjs')], {
      env, timeout: 150000, windowsHide: true,
    })
    const summary = JSON.parse(stdout.trim())
    assert.equal(summary.success, true)
    if (stage === 'restart') assert.equal(summary.reusedLogin, true)
    console.log(JSON.stringify({ stage, ...summary }))
  }
}
verify().catch(error => { console.error(error.stderr || error.message); process.exitCode = 1 })
