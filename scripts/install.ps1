param(
  [ValidatePattern('^\d+\.\d+\.\d+$')]
  [string]$Version = '0.4.3',
  [string]$CursorCli = ''
)

$ErrorActionPreference = 'Stop'
$assetName = "kiro-cursor-bridge-$Version.vsix"
$baseUrl = "https://github.com/rizetngan/kiro-cursor-bridge/releases/download/v$Version"
$downloadRoot = Join-Path $env:TEMP 'kiro-cursor-bridge'
New-Item -ItemType Directory -Path $downloadRoot -Force | Out-Null
$vsixPath = Join-Path $downloadRoot $assetName
$manifestPath = Join-Path $downloadRoot 'SHA256SUMS.txt'

Write-Host "Downloading Kiro Bridge v$Version..."
Invoke-WebRequest -Uri "$baseUrl/$assetName" -OutFile $vsixPath
Invoke-WebRequest -Uri "$baseUrl/SHA256SUMS.txt" -OutFile $manifestPath

$manifestLine = Get-Content $manifestPath | Where-Object { $_ -match [regex]::Escape($assetName) } | Select-Object -First 1
if (-not $manifestLine) { throw "SHA256SUMS.txt does not contain $assetName." }

$expected = ($manifestLine -split '\s+')[0].ToLowerInvariant()
$actual = (Get-FileHash -Path $vsixPath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($expected -ne $actual) { throw "SHA-256 mismatch. Expected $expected; got $actual." }

Write-Host "SHA-256 verified: $actual"

if (-not $CursorCli) {
  $command = Get-Command -Name 'cursor.cmd','cursor' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($command) {
    $CursorCli = if ($command.Source) { $command.Source } else { $command.Definition }
  }
}

if (-not $CursorCli) {
  $candidates = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\Cursor\bin\cursor.cmd'),
    (Join-Path $env:ProgramFiles 'Cursor\bin\cursor.cmd'),
    (Join-Path $env:ProgramFiles 'Cursor\resources\app\bin\cursor.cmd')
  ) | Where-Object { $_ -and (Test-Path $_) }
  if ($candidates.Count) { $CursorCli = $candidates[0] }
}

if ($CursorCli) {
  Write-Host 'Installing into the selected Cursor profile...'
  & $CursorCli --install-extension $vsixPath --force
  if ($LASTEXITCODE -ne 0) { throw "Cursor CLI installation failed with exit code $LASTEXITCODE." }
  Write-Host 'Installed. Reload Cursor, then open the Kiro Bridge panel.'
} else {
  Write-Host 'The VSIX is downloaded and verified, but the Cursor CLI was not found.'
  Write-Host "Open Cursor > Extensions > ... > Install from VSIX... and select: $vsixPath"
}
