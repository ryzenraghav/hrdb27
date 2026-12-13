#!/usr/bin/env bash
# HRDB Stage 6: every refusal path of db/seed/recover_initial_seed.sql, one test each, on a THROWAWAY
# cluster built for this run (127.0.0.1, never port 5433), with migrations 0005-0010 applied so the
# audit log exists and holds the seed's own rows.
#
#   bash tests/db/seed/run_recovery_refusal_test.sh
# Environment: PGBIN, PORT (default 5486), BACKUP, WORK (new or empty, outside the repository), KEEP=1,
# SHOWFAIL=1 to print the output of failed checks.
#
# For every refusal, in check mode AND in delete mode, it requires:
#   1. the intended reason, after RECOVER|REFUSED| (and never "malformed array literal", Stage 5 F-01);
#   2. a safe exit: psql fails (non-zero), and RECOVER|DONE is never printed;
#   3. users and teams unchanged (every row hashed);
#   4. audit_log unchanged (every row hashed);
#   5. the schema unchanged, functions and triggers included (pg_dump --schema-only): this
#      project's migration state is its schema; there is no migration ledger table.
# Then: two problems at once report both reasons; check mode passes on a clean seeded copy; delete
# mode removes exactly the users and teams and keeps every earlier audit row.
# The "seeded" users are created directly (synthetic names), as the seed would leave them: active,
# no Google identity linked, nothing else in the database. The full seed is rehearsed separately
# (tests/db/seed/run_seed_rehearsal.sh).

set -u
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
PGBIN=${PGBIN:-"/c/Program Files/PostgreSQL/19/bin"}
PORT=${PORT:-5486}
BACKUP=${BACKUP:-/c/Users/Raghav/hrdb27-backups/hrdb27-pre-0005-0006-20261211-143940.dump}
BACKUP_SHA=4a095193db7cdb325751e619b7b2a33ab7c0c0aa77a3de2e18981c1bbfe1d6e1
MIGRATIONS="db/migrations/20261211_0005_contact_ownership_rules.sql db/migrations/20261211_0006_revoke_sessions_on_deactivation.sql
 db/migrations/20261212_0007_two_active_admins.sql db/migrations/20261213_0008_contact_integrity.sql
 db/migrations/20261213_0009_audit_and_contact_lifecycle.sql db/migrations/20261213_0010_concurrency_and_ownership_guards.sql"
RECOVER=db/seed/recover_initial_seed.sql
DB=hrdb27
WORK=${WORK:-$(mktemp -d)}
unset PGPASSWORD PGOPTIONS PGHOST PGPORT PGUSER PGDATABASE PSQLRC PGSERVICE
PASS=0; FAIL=0
check() { if [ "$3" -eq 0 ]; then PASS=$((PASS + 1)); echo "PASS|$1|$2"; else FAIL=$((FAIL + 1)); echo "FAIL|$1|$2"; [ -n "${SHOWFAIL:-}" ] && echo "   OUT: $(echo "$OUT" | tr '\n' ' ' | cut -c1-400)"; fi; }
ok() { [ "$1" ] && echo 0 || echo 1; }
die() { echo "STOP|$*"; exit 2; }
. "$REPO/tests/db/lib/throwaway_cluster.sh"
tc_guard
cd "$REPO" || die "no repository"
echo "$BACKUP_SHA  $BACKUP" | sha256sum -c --quiet >/dev/null 2>&1 || die "backup missing or not the approved file"

pg() { "$PGBIN/psql" -X -w -h 127.0.0.1 -p "$PORT" -v ON_ERROR_STOP=1 "$@"; }
q() { pg -U postgres -At -d "$1" -c "$2"; }
su() { pg -U postgres -q -d "$DB" "$@" >/dev/null || die "setup: $*"; }
replica() { su -c "SET session_replication_role = replica" -c "$1"; }   # set up a state without firing triggers (as the seed rehearsal does)
schema() { "$PGBIN/pg_dump" -h 127.0.0.1 -p "$PORT" -U postgres -d "$1" --schema-only 2>/dev/null | grep -v '^--' | grep -v '^$' | grep -v '^\\\(un\)\?restrict '; }
rows() { q "$1" "SELECT md5(coalesce((SELECT string_agg(u::text, '|' ORDER BY u.id) FROM users u), '') || '#' || coalesce((SELECT string_agg(t::text, '|' ORDER BY t.id) FROM teams t), ''))"; }
audit() { q "$1" "SELECT count(*) || ':' || md5(coalesce(string_agg(a::text, '|' ORDER BY a.id), '')) FROM audit_log a"; }
snapshot() { echo "$(rows "$1")|$(audit "$1")|$(schema "$1" | md5sum | cut -c1-32)"; }
recover() {   # recover <db> [psql args]; sets OUT and RC
  local d=$1; shift
  OUT=$(pg -U postgres -d "$d" -v confirm_target="$d@$PORT" -v confirm_sysid="$SYSID" "$@" -f "$RECOVER" 2>&1); RC=$?
}
refused_safely() {   # refused_safely <reason>: the reason after RECOVER|REFUSED|, a failing exit, no DONE, no malformed array
  [ $RC -ne 0 ] && echo "$OUT" | grep -q "RECOVER|REFUSED|.*$1" && ! echo "$OUT" | grep -q 'RECOVER|DONE' \
    && ! echo "$OUT" | grep -qi 'malformed array literal'
}
case_check() {   # case_check <id> <db> <reason> <description> [psql args]: check mode and delete mode, all five conditions
  local id=$1 d=$2 reason=$3 desc=$4; shift 4
  local before; before=$(snapshot "$d")
  local mode ok1=y
  for mode in check delete; do
    recover "$d" -v mode=$mode "$@"
    refused_safely "$reason" || ok1=n
    [ "$(snapshot "$d")" = "$before" ] || ok1=n
  done
  check "$id" "$desc: refused with its reason, exits non-zero, users/teams, audit_log and schema unchanged (check and delete mode)" \
    "$(ok "$( [ $ok1 = y ] && echo y)")"
}

# Synthetic people only.
A1=a0000000-0000-4000-8000-000000000001; A2=a0000000-0000-4000-8000-000000000002
ED=e0000000-0000-4000-8000-000000000001; TM=70000000-0000-4000-8000-000000000001
M1=b0000000-0000-4000-8000-000000000001; M2=b0000000-0000-4000-8000-000000000002
seeded() {   # seeded <db>: users and teams as the seed leaves them (with 0009, the audit log records them)
  pg -U postgres -q -d "$1" >/dev/null <<SQL || die "seeded $1"
BEGIN;
SELECT set_config('hrdb.system_actor', 'recovery-test-seed', true);
INSERT INTO users (id, name, email, role) VALUES ('$A1','R:admin1','r-admin1@svce.ac.in','admin'), ('$A2','R:admin2','r-admin2@svce.ac.in','admin'),
  ('$ED','R:ed','r-ed@svce.ac.in','ed');
INSERT INTO teams (id, name, ed_id) VALUES ('$TM','R:team','$ED');
UPDATE users SET team_id = '$TM' WHERE id = '$ED';
INSERT INTO users (id, name, email, role, team_id) VALUES ('$M1','R:m1','r-m1@svce.ac.in','member','$TM'), ('$M2','R:m2','r-m2@svce.ac.in','member','$TM');
COMMIT;
SQL
}
newdb() {
  local d=$1
  pg -U postgres -q -d postgres -c "CREATE DATABASE $d" >/dev/null || die "CREATE DATABASE $d"
  "$PGBIN/pg_restore" -h 127.0.0.1 -p "$PORT" -U postgres -d "$d" --exit-on-error "$BACKUP" >/dev/null 2>&1 || die "restore into $d"
  for m in $MIGRATIONS; do pg -U postgres -q -d "$d" --single-transaction -f "$m" >/dev/null 2>&1 || die "applying $m to $d"; done
}

tc_init
trap tc_cleanup EXIT
tc_start
[ "$(q postgres "SELECT inet_server_port()")" = "$PORT" ] || die "not the throwaway server"
[ "$(q postgres "SELECT current_setting('data_directory')" | tr '\\' '/')" = "$(cygpath -m "$WORK/data")" ] || die "data directory is not the throwaway's"
pg -U postgres -q -d postgres -c "CREATE ROLE hrdb_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT" >/dev/null || die role
tc_set_password hrdb_app
SYSID=$(q postgres "SELECT system_identifier FROM pg_control_system()")
echo "RECOVERY|start $(date '+%Y-%m-%d %H:%M:%S')|throwaway 127.0.0.1:$PORT|recover_initial_seed.sql sha256 $(sha256sum "$RECOVER" | cut -d' ' -f1)"
newdb $DB
newdb empty
seeded $DB
check S0 "the seeded copy has users, teams and audit rows (0005-0010 applied)" \
  "$(ok "$( [ "$(q $DB "SELECT count(*) FROM users")/$(q $DB "SELECT count(*) FROM teams")" = 5/1 ] && [ "$(q $DB "SELECT count(*) > 0 FROM audit_log")" = t ] && echo y)")"

# ---- Refusals before the transaction (identity, privilege, mode) ----------------------------------
BEFORE=$(snapshot $DB)
OUT=$(pg -U postgres -d $DB -v mode=delete -f "$RECOVER" 2>&1); RC=$?
check R1 "no confirm_target or confirm_sysid: refused, nothing changed" "$(ok "$( { refused_safely 'give -v confirm_target' && [ "$(snapshot $DB)" = "$BEFORE" ]; } && echo y)")"
recover $DB -v mode=delete -v confirm_target=$DB@5433
check R2 "a confirm_target naming another server (port 5433): refused, nothing changed" "$(ok "$( { refused_safely 'give -v confirm_target' && [ "$(snapshot $DB)" = "$BEFORE" ]; } && echo y)")"
recover $DB -v mode=delete -v confirm_sysid=1
check R3 "another cluster's system identifier: refused, nothing changed" "$(ok "$( { refused_safely 'give -v confirm_target' && [ "$(snapshot $DB)" = "$BEFORE" ]; } && echo y)")"
recover $DB -v mode=purge
check R4 "an unknown mode: refused, nothing changed" "$(ok "$( { refused_safely 'mode must be check or delete' && [ "$(snapshot $DB)" = "$BEFORE" ]; } && echo y)")"
OUT=$(pg -U hrdb_app -d $DB -v confirm_target=$DB@$PORT -v confirm_sysid="$SYSID" -v mode=delete -f "$RECOVER" 2>&1); RC=$?
check R5 "not the cluster superuser (hrdb_app): refused, nothing changed" "$(ok "$( { refused_safely 'run as the cluster superuser' && [ "$(snapshot $DB)" = "$BEFORE" ]; } && echo y)")"

# ---- Refusals inside the check (one condition each) ------------------------------------------------
su -c "CREATE ROLE hrdb_seed NOLOGIN"
case_check R6 $DB "the seed role hrdb_seed still exists" "the seed role still exists"
su -c "DROP ROLE hrdb_seed"

pg -U hrdb_app -d $DB -c "SELECT pg_sleep(60)" >/dev/null 2>&1 &
BG=$!
for _ in $(seq 1 50); do [ "$(q $DB "SELECT count(*) FROM pg_stat_activity WHERE usename = 'hrdb_app'")" -ge 1 ] && break; q $DB "SELECT pg_sleep(0.2)" >/dev/null; done
case_check R7 $DB "other sessions are connected to this database" "another session is connected (the backend is running)"
q $DB "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'hrdb_app'" >/dev/null; wait $BG 2>/dev/null

case_check R8 empty "there are no users or teams; nothing to recover" "the database has no users or teams"

replica "INSERT INTO users (name, email, role) SELECT 'R:extra' || g, 'r-extra' || g || '@svce.ac.in', 'ed' FROM generate_series(1, 88) g"
case_check R9 $DB "93 users and 1 teams is more than the initial seed creates" "there are more users than the seed creates (93)"
replica "DELETE FROM users WHERE name LIKE 'R:extra%'"

replica "UPDATE users SET google_sub = 'recovery-test-sub' WHERE id = '$M1'"
case_check R10 $DB "a user has linked a Google identity (someone has signed in)" "a Google identity is linked"
replica "UPDATE users SET google_sub = NULL WHERE id = '$M1'"

replica "UPDATE users SET is_active = false WHERE id = '$M2'"
case_check R11 $DB "a user was deactivated after the seed" "a user was deactivated"
replica "UPDATE users SET is_active = true WHERE id = '$M2'"

replica "INSERT INTO hrdb_auth.sessions (token_hash, user_id, expires_at, idle_timeout) VALUES (decode(repeat('00', 32), 'hex'), '$M1', now() + interval '1 hour', interval '1 hour')"
case_check R12 $DB "sign-in sessions exist" "sign-in sessions exist"
replica "DELETE FROM hrdb_auth.sessions"

replica "INSERT INTO contacts (id, owner_id, hr_name, company, phone) VALUES ('cccccccc-0000-4000-8000-000000000001', '$M1', 'R', 'R', '9000000001')"
case_check R13 $DB "contacts exist" "contacts exist"
replica "DELETE FROM contacts"

replica "INSERT INTO status_history (contact_id, old_status, new_status, note) VALUES ('cccccccc-0000-4000-8000-000000000009', NULL, 'Not contacted', 'R')"
case_check R14 $DB "status history exists" "status history exists"
replica "DELETE FROM status_history"

replica "INSERT INTO uploads (id, uploaded_by, file_name) VALUES ('cccccccc-0000-4000-8000-000000000002', '$A1', 'r.csv')"
case_check R15 $DB "uploads exist" "uploads exist"
replica "DELETE FROM uploads"

replica "INSERT INTO hr_pitch (id, section_title, body, updated_by) VALUES ('cccccccc-0000-4000-8000-000000000003', 'r', 'r', '$A1')"
case_check R16 $DB "an HR pitch section records an editor" "an HR pitch section records an editor"
replica "DELETE FROM hr_pitch"

replica "INSERT INTO contacts (id, owner_id, hr_name, company, phone) VALUES ('cccccccc-0000-4000-8000-000000000001', '$M1', 'R', 'R', '9000000001')"
replica "INSERT INTO uploads (id, uploaded_by, file_name) VALUES ('cccccccc-0000-4000-8000-000000000002', '$A1', 'r.csv')"
case_check R17 $DB "contacts exist; uploads exist" "two problems at once (both reasons, in order)"
replica "DELETE FROM contacts"
replica "DELETE FROM uploads"

# ---- The recovery itself, after 0009/0010 audit entries ---------------------------------------------
BEFORE=$(snapshot $DB)
recover $DB
check S1 "check mode passes on the clean seeded copy and changes nothing" \
  "$(ok "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'CHECK PASSED' && echo "$OUT" | grep -q 'CHECK ONLY' && [ "$(snapshot $DB)" = "$BEFORE" ]; } && echo y)")"
AUDIT_BEFORE=$(q $DB "SELECT md5(string_agg(a::text, '|' ORDER BY a.id)) FROM audit_log a")
MAXID=$(q $DB "SELECT max(id) FROM audit_log")
SCHEMA_BEFORE=$(schema $DB | md5sum | cut -c1-32)
recover $DB -v mode=delete
check S2 "delete mode removes exactly the users and teams" \
  "$(ok "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'RECOVER|DONE' && [ "$(q $DB "SELECT count(*) FROM users")/$(q $DB "SELECT count(*) FROM teams")" = 0/0 ]; } && echo y)")"
check S3 "every audit row from before the recovery is unchanged" \
  "$(ok "$( [ "$(q $DB "SELECT md5(string_agg(a::text, '|' ORDER BY a.id)) FROM audit_log a WHERE a.id <= $MAXID")" = "$AUDIT_BEFORE" ] && echo y)")"
check S4 "the recovery itself is recorded: user.deleted and team.deleted rows, by a system actor ($(q $DB "SELECT string_agg(action || '=' || n, ',' ORDER BY action) FROM (SELECT action, count(*) n FROM audit_log WHERE id > $MAXID GROUP BY action) x"))" \
  "$(ok "$( [ "$(q $DB "SELECT count(*) FILTER (WHERE action = 'user.deleted') || '/' || count(*) FILTER (WHERE action = 'team.deleted') || '/' || count(*) FILTER (WHERE actor_id IS NOT NULL) FROM audit_log WHERE id > $MAXID")" = 5/1/0 ] && echo y)")"
check S5 "the schema is unchanged by the recovery" "$(ok "$( [ "$(schema $DB | md5sum | cut -c1-32)" = "$SCHEMA_BEFORE" ] && echo y)")"

echo "RECOVERY|end $(date '+%Y-%m-%d %H:%M:%S')|$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
