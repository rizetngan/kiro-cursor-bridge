# Kiro Bridge one-shot writer. The immutable request is embedded by the extension.
# This helper writes only the three approved Cursor files and never changes ACLs.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
$manifest = $null
$applied = [Collections.Generic.List[object]]::new()
$rollbackProblems = [Collections.Generic.List[string]]::new()
$phase = 'validate'
$activeFile = ''
$step = 'manifest'

function Get-ContentHash([string]$FilePath) {
    $stream = [IO.File]::OpenRead($FilePath)
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($algorithm.ComputeHash($stream))).Replace('-', '').ToLowerInvariant() }
    finally { $algorithm.Dispose(); $stream.Dispose() }
}

function Assert-LocalSource([string]$FilePath, [string]$StoragePath) {
    $full = [IO.Path]::GetFullPath($FilePath)
    $prefix = [IO.Path]::GetFullPath($StoragePath).TrimEnd('\') + '\'
    if (-not $full.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid transaction source path.' }
    return $full
}

function Set-ApprovedFile([object]$Record, [bool]$RestoreBefore) {
    $sourcePath = if ($RestoreBefore) { [string]$Record.beforePath } else { [string]$Record.afterPath }
    $sourceHash = if ($RestoreBefore) { [string]$Record.beforeHash } else { [string]$Record.afterHash }
    $expectedCurrent = if ($RestoreBefore) { [string]$Record.afterHash } else { [string]$Record.beforeHash }
    $script:step = 'source_hash'
    if ((Get-ContentHash $sourcePath) -ne $sourceHash) { throw 'Transaction source integrity mismatch.' }
    $script:step = 'target_hash'
    $currentHash = Get-ContentHash ([string]$Record.target)
    if ($currentHash -eq $sourceHash) { return }
    if ($currentHash -ne $expectedCurrent) { throw 'Cursor file changed during the transaction.' }
    $temporaryPath = [string]$Record.target + '.kiro-' + [Guid]::NewGuid().ToString('N') + '.tmp'
    try {
        $script:step = 'write_temp'
        [IO.File]::WriteAllBytes($temporaryPath, [IO.File]::ReadAllBytes($sourcePath))
        $script:step = 'verify_temp'
        if ((Get-ContentHash $temporaryPath) -ne $sourceHash) { throw 'Temporary file integrity mismatch.' }
        $script:step = 'recheck_target'
        if ((Get-ContentHash ([string]$Record.target)) -ne $expectedCurrent) { throw 'Cursor file changed before replacement.' }
        $script:step = 'replace'
        try {
            # PowerShell converts $null to "" for .NET string parameters.
            # File.Replace requires a real null when no adjacent backup is used.
            [IO.File]::Replace($temporaryPath, [string]$Record.target, [NullString]::Value)
        }
        catch {
            $replaceFailure = $_.Exception.GetBaseException()
            $attributes = [IO.File]::GetAttributes([string]$Record.target)
            if (($attributes -band [IO.FileAttributes]::ReadOnly) -eq 0 -or ($replaceFailure.HResult -band 0xffff) -ne 5) { throw }
            # Match the reference's readonly-only retry. Never change ACLs.
            $script:step = 'clear_readonly'
            [IO.File]::SetAttributes([string]$Record.target, $attributes -band (-bnot [IO.FileAttributes]::ReadOnly))
            try {
                if ((Get-ContentHash ([string]$Record.target)) -ne $expectedCurrent) { throw 'Cursor file changed before retry.' }
                $script:step = 'replace_retry'
                [IO.File]::Replace($temporaryPath, [string]$Record.target, [NullString]::Value)
            }
            finally { [IO.File]::SetAttributes([string]$Record.target, $attributes) }
        }
    }
    finally {
        if ([IO.File]::Exists($temporaryPath)) { [IO.File]::Delete($temporaryPath) }
    }
}

function Get-BytesHash([byte[]]$Bytes) {
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($algorithm.ComputeHash($Bytes))).Replace('-', '').ToLowerInvariant() }
    finally { $algorithm.Dispose() }
}

function Write-Result([object]$Value) {
    if ($null -eq $manifest) { return }
    # 清单路径相对 storagePath；Combine 对绝对路径参数会原样返回，保持向后兼容。
    $resultPath = Assert-LocalSource ([IO.Path]::Combine([string]$manifest.storagePath, [string]$manifest.resultPath)) ([string]$manifest.storagePath)
    $content = $Value | ConvertTo-Json -Compress -Depth 5
    [IO.File]::WriteAllText($resultPath, $content, [Text.UTF8Encoding]::new($false))
}

try {
    # The request file lives in the extension's transaction folder. Its SHA-256 is pinned in this
    # command, and the same verified bytes are parsed, so a swapped file is rejected before use.
    $requestPath = [IO.Path]::GetFullPath([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__KIRO_BRIDGE_REQUEST_PATH_BASE64__')))
    $requestHash = '__KIRO_BRIDGE_REQUEST_SHA256__'
    if ($requestHash -notmatch '^[a-f0-9]{64}$') { throw 'Invalid request digest.' }
    $requestBytes = [IO.File]::ReadAllBytes($requestPath)
    if ((Get-BytesHash $requestBytes) -ne $requestHash) { throw 'Request integrity mismatch.' }
    $parsed = [Text.Encoding]::UTF8.GetString($requestBytes) | ConvertFrom-Json
    $null = Assert-LocalSource $requestPath ([string]$parsed.storagePath)
    $manifest = $parsed
    if ($manifest.schema -ne 1 -or @('install', 'restore') -notcontains [string]$manifest.operation) { throw 'Invalid transaction format.' }
    $records = @($manifest.files)
    if ($records.Count -lt 1 -or $records.Count -gt 3) { throw 'Invalid transaction file count.' }
    $appPath = [IO.Path]::GetFullPath([string]$manifest.appRoot)
    $approvedPaths = @(
        [IO.Path]::GetFullPath([IO.Path]::Combine($appPath, 'out\vs\workbench\workbench.desktop.main.js')),
        [IO.Path]::GetFullPath([IO.Path]::Combine($appPath, 'out\vs\workbench\workbench.glass.main.js')),
        [IO.Path]::GetFullPath([IO.Path]::Combine($appPath, 'product.json'))
    )
    Write-Result @{ ok = $false; state = 'running'; phase = $phase }
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($record in $records) {
        $step = 'validate_target'
        # target 相对 appRoot，before/after 相对 storagePath；绝对路径输入也兼容。
        $targetPath = [IO.Path]::GetFullPath([IO.Path]::Combine($appPath, [string]$record.target))
        $activeFile = [IO.Path]::GetFileName($targetPath)
        if (-not ($approvedPaths -contains $targetPath) -or -not $seen.Add($targetPath)) { throw 'Unapproved transaction target.' }
        $record.target = $targetPath
        $record.beforePath = Assert-LocalSource ([IO.Path]::Combine([string]$manifest.storagePath, [string]$record.beforePath)) ([string]$manifest.storagePath)
        $record.afterPath = Assert-LocalSource ([IO.Path]::Combine([string]$manifest.storagePath, [string]$record.afterPath)) ([string]$manifest.storagePath)
        if ([string]$record.beforeHash -notmatch '^[a-f0-9]{64}$' -or [string]$record.afterHash -notmatch '^[a-f0-9]{64}$') { throw 'Invalid transaction digest.' }
        $step = 'validate_sources'
        if ((Get-ContentHash ([string]$record.beforePath)) -ne [string]$record.beforeHash -or (Get-ContentHash ([string]$record.afterPath)) -ne [string]$record.afterHash) { throw 'Transaction source integrity mismatch.' }
        $step = 'validate_target'
        $currentHash = Get-ContentHash $targetPath
        if ($currentHash -ne [string]$record.beforeHash -and $currentHash -ne [string]$record.afterHash) { throw 'Cursor was updated or modified. No files were written.' }
    }
    foreach ($record in $records) {
        $phase = 'commit'
        $activeFile = [IO.Path]::GetFileName([string]$record.target)
        if ((Get-ContentHash ([string]$record.target)) -eq [string]$record.afterHash) { continue }
        $applied.Add($record)
        Set-ApprovedFile $record $false
        $step = 'verify_target'
        if ((Get-ContentHash ([string]$record.target)) -ne [string]$record.afterHash) { throw 'Post-write integrity mismatch.' }
    }
    Write-Result @{ ok = $true; state = 'complete'; files = $records.Count }
    exit 0
}
catch {
    $failure = $_.Exception.GetBaseException()
    $failureStep = $step
    $failurePhase = $phase
    $failureFile = $activeFile
    for ($recordIndex = $applied.Count - 1; $recordIndex -ge 0; $recordIndex--) {
        try { Set-ApprovedFile $applied[$recordIndex] $true }
        catch { $rollbackProblems.Add('restore_required') }
    }
    try { Write-Result @{ ok = $false; state = $(if ($rollbackProblems.Count) { 'restore_required' } else { 'rolled_back' }); code = 'FILE_WRITE_FAILED'; errorType = $failure.GetType().FullName; hresult = $failure.HResult; phase = $failurePhase; step = $failureStep; file = $failureFile } } catch {}
    exit 37
}
