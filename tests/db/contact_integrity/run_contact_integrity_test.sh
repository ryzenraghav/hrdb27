#!/usr/bin/env bash
# HRDB: migration 0008 (contact integrity: canonical phones, admin-only Blacklisted, contact
# versions) on a THROWAWAY cluster built for this run (127.0.0.1, never port 5433; like live: UTF8,
# English_India.1252, SCRAM). These tests COMMIT, which is why they only run on their own cluster.
#
#   bash tests/db/contact_integrity/run_contact_integrity_test.sh
# Environment: PGBIN, PORT (default 5496), BACKUP, WORK (new or empty, outside the repository), KEEP=1.
#
# Covers: 0008's pre-checks (0007 missing; existing non-canonical phones, reported by count only;
# outside one transaction, even without ON_ERROR_STOP on the command line; applied twice),
# apply / rollback / re-apply; the phone CHECK and the unique index on canonical numbers; the
# Blacklisted trigger for member, ED, admin, the owner's maintenance and an anonymous hrdb_app
# session; the version column (only the trigger writes it; every update increments it; two
# concurrent edits of the same version: one wins, the other changes nothing); hrdb_app's
# privileges; then the existing DB test suites on a clean copy with 0005-0008 applied.

set -u
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
PGBIN=${PGBIN:-"/c/Program Files/PostgreSQL/19/bin"}
PORT=${PORT:-5496}
BACKUP=${BACKUP:-/c/Users/Raghav/hrdb27-backups/hrdb27-pre-0005-0006-20261211-143940.dump}
BACKUP_SHA=4a095193db7cdb325751e619b7b2a33ab7c0c0aa77a3de2e18981c1bbfe1d6e1
M0005=db/migrations/20261211_0005_contact_ownership_rules.sql
M0006=db/migrations/20261211_0006_revoke_sessions_on_deactivation.sql
M0007=db/migrations/20261212_0007_two_active_admins.sql
M0008=db/migrations/20261213_0008_contact_integrity.sql
R0008=db/rollback/20261213_0008_contact_integrity.down.sql
WORK=${WORK:-$(mktemp -d)}
unset PGPASSWORD PGOPTIONS PGHOST PGPORT PGUSER PGDATABASE PSQLRC PGSERVICE
PASS=0; FAIL=0
check() { if [ "$3" -eq 0 ]; then PASS=$((PASS + 1)); echo "PASS|$1|$2"; else FAIL=$((FAIL + 1)); echo "FAIL|$1|$2"; fi; }
ok() { [ "$1" ] && echo 0 || echo 1; }   # ok "<non-empty if true>"
die() { echo "STOP|$*"; exit 2; }
. "$REPO/tests/db/lib/throwaway_cluster.sh"
tc_guard
cd "$REPO" || die "no repository"
echo "$BACKUP_SHA  $BACKUP" | sha256sum -c --quiet >/dev/null 2>&1 || die "backup missing or not the approved file"

pg() { "$PGBIN/psql" -X -w -h 127.0.0.1 -p "$PORT" -v ON_ERROR_STOP=1 "$@"; }
su() { pg -U postgres -q "$@"; }
q() { pg -U postgres -At -d "$1" -c "$2"; }
run() {     # run <db> <sql...>: one psql session as postgres; sets OUT, RC
  local db=$1; shift
  OUT=$(printf '%s\n' "$@" | pg -U postgres -d "$db" -q 2>&1); RC=$?
}
app() {     # app <db> <actor id or ''> <sql...>: one transaction as hrdb_app acting for <actor>; sets OUT, RC
  local db=$1 actor=$2; shift 2
  OUT=$( { echo "BEGIN;"; [ -n "$actor" ] && echo "SELECT set_config('app.user_id', '$actor', true) IS NOT NULL AS identity;";
           printf '%s\n' "$@"; echo "COMMIT;"; } | pg -U hrdb_app -d "$db" -At 2>&1); RC=$?
}
refused() { [ $RC -ne 0 ] && echo "$OUT" | grep -q "$1"; }   # refused "<text in the error>"
newdb() {   # newdb <name> <migrations...>
  local d=$1; shift
  su -d postgres -c "CREATE DATABASE $d" || die "CREATE DATABASE $d"
  "$PGBIN/pg_restore" -h 127.0.0.1 -p "$PORT" -U postgres -d "$d" --exit-on-error "$BACKUP" >/dev/null 2>&1 || die "restore into $d"
  for m in "$@"; do su -d "$d" --single-transaction -f "$m" >/dev/null 2>&1 || die "applying $m to $d"; done
}
waitfor() { # waitfor <sql that returns t>: poll up to ~10 s
  for _ in $(seq 1 50); do [ "$(q postgres "$1")" = t ] && return 0; q postgres "SELECT pg_sleep(0.2)" >/dev/null; done; return 1
}

# Synthetic people and contacts only (no real names, numbers or addresses).
A1=a0000000-0000-4000-8000-000000000001; A2=a0000000-0000-4000-8000-000000000002
ED=e0000000-0000-4000-8000-000000000001; TM=70000000-0000-4000-8000-000000000001
M1=b0000000-0000-4000-8000-000000000001; M2=b0000000-0000-4000-8000-000000000002
C1=c0000000-0000-4000-8000-000000000001; C2=c0000000-0000-4000-8000-000000000002; C3=c0000000-0000-4000-8000-000000000003
people() {  # people <db>: two admins, one ED leading one team, two members (0007 holds at commit)
  su -d "$1" <<SQL >/dev/null || die "people in $1"
BEGIN;
INSERT INTO users (id, name, email, role) VALUES
 ('$A1','T:admin1','t-admin1@svce.ac.in','admin'), ('$A2','T:admin2','t-admin2@svce.ac.in','admin'),
 ('$ED','T:ed','t-ed@svce.ac.in','ed');
INSERT INTO teams (id, name, ed_id) VALUES ('$TM','T:team','$ED');
UPDATE users SET team_id = '$TM' WHERE id = '$ED';
INSERT INTO users (id, name, email, role, team_id) VALUES
 ('$M1','T:m1','t-m1@svce.ac.in','member','$TM'), ('$M2','T:m2','t-m2@svce.ac.in','member','$TM');
COMMIT;
SQL
}
has0008() { q "$1" "SELECT (to_regprocedure('public.contacts_blacklist_guard()') IS NOT NULL)::int + (to_regprocedure('public.contacts_bump_version()') IS NOT NULL)::int
  + (SELECT count(*) FROM pg_attribute WHERE attrelid = 'public.contacts'::regclass AND attname = 'version' AND NOT attisdropped)::int
  + (SELECT count(*) FROM pg_constraint WHERE conname = 'contacts_phone_canonical')::int
  + (SELECT count(*) FROM pg_trigger WHERE tgname IN ('trg_contacts_blacklist_guard','trg_contacts_version'))::int"; }

tc_init
trap tc_cleanup EXIT
tc_start
su -d postgres -c "CREATE ROLE hrdb_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT" || die "role"
tc_set_password hrdb_app
echo "INTEGRITY|start $(date '+%Y-%m-%d %H:%M:%S')|throwaway 127.0.0.1:$PORT|0008 sha256 $(sha256sum "$M0008" | cut -d' ' -f1)|rollback $(sha256sum "$R0008" | cut -d' ' -f1)"

# ---- 1. Pre-checks, apply, rollback, re-apply -------------------------------------------------
newdb c_mig "$M0005" "$M0006"
OUT=$(su -d c_mig --single-transaction -v ON_ERROR_STOP=1 -f "$M0008" 2>&1); RC=$?
check M1 "0008 refuses without 0007, and creates nothing" "$(ok "$( { refused 'migration 0007 must be applied first' && [ "$(has0008 c_mig)" = 0 ]; } && echo y)")"
su -d c_mig --single-transaction -f "$M0007" >/dev/null 2>&1 || die "0007 on c_mig"
people c_mig
run c_mig "INSERT INTO contacts (id, owner_id, hr_name, company, phone) VALUES
  ('$C1','$M1','T:hr1','T:co','9876500001'), ('$C2','$M1','T:hr2','T:co','+91 98765 00002'), ('$C3','$M2','T:hr3','T:co','098765-00003');"
[ $RC -eq 0 ] || die "legacy contacts"
OUT=$(su -d c_mig --single-transaction -v ON_ERROR_STOP=1 -f "$M0008" 2>&1); RC=$?
check M2 "0008 refuses while 2 of 3 existing phones are not canonical, and creates nothing" \
  "$(ok "$( { refused '2 of 3 contact(s) have a phone that is not in the canonical 10-digit form' && [ "$(has0008 c_mig)" = 0 ]; } && echo y)")"
check M3 "... its message names no number (counts only)" "$(ok "$(echo "$OUT" | grep -qE '98765|00002|00003' || echo y)")"
check M4 "... and the existing contacts were not changed or merged" \
  "$(ok "$( [ "$(q c_mig "SELECT string_agg(phone, ',' ORDER BY id) FROM contacts")" = '9876500001,+91 98765 00002,098765-00003' ] && echo y)")"
run c_mig "UPDATE contacts SET phone = '9876500002' WHERE id = '$C2';" "UPDATE contacts SET phone = '9876500003' WHERE id = '$C3';"
OUT=$("$PGBIN/psql" -X -w -h 127.0.0.1 -p "$PORT" -U postgres -d c_mig -f "$M0008" 2>&1); RC=$?
check M5 "0008 run without --single-transaction and without ON_ERROR_STOP still stops at its guard and creates nothing" \
  "$(ok "$( { refused 'inside one transaction' && [ "$(has0008 c_mig)" = 0 ]; } && echo y)")"
OUT=$(su -d c_mig --single-transaction -v ON_ERROR_STOP=1 -f "$M0008" 2>&1); RC=$?
check M6 "0008 applies once the phones are canonical; post-checks pass" "$(ok "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'post-checks passed' && [ "$(has0008 c_mig)" = 6 ]; } && echo y)")"
check M7 "existing contacts start at version 1" "$(ok "$( [ "$(q c_mig "SELECT string_agg(version::text, ',' ORDER BY id) FROM contacts")" = '1,1,1' ] && echo y)")"
OUT=$(su -d c_mig --single-transaction -v ON_ERROR_STOP=1 -f "$M0008" 2>&1); RC=$?
check M8 "0008 refuses to run twice" "$(ok "$(refused 'migration 0008 is applied already' && echo y)")"
OUT=$("$PGBIN/psql" -X -w -h 127.0.0.1 -p "$PORT" -U postgres -d c_mig -f "$R0008" 2>&1); RC=$?
check M9 "the rollback run without --single-transaction stops at its guard and removes nothing" \
  "$(ok "$( { refused 'inside one transaction' && [ "$(has0008 c_mig)" = 6 ]; } && echo y)")"
OUT=$(su -d c_mig --single-transaction -v ON_ERROR_STOP=1 -f "$R0008" 2>&1); RC=$?
check M10 "the rollback removes every 0008 object and keeps the data" \
  "$(ok "$( { [ $RC -eq 0 ] && [ "$(has0008 c_mig)" = 0 ] && [ "$(q c_mig "SELECT count(*) FROM contacts")" = 3 ]; } && echo y)")"
OUT=$(su -d c_mig --single-transaction -v ON_ERROR_STOP=1 -f "$R0008" 2>&1); RC=$?
check M11 "a second rollback refuses" "$(ok "$(refused 'not (wholly) applied' && echo y)")"
OUT=$(su -d c_mig --single-transaction -v ON_ERROR_STOP=1 -f "$M0008" 2>&1); RC=$?
check M12 "0008 re-applies after the rollback" "$(ok "$( { [ $RC -eq 0 ] && [ "$(has0008 c_mig)" = 6 ]; } && echo y)")"

# ---- 2. Canonical phones ------------------------------------------------------------------------
D=c_mig
app $D "$A1" "INSERT INTO contacts (owner_id, hr_name, company, phone) VALUES ('$M1','T:p','T:co','+91 98765 00010');"
check P1 "a formatted phone is refused by the CHECK (as hrdb_app, admin)" "$(ok "$(refused 'contacts_phone_canonical' && echo y)")"
app $D "$A1" "INSERT INTO contacts (owner_id, hr_name, company, phone) VALUES ('$M1','T:p','T:co','0987650001');"
check P2 "a 10-digit string starting with 0 is refused" "$(ok "$(refused 'contacts_phone_canonical' && echo y)")"
app $D "$A1" "INSERT INTO contacts (owner_id, hr_name, company, phone) VALUES ('$M1','T:p','T:co','98765000');"
check P3 "a short number is refused" "$(ok "$(refused 'contacts_phone_canonical' && echo y)")"
app $D "$M1" "INSERT INTO contacts (owner_id, hr_name, company, phone) VALUES ('$M1','T:p','T:co','9876500010');"
check P4 "a canonical phone is accepted (member, own contact)" "$(ok "$( [ $RC -eq 0 ] && echo y)")"
app $D "$M2" "INSERT INTO contacts (owner_id, hr_name, company, phone) VALUES ('$M2','T:p2','T:co','9876500010');"
check P5 "the same canonical number again, by another member: unique violation" "$(ok "$(refused 'contacts_unique_phone' && echo y)")"
app $D "$A1" "UPDATE contacts SET phone = '98765 00011' WHERE id = '$C1';"
check P6 "an update to a formatted phone is refused" "$(ok "$(refused 'contacts_phone_canonical' && echo y)")"

# ---- 3. Blacklisted: admins only (Q-3) ---------------------------------------------------------
status() { q $D "SELECT status FROM contacts WHERE id = '$1'"; }
app $D "$M1" "INSERT INTO contacts (owner_id, hr_name, company, phone, status) VALUES ('$M1','T:b','T:co','9876500020','Blacklisted');"
check B1 "a member cannot create a Blacklisted contact" "$(ok "$(refused 'only an admin can set or clear Blacklisted' && echo y)")"
app $D "$M1" "UPDATE contacts SET status = 'Blacklisted' WHERE id = '$C1';"
check B2 "a member cannot set Blacklisted on their own contact" "$(ok "$( { refused 'only an admin can set or clear Blacklisted' && [ "$(status $C1)" = 'Not contacted' ]; } && echo y)")"
app $D "$ED" "UPDATE contacts SET status = 'Blacklisted' WHERE id = '$C1';"
check B3 "an ED cannot set Blacklisted on a team contact" "$(ok "$( { refused 'only an admin can set or clear Blacklisted' && [ "$(status $C1)" = 'Not contacted' ]; } && echo y)")"
app $D "$ED" "INSERT INTO contacts (owner_id, hr_name, company, phone, status) VALUES ('$M1','T:b','T:co','9876500021','Blacklisted');"
check B4 "an ED cannot create a Blacklisted contact" "$(ok "$(refused 'only an admin can set or clear Blacklisted' && echo y)")"
H0=$(q $D "SELECT count(*) FROM status_history WHERE contact_id = '$C1'")
app $D "$A1" "UPDATE contacts SET status = 'Blacklisted' WHERE id = '$C1';"
check B5 "an admin sets Blacklisted, and the history records it" \
  "$(ok "$( { [ $RC -eq 0 ] && [ "$(status $C1)" = Blacklisted ] && [ "$(q $D "SELECT count(*) FROM status_history WHERE contact_id = '$C1'")" = $((H0 + 1)) ]; } && echo y)")"
app $D "$M1" "UPDATE contacts SET notes = 'T:do not call' WHERE id = '$C1';"
check B6 "a member may still edit other fields of their blacklisted contact" "$(ok "$( { [ $RC -eq 0 ] && [ "$(q $D "SELECT notes FROM contacts WHERE id = '$C1'")" = 'T:do not call' ]; } && echo y)")"
app $D "$M1" "UPDATE contacts SET status = 'Email sent' WHERE id = '$C1';"
check B7 "a member cannot clear Blacklisted" "$(ok "$( { refused 'only an admin' && [ "$(status $C1)" = Blacklisted ]; } && echo y)")"
app $D "$ED" "UPDATE contacts SET status = 'Not contacted' WHERE id = '$C1';"
check B8 "an ED cannot clear Blacklisted" "$(ok "$( { refused 'only an admin' && [ "$(status $C1)" = Blacklisted ]; } && echo y)")"
app $D "$M1" "UPDATE contacts SET status = 'Blacklisted' WHERE id = '$C1';"
check B9 "Blacklisted to Blacklisted by a member neither sets nor clears it: allowed" "$(ok "$( [ $RC -eq 0 ] && echo y)")"
app $D "$A2" "UPDATE contacts SET status = 'Not contacted' WHERE id = '$C1';"
check B10 "an admin clears Blacklisted" "$(ok "$( { [ $RC -eq 0 ] && [ "$(status $C1)" = 'Not contacted' ]; } && echo y)")"
app $D "$M1" "UPDATE contacts SET status = 'Email sent' WHERE id = '$C1';" "UPDATE contacts SET status = 'Call postponed', follow_up_date = DATE '2026-12-31' WHERE id = '$C1';"
check B11 "a member's other status changes still work" "$(ok "$( { [ $RC -eq 0 ] && [ "$(status $C1)" = 'Call postponed' ]; } && echo y)")"
app $D "$ED" "UPDATE contacts SET status = 'Accepted invite' WHERE id = '$C3';"
check B12 "an ED's other status changes still work" "$(ok "$( { [ $RC -eq 0 ] && [ "$(status $C3)" = 'Accepted invite' ]; } && echo y)")"
app $D "$A1" "INSERT INTO contacts (owner_id, hr_name, company, phone, status) VALUES ('$M2','T:b','T:co','9876500022','Blacklisted');"
check B13 "an admin may create a Blacklisted contact" "$(ok "$( [ $RC -eq 0 ] && echo y)")"
run $D "UPDATE contacts SET status = 'Blacklisted' WHERE id = '$C2';"
check B14 "the owner (superuser, no HRDB user) may change it in maintenance" "$(ok "$( { [ $RC -eq 0 ] && [ "$(status $C2)" = Blacklisted ]; } && echo y)")"
app $D "" "UPDATE contacts SET status = 'Email sent' WHERE id = '$C2';"
check B15 "hrdb_app with no HRDB user changes nothing (RLS)" "$(ok "$( [ "$(status $C2)" = Blacklisted ] && echo y)")"
OUT=$(printf '%s\n' "BEGIN;" "SET LOCAL row_security = off;" "UPDATE contacts SET status = 'Email sent' WHERE id = '$C2';" "COMMIT;" | pg -U hrdb_app -d $D -At 2>&1); RC=$?
check B16 "hrdb_app cannot switch RLS off to get past it" "$(ok "$( { [ $RC -ne 0 ] && [ "$(status $C2)" = Blacklisted ]; } && echo y)")"
app $D "$M1" "UPDATE contacts SET status = 'Email sent' WHERE id = '$C2';"
check B17 "a member cannot clear Blacklisted on a contact set by the owner either" "$(ok "$( { refused 'only an admin' && [ "$(status $C2)" = Blacklisted ]; } && echo y)")"
run $D "UPDATE users SET is_active = false WHERE id = '$M2';"
app $D "$M2" "UPDATE contacts SET status = 'Blacklisted' WHERE id = '$C3';"
check B18 "an inactive member changes nothing" "$(ok "$( [ "$(status $C3)" = 'Accepted invite' ] && echo y)")"
run $D "UPDATE users SET is_active = true WHERE id = '$M2';"

# ---- 4. Version ---------------------------------------------------------------------------------
ver() { q $D "SELECT version FROM contacts WHERE id = '$1'"; }
V0=$(ver $C1)
app $D "$M1" "UPDATE contacts SET notes = 'T:v1' WHERE id = '$C1';" "UPDATE contacts SET notes = 'T:v2' WHERE id = '$C1';"
check V1 "every update increments the version (two updates: +2)" "$(ok "$( [ "$(ver $C1)" = $((V0 + 2)) ] && echo y)")"
app $D "$A1" "UPDATE contacts SET version = 1 WHERE id = '$C1';"
check V2 "hrdb_app cannot write the version (no column privilege)" "$(ok "$(refused 'permission denied' && echo y)")"
app $D "$A1" "INSERT INTO contacts (owner_id, hr_name, company, phone, version) VALUES ('$M1','T:v','T:co','9876500030', 7);"
check V3 "hrdb_app cannot insert a version" "$(ok "$(refused 'permission denied' && echo y)")"
V1v=$(ver $C1)
run $D "UPDATE contacts SET version = 1000 WHERE id = '$C1';"
check V4 "even the owner's explicit value is replaced by the trigger (old + 1)" "$(ok "$( [ "$(ver $C1)" = $((V1v + 1)) ] && echo y)")"
V2v=$(ver $C1)
app $D "$ED" "UPDATE contacts SET owner_id = '$M2' WHERE id = '$C1';"
check V5 "a reassignment increments the version too" "$(ok "$( { [ $RC -eq 0 ] && [ "$(ver $C1)" = $((V2v + 1)) ]; } && echo y)")"
app $D "$A1" "SELECT version FROM contacts WHERE id = '$C3';"
check V6 "hrdb_app can read the version" "$(ok "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -qx "$(ver $C3)"; } && echo y)")"

# Two editors read the same version; both send it. Exactly as the backend does it: lock, compare,
# update with the version condition. T1 holds the row; T2 waits, then finds the version moved on.
N=$(ver $C3)
EDIT="SELECT c.version FROM contacts c WHERE c.id = '$C3' FOR UPDATE;"
( printf '%s\n' "BEGIN;" "SELECT set_config('app.user_id', '$A1', true) IS NOT NULL;" "$EDIT" \
    "UPDATE contacts AS c SET notes = 'T:first' WHERE c.id = '$C3' AND c.version = $N RETURNING 'first-updated';" \
    "SELECT pg_sleep(3);" "COMMIT;" | pg -U hrdb_app -d $D -At >"$WORK/v_a" 2>&1; echo "RC=$?" >>"$WORK/v_a" ) &
waitfor "SELECT count(*) = 1 FROM pg_stat_activity WHERE usename = 'hrdb_app' AND wait_event = 'PgSleep'" || die "T1 did not reach its pause"
( printf '%s\n' "BEGIN;" "SELECT set_config('app.user_id', '$ED', true) IS NOT NULL;" "$EDIT" \
    "UPDATE contacts AS c SET notes = 'T:second' WHERE c.id = '$C3' AND c.version = $N RETURNING 'second-updated';" \
    "COMMIT;" | pg -U hrdb_app -d $D -At >"$WORK/v_b" 2>&1; echo "RC=$?" >>"$WORK/v_b" ) &
waitfor "SELECT count(*) = 1 FROM pg_stat_activity WHERE usename = 'hrdb_app' AND wait_event_type = 'Lock'" || die "T2 did not wait for T1's row lock"
check V7 "the second editor waits for the first one's row lock" 0
wait
check V8 "the first edit is saved" "$(ok "$( grep -q 'first-updated' "$WORK/v_a" && grep -q 'RC=0' "$WORK/v_a" && echo y)")"
check V9 "the second edit, on the same (now stale) version, changes nothing: it sees version $((N + 1))" \
  "$(ok "$( { ! grep -q 'second-updated' "$WORK/v_b" && grep -qx "$((N + 1))" "$WORK/v_b"; } && echo y)")"
check V10 "the latest saved data is the first edit, at version $((N + 1))" \
  "$(ok "$( [ "$(q $D "SELECT notes || '@' || version FROM contacts WHERE id = '$C3'")" = "T:first@$((N + 1))" ] && echo y)")"
app $D "$ED" "UPDATE contacts AS c SET notes = 'T:second, retried' WHERE c.id = '$C3' AND c.version = $((N + 1)) RETURNING 'retried';"
check V11 "a retry with the fresh version succeeds" "$(ok "$( { echo "$OUT" | grep -q retried && [ "$(ver $C3)" = $((N + 2)) ]; } && echo y)")"

# ---- 5. Privileges after 0008 --------------------------------------------------------------------
check X1 "hrdb_app still has exactly the 51 writable columns of 0004 (none on version)" \
  "$(ok "$( [ "$(q $D "SELECT count(*) FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace, unnest(ARRAY['INSERT','UPDATE']) p
     WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege('hrdb_app', c.oid, a.attnum, p)")" = 51 ] && echo y)")"
check X2 "hrdb_app has no table-level write, TRUNCATE or TRIGGER on contacts" \
  "$(ok "$( [ "$(q $D "SELECT count(*) FROM unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','TRIGGER','REFERENCES']) p WHERE has_table_privilege('hrdb_app', 'public.contacts', p)")" = 0 ] && echo y)")"
app $D "$A1" "ALTER TABLE contacts DISABLE TRIGGER trg_contacts_blacklist_guard;"
check X3 "hrdb_app cannot disable the 0008 triggers" "$(ok "$(refused 'must be owner' && echo y)")"
app $D "$A1" "SELECT public.contacts_bump_version();"
check X4 "hrdb_app cannot call the 0008 functions" "$(ok "$(refused 'permission denied' && echo y)")"
app $D "$M1" "CREATE TEMP TABLE users (LIKE public.users); UPDATE public.contacts SET status = 'Blacklisted' WHERE phone = '9876500010';"
check X5 "a temp table named users does not fool the Blacklisted guard (pinned search_path)" "$(ok "$(refused 'only an admin' && echo y)")"

# ---- 6. Existing DB suites on a clean copy with 0005-0008 -----------------------------------------
newdb c_suite "$M0005" "$M0006" "$M0007" "$M0008"
for t in "admin_invariant_0007_test.sql -v mode=applied" "contact_ownership_0005_test.sql -v mode=applied" \
         "session_revocation_0006_test.sql -v mode=applied" "write_policies_applied_test.sql"; do
  set -- $t
  OUT=$(pg -U postgres -d c_suite -f "tests/db/$1" "${@:2}" 2>&1)
  V=$(echo "$OUT" | grep -oE 'VERDICT\|[^ ]*.*' | tail -1)
  [ -n "$V" ] || V="no verdict: $(echo "$OUT" | grep -m1 -E 'ERROR' | cut -c1-200)"
  check "T:$1" "$1 ${*:2} on 0008: $V" "$( { echo "$V" | grep -qE 'VERDICT\|(all|0 of)'; } && echo 0 || echo 1)"
  [ -n "${SHOWFAIL:-}" ] && echo "$OUT" | grep -E 'FAIL|ERROR' | head -20
done
check T9 "the suites left no data behind" "$(ok "$( [ "$(q c_suite "SELECT count(*) FROM users")" = 0 ] && echo y)")"

echo "INTEGRITY|end $(date '+%Y-%m-%d %H:%M:%S')|$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
