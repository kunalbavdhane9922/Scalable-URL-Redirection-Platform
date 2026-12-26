# load-tests/run-all.ps1
#
# Runs the full k6 suite against the local edge: smoke -> load -> stress.
# Reads ADMIN_API_KEY and METRICS_TOKEN from the repo .env without printing them.
#
# Usage (from anywhere):
#   powershell -ExecutionPolicy Bypass -File load-tests/run-all.ps1
#   powershell -ExecutionPolicy Bypass -File load-tests/run-all.ps1 -BaseUrl http://localhost:8080

param(
  [string]$K6 = 'C:\Program Files\k6\k6.exe',
  [string]$BaseUrl = 'http://localhost:8080'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $root '.env'
$script = Join-Path $PSScriptRoot 'load-test.js'
$results = Join-Path $PSScriptRoot 'results'

New-Item -ItemType Directory -Force -Path $results | Out-Null

function Read-EnvValue([string]$name) {
  if (-not (Test-Path $envFile)) { return '' }
  $line = Get-Content $envFile |
    Where-Object { $_ -match "^$name=" } |
    Select-Object -First 1
  if (-not $line) { return '' }
  return ($line -split '=', 2)[1].Trim()
}

$adminKey = Read-EnvValue 'ADMIN_API_KEY'
$metricsToken = Read-EnvValue 'METRICS_TOKEN'

if (-not (Test-Path $K6)) {
  throw "k6 not found at $K6. Pass -K6 <path> to override."
}

function Invoke-Profile([string]$profile, [string]$outFile) {
  Write-Host "`n=== PROFILE=$profile ===" -ForegroundColor Cyan
  & $K6 run `
    -e "BASE_URL=$BaseUrl" `
    -e "PROFILE=$profile" `
    -e "ADMIN_API_KEY=$adminKey" `
    -e "METRICS_TOKEN=$metricsToken" `
    -e "SUMMARY_OUT=$outFile" `
    $script | Out-Host
  return $LASTEXITCODE
}

$smokeExit = Invoke-Profile 'smoke' (Join-Path $results '01-smoke.json')
if ($smokeExit -ne 0) {
  throw "Smoke profile failed (exit $smokeExit). Fix the stack/script before running load."
}

$loadExit = Invoke-Profile 'load' (Join-Path $results '02-load.json')
$stressExit = Invoke-Profile 'stress' (Join-Path $results '03-stress.json')

Write-Host "`nAll profiles finished." -ForegroundColor Green
Write-Host "  smoke  exit: $smokeExit"
Write-Host "  load   exit: $loadExit  (non-zero means an SLO threshold failed)"
Write-Host "  stress exit: $stressExit"
Write-Host "  results: $results"
