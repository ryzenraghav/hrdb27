#!/usr/bin/env bash
# Disposable cluster at release level 0013 for the backend e2e suites (synthetic data only), then
# `vitest run test/e2e` against it with the Stage 7 block enabled (HRDB_E2E_LOGIN_URL).
#   WORK=<new folder outside the repository and OneDrive> bash tests/rehearsal/run_backend_e2e.sh
set -u
REPO=$(cd "$(dirname "$0")/../.." && pwd)
PGBIN=${PGBIN:-"/c/Program Files/PostgreSQL/19/bin"}
PORT=${PORT:-5461}
WORK=${WORK:?}
BACKUP=${BACKUP:-"$HOME/hrdb27-backups/hrdb27-pre-stage8-20261213-184330.dump"}
unset PGPASSWORD PGOPTIONS PGHOST PGPORT PGUSER PGDATABASE
die() { echo "STOP|$*"; exit 2; }
. "$REPO/tests/db/lib/throwaway_cluster.sh"
tc_guard; cd "$REPO"
pg() { "$PGBIN/psql" -X -w -h 127.0.0.1 -p "$PORT" "$@"; }
tc_init; tc_start; trap tc_cleanup EXIT
pg -U postgres -q -d postgres -v ON_ERROR_STOP=1 -c "CREATE ROLE hrdb_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT" -c "CREATE DATABASE hrdb_e2e" >/dev/null || die roles
tc_set_password hrdb_app
"$PGBIN/pg_restore" -h 127.0.0.1 -p "$PORT" -U postgres -d hrdb_e2e --exit-on-error "$BACKUP" > "$WORK/restore.log" 2>&1 || die restore
pg -U postgres -d hrdb_e2e -q -v ON_ERROR_STOP=1 -c "CREATE ROLE hrdb_login LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT NOREPLICATION CONNECTION LIMIT 5" >/dev/null || die provision   # same statement as deploy/sql/provision_hrdb_login.sql (which insists on the name hrdb27)
tc_set_password hrdb_login
for f in db/migrations/2026121[234]_00{07,08,09,10,11,12,13}_*.sql; do
  [ -f "$f" ] || continue
  pg -U postgres -d hrdb_e2e --single-transaction -v ON_ERROR_STOP=1 -q -f "$f" >/dev/null 2>"$WORK/mig.err" || { cat "$WORK/mig.err"; die "apply $f"; }
  echo "APPLIED|$f"
done
cd backend
HRDB_E2E_DATABASE_URL=postgresql://hrdb_app@127.0.0.1:$PORT/hrdb_e2e \
HRDB_E2E_ADMIN_URL=postgresql://postgres@127.0.0.1:$PORT/hrdb_e2e \
HRDB_E2E_LOGIN_URL=postgresql://hrdb_login@127.0.0.1:$PORT/hrdb_e2e \
PGPASSFILE="$PGPASSFILE" npx vitest run test/e2e 2>&1
echo "VITEST_EXIT $?"
