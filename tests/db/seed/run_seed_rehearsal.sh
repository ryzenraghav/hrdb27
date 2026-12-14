#!/usr/bin/env bash
# Rehearse the hrdb27 initial user seed, end to end, on a THROWAWAY PostgreSQL cluster. Never
# touches the live server (127.0.0.1 only, never port 5433, a new cluster every run).
#
# The throwaway is built like live hrdb27 (read-only checks of live on 2026-12-12): PostgreSQL 19,
# UTF8, libc locale English_India.1252, logging defaults, and SCRAM password sign-in for every
# connection (random passwords kept only in the run's private PGPASSFILE). Its database is named
# hrdb27 so that the reviewed recovery command can be rehearsed verbatim; the port tells it apart.
# It restores the approved pre-0005/0006 backup of hrdb27, applies 0005, 0006 and 0007, and then:
#   backup verification (scripts/db/verify_backup.sh), seed-role provisioning and its refusals
#   (pg_hba, extra databases, functions), password expiry and the connection limit, the seed runner
#   (db/seed/run_seed.py) with valid and invalid SYNTHETIC inputs (tests/db/seed/make_seed_inputs.py),
#   what the seed role cannot do, RLS for hrdb_app, race-safe removal, both recovery paths, and a
#   scan of the server log for synthetic personal data.
#
# Usage (Git Bash):   bash tests/db/seed/run_seed_rehearsal.sh
# Environment: PGBIN (PostgreSQL 19 bin), PORT (default 5499), VERIFY_PORT (default 5497),
# BACKUP (the approved .dump), WORK (a new or empty folder outside the repository and OneDrive;
# default: a new temporary folder), KEEP=1 to keep the cluster. Exit status 0 only if every check passed.
# LEVEL=0011 (Phase 2, 2026-12-13) rehearses at the level the seed will actually meet: 0008-0011 are
# also applied (each checked against its SHA-256 recorded in db/plans), with the login role hrdb_login
# created first as 0011 requires. From 0011 a hand-set app.user_id is no identity, so A2-A4 read
# through a real session instead (signed in as hrdb_login, read as hrdb_app via begin_request, all in
# ONE transaction that is rolled back: no session, Google link or audit row is left), and A5 checks
# that the hand-set identity sees nothing. Default LEVEL=0007: unchanged.
# LEVEL=0013 (2026-12-14) does everything LEVEL=0011 does and then applies 0012 (M-1) and 0013 (Q-15),
# each checked against its line in db/CHECKSUMS.sha256 (S1c); A7 checks the seed left both rules in
# force and no inactive user owning a contact.

set -u
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
PGBIN=${PGBIN:-"/c/Program Files/PostgreSQL/19/bin"}
PORT=${PORT:-5499}
VERIFY_PORT=${VERIFY_PORT:-5497}
DB=hrdb27
BACKUP=${BACKUP:-/c/Users/Raghav/hrdb27-backups/hrdb27-pre-0005-0006-20261211-143940.dump}
BACKUP_SHA=4a095193db7cdb325751e619b7b2a33ab7c0c0aa77a3de2e18981c1bbfe1d6e1
M0005=db/migrations/20261211_0005_contact_ownership_rules.sql
M0005_SHA=b385a216a6fabf618557f1b8fc662b38cd91090cb33066ebec79f3ff5e1e7d12
M0006=db/migrations/20261211_0006_revoke_sessions_on_deactivation.sql
M0006_SHA=6e7bec7043c3c2e81932b455c92c9a9907d93ff20bceac6ba8fe8b23c8a7217c
M0007=db/migrations/20261212_0007_two_active_admins.sql
LEVEL=${LEVEL:-0007}
# 0008-0011 and their SHA-256 as recorded in db/plans (stage3, stage4, stage6, stage7 and stage8 reports).
LATER="db/migrations/20261213_0008_contact_integrity.sql:c78543f3eed3f66cd28fbc3a7822bc8088b7361667620fd2528f259d73b86513
db/migrations/20261213_0009_audit_and_contact_lifecycle.sql:c9764b80eb7798cb92125e08b56d83f88c12f0be40ce3a23de0ca353141e3c88
db/migrations/20261213_0010_concurrency_and_ownership_guards.sql:e77b2882965482649bea2f280e3f2ab02d321e40e1e2a6c65e16ff37b190224c
db/migrations/20261213_0011_identity_and_integrity_hardening.sql:996459fb4af9cf775898a25a77ced3f1a0d7ae60d02828ca5d33ac1c49d219e4"
# 0012 and 0013 (LEVEL=0013 only): their SHA-256 are taken from db/CHECKSUMS.sha256, where they are pinned.
M0012=db/migrations/20261214_0012_hr_pitch_admin_writes.sql
M0013=db/migrations/20261214_0013_deactivation_requires_handover.sql
WORK=${WORK:-$(mktemp -d)}
unset PGPASSWORD PGOPTIONS PGHOST PGPORT PGUSER PGDATABASE PSQLRC PGSERVICE

PASS=0; FAIL=0
check() {   # check <id> <description> <0 = pass>
  if [ "$3" -eq 0 ]; then PASS=$((PASS + 1)); echo "PASS|$1|$2"; else FAIL=$((FAIL + 1)); echo "FAIL|$1|$2"; fi
}
die() { echo "STOP|$*"; exit 2; }
. "$REPO/tests/db/lib/throwaway_cluster.sh"

# ---- Guards: this script must never reach the live server ----------------------------------
tc_guard
case "$LEVEL" in 0007|0011|0013) ;; *) die "LEVEL must be 0007, 0011 or 0013";; esac
case "$VERIFY_PORT" in ''|*[!0-9]*|5433|"$PORT") die "VERIFY_PORT must be a number other than 5433 and PORT";; esac
TARGET="$DB@$PORT"
IN="$WORK/inputs"

pg() { "$PGBIN/psql" -X -w -h 127.0.0.1 -p "$PORT" -v ON_ERROR_STOP=1 "$@"; }
su() { pg -U postgres -d "$DB" -q "$@"; }
su_ro() { PGOPTIONS='-c default_transaction_read_only=on' pg -U postgres -d "$DB" -At "$@"; }
sha() { sha256sum "$1" | cut -d' ' -f1; }
runner() {  # runner <label> <mode> <teams> <users> [extra args]; sets OUT and RC
  local label=$1 mode=$2 teams=$3 users=$4; shift 4
  OUT=$(python "$REPO/db/seed/run_seed.py" "$mode" --users "$IN/$users" --teams "$IN/$teams" --psql "$PGBIN/psql.exe" \
        --host 127.0.0.1 --port "$PORT" --dbname "$DB" "$@" 2>&1); RC=$?
  printf '%s\n' "$OUT" | sed "s/^/    [$label] /"
}
live() {    # live <label> <teams> <users>: a live run bound to the files' own hashes
  runner "$1" live "$2" "$3" --confirm-target "$TARGET" --confirm-sysid "$SYSID" --users-sha256 "$(sha "$IN/$3")" --teams-sha256 "$(sha "$IN/$2")"
}
snap() {    # row counts plus insert/update/delete counters: proves "nothing was written", even rolled back
  su_ro -c "SELECT (SELECT count(*) FROM users) || ',' || (SELECT count(*) FROM teams) || ',' ||
                   string_agg(relname || ':' || n_tup_ins || '/' || n_tup_upd || '/' || n_tup_del, ',' ORDER BY relname)
            FROM pg_stat_user_tables WHERE schemaname = 'public' AND relname IN ('users', 'teams')"
}
fingerprint() { su_ro -f "$REPO/scripts/db/schema_fingerprint.sql" -f "$REPO/db/evidence/baseline/inventory.sql"; }
fpdiff() { diff "$1" "$2" | grep '^>' | cut -d'|' -f1 | tr -d '> ' | sort | tr '\n' ' '; }
rolelist() { su_ro -c "SELECT string_agg(rolname, ',' ORDER BY rolname) FROM pg_roles WHERE rolname !~ '^pg_'"; }
roster() {  # the stored users as team|role|email|name, sorted bytewise
  su_ro -c "SELECT coalesce(t.name, '') || '|' || u.role || '|' || u.email || '|' || u.name
            FROM users u LEFT JOIN teams t ON t.id = u.team_id" | tr -d '\r' | LC_ALL=C sort
}
# Every synthetic address starts with seedtest (or is a@b@...); names are "Synthetic Member/ED/Admin ...".
nopii() { ! printf '%s' "$1" | grep -iqE 'seedtest|synthetic (member|ed|admin)|gmail\.com|a@b@|example\.com|nul.?name|bad .? name'; }
bg_session() {   # bg_session <role> <seconds>: an open session in the background; waits until it is visible
  pg -U "$1" -d "$DB" -c "SELECT pg_sleep($2)" >/dev/null 2>&1 &
  BG=$!
  for _ in $(seq 1 50); do
    [ "$(su_ro -c "SELECT count(*) FROM pg_stat_activity WHERE usename = '$1' AND query LIKE 'SELECT pg_sleep%'")" -ge 1 ] && return 0
    su_ro -c "SELECT pg_sleep(0.2)" >/dev/null
  done
  return 1
}
end_sessions() { su -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '$1'" >/dev/null; wait "$BG" 2>/dev/null; }
logs_clean() { [ "$(tc_log_hits 'seedtest|synthetic (member|ed|admin)|svce\.ac\.in|gmail\.com')" = 0 ]; }
provision() { pg -U postgres -d "$DB" -v confirm_target="$TARGET" -v confirm_sysid="$SYSID" "$@" -f "$REPO/db/seed/provision_seed_role.sql" 2>&1; }
remove() { pg -U postgres -d "$DB" -v confirm_target="$TARGET" -v confirm_sysid="$SYSID" -f "$REPO/db/seed/remove_seed_role.sql" 2>&1; }
recover() { pg -U postgres -d "$DB" -v confirm_target="$TARGET" -v confirm_sysid="$SYSID" "$@" -f "$REPO/db/seed/recover_initial_seed.sql" 2>&1; }

echo "REHEARSAL|start $(date '+%Y-%m-%d %H:%M:%S')|throwaway $TARGET on 127.0.0.1|work folder $WORK"

# ---- 1. Build the throwaway copy of hrdb27 ------------------------------------------------
cd "$REPO" || die "no repository"
echo "$BACKUP_SHA  $BACKUP" | sha256sum -c --quiet >/dev/null 2>&1 || die "backup missing or not the approved file"
echo "$M0005_SHA  $M0005" | sha256sum -c --quiet || die "0005 is not the reviewed file"
echo "$M0006_SHA  $M0006" | sha256sum -c --quiet || die "0006 is not the reviewed file"
tc_init
trap 'end_sessions hrdb_seed 2>/dev/null; tc_cleanup' EXIT
tc_start
# I2: every live-target script also needs this cluster's system identifier; a copy that answers
# on the same database name and port has a different one.
SYSID=$(PGOPTIONS='-c default_transaction_read_only=on' pg -U postgres -d postgres -At -c "SELECT system_identifier FROM pg_control_system()")
case "$SYSID" in ''|*[!0-9]*) die "could not read the system identifier";; 7716962089085607476) die "this is the live cluster";; esac
su -d postgres -c "CREATE ROLE hrdb_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT" \
   -c "CREATE DATABASE $DB" || die "could not create role/database"
tc_set_password hrdb_app
if [ "$LEVEL" != 0007 ]; then   # 0011 requires the sign-in role to exist before it is applied
  su -d postgres -c "CREATE ROLE hrdb_login LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT CONNECTION LIMIT 5" || die "could not create hrdb_login"
fi
"$PGBIN/pg_restore" -h 127.0.0.1 -p "$PORT" -U postgres -d "$DB" --exit-on-error "$BACKUP" >"$WORK/restore.log" 2>&1 || die "restore failed"
for m in "$M0005" "$M0006" "$M0007"; do
  su --single-transaction -f "$m" >"$WORK/apply-$(basename "$m").log" 2>&1 || die "applying $m failed"
done
M0007_SHA=$(sha "$M0007")
echo "INFO|0007 applied to the throwaway; its SHA-256 is $M0007_SHA"
LOC=$(su_ro -c "SELECT pg_encoding_to_char(encoding) || '|' || datlocprovider::text || '|' || datcollate || '|' || datctype FROM pg_database WHERE datname = current_database()")
AUTH=$(su_ro -c "SELECT string_agg(DISTINCT auth_method, ',') FROM pg_hba_file_rules")
check S0 "throwaway is like live: encoding|provider|collate|ctype = $LOC; pg_hba methods: $AUTH; password sign-in: $(su_ro -c 'SELECT system_user')" \
  "$( { [ "$LOC" = "UTF8|c|English_India.1252|English_India.1252" ] && [ "$AUTH" = "scram-sha-256" ]; } && echo 0 || echo 1)"
fingerprint > "$WORK/fp-0-0007.txt"
DIFFS=$(fpdiff "$REPO/db/evidence/baseline/fingerprint-post-0005-0006.txt" "$WORK/fp-0-0007.txt")
check S1 "throwaway schema equals the live baseline except restore artefacts (roles, constraints) and 0007 (functions, triggers): [ $DIFFS]" \
  "$( { [ "$DIFFS" = "constraints functions roles triggers " ]; } && echo 0 || echo 1)"
if [ "$LEVEL" != 0007 ]; then
  # S1 compares the copy with the live baseline BEFORE 0008-0011 (the baseline predates them); they
  # are then applied from files whose SHA-256 must equal the reviewed values.
  BAD=""
  while IFS=: read -r m want; do
    [ "$(sha "$m")" = "$want" ] || { BAD="$BAD $(basename "$m")"; continue; }
    su --single-transaction -f "$m" >"$WORK/apply-$(basename "$m").log" 2>&1 || die "applying $m failed"
  done <<EOF
$LATER
EOF
  check S1b "0008-0011 applied from the reviewed files (SHA-256 as recorded in db/plans)${BAD:+; differs:$BAD}" "$( { [ -z "$BAD" ] && [ "$(su_ro -c "SELECT to_regprocedure('hrdb_auth.begin_request(bytea)') IS NOT NULL")" = t ]; } && echo 0 || echo 1)"
  [ -z "$BAD" ] || die "a migration file is not the reviewed version"
fi
if [ "$LEVEL" = 0013 ]; then
  BAD=""
  for m in "$M0012" "$M0013"; do
    want=$(grep " \*$m\$" "$REPO/db/CHECKSUMS.sha256" | cut -c1-64)
    { [ -n "$want" ] && [ "$(sha "$m")" = "$want" ]; } || { BAD="$BAD $(basename "$m")"; continue; }
    su --single-transaction -f "$m" >"$WORK/apply-$(basename "$m").log" 2>&1 || die "applying $m failed"
  done
  check S1c "0012 and 0013 applied from the files pinned in db/CHECKSUMS.sha256${BAD:+; differs:$BAD}" \
    "$( { [ -z "$BAD" ] && [ "$(su_ro -c "SELECT to_regprocedure('public.users_deactivate_owns_no_contacts()') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'hr_pitch' AND cmd <> 'SELECT' AND coalesce(qual, '') || coalesce(with_check, '') LIKE '%''ed''::%')")" = t ]; } && echo 0 || echo 1)"
  [ -z "$BAD" ] || die "a migration file is not the pinned version"
fi
fingerprint > "$WORK/fp-0-restored.txt"
check S2 "throwaway copy starts empty (0 users, 0 teams)" "$( { [ "$(su_ro -c 'SELECT count(*) FROM users') $(su_ro -c 'SELECT count(*) FROM teams')" = "0 0" ]; } && echo 0 || echo 1)"
ROLES0=$(rolelist)
python "$REPO/tests/db/seed/make_seed_inputs.py" "$IN" || die "could not generate synthetic inputs"

# ---- 2. Pre-seed backup, verified completely (M1) -------------------------------------------
"$PGBIN/pg_dump" -h 127.0.0.1 -p "$PORT" -U postgres -Fc -f "$WORK/pre_seed.dump" "$DB" || die "pg_dump failed"
( cd "$WORK" && sha256sum pre_seed.dump > pre_seed.dump.sha256 )
su_ro -f "$REPO/scripts/db/schema_fingerprint.sql" -f "$REPO/db/evidence/baseline/inventory.sql" -f "$REPO/scripts/db/data_digest.sql" > "$WORK/pre_seed.expect"
OUT=$(BACKUP="$WORK/pre_seed.dump" EXPECT="$WORK/pre_seed.expect" PORT=$VERIFY_PORT WORK="$WORK/verify" bash "$REPO/scripts/db/verify_backup.sh" 2>&1); RC=$?
printf '%s\n' "$OUT" | sed 's/^/    [verify] /'
check B1 "backup verification: SHA-256, every data block read, restored into a second throwaway, fingerprints compared" \
  "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'VERIFY|OK'; } && echo 0 || echo 1)"
cp "$WORK/pre_seed.dump" "$WORK/tampered.dump"; printf 'x' | dd of="$WORK/tampered.dump" bs=1 seek=2000 conv=notrunc 2>/dev/null
cp "$WORK/pre_seed.dump.sha256" "$WORK/tampered.dump.sha256"
OUT=$(BACKUP="$WORK/tampered.dump" EXPECT="$WORK/pre_seed.expect" PORT=$VERIFY_PORT WORK="$WORK/verify2" bash "$REPO/scripts/db/verify_backup.sh" 2>&1); RC=$?
check B2 "backup verification refuses a changed file (SHA-256 differs)" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'SHA-256 of the backup differs'; } && echo 0 || echo 1)"
SIZE=$(stat -c %s "$WORK/pre_seed.dump"); head -c $((SIZE - 64)) "$WORK/pre_seed.dump" > "$WORK/truncated.dump"
( cd "$WORK" && sha256sum truncated.dump > truncated.dump.sha256 )
OUT=$(BACKUP="$WORK/truncated.dump" EXPECT="$WORK/pre_seed.expect" PORT=$VERIFY_PORT WORK="$WORK/verify3" bash "$REPO/scripts/db/verify_backup.sh" 2>&1); RC=$?
check B3 "backup verification refuses a truncated archive whose own SHA-256 matches (data blocks unreadable): $(echo "$OUT" | grep STOP)" \
  "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -qE 'cannot read|restore into the throwaway failed'; } && echo 0 || echo 1)"
check B4 "pg_restore -l alone does NOT detect the truncation (why the full read is needed)" \
  "$( { "$PGBIN/pg_restore" -l "$WORK/truncated.dump" >/dev/null 2>&1; } && echo 0 || echo 1)"

# ---- 3. Seed role: provisioning and its refusals ---------------------------------------------
pg -U hrdb_seed -d "$DB" -c "SELECT 1" >/dev/null 2>&1; RC=$?
check P0 "before provisioning, hrdb_seed cannot log in" "$( { [ $RC -ne 0 ]; } && echo 0 || echo 1)"
OUT=$(pg -U postgres -d "$DB" -f "$REPO/db/seed/provision_seed_role.sql" 2>&1)
check P1 "provisioning refuses without confirm_target" "$( { echo "$OUT" | grep -q 'SEEDROLE|REFUSED|give -v confirm_target'; } && echo 0 || echo 1)"
OUT=$(pg -U postgres -d "$DB" -v confirm_target="hrdb27@5433" -v confirm_sysid="$SYSID" -f "$REPO/db/seed/provision_seed_role.sql" 2>&1)
check P2 "provisioning refuses a confirm_target naming another server (hrdb27@5433)" "$( { echo "$OUT" | grep -q 'SEEDROLE|REFUSED'; } && echo 0 || echo 1)"
OUT=$(pg -U postgres -d "$DB" -v confirm_target="$TARGET" -v confirm_sysid=7716962089085607476 -f "$REPO/db/seed/provision_seed_role.sql" 2>&1)
check P2b "provisioning refuses the right name and port with another cluster's system identifier" "$( { echo "$OUT" | grep -q 'SEEDROLE|REFUSED|give -v confirm_target' && [ "$(rolelist | grep -c hrdb_seed)" = 0 ]; } && echo 0 || echo 1)"
# A pg_hba.conf rule that would let hrdb_seed in without a password (VALID UNTIL would not apply).
HBA="$WORK/data/pg_hba.conf"; cp "$HBA" "$WORK/pg_hba.orig"
{ echo "host all hrdb_seed 127.0.0.1/32 trust"; cat "$WORK/pg_hba.orig"; } > "$HBA"; su -c "SELECT pg_reload_conf()" >/dev/null
OUT=$(provision)
check P3 "provisioning refuses when a pg_hba.conf rule could admit hrdb_seed with trust: $(echo "$OUT" | grep -o 'line [0-9]*: trust')" \
  "$( { echo "$OUT" | grep -q 'could let hrdb_seed sign in without SCRAM'; } && echo 0 || echo 1)"
{ echo "host all all 10.0.0.0/8 md5"; cat "$WORK/pg_hba.orig"; } > "$HBA"; su -c "SELECT pg_reload_conf()" >/dev/null
OUT=$(provision)
check P4 "provisioning refuses an 'all users' rule with md5" "$( { echo "$OUT" | grep -q 'line 1: md5'; } && echo 0 || echo 1)"
cp "$WORK/pg_hba.orig" "$HBA"; su -c "SELECT pg_reload_conf()" >/dev/null
check P5 "the refused runs created no role" "$( { [ "$(rolelist)" = "$ROLES0" ]; } && echo 0 || echo 1)"
su -d postgres -c "CREATE DATABASE hrdb_extra_db"
OUT=$(provision)
check P6 "provisioning refuses when hrdb_seed could connect to an unexpected database" "$( { echo "$OUT" | grep -q 'unexpected database(s): hrdb_extra_db'; } && echo 0 || echo 1)"
su -d postgres -c "DROP DATABASE hrdb_extra_db"
su -c "CREATE FUNCTION public.rehearsal_definer() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'"
OUT=$(provision)
check P7 "provisioning refuses when hrdb_seed could execute an unexpected SECURITY DEFINER function" "$( { echo "$OUT" | grep -q 'unexpected function(s): public.rehearsal_definer()'; } && echo 0 || echo 1)"
su -c "DROP FUNCTION public.rehearsal_definer()"
check P8 "after the refusals the database is as before (fingerprint unchanged)" "$( { [ -z "$(fingerprint | diff - "$WORK/fp-0-restored.txt")" ]; } && echo 0 || echo 1)"
OUT=$(provision); RC=$?
echo "$OUT" | sed 's/^/    [provision] /'
check P9 "provisioning creates hrdb_seed; its post-check (attributes, privileges, pg_hba, reach) passes" \
  "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'SEEDROLE|CREATED'; } && echo 0 || echo 1)"
check P10 "provisioning reports the residual reach through PUBLIC: $(echo "$OUT" | grep -o 'connectable through PUBLIC: .*')" \
  "$( { echo "$OUT" | grep -q 'connectable through PUBLIC: postgres, template1'; } && echo 0 || echo 1)"
OUT=$(provision)
check P11 "provisioning refuses to run twice" "$( { echo "$OUT" | grep -q 'already exists'; } && echo 0 || echo 1)"
fingerprint > "$WORK/fp-1-provisioned.txt"
CH=$(fpdiff "$WORK/fp-0-restored.txt" "$WORK/fp-1-provisioned.txt")
check P12 "provisioning changed only the grant lines of the fingerprint: [ $CH]" \
  "$( { [ "$CH" = "column_acl schema_acl tables_owner_rls_acl " ]; } && echo 0 || echo 1)"
tc_set_password hrdb_seed

# ---- 4. Password sign-in, expiry and the connection limit (M3) -------------------------------
WHO=$(pg -U hrdb_seed -d "$DB" -At -c "SELECT system_user" 2>/dev/null)
check M1 "hrdb_seed signs in with its password over SCRAM ($WHO)" "$( { [ "$WHO" = "scram-sha-256:hrdb_seed" ]; } && echo 0 || echo 1)"
VU=$(su_ro -c "SELECT round(extract(epoch FROM rolvaliduntil - now()) / 60) FROM pg_roles WHERE rolname = 'hrdb_seed'")
check M2 "VALID UNTIL is about 2 hours ahead ($VU minutes)" "$( { [ "$VU" -ge 110 ] && [ "$VU" -le 121 ]; } && echo 0 || echo 1)"
su -c "ALTER ROLE hrdb_seed VALID UNTIL '2000-01-01'"
OUT=$(pg -U hrdb_seed -d "$DB" -c "SELECT 1" 2>&1); RC=$?
check M3 "after VALID UNTIL passes, the correct password no longer signs in" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'password authentication failed'; } && echo 0 || echo 1)"
su -c "DO \$\$ BEGIN EXECUTE format('ALTER ROLE hrdb_seed VALID UNTIL %L', (now() + interval '2 hours')::text); END \$\$"
bg_session hrdb_seed 60 || die "background session did not start"
OUT=$(pg -U hrdb_seed -d "$DB" -c "SELECT 1" 2>&1); RC=$?
check M4 "CONNECTION LIMIT 1: a second session is refused while one is open" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'too many connections for role'; } && echo 0 || echo 1)"
end_sessions hrdb_seed

# ---- 5. Refusals before anything is read ----------------------------------------------------
BASE=$(snap)
direct() { pg -U "$1" -d "$DB" -v teams_file="$IN/teams.txt" -v users_file="$IN/valid.csv" "${@:2}" -f "$REPO/db/seed/seed_initial_users.psql" 2>&1; }
OUT=$(direct hrdb_app -v prevalidated=yes -v users_sha256="$(sha "$IN/valid.csv")" -v teams_sha256="$(sha "$IN/teams.txt")")
check R1 "refuses to run as hrdb_app" "$( { echo "$OUT" | grep -q 'SEED|REFUSED|connect as the temporary seed role'; } && echo 0 || echo 1)"
OUT=$(direct postgres -v prevalidated=yes -v users_sha256="$(sha "$IN/valid.csv")" -v teams_sha256="$(sha "$IN/teams.txt")")
check R2 "refuses to run as postgres (superuser)" "$( { echo "$OUT" | grep -q 'SEED|REFUSED|connect as the temporary seed role'; } && echo 0 || echo 1)"
OUT=$(direct hrdb_seed)
check R3 "refuses to run without the runner (no prevalidation)" "$( { echo "$OUT" | grep -q 'SEED|REFUSED|run the seed through db/seed/run_seed.py'; } && echo 0 || echo 1)"
OUT=$(direct hrdb_seed -v prevalidated=yes -v users_sha256="$(sha "$IN/valid.csv")" -v teams_sha256="$(sha "$IN/teams.txt")" -v dry_run=false)
check R4 "a live run without confirm_target is refused" "$( { echo "$OUT" | grep -q 'SEED|REFUSED|a live run needs'; } && echo 0 || echo 1)"
runner R5 live teams.txt valid.csv --confirm-target "$TARGET"
check R5 "the runner refuses a live run without the dry run's hashes" "$( { [ $RC -eq 2 ] && echo "$OUT" | grep -q 'needs --users-sha256'; } && echo 0 || echo 1)"
runner R6 live teams.txt valid.csv --confirm-target "$TARGET" --users-sha256 "$(sha "$IN/valid_crlf.csv")" --teams-sha256 "$(sha "$IN/teams.txt")"
check R6 "the runner refuses a live run when a file differs from the dry run (SHA-256)" "$( { [ $RC -eq 2 ] && echo "$OUT" | grep -q 'changed since the dry run'; } && echo 0 || echo 1)"
runner R7 live teams.txt valid.csv --confirm-target "hrdb27@5433" --confirm-sysid "$SYSID" --users-sha256 "$(sha "$IN/valid.csv")" --teams-sha256 "$(sha "$IN/teams.txt")"
check R7 "a live run naming another server is refused by the database script" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'SEED|REFUSED|a live run needs'; } && echo 0 || echo 1)"
runner R7b live teams.txt valid.csv --confirm-target "$TARGET" --confirm-sysid 7716962089085607476 --users-sha256 "$(sha "$IN/valid.csv")" --teams-sha256 "$(sha "$IN/teams.txt")"
check R7b "a live run with another cluster's system identifier is refused by the database script" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'SEED|REFUSED|a live run needs'; } && echo 0 || echo 1)"
runner R7c live teams.txt valid.csv --confirm-target "$TARGET" --users-sha256 "$(sha "$IN/valid.csv")" --teams-sha256 "$(sha "$IN/teams.txt")"
check R7c "the runner refuses a live run without --confirm-sysid" "$( { [ $RC -eq 2 ] && echo "$OUT" | grep -q 'confirm-sysid'; } && echo 0 || echo 1)"
runner R8 live teams.txt valid.csv
check R8 "the runner refuses a live run without --confirm-target" "$( { [ $RC -eq 2 ]; } && echo 0 || echo 1)"
check R9 "the refusals wrote nothing" "$( { [ "$(snap)" = "$BASE" ]; } && echo 0 || echo 1)"

# ---- 6. Dry runs of valid input -------------------------------------------------------------
runner D1 dry-run teams.txt valid.csv
check D1 "dry run of valid input (BOM, LF, quoted comma and quote, Tamil, NBSP, + in email) reports VALID and its hashes" \
  "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'SEED|DRY RUN|VALID' && echo "$OUT" | grep -q "SEED|INPUTS|users sha256 $(sha "$IN/valid.csv")"; } && echo 0 || echo 1)"
runner D2 dry-run teams_crlf.txt valid_crlf.csv
check D2 "dry run of the same input with CRLF line endings reports VALID" "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'SEED|DRY RUN|VALID'; } && echo 0 || echo 1)"
check D3 "the dry runs wrote nothing (counts and insert/update/delete counters unchanged)" "$( { [ "$(snap)" = "$BASE" ]; } && echo 0 || echo 1)"

# ---- 7. Invalid input, run LIVE with matching hashes: every one must fail and write nothing ---
PII_OK=0; PII_N=0
bad() {   # bad <id> <teams> <users> <expected text> <description>
  live "$1" "$2" "$3"
  check "$1" "$5: rejected" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -qF -- "$4"; } && echo 0 || echo 1)"
  check "$1w" "$5: nothing written" "$( { [ "$(snap)" = "$BASE" ]; } && echo 0 || echo 1)"
  PII_N=$((PII_N + 1)); nopii "$OUT" || { PII_OK=1; echo "    PII in the output of $1"; }
}
pre() {   # pre <id> <teams> <users> <expected text> <description>: rejected before psql runs
  bad "$@"
  check "$1p" "$5: stopped by run_seed.py before PostgreSQL" "$( { [ $RC -eq 2 ] && echo "$OUT" | grep -q 'PREVALIDATE|INVALID' && ! echo "$OUT" | grep -q 'SEED|'; } && echo 0 || echo 1)"
}
bad V1  teams.txt dup_email.csv        "row 6|email repeats row 5"                  "duplicate email (differs only in case and spaces)"
bad V2  teams.txt bad_domain.csv       "ending exactly in @svce.ac.in"              "another domain"
bad V2b teams.txt domain_suffix.csv    "ending exactly in @svce.ac.in"              "@svce.ac.in followed by more text"
bad V2c teams.txt email_non_ascii.csv  "ending exactly in @svce.ac.in"              "non-ASCII letter in an email"
bad V2d teams.txt email_space.csv      "ending exactly in @svce.ac.in"              "space inside an email"
bad V2e teams.txt email_two_at.csv     "ending exactly in @svce.ac.in"              "two @ signs"
bad V3  teams.txt unknown_team.csv     "team is not on the team list"               "unknown team"
bad V4  teams.txt dup_ed.csv           "team list line 1 has 2 ED(s)"               "duplicate ED in one team"
bad V4b teams.txt dup_ed.csv           "team list line 2 has 0 ED(s)"               "the team left without an ED is reported too"
bad V5  teams.txt fifteen_members.csv  "team list line 1 has 15 member(s)"          "15 members in a team"
bad V5b teams.txt fifteen_members.csv  "exactly 92 users (found 93)"                "the total is reported too"
bad V6  teams.txt admin_with_team.csv  "an admin must have an empty team"           "admin with a team"
bad V7  teams.txt missing_name.csv     "name is missing"                            "missing name"
bad V8  teams.txt long_name.csv        "name longer than 150 characters"            "name over 150 characters"
bad V9  teams.txt bad_role.csv         "role must be member, ed or admin"           "unknown role"
bad V10 teams.txt three_admins.csv     "expected exactly 2 admins (found 3)"        "three admins"
bad V11 teams.txt zero_width_name.csv  "name contains a control, zero-width"        "zero-width space in a name"
bad V12 teams.txt bidi_name.csv        "name contains a control, zero-width"        "bidirectional override in a name"
bad V13 teams.txt tab_name.csv         "name contains a control, zero-width"        "tab in a name"
bad V14 teams.txt soft_hyphen_name.csv "name contains a control, zero-width"        "soft hyphen in a name"
bad V15 teams.txt zero_width_team.csv  "team contains a control, zero-width"        "zero-width space in a user's team"
bad V16 teams_bidi.txt valid.csv       "team list line 6 contains a control"        "bidirectional override in the team list"
bad V17 teams_five.txt valid.csv       "exactly 6 teams (found 5)"                  "team list with 5 teams"
bad V18 teams_dup_case.txt valid.csv   "team list line 6 repeats line 1"            "team names equal ignoring case"
bad V19 teams_long.txt valid.csv       "longer than 100 characters"                 "team name over 100 characters"
pre W1  teams.txt bad_header.csv       "header must be email,name,role,team"        "wrong header"
pre W2  teams.txt empty.csv            "the file is empty"                          "empty users file"
pre W3  teams.txt malformed_fields.csv "line 11: 5 field(s), expected 4"            "a row with 5 fields"
pre W4  teams.txt malformed_three_fields.csv "line 13: 3 field(s), expected 4"      "a row with 3 fields"
pre W5  teams.txt malformed_blank_line.csv "line 21: blank line"                    "blank line in the middle"
pre W6  teams.txt trailing_blank_line.csv "line 94: blank line"                     "blank line at the end"
pre W7  teams.txt invalid_utf8.csv     "line 6: not valid UTF-8"                    "invalid UTF-8"
pre W8  teams.txt quoted_newline.csv   "fields may not span lines"                  "quoted field spanning two lines"
pre W9  teams.txt mixed_endings.csv    "mixed line endings"                         "LF and CRLF mixed"
pre W10 teams.txt bare_cr.csv          "carriage return without line feed"          "bare carriage return"
pre W11 teams.txt bom_inside.csv       "byte order mark inside the file"            "BOM after the start"
pre W12 teams.txt backslash_dot.csv    'consisting of \. is not allowed'            "a \\. line"
pre W13 teams.txt stray_quote.csv      "double quote inside a field"                "stray quote"
pre W14 teams.txt text_after_quote.csv "text follows a closing quote"               "text after a closing quote"
pre W15 teams.txt nul_byte.csv         "contains a NUL character"                   "NUL byte"
pre W16 teams_blank_line.txt valid.csv "team list line 4: blank line"               "blank line in the team list"
check V20 "no output of the $PII_N invalid runs printed an email address or a name" "$PII_OK"

# ---- 8. Live run of valid input -------------------------------------------------------------
live L1 teams.txt valid.csv
check L1 "live run of valid input commits" "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'SEED|COMMITTED'; } && echo 0 || echo 1)"
roster > "$WORK/actual_roster.txt"; LC_ALL=C sort "$IN/expected_roster.txt" > "$WORK/expected_roster.sorted.txt"
check L2 "the 92 stored users equal the expected roster byte for byte (Tamil, quoted comma and quote, NBSP folded, + email)" \
  "$( { diff -q "$WORK/expected_roster.sorted.txt" "$WORK/actual_roster.txt" && [ "$(wc -l < "$WORK/actual_roster.txt")" -eq 92 ]; } && echo 0 || echo 1)"
REL=$(su_ro -F '|' -c "SELECT
  (SELECT count(*) FROM users), (SELECT count(*) FROM teams),
  (SELECT count(*) FROM users WHERE role = 'admin' AND team_id IS NULL AND is_active),
  (SELECT count(*) FROM teams t JOIN users u ON u.id = t.ed_id WHERE u.role = 'ed' AND u.is_active AND u.team_id = t.id),
  (SELECT count(*) FROM users WHERE role = 'ed'),
  (SELECT count(*) FROM (SELECT team_id FROM users WHERE role = 'member' AND is_active GROUP BY team_id HAVING count(*) = 14) x),
  (SELECT count(*) FROM users WHERE role = 'member'),
  (SELECT count(*) FROM users WHERE google_sub IS NOT NULL),
  (SELECT count(*) FROM users WHERE email !~ '^[a-z0-9._%+-]+@svce\.ac\.in\$')")
check L3 "counts: users|teams|admins|teams with their ED|EDs|teams with 14 members|members|google links|bad emails = $REL" \
  "$( { [ "$REL" = "92|6|2|6|6|6|84|0|0" ]; } && echo 0 || echo 1)"
fingerprint > "$WORK/fp-2-seeded.txt"
CH=$(diff "$WORK/fp-1-provisioned.txt" "$WORK/fp-2-seeded.txt" | grep '^>' | tr -d '> ' | tr '\n' ' ')
check L4 "seeding changed only the data lines of the fingerprint: [ $CH]" "$( { [ "$CH" = "rows|92,6,0,0,0,0 " ]; } && echo 0 || echo 1)"
AFTER=$(snap)
live L5 teams.txt valid.csv
check L5 "a second live run is refused because the database is no longer empty" \
  "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'database already has 92 user(s) and 6 team(s)'; } && echo 0 || echo 1)"
check L6 "the refused second run wrote nothing" "$( { [ "$(snap)" = "$AFTER" ]; } && echo 0 || echo 1)"

# ---- 9. What the seed role cannot do --------------------------------------------------------
deny() {   # deny <id> <database> <sql> <description>
  OUT=$(pg -U hrdb_seed -d "$2" -c "BEGIN" -c "$3" -c "ROLLBACK" 2>&1)
  check "$1" "seed role refused: $4" "$( { echo "$OUT" | grep -qE 'ERROR:  (permission denied|must be owner|must be superuser)'; } && echo 0 || echo 1)"
}
deny X1  "$DB" "UPDATE public.users SET google_sub = 'x'" "link a Google identity"
deny X2  "$DB" "UPDATE public.users SET is_active = false" "deactivate users"
deny X3  "$DB" "UPDATE public.users SET role = 'admin'" "change roles"
deny X4  "$DB" "UPDATE public.teams SET ed_id = ed_id" "change a team's ED"
deny X5  "$DB" "DELETE FROM public.users" "delete users"
deny X6  "$DB" "TRUNCATE public.teams" "truncate"
deny X7  "$DB" "SELECT count(*) FROM public.contacts" "read contacts"
deny X8  "$DB" "SELECT count(*) FROM public.status_history" "read status history"
deny X9  "$DB" "SELECT count(*) FROM public.uploads" "read uploads"
deny X10 "$DB" "SELECT count(*) FROM public.hr_pitch" "read the HR pitch"
deny X11 "$DB" "SELECT count(*) FROM hrdb_auth.sessions" "read sessions"
deny X12 "$DB" "SELECT public.current_app_user_id()" "call the app identity functions"
deny X13 "$DB" "CREATE TABLE public.x (i int)" "create objects in public"
deny X14 "$DB" "ALTER TABLE public.users DISABLE TRIGGER trg_users_two_active_admins_ins" "disable the admin-rule triggers"
deny X15 "$DB" "SET session_replication_role = replica" "switch triggers off for its session"
deny X16 postgres "CREATE TABLE public.x (i int)" "create objects in the postgres database"
su -d postgres -c "CREATE DATABASE hrdb_private_db" -c "REVOKE CONNECT ON DATABASE hrdb_private_db FROM PUBLIC"
OUT=$(pg -U hrdb_seed -d hrdb_private_db -c "SELECT 1" 2>&1)
check X17 "seed role cannot connect to a database without PUBLIC CONNECT" "$( { echo "$OUT" | grep -q 'permission denied for database'; } && echo 0 || echo 1)"
su -d postgres -c "DROP DATABASE hrdb_private_db"
check X18 "the denied attempts wrote nothing" "$( { [ "$(snap)" = "$AFTER" ]; } && echo 0 || echo 1)"

# ---- 10. RLS for hrdb_app is unchanged and works on the seeded data -------------------------
ADMIN=$(su_ro -c "SELECT id FROM users WHERE email = 'seedtest.admin1@svce.ac.in'")
ED1=$(su_ro -c "SELECT id FROM users WHERE email = 'seedtest.t1.ed@svce.ac.in'")
MEM=$(su_ro -c "SELECT id FROM users WHERE email = 'seedtest.t1.m01@svce.ac.in'")
see() { PGOPTIONS='-c default_transaction_read_only=on' pg -U hrdb_app -d "$DB" -At \
        -c "SELECT set_config('app.user_id', '$1', false)" -c "SELECT (SELECT count(*) FROM public.users) || '/' || (SELECT count(*) FROM public.teams)" | tail -1; }
check A1 "as hrdb_app with no identity: sees 0 users / 0 teams" "$( { [ "$(see '')" = "0/0" ]; } && echo 0 || echo 1)"
if [ "$LEVEL" = 0007 ]; then
check A2 "as hrdb_app acting for an admin: sees 92 / 6" "$( { [ "$(see "$ADMIN")" = "92/6" ]; } && echo 0 || echo 1)"
check A3 "as hrdb_app acting for an ED: sees their team only, 15 users / 1 team" "$( { [ "$(see "$ED1")" = "15/1" ]; } && echo 0 || echo 1)"
check A4 "as hrdb_app acting for a member: sees themselves only, 1 / 1" "$( { [ "$(see "$MEM")" = "1/1" ]; } && echo 0 || echo 1)"
else
# 0011: the identity must come from a real session. One transaction, always rolled back: sign in as
# hrdb_login (login_google, the backend's sign-in path), then read as hrdb_app with a non-superuser
# session_user, so current_app_user_id() accepts only the identity begin_request verified.
see_verified() {   # see_verified <user id> <email>  ->  "login=ok|<users>/<teams>|"
  local h; h=$(python -c "import os; print(os.urandom(32).hex())")
  pg -U postgres -d "$DB" -At -q 2>&1 <<SQL | tr -d '\r' | tr '\n' '|'
BEGIN;
SET LOCAL SESSION AUTHORIZATION hrdb_login;
SELECT 'login=' || outcome FROM hrdb_auth.login_google('rehearsal-$1', '$2', decode('$h', 'hex'), interval '12 hours', interval '2 hours', 'seed-rehearsal', '127.0.0.1');
SET LOCAL SESSION AUTHORIZATION hrdb_app;
SELECT CASE WHEN session_user = 'hrdb_app' AND hrdb_auth.begin_request(decode('$h', 'hex')) = '$1'::uuid AND public.current_app_user_id() = '$1'::uuid
            THEN (SELECT count(*) FROM public.users) || '/' || (SELECT count(*) FROM public.teams) ELSE 'identity not verified' END;
ROLLBACK;
SQL
}
EMAIL_ADMIN=seedtest.admin1@svce.ac.in; EMAIL_ED1=seedtest.t1.ed@svce.ac.in; EMAIL_MEM=seedtest.t1.m01@svce.ac.in
check A2 "as hrdb_app with an admin's verified session (rolled back): sees 92 / 6" "$( { [ "$(see_verified "$ADMIN" "$EMAIL_ADMIN")" = "login=ok|92/6|" ]; } && echo 0 || echo 1)"
check A3 "as hrdb_app with an ED's verified session (rolled back): sees their team only, 15 users / 1 team" "$( { [ "$(see_verified "$ED1" "$EMAIL_ED1")" = "login=ok|15/1|" ]; } && echo 0 || echo 1)"
check A4 "as hrdb_app with a member's verified session (rolled back): sees themselves only, 1 / 1" "$( { [ "$(see_verified "$MEM" "$EMAIL_MEM")" = "login=ok|1/1|" ]; } && echo 0 || echo 1)"
check A5 "0011: a hand-set app.user_id is no identity: acting for the admin without a session sees 0 / 0" "$( { [ "$(see "$ADMIN")" = "0/0" ]; } && echo 0 || echo 1)"
[ "$LEVEL" = 0013 ] && check A7 "0013: after the seed both rules are in force (trigger enabled, pitch writes Admin-only) and no inactive user owns a contact" \
  "$( { [ "$(su_ro -c "SELECT (SELECT count(*) FROM pg_trigger WHERE tgname = 'trg_users_deactivate_owns_no_contacts' AND tgenabled = 'O') || '/' || (SELECT count(*) FROM public.users u JOIN public.contacts c ON c.owner_id = u.id WHERE NOT u.is_active) || '/' || (SELECT count(*) FROM pg_policies WHERE tablename = 'hr_pitch' AND cmd <> 'SELECT' AND coalesce(qual, '') || coalesce(with_check, '') LIKE '%''ed''::%')")" = "1/0/0" ]; } && echo 0 || echo 1)"
check A6 "the verified reads left nothing: no session, no Google link, no audit row" \
  "$( { [ "$(su_ro -c "SELECT (SELECT count(*) FROM hrdb_auth.sessions) || '/' || (SELECT count(*) FROM public.users WHERE google_sub IS NOT NULL) || '/' || (SELECT count(*) FROM public.audit_log WHERE action LIKE 'user.linked')")" = "0/0/0" ]; } && echo 0 || echo 1)"
fi

# ---- 11. Recovery refuses while the seed role exists ----------------------------------------
OUT=$(recover)
check C1 "recovery check refuses while hrdb_seed still exists" "$( { echo "$OUT" | grep -q 'hrdb_seed still exists'; } && echo 0 || echo 1)"

# ---- 12. Race-safe removal of the seed role (L3) --------------------------------------------
bg_session hrdb_seed 120 || die "background session did not start"
OUT=$(remove); RC=$?
echo "$OUT" | sed 's/^/    [remove, session open] /'
check Z1 "removal with an open hrdb_seed session: NOLOGIN is committed first, then it refuses" \
  "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'SEEDROLE|NOLOGIN' && echo "$OUT" | grep -q 'still has 1 open session'; } && echo 0 || echo 1)"
check Z2 "the role still exists, cannot log in, and keeps its grants until the session ends" \
  "$( { [ "$(su_ro -c "SELECT rolcanlogin FROM pg_roles WHERE rolname = 'hrdb_seed'")" = f ]; } && echo 0 || echo 1)"
OUT=$(pg -U hrdb_seed -d "$DB" -c "SELECT 1" 2>&1)
check Z3 "no new hrdb_seed session can start" "$( { echo "$OUT" | grep -q 'is not permitted to log in'; } && echo 0 || echo 1)"
end_sessions hrdb_seed
OUT=$(remove); RC=$?
echo "$OUT" | sed 's/^/    [remove] /'
check Z4 "after the session ends, removal drops hrdb_seed" "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'SEEDROLE|REMOVED'; } && echo 0 || echo 1)"
tc_forget_password hrdb_seed   # as the plan's clean-up step does with the real password file
fingerprint > "$WORK/fp-3-removed.txt"
CH=$(diff "$WORK/fp-0-restored.txt" "$WORK/fp-3-removed.txt" | grep '^>' | tr -d '> ' | tr '\n' ' ')
check Z5 "after removal, the only fingerprint change since before provisioning is the data: [ $CH]" "$( { [ "$CH" = "rows|92,6,0,0,0,0 " ]; } && echo 0 || echo 1)"
check Z6 "the cluster's roles are exactly those before provisioning: [$(rolelist)]" "$( { [ "$(rolelist)" = "$ROLES0" ]; } && echo 0 || echo 1)"
OUT=$(remove)
check Z7 "running the removal again reports nothing to do" "$( { echo "$OUT" | grep -q 'NOTHING TO DO'; } && echo 0 || echo 1)"

# ---- 13. Recovery: refusals (M2) ------------------------------------------------------------
OUT=$(pg -U postgres -d "$DB" -f "$REPO/db/seed/recover_initial_seed.sql" 2>&1)
check C2 "recovery refuses without confirm_target" "$( { echo "$OUT" | grep -q 'RECOVER|REFUSED|give -v confirm_target'; } && echo 0 || echo 1)"
OUT=$(recover -v confirm_target=hrdb27@5433)
check C3 "recovery refuses a confirm_target naming another server" "$( { echo "$OUT" | grep -q 'RECOVER|REFUSED|give -v confirm_target'; } && echo 0 || echo 1)"
OUT=$(recover -v confirm_sysid=7716962089085607476 -v mode=delete)
check C3b "recovery refuses another cluster's system identifier" "$( { echo "$OUT" | grep -q 'RECOVER|REFUSED|give -v confirm_target'; } && echo 0 || echo 1)"
OUT=$(pg -U hrdb_app -d "$DB" -v confirm_target="$TARGET" -v confirm_sysid="$SYSID" -v mode=delete -f "$REPO/db/seed/recover_initial_seed.sql" 2>&1)
check C4 "recovery refuses a non-superuser (hrdb_app)" "$( { echo "$OUT" | grep -q 'run as the cluster superuser'; } && echo 0 || echo 1)"
bg_session hrdb_app 60 || die "background session did not start"
OUT=$(recover -v mode=delete)
# A refusal must print its own reason after RECOVER|REFUSED| (Stage 6: a malformed-array error is not a refusal).
refused_for() { echo "$OUT" | grep -q "RECOVER|REFUSED|.*$1" && ! echo "$OUT" | grep -q 'malformed array literal'; }
check C5 "recovery refuses while another session is connected (backend running)" "$( { refused_for 'other sessions are connected'; } && echo 0 || echo 1)"
end_sessions hrdb_app
refuse_with() {   # refuse_with <id> <setup sql> <undo sql> <expected text> <description>
  su -c "SET session_replication_role = replica" -c "$2"
  OUT=$(recover -v mode=delete)
  su -c "SET session_replication_role = replica" -c "$3"
  check "$1" "recovery refuses when $5" "$( { refused_for "$4"; } && echo 0 || echo 1)"
}
refuse_with C6 "INSERT INTO public.contacts (id, owner_id, hr_name, company, phone) VALUES ('cccccccc-0000-4000-8000-000000000001', '$MEM', 'R', 'R', '9000000001')" \
  "DELETE FROM public.contacts WHERE id = 'cccccccc-0000-4000-8000-000000000001'" "contacts exist" "contacts exist"
refuse_with C7 "INSERT INTO hrdb_auth.sessions (token_hash, user_id, expires_at, idle_timeout) VALUES (decode(repeat('00', 32), 'hex'), '$MEM', now() + interval '1 hour', interval '1 hour')" \
  "DELETE FROM hrdb_auth.sessions" "sign-in sessions exist" "sign-in sessions exist"
refuse_with C8 "INSERT INTO public.uploads (id, uploaded_by, file_name) VALUES ('cccccccc-0000-4000-8000-000000000002', '$ADMIN', 'r.csv')" \
  "DELETE FROM public.uploads" "uploads exist" "uploads exist"
refuse_with C9 "UPDATE public.users SET google_sub = 'rehearsal' WHERE id = '$MEM'" \
  "UPDATE public.users SET google_sub = NULL WHERE id = '$MEM'" "linked a Google identity" "a Google identity is linked"
refuse_with C10 "INSERT INTO public.hr_pitch (id, section_title, body, updated_by) VALUES ('cccccccc-0000-4000-8000-000000000003', 'r', 'r', '$ADMIN')" \
  "DELETE FROM public.hr_pitch" "records an editor" "an HR pitch section records an editor"
check C11 "after the refusals the seeded data is unchanged" "$( { [ "$(roster)" = "$(cat "$WORK/actual_roster.txt")" ] && [ -z "$(fingerprint | diff - "$WORK/fp-3-removed.txt")" ]; } && echo 0 || echo 1)"

# ---- 14. Recovery path A: delete the seeded users and teams, then seed again (CRLF input) ----
OUT=$(recover); RC=$?
check C12 "recovery check mode passes and changes nothing" "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'CHECK PASSED' && echo "$OUT" | grep -q 'CHECK ONLY' && [ "$(roster)" = "$(cat "$WORK/actual_roster.txt")" ]; } && echo 0 || echo 1)"
OUT=$(recover -v mode=delete); RC=$?
echo "$OUT" | sed 's/^/    [recover delete] /'
check C13 "recovery delete mode empties users and teams in one transaction" "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'RECOVER|DONE'; } && echo 0 || echo 1)"
check C14 "after recovery the database equals its pre-seed state (fingerprint)" "$( { [ -z "$(fingerprint | diff - "$WORK/fp-0-restored.txt")" ]; } && echo 0 || echo 1)"
OUT=$(provision); RC=$?; tc_set_password hrdb_seed
live L7 teams_crlf.txt valid_crlf.csv
check L7 "after recovery the seed runs again, now from CRLF files, and commits" "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'SEED|COMMITTED'; } && echo 0 || echo 1)"
check L8 "the CRLF seed stores exactly the same roster as the LF seed" "$( { [ "$(roster)" = "$(cat "$WORK/actual_roster.txt")" ]; } && echo 0 || echo 1)"
OUT=$(remove)
check L9 "the second seed role is removed again" "$( { echo "$OUT" | grep -q 'SEEDROLE|REMOVED'; } && echo 0 || echo 1)"

# ---- 15. Recovery path B: the reviewed pg_restore command, verbatim (on the throwaway) --------
recover >/dev/null 2>&1 || die "recovery check should pass before path B"
SEEDED=$(snap)
restore_cmd() {   # exactly: pg_restore -d hrdb27 --clean --if-exists --single-transaction --exit-on-error <dump>
  # Compare the file's own hash with the recorded value (not "sha256sum -c", which checks whatever
  # file name the .sha256 file names).
  [ "$(sha256sum "$WORK/$1" | cut -d' ' -f1)" = "$(cut -d' ' -f1 "$WORK/$1.sha256")" ] || return 9
  PGHOST=127.0.0.1 PGPORT=$PORT PGUSER=postgres "$PGBIN/pg_restore" -d hrdb27 --clean --if-exists --single-transaction --exit-on-error "$WORK/$1"
}
restore_cmd truncated.dump >"$WORK/restore-truncated.log" 2>&1; RC=$?
check C15 "a damaged archive fails the reviewed restore command (exit $RC) and changes nothing (one transaction)" \
  "$( { [ $RC -ne 0 ] && [ "$(roster)" = "$(cat "$WORK/actual_roster.txt")" ]; } && echo 0 || echo 1)"
restore_cmd tampered.dump >/dev/null 2>&1; RC=$?
check C16 "the restore step refuses an archive whose SHA-256 differs, before pg_restore runs" "$( { [ $RC -eq 9 ]; } && echo 0 || echo 1)"
restore_cmd pre_seed.dump >"$WORK/restore-pre_seed.log" 2>&1; RC=$?
check C17 "the reviewed restore command restores the pre-seed backup (exit $RC)" "$( { [ $RC -eq 0 ]; } && echo 0 || echo 1)"
check C18 "after the restore the database equals its pre-seed state (fingerprint): [$(fingerprint | diff - "$WORK/fp-0-restored.txt" | grep '^<' | cut -d'|' -f1 | tr -d '< ' | tr '\n' ' ')]" \
  "$( { [ -z "$(fingerprint | diff - "$WORK/fp-0-restored.txt")" ]; } && echo 0 || echo 1)"
check C19 "users and teams are empty again; cluster roles unchanged" "$( { [ "$(su_ro -c 'SELECT count(*) FROM users') $(su_ro -c 'SELECT count(*) FROM teams')" = "0 0" ] && [ "$(rolelist)" = "$ROLES0" ]; } && echo 0 || echo 1)"

# ---- 16. The server log holds no synthetic personal data (H1) --------------------------------
HITS=$(tc_log_hits 'seedtest|synthetic (member|ed|admin)|svce\.ac\.in|gmail\.com')
check H1 "server log lines containing a synthetic email or name: $HITS (log has $(wc -l < "$WORK/server.log") lines)" "$( { [ "$HITS" = 0 ]; } && echo 0 || echo 1)"

echo "REHEARSAL|end $(date '+%Y-%m-%d %H:%M:%S')|$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
