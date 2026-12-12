-- HRDB: tests for migration 0007 (exactly two active admins; decision Q-18, approved 2026-12-12).
--
-- ONE TRANSACTION, ALWAYS ROLLED BACK, and it cannot commit (lib/never_commit.sql). Needs 0001-0006
-- and a database with NO users (the state before the initial seed).
--
-- Modes (psql variable "mode"):
--   pre (default)  0007 must NOT be applied. Applies 0007 inside the transaction, verifies it,
--                  runs the rollback file, verifies the rule is gone.
--   applied        0007 must ALREADY be applied (post-apply verification). Applies nothing.
-- The rule is checked at COMMIT, and these tests never commit; so they make the three constraint
-- triggers IMMEDIATE (by name) once a valid state exists, and check each change at the end of its
-- statement inside a savepoint. Commit-time behaviour and concurrency are tested on throwaway
-- clusters by tests/db/admin_invariant/run_admin_invariant_test.sh.
--
-- Targets (lib/target_guard.sql): any local throwaway server by default. The live hrdb27 server
-- is REFUSED unless the operator adds  -v live_rolled_back=yes -v confirm_target=hrdb27@5433
-- (only with an approved plan), and then only if name, port and system identifier all match.
--   psql -X -w -h 127.0.0.1 -p <port> -U postgres -d <throwaway> -f tests/db/admin_invariant_0007_test.sql
--   psql -X -w -h 127.0.0.1 -p <port> -U postgres -d <throwaway> -v mode=applied -f tests/db/admin_invariant_0007_test.sql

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
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '5s';
SET LOCAL hrdb_test.assert_failures = '0';
SET LOCAL hrdb_test.assert_count = '0';
SELECT set_config('hrdb_test.mode', :'mode', true) IS NOT NULL AS mode_recorded \gset

CREATE FUNCTION pg_temp.chk(label text, ok boolean, detail text DEFAULT '') RETURNS void LANGUAGE plpgsql AS $f$
BEGIN
  PERFORM set_config('hrdb_test.assert_count', (current_setting('hrdb_test.assert_count')::int + 1)::text, true);
  IF ok IS TRUE THEN
    RAISE NOTICE 'PASS|%|%', label, detail;
  ELSE
    PERFORM set_config('hrdb_test.assert_failures', (current_setting('hrdb_test.assert_failures')::int + 1)::text, true);
    RAISE NOTICE 'FAIL|%|%', label, detail;
  END IF;
END $f$;

-- Runs sql in a subtransaction; returns 'ok' or the SQLSTATE and the first 80 characters of the error.
CREATE FUNCTION pg_temp.try(sql text) RETURNS text LANGUAGE plpgsql AS $f$
BEGIN
  EXECUTE sql;
  RETURN 'ok';
EXCEPTION WHEN OTHERS THEN
  RETURN SQLSTATE || ' ' || left(SQLERRM, 80);
END $f$;

CREATE FUNCTION pg_temp.admins() RETURNS text LANGUAGE sql AS $f$
  SELECT coalesce(string_agg(name, ',' ORDER BY name), '') FROM public.users WHERE role = 'admin' AND is_active
$f$;

-- ---- State -----------------------------------------------------------------------------
DO $state$
DECLARE
  applied boolean := pg_catalog.to_regprocedure('public.enforce_two_active_admins()') IS NOT NULL;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_users_revoke_sessions_on_deactivation') THEN
    RAISE EXCEPTION 'STATE|MISMATCH|migration 0006 is not applied';
  END IF;
  IF applied <> (current_setting('hrdb_test.mode') = 'applied') THEN
    RAISE EXCEPTION 'STATE|MISMATCH|0007 applied = %, but mode = %', applied, current_setting('hrdb_test.mode');
  END IF;
  IF EXISTS (SELECT 1 FROM public.users) THEN
    RAISE EXCEPTION 'STATE|MISMATCH|this test needs a database without users (the pre-seed state)';
  END IF;
END
$state$;
\if :mode_applied
\else
  \ir ../../db/migrations/20261212_0007_two_active_admins.sql
\endif
-- The migration sets search_path to pg_catalog, pg_temp for the rest of the transaction; the
-- existing team triggers name their tables without a schema, so public goes back on the path.
SET LOCAL search_path = pg_catalog, public, pg_temp;

-- ---- Definition ------------------------------------------------------------------------
SELECT pg_temp.chk('D1 function is SECURITY DEFINER, owned by postgres, fixed search_path, no PUBLIC or hrdb_app EXECUTE',
  p.prosecdef AND p.proowner = 'postgres'::regrole AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']
  AND NOT has_function_privilege('hrdb_app', p.oid, 'EXECUTE') AND NOT has_function_privilege('public', p.oid, 'EXECUTE'))
FROM pg_proc p WHERE p.oid = 'public.enforce_two_active_admins()'::regprocedure;
SELECT pg_temp.chk('D2 three enabled constraint triggers, deferrable, initially deferred',
  count(*) = 3, string_agg(tgname, ',' ORDER BY tgname))
FROM pg_trigger WHERE tgrelid = 'public.users'::regclass AND tgname LIKE 'trg_users_two_active_admins%'
  AND tgenabled = 'O' AND tgdeferrable AND tginitdeferred;
SELECT pg_temp.chk('D3 hrdb_app does not own users and cannot alter its triggers',
  (SELECT relowner FROM pg_class WHERE oid = 'public.users'::regclass) <> 'hrdb_app'::regrole
  AND NOT has_table_privilege('hrdb_app', 'public.users', 'TRIGGER'));
SELECT pg_temp.chk('D4 the users policies are unchanged (0004 definitions)',
  (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'users') = 3);

-- ---- Fixture: two admins, one team (ED + 2 members) -----------------------------------------
INSERT INTO public.users (id, name, email, role) VALUES
  ('bbbbbbbb-0000-4000-8000-000000000001', 'I:admin1', 'i-admin1@svce.ac.in', 'admin'),
  ('bbbbbbbb-0000-4000-8000-000000000002', 'I:admin2', 'i-admin2@svce.ac.in', 'admin'),
  ('bbbbbbbb-0000-4000-8000-000000000011', 'I:ed', 'i-ed@svce.ac.in', 'ed');
INSERT INTO public.teams (id, name, ed_id) VALUES ('bbbbbbbb-0000-4000-8000-000000000031', 'I:team', 'bbbbbbbb-0000-4000-8000-000000000011');
UPDATE public.users SET team_id = 'bbbbbbbb-0000-4000-8000-000000000031' WHERE id = 'bbbbbbbb-0000-4000-8000-000000000011';
INSERT INTO public.users (id, name, email, role, team_id) VALUES
  ('bbbbbbbb-0000-4000-8000-000000000021', 'I:m1', 'i-m1@svce.ac.in', 'member', 'bbbbbbbb-0000-4000-8000-000000000031'),
  ('bbbbbbbb-0000-4000-8000-000000000022', 'I:m2', 'i-m2@svce.ac.in', 'member', 'bbbbbbbb-0000-4000-8000-000000000031'),
  ('bbbbbbbb-0000-4000-8000-000000000023', 'I:m3', 'i-m3@svce.ac.in', 'member', 'bbbbbbbb-0000-4000-8000-000000000031');
INSERT INTO hrdb_auth.sessions (token_hash, user_id, expires_at, idle_timeout)
VALUES (decode(repeat('ab', 32), 'hex'), 'bbbbbbbb-0000-4000-8000-000000000002', now() + interval '1 day', interval '1 hour');
-- From here on, check the rule at the end of every statement.
SET CONSTRAINTS public.teams_ed_fk, public.trg_users_two_active_admins_ins, public.trg_users_two_active_admins_upd,
                public.trg_users_two_active_admins_del IMMEDIATE;
SELECT pg_temp.chk('F1 fixture holds exactly two active admins', pg_temp.admins() = 'I:admin1,I:admin2', pg_temp.admins());

-- ---- Single changes that break the rule (as postgres: the database enforces it for everyone) --
SELECT pg_temp.chk('N1 a third admin cannot be added', r LIKE 'P0001 HRDB requires exactly two active admins (this change leaves 3)%', r)
FROM pg_temp.try($q$INSERT INTO public.users (name, email, role) VALUES ('I:admin3', 'i-admin3@svce.ac.in', 'admin')$q$) r;
SELECT pg_temp.chk('N2 an admin cannot be deactivated on their own', r LIKE 'P0001 %leaves 1)%', r)
FROM pg_temp.try($q$UPDATE public.users SET is_active = false WHERE name = 'I:admin2'$q$) r;
SELECT pg_temp.chk('N3 an admin cannot be demoted on their own', r LIKE 'P0001 %leaves 1)%', r)
FROM pg_temp.try($q$UPDATE public.users SET role = 'member', team_id = 'bbbbbbbb-0000-4000-8000-000000000031' WHERE name = 'I:admin2'$q$) r;
SELECT pg_temp.chk('N4 a member cannot be promoted on their own', r LIKE 'P0001 %leaves 3)%', r)
FROM pg_temp.try($q$UPDATE public.users SET role = 'admin', team_id = NULL WHERE name = 'I:m1'$q$) r;
SELECT pg_temp.chk('N5 an admin cannot be deleted', r LIKE 'P0001 %leaves 1)%', r)
FROM pg_temp.try($q$DELETE FROM public.users WHERE name = 'I:admin2'$q$) r;
SELECT pg_temp.chk('N6 both admins cannot be deactivated together', r LIKE 'P0001 %leaves 0)%', r)
FROM pg_temp.try($q$UPDATE public.users SET is_active = false WHERE role = 'admin'$q$) r;
SELECT pg_temp.chk('N7 after the refusals the two admins are unchanged', pg_temp.admins() = 'I:admin1,I:admin2', pg_temp.admins());
SELECT pg_temp.chk('N8 ordinary changes still work (rename an admin, add a member)',
  pg_temp.try($q$UPDATE public.users SET name = 'I:admin1' WHERE name = 'I:admin1'$q$) = 'ok'
  AND pg_temp.try($q$INSERT INTO public.users (name, email, role, team_id) VALUES ('I:m4', 'i-m4@svce.ac.in', 'member', 'bbbbbbbb-0000-4000-8000-000000000031')$q$) = 'ok');

-- ---- Replacement in one statement keeps the rule at every statement end --------------------
-- (Within a transaction the deferred triggers allow several statements; here, with the triggers
-- made immediate, one UPDATE swaps both rows.)
SELECT pg_temp.chk('P1 one statement deactivates admin2 and promotes m1: allowed',
  pg_temp.try($q$UPDATE public.users SET is_active = CASE WHEN name = 'I:admin2' THEN false ELSE is_active END,
                                         role = CASE WHEN name = 'I:m1' THEN 'admin'::public.user_role ELSE role END,
                                         team_id = CASE WHEN name = 'I:m1' THEN NULL ELSE team_id END
                 WHERE name IN ('I:admin2', 'I:m1')$q$) = 'ok', pg_temp.admins());
SELECT pg_temp.chk('P2 the outgoing admin''s sessions were revoked (0006)',
  (SELECT revoked_reason FROM hrdb_auth.sessions WHERE user_id = 'bbbbbbbb-0000-4000-8000-000000000002') = 'user_inactive');
SELECT pg_temp.chk('P3 an inactive admin cannot be reactivated on their own (it would make 3)', r LIKE 'P0001 %leaves 3)%', r)
FROM pg_temp.try($q$UPDATE public.users SET is_active = true WHERE name = 'I:admin2'$q$) r;

-- ---- Through hrdb_app and RLS, acting for admin1: the same rule applies -----------------------
SELECT set_config('app.user_id', 'bbbbbbbb-0000-4000-8000-000000000001', true) IS NOT NULL AS actor_set \gset
SET LOCAL ROLE hrdb_app;
SELECT pg_temp.chk('H0 running as hrdb_app', current_user = 'hrdb_app' AND current_setting('is_superuser') = 'off');
SELECT pg_temp.chk('H1 hrdb_app (admin) cannot deactivate the other admin on their own', r LIKE 'P0001 %leaves 1)%', r)
FROM pg_temp.try($q$UPDATE public.users SET is_active = false WHERE name = 'I:m1'$q$) r;
SELECT pg_temp.chk('H2 hrdb_app (admin) cannot register a third admin', r LIKE 'P0001 %leaves 3)%', r)
FROM pg_temp.try($q$INSERT INTO public.users (name, email, role) VALUES ('I:admin3', 'i-admin3@svce.ac.in', 'admin')$q$) r;
SELECT pg_temp.chk('H3 hrdb_app cannot switch the triggers off', r LIKE '42501%', r)
FROM pg_temp.try($q$ALTER TABLE public.users DISABLE TRIGGER trg_users_two_active_admins_upd$q$) r;
SELECT pg_temp.chk('H4 hrdb_app cannot set session_replication_role', r LIKE '42501%', r)
FROM pg_temp.try($q$SET session_replication_role = replica$q$) r;
SELECT pg_temp.chk('H5 hrdb_app cannot call the check function', r LIKE '42501%', r)
FROM pg_temp.try($q$SELECT public.enforce_two_active_admins()$q$) r;
RESET ROLE;

-- ---- Isolation level -------------------------------------------------------------------------
-- (The isolation level of this transaction is READ COMMITTED; REPEATABLE READ is tested on the
-- throwaway cluster, where transactions can begin at that level.)
SELECT pg_temp.chk('I1 this test ran at READ COMMITTED', current_setting('transaction_isolation') = 'read committed');

\if :mode_applied
\else
  -- ---- Rollback file -------------------------------------------------------------------------
  SET CONSTRAINTS ALL DEFERRED;
  \ir ../../db/rollback/20261212_0007_two_active_admins.down.sql
  SET LOCAL search_path = pg_catalog, public, pg_temp;
  SELECT pg_temp.chk('B1 after the rollback file no 0007 object remains',
    pg_catalog.to_regprocedure('public.enforce_two_active_admins()') IS NULL
    AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname LIKE 'trg_users_two_active_admins%'));
  SELECT pg_temp.chk('B2 without 0007 a third admin can be added again (0004 behaviour)',
    pg_temp.try($q$INSERT INTO public.users (name, email, role) VALUES ('I:admin9', 'i-admin9@svce.ac.in', 'admin')$q$) = 'ok');
\endif

SELECT CASE WHEN current_setting('hrdb_test.assert_failures') = '0'
            THEN format('VERDICT|all %s assertion(s) passed', current_setting('hrdb_test.assert_count'))
            ELSE format('VERDICT|%s of %s assertion(s) failed', current_setting('hrdb_test.assert_failures'), current_setting('hrdb_test.assert_count'))
       END AS verdict;
ROLLBACK;
