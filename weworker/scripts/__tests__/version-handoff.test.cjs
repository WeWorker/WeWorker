const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawnSync } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')
const test = require('node:test')
const { installVersionedBootstrap } = require('../after-pack.cjs')

// The parent is a real Windows process with the exact name/path that the
// launcher verifies. The target delegates its health signal to the test.
const runtime = `
using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
class Fixture {
  static int Main(string[] args) {
    var dir = AppDomain.CurrentDomain.BaseDirectory;
    var root = Path.GetFullPath(Path.Combine(dir, "..", ".."));
    var token = new string('a', 32);
    var tx = Path.Combine(root, "updater", "activate-" + token);
    if (args.Length == 1 && args[0] == "commit") {
      var cmd = "--activate-version " + token + " " + Process.GetCurrentProcess().Id + " 1.2.2 1.2.3";
      using(var helper = Process.Start(new ProcessStartInfo(Path.Combine(root,"WeWorker.exe"),cmd){UseShellExecute=false})) {
        var timer = Stopwatch.StartNew();
        while(!File.Exists(Path.Combine(tx,"helper-ready"))) {
          if(helper.HasExited || timer.ElapsedMilliseconds > 10000) return 5;
          Thread.Sleep(50);
        }
        File.WriteAllText(Path.Combine(tx,"commit"),token);
        Thread.Sleep(200);
        File.Copy(Path.Combine(root,"current.json"),Path.Combine(root,"before-exit.json"));
      }
      return 0;
    }
    if(args.Length != 1 || !args[0].StartsWith("--weworker-update-token=")) return 6;
    File.WriteAllText(Path.Combine(root,"started"),args[0]);
    var wait = Stopwatch.StartNew();
    while(!File.Exists(Path.Combine(root,"release")) && wait.ElapsedMilliseconds < 25000) Thread.Sleep(100);
    File.WriteAllText(Path.Combine(root,"released"),"done");
    return 0;
  }
}`

async function until(check) {
  for (let i = 0; i < 200; i++) { if (check()) return; await delay(50) }
  assert.fail('Timed out waiting for native version handoff')
}

test('compiled Windows launcher switches only after exit, then cleans up only after JS health', { skip: process.platform !== 'win32' }, async t => {
  const { getUpdateBootConfirmation } = await import('../../electron/update-boot-confirmation.js')
  const local = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ww-native-')))
  const root = path.join(local, 'Programs', 'WeWorker')
  const at = (...names) => path.join(root, ...names)
  const old = at('versions', '1.2.2')
  const next = at('versions', '1.2.3')
  const token = 'a'.repeat(32)
  const tx = at('updater', `activate-${token}`)
  const json = name => JSON.parse(fs.readFileSync(at(name), 'utf8'))
  fs.mkdirSync(at('resources', 'windows-update'), { recursive: true })
  t.after(async () => {
    fs.writeFileSync(at('release'), 'done')
    if (fs.existsSync(at('started'))) await until(() => fs.existsSync(at('released')))
    await fs.promises.rm(local, { recursive: true, force: true, maxRetries: 10 })
  })
  const stub = path.join(local, 'Fixture.cs')
  fs.writeFileSync(stub, runtime)
  const csc = path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe')
  const compiled = spawnSync(csc, ['/nologo', '/target:winexe', `/out:${at('WeWorker.exe')}`, stub], { stdio: 'inherit' })
  assert.equal(compiled.status, 0)
  for (const name of ['app.asar', 'app-update.yml', 'windows-update/switch-preinstalled-update.ps1']) fs.writeFileSync(at('resources', name), 'fixture')
  fs.writeFileSync(at('resources/windows-update/protocol.json'), '{"version":1}')
  fs.writeFileSync(at('payload-only'), 'private to version')
  installVersionedBootstrap(root, '1.2.2', path.resolve(__dirname, '../..'))
  assert.equal(fs.existsSync(at('payload-only')), false)
  assert.equal(fs.readFileSync(at('resources/app.asar'), 'utf8'), 'fixture')
  assert.equal(json('current.json').version, '1.2.2')
  fs.cpSync(old, next, { recursive: true })
  fs.mkdirSync(tx, { recursive: true })
  const run = spawnSync(path.join(old, 'WeWorker.exe'), ['commit'], { cwd: root, timeout: 15000, stdio: 'ignore' })
  assert.equal(run.status, 0)
  assert.equal(json('before-exit.json').version, '1.2.2')
  await until(() => fs.existsSync(at('started')) && fs.readFileSync(at('started'), 'utf8').endsWith(token))
  assert.equal(json('current.json').pendingToken, token)
  assert.ok(fs.existsSync(path.join(old, 'payload-only')))
  const confirm = getUpdateBootConfirmation({ packaged: true, localAppData: local, execPath: path.join(next, 'WeWorker.exe'), argv: [fs.readFileSync(at('started'), 'utf8')] })
  assert.ok(confirm?.())
  await until(() => !fs.existsSync(old))
  assert.deepEqual(json('current.json'), { schemaVersion: 1, version: '1.2.3', directory: 'versions/1.2.3', previousVersion: '1.2.2' })
  assert.ok(fs.existsSync(path.join(next, 'payload-only')))
})
