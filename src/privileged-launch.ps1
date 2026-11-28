# Run as a complete -EncodedCommand, never as interactive stdin commands.
# Stdin contains only the already encoded, immutable one-shot writer request.
$ErrorActionPreference = 'Stop'
$phase = 'read_request'
[Console]::Out.WriteLine('KCB_STAGE:launcher_started')
try {
    $writerCommand = [Console]::In.ReadToEnd().Trim()
    if ($writerCommand.Length -lt 1 -or $writerCommand.Length -gt 28000 -or $writerCommand -notmatch '^[A-Za-z0-9+/]+={0,2}$') {
        throw 'Invalid encoded writer request.'
    }
    $systemPowerShell = [IO.Path]::Combine([Environment]::GetFolderPath('System'), 'WindowsPowerShell\v1.0\powershell.exe')
    if (-not [IO.File]::Exists($systemPowerShell)) { throw 'System Windows PowerShell was not found.' }
    $phase = 'authorization'
    [Console]::Out.WriteLine('KCB_STAGE:authorization_requested')
    $writer = Start-Process -FilePath $systemPowerShell -Verb RunAs -WindowStyle Hidden -ArgumentList @('-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', $writerCommand) -Wait -PassThru
    $phase = 'writer_exit'
    [Console]::Out.WriteLine('KCB_STAGE:writer_exited')
    if ($null -eq $writer.ExitCode) { throw 'The writer exit code was unavailable.' }
    exit $writer.ExitCode
}
catch {
    $failure = $_.Exception
    $exception = $failure
    $nativeErrorCode = $null
    while ($null -ne $exception) {
        if ($exception -is [ComponentModel.Win32Exception]) { $nativeErrorCode = $exception.NativeErrorCode; break }
        $exception = $exception.InnerException
    }
    $details = @{ phase = $phase; errorType = $failure.GetType().FullName; hresult = $failure.HResult; nativeErrorCode = $nativeErrorCode } | ConvertTo-Json -Compress
    [Console]::Error.WriteLine('KCB_ERROR:' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($details)))
    if ($nativeErrorCode -eq 1223) { exit 1223 }
    exit 38
}
