#!/usr/bin/env bash
# HRDB: migration 0009 (admin audit log, contact soft deletion, import records) on a THROWAWAY
# cluster built for this run (127.0.0.1, never port 5433). These tests COMMIT, which is why they
# only run on their own cluster.
#
#   bash tests/db/stage4/run_stage4_test.sh
# Environment: PGBIN, PORT (default 5494), BACKUP, WORK (new or empty, outside the repository), KEEP=1.
#
# Covers: 0009's pre-checks, apply / rollback (with its own refusals) / re-apply with an identical
# schema; the audit log (trigger-written rows for users, teams, the HR pitch and contact deletion;
# who and when stamped by the database; append-only for hrdb_app and the owner; application events
# limited by role; admin-only reads; temp-table shadowing); soft deletion and restore for member,
# ED (own team, other team), admin, wrong version, Blacklisted, missing reason, freed phone,
# restore collisions; member import records; hrdb_app's privileges; then the existing DB suites
# on a clean copy with 0005-0009 applied.

set -u
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
PGBIN=${PGBIN:-"/c/Program Files/PostgreSQL/19/bin"}
PORT=${PORT:-5494}
BACKUP=${BACKUP:-/c/Users/Raghav/hrdb27-backups/hrdb27-pre-0005-0006-20261211-143940.dump}
BACKUP_SHA=4a095193db7cdb325751e619b7b2a33ab7c0c0aa77a3de2e18981c1bbfe1d6e1
M0005=db/migrations/20261211_0005_contact_ownership_rules.sql
M0006=db/migrations/20261211_0006_revoke_sessions_on_deactivation.sql
M0007=db/migrations/20261212_0007_two_active_admins.sql
M0008=db/migrations/20261213_0008_contact_integrity.sql
M0009=db/migrations/20261213_0009_audit_and_contact_lifecycle.sql
R0009=db/rollback/20261213_0009_audit_and_contact_lifecycle.down.sql
WORK=${WORK:-$(mktemp -d)}
unset PGPASSWORD PGOPTIONS PGHOST PGPORT PGUSER PGDATABASE PSQLRC PGSERVICE
PASS=0; FAIL=0
check() { if [ "$3" -eq 0 ]; then PASS=$((PASS + 1)); echo "PASS|$1|$2"; else FAIL=$((FAIL + 1)); echo "FAIL|$1|$2"; [ -n "${SHOWFAIL:-}" ] && echo "   OUT: $(echo "$OUT" | tr '\n' ' ' | cut -c1-300)"; fi; }
ok() { [ "$1" ] && echo 0 || echo 1; }
die() { echo "STOP|$*"; exit 2; }
. "$REPO/tests/db/lib/throwaway_cluster.sh"
tc_guard
cd "$REPO" || die "no repository"
echo "$BACKUP_SHA  $BACKUP" | sha256sum -c --quiet >/dev/null 2>&1 || die "backup missing or not the approved file"

pg() { "$PGBIN/psql" -X -w -h 127.0.0.1 -p "$PORT" -v ON_ERROR_STOP=1 "$@"; }
su() { pg -U postgres -q "$@"; }
q() { pg -U postgres -At -d "$1" -c "$2"; }
run() { local db=$1; shift; OUT=$(printf '%s\n' "$@" | pg -U postgres -d "$db" -q -At 2>&1); RC=$?; }
app() {     # app <db> <actor id or ''> <sql...>: one transaction as hrdb_app acting for <actor>
  local db=$1 actor=$2; shift 2
  OUT=$( { echo "BEGIN;"; [ -n "$actor" ] && echo "SELECT set_config('app.user_id', '$actor', true) IS NOT NULL AS identity;";
           printf '%s\n' "$@"; echo "COMMIT;"; } | pg -U hrdb_app -d "$db" -At 2>&1); RC=$?
}
refused() { [ $RC -ne 0 ] && echo "$OUT" | grep -q "$1"; }
newdb() {
  local d=$1; shift
  su -d postgres -c "CREATE DATABASE $d" || die "CREATE DATABASE $d"
  "$PGBIN/pg_restore" -h 127.0.0.1 -p "$PORT" -U postgres -d "$d" --exit-on-error "$BACKUP" >/dev/null 2>&1 || die "restore into $d"
  for m in "$@"; do su -d "$d" --single-transaction -f "$m" >/dev/null 2>&1 || die "applying $m to $d"; done
}
schema() { "$PGBIN/pg_dump" -h 127.0.0.1 -p "$PORT" -U postgres -d "$1" --schema-only 2>/dev/null | grep -v '^--' | grep -v '^$' | grep -v '^\\\(un\)\?restrict '; }   # pg_dump's random \\restrict token differs per run
has0009() { q "$1" "SELECT (to_regclass('public.audit_log') IS NOT NULL)::int
  + (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN
      ('audit_log_stamp','audit_log_append_only','audit_admin_change','audit_contact_deletion','contact_soft_delete','contact_restore','contacts_deleted_list'))::int
  + (SELECT count(*) FROM pg_attribute WHERE attrelid IN ('public.contacts'::regclass, 'public.uploads'::regclass)
      AND attname IN ('deleted_at','deleted_by','delete_reason','import_key') AND NOT attisdropped)::int"; }
audits() { q "$1" "SELECT count(*) FROM audit_log WHERE $2"; }

# Synthetic people and contacts only (no real names, numbers or addresses).
A1=a0000000-0000-4000-8000-000000000001; A2=a0000000-0000-4000-8000-000000000002
ED=e0000000-0000-4000-8000-000000000001; TM=70000000-0000-4000-8000-000000000001
ED2=e0000000-0000-4000-8000-000000000002; TM2=70000000-0000-4000-8000-000000000002
M1=b0000000-0000-4000-8000-000000000001; M2=b0000000-0000-4000-8000-000000000002; M3=b0000000-0000-4000-8000-000000000003
C1=c0000000-0000-4000-8000-000000000001; C2=c0000000-0000-4000-8000-000000000002
C3=c0000000-0000-4000-8000-000000000003; C4=c0000000-0000-4000-8000-000000000004
people() {
  su -d "$1" <<SQL >/dev/null || die "people in $1"
BEGIN;
SELECT set_config('hrdb.system_actor', 'stage4-test-fixture', true);
INSERT INTO users (id, name, email, role) VALUES
 ('$A1','T:admin1','t-admin1@svce.ac.in','admin'), ('$A2','T:admin2','t-admin2@svce.ac.in','admin'),
 ('$ED','T:ed','t-ed@svce.ac.in','ed'), ('$ED2','T:ed2','t-ed2@svce.ac.in','ed');
INSERT INTO teams (id, name, ed_id) VALUES ('$TM','T:team','$ED'), ('$TM2','T:team2','$ED2');
UPDATE users SET team_id = '$TM' WHERE id = '$ED';
UPDATE users SET team_id = '$TM2' WHERE id = '$ED2';
INSERT INTO users (id, name, email, role, team_id) VALUES
 ('$M1','T:m1','t-m1@svce.ac.in','member','$TM'), ('$M2','T:m2','t-m2@svce.ac.in','member','$TM'),
 ('$M3','T:m3','t-m3@svce.ac.in','member','$TM2');
INSERT INTO contacts (id, owner_id, hr_name, company, phone, email, status) VALUES
 ('$C1','$M1','T:hr1','T:co','9876500001','t-hr1@example.com','Not contacted'),
 ('$C2','$M2','T:hr2','T:co','9876500002',NULL,'Email sent'),
 ('$C3','$M3','T:hr3','T:co','9876500003',NULL,'Not contacted'),
 ('$C4','$M1','T:hr4','T:co','9876500004',NULL,'Blacklisted');
UPDATE contacts SET status = 'Awaiting response' WHERE id = '$C1';
COMMIT;
SQL
}
ver() { q "$D" "SELECT version FROM contacts WHERE id = '$1'"; }

tc_init
trap tc_cleanup EXIT
tc_start
su -d postgres -c "CREATE ROLE hrdb_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT" || die "role"
tc_set_password hrdb_app
echo "STAGE4|start $(date '+%Y-%m-%d %H:%M:%S')|throwaway 127.0.0.1:$PORT|0009 sha256 $(sha256sum "$M0009" | cut -d' ' -f1)|rollback $(sha256sum "$R0009" | cut -d' ' -f1)"

# ---- 1. Pre-checks, apply, rollback, re-apply -------------------------------------------------
newdb s_mig "$M0005" "$M0006" "$M0007"
OUT=$(su -d s_mig --single-transaction -v ON_ERROR_STOP=1 -f "$M0009" 2>&1); RC=$?
check M1 "0009 refuses without 0008, and creates nothing" "$(ok "$( { refused 'migration 0008 must be applied first' && [ "$(has0009 s_mig)" = 0 ]; } && echo y)")"
su -d s_mig --single-transaction -f "$M0008" >/dev/null 2>&1 || die "0008 on s_mig"
people s_mig
schema s_mig >"$WORK/schema_0008.sql"
OUT=$("$PGBIN/psql" -X -w -h 127.0.0.1 -p "$PORT" -U postgres -d s_mig -f "$M0009" 2>&1); RC=$?
check M2 "0009 run without --single-transaction and without ON_ERROR_STOP stops at its guard and creates nothing" \
  "$(ok "$( { refused 'inside one transaction' && [ "$(has0009 s_mig)" = 0 ]; } && echo y)")"
OUT=$(su -d s_mig --single-transaction -v ON_ERROR_STOP=1 -f "$M0009" 2>&1); RC=$?
check M3 "0009 applies on 0008; post-checks pass" "$(ok "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q 'post-checks passed' && [ "$(has0009 s_mig)" = 12 ]; } && echo y)")"
check M4 "existing contacts are not deleted and keep their data" \
  "$(ok "$( [ "$(q s_mig "SELECT count(*) FILTER (WHERE deleted_at IS NULL AND deleted_by IS NULL AND delete_reason IS NULL) FROM contacts")" = 4 ] && echo y)")"
OUT=$(su -d s_mig --single-transaction -v ON_ERROR_STOP=1 -f "$M0009" 2>&1); RC=$?
check M5 "0009 refuses to run twice" "$(ok "$(refused 'migration 0009 is applied already' && echo y)")"
OUT=$("$PGBIN/psql" -X -w -h 127.0.0.1 -p "$PORT" -U postgres -d s_mig -f "$R0009" 2>&1); RC=$?
check M6 "the rollback run without --single-transaction stops at its guard" "$(ok "$( { refused 'inside one transaction' && [ "$(has0009 s_mig)" = 12 ]; } && echo y)")"
app s_mig "$ED" "SELECT public.contact_soft_delete('$C2', $(q s_mig "SELECT version FROM contacts WHERE id = '$C2'"), 'T: entered twice');"
[ $RC -eq 0 ] || die "soft delete for M7: $OUT"
OUT=$(su -d s_mig --single-transaction -v ON_ERROR_STOP=1 -f "$R0009" 2>&1); RC=$?
check M7 "the rollback refuses while a contact is soft-deleted (count only), and removes nothing" \
  "$(ok "$( { refused '1 contact(s) are soft-deleted' && [ "$(has0009 s_mig)" = 12 ]; } && echo y)")"
app s_mig "$A1" "SELECT public.contact_restore('$C2');"
OUT=$(su -d s_mig --single-transaction -v ON_ERROR_STOP=1 -f "$R0009" 2>&1); RC=$?
check M8 "the rollback refuses while audit_log holds rows, unless allowed" "$(ok "$( { refused 'audit_log holds' && [ "$(has0009 s_mig)" = 12 ]; } && echo y)")"
OUT=$(su -d s_mig --single-transaction -v ON_ERROR_STOP=1 -v allow_audit_drop=yes -f "$R0009" 2>&1); RC=$?
check M9 "with allow_audit_drop=yes the rollback removes every 0009 object and keeps the contacts" \
  "$(ok "$( { [ $RC -eq 0 ] && [ "$(has0009 s_mig)" = 0 ] && [ "$(q s_mig "SELECT count(*) FROM contacts")" = 4 ]; } && echo y)")"
schema s_mig >"$WORK/schema_rolled_back.sql"
check M10 "after the rollback the schema is identical to 0008's (pg_dump --schema-only)" \
  "$(ok "$(diff -q "$WORK/schema_0008.sql" "$WORK/schema_rolled_back.sql" >/dev/null && echo y)")"
[ -n "${SHOWFAIL:-}" ] && diff "$WORK/schema_0008.sql" "$WORK/schema_rolled_back.sql" | head -20
OUT=$(su -d s_mig --single-transaction -v ON_ERROR_STOP=1 -f "$R0009" 2>&1); RC=$?
check M11 "a second rollback refuses" "$(ok "$(refused 'not (wholly) applied' && echo y)")"
OUT=$(su -d s_mig --single-transaction -v ON_ERROR_STOP=1 -f "$M0009" 2>&1); RC=$?
check M12 "0009 re-applies after the rollback" "$(ok "$( { [ $RC -eq 0 ] && [ "$(has0009 s_mig)" = 12 ]; } && echo y)")"
app s_mig "$M1" "INSERT INTO uploads (for_member_id, file_name, rows_total, rows_added, rows_skipped, import_key)
  VALUES ('$M1', 'T.csv', 1, 1, 0, 'f0000000-0000-4000-8000-0000000000aa');"
OUT=$(su -d s_mig --single-transaction -v ON_ERROR_STOP=1 -v allow_audit_drop=yes -f "$R0009" 2>&1); RC=$?
check M13 "the rollback refuses while a committed import exists (an import_key): nothing removed" "$(ok "$( { refused 'committed imports exist' && [ "$(has0009 s_mig)" = 12 ]; } && echo y)")"

# ---- 2. Audit log ---------------------------------------------------------------------------------
D=s_mig
B=$(q $D "SELECT coalesce(max(id), 0) FROM audit_log")
app $D "$A1" "INSERT INTO users (name, email, role, team_id) VALUES ('T:m9','t-m9@svce.ac.in','member','$TM');"
M9=$(q $D "SELECT id FROM users WHERE email = 't-m9@svce.ac.in'")
check A1 "an admin creating a user writes user.created, attributed to that admin" \
  "$(ok "$( [ "$(audits $D "id > $B AND action = 'user.created' AND actor_id = '$A1' AND system_actor IS NULL AND entity_type = 'user' AND entity_id = '$M9' AND after->>'role' = 'member' AND after->>'team_id' = '$TM'")" = 1 ] && echo y)")"
check A2 "... and the row holds no email or name" "$(ok "$( [ "$(audits $D "id > $B AND (coalesce(before::text,'') || coalesce(after::text,'') || coalesce(details::text,'')) ~ '(svce\.ac\.in|T:m9)'")" = 0 ] && echo y)")"
app $D "$A1" "UPDATE users SET is_active = false, name = 'T:m9 renamed' WHERE id = '$M9';"
check A3 "deactivating and renaming writes one user.updated with before/after is_active and 'name' listed without values" \
  "$(ok "$( [ "$(audits $D "id > $B AND action = 'user.updated' AND before = '{\"is_active\": true}' AND after = '{\"is_active\": false}' AND details->'changed' = '[\"is_active\", \"name\"]' AND NOT (details::text ~ 'renamed')")" = 1 ] && echo y)")"
app $D "$A1" "UPDATE teams SET name = 'T:team renamed' WHERE id = '$TM';"
check A4 "renaming a team writes team.updated with the old and new name" \
  "$(ok "$( [ "$(audits $D "id > $B AND action = 'team.updated' AND entity_id = '$TM' AND before->>'name' = 'T:team' AND after->>'name' = 'T:team renamed'")" = 1 ] && echo y)")"
app $D "$ED" "INSERT INTO hr_pitch (section_title, body, display_order) VALUES ('T:intro','T: first wording',1);" \
  "UPDATE hr_pitch SET body = 'T: second wording' WHERE section_title = 'T:intro';" \
  "DELETE FROM hr_pitch WHERE section_title = 'T:intro';"
check A5 "pitch create, edit and delete are recorded with the wording before and after (Q-36)" \
  "$(ok "$( [ "$(audits $D "id > $B AND actor_id = '$ED' AND ((action = 'pitch.section_created' AND after->>'body' = 'T: first wording')
      OR (action = 'pitch.section_updated' AND before->>'body' = 'T: first wording' AND after->>'body' = 'T: second wording')
      OR (action = 'pitch.section_deleted' AND before->>'body' = 'T: second wording'))")" = 3 ] && echo y)")"
run $D "BEGIN;" "SELECT set_config('hrdb.system_actor', 'maintenance:t:fix name', true) IS NOT NULL;" \
  "UPDATE users SET name = 'T:m2 fixed' WHERE id = '$M2';" "COMMIT;"
check A6 "owner maintenance with hrdb.system_actor is attributed to that system actor" \
  "$(ok "$( [ "$(audits $D "id > $B AND action = 'user.updated' AND entity_id = '$M2' AND actor_id IS NULL AND system_actor = 'maintenance:t:fix name'")" = 1 ] && echo y)")"
run $D "UPDATE users SET google_sub = 't-sub-123' WHERE id = '$M2';"
check A7 "without one it is attributed to the login (db:postgres); linking a sign-in is user.linked without the id" \
  "$(ok "$( [ "$(audits $D "id > $B AND action = 'user.linked' AND system_actor = 'db:postgres' AND before IS NULL AND after IS NULL AND NOT (coalesce(details::text, '') ~ 't-sub')")" = 1 ] && echo y)")"
N=$(audits $D "true")
app $D "$A1" "UPDATE audit_log SET action = 'user.forged' WHERE id = $B + 1;"
check A8 "hrdb_app cannot UPDATE the audit log" "$(ok "$(refused 'permission denied' && echo y)")"
app $D "$A1" "DELETE FROM audit_log;"
check A9 "hrdb_app cannot DELETE from the audit log" "$(ok "$(refused 'permission denied' && echo y)")"
app $D "$A1" "TRUNCATE audit_log;"
check A10 "hrdb_app cannot TRUNCATE the audit log" "$(ok "$(refused 'permission denied' && echo y)")"
run $D "UPDATE audit_log SET action = 'user.forged';"
check A11 "the owner cannot UPDATE it either (trigger)" "$(ok "$(refused 'audit_log is append-only: UPDATE' && echo y)")"
run $D "DELETE FROM audit_log;"
check A12 "... nor DELETE" "$(ok "$(refused 'audit_log is append-only: DELETE' && echo y)")"
run $D "TRUNCATE audit_log;"
check A13 "... nor TRUNCATE" "$(ok "$( { refused 'audit_log is append-only: TRUNCATE' && [ "$(audits $D true)" = "$N" ]; } && echo y)")"
app $D "$ED" "INSERT INTO audit_log (action, entity_type, details) VALUES ('contacts.exported', 'export', '{\"rows\": 3}');"
check A14 "an ED records an export; the actor and time are stamped by the database" \
  "$(ok "$( { [ $RC -eq 0 ] && [ "$(audits $D "action = 'contacts.exported' AND actor_id = '$ED' AND details->>'rows' = '3' AND occurred_at > now() - interval '1 minute'")" = 1 ]; } && echo y)")"
app $D "$ED" "INSERT INTO audit_log (action, entity_type) VALUES ('contacts.exported', 'export') RETURNING id;"
check A14b "an ED cannot read the row back (RETURNING needs the admin-only SELECT policy)" "$(ok "$(refused 'row-level security' && echo y)")"
app $D "$M1" "INSERT INTO audit_log (action, entity_type) VALUES ('contacts.exported', 'export');"
check A15 "a member cannot record an export (RLS)" "$(ok "$(refused 'row-level security' && echo y)")"
app $D "$M1" "INSERT INTO audit_log (action, entity_type) VALUES ('contacts.imported', 'upload');"
check A16 "a member can record their own import" "$(ok "$( [ $RC -eq 0 ] && echo y)")"
app $D "$ED" "INSERT INTO audit_log (action, entity_type) VALUES ('contacts.handed_over', 'transfer');"
check A17 "an ED cannot record a handover (admin only)" "$(ok "$(refused 'row-level security' && echo y)")"
app $D "$A1" "INSERT INTO audit_log (action, entity_type, entity_id) VALUES ('user.created', 'user', '$M1');"
check A18 "nobody can insert a trigger-only event such as user.created" "$(ok "$(refused 'row-level security' && echo y)")"
app $D "" "INSERT INTO audit_log (action, entity_type) VALUES ('contacts.imported', 'upload');"
check A19 "hrdb_app without a signed-in user cannot insert" "$(ok "$(refused 'row-level security' && echo y)")"
app $D "$ED" "INSERT INTO audit_log (action, entity_type, actor_id) VALUES ('contacts.exported', 'export', '$A1');"
check A20 "hrdb_app cannot choose the actor (no column privilege)" "$(ok "$(refused 'permission denied' && echo y)")"
app $D "$ED" "INSERT INTO audit_log (action, entity_type, occurred_at) VALUES ('contacts.exported', 'export', '2000-01-01');"
check A21 "... nor the time" "$(ok "$(refused 'permission denied' && echo y)")"
app $D "$M1" "SELECT count(*) FROM audit_log;"
check A22 "a member reads no audit rows" "$(ok "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -qx 0; } && echo y)")"
app $D "$ED" "SELECT count(*) FROM audit_log;"
check A23 "an ED reads no audit rows" "$(ok "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -qx 0; } && echo y)")"
app $D "$A1" "SELECT count(*) FROM audit_log;"
check A24 "an admin reads them all" "$(ok "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -qx "$(audits $D true)"; } && echo y)")"
app $D "$A1" "CREATE TEMP TABLE audit_log (LIKE public.audit_log); CREATE TEMP TABLE users (LIKE public.users);" \
  "UPDATE public.teams SET name = 'T:team shadowed' WHERE id = '$TM';"
check A25 "temp tables named audit_log and users do not divert or break the trigger (pinned search_path)" \
  "$(ok "$( { [ $RC -eq 0 ] && [ "$(audits $D "action = 'team.updated' AND after->>'name' = 'T:team shadowed'")" = 1 ]; } && echo y)")"
app $D "$A1" "INSERT INTO audit_log (action, entity_type) VALUES ('Contacts.Exported!', 'export');"
check A26 "malformed actions are refused" "$(ok "$(refused 'row-level security\|audit_log_action_format' && echo y)")"

# ---- 3. Soft deletion and restore ----------------------------------------------------------------
B=$(q $D "SELECT max(id) FROM audit_log")
H1=$(q $D "SELECT count(*) FROM status_history WHERE contact_id = '$C1'")
app $D "$M1" "SELECT public.contact_soft_delete('$C1', $(ver $C1), 'T: member tries');"
check D1 "a member cannot delete, even their own contact (42501)" "$(ok "$( { refused 'only an ED or an admin' && [ "$(q $D "SELECT deleted_at IS NULL FROM contacts WHERE id = '$C1'")" = t ]; } && echo y)")"
app $D "" "SELECT public.contact_soft_delete('$C1', $(ver $C1), 'T: anonymous');"
check D2 "hrdb_app without a signed-in user cannot delete" "$(ok "$(refused 'only an ED or an admin' && echo y)")"
app $D "$ED2" "SELECT public.contact_soft_delete('$C1', $(ver $C1), 'T: other team');"
check D3 "an ED cannot delete another team's contact: not found (HRD01), nothing revealed" "$(ok "$(refused 'contact not found' && echo y)")"
app $D "$ED" "SELECT public.contact_soft_delete('$C1', $(( $(ver $C1) - 1 )), 'T: stale');"
check D4 "a stale version is refused (HRD02); nothing changes" "$(ok "$( { refused 'changed since it was read' && [ "$(q $D "SELECT deleted_at IS NULL FROM contacts WHERE id = '$C1'")" = t ]; } && echo y)")"
app $D "$ED" "SELECT public.contact_soft_delete('$C1', $(ver $C1), '  x ');"
check D5 "a reason shorter than 3 characters is refused (22023)" "$(ok "$(refused 'a reason of 3 to 500' && echo y)")"
app $D "$ED" "SELECT public.contact_soft_delete('$C1', $(ver $C1), NULL);"
check D6 "a missing reason is refused" "$(ok "$(refused 'a reason of 3 to 500' && echo y)")"
app $D "$A1" "SELECT public.contact_soft_delete('$C4', $(ver $C4), 'T: blacklisted');"
check D7 "a Blacklisted contact cannot be deleted, even by an admin (Q-4, HRD03)" "$(ok "$(refused 'Blacklisted contact cannot be deleted' && echo y)")"
V1=$(ver $C1)
app $D "$ED" "SELECT public.contact_soft_delete('$C1', $V1, ' T: wrong company ');"
check D8 "the team's ED deletes the contact with a reason; the version moves on" \
  "$(ok "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -qx "$((V1 + 1))" && [ "$(q $D "SELECT deleted_by = '$ED' AND delete_reason = 'T: wrong company' AND deleted_at IS NOT NULL FROM contacts WHERE id = '$C1'")" = t ]; } && echo y)")"
check D9 "it writes contact.deleted, attributed to the ED, with the reason, status and owner (no HR details)" \
  "$(ok "$( [ "$(audits $D "id > $B AND action = 'contact.deleted' AND entity_id = '$C1' AND actor_id = '$ED' AND details->>'reason' = 'T: wrong company' AND details->>'status' = 'Awaiting response' AND details->>'owner_id' = '$M1' AND details->>'owner_team_id' = '$TM' AND NOT (details::text ~ '(T:hr1|98765|example)')")" = 1 ] && echo y)")"
for who in "$M1" "$ED" "$A1"; do
  app $D "$who" "SELECT count(*) FROM contacts WHERE id = '$C1';" "SELECT count(*) FROM status_history WHERE contact_id = '$C1';"
  check "D10:$who" "the deleted contact and its history are hidden from $who" "$(ok "$( { [ $RC -eq 0 ] && [ "$(echo "$OUT" | grep -cx 0)" = 2 ]; } && echo y)")"
done
check D11 "its status history is kept (not deleted)" "$(ok "$( [ "$(q $D "SELECT count(*) FROM status_history WHERE contact_id = '$C1'")" = "$H1" ] && echo y)")"
app $D "$A1" "UPDATE contacts SET notes = 'T: edit a deleted contact' WHERE id = '$C1' RETURNING id;"
check D12 "a deleted contact cannot be edited through hrdb_app (no row)" "$(ok "$( { [ $RC -eq 0 ] && ! echo "$OUT" | grep -q "$C1"; } && echo y)")"
app $D "$A1" "UPDATE contacts SET deleted_at = NULL WHERE id = '$C1';"
check D13 "hrdb_app cannot write deleted_at directly" "$(ok "$(refused 'permission denied' && echo y)")"
app $D "$A1" "DELETE FROM contacts WHERE id = '$C2';"
check D14 "hrdb_app cannot hard-delete a contact" "$(ok "$(refused 'permission denied' && echo y)")"
app $D "$ED" "SELECT public.contact_soft_delete('$C1', $((V1 + 1)), 'T: again');"
check D15 "deleting an already deleted contact: not found" "$(ok "$(refused 'contact not found' && echo y)")"
app $D "$ED" "INSERT INTO contacts (owner_id, hr_name, company, phone, email) VALUES ('$M2','T:hr1 again','T:co','9876500001','T-HR1@example.com');"
C11=$(q $D "SELECT id FROM contacts WHERE hr_name = 'T:hr1 again'")
check D16 "the deleted contact's phone and email are free again (Q-5)" "$(ok "$( [ $RC -eq 0 ] && echo y)")"
app $D "$ED" "SELECT public.contact_restore('$C1');"
check D17 "an ED cannot restore (admin only, Q-5)" "$(ok "$(refused 'only an admin can restore' && echo y)")"
app $D "$A1" "SELECT public.contact_restore('$C1');"
check D18 "restoring while another contact uses the phone/email is refused (HRD04); it stays deleted" \
  "$(ok "$( { refused 'already has this phone or email' && [ "$(q $D "SELECT deleted_at IS NOT NULL FROM contacts WHERE id = '$C1'")" = t ]; } && echo y)")"
app $D "$A1" "SELECT id, delete_reason, total FROM public.contacts_deleted_list(50, 0);"
check D19 "the admin lists deleted contacts with their reason" "$(ok "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -q "^$C1|T: wrong company|1$"; } && echo y)")"
app $D "$ED" "SELECT count(*) FROM public.contacts_deleted_list(50, 0);"
check D20 "an ED cannot list deleted contacts" "$(ok "$(refused 'only an admin can list' && echo y)")"
app $D "$A1" "SELECT count(*) FROM public.contacts_deleted_list(0, 0);"
check D21 "the list refuses a limit outside 1-200" "$(ok "$(refused 'limit must be' && echo y)")"
app $D "$A1" "SELECT public.contact_soft_delete('$C11', $(ver $C11), 'T: the duplicate');"
B2=$(q $D "SELECT max(id) FROM audit_log")
app $D "$A1" "SELECT public.contact_restore('$C1');"
check D22 "once the number is free again, the admin restores the contact; it and its history are visible again" \
  "$(ok "$( { [ $RC -eq 0 ] && [ "$(q $D "SELECT deleted_at IS NULL AND deleted_by IS NULL AND delete_reason IS NULL FROM contacts WHERE id = '$C1'")" = t ]; } && echo y)")"
app $D "$M1" "SELECT count(*) FROM status_history WHERE contact_id = '$C1';"
check D23 "... the owner sees its history again" "$(ok "$( echo "$OUT" | grep -qx "$H1" && echo y)")"
check D24 "restore writes contact.restored with the earlier reason" \
  "$(ok "$( [ "$(audits $D "id > $B2 AND action = 'contact.restored' AND entity_id = '$C1' AND actor_id = '$A1' AND details->>'deleted_reason' = 'T: wrong company'")" = 1 ] && echo y)")"
app $D "$A1" "SELECT public.contact_restore('$C1');"
check D25 "restoring a contact that is not deleted: not found" "$(ok "$(refused 'deleted contact not found' && echo y)")"
app $D "$M1" "CREATE TEMP TABLE contacts (LIKE public.contacts); CREATE TEMP TABLE users (LIKE public.users);" \
  "SELECT public.contact_soft_delete('$C1', $(ver $C1), 'T: shadow');"
check D26 "temp tables do not fool the delete function's role check (pinned search_path)" "$(ok "$(refused 'only an ED or an admin' && echo y)")"

# ---- 4. Import records ----------------------------------------------------------------------------
app $D "$M1" "INSERT INTO uploads (for_member_id, file_name, rows_total, rows_added, rows_skipped, import_key)
  VALUES ('$M1', 'T.csv', 2, 1, 1, 'f0000000-0000-4000-8000-000000000001') RETURNING uploaded_by;"
check U1 "a member records their own import (with an import key); uploaded_by is stamped" "$(ok "$( { [ $RC -eq 0 ] && echo "$OUT" | grep -qx "$M1"; } && echo y)")"
app $D "$M1" "INSERT INTO uploads (for_member_id, file_name, rows_total, rows_added, rows_skipped) VALUES ('$M1', 'T.csv', 1, 1, 0);"
check U2 "... but not a plain upload record without an import key" "$(ok "$(refused 'row-level security' && echo y)")"
app $D "$M1" "INSERT INTO uploads (for_member_id, file_name, rows_total, rows_added, rows_skipped, import_key) VALUES ('$M2', 'T.csv', 1, 1, 0, 'f0000000-0000-4000-8000-000000000002');"
check U3 "... and not for another member" "$(ok "$(refused 'row-level security' && echo y)")"
app $D "$ED" "INSERT INTO uploads (for_member_id, file_name, rows_total, rows_added, rows_skipped, import_key) VALUES ('$M1', 'T.csv', 1, 1, 0, 'f0000000-0000-4000-8000-000000000001');"
check U4 "an import key is used once (a retried commit finds the first record)" "$(ok "$(refused 'uploads_import_key_key' && echo y)")"
app $D "$ED2" "INSERT INTO uploads (for_member_id, file_name, rows_total, rows_added, rows_skipped, import_key) VALUES ('$M1', 'T.csv', 1, 1, 0, 'f0000000-0000-4000-8000-000000000003');"
check U5 "an ED still cannot record an import for another team" "$(ok "$(refused 'row-level security' && echo y)")"

# ---- 5. Privileges after 0009 --------------------------------------------------------------------
check X1 "hrdb_app's writable columns: the 51 of 0004 + uploads.import_key + 4 audit_log columns = 56" \
  "$(ok "$( [ "$(q $D "SELECT count(*) FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace, unnest(ARRAY['INSERT','UPDATE']) p
     WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege('hrdb_app', c.oid, a.attnum, p)")" = 56 ] && echo y)")"
check X2 "hrdb_app has no table-level write, TRUNCATE or TRIGGER on contacts or audit_log" \
  "$(ok "$( [ "$(q $D "SELECT count(*) FROM unnest(ARRAY['public.contacts','public.audit_log']) t, unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','TRIGGER','REFERENCES']) p WHERE has_table_privilege('hrdb_app', t::regclass, p)")" = 0 ] && echo y)")"
app $D "$A1" "SELECT public.audit_admin_change();"
check X3 "hrdb_app cannot call the audit trigger functions" "$(ok "$(refused 'permission denied' && echo y)")"
app $D "$A1" "ALTER TABLE audit_log DISABLE TRIGGER trg_audit_log_append_only;"
check X4 "hrdb_app cannot disable the audit triggers" "$(ok "$(refused 'must be owner' && echo y)")"

# ---- 6. Existing DB suites on a clean copy with 0005-0009 -----------------------------------------
newdb s_suite "$M0005" "$M0006" "$M0007" "$M0008" "$M0009"
for t in "admin_invariant_0007_test.sql -v mode=applied" "contact_ownership_0005_test.sql -v mode=applied" \
         "session_revocation_0006_test.sql -v mode=applied" "write_policies_applied_test.sql"; do
  set -- $t
  OUT=$(pg -U postgres -d s_suite -f "tests/db/$1" "${@:2}" 2>&1)
  V=$(echo "$OUT" | grep -oE 'VERDICT\|[^ ]*.*' | tail -1)
  [ -n "$V" ] || V="no verdict: $(echo "$OUT" | grep -m1 -E 'ERROR' | cut -c1-200)"
  check "T:$1" "$1 ${*:2} on 0009: $V" "$( { echo "$V" | grep -qE 'VERDICT\|(all|0 of)'; } && echo 0 || echo 1)"
  [ -n "${SHOWFAIL:-}" ] && echo "$OUT" | grep -E 'FAIL|ERROR' | head -20
done
check T9 "the suites left no users or contacts behind" "$(ok "$( [ "$(q s_suite "SELECT count(*) FROM users")$(q s_suite "SELECT count(*) FROM contacts")" = 00 ] && echo y)")"

echo "STAGE4|end $(date '+%Y-%m-%d %H:%M:%S')|$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
