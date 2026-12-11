-- HRDB: test the six SELECT policies AS THEY ARE in the database, as hrdb_app, with fixtures that are
-- ALWAYS rolled back. Reports PASS/FAIL against the required behaviour; it does not change anything.
--
-- Why fixtures are inserted as postgres: hrdb_app has SELECT only, and rows from an uncommitted
-- transaction are invisible to any other connection. So one transaction:
--   1. postgres inserts the fixtures (tests/db/fixtures/two_teams.sql),
--   2. SET LOCAL ROLE hrdb_app: from here every query is checked with hrdb_app's privileges and
--      policies (no superuser rights, no BYPASSRLS); the script asserts this,
--   3. ROLLBACK. There is no COMMIT; on any error psql stops and the server aborts the transaction.
-- No policy, grant, schema, trigger or constraint statements.
--
-- Run (password from the libpq password file):
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 -f tests/db/rls_select_policies.sql
-- Before db/migrations/20261210_0001 and _0002 were applied, five matrix cells failed (the two
-- defects they fix). With both applied (2026-12-10) every check passes: 72/72, 17/17, 9/9.

\set ON_ERROR_STOP on
\pset pager off
SET client_min_messages = notice;

BEGIN;
SET LOCAL statement_timeout = '60s';
SET LOCAL lock_timeout = '5s';

\ir fixtures/two_teams.sql

SET LOCAL ROLE hrdb_app;

DO $$
DECLARE
  ok boolean;
BEGIN
  ok := current_user = 'hrdb_app'
        AND current_setting('is_superuser') = 'off'
        AND current_setting('row_security') = 'on'
        AND NOT (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user);
  RAISE NOTICE 'RESULT|setup|-|%|current_user=% is_superuser=% row_security=%',
    CASE WHEN ok THEN 'PASS' ELSE 'FAIL' END, current_user,
    current_setting('is_superuser'), current_setting('row_security');
  IF NOT ok THEN RAISE EXCEPTION 'not running as a restricted hrdb_app session'; END IF;
END $$;

SET LOCAL hrdb_test.phase = 'current';
\ir lib/visibility_matrix.sql

-- Cross-team isolation (17 lookups) and refused writes (9): shared with rls_fix_migrations_test.sql.
\ir lib/isolation_write_checks.sql

-- Malformed identity and the documented limitation.
DO $$
DECLARE
  n int;
BEGIN
  PERFORM set_config('app.user_id', 'not-a-uuid', true);
  BEGIN
    SELECT count(*) INTO n FROM public.contacts;
    RAISE NOTICE 'RESULT|edge|malformed app.user_id|%|rows=%', CASE WHEN n = 0 THEN 'PASS' ELSE 'FAIL' END, n;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'RESULT|edge|malformed app.user_id|PASS|query refused: % %', SQLSTATE, SQLERRM;
  END;

  -- Known limitation (handoff section 6): whoever can run SQL as hrdb_app can claim any identity.
  PERFORM set_config('app.user_id', 'aaaaaaaa-0000-4000-8000-000000000001', true);
  SELECT count(*) INTO n FROM public.contacts WHERE hr_name LIKE 'T:%';
  RAISE NOTICE 'RESULT|info|hrdb_app can set app.user_id to the admin id|INFO|contacts visible=%', n;
END $$;

RESET ROLE;
ROLLBACK;

-- After rollback (new transaction): no fixture rows may remain.
SELECT 'RESULT|cleanup|no fixture rows remain|' ||
       CASE WHEN n = 0 THEN 'PASS' ELSE 'FAIL' END || '|rows=' || n AS cleanup
FROM (SELECT (SELECT count(*) FROM public.users WHERE id::text LIKE 'aaaaaaaa-%')
           + (SELECT count(*) FROM public.teams WHERE id::text LIKE 'aaaaaaaa-%')
           + (SELECT count(*) FROM public.contacts WHERE id::text LIKE 'aaaaaaaa-%')
           + (SELECT count(*) FROM public.status_history WHERE id::text LIKE 'aaaaaaaa-%')
           + (SELECT count(*) FROM public.uploads WHERE id::text LIKE 'aaaaaaaa-%')
           + (SELECT count(*) FROM public.hr_pitch WHERE id::text LIKE 'aaaaaaaa-%') AS n) s;
