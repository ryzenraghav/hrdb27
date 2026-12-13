#!/usr/bin/env bash
# HRDB Stage 6: migration 0010 (concurrency and ownership guards) and the rollback order of
# 0007-0010, on a THROWAWAY cluster built for this run (127.0.0.1, never port 5433). These tests
# COMMIT and run sessions in parallel, which is why they only run on their own cluster.
#
#   bash tests/db/stage6/run_stage6_test.sh
# Environment: PGBIN, PORT (default 5492), BACKUP, WORK (new or empty, outside the repository), KEEP=1,
# SHOWFAIL=1 to print the output of failed checks.
#
# Covers:
#   M  0010's pre-checks, apply, and the rollback ORDER: every rollback refuses while a later
#      migration is applied, names it, and changes nothing (schema and every table's data hashed
#      before and after); the correct reverse order 0010, 0009, 0008, 0007 works step by step and
#      returns to each earlier schema exactly; 0007-0010 then re-apply to the same schema.
#   A  admin replacement under genuinely parallel sessions (the second session is observed waiting
#      on a lock): mutual replacement, the same outgoing admin twice, the same replacement twice,
#      a transaction that fails after taking its locks, repeated requests, simultaneous starts with
#      no deadlock; both with the backend's locking (users.service.ts) and with direct SQL that
#      takes no extra locks (0010's trigger must refuse on its own).
#   H  handover: deleted contacts move too; the function is admin-only; a contact created for, or
#      given to, the person during the handover is refused after it (the same race on 0009 shows
#      the original defect); a contact restored during the handover makes it refuse as a whole.
#   I  uploads.import_fingerprint constraints and privileges.
#   X  hrdb_app's privileges after 0010.
#   T  the existing DB suites on a clean copy with 0005-0010 applied.

set -u
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
PGBIN=${PGBIN:-"/c/Program Files/PostgreSQL/19/bin"}
PORT=${PORT:-5492}
BACKUP=${BACKUP:-/c/Users/Raghav/hrdb27-backups/hrdb27-pre-0005-0006-20261211-143940.dump}
BACKUP_SHA=4a095193db7cdb325751e619b7b2a33ab7c0c0aa77a3de2e18981c1bbfe1d6e1
M0005=db/migrations/20261211_0005_contact_ownership_rules.sql
M0006=db/migrations/20261211_0006_revoke_sessions_on_deactivation.sql
M0007=db/migrations/20261212_0007_two_active_admins.sql
M0008=db/migrations/20261213_0008_contact_integrity.sql
M0009=db/migrations/20261213_0009_audit_and_contact_lifecycle.sql
M0010=db/migrations/20261213_0010_concurrency_and_ownership_guards.sql
R0007=db/rollback/20261212_0007_two_active_admins.down.sql
R0008=db/rollback/20261213_0008_contact_integrity.down.sql
R0009=db/rollback/20261213_0009_audit_and_contact_lifecycle.down.sql
R0010=db/rollback/20261213_0010_concurrency_and_ownership_guards.down.sql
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
su() { pg -U postgres -q "$@"; }
q() { pg -U postgres -At -d "$1" -c "$2"; }
app() {     # app <db> <actor id or ''> <sql...>: one transaction as hrdb_app acting for <actor>; sets OUT and RC
  local db=$1 actor=$2; shift 2
  OUT=$( { echo "BEGIN;"; [ -n "$actor" ] && echo "SELECT set_config('app.user_id', '$actor', true) IS NOT NULL AS identity;";
           printf '%s\n' "$@"; echo "COMMIT;"; } | pg -U hrdb_app -d "$db" -At 2>&1); RC=$?
}
app_bg() {  # app_bg <outfile> <db> <actor> <sql...>: the same, in the background; the file ends with RC=<n>
  local out=$1; shift
  ( app "$@"; printf '%s\nRC=%s\n' "$OUT" "$RC" > "$out" ) &
}
rc_of() { grep -o 'RC=[0-9]*' "$1" | tail -1 | cut -d= -f2; }
refused() { [ $RC -ne 0 ] && echo "$OUT" | grep -q "$1"; }
lock_wait_seen() {   # lock_wait_seen <db>: y if an hrdb_app session waits on a lock within 6 s
  for _ in $(seq 1 30); do
    [ "$(q "$1" "SELECT count(*) FROM pg_stat_activity WHERE usename = 'hrdb_app' AND wait_event_type = 'Lock'")" -ge 1 ] && { echo y; return; }
    q "$1" "SELECT pg_sleep(0.2)" >/dev/null
  done
  echo n
}
newdb() {
  local d=$1; shift
  su -d postgres -c "CREATE DATABASE $d" || die "CREATE DATABASE $d"
  "$PGBIN/pg_restore" -h 127.0.0.1 -p "$PORT" -U postgres -d "$d" --exit-on-error "$BACKUP" >/dev/null 2>&1 || die "restore into $d"
  for m in "$@"; do su -d "$d" --single-transaction -f "$m" >/dev/null 2>&1 || die "applying $m to $d"; done
}
apply() { OUT=$(su -d "$1" --single-transaction -v ON_ERROR_STOP=1 "${@:3}" -f "$2" 2>&1); RC=$?; }
schema() { "$PGBIN/pg_dump" -h 127.0.0.1 -p "$PORT" -U postgres -d "$1" --schema-only 2>/dev/null | grep -v '^--' | grep -v '^$' | grep -v '^\\\(un\)\?restrict '; }
state() {   # state <db>: the schema plus a hash of every row of every table: "nothing changed" means this is equal
  { schema "$1"
    for t in $(q "$1" "SELECT string_agg(format('%I.%I', schemaname, relname), ' ' ORDER BY schemaname, relname) FROM pg_stat_user_tables"); do
      echo "$t $(q "$1" "SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) FROM $t x")"
    done; } | md5sum | cut -c1-32
}
has0010() { q "$1" "SELECT (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
    AND proname IN ('users_admin_actor_guard','contacts_owner_active_guard','contacts_handover_deleted'))
  + (SELECT count(*) FROM pg_trigger WHERE tgname IN ('trg_users_admin_actor_ins','trg_users_admin_actor_upd','trg_contacts_owner_active'))
  + (SELECT count(*) FROM pg_attribute WHERE attrelid = 'public.uploads'::regclass AND attname = 'import_fingerprint' AND NOT attisdropped)"; }
admins() { q "$1" "SELECT string_agg(name, ',' ORDER BY name) FROM users WHERE role = 'admin' AND is_active"; }

# Synthetic people and contacts only (no real names, numbers or addresses).
A1=a0000000-0000-4000-8000-000000000001; A2=a0000000-0000-4000-8000-000000000002
ED=e0000000-0000-4000-8000-000000000001; TM=70000000-0000-4000-8000-000000000001
ED2=e0000000-0000-4000-8000-000000000002; TM2=70000000-0000-4000-8000-000000000002
M1=b0000000-0000-4000-8000-000000000001; M2=b0000000-0000-4000-8000-000000000002; M3=b0000000-0000-4000-8000-000000000003
M4=b0000000-0000-4000-8000-000000000004; M5=b0000000-0000-4000-8000-000000000005; M6=b0000000-0000-4000-8000-000000000006
C1=c0000000-0000-4000-8000-000000000001; C2=c0000000-0000-4000-8000-000000000002; C3=c0000000-0000-4000-8000-000000000003
C4=c0000000-0000-4000-8000-000000000004; C5=c0000000-0000-4000-8000-000000000005; C6=c0000000-0000-4000-8000-000000000006
C7=c0000000-0000-4000-8000-000000000007; C8=c0000000-0000-4000-8000-000000000008
people() {   # people <db> [audit]: the fixture, written as postgres (no application identity)
  local audit=""; [ "${2:-}" = audit ] && audit="SELECT set_config('hrdb.system_actor', 'stage6-test-fixture', true);"
  su -d "$1" <<SQL >/dev/null || die "people in $1"
BEGIN;
$audit
INSERT INTO users (id, name, email, role) VALUES
 ('$A1','T:admin1','t-admin1@svce.ac.in','admin'), ('$A2','T:admin2','t-admin2@svce.ac.in','admin'),
 ('$ED','T:ed','t-ed@svce.ac.in','ed'), ('$ED2','T:ed2','t-ed2@svce.ac.in','ed');
INSERT INTO teams (id, name, ed_id) VALUES ('$TM','T:team','$ED'), ('$TM2','T:team2','$ED2');
UPDATE users SET team_id = '$TM' WHERE id = '$ED';
UPDATE users SET team_id = '$TM2' WHERE id = '$ED2';
INSERT INTO users (id, name, email, role, team_id) VALUES
 ('$M1','T:m1','t-m1@svce.ac.in','member','$TM'), ('$M2','T:m2','t-m2@svce.ac.in','member','$TM'),
 ('$M3','T:m3','t-m3@svce.ac.in','member','$TM2'), ('$M4','T:m4','t-m4@svce.ac.in','member','$TM'),
 ('$M5','T:m5','t-m5@svce.ac.in','member','$TM'), ('$M6','T:m6','t-m6@svce.ac.in','member','$TM');
INSERT INTO contacts (id, owner_id, hr_name, company, phone, status) VALUES
 ('$C1','$M1','T:hr1','T:co','9876500001','Not contacted'), ('$C2','$M2','T:hr2','T:co','9876500002','Not contacted'),
 ('$C3','$M3','T:hr3','T:co','9876500003','Not contacted'), ('$C4','$M1','T:hr4','T:co','9876500004','Blacklisted'),
 ('$C5','$M4','T:hr5','T:co','9876500005','Email sent'),    ('$C6','$M4','T:hr6','T:co','9876500006','Not contacted'),
 ('$C7','$M4','T:hr7','T:co','9876500007','Blacklisted'),   ('$C8','$M3','T:hr8','T:co','9876500008','Not contacted');
COMMIT;
SQL
}

tc_init
trap tc_cleanup EXIT
tc_start
[ "$(q postgres "SELECT inet_server_port()")" = "$PORT" ] || die "not the throwaway server"
[ "$(q postgres "SELECT current_setting('data_directory')" | tr '\\' '/')" = "$(cygpath -m "$WORK/data")" ] || die "data directory is not the throwaway's"
su -d postgres -c "CREATE ROLE hrdb_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT" || die "role"
tc_set_password hrdb_app
echo "STAGE6|start $(date '+%Y-%m-%d %H:%M:%S')|throwaway 127.0.0.1:$PORT|0010 sha256 $(sha256sum "$M0010" | cut -d' ' -f1)|rollback $(sha256sum "$R0010" | cut -d' ' -f1)"
echo "STAGE6|rollbacks 0007 $(sha256sum "$R0007" | cut -c1-12) 0008 $(sha256sum "$R0008" | cut -c1-12) 0009 $(sha256sum "$R0009" | cut -c1-12)"

# ---- M. Pre-checks, apply, rollback order -------------------------------------------------------
newdb s_pre "$M0005" "$M0006" "$M0007" "$M0008"
apply s_pre "$M0010"
check M1 "0010 refuses without 0009, and creates nothing" "$(ok "$( { refused 'migration 0009 must be applied first' && [ "$(has0010 s_pre)" = 0 ]; } && echo y)")"

newdb s_mig "$M0005" "$M0006"
people s_mig
schema s_mig >"$WORK/schema_0006.sql"
su -d s_mig --single-transaction -f "$M0007" >/dev/null 2>&1 || die "0007 on s_mig"; schema s_mig >"$WORK/schema_0007.sql"
su -d s_mig --single-transaction -f "$M0008" >/dev/null 2>&1 || die "0008 on s_mig"; schema s_mig >"$WORK/schema_0008.sql"
su -d s_mig --single-transaction -f "$M0009" >/dev/null 2>&1 || die "0009 on s_mig"
app s_mig "$M1" "INSERT INTO uploads (for_member_id, file_name, rows_total, rows_added, rows_skipped, import_key)
  VALUES ('$M1', 'T-legacy.csv', 1, 1, 0, 'f0000000-0000-4000-8000-0000000000a1');"
[ $RC -eq 0 ] || die "legacy keyed upload: $OUT"
schema s_mig >"$WORK/schema_0009.sql"
OUT=$("$PGBIN/psql" -X -w -h 127.0.0.1 -p "$PORT" -U postgres -d s_mig -f "$M0010" 2>&1); RC=$?
check M2 "0010 run without --single-transaction stops at its guard and creates nothing" "$(ok "$( { refused 'inside one transaction' && [ "$(has0010 s_mig)" = 0 ]; } && echo y)")"
apply s_mig "$M0010"
check M3 "0010 applies on 0009; post-checks pass" "$(ok "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'post-checks passed' && [ "$(has0010 s_mig)" = 7 ]; } && echo y)")"
check M4 "an import recorded before 0010 keeps its key and a NULL fingerprint (the new CHECK is NOT VALID)" \
  "$(ok "$( [ "$(q s_mig "SELECT count(*) FROM uploads WHERE import_key IS NOT NULL AND import_fingerprint IS NULL")" = 1 ] && echo y)")"
schema s_mig >"$WORK/schema_0010.sql"
apply s_mig "$M0010"
check M5 "0010 refuses to run twice" "$(ok "$(refused 'migration 0010 is applied already' && echo y)")"

refuse_rollback() {   # refuse_rollback <id> <db> <rollback file> <later migration> <description> [psql args]
  local id=$1 db=$2 file=$3 later=$4 desc=$5; shift 5
  local before; before=$(state "$db")
  apply "$db" "$file" "$@"
  local after; after=$(state "$db")
  check "$id" "$desc: refused, names $later, nothing changed (schema and data hash $before)" \
    "$(ok "$( { refused "migration $later is applied and depends on" && echo "$OUT" | grep -q "roll back $later first" && [ "$before" = "$after" ]; } && echo y)")"
}
refuse_rollback M6 s_mig "$R0009" 0010 "the 0009 rollback while 0010 is applied" -v allow_audit_drop=yes
refuse_rollback M7 s_mig "$R0008" 0010 "the 0008 rollback while 0009 and 0010 are applied"
refuse_rollback M8 s_mig "$R0007" 0010 "the 0007 rollback while 0008, 0009 and 0010 are applied"

app s_mig "$M1" "INSERT INTO uploads (for_member_id, file_name, rows_total, rows_added, rows_skipped, import_key, import_fingerprint)
  VALUES ('$M1', 'T.csv', 1, 1, 0, 'f0000000-0000-4000-8000-0000000000a2', repeat('ab', 32));"
[ $RC -eq 0 ] || die "fingerprinted upload: $OUT"
BEFORE=$(state s_mig)
apply s_mig "$R0010"
check M9 "the 0010 rollback refuses while an import records a fingerprint (count only), and changes nothing" \
  "$(ok "$( { refused '1 committed import(s) record a fingerprint' && [ "$(state s_mig)" = "$BEFORE" ]; } && echo y)")"
apply s_mig "$R0010" -v allow_fingerprint_drop=yes
check M10 "the latest rollback (0010, with allow_fingerprint_drop=yes) removes every 0010 object" "$(ok "$( { [ $RC -eq 0 ] && [ "$(has0010 s_mig)" = 0 ]; } && echo y)")"
schema s_mig >"$WORK/schema_r0010.sql"
check M11 "after the 0010 rollback the schema is identical to 0009's" "$(ok "$(diff -q "$WORK/schema_0009.sql" "$WORK/schema_r0010.sql" >/dev/null && echo y)")"
[ -n "${SHOWFAIL:-}" ] && diff "$WORK/schema_0009.sql" "$WORK/schema_r0010.sql" | head -20

refuse_rollback M12 s_mig "$R0008" 0009 "the 0008 rollback while 0009 is applied (the Stage 5 case)"
refuse_rollback M13 s_mig "$R0007" 0009 "the 0007 rollback while 0008 and 0009 are applied"
su -d s_mig -c "DELETE FROM uploads" || die "clear uploads"   # 0009's own rollback refuses while import keys exist
apply s_mig "$R0009" -v allow_audit_drop=yes
check M14 "the 0009 rollback, now the latest, succeeds" "$(ok "$( [ $RC -eq 0 ] && echo y)")"
schema s_mig >"$WORK/schema_r0009.sql"
check M15 "after the 0009 rollback the schema is identical to 0008's" "$(ok "$(diff -q "$WORK/schema_0008.sql" "$WORK/schema_r0009.sql" >/dev/null && echo y)")"
refuse_rollback M16 s_mig "$R0007" 0008 "the 0007 rollback while 0008 is applied"
apply s_mig "$R0008"
schema s_mig >"$WORK/schema_r0008.sql"
check M17 "the 0008 rollback, now the latest, succeeds; the schema is identical to 0007's" \
  "$(ok "$( { [ $RC -eq 0 ] && diff -q "$WORK/schema_0007.sql" "$WORK/schema_r0008.sql" >/dev/null; } && echo y)")"
apply s_mig "$R0007"
schema s_mig >"$WORK/schema_r0007.sql"
check M18 "the 0007 rollback, now the latest, succeeds; the schema is identical to 0006's" \
  "$(ok "$( { [ $RC -eq 0 ] && diff -q "$WORK/schema_0006.sql" "$WORK/schema_r0007.sql" >/dev/null; } && echo y)")"
OUT=""; RC=0
for m in "$M0007" "$M0008" "$M0009" "$M0010"; do apply s_mig "$m"; [ $RC -eq 0 ] || break; done
schema s_mig >"$WORK/schema_reapplied.sql"
check M19 "0007, 0008, 0009 and 0010 re-apply in order to exactly the first 0010 schema" \
  "$(ok "$( { [ $RC -eq 0 ] && diff -q "$WORK/schema_0010.sql" "$WORK/schema_reapplied.sql" >/dev/null; } && echo y)")"
check M20 "the contacts survived the whole round trip" "$(ok "$( [ "$(q s_mig "SELECT count(*) FROM contacts")" = 8 ] && echo y)")"

# ---- A. Admin replacement under parallel sessions --------------------------------------------------
D=s_adm
newdb $D "$M0005" "$M0006" "$M0007" "$M0008" "$M0009" "$M0010"
people $D audit
reset_admins() {
  su -d $D <<SQL >/dev/null || die "reset admins"
BEGIN;
SELECT set_config('hrdb.system_actor', 'stage6-test-reset', true);
UPDATE users SET role = 'admin', team_id = NULL, is_active = true WHERE id IN ('$A1', '$A2');
UPDATE users SET role = 'member', team_id = '$TM', is_active = true WHERE id IN ('$M5', '$M6');
COMMIT;
SQL
}
rep_sql() {   # rep_sql <actor> <outgoing> <replacement> <hold seconds> [extra sql]: users.service.ts replaceAdmin, step for step
  cat <<SQL
SELECT count(*) AS locked FROM (SELECT u.id FROM public.users u WHERE u.id = ANY(ARRAY['$1','$2','$3']::uuid[]) ORDER BY u.id FOR UPDATE) l;
DO \$chk\$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = '$1' AND u.role = 'admin' AND u.is_active) THEN RAISE EXCEPTION 'REFUSED actor_not_active_admin'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = '$2' AND u.role = 'admin' AND u.is_active) THEN RAISE EXCEPTION 'REFUSED not_an_active_admin'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = '$3' AND u.role <> 'admin' AND u.is_active) THEN RAISE EXCEPTION 'REFUSED invalid_replacement'; END IF;
END \$chk\$;
UPDATE public.users AS u SET role = 'admin', team_id = NULL WHERE u.id = '$3';
UPDATE public.users AS u SET is_active = false WHERE u.id = '$2';
SELECT pg_sleep($4);
${5:-}
SQL
}
direct_sql() {   # direct_sql <outgoing> <replacement> <hold>: the same change with no extra locks (Stage 5's reproduction)
  cat <<SQL
UPDATE public.users AS u SET role = 'admin', team_id = NULL WHERE u.id = '$2';
UPDATE public.users AS u SET is_active = false WHERE u.id = '$1';
SELECT pg_sleep($3);
SQL
}
race() {   # race <id> <description> <expected refusal> <sql 1 actor> <sql 1> <sql 2 actor> <sql 2> <expected admins>
  local id=$1 desc=$2 want=$3
  reset_admins
  app_bg "$WORK/$id.1" $D "$4" "$5"
  q $D "SELECT pg_sleep(1)" >/dev/null
  app_bg "$WORK/$id.2" $D "$6" "$7"
  local waited; waited=$(lock_wait_seen $D)
  wait
  local r1 r2; r1=$(rc_of "$WORK/$id.1"); r2=$(rc_of "$WORK/$id.2")
  OUT="1: $(tr '\n' ' ' < "$WORK/$id.1") 2: $(tr '\n' ' ' < "$WORK/$id.2")"
  check "$id" "$desc: first commits, second waited on a lock ($waited) and was refused ($want); active admins now $(admins $D)" \
    "$(ok "$( { [ "$r1" = 0 ] && [ "$r2" != 0 ] && grep -q "$want" "$WORK/$id.2" && [ "$waited" = y ] && [ "$(admins $D)" = "$8" ]; } && echo y)")"
}
race A1 "two admins replace each other at the same moment (backend locking)" "REFUSED actor_not_active_admin" \
  "$A1" "$(rep_sql "$A1" "$A2" "$M5" 3)" "$A2" "$(rep_sql "$A2" "$A1" "$M6" 0)" "T:admin1,T:m5"
race A2 "two admins replace each other at the same moment (direct SQL, no extra locks: 0010's trigger refuses)" \
  "only an active admin can change who the admins are" \
  "$A1" "$(direct_sql "$A2" "$M5" 3)" "$A2" "$(direct_sql "$A1" "$M6" 0)" "T:admin1,T:m5"
race A3 "the same outgoing admin replaced twice at once (two different replacements)" "REFUSED not_an_active_admin" \
  "$A1" "$(rep_sql "$A1" "$A2" "$M5" 3)" "$A1" "$(rep_sql "$A1" "$A2" "$M6" 0)" "T:admin1,T:m5"
race A4 "two replacements naming the same replacement, by different admins" "REFUSED actor_not_active_admin" \
  "$A1" "$(rep_sql "$A1" "$A2" "$M5" 3)" "$A2" "$(rep_sql "$A2" "$A1" "$M5" 0)" "T:admin1,T:m5"

# A5: the first transaction fails AFTER taking its locks; the waiting one then goes ahead.
reset_admins
app_bg "$WORK/A5.1" $D "$A1" "$(rep_sql "$A1" "$A2" "$M5" 3 "SELECT 1 / 0;")"
q $D "SELECT pg_sleep(1)" >/dev/null
app_bg "$WORK/A5.2" $D "$A1" "$(rep_sql "$A1" "$A2" "$M6" 0)"
WAITED=$(lock_wait_seen $D); wait
OUT="1: $(tr '\n' ' ' < "$WORK/A5.1") 2: $(tr '\n' ' ' < "$WORK/A5.2")"
check A5 "a replacement that fails after taking its locks changes nothing; the waiting one ($WAITED) then succeeds: admins $(admins $D)" \
  "$(ok "$( { [ "$(rc_of "$WORK/A5.1")" != 0 ] && grep -q 'division by zero' "$WORK/A5.1" && [ "$(rc_of "$WORK/A5.2")" = 0 ] && [ "$WAITED" = y ] \
       && [ "$(admins $D)" = "T:admin1,T:m6" ] && [ "$(q $D "SELECT role::text || ':' || is_active::text FROM users WHERE id = '$M5'")" = member:true ]; } && echo y)")"
# A6: repeated requests after that success.
BEFORE=$(state $D)
app $D "$A1" "$(rep_sql "$A1" "$A2" "$M6" 0)"
check A6 "repeating the successful replacement is refused (the outgoing admin is no longer active); nothing changed" \
  "$(ok "$( { refused 'REFUSED not_an_active_admin\|REFUSED invalid_replacement' && [ "$(state $D)" = "$BEFORE" ]; } && echo y)")"
app $D "$A2" "$(rep_sql "$A2" "$A1" "$M5" 0)"
check A7 "the replaced admin's own late request is refused; nothing changed" "$(ok "$( { [ $RC -ne 0 ] && [ "$(state $D)" = "$BEFORE" ]; } && echo y)")"
app $D "$A2" "UPDATE public.users SET role = 'admin', team_id = NULL WHERE id = '$M5';"
check A8 "... also as direct SQL: RLS no longer lets the replaced admin change anyone; nothing changed" "$(ok "$( { ! echo "$OUT" | grep -q 'UPDATE 1' && [ "$(state $D)" = "$BEFORE" ]; } && echo y)")"

# A9: simultaneous starts, both orders, several times: exactly one wins each time, never a deadlock.
GOOD=0
for i in 1 2 3 4 5 6; do
  reset_admins
  if [ $((i % 2)) = 0 ]; then X=$A1; Y=$A2; else X=$A2; Y=$A1; fi
  app_bg "$WORK/A9.$i.1" $D "$X" "$(rep_sql "$X" "$Y" "$M5" 0.5)"
  app_bg "$WORK/A9.$i.2" $D "$Y" "$(rep_sql "$Y" "$X" "$M6" 0.5)"
  wait
  R="$(rc_of "$WORK/A9.$i.1")$(rc_of "$WORK/A9.$i.2")"
  { [ "$R" = 03 ] || [ "$R" = 30 ]; } && [ "$(q $D "SELECT count(*) FROM users WHERE role = 'admin' AND is_active")" = 2 ] \
    && ! grep -q deadlock "$WORK/A9.$i.1" "$WORK/A9.$i.2" && GOOD=$((GOOD + 1))
done
OUT="last: $(tr '\n' ' ' < "$WORK/A9.6.1") | $(tr '\n' ' ' < "$WORK/A9.6.2")"
check A9 "6 simultaneous mutual replacements: exactly one of each pair commits, two active admins remain ($GOOD of 6)" "$(ok "$( [ $GOOD = 6 ] && echo y)")"
check A10 "no deadlock was reported by the server during the admin tests" "$(ok "$( [ "$(tc_log_hits 'deadlock detected')" = 0 ] && echo y)")"
reset_admins

# ---- H. Handover --------------------------------------------------------------------------------------
app $D "$ED" "SELECT public.contact_soft_delete('$C6', 1, 'T: duplicate entry');"
[ $RC -eq 0 ] || die "soft delete C6: $OUT"
app $D "$M1" "SELECT public.contacts_handover_deleted('$M4', '$M2');"
check H1 "a member cannot call contacts_handover_deleted" "$(ok "$(refused 'only an admin can hand over' && echo y)")"
app $D "$ED" "SELECT public.contacts_handover_deleted('$M4', '$M2');"
check H2 "an ED cannot call it either (handover is admin-only)" "$(ok "$(refused 'only an admin can hand over' && echo y)")"
app $D "$A1" "SELECT public.contacts_handover_deleted('$M4', '$M4');"
check H3 "the same person on both sides is refused" "$(ok "$(refused 'two different people' && echo y)")"

handover_sql() {   # handover_sql <from> <to> <visible contact ids, quoted, comma-separated> <hold> [0009]: transfers.service.ts commitTransfer
  local move_deleted="SELECT public.contacts_handover_deleted('$1', '$2') AS deleted_moved;"
  [ "${5:-}" = 0009 ] && move_deleted=""
  cat <<SQL
SELECT 1 FROM public.users u WHERE u.id = '$1' FOR UPDATE;
SELECT count(*) AS locked FROM (SELECT c.id FROM public.contacts c WHERE c.owner_id = '$1' ORDER BY c.id FOR UPDATE OF c) l;
SELECT pg_sleep($4);
UPDATE public.contacts AS c SET owner_id = '$2' WHERE c.id = ANY(ARRAY[$3]::uuid[]);
$move_deleted
DO \$chk\$ BEGIN
  IF EXISTS (SELECT 1 FROM public.contacts c WHERE c.owner_id = '$1') THEN RAISE EXCEPTION 'REFUSED transfer_stale'; END IF;
END \$chk\$;
UPDATE public.users AS u SET is_active = false WHERE u.id = '$1';
SQL
}
owned() { q "$1" "SELECT count(*) FROM contacts WHERE owner_id = '$2'"; }   # as postgres: deleted contacts included

# H4: a contact created for the person during their handover (Stage 5's F-07 race).
app_bg "$WORK/H4.1" $D "$A1" "$(handover_sql "$M4" "$M2" "'$C5','$C7'" 3)"
q $D "SELECT pg_sleep(1)" >/dev/null
app_bg "$WORK/H4.2" $D "$M4" "INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ('$M4', 'T:late', 'T:co', '9876500101');"
WAITED=$(lock_wait_seen $D); wait
OUT="1: $(tr '\n' ' ' < "$WORK/H4.1") 2: $(tr '\n' ' ' < "$WORK/H4.2")"
check H4 "a contact created for the person during their handover waits ($WAITED) and is then refused; the handover commits" \
  "$(ok "$( { [ "$(rc_of "$WORK/H4.1")" = 0 ] && [ "$(rc_of "$WORK/H4.2")" != 0 ] && grep -q 'the owner is not an active user' "$WORK/H4.2" && [ "$WAITED" = y ]; } && echo y)")"
check H5 "afterwards the deactivated person owns no contact at all, deleted ones included" \
  "$(ok "$( { [ "$(owned $D "$M4")" = 0 ] && [ "$(q $D "SELECT is_active FROM users WHERE id = '$M4'")" = f ]; } && echo y)")"
check H6 "their deleted contact moved too, stays deleted, and has a history row for the reassignment" \
  "$(ok "$( [ "$(q $D "SELECT owner_id = '$M2' AND deleted_at IS NOT NULL FROM contacts WHERE id = '$C6'")" = t ] \
       && [ "$(q $D "SELECT count(*) FROM status_history WHERE contact_id = '$C6' AND note LIKE '%Reassigned from%$M4%$M2%'")" = 1 ] && echo y)")"
check H7 "mixed states moved together: active, Blacklisted (status kept) and deleted" \
  "$(ok "$( [ "$(q $D "SELECT string_agg(status::text || ':' || (deleted_at IS NOT NULL)::text, ',' ORDER BY id) FROM contacts WHERE id IN ('$C5','$C6','$C7') AND owner_id = '$M2'")" = 'Email sent:false,Not contacted:true,Blacklisted:false' ] && echo y)")"
app $D "$A1" "SELECT public.contact_restore('$C6');"
check H8 "restoring that contact later gives it to the new, active owner" \
  "$(ok "$( { [ $RC -eq 0 ] && [ "$(q $D "SELECT u.is_active FROM contacts c JOIN users u ON u.id = c.owner_id WHERE c.id = '$C6' AND c.deleted_at IS NULL")" = t ]; } && echo y)")"

# H9: a contact given (reassigned) to the person during their handover.
app_bg "$WORK/H9.1" $D "$A1" "$(handover_sql "$M1" "$M5" "'$C1','$C4'" 3)"
q $D "SELECT pg_sleep(1)" >/dev/null
app_bg "$WORK/H9.2" $D "$ED" "UPDATE public.contacts SET owner_id = '$M1' WHERE id = '$C2';"
WAITED=$(lock_wait_seen $D); wait
OUT="1: $(tr '\n' ' ' < "$WORK/H9.1") 2: $(tr '\n' ' ' < "$WORK/H9.2")"
check H9 "a contact reassigned to the person during their handover waits ($WAITED) and is refused; it stays with its owner" \
  "$(ok "$( { [ "$(rc_of "$WORK/H9.1")" = 0 ] && grep -q 'the owner is not an active user' "$WORK/H9.2" && [ "$WAITED" = y ] \
       && [ "$(q $D "SELECT owner_id FROM contacts WHERE id = '$C2'")" = "$M2" ] && [ "$(owned $D "$M1")" = 0 ]; } && echo y)")"

# H10: a deleted contact restored during the handover: the handover is refused as a whole.
app $D "$ED2" "SELECT public.contact_soft_delete('$C8', 1, 'T: wrong company');"
[ $RC -eq 0 ] || die "soft delete C8: $OUT"
BEFORE_C3=$(q $D "SELECT owner_id FROM contacts WHERE id = '$C3'")
app_bg "$WORK/H10.2" $D "$A2" "SELECT public.contact_restore('$C8');" "SELECT pg_sleep(2);"
q $D "SELECT pg_sleep(0.5)" >/dev/null
app_bg "$WORK/H10.1" $D "$A1" "$(handover_sql "$M3" "$M6" "'$C3'" 3)"
wait
OUT="1: $(tr '\n' ' ' < "$WORK/H10.1") 2: $(tr '\n' ' ' < "$WORK/H10.2")"
check H10 "a contact restored during the handover leaves one behind: the whole handover is refused and nothing moves" \
  "$(ok "$( { [ "$(rc_of "$WORK/H10.2")" = 0 ] && grep -q 'REFUSED transfer_stale' "$WORK/H10.1" \
       && [ "$(q $D "SELECT owner_id FROM contacts WHERE id = '$C3'")" = "$BEFORE_C3" ] && [ "$(q $D "SELECT is_active FROM users WHERE id = '$M3'")" = t ]; } && echo y)")"

# H11: the same race as H4 on a database at 0009 (no 0010): the original defect.
newdb s_old "$M0005" "$M0006" "$M0007" "$M0008" "$M0009"
people s_old audit
app_bg "$WORK/H11.1" s_old "$A1" "$(handover_sql "$M4" "$M2" "'$C5','$C6','$C7'" 3 0009)"
q s_old "SELECT pg_sleep(1)" >/dev/null
app_bg "$WORK/H11.2" s_old "$M4" "INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ('$M4', 'T:late', 'T:co', '9876500101');"
wait
OUT="1: $(tr '\n' ' ' < "$WORK/H11.1") 2: $(tr '\n' ' ' < "$WORK/H11.2")"
check H11 "EXPECTED DEFECT WITHOUT 0010: at 0009 the same race leaves a contact with the deactivated person ($(owned s_old "$M4"))" \
  "$(ok "$( { [ "$(rc_of "$WORK/H11.1")" = 0 ] && [ "$(rc_of "$WORK/H11.2")" = 0 ] && [ "$(owned s_old "$M4")" = 1 ]; } && echo y)")"

# ---- I. Import fingerprints ------------------------------------------------------------------------
up() { app $D "$M2" "INSERT INTO uploads (for_member_id, file_name, rows_total, rows_added, rows_skipped, import_key, import_fingerprint) VALUES ('$M2', 'T.csv', 1, 1, 0, $1, $2);"; }
up "'f0000000-0000-4000-8000-0000000000b1'" "NULL"
check I1 "a new import record with a key needs a fingerprint" "$(ok "$(refused 'uploads_import_fingerprint_required' && echo y)")"
up "'f0000000-0000-4000-8000-0000000000b1'" "'not-a-sha256'"
check I2 "the fingerprint must be 64 lowercase hex" "$(ok "$(refused 'uploads_import_fingerprint_format' && echo y)")"
up "NULL" "repeat('ab', 32)"
check I3 "a fingerprint needs a key" "$(ok "$(refused 'uploads_import_fingerprint_needs_key\|row-level security' && echo y)")"
up "'f0000000-0000-4000-8000-0000000000b1'" "repeat('cd', 32)"
check I4 "a key with a fingerprint is recorded" "$(ok "$( [ $RC -eq 0 ] && echo y)")"
app $D "$A1" "UPDATE uploads SET import_fingerprint = repeat('ef', 32) WHERE import_key = 'f0000000-0000-4000-8000-0000000000b1';"
check I5 "nobody can change a recorded fingerprint (no UPDATE privilege)" "$(ok "$(refused 'permission denied' && echo y)")"
up "'f0000000-0000-4000-8000-0000000000b1'" "repeat('cd', 32)"
check I6 "the key itself is still used once" "$(ok "$(refused 'uploads_import_key_key' && echo y)")"

# ---- X. Privileges after 0010 ------------------------------------------------------------------------
check X1 "hrdb_app's writable columns: 0009's 56 + uploads.import_fingerprint = 57" \
  "$(ok "$( [ "$(q $D "SELECT count(*) FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace, unnest(ARRAY['INSERT','UPDATE']) p
     WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege('hrdb_app', c.oid, a.attnum, p)")" = 57 ] && echo y)")"
app $D "$A1" "ALTER TABLE users DISABLE TRIGGER trg_users_admin_actor_upd;"
check X2 "hrdb_app cannot disable the 0010 triggers" "$(ok "$(refused 'must be owner' && echo y)")"
check X3 "hrdb_app may execute contacts_handover_deleted and neither guard function" \
  "$(ok "$( [ "$(q $D "SELECT has_function_privilege('hrdb_app', 'public.contacts_handover_deleted(uuid, uuid)', 'EXECUTE')::text
      || has_function_privilege('hrdb_app', 'public.users_admin_actor_guard()', 'EXECUTE')::text
      || has_function_privilege('hrdb_app', 'public.contacts_owner_active_guard()', 'EXECUTE')::text")" = truefalsefalse ] && echo y)")"
check X4 "the three 0010 functions are SECURITY DEFINER, owned by postgres, with search_path pinned to pg_catalog, pg_temp (temp tables cannot stand in)" \
  "$(ok "$( [ "$(q $D "SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prosecdef AND proowner = 'postgres'::regrole
      AND proconfig = ARRAY['search_path=pg_catalog, pg_temp'] AND proname IN ('users_admin_actor_guard','contacts_owner_active_guard','contacts_handover_deleted')")" = 3 ] && echo y)")"

# ---- T. Existing DB suites on a clean copy with 0005-0010 ----------------------------------------------
newdb s_suite "$M0005" "$M0006" "$M0007" "$M0008" "$M0009" "$M0010"
for t in "admin_invariant_0007_test.sql -v mode=applied" "contact_ownership_0005_test.sql -v mode=applied" \
         "session_revocation_0006_test.sql -v mode=applied" "write_policies_applied_test.sql"; do
  set -- $t
  OUT=$(pg -U postgres -d s_suite -f "tests/db/$1" "${@:2}" 2>&1)
  V=$(echo "$OUT" | grep -oE 'VERDICT\|[^ ]*.*' | tail -1)
  [ -n "$V" ] || V="no verdict: $(echo "$OUT" | grep -m1 -E 'ERROR' | cut -c1-200)"
  check "T:$1" "$1 ${*:2} on 0010: $V" "$( { echo "$V" | grep -qE 'VERDICT\|(all|0 of)'; } && echo 0 || echo 1)"
  [ -n "${SHOWFAIL:-}" ] && echo "$OUT" | grep -E 'FAIL|ERROR' | head -20
done
check T9 "the suites left no users or contacts behind" "$(ok "$( [ "$(q s_suite "SELECT count(*) FROM users")$(q s_suite "SELECT count(*) FROM contacts")" = 00 ] && echo y)")"

echo "STAGE6|end $(date '+%Y-%m-%d %H:%M:%S')|$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
