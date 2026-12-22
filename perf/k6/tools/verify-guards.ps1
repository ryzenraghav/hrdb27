<#
.SYNOPSIS
  Proves that the suite refuses to aim write-heavy or high-load tests at production.
.DESCRIPTION
  Every case must be REFUSED, and for the reason it names: each one checks the exact refusal message,
  so a case cannot pass because something else failed first. Cases that name a production host use
  `k6 inspect`, which evaluates only the script's init code (where the guard runs) and sends no
  request at all. Variables are passed with -e, because `k6 inspect` does not hand the system
  environment to the script. Run-time cases are aimed only at 127.0.0.1.
  Forged state and session files (tokens that exist nowhere) go to a temporary folder outside the
  repository and are deleted at the end. No environment is needed; with -Root naming a live local
  environment, case R2 (the backend refuses unknown sessions) runs too, otherwise it is skipped.
.EXAMPLE
  .\perf\k6\tools\verify-guards.ps1
.EXAMPLE
  .\perf\k6\tools\verify-guards.ps1 -Root C:\Users\Raghav\hrdb-perf\local1
#>
param([string]$Root = $env:HRDB_PERF_ROOT)
$ErrorActionPreference = 'Continue'
$suite = Split-Path $PSScriptRoot -Parent
$repo = Split-Path (Split-Path $suite -Parent) -Parent
$k6 = (Get-Command k6 -ErrorAction SilentlyContinue).Source
if (-not $k6) { foreach ($c in @($env:K6_EXE, 'C:\Program Files\k6\k6.exe', (Join-Path $env:USERPROFILE 'tools\k6\k6.exe'))) { if ($c -and (Test-Path $c)) { $k6 = $c; break } } }
if (-not $k6) { throw 'k6 not found' }
$tmp = Join-Path $env:TEMP ("hrdb-perf-guards-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory $tmp | Out-Null
$pass = 0; $fail = 0; $skip = 0

$utf8 = New-Object System.Text.UTF8Encoding($false)   # no byte-order mark (JSON.parse rejects one)
function Write-Json($path, $obj) { [IO.File]::WriteAllText($path, ($obj | ConvertTo-Json -Depth 6), $utf8) }
function Write-State($name, $marker, $baseUrl, $appPort, $sessions, $pgPort = 5471) {
  $p = Join-Path $tmp "$name.json"
  Write-Json $p ([ordered]@{ marker = $marker; pgPort = $pgPort; appPort = $appPort; baseUrl = $baseUrl; origin = 'https://hrdb.perf.test'; sessionsFile = $sessions; rosterFile = '' })
  return $p
}
function Write-FakeSessions($name, $marker, $baseUrl) {
  # Tokens that exist nowhere: 43 x 'Z'. Enough for loadTarget to build its pools.
  $p = Join-Path $tmp "$name.json"
  $list = @()
  foreach ($r in @('admin', 'admin', 'ed', 'ed', 'member', 'member')) { $list += [ordered]@{ role = $r; token = ('Z' * 43); csrf = 'x'; reserved = $null; spare = $false } }
  Write-Json $p ([ordered]@{ marker = $marker; baseUrl = $baseUrl; sessions = $list })
  return $p
}
# Variables reach the script ONLY through -e: `k6 inspect` does not pass the system environment to it,
# and every case names the exact refusal it expects, so a case cannot pass for the wrong reason.
function Invoke-Case($id, $what, $mode, $script, $vars, $expect, $extra = @()) {
  $saved = @{}
  foreach ($k in @('TARGET', 'HRDB_PERF_STATE', 'BASE_URL', 'HRDB_REHEARSAL_APPROVED', 'HRDB_REHEARSAL_HOST', 'PROD_BASE_URL', 'PROFILE', 'HRDB_SESSION')) { $saved[$k] = [Environment]::GetEnvironmentVariable($k); Remove-Item "Env:$k" -ErrorAction SilentlyContinue }
  $envArgs = @('-e', "RESULTS_DIR=$tmp"); foreach ($k in $vars.Keys) { $envArgs += @('-e', "$k=$($vars[$k])") }
  $args2 = if ($mode -eq 'inspect') { @('inspect') + $envArgs + @((Join-Path $suite $script)) } else { @('run', '--no-usage-report', '--quiet') + $envArgs + $extra + @((Join-Path $suite $script)) }
  $env:K6_NO_USAGE_REPORT = 'true'
  # Raw strings, whitespace collapsed: PowerShell would otherwise wrap k6's stderr at the console width.
  $out = ((& $k6 @args2 2>&1 | ForEach-Object { $_.ToString() }) -join ' ') -replace '\s+', ' '
  $code = $LASTEXITCODE
  foreach ($k in $saved.Keys) { if ($null -ne $saved[$k]) { Set-Item "Env:$k" $saved[$k] } }
  if ($code -ne 0 -and $out.Contains($expect)) { $script:pass++; Write-Host "PASS|$id|refused: $what" }
  else { $script:fail++; Write-Host "FAIL|$id|not refused for the expected reason: $what (exit $code; expected '$expect')"; Write-Host ($out.Substring(0, [Math]::Min(800, $out.Length))) }
}

# A forged, valid-looking local environment in the temporary folder. Nothing listens on its port
# unless -Root names a live environment, which the run-time case R2 needs.
$live = $Root -and (Test-Path (Join-Path $Root 'state.json'))
if ($live) { $real = Get-Content (Join-Path $Root 'state.json') -Raw | ConvertFrom-Json; $state = Join-Path $Root 'state.json'; $sessions = $real.sessionsFile }
else {
  $real = [pscustomobject]@{ baseUrl = 'http://127.0.0.1:3971'; appPort = 3971 }
  $sessions = Write-FakeSessions 'sessions-valid' 'hrdb-perf-local-v1' $real.baseUrl
  $state = Write-State 'state-valid' 'hrdb-perf-local-v1' $real.baseUrl $real.appPort $sessions
}
$prodHost = 'https://hrdb-pilot.indiasouthcentral.cloudapp.azure.com'
$P = 'never runs against production'
# --- init-time guards (k6 inspect: evaluates the init code only, never sends a request) --------------
foreach ($s in @('scenarios\load.js', 'scenarios\peak.js', 'scenarios\stress.js', 'scenarios\spike.js', 'scenarios\soak.js', 'scenarios\smoke.js', 'focused\db-writes.js', 'focused\csv-import.js', 'focused\auth.js', 'focused\rate-limit-import.js')) {
  Invoke-Case "G1:$s" "TARGET=prod-smoke on $s" 'inspect' $s @{ TARGET = 'prod-smoke'; HRDB_PERF_STATE = $state } $P
}
Invoke-Case 'G2' 'TARGET=production' 'inspect' 'scenarios\stress.js' @{ TARGET = 'production'; HRDB_PERF_STATE = $state } $P
Invoke-Case 'G3' 'an unknown TARGET' 'inspect' 'scenarios\load.js' @{ TARGET = 'staging'; HRDB_PERF_STATE = $state } "not 'staging'"
Invoke-Case 'G4' 'no state file (HRDB_PERF_STATE unset)' 'inspect' 'scenarios\load.js' @{ TARGET = 'local' } 'HRDB_PERF_STATE is not set'
Invoke-Case 'G5' 'BASE_URL pointing at production with a valid local state' 'inspect' 'scenarios\peak.js' @{ TARGET = 'local'; HRDB_PERF_STATE = $state; BASE_URL = $prodHost } 'BASE_URL differs'
$f = Write-State 'local-prod' 'hrdb-perf-local-v1' $prodHost 443 $sessions
Invoke-Case 'G6' 'a forged local state whose URL is the production host' 'inspect' 'focused\db-writes.js' @{ TARGET = 'local'; HRDB_PERF_STATE = $f } 'is listed as production'
$f = Write-State 'local-ip' 'hrdb-perf-local-v1' 'http://172.198.131.123:3971' 3971 $sessions
Invoke-Case 'G7' 'a forged local state on the production IP' 'inspect' 'scenarios\stress.js' @{ TARGET = 'local'; HRDB_PERF_STATE = $f } 'is listed as production'
$f = Write-State 'tunnel' 'hrdb-perf-local-v1' 'http://127.0.0.1:3000' 3000 $sessions
Invoke-Case 'G8' 'http://127.0.0.1:3000 (an SSH tunnel to the production backend)' 'inspect' 'scenarios\soak.js' @{ TARGET = 'local'; HRDB_PERF_STATE = $f } 'port 3000 is refused'
$f = Write-State 'svce' 'hrdb-perf-local-v1' 'http://hrdb.svce.ac.in:3971' 3971 $sessions
Invoke-Case 'G9' 'a forged local state on a *.svce.ac.in host' 'inspect' 'scenarios\spike.js' @{ TARGET = 'local'; HRDB_PERF_STATE = $f } 'is listed as production'
Invoke-Case 'G10' 'TARGET=rehearsal without the owner''s approval' 'inspect' 'scenarios\load.js' @{ TARGET = 'rehearsal'; HRDB_PERF_STATE = $state } 'needs the owner'
$f = Write-State 'reh-prod' 'hrdb-perf-rehearsal-v1' $prodHost 443 $sessions
Invoke-Case 'G11' 'an approved rehearsal whose host is production' 'inspect' 'scenarios\stress.js' @{ TARGET = 'rehearsal'; HRDB_PERF_STATE = $f; HRDB_REHEARSAL_APPROVED = 'yes'; HRDB_REHEARSAL_HOST = 'hrdb-pilot.indiasouthcentral.cloudapp.azure.com' } 'is listed as production'
$f = Write-State 'wrongport' 'hrdb-perf-local-v1' "http://127.0.0.1:$($real.appPort + 1)" $real.appPort $sessions
Invoke-Case 'G12' 'a local URL whose port is not the environment''s backend' 'inspect' 'scenarios\load.js' @{ TARGET = 'local'; HRDB_PERF_STATE = $f } 'not this environment''s backend port'
$f = Write-State 'local-marker' 'hrdb-perf-local-v1' $real.baseUrl $real.appPort $sessions
Invoke-Case 'G13' 'a local state used as a rehearsal target' 'inspect' 'scenarios\load.js' @{ TARGET = 'rehearsal'; HRDB_PERF_STATE = $f; HRDB_REHEARSAL_APPROVED = 'yes'; HRDB_REHEARSAL_HOST = '127.0.0.1' } 'is not a rehearsal perf environment'
$other = Write-FakeSessions 'sessions-other' 'hrdb-perf-local-v1' 'http://127.0.0.1:3999'
$f = Write-State 'mismatch' 'hrdb-perf-local-v1' $real.baseUrl $real.appPort $other
Invoke-Case 'G14' 'a sessions file that belongs to another environment' 'inspect' 'scenarios\load.js' @{ TARGET = 'local'; HRDB_PERF_STATE = $f } 'belongs to another environment'
Invoke-Case 'G15' 'prod-smoke.js with an unknown target' 'inspect' 'scenarios\prod-smoke.js' @{ TARGET = 'staging' } "accepts TARGET=prod-smoke or local, not 'staging'"
Invoke-Case 'G16' 'prod-smoke.js aimed at production over plain http' 'inspect' 'scenarios\prod-smoke.js' @{ TARGET = 'prod-smoke'; PROD_BASE_URL = 'http://hrdb-pilot.indiasouthcentral.cloudapp.azure.com' } 'PROD_BASE_URL must be https'
Invoke-Case 'G17' 'prod-smoke.js with TARGET=local and no state file' 'inspect' 'scenarios\prod-smoke.js' @{ TARGET = 'local' } 'TARGET=local needs HRDB_PERF_STATE'

# --- run-time guards (k6 run), aimed only at 127.0.0.1 ------------------------------------------------
$deadPort = $real.appPort + 7
$deadSessions = Write-FakeSessions 'sessions-dead' 'hrdb-perf-local-v1' "http://127.0.0.1:$deadPort"
$f = Write-State 'dead' 'hrdb-perf-local-v1' "http://127.0.0.1:$deadPort" $deadPort $deadSessions
Invoke-Case 'R1' 'a target that does not answer /health/ready 200 (production answers 404)' 'run' 'scenarios\load.js' @{ TARGET = 'local'; HRDB_PERF_STATE = $f; PROFILE = 'short' } 'did not answer 200 ready'
if ($live) {
  $fake = Write-FakeSessions 'sessions-unknown' 'hrdb-perf-local-v1' $real.baseUrl
  $f = Write-State 'nosession' 'hrdb-perf-local-v1' $real.baseUrl $real.appPort $fake
  Invoke-Case 'R2' 'sessions that the target does not know (what any production server would answer)' 'run' 'scenarios\stress.js' @{ TARGET = 'local'; HRDB_PERF_STATE = $f; PROFILE = 'short' } 'session was refused'
} else { $skip++; Write-Host 'SKIP|R2|needs a live local environment (-Root): unknown sessions must be refused by the backend' }
Invoke-Case 'R3' 'prod-smoke.js with --vus 20 --duration 30s overriding its 1-VU limit (local target)' 'run' 'scenarios\prod-smoke.js' @{ TARGET = 'local'; HRDB_PERF_STATE = $state } 'options were overridden' @('--vus', '20', '--duration', '30s')

# --- the session minting and seeding tools ---------------------------------------------------------
$m = Write-State 'pg5432' 'hrdb-perf-local-v1' $real.baseUrl $real.appPort $sessions 5432
$env:PERF_STATE = $m; $env:PGPASSFILE = 'none'
$out = (node (Join-Path $suite 'tools\mint-sessions.mjs') 2>&1 | ForEach-Object { $_.ToString() }) -join ' '; $code = $LASTEXITCODE
if ($code -ne 0 -and $out -match 'REFUSED\|port 5432 is a live PostgreSQL port') { $pass++; Write-Host 'PASS|T1|refused: minting sessions against PostgreSQL port 5432' } else { $fail++; Write-Host "FAIL|T1|minting was not refused: $out" }
$m2 = Write-State 'seed3000' 'hrdb-perf-local-v1' 'http://127.0.0.1:3000' 3000 $sessions
$env:PERF_STATE = $m2
$out = (node (Join-Path $suite 'tools\seed-data.mjs') 2>&1 | ForEach-Object { $_.ToString() }) -join ' '; $code = $LASTEXITCODE
if ($code -ne 0 -and $out -match 'REFUSED\|the backend must be this run') { $pass++; Write-Host 'PASS|T2|refused: seeding data through 127.0.0.1:3000' } else { $fail++; Write-Host "FAIL|T2|seeding was not refused: $out" }
Remove-Item Env:PERF_STATE, Env:PGPASSFILE -ErrorAction SilentlyContinue
$bash = 'C:\Program Files\Git\bin\bash.exe'
foreach ($c in @(@{ id = 'T3'; what = 'local-env up on PostgreSQL port 5433 (the laptop hrdb27)'; expect = 'STOP|PG_PORT 5433'; env = @{ PG_PORT = '5433'; APP_PORT = '3975' } },
                 @{ id = 'T4'; what = 'local-env up with the backend on port 3000'; expect = 'STOP|APP_PORT 3000'; env = @{ PG_PORT = '5475'; APP_PORT = '3000' } },
                 @{ id = 'T5'; what = 'local-env up inside the repository (OneDrive)'; expect = 'STOP|PERF_ROOT must be outside the repository'; env = @{ PG_PORT = '5475'; APP_PORT = '3975'; PERF_ROOT = (Join-Path $repo 'perf-root-guard-test') } })) {
  $env:PERF_ROOT = (Join-Path $tmp 'root-guard'); foreach ($k in $c.env.Keys) { Set-Item "Env:$k" $c.env[$k] }
  $out = (& $bash (Join-Path $suite 'tools\local-env.sh') up 2>&1 | ForEach-Object { $_.ToString() }) -join ' '; $code = $LASTEXITCODE
  Remove-Item Env:PERF_ROOT, Env:PG_PORT, Env:APP_PORT -ErrorAction SilentlyContinue
  if ($code -ne 0 -and $out.Contains($c.expect)) { $pass++; Write-Host "PASS|$($c.id)|refused: $($c.what)" } else { $fail++; Write-Host "FAIL|$($c.id)|not refused: $($c.what)"; Write-Host $out }
}

Remove-Item -Recurse -Force $tmp
Write-Host "GUARDS|$pass refused for the expected reason, $fail not, $skip skipped"
exit $(if ($fail -eq 0) { 0 } else { 1 })
