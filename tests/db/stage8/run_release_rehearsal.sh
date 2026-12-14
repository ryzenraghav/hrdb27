#!/usr/bin/env bash
# HRDB Stage 8: rehearse the LIVE release sequence, step by step, on a THROWAWAY cluster built from the
# verified backup of live hrdb27 (127.0.0.1, never port 5433, never the live system identifier).
#
#   BACKUP=<live backup .dump, with .sha256 beside it> bash tests/db/stage8/run_release_rehearsal.sh
#
# Sequence (the same files and psql options the live runbook uses):
#   R  the restored copy is live's state: 0005+0006, empty;
#   P  deploy/sql/provision_hrdb_login.sql (and its refusal when repeated);
#   O  each migration refuses to run before its predecessor (tried inside a rolled-back transaction);
#   A  0007, 0008, 0009, 0010, 0011, 0012, 0013 applied in order with --single-transaction -v ON_ERROR_STOP=1
#      (0012 M-1 and 0013 Q-15 added 2026-12-14), and re-applying each of 0011-0013 is refused;
#   V  deploy/sql/verify_release.sql (read-only) passes;
#   B  a backup of the released database is verified by scripts/db/verify_backup.sh (restore included);
#   S  the backend, built for production, starts against it (role checks, health, sign-in pool, no-store);
#   K  the rollback order is enforced (0011's and 0012's rollbacks refuse while a later migration is
#      applied); rolling 0013, 0012 and 0011 back returns the exact 0011 and pre-0011 schemas, and
#      re-applying 0011-0013 leaves a database that passes verification again;
#   F  the full rollback chain 0013 -> 0007 returns the exact pre-0007 schema, and 0007-0013 re-apply.
# Runs on Windows (Git Bash) and on Linux (PGBIN=/usr/lib/postgresql/19/bin; see deploy/rehearsal/).
# Environment: PGBIN, PORT (default 5475), APP_PORT (default 3975), WORK, KEEP=1, SHOWFAIL=1.
set -u
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
PGBIN=${PGBIN:-"/c/Program Files/PostgreSQL/19/bin"}
PORT=${PORT:-5475}
APP_PORT=${APP_PORT:-3975}
WORK=${WORK:-$(mktemp -d)}
BACKUP=${BACKUP:?set BACKUP to the verified live backup}
unset PGPASSWORD PGOPTIONS PGHOST PGPORT PGUSER PGDATABASE PSQLRC PGSERVICE
PASS=0; FAIL=0; OUT=""; RC=0
die() { echo "STOP|$*"; exit 2; }
check() { if [ "$3" -eq 0 ]; then PASS=$((PASS + 1)); echo "PASS|$1|$2"; else FAIL=$((FAIL + 1)); echo "FAIL|$1|$2";
  [ -n "${SHOWFAIL:-}" ] && echo "   OUT: $(echo "$OUT" | tr '\n' ' ' | cut -c1-700)"; fi; }
ok() { [ "$1" ] && echo 0 || echo 1; }
. "$REPO/tests/db/lib/throwaway_cluster.sh"
tc_guard
cd "$REPO" || die "no repository"
pg() { "$PGBIN/psql" -X -w -h 127.0.0.1 -p "$PORT" "$@"; }
q() { pg -U postgres -d hrdb27 -At -c "$1" | tr -d '\r'; }
schema() { "$PGBIN/pg_dump" -h 127.0.0.1 -p "$PORT" -U postgres -d hrdb27 --schema-only 2>/dev/null | grep -v '^--' | grep -v '^\\\(un\)\?restrict ' | md5sum | cut -c1-32; }
# The live runbook's exact apply command, against the throwaway.
apply() { OUT=$(pg -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 "${@:2}" -f "$1" 2>&1); RC=$?; }
# An out-of-order attempt: always rolled back, whatever the file does.
attempt() { OUT=$(pg -U postgres -d hrdb27 -v ON_ERROR_STOP=1 -c 'BEGIN' -f "$1" -c 'ROLLBACK' 2>&1); RC=$?; }

( cd "$(dirname "$BACKUP")" && sha256sum -c --quiet "$(basename "$BACKUP").sha256" ) || die "the backup's SHA-256 does not match"
M=db/migrations
M7=$M/20261212_0007_two_active_admins.sql; M8=$M/20261213_0008_contact_integrity.sql
M9=$M/20261213_0009_audit_and_contact_lifecycle.sql; M10=$M/20261213_0010_concurrency_and_ownership_guards.sql
M11=$M/20261213_0011_identity_and_integrity_hardening.sql
R11=db/rollback/20261213_0011_identity_and_integrity_hardening.down.sql
M12=$M/20261214_0012_hr_pitch_admin_writes.sql; M13=$M/20261214_0013_deactivation_requires_handover.sql
R12=db/rollback/20261214_0012_hr_pitch_admin_writes.down.sql; R13=db/rollback/20261214_0013_deactivation_requires_handover.down.sql
PROV=deploy/sql/provision_hrdb_login.sql; VERIFY=deploy/sql/verify_release.sql

# Stops the rehearsal backend: on Windows, killing the bash job does not reach node, so find the
# process listening on APP_PORT and stop it only if it is this rehearsal's `node dist/server.js`.
# On Linux the job execs into node, so killing it is enough.
stop_app() {
  [ -n "$APP_PID" ] && kill "$APP_PID" 2>/dev/null
  if ! tc_is_windows; then [ -n "$APP_PID" ] && wait "$APP_PID" 2>/dev/null; APP_PID=""; return 0; fi
  local pid; pid=$(netstat -ano 2>/dev/null | grep LISTENING | grep -E "127\.0\.0\.1:$APP_PORT\s" | awk '{print $NF}' | head -1)
  if [ -n "$pid" ] && powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId=$pid').CommandLine" 2>/dev/null | grep -q 'dist/server.js'; then
    taskkill //F //PID "$pid" >/dev/null 2>&1
  fi
  APP_PID=""
}
tc_init
# node_modules is linked, never copied: remove the link (not its target) before WORK is deleted.
unlink_modules() {
  [ -e "$WORK/app/node_modules" ] || [ -L "$WORK/app/node_modules" ] || return 0
  if tc_is_windows; then MSYS_NO_PATHCONV=1 cmd /c rmdir "$(cygpath -w "$WORK/app/node_modules")"; else rm -f "$WORK/app/node_modules"; fi
}
trap 'stop_app; unlink_modules; tc_cleanup' EXIT
APP_PID=""
tc_start
[ "$(pg -U postgres -d postgres -At -c 'SELECT inet_server_port()' | tr -d '\r')" = "$PORT" ] || die "not the throwaway server"
SYSID=$(pg -U postgres -d postgres -At -c "SELECT system_identifier FROM pg_control_system()" | tr -d '\r')
[ "$SYSID" != 7716962089085607476 ] || die "this is the live cluster"
pg -U postgres -q -d postgres -v ON_ERROR_STOP=1 -c "CREATE ROLE hrdb_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT" \
  -c "CREATE DATABASE hrdb27" || die "could not prepare the throwaway"
tc_set_password hrdb_app
"$PGBIN/pg_restore" -h 127.0.0.1 -p "$PORT" -U postgres -d hrdb27 --exit-on-error "$BACKUP" >"$WORK/restore.log" 2>&1 || die "restore failed"
echo "STAGE8|start $(date '+%Y-%m-%d %H:%M:%S')|throwaway 127.0.0.1:$PORT|backup $(basename "$BACKUP")"

# ---- R. The starting point is live's state ----------------------------------------------------------
check R1 "restored copy: 0005 and 0006 present, 0007-0011 absent" \
  "$(ok "$( [ "$(q "SELECT (to_regprocedure('hrdb_auth.revoke_sessions_on_deactivation()') IS NOT NULL)::text || (to_regprocedure('public.enforce_two_active_admins()') IS NULL)::text || (to_regprocedure('hrdb_auth.begin_request(bytea)') IS NULL)::text")" = truetruetrue ] && echo y)")"
check R2 "restored copy is empty (users, teams, contacts, sessions)" \
  "$(ok "$( [ "$(q "SELECT (SELECT count(*) FROM users) + (SELECT count(*) FROM teams) + (SELECT count(*) FROM contacts) + (SELECT count(*) FROM hrdb_auth.sessions)")" = 0 ] && echo y)")"

# ---- O1. 0011 cannot run before hrdb_login exists -------------------------------------------------------
attempt "$M11"; check O1 "0011 refuses before 0010 (and before hrdb_login)" "$(ok "$( [ $RC -ne 0 ] && echo y)")"

# ---- P. Provision hrdb_login --------------------------------------------------------------------------
S0=$(schema); apply "$PROV"
check P1 "provision_hrdb_login.sql creates a plain role with no password and no privileges" \
  "$(ok "$( [ $RC -eq 0 ] && [ "$(q "SELECT rolcanlogin::text || rolsuper::text || rolbypassrls::text || (rolpassword IS NULL)::text || rolconnlimit FROM pg_authid WHERE rolname = 'hrdb_login'")" = truefalsefalsetrue5 ] && echo y)")"
check P2 "provisioning changes no database object" "$(ok "$( [ "$(schema)" = "$S0" ] && echo y)")"
apply "$PROV"; check P3 "repeating it is refused" "$(ok "$( [ $RC -ne 0 ] && echo "$OUT" | grep -q 'exists already' && echo y)")"
tc_set_password hrdb_login   # stands in for the operator's interactive \password hrdb_login

# ---- O/A. Each migration in order; the one after it refuses first ------------------------------------
step() {  # step <id> <file> <next file or ''>
  if [ -n "$3" ]; then
    local before; before=$(schema); attempt "$3"
    check "O$1" "$(basename "$3") refuses to run before $(basename "$2"), and changes nothing" \
      "$(ok "$( [ $RC -ne 0 ] && [ "$(schema)" = "$before" ] && echo y)")"
  fi
  apply "$2"
  check "A$1" "$(basename "$2") applies with --single-transaction -v ON_ERROR_STOP=1" "$(ok "$( [ $RC -eq 0 ] && echo y)")"
}
step 7 "$M7" "$M8"
step 8 "$M8" "$M9"
step 9 "$M9" "$M10"
step 10 "$M10" "$M11"
step 11 "$M11" "$M12"
S11=$(schema)
step 12 "$M12" "$M13"
S12=$(schema)
step 13 "$M13" ""
S13=$(schema)
apply "$M11"; check AR11 "re-applying 0011 is refused" "$(ok "$( [ $RC -ne 0 ] && echo "$OUT" | grep -q 'applied already' && echo y)")"
apply "$M12"; check AR12 "re-applying 0012 is refused" "$(ok "$( [ $RC -ne 0 ] && echo "$OUT" | grep -q 'applied already' && echo y)")"
apply "$M13"; check AR13 "re-applying 0013 is refused" "$(ok "$( [ $RC -ne 0 ] && echo "$OUT" | grep -q 'applied already' && echo y)")"
check AR "the refused re-applications changed nothing" "$(ok "$( [ "$(schema)" = "$S13" ] && echo y)")"

# ---- V. Read-only release verification -------------------------------------------------------------
OUT=$(PGOPTIONS='-c default_transaction_read_only=on' pg -U postgres -d hrdb27 -At -v expect_seed=off -f "$VERIFY" 2>&1 | tr -d '\r'); RC=$?
echo "$OUT" | grep '^RELEASE|FAIL' | sed 's/^/   /'
check V1 "deploy/sql/verify_release.sql: $(echo "$OUT" | grep '^RELEASE|VERDICT' | cut -d'|' -f3-)" "$(ok "$(echo "$OUT" | grep -q '^RELEASE|VERDICT|OK' && echo y)")"
OUT=$(PGOPTIONS='-c default_transaction_read_only=on' pg -U postgres -d hrdb27 -At -v expect_seed=on -f "$VERIFY" 2>&1 | tr -d '\r')
check V2 "with expect_seed=on it fails before the seed (6 teams etc. missing): the seed checks are live" \
  "$(ok "$(echo "$OUT" | grep -q '^RELEASE|FAIL|exactly 6 teams (found 0)' && echo "$OUT" | grep -q '^RELEASE|VERDICT|FAILED' && echo y)")"
OUT=$(pg -U hrdb_app -d hrdb27 -At -c "SELECT set_config('app.user_id', gen_random_uuid()::text, false)" -c "SELECT 'uid=' || coalesce(public.current_app_user_id()::text, 'none')" 2>&1 | tr -d '\r')
check V3 "over a real hrdb_app login, a hand-set identity is no identity" "$(ok "$(echo "$OUT" | grep -q 'uid=none' && echo y)")"
OUT=$(pg -U hrdb_login -d hrdb27 -At -c "SELECT count(*) FROM public.users" 2>&1 | tr -d '\r')
check V4 "over a real hrdb_login login, no table is readable" "$(ok "$(echo "$OUT" | grep -q 'permission denied' && echo y)")"

# ---- B. A backup of the released database restores (hrdb_login is recreated first) ---------------
mkdir -p "$WORK/bk"
"$PGBIN/pg_dump" -h 127.0.0.1 -p "$PORT" -U postgres -Fc -f "$WORK/bk/released.dump" hrdb27 || die "pg_dump failed"
( cd "$WORK/bk" && sha256sum released.dump > released.dump.sha256 )
PGOPTIONS='-c default_transaction_read_only=on' pg -U postgres -d hrdb27 -At -f scripts/db/schema_fingerprint.sql \
  -f db/evidence/baseline/inventory.sql -f scripts/db/data_digest.sql > "$WORK/bk/released.dump.expect"
OUT=$(BACKUP="$WORK/bk/released.dump" EXPECT="$WORK/bk/released.dump.expect" PORT=$((PORT - 1)) WORK="$WORK/bk/verify" \
  PGPASSFILE="$WORK/bk/pgpass" bash scripts/db/verify_backup.sh 2>&1)
check B1 "a backup of the released (0013) database is verified by verify_backup.sh, restore included" "$(ok "$(echo "$OUT" | grep -q 'VERIFY|OK' && echo y)")"

# ---- S. The production build of the backend against the released database -------------------------
APP="$WORK/app"; mkdir -p "$APP"
( cd backend && npx tsc -p tsconfig.build.json --outDir "$APP/dist" ) >"$WORK/build.log" 2>&1 || die "backend build failed"
link_modules() {
  if tc_is_windows; then MSYS_NO_PATHCONV=1 cmd /c mklink /J "$(cygpath -w "$APP/node_modules")" "$(cygpath -w "$REPO/backend/node_modules")" >/dev/null
  else ln -s "$REPO/backend/node_modules" "$APP/node_modules"; fi
}
cp backend/package.json "$APP/" && link_modules || die "could not link node_modules"
# Every setting is explicit; the copy has no .env beside it, so nothing is read from backend/.env.
( cd "$APP" && exec env -i PATH="$PATH" SYSTEMROOT="${SYSTEMROOT:-C:\\Windows}" TEMP="${TEMP:-/tmp}" TMP="${TMP:-/tmp}" NODE_ENV=production HOST=127.0.0.1 PORT=$APP_PORT LOG_LEVEL=warn \
    DATABASE_URL="postgresql://hrdb_app@127.0.0.1:$PORT/hrdb27" LOGIN_DATABASE_URL="postgresql://hrdb_login@127.0.0.1:$PORT/hrdb27" \
    GOOGLE_CLIENT_ID=123456789012-rehearsalclientid.apps.googleusercontent.com ALLOWED_ORIGINS=https://hrdb.example.org \
    PGPASSFILE="$PGPASSFILE" node dist/server.js >"$WORK/app.log" 2>&1 ) &
APP_PID=$!
UP=""; for i in $(seq 1 60); do
  [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$APP_PORT/health/ready")" = 200 ] && { UP=y; break; }; sleep 0.5; done
OUT=$(tail -5 "$WORK/app.log")
check S1 "the production build starts against the released database (role checks pass) and /health/ready is 200" "$(ok "$UP")"
H=$(curl -s -D - -o /dev/null "http://127.0.0.1:$APP_PORT/api/contacts" | tr -d '\r')
OUT="$H"
check S2 "an unauthenticated API call is 401 with Cache-Control: no-store" \
  "$(ok "$(echo "$H" | grep -q '^HTTP/1.1 401' && echo "$H" | grep -qi '^cache-control: no-store' && echo y)")"
H=$(curl -s -D - -o "$WORK/signin.json" -H 'origin: https://hrdb.example.org' -H 'content-type: application/json' \
  --data '{"credential":"not-a-google-token"}' "http://127.0.0.1:$APP_PORT/auth/google" | tr -d '\r')
OUT="$H $(cat "$WORK/signin.json")"
check S3 "sign-in is configured (a bad Google token is refused as such, not 503 auth_not_configured)" \
  "$(ok "$( ! grep -q 'auth_not_configured' "$WORK/signin.json" && ! echo "$H" | grep -q '^HTTP/1.1 5' && echo y)")"
H=$(curl -s -D - -o /dev/null -H 'origin: https://evil.example.org' -X POST "http://127.0.0.1:$APP_PORT/auth/logout" | tr -d '\r')
OUT="$H"
check S4 "a state-changing request from another origin is refused" "$(ok "$(echo "$H" | grep -q '^HTTP/1.1 403' && echo y)")"
stop_app

# ---- K. Rollback order, rollback of 0013, 0012, 0011, and re-apply ----------------------------------
apply "$R11"; check K1 "the 0011 rollback refuses while 0012/0013 are applied; nothing changed" "$(ok "$( [ $RC -ne 0 ] && [ "$(schema)" = "$S13" ] && echo y)")"
apply "$R12"; check K2 "the 0012 rollback refuses while 0013 is applied; nothing changed" \
  "$(ok "$( [ $RC -ne 0 ] && echo "$OUT" | grep -q 'migration 0013 is applied' && [ "$(schema)" = "$S13" ] && echo y)")"
apply "$R13"; check K3 "the 0013 rollback runs and returns exactly the 0012 schema" "$(ok "$( [ $RC -eq 0 ] && [ "$(schema)" = "$S12" ] && echo y)")"
apply "$R12"; check K4 "the 0012 rollback runs and returns exactly the 0011 schema" "$(ok "$( [ $RC -eq 0 ] && [ "$(schema)" = "$S11" ] && echo y)")"
apply "$R11"
check K5 "the 0011 rollback runs (no audit rows carry a session yet)" "$(ok "$( [ $RC -eq 0 ] && echo y)")"
KOK=y; for m in "$M11" "$M12" "$M13"; do apply "$m"; [ $RC -eq 0 ] || { KOK=""; break; }; done
OUT2=$(PGOPTIONS='-c default_transaction_read_only=on' pg -U postgres -d hrdb27 -At -v expect_seed=off -f "$VERIFY" 2>&1 | tr -d '\r')
check K6 "0011, 0012 and 0013 re-apply, the schema equals the first release exactly, and the release verification passes again" \
  "$(ok "$( [ -n "$KOK" ] && [ "$(schema)" = "$S13" ] && echo "$OUT2" | grep -q '^RELEASE|VERDICT|OK' && echo y)")"

# ---- F. Full rollback chain (Stage 8.1): 0013 -> 0012 -> 0011 -> 0010 -> 0009 -> 0008 -> 0007, each
# refusal-free on an empty database, ending byte-identical (schema dump) to the state before 0007. -------
R10=db/rollback/20261213_0010_concurrency_and_ownership_guards.down.sql
R9=db/rollback/20261213_0009_audit_and_contact_lifecycle.down.sql
R8=db/rollback/20261213_0008_contact_integrity.down.sql
R7=db/rollback/20261212_0007_two_active_admins.down.sql
apply "$R10"; check F1 "the 0010 rollback refuses while 0011-0013 are applied" "$(ok "$( [ $RC -ne 0 ] && echo y)")"
n=2; FOK=y
for r in "$R13" "$R12" "$R11" "$R10" "$R9" "$R8" "$R7"; do
  apply "$r"; check "F$n" "$(basename "$r") runs" "$(ok "$( [ $RC -eq 0 ] && echo y)")"; [ $RC -eq 0 ] || FOK=""; n=$((n + 1))
done
check F9 "after the full rollback the schema is identical to the state before 0007 (pg_dump --schema-only)" \
  "$(ok "$( [ -n "$FOK" ] && [ "$(schema)" = "$S0" ] && echo y)")"
for m in "$M7" "$M8" "$M9" "$M10" "$M11" "$M12" "$M13"; do apply "$m"; [ $RC -eq 0 ] || break; done
OUT2=$(PGOPTIONS='-c default_transaction_read_only=on' pg -U postgres -d hrdb27 -At -v expect_seed=off -f "$VERIFY" 2>&1 | tr -d '\r')
check F10 "0007-0013 re-apply after the full rollback, the schema equals the first release, and the release verification passes" \
  "$(ok "$( [ $RC -eq 0 ] && [ "$(schema)" = "$S13" ] && echo "$OUT2" | grep -q '^RELEASE|VERDICT|OK' && echo y)")"

echo "STAGE8|end $(date '+%Y-%m-%d %H:%M:%S')|$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
