#!/usr/bin/env bash
# HRDB k6 performance suite: the LOCAL THROWAWAY environment (synthetic data only).
#
#   PERF_ROOT=<new folder outside the repository and OneDrive> bash perf/k6/tools/local-env.sh up
#   PERF_ROOT=... bash perf/k6/tools/local-env.sh mint      # fresh synthetic sessions (after 2 h idle)
#   PERF_ROOT=... bash perf/k6/tools/local-env.sh start     # start cluster + backend again (after a reboot)
#   PERF_ROOT=... bash perf/k6/tools/local-env.sh status    # is the cluster and backend up?
#   PERF_ROOT=... bash perf/k6/tools/local-env.sh db-stats  # read-only DB statistics for the report
#   PERF_ROOT=... bash perf/k6/tools/local-env.sh monitor   # sample DB + backend every 5 s (Ctrl+C)
#   PERF_ROOT=... bash perf/k6/tools/local-env.sh restart-app
#   PERF_ROOT=... bash perf/k6/tools/local-env.sh down      # stop everything and delete PERF_ROOT
#
# `up` follows tests/rehearsal/run_deployment_rehearsal.sh: a NEW PostgreSQL 19 cluster on 127.0.0.1
# (never 5432 or 5433), the verified schema-only base dump, migrations 0007-0013 from this repository,
# verify_release.sql, the SYNTHETIC roster of tests/db/seed/make_seed_inputs.py (2 Admins, 6 EDs,
# 84 members, all seedtest.*@svce.ac.in), a production build of the backend started with
# NODE_ENV=production and the production pool limits, synthetic sessions minted the way the backend
# does after Google verified a token (tests/rehearsal/workflows.mjs), and about 3,400 synthetic
# contacts loaded through the real import API.
#
# Nothing here can reach production: every connection is 127.0.0.1 on this run's own ports, the
# cluster and its passwords are created by this script, and the session tokens it mints exist only
# in this throwaway database. Secrets (pgpass, sessions) live in PERF_ROOT, outside the repository
# and OneDrive, and are deleted by `down`.
set -u
HERE=$(cd "$(dirname "$0")" && pwd); REPO=$(cd "$HERE/../../.." && pwd)
PGBIN=${PGBIN:-"/c/Program Files/PostgreSQL/19/bin"}
PG_PORT=${PG_PORT:-5471}
APP_PORT=${APP_PORT:-3971}
PERF_ROOT=${PERF_ROOT:?set PERF_ROOT to a new folder outside the repository and OneDrive}
BACKUP=${BACKUP:-"$HOME/hrdb27-backups/hrdb27-pre-stage8-20261213-184330.dump"}
ORIGIN=https://hrdb.perf.test
MARKER=hrdb-perf-local-v1
unset PGPASSWORD PGOPTIONS PGHOST PGPORT PGUSER PGDATABASE PSQLRC PGSERVICE
die() { echo "STOP|$*" >&2; exit 2; }
say() { echo "LOCAL-ENV|$*"; }

# The throwaway helpers take PORT and WORK; WORK is the cluster folder inside PERF_ROOT.
PORT=$PG_PORT
. "$REPO/tests/db/lib/throwaway_cluster.sh"
ROOT=$(tc_path "$PERF_ROOT")
WORK="$ROOT/cluster"
STATE="$ROOT/state.json"
SECRETS="$ROOT/secrets"
APP="$ROOT/app"

pg() { "$PGBIN/psql" -X -w -h 127.0.0.1 -p "$PG_PORT" "$@"; }
su() { pg -U postgres -d hrdb27 -v ON_ERROR_STOP=1 "$@"; }
ro() { PGOPTIONS='-c default_transaction_read_only=on' pg -U postgres -d hrdb27 -At "$@" | tr -d '\r'; }

guard_ports() {
  for p in "$PG_PORT" "$APP_PORT"; do
    case "$p" in ''|*[!0-9]*) die "ports must be numbers";; esac
  done
  case "$PG_PORT" in 5432|5433) die "PG_PORT $PG_PORT is a live PostgreSQL port (5432 production default, 5433 laptop hrdb27)";; esac
  case "$APP_PORT" in 3000|80|443) die "APP_PORT $APP_PORT is refused: 3000 is the production backend port (an SSH tunnel to it would be production)";; esac
}

guard_root_outside() {
  local w r
  w=$(tc_lower "$ROOT"); r=$(tc_lower "$(tc_path "$REPO")")
  case "$w/" in "$r"/*) die "PERF_ROOT must be outside the repository";; esac
  case "$w" in *onedrive*) die "PERF_ROOT must not be inside OneDrive (it would be synced)";; esac
}

require_state() {
  [ -f "$STATE" ] || die "no $STATE: run 'up' first (or PERF_ROOT is wrong)"
  grep -q "\"marker\": \"$MARKER\"" "$STATE" || die "$STATE is not a perf-suite state file"
  PG_PORT=$(sed -n 's/.*"pgPort": \([0-9]*\).*/\1/p' "$STATE"); APP_PORT=$(sed -n 's/.*"appPort": \([0-9]*\).*/\1/p' "$STATE")
  PORT=$PG_PORT; guard_ports
  export PGPASSFILE="$WORK/pgpass"
}

app_pid() { netstat -ano 2>/dev/null | grep LISTENING | grep -E "127\.0\.0\.1:$APP_PORT\s" | awk '{print $NF}' | head -1; }

stop_app() {
  local pid; pid=$(app_pid)
  [ -n "$pid" ] && taskkill //PID "$pid" //F >/dev/null 2>&1
  sleep 1
}

# Launch a Windows command line fully detached from this shell (WMI Win32_Process.Create): no
# inherited handles and no shared console, so neither PostgreSQL nor the backend dies or blocks when
# the shell, the PowerShell window or the tool that ran this script goes away.
detached() {   # detached <launcher .cmd file>
  local cmdfile; cmdfile=$(cygpath -w "$1")
  powershell.exe -NoProfile -NonInteractive -Command "\$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'cmd.exe /d /c \"$cmdfile\"' }; exit [int]\$r.ReturnValue" </dev/null >/dev/null 2>&1
}

cluster_running() { "$PGBIN/pg_ctl" -D "$WORK/data" status >/dev/null 2>&1; }

start_cluster() {
  cluster_running && return 0
  local f="$ROOT/start-cluster.cmd"
  printf '@echo off\r\n"%s" -D "%s" -l "%s" -o "-p %s -c listen_addresses=127.0.0.1" start\r\n' \
    "$(cygpath -w "$PGBIN/pg_ctl.exe")" "$(cygpath -w "$WORK/data")" "$(cygpath -w "$WORK/server.log")" "$PG_PORT" > "$f"
  detached "$f" || die "could not launch PostgreSQL"
  local i; for i in $(seq 1 60); do
    "$PGBIN/pg_isready" -q -h 127.0.0.1 -p "$PG_PORT" && return 0; sleep 0.5; done
  die "the throwaway cluster did not start (see $WORK/server.log)"
}

start_app() {
  [ -z "$(app_pid)" ] || die "something already listens on 127.0.0.1:$APP_PORT"
  [ -f "$ROOT/app.log" ] && mv "$ROOT/app.log" "$ROOT/app-$(date '+%Y%m%d-%H%M%S').log"
  # Production settings (deploy/backend.env.production.example) except the origin and a dummy
  # client id. The launcher holds no secret (passwords stay in the cluster's pgpass file).
  local f="$ROOT/start-app.cmd" w; w() { cygpath -w "$1"; }
  {
    printf '@echo off\r\nsetlocal\r\n'
    printf 'set PGPASSWORD=\r\nset PGOPTIONS=\r\nset PGHOST=\r\nset PGPORT=\r\nset PGUSER=\r\nset PGDATABASE=\r\n'
    printf 'set NODE_ENV=production\r\nset HOST=127.0.0.1\r\nset PORT=%s\r\nset LOG_LEVEL=info\r\nset LOG_PRETTY=false\r\n' "$APP_PORT"
    printf 'set ENABLE_API_DOCS=false\r\nset SHUTDOWN_TIMEOUT_MS=15000\r\nset TRUST_PROXY=none\r\n'
    printf 'set DATABASE_URL=postgresql://hrdb_app@127.0.0.1:%s/hrdb27\r\nset DB_EXPECTED_ROLE=hrdb_app\r\n' "$PG_PORT"
    printf 'set LOGIN_DATABASE_URL=postgresql://hrdb_login@127.0.0.1:%s/hrdb27\r\nset DB_LOGIN_ROLE=hrdb_login\r\n' "$PG_PORT"
    printf 'set DB_POOL_MAX=%s\r\nset DB_STATEMENT_TIMEOUT_MS=10000\r\nset DB_LOCK_TIMEOUT_MS=5000\r\nset DB_IDLE_IN_TRANSACTION_TIMEOUT_MS=15000\r\n' "${DB_POOL_MAX:-10}"
    printf 'set GOOGLE_CLIENT_ID=123456789012-perfsyntheticclient.apps.googleusercontent.com\r\nset ALLOWED_ORIGINS=%s\r\n' "$ORIGIN"
    printf 'set SESSION_TTL_MINUTES=720\r\nset SESSION_IDLE_MINUTES=120\r\nset COOKIE_SECURE=true\r\n'
    printf 'set PGPASSFILE=%s\r\n' "$(w "$WORK/pgpass")"
    printf 'cd /d "%s"\r\n' "$(w "$APP")"
    printf '"%s" dist\\server.js >> "%s" 2>> "%s"\r\n' "$(w "$(command -v node)")" "$(w "$ROOT/app.log")" "$(w "$ROOT/app.err.log")"
  } > "$f"
  detached "$f" || return 1
  local i; for i in $(seq 1 60); do
    [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$APP_PORT/health/ready")" = 200 ] && return 0; sleep 0.5; done
  return 1
}

write_state() {
  cat > "$STATE" <<EOF
{
  "marker": "$MARKER",
  "createdAt": "$(date -u '+%Y-%m-%dT%H:%M:%SZ')",
  "pgPort": $PG_PORT,
  "appPort": $APP_PORT,
  "baseUrl": "http://127.0.0.1:$APP_PORT",
  "origin": "$ORIGIN",
  "sessionsFile": "$SECRETS/sessions.json",
  "rosterFile": "$ROOT/inputs/expected_roster.txt"
}
EOF
}

mint() {
  ( umask 077; mkdir -p "$SECRETS" )
  PERF_STATE="$STATE" PGPASSFILE="$PGPASSFILE" BACKEND_DIR="$REPO/backend" node "$HERE/mint-sessions.mjs" || die "minting sessions failed"
}

cmd=${1:-}
case "$cmd" in
up)
  guard_ports; guard_root_outside
  if [ -e "$ROOT" ] && [ -n "$(ls -A "$ROOT" 2>/dev/null)" ]; then die "PERF_ROOT ($ROOT) exists and is not empty; give a new folder"; fi
  mkdir -p "$ROOT" || die "cannot create $ROOT"
  tc_guard
  tc_port_in_use "$APP_PORT" && die "APP_PORT $APP_PORT is already in use"
  [ -f "$BACKUP" ] || die "base dump not found: $BACKUP"
  ( cd "$(dirname "$BACKUP")" && sha256sum -c --quiet "$(basename "$BACKUP").sha256" ) || die "base dump checksum does not match"
  cd "$REPO" || die repo
  sha256sum -c --quiet db/CHECKSUMS.sha256 >/dev/null 2>&1 || die "db/CHECKSUMS.sha256 does not match the migrations"

  say "1/8 new cluster on 127.0.0.1:$PG_PORT"
  tc_init
  # Statistics for the bottleneck analysis (this throwaway cluster only): pg_stat_statements and
  # slow-statement logging. Production settings are not touched.
  cat >> "$WORK/data/postgresql.conf" <<'EOF'
# hrdb perf suite (throwaway cluster only)
shared_preload_libraries = 'pg_stat_statements'
pg_stat_statements.track = top
log_min_duration_statement = 1000
log_lock_waits = on
track_io_timing = on
EOF
  start_cluster
  trap 'echo "STOP|up failed; cleaning up"; stop_app; tc_cleanup; rm -rf "$ROOT"' ERR
  set -E
  pg -U postgres -d postgres -q -v ON_ERROR_STOP=1 -c "CREATE ROLE hrdb_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT" \
     -c "CREATE DATABASE hrdb27 ENCODING 'UTF8' TEMPLATE template0" >/dev/null
  tc_set_password hrdb_app

  say "2/8 schema-only base dump and migrations 0007-0013"
  "$PGBIN/pg_restore" -h 127.0.0.1 -p "$PG_PORT" -U postgres -d hrdb27 --single-transaction --exit-on-error "$BACKUP" >"$ROOT/restore.log" 2>&1
  su -q --single-transaction -f deploy/sql/provision_hrdb_login.sql >/dev/null 2>&1
  tc_set_password hrdb_login
  for f in db/migrations/2026121[234]_00{07,08,09,10,11,12,13}_*.sql; do
    su --single-transaction -q -f "$f" >/dev/null 2>"$ROOT/mig.err" || { cat "$ROOT/mig.err"; false; }
  done
  ro -v expect_seed=off -f deploy/sql/verify_release.sql 2>&1 | grep -q '^RELEASE|VERDICT|OK' || { echo "verify_release failed"; false; }

  say "3/8 synthetic roster (2 Admins, 6 EDs, 84 members)"
  IN="$ROOT/inputs"; mkdir -p "$IN"; python tests/db/seed/make_seed_inputs.py "$IN" >/dev/null
  SYSID=$(ro -c "SELECT system_identifier FROM pg_control_system()"); TARGET="hrdb27@$PG_PORT"
  su -v confirm_target="$TARGET" -v confirm_sysid="$SYSID" -f db/seed/provision_seed_role.sql >/dev/null 2>&1
  tc_set_password hrdb_seed
  python db/seed/run_seed.py live --users "$IN/valid.csv" --teams "$IN/teams.txt" --psql "$PGBIN/psql.exe" --host 127.0.0.1 --port "$PG_PORT" --dbname hrdb27 \
    --confirm-target "$TARGET" --confirm-sysid "$SYSID" --users-sha256 "$(sha256sum "$IN/valid.csv" | cut -d' ' -f1)" \
    --teams-sha256 "$(sha256sum "$IN/teams.txt" | cut -d' ' -f1)" >"$ROOT/seed.log" 2>&1
  su -v confirm_target="$TARGET" -v confirm_sysid="$SYSID" -f db/seed/remove_seed_role.sql >/dev/null 2>&1
  tc_forget_password hrdb_seed
  ro -v expect_seed=on -f deploy/sql/verify_release.sql 2>&1 | grep -q '^RELEASE|VERDICT|OK' || { echo "verify_release (seeded) failed"; false; }
  pg -U postgres -d hrdb27 -q -v ON_ERROR_STOP=1 -c "CREATE EXTENSION IF NOT EXISTS pg_stat_statements" >/dev/null

  say "4/8 backend production build"
  mkdir -p "$APP"
  ( cd backend && npx tsc -p tsconfig.build.json --outDir "$APP/dist" ) >"$ROOT/build.log" 2>&1
  cp backend/package.json "$APP/"
  MSYS_NO_PATHCONV=1 cmd /c mklink /J "$(cygpath -w "$APP/node_modules")" "$(cygpath -w "$REPO/backend/node_modules")" >/dev/null

  say "5/8 backend on 127.0.0.1:$APP_PORT (NODE_ENV=production, DB_POOL_MAX=${DB_POOL_MAX:-10})"
  start_app || { echo "backend did not become ready (see $ROOT/app.log)"; false; }
  write_state

  say "6/8 synthetic sessions (throwaway database only)"
  mint

  say "7/8 synthetic contacts through the import API"
  PERF_STATE="$STATE" node "$HERE/seed-data.mjs" || { echo "seeding data failed"; false; }

  say "8/8 statistics reset (so the first test starts clean)"
  pg -U postgres -d hrdb27 -q -c "SELECT pg_stat_statements_reset()" -c "SELECT pg_stat_reset()" >/dev/null
  trap - ERR
  say "READY|base url http://127.0.0.1:$APP_PORT|state $STATE"
  ;;
mint)
  require_state; mint ;;
start)
  require_state; start_cluster; [ -n "$(app_pid)" ] || start_app || die "backend did not start (see $ROOT/app.err.log)"; say "started|cluster 127.0.0.1:$PG_PORT, backend http://127.0.0.1:$APP_PORT" ;;
status)
  require_state
  echo "cluster: $("$PGBIN/pg_ctl" -D "$WORK/data" status >/dev/null 2>&1 && echo running || echo stopped) on 127.0.0.1:$PG_PORT"
  echo "backend: $(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$APP_PORT/health/ready") from /health/ready (pid $(app_pid))"
  ;;
restart-app)
  require_state; stop_app; start_app && say "backend restarted" || die "backend did not restart (see $ROOT/app.log)" ;;
db-stats)
  require_state
  ro <<'SQL'
\pset footer off
\echo == connections by state (hrdb27)
SELECT coalesce(application_name, '?') AS app, coalesce(state, '?') AS state, count(*) FROM pg_stat_activity WHERE datname = 'hrdb27' GROUP BY 1, 2 ORDER BY 1, 2;
\echo == database totals since the last reset
SELECT xact_commit, xact_rollback, deadlocks, conflicts, temp_files, pg_size_pretty(temp_bytes) AS temp, blks_hit, blks_read,
       round(100.0 * blks_hit / nullif(blks_hit + blks_read, 0), 2) AS cache_hit_pct FROM pg_stat_database WHERE datname = 'hrdb27';
\echo == row counts
SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM contacts WHERE deleted_at IS NULL) AS active_contacts,
       (SELECT count(*) FROM contacts WHERE deleted_at IS NOT NULL) AS deleted_contacts, (SELECT count(*) FROM status_history) AS history,
       (SELECT count(*) FROM audit_log) AS audit_events, (SELECT count(*) FROM hrdb_auth.sessions) AS sessions,
       (SELECT count(*) FROM hrdb_auth.rate_limit_hits) AS rate_limit_rows;
\echo == top 15 statements by total time (normalised text, no values)
SELECT calls, round(total_exec_time::numeric, 0) AS total_ms, round(mean_exec_time::numeric, 2) AS mean_ms,
       round(max_exec_time::numeric, 1) AS max_ms, rows, left(regexp_replace(query, '\s+', ' ', 'g'), 110) AS query
  FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = 'hrdb27')
 ORDER BY total_exec_time DESC LIMIT 15;
\echo == tables: sequential vs index scans
SELECT relname, seq_scan, seq_tup_read, idx_scan, n_live_tup, n_dead_tup FROM pg_stat_user_tables ORDER BY seq_tup_read DESC LIMIT 10;
SQL
  echo "== slow statements logged (>= 1 s) and lock waits in the server log: $(tc_log_hits 'duration: ') / $(tc_log_hits 'still waiting for')"
  ;;
db-reset-stats)
  require_state
  pg -U postgres -d hrdb27 -q -c "SELECT pg_stat_statements_reset()" -c "SELECT pg_stat_reset()" >/dev/null && say "statistics reset" ;;
monitor)
  require_state
  OUTF=${MONITOR_OUT:-"$ROOT/monitor-$(date '+%Y%m%d-%H%M%S').csv"}
  echo "time,db_active,db_idle,db_idle_in_tx,db_waiting_locks,app_pid,app_working_set_mb,app_cpu_seconds,system_cpu_pct" | tee "$OUTF"
  while :; do
    row=$(ro -F, -c "SELECT count(*) FILTER (WHERE state = 'active'), count(*) FILTER (WHERE state = 'idle'), count(*) FILTER (WHERE state LIKE 'idle in transaction%'), count(*) FILTER (WHERE wait_event_type = 'Lock') FROM pg_stat_activity WHERE datname = 'hrdb27' AND pid <> pg_backend_pid()")
    pid=$(app_pid); proc=",,"
    # Backend working set (MB) and cumulative CPU seconds (one core fully busy = +5 per 5 s sample),
    # and the whole machine's CPU load: the backend runs JavaScript on one thread.
    [ -n "$pid" ] && proc=$(powershell.exe -NoProfile -NonInteractive -Command "\$p = Get-Process -Id $pid; \$l = (Get-CimInstance Win32_Processor | Measure-Object LoadPercentage -Average).Average; '{0},{1:F1},{2}' -f [int](\$p.WorkingSet64 / 1MB), \$p.CPU, \$l" </dev/null 2>/dev/null | tr -d '\r')
    echo "$(date '+%H:%M:%S'),$row,$pid,$proc" | tee -a "$OUTF"
    sleep "${MONITOR_INTERVAL:-5}"
  done ;;
down)
  [ -f "$STATE" ] || die "no $STATE: refusing to delete a folder this script did not create"
  require_state; guard_root_outside
  stop_app
  tc_cleanup
  rm -rf "$SECRETS" "$APP" "$ROOT/inputs"
  rm -rf "$ROOT"
  say "DOWN|backend stopped, cluster deleted, $ROOT removed (sessions and passwords with it)"
  ;;
*)
  sed -n 2,12p "$0"; exit 1 ;;
esac
