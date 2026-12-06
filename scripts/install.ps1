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

$targetPluginDir = Join-Path $resolvedAntigravityPluginsDir "live-push"
$managedMarkerName = ".live-push-managed.json"
$existingPlugin = $null
if (Test-Path -LiteralPath $resolvedAntigravityPluginsDir -PathType Container) {
  # Inspect the directory entry, not whether its target resolves. This also finds dangling links.
  $existingPlugin = Get-ChildItem -LiteralPath $resolvedAntigravityPluginsDir -Filter "live-push" -Force |
    Where-Object Name -EQ "live-push"
}
if ($null -ne $existingPlugin) {
  $isLink = $existingPlugin.LinkType -in @("Junction", "SymbolicLink")
  $isManagedDir = (-not $isLink) -and
    ($existingPlugin.Attributes -band [System.IO.FileAttributes]::Directory) -and
    (Test-Path -LiteralPath (Join-Path $targetPluginDir $managedMarkerName) -PathType Leaf)
  if (-not $isLink -and -not $isManagedDir) {
    throw "Cannot install over '$targetPluginDir': it is not managed by live-push. Move it aside and rerun the installer."
  }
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

# 2. Reinforce user-private permissions on token if present
$tokenPath = Join-Path $resolvedLivePushHome "token"
if (Test-Path -LiteralPath $tokenPath) {
  & (Join-Path $PSScriptRoot "set-private-token-acl.ps1") -TokenPath $tokenPath
}

# 3. Link omp-plugin via omp plugin link
if (-not $SkipOmpLink) {
  & $resolvedOmpCmd plugin link $ompPluginDir
  if ($LASTEXITCODE -ne 0) {
    throw "omp plugin link failed with exit code $LASTEXITCODE"
  }
}

# 4. Install antigravity-plugin as a real directory into <AntigravityPluginsDir>\live-push
#    (Go language_server.exe skips Windows NTFS junctions during plugin discovery.)
if (-not (Test-Path -LiteralPath $resolvedAntigravityPluginsDir -PathType Container)) {
  New-Item -ItemType Directory -Force -Path $resolvedAntigravityPluginsDir | Out-Null
}

if ($null -ne $existingPlugin) {
  if ($existingPlugin.LinkType -in @("Junction", "SymbolicLink")) {
    if ($existingPlugin.Attributes -band [System.IO.FileAttributes]::Directory) {
      [System.IO.Directory]::Delete($targetPluginDir, $false)
    } else {
      [System.IO.File]::Delete($targetPluginDir)
    }
  } else {
    Remove-Item -LiteralPath $targetPluginDir -Recurse -Force
  }
}

New-Item -ItemType Directory -Force -Path $targetPluginDir | Out-Null
Get-ChildItem -LiteralPath $antigravityPluginDir -Force |
  Where-Object Name -NE "test" |
  ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination $targetPluginDir -Recurse -Force
  }

$managedMarkerPath = Join-Path $targetPluginDir $managedMarkerName
$managedMarkerObj = [ordered]@{
  managed_by   = "live-push"
  source       = $antigravityPluginDir
  installed_at = [DateTime]::UtcNow.ToString("o")
}
$managedMarkerJson = ($managedMarkerObj | ConvertTo-Json -Depth 2) + "`n"
[System.IO.File]::WriteAllText($managedMarkerPath, $managedMarkerJson, $utf8NoBom)

Write-Output "live-push install complete."
Write-Output "  runtime.json: $runtimeManifestPath"
Write-Output "  antigravity-plugin (directory): $targetPluginDir"
if (-not $SkipOmpLink) {
  Write-Output "  omp-plugin linked via: $resolvedOmpCmd plugin link $ompPluginDir"
}
Write-Output ""
Write-Output "One-time manual step required (config.json is never modified automatically):"
Write-Output '  In ~/.gemini/config/config.json, set sidecars["live-push/bridge"].enabled = true'
