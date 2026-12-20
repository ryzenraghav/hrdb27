#!/usr/bin/env bash
# Test the PRODUCTION ADMIN BOOTSTRAP (db/seed/run_bootstrap_admins.py + bootstrap_admins.psql) and the
# full seed's after-bootstrap continuation (run_seed.py --after-bootstrap), end to end, on a THROWAWAY
# PostgreSQL cluster. Never touches a real server: a new cluster every run, on 127.0.0.1, never on
# 5432 (the pilot VM's port / local PG 18), 5433 (local hrdb27) or 5491 (local test DB).
#
# The throwaway is built at release level 0013: the approved pre-0005/0006 backup of hrdb27 is
# restored, then 0005-0013 are applied, each checked against db/CHECKSUMS.sha256 (hrdb_login is
# created first, as 0011 requires). The seed role comes from the unchanged provision_seed_role.sql.
# Inputs are SYNTHETIC (tests/db/seed/make_bootstrap_inputs.py); the pin is computed by the runner's
# own pin mode from the synthetic admin emails.
#
# Usage (Git Bash):   bash tests/db/seed/run_bootstrap_test.sh
# Environment: PGBIN (PostgreSQL 19 bin), PORT (default 5494), BACKUP (the approved .dump), WORK (a
# new or empty folder outside the repository and OneDrive; default: a new temporary folder), KEEP=1
# to keep the cluster. Exit status 0 only if every check passed.

set -u
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
PGBIN=${PGBIN:-"/c/Program Files/PostgreSQL/19/bin"}
PORT=${PORT:-5494}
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
ALL_OUT=""
keep_out() { ALL_OUT="$ALL_OUT
$OUT"; printf '%s\n' "$OUT" | sed "s/^/    [$1] /"; }
boot() {    # boot <label> <mode> <users> [extra args]; sets OUT and RC
  local label=$1 mode=$2 users=$3; shift 3
  OUT=$(python -I "$REPO/db/seed/run_bootstrap_admins.py" "$mode" --users "$IN/$users" --psql "$PGBIN/psql.exe" \
        --host 127.0.0.1 --port "$PORT" --dbname "$DB" "$@" 2>&1); RC=$?
  keep_out "$label"
}
boot_live() {   # boot_live <label> <users> [pin]: a live bootstrap bound to the file's own hash
  boot "$1" live "$2" --approved-admins-sha256 "${3:-$PIN}" --confirm-target "$TARGET" --confirm-sysid "$SYSID" --users-sha256 "$(sha "$IN/$2")"
}
seed() {    # seed <label> <mode> <users> [extra args]: the full seed runner with teams.txt
  local label=$1 mode=$2 users=$3; shift 3
  OUT=$(python -I "$REPO/db/seed/run_seed.py" "$mode" --users "$IN/$users" --teams "$IN/teams.txt" --psql "$PGBIN/psql.exe" \
        --host 127.0.0.1 --port "$PORT" --dbname "$DB" "$@" 2>&1); RC=$?
  keep_out "$label"
}
cont_live() {   # cont_live <label> <users> [pin]: a live after-bootstrap continuation bound to the files' hashes
  seed "$1" live "$2" --after-bootstrap --approved-admins-sha256 "${3:-$PIN}" --confirm-target "$TARGET" --confirm-sysid "$SYSID" \
       --users-sha256 "$(sha "$IN/$2")" --teams-sha256 "$(sha "$IN/teams.txt")"
}
direct() {  # direct <role> [psql args]: the bootstrap SQL without the runner (refusal tests only)
  OUT=$(pg -U "$1" -d "$DB" -v users_file="$IN/boot_valid.csv" "${@:2}" -f "$REPO/db/seed/bootstrap_admins.psql" 2>&1); RC=$?
  keep_out "$1"
}
prevars() { echo -v prevalidated=yes -v users_sha256="$(sha "$IN/boot_valid.csv")"; }
rows() {    # users, teams, audit_log and session counts: proves "nothing was written", even after a rollback
  su_ro -c "SELECT (SELECT count(*) FROM users) || ',' || (SELECT count(*) FROM teams) || ',' || (SELECT count(*) FROM audit_log) || ',' || (SELECT count(*) FROM hrdb_auth.sessions)" | tr -d '\r'
}
admin_rows() { su_ro -c "SELECT string_agg(to_jsonb(u)::text, '|' ORDER BY u.email) FROM users u WHERE role = 'admin'" | tr -d '\r'; }
roster() { su_ro -c "SELECT u.role || '|' || u.is_active || '|' || coalesce(t.name, '-') || '|' || u.email || '|' || coalesce(u.name, '-') FROM users u LEFT JOIN teams t ON t.id = u.team_id ORDER BY u.email" | tr -d '\r'; }
audit() {   # audit rows of the CURRENT users and teams: user.created / team.created by db:hrdb_seed / user.linked
  su_ro -c "SELECT (SELECT count(*) FROM audit_log a JOIN users u ON u.id = a.entity_id WHERE a.action = 'user.created' AND a.system_actor = 'db:hrdb_seed') || '/' || (SELECT count(*) FROM audit_log a JOIN teams t ON t.id = a.entity_id WHERE a.action = 'team.created' AND a.system_actor = 'db:hrdb_seed') || '/' || (SELECT count(*) FROM audit_log a JOIN users u ON u.id = a.entity_id WHERE a.action = 'user.linked')" | tr -d '\r'; }
audit_per_row() {   # users and teams WITHOUT exactly one creation row by db:hrdb_seed (want 0/0)
  su_ro -c "SELECT (SELECT count(*) FROM users u WHERE (SELECT count(*) FROM audit_log a WHERE a.entity_type = 'user' AND a.entity_id = u.id AND a.action = 'user.created' AND a.system_actor = 'db:hrdb_seed') <> 1) || '/' || (SELECT count(*) FROM teams t WHERE (SELECT count(*) FROM audit_log a WHERE a.entity_type = 'team' AND a.entity_id = t.id AND a.action = 'team.created' AND a.system_actor = 'db:hrdb_seed') <> 1)" | tr -d '\r'; }
sessions() { su_ro -c "SELECT count(*) || ':' || coalesce(md5(string_agg(to_jsonb(s)::text, '|' ORDER BY to_jsonb(s)::text)), '-') FROM hrdb_auth.sessions s" | tr -d '\r'; }
prov() {    # prov [psql args]: provision_seed_role.sql as postgres; sets OUT and RC
  OUT=$(pg -U postgres -d "$DB" -v confirm_target="$TARGET" -v confirm_sysid="$SYSID" "$@" -f "$REPO/db/seed/provision_seed_role.sql" 2>&1); RC=$?
}
unprov() {  # remove_seed_role.sql as postgres; sets OUT and RC
  OUT=$(pg -U postgres -d "$DB" -v confirm_target="$TARGET" -v confirm_sysid="$SYSID" -f "$REPO/db/seed/remove_seed_role.sql" 2>&1); RC=$?
  tc_forget_password hrdb_seed
}
role_exists() { [ -n "$(su_ro -c "SELECT 1 FROM pg_roles WHERE rolname = 'hrdb_seed'" | tr -d '\r')" ]; }
recover() { # recover [psql args]: recover_initial_seed.sql as postgres; sets OUT and RC
  OUT=$(pg -U postgres -d "$DB" -v confirm_target="$TARGET" -v confirm_sysid="$SYSID" "$@" -f "$REPO/db/seed/recover_initial_seed.sql" 2>&1); RC=$?
}
as_seed() { # as_seed <sql>: one statement as hrdb_seed; sets OUT and RC
  OUT=$(pg -U hrdb_seed -d "$DB" -q -c "$1" 2>&1); RC=$?   # (no SET first: hrdb_seed may not change log settings)
}
fail_trigger() {   # fail_trigger <users count that fails>: a throwaway-only trigger that aborts the insert
  su -c "CREATE FUNCTION public.zz_test_fail() RETURNS trigger LANGUAGE plpgsql AS \$f\$ BEGIN IF (SELECT count(*) FROM public.users) >= $1 THEN RAISE EXCEPTION 'TEST|injected failure after the inserts'; END IF; RETURN NULL; END \$f\$" \
     -c "CREATE TRIGGER zz_test_fail AFTER INSERT ON public.users FOR EACH STATEMENT EXECUTE FUNCTION public.zz_test_fail()"
}
drop_fail_trigger() { su -c "DROP TRIGGER zz_test_fail ON public.users" -c "DROP FUNCTION public.zz_test_fail()"; }

echo "BOOTSTRAP-TEST|start $(date '+%Y-%m-%d %H:%M:%S')|throwaway $TARGET on 127.0.0.1|work folder $WORK"

# ---- 1. Build the throwaway copy at release level 0013 -------------------------------------
cd "$REPO" || die "no repository"
SEED_PINNED="db/seed/run_seed.py db/seed/seed_initial_users.psql db/seed/provision_seed_role.sql db/seed/remove_seed_role.sql
db/seed/recover_initial_seed.sql db/seed/bootstrap_admins.psql db/seed/run_bootstrap_admins.py"
MISSING=""; for f in $SEED_PINNED; do grep -q " \*$f\$" db/seed/CHECKSUMS.sha256 || MISSING="$MISSING $f"; done
check S0 "every production seed and bootstrap file is pinned and matches db/seed/CHECKSUMS.sha256${MISSING:+; not pinned:$MISSING}" \
  "$( { [ -z "$MISSING" ] && sha256sum -c --quiet db/seed/CHECKSUMS.sha256 >/dev/null 2>&1; } && echo 0 || echo 1)"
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
check S2 "throwaway starts empty (users, teams, audit_log, sessions): $(rows)" "$( { [ "$(rows)" = "0,0,0,0" ]; } && echo 0 || echo 1)"
python -I "$REPO/tests/db/seed/make_bootstrap_inputs.py" "$IN" || die "could not generate synthetic inputs"
prov -v after_bootstrap=yes
check P0 "provisioning with after_bootstrap=yes is refused on an empty database (not the bootstrapped state)" \
  "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'after_bootstrap=yes needs exactly the bootstrapped state' && ! role_exists; } && echo 0 || echo 1)"
prov -v after_bootstrap=maybe
check P0b "provisioning with an invalid after_bootstrap value is refused" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'after_bootstrap must be exactly yes or no' && ! role_exists; } && echo 0 || echo 1)"
prov
check S3 "provision_seed_role.sql (default mode, empty database) creates hrdb_seed" "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'SEEDROLE|CREATED'; } && echo 0 || echo 1)"
tc_set_password hrdb_seed
BASE=$(rows)

# ---- 1b. What the temporary seed role cannot do (it never gains more than its grants) --------------
priv() {   # priv <id> <description> <sql>: must fail with a privilege error
  as_seed "$3"
  check "$1" "hrdb_seed cannot $2" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -qiE 'permission denied|must be owner|must be superuser|insufficient privilege'; } && echo 0 || echo 1)"
}
priv P1 "create a function in public" "CREATE FUNCTION public.zz_seed_fn() RETURNS int LANGUAGE sql RETURN 1"
priv P2 "read the audit log" "SELECT count(*) FROM public.audit_log"
priv P3 "use schema hrdb_auth" "SELECT count(*) FROM hrdb_auth.sessions"
priv P4 "extend its own validity" "ALTER ROLE hrdb_seed VALID UNTIL 'infinity'"
priv P5 "stop triggers from firing (session_replication_role)" "SET session_replication_role = replica"
priv P6 "disable a trigger" "ALTER TABLE public.users DISABLE TRIGGER trg_users_audit"
priv P7 "become postgres" "SET ROLE postgres"
priv P8 "become hrdb_app" "SET ROLE hrdb_app"
priv P9 "change is_active or google_sub" "UPDATE public.users SET is_active = false, google_sub = 'x'"
priv P10 "delete users" "DELETE FROM public.users"
as_seed "GRANT DELETE, TRUNCATE ON public.users TO hrdb_seed"
check P11 "hrdb_seed cannot grant itself more (DELETE/TRUNCATE still absent after trying)" \
  "$( { [ "$(su_ro -c "SELECT has_table_privilege('hrdb_seed', 'public.users', 'DELETE') OR has_table_privilege('hrdb_seed', 'public.users', 'TRUNCATE')" | tr -d '\r')" = f ]; } && echo 0 || echo 1)"
check P12 "the privilege attempts wrote nothing: $(rows)" "$( { [ "$(rows)" = "$BASE" ]; } && echo 0 || echo 1)"

# ---- 2. The pin -----------------------------------------------------------------------------------
PINOUT=$(printf 'seedtest.admin2@svce.ac.in\n  SeedTest.Admin1@svce.ac.in \n' | python -I "$REPO/db/seed/run_bootstrap_admins.py" pin 2>&1)
PIN=$(printf '%s\n' "$PINOUT" | tr -d '\r' | sed -n 's/^PIN|APPROVED-ADMINS-SHA256|\([0-9a-f]\{64\}\)$/\1/p')
WANT=$(printf 'seedtest.admin1@svce.ac.in\nseedtest.admin2@svce.ac.in' | sha256sum | cut -c1-64)
check K1 "pin mode reads the emails from stdin and normalises them (case, spaces, order)" "$( { [ -n "$PIN" ] && [ "$PIN" = "$WANT" ]; } && echo 0 || echo 1)"
OTHERPIN=$(printf 'seedtest.other1@svce.ac.in\nseedtest.other2@svce.ac.in' | sha256sum | cut -c1-64)
OUT=$(printf 'seedtest.admin1@svce.ac.in\n' | python -I "$REPO/db/seed/run_bootstrap_admins.py" pin 2>&1); RC=$?
check K2 "pin mode refuses one email" "$( { [ $RC -eq 2 ] && echo "$OUT" | grep -q 'exactly 2 emails'; } && echo 0 || echo 1)"
OUT=$(printf 'a@svce.ac.in\nb@gmail.com\n' | python -I "$REPO/db/seed/run_bootstrap_admins.py" pin 2>&1); RC=$?
check K3 "pin mode refuses another domain" "$( { [ $RC -eq 2 ] && echo "$OUT" | grep -q 'ending exactly in @svce.ac.in'; } && echo 0 || echo 1)"
OUT=$(printf 'a@svce.ac.in\n A@SVCE.ac.in\n' | python -I "$REPO/db/seed/run_bootstrap_admins.py" pin 2>&1); RC=$?
check K4 "pin mode refuses the same email twice" "$( { [ $RC -eq 2 ] && echo "$OUT" | grep -q 'must differ'; } && echo 0 || echo 1)"

# ---- 3. Refusals: who, how, where, safeguards ------------------------------------------------------
direct postgres $(prevars) -v approved_admins_sha256="$PIN"
check R1 "refuses to run as postgres (superuser)" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'BOOTSTRAP|REFUSED|connect as the temporary seed role'; } && echo 0 || echo 1)"
direct hrdb_app $(prevars) -v approved_admins_sha256="$PIN"
check R2 "refuses to run as hrdb_app" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'BOOTSTRAP|REFUSED|connect as the temporary seed role'; } && echo 0 || echo 1)"
direct hrdb_seed -v approved_admins_sha256="$PIN"
check R3 "refuses without the runner (no prevalidation)" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'BOOTSTRAP|REFUSED|run it through db/seed/run_bootstrap_admins.py'; } && echo 0 || echo 1)"
direct hrdb_seed $(prevars)
check R4 "the SQL script refuses without the approved pin" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'BOOTSTRAP|REFUSED|give approved_admins_sha256'; } && echo 0 || echo 1)"
boot R5 dry-run boot_valid.csv
check R5 "the runner refuses a dry run without --approved-admins-sha256" "$( { [ $RC -eq 2 ] && echo "$OUT" | grep -q 'RUNNER|REFUSED|give --approved-admins-sha256'; } && echo 0 || echo 1)"
boot R6 live boot_valid.csv --approved-admins-sha256 "$PIN" --confirm-target "$TARGET" --confirm-sysid "$SYSID"
check R6 "the runner refuses a live run without the dry run's hash" "$( { [ $RC -eq 2 ] && echo "$OUT" | grep -q 'needs --users-sha256'; } && echo 0 || echo 1)"
boot R7 live boot_valid.csv --approved-admins-sha256 "$PIN" --confirm-target "$TARGET" --confirm-sysid "$SYSID" --users-sha256 "$(sha "$IN/boot_variants.csv")"
check R7 "the runner refuses a live run when the file differs from the dry run" "$( { [ $RC -eq 2 ] && echo "$OUT" | grep -q 'changed since the dry run'; } && echo 0 || echo 1)"
boot R8 live boot_valid.csv --approved-admins-sha256 "$PIN" --confirm-target "hrdb27@5432" --confirm-sysid "$SYSID" --users-sha256 "$(sha "$IN/boot_valid.csv")"
check R8 "a live run naming another target is refused by the database script" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'BOOTSTRAP|REFUSED|a live run needs'; } && echo 0 || echo 1)"
boot R9 live boot_valid.csv --approved-admins-sha256 "$PIN" --confirm-target "$TARGET" --confirm-sysid "$LIVE_5433_SYSID" --users-sha256 "$(sha "$IN/boot_valid.csv")"
check R9 "a live run with another cluster's system identifier is refused" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'BOOTSTRAP|REFUSED|a live run needs'; } && echo 0 || echo 1)"
su -d postgres -c "ALTER ROLE hrdb_seed SET session_replication_role = replica"
boot_live R10 boot_valid.csv
check R10 "refused when triggers would not fire (session_replication_role = replica preset for the role)" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'session_replication_role must be origin'; } && echo 0 || echo 1)"
su -d postgres -c "ALTER ROLE hrdb_seed RESET session_replication_role"
for trg in users:trg_users_two_active_admins_ins users:trg_users_audit users:trg_users_admin_actor_ins teams:trg_teams_audit users:trg_users_deactivate_owns_no_contacts; do
  t=${trg%%:*}; g=${trg#*:}
  su -c "ALTER TABLE $t DISABLE TRIGGER $g"
  boot_live "R11:$g" boot_valid.csv
  check "R11:$g" "refused while $g is disabled" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q '0007-0013 safeguards are not all in place'; } && echo 0 || echo 1)"
  su -c "ALTER TABLE $t ENABLE TRIGGER $g"
done
OTHER_TRG=$(su_ro -c "SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.users'::regclass AND NOT tgisinternal AND tgname NOT IN ('trg_users_two_active_admins_ins', 'trg_users_two_active_admins_upd', 'trg_users_two_active_admins_del', 'trg_users_audit', 'trg_users_admin_actor_ins', 'trg_users_admin_actor_upd', 'trg_users_admin_owns_no_contacts', 'trg_users_deactivate_owns_no_contacts') ORDER BY tgname LIMIT 1" | tr -d '\r')
[ -n "$OTHER_TRG" ] && su -c "ALTER TABLE users DISABLE TRIGGER $OTHER_TRG"
boot_live R12 boot_valid.csv
check R12 "refused while any other users trigger ($OTHER_TRG) is disabled" "$( { [ -n "$OTHER_TRG" ] && [ $RC -ne 0 ] && echo "$OUT" | grep -q '0007-0013 safeguards are not all in place'; } && echo 0 || echo 1)"
[ -n "$OTHER_TRG" ] && su -c "ALTER TABLE users ENABLE TRIGGER $OTHER_TRG"
seed R13 dry-run roster_valid.csv --after-bootstrap --approved-admins-sha256 "$PIN"
check R13 "the continuation is refused on an empty database (it needs the bootstrapped state)" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'after bootstrap: the database has 0 user(s)'; } && echo 0 || echo 1)"
seed R14 dry-run roster_valid.csv --approved-admins-sha256 "$PIN"
check R14 "run_seed.py refuses --approved-admins-sha256 without --after-bootstrap" "$( { [ $RC -eq 2 ] && echo "$OUT" | grep -q 'only used with --after-bootstrap'; } && echo 0 || echo 1)"
seed R15 dry-run roster_valid.csv --after-bootstrap
check R15 "run_seed.py refuses --after-bootstrap without the pin" "$( { [ $RC -eq 2 ] && echo "$OUT" | grep -q 'needs --approved-admins-sha256'; } && echo 0 || echo 1)"
check R16 "the refusals wrote nothing: $(rows)" "$( { [ "$(rows)" = "$BASE" ]; } && echo 0 || echo 1)"
OUT=$(python -I "$REPO/db/seed/run_bootstrap_admins.py" dry-run --users "$IN/boot_valid.csv" --psql "$PGBIN/psql.exe" --host 127.0.0.1 --port "$PORT" \
      --dbname "host=127.0.0.1 port=$PORT dbname=$DB" --approved-admins-sha256 "$PIN" 2>&1); RC=$?; keep_out R17
check R17 "the bootstrap runner refuses a connection string as --dbname" "$( { [ $RC -eq 2 ] && echo "$OUT" | grep -q 'no connection string' && ! echo "$OUT" | grep -q 'BOOTSTRAP|'; } && echo 0 || echo 1)"
OUT=$(python -I "$REPO/db/seed/run_seed.py" dry-run --users "$IN/roster_valid.csv" --teams "$IN/teams.txt" --psql "$PGBIN/psql.exe" \
      --host "127.0.0.1,127.0.0.2" --port "$PORT" --dbname "$DB" 2>&1); RC=$?; keep_out R18
check R18 "the full seed runner refuses a host list as --host" "$( { [ $RC -eq 2 ] && echo "$OUT" | grep -q 'no connection string'; } && echo 0 || echo 1)"
OUT=$(python -I "$REPO/db/seed/run_bootstrap_admins.py" dry-run --users "$IN/boot_valid.csv" --psql "$PGBIN/psql.exe" --host "postgresql://127.0.0.1:$PORT/$DB" \
      --port "$PORT" --dbname "$DB" --approved-admins-sha256 "$PIN" 2>&1); RC=$?; keep_out R19
check R19 "the bootstrap runner refuses a URI as --host" "$( { [ $RC -eq 2 ] && echo "$OUT" | grep -q 'no connection string'; } && echo 0 || echo 1)"
STRIPPED=$(PGHOSTADDR=192.0.2.1 PGSERVICEFILE=x PGSYSCONFDIR=x PGOPTIONS=x PGHOST=x PGPORT=1 PGDATABASE=x PGUSER=x PGSERVICE=x PSQLRC=x PGPASSWORD=x \
  python -I -c "import importlib.util as u, sys; sys.dont_write_bytecode=True; s=u.spec_from_file_location('rs', sys.argv[1]); m=u.module_from_spec(s); s.loader.exec_module(m); e=m.psql_env(); print(','.join(sorted(k for k in ('PGHOSTADDR','PGSERVICEFILE','PGSYSCONFDIR','PGOPTIONS','PGHOST','PGPORT','PGDATABASE','PGUSER','PGSERVICE','PSQLRC','PGPASSWORD') if k in e)) or 'none')" "$REPO/db/seed/run_seed.py" 2>&1 | tr -d '\r')
check R20 "psql runs without any connection-steering variable (PGHOSTADDR, PGSERVICEFILE, PGSYSCONFDIR, PGOPTIONS, PGHOST, ...): left = $STRIPPED" "$( { [ "$STRIPPED" = none ]; } && echo 0 || echo 1)"
OUT=$(PGHOSTADDR=192.0.2.1 PGCONNECT_TIMEOUT=5 PGOPTIONS='-c session_replication_role=replica' PGDATABASE=postgres \
      python -I "$REPO/db/seed/run_bootstrap_admins.py" dry-run --users "$IN/boot_valid.csv" --psql "$PGBIN/psql.exe" --host 127.0.0.1 --port "$PORT" \
      --dbname "$DB" --approved-admins-sha256 "$PIN" 2>&1); RC=$?; keep_out R21
check R21 "with PGHOSTADDR, PGOPTIONS and PGDATABASE pointing elsewhere, the dry run still reaches $TARGET only" \
  "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q "BOOTSTRAP|MODE|DRY RUN on $TARGET" && [ "$(rows)" = "$BASE" ]; } && echo 0 || echo 1)"

# ---- 4. Invalid identities (each run LIVE with matching hashes): rejected, nothing written ------
bad() {   # bad <id> <file> <expected text> <description>
  boot_live "$1" "$2"
  check "$1" "$4: rejected" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -qF -- "$3"; } && echo 0 || echo 1)"
  check "$1w" "$4: nothing written" "$( { [ "$(rows)" = "$BASE" ]; } && echo 0 || echo 1)"
}
bad V1  boot_unapproved_pair.csv "not the approved pair"                           "two valid admins who are not the approved pair"
bad V2  boot_one_unapproved.csv  "not the approved pair"                           "one approved admin and one other"
bad V3  boot_one.csv             "exactly 2 users, both admins (found 1)"          "only one admin"
bad V4  boot_three.csv           "exactly 2 users, both admins (found 3)"          "three admins"
bad V5  boot_role_ed.csv         "row 3|role must be admin"                        "role ed"
bad V6  boot_role_member.csv     "row 3|role must be admin"                        "role member"
bad V7  boot_team.csv            "row 3|an admin must have an empty team"          "an admin with a team"
bad V8  boot_name_missing.csv    "row 3|name is missing"                           "missing name"
bad V9  boot_name_zero_width.csv "row 3|name contains a control"                   "zero-width space in a name"
bad V10 boot_bad_domain.csv      "ending exactly in @svce.ac.in"                   "another domain"
bad V11 boot_domain_suffix.csv   "ending exactly in @svce.ac.in"                   "@svce.ac.in followed by more text"
bad V12 boot_dup.csv             "row 3|email repeats row 2"                       "the same email twice (case and spaces differ)"
boot_live V13 boot_valid.csv "$OTHERPIN"
check V13 "the approved pair with another pin is rejected" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'not the approved pair'; } && echo 0 || echo 1)"

# ---- 5. Dry runs -----------------------------------------------------------------------------------
for f in boot_valid.csv boot_variants.csv; do
  boot "D:$f" dry-run "$f" --approved-admins-sha256 "$PIN"
  check "D:$f" "dry run of $f: VALID, the approved pair, nothing written" \
    "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'BOOTSTRAP|DRY RUN|VALID' && echo "$OUT" | grep -q 'the approved pair' && [ "$(rows)" = "$BASE" ]; } && echo 0 || echo 1)"
done

# ---- 6. Rollback: a failure after both inserts leaves nothing ------------------------------------
fail_trigger 2
boot_live X1 boot_valid.csv
check X1 "a failure after both admins were inserted aborts the bootstrap" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'injected failure'; } && echo 0 || echo 1)"
check X2 "the rollback left no user, team or audit row: $(rows)" "$( { [ "$(rows)" = "$BASE" ]; } && echo 0 || echo 1)"
drop_fail_trigger

# ---- 7. Live bootstrap ---------------------------------------------------------------------------
boot_live L1 boot_variants.csv
check L1 "live bootstrap of boot_variants.csv (BOM, header order, case, spaces, NBSP) commits" "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'BOOTSTRAP|COMMITTED|2 approved admins'; } && echo 0 || echo 1)"
EXPECTED_ADMINS="admin|true|-|seedtest.admin1@svce.ac.in|Synthetic Admin One
admin|true|-|seedtest.admin2@svce.ac.in|Synthetic Admin Two"
check L2 "exactly the two approved admins are stored, normalised, active, no team" "$( { [ "$(roster)" = "$EXPECTED_ADMINS" ]; } && echo 0 || echo 1)"
check L3 "no Google link, no team, no ED or member: $(su_ro -c "SELECT count(*) FILTER (WHERE google_sub IS NOT NULL) || '/' || (SELECT count(*) FROM teams) || '/' || count(*) FILTER (WHERE role <> 'admin') FROM users")" \
  "$( { [ "$(su_ro -c "SELECT count(*) FILTER (WHERE google_sub IS NOT NULL) || '/' || (SELECT count(*) FROM teams) || '/' || count(*) FILTER (WHERE role <> 'admin') FROM users")" = "0/0/0" ]; } && echo 0 || echo 1)"
check L4 "the audit log records both inserts by db:hrdb_seed (user.created/team.created/user.linked = $(audit))" "$( { [ "$(audit)" = "2/0/0" ]; } && echo 0 || echo 1)"
AFTER_BOOT=$(rows)

# ---- 8. Repeat execution is rejected safely -------------------------------------------------------
boot_live Q1 boot_valid.csv
check Q1 "a repeat live run is refused as ALREADY BOOTSTRAPPED" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'BOOTSTRAP|ALREADY BOOTSTRAPPED'; } && echo 0 || echo 1)"
boot Q2 dry-run boot_valid.csv --approved-admins-sha256 "$PIN"
check Q2 "a repeat dry run is refused the same way" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'ALREADY BOOTSTRAPPED'; } && echo 0 || echo 1)"
boot_live Q3 boot_unapproved_pair.csv "$OTHERPIN"
check Q3 "a bootstrap of another pair on the bootstrapped database is refused (not empty)" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'only runs on an empty database'; } && echo 0 || echo 1)"
check Q4 "the repeats wrote nothing: $(rows)" "$( { [ "$(rows)" = "$AFTER_BOOT" ]; } && echo 0 || echo 1)"

# ---- 9. The invariant holds after the bootstrap ----------------------------------------------------
OUT=$(su -c "SET log_min_error_statement = panic" -c "INSERT INTO users (name, email, role) VALUES ('Synthetic Admin Three', 'seedtest.admin3@svce.ac.in', 'admin')" 2>&1); RC=$?
check I1 "a third active admin is refused at commit (0007)" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'exactly two active admins'; } && echo 0 || echo 1)"
OUT=$(su -c "SET log_min_error_statement = panic" -c "UPDATE users SET is_active = false WHERE email = 'seedtest.admin2@svce.ac.in'" 2>&1); RC=$?
check I2 "deactivating one of the two admins is refused (0007)" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'exactly two active admins'; } && echo 0 || echo 1)"
check I3 "both attempts changed nothing" "$( { [ "$(roster)" = "$EXPECTED_ADMINS" ] && [ "$(rows)" = "$AFTER_BOOT" ]; } && echo 0 || echo 1)"

# ---- 9b. Production order: the role is removed after the bootstrap; recovery BEFORE any sign-in ----
unprov
check E1 "remove_seed_role.sql removes hrdb_seed after the bootstrap (procedure step P7)" "$( { echo "$OUT" | grep -q 'SEEDROLE|REMOVED' && ! role_exists; } && echo 0 || echo 1)"
prov
check E2 "default provisioning is refused on the bootstrapped database (unchanged rule)" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'users or teams already has rows' && ! role_exists; } && echo 0 || echo 1)"
recover
check E3 "pre-sign-in recovery, check mode: passes on the bootstrapped database (nobody has signed in)" \
  "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'RECOVER|CHECK PASSED|2 users and 0 teams'; } && echo 0 || echo 1)"
recover -v mode=delete
check E4 "pre-sign-in recovery, delete mode: users and teams are empty again" "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'RECOVER|DONE' && [ "$(rows | cut -d, -f1,2,4)" = "0,0,0" ]; } && echo 0 || echo 1)"
prov
check E5 "after recovery the role can be provisioned again (default mode, empty database)" "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'SEEDROLE|CREATED'; } && echo 0 || echo 1)"
tc_set_password hrdb_seed
boot_live E6 boot_valid.csv
check E6 "the bootstrap runs again after recovery and stores exactly the approved pair" "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'BOOTSTRAP|COMMITTED' && [ "$(roster)" = "$EXPECTED_ADMINS" ] && [ "$(audit)" = "2/0/0" ] && [ "$(audit_per_row)" = "0/0" ]; } && echo 0 || echo 1)"
unprov
check E7 "the role is removed again (procedure step P7)" "$( { echo "$OUT" | grep -q 'SEEDROLE|REMOVED' && ! role_exists; } && echo 0 || echo 1)"

# ---- 10. Both admins sign in (the backend's own path, committed) ----------------------------------
signin() {   # signin <email> <sub>: hrdb_auth.login_google as hrdb_login, COMMITTED
  local h; h=$(python -c "import os; print(os.urandom(32).hex())")
  pg -U postgres -d "$DB" -At -q 2>&1 <<SQL | tr -d '\r'
BEGIN;
SET LOCAL SESSION AUTHORIZATION hrdb_login;
SELECT 'login=' || outcome FROM hrdb_auth.login_google('$2', '$1', decode('$h', 'hex'), interval '12 hours', interval '2 hours', 'bootstrap-test', '127.0.0.1');
COMMIT;
SQL
}
A1=$(signin seedtest.admin1@svce.ac.in bootstrap-test-sub-1); A2=$(signin seedtest.admin2@svce.ac.in bootstrap-test-sub-2)
check A1 "both bootstrapped admins sign in ($A1, $A2), linking their Google identity" "$( { [ "$A1" = "login=ok" ] && [ "$A2" = "login=ok" ] && [ "$(audit)" = "2/0/2" ]; } && echo 0 || echo 1)"
OUT=$(signin seedtest.t1.ed@svce.ac.in bootstrap-test-sub-3)
check A2 "an ED of the roster is not registered yet: $OUT" "$( { [ "$OUT" = "login=not_registered" ]; } && echo 0 || echo 1)"
ADMINS_BEFORE=$(admin_rows)
SIGNED_IN=$(rows)
SESS_BEFORE=$(sessions)
recover
check H1 "post-sign-in: recover_initial_seed.sql refuses (Google identity linked, sessions exist)" \
  "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'has linked a Google identity' && echo "$OUT" | grep -q 'sign-in sessions exist' && [ "$(rows)" = "$SIGNED_IN" ]; } && echo 0 || echo 1)"
"$PGBIN/pg_dump" -h 127.0.0.1 -p "$PORT" -U postgres -d "$DB" -Fc -f "$WORK/pre-continuation.dump" >"$WORK/dump.log" 2>&1; RC=$?
check H2 "a backup is taken before the continuation (no seed role exists, as in the procedure)" "$( { [ $RC -eq 0 ] && [ -s "$WORK/pre-continuation.dump" ]; } && echo 0 || echo 1)"
prov
check H3 "default provisioning is still refused with the two admins present" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'users or teams already has rows' && ! role_exists; } && echo 0 || echo 1)"
prov -v after_bootstrap=yes
check H4 "provisioning with after_bootstrap=yes is allowed in exactly the bootstrapped state" "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'SEEDROLE|CREATED'; } && echo 0 || echo 1)"
tc_set_password hrdb_seed

# ---- 11. Full-roster continuation: refusals --------------------------------------------------------
seed C1 dry-run roster_valid.csv
check C1 "the full seed WITHOUT --after-bootstrap still refuses a non-empty database (unchanged)" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'the initial seed only runs on an empty database'; } && echo 0 || echo 1)"
seed C2 dry-run roster_valid.csv --after-bootstrap --approved-admins-sha256 "$OTHERPIN"
check C2 "after bootstrap with another pin: refused (admins and file are not the approved pair)" \
  "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'the bootstrapped admins are not the approved pair' && echo "$OUT" | grep -q "the file's admin rows are not the approved pair"; } && echo 0 || echo 1)"
seed C3 dry-run roster_admin_name_differs.csv --after-bootstrap --approved-admins-sha256 "$PIN"
check C3 "a roster whose admin name differs from the bootstrapped admin: refused" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q "differ from the file's admin rows"; } && echo 0 || echo 1)"
seed C4 dry-run roster_admin_email_differs.csv --after-bootstrap --approved-admins-sha256 "$PIN"
check C4 "a roster with another admin email (an admin replaced): refused" \
  "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q "differ from the file's admin rows" && echo "$OUT" | grep -q "file's admin rows are not the approved pair"; } && echo 0 || echo 1)"
seed C5 dry-run roster_91.csv --after-bootstrap --approved-admins-sha256 "$PIN"
check C5 "the full roster rules still apply (91 users): refused" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'exactly 92 users (found 91)'; } && echo 0 || echo 1)"
seed C6 dry-run roster_admin_as_member.csv --after-bootstrap --approved-admins-sha256 "$PIN"
check C6 "a roster that makes a bootstrapped admin a member: refused" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'expected exactly 2 admins (found 1)'; } && echo 0 || echo 1)"
check C7 "the continuation refusals wrote nothing and the admins are unchanged" "$( { [ "$(rows)" = "$SIGNED_IN" ] && [ "$(admin_rows)" = "$ADMINS_BEFORE" ]; } && echo 0 || echo 1)"

# ---- 12. Continuation: dry run, rollback, live ------------------------------------------------------
seed C8 dry-run roster_valid.csv --after-bootstrap --approved-admins-sha256 "$PIN"
check C8 "after-bootstrap dry run: VALID, adds 90 users, nothing written" \
  "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'SEED|DRY RUN|VALID|after bootstrap: adds 90 users' && [ "$(rows)" = "$SIGNED_IN" ]; } && echo 0 || echo 1)"
fail_trigger 92
cont_live X3 roster_valid.csv
check X3 "a failure after all 90 inserts aborts the continuation" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'injected failure'; } && echo 0 || echo 1)"
check X4 "the rollback left no team, ED, member or audit row, and the admins unchanged: $(rows)" \
  "$( { [ "$(rows)" = "$SIGNED_IN" ] && [ "$(admin_rows)" = "$ADMINS_BEFORE" ]; } && echo 0 || echo 1)"
drop_fail_trigger
cont_live L5 roster_valid.csv
check L5 "live continuation commits: 2 admins kept, 6 EDs and 84 members added" "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'SEED|COMMITTED|92 users (2 bootstrapped admins kept unchanged'; } && echo 0 || echo 1)"
check L6 "92 users and 6 teams, 2 sessions kept: $(rows)" "$( { [ "$(rows | cut -d, -f1,2,4)" = "92,6,2" ]; } && echo 0 || echo 1)"
check L7 "the two admin rows are byte-for-byte unchanged (same ids, Google link, timestamps)" "$( { [ "$(admin_rows)" = "$ADMINS_BEFORE" ]; } && echo 0 || echo 1)"
check L8 "no admin was duplicated: $(su_ro -c "SELECT count(*) || '/' || count(DISTINCT email) FROM users WHERE role = 'admin'") admins" \
  "$( { [ "$(su_ro -c "SELECT count(*) || '/' || count(DISTINCT email) FROM users WHERE role = 'admin'")" = "2/2" ]; } && echo 0 || echo 1)"
check L9 "the audit log: 92 user.created (2 + 90) and 6 team.created by db:hrdb_seed, 2 sign-in links ($(audit))" "$( { [ "$(audit)" = "92/6/2" ]; } && echo 0 || echo 1)"
check L9b "every user and every team has exactly one creation audit row by db:hrdb_seed (users/teams without: $(audit_per_row))" "$( { [ "$(audit_per_row)" = "0/0" ]; } && echo 0 || echo 1)"
check L7b "both admins' sign-in sessions are exactly as before (count and content)" "$( { [ "$(sessions)" = "$SESS_BEFORE" ]; } && echo 0 || echo 1)"
AFTER_CONT=$(rows)
cont_live Q5 roster_valid.csv
check Q5 "a repeat continuation is refused (the database is past the bootstrapped state) and writes nothing" \
  "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'after bootstrap: the database has 6 team(s)' && [ "$(rows)" = "$AFTER_CONT" ]; } && echo 0 || echo 1)"
boot_live Q6 boot_valid.csv
check Q6 "a bootstrap after the full seed is refused and writes nothing" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'only runs on an empty database' && [ "$(rows)" = "$AFTER_CONT" ]; } && echo 0 || echo 1)"
OUT=$(su -c "SET log_min_error_statement = panic" -c "INSERT INTO users (name, email, role) VALUES ('Synthetic Admin Three', 'seedtest.admin3@svce.ac.in', 'admin')" 2>&1); RC=$?
check I4 "after the full seed a third active admin is still refused (0007)" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'exactly two active admins'; } && echo 0 || echo 1)"

# ---- 13. Clean-up path and personal-data checks ------------------------------------------------
OUT=$(pg -U postgres -d "$DB" -v confirm_target="$TARGET" -v confirm_sysid="$SYSID" -f "$REPO/db/seed/remove_seed_role.sql" 2>&1)
check Z1 "the unchanged remove_seed_role.sql removes hrdb_seed" "$( { echo "$OUT" | grep -q 'SEEDROLE|REMOVED' && [ -z "$(su_ro -c "SELECT 1 FROM pg_roles WHERE rolname = 'hrdb_seed'")" ]; } && echo 0 || echo 1)"
VR=$(PGOPTIONS='-c default_transaction_read_only=on' pg -U postgres -d "$DB" -At -v expect_seed=on -f "$REPO/deploy/sql/verify_release.sql" 2>&1 | tr -d '\r' | grep -E 'RELEASE\|(VERDICT|FAIL)' | tr '\n' ' ')
check L10 "after the seed role is removed, deploy/sql/verify_release.sql with the seed expected: $VR" "$( { echo "$VR" | grep -q 'RELEASE|VERDICT|OK'; } && echo 0 || echo 1)"

# ---- 13b. Rollback of a committed continuation AFTER sign-in: restore the pre-continuation backup -------
prov -v after_bootstrap=yes
check H5 "after the full seed, after_bootstrap provisioning is refused (not the bootstrapped state)" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'after_bootstrap=yes needs exactly the bootstrapped state' && ! role_exists; } && echo 0 || echo 1)"
recover
check H6 "after the full seed and sign-in, recover_initial_seed.sql refuses" "$( { [ $RC -ne 0 ] && echo "$OUT" | grep -q 'RECOVER|REFUSED'; } && echo 0 || echo 1)"
"$PGBIN/pg_restore" -h 127.0.0.1 -p "$PORT" -U postgres -d "$DB" --clean --if-exists --single-transaction --exit-on-error "$WORK/pre-continuation.dump" >"$WORK/restore-pre-continuation.log" 2>&1; RC=$?
check H7 "pg_restore --clean --if-exists --single-transaction of the pre-continuation backup succeeds" "$( { [ $RC -eq 0 ]; } && echo 0 || echo 1)"
check H8 "after the restore: the signed-in bootstrapped state again ($(rows)), admins and sessions exactly as before" \
  "$( { [ "$(rows)" = "$SIGNED_IN" ] && [ "$(admin_rows)" = "$ADMINS_BEFORE" ] && [ "$(sessions)" = "$SESS_BEFORE" ]; } && echo 0 || echo 1)"
VR2=$(PGOPTIONS='-c default_transaction_read_only=on' pg -U postgres -d "$DB" -At -v expect_seed=off -f "$REPO/deploy/sql/verify_release.sql" 2>&1 | tr -d '\r' | grep -E 'RELEASE\|(VERDICT|FAIL)' | tr '\n' ' ')
check H9 "after the restore, deploy/sql/verify_release.sql: $VR2" "$( { echo "$VR2" | grep -q 'RELEASE|VERDICT|OK'; } && echo 0 || echo 1)"
check Z2 "no runner output line contains a synthetic email or name" "$( { ! printf '%s' "$ALL_OUT" | grep -iqE 'seedtest|synthetic (admin|ed|member|other)|gmail\.com'; } && echo 0 || echo 1)"
check Z3 "the server log contains no synthetic email or name" "$( { [ "$(tc_log_hits 'seedtest|synthetic (admin|ed|member|other)|gmail\.com')" = 0 ]; } && echo 0 || echo 1)"
check Z4 "no __pycache__ was written into the repository" "$( { [ -z "$(find "$REPO/db/seed" "$REPO/tests/db/seed" -name __pycache__ 2>/dev/null)" ]; } && echo 0 || echo 1)"

echo "BOOTSTRAP-TEST|RESULT|$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
