<#
.SYNOPSIS
  HRDB k6 suite: create, inspect and delete the LOCAL THROWAWAY test environment (synthetic data only).
.DESCRIPTION
  Wraps perf/k6/tools/local-env.sh (Git Bash). Nothing here touches production, the laptop's live
  hrdb27 (port 5433) or the default PostgreSQL port 5432.
.EXAMPLE
  .\perf\k6\local-env.ps1 up -Root C:\Users\Raghav\hrdb-perf\local1
  .\perf\k6\local-env.ps1 status
  .\perf\k6\local-env.ps1 db-stats
  .\perf\k6\local-env.ps1 down
#>
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [ValidateSet('up', 'start', 'mint', 'status', 'restart-app', 'db-stats', 'db-reset-stats', 'monitor', 'down')]
  [string]$Command,
  [string]$Root = $env:HRDB_PERF_ROOT,
  [int]$PgPort = 5471,
  [int]$AppPort = 3971
)
$ErrorActionPreference = 'Stop'
if (-not $Root) { throw 'Give -Root <new folder outside the repository and OneDrive>, or set $env:HRDB_PERF_ROOT.' }
$bash = 'C:\Program Files\Git\bin\bash.exe'
if (-not (Test-Path $bash)) { throw "Git Bash not found at $bash" }
$script = Join-Path $PSScriptRoot 'tools\local-env.sh'
$env:PERF_ROOT = $Root
$env:PG_PORT = "$PgPort"
$env:APP_PORT = "$AppPort"
# Native tools write progress to stderr; in Windows PowerShell 5.1 that must not count as an error.
$ErrorActionPreference = 'Continue'
try {
  & $bash $script $Command
  $code = $LASTEXITCODE
} finally {
  Remove-Item Env:PERF_ROOT, Env:PG_PORT, Env:APP_PORT -ErrorAction SilentlyContinue
}
if ($Command -eq 'up' -and $code -eq 0) {
  Write-Host "Set for this PowerShell window:  `$env:HRDB_PERF_ROOT = '$Root'"
}
exit $code
