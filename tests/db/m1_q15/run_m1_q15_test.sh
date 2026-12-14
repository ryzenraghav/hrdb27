#!/usr/bin/env bash
# M-1 (migration 0012) and Q-15 (migration 0013) on a THROWAWAY cluster (127.0.0.1:5486; never
# 5432/5433/5491). Run from anywhere:  bash tests/db/m1_q15/run_m1_q15_test.sh   (exit 0 = all passed)
# Real role logins: sessions are minted by the hrdb_login login (hrdb_auth.login_google) and every
# act is a separate hrdb_app login that verifies its identity with hrdb_auth.begin_request.
# Synthetic users only. Tokens stay in $WORK (deleted at the end), never printed.
#
# Environment (all optional; the defaults are the Windows development machine's):
#   PGBIN   PostgreSQL 19 bin folder   (default "/c/Program Files/PostgreSQL/19/bin";
#           on Linux e.g. /usr/lib/postgresql/19/bin)
#   BACKUP  the approved pre-0005/0006 backup of hrdb27 (default the file in ~/hrdb27-backups). Its
#           SHA-256 is fixed below and always checked, so another path must hold the same bytes.
#   PORT    throwaway port (default 5486; 5432, 5433 and 5491 are refused)
#   WORK    a new or empty folder for the cluster (default: a new temporary folder; deleted at the end)
# The repository is the folder three levels up from this script, so it runs from a copy or a clone.
set -u
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
PGBIN=${PGBIN:-"/c/Program Files/PostgreSQL/19/bin"}
PORT=${PORT:-5486}
case "$PORT" in 5432|5433|5491) echo "STOP|port $PORT is not a throwaway port"; exit 2;; esac
UP="$REPO/db/migrations/20261214_0012_hr_pitch_admin_writes.sql"
DOWN="$REPO/db/rollback/20261214_0012_hr_pitch_admin_writes.down.sql"
UP13="$REPO/db/migrations/20261214_0013_deactivation_requires_handover.sql"
DOWN13="$REPO/db/rollback/20261214_0013_deactivation_requires_handover.down.sql"
BACKUP=${BACKUP:-"$HOME/hrdb27-backups/hrdb27-pre-0005-0006-20261211-143940.dump"}
BACKUP_SHA=4a095193db7cdb325751e619b7b2a33ab7c0c0aa77a3de2e18981c1bbfe1d6e1
M="$REPO/db/migrations"
[ -f "$REPO/db/CHECKSUMS.sha256" ] || { echo "STOP|not an HRDB repository: $REPO"; exit 2; }
{ [ -x "$PGBIN/psql" ] || [ -x "$PGBIN/psql.exe" ]; } || { echo "STOP|no psql in PGBIN ($PGBIN)"; exit 2; }
WORK=${WORK:-$(mktemp -d)}
unset PGPASSWORD PGOPTIONS PGHOST PGPORT PGUSER PGDATABASE PSQLRC PGSERVICE
die() { echo "STOP|$*"; exit 2; }
PASS=0; FAIL=0
check() { if [ "$3" = 0 ]; then PASS=$((PASS+1)); echo "PASS|$1|$2"; else FAIL=$((FAIL+1)); echo "FAIL|$1|$2"; fi; }
ok() { [ "$1" = "$2" ] && echo 0 || echo 1; }
. "$REPO/tests/db/lib/throwaway_cluster.sh"
tc_guard
echo "$BACKUP_SHA  $BACKUP" | sha256sum -c --quiet >/dev/null 2>&1 || die "backup missing or not the approved file"
( cd "$REPO" && sha256sum -c --quiet db/CHECKSUMS.sha256 ) >/dev/null 2>&1 || die "db/CHECKSUMS.sha256 does not verify"
for f in 20261214_0012_hr_pitch_admin_writes 20261214_0013_deactivation_requires_handover; do
  grep -q " \*db/migrations/$f.sql\$" "$REPO/db/CHECKSUMS.sha256" && grep -q " \*db/rollback/$f.down.sql\$" "$REPO/db/CHECKSUMS.sha256" \
    || die "$f is not pinned in db/CHECKSUMS.sha256"
done
while IFS=: read -r f want; do [ "$(sha256sum "$REPO/$f" | cut -c1-64)" = "$want" ] || die "$f is not the reviewed file"; done <<EOF
db/migrations/20261212_0007_two_active_admins.sql:f3e5f6a572e9aec108ab5a0f4334667f9811762d72e433759527ffa8e5e64e08
db/migrations/20261213_0008_contact_integrity.sql:c78543f3eed3f66cd28fbc3a7822bc8088b7361667620fd2528f259d73b86513
db/migrations/20261213_0009_audit_and_contact_lifecycle.sql:c9764b80eb7798cb92125e08b56d83f88c12f0be40ce3a23de0ca353141e3c88
db/migrations/20261213_0010_concurrency_and_ownership_guards.sql:e77b2882965482649bea2f280e3f2ab02d321e40e1e2a6c65e16ff37b190224c
db/migrations/20261213_0011_identity_and_integrity_hardening.sql:996459fb4af9cf775898a25a77ced3f1a0d7ae60d02828ca5d33ac1c49d219e4
EOF
pg() { "$PGBIN/psql" -X -w -h 127.0.0.1 -p "$PORT" "$@"; }
su() { pg -U postgres -d hrdb27 -At -q -v ON_ERROR_STOP=1 "$@"; }
tc_init; trap tc_cleanup EXIT; tc_start
pg -U postgres -q -d postgres -v ON_ERROR_STOP=1 -c "CREATE ROLE hrdb_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT" \
  -c "CREATE ROLE hrdb_login LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT" -c "CREATE DATABASE hrdb27" || die roles
tc_set_password hrdb_app; tc_set_password hrdb_login
"$PGBIN/pg_restore" -h 127.0.0.1 -p "$PORT" -U postgres -d hrdb27 --exit-on-error "$BACKUP" >/dev/null 2>&1 || die restore
for f in 20261211_0005_contact_ownership_rules 20261211_0006_revoke_sessions_on_deactivation 20261212_0007_two_active_admins \
         20261213_0008_contact_integrity 20261213_0009_audit_and_contact_lifecycle 20261213_0010_concurrency_and_ownership_guards \
         20261213_0011_identity_and_integrity_hardening; do
  su --single-transaction -f "$M/$f.sql" >/dev/null 2>&1 || die "apply $f"
done
echo "M1Q15|start $(date '+%F %T')|throwaway hrdb27@127.0.0.1:$PORT at 0011"

# ---- fixtures (synthetic) ----------------------------------------------------------------------
A1=aaaaaaaa-0000-4000-8000-000000000001; A2=aaaaaaaa-0000-4000-8000-000000000002
EDA=aaaaaaaa-0000-4000-8000-000000000011; EDB=aaaaaaaa-0000-4000-8000-000000000021
MA1=aaaaaaaa-0000-4000-8000-000000000012; EDOFF=aaaaaaaa-0000-4000-8000-000000000031
su <<SQL >/dev/null || die fixtures
SET hrdb.system_actor = 'm1-fixture';
INSERT INTO public.users (id, name, email, role) VALUES
 ('$A1', 'M1 Admin One', 'm1-admin1@svce.ac.in', 'admin'), ('$A2', 'M1 Admin Two', 'm1-admin2@svce.ac.in', 'admin'),
 ('$EDA', 'M1 ED A', 'm1-ed-a@svce.ac.in', 'ed'), ('$EDB', 'M1 ED B', 'm1-ed-b@svce.ac.in', 'ed'),
 ('$EDOFF', 'M1 ED Spare', 'm1-ed-spare@svce.ac.in', 'ed');
INSERT INTO public.teams (id, name, ed_id) VALUES
 ('bbbbbbbb-0000-4000-8000-000000000001', 'M1 Team A', '$EDA'), ('bbbbbbbb-0000-4000-8000-000000000002', 'M1 Team B', '$EDB');
UPDATE public.users SET team_id = 'bbbbbbbb-0000-4000-8000-000000000001' WHERE id = '$EDA';
UPDATE public.users SET team_id = 'bbbbbbbb-0000-4000-8000-000000000002' WHERE id = '$EDB';
INSERT INTO public.users (id, name, email, role, team_id) VALUES ('$MA1', 'M1 Member A1', 'm1-m-a1@svce.ac.in', 'member', 'bbbbbbbb-0000-4000-8000-000000000001');
INSERT INTO public.hr_pitch (id, section_title, body, display_order) VALUES
 ('cccccccc-0000-4000-8000-000000000001', 'M1 Opening', 'synthetic opening', 1),
 ('cccccccc-0000-4000-8000-000000000002', 'M1 Closing', 'synthetic closing', 2);
SQL
P1=cccccccc-0000-4000-8000-000000000001; P2=cccccccc-0000-4000-8000-000000000002

# Sessions: minted by the REAL hrdb_login login (as the backend's sign-in connection does).
mint() {   # mint <name> <email>; token hash in $WORK/tok_<name>, session id in $WORK/sid_<name>
  local h; h=$(python -c "import os; print(os.urandom(32).hex())"); printf '%s' "$h" > "$WORK/tok_$1"
  pg -U hrdb_login -d hrdb27 -At -q -v ON_ERROR_STOP=1 <<SQL > "$WORK/mint_$1" 2>&1
SELECT outcome || '|' || coalesce(new_session_id::text, '') FROM hrdb_auth.login_google('m1-sub-$1', '$2', decode('$h', 'hex'), interval '4 hours', interval '4 hours', 'm1-test', '127.0.0.1');
SQL
  grep -q '^ok|' "$WORK/mint_$1" || die "sign-in for $1 failed: $(cut -d'|' -f1 "$WORK/mint_$1")"
  cut -d'|' -f2 "$WORK/mint_$1" > "$WORK/sid_$1"
}
mint admin1 m1-admin1@svce.ac.in; mint admin2 m1-admin2@svce.ac.in; mint eda m1-ed-a@svce.ac.in
mint edb m1-ed-b@svce.ac.in; mint ma1 m1-m-a1@svce.ac.in
check S0 "5 sessions minted through a real hrdb_login login" "$(ok "$(su -c "SELECT count(*) FROM hrdb_auth.sessions")" 5)"

# act <name> : SQL on stdin, one REAL hrdb_app login, identity verified by begin_request, COMMIT.
# Prints "id=<user>" then each result; an error prints "ERR=<sqlstate>" (via VERBOSITY sqlstate).
act() {
  { echo "\\set VERBOSITY sqlstate"; echo "BEGIN${ISO:+ ISOLATION LEVEL $ISO};"
    echo "SELECT 'id=' || coalesce(hrdb_auth.begin_request(decode('$(cat "$WORK/tok_$1")', 'hex'))::text, 'none');"
    cat; echo "COMMIT;"; } | pg -U hrdb_app -d hrdb27 -At -q 2>&1 | tr -d '\r' | sed 's/^ERROR:  /ERR=/' | tr '\n' ';'
}
ins()  { act "$1" <<SQL
WITH r AS (INSERT INTO public.hr_pitch (section_title, body, display_order) VALUES ('M1 by $1 $2', 'synthetic', 5) RETURNING 1) SELECT 'ins=' || count(*) FROM r;
SQL
}
upd()  { act "$1" <<SQL
WITH r AS (UPDATE public.hr_pitch SET body = 'changed by $1' WHERE id = '$P1' RETURNING 1) SELECT 'upd=' || count(*) FROM r;
SQL
}
del()  { act "$1" <<SQL
WITH r AS (DELETE FROM public.hr_pitch WHERE id = '$P2' RETURNING 1) SELECT 'del=' || count(*) FROM r;
SQL
}
reads() { act "$1" <<'SQL'
SELECT 'read=' || count(*) || ':' || coalesce(string_agg(section_title, ',' ORDER BY display_order, section_title), '') FROM public.hr_pitch;
SQL
}
state() { su -c "SELECT md5(coalesce(string_agg(id || '|' || section_title || '|' || body || '|' || display_order || '|' || coalesce(updated_by::text, '-') || '|' || updated_at, ',' ORDER BY id), '')) || '/' || (SELECT count(*) FROM public.audit_log WHERE entity_type = 'hr_pitch_section') FROM public.hr_pitch"; }
fp() { su -c "SET search_path = pg_catalog, pg_temp; SELECT md5(string_agg(c.relname || '|' || p.polname || '|' || coalesce(pg_get_expr(p.polqual, p.polrelid), '-') || '|' || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '-'), E'\n' ORDER BY c.relname, p.polname)) FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid WHERE c.relnamespace = 'public'::regnamespace"; }
pitchpol() { su -c "SET search_path = pg_catalog, pg_temp; SELECT string_agg(p.polname || ' ' || p.polcmd::text || ' USING ' || coalesce(pg_get_expr(p.polqual, p.polrelid), '-') || ' CHECK ' || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '-'), E'\n' ORDER BY p.polname) FROM pg_policy p WHERE p.polrelid = 'public.hr_pitch'::regclass"; }

# ---- 1. Before 0012 (at 0011): the gap, then everything rolled back ------------------------------
FP11=$(fp)
check B0 "starting policy fingerprint is the reviewed 0011 one" "$(ok "$FP11" 73185b7d4044e0ad8fa931fb4b079934)"
POL11=$(pitchpol); echo "POLICIES-0011|$(echo "$POL11" | tr '\n' '#')"
BEFORE_STATE=$(state)
for who in admin1 eda edb ma1; do R=$(reads $who); echo "READ-0011|$who|$R"; echo "$R" > "$WORK/read11_$who"; done
gap=$(act eda <<SQL
WITH r AS (INSERT INTO public.hr_pitch (section_title, body) VALUES ('M1 gap', 'x') RETURNING 1) SELECT 'ins=' || count(*) FROM r;
ROLLBACK; BEGIN;
SQL
)
echo "GAP-0011|eda|$gap"
check B1 "at 0011 an ED's verified session can still INSERT a pitch section (the gap M-1 closes; rolled back)" "$( { echo "$gap" | grep -q 'ins=1'; } && echo 0 || echo 1)"
check B2 "the gap probe left nothing behind" "$(ok "$(state)" "$BEFORE_STATE")"

# ---- 2. Applying 0012: refusals first, then the real apply ---------------------------------------
OUT=$(su -f "$UP" 2>&1); check R1 "0012 refuses to run outside one transaction; nothing changed" "$( { echo "$OUT" | grep -q 'inside one transaction' && [ "$(fp)" = "$FP11" ]; } && echo 0 || echo 1)"
OUT=$(pg -U hrdb_app -d hrdb27 -At -q -v ON_ERROR_STOP=1 --single-transaction -f "$UP" 2>&1); check R2 "0012 refuses a non-postgres login (hrdb_app); nothing changed" "$( { echo "$OUT" | grep -qi 'run as postgres\|permission denied\|must be owner' && [ "$(fp)" = "$FP11" ]; } && echo 0 || echo 1)"
su --single-transaction -f "$UP" > "$WORK/apply.log" 2>&1; RC=$?
check A1 "0012 applies as postgres in one transaction (exit $RC)" "$(ok $RC 0)"
grep -hE "NOTICE|ERROR" "$WORK/apply.log" | sed 's/^/APPLY|/'
FP12=$(fp); echo "FP-0012|$FP12"
echo "POLICIES-0012|$(pitchpol | tr '\n' '#')"
OUT=$(su --single-transaction -f "$UP" 2>&1); check R3 "0012 refuses to run twice; nothing changed" "$( { echo "$OUT" | grep -q 'applied already' && [ "$(fp)" = "$FP12" ]; } && echo 0 || echo 1)"
check A2 "the select policy and every non-pitch policy are unchanged (0012's own post-check passed)" "$( { grep -q 'post-checks passed' "$WORK/apply.log"; } && echo 0 || echo 1)"

# ---- 3. After 0012: who may write -----------------------------------------------------------------
S0=$(state)
for who in eda edb ma1; do
  R=$(ins $who x); echo "INS|$who|$R"; check "W-ins-$who" "$who cannot INSERT (RLS 42501)" "$( { echo "$R" | grep -q 'ERR=42501'; } && echo 0 || echo 1)"
  R=$(upd $who);   echo "UPD|$who|$R"; check "W-upd-$who" "$who cannot UPDATE (0 rows)" "$( { echo "$R" | grep -q 'upd=0'; } && echo 0 || echo 1)"
  R=$(del $who);   echo "DEL|$who|$R"; check "W-del-$who" "$who cannot DELETE (0 rows)" "$( { echo "$R" | grep -q 'del=0'; } && echo 0 || echo 1)"
done
check W-none "after every refused attempt the pitch and its audit rows are unchanged" "$(ok "$(state)" "$S0")"
# An ED trying to reach another row through UPDATE ... WHERE true, and to bypass with a CTE on DELETE ... RETURNING
R=$(act eda <<'SQL'
WITH r AS (UPDATE public.hr_pitch SET display_order = display_order + 1 RETURNING 1) SELECT 'updall=' || count(*) FROM r;
WITH r AS (DELETE FROM public.hr_pitch RETURNING 1) SELECT 'delall=' || count(*) FROM r;
SQL
)
check W-bulk "ED bulk UPDATE and DELETE of every section touch 0 rows" "$( { echo "$R" | grep -q 'updall=0' && echo "$R" | grep -q 'delall=0'; } && echo 0 || echo 1)"
check W-none2 "still unchanged" "$(ok "$(state)" "$S0")"

# Forged identity (no session) and the sign-in role
R=$(printf "BEGIN;\nSELECT set_config('app.user_id', '%s', true);\nINSERT INTO public.hr_pitch (section_title, body) VALUES ('forged', 'x');\nROLLBACK;\n" "$A1" | pg -U hrdb_app -d hrdb27 -At -q -v VERBOSITY=sqlstate 2>&1 | tr -d '\r' | tr '\n' ';')
check W-forged "a hand-set ADMIN identity without a session cannot INSERT (42501)" "$( { echo "$R" | grep -q '42501'; } && echo 0 || echo 1)"
R=$(pg -U hrdb_login -d hrdb27 -At -q -c "SELECT count(*) FROM public.hr_pitch" 2>&1 | tr -d '\r')
check W-login "hrdb_login cannot even read hr_pitch (permission denied)" "$( { echo "$R" | grep -q 'permission denied'; } && echo 0 || echo 1)"

# Admin: create, edit, delete, committed
NEWR=$(act admin1 <<'SQL'
INSERT INTO public.hr_pitch (section_title, body, display_order) VALUES ('M1 Admin section', 'synthetic admin text', 3) RETURNING 'new=' || id;
SQL
)
NEWID=$(echo "$NEWR" | tr ';' '\n' | sed -n 's/^new=//p')
check W-admin-ins "Admin 1 can INSERT" "$( { [ -n "$NEWID" ]; } && echo 0 || echo 1)"
R=$(upd admin1); check W-admin-upd "Admin 1 can UPDATE (1 row)" "$( { echo "$R" | grep -q 'upd=1'; } && echo 0 || echo 1)"
R=$(del admin1); check W-admin-del "Admin 1 can DELETE (1 row)" "$( { echo "$R" | grep -q 'del=1'; } && echo 0 || echo 1)"
R=$(act admin2 <<SQL
WITH r AS (UPDATE public.hr_pitch SET section_title = 'M1 Admin section (edited)' WHERE id = '$NEWID' RETURNING 1) SELECT 'upd=' || count(*) FROM r;
SQL
)
check W-admin2 "Admin 2 can edit a section Admin 1 created" "$( { echo "$R" | grep -q 'upd=1'; } && echo 0 || echo 1)"
check W-stamp "updated_by is stamped with the last editor (Admin 2 / Admin 1), never supplied by the client" \
  "$(ok "$(su -c "SELECT (SELECT updated_by FROM public.hr_pitch WHERE id = '$NEWID') || '/' || (SELECT updated_by FROM public.hr_pitch WHERE id = '$P1')")" "$A2/$A1")"
R=$(act admin1 <<SQL
UPDATE public.hr_pitch SET updated_by = '$EDA' WHERE id = '$P1';
SQL
)
check W-stamp2 "even an Admin cannot set updated_by (column privilege, 42501)" "$( { echo "$R" | grep -q 'ERR=42501'; } && echo 0 || echo 1)"

# ---- 4. Audit events -----------------------------------------------------------------------------
AUD=$(su -F '|' <<SQL
SELECT a.action, coalesce(a.actor_id::text, '-'), coalesce(a.session_id::text, '-'), coalesce(a.system_actor, '-'), a.entity_id,
       coalesce(a.before::text, '-'), coalesce(a.after::text, '-'), coalesce(a.details::text, '-')
  FROM public.audit_log a WHERE a.entity_type = 'hr_pitch_section' AND a.system_actor IS DISTINCT FROM 'm1-fixture'
 ORDER BY a.id;
SQL
)
echo "$AUD" | sed 's/^/AUDIT|/'
SID1=$(cat "$WORK/sid_admin1"); SID2=$(cat "$WORK/sid_admin2")
check AU1 "exactly 4 pitch audit rows after the fixture: created, updated, deleted (Admin 1), updated (Admin 2); none for refused attempts" "$(ok "$(echo "$AUD" | grep -c .)" 4)"
check AU2 "the actions are section_created, section_updated, section_deleted, section_updated in order" \
  "$(ok "$(echo "$AUD" | cut -d'|' -f1 | tr '\n' ',')" "pitch.section_created,pitch.section_updated,pitch.section_deleted,pitch.section_updated,")"
check AU3 "each row names the Admin and that Admin's session, no system actor" \
  "$(ok "$(echo "$AUD" | cut -d'|' -f2-4 | tr '\n' ',')" "$A1|$SID1|-,$A1|$SID1|-,$A1|$SID1|-,$A2|$SID2|-,")"
check AU4 "entity ids: the new section, the edited section, the deleted section, the new section" \
  "$(ok "$(echo "$AUD" | cut -d'|' -f5 | tr '\n' ',')" "$NEWID,$P1,$P2,$NEWID,")"
check AU5 "the update row keeps only the changed body (before and after), with details {changed:[body]}" \
  "$( { echo "$AUD" | sed -n 2p | grep -q '|{"body": "synthetic opening"}|{"body": "changed by admin1"}|{"changed": \["body"\]}'; } && echo 0 || echo 1)"
check AU6 "the delete row keeps the deleted wording (before), no after" \
  "$( { echo "$AUD" | sed -n 3p | grep -q '"section_title": "M1 Closing"' && echo "$AUD" | sed -n 3p | cut -d'|' -f7 | grep -qx -- '-'; } && echo 0 || echo 1)"
R=$(act eda <<'SQL'
SELECT 'audit_seen=' || count(*) FROM public.audit_log;
SQL
)
check AU7 "an ED still cannot read the audit log (0 rows visible)" "$( { echo "$R" | grep -q 'audit_seen=0'; } && echo 0 || echo 1)"

# ---- 5. Reads unchanged -------------------------------------------------------------------------
NOW=$(su -c "SELECT count(*) || ':' || string_agg(section_title, ',' ORDER BY display_order, section_title) FROM public.hr_pitch")
for who in admin1 admin2 eda edb ma1; do
  R=$(reads $who); echo "READ-0012|$who|$R"
  check "RD-$who" "$who reads every section, exactly what postgres sees" "$( { echo "$R" | grep -qF "read=$NOW"; } && echo 0 || echo 1)"
done
R=$(printf "BEGIN;\nSELECT set_config('app.user_id', '%s', true);\nSELECT 'read=' || count(*) FROM public.hr_pitch;\nROLLBACK;\n" "$EDA" | pg -U hrdb_app -d hrdb27 -At -q 2>&1 | tr -d '\r' | tr '\n' ';')
check RD-forged "a hand-set identity reads nothing (unchanged 0011 behaviour)" "$( { echo "$R" | grep -q 'read=0'; } && echo 0 || echo 1)"
check RD-nonempty "the policy listing works (4 hr_pitch policies listed)" "$(ok "$(pitchpol | grep -c '^hr_pitch_')" 4)"
check RD-same "the read rule is byte-identical to 0011's (select policy not touched)" \
  "$(ok "$(pitchpol | grep '^hr_pitch_select_policy')" "$(echo "$POL11" | grep '^hr_pitch_select_policy')")"

# ---- 6. Rollback order and the down migration -----------------------------------------------------
S1=$(state)
OUT=$(su --single-transaction -f "$REPO/db/rollback/20261213_0011_identity_and_integrity_hardening.down.sql" 2>&1)
check RB0 "the 0011 rollback refuses (audit rows carry session ids; its first guard), nothing changed" \
  "$( { echo "$OUT" | grep -q 'record a session_id' && [ "$(fp)" = "$FP12" ] && [ "$(state)" = "$S1" ]; } && echo 0 || echo 1)"
OUT=$(su --single-transaction -v allow_session_id_drop=yes -f "$REPO/db/rollback/20261213_0011_identity_and_integrity_hardening.down.sql" 2>&1)
echo "RB1-OUT|$(echo "$OUT" | grep -m1 ERROR | sed 's/.*ERROR: *//' | cut -c1-160)"
check RB1 "even with that guard waived, the 0011 rollback refuses while 0012 is applied (policy fingerprint); nothing changed" \
  "$( { echo "$OUT" | grep -q 'not the ones 0011 left' && [ "$(fp)" = "$FP12" ] && [ "$(state)" = "$S1" ] && [ "$(su -c "SELECT count(*) FROM public.audit_log WHERE session_id IS NOT NULL")" -gt 0 ]; } && echo 0 || echo 1)"
su --single-transaction -f "$DOWN" > "$WORK/down.log" 2>&1; RC=$?
check RB2 "the 0012 rollback runs (exit $RC) and restores exactly the 0011 policies" "$( { [ $RC = 0 ] && [ "$(fp)" = "$FP11" ]; } && echo 0 || echo 1)"
check RB3 "the rollback changed no data and no audit row" "$(ok "$(state)" "$S1")"
gap=$(act eda <<'SQL'
WITH r AS (INSERT INTO public.hr_pitch (section_title, body) VALUES ('M1 gap again', 'x') RETURNING 1) SELECT 'ins=' || count(*) FROM r;
ROLLBACK; BEGIN;
SQL
)
check RB4 "after the rollback an ED can write again at the database level (0011 behaviour; rolled back)" "$( { echo "$gap" | grep -q 'ins=1'; } && echo 0 || echo 1)"
OUT=$(su --single-transaction -f "$DOWN" 2>&1)
check RB5 "the 0012 rollback refuses on 0011 (not applied); nothing changed" "$( { echo "$OUT" | grep -q 'not the ones 0012 left' && [ "$(fp)" = "$FP11" ]; } && echo 0 || echo 1)"
su --single-transaction -f "$UP" > "$WORK/apply2.log" 2>&1; RC=$?
check RB6 "0012 re-applies cleanly after its rollback (same fingerprint)" "$( { [ $RC = 0 ] && [ "$(fp)" = "$FP12" ]; } && echo 0 || echo 1)"
R=$(ins eda y); check RB7 "and EDs are refused again" "$( { echo "$R" | grep -q 'ERR=42501'; } && echo 0 || echo 1)"


# =================================================================================================
# Q-15 (migration 0013): a user who owns contacts (deleted ones included) cannot be deactivated
# =================================================================================================
# Synthetic teamless members QM01..QM60 (members may be without a team), owned contacts made as postgres.
qm() { printf 'eeeeeeee-0000-4000-8000-%012d' "$1"; }
{ echo "SET hrdb.system_actor = 'q15-fixture';"
  echo "INSERT INTO public.users (id, name, email, role, team_id) VALUES"
  for i in $(seq 1 60); do printf "('%s', 'Q15 Member %02d', 'q15-m%02d@svce.ac.in', 'member', NULL)%s\n" "$(qm $i)" $i $i "$([ $i = 60 ] && echo ';' || echo ',')"; done
} | su >/dev/null || die "q15 fixtures"
# Phone numbers come from a counter FILE: these helpers run inside $(...) subshells.
echo 7100000000 > "$WORK/phone"
nextph() { local n; n=$(( $(cat "$WORK/phone") + 1 )); echo "$n" > "$WORK/phone"; echo "$n"; }
contact() {  # contact <owner-uuid> : one contact as postgres; prints its id
  local PH; PH=$(nextph); su -c "SET hrdb.system_actor = 'q15-fixture'; INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ('$1', 'Q15 HR $PH', 'Q15 Co', '$PH') RETURNING id" | tail -1
}
softdel() {  # softdel <contact-uuid> : soft-deletes as Admin 1 (the real 0009 function, real session)
  act admin1 <<SQL
SELECT 'sd=' || public.contact_soft_delete('$1', (SELECT version FROM public.contacts WHERE id = '$1'), 'Q-15 test deletion');
SQL
}
owned() { su -c "SELECT count(*) FILTER (WHERE deleted_at IS NULL) || '/' || count(*) FILTER (WHERE deleted_at IS NOT NULL) FROM public.contacts WHERE owner_id = '$1'"; }
active() { su -c "SELECT is_active FROM public.users WHERE id = '$1'"; }
deact() { act "$1" <<SQL
WITH r AS (UPDATE public.users SET is_active = false WHERE id = '$2' RETURNING 1) SELECT 'deact=' || count(*) FROM r;
SQL
}
# As postgres with the default verbosity (keeps the message): prints the psql output.
su_msg() { pg -U postgres -d hrdb27 -At -q -c "$1" 2>&1 | tr -d '\r' | tr '\n' ' '; }
inactive_owners() { su -c "SELECT count(*) FROM public.users u JOIN public.contacts c ON c.owner_id = u.id WHERE NOT u.is_active"; }
has13() { su -c "SELECT to_regprocedure('public.users_deactivate_owns_no_contacts()') IS NOT NULL"; }
user_state() { su -c "SELECT md5(string_agg(id || ':' || is_active || ':' || role, ',' ORDER BY id)) FROM public.users"; }
contact_state() { su -c "SELECT md5(coalesce(string_agg(id || ':' || owner_id || ':' || (deleted_at IS NULL) || ':' || version, ',' ORDER BY id), '')) FROM public.contacts"; }
# waitcond <sql boolean> : polls (as postgres, fresh statistics each time) for up to 15 s; prints t or f.
waitcond() {
  su -c "DO \$w\$ BEGIN FOR i IN 1..150 LOOP PERFORM pg_stat_clear_snapshot(); EXIT WHEN ($1); PERFORM pg_sleep(0.1); END LOOP; END \$w\$;" >/dev/null
  su -c "SELECT pg_stat_clear_snapshot(); SELECT ($1)" | tail -1
}
# A holding session names itself right after its write; the name stays visible until it commits.
HOLDING="EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = 'hrdb27' AND usename = 'hrdb_app' AND application_name = 'q15_race_holder')"
MARK="SET application_name = 'q15_race_holder';"
WAITING="EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = 'hrdb27' AND usename = 'hrdb_app' AND wait_event_type = 'Lock')"
# race <whoA> <sqlA> <whoB> <sqlB> [nowait] : A runs its write, then keeps its transaction open until it
# sees another hrdb_app session waiting on a lock (at most 30 s), records that ("waiter_seen=true") while
# B is still waiting, and only then commits. B starts once A is holding (A marks itself with
# application_name right after its write: W1=t). So W2=t means B really waited
# for A (a genuine race, not two sequential transactions). With "nowait" (B is not expected to wait)
# A simply holds for 3 s. Two separate REAL hrdb_app logins, each verified by begin_request.
# Sets RA, RB, W1 (A was holding when B started) and W2.
LOCKWAIT="EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND usename = 'hrdb_app' AND wait_event_type = 'Lock' AND pid <> pg_backend_pid())"
HOLD_UNTIL_WAITER="DO \$h\$ BEGIN FOR i IN 1..300 LOOP PERFORM pg_stat_clear_snapshot(); EXIT WHEN $LOCKWAIT; PERFORM pg_sleep(0.1); END LOOP; END \$h\$;
SELECT pg_stat_clear_snapshot();
SELECT 'waiter_seen=' || $LOCKWAIT;"
race() {
  if [ "${5:-}" = nowait ]; then
    printf '%s\n%s\nSELECT pg_sleep(3);\n' "$2" "$MARK" | act "$1" > "$WORK/race_a" 2>&1 &
  else
    printf '%s\n%s\n%s\n' "$2" "$MARK" "$HOLD_UNTIL_WAITER" | act "$1" > "$WORK/race_a" 2>&1 &
  fi
  local pa=$!
  W1=$(waitcond "$HOLDING")
  printf '%s\n' "$4" | act "$3" > "$WORK/race_b" 2>&1 &
  local pb=$!
  wait $pa; wait $pb
  RA=$(cat "$WORK/race_a"); RB=$(cat "$WORK/race_b")
  if [ "${5:-}" = nowait ]; then W2=n/a; elif echo "$RA" | grep -q 'waiter_seen=true'; then W2=t; else W2=f; fi
  echo "RACE|W1=$W1 W2=$W2|A=$(echo "$RA" | cut -c1-160)|B=$(echo "$RB" | cut -c1-160)"
}
has_err() { echo "$1" | grep -q "ERR=$2"; }
no_err() { ! echo "$1" | grep -q 'ERR='; }

FP12=$(fp)
# ---- 8. Before 0013 (at 0012): the gap -----------------------------------------------------------
X=$(qm 1); C=$(contact "$X")
R=$(act admin1 <<SQL
WITH r AS (UPDATE public.users SET is_active = false WHERE id = '$X' RETURNING 1) SELECT 'deact=' || count(*) FROM r;
ROLLBACK; BEGIN;
SQL
)
check Q0 "at 0012 an Admin's verified session can deactivate a contact owner (the gap Q-15 closes; rolled back)" "$( { echo "$R" | grep -q 'deact=1'; } && echo 0 || echo 1)"
check Q0b "nothing was left behind" "$(ok "$(active "$X")/$(owned "$X")" "t/1/0")"

# ---- 9. Applying 0013: pre-checks, refusals, apply ---------------------------------------------------
X=$(qm 2); contact "$X" >/dev/null
su -c "UPDATE public.users SET is_active = false WHERE id = '$X'" >/dev/null   # an inactive owner (possible before 0013)
US=$(user_state); CS=$(contact_state)
OUT=$(su --single-transaction -f "$UP13" 2>&1)
check E20 "0013 refuses while an inactive user owns contacts (counts only, no names); nothing changed" \
  "$( { echo "$OUT" | grep -q '1 inactive user(s) own contacts' && [ "$(has13)" = f ] && [ "$(user_state)" = "$US" ] && [ "$(contact_state)" = "$CS" ]; } && echo 0 || echo 1)"
echo "E20-OUT|$(echo "$OUT" | grep -m1 ERROR | sed 's/.*ERROR: *//' | cut -c1-160)"
echo "$OUT" | grep -q "$X\|q15-m" && check E20b "the refusal names nobody" 1 || check E20b "the refusal names nobody" 0
su -c "UPDATE public.users SET is_active = true WHERE id = '$X'" >/dev/null
OUT=$(su -f "$UP13" 2>&1); check R13a "0013 refuses to run outside one transaction; nothing changed" "$( { echo "$OUT" | grep -q 'inside one transaction' && [ "$(has13)" = f ]; } && echo 0 || echo 1)"
OUT=$(pg -U hrdb_app -d hrdb27 -At -q -v ON_ERROR_STOP=1 --single-transaction -f "$UP13" 2>&1)
check R13b "0013 refuses a non-postgres login (hrdb_app); nothing changed" "$( { echo "$OUT" | grep -qi 'run as postgres\|permission denied\|must be owner' && [ "$(has13)" = f ]; } && echo 0 || echo 1)"
su --single-transaction -f "$UP13" > "$WORK/apply13.log" 2>&1; RC=$?
check A13 "0013 applies as postgres in one transaction (exit $RC), post-checks passed" "$( { [ $RC = 0 ] && grep -q 'deactivation requires handover; post-checks passed' "$WORK/apply13.log"; } && echo 0 || echo 1)"
grep -hE "NOTICE|ERROR" "$WORK/apply13.log" | sed 's/^/APPLY13|/'
OUT=$(su --single-transaction -f "$UP13" 2>&1); check R13c "0013 refuses to run twice" "$( { echo "$OUT" | grep -q 'applied already'; } && echo 0 || echo 1)"
check A13b "0013 changed no policy (fingerprint still the 0012 one)" "$(ok "$(fp)" "$FP12")"
check A13c "functions: SECURITY DEFINER, owned by postgres, pinned search_path" "$(ok "$(su -c "SELECT count(*) FROM pg_proc WHERE oid IN ('public.users_deactivate_owns_no_contacts()'::regprocedure, 'public.contacts_owned_counts(uuid)'::regprocedure) AND prosecdef AND proowner = 'postgres'::regrole AND proconfig = ARRAY['search_path=pg_catalog, pg_temp']")" 2)"
check A13d "privileges: counts for hrdb_app only; the trigger function for nobody; nothing for PUBLIC" \
  "$(ok "$(su -c "SELECT has_function_privilege('hrdb_app', 'public.contacts_owned_counts(uuid)', 'EXECUTE') || ',' || has_function_privilege('hrdb_login', 'public.contacts_owned_counts(uuid)', 'EXECUTE') || ',' || has_function_privilege('hrdb_app', 'public.users_deactivate_owns_no_contacts()', 'EXECUTE') || ',' || has_function_privilege('hrdb_login', 'public.users_deactivate_owns_no_contacts()', 'EXECUTE') || ',' || (SELECT count(*) FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid IN ('public.users_deactivate_owns_no_contacts()'::regprocedure, 'public.contacts_owned_counts(uuid)'::regprocedure) AND a.grantee = 0)")" "true,false,false,false,0")"
TRG13=$(su -c "SET search_path = pg_catalog, pg_temp; SELECT count(*) || '|' || string_agg(pg_get_triggerdef(oid) || ' [' || tgenabled::text || ']', '') FROM pg_trigger WHERE tgrelid = 'public.users'::regclass AND tgname = 'trg_users_deactivate_owns_no_contacts'")
echo "TRIGGER-0013|$TRG13"
check A13e "the trigger is enabled, BEFORE UPDATE OF is_active, only when a user goes from active to inactive" \
  "$(ok "$(su -c "SET search_path = pg_catalog, pg_temp; SELECT count(*) || '|' || string_agg(pg_get_triggerdef(oid) || ' [' || tgenabled::text || ']', '') FROM pg_trigger WHERE tgrelid = 'public.users'::regclass AND tgname = 'trg_users_deactivate_owns_no_contacts'")" \
        "1|CREATE TRIGGER trg_users_deactivate_owns_no_contacts BEFORE UPDATE OF is_active ON public.users FOR EACH ROW WHEN ((old.is_active AND (NOT new.is_active))) EXECUTE FUNCTION public.users_deactivate_owns_no_contacts() [O]")"
check A13f "the M-1 pitch rule still holds after 0013 (ED refused)" "$( { ins eda z | grep -q 'ERR=42501'; } && echo 0 || echo 1)"

# ---- 10. The 21 edge cases at the database level ---------------------------------------------------
X=$(qm 3)
R=$(deact admin1 "$X")
check E1 "a user who owns nothing is deactivated (Admin session)" "$( { echo "$R" | grep -q 'deact=1' && [ "$(active "$X")" = f ]; } && echo 0 || echo 1)"
X=$(qm 4); contact "$X" >/dev/null; contact "$X" >/dev/null
R=$(deact admin1 "$X"); M=$(su_msg "UPDATE public.users SET is_active = false WHERE id = '$X'")
check E2 "active contacts: refused HRD10 for an Admin session and for postgres; nothing changed" \
  "$( { has_err "$R" HRD10 && echo "$M" | grep -q '(2 active, 0 deleted) cannot be deactivated' && [ "$(active "$X")/$(owned "$X")" = "t/2/0" ]; } && echo 0 || echo 1)"
echo "E2-MSG|$(echo "$M" | cut -c1-170)"
X=$(qm 5); C=$(contact "$X"); softdel "$C" >/dev/null
R=$(deact admin1 "$X"); M=$(su_msg "UPDATE public.users SET is_active = false WHERE id = '$X'")
check E3 "deleted-only: refused HRD10 (0 active, 1 deleted); nothing changed" \
  "$( { has_err "$R" HRD10 && echo "$M" | grep -q '(0 active, 1 deleted)' && [ "$(active "$X")/$(owned "$X")" = "t/0/1" ]; } && echo 0 || echo 1)"
Y=$(qm 6)
R=$(act admin1 <<SQL
SELECT 'counts=' || active_count || '/' || deleted_count FROM public.contacts_owned_counts('$X');
SELECT 'moved=' || public.contacts_handover_deleted('$X', '$Y');
WITH r AS (UPDATE public.users SET is_active = false WHERE id = '$X' RETURNING 1) SELECT 'deact=' || count(*) FROM r;
SQL
)
check E3b "deleted-only handover: counted (0/1), moved by contacts_handover_deleted, then deactivated in the same transaction" \
  "$( { echo "$R" | grep -q 'counts=0/1;moved=1;deact=1' && [ "$(active "$X")/$(owned "$X")/$(owned "$Y")" = "f/0/0/0/1" ]; } && echo 0 || echo 1)"
X=$(qm 7); contact "$X" >/dev/null; C=$(contact "$X"); softdel "$C" >/dev/null
M=$(su_msg "UPDATE public.users SET is_active = false WHERE id = '$X'")
check E4 "active and deleted: refused, both counted (1 active, 1 deleted)" "$( { echo "$M" | grep -q '(1 active, 1 deleted)' && [ "$(active "$X")" = t ]; } && echo 0 || echo 1)"
Y=$(qm 8)
R=$(act admin1 <<SQL
SELECT 1 FROM public.users WHERE id = '$X' FOR UPDATE;
WITH r AS (UPDATE public.contacts SET owner_id = '$Y' WHERE owner_id = '$X' RETURNING 1) SELECT 'visible=' || count(*) FROM r;
SELECT 'moved=' || public.contacts_handover_deleted('$X', '$Y');
WITH r AS (UPDATE public.users SET is_active = false WHERE id = '$X' RETURNING 1) SELECT 'deact=' || count(*) FROM r;
SQL
)
check E5 "handover with deactivate (the backend's statements, one transaction): everything moves, then deactivated" \
  "$( { echo "$R" | grep -q 'visible=1;moved=1;deact=1' && [ "$(active "$X")/$(owned "$X")/$(owned "$Y")" = "f/0/0/1/1" ] && [ "$(inactive_owners)" = 0 ]; } && echo 0 || echo 1)"
X=$(qm 9); contact "$X" >/dev/null; Y=$(qm 10)
act admin1 <<SQL >/dev/null
UPDATE public.contacts SET owner_id = '$Y' WHERE owner_id = '$X';
SELECT public.contacts_handover_deleted('$X', '$Y');
SQL
R=$(deact admin1 "$X")
check E6 "handover without deactivate, then a plain deactivation in a later transaction: allowed" "$( { echo "$R" | grep -q 'deact=1'; } && echo 0 || echo 1)"
X=$(qm 11); C1=$(contact "$X"); C2=$(contact "$X"); softdel "$C2" >/dev/null; Y=$(qm 12)
act admin1 <<SQL >/dev/null
UPDATE public.contacts SET owner_id = '$Y' WHERE id = '$C1';
SQL
R=$(deact admin1 "$X")
check E7 "selected transfer of every VISIBLE contact: the deleted one still blocks (HRD10)" "$( { has_err "$R" HRD10 && [ "$(owned "$X")" = "0/1" ]; } && echo 0 || echo 1)"
act admin1 <<SQL >/dev/null
SELECT public.contacts_handover_deleted('$X', '$Y');
SQL
R=$(deact admin1 "$X"); check E7b "after the deleted one is handed over too, the deactivation succeeds" "$( { echo "$R" | grep -q 'deact=1'; } && echo 0 || echo 1)"
X=$(qm 3)  # inactive since E1
R=$(act admin1 <<SQL
WITH r AS (UPDATE public.users SET is_active = false, name = 'Q15 Member 03 renamed' WHERE id = '$X' RETURNING 1) SELECT 'upd=' || count(*) FROM r;
SQL
)
check E8 "an already inactive user: is_active=false again and a rename are not refused (trigger is only for true->false)" "$( { echo "$R" | grep -q 'upd=1'; } && echo 0 || echo 1)"
R=$(act admin1 <<SQL
WITH r AS (UPDATE public.users SET is_active = true WHERE id = '$X' RETURNING 1) SELECT 'react=' || count(*) FROM r;
SQL
)
check E9 "reactivation is not affected" "$( { echo "$R" | grep -q 'react=1' && [ "$(active "$X")" = t ]; } && echo 0 || echo 1)"
US=$(user_state)
contact "$EDOFF" >/dev/null
US=$(user_state)
M=$(su_msg "UPDATE public.users SET is_active = false WHERE id = '$EDOFF'")
check E10 "an ED who owns a contact is refused like a member (HRD10; the team-ED lock itself is the backend's ed_locked, see E2E); nothing changed" \
  "$( { echo "$M" | grep -q 'HRDB ownership rule' && [ "$(user_state)" = "$US" ]; } && echo 0 || echo 1)"
M=$(su_msg "UPDATE public.users SET is_active = false WHERE id = '$A2'")
check E11 "an admin (owns nothing, 0011 HRD07) is still refused by the two-active-admins rule; nothing changed" "$( { echo "$M" | grep -q 'ERROR' && [ "$(user_state)" = "$US" ]; } && echo 0 || echo 1)"
M=$(su_msg "BEGIN; UPDATE public.users SET role = 'admin' WHERE id = '$(qm 4)'; ROLLBACK;")
check E12 "admin replacement: a contact owner cannot become an admin (0011 HRD07 unchanged); 0013 does not add a path around it" "$( { echo "$M" | grep -q 'cannot become an admin\|ERROR' && [ "$(user_state)" = "$US" ]; } && echo 0 || echo 1)"
X=$(qm 13)
su -c "SET hrdb.system_actor = 'q15-fixture'; INSERT INTO public.contacts (owner_id, hr_name, company, phone) SELECT '$X', 'Q15 bulk ' || g, 'Q15 Co', (7200000000 + g)::text FROM generate_series(1, 2001) g" >/dev/null
M=$(su_msg "UPDATE public.users SET is_active = false WHERE id = '$X'")
check E13 "2,001 contacts: refused with the full count (the database has no limit; the 2,000 handover limit is the backend's)" "$( { echo "$M" | grep -q '(2001 active, 0 deleted)' && [ "$(active "$X")" = t ]; } && echo 0 || echo 1)"
X=$(qm 14)
R=$(ISO='REPEATABLE READ' deact admin1 "$X"); M=$(su_msg "BEGIN ISOLATION LEVEL REPEATABLE READ; UPDATE public.users SET is_active = false WHERE id = '$X'; COMMIT;")
check E18 "REPEATABLE READ is refused (55000), for an Admin session and for postgres; nothing changed" \
  "$( { has_err "$R" 55000 && echo "$M" | grep -q 'must run at READ COMMITTED or SERIALIZABLE' && [ "$(active "$X")" = t ]; } && echo 0 || echo 1)"
X=$(qm 4)
M=$(su_msg "UPDATE public.users SET is_active = false WHERE id = '$X'")
check E19 "an ordinary direct UPDATE as postgres (superuser) is refused (HRD10)" "$( { echo "$M" | grep -q 'HRDB ownership rule' && [ "$(active "$X")" = t ]; } && echo 0 || echo 1)"
M=$(su_msg "BEGIN; SET LOCAL session_replication_role = replica; UPDATE public.users SET is_active = false WHERE id = '$X'; SELECT 'bypassed=' || NOT is_active FROM public.users WHERE id = '$X'; ROLLBACK;")
check E19b "LIMITATION (documented, rolled back): a superuser can bypass the trigger with session_replication_role = replica" "$( { echo "$M" | grep -q 'bypassed=true' && [ "$(active "$X")" = t ]; } && echo 0 || echo 1)"
M=$(su_msg "BEGIN; ALTER TABLE public.users DISABLE TRIGGER trg_users_deactivate_owns_no_contacts; UPDATE public.users SET is_active = false WHERE id = '$X'; SELECT 'bypassed=' || NOT is_active FROM public.users WHERE id = '$X'; ROLLBACK;")
check E19c "LIMITATION (documented, rolled back): or by disabling the trigger; still enabled afterwards" \
  "$( { echo "$M" | grep -q 'bypassed=true' && [ "$(active "$X")" = t ] && [ "$(su -c "SELECT tgenabled FROM pg_trigger WHERE tgname = 'trg_users_deactivate_owns_no_contacts'")" = O ]; } && echo 0 || echo 1)"
CS=$(contact_state)
R=$(act admin1 <<SQL
DELETE FROM public.contacts WHERE owner_id = '$X';
SQL
)
R2=$(act admin1 <<SQL
DELETE FROM public.users WHERE id = '$X';
SQL
)
check E21 "no hard delete: an Admin session can delete neither contacts nor users (42501); nothing changed" \
  "$( { has_err "$R" 42501 && has_err "$R2" 42501 && [ "$(contact_state)" = "$CS" ]; } && echo 0 || echo 1)"

# contacts_owned_counts: who may call it
X=$(qm 7)
R=$(act admin2 <<SQL
SELECT 'counts=' || active_count || '/' || deleted_count FROM public.contacts_owned_counts('$(qm 8)');
SQL
)
check CNT1 "contacts_owned_counts: an Admin session gets active/deleted counts" "$( { echo "$R" | grep -q 'counts=1/1'; } && echo 0 || echo 1)"
for who in eda edb ma1; do
  R=$(act $who <<SQL
SELECT 'counts=' || active_count FROM public.contacts_owned_counts('$(qm 8)');
SQL
)
  check "CNT-$who" "contacts_owned_counts: $who is refused (42501)" "$( has_err "$R" 42501 && echo 0 || echo 1)"
done
R=$(printf "\\\\set VERBOSITY sqlstate\nBEGIN;\nSELECT set_config('app.user_id', '%s', true);\nSELECT * FROM public.contacts_owned_counts('%s');\nROLLBACK;\n" "$A1" "$(qm 8)" | pg -U hrdb_app -d hrdb27 -At -q 2>&1 | tr -d '\r' | tr '\n' ';')
check CNT-forged "contacts_owned_counts: a hand-set ADMIN identity without a session is refused (42501)" "$( { echo "$R" | grep -q '42501'; } && echo 0 || echo 1)"
R=$(pg -U hrdb_login -d hrdb27 -At -q -c "SELECT * FROM public.contacts_owned_counts('$(qm 8)')" 2>&1 | tr -d '\r')
check CNT-login "contacts_owned_counts: hrdb_login has no EXECUTE (permission denied)" "$( { echo "$R" | grep -q 'permission denied'; } && echo 0 || echo 1)"

# ---- 11. Concurrency: two real hrdb_app logins, each order forced -----------------------------------
DEACT() { echo "WITH r AS (UPDATE public.users SET is_active = false WHERE id = '$1' RETURNING 1) SELECT 'deact=' || count(*) FROM r;"; }
NEWC() { local PH; PH=$(nextph); echo "INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ('$1', 'Q15 race $PH', 'Q15 Co', '$PH') RETURNING 'ins';"; }
# E14a: create
X=$(qm 20); race admin1 "$(NEWC "$X")" admin2 "$(DEACT "$X")"
check E14-create-first "contact created first (held open): the deactivation waits, then is refused (HRD10)" \
  "$( { [ "$W1$W2" = tt ] && no_err "$RA" && has_err "$RB" HRD10 && [ "$(active "$X")/$(owned "$X")" = "t/1/0" ]; } && echo 0 || echo 1)"
X=$(qm 21); race admin1 "$(DEACT "$X")" admin2 "$(NEWC "$X")"
check E14-deact-first "deactivation first (held open): the new contact waits, then is refused; they own nothing" \
  "$( { [ "$W1$W2" = tt ] && echo "$RA" | grep -q 'deact=1' && echo "$RB" | grep -q 'ERR=' && [ "$(active "$X")/$(owned "$X")" = "f/0/0" ]; } && echo 0 || echo 1)"
echo "E14-deact-first-B|$(echo "$RB" | grep -o 'ERR=[A-Z0-9]*')"
# E14b: import (several rows in one statement, as an import commit inserts)
X=$(qm 22); P1=$(nextph); P2=$(nextph)
IMP="INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ('$X', 'Q15 imp a', 'Q15 Co', '$P1'), ('$X', 'Q15 imp b', 'Q15 Co', '$P2') RETURNING 'imp';"
race admin1 "$IMP" admin2 "$(DEACT "$X")"
check E14-import-first "import first: the deactivation waits, then is refused" "$( { [ "$W1$W2" = tt ] && no_err "$RA" && has_err "$RB" HRD10 && [ "$(owned "$X")" = "2/0" ]; } && echo 0 || echo 1)"
X=$(qm 23); P1=$(nextph); P2=$(nextph)
IMP="INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ('$X', 'Q15 imp c', 'Q15 Co', '$P1'), ('$X', 'Q15 imp d', 'Q15 Co', '$P2') RETURNING 'imp';"
race admin1 "$(DEACT "$X")" admin2 "$IMP"
check E14-deact-before-import "deactivation first: the import waits, then is refused as a whole" "$( { [ "$W1$W2" = tt ] && echo "$RB" | grep -q 'ERR=' && [ "$(active "$X")/$(owned "$X")" = "f/0/0" ]; } && echo 0 || echo 1)"
# E14c: transfer to them
X=$(qm 24); Y=$(qm 25); C=$(contact "$Y")
race admin1 "UPDATE public.contacts SET owner_id = '$X' WHERE id = '$C';" admin2 "$(DEACT "$X")"
check E14-transfer-first "a transfer to them first: the deactivation waits, then is refused" "$( { [ "$W1$W2" = tt ] && no_err "$RA" && has_err "$RB" HRD10 && [ "$(owned "$X")" = "1/0" ]; } && echo 0 || echo 1)"
X=$(qm 26); C=$(contact "$Y")
race admin1 "$(DEACT "$X")" admin2 "UPDATE public.contacts SET owner_id = '$X' WHERE id = '$C';"
check E14-deact-before-transfer "deactivation first: the transfer waits, then is refused; the contact stays" "$( { [ "$W1$W2" = tt ] && echo "$RB" | grep -q 'ERR=' && [ "$(owned "$X")" = "0/0" ] && [ "$(active "$X")" = f ]; } && echo 0 || echo 1)"
# E14d: restore to them
X=$(qm 27); C=$(contact "$Y"); softdel "$C" >/dev/null
race admin1 "SELECT 'rs=' || public.contact_restore('$C', '$X');" admin2 "$(DEACT "$X")"
check E14-restore-first "a restore to them first: the deactivation waits, then is refused" "$( { [ "$W1$W2" = tt ] && no_err "$RA" && has_err "$RB" HRD10 && [ "$(owned "$X")" = "1/0" ]; } && echo 0 || echo 1)"
X=$(qm 28); C=$(contact "$Y"); softdel "$C" >/dev/null
race admin1 "$(DEACT "$X")" admin2 "SELECT 'rs=' || public.contact_restore('$C', '$X');"
check E14-deact-before-restore "deactivation first: the restore waits, then is refused; the contact stays deleted" \
  "$( { [ "$W1$W2" = tt ] && echo "$RB" | grep -q 'ERR=' && [ "$(owned "$X")" = "0/0" ] && [ "$(su -c "SELECT deleted_at IS NOT NULL FROM public.contacts WHERE id = '$C'")" = t ]; } && echo 0 || echo 1)"
# E14e: SERIALIZABLE (no row-lock help needed: SSI must catch it)
X=$(qm 29)
printf '%s\n%s\nSELECT pg_sleep(3);\n' "$(NEWC "$X")" "$MARK" | ISO=SERIALIZABLE act admin1 > "$WORK/race_a" 2>&1 &
PA=$!; W1=$(waitcond "$HOLDING")
printf '%s\n' "$(DEACT "$X")" | ISO=SERIALIZABLE act admin2 > "$WORK/race_b" 2>&1 &
PB=$!; W2=$(waitcond "$WAITING"); wait $PA; wait $PB; RA=$(cat "$WORK/race_a"); RB=$(cat "$WORK/race_b")
echo "E14-serializable-B|$(echo "$RB" | grep -o 'ERR=[A-Z0-9]*')"
check E14-serializable "both SERIALIZABLE: the contact commits; the deactivation fails (40001 or HRD10); they stay active" \
  "$( { [ "$W1" = t ] && no_err "$RA" && { has_err "$RB" 40001 || has_err "$RB" HRD10; } && [ "$(active "$X")/$(owned "$X")" = "t/1/0" ]; } && echo 0 || echo 1)"
# E15: handover away from them (the backend locks the person's row first)
X=$(qm 30); Y=$(qm 31); contact "$X" >/dev/null; C=$(contact "$X"); softdel "$C" >/dev/null
HO="SELECT 1 FROM public.users WHERE id = '$X' FOR UPDATE; UPDATE public.contacts SET owner_id = '$Y' WHERE owner_id = '$X'; SELECT 'moved=' || public.contacts_handover_deleted('$X', '$Y');"
race admin1 "$HO" admin2 "$(DEACT "$X")"
check E15-handover-first "handover away first (held open): the deactivation waits, then succeeds (they own nothing)" \
  "$( { [ "$W1$W2" = tt ] && no_err "$RA" && echo "$RB" | grep -q 'deact=1' && [ "$(active "$X")/$(owned "$X")" = "f/0/0" ]; } && echo 0 || echo 1)"
X=$(qm 32); contact "$X" >/dev/null
R=$(deact admin2 "$X")
HO="SELECT 1 FROM public.users WHERE id = '$X' FOR UPDATE; UPDATE public.contacts SET owner_id = '$Y' WHERE owner_id = '$X'; SELECT 'moved=' || public.contacts_handover_deleted('$X', '$Y');"
R2=$(printf '%s\n' "$HO" | act admin1)
check E15-deact-first "deactivation first: refused at once (HRD10); the handover then succeeds" "$( { has_err "$R" HRD10 && no_err "$R2" && [ "$(active "$X")/$(owned "$X")" = "t/0/0" ]; } && echo 0 || echo 1)"
# E16: soft delete of their contact
X=$(qm 33); C=$(contact "$X")
race admin1 "SELECT 'sd=' || public.contact_soft_delete('$C', (SELECT version FROM public.contacts WHERE id = '$C'), 'Q-15 race deletion');" admin2 "$(DEACT "$X")" nowait
check E16 "a soft delete held open: the deactivation is refused either way (deleted contacts count)" "$( { no_err "$RA" && has_err "$RB" HRD10 && [ "$(active "$X")/$(owned "$X")" = "t/0/1" ]; } && echo 0 || echo 1)"
R=$(deact admin2 "$X"); check E16b "and after the deletion committed, still refused" "$( has_err "$R" HRD10 && echo 0 || echo 1)"
# E17: reassigning their contact away
X=$(qm 34); Y=$(qm 35); C=$(contact "$X")
race admin1 "UPDATE public.contacts SET owner_id = '$Y' WHERE id = '$C';" admin2 "$(DEACT "$X")" nowait
echo "E17-B|$(echo "$RB" | grep -o 'ERR=[A-Z0-9]*\|deact=[0-9]')"
check E17 "a reassignment away held open: the deactivation is refused (HRD10, it sees the committed owner) or waits and succeeds; nobody inactive owns anything" \
  "$( { no_err "$RA" && { { has_err "$RB" HRD10 && [ "$(active "$X")" = t ]; } || { echo "$RB" | grep -q 'deact=1' && [ "$(owned "$X")" = "0/0" ]; }; } && [ "$(inactive_owners)" = 0 ]; } && echo 0 || echo 1)"
R=$(deact admin2 "$X"); check E17b "after the reassignment committed: deactivated" "$( { echo "$R" | grep -q 'deact=1'; } && echo 0 || echo 1)"
check INV "invariant after everything: no inactive user owns a contact, deleted ones included" "$(ok "$(inactive_owners)" 0)"

# ---- 12. Rollback order, rollback, re-apply -----------------------------------------------------------
US=$(user_state); CS=$(contact_state); S2=$(state)
OUT=$(su --single-transaction -f "$DOWN" 2>&1)
check RBQ1 "the 0012 rollback refuses while 0013 is applied; nothing changed" \
  "$( { echo "$OUT" | grep -q 'migration 0013 is applied' && [ "$(fp)" = "$FP12" ] && [ "$(has13)" = t ]; } && echo 0 || echo 1)"
su --single-transaction -f "$DOWN13" > "$WORK/down13.log" 2>&1; RC=$?
check RBQ2 "the 0013 rollback runs (exit $RC): trigger and both functions gone; policies, users, contacts and pitch unchanged" \
  "$( { [ $RC = 0 ] && [ "$(has13)" = f ] && [ "$(su -c "SELECT to_regprocedure('public.contacts_owned_counts(uuid)') IS NULL")" = t ] && [ "$(fp)" = "$FP12" ] && [ "$(user_state)" = "$US" ] && [ "$(contact_state)" = "$CS" ] && [ "$(state)" = "$S2" ]; } && echo 0 || echo 1)"
X=$(qm 4)
M=$(su_msg "BEGIN; UPDATE public.users SET is_active = false WHERE id = '$X'; SELECT 'deact=' || NOT is_active FROM public.users WHERE id = '$X'; ROLLBACK;")
check RBQ3 "after the rollback a contact owner can be deactivated again (the gap returns; rolled back)" "$( { echo "$M" | grep -q 'deact=true'; } && echo 0 || echo 1)"
OUT=$(su --single-transaction -f "$DOWN13" 2>&1); check RBQ4 "the 0013 rollback refuses when 0013 is not applied" "$( { echo "$OUT" | grep -q 'not (wholly) applied'; } && echo 0 || echo 1)"
su --single-transaction -f "$DOWN" > "$WORK/down12b.log" 2>&1; RC=$?
check RBQ5 "then the 0012 rollback runs (exit $RC) back to the 0011 policies" "$( { [ $RC = 0 ] && [ "$(fp)" = "$FP11" ]; } && echo 0 || echo 1)"
OUT=$(su --single-transaction -f "$UP13" 2>&1)
check RBQ6 "0013 refuses on 0011 (0012 must be applied first); nothing changed" "$( { echo "$OUT" | grep -q '0012 must be applied first' && [ "$(has13)" = f ] && [ "$(fp)" = "$FP11" ]; } && echo 0 || echo 1)"
su --single-transaction -f "$UP" > "$WORK/apply12c.log" 2>&1; RC1=$?
su --single-transaction -f "$UP13" > "$WORK/apply13c.log" 2>&1; RC2=$?
check RBQ7 "0012 then 0013 re-apply cleanly (exits $RC1/$RC2)" "$( { [ $RC1 = 0 ] && [ $RC2 = 0 ] && [ "$(fp)" = "$FP12" ] && [ "$(has13)" = t ]; } && echo 0 || echo 1)"
R=$(deact admin1 "$X"); R2=$(ins eda w)
check RBQ8 "and both rules hold again (owner refused HRD10, ED pitch insert refused 42501)" "$( { has_err "$R" HRD10 && has_err "$R2" 42501; } && echo 0 || echo 1)"

# ---- 13. Release verification at 0013 ------------------------------------------------------------------
PGOPTIONS='-c default_transaction_read_only=on' pg -U postgres -d hrdb27 -X -At -f "$REPO/deploy/sql/verify_release.sql" > "$WORK/verify.log" 2>&1; RC=$?
tr -d '\r' < "$WORK/verify.log" | grep -E "RELEASE\|(FAIL|VERDICT)" | sed 's/^/VERIFY_RELEASE|/'
check VR "verify_release.sql at 0013 (read-only) passes every check (exit $RC)" "$( { [ $RC = 0 ] && grep -q 'RELEASE|VERDICT|OK' "$WORK/verify.log"; } && echo 0 || echo 1)"

echo "M1Q15|end $(date '+%F %T')|$PASS passed, $FAIL failed"
[ "$FAIL" = 0 ]
