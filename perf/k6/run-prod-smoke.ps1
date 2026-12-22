<#
.SYNOPSIS
  READ-ONLY production smoke test (1 VU, 2 iterations, GET only). NEEDS THE OWNER'S APPROVAL FOR
  EACH RUN. Never run any other script of this suite against production.
.DESCRIPTION
  Without -SignedIn: checks that the site loads and that the API refuses unauthenticated calls.
  With -SignedIn: you paste the value of YOUR OWN "__Host-hrdb_session" cookie (browser DevTools,
  Application > Cookies) at the prompt. It is kept in memory for this one k6 process only, never
  written to disk or to the report. Sign out of HRDB in the browser afterwards (this revokes it).
.EXAMPLE
  .\perf\k6\run-prod-smoke.ps1 -BaseUrl https://<production host>
  .\perf\k6\run-prod-smoke.ps1 -BaseUrl https://<production host> -SignedIn
#>
param(
  [Parameter(Mandatory = $true)][string]$BaseUrl,
  [switch]$SignedIn
)
$ErrorActionPreference = 'Stop'
if ($BaseUrl -notmatch '^https://[^/?#]+$') { throw 'BaseUrl must be https://<host> with no path.' }
$answer = Read-Host "Type RUN READ-ONLY SMOKE to confirm you have approval to send about 20 GET requests to $BaseUrl"
if ($answer -ne 'RUN READ-ONLY SMOKE') { Write-Host 'Not confirmed; nothing sent.'; exit 1 }

$k6 = (Get-Command k6 -ErrorAction SilentlyContinue).Source
if (-not $k6 -and (Test-Path 'C:\Program Files\k6\k6.exe')) { $k6 = 'C:\Program Files\k6\k6.exe' }
if (-not $k6) { foreach ($c in @($env:K6_EXE, (Join-Path $env:USERPROFILE 'tools\k6\k6.exe'))) { if ($c -and (Test-Path $c)) { $k6 = $c; break } } }
if (-not $k6) { throw 'k6 is not installed.' }
$suite = $PSScriptRoot
$results = Join-Path $suite 'results'
New-Item -ItemType Directory -Force $results | Out-Null

$env:TARGET = 'prod-smoke'; $env:PROD_BASE_URL = $BaseUrl; $env:RESULTS_DIR = $results; $env:K6_NO_USAGE_REPORT = 'true'
# Native tools write progress to stderr; in Windows PowerShell 5.1 that must not count as an error.
$ErrorActionPreference = 'Continue'
try {
  if ($SignedIn) {
    $secure = Read-Host 'Paste your own __Host-hrdb_session cookie value (input hidden)' -AsSecureString
    $env:HRDB_SESSION = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
  }
  Push-Location (Split-Path $suite -Parent | Split-Path -Parent)
  & $k6 run --no-usage-report (Join-Path $suite 'scenarios\prod-smoke.js')
  $code = $LASTEXITCODE
} finally {
  Pop-Location
  Remove-Item Env:HRDB_SESSION, Env:TARGET, Env:PROD_BASE_URL, Env:RESULTS_DIR, Env:K6_NO_USAGE_REPORT -ErrorAction SilentlyContinue
}
node (Join-Path $suite 'tools\scan-results.mjs') $results
if ($SignedIn) { Write-Host 'Now sign out of HRDB in the browser: that revokes the session you pasted.' }
exit $code
