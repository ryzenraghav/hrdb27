<#
.SYNOPSIS
  Run one HRDB k6 test against the LOCAL THROWAWAY environment (tools/local-env.sh up).
.DESCRIPTION
  Every scenario here is local-only (the scripts' guard refuses anything else). The production smoke
  is a separate script, run-prod-smoke.ps1, and needs the owner's approval for each run.
  Results: perf/k6/results (git-ignored): <scenario>-local-<profile>-<time>.json and .md, then a scan
  for tokens, e-mail addresses, phone numbers and ids (the run fails if anything is found).
.EXAMPLE
  .\perf\k6\run.ps1 smoke
  .\perf\k6\run.ps1 load -Profile short
  .\perf\k6\run.ps1 soak -Profile full -SoakHours 4
#>
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [ValidateSet('smoke', 'load', 'peak', 'stress', 'spike', 'soak', 'auth', 'rate-limit-import', 'csv-import', 'db-writes', 'prod-smoke-local')]
  [string]$Scenario,
  [ValidateSet('full', 'short')]
  [string]$Profile = 'full',
  [string]$Root = $env:HRDB_PERF_ROOT,
  [double]$SoakHours = 2,
  [switch]$NoWrites
)
$ErrorActionPreference = 'Stop'
if (-not $Root) { throw 'Give -Root <the folder used with local-env.ps1 up>, or set $env:HRDB_PERF_ROOT.' }
$state = Join-Path $Root 'state.json'
if (-not (Test-Path $state)) { throw "No local environment at $Root (run .\perf\k6\local-env.ps1 up first)." }

$k6 = (Get-Command k6 -ErrorAction SilentlyContinue).Source
if (-not $k6 -and (Test-Path 'C:\Program Files\k6\k6.exe')) { $k6 = 'C:\Program Files\k6\k6.exe' }
if (-not $k6) { foreach ($c in @($env:K6_EXE, (Join-Path $env:USERPROFILE 'tools\k6\k6.exe'))) { if ($c -and (Test-Path $c)) { $k6 = $c; break } } }
if (-not $k6) { throw 'k6 is not installed: winget install --id GrafanaLabs.k6 -e' }

$suite = $PSScriptRoot
$scripts = @{
  'smoke' = 'scenarios\smoke.js'; 'load' = 'scenarios\load.js'; 'peak' = 'scenarios\peak.js'
  'stress' = 'scenarios\stress.js'; 'spike' = 'scenarios\spike.js'; 'soak' = 'scenarios\soak.js'
  'auth' = 'focused\auth.js'; 'rate-limit-import' = 'focused\rate-limit-import.js'
  'csv-import' = 'focused\csv-import.js'; 'db-writes' = 'focused\db-writes.js'
  'prod-smoke-local' = 'scenarios\prod-smoke.js'
}
$results = Join-Path $suite 'results'
New-Item -ItemType Directory -Force $results | Out-Null

if ($Scenario -eq 'auth') {
  # The auth test revokes its reserved user's spare sessions: mint fresh ones first.
  & (Join-Path $suite 'local-env.ps1') mint -Root $Root
  if ($LASTEXITCODE -ne 0) { throw 'minting sessions failed' }
}

$vars = @{
  TARGET = 'local'; PROFILE = $Profile; HRDB_PERF_STATE = $state; RESULTS_DIR = $results
  K6_NO_USAGE_REPORT = 'true'; SOAK_HOURS = "$SoakHours"; WRITES = $(if ($NoWrites) { 'off' } else { 'on' })
}
foreach ($k in $vars.Keys) { Set-Item "Env:$k" $vars[$k] }
# Native tools write progress to stderr; in Windows PowerShell 5.1 that must not count as an error.
$ErrorActionPreference = 'Continue'
try {
  Push-Location (Split-Path $suite -Parent | Split-Path -Parent)
  & $k6 run --no-usage-report (Join-Path $suite $scripts[$Scenario])
  $code = $LASTEXITCODE
} finally {
  Pop-Location
  foreach ($k in $vars.Keys) { Remove-Item "Env:$k" -ErrorAction SilentlyContinue }
}
node (Join-Path $suite 'tools\scan-results.mjs') $results
if ($LASTEXITCODE -ne 0) { Write-Warning 'The results scan found sensitive-looking content; do not share these files.'; exit 3 }
Write-Host "k6 exit code $code (0 = all thresholds passed, 99 = a threshold failed or a threshold stopped the run, 107 = script error, 108 = aborted by the guard)"
exit $code
