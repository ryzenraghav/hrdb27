<#
.SYNOPSIS
  Creates or updates the local PostgreSQL password file for HRDB, prompting for each password.

.DESCRIPTION
  Writes entries for host localhost, port 5433, database hrdb27 into the libpq password file
  (default: %APPDATA%\postgresql\pgpass.conf, which is outside the repo and outside OneDrive).
  Passwords are read with masked input and never echoed, logged or passed on a command line.
  Other entries already in the file are kept. The file's access list is limited to the current user.

  Run it in your own terminal:
    powershell -ExecutionPolicy Bypass -File scripts/db/set-pgpass.ps1
  Press Enter on an empty prompt to keep that role's existing entry unchanged.
#>
param(
  [string]$PgHost = 'localhost',
  [int]$Port = 5433,
  [string]$Database = 'hrdb27',
  [string[]]$Roles = @('postgres', 'hrdb_app'),
  [string]$PassFile = $(if ($env:PGPASSFILE) { $env:PGPASSFILE } else { Join-Path $env:APPDATA 'postgresql\pgpass.conf' })
)
$ErrorActionPreference = 'Stop'
try { $Host.UI.RawUI.WindowTitle = 'HRDB password setup' } catch { }

# pgpass format: host:port:database:username:password, with ':' and '\' escaped by '\'.
function ConvertTo-PgPassField([string]$Value) { $Value.Replace('\', '\\').Replace(':', '\:') }

function ConvertFrom-SecureToPlain([Security.SecureString]$Secure) {
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)
  try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
}

$dir = Split-Path -Parent $PassFile
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }

$existing = @()
if (Test-Path $PassFile) { $existing = @(Get-Content -LiteralPath $PassFile -Encoding UTF8) }

$prefix = '{0}:{1}:{2}:' -f (ConvertTo-PgPassField $PgHost), $Port, (ConvertTo-PgPassField $Database)
$updated = $false
foreach ($role in $Roles) {
  $secure = Read-Host -AsSecureString "Password for PostgreSQL role '$role' ($PgHost`:$Port/$Database) [Enter = keep current]"
  if ($secure.Length -eq 0) { Write-Host "  kept existing entry for $role (if any)"; continue }
  $plain = ConvertFrom-SecureToPlain $secure
  if ($plain -match "[\r\n]") { throw "Password for $role contains a line break; pgpass cannot store it." }
  $linePrefix = $prefix + (ConvertTo-PgPassField $role) + ':'
  $existing = @($existing | Where-Object { -not $_.StartsWith($linePrefix) })
  $existing += $linePrefix + (ConvertTo-PgPassField $plain)
  $plain = $null
  $updated = $true
  Write-Host "  stored entry for $role"
}

if ($updated) {
  # UTF-8 without BOM: a BOM would corrupt the first entry's host field for libpq.
  [IO.File]::WriteAllLines($PassFile, [string[]]$existing, (New-Object Text.UTF8Encoding($false)))
}

if (Test-Path $PassFile) {
  # Owner-only access: remove inherited permissions, grant full control to the current user only.
  $me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  & icacls $PassFile /inheritance:r /grant:r "${me}:(F)" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "icacls failed to restrict $PassFile" }
  Write-Host "Password file: $PassFile (access limited to $me)"
} else {
  Write-Host "No entries entered; no file written."
}
