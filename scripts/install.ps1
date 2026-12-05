[CmdletBinding()]
param(
  [string]$LivePushHome = $env:LIVE_PUSH_HOME,
  [string]$OmpCmd = $env:LIVE_PUSH_OMP_CMD,
  [string]$AntigravityPluginsDir = $env:LIVE_PUSH_ANTIGRAVITY_PLUGINS_DIR,
  [string]$BunPath = $env:LIVE_PUSH_BUN,
  [switch]$SkipOmpLink
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Resolve-NonEmpty {
  param([string]$Value, [string]$Fallback)
  if ([string]::IsNullOrWhiteSpace($Value)) {
    return $Fallback
  }
  return $Value.Trim()
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$ompPluginDir = [System.IO.Path]::GetFullPath((Join-Path $repoRoot "omp-plugin"))
$antigravityPluginDir = [System.IO.Path]::GetFullPath((Join-Path $repoRoot "antigravity-plugin"))
$hubEntry = [System.IO.Path]::GetFullPath((Join-Path $repoRoot "hub\src\server.ts"))

if (-not (Test-Path -LiteralPath $ompPluginDir)) {
  throw "omp-plugin directory not found at $ompPluginDir"
}
if (-not (Test-Path -LiteralPath $antigravityPluginDir)) {
  throw "antigravity-plugin directory not found at $antigravityPluginDir"
}
if (-not (Test-Path -LiteralPath $hubEntry)) {
  throw "Hub entrypoint not found at $hubEntry"
}

$resolvedLivePushHome = [System.IO.Path]::GetFullPath(
  (Resolve-NonEmpty -Value $LivePushHome -Fallback (Join-Path $HOME ".live-push"))
)
$resolvedOmpCmd = Resolve-NonEmpty -Value $OmpCmd -Fallback "omp"
$resolvedAntigravityPluginsDir = [System.IO.Path]::GetFullPath(
  (Resolve-NonEmpty -Value $AntigravityPluginsDir -Fallback (Join-Path $HOME ".gemini\config\plugins"))
)

$bunCandidate = Resolve-NonEmpty -Value $BunPath -Fallback "bun"
if (Test-Path -LiteralPath $bunCandidate) {
  $resolvedBunPath = [System.IO.Path]::GetFullPath($bunCandidate)
} else {
  $cmdInfo = Get-Command $bunCandidate -ErrorAction Stop
  $resolvedBunPath = [System.IO.Path]::GetFullPath($cmdInfo.Source)
}

if (-not (Test-Path -LiteralPath $resolvedBunPath)) {
  throw "Bun executable not found at $resolvedBunPath"
}

# 1. Ensure LIVE_PUSH_HOME exists and write runtime.json (UTF-8 without BOM)
if (-not (Test-Path -LiteralPath $resolvedLivePushHome)) {
  New-Item -ItemType Directory -Force -Path $resolvedLivePushHome | Out-Null
}

$runtimeManifestPath = Join-Path $resolvedLivePushHome "runtime.json"
$manifestObj = [ordered]@{
  bun_path   = $resolvedBunPath
  hub_entry  = $hubEntry
  updated_at = [DateTime]::UtcNow.ToString("o")
}
$manifestJson = ($manifestObj | ConvertTo-Json -Depth 4) + "`n"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($runtimeManifestPath, $manifestJson, $utf8NoBom)

# 2. Reinforce user-private icacls permissions on token if present
$tokenPath = Join-Path $resolvedLivePushHome "token"
if (Test-Path -LiteralPath $tokenPath) {
  $currentUser = [System.Environment]::UserName
  $icaclsOutput = & icacls $tokenPath /inheritance:r /remove *S-1-1-0 *S-1-5-32-545 *S-1-5-11 /grant:r "${currentUser}:(R,W)" 2>&1
  if ($LASTEXITCODE -ne 0) {
    throw "icacls failed ($LASTEXITCODE): $icaclsOutput"
  }
}

# 3. Link omp-plugin via omp plugin link
if (-not $SkipOmpLink) {
  & $resolvedOmpCmd plugin link $ompPluginDir
  if ($LASTEXITCODE -ne 0) {
    throw "omp plugin link failed with exit code $LASTEXITCODE"
  }
}

# 4. Link/install antigravity-plugin into <AntigravityPluginsDir>\live-push
if (-not (Test-Path -LiteralPath $resolvedAntigravityPluginsDir)) {
  New-Item -ItemType Directory -Force -Path $resolvedAntigravityPluginsDir | Out-Null
}
$targetPluginDir = Join-Path $resolvedAntigravityPluginsDir "live-push"

if (Test-Path -LiteralPath $targetPluginDir) {
  $existing = Get-Item -LiteralPath $targetPluginDir -Force
  if ($existing.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
    [System.IO.Directory]::Delete($targetPluginDir, $false)
  } else {
    Remove-Item -LiteralPath $targetPluginDir -Recurse -Force
  }
}

$installMode = "junction"
try {
  New-Item -ItemType Junction -Path $targetPluginDir -Target $antigravityPluginDir | Out-Null
} catch {
  try {
    $installMode = "symlink"
    New-Item -ItemType SymbolicLink -Path $targetPluginDir -Target $antigravityPluginDir | Out-Null
  } catch {
    $installMode = "copy"
    Copy-Item -Path $antigravityPluginDir -Destination $targetPluginDir -Recurse -Force
  }
}

Write-Output "live-push install complete."
Write-Output "  runtime.json: $runtimeManifestPath"
Write-Output "  antigravity-plugin ($installMode): $targetPluginDir"
if (-not $SkipOmpLink) {
  Write-Output "  omp-plugin linked via: $resolvedOmpCmd plugin link $ompPluginDir"
}
Write-Output ""
Write-Output "One-time manual step required (config.json is never modified automatically):"
Write-Output '  In ~/.gemini/config/config.json, set sidecars["live-push/bridge"].enabled = true'
