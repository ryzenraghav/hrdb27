# Applies every migration to a THROWAWAY local PostgreSQL cluster and runs the
# Phase 0 tests. Never touches a hosted database or your own Postgres server.
#
# Usage (from the hrdb27 folder):  powershell -ExecutionPolicy Bypass -File supabase/tests/run_local.ps1
# Needs PostgreSQL 15+ client and server binaries on PATH (initdb, pg_ctl, psql).

$ErrorActionPreference = 'Stop'
$root    = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$dataDir = Join-Path ([System.IO.Path]::GetTempPath()) ("hrdb-test-" + [guid]::NewGuid().ToString('N'))
$port    = 55433
$log     = Join-Path $dataDir 'server.log'

function Invoke-Psql([string]$user, [string]$db, [string[]]$extra) {
    & psql -h localhost -p $port -U $user -d $db -v ON_ERROR_STOP=1 -q @extra
    if ($LASTEXITCODE -ne 0) { throw "psql failed ($user/$db): $extra" }
}

try {
    & initdb -D $dataDir -U postgres -A trust -E UTF8 --locale=C | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'initdb failed' }
    # Start-Process with file redirection: the server inherits these file handles,
    # so nothing waits on a pipe that only closes when the server stops.
    $p = Start-Process -FilePath pg_ctl -NoNewWindow -PassThru `
        -ArgumentList @('-D', "`"$dataDir`"", '-o', "`"-p $port -c listen_addresses=localhost`"", '-l', "`"$log`"", '-w', 'start') `
        -RedirectStandardOutput (Join-Path $dataDir 'pg_ctl.out') -RedirectStandardError (Join-Path $dataDir 'pg_ctl.err')
    $null = $p.Handle   # Windows PowerShell only reports ExitCode if the handle was read
    $p.WaitForExit()
    & pg_isready -h localhost -p $port -q
    if ($LASTEXITCODE -ne 0) { throw "server did not start: $(Get-Content $log -Raw -ErrorAction SilentlyContinue)" }

    # A non-superuser migration role, like Supabase's postgres role.
    Invoke-Psql postgres postgres @('-c', 'CREATE ROLE migrator LOGIN CREATEROLE')
    Invoke-Psql postgres postgres @('-c', 'CREATE DATABASE hrdb OWNER migrator')

    Get-ChildItem (Join-Path $root 'supabase/migrations') -Filter '*.sql' | Sort-Object Name | ForEach-Object {
        Write-Host "migrate  $($_.Name)"
        Invoke-Psql migrator hrdb @('-1', '-f', $_.FullName)
    }

    Write-Host ''
    $out = & psql -h localhost -p $port -U postgres -d hrdb -v ON_ERROR_STOP=1 -f (Join-Path $root 'supabase/tests/phase0_tests.sql') 2>&1
    $failed = $LASTEXITCODE -ne 0
    $out | Where-Object { "$_".Trim() -ne '' } | ForEach-Object { Write-Host "$_" }
    if ($failed) { throw 'Phase 0 tests FAILED' }
}
finally {
    if (Test-Path $dataDir) {
        & pg_ctl -D $dataDir -m fast stop 2>$null | Out-Null
        Remove-Item -Recurse -Force $dataDir -ErrorAction SilentlyContinue
    }
}
