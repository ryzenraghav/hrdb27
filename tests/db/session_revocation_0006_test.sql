-- HRDB: tests for migration 0006 (deactivating a user revokes their sessions; decision C8).
--
-- ONE TRANSACTION, ALWAYS ROLLED BACK, and it cannot commit (lib/never_commit.sql). Needs
-- migrations 0001-0004 (0005 optional).
--
-- Modes (psql variable "mode"):
--   pre (default)  0006 must NOT be applied. Applies 0006 inside the transaction, verifies it,
--                  runs the rollback file, verifies the 0003 behaviour is back.
--   applied        0006 must ALREADY be applied (post-apply verification). Applies nothing.
-- Migration-state problems stop the run with   STATE|MISMATCH|...   (nothing is verified);
-- verification problems are counted and end with   VERDICT|n of m assertion(s) failed.
--
-- Targets (lib/target_guard.sql): any local throwaway server by default. The live hrdb27 server
-- is REFUSED unless the operator adds  -v live_rolled_back=yes -v confirm_target=hrdb27@5433
-- (only with an approved plan), and then only if name, port and system identifier all match.
--   psql -X -h 127.0.0.1 -p 5499 -U postgres -d <throwaway> -f tests/db/session_revocation_0006_test.sql
--   psql -X -h 127.0.0.1 -p 5499 -U postgres -d <throwaway> -v mode=applied -f tests/db/session_revocation_0006_test.sql

\set ON_ERROR_STOP on
\pset pager off
SET client_min_messages = notice;

\if :{?mode}
\else
  \set mode pre
\endif
SELECT :'mode' IN ('pre', 'applied') AS mode_ok, :'mode' = 'applied' AS mode_applied \gset
\if :mode_ok
\else
  DO $usage$ BEGIN RAISE EXCEPTION 'USAGE|mode must be pre (default) or applied'; END $usage$;
\endif

\ir lib/target_guard.sql

BEGIN;
\ir lib/never_commit.sql
SET LOCAL statement_timeout = '120s';
SET LOCAL lock_timeout = '5s';
SET LOCAL hrdb_test.assert_failures = '0';
SET LOCAL hrdb_test.assert_count = '0';
SELECT set_config('hrdb_test.mode', :'mode', true) IS NOT NULL AS mode_recorded \gset

-- -----------------------------------------------------------------------------
-- Migration state (read-only). Expected values: section 4 of db/plans/20261211_apply_0005_0006.md.
-- -----------------------------------------------------------------------------
\ir lib/state_pins.sql
SELECT set_config('hrdb_test.state_mismatch', concat_ws('; ',
  CASE WHEN to_regclass('hrdb_auth.sessions') IS NULL OR to_regprocedure('hrdb_auth.resolve_session(bytea)') IS NULL
       THEN 'migration 0003 (hrdb_auth) is not applied' END,
  CASE WHEN :'mode' = 'pre' AND (:'pin_revoke_src' <> '' OR :'pin_revoke_trigger' <> '') THEN '0006 is already applied (use -v mode=applied)' END,
  CASE WHEN :'mode' = 'applied' AND :'pin_revoke_src' = '' THEN '0006 is not applied (no hrdb_auth.revoke_sessions_on_deactivation)' END,
  CASE WHEN :'mode' = 'applied' AND :'pin_revoke_src' NOT IN ('', 'da7e04292a3b8eb00dd1cc706b4ed5ba') THEN 'revoke_sessions_on_deactivation body is not the 0006 version (md5 ' || :'pin_revoke_src' || ')' END,
  CASE WHEN :'mode' = 'applied' AND :'pin_revoke_src' <> '' AND :'pin_revoke_comment' <> 'HRDB migration 0006: revokes every active session of a user whose is_active changes from true.' THEN 'the 0006 marker comment differs' END,
  CASE WHEN :'mode' = 'applied' AND :'pin_revoke_trigger' <> 'CREATE TRIGGER trg_users_revoke_sessions_on_deactivation AFTER UPDATE OF is_active ON public.users FOR EACH ROW WHEN (((old.is_active IS TRUE) AND (new.is_active IS NOT TRUE))) EXECUTE FUNCTION hrdb_auth.revoke_sessions_on_deactivation() [O]'
       THEN 'trigger trg_users_revoke_sessions_on_deactivation is missing, disabled or different' END
), true) IS NOT NULL AS state_checked \gset
DO $state$
BEGIN
  IF current_setting('hrdb_test.state_mismatch') <> '' THEN
    RAISE EXCEPTION 'STATE|MISMATCH|mode %: %', current_setting('hrdb_test.mode'), current_setting('hrdb_test.state_mismatch')
      USING HINT = 'The database is not in the migration state this mode expects. Nothing was verified; nothing was changed.';
  END IF;
  RAISE NOTICE 'STATE|OK|mode %: %', current_setting('hrdb_test.mode'),
    CASE current_setting('hrdb_test.mode') WHEN 'pre' THEN '0003 in place, 0006 not applied' ELSE '0006 applied exactly as reviewed' END;
END
$state$;

\ir lib/write_helpers.sql
\ir fixtures/two_teams.sql
-- Check the deferred ED foreign key now. Named, not ALL: ALL would also fire the commit lock.
SET CONSTRAINTS public.teams_ed_fk IMMEDIATE;

-- Sessions (token hashes are SHA-256 of fixed test strings; never real tokens).
INSERT INTO hrdb_auth.sessions (id, token_hash, user_id, expires_at, idle_timeout, revoked_at, revoked_reason) VALUES
  ('aaaaaaaa-0000-4000-8000-0000000000a1', sha256('t:a1-one'::bytea), 'aaaaaaaa-0000-4000-8000-000000000012', now() + interval '1 day', interval '2 hours', NULL, NULL),
  ('aaaaaaaa-0000-4000-8000-0000000000a2', sha256('t:a1-two'::bytea), 'aaaaaaaa-0000-4000-8000-000000000012', now() + interval '1 day', interval '2 hours', NULL, NULL),
  ('aaaaaaaa-0000-4000-8000-0000000000a3', sha256('t:a1-old'::bytea), 'aaaaaaaa-0000-4000-8000-000000000012', now() + interval '1 day', interval '2 hours', now(), 'logout'),
  ('aaaaaaaa-0000-4000-8000-0000000000a4', sha256('t:a2'::bytea),     'aaaaaaaa-0000-4000-8000-000000000013', now() + interval '1 day', interval '2 hours', NULL, NULL),
  ('aaaaaaaa-0000-4000-8000-0000000000a5', sha256('t:b1'::bytea),     'aaaaaaaa-0000-4000-8000-000000000022', now() + interval '1 day', interval '2 hours', NULL, NULL),
  ('aaaaaaaa-0000-4000-8000-0000000000a6', sha256('t:b2'::bytea),     'aaaaaaaa-0000-4000-8000-000000000023', now() + interval '1 day', interval '2 hours', NULL, NULL),
  ('aaaaaaaa-0000-4000-8000-0000000000a7', sha256('t:adm-1'::bytea),  'aaaaaaaa-0000-4000-8000-000000000001', now() + interval '1 day', interval '2 hours', NULL, NULL),
  ('aaaaaaaa-0000-4000-8000-0000000000a8', sha256('t:adm-2'::bytea),  'aaaaaaaa-0000-4000-8000-000000000001', now() + interval '1 day', interval '2 hours', NULL, NULL),
  ('aaaaaaaa-0000-4000-8000-0000000000a9', sha256('t:adm-3'::bytea),  'aaaaaaaa-0000-4000-8000-000000000001', now() + interval '1 day', interval '2 hours', NULL, NULL);
SELECT set_config('hrdb_test.old_revoked_at',
  (SELECT revoked_at::text FROM hrdb_auth.sessions WHERE id = 'aaaaaaaa-0000-4000-8000-0000000000a3'), true) IS NOT NULL;

-- Revocation state of one fixture session: 'active' or the reason.
CREATE FUNCTION pg_temp.sess(p_last text) RETURNS text LANGUAGE sql AS $$
  SELECT coalesce(revoked_reason, 'active') FROM hrdb_auth.sessions WHERE id = ('aaaaaaaa-0000-4000-8000-0000000000' || p_last)::uuid
$$;

\if :mode_applied
\else
\ir ../../db/migrations/20261211_0006_revoke_sessions_on_deactivation.sql
RESET search_path;
\endif

\ir lib/state_pins.sql
SELECT pg_temp.chk('M0 function body, marker and trigger are exactly the reviewed 0006 versions',
  :'pin_revoke_src' = 'da7e04292a3b8eb00dd1cc706b4ed5ba'
  AND :'pin_revoke_comment' = 'HRDB migration 0006: revokes every active session of a user whose is_active changes from true.'
  AND :'pin_revoke_trigger' LIKE 'CREATE TRIGGER trg_users_revoke_sessions_on_deactivation AFTER UPDATE OF is_active ON public.users FOR EACH ROW WHEN (((old.is_active IS TRUE) AND (new.is_active IS NOT TRUE))) EXECUTE FUNCTION hrdb_auth.revoke_sessions_on_deactivation() [O]');
-- With 0009 applied (it changes three policies and adds audit_log's two), the pins must equal its reviewed state instead.
SELECT pg_temp.chk('I1 16 policies (18 with 0009); all identical to hrdb27 before 0006, or to the reviewed 0009, 0011 or 0012 state (0006 adds none)', :'pin_policy_count' = CASE :'pin_has0009' WHEN 't' THEN '18' ELSE '16' END
  AND :'pin_other_policies' = CASE WHEN :'pin_has0012' THEN '3d8731a3712fc5b57fc63250835f2c2b' WHEN :'pin_has0011' THEN '72ef2859b9bae4d900f42cbc86177652' WHEN :'pin_has0009' THEN '3c1eb3b8e0da54af034663cbf6b0e412' ELSE '354e048476487cdab317f9b57e9aa939' END, 'md5 ' || :'pin_other_policies');
SELECT pg_temp.chk('I2 every other function identical, incl. login_google, resolve_session, revoke_session, revoke_my_sessions (or the reviewed 0011 state)',
  :'pin_other_functions' = CASE WHEN :'pin_has0011' THEN '57df9d178a239afb875be85c57148ab8' ELSE '46f76cdd1ad31b2d80dfdff0aef0c5e1' END, 'md5 ' || :'pin_other_functions');
SELECT pg_temp.chk('I3 every other trigger identical, and enabled as before', :'pin_other_triggers' = 'e5fd8ea50dc0a50a72f0544999f5117b',
  'md5 ' || :'pin_other_triggers');
SELECT pg_temp.chk('I4 table and column grants identical (public and hrdb_auth; or the reviewed 0009, 0010 or 0011 state)', :'pin_grants' = CASE WHEN :'pin_has0011' THEN 'dde85a668311c88125f839aaafec3cd7' WHEN :'pin_has0010' THEN 'bfc852ac67f37e0badfb0201e4bf2db3' WHEN :'pin_has0009' THEN 'b289efb682a3280c6b06e0d4c805c2ae' ELSE '35bf4e1227873a7c09250a59dc697023' END,
  'md5 ' || :'pin_grants');

SELECT pg_temp.chk('M1 trigger function: SECURITY DEFINER, owner postgres, pinned path, no PUBLIC/hrdb_app EXECUTE',
  EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'hrdb_auth.revoke_sessions_on_deactivation()'::regprocedure AND p.prosecdef
            AND p.proowner = 'postgres'::regrole AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']
            AND NOT has_function_privilege('hrdb_app', p.oid, 'EXECUTE')
            AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0)));
SELECT pg_temp.chk('M2 trigger on public.users, enabled, AFTER UPDATE OF is_active, only on true -> not true',
  EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgname = 'trg_users_revoke_sessions_on_deactivation'
            AND t.tgrelid = 'public.users'::regclass AND t.tgenabled = 'O'
            AND pg_get_triggerdef(t.oid) LIKE '%AFTER UPDATE OF is_active ON public.users%WHEN (((old.is_active IS TRUE) AND (new.is_active IS NOT TRUE)))%'));
SELECT pg_temp.chk('M3 hrdb_app still has no privileges on hrdb_auth.sessions',
  NOT has_table_privilege('hrdb_app', 'hrdb_auth.sessions', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE'));

-- Q-15 (migration 0013, 2026-12-14): a user who owns contacts cannot be deactivated. The fixture's
-- m_a1, m_a2 and m_b1 own contacts, so with 0013 applied: first show the refusal revokes nothing, then
-- hand their contacts over (as the Admin's handover would) so the 0006 checks below run unchanged.
SELECT (pg_catalog.to_regprocedure('public.users_deactivate_owns_no_contacts()') IS NOT NULL) AS has0013 \gset
\if :has0013
SET LOCAL ROLE hrdb_app;
SELECT set_config('app.user_id', 'aaaaaaaa-0000-4000-8000-000000000001', true) IS NOT NULL;
SELECT pg_temp.sqlstate_of($q$UPDATE public.users SET is_active = false WHERE id = 'aaaaaaaa-0000-4000-8000-000000000012'$q$) AS q15_state \gset
SELECT set_config('app.user_id', '', true) IS NOT NULL;
RESET ROLE;
SELECT pg_temp.chk('Q15 (0013) deactivating m_a1, who owns contacts, is refused (HRD10) and revokes none of their sessions',
  :'q15_state' = 'HRD10' AND pg_temp.sess('a1') = 'active' AND pg_temp.sess('a2') = 'active', 'got ' || :'q15_state');
UPDATE public.contacts SET owner_id = 'aaaaaaaa-0000-4000-8000-000000000011' WHERE owner_id IN ('aaaaaaaa-0000-4000-8000-000000000012', 'aaaaaaaa-0000-4000-8000-000000000013');
UPDATE public.contacts SET owner_id = 'aaaaaaaa-0000-4000-8000-000000000023' WHERE owner_id = 'aaaaaaaa-0000-4000-8000-000000000022';
\endif

-- Admin deactivates m_a1 through the application role.
SET LOCAL ROLE hrdb_app;
SELECT set_config('app.user_id', 'aaaaaaaa-0000-4000-8000-000000000001', true) IS NOT NULL;
UPDATE public.users SET is_active = false WHERE id = 'aaaaaaaa-0000-4000-8000-000000000012';
SELECT pg_temp.chk('V1 resolve_session refuses the deactivated user''s session',
  (SELECT count(*) FROM hrdb_auth.resolve_session(sha256('t:a1-one'::bytea))) = 0);
-- ...and the admin reactivates them before they make another request.
UPDATE public.users SET is_active = true WHERE id = 'aaaaaaaa-0000-4000-8000-000000000012';
SELECT pg_temp.chk('V2 after reactivation the old sessions stay invalid (both)',
  (SELECT count(*) FROM hrdb_auth.resolve_session(sha256('t:a1-one'::bytea))) = 0
  AND (SELECT count(*) FROM hrdb_auth.resolve_session(sha256('t:a1-two'::bytea))) = 0);
SELECT pg_temp.chk('V3 other users'' sessions still resolve',
  (SELECT count(*) FROM hrdb_auth.resolve_session(sha256('t:a2'::bytea))) = 1);
-- Edits that are not a deactivation revoke nothing.
UPDATE public.users SET name = 'T:m_a2 renamed' WHERE id = 'aaaaaaaa-0000-4000-8000-000000000013';
UPDATE public.users SET is_active = true WHERE id = 'aaaaaaaa-0000-4000-8000-000000000013';
UPDATE public.users SET team_id = 'aaaaaaaa-0000-4000-8000-000000000031' WHERE id = 'aaaaaaaa-0000-4000-8000-000000000023';
-- A deactivation that is rolled back revokes nothing either.
DO $$
BEGIN
  BEGIN
    UPDATE public.users SET is_active = false WHERE id = 'aaaaaaaa-0000-4000-8000-000000000013';
    RAISE EXCEPTION USING ERRCODE = 'P0099';
  EXCEPTION WHEN SQLSTATE 'P0099' THEN NULL;
  END;
END $$;
SELECT pg_temp.chk('SEC1 hrdb_app cannot attach the function to a table of its own',
  pg_temp.sqlstate_of('CREATE TEMP TABLE hijack (id uuid, is_active boolean)') = 'no error'
  AND pg_temp.sqlstate_of('CREATE TRIGGER t AFTER UPDATE ON pg_temp.hijack FOR EACH ROW EXECUTE FUNCTION hrdb_auth.revoke_sessions_on_deactivation()') = '42501');
SELECT pg_temp.chk('SEC2 hrdb_app cannot drop or disable the trigger',
  pg_temp.sqlstate_of('DROP TRIGGER trg_users_revoke_sessions_on_deactivation ON public.users') = '42501'
  AND pg_temp.sqlstate_of('ALTER TABLE public.users DISABLE TRIGGER trg_users_revoke_sessions_on_deactivation') = '42501');
SELECT pg_temp.chk('SEC3 hrdb_app still cannot read or revoke sessions directly',
  pg_temp.sqlstate_of('SELECT 1 FROM hrdb_auth.sessions') = '42501'
  AND pg_temp.sqlstate_of('UPDATE hrdb_auth.sessions SET revoked_at = now()') = '42501');
SELECT pg_temp.chk('SEC4 a member cannot deactivate anyone (no session is touched)',
  pg_temp.attempt('m_b1', $q$UPDATE public.users SET is_active = false WHERE id = {m_b2}$q$) = 'rows=0');
-- Session resolution and logout still work (0003 functions, called as hrdb_app like the backend).
SELECT set_config('app.user_id', 'aaaaaaaa-0000-4000-8000-000000000001', true) IS NOT NULL AS admin_identity \gset
SELECT pg_temp.chk('L1 resolve_session still returns an active session (the admin''s)',
  (SELECT session_user_id::text FROM hrdb_auth.resolve_session(sha256('t:adm-1'::bytea))) = 'aaaaaaaa-0000-4000-8000-000000000001');
SELECT pg_temp.chk('L2 logout: revoke_session ends that one session',
  hrdb_auth.revoke_session(sha256('t:adm-1'::bytea)) IS TRUE
  AND (SELECT count(*) FROM hrdb_auth.resolve_session(sha256('t:adm-1'::bytea))) = 0
  AND (SELECT count(*) FROM hrdb_auth.resolve_session(sha256('t:adm-2'::bytea))) = 1);
SELECT pg_temp.chk('L3 logout everywhere: revoke_my_sessions ends the user''s other sessions only',
  hrdb_auth.revoke_my_sessions() = 2
  AND (SELECT count(*) FROM hrdb_auth.resolve_session(sha256('t:adm-3'::bytea))) = 0);
SELECT set_config('app.user_id', '', true) IS NOT NULL;
DROP TABLE pg_temp.hijack;
RESET ROLE;
SELECT pg_temp.chk('L4 the logout reasons are recorded (logout, logout_all, logout_all); other users untouched by them',
  pg_temp.sess('a7') = 'logout' AND pg_temp.sess('a8') = 'logout_all' AND pg_temp.sess('a9') = 'logout_all' AND pg_temp.sess('a4') = 'active');

SELECT pg_temp.chk('V4 both of m_a1''s active sessions were revoked with reason user_inactive',
  pg_temp.sess('a1') = 'user_inactive' AND pg_temp.sess('a2') = 'user_inactive');
SELECT pg_temp.chk('V5 an already-revoked session keeps its original reason and time',
  pg_temp.sess('a3') = 'logout'
  AND (SELECT revoked_at::text FROM hrdb_auth.sessions WHERE id = 'aaaaaaaa-0000-4000-8000-0000000000a3') = current_setting('hrdb_test.old_revoked_at'));
SELECT pg_temp.chk('V6 rename, true->true and team change revoke nothing; a rolled-back deactivation revokes nothing',
  pg_temp.sess('a4') = 'active' AND pg_temp.sess('a6') = 'active');

-- postgres deactivating directly is covered too.
UPDATE public.users SET is_active = false WHERE id = 'aaaaaaaa-0000-4000-8000-000000000022';
SELECT pg_temp.chk('V7 a deactivation by postgres (maintenance) also revokes', pg_temp.sess('a5') = 'user_inactive');

-- pre only: rollback 0006.
\if :mode_applied
\else
\ir ../../db/rollback/20261211_0006_revoke_sessions_on_deactivation.down.sql
RESET search_path;
SELECT pg_temp.chk('R1 after rollback: trigger and function are gone',
  to_regprocedure('hrdb_auth.revoke_sessions_on_deactivation()') IS NULL
  AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_users_revoke_sessions_on_deactivation'));
UPDATE public.users SET is_active = false WHERE id = 'aaaaaaaa-0000-4000-8000-000000000013';
SELECT pg_temp.chk('R2 after rollback: deactivation no longer revokes at once (0003 behaviour)', pg_temp.sess('a4') = 'active');
SELECT pg_temp.chk('R3 after rollback: resolve_session still refuses the inactive user and revokes then',
  (SELECT count(*) FROM hrdb_auth.resolve_session(sha256('t:a2'::bytea))) = 0 AND pg_temp.sess('a4') = 'user_inactive');
SELECT pg_temp.chk('R4 revocations made under 0006 stay revoked after the rollback',
  pg_temp.sess('a1') = 'user_inactive' AND pg_temp.sess('a2') = 'user_inactive' AND pg_temp.sess('a5') = 'user_inactive');
\ir lib/state_pins.sql
SELECT pg_temp.chk('R5 after rollback: nothing of 0006 remains and everything else is identical to before',
  :'pin_revoke_src' = '' AND :'pin_revoke_trigger' = '' AND :'pin_other_functions' = '46f76cdd1ad31b2d80dfdff0aef0c5e1'
  AND :'pin_other_triggers' = 'e5fd8ea50dc0a50a72f0544999f5117b' AND :'pin_grants' = '35bf4e1227873a7c09250a59dc697023');
\endif

DO $$
DECLARE
  f int := current_setting('hrdb_test.assert_failures')::int;
  n int := current_setting('hrdb_test.assert_count')::int;
BEGIN
  IF f = 0 THEN
    RAISE NOTICE 'VERDICT|all % assertions passed (mode %, target %)', n, current_setting('hrdb_test.mode'), current_setting('hrdb_test.target');
  ELSE
    RAISE EXCEPTION 'VERDICT|% of % assertion(s) failed (mode %); the migration state was as expected, but the checks above marked FAIL did not hold', f, n, current_setting('hrdb_test.mode');
  END IF;
END $$;

ROLLBACK;
