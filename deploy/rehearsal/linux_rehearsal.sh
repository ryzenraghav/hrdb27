#!/usr/bin/env bash
# =============================================================================
# HRDB Stage 8.1: Linux deployment rehearsal on a DISPOSABLE Ubuntu 24.04 machine (a fresh VM, or a
# throwaway container with --no-systemd). It installs the production stack the way deploy/README.md
# does, then checks every part of it, and prints PASS/FAIL lines and a verdict.
#
#   sudo HRDB_REHEARSAL_DISPOSABLE=yes BACKUP=/root/hrdb27-pre-stage8-20261213-184330.dump \
#        bash deploy/rehearsal/linux_rehearsal.sh [--no-systemd]
#
# The repository is the folder two levels up from this script (a copy of the working tree or a clone).
# BACKUP is the verified backup of live (schema only, 0 rows) with its .sha256 beside it.
#
# It NEVER connects to live hrdb27 (which is on a Windows laptop) and refuses to run where /etc/hrdb
# already exists (a real server). Everything it creates uses rehearsal names: the cluster
# "19/rehearsal" on port 5442, the site name hrdb.rehearsal.internal (Caddy's internal CA, never a
# public certificate), a placeholder Google client id. It downloads packages from: the Ubuntu mirrors,
# apt.postgresql.org (PGDG), nodejs.org (checksum-verified), and the Caddy apt repository.
#
# Phases:
#   I  install: PostgreSQL 19 (must be a stable release, not beta/rc), Node 22, Caddy, age, locales
#   A  tests/db/stage8/run_release_rehearsal.sh on Linux (migrations, verification, backup/restore,
#      backend production build, rollback chain), as an unprivileged user
#   D  the production database layout: cluster, roles, restore, hrdb_login, the pinned migration checksums,
#      0007-0013 in order (0012 M-1 and 0013 Q-15 added 2026-12-14), verification
#   S  backend and frontend installed as in production; Caddy with HTTPS; start/stop/restart
#   H  HTTP checks through Caddy: headers, no-store, CSRF origin check, health not public
#   N  network exposure: database and backend listen on loopback only
#   P  file permissions of settings and passwords
#   L  logs: no query strings, no secrets
#   B  nightly backup script: encrypted copy, decryption, SHA-256, restore verification
#   X  SSH and firewall configuration files (syntax only; the firewall is NOT enabled here)
# =============================================================================
set -u
NO_SYSTEMD=""; [ "${1:-}" = "--no-systemd" ] && NO_SYSTEMD=y
HERE=$(cd "$(dirname "$0")" && pwd); REPO=$(cd "$HERE/../.." && pwd)
SITE=hrdb.rehearsal.internal; DBPORT=5442; CLUSTER=rehearsal
PGB=/usr/lib/postgresql/19/bin
PASS=0; FAIL=0
die() { echo "STOP|$*"; exit 2; }
check() { if [ "$3" = 0 ]; then PASS=$((PASS + 1)); echo "PASS|$1|$2"; else FAIL=$((FAIL + 1)); echo "FAIL|$1|$2"; fi; }
ok() { [ "$1" ] && echo 0 || echo 1; }
note() { echo "NOTE|$*"; }

# ---- Guards ----------------------------------------------------------------------------------------
[ "$(id -u)" = 0 ] || die "run as root (sudo) on the disposable machine"
[ "${HRDB_REHEARSAL_DISPOSABLE:-}" = yes ] || die "set HRDB_REHEARSAL_DISPOSABLE=yes to confirm this machine is disposable"
. /etc/os-release; [ "$ID" = ubuntu ] && [ "$VERSION_ID" = 24.04 ] || die "Ubuntu 24.04 expected (found $ID $VERSION_ID)"
[ ! -e /etc/hrdb ] || die "/etc/hrdb exists: this looks like a real HRDB server; refusing"
[ -n "${BACKUP:-}" ] && [ -f "$BACKUP" ] && [ -f "$BACKUP.sha256" ] || die "set BACKUP to the verified backup (with .sha256 beside it)"
( cd "$(dirname "$BACKUP")" && sha256sum -c --quiet "$(basename "$BACKUP").sha256" ) || die "the backup's SHA-256 does not match"
[ -f "$REPO/db/migrations/20261213_0011_identity_and_integrity_hardening.sql" ] || die "not an HRDB repository: $REPO"
if [ -z "$NO_SYSTEMD" ] && [ ! -d /run/systemd/system ]; then die "no systemd here: use --no-systemd (container)"; fi
LOG=/var/log/hrdb-rehearsal; mkdir -p "$LOG"
echo "LINUX|start $(date -u '+%Y-%m-%d %H:%M:%S') UTC|$(uname -r)|systemd=${NO_SYSTEMD:+no}${NO_SYSTEMD:-yes}"

# ---- I. Install ------------------------------------------------------------------------------------
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >"$LOG/apt.log" 2>&1 || die "apt-get update failed"
apt-get install -y -qq ca-certificates curl gnupg xz-utils locales python3 postgresql-common age git openssh-server \
  debian-keyring debian-archive-keyring apt-transport-https iproute2 lsb-release >>"$LOG/apt.log" 2>&1 || die "base packages failed"
sed -i 's/^# *en_IN UTF-8/en_IN UTF-8/' /etc/locale.gen; locale-gen en_IN.UTF-8 >>"$LOG/apt.log" 2>&1
# PGDG: the PostgreSQL project's own repository (script shipped by Ubuntu's postgresql-common).
yes | /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh >>"$LOG/apt.log" 2>&1 || die "PGDG repository setup failed"
CAND=$(apt-cache policy postgresql-19 | awk '/Candidate:/ {print $2}')
check I1 "PGDG offers postgresql-19 (candidate: ${CAND:-none})" "$(ok "$( [ -n "$CAND" ] && [ "$CAND" != "(none)" ] && echo y)")"
STABLE=""; case "$CAND" in *beta*|*rc*|*~*|"(none)"|"") ;; *) STABLE=y ;; esac
check I2 "postgresql-19 is a stable release, not a beta or release candidate ($CAND)" "$(ok "$STABLE")"
[ -n "$STABLE" ] || [ "${ALLOW_BETA:-}" = yes ] || die "no stable PostgreSQL 19 package: the pilot must not run on a pre-release (ALLOW_BETA=yes rehearses anyway, never for production)"
# Install without the default cluster: the rehearsal makes its own.
mkdir -p /etc/postgresql-common; echo 'create_main_cluster = false' > /etc/postgresql-common/createcluster.conf
apt-get install -y -qq postgresql-19 >>"$LOG/apt.log" 2>&1 || die "postgresql-19 install failed"
# Node 22 LTS: the official tarball, checked against the published SHA-256 list.
NODEDIR=https://nodejs.org/dist/latest-v22.x
curl -fsSL "$NODEDIR/SHASUMS256.txt" -o /tmp/node.sums || die "cannot fetch Node checksums"
NODETAR=$(grep -o 'node-v22[^ ]*-linux-x64.tar.xz' /tmp/node.sums | head -1)
curl -fsSL "$NODEDIR/$NODETAR" -o "/tmp/$NODETAR" || die "cannot fetch $NODETAR"
( cd /tmp && grep " $NODETAR\$" node.sums | sha256sum -c --quiet ) || die "Node tarball checksum mismatch"
mkdir -p /usr/local/lib/nodejs && tar -xJf "/tmp/$NODETAR" -C /usr/local/lib/nodejs
NODEHOME=/usr/local/lib/nodejs/${NODETAR%.tar.xz}
for b in node npm npx; do ln -sf "$NODEHOME/bin/$b" "/usr/bin/$b"; done
# Caddy: the project's apt repository (stable channel).
curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt -o /etc/apt/sources.list.d/caddy-stable.list
apt-get update -qq >>"$LOG/apt.log" 2>&1; apt-get install -y -qq caddy >>"$LOG/apt.log" 2>&1 || die "caddy install failed"
[ -n "$NO_SYSTEMD" ] || systemctl stop caddy
PGV=$("$PGB/postgres" --version); NV=$(node --version); CV=$(caddy version | cut -d' ' -f1)
check I3 "versions: $PGV; node $NV; caddy $CV; $(age --version 2>&1 | head -1 | sed 's/^/age /')" \
  "$(ok "$(echo "$PGV" | grep -q ' 19\.' && echo "$NV" | grep -q '^v22\.' && echo y)")"
NODEMIN=$(node -e "const [a,b]=process.versions.node.split('.').map(Number); console.log(a>22||(a===22&&b>=12)?'ok':'old')")
check I4 "Node satisfies the backend's engines field (>=22.12.0)" "$(ok "$( [ "$NODEMIN" = ok ] && echo y)")"

# ---- A. The repository rehearsal on Linux, as an unprivileged user ------------------------------------
id hrdbtest >/dev/null 2>&1 || useradd -m -s /bin/bash hrdbtest
asuser() { runuser -u hrdbtest -- env HOME=/home/hrdbtest bash -c "$1"; }
T=/home/hrdbtest/hrdb; rm -rf "$T"; mkdir -p "$T"
( cd "$REPO" && tar --exclude=.git --exclude=node_modules --exclude=dist --exclude='.env*' -cf - . ) | tar -xf - -C "$T"
cp "$BACKUP" "$BACKUP.sha256" /home/hrdbtest/; BK=/home/hrdbtest/$(basename "$BACKUP")
[ -f "$BACKUP.expect" ] && cp "$BACKUP.expect" /home/hrdbtest/
chown -R hrdbtest:hrdbtest /home/hrdbtest
asuser "cd $T/backend && npm ci --no-audit --no-fund" >"$LOG/npm-backend.log" 2>&1 || die "npm ci (backend) failed"
asuser "cd $T && PGBIN=$PGB BACKUP=$BK SHOWFAIL=1 bash tests/db/stage8/run_release_rehearsal.sh" >"$LOG/release_rehearsal.log" 2>&1
RC=$?; sed 's/^/   /' "$LOG/release_rehearsal.log" | grep -E '^   (PASS|FAIL|STOP|STAGE8)' | cut -c1-200
check A1 "tests/db/stage8/run_release_rehearsal.sh on Linux: $(grep '^STAGE8|end' "$LOG/release_rehearsal.log" | cut -d'|' -f3)" "$(ok "$( [ $RC -eq 0 ] && echo y)")"
if [ -f "/home/hrdbtest/$(basename "$BACKUP").expect" ]; then
  asuser "cd $T && PGBIN=$PGB BACKUP=$BK EXPECT=$BK.expect bash scripts/db/verify_backup.sh" >"$LOG/verify_live_backup.log" 2>&1
  check A2 "the live backup restores on Linux (verify_backup.sh): $(grep -o 'VERIFY|[A-Z]*|.*' "$LOG/verify_live_backup.log" | tail -1 | cut -c1-120)" \
    "$(ok "$(grep -q 'VERIFY|OK' "$LOG/verify_live_backup.log" && echo y)")"
fi

# ---- D. Production database layout (a rehearsal cluster) -------------------------------------------
pg_createcluster 19 "$CLUSTER" -p "$DBPORT" --locale en_IN.UTF-8 -- --auth-local=peer --auth-host=scram-sha-256 >"$LOG/cluster.log" 2>&1 \
  || die "pg_createcluster failed"
pg_ctlcluster 19 "$CLUSTER" start || die "cluster did not start"
psqlp() { runuser -u postgres -- "$PGB/psql" -X -p "$DBPORT" "$@"; }
check D1 "cluster 19/$CLUSTER: listen_addresses=$(psqlp -At -c 'SHOW listen_addresses'), hba local/127.0.0.1/::1 only" \
  "$(ok "$( [ "$(psqlp -At -c 'SHOW listen_addresses')" = localhost ] \
           && [ "$(psqlp -At -c "SELECT count(*) FROM pg_hba_file_rules WHERE type <> 'local' AND address NOT IN ('127.0.0.1','::1')")" = 0 ] && echo y)")"
psqlp -q -v ON_ERROR_STOP=1 -c "CREATE ROLE hrdb_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT" \
  -c "CREATE DATABASE hrdb27 TEMPLATE template0 ENCODING 'UTF8' LOCALE 'en_IN.UTF-8'" || die "database setup failed"
cp "$BACKUP" /tmp/live.dump && chown postgres /tmp/live.dump
runuser -u postgres -- "$PGB/pg_restore" -p "$DBPORT" -d hrdb27 --single-transaction --exit-on-error /tmp/live.dump >"$LOG/restore.log" 2>&1
check D2 "the verified live backup restores into the rehearsal hrdb27 (en_IN.UTF-8)" "$(ok "$( [ $? -eq 0 ] && echo y)")"
apply() { runuser -u postgres -- "$PGB/psql" -X -p "$DBPORT" -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 -f "$1" >>"$LOG/apply.log" 2>&1; }
cp -r "$REPO/db" "$REPO/deploy" /tmp/ && chmod -R a+rX /tmp/db /tmp/deploy
apply /tmp/deploy/sql/provision_hrdb_login.sql; check D3 "deploy/sql/provision_hrdb_login.sql" "$(ok "$( [ $? -eq 0 ] && echo y)")"
# The copied files must be the pinned ones (0001-0006, 0012, 0013 and rollbacks; 0007-0011 await gate G6).
( cd /tmp && sha256sum -c --quiet db/CHECKSUMS.sha256 ) >"$LOG/checksums.log" 2>&1; RC=$?
check D4 "db/CHECKSUMS.sha256 verifies the copied migration and rollback files" "$(ok "$( [ $RC -eq 0 ] && echo y)")"
[ $RC -eq 0 ] || die "the migration files do not match db/CHECKSUMS.sha256; nothing applied"
# Runbook step 6: 0007-0013, one at a time, in order; the first failure stops the chain.
n=5; MOK=y
for m in 20261212_0007_two_active_admins 20261213_0008_contact_integrity 20261213_0009_audit_and_contact_lifecycle \
         20261213_0010_concurrency_and_ownership_guards 20261213_0011_identity_and_integrity_hardening \
         20261214_0012_hr_pitch_admin_writes 20261214_0013_deactivation_requires_handover; do
  if [ -n "$MOK" ]; then apply "/tmp/db/migrations/$m.sql"; RC=$?; else RC=1; fi
  [ $RC -eq 0 ] || MOK=""
  check "D$n" "migration $m" "$(ok "$( [ $RC -eq 0 ] && echo y)")"; n=$((n + 1))
done
V=$(PGOPTIONS='-c default_transaction_read_only=on' runuser -u postgres -- "$PGB/psql" -X -p "$DBPORT" -d hrdb27 -At -v expect_seed=off -f /tmp/deploy/sql/verify_release.sql 2>&1)
echo "$V" | grep '^RELEASE|FAIL' | sed 's/^/   /'
check D12 "verify_release.sql (release level 0013): $(echo "$V" | grep '^RELEASE|VERDICT' | cut -d'|' -f3-)" "$(ok "$(echo "$V" | grep -q '^RELEASE|VERDICT|OK' && echo y)")"
check D13 "hrdb_login is limited to 5 connections" "$(ok "$( [ "$(psqlp -At -c "SELECT rolconnlimit FROM pg_roles WHERE rolname = 'hrdb_login'")" = 5 ] && echo y)")"

# ---- S. Backend and frontend as in production ------------------------------------------------------
id hrdb >/dev/null 2>&1 || useradd --system --home /opt/hrdb --shell /usr/sbin/nologin hrdb
mkdir -p /etc/hrdb /opt/hrdb /srv/hrdb/frontend /var/log/caddy
setpw() {  # random password for a role, set over stdin (never on a command line, not logged)
  local pw; pw=$(head -c 24 /dev/urandom | base64 | tr -d '/+=')
  printf "SET log_statement = 'none';\nALTER ROLE %s PASSWORD '%s';\n" "$1" "$pw" | psqlp -q -v ON_ERROR_STOP=1 -d postgres >/dev/null
  printf '127.0.0.1:%s:hrdb27:%s:%s\n' "$DBPORT" "$1" "$pw" >> /etc/hrdb/pgpass
}
: > /etc/hrdb/pgpass; chmod 0600 /etc/hrdb/pgpass; setpw hrdb_app; setpw hrdb_login; chown hrdb:hrdb /etc/hrdb/pgpass
sed -e "s#^DATABASE_URL=.*#DATABASE_URL=postgresql://hrdb_app@127.0.0.1:$DBPORT/hrdb27#" \
    -e "s#^LOGIN_DATABASE_URL=.*#LOGIN_DATABASE_URL=postgresql://hrdb_login@127.0.0.1:$DBPORT/hrdb27#" \
    -e "s#^GOOGLE_CLIENT_ID=.*#GOOGLE_CLIENT_ID=123456789012-rehearsal.apps.googleusercontent.com#" \
    -e "s#^ALLOWED_ORIGINS=.*#ALLOWED_ORIGINS=https://$SITE#" "$REPO/deploy/backend.env.production.example" > /etc/hrdb/backend.env
chown root:hrdb /etc/hrdb/backend.env; chmod 0640 /etc/hrdb/backend.env
# Build as the unprivileged user, install the result.
asuser "cd $T/backend && npm run build" >"$LOG/build-backend.log" 2>&1 || die "backend build failed"
asuser "cd $T/frontend && npm ci --no-audit --no-fund && VITE_GOOGLE_CLIENT_ID=123456789012-rehearsal.apps.googleusercontent.com npm run build" \
  >"$LOG/build-frontend.log" 2>&1 || die "frontend build failed"
rm -rf /opt/hrdb/backend && mkdir -p /opt/hrdb/backend
cp -r "$T/backend/dist" "$T/backend/package.json" "$T/backend/package-lock.json" /opt/hrdb/backend/
( cd /opt/hrdb/backend && npm ci --omit=dev --no-audit --no-fund ) >"$LOG/npm-prod.log" 2>&1 || die "npm ci --omit=dev failed"
cp -r "$T/frontend/dist/." /srv/hrdb/frontend/
check S1 "backend built and installed with production dependencies only; frontend built (dist has index.html)" \
  "$(ok "$( [ -f /opt/hrdb/backend/dist/server.js ] && [ -f /srv/hrdb/frontend/index.html ] && echo y)")"
check S2 "the frontend bundle holds no secret-looking values (only the public client id)" \
  "$(ok "$( ! grep -rqE 'PGPASSWORD|postgresql://|BEGIN (RSA|EC|OPENSSH) PRIVATE|hrdb_app:' /srv/hrdb/frontend && echo y)")"
sed -e "s/^hrdb.example.org {/$SITE {\n\ttls internal/" "$REPO/deploy/Caddyfile" > /etc/caddy/Caddyfile
runuser -u caddy -- caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >"$LOG/caddy-validate.log" 2>&1
check S3 "deploy/Caddyfile validates (site $SITE, internal CA)" "$(ok "$( [ $? -eq 0 ] && echo y)")"
APPLOG=$LOG/backend.log
start_backend() {
  if [ -z "$NO_SYSTEMD" ]; then
    sed -e "s#/usr/bin/node#$(readlink -f /usr/bin/node)#" "$REPO/deploy/hrdb-backend.service" > /etc/systemd/system/hrdb-backend.service
    systemctl daemon-reload && systemctl start hrdb-backend
  else
    ( cd /opt/hrdb/backend && set -a && . /etc/hrdb/backend.env && set +a && export PGPASSFILE=/etc/hrdb/pgpass \
      && exec runuser -u hrdb --preserve-environment -- node dist/server.js ) >>"$APPLOG" 2>&1 &
    echo $! > /run/hrdb-backend.pid
  fi
}
stop_backend() {
  if [ -z "$NO_SYSTEMD" ]; then systemctl stop hrdb-backend; else kill "$(cat /run/hrdb-backend.pid)" 2>/dev/null; sleep 2; fi
}
ready() { for _ in $(seq 1 60); do [ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/health/ready)" = 200 ] && return 0; sleep 0.5; done; return 1; }
start_backend; ready; check S4 "backend starts as user hrdb (role checks pass) and /health/ready is 200 on 127.0.0.1:3000" "$(ok "$( [ $? -eq 0 ] && echo y)")"
if [ -z "$NO_SYSTEMD" ]; then
  systemctl start caddy
  check S5 "systemd units: hrdb-backend active, hardening applied (NoNewPrivileges, ProtectSystem=strict)" \
    "$(ok "$( [ "$(systemctl is-active hrdb-backend)" = active ] && systemctl show hrdb-backend -p NoNewPrivileges | grep -q yes \
             && systemctl show hrdb-backend -p ProtectSystem | grep -q strict && echo y)")"
else
  ( caddy run --config /etc/caddy/Caddyfile --adapter caddyfile >"$LOG/caddy.log" 2>&1 & echo $! > /run/caddy.pid ); sleep 3
fi
C() { curl -sk --resolve "$SITE:443:127.0.0.1" --resolve "$SITE:80:127.0.0.1" "$@"; }

# ---- H. Through Caddy -------------------------------------------------------------------------------
H=$(C -D - -o "$LOG/index.html" "https://$SITE/" | tr -d '\r')
check H1 "https://$SITE/ serves the app (200)" "$(ok "$(echo "$H" | grep -q '^HTTP/[0-9.]* 200' && grep -q 'id="root"' "$LOG/index.html" && echo y)")"
check H2 "security headers: HSTS, nosniff, frame DENY, Referrer-Policy, CSP (report-only), no Server header" \
  "$(ok "$(echo "$H" | grep -qi '^strict-transport-security: max-age=31536000' && echo "$H" | grep -qi '^x-content-type-options: nosniff' \
          && echo "$H" | grep -qi '^x-frame-options: DENY' && echo "$H" | grep -qi '^referrer-policy:' \
          && echo "$H" | grep -qi '^content-security-policy-report-only:' && ! echo "$H" | grep -qi '^server:' && echo y)")"
H=$(C -D - -o /dev/null "https://$SITE/contacts/some/deep/link" | tr -d '\r')
check H3 "a deep link falls back to index.html (200, Cache-Control: no-cache)" "$(ok "$(echo "$H" | grep -q '^HTTP/[0-9.]* 200' && echo "$H" | grep -qi '^cache-control: no-cache' && echo y)")"
H=$(C -D - -o /dev/null "https://$SITE/api/contacts?search=9123456789" | tr -d '\r')
check H4 "an API call without a session: 401 with Cache-Control: no-store" "$(ok "$(echo "$H" | grep -q '^HTTP/[0-9.]* 401' && echo "$H" | grep -qi '^cache-control: no-store' && echo y)")"
H=$(C -D - -o /dev/null -X POST -H "origin: https://evil.example.org" "https://$SITE/auth/logout" | tr -d '\r')
check H5 "a state-changing request from another origin: 403" "$(ok "$(echo "$H" | grep -q '^HTTP/[0-9.]* 403' && echo y)")"
H=$(C -D - -o "$LOG/signin.json" -X POST -H "origin: https://$SITE" -H 'content-type: application/json' --data '{"credential":"x"}' "https://$SITE/auth/google" | tr -d '\r')
check H6 "sign-in is configured behind the proxy (a bad token is refused as such, not 5xx)" "$(ok "$(echo "$H" | grep -q '^HTTP/[0-9.]* 4' && ! grep -q auth_not_configured "$LOG/signin.json" && echo y)")"
check H7 "/health and /health/ready are not public (404 through Caddy)" \
  "$(ok "$( [ "$(C -s -o /dev/null -w '%{http_code}' "https://$SITE/health")" = 404 ] && [ "$(C -s -o /dev/null -w '%{http_code}' "https://$SITE/health/ready")" = 404 ] && echo y)")"
check H8 "http:// redirects to https://" "$(ok "$(C -s -o /dev/null -w '%{http_code} %{redirect_url}' "http://$SITE/" | grep -qE '^30[18] https://' && echo y)")"
stop_backend; sleep 1
check H9 "backend stopped: the API answers 502 through Caddy, the site still loads" \
  "$(ok "$( [ "$(C -s -o /dev/null -w '%{http_code}' "https://$SITE/api/contacts")" = 502 ] && [ "$(C -s -o /dev/null -w '%{http_code}' "https://$SITE/")" = 200 ] && echo y)")"
start_backend; ready
check H10 "backend restarted: the API answers 401 again" "$(ok "$( [ "$(C -s -o /dev/null -w '%{http_code}' "https://$SITE/api/contacts")" = 401 ] && echo y)")"

# ---- N. Network exposure ---------------------------------------------------------------------------
L=$(ss -ltnH | awk '{print $4}')
check N1 "PostgreSQL ($DBPORT) and the backend (3000) listen on loopback only" \
  "$(ok "$( ! echo "$L" | grep -E ":($DBPORT|3000)\$" | grep -vqE '^(127\.0\.0\.1|\[::1\]):' && echo "$L" | grep -qE "127\.0\.0\.1:3000\$" && echo y)")"
check N2 "only Caddy listens on all interfaces (80, 443), plus SSH (22)" \
  "$(ok "$( [ -z "$(echo "$L" | grep -vE '^(127\.|\[::1\]|127\.0\.0\.53|127\.0\.0\.54)' | grep -vE ':(22|80|443)$')" ] && echo y)")"

# ---- P. Permissions --------------------------------------------------------------------------------
# "Holds no password": no setting (non-comment line) names a password or puts one in a URL, and no
# actual password from the password file appears anywhere in the file, comments included. (The
# template's comments say where passwords live, so the bare word is allowed there.)
envpw() {
  grep -v '^[[:space:]]*#' /etc/hrdb/backend.env | grep -qiE 'password|postgresql://[^@]*:[^@]*@' && return 1
  for pw in $(cut -d: -f5 /etc/hrdb/pgpass); do grep -qF -- "$pw" /etc/hrdb/backend.env && return 1; done
  return 0
}
check P1 "/etc/hrdb/pgpass is hrdb:hrdb 0600; backend.env is root:hrdb 0640 and holds no password" \
  "$(ok "$( [ "$(stat -c '%U:%G %a' /etc/hrdb/pgpass)" = 'hrdb:hrdb 600' ] && [ "$(stat -c '%U:%G %a' /etc/hrdb/backend.env)" = 'root:hrdb 640' ] \
           && envpw && echo y)")"
check P2 "the backend refuses PGPASSWORD (passwords only from the password file)" \
  "$(ok "$(cd /opt/hrdb/backend && set -a && . /etc/hrdb/backend.env && set +a && PGPASSWORD=x PORT=3999 timeout 20 node dist/server.js 2>&1 | grep -qi 'PGPASSWORD' && echo y)")"

# ---- L. Logs ---------------------------------------------------------------------------------------
if [ -z "$NO_SYSTEMD" ]; then journalctl -u hrdb-backend --no-pager > "$APPLOG.journal" 2>&1; LOGS="$APPLOG.journal /var/log/caddy/hrdb-access.log"; else LOGS="$APPLOG /var/log/caddy/hrdb-access.log"; fi
check L1 "the searched phone number (query string) is in no backend log" "$(ok "$( ! grep -q 9123456789 $APPLOG* 2>/dev/null && echo y)")"
check L2 "no password from the password file appears in any log" \
  "$(ok "$(for pw in $(cut -d: -f5 /etc/hrdb/pgpass); do grep -rqF "$pw" $LOGS "$LOG" 2>/dev/null && exit 1; done; echo y)")"
note "Caddy's access log records full URIs (with query strings): it is root-only and rotated; see the Stage 8.1 report"

# ---- B. Backup -------------------------------------------------------------------------------------
age-keygen -o /root/rehearsal-age.key 2>/dev/null; age-keygen -y /root/rehearsal-age.key > /etc/hrdb/backup-age-recipients
BD=/var/backups/hrdb-rehearsal; mkdir -p "$BD"; chown postgres "$BD"
runuser -u postgres -- env PGPORT=$DBPORT HRDB_BACKUP_DIR=$BD HRDB_BACKUP_RECIPIENTS=/etc/hrdb/backup-age-recipients bash /tmp/deploy/hrdb-backup.sh >"$LOG/backup.log" 2>&1
check B1 "deploy/hrdb-backup.sh: dump, SHA-256 and an encrypted off-host copy" "$(ok "$( [ $? -eq 0 ] && ls "$BD"/offsite/*.age >/dev/null 2>&1 && echo y)")"
check B2 "backup files are private (folder 0700, files 0600)" \
  "$(ok "$( [ "$(stat -c %a "$BD")" = 700 ] && [ -z "$(find "$BD" -type f ! -perm 600)" ] && echo y)")"
E=$(ls "$BD"/offsite/*.age | head -1); D=/tmp/decrypted.dump
age -d -i /root/rehearsal-age.key -o "$D" "$E"
( cd /tmp && sed "s# \*\?hrdb27-.*\.dump# decrypted.dump#" "${E%.age}.sha256" | sha256sum -c --quiet )
check B3 "the encrypted copy decrypts with the offline key and matches the dump's SHA-256" "$(ok "$( [ $? -eq 0 ] && echo y)")"
check B4 "the encrypted copy is not readable without the key (no PostgreSQL archive header)" "$(ok "$( ! head -c 5 "$E" | grep -q PGDMP && echo y)")"
cp "$D" /home/hrdbtest/released.dump; ( cd /home/hrdbtest && sha256sum released.dump > released.dump.sha256 )
cp -r "$REPO/scripts" /tmp/ && chmod -R a+rX /tmp/scripts
PGOPTIONS='-c default_transaction_read_only=on' runuser -u postgres -- "$PGB/psql" -X -p "$DBPORT" -d hrdb27 -At \
  -f /tmp/scripts/db/schema_fingerprint.sql -f /tmp/db/evidence/baseline/inventory.sql -f /tmp/scripts/db/data_digest.sql > /home/hrdbtest/released.dump.expect
chown hrdbtest /home/hrdbtest/released.dump*
asuser "cd $T && PGBIN=$PGB PORT=5496 BACKUP=/home/hrdbtest/released.dump EXPECT=/home/hrdbtest/released.dump.expect bash scripts/db/verify_backup.sh" >"$LOG/verify_released.log" 2>&1
check B5 "the decrypted nightly backup restores and matches (verify_backup.sh, hrdb_login recreated)" "$(ok "$(grep -q 'VERIFY|OK' "$LOG/verify_released.log" && echo y)")"
rm -f "$D"
# 16 Dec 2026: the off-host pull account (deploy/HOSTING.md section 4) reads the encrypted copies only.
getent group hrdbpull >/dev/null || groupadd hrdbpull
id hrdbpull >/dev/null 2>&1 || useradd -M -g hrdbpull -s /usr/sbin/nologin hrdbpull
usermod -aG hrdbpull postgres
runuser -u postgres -- env PGPORT=$DBPORT HRDB_BACKUP_DIR=$BD HRDB_BACKUP_RECIPIENTS=/etc/hrdb/backup-age-recipients bash /tmp/deploy/hrdb-backup.sh >"$LOG/backup_pull.log" 2>&1
PB=$?; NEW=$(ls -t "$BD"/offsite/*.age | head -1); PLAIN=$(ls -t "$BD"/*.dump | head -1)
check B6 "with the hrdbpull group: the pull account reads the encrypted copy but cannot list the folder or read a plain dump" \
  "$(ok "$( [ $PB -eq 0 ] && runuser -u hrdbpull -- head -c 1 "$NEW" >/dev/null 2>&1 && ! runuser -u hrdbpull -- head -c 1 "$PLAIN" >/dev/null 2>&1 \
            && ! runuser -u hrdbpull -- ls "$BD" >/dev/null 2>&1 && runuser -u hrdbpull -- ls "$BD/offsite" >/dev/null 2>&1 \
            && [ "$(stat -c %a "$PLAIN")" = 600 ] && echo y)")"

# ---- X. SSH and firewall (configuration only) ---------------------------------------------------------
cp "$REPO/deploy/sshd_hrdb.conf" /etc/ssh/sshd_config.d/10-hrdb.conf
mkdir -p /run/sshd; sshd -t >"$LOG/sshd.log" 2>&1
check X1 "deploy/sshd_hrdb.conf passes sshd -t (keys only, no root, no passwords)" "$(ok "$( [ $? -eq 0 ] && sshd -T 2>/dev/null | grep -qx 'passwordauthentication no' && sshd -T 2>/dev/null | grep -qx 'permitrootlogin no' && echo y)")"
rm -f /etc/ssh/sshd_config.d/10-hrdb.conf
note "firewall: the commands in deploy/README.md (ufw: deny incoming; allow 22, 80, 443) are NOT enabled by this rehearsal"

echo "LINUX|end $(date -u '+%Y-%m-%d %H:%M:%S') UTC|$PASS passed, $FAIL failed|logs in $LOG"
[ "$FAIL" -eq 0 ]
