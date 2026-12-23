param(
    [string]$InstallDirectory,
    [string]$StageDirectory,
    [string]$TransactionDirectory,
    [int]$ParentProcessId,
    [string]$Version,
    [string]$Token
)

function Assert-SwitchUpdatePath {
    param([string]$Path, [string]$Expected)
    if ($Path -notmatch '^[A-Za-z]:\\' -or $Path -match '[*?]') { throw 'Expected a local absolute path.' }
    $full = [IO.Path]::GetFullPath($Path)
    if ($full -ine $Expected -or $Path -ine $full) { throw 'Unexpected update path.' }
}

function Assert-SwitchUpdateDirectory {
    param([string]$Path)
    for ($entry = [IO.DirectoryInfo]::new($Path); $null -ne $entry; $entry = $entry.Parent) {
        if (!$entry.Exists -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Expected an ordinary update directory.'
        }
    }
}

function Assert-SwitchUpdateFile {
    param([string]$Path)
    Assert-SwitchUpdateDirectory ([IO.Path]::GetDirectoryName($Path))
    $entry = [IO.FileInfo]::new($Path)
    if (!$entry.Exists -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Expected an ordinary update file.'
    }
}

function Assert-SwitchUpdateTree {
    param([string]$Path)
    Assert-SwitchUpdateDirectory $Path
    $pending = [Collections.Generic.Stack[string]]::new()
    $pending.Push($Path)
    while ($pending.Count) {
        foreach ($entry in [IO.DirectoryInfo]::new($pending.Pop()).EnumerateFileSystemInfos()) {
            if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Update tree contains a link.' }
            if ($entry.Attributes -band [IO.FileAttributes]::Directory) { $pending.Push($entry.FullName) }
        }
    }
}

function Move-SwitchUpdateDirectory {
    param([string]$From, [string]$To)
    $parent = [IO.Path]::GetDirectoryName($To)
    if ([IO.Path]::GetDirectoryName($From) -ine $parent) { throw 'Update directories must be siblings.' }
    for ($attempt = 0; $attempt -lt 40; $attempt++) {
        Assert-SwitchUpdateDirectory $From
        Assert-SwitchUpdateDirectory $parent
        if (Test-Path -LiteralPath $To) { throw 'Update destination already exists.' }
        try { [IO.Directory]::Move($From, $To); return }
        catch [IO.IOException] { if ($attempt -eq 39) { throw } }
        catch [UnauthorizedAccessException] { if ($attempt -eq 39) { throw } }
        Start-Sleep -Milliseconds 250
    }
}

function Write-SwitchUpdateMarker {
    param([string]$Directory, [string]$Name, [string]$Value)
    Assert-SwitchUpdateDirectory $Directory
    $path = [IO.Path]::Combine($Directory, $Name)
    $file = [IO.File]::Open($path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read)
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes($Value)
        $file.Write($bytes, 0, $bytes.Length)
    } finally { $file.Dispose() }
}

function Wait-SwitchUpdateHealth {
    param($Process, [string]$Directory, [string]$Value, [int]$TimeoutMs = 90000)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $marker = [IO.Path]::Combine($Directory, 'healthy')
    while ($timer.ElapsedMilliseconds -lt $TimeoutMs) {
        if ($Process.HasExited) { throw 'The updated application exited before becoming healthy.' }
        if (Test-Path -LiteralPath $marker) {
            if ((Test-SwitchUpdateMarker $Directory 'healthy' $Value) -and !$Process.HasExited) { return }
        }
        Start-Sleep -Milliseconds 200
    }
    throw 'The updated application did not become healthy in time.'
}

function Test-SwitchUpdateMarker {
    param([string]$Directory, [string]$Name, [string]$Value)
    $marker = [IO.Path]::Combine($Directory, $Name)
    if (!(Test-Path -LiteralPath $marker)) { return $false }
    Assert-SwitchUpdateFile $marker
    try { return (Get-Item -LiteralPath $marker).Length -eq $Value.Length -and [IO.File]::ReadAllText($marker) -ceq $Value }
    catch [IO.IOException] { return $false }
}

# Windows PowerShell uses .NET Framework, whose Process.Kill has no tree
# overload. Shut down only identified descendants of the exact child we launch
# before killing that child. If a process has already gone, ignore it rather
# than risk acting on a reused PID.
function Stop-SwitchUpdateProcess {
    param($Process, [string]$Install)
    if (!$Process -or $Process.HasExited) { return }
    $start = $Process.StartTime
    $children = @()
    foreach ($entry in Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId = $($Process.Id)" -ErrorAction Stop) {
        $child = Get-Process -Id $entry.ProcessId -ErrorAction SilentlyContinue
        if (!$child) { continue }
        try {
            $null = $child.Handle
            # CIM timestamps resolve to microseconds; compare their UTC ticks
            # at the same precision as the pinned process handle's time.
            $created = $child.StartTime.ToUniversalTime()
            $observed = $entry.CreationDate.ToUniversalTime()
            $image = $child.Path
            if ($image -and $image.StartsWith($Install + '\', [StringComparison]::OrdinalIgnoreCase) -and
                !$Process.HasExited -and !$child.HasExited -and $child.StartTime -ge $start -and
                [Math]::Abs($created.Ticks - $observed.Ticks) -lt 10) { $children += $child }
        } catch { continue }
    }
    foreach ($child in $children) { Stop-SwitchUpdateProcess $child $Install }
    if (!$Process.HasExited) {
        $Process.Kill()
        if (!$Process.WaitForExit(10000)) { throw 'The failed update process did not exit.' }
    }
}

# Explicit callbacks permit a test to exercise the real filesystem cutover without
# launching WeWorker or touching the current user's installation registry.
function Invoke-SwitchUpdateActivation {
    param([string]$Install, [string]$Stage, [string]$Backup, [string]$Transaction, [string]$ActivationToken,
        [scriptblock]$Launch, [scriptblock]$ConfirmHealth, [scriptblock]$RecordVersion)
    $saved = $false
    $switched = $false
    $child = $null
    try {
        Move-SwitchUpdateDirectory $Install $Backup
        $saved = $true
        Move-SwitchUpdateDirectory $Stage $Install
        $switched = $true
        $child = & $Launch $Install $ActivationToken
        & $ConfirmHealth $child $Transaction $ActivationToken
    } catch {
        if ($saved) {
            # Only terminate the exact launch we own. Never search-and-kill by
            # name and never remove the backup if the activation cannot roll back.
            try {
                Stop-SwitchUpdateProcess $child $Install
                if ($switched) { Move-SwitchUpdateDirectory $Install $Stage }
                Move-SwitchUpdateDirectory $Backup $Install
                $null = & $Launch $Install ''
            } catch { return 'rollback-failed' }
            return 'rolled-back'
        }
        # The old app has already exited, but its directory was never moved.
        try { $null = & $Launch $Install '' } catch { return 'rollback-failed' }
        return 'switch-failed'
    }

    # Do not run the old uninstaller: it owns the canonical path, shortcuts,
    # and registry keys shared with the now-running version.
    try {
        & $RecordVersion
        Assert-SwitchUpdateTree $Backup
        [IO.Directory]::Delete($Backup, $true)
    } catch { return 'activated-cleanup-pending' }
    return 'activated'
}

function Invoke-PreinstalledUpdateSwitch {
    param([string]$Install, [string]$Stage, [string]$Transaction, [int]$OriginalId, [string]$NewVersion, [string]$ActivationToken)
    if ($ActivationToken -cnotmatch '\A[a-f0-9]{32}\z' -or $NewVersion -cnotmatch '\A(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?\z' -or $NewVersion.Length -gt 80) {
        throw 'Invalid update identity.'
    }
    $local = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
    $programs = [IO.Path]::Combine($local, 'Programs')
    Assert-SwitchUpdatePath $Install ([IO.Path]::Combine($programs, 'WeWorker'))
    Assert-SwitchUpdatePath $Stage ([IO.Path]::Combine($programs, ".weworker-stage-$ActivationToken"))
    Assert-SwitchUpdatePath $Transaction ([IO.Path]::Combine($local, 'weworker-updater', "activate-$ActivationToken"))
    Assert-SwitchUpdateDirectory $Transaction
    $backup = [IO.Path]::Combine($programs, ".weworker-previous-$ActivationToken")
    if ((Test-Path -LiteralPath $backup) -or (Test-Path -LiteralPath (Join-Path $Transaction 'commit')) -or
        (Test-Path -LiteralPath (Join-Path $Transaction 'healthy')) -or
        (Test-Path -LiteralPath (Join-Path $Transaction 'result'))) { throw 'Update transaction paths are already in use.' }
    $exe = Join-Path $Install 'WeWorker.exe'
    Assert-SwitchUpdateFile $exe
    Assert-SwitchUpdateFile (Join-Path $Stage 'WeWorker.exe')
    Assert-SwitchUpdateFile (Join-Path $Stage 'resources\app.asar')
    Assert-SwitchUpdateFile (Join-Path $Stage 'Uninstall WeWorker.exe')
    $protocol = Join-Path $Stage 'resources\windows-update\protocol.json'
    Assert-SwitchUpdateFile $protocol
    if ((Get-Item -LiteralPath $protocol).Length -gt 128 -or ([IO.File]::ReadAllText($protocol) | ConvertFrom-Json).version -cne 1) {
        throw 'Incompatible preinstalled update.'
    }
    # The staged payload is already verified by the downloader. Refuse links
    # here too before any rename can make the tree the active installation.
    Assert-SwitchUpdateTree $Stage

    $guid = 'cf628876-dcff-5f01-a327-d93fe835c23f'
    $registration = "HKCU:\Software\$guid"
    $uninstall = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$guid"
    $assertRegistration = {
        $record = Get-ItemProperty -LiteralPath $registration -ErrorAction Stop
        $uninstallRecord = Get-ItemProperty -LiteralPath $uninstall -ErrorAction Stop
        if (([string]$record.InstallLocation).TrimEnd('\') -ine $Install -or
            ([string]$uninstallRecord.DisplayIcon) -ine "$exe,0") { throw 'Update registration does not match this install.' }
    }
    & $assertRegistration
    if ($OriginalId -le 0 -or $OriginalId -eq $PID) { throw 'Invalid parent process.' }
    $original = Get-Process -Id $OriginalId -ErrorAction Stop
    # Acquire the process handle before inspecting the image and signaling ready
    # so waiting refers to the original process even if Windows reuses the PID.
    $null = $original.Handle
    if ($original.HasExited -or $original.Path -ine $exe) { throw 'Unexpected update parent.' }
    $launch = {
        param($Directory, $ArgToken)
        $program = Join-Path $Directory 'WeWorker.exe'
        Assert-SwitchUpdateFile $program
        Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
        $options = @{ FilePath = $program; WorkingDirectory = $Directory; PassThru = $true; ErrorAction = 'Stop' }
        if ($ArgToken) { $options.ArgumentList = "--weworker-update-token=$ArgToken" }
        $process = Start-Process @options
        # Start-Process supplies the exact process; pin its handle for subsequent
        # liveness checks and rollback, even after the PID becomes reusable.
        $null = $process.Handle
        return $process
    }
    $confirm = ${function:Wait-SwitchUpdateHealth}
    $recordVersion = {
        & $assertRegistration
        Set-ItemProperty -LiteralPath $uninstall -Name DisplayVersion -Value $NewVersion -ErrorAction Stop
        Set-ItemProperty -LiteralPath $uninstall -Name DisplayName -Value "WeWorker $NewVersion" -ErrorAction Stop
    }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $mutex = [Threading.Mutex]::new($false, "Local\WeWorkerUpdate-$identity")
    $locked = $false
    $signaled = $false
    try {
        try { $locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
        if (!$locked) { throw 'Another update activation is in progress.' }
        if (Test-SwitchUpdateMarker $Transaction 'cancel' $ActivationToken) { return 2 }
        Write-SwitchUpdateMarker $Transaction 'helper-ready' $ActivationToken
        $signaled = $true
        $timer = [Diagnostics.Stopwatch]::StartNew()
        while (!$original.WaitForExit(200)) {
            if (Test-SwitchUpdateMarker $Transaction 'cancel' $ActivationToken) { return 2 }
            if ($timer.ElapsedMilliseconds -ge 60000) {
                Write-SwitchUpdateMarker $Transaction 'result' 'parent-timeout'
                return 2
            }
        }
        if (Test-SwitchUpdateMarker $Transaction 'cancel' $ActivationToken) { return 2 }
        if (!(Test-SwitchUpdateMarker $Transaction 'commit' $ActivationToken)) {
            Write-SwitchUpdateMarker $Transaction 'result' 'not-committed'
            return 2
        }
        $result = Invoke-SwitchUpdateActivation $Install $Stage $backup $Transaction $ActivationToken $launch $confirm $recordVersion
        Write-SwitchUpdateMarker $Transaction 'result' $result
        if ($result -like 'activated*') { return 0 }
        return 2
    } catch {
        if ($signaled) {
            try { Write-SwitchUpdateMarker $Transaction 'result' 'activation-error' } catch { }
        }
        throw
    } finally {
        if ($locked) { $mutex.ReleaseMutex() }
        $mutex.Dispose()
        $original.Dispose()
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    $ErrorActionPreference = 'Stop'
    try {
        exit (Invoke-PreinstalledUpdateSwitch $InstallDirectory $StageDirectory $TransactionDirectory $ParentProcessId $Version $Token)
    } catch {
        # Do not leak internal/user paths via process logs.
        [Console]::Error.WriteLine('WeWorker update activation failed.')
        exit 1
    }
}
