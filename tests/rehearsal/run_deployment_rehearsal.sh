#!/usr/bin/env bash
# HRDB final deployment rehearsal (16 Dec 2026) on DISPOSABLE clusters with SYNTHETIC data only.
# Never touches 5432, 5433 or 5491. Follows deploy/README.md section 3 and deploy/CHECKLISTS.md:
#   1 fresh database, 2 migrations 0007-0013 (+ rerun refused) and verification, 3 synthetic seed,
#   4-5 production builds and backend start, 6 workflows (tests/rehearsal/workflows.mjs: sign-in,
#   authorization, Admin, member/ED, CSV import, export, transfers, handover, delete/restore),
#   11 backup + verify_backup.sh, 12 restore onto a NEW cluster, 13-14 restart and final health.
# Windows (Git Bash) with PostgreSQL 19:
#   ROOT=<new folder outside the repository and OneDrive> bash tests/rehearsal/run_deployment_rehearsal.sh
# Environment: PGBIN, PORT (5465), PORT2 (5466), APP_PORT (3981), BACKUP (the verified schema-only base).
set -u
HERE=$(cd "$(dirname "$0")" && pwd); REPO=$(cd "$HERE/../.." && pwd)
PGBIN=${PGBIN:-"/c/Program Files/PostgreSQL/19/bin"}
PORT=${PORT:-5465}; PORT2=${PORT2:-5466}; APP_PORT=${APP_PORT:-3981}
ROOT=${ROOT:?}; WORK="$ROOT/c1"
BACKUP=${BACKUP:-"$HOME/hrdb27-backups/hrdb27-pre-stage8-20261213-184330.dump"}
ORIGIN=https://hrdb.rehearsal.test
unset PGPASSWORD PGOPTIONS PGHOST PGPORT PGUSER PGDATABASE PSQLRC PGSERVICE
PASS=0; FAIL=0
die() { echo "STOP|$*"; exit 2; }
check() { if [ "$3" -eq 0 ]; then PASS=$((PASS + 1)); echo "PASS|$1|$2"; else FAIL=$((FAIL + 1)); echo "FAIL|$1|$2"; [ -n "${OUT:-}" ] && echo "   OUT: $(echo "$OUT" | tr '\n' ' ' | cut -c1-600)"; fi; OUT=""; }
ok() { [ "$1" ] && echo 0 || echo 1; }
. "$REPO/tests/db/lib/throwaway_cluster.sh"
cd "$REPO" || die repo
tc_guard
pg() { "$PGBIN/psql" -X -w -h 127.0.0.1 -p "$PORT" "$@"; }
su() { pg -U postgres -d hrdb27 -v ON_ERROR_STOP=1 "$@"; }
ro() { PGOPTIONS='-c default_transaction_read_only=on' pg -U postgres -d hrdb27 -At "$@" | tr -d '\r'; }
APP_PID=""
stop_app() {
  [ -n "$APP_PID" ] && kill "$APP_PID" 2>/dev/null
  local pid; pid=$(netstat -ano 2>/dev/null | grep LISTENING | grep -E "127\.0\.0\.1:$APP_PORT\s" | awk '{print $NF}' | head -1)
  [ -n "$pid" ] && taskkill //PID "$pid" //F >/dev/null 2>&1
  APP_PID=""; sleep 1
}
start_app() {   # start_app <db port>
  ( cd "$APP" && exec env -i PATH="$PATH" SYSTEMROOT="${SYSTEMROOT:-C:\\Windows}" TEMP="${TEMP:-/tmp}" TMP="${TMP:-/tmp}" NODE_ENV=production HOST=127.0.0.1 PORT=$APP_PORT LOG_LEVEL=info \
    DATABASE_URL="postgresql://hrdb_app@127.0.0.1:$1/hrdb27" LOGIN_DATABASE_URL="postgresql://hrdb_login@127.0.0.1:$1/hrdb27" DB_EXPECTED_ROLE=hrdb_app DB_LOGIN_ROLE=hrdb_login \
    GOOGLE_CLIENT_ID=123456789012-rehearsalclientid.apps.googleusercontent.com ALLOWED_ORIGINS=$ORIGIN ENABLE_API_DOCS=false \
    PGPASSFILE="$PGPASSFILE" node dist/server.js >>"$ROOT/app.log" 2>&1 ) &
  APP_PID=$!
  local i; for i in $(seq 1 60); do
    [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$APP_PORT/health/ready")" = 200 ] && return 0; sleep 0.5; done
  return 1
}
cleanup() { stop_app; tc_cleanup; if [ -n "${WORK2:-}" ]; then WORK=$WORK2 PORT=$PORT2 tc_cleanup; fi; }

echo "REHEARSAL|start $(date '+%F %T')|cluster 127.0.0.1:$PORT, restore target 127.0.0.1:$PORT2, app 127.0.0.1:$APP_PORT"
# ---- 1. Fresh database (runbook steps 2-5) ---------------------------------------------------------
tc_init; tc_start; trap cleanup EXIT
pg -U postgres -d postgres -q -v ON_ERROR_STOP=1 -c "CREATE ROLE hrdb_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT" -c "CREATE DATABASE hrdb27 ENCODING 'UTF8' TEMPLATE template0" >/dev/null
check 1.1 "fresh cluster, role hrdb_app and empty database hrdb27 created" $?
tc_set_password hrdb_app
( cd "$(dirname "$BACKUP")" && sha256sum -c --quiet "$(basename "$BACKUP").sha256" ) && "$PGBIN/pg_restore" -h 127.0.0.1 -p "$PORT" -U postgres -d hrdb27 --single-transaction --exit-on-error "$BACKUP" >"$ROOT/restore.log" 2>&1
check 1.2 "the verified schema-only base (0001-0006, 0 rows) restores in one transaction" $?
OUT=$(su -q --single-transaction -f deploy/sql/provision_hrdb_login.sql 2>&1)
check 1.3 "provision_hrdb_login.sql creates hrdb_login" "$(ok "$(echo "$OUT" | grep -q 'hrdb_login created' && echo y)")"
tc_set_password hrdb_login

# ---- 2. Migrations (steps 5a-7) -------------------------------------------------------------------
OUT=$(sha256sum -c db/CHECKSUMS.sha256 2>&1); N=$(echo "$OUT" | grep -c ': OK$')
check 2.1 "db/CHECKSUMS.sha256: $N files OK, none failed" "$(ok "$( [ "$N" -ge 26 ] && ! echo "$OUT" | grep -qv ': OK$' && echo y)")"
for f in db/migrations/2026121[234]_00{07,08,09,10,11,12,13}_*.sql; do
  [ -f "$f" ] || continue
  OUT=$(su --single-transaction -q -f "$f" 2>&1); RC=$?
  check "2.m$(basename "$f" | cut -d_ -f2)" "migration $(basename "$f") applies in one transaction" $RC
done
OUT=$(su --single-transaction -q -f db/migrations/20261214_0013_deactivation_requires_handover.sql 2>&1); RC=$?
check 2.8 "re-running the last migration is refused and changes nothing" "$(ok "$( [ $RC -ne 0 ] && echo y)")"
OUT=$(ro -v expect_seed=off -f deploy/sql/verify_release.sql 2>&1); OUT=$(echo "$OUT" | grep -E "FAIL|VERDICT")
check 2.9 "verify_release.sql (read-only, no seed): $(echo "$OUT" | grep -c '^RELEASE|CHECK|OK') checks OK, verdict OK" "$(ok "$(echo "$OUT" | grep -q '^RELEASE|VERDICT|OK' && echo y)")"

# ---- 3. Seed with SYNTHETIC users (step 9, db/seed/README.md) ---------------------------------------
IN="$ROOT/inputs"; mkdir -p "$IN"; python tests/db/seed/make_seed_inputs.py "$IN" >/dev/null || die "inputs"
SYSID=$(ro -c "SELECT system_identifier FROM pg_control_system()"); TARGET="hrdb27@$PORT"
OUT=$(su -v confirm_target="$TARGET" -v confirm_sysid="$SYSID" -f db/seed/provision_seed_role.sql 2>&1)
check 3.1 "temporary seed role hrdb_seed provisioned (target and system identifier confirmed)" $?
tc_set_password hrdb_seed
seed() { python db/seed/run_seed.py "$1" --users "$IN/valid.csv" --teams "$IN/teams.txt" --psql "$PGBIN/psql.exe" --host 127.0.0.1 --port "$PORT" --dbname hrdb27 "${@:2}" 2>&1; }
OUT=$(seed check); check 3.2 "seed input check passes" $?
OUT=$(seed dry-run); RC=$?; U0=$(ro -c "SELECT count(*) FROM users")
check 3.3 "seed dry run passes and writes nothing (users: $U0)" "$(ok "$( [ $RC -eq 0 ] && [ "$U0" = 0 ] && echo y)")"
OUT=$(seed live --confirm-target "$TARGET" --confirm-sysid "$SYSID" --users-sha256 "$(sha256sum "$IN/valid.csv" | cut -d' ' -f1)" --teams-sha256 "$(sha256sum "$IN/teams.txt" | cut -d' ' -f1)")
check 3.4 "seed live run succeeds" $?
OUT=$(su -v confirm_target="$TARGET" -v confirm_sysid="$SYSID" -f db/seed/remove_seed_role.sql 2>&1); RC=$?
check 3.5 "seed role removed afterwards" "$(ok "$( [ $RC -eq 0 ] && [ "$(ro -c "SELECT count(*) FROM pg_roles WHERE rolname = 'hrdb_seed'")" = 0 ] && echo y)")"
OUT=$(ro -v expect_seed=on -f deploy/sql/verify_release.sql 2>&1); OUT=$(echo "$OUT" | grep -E "FAIL|VERDICT")
check 3.6 "verify_release.sql with expect_seed=on: verdict OK (6 teams, 6 EDs, 84 members, 2 Admins)" "$(ok "$(echo "$OUT" | grep -q '^RELEASE|VERDICT|OK' && echo y)")"
OUT=$(seed live --confirm-target "$TARGET" --confirm-sysid "$SYSID" --users-sha256 "$(sha256sum "$IN/valid.csv" | cut -d' ' -f1)" --teams-sha256 "$(sha256sum "$IN/teams.txt" | cut -d' ' -f1)"); RC=$?
check 3.7 "running the seed a second time is refused (no seed role, nothing written)" "$(ok "$( [ $RC -ne 0 ] && [ "$(ro -c "SELECT count(*) FROM users")" = 92 ] && echo y)")"

# ---- 4-5. Production builds and backend start (step 12) ---------------------------------------------
APP="$ROOT/app"; mkdir -p "$APP"
( cd backend && npx tsc -p tsconfig.build.json --outDir "$APP/dist" ) >"$ROOT/build.log" 2>&1
check 4.1 "backend production build (tsc)" $?
cp backend/package.json "$APP/" && MSYS_NO_PATHCONV=1 cmd /c mklink /J "$(cygpath -w "$APP/node_modules")" "$(cygpath -w "$REPO/backend/node_modules")" >/dev/null
( cd frontend && VITE_GOOGLE_CLIENT_ID=123456789012-rehearsalclientid.apps.googleusercontent.com npx vite build --outDir "$ROOT/fe" --emptyOutDir ) >"$ROOT/fe-build.log" 2>&1
check 5.1 "frontend production build (vite)" "$(ok "$( [ $? -eq 0 ] && [ -f "$ROOT/fe/index.html" ] && echo y)")"
check 5.2 "the bundle calls only its own origin (no localhost or backend URL baked in) and holds the public client id only" \
  "$(ok "$( ! grep -rqE 'localhost:3000|127\.0\.0\.1:3000|postgresql://' "$ROOT/fe" && grep -rq 'rehearsalclientid' "$ROOT/fe/assets" && echo y)")"
start_app "$PORT"; check 5.3 "production backend starts (role checks) and /health/ready is 200" $?
OUT=$(curl -s "http://127.0.0.1:$APP_PORT/health"); check 5.4 "/health answers ok" "$(ok "$(echo "$OUT" | grep -q '"status":"ok"' && echo y)")"
OUT=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$APP_PORT/docs"); check 5.5 "API docs are off in production (404)" "$(ok "$( [ "$OUT" = 404 ] && echo y)")"

# ---- 6-10. Workflows: authentication, Admin, users, CSV upload, transfers ----------------------------
export BASE="http://127.0.0.1:$APP_PORT" ORIGIN PGPORT=$PORT PGPASSFILE ROSTER="$IN/valid.csv" BACKEND_DIR="$REPO/backend" STATE_FILE="$ROOT/state.json"
node "$HERE/workflows.mjs" main | tee "$ROOT/workflows-main.log"
W=$(grep '^WORKFLOWS|main' "$ROOT/workflows-main.log"); WF=$(grep -c '^FAIL' "$ROOT/workflows-main.log")
check 6.1 "workflow checks: $W" "$(ok "$( [ "$WF" = 0 ] && [ -n "$W" ] && echo y)")"
OUT=$(grep -ciE 'seedtest|rehearsal\.newmember|9876500|hrdb-csrf|__Host-hrdb_session=' "$ROOT/app.log"); check 6.2 "backend log holds no emails, phone numbers, cookies or tokens ($OUT hits)" "$(ok "$( [ "$OUT" = 0 ] && echo y)")"

# ---- 11. Backup (step 8 / hrdb-backup.sh equivalent) ------------------------------------------------
BK="$ROOT/bk"; mkdir -p "$BK"; F="$BK/hrdb27-rehearsal.dump"
PGOPTIONS='-c default_transaction_read_only=on' "$PGBIN/pg_dump" -h 127.0.0.1 -p "$PORT" -U postgres -Fc -d hrdb27 -f "$F"; RC=$?
( cd "$BK" && sha256sum hrdb27-rehearsal.dump > hrdb27-rehearsal.dump.sha256 )
ro -f scripts/db/schema_fingerprint.sql -f db/evidence/baseline/inventory.sql -f scripts/db/data_digest.sql > "$F.expect"
check 11.1 "read-only backup taken while the app runs, SHA-256 and fingerprint+digest recorded" "$(ok "$( [ $RC -eq 0 ] && [ -s "$F.expect" ] && echo y)")"
OUT=$(BACKUP="$F" EXPECT="$F.expect" PORT=5467 WORK="$ROOT/vb" bash scripts/db/verify_backup.sh 2>&1)
check 11.2 "verify_backup.sh: restore on a throwaway matches schema and every table digest" "$(ok "$(echo "$OUT" | grep -q 'VERIFY|OK' && echo y)")"

# ---- 12. Restore onto a NEW cluster (a lost host), runbook section 4 -------------------------------
stop_app
WORK2="$ROOT/c2"; ( WORK=$WORK2 PORT=$PORT2; tc_guard )
SAVE_PGPASS=$PGPASSFILE; WORKSAVE=$WORK; PORTSAVE=$PORT
WORK=$WORK2; PORT=$PORT2; tc_init; tc_start
pg -U postgres -d postgres -q -v ON_ERROR_STOP=1 -c "CREATE ROLE hrdb_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT" -c "CREATE DATABASE hrdb27 ENCODING 'UTF8' TEMPLATE template0" >/dev/null
su -q --single-transaction -f deploy/sql/provision_hrdb_login.sql >/dev/null 2>&1
tc_set_password hrdb_app; tc_set_password hrdb_login
( cd "$BK" && sha256sum -c --quiet hrdb27-rehearsal.dump.sha256 ) && "$PGBIN/pg_restore" -h 127.0.0.1 -p "$PORT" -U postgres -d hrdb27 --single-transaction --exit-on-error "$F" >"$ROOT/restore2.log" 2>&1
check 12.1 "on a new cluster: roles first, then the backup restores in one transaction" $?
OUT=$(ro -v expect_seed=off -f deploy/sql/verify_release.sql 2>&1); OUT=$(echo "$OUT" | grep -E "FAIL|VERDICT")
check 12.2 "verify_release.sql (structure: migrations, roles, grants, policies) passes on the restored database" "$(ok "$(echo "$OUT" | grep -q '^RELEASE|VERDICT|OK' && echo y)")"
OUT=$(diff <(ro -f scripts/db/data_digest.sql) <(PGPASSFILE=$SAVE_PGPASS PGOPTIONS='-c default_transaction_read_only=on' "$PGBIN/psql" -X -w -h 127.0.0.1 -p "$PORTSAVE" -U postgres -d hrdb27 -At -f scripts/db/data_digest.sql | tr -d '\r') 2>&1)
check 12.3 "the restored data digest equals the source's" "$(ok "$( [ -z "$OUT" ] && echo y)")"

# ---- 13-14. Application restart on the restored database, final health --------------------------------
start_app "$PORT2"; check 13.1 "the backend restarts against the restored database; /health/ready 200" $?
export PGPORT=$PORT2
node "$HERE/workflows.mjs" after-restore | tee "$ROOT/workflows-restore.log"
W=$(grep '^WORKFLOWS|after' "$ROOT/workflows-restore.log"); WF=$(grep -c '^FAIL' "$ROOT/workflows-restore.log")
check 13.2 "after-restore checks: $W" "$(ok "$( [ "$WF" = 0 ] && [ -n "$W" ] && echo y)")"
stop_app; start_app "$PORT2"; check 14.1 "a second restart: /health/ready 200 again" $?
OUT=$(curl -s -o /dev/null -w '%{http_code}' -H "cookie: __Host-hrdb_session=$(printf 'x%.0s' $(seq 1 43))" "http://127.0.0.1:$APP_PORT/api/contacts")
check 14.2 "final: an unauthenticated API call is still 401" "$(ok "$( [ "$OUT" = 401 ] && echo y)")"
stop_app
WORK=$WORKSAVE; PORT=$PORTSAVE
echo "REHEARSAL|end $(date '+%F %T')|$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
