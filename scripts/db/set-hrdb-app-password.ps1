<#
.SYNOPSIS
  Sets the password of one existing PostgreSQL role, hrdb_app (default) or the temporary seed role
  hrdb_seed (-AppRole hrdb_seed, db/plans/20261212_initial_user_seed.md), then stores it in the
  protected libpq password file. No other role is accepted.

.DESCRIPTION
  - Prompts twice with masked input; the password is never printed, logged or put on a command line.
  - The SCRAM-SHA-256 verifier is computed locally (as psql's \password does), so the server only
    ever receives the hash, never the password. It is sent over psql's stdin, not as an argument.
  - Runs exactly one statement as postgres: ALTER ROLE <role> PASSWORD '<scram verifier>'.
    No other role, table, schema, policy or privilege is touched.
  - For that session only, log_statement is none and log_min_error_statement is panic, so neither
    the statement nor, if it fails, the verifier inside it is written to the server log.
  - Updates the role's entry for localhost:5433/hrdb27 in the password file (default
    %APPDATA%\postgresql\pgpass.conf), keeping every other entry; access limited to the current user.
  - Verifies that the role can authenticate using the password file.

  Run it in your own terminal:
    powershell -ExecutionPolicy Bypass -File scripts/db/set-hrdb-app-password.ps1
#>
param(
  [string]$PgHost = 'localhost',
  [int]$Port = 5433,
  [string]$Database = 'hrdb27',
  [string]$AppRole = 'hrdb_app',
  [string]$AdminRole = 'postgres',
  [int]$MinLength = 16
)
$ErrorActionPreference = 'Stop'
try { $Host.UI.RawUI.WindowTitle = 'HRDB hrdb_app password' } catch { }

if (-not $env:PGPASSFILE) { $env:PGPASSFILE = Join-Path $env:APPDATA 'postgresql\pgpass.conf' }
Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
Remove-Item Env:PGOPTIONS -ErrorAction SilentlyContinue
$psql = (Get-Command psql -ErrorAction SilentlyContinue).Source
if (-not $psql) {
  $psql = Get-ChildItem 'C:\Program Files\PostgreSQL\*\bin\psql.exe' -ErrorAction SilentlyContinue |
          Sort-Object { [int]$_.Directory.Parent.Name } -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if (-not $psql) { throw 'psql not found.' }
if ($AppRole -notin @('hrdb_app', 'hrdb_seed')) { throw "Unexpected role name: $AppRole (only hrdb_app or hrdb_seed)" }

function ConvertFrom-SecureToPlain([Security.SecureString]$Secure) {
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)
  try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}
function ConvertTo-PgPassField([string]$Value) { $Value.Replace('\', '\\').Replace(':', '\:') }

# SCRAM-SHA-256 verifier, RFC 5802/7677, in PostgreSQL's stored format.
function New-ScramVerifier([string]$Password, [int]$Iterations = 4096) {
  $salt = New-Object byte[] 16
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($salt)
  $pwBytes = [Text.Encoding]::UTF8.GetBytes($Password)
  $kdf = New-Object Security.Cryptography.Rfc2898DeriveBytes($pwBytes, $salt, $Iterations,
           [Security.Cryptography.HashAlgorithmName]::SHA256)
  $salted = $kdf.GetBytes(32); $kdf.Dispose()
  $hmac = New-Object Security.Cryptography.HMACSHA256 (, $salted)
  $clientKey = $hmac.ComputeHash([Text.Encoding]::ASCII.GetBytes('Client Key'))
  $serverKey = $hmac.ComputeHash([Text.Encoding]::ASCII.GetBytes('Server Key'))
  $hmac.Dispose()
  $storedKey = [Security.Cryptography.SHA256]::Create().ComputeHash($clientKey)
  [Array]::Clear($pwBytes, 0, $pwBytes.Length); [Array]::Clear($salted, 0, $salted.Length)
  'SCRAM-SHA-256${0}:{1}${2}:{3}' -f $Iterations, [Convert]::ToBase64String($salt),
    [Convert]::ToBase64String($storedKey), [Convert]::ToBase64String($serverKey)
}

Write-Host "Set a new password for PostgreSQL role '$AppRole' on $PgHost`:$Port/$Database."
Write-Host "Rules: at least $MinLength characters, printable ASCII only (letters, digits, symbols, space)."
$plain = $null; $again = $null
for ($try = 1; $try -le 3; $try++) {
  $plain = ConvertFrom-SecureToPlain (Read-Host -AsSecureString 'New password')
  $again = ConvertFrom-SecureToPlain (Read-Host -AsSecureString 'Repeat password')
  if ($plain -cne $again) { Write-Host '  The two entries differ. Try again.'; continue }
  if ($plain.Length -lt $MinLength) { Write-Host "  Too short (minimum $MinLength). Try again."; continue }
  # Printable ASCII keeps SASLprep an identity mapping, so the local verifier matches the server's.
  if ($plain -notmatch '^[\x20-\x7E]+$') { Write-Host '  Use printable ASCII characters only. Try again.'; continue }
  break
}
$again = $null
if ($try -gt 3) { $plain = $null; throw 'No valid password entered; nothing was changed.' }

$iterations = [int](& $psql -X -w -h $PgHost -p $Port -U $AdminRole -d $Database -At -c 'SHOW scram_iterations')
if ($LASTEXITCODE -ne 0 -or $iterations -lt 4096) { $iterations = 4096 }
$verifier = New-ScramVerifier $plain $iterations

# One statement, sent over stdin. For this session only: log_statement none, and
# log_min_error_statement panic so that a failed ALTER ROLE does not log its text (the verifier).
$sql = "SET log_statement = 'none';`nSET log_min_error_statement = 'panic';`nALTER ROLE $AppRole PASSWORD '$verifier';`n"
$sql | & $psql -X -w -h $PgHost -p $Port -U $AdminRole -d $Database -q -v ON_ERROR_STOP=1 -f - | Out-Null
$verifier = $null; $sql = $null
if ($LASTEXITCODE -ne 0) { $plain = $null; throw 'ALTER ROLE failed; the password file was not changed.' }
Write-Host "  Password for $AppRole changed on the server."

# Update the password file: replace only this role's entry for this host/port/database.
$dir = Split-Path -Parent $env:PGPASSFILE
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
$lines = @(); if (Test-Path $env:PGPASSFILE) { $lines = @(Get-Content -LiteralPath $env:PGPASSFILE -Encoding UTF8) }
$prefix = '{0}:{1}:{2}:{3}:' -f (ConvertTo-PgPassField $PgHost), $Port, (ConvertTo-PgPassField $Database), (ConvertTo-PgPassField $AppRole)
$lines = @($lines | Where-Object { -not $_.StartsWith($prefix) }) + ($prefix + (ConvertTo-PgPassField $plain))
$plain = $null
[IO.File]::WriteAllLines($env:PGPASSFILE, [string[]]$lines, (New-Object Text.UTF8Encoding($false)))
$lines = $null
$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
& icacls $env:PGPASSFILE /inheritance:r /grant:r "${me}:(F)" | Out-Null
Write-Host "  Password file updated: $env:PGPASSFILE (access limited to $me)"

# Verify: log in as the role using only the password file, in a read-only session.
$env:PGOPTIONS = '-c default_transaction_read_only=on'
$who = & $psql -X -w -h $PgHost -p $Port -U $AppRole -d $Database -At -c 'SELECT current_user'
if ($LASTEXITCODE -eq 0 -and $who -eq $AppRole) {
  Write-Host "  VERIFIED: $AppRole authenticated successfully."
} else {
  Write-Host "  FAILED: $AppRole could not authenticate (see the error above)."
  exit 1
}
