#!/usr/bin/env bash
# HRDB: migration 0007 (exactly two active admins) at COMMIT time and under concurrency, on a
# THROWAWAY cluster built for this run (127.0.0.1, never port 5433; like live: UTF8, English_India.1252,
# SCRAM). These tests COMMIT, which is why they only run on their own cluster.
#
#   bash tests/db/admin_invariant/run_admin_invariant_test.sh
# Environment: PGBIN, PORT (default 5495), BACKUP, WORK (new or empty, outside the repository), KEEP=1.
#
# Covers: 0007's pre-checks (refuses when the data already breaks the rule, or outside one
# transaction), apply / rollback / re-apply, the empty-table bootstrap, every single change that
# would break the rule, replacement in one transaction (as postgres and as hrdb_app with RLS),
# failed replacements leaving the original two, REPEATABLE READ refused, SERIALIZABLE allowed,
# two replacements of the same admin at once, a lone demotion racing a lone promotion, and two
# first-time inserts of two admins each committing at the same moment (the advisory lock). Then the
# existing DB test suites (applied mode) and tests/db/admin_invariant_0007_test.sql on 0007.

set -u
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
PGBIN=${PGBIN:-"/c/Program Files/PostgreSQL/19/bin"}
PORT=${PORT:-5495}
BACKUP=${BACKUP:-/c/Users/Raghav/hrdb27-backups/hrdb27-pre-0005-0006-20261211-143940.dump}
BACKUP_SHA=4a095193db7cdb325751e619b7b2a33ab7c0c0aa77a3de2e18981c1bbfe1d6e1
M0005=db/migrations/20261211_0005_contact_ownership_rules.sql
M0006=db/migrations/20261211_0006_revoke_sessions_on_deactivation.sql
M0007=db/migrations/20261212_0007_two_active_admins.sql
R0007=db/rollback/20261212_0007_two_active_admins.down.sql
WORK=${WORK:-$(mktemp -d)}
unset PGPASSWORD PGOPTIONS PGHOST PGPORT PGUSER PGDATABASE PSQLRC PGSERVICE
PASS=0; FAIL=0
check() { if [ "$3" -eq 0 ]; then PASS=$((PASS + 1)); echo "PASS|$1|$2"; else FAIL=$((FAIL + 1)); echo "FAIL|$1|$2"; fi; }
die() { echo "STOP|$*"; exit 2; }
. "$REPO/tests/db/lib/throwaway_cluster.sh"
tc_guard
cd "$REPO" || die "no repository"
echo "$BACKUP_SHA  $BACKUP" | sha256sum -c --quiet >/dev/null 2>&1 || die "backup missing or not the approved file"

pg() { "$PGBIN/psql" -X -w -h 127.0.0.1 -p "$PORT" -v ON_ERROR_STOP=1 "$@"; }
su() { pg -U postgres -q "$@"; }
q() { pg -U postgres -At -d "$1" -c "$2"; }
admins() { q "$1" "SELECT coalesce(string_agg(name, ',' ORDER BY name), '-') FROM users WHERE role = 'admin' AND is_active"; }
run() {     # run <db> <sql...>: one psql session as postgres; sets OUT, RC
  local db=$1; shift
  OUT=$(printf '%s\n' "$@" | pg -U postgres -d "$db" -q 2>&1); RC=$?
}
app() {     # app <db> <actor id> <sql...>: one transaction as hrdb_app acting for <actor>; sets OUT, RC
  local db=$1 actor=$2; shift 2
  OUT=$( { echo "BEGIN;"; echo "SELECT set_config('app.user_id', '$actor', true);"; printf '%s\n' "$@"; echo "COMMIT;"; } \
         | pg -U hrdb_app -d "$db" -q 2>&1); RC=$?
}
fails_rule() { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'HRDB requires exactly two active admins'; }
newdb() {   # newdb <name> <migrations...>: a fresh copy of hrdb27's schema with the given migrations
  local d=$1; shift
  su -d postgres -c "CREATE DATABASE $d" || die "CREATE DATABASE $d"
  "$PGBIN/pg_restore" -h 127.0.0.1 -p "$PORT" -U postgres -d "$d" --exit-on-error "$BACKUP" >/dev/null 2>&1 || die "restore into $d"
  for m in "$@"; do su -d "$d" --single-transaction -f "$m" >/dev/null 2>&1 || die "applying $m to $d"; done
}
bg() {      # bg <file> <db> <sql...>: run a session in the background, output to <file>
  local f=$1 db=$2; shift 2
  ( printf '%s\n' "$@" | pg -U postgres -d "$db" -q >"$f" 2>&1; echo "RC=$?" >>"$f" ) &
}
waitfor() { # waitfor <sql that returns t>: poll up to ~10 s
  for _ in $(seq 1 50); do [ "$(q postgres "$1")" = t ] && return 0; q postgres "SELECT pg_sleep(0.2)" >/dev/null; done; return 1
}

tc_init
trap tc_cleanup EXIT
tc_start
su -d postgres -c "CREATE ROLE hrdb_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT" || die "role"
tc_set_password hrdb_app
echo "INVARIANT|start $(date '+%Y-%m-%d %H:%M:%S')|throwaway 127.0.0.1:$PORT|0007 sha256 $(sha256sum "$M0007" | cut -d' ' -f1)"

# ---- 1. Migration pre-checks, apply, rollback, re-apply -------------------------------------
newdb hrdb_inv "$M0005" "$M0006"
run hrdb_inv "BEGIN;" \
  "INSERT INTO users (id, name, email, role) VALUES ('cccccccc-0000-4000-8000-000000000001', 'K:admin1', 'k-admin1@svce.ac.in', 'admin');" "COMMIT;"
OUT=$(su -d hrdb_inv --single-transaction -f "$M0007" 2>&1); RC=$?
check M1 "0007 refuses while the data breaks the rule (one active admin)" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'the current data breaks the rule: 1 active admin'; } && echo 0 || echo 1)"
check M2 "the refused run left nothing behind" "$( [ "$(q hrdb_inv "SELECT to_regprocedure('public.enforce_two_active_admins()') IS NULL")" = t ] && echo 0 || echo 1)"
run hrdb_inv "DELETE FROM users;"
OUT=$(su -d hrdb_inv -f "$M0007" 2>&1); RC=$?
check M3 "0007 refuses to run outside one transaction" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'psql --single-transaction'; } && echo 0 || echo 1)"
OUT=$(su -d hrdb_inv --single-transaction -f "$M0007" 2>&1); RC=$?
check M4 "0007 applies to the empty database and its post-checks pass" "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'post-checks passed'; } && echo 0 || echo 1)"
FP1=$(pg -U postgres -d hrdb_inv -At -f scripts/db/schema_fingerprint.sql)
OUT=$(su -d hrdb_inv --single-transaction -f "$M0007" 2>&1); RC=$?
check M5 "0007 refuses to run twice" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'applied already'; } && echo 0 || echo 1)"
OUT=$(su -d hrdb_inv --single-transaction -f "$R0007" 2>&1); RC=$?
check M6 "the rollback removes 0007 (post-check passes)" "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'triggers removed'; } && echo 0 || echo 1)"
OUT=$(su -d hrdb_inv --single-transaction -f "$R0007" 2>&1); RC=$?
check M7 "the rollback refuses when 0007 is not applied" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'not applied'; } && echo 0 || echo 1)"
su -d hrdb_inv --single-transaction -f "$M0007" >/dev/null 2>&1
FP2=$(pg -U postgres -d hrdb_inv -At -f scripts/db/schema_fingerprint.sql)
check M8 "re-applying 0007 gives the same schema fingerprint as the first apply" "$( [ "$FP1" = "$FP2" ] && echo 0 || echo 1)"

# ---- 2. Bootstrap of an empty table -----------------------------------------------------------
A1=cccccccc-0000-4000-8000-000000000001; A2=cccccccc-0000-4000-8000-000000000002; ED=cccccccc-0000-4000-8000-000000000011
TEAM=cccccccc-0000-4000-8000-000000000031
run hrdb_inv "BEGIN;" "INSERT INTO users (id, name, email, role) VALUES ('$A1', 'K:admin1', 'k-admin1@svce.ac.in', 'admin');" "COMMIT;"
check E1 "one admin alone cannot be committed" "$(fails_rule && echo 0 || echo 1)"
run hrdb_inv "BEGIN;" "INSERT INTO users (id, name, email, role) VALUES ('$ED', 'K:ed', 'k-ed@svce.ac.in', 'ed');" "COMMIT;"
check E2 "no other user can be committed before the two admins" "$(fails_rule && echo 0 || echo 1)"
run hrdb_inv "BEGIN;" "INSERT INTO users (id, name, email, role) VALUES ('$A1', 'K:admin1', 'k-admin1@svce.ac.in', 'admin'), ('$A2', 'K:admin2', 'k-admin2@svce.ac.in', 'admin'), ('cccccccc-0000-4000-8000-000000000003', 'K:admin3', 'k-admin3@svce.ac.in', 'admin');" "COMMIT;"
check E3 "three admins cannot be committed" "$(fails_rule && echo 0 || echo 1)"
run hrdb_inv "BEGIN;" "INSERT INTO users (id, name, email, role) VALUES ('$A1', 'K:admin1', 'k-admin1@svce.ac.in', 'admin'), ('$A2', 'K:admin2', 'k-admin2@svce.ac.in', 'admin');" "COMMIT;"
check E4 "two admins together commit" "$( { [ $RC -eq 0 ] && [ "$(admins hrdb_inv)" = "K:admin1,K:admin2" ]; } && echo 0 || echo 1)"
M=""; for i in 1 2 3 4 5 6; do M="$M('cccccccc-0000-4000-8000-00000000002$i', 'K:m$i', 'k-m$i@svce.ac.in', 'member', '$TEAM'),"; done
run hrdb_inv "BEGIN;" "INSERT INTO users (id, name, email, role) VALUES ('$ED', 'K:ed', 'k-ed@svce.ac.in', 'ed');" \
  "INSERT INTO teams (id, name, ed_id) VALUES ('$TEAM', 'K:team', '$ED');" "UPDATE users SET team_id = '$TEAM' WHERE id = '$ED';" \
  "INSERT INTO users (id, name, email, role, team_id) VALUES ${M%,};" "COMMIT;"
check E5 "with two admins, an ED, a team and six members commit" "$( [ $RC -eq 0 ] && echo 0 || echo 1)"
X=cccccccc-0000-4000-8000-000000000021; Y=cccccccc-0000-4000-8000-000000000022; Z=cccccccc-0000-4000-8000-000000000023

# ---- 3. Single changes, each its own transaction (as postgres) --------------------------------
single() {  # single <id> <description> <sql>
  run hrdb_inv "BEGIN;" "$3" "COMMIT;"
  check "$1" "$2: refused at COMMIT, admins unchanged" "$( { fails_rule && [ "$(admins hrdb_inv)" = "K:admin1,K:admin2" ]; } && echo 0 || echo 1)"
}
single S1 "deactivate one admin" "UPDATE users SET is_active = false WHERE id = '$A2';"
single S2 "demote one admin to member" "UPDATE users SET role = 'member', team_id = '$TEAM' WHERE id = '$A2';"
single S3 "promote a member" "UPDATE users SET role = 'admin', team_id = NULL WHERE id = '$X';"
single S4 "add a third admin" "INSERT INTO users (name, email, role) VALUES ('K:admin3', 'k-admin3@svce.ac.in', 'admin');"
single S5 "delete an admin" "DELETE FROM users WHERE id = '$A2';"
single S6 "deactivate both admins" "UPDATE users SET is_active = false WHERE role = 'admin';"
single S7 "swap in a replacement, then also promote a second member" \
  "UPDATE users SET role = 'admin', team_id = NULL WHERE id = '$X'; UPDATE users SET is_active = false WHERE id = '$A2'; UPDATE users SET role = 'admin', team_id = NULL WHERE id = '$Y';"
run hrdb_inv "BEGIN;" "UPDATE users SET role = 'admin', team_id = NULL WHERE id = '$X';" "UPDATE users SET is_active = 'not a boolean' WHERE id = '$A2';" "COMMIT;"
check S8 "a replacement whose second statement fails part-way rolls back completely, admins unchanged" \
  "$( { [ $RC -ne 0 ] && [ "$(admins hrdb_inv)" = "K:admin1,K:admin2" ] && [ "$(q hrdb_inv "SELECT role FROM users WHERE id = '$X'")" = member ]; } && echo 0 || echo 1)"
run hrdb_inv "BEGIN ISOLATION LEVEL REPEATABLE READ;" "UPDATE users SET role = 'admin', team_id = NULL WHERE id = '$X';" "UPDATE users SET is_active = false WHERE id = '$A2';" "COMMIT;"
check S9 "a replacement at REPEATABLE READ is refused, admins unchanged" \
  "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'READ COMMITTED or SERIALIZABLE' && [ "$(admins hrdb_inv)" = "K:admin1,K:admin2" ]; } && echo 0 || echo 1)"
run hrdb_inv "BEGIN ISOLATION LEVEL REPEATABLE READ;" "UPDATE users SET name = 'K:m1' WHERE id = '$X';" "COMMIT;"
check S10 "other changes at REPEATABLE READ still work (rename a member)" "$( [ $RC -eq 0 ] && echo 0 || echo 1)"

# ---- 4. Replacement in one transaction --------------------------------------------------------
q hrdb_inv "INSERT INTO hrdb_auth.sessions (token_hash, user_id, expires_at, idle_timeout) VALUES (decode(repeat('cd', 32), 'hex'), '$A2', now() + interval '1 day', interval '1 hour')" >/dev/null
app hrdb_inv "$A1" "UPDATE public.users SET role = 'admin', team_id = NULL WHERE id = '$X';" "UPDATE public.users SET is_active = false WHERE id = '$A2';"
check R1 "as hrdb_app (admin1, RLS): appoint m1 and deactivate admin2 in one transaction - commits" \
  "$( { [ $RC -eq 0 ] && [ "$(admins hrdb_inv)" = "K:admin1,K:m1" ]; } && echo 0 || echo 1)"
check R2 "the outgoing admin keeps role admin, is inactive, and their sessions are revoked (0006)" \
  "$( [ "$(q hrdb_inv "SELECT role || ',' || is_active || ',' || (SELECT string_agg(revoked_reason, ',') FROM hrdb_auth.sessions WHERE user_id = '$A2') FROM users WHERE id = '$A2'")" = "admin,false,user_inactive" ] && echo 0 || echo 1)"
app hrdb_inv "$A1" "UPDATE public.users SET is_active = true WHERE id = '$A2';"
check R3 "as hrdb_app: reactivating the former admin alone is refused" "$( { fails_rule && [ "$(admins hrdb_inv)" = "K:admin1,K:m1" ]; } && echo 0 || echo 1)"
app hrdb_inv "$A1" "UPDATE public.users SET is_active = false WHERE id = '$A1';"
check R4 "as hrdb_app: an admin cannot deactivate themselves (RLS, 0004)" "$( { [ $RC -ne 0 ] && [ "$(admins hrdb_inv)" = "K:admin1,K:m1" ]; } && echo 0 || echo 1)"
run hrdb_inv "BEGIN ISOLATION LEVEL SERIALIZABLE;" "UPDATE users SET is_active = true WHERE id = '$A2';" "UPDATE users SET is_active = false WHERE id = '$X';" "COMMIT;"
check R5 "at SERIALIZABLE: reactivate admin2 and deactivate m1 in one transaction - commits" \
  "$( { [ $RC -eq 0 ] && [ "$(admins hrdb_inv)" = "K:admin1,K:admin2" ]; } && echo 0 || echo 1)"

# ---- 5. Concurrency ---------------------------------------------------------------------------
C="$WORK/conc"; mkdir -p "$C"
# 5a. Two replacements of the SAME outgoing admin at once: A holds admin2's row; B waits for it.
bg "$C/a1" hrdb_inv "BEGIN;" "UPDATE users SET role = 'admin', team_id = NULL WHERE id = '$Y';" "UPDATE users SET is_active = false WHERE id = '$A2';" \
   "SELECT pg_sleep(3);" "COMMIT;"
waitfor "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = 'hrdb_inv' AND query LIKE 'SELECT pg_sleep(3)%')" || die "session A did not start"
bg "$C/b1" hrdb_inv "BEGIN;" "UPDATE users SET role = 'admin', team_id = NULL WHERE id = '$Z';" "UPDATE users SET is_active = false WHERE id = '$A2';" "COMMIT;"
wait
check K1 "same admin replaced twice at once: the first commits ($(tail -1 "$C/a1"))" "$(grep -q 'RC=0' "$C/a1" && echo 0 || echo 1)"
check K2 "... the second (which waited for the row) is refused at COMMIT" "$(grep -q 'HRDB requires exactly two active admins' "$C/b1" && echo 0 || echo 1)"
check K3 "... exactly two active admins remain: $(admins hrdb_inv)" "$( [ "$(admins hrdb_inv)" = "K:admin1,K:m2" ] && echo 0 || echo 1)"
# 5b. A lone demotion and a lone promotion at once: together they would keep two, but neither
#     transaction may rely on the other; both are refused.
bg "$C/a2" hrdb_inv "BEGIN;" "UPDATE users SET is_active = false WHERE id = '$Y';" "SELECT pg_sleep(2);" "COMMIT;"
waitfor "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = 'hrdb_inv' AND query LIKE 'SELECT pg_sleep(2)%')" || die "session A did not start"
bg "$C/b2" hrdb_inv "BEGIN;" "UPDATE users SET role = 'admin', team_id = NULL WHERE id = '$Z';" "SELECT pg_sleep(2);" "COMMIT;"
wait
check K4 "a lone demotion and a lone promotion at once: both refused" \
  "$( { grep -q 'HRDB requires exactly two active admins' "$C/a2" && grep -q 'HRDB requires exactly two active admins' "$C/b2"; } && echo 0 || echo 1)"
check K5 "... the admins are unchanged: $(admins hrdb_inv)" "$( [ "$(admins hrdb_inv)" = "K:admin1,K:m2" ] && echo 0 || echo 1)"
# 5c. Two first-time inserts of two admins each, COMMITTING AT THE SAME MOMENT on an empty table.
#     A third session holds the rule's advisory lock so that both reach the check together; without
#     the lock each would count only its own two rows and both would commit (four admins).
newdb hrdb_boot "$M0005" "$M0006" "$M0007"
# (Advisory locks belong to one database, so the holder connects to the same database.)
bg "$C/hold" hrdb_boot "SELECT pg_advisory_lock(2026121207);" "SELECT pg_sleep(4);" "SELECT pg_advisory_unlock(2026121207);"
waitfor "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted)" || die "lock holder did not start"
bg "$C/a3" hrdb_boot "BEGIN;" "INSERT INTO users (name, email, role) VALUES ('B:a1', 'b-a1@svce.ac.in', 'admin'), ('B:a2', 'b-a2@svce.ac.in', 'admin');" "COMMIT;"
bg "$C/b3" hrdb_boot "BEGIN;" "INSERT INTO users (name, email, role) VALUES ('B:b1', 'b-b1@svce.ac.in', 'admin'), ('B:b2', 'b-b2@svce.ac.in', 'admin');" "COMMIT;"
waitfor "SELECT count(*) = 2 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted" || die "the two commits did not both reach the check"
check K6 "both first-time seeds reached the commit-time check together (both waiting on the lock)" 0
wait
OKS=$(grep -l 'RC=0' "$C/a3" "$C/b3" | wc -l)
check K7 "exactly one of the two simultaneous first-time seeds committed ($OKS); the other was refused" \
  "$( { [ "$OKS" = 1 ] && cat "$C/a3" "$C/b3" | grep -q 'this change leaves 4'; } && echo 0 || echo 1)"
check K8 "... the table holds exactly two active admins: $(admins hrdb_boot)" "$( [ "$(q hrdb_boot "SELECT count(*) FROM users WHERE role = 'admin' AND is_active")" = 2 ] && echo 0 || echo 1)"

# ---- 6. DB test suites on a clean copy with 0007 ----------------------------------------------
newdb hrdb_suite "$M0005" "$M0006"
OUT=$(pg -U postgres -d hrdb_suite -f tests/db/admin_invariant_0007_test.sql 2>&1)
check T1 "admin_invariant_0007_test.sql (pre: apply, verify, roll back inside one transaction): $(echo "$OUT" | grep -o 'VERDICT|.*')" \
  "$(echo "$OUT" | grep -q 'VERDICT|all' && echo 0 || echo 1)"
su -d hrdb_suite --single-transaction -f "$M0007" >/dev/null 2>&1 || die "0007 on hrdb_suite"
for t in "admin_invariant_0007_test.sql -v mode=applied" "contact_ownership_0005_test.sql -v mode=applied" \
         "session_revocation_0006_test.sql -v mode=applied" "write_policies_applied_test.sql"; do
  set -- $t
  OUT=$(pg -U postgres -d hrdb_suite -f "tests/db/$1" "${@:2}" 2>&1)
  V=$(echo "$OUT" | grep -oE 'VERDICT\|[^ ]*.*' | tail -1)
  check "T:$1" "$1 ${*:2} on 0007: $V" "$( { echo "$V" | grep -qE 'VERDICT\|(all|0 of)'; } && echo 0 || echo 1)"
done
check T9 "the suites left no data behind" "$( [ "$(q hrdb_suite "SELECT count(*) FROM users")" = 0 ] && echo 0 || echo 1)"

echo "INVARIANT|end $(date '+%Y-%m-%d %H:%M:%S')|$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
