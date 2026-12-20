#!/usr/bin/env bash
# Test the two-admin seed (db/seed/run_admin_seed.py + seed_admins_only.psql) end to end on a
# THROWAWAY PostgreSQL cluster. Never touches a real server: a new cluster every run, on 127.0.0.1,
# never on 5432 (production port / local PG 18), 5433 (local hrdb27) or 5491 (local test DB).
#
# The throwaway is built like the release level the mode targets: the approved pre-0005/0006 backup
# of hrdb27 is restored, then 0005-0013 are applied, each checked against db/CHECKSUMS.sha256 (the
# sign-in role hrdb_login is created first, as 0011 requires). The temporary seed role is provisioned
# with the unchanged db/seed/provision_seed_role.sql and removed with remove_seed_role.sql.
# Inputs are SYNTHETIC (tests/db/seed/make_admin_seed_inputs.py).
#
# Usage (Git Bash):   bash tests/db/seed/run_admin_seed_test.sh
# Environment: PGBIN (PostgreSQL 19 bin), PORT (default 5495), BACKUP (the approved .dump), WORK (a
# new or empty folder outside the repository and OneDrive; default: a new temporary folder), KEEP=1
# to keep the cluster. Exit status 0 only if every check passed.

set -u
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
PGBIN=${PGBIN:-"/c/Program Files/PostgreSQL/19/bin"}
PORT=${PORT:-5495}
DB=hrdb27
BACKUP=${BACKUP:-/c/Users/Raghav/hrdb27-backups/hrdb27-pre-0005-0006-20261211-143940.dump}
BACKUP_SHA=4a095193db7cdb325751e619b7b2a33ab7c0c0aa77a3de2e18981c1bbfe1d6e1
MIGRATIONS="0005_contact_ownership_rules 0006_revoke_sessions_on_deactivation 0007_two_active_admins
0008_contact_integrity 0009_audit_and_contact_lifecycle 0010_concurrency_and_ownership_guards
0011_identity_and_integrity_hardening 0012_hr_pitch_admin_writes 0013_deactivation_requires_handover"
LIVE_5433_SYSID=7716962089085607476
WORK=${WORK:-$(mktemp -d)}
unset PGPASSWORD PGOPTIONS PGHOST PGPORT PGUSER PGDATABASE PSQLRC PGSERVICE

PASS=0; FAIL=0
check() {   # check <id> <description> <0 = pass>
  if [ "$3" -eq 0 ]; then PASS=$((PASS + 1)); echo "PASS|$1|$2"; else FAIL=$((FAIL + 1)); echo "FAIL|$1|$2"; fi
}
die() { echo "STOP|$*"; exit 2; }
. "$REPO/tests/db/lib/throwaway_cluster.sh"

# ---- Guards ---------------------------------------------------------------------------------
case "$PORT" in 5432|5433|5491) die "port $PORT belongs to a real server; use another";; esac
tc_guard
TARGET="$DB@$PORT"
IN="$WORK/inputs"

pg() { "$PGBIN/psql" -X -w -h 127.0.0.1 -p "$PORT" -v ON_ERROR_STOP=1 "$@"; }
su() { pg -U postgres -d "$DB" -q "$@"; }
su_ro() { PGOPTIONS='-c default_transaction_read_only=on' pg -U postgres -d "$DB" -At "$@"; }
sha() { sha256sum "$1" | cut -d' ' -f1; }
runner() {  # runner <label> <mode> <users> [extra args]; sets OUT and RC
  local label=$1 mode=$2 users=$3; shift 3
  OUT=$(python -I "$REPO/db/seed/run_admin_seed.py" "$mode" --users "$IN/$users" --psql "$PGBIN/psql.exe" \
        --host 127.0.0.1 --port "$PORT" --dbname "$DB" "$@" 2>&1); RC=$?
  ALL_OUT="$ALL_OUT
$OUT"
  printf '%s\n' "$OUT" | sed "s/^/    [$label] /"
}
live() {    # live <label> <users>: a live run bound to the file's own hash
  runner "$1" live "$2" --confirm-target "$TARGET" --confirm-sysid "$SYSID" --users-sha256 "$(sha "$IN/$2")"
}
direct() {  # direct <role> [psql args]: the SQL script without the runner (refusal tests only)
  OUT=$(pg -U "$1" -d "$DB" -v users_file="$IN/valid.csv" "${@:2}" -f "$REPO/db/seed/seed_admins_only.psql" 2>&1); RC=$?
  ALL_OUT="$ALL_OUT
$OUT"
}
prevars() { echo -v prevalidated=yes -v users_sha256="$(sha "$IN/valid.csv")"; }
snap() {    # row counts and insert/update/delete counters of users, teams and audit_log: proves "nothing was written"
  su_ro -c "SELECT (SELECT count(*) FROM users) || ',' || (SELECT count(*) FROM teams) || ',' || (SELECT count(*) FROM audit_log) || ',' ||
                   string_agg(relname || ':' || n_tup_ins || '/' || n_tup_upd || '/' || n_tup_del, ',' ORDER BY relname)
            FROM pg_stat_user_tables WHERE schemaname = 'public' AND relname IN ('users', 'teams', 'audit_log')"
}
fingerprint() { su_ro -f "$REPO/scripts/db/schema_fingerprint.sql" -f "$REPO/db/evidence/baseline/inventory.sql"; }
rolelist() { su_ro -c "SELECT string_agg(rolname, ',' ORDER BY rolname) FROM pg_roles WHERE rolname !~ '^pg_'"; }
roster() { su_ro -c "SELECT u.role || '|' || u.is_active || '|' || coalesce(u.team_id::text, '-') || '|' || coalesce(u.google_sub, '-') || '|' || u.email || '|' || u.name FROM users u ORDER BY u.email" | tr -d '\r'; }
marker() { su -d postgres -c "ALTER DATABASE $DB SET hrdb.admin_seed_target = '$1'"; }
unmark() { su -d postgres -c "ALTER DATABASE $DB RESET hrdb.admin_seed_target"; }
ALL_OUT=""

echo "ADMIN-SEED-TEST|start $(date '+%Y-%m-%d %H:%M:%S')|throwaway $TARGET on 127.0.0.1|work folder $WORK"

# ---- 1. Build the throwaway copy at release level 0013 -------------------------------------
cd "$REPO" || die "no repository"
echo "$BACKUP_SHA  $BACKUP" | sha256sum -c --quiet >/dev/null 2>&1 || die "backup missing or not the approved file"
tc_init
trap 'tc_cleanup' EXIT
tc_start
SYSID=$(PGOPTIONS='-c default_transaction_read_only=on' pg -U postgres -d postgres -At -c "SELECT system_identifier FROM pg_control_system()")
case "$SYSID" in ''|*[!0-9]*) die "could not read the system identifier";; "$LIVE_5433_SYSID") die "this is the local hrdb27 cluster";; esac
su -d postgres -c "CREATE ROLE hrdb_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT" \
   -c "CREATE ROLE hrdb_login LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT CONNECTION LIMIT 5" \
   -c "CREATE DATABASE $DB" || die "could not create roles/database"
tc_set_password hrdb_app
"$PGBIN/pg_restore" -h 127.0.0.1 -p "$PORT" -U postgres -d "$DB" --exit-on-error "$BACKUP" >"$WORK/restore.log" 2>&1 || die "restore failed"
BAD=""
for id in $MIGRATIONS; do
  m=$(ls db/migrations/*_"$id".sql)
  want=$(grep " \*$m\$" db/CHECKSUMS.sha256 | cut -c1-64)
  { [ -n "$want" ] && [ "$(sha "$m")" = "$want" ]; } || { BAD="$BAD $id"; continue; }
  su --single-transaction -f "$m" >"$WORK/apply-$id.log" 2>&1 || die "applying $m failed"
done
check S1 "0005-0013 applied from the files pinned in db/CHECKSUMS.sha256${BAD:+; differs:$BAD}" "$( { [ -z "$BAD" ]; } && echo 0 || echo 1)"
[ -z "$BAD" ] || die "a migration file is not the pinned version"
check S2 "throwaway starts empty (users, teams, audit_log): $(su_ro -c 'SELECT (SELECT count(*) FROM users)::text || (SELECT count(*) FROM teams) || (SELECT count(*) FROM audit_log)')" \
  "$( { [ "$(su_ro -c 'SELECT (SELECT count(*) FROM users)::text || (SELECT count(*) FROM teams) || (SELECT count(*) FROM audit_log)')" = 000 ]; } && echo 0 || echo 1)"
# S3 (revised 2026-12-20): the production seed files, and this mode's own two scripts, must be exactly the
# reviewed versions pinned in db/seed/CHECKSUMS.sha256. It no longer compares with Git HEAD, which a reviewed
# change to the production seed legitimately differs from until it is committed. Any byte that differs from
# its pin still fails, as does a file that is missing from the pin list.
SEED_PINNED="db/seed/run_seed.py db/seed/seed_initial_users.psql db/seed/provision_seed_role.sql db/seed/remove_seed_role.sql
db/seed/recover_initial_seed.sql db/seed/run_admin_seed.py db/seed/seed_admins_only.psql"
MISSING=""; for f in $SEED_PINNED; do grep -q " \*$f\$" db/seed/CHECKSUMS.sha256 || MISSING="$MISSING $f"; done
check S3 "the production seed files (run_seed.py, seed_initial_users.psql, provision/remove/recover) and this mode's scripts match their reviewed SHA-256 in db/seed/CHECKSUMS.sha256${MISSING:+; not pinned:$MISSING}" \
  "$( { [ -z "$MISSING" ] && sha256sum -c --quiet db/seed/CHECKSUMS.sha256 >/dev/null 2>&1; } && echo 0 || echo 1)"
python -I "$REPO/tests/db/seed/make_admin_seed_inputs.py" "$IN" || die "could not generate synthetic inputs"
OUT=$(pg -U postgres -d "$DB" -v confirm_target="$TARGET" -v confirm_sysid="$SYSID" -f "$REPO/db/seed/provision_seed_role.sql" 2>&1); RC=$?
check S4 "the unchanged provision_seed_role.sql creates hrdb_seed" "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'SEEDROLE|CREATED'; } && echo 0 || echo 1)"
tc_set_password hrdb_seed
FP0=$(fingerprint)
BASE=$(snap)

# ---- 2. Production guard: the local-testing marker and the port -------------------------------
runner G1 dry-run valid.csv
check G1 "no marker: refused" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'SEED-ADMINS|REFUSED|this database is not marked'; } && echo 0 || echo 1)"
marker "$DB@5433:$SYSID"
runner G2 dry-run valid.csv
check G2 "a marker naming another port (5433): refused" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'not marked'; } && echo 0 || echo 1)"
marker "$TARGET:$LIVE_5433_SYSID"
runner G3 dry-run valid.csv
check G3 "a marker naming another cluster's system identifier: refused" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'not marked'; } && echo 0 || echo 1)"
unmark
su -d postgres -c "ALTER ROLE hrdb_seed SET hrdb.admin_seed_target = '$TARGET:$SYSID'"
runner G4 dry-run valid.csv
check G4 "the right value set with ALTER ROLE (not ALTER DATABASE): refused" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'not marked'; } && echo 0 || echo 1)"
su -d postgres -c "ALTER ROLE hrdb_seed RESET hrdb.admin_seed_target"
OUT=$(PGOPTIONS="-c hrdb.admin_seed_target=$TARGET:$SYSID" pg -U hrdb_seed -d "$DB" -v users_file="$IN/valid.csv" $(prevars) -f "$REPO/db/seed/seed_admins_only.psql" 2>&1); RC=$?
check G5 "the right value set for the session only (PGOPTIONS): refused" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'not marked'; } && echo 0 || echo 1)"
runner G6 dry-run valid.csv --port 5432
check G6 "the runner refuses port 5432 before connecting" "$( { [ $RC -eq 2 ] && echo "$OUT" | grep -q 'RUNNER|REFUSED|port 5432 is the production port' && ! echo "$OUT" | grep -q 'SEED-ADMINS|'; } && echo 0 || echo 1)"
check G7 "the guard refusals wrote nothing" "$( { [ "$(snap)" = "$BASE" ]; } && echo 0 || echo 1)"
marker "$TARGET:$SYSID"
check G8 "the marker is stored as a database-level setting: $(su_ro -c "SELECT array_to_string(setconfig, ',') FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase WHERE d.datname = current_database() AND s.setrole = 0")" \
  "$( { [ "$(su_ro -c "SELECT array_to_string(setconfig, ',') FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase WHERE d.datname = current_database() AND s.setrole = 0")" = "hrdb.admin_seed_target=$TARGET:$SYSID" ]; } && echo 0 || echo 1)"

FPM=$(fingerprint)
FPD=$(diff <(printf '%s\n' "$FP0") <(printf '%s\n' "$FPM") | grep '^>' | cut -d'|' -f1 | tr -d '> ' | tr '\n' ' ')
check G9 "setting the marker changed only the role_settings line of the schema fingerprint: [ $FPD]" "$( { [ "$FPD" = "role_settings " ]; } && echo 0 || echo 1)"

# ---- 3. The existing safeguards still apply ----------------------------------------------------
direct postgres $(prevars)
check R1 "refuses to run as postgres (superuser)" "$( { echo "$OUT" | grep -q 'SEED-ADMINS|REFUSED|connect as the temporary seed role'; } && echo 0 || echo 1)"
direct hrdb_app $(prevars)
check R2 "refuses to run as hrdb_app" "$( { echo "$OUT" | grep -q 'SEED-ADMINS|REFUSED|connect as the temporary seed role'; } && echo 0 || echo 1)"
direct hrdb_seed
check R3 "refuses to run without the runner (no prevalidation)" "$( { echo "$OUT" | grep -q 'SEED-ADMINS|REFUSED|run it through db/seed/run_admin_seed.py'; } && echo 0 || echo 1)"
direct hrdb_seed $(prevars) -v dry_run=false
check R4 "a live run without confirm_target is refused" "$( { echo "$OUT" | grep -q 'SEED-ADMINS|REFUSED|a live run needs'; } && echo 0 || echo 1)"
runner R5 live valid.csv --confirm-target "$TARGET" --confirm-sysid "$SYSID"
check R5 "the runner refuses a live run without the dry run's hash" "$( { [ $RC -eq 2 ] && echo "$OUT" | grep -q 'needs --users-sha256'; } && echo 0 || echo 1)"
runner R6 live valid.csv --confirm-target "$TARGET" --confirm-sysid "$SYSID" --users-sha256 "$(sha "$IN/valid_crlf.csv")"
check R6 "the runner refuses a live run when the file differs from the dry run" "$( { [ $RC -eq 2 ] && echo "$OUT" | grep -q 'changed since the dry run'; } && echo 0 || echo 1)"
runner R7 live valid.csv --confirm-target "hrdb27@5433" --confirm-sysid "$SYSID" --users-sha256 "$(sha "$IN/valid.csv")"
check R7 "a live run naming another target is refused by the database script" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'SEED-ADMINS|REFUSED|a live run needs'; } && echo 0 || echo 1)"
runner R8 live valid.csv --confirm-target "$TARGET" --confirm-sysid "$LIVE_5433_SYSID" --users-sha256 "$(sha "$IN/valid.csv")"
check R8 "a live run with another cluster's system identifier is refused" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'SEED-ADMINS|REFUSED|a live run needs'; } && echo 0 || echo 1)"
runner R9 live valid.csv --confirm-target "$TARGET" --users-sha256 "$(sha "$IN/valid.csv")"
check R9 "the runner refuses a live run without --confirm-sysid" "$( { [ $RC -eq 2 ] && echo "$OUT" | grep -q 'confirm-sysid'; } && echo 0 || echo 1)"
su -c "ALTER TABLE users DISABLE TRIGGER trg_users_two_active_admins_ins"
live R10 valid.csv
check R10 "refused while a 0007 invariant trigger is disabled" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'exactly-two-active-admins invariant'; } && echo 0 || echo 1)"
su -c "ALTER TABLE users ENABLE TRIGGER trg_users_two_active_admins_ins" -c "ALTER TABLE users DISABLE TRIGGER trg_users_audit"
live R11 valid.csv
check R11 "refused while the users audit trigger is disabled" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'users audit trigger'; } && echo 0 || echo 1)"
su -c "ALTER TABLE users ENABLE TRIGGER trg_users_audit"
check R12 "the refusals wrote nothing and the schema is as before" "$( { [ "$(snap)" = "$BASE" ] && [ "$(fingerprint)" = "$FPM" ]; } && echo 0 || echo 1)"

# ---- 4. Dry runs of valid input ------------------------------------------------------------
for f in valid.csv valid_crlf.csv valid_variants.csv valid_reordered.csv; do
  runner "D:$f" dry-run "$f"
  check "D:$f" "dry run of $f reports VALID and its hash" "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'SEED-ADMINS|DRY RUN|VALID' && echo "$OUT" | grep -q "users sha256 $(sha "$IN/$f")"; } && echo 0 || echo 1)"
done
check D9 "the dry runs wrote nothing" "$( { [ "$(snap)" = "$BASE" ]; } && echo 0 || echo 1)"

# ---- 5. Invalid input, run LIVE with matching hashes: each rejected, nothing written ----------
bad() {   # bad <id> <file> <expected text> <description>
  live "$1" "$2"
  check "$1" "$4: rejected" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -qF -- "$3"; } && echo 0 || echo 1)"
  check "$1w" "$4: nothing written" "$( { [ "$(snap)" = "$BASE" ]; } && echo 0 || echo 1)"
}
bad V1  one_admin.csv          "exactly 2 users, both admins (found 1)"   "only one admin"
bad V2  three_admins.csv       "exactly 2 users, both admins (found 3)"   "three admins (extra row)"
bad V3  extra_ed.csv           "exactly 2 users, both admins (found 3)"   "two admins plus an ED row"
bad V3b extra_ed.csv           "row 4|role must be admin"                 "two admins plus an ED row (role)"
bad V4  dup_email.csv          "row 3|email repeats row 2"                "duplicate email (differs only in case and spaces)"
bad V5  role_ed.csv            "row 3|role must be admin"                 "role ed"
bad V6  role_member.csv        "row 3|role must be admin"                 "role member"
bad V7  role_blank.csv         "row 3|role must be admin"                 "role blank"
bad V8  admin_with_team.csv    "row 3|an admin must have an empty team"   "admin with a team"
bad V9  team_zero_width.csv    "row 3|team contains a control"            "team holding only a zero-width space"
bad V10 name_missing.csv       "row 3|name is missing"                    "missing name"
bad V11 name_blank_spaces.csv  "row 3|name is missing"                    "name of spaces and a no-break space"
bad V12 name_zero_width.csv    "row 3|name contains a control"            "zero-width space in a name"
bad V13 name_too_long.csv      "row 3|name longer than 150 characters"    "name longer than 150 characters"
bad V14 email_missing.csv      "row 3|email is missing"                   "missing email"
bad V15 bad_domain.csv         "ending exactly in @svce.ac.in"            "another domain"
bad V16 domain_suffix.csv      "ending exactly in @svce.ac.in"            "@svce.ac.in followed by more text"
pre() {   # pre <id> <file> <description>: stopped by the runner before PostgreSQL
  live "$1" "$2"
  check "$1" "$3: stopped by the runner before PostgreSQL" "$( { [ $RC -eq 2 ] && echo "$OUT" | grep -q 'PREVALIDATE|INVALID' && ! echo "$OUT" | grep -q 'SEED-ADMINS|'; } && echo 0 || echo 1)"
}
pre P1 bad_header.csv  "wrong header (group instead of team)"
pre P2 five_fields.csv "a row with 5 fields"
pre P3 blank_line.csv  "a blank line"
check P4 "the structural rejections wrote nothing" "$( { [ "$(snap)" = "$BASE" ]; } && echo 0 || echo 1)"

# ---- 6. Successful live run --------------------------------------------------------------------
live L1 valid_variants.csv
check L1 "live run of valid_variants.csv (BOM, mixed-case email with spaces, NBSP and repeated spaces in a name) commits" \
  "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'SEED-ADMINS|COMMITTED|2 admins'; } && echo 0 || echo 1)"
EXPECTED="admin|true|-|-|seedtest.admin1@svce.ac.in|Synthetic Admin One
admin|true|-|-|seedtest.admin2@svce.ac.in|Synthetic Admin Two"
check L2 "exactly the two admins are stored, normalised: role admin, active, no team, no Google link" "$( { [ "$(roster)" = "$EXPECTED" ]; } && echo 0 || echo 1)"
check L3 "no team, no ED, no member" "$( { [ "$(su_ro -c "SELECT (SELECT count(*) FROM teams) || '/' || (SELECT count(*) FROM users WHERE role <> 'admin')")" = "0/0" ]; } && echo 0 || echo 1)"
AUD=$(su_ro -c "SELECT count(*) FILTER (WHERE action = 'user.created' AND system_actor = 'db:hrdb_seed') || '/' || count(*) FROM audit_log")
check L4 "the audit log records both inserts, attributed to db:hrdb_seed, and nothing else ($AUD)" "$( { [ "$AUD" = "2/2" ]; } && echo 0 || echo 1)"
FPA=$(fingerprint)
FPL=$(diff <(printf '%s\n' "$FPM") <(printf '%s\n' "$FPA") | grep '^>' | cut -d'|' -f1 | tr -d '> ' | tr '\n' ' ')
check L5 "the seed changed only the row counts of the schema fingerprint (no schema, grant, trigger or setting change): [ $FPL]" "$( { [ "$FPL" = "rows " ]; } && echo 0 || echo 1)"
AFTER=$(snap)
live L6 valid.csv
check L6 "a second run is refused: the database is no longer empty" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'only runs on an empty database'; } && echo 0 || echo 1)"
check L7 "the second run wrote nothing" "$( { [ "$(snap)" = "$AFTER" ]; } && echo 0 || echo 1)"

# ---- 7. The invariant is still enforced after the seed --------------------------------------------
OUT=$(su -c "SET log_min_error_statement = panic" -c "INSERT INTO users (name, email, role) VALUES ('Synthetic Admin Three', 'seedtest.admin3@svce.ac.in', 'admin')" 2>&1); RC=$?
check I1 "a third active admin is refused at commit (0007)" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'exactly two active admins'; } && echo 0 || echo 1)"
OUT=$(su -c "SET log_min_error_statement = panic" -c "UPDATE users SET is_active = false WHERE email = 'seedtest.admin2@svce.ac.in'" 2>&1); RC=$?
check I2 "deactivating one of the two admins is refused" "$( { [ $RC -ne 0 ]; } && echo 0 || echo 1)"
check I3 "after both attempts the two admins are unchanged" "$( { [ "$(roster)" = "$EXPECTED" ]; } && echo 0 || echo 1)"

# ---- 8. Clean-up path and personal-data checks ------------------------------------------------
OUT=$(pg -U postgres -d "$DB" -v confirm_target="$TARGET" -v confirm_sysid="$SYSID" -f "$REPO/db/seed/remove_seed_role.sql" 2>&1)
check Z1 "the unchanged remove_seed_role.sql removes hrdb_seed" "$( { echo "$OUT" | grep -q 'SEEDROLE|REMOVED' && ! rolelist | grep -q hrdb_seed; } && echo 0 || echo 1)"
unmark
check Z2 "the marker is removed (no database-level setting left)" "$( { [ "$(su_ro -c "SELECT count(*) FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase WHERE d.datname = current_database()")" = 0 ]; } && echo 0 || echo 1)"
check Z3 "no output line contains a synthetic email or name" "$( { ! printf '%s' "$ALL_OUT" | grep -iqE 'seedtest|synthetic admin|synthetic ed|gmail\.com'; } && echo 0 || echo 1)"
check Z4 "the server log contains no synthetic email or name" "$( { [ "$(tc_log_hits 'seedtest|synthetic admin|synthetic ed|svce\.ac\.in|gmail\.com')" = 0 ]; } && echo 0 || echo 1)"

echo "ADMIN-SEED-TEST|RESULT|$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
