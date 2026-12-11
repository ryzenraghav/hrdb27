<#
.SYNOPSIS
  Verifies the connection to the live HRDB database, then runs the read-only audit (audit_live.sql).

.DESCRIPTION
  - Credentials come only from the libpq password file (PGPASSFILE; default
    %APPDATA%\postgresql\pgpass.conf, created by set-pgpass.ps1). psql runs with -w, so it never prompts
    and never takes a password on the command line.
  - The session is forced read-only (default_transaction_read_only=on) with a statement timeout,
    so the audit cannot modify data, schema or roles.
  - Output goes to audit-output/ (git-ignored).

  Usage:
    powershell -ExecutionPolicy Bypass -File scripts/db/audit-live.ps1                 # as postgres
    powershell -ExecutionPolicy Bypass -File scripts/db/audit-live.ps1 -Role hrdb_app  # as the app role
    powershell -ExecutionPolicy Bypass -File scripts/db/audit-live.ps1 -VerifyOnly
#>
param(
  [string]$Role = 'postgres',
  [string]$PgHost = 'localhost',
  [int]$Port = 5433,
  [string]$Database = 'hrdb27',
  [switch]$VerifyOnly
)
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')

if (-not $env:PGPASSFILE) { $env:PGPASSFILE = Join-Path $env:APPDATA 'postgresql\pgpass.conf' }
if (-not (Test-Path $env:PGPASSFILE)) {
  throw "Password file not found: $env:PGPASSFILE. Run scripts/db/set-pgpass.ps1 first."
}
$env:PGOPTIONS = '-c default_transaction_read_only=on -c statement_timeout=30000'
$env:PGCONNECT_TIMEOUT = '10'
$env:PGAPPNAME = 'hrdb-audit'
Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue  # only the password file is used

$psql = (Get-Command psql -ErrorAction SilentlyContinue).Source
if (-not $psql) {
  $psql = Get-ChildItem 'C:\Program Files\PostgreSQL\*\bin\psql.exe' -ErrorAction SilentlyContinue |
          Sort-Object { [int]$_.Directory.Parent.Name } -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if (-not $psql) { throw 'psql not found. Add the PostgreSQL bin folder to PATH.' }

$conn = @('-X', '-w', '-h', $PgHost, '-p', "$Port", '-U', $Role, '-d', $Database)

Write-Host "Verifying connection as $Role to $PgHost`:$Port/$Database ..."
$check = & $psql @conn -At -v ON_ERROR_STOP=1 -c "SELECT current_user || ' | read_only=' || current_setting('default_transaction_read_only') || ' | ' || split_part(version(), ' on ', 1)"
if ($LASTEXITCODE -ne 0) { throw "Connection failed for role $Role (see the psql error above)." }
Write-Host "  OK: $check"
if ($check -notmatch 'read_only=on') { throw 'Session is not read-only; refusing to run the audit.' }
if ($VerifyOnly) { return }

$outDir = Join-Path $root 'audit-output'
if (-not (Test-Path $outDir)) { New-Item -ItemType Directory -Path $outDir | Out-Null }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$out = Join-Path $outDir "audit-$Role-$stamp.txt"
$err = Join-Path $outDir "audit-$Role-$stamp.errors.txt"
$sql = Join-Path $PSScriptRoot 'audit_live.sql'
# Start-Process keeps psql's stderr out of PowerShell's error stream (5.1 would abort on it).
$psqlArgs = $conn + @('-v', 'ON_ERROR_STOP=0', '-v', 'ECHO=errors', '-f', "`"$sql`"")
$p = Start-Process -FilePath $psql -ArgumentList $psqlArgs -NoNewWindow -Wait -PassThru `
       -RedirectStandardOutput $out -RedirectStandardError $err
Write-Host "Audit written to $out (psql exit code $($p.ExitCode))"
if ((Get-Item $err).Length -gt 0) { Write-Host "Some statements failed; see $err" } else { Remove-Item $err }
