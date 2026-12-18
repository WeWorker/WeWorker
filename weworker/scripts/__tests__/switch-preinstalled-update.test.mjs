import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const helper = fileURLToPath(new URL('../switch-preinstalled-update.ps1', import.meta.url))

function runFixture(t, body) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'weworker-switch-fixture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const script = path.join(root, 'fixture.ps1')
  writeFileSync(script, `
$ErrorActionPreference = 'Stop'
. $env:WW_TEST_HELPER
$install = Join-Path $PSScriptRoot 'WeWorker'
$stage = Join-Path $PSScriptRoot 'stage'
$backup = Join-Path $PSScriptRoot 'backup'
$transaction = Join-Path $PSScriptRoot 'transaction'
foreach ($dir in $install,$stage,$transaction) { $null = [IO.Directory]::CreateDirectory($dir) }
[IO.File]::WriteAllText((Join-Path $install 'version.txt'), 'old')
[IO.File]::WriteAllText((Join-Path $stage 'version.txt'), 'new')
$state = @{ calls = [Collections.Generic.List[string]]::new(); registered = $false }
$token = '00000000000000000000000000000000'
$launch = {
    param($directory, $argToken)
    $label = [IO.File]::ReadAllText((Join-Path $directory 'version.txt'))
    if ($label -eq 'new' -and $argToken -cne $token) { throw 'Unexpected token' }
    if ($label -eq 'old' -and $argToken) { throw 'Rollback must not reuse update token' }
    $state.calls.Add($label)
    [pscustomobject]@{ HasExited = $true }
}
$record = { $state.registered = $true }
${body}
`)
  const ps = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const result = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], {
    cwd: root, env: { ...process.env, WW_TEST_HELPER: helper }, encoding: 'utf8', timeout: 20000,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  return result.stdout.trim()
}

test('keeps the old payload until health succeeds, then records and cleans it', { skip: process.platform !== 'win32' }, t => {
  assert.equal(runFixture(t, `
$ready = {
    if ($state.registered -or !(Test-Path -LiteralPath (Join-Path $backup 'version.txt'))) { throw 'Removed too soon' }
    if ([IO.File]::ReadAllText((Join-Path $install 'version.txt')) -ne 'new') { throw 'Expected new files' }
}
$result = Invoke-SwitchUpdateActivation $install $stage $backup $transaction $token $launch $ready $record
if (!$state.registered -or (Test-Path -LiteralPath $backup) -or ($state.calls -join ',') -ne 'new') { throw 'Bad success' }
$result
`), 'activated')
})

test('restores and relaunches old payload after an unhealthy update', { skip: process.platform !== 'win32' }, t => {
  assert.equal(runFixture(t, `
$ready = { throw 'fixture: failed startup' }
$result = Invoke-SwitchUpdateActivation $install $stage $backup $transaction $token $launch $ready $record
if ($state.registered -or (Test-Path -LiteralPath $backup) -or ($state.calls -join ',') -ne 'new,old') { throw 'Bad rollback' }
if ([IO.File]::ReadAllText((Join-Path $install 'version.txt')) -ne 'old') { throw 'Old app not restored' }
if ([IO.File]::ReadAllText((Join-Path $stage 'version.txt')) -ne 'new') { throw 'New app not isolated' }
$result
`), 'rolled-back')
})

test('rollback moves the backup back when the stage cannot be activated', { skip: process.platform !== 'win32' }, t => {
  assert.equal(runFixture(t, `
$result = Invoke-SwitchUpdateActivation $install (Join-Path $stage 'missing') $backup $transaction $token $launch {} $record
if ($state.registered -or (Test-Path -LiteralPath $backup) -or ($state.calls -join ',') -ne 'old') { throw 'Bad rollback' }
$result
`), 'rolled-back')
})

test('leaves both payloads intact when Windows registration cannot be recorded', { skip: process.platform !== 'win32' }, t => {
  assert.equal(runFixture(t, `
$result = Invoke-SwitchUpdateActivation $install $stage $backup $transaction $token $launch {} { throw 'Write failed' }
if (!(Test-Path -LiteralPath (Join-Path $backup 'version.txt')) -or ($state.calls -join ',') -ne 'new') { throw 'Lost healthy app or old copy' }
$result
`), 'activated-cleanup-pending')
})

test('old version cleanup refuses to traverse a reparse point', { skip: process.platform !== 'win32' }, t => {
  assert.equal(runFixture(t, `
$outside = Join-Path $PSScriptRoot 'outside'
$null = [IO.Directory]::CreateDirectory($outside)
[IO.File]::WriteAllText((Join-Path $outside 'sentinel.txt'), 'keep')
$null = New-Item -ItemType Junction -Path (Join-Path $install 'link') -Target $outside
try {
    $result = Invoke-SwitchUpdateActivation $install $stage $backup $transaction $token $launch {} $record
    if (!(Test-Path -LiteralPath (Join-Path $backup 'version.txt')) -or !(Test-Path -LiteralPath (Join-Path $outside 'sentinel.txt'))) { throw 'Unsafe cleanup' }
    $result
} finally {
    foreach ($dir in $backup,$install) {
        $link = Join-Path $dir 'link'
        if (Test-Path -LiteralPath $link) { [IO.Directory]::Delete($link) }
    }
}
`), 'activated-cleanup-pending')
})

test('stops the process started for the failed version before restoring the old version', { skip: process.platform !== 'win32' }, t => {
  assert.equal(runFixture(t, `
Copy-Item -LiteralPath (Join-Path $env:SystemRoot 'System32/ping.exe') -Destination (Join-Path $stage 'fixture.exe')
$launchProcess = {
    param($directory, $argToken)
    if (!$argToken) { $state.calls.Add('old'); return }
    $state.calls.Add('new')
    $state.child = Start-Process -FilePath (Join-Path $directory 'fixture.exe') -ArgumentList '127.0.0.1','-t' -WorkingDirectory $PSScriptRoot -PassThru -WindowStyle Hidden
    $null = $state.child.Handle
    $state.child
}
$result = Invoke-SwitchUpdateActivation $install $stage $backup $transaction $token $launchProcess { throw 'fixture unhealthy' } $record
if (!$state.child.HasExited -or ($state.calls -join ',') -ne 'new,old') { throw 'Failed child not stopped before rollback' }
$result
`), 'rolled-back')
})

test('rollback stops owned installation descendants as well as the launch process', { skip: process.platform !== 'win32' }, t => {
  assert.equal(runFixture(t, `
Copy-Item -LiteralPath (Join-Path $env:SystemRoot 'System32/cmd.exe') -Destination (Join-Path $stage 'fixture-shell.exe')
Copy-Item -LiteralPath (Join-Path $env:SystemRoot 'System32/ping.exe') -Destination (Join-Path $stage 'fixture-ping.exe')
[IO.File]::WriteAllText((Join-Path $stage 'fixture.cmd'), '@fixture-ping.exe 127.0.0.1 -t >nul', [Text.Encoding]::ASCII)
$launchProcess = {
    param($directory, $argToken)
    if (!$argToken) { $state.calls.Add('old'); return }
    $state.calls.Add('new')
    $state.child = Start-Process -FilePath (Join-Path $directory 'fixture-shell.exe') -ArgumentList '/d','/c','fixture.cmd' -WorkingDirectory $directory -PassThru -WindowStyle Hidden
    $null = $state.child.Handle
    $state.child
}
$unhealthy = {
    param($child)
    $until = [Diagnostics.Stopwatch]::StartNew()
    do {
        $descendant = Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId = $($child.Id)" | Where-Object Name -EQ 'fixture-ping.exe' | Select-Object -First 1
        if ($descendant) { break }
        Start-Sleep -Milliseconds 100
    } while ($until.ElapsedMilliseconds -lt 3000)
    if ($descendant) {
        $state.descendant = Get-Process -Id $descendant.ProcessId
        $null = $state.descendant.Handle
    }
    throw 'fixture unhealthy'
}
try {
    $result = Invoke-SwitchUpdateActivation $install $stage $backup $transaction $token $launchProcess $unhealthy $record
    if (!$state.descendant -or !$state.descendant.HasExited -or !$state.child.HasExited) { throw 'Failed tree not stopped' }
    if (($state.calls -join ',') -ne 'new,old') { throw 'Did not relaunch old app' }
    $result
} finally {
    foreach ($process in $state.descendant,$state.child) {
        if ($process -and !$process.HasExited) { $process.Kill(); $null = $process.WaitForExit(2000) }
    }
}
`), 'rolled-back')
})

test('health requires a matching token and a still-running child; ready marker is write-once', { skip: process.platform !== 'win32' }, t => {
  assert.equal(runFixture(t, `
Write-SwitchUpdateMarker $transaction 'helper-ready' $token
$rejected = $false
try { Write-SwitchUpdateMarker $transaction 'helper-ready' 'wrong' } catch { $rejected = $true }
if (!$rejected) { throw 'Overwrote existing marker' }
if (Test-SwitchUpdateMarker $transaction 'commit' $token) { throw 'Accepted missing commit' }
Write-SwitchUpdateMarker $transaction 'commit' $token
if (!(Test-SwitchUpdateMarker $transaction 'commit' $token)) { throw 'Did not recognize a matching commit' }
if (Test-SwitchUpdateMarker $transaction 'commit' 'wrong') { throw 'Accepted mismatched commit' }
Write-SwitchUpdateMarker $transaction 'healthy' $token
$rejected = $false
try { Wait-SwitchUpdateHealth ([pscustomobject]@{HasExited = $true}) $transaction $token 50 } catch { $rejected = $true }
if (!$rejected) { throw 'Accepted exited child' }
$rejected = $false
try { Wait-SwitchUpdateHealth ([pscustomobject]@{HasExited = $false}) $transaction 'wrong' 50 } catch { $rejected = $true }
if (!$rejected) { throw 'Accepted wrong token' }
Wait-SwitchUpdateHealth ([pscustomobject]@{HasExited = $false}) $transaction $token 1000
'ok'
`), 'ok')
})
