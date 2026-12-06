<#
.SYNOPSIS
  Starts Video Recall Coach on this computer and opens it in the browser.

.EXAMPLE
  .\start.ps1                 Your real notes (data\recall.db), http://127.0.0.1:8791
.EXAMPLE
  .\start.ps1 -Demo           Demo mode: separate database, simulated clock, demo model
.EXAMPLE
  .\start.ps1 -Demo -Fresh    Demo mode with an empty demo database
.EXAMPLE
  .\start.ps1 -NewToken       Writes a random access token into .env (VRC_AUTH_TOKEN) and exits
#>
param(
  [switch]$Demo,
  [switch]$Fresh,
  [switch]$Live,
  [switch]$NoBrowser,
  [int]$Port = 0,
  [switch]$NewToken
)

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

# First run: create .env from the documented template. It holds no secrets until you add them.
if (-not (Test-Path -LiteralPath '.env')) {
  Copy-Item -LiteralPath '.env.example' -Destination '.env'
  Write-Host 'Created .env from .env.example. Open it to connect LiteLLM, Telegram and phone access.'
}

if ($NewToken) {
  # The token goes straight into .env and is never shown on screen.
  $envPath = Join-Path $PSScriptRoot '.env'
  $lines = @(Get-Content -LiteralPath $envPath)
  $index = -1
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '^\s*VRC_AUTH_TOKEN\s*=(.*)$') {
      $index = $i
      $current = ($Matches[1] -replace '\s#.*$', '').Trim().Trim('"').Trim("'")
      if ($current) {
        Write-Host 'VRC_AUTH_TOKEN already has a value in .env. Nothing was changed.' -ForegroundColor Yellow
        Write-Host 'To replace it, delete the old value in .env first. Then sign in again on every device and update the n8n credential.'
        exit 1
      }
    }
  }
  $bytes = New-Object byte[] 30
  $rng = [System.Security.Cryptography.RNGCryptoServiceProvider]::Create()
  $rng.GetBytes($bytes)
  $rng.Dispose()
  $token = [Convert]::ToBase64String($bytes).Replace('+', '-').Replace('/', '_').TrimEnd('=')
  if ($index -ge 0) { $lines[$index] = "VRC_AUTH_TOKEN=$token" } else { $lines += "VRC_AUTH_TOKEN=$token" }
  [System.IO.File]::WriteAllLines($envPath, [string[]]$lines, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host 'A new access token was written to .env (VRC_AUTH_TOKEN). It is not shown here.'
  Write-Host 'Open .env to copy it when your phone asks for it, or for the n8n credential. Restart the app to use it.'
  exit 0
}

# Node.js 22.13 or newer is the only thing the app needs.
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Write-Host 'Node.js is not installed (or not on PATH).' -ForegroundColor Red
  Write-Host 'Install the current Node.js LTS (22 or newer) from https://nodejs.org, then run this again.'
  exit 1
}
$versionText = (& node -v).Trim()
if ($versionText -match '^v(\d+)\.(\d+)') {
  $major = [int]$Matches[1]
  $minor = [int]$Matches[2]
  if ($major -lt 22 -or ($major -eq 22 -and $minor -lt 13)) {
    Write-Host "Node.js $versionText is too old. Video Recall Coach needs 22.13 or newer." -ForegroundColor Red
    Write-Host 'Install the current Node.js LTS from https://nodejs.org, then run this again.'
    exit 1
  }
}

if ($Fresh -and -not $Demo) {
  Write-Host '-Fresh only works together with -Demo. It never touches your real notes.' -ForegroundColor Red
  exit 1
}

$arguments = @('--disable-warning=ExperimentalWarning', 'src/server.js')
if ($Demo) { $arguments += '--demo' }
if ($Fresh) { $arguments += '--fresh' }
if ($Live) { $arguments += '--live' }
if (-not $NoBrowser) { $arguments += '--open' }
if ($Port -gt 0) { $arguments += @('--port', "$Port") }

& node @arguments
exit $LASTEXITCODE
