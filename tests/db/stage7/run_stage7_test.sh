#!/usr/bin/env bash
# HRDB Stage 7: migration 0011 (verified identity, trigger search paths, ownership integrity, shared
# rate limit), the audit-archive safeguard of the 0009 rollback, and the rollback order 0011 -> 0010,
# on a THROWAWAY cluster built for this run (127.0.0.1, never port 5433). These tests COMMIT and run
# sessions in parallel, which is why they only run on their own cluster.
#
#   bash tests/db/stage7/run_stage7_test.sh
# Environment: PGBIN, PORT (default 5478), BACKUP, WORK (new or empty, outside the repository), KEEP=1,
# SHOWFAIL=1 to print the output of failed checks.
#
# Covers:
#   M  0011's pre-checks (0010 missing, hrdb_login missing or too powerful, an admin owning contacts),
#      apply, rollback (byte-exact 0010 functions), re-apply, the rollback ORDER (0010's rollback refuses
#      while 0011 is applied) and the 0011 rollback's session_id refusal; every refusal changes nothing.
#   G  the 0009 rollback's audit-archive safeguard: every refused path changes nothing; the allowed path
#      writes the archive, reads it back, verifies it row for row and reports its SHA-256.
#   I  identity: forged app.user_id / session / MAC, direct calls of the identity functions, the key
#      table, login_google as hrdb_app, MAC replay in a later transaction and on another connection,
#      reused (pooled) connections, session-level settings, ended sessions, concurrent actors.
#   F  F-05: temporary tables standing in for users/teams in the team triggers (the defect reproduced
#      on 0010, refused on 0011); every SECURITY DEFINER function's search_path; CREATE privileges.
#   O  ownership: Q-51 (a contact owner cannot become an admin, deleted contacts included), owners
#      must be members or EDs (both races, with parallel sessions), restore to an inactive owner,
#      restore to a new owner in one step.
#   R  the shared rate limit: privileges, fail-closed identity, the limit, exact counting under
#      concurrent sessions, the sliding window (no permanent block), per-user buckets, bad arguments.
#   A  audit: application rows carry the verified session; denied sign-ins (Q-35); atomicity both ways.
#   X  hrdb_app's and hrdb_login's privileges after 0011.
#   T  the existing DB suites on a clean copy with 0005-0011 applied (superuser SET ROLE path), and
#      again (T13) with 0012 and 0013 applied too (2026-12-14; their own tests: tests/db/m1_q15).

set -u
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
PGBIN=${PGBIN:-"/c/Program Files/PostgreSQL/19/bin"}
PORT=${PORT:-5478}
BACKUP=${BACKUP:-/c/Users/Raghav/hrdb27-backups/hrdb27-pre-0005-0006-20261211-143940.dump}
BACKUP_SHA=4a095193db7cdb325751e619b7b2a33ab7c0c0aa77a3de2e18981c1bbfe1d6e1
M0005=db/migrations/20261211_0005_contact_ownership_rules.sql
M0006=db/migrations/20261211_0006_revoke_sessions_on_deactivation.sql
M0007=db/migrations/20261212_0007_two_active_admins.sql
M0008=db/migrations/20261213_0008_contact_integrity.sql
M0009=db/migrations/20261213_0009_audit_and_contact_lifecycle.sql
M0010=db/migrations/20261213_0010_concurrency_and_ownership_guards.sql
M0011=db/migrations/20261213_0011_identity_and_integrity_hardening.sql
R0009=db/rollback/20261213_0009_audit_and_contact_lifecycle.down.sql
R0010=db/rollback/20261213_0010_concurrency_and_ownership_guards.down.sql
R0011=db/rollback/20261213_0011_identity_and_integrity_hardening.down.sql
M0012=db/migrations/20261214_0012_hr_pitch_admin_writes.sql
M0013=db/migrations/20261214_0013_deactivation_requires_handover.sql
WORK=${WORK:-$(mktemp -d)}
unset PGPASSWORD PGOPTIONS PGHOST PGPORT PGUSER PGDATABASE PSQLRC PGSERVICE
PASS=0; FAIL=0
check() { if [ "$3" -eq 0 ]; then PASS=$((PASS + 1)); echo "PASS|$1|$2"; else FAIL=$((FAIL + 1)); echo "FAIL|$1|$2"; [ -n "${SHOWFAIL:-}" ] && echo "   OUT: $(echo "$OUT" | tr '\n' ' ' | cut -c1-500)"; fi; }
ok() { [ "$1" ] && echo 0 || echo 1; }
die() { echo "STOP|$*"; exit 2; }
. "$REPO/tests/db/lib/throwaway_cluster.sh"
tc_guard
cd "$REPO" || die "no repository"
echo "$BACKUP_SHA  $BACKUP" | sha256sum -c --quiet >/dev/null 2>&1 || die "backup missing or not the approved file"

pg() { "$PGBIN/psql" -X -w -h 127.0.0.1 -p "$PORT" -v ON_ERROR_STOP=1 "$@"; }
su() { pg -U postgres -q "$@"; }
q() { pg -U postgres -At -d "$1" -c "$2"; }
run_as() {  # run_as <login> <db> <sql...>: one psql session as <login>, statements as given; sets OUT and RC
  local login=$1 db=$2; shift 2
  OUT=$(printf '%s\n' "$@" | pg -U "$login" -d "$db" -At 2>&1); RC=$?
}
forged() {  # forged <db> <claimed user> <sql...>: one transaction as hrdb_app that SETS app.user_id itself
  local db=$1 who=$2; shift 2
  run_as hrdb_app "$db" "BEGIN;" "SELECT set_config('app.user_id', '$who', true) IS NOT NULL AS forged;" "$@" "COMMIT;"
}
as_user() { # as_user <db> <token> <sql...>: one transaction as hrdb_app with the identity of a real session
  local db=$1 tok=$2; shift 2
  run_as hrdb_app "$db" "BEGIN;" "SELECT 'identity=' || coalesce(hrdb_auth.begin_request(sha256('$tok'::bytea))::text, 'none');" "$@" "COMMIT;"
}
bg() {      # bg <outfile> <function and args...>: the same, in the background; the file ends with RC=<n>
  local out=$1; shift
  ( "$@"; printf '%s\nRC=%s\n' "$OUT" "$RC" > "$out" ) &
}
rc_of() { grep -o 'RC=[0-9]*' "$1" | tail -1 | cut -d= -f2; }
refused() { [ $RC -ne 0 ] && echo "$OUT" | grep -q "$1"; }
lock_wait_seen() {   # lock_wait_seen <db>: y if an application session waits on a lock within 6 s
  for _ in $(seq 1 30); do
    [ "$(q "$1" "SELECT count(*) FROM pg_stat_activity WHERE usename IN ('hrdb_app','postgres') AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()")" -ge 1 ] && { echo y; return; }
    q "$1" "SELECT pg_sleep(0.2)" >/dev/null
  done
  echo n
}
holding_seen() {     # holding_seen <db> <marker>: y once a session runs the query with that marker, i.e. the
                     # first race session has done its writes and now holds its transaction open (Stage 8.1:
                     # replaces a fixed 0.7 s sleep, which reversed the race order under load)
  for _ in $(seq 1 100); do
    [ "$(q "$1" "SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%$2%' AND pid <> pg_backend_pid()")" -ge 1 ] && { echo y; return; }
    q "$1" "SELECT pg_sleep(0.1)" >/dev/null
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
ALL=("$M0005" "$M0006" "$M0007" "$M0008" "$M0009" "$M0010")

# Synthetic people and contacts only (no real names, numbers or addresses).
A1=a0000000-0000-4000-8000-000000000001; A2=a0000000-0000-4000-8000-000000000002
ED=e0000000-0000-4000-8000-000000000001; TM=70000000-0000-4000-8000-000000000001
ED2=e0000000-0000-4000-8000-000000000002; TM2=70000000-0000-4000-8000-000000000002
EDF=e0000000-0000-4000-8000-000000000003
M1=b0000000-0000-4000-8000-000000000001; M2=b0000000-0000-4000-8000-000000000002; M3=b0000000-0000-4000-8000-000000000003
M4=b0000000-0000-4000-8000-000000000004; M5=b0000000-0000-4000-8000-000000000005; M6=b0000000-0000-4000-8000-000000000006
C1=c0000000-0000-4000-8000-000000000001; C2=c0000000-0000-4000-8000-000000000002; C3=c0000000-0000-4000-8000-000000000003
C4=c0000000-0000-4000-8000-000000000004
people() {   # people <db>: the fixture, written as postgres; team T:team is full (14 active members)
  su -d "$1" <<SQL >/dev/null || die "people in $1"
BEGIN;
SELECT set_config('hrdb.system_actor', 'stage7-test-fixture', true);
INSERT INTO users (id, name, email, role) VALUES
 ('$A1','T:admin1','t-admin1@svce.ac.in','admin'), ('$A2','T:admin2','t-admin2@svce.ac.in','admin'),
 ('$ED','T:ed','t-ed@svce.ac.in','ed'), ('$ED2','T:ed2','t-ed2@svce.ac.in','ed'), ('$EDF','T:edfree','t-edfree@svce.ac.in','ed');
INSERT INTO teams (id, name, ed_id) VALUES ('$TM','T:team','$ED'), ('$TM2','T:team2','$ED2');
UPDATE users SET team_id = '$TM' WHERE id = '$ED';
UPDATE users SET team_id = '$TM2' WHERE id = '$ED2';
INSERT INTO users (id, name, email, role, team_id) VALUES
 ('$M1','T:m1','t-m1@svce.ac.in','member','$TM'), ('$M2','T:m2','t-m2@svce.ac.in','member','$TM'),
 ('$M3','T:m3','t-m3@svce.ac.in','member','$TM2'), ('$M4','T:m4','t-m4@svce.ac.in','member','$TM2'),
 ('$M5','T:m5','t-m5@svce.ac.in','member','$TM2'), ('$M6','T:m6','t-m6@svce.ac.in','member','$TM2');
INSERT INTO users (id, name, email, role, team_id)
SELECT ('b0000000-0000-4000-8000-0000000001' || lpad(g::text, 2, '0'))::uuid, 'T:fill' || g, 't-fill' || g || '@svce.ac.in', 'member', '$TM'
  FROM generate_series(1, 12) g;
INSERT INTO contacts (id, owner_id, hr_name, company, phone, status) VALUES
 ('$C1','$M1','T:hr1','T:co','9876500001','Not contacted'), ('$C2','$M2','T:hr2','T:co','9876500002','Not contacted'),
 ('$C3','$M3','T:hr3','T:co','9876500003','Not contacted'), ('$C4','$M4','T:hr4','T:co','9876500004','Not contacted');
COMMIT;
SQL
}
sessions() { # sessions <db>: one real session per person, minted by login_google as hrdb_login (token = 'tok-<name>')
  local d=$1 n
  for n in admin1 admin2 ed ed2 edfree m1 m2 m3 m4 m5 m6; do
    run_as hrdb_login "$d" "SELECT outcome FROM hrdb_auth.login_google('sub-$n', 't-$n@svce.ac.in', sha256('tok-$n'::bytea), '12 hours', '2 hours')"
    [ "$OUT" = ok ] || die "session for $n in $d: $OUT"
  done
}

tc_init
trap tc_cleanup EXIT
tc_start
[ "$(q postgres "SELECT inet_server_port()")" = "$PORT" ] || die "not the throwaway server"
[ "$(q postgres "SELECT current_setting('data_directory')" | tr '\\' '/')" = "$(cygpath -m "$WORK/data")" ] || die "data directory is not the throwaway's"
su -d postgres -c "CREATE ROLE hrdb_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT" || die "role"
tc_set_password hrdb_app
echo "STAGE7|start $(date '+%Y-%m-%d %H:%M:%S')|throwaway 127.0.0.1:$PORT|0011 sha256 $(sha256sum "$M0011" | cut -d' ' -f1)|rollback $(sha256sum "$R0011" | cut -d' ' -f1)"
echo "STAGE7|rollbacks 0009 $(sha256sum "$R0009" | cut -c1-12) 0010 $(sha256sum "$R0010" | cut -c1-12)"

# ---- M. Pre-checks, apply, rollback, order -------------------------------------------------------------
newdb s_pre "$M0005" "$M0006" "$M0007" "$M0008" "$M0009"
S0=$(state s_pre); apply s_pre "$M0011"
check M1 "0011 refuses without 0010, and changes nothing" "$(ok "$(refused 'migration 0010 must be applied first' && [ "$(state s_pre)" = "$S0" ] && echo y)")"
su -d s_pre --single-transaction -f "$M0010" >/dev/null 2>&1 || die "0010 on s_pre"
S0=$(state s_pre); apply s_pre "$M0011"
check M2 "0011 refuses while the login role hrdb_login does not exist, and changes nothing" "$(ok "$(refused 'create the login role hrdb_login first' && [ "$(state s_pre)" = "$S0" ] && echo y)")"
su -d postgres -c "CREATE ROLE hrdb_login LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT" || die "login role"
tc_set_password hrdb_login
su -d postgres -c "ALTER ROLE hrdb_login CREATEROLE" || die "alter"
apply s_pre "$M0011"
R1=$RC; O1=$OUT
su -d postgres -c "ALTER ROLE hrdb_login NOCREATEROLE; GRANT hrdb_app TO hrdb_login" || die "alter"
apply s_pre "$M0011"
OUT="$O1 / $OUT"
check M3 "0011 refuses an hrdb_login with CREATEROLE, or with a role membership, and changes nothing" \
  "$(ok "$( [ $R1 -ne 0 ] && echo "$O1" | grep -q 'plain LOGIN role' && refused 'plain LOGIN role' && [ "$(state s_pre)" = "$S0" ] && echo y)")"
su -d postgres -c "REVOKE hrdb_app FROM hrdb_login" || die "revoke"
people s_pre
# An admin who owns a contact can only exist from before 0011 (here: made by hand, as postgres).
su -d s_pre -c "BEGIN; SELECT set_config('hrdb.system_actor','stage7-test',true); UPDATE users SET is_active = false WHERE id = '$A2'; UPDATE users SET role = 'admin', team_id = NULL WHERE id = '$EDF'; INSERT INTO contacts (owner_id, hr_name, company, phone) VALUES ('$EDF','T:hrx','T:co','9876500099'); COMMIT;" >/dev/null 2>&1
S0=$(state s_pre); apply s_pre "$M0011"
OWNED=$(q s_pre "SELECT count(*) FROM contacts c JOIN users u ON u.id = c.owner_id WHERE u.role = 'admin'")
check M4 "0011 refuses while an admin owns contacts (Q-51), reporting the count only, and changes nothing" \
  "$(ok "$( [ "$OWNED" -ge 1 ] && refused "contact(s) are owned by an admin" && ! echo "$OUT" | grep -q 'T:hrx\|9876500099' && [ "$(state s_pre)" = "$S0" ] && echo y)")"

newdb s_m "${ALL[@]}"
S10=$(schema s_m | md5sum | cut -c1-32)
apply s_m "$M0011"
check M5 "0011 applies to a clean 0010 database; its post-checks pass" "$(ok "$( [ $RC -eq 0 ] && echo "$OUT" | grep -q 'post-checks passed' && echo y)")"
S11=$(schema s_m | md5sum | cut -c1-32)
apply s_m "$M0011"
check M6 "0011 refuses to apply twice, and changes nothing" "$(ok "$(refused 'applied already' && [ "$(schema s_m | md5sum | cut -c1-32)" = "$S11" ] && echo y)")"
S0=$(state s_m); apply s_m "$R0010"
check M7 "the 0010 rollback refuses while 0011 is applied, names the rollback to run first, and changes nothing" \
  "$(ok "$(refused 'migration 0011 is applied and depends on 0010' && echo "$OUT" | grep -q '20261213_0011' && [ "$(state s_m)" = "$S0" ] && echo y)")"
S0=$(state s_m); apply s_m "$R0009"
check M8 "the 0009 rollback refuses while 0010 (and 0011) are applied, and changes nothing" "$(ok "$(refused 'migration 0010 is applied' && [ "$(state s_m)" = "$S0" ] && echo y)")"
apply s_m "$R0011"
check M9 "the 0011 rollback succeeds; its post-check confirms the 0010 functions byte for byte" "$(ok "$( [ $RC -eq 0 ] && echo "$OUT" | grep -q 'rollback of 0011 complete' && echo y)")"
check M10 "after the 0011 rollback the schema equals the clean 0010 schema" "$(ok "$( [ "$(schema s_m | md5sum | cut -c1-32)" = "$S10" ] && echo y)")"
[ -n "${SHOWFAIL:-}" ] && [ "$(schema s_m | md5sum | cut -c1-32)" != "$S10" ] && { newdb s_m10 "${ALL[@]}"; diff <(schema s_m10) <(schema s_m) | head -20; }
apply s_m "$M0011"
check M11 "0011 re-applies after its rollback to the same schema as the first time" "$(ok "$( [ $RC -eq 0 ] && [ "$(schema s_m | md5sum | cut -c1-32)" = "$S11" ] && echo y)")"
check M12 "a new identity key is generated on every apply (none is stored in the migration file)" \
  "$(ok "$( ! grep -qiE "'\\\\x[0-9a-f]{16,}'|decode\('[0-9a-f]{32,}" "$M0011" && [ "$(q s_m "SELECT octet_length(key) FROM hrdb_auth.identity_key")" = 32 ] && echo y)")"
people s_m; sessions s_m
as_user s_m tok-admin1 "UPDATE users SET name = 'T:m6b' WHERE id = '$M6';"
SIDROWS=$(q s_m "SELECT count(*) FROM audit_log WHERE session_id IS NOT NULL")
S0=$(state s_m); apply s_m "$R0011"
check M13 "the 0011 rollback refuses while audit rows record a session_id, and changes nothing" \
  "$(ok "$( [ "$SIDROWS" -ge 1 ] && refused 'record a session_id' && [ "$(state s_m)" = "$S0" ] && echo y)")"
apply s_m "$R0011" -v allow_session_id_drop=yes
check M14 "with -v allow_session_id_drop=yes the 0011 rollback completes; the audit rows themselves stay" \
  "$(ok "$( [ $RC -eq 0 ] && [ "$(q s_m "SELECT count(*) FROM audit_log WHERE action = 'user.updated' AND entity_id = '$M6'")" -ge 1 ] && echo y)")"

# ---- G. 0009 rollback: the audit archive safeguard -----------------------------------------------------
newdb s_g "${ALL[@]}"
people s_g
apply s_g "$R0010"; [ $RC -eq 0 ] || die "0010 rollback on s_g: $OUT"
AROWS=$(q s_g "SELECT count(*) FROM audit_log")
ARCH=$(cygpath -m "$WORK")/audit-archive-$$.csv
S0=$(state s_g); apply s_g "$R0009"
check G1 "the 0009 rollback refuses a non-empty audit_log without approval, says it is irreversible, and changes nothing" \
  "$(ok "$( [ "$AROWS" -ge 1 ] && refused 'irreversible' && [ "$(state s_g)" = "$S0" ] && [ ! -e "$ARCH" ] && echo y)")"
apply s_g "$R0009" -v allow_audit_drop=yes -v audit_archive_path="$ARCH"
check G2 "approval without the exact row count is refused, and changes nothing" "$(ok "$(refused "audit_row_count must be exactly $AROWS" && [ "$(state s_g)" = "$S0" ] && [ ! -e "$ARCH" ] && echo y)")"
apply s_g "$R0009" -v allow_audit_drop=yes -v audit_row_count=$((AROWS + 1)) -v audit_archive_path="$ARCH"
check G3 "a wrong row count is refused, and changes nothing" "$(ok "$(refused "audit_row_count must be exactly" && [ "$(state s_g)" = "$S0" ] && echo y)")"
apply s_g "$R0009" -v allow_audit_drop=yes -v audit_row_count=$AROWS
check G4 "no archive path is refused, and changes nothing" "$(ok "$(refused 'audit_archive_path must be an absolute path' && [ "$(state s_g)" = "$S0" ] && echo y)")"
R4=""; for bad in "relative/archive.csv" "$(cygpath -m "$WORK")/archive.txt" "$(cygpath -m "$WORK")/../x/archive.csv" "$(cygpath -m "$WORK")/it's.csv"; do
  apply s_g "$R0009" -v allow_audit_drop=yes -v audit_row_count=$AROWS -v audit_archive_path="$bad"
  refused 'audit_archive_path must be an absolute path' || R4="$R4 [$bad]"
done
OUT="$R4"
check G5 "a relative path, a non-.csv file, a path with .. or with a quote is refused, and changes nothing" "$(ok "$( [ -z "$R4" ] && [ "$(state s_g)" = "$S0" ] && echo y)")"
echo "existing" > "$WORK/exists.csv"
apply s_g "$R0009" -v allow_audit_drop=yes -v audit_row_count=$AROWS -v audit_archive_path="$(cygpath -m "$WORK")/exists.csv"
check G6 "an archive path that already exists is refused (nothing is overwritten), and changes nothing" \
  "$(ok "$(refused 'already exists' && [ "$(cat "$WORK/exists.csv")" = existing ] && [ "$(state s_g)" = "$S0" ] && echo y)")"
run_as hrdb_app s_g "SELECT 1 FROM pg_catalog.pg_stat_file('$ARCH', true)"
check G7 "hrdb_app cannot use the server-file functions the safeguard relies on" "$(ok "$(refused 'permission denied' && echo y)")"
apply s_g "$R0009" -v allow_audit_drop=yes -v audit_row_count=$AROWS -v audit_archive_path="$ARCH"
SHA_NOTICE=$(echo "$OUT" | grep -oE 'sha256 [0-9a-f]{64}' | cut -d' ' -f2)
check G8 "with approval, the exact count and a new path: the archive is written, read back, verified and the rollback completes" \
  "$(ok "$( [ $RC -eq 0 ] && echo "$OUT" | grep -q "archived and verified: $AROWS row" && [ -n "$(q s_g "SELECT 1 WHERE to_regclass('public.audit_log') IS NULL")" ] && echo y)")"
check G9 "the reported SHA-256 is the archive file's, and the file holds a header plus every row" \
  "$(ok "$( [ "$SHA_NOTICE" = "$(sha256sum "$ARCH" | cut -d' ' -f1)" ] && [ "$(head -1 "$ARCH" | cut -c1-3)" = "id," ] && echo y)")"
newdb s_g8 "$M0005" "$M0006" "$M0007" "$M0008"
check G11 "after the archived rollback the schema equals 0008's (pg_dump --schema-only)" \
  "$(ok "$( [ "$(schema s_g | md5sum | cut -c1-32)" = "$(schema s_g8 | md5sum | cut -c1-32)" ] && echo y)")"
apply s_g "$R0009" -v allow_audit_drop=yes -v audit_row_count=$AROWS -v audit_archive_path="$(cygpath -m "$WORK")/again.csv"
check G12 "a second 0009 rollback refuses (nothing to roll back)" "$(ok "$(refused 'not (wholly) applied' && echo y)")"
apply s_g "$M0009"
check G13 "0009 re-applies after the archived rollback (the contacts kept)" "$(ok "$( [ $RC -eq 0 ] && [ "$(q s_g "SELECT count(*) FROM contacts")" -ge 4 ] && echo y)")"
# A damaged archive cannot be produced from inside the transaction without editing the file between
# COPY TO and COPY FROM; the check is therefore structural (both directions, header names checked).
check G10 "the safeguard compares the read-back copy in both directions (EXCEPT ALL) before anything is dropped" \
  "$(ok "$(grep -q 'EXCEPT ALL TABLE pg_temp.audit_archive_check' "$R0009" && grep -q 'TABLE pg_temp.audit_archive_check EXCEPT ALL' "$R0009" && grep -q 'HEADER match' "$R0009" && echo y)")"

# ---- I. Identity ---------------------------------------------------------------------------------------
newdb s_id "${ALL[@]}" "$M0011"
people s_id; sessions s_id
forged s_id "$A1" "SELECT 'uid=' || coalesce(public.current_app_user_id()::text, 'none'), 'role=' || coalesce(public.current_app_user_role()::text, 'none');" "SELECT 'contacts=' || count(*) FROM contacts;"
check I1 "a hand-set app.user_id (an admin's) gives NO identity: no user, no role, no rows" \
  "$(ok "$(echo "$OUT" | grep -q 'uid=none|role=none' && echo "$OUT" | grep -q 'contacts=0' && echo y)")"
forged s_id "$A1" "UPDATE users SET name = 'T:pwned' WHERE id = '$M1';" "SELECT 'rows=' || count(*) FROM users WHERE name = 'T:pwned';"
check I2 "a forged admin identity cannot change users" "$(ok "$( [ "$(q s_id "SELECT count(*) FROM users WHERE name = 'T:pwned'")" = 0 ] && echo y)")"
forged s_id "$A1" "SELECT set_config('app.session_id', (SELECT gen_random_uuid())::text, true) IS NOT NULL;" \
  "SELECT set_config('app.identity_mac', encode(sha256('guess'::bytea), 'hex'), true) IS NOT NULL;" \
  "SELECT 'uid=' || coalesce(public.current_app_user_id()::text, 'none');"
check I3 "a forged session id and a guessed MAC give no identity" "$(ok "$(echo "$OUT" | grep -q 'uid=none' && echo y)")"
forged s_id "$A1" "INSERT INTO contacts (owner_id, hr_name, company, phone) VALUES ('$M1','T:f','T:co','9876501001');"
check I4 "a forged identity cannot create contacts (RLS refuses)" "$(ok "$(refused 'row-level security\|permission denied' && echo y)")"
forged s_id "$A1" "INSERT INTO audit_log (action, entity_type) VALUES ('contacts.exported', 'export');"
check I5 "a forged identity cannot write an audit row" "$(ok "$(refused 'row-level security\|permission denied' && echo y)")"
forged s_id "$A1" "SELECT public.contact_soft_delete('$C1', 1, 'forged reason');"
R5a=$RC; O5a=$OUT
forged s_id "$A1" "SELECT public.contacts_handover_deleted('$M1', '$M2');"
OUT="$O5a / $OUT"
check I6 "direct calls of the ED/admin-only functions with a forged identity are refused" "$(ok "$( [ $R5a -ne 0 ] && echo "$O5a" | grep -q 'only an ED or an admin' && refused 'only an admin' && echo y)")"
R=""
for sql in "SELECT key FROM hrdb_auth.identity_key" "SELECT hrdb_auth.identity_mac('$A1', gen_random_uuid())" \
           "SELECT * FROM hrdb_auth.login_google('sub-admin1','t-admin1@svce.ac.in', sha256('x'::bytea), '1 hour', '1 hour')" \
           "SELECT * FROM hrdb_auth.sessions" "SELECT * FROM hrdb_auth.rate_limit_hits" "SELECT hrdb_auth.record_sign_in_denied('a@svce.ac.in','inactive')"; do
  run_as hrdb_app s_id "$sql"; refused 'permission denied' || R="$R [$sql]"
done
OUT=$R
check I7 "hrdb_app cannot read the key, compute a MAC, mint a session (login_google), read sessions or counters, or record sign-ins" "$(ok "$( [ -z "$R" ] && echo y)")"
R=""
for sql in "SELECT hrdb_auth.begin_request(sha256('tok-admin1'::bytea))" "SELECT hrdb_auth.identity_mac('$A1', gen_random_uuid())" \
           "SELECT key FROM hrdb_auth.identity_key" "SELECT count(*) FROM public.users" "SELECT count(*) FROM public.contacts" "SELECT public.take_rate_limit('x', 1, 1)"; do
  run_as hrdb_login s_id "$sql"; refused 'permission denied' || R="$R [$sql]"
done
OUT=$R
check I8 "hrdb_login can only sign in: it cannot take an identity, compute a MAC, read the key or any table" "$(ok "$( [ -z "$R" ] && echo y)")"
as_user s_id tok-m1 "SELECT 'uid=' || public.current_app_user_id() || '|';"
check I9 "a real session gives exactly its user to the transaction" "$(ok "$(echo "$OUT" | grep -q "identity=$M1" && echo "$OUT" | grep -q "uid=$M1|" && echo y)")"
as_user s_id tok-m1 "SELECT set_config('app.user_id', '$A1', true) IS NOT NULL;" "SELECT 'uid=' || coalesce(public.current_app_user_id()::text, 'none');"
check I10 "switching app.user_id after begin_request (to an admin) leaves NO identity, not the admin's" "$(ok "$(echo "$OUT" | grep -q 'uid=none' && echo y)")"
as_user s_id tok-m1 "SELECT hrdb_auth.begin_request(sha256('tok-admin1'::bytea));"
R10a=$RC; O10a=$OUT
forged s_id "$A1" "SELECT hrdb_auth.begin_request(sha256('tok-admin1'::bytea));"
OUT="$O10a / $OUT"
check I11 "begin_request refuses a transaction that already carries an identity (its own, or a hand-set one)" \
  "$(ok "$( [ $R10a -ne 0 ] && echo "$O10a" | grep -q 'already carries an identity' && refused 'already carries an identity' && echo y)")"
run_as hrdb_app s_id "BEGIN;" "SELECT hrdb_auth.begin_request(sha256('tok-admin1'::bytea)) IS NOT NULL;" \
  "SELECT 'cap=' || current_setting('app.session_id') || ',' || current_setting('app.identity_mac');" "COMMIT;"
CAP=$(echo "$OUT" | grep -o 'cap=.*' | cut -c5-); SID=${CAP%%,*}; MAC=${CAP#*,}
run_as hrdb_app s_id "BEGIN;" "SELECT hrdb_auth.begin_request(sha256('tok-admin1'::bytea)) IS NOT NULL;" "COMMIT;" \
  "BEGIN;" "SELECT set_config('app.user_id', '$A1', true), set_config('app.session_id', '$SID', true), set_config('app.identity_mac', '$MAC', true);" \
  "SELECT 'uid=' || coalesce(public.current_app_user_id()::text, 'none');" "COMMIT;"
R11a=$OUT
run_as hrdb_app s_id "BEGIN;" "SELECT set_config('app.user_id', '$A1', true), set_config('app.session_id', '$SID', true), set_config('app.identity_mac', '$MAC', true);" \
  "SELECT 'uid=' || coalesce(public.current_app_user_id()::text, 'none');" "COMMIT;"
R11b=$OUT; OUT="$R11a / $R11b"
check I12 "a MAC captured from an admin's transaction is useless in a later transaction and on another connection (replay)" \
  "$(ok "$( [ ${#MAC} -eq 64 ] && echo "$R11a" | grep -q 'uid=none' && echo "$R11b" | grep -q 'uid=none' && echo y)")"
run_as hrdb_app s_id "BEGIN;" "SELECT hrdb_auth.begin_request(sha256('tok-admin1'::bytea)) IS NOT NULL;" "COMMIT;" \
  "SELECT 'after=' || coalesce(NULLIF(current_setting('app.user_id', true), ''), 'empty') || '|' || coalesce(public.current_app_user_id()::text, 'none');" \
  "BEGIN;" "SELECT 'next=' || coalesce(public.current_app_user_id()::text, 'none') || '|' || (SELECT count(*) FROM users);" "COMMIT;"
check I13 "a reused (pooled) connection keeps nothing: after COMMIT the setting is empty and the next transaction has no identity" \
  "$(ok "$(echo "$OUT" | grep -q 'after=empty|none' && echo "$OUT" | grep -q 'next=none|0' && echo y)")"
run_as hrdb_app s_id "SET app.user_id = '$A1';" "SELECT 'uid=' || coalesce(public.current_app_user_id()::text, 'none');" \
  "BEGIN;" "SELECT hrdb_auth.begin_request(sha256('tok-m1'::bytea));" "COMMIT;"
check I14 "a session-level SET app.user_id gives no identity, and begin_request then refuses (the backend discards such a connection)" \
  "$(ok "$(echo "$OUT" | grep -q 'uid=none' && echo "$OUT" | grep -q 'already carries an identity' && echo y)")"
# P1: the identity is verified once per statement (an InitPlan), not once per row (0011 section 5).
PW=$(q s_id "SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND coalesce(qual, '') || coalesce(with_check, '') ~ 'SELECT current_app_'")
PU=$(q s_id "SELECT count(*) FROM pg_policies WHERE schemaname = 'public'
  AND regexp_replace(coalesce(qual, '') || ' ' || coalesce(with_check, ''), '\( SELECT current_app_(user_id|user_role|team_id)\(\) AS current_app_(user_id|user_role|team_id)\)', '', 'g') ~ 'current_app_'" | tr -d '\r')
OUT="wrapped=$PW unwrapped=$PU"
check P1 "every identity helper call in an RLS policy is a per-statement sub-select ($OUT)" "$(ok "$( [ "$(echo "$PW" | tr -d '\r')" -ge 15 ] && [ "$PU" = 0 ] && echo y)")"
su -d s_id -c "UPDATE hrdb_auth.sessions SET revoked_at = now(), revoked_reason = 'admin' WHERE token_hash = sha256('tok-m2'::bytea)" || die "revoke m2"
su -d s_id -c "UPDATE hrdb_auth.sessions SET created_at = now() - interval '2 hours', last_seen_at = now() - interval '2 hours', expires_at = now() - interval '1 second' WHERE token_hash = sha256('tok-m3'::bytea)" || die "expire m3"
su -d s_id -c "UPDATE hrdb_auth.sessions SET created_at = now() - interval '4 hours', last_seen_at = now() - interval '3 hours' WHERE token_hash = sha256('tok-m4'::bytea)" || die "idle m4"
R=""
for t in tok-m2 tok-m3 tok-m4 tok-nobody; do as_user s_id $t "SELECT 1;"; echo "$OUT" | grep -q 'identity=none' || R="$R [$t]"; done
OUT=$R
check I15 "a revoked, expired, idle or unknown session gives no identity" "$(ok "$( [ -z "$R" ] && echo y)")"
run_as hrdb_app s_id "BEGIN READ ONLY;" "SELECT 'identity=' || hrdb_auth.begin_request(sha256('tok-m1'::bytea));" "SELECT 'n=' || count(*) FROM contacts;" "COMMIT;"
check I16 "begin_request works in a READ ONLY transaction (the profile and list reads)" "$(ok "$(echo "$OUT" | grep -q "identity=$M1" && echo "$OUT" | grep -q 'n=1' && echo y)")"
# Concurrent actors: three sessions, each running 40 transactions, each checking it sees only itself.
conc() { local tok=$1 want=$2 i; local sql=""
  for i in $(seq 1 40); do sql="$sql BEGIN; SELECT 'r=' || (hrdb_auth.begin_request(sha256('$tok'::bytea)) = '$want' AND public.current_app_user_id() = '$want' AND NOT EXISTS (SELECT 1 FROM contacts c WHERE c.owner_id <> '$want' AND '$want' NOT IN ('$A1','$A2'))); COMMIT;"; done
  run_as hrdb_app s_id "$sql"; }
bg "$WORK/c1" conc tok-m1 "$M1"; bg "$WORK/c2" conc tok-m5 "$M5"; bg "$WORK/c3" conc tok-admin1 "$A1"; wait
OUT="$(cat "$WORK/c1" "$WORK/c2" "$WORK/c3" | grep -c 'r=t')"
check I17 "three concurrent sessions of different users, 40 transactions each: every transaction saw only its own identity" \
  "$(ok "$( [ "$OUT" = 120 ] && ! grep -q 'r=f' "$WORK/c1" "$WORK/c2" "$WORK/c3" && echo y)")"
OUT=$(printf '%s\n' "BEGIN;" "SET LOCAL ROLE hrdb_app;" "SELECT set_config('app.user_id', '$A1', true) IS NOT NULL;" "SELECT 'uid=' || public.current_app_user_id();" "ROLLBACK;" | pg -U postgres -d s_id -At 2>&1)
check I18 "a superuser login acting through SET ROLE hrdb_app keeps the hand-set identity (maintenance and the SQL suites); hrdb_app cannot become one" \
  "$(ok "$(echo "$OUT" | grep -q "uid=$A1" && echo y)")"
run_as hrdb_app s_id "SET ROLE postgres;"; R18a=$RC
run_as hrdb_app s_id "SET SESSION AUTHORIZATION postgres;"
check I19 "hrdb_app cannot SET ROLE or SET SESSION AUTHORIZATION to a superuser" "$(ok "$( [ $R18a -ne 0 ] && [ $RC -ne 0 ] && echo y)")"

# ---- F. F-05: temporary tables and search paths -------------------------------------------------------
newdb s_f10 "${ALL[@]}"
people s_f10
shadow_member="CREATE TEMP TABLE users (id uuid, team_id uuid, role public.user_role, is_active boolean);"
add15="INSERT INTO public.users (name, email, role, team_id) VALUES ('T:x15','t-x15@svce.ac.in','member','$TM');"
forged s_f10 "$A1" "$add15"
check F1 "baseline (0010): a 15th member is refused normally" "$(ok "$(refused 'already has 14 active members' && echo y)")"
forged s_f10 "$A1" "$shadow_member" "$add15"
F10=$(q s_f10 "SELECT count(*) FROM users WHERE team_id = '$TM' AND role = 'member' AND is_active")
check F2 "DEFECT REPRODUCED on 0010: with a temporary 'users' table the cap is bypassed (15 active members)" "$(ok "$( [ $RC -eq 0 ] && [ "$F10" = 15 ] && echo y)")"
shadow_ed="CREATE TEMP TABLE users (id uuid, role public.user_role, is_active boolean); INSERT INTO pg_temp.users VALUES ('$M3', 'ed', true);"
forged s_f10 "$A1" "$shadow_ed" "UPDATE public.teams SET ed_id = '$M3' WHERE id = '$TM2';"
F11=$(q s_f10 "SELECT ed_id FROM teams WHERE id = '$TM2'")
check F3 "DEFECT REPRODUCED on 0010: a temporary 'users' table makes validate_team_ed accept a member as ED (or another rule stops it)" \
  "$(ok "$( { [ $RC -eq 0 ] && [ "$F11" = "$M3" ]; } || { [ $RC -ne 0 ] && ! echo "$OUT" | grep -q 'active user with the ED role'; } && echo y)")"
echo "INFO|F3 outcome on 0010: rc=$RC ed_id=$F11 $(echo "$OUT" | grep -m1 ERROR | cut -c1-160)"
newdb s_f11 "${ALL[@]}" "$M0011"
people s_f11; sessions s_f11
as_user s_f11 tok-admin1 "$shadow_member" "$add15"
check F4 "FIXED on 0011: with a temporary 'users' table the 15th member is still refused (team_full)" \
  "$(ok "$(refused 'already has 14 active members' && [ "$(q s_f11 "SELECT count(*) FROM users WHERE email = 't-x15@svce.ac.in'")" = 0 ] && echo y)")"
as_user s_f11 tok-admin1 "$shadow_ed" "UPDATE public.teams SET ed_id = '$M3' WHERE id = '$TM2';"
check F5 "FIXED on 0011: with a temporary 'users' table a member is still refused as a team ED" \
  "$(ok "$(refused 'active user with the ED role' && [ "$(q s_f11 "SELECT ed_id FROM teams WHERE id = '$TM2'")" = "$ED2" ] && echo y)")"
as_user s_f11 tok-admin1 "CREATE TEMP TABLE teams (id uuid, ed_id uuid);" "$add15"
check F6 "FIXED on 0011: a temporary 'teams' table changes nothing either" "$(ok "$(refused 'already has 14 active members' && echo y)")"
BAD=$(q s_f11 "SELECT coalesce(string_agg(n.nspname || '.' || p.proname, ', '), '') FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname IN ('public','hrdb_auth') AND p.prosecdef
    AND NOT coalesce((SELECT bool_or(c LIKE 'search_path=%' AND c LIKE '%pg_temp') FROM unnest(p.proconfig) c), false)")
OUT=$BAD
check F7 "every SECURITY DEFINER function in public and hrdb_auth pins a search_path that ends with pg_temp" "$(ok "$( [ -z "$BAD" ] && echo y)")"
BAD=$(q s_f11 "SELECT coalesce(string_agg(p.proname, ', '), '') FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prorettype = 'trigger'::regtype
  AND p.proname IN ('enforce_team_membership_rules','validate_team_ed') AND p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']")
OUT=$BAD
check F8 "the two team triggers pin search_path = pg_catalog, pg_temp" "$(ok "$( [ -z "$BAD" ] && echo y)")"
R=""
for r in hrdb_app hrdb_login; do for s in public hrdb_auth; do
  [ "$(q s_f11 "SELECT has_schema_privilege('$r', '$s', 'CREATE')")" = f ] || R="$R $r:$s"; done; done
OUT=$R
check F9 "neither application login can create objects in public or hrdb_auth" "$(ok "$( [ -z "$R" ] && echo y)")"

# ---- O. Ownership --------------------------------------------------------------------------------------
D=s_f11
as_user $D tok-admin1 "UPDATE users SET role = 'admin', team_id = NULL WHERE id = '$M1';" "UPDATE users SET is_active = false WHERE id = '$A2';"
check O1 "Q-51: a member who owns a contact cannot become an admin (HRD07)" "$(ok "$(refused 'cannot become an admin' && echo y)")"
as_user $D tok-admin1 "SELECT public.contact_soft_delete('$C3', (SELECT version FROM contacts WHERE id = '$C3'), 'stage7 test');"
as_user $D tok-admin1 "UPDATE users SET role = 'admin', team_id = NULL WHERE id = '$M3';" "UPDATE users SET is_active = false WHERE id = '$A2';"
check O2 "Q-51: a member whose only contact is DELETED still cannot become an admin" "$(ok "$(refused 'cannot become an admin' && echo y)")"
OUT=$(printf '%s\n' "BEGIN;" "SELECT set_config('hrdb.system_actor','stage7-test',true);" "INSERT INTO contacts (owner_id, hr_name, company, phone) VALUES ('$A1','T:a','T:co','9876501002');" "COMMIT;" | pg -U postgres -d $D -At 2>&1); RC=$?
check O3 "a contact owned by an admin is refused, even by postgres (HRD08)" "$(ok "$(refused 'owner must be a member or an ED' && echo y)")"
# Race 1: the promotion commits first; a contact created for the promoted user meanwhile is refused.
bg "$WORK/o4a" as_user $D tok-admin1 "UPDATE users SET role = 'admin', team_id = NULL WHERE id = '$M5';" "UPDATE users SET is_active = false WHERE id = '$A2';" "SELECT pg_sleep(4) AS race_hold_o4;"
H_O4=$(holding_seen $D race_hold_o4)
bg "$WORK/o4b" as_user $D tok-ed2 "INSERT INTO contacts (owner_id, hr_name, company, phone) VALUES ('$M5','T:race','T:co','9876501003');"
W=$(lock_wait_seen $D); wait
OUT="$(cat "$WORK/o4a") / $(cat "$WORK/o4b")"
check O4 "race: a contact created for a user while they are being made admin waits, then is refused (HRD08); the promotion stands" \
  "$(ok "$( [ "$H_O4" = y ] && [ "$W" = y ] && [ "$(rc_of "$WORK/o4a")" = 0 ] && [ "$(rc_of "$WORK/o4b")" != 0 ] && grep -q 'owner must be a member or an ED' "$WORK/o4b" \
    && [ "$(q $D "SELECT role FROM users WHERE id = '$M5'")" = admin ] && [ "$(q $D "SELECT count(*) FROM contacts WHERE phone = '9876501003'")" = 0 ] && echo y)")"
# Race 2: the contact commits first; making its owner an admin meanwhile is refused.
bg "$WORK/o5a" as_user $D tok-ed2 "INSERT INTO contacts (owner_id, hr_name, company, phone) VALUES ('$M6','T:race2','T:co','9876501004');" "SELECT pg_sleep(4) AS race_hold_o5;"
H_O5=$(holding_seen $D race_hold_o5)
bg "$WORK/o5b" as_user $D tok-admin1 "UPDATE users SET role = 'admin', team_id = NULL WHERE id = '$M6';" "UPDATE users SET is_active = false WHERE id = '$M5';"
W=$(lock_wait_seen $D); wait
OUT="$(cat "$WORK/o5a") / $(cat "$WORK/o5b")"
check O5 "race: making a user admin while a contact is being created for them waits, then is refused (HRD07); the contact stands" \
  "$(ok "$( [ "$H_O5" = y ] && [ "$W" = y ] && [ "$(rc_of "$WORK/o5a")" = 0 ] && [ "$(rc_of "$WORK/o5b")" != 0 ] && grep -q 'cannot become an admin' "$WORK/o5b" \
    && [ "$(q $D "SELECT role FROM users WHERE id = '$M6'")" = member ] && echo y)")"
# Restore: the old owner deactivated (plain deactivation is still allowed: Q-15 is undecided).
as_user $D tok-admin1 "SELECT public.contact_soft_delete('$C2', (SELECT version FROM contacts WHERE id = '$C2'), 'stage7 test');"
as_user $D tok-admin1 "UPDATE users SET is_active = false WHERE id = '$M2';"
[ $RC -eq 0 ] || echo "INFO|deactivating M2: $(echo "$OUT" | grep -m1 ERROR)"
S0=$(state $D)
as_user $D tok-admin1 "SELECT public.contact_restore('$C2');"
check O6 "a contact whose owner is inactive is not restored to them (HRD09), and nothing changes" "$(ok "$(refused 'needs an active member or ED' && [ "$(state $D)" = "$S0" ] && echo y)")"
as_user $D tok-admin1 "SELECT public.contact_restore('$C2', '$A1');"; R7a=$RC; O7a=$OUT
as_user $D tok-admin1 "SELECT public.contact_restore('$C2', '$M2');"; R7b=$RC
OUT="$O7a / $OUT"
check O7 "restoring to an admin or to an inactive user is refused, and nothing changes" "$(ok "$( [ $R7a -ne 0 ] && [ $R7b -ne 0 ] && [ "$(state $D)" = "$S0" ] && echo y)")"
as_user $D tok-ed "SELECT public.contact_restore('$C2', '$M1');"
check O8 "only an admin restores, also with a new owner (42501)" "$(ok "$(refused 'only an admin can restore' && echo y)")"
H0=$(q $D "SELECT count(*) FROM status_history WHERE contact_id = '$C2'")
as_user $D tok-admin1 "SELECT public.contact_restore('$C2', '$M1');"
check O9 "restore to a new active owner: one step, the contact is back with the new owner" \
  "$(ok "$( [ $RC -eq 0 ] && [ "$(q $D "SELECT owner_id IS NOT DISTINCT FROM '$M1' AND deleted_at IS NULL FROM contacts WHERE id = '$C2'")" = t ] && echo y)")"
check O10 "both steps are recorded: a reassignment in the contact's history and contact.restored in the audit log, by the admin" \
  "$(ok "$( [ "$(q $D "SELECT count(*) FROM status_history WHERE contact_id = '$C2' AND changed_by = '$A1'")" -gt "$H0" ] \
    && [ "$(q $D "SELECT count(*) FROM audit_log WHERE action = 'contact.restored' AND entity_id = '$C2' AND actor_id = '$A1' AND session_id IS NOT NULL")" = 1 ] && echo y)")"
as_user $D tok-admin1 "SELECT public.contact_restore('$C3');"
check O11 "a contact whose owner is an active member is restored as before" "$(ok "$( [ $RC -eq 0 ] && [ "$(q $D "SELECT deleted_at IS NULL FROM contacts WHERE id = '$C3'")" = t ] && echo y)")"

# ---- R. Shared rate limit ------------------------------------------------------------------------------
D=s_id
run_as hrdb_app $D "BEGIN;" "SELECT public.take_rate_limit('t.x', 5, 60);" "COMMIT;"
check R1 "the rate limit needs a verified identity (a bare connection is refused)" "$(ok "$(refused 'no verified identity' && echo y)")"
forged $D "$M1" "SELECT public.take_rate_limit('t.x', 5, 60);"
check R2 "a forged identity cannot spend (or reset) anyone's allowance" "$(ok "$(refused 'no verified identity' && echo y)")"
R=""; for i in 1 2 3 4 5 6 7; do as_user $D tok-m1 "SELECT 'ok=' || public.take_rate_limit('t.seq', 5, 60);"; R="$R$(echo "$OUT" | grep -o 'ok=[tf]' | cut -c4)"; done
OUT=$R
check R3 "5 per window: the 6th and 7th attempts are refused" "$(ok "$( [ "$R" = tttttff ] && echo y)")"
burst() { local i sql=""; for i in 1 2 3 4 5; do sql="$sql BEGIN; SELECT 'hrdb='||coalesce(hrdb_auth.begin_request(sha256('tok-m5'::bytea))::text,'x'); SELECT 'ok=' || public.take_rate_limit('t.burst', 7, 60); COMMIT;"; done; run_as hrdb_app $D "$sql"; }
for k in 1 2 3 4; do bg "$WORK/r$k" burst; done; wait
OUT="$(cat "$WORK"/r[1-4] | grep -c 'ok=t') allowed / $(cat "$WORK"/r[1-4] | grep -c 'ok=f') refused"
check R4 "4 concurrent sessions x 5 attempts against a limit of 7: exactly 7 allowed, 13 refused, 7 rows counted" \
  "$(ok "$( [ "$OUT" = "7 allowed / 13 refused" ] && [ "$(q $D "SELECT count(*) FROM hrdb_auth.rate_limit_hits WHERE bucket = 't.burst'")" = 7 ] && echo y)")"
su -d $D -c "UPDATE hrdb_auth.rate_limit_hits SET hit_at = now() - interval '61 seconds' WHERE bucket = 't.seq'"
as_user $D tok-m1 "SELECT 'ok=' || public.take_rate_limit('t.seq', 5, 60);"
check R5 "the window slides: once the earlier attempts are older than the window, the user may try again (no permanent block)" \
  "$(ok "$(echo "$OUT" | grep -q 'ok=t' && [ "$(q $D "SELECT count(*) FROM hrdb_auth.rate_limit_hits WHERE bucket = 't.seq'")" = 1 ] && echo y)")"
as_user $D tok-ed "SELECT 'ok=' || public.take_rate_limit('t.burst', 7, 60);"
check R6 "another user's allowance is separate" "$(ok "$(echo "$OUT" | grep -q 'ok=t' && echo y)")"
R=""; for a in "'T.bad', 5, 60" "'t.x', 0, 60" "'t.x', 5, 0" "'t.x', 5, 100000" "NULL, 5, 60"; do as_user $D tok-m1 "SELECT public.take_rate_limit($a);"; refused 'out of range' || R="$R [$a]"; done
OUT=$R
check R7 "bad bucket names, limits or windows are refused" "$(ok "$( [ -z "$R" ] && echo y)")"
su -d $D -c "INSERT INTO hrdb_auth.rate_limit_hits (bucket, user_id, hit_at) VALUES ('t.old', '$M1', now() - interval '2 days')"
as_user $D tok-m1 "SELECT public.take_rate_limit('t.other', 5, 60);"
check R8 "counters older than a day are purged (the table does not grow without bound)" "$(ok "$( [ "$(q $D "SELECT count(*) FROM hrdb_auth.rate_limit_hits WHERE bucket = 't.old'")" = 0 ] && echo y)")"

# ---- A. Audit ------------------------------------------------------------------------------------------
D=s_id
as_user $D tok-admin1 "UPDATE users SET name = 'T:m6-renamed' WHERE id = '$M6';"
check A1 "an application change is attributed to the verified user AND their session" \
  "$(ok "$( [ "$(q $D "SELECT count(*) FROM audit_log a JOIN hrdb_auth.sessions s ON s.id = a.session_id WHERE a.action = 'user.updated' AND a.entity_id = '$M6' AND a.actor_id = '$A1' AND s.token_hash = sha256('tok-admin1'::bytea)")" = 1 ] && echo y)")"
N0=$(q $D "SELECT count(*) FROM audit_log")
as_user $D tok-admin1 "UPDATE users SET name = 'T:m6-again' WHERE id = '$M6';" "SELECT 1/0;"
check A2 "atomic: when the operation fails after its audit row was written, neither remains" \
  "$(ok "$( [ $RC -ne 0 ] && [ "$(q $D "SELECT count(*) FROM audit_log")" = "$N0" ] && [ "$(q $D "SELECT name FROM users WHERE id = '$M6'")" = T:m6-renamed ] && echo y)")"
as_user $D tok-ed "UPDATE contacts SET hr_name = 'T:edited' WHERE id = '$C1';" "INSERT INTO audit_log (action, entity_type) VALUES ('user.admin_replaced', 'user');"
check A3 "atomic: when the audit write is refused, the operation it belongs to is rolled back too" \
  "$(ok "$( [ $RC -ne 0 ] && [ "$(q $D "SELECT hr_name FROM contacts WHERE id = '$C1'")" != T:edited ] && echo y)")"
run_as hrdb_app $D "BEGIN;" "SELECT hrdb_auth.begin_request(sha256('tok-admin1'::bytea)) IS NOT NULL;" "INSERT INTO audit_log (action, entity_type, session_id) VALUES ('contacts.exported', 'export', gen_random_uuid());" "COMMIT;"
check A4 "hrdb_app cannot write audit_log.session_id itself" "$(ok "$(refused 'permission denied' && echo y)")"
run_as hrdb_login $D "SELECT hrdb_auth.record_sign_in_denied('T-Someone@svce.ac.in', 'not_registered');" "SELECT hrdb_auth.record_sign_in_denied('t-someone@svce.ac.in', 'not_registered');"
A5N=$(q $D "SELECT count(*) FROM audit_log WHERE action = 'auth.login_denied' AND system_actor = 'auth:google-sign-in' AND actor_id IS NULL AND details ->> 'email' = 't-someone@svce.ac.in' AND details ->> 'reason' = 'not_registered'")
OUT="$(echo "$OUT" | tr -d '\r' | tr '\n' ' ')rows=$A5N $(q $D "SELECT string_agg(coalesce(system_actor, '-') || ' ' || details::text, '; ') FROM audit_log WHERE action = 'auth.login_denied'")"
check A5 "Q-35: a refused sign-in is recorded once (lower-cased email, reason) as auth:google-sign-in; a repeat within 10 minutes is not" \
  "$(ok "$(echo "$OUT" | grep -q '^t f ' && [ "$A5N" = 1 ] && echo y)")"
run_as hrdb_login $D "SELECT hrdb_auth.record_sign_in_denied('x@svce.ac.in', 'ok');"; R5a=$RC
run_as hrdb_login $D "SELECT hrdb_auth.record_sign_in_denied(repeat('x', 300) || '@svce.ac.in', 'inactive');"
check A6 "an unknown reason or an over-long email is refused" "$(ok "$( [ $R5a -ne 0 ] && [ $RC -ne 0 ] && echo y)")"
check A7 "first sign-in linking (login_google as hrdb_login) is attributed to the system actor db:hrdb_login, never to a user" \
  "$(ok "$( [ "$(q $D "SELECT count(*) FROM audit_log WHERE action = 'user.linked' AND system_actor = 'db:hrdb_login' AND actor_id IS NULL")" -ge 11 ] && echo y)")"
run_as hrdb_app $D "BEGIN;" "SELECT hrdb_auth.begin_request(sha256('tok-admin1'::bytea)) IS NOT NULL;" "UPDATE audit_log SET action = 'user.forged';" "COMMIT;"; R8a=$RC
run_as hrdb_app $D "BEGIN;" "SELECT hrdb_auth.begin_request(sha256('tok-admin1'::bytea)) IS NOT NULL;" "TRUNCATE audit_log;" "COMMIT;"
check A8 "even a verified admin cannot change or truncate the audit log" "$(ok "$( [ $R8a -ne 0 ] && [ $RC -ne 0 ] && echo y)")"

# ---- X. Privileges after 0011 --------------------------------------------------------------------------
D=s_id
FX=$(q $D "SELECT string_agg(n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', ', ' ORDER BY 1)
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname IN ('public','hrdb_auth') AND p.prosecdef AND has_function_privilege('hrdb_app', p.oid, 'EXECUTE')")
echo "INFO|definer functions hrdb_app may execute: $FX"
check X1 "hrdb_app: begin_request yes; login_google, identity_mac, record_sign_in_denied no" \
  "$(ok "$(echo "$FX" | grep -q 'hrdb_auth.begin_request' && ! echo "$FX" | grep -q 'login_google\|identity_mac\|record_sign_in_denied' && echo y)")"
FL=$(q $D "SELECT string_agg(n.nspname || '.' || p.proname, ', ' ORDER BY 1) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname IN ('public','hrdb_auth') AND has_function_privilege('hrdb_login', p.oid, 'EXECUTE') AND p.prosecdef")
TL=$(q $D "SELECT count(*) FROM information_schema.role_table_grants WHERE grantee = 'hrdb_login'")
OUT="$FL / tables $TL"
check X2 "hrdb_login: exactly login_google and record_sign_in_denied among the definer functions, and no table privileges" \
  "$(ok "$( [ "$FL" = "hrdb_auth.login_google, hrdb_auth.record_sign_in_denied" ] && [ "$TL" = 0 ] && echo y)")"

# ---- T. Existing DB suites on a clean copy with 0005-0011 ----------------------------------------------
newdb s_suite "${ALL[@]}" "$M0011"
for t in "admin_invariant_0007_test.sql -v mode=applied" "contact_ownership_0005_test.sql -v mode=applied" \
         "session_revocation_0006_test.sql -v mode=applied" "write_policies_applied_test.sql"; do
  set -- $t
  OUT=$(pg -U postgres -d s_suite -f "tests/db/$1" "${@:2}" 2>&1)
  V=$(echo "$OUT" | grep -oE 'VERDICT\|[^ ]*.*' | tail -1)
  [ -n "$V" ] || V="no verdict: $(echo "$OUT" | grep -m1 -E 'ERROR' | cut -c1-200)"
  check "T:$1" "$1 ${*:2} on 0011: $V" "$( { echo "$V" | grep -qE 'VERDICT\|(all|0 of)'; } && echo 0 || echo 1)"
  [ -n "${SHOWFAIL:-}" ] && echo "$OUT" | grep -E 'FAIL|ERROR' | head -20
done
check T9 "the suites left no users or contacts behind" "$(ok "$( [ "$(q s_suite "SELECT count(*) FROM users")$(q s_suite "SELECT count(*) FROM contacts")" = 00 ] && echo y)")"

# ---- T13. The same suites with 0012 (M-1) and 0013 (Q-15) applied too --------------------------------
newdb s_suite13 "${ALL[@]}" "$M0011" "$M0012" "$M0013"
for t in "admin_invariant_0007_test.sql -v mode=applied" "contact_ownership_0005_test.sql -v mode=applied" \
         "session_revocation_0006_test.sql -v mode=applied" "write_policies_applied_test.sql"; do
  set -- $t
  OUT=$(pg -U postgres -d s_suite13 -f "tests/db/$1" "${@:2}" 2>&1)
  V=$(echo "$OUT" | grep -oE 'VERDICT\|[^ ]*.*' | tail -1)
  [ -n "$V" ] || V="no verdict: $(echo "$OUT" | grep -m1 -E 'ERROR' | cut -c1-200)"
  check "T13:$1" "$1 ${*:2} on 0013: $V" "$( { echo "$V" | grep -qE 'VERDICT\|(all|0 of)'; } && echo 0 || echo 1)"
  [ -n "${SHOWFAIL:-}" ] && echo "$OUT" | grep -E 'FAIL|ERROR' | head -20
done
check T13-9 "the suites left no users or contacts behind on 0013" "$(ok "$( [ "$(q s_suite13 "SELECT count(*) FROM users")$(q s_suite13 "SELECT count(*) FROM contacts")" = 00 ] && echo y)")"
FX=$(q s_suite13 "SELECT string_agg(n.nspname || '.' || p.proname, ', ' ORDER BY 1) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname IN ('public','hrdb_auth') AND p.prosecdef AND has_function_privilege('hrdb_app', p.oid, 'EXECUTE')")
FL=$(q s_suite13 "SELECT string_agg(n.nspname || '.' || p.proname, ', ' ORDER BY 1) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname IN ('public','hrdb_auth') AND has_function_privilege('hrdb_login', p.oid, 'EXECUTE') AND p.prosecdef")
OUT="$FX / $FL"
check T13-X "on 0013 hrdb_app may also run contacts_owned_counts (not the trigger function); hrdb_login is unchanged" \
  "$(ok "$(echo "$FX" | grep -q 'public.contacts_owned_counts' && ! echo "$FX" | grep -q 'users_deactivate_owns_no_contacts\|login_google' && [ "$FL" = "hrdb_auth.login_google, hrdb_auth.record_sign_in_denied" ] && echo y)")"

echo "STAGE7|end $(date '+%Y-%m-%d %H:%M:%S')|$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
