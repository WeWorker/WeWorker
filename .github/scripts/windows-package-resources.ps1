function Resolve-WeWorkerWindowsRuntime {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$WinUnpacked,
        [string]$ExpectedVersion
    )

    $pointerPath = Join-Path $WinUnpacked 'current.json'
    if (-not (Test-Path -LiteralPath $pointerPath -PathType Leaf)) {
        throw "Missing Windows version pointer: $pointerPath"
    }

    $pointer = Get-Content -Raw -LiteralPath $pointerPath | ConvertFrom-Json
    if ([int]$pointer.schemaVersion -ne 1) {
        throw "Unsupported Windows version pointer schema: $pointerPath"
    }

    $version = [string]$pointer.version
    if ($version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$') {
        throw "Invalid Windows pointer version: $version"
    }
    if ($ExpectedVersion -and $version -cne $ExpectedVersion) {
        throw "Windows pointer version $version does not match package version $ExpectedVersion"
    }

    $relative = [string]$pointer.directory
    if ($relative -cne "versions/$version") {
        throw "Windows pointer directory does not match version ${version}: $relative"
    }

    $launcher = Join-Path $WinUnpacked 'WeWorker.exe'
    $runtimeRoot = Join-Path $WinUnpacked $relative
    $runtimeExe = Join-Path $runtimeRoot 'WeWorker.exe'
    $resources = Join-Path $runtimeRoot 'resources'
    if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) {
        throw "Missing Windows launcher: $launcher"
    }
    if (-not (Test-Path -LiteralPath $runtimeExe -PathType Leaf)) {
        throw "Missing versioned Windows runtime: $runtimeExe"
    }
    if (-not (Test-Path -LiteralPath $resources -PathType Container)) {
        throw "Missing versioned Windows resources: $resources"
    }

    return [pscustomobject]@{
        Version = $version
        RuntimeRoot = $runtimeRoot
        ResourcesPath = $resources
    }
}
