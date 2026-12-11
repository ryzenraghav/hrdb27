-- HRDB: the 0004 write matrix over a REAL hrdb_app login (not SET ROLE), inside one transaction
-- that is always rolled back. Needs the fixtures/two_teams.sql rows to be COMMITTED in the target
-- database, so it is for a THROWAWAY database only (never hrdb27):
--   psql -X -h 127.0.0.1 -p 5499 -U hrdb_app -d hrdb27 -f tests/db/write_policies_hrdb_app_checks.sql

\set ON_ERROR_STOP on
\pset pager off
SET client_min_messages = notice;

BEGIN;
SET LOCAL statement_timeout = '120s';
SET LOCAL hrdb_test.assert_failures = '0';
SET LOCAL hrdb_test.assert_count = '0';

DO $$
BEGIN
  IF session_user <> 'hrdb_app' OR current_user <> 'hrdb_app' OR current_setting('is_superuser') <> 'off' THEN
    RAISE EXCEPTION 'run over a real hrdb_app login (session_user=%)', session_user;
  END IF;
  IF current_setting('port') = '5433' THEN
    RAISE EXCEPTION 'refusing to run on port 5433 (hrdb27 server): needs committed fixtures';
  END IF;
END $$;

\ir lib/write_helpers.sql
\ir lib/write_matrix.sql

DO $$
DECLARE
  f int := current_setting('hrdb_test.assert_failures')::int;
  n int := current_setting('hrdb_test.assert_count')::int;
BEGIN
  IF f = 0 THEN RAISE NOTICE 'VERDICT|all % checks passed over a real hrdb_app login', n;
  ELSE RAISE EXCEPTION 'VERDICT|% of % checks failed', f, n; END IF;
END $$;

ROLLBACK;
