-- HRDB: permission tests for migration 0004 AS APPLIED (it is not re-applied). One transaction,
-- ALWAYS rolled back: fixtures are inserted as postgres, every check runs as the restricted role
-- (SET LOCAL ROLE hrdb_app), each write is undone right after it runs.
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 -f tests/db/write_policies_applied_test.sql
-- Same checks as write_policies_migration_test.sql, minus apply/rollback: the 72-cell read matrix,
-- 17 isolation lookups, the 95-write matrix, trigger-hijack, history and append-only checks.

\set ON_ERROR_STOP on
\pset pager off
SET client_min_messages = notice;

BEGIN;
SET LOCAL statement_timeout = '120s';
SET LOCAL lock_timeout = '5s';
SET LOCAL hrdb_test.assert_failures = '0';
SET LOCAL hrdb_test.assert_count = '0';

DO $$
BEGIN
  -- 16 policies from 0004; migration 0009 adds audit_log's two.
  IF (SELECT count(*) FROM pg_catalog.pg_policies WHERE schemaname = 'public' AND tablename <> 'audit_log') <> 16 THEN
    RAISE EXCEPTION 'migration 0004 is not applied (expected 16 policies)';
  END IF;
END $$;

\ir lib/write_helpers.sql

\ir fixtures/two_teams.sql
-- Name the constraint (not ALL): with migration 0007 applied, ALL would also make the two-admins
-- rule immediate, and these fixtures deliberately hold one active and one inactive admin. The
-- rule is checked at COMMIT, which this rolled-back test never reaches; 0007 has its own tests.
SET CONSTRAINTS public.teams_ed_fk IMMEDIATE;

SELECT set_config('hrdb_test.data_before',
  (SELECT md5(string_agg(t, '|' ORDER BY t)) FROM (
     SELECT 'u' || u::text FROM public.users u UNION ALL SELECT 't' || t::text FROM public.teams t
     UNION ALL SELECT 'c' || c::text FROM public.contacts c UNION ALL SELECT 'h' || h::text FROM public.status_history h
     UNION ALL SELECT 'p' || p::text FROM public.uploads p UNION ALL SELECT 'q' || q::text FROM public.hr_pitch q) s(t)), true) IS NOT NULL;

SET LOCAL ROLE hrdb_app;
SELECT pg_temp.chk('S0 running as restricted hrdb_app',
  current_user = 'hrdb_app' AND current_setting('is_superuser') = 'off' AND current_setting('row_security') = 'on');

-- Reads are unchanged: the 72-cell visibility matrix and the 17 isolation lookups.
SET LOCAL hrdb_test.phase = 'with_0004';
\ir lib/visibility_matrix.sql
SELECT pg_temp.chk('RLS1 visibility matrix 72/72 with 0004', current_setting('hrdb_test.matrix_failures') = '',
                   current_setting('hrdb_test.matrix_summary'));
\ir lib/isolation_write_checks.sql
SELECT pg_temp.chk('RLS2 isolation 17/17 with 0004', current_setting('hrdb_test.iso_write_failures') = '',
                   current_setting('hrdb_test.iso_write_summary'));

\ir lib/write_matrix.sql

-- Temporary-table trick: hrdb_app must not be able to attach the SECURITY DEFINER trigger functions
-- to a table of its own (that would let it write history as postgres).
SELECT pg_temp.chk('SEC1 hrdb_app can create a temp table (precondition)',
  pg_temp.sqlstate_of('CREATE TEMP TABLE hijack (id uuid, owner_id uuid, status public.contact_status, created_by uuid, created_at timestamptz)') = 'no error');
SELECT pg_temp.chk('SEC2 cannot attach record_contact_history to its own table',
  pg_temp.sqlstate_of('CREATE TRIGGER t AFTER UPDATE ON pg_temp.hijack FOR EACH ROW EXECUTE FUNCTION public.record_contact_history()') = '42501');
SELECT pg_temp.chk('SEC3 cannot attach contacts_write_guard to its own table',
  pg_temp.sqlstate_of('CREATE TRIGGER t BEFORE INSERT ON pg_temp.hijack FOR EACH ROW EXECUTE FUNCTION public.contacts_write_guard()') = '42501');
SELECT pg_temp.chk('SEC4 cannot disable the append-only trigger',
  pg_temp.sqlstate_of('ALTER TABLE public.status_history DISABLE TRIGGER trg_status_history_append_only') = '42501');
SELECT pg_temp.chk('SEC5 cannot drop or replace a policy',
  pg_temp.sqlstate_of('DROP POLICY contacts_update_policy ON public.contacts') = '42501'
  AND pg_temp.sqlstate_of('ALTER POLICY contacts_update_policy ON public.contacts USING (true)') = '42501');
DROP TABLE pg_temp.hijack;

-- History behaviour (each scenario undone afterwards).
DO $hist$
DECLARE
  a1 bigint; a2 bigint; a3 bigint; a4 bigint; b1 bigint; b2 bigint; b3 bigint; c1 bigint; c2 bigint;
  d_created uuid;
  m_a1 constant text := 'aaaaaaaa-0000-4000-8000-000000000012';
  ed_a constant text := 'aaaaaaaa-0000-4000-8000-000000000011';
BEGIN
  BEGIN
    -- A member changes a status: one history row, attributed to them, visible to them, their ED
    -- and the admin, not to the other team's ED.
    PERFORM set_config('app.user_id', m_a1, true);
    UPDATE public.contacts SET status = 'Email sent' WHERE id = 'aaaaaaaa-0000-4000-8000-000000000042';
    SELECT count(*) INTO a1 FROM public.status_history
     WHERE contact_id = 'aaaaaaaa-0000-4000-8000-000000000042' AND changed_by = m_a1::uuid
       AND old_status = 'Not contacted' AND new_status = 'Email sent';
    SELECT created_by INTO d_created FROM public.contacts WHERE id = 'aaaaaaaa-0000-4000-8000-000000000042';
    PERFORM set_config('app.user_id', ed_a, true);
    SELECT count(*) INTO a2 FROM public.status_history WHERE contact_id = 'aaaaaaaa-0000-4000-8000-000000000042';
    PERFORM set_config('app.user_id', 'aaaaaaaa-0000-4000-8000-000000000021', true);
    SELECT count(*) INTO a3 FROM public.status_history WHERE contact_id = 'aaaaaaaa-0000-4000-8000-000000000042';
    PERFORM set_config('app.user_id', 'aaaaaaaa-0000-4000-8000-000000000001', true);
    SELECT count(*) INTO a4 FROM public.status_history WHERE contact_id = 'aaaaaaaa-0000-4000-8000-000000000042';

    -- An ED reassigns: history says so and names the ED; the previous owner loses sight of it.
    PERFORM set_config('app.user_id', ed_a, true);
    UPDATE public.contacts SET owner_id = m_a1::uuid WHERE id = 'aaaaaaaa-0000-4000-8000-000000000043';
    SELECT count(*) INTO b1 FROM public.status_history
     WHERE contact_id = 'aaaaaaaa-0000-4000-8000-000000000043' AND changed_by = ed_a::uuid AND note LIKE '%Reassigned%';
    PERFORM set_config('app.user_id', 'aaaaaaaa-0000-4000-8000-000000000013', true);
    SELECT count(*) INTO b2 FROM public.contacts WHERE id = 'aaaaaaaa-0000-4000-8000-000000000043';
    PERFORM set_config('app.user_id', m_a1, true);
    SELECT count(*) INTO b3 FROM public.contacts WHERE id = 'aaaaaaaa-0000-4000-8000-000000000043';

    -- A notes-only edit writes no history.
    SELECT count(*) INTO c1 FROM public.status_history WHERE contact_id = 'aaaaaaaa-0000-4000-8000-000000000041';
    UPDATE public.contacts SET notes = 'called' WHERE id = 'aaaaaaaa-0000-4000-8000-000000000041';
    SELECT count(*) INTO c2 FROM public.status_history WHERE contact_id = 'aaaaaaaa-0000-4000-8000-000000000041';

    RAISE EXCEPTION USING ERRCODE = 'P0099';
  EXCEPTION WHEN SQLSTATE 'P0099' THEN NULL;
  END;
  PERFORM set_config('app.user_id', '', true);
  PERFORM pg_temp.chk('HI1 status change by a member writes one history row attributed to them', a1 = 1, 'rows=' || a1);
  PERFORM pg_temp.chk('HI2 the row is visible to their ED and the admin, not to team B''s ED', a2 = 1 AND a3 = 0 AND a4 = 1,
                      format('ed_a=%s ed_b=%s admin=%s', a2, a3, a4));
  PERFORM pg_temp.chk('HI3 a member''s update keeps the original created_by', d_created = ed_a::uuid);
  PERFORM pg_temp.chk('HI4 reassignment by an ED is recorded with the ED as actor', b1 = 1, 'rows=' || b1);
  PERFORM pg_temp.chk('HI5 the previous owner no longer sees the contact; the new owner does', b2 = 0 AND b3 = 1);
  PERFORM pg_temp.chk('HI6 a notes-only edit adds no history', c1 = c2, format('before=%s after=%s', c1, c2));
END
$hist$;

-- Append-only also binds the table owner.
RESET ROLE;
SELECT pg_temp.chk('AO1 even postgres cannot UPDATE history',
  pg_temp.sqlstate_of($q$UPDATE public.status_history SET note = 'x' WHERE id = 'aaaaaaaa-0000-4000-8000-000000000061'$q$) = '42501');
SELECT pg_temp.chk('AO2 even postgres cannot DELETE history',
  pg_temp.sqlstate_of($q$DELETE FROM public.status_history WHERE id = 'aaaaaaaa-0000-4000-8000-000000000061'$q$) = '42501');
DO $fk$
DECLARE
  st text := 'no error'; remaining uuid; still_there boolean;
BEGIN
  BEGIN
    INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES
      ('aaaaaaaa-0000-4000-8000-000000000026', 'T:leaver', 't-leaver@svce.ac.in', 'member', 'aaaaaaaa-0000-4000-8000-000000000032', true);
    INSERT INTO public.status_history (id, contact_id, new_status, changed_by) VALUES
      ('aaaaaaaa-0000-4000-8000-000000000069', 'aaaaaaaa-0000-4000-8000-000000000051', 'Email sent', 'aaaaaaaa-0000-4000-8000-000000000026');
    DELETE FROM public.users WHERE id = 'aaaaaaaa-0000-4000-8000-000000000026';
    SELECT changed_by, true INTO remaining, still_there FROM public.status_history WHERE id = 'aaaaaaaa-0000-4000-8000-000000000069';
    RAISE EXCEPTION USING ERRCODE = 'P0099';
  EXCEPTION
    WHEN SQLSTATE 'P0099' THEN NULL;
    WHEN OTHERS THEN st := SQLSTATE;
  END;
  PERFORM pg_temp.chk('AO3 deleting a user still works: history keeps the row, changed_by becomes NULL',
    st = 'no error' AND still_there AND remaining IS NULL, 'sqlstate ' || st);
END
$fk$;

SELECT pg_temp.chk('D1 fixture data unchanged by all of the above (every write was undone)',
  (SELECT md5(string_agg(t, '|' ORDER BY t)) FROM (
     SELECT 'u' || u::text FROM public.users u UNION ALL SELECT 't' || t::text FROM public.teams t
     UNION ALL SELECT 'c' || c::text FROM public.contacts c UNION ALL SELECT 'h' || h::text FROM public.status_history h
     UNION ALL SELECT 'p' || p::text FROM public.uploads p UNION ALL SELECT 'q' || q::text FROM public.hr_pitch q) s(t))
  = current_setting('hrdb_test.data_before'));

DO $$
DECLARE
  f int := current_setting('hrdb_test.assert_failures')::int;
  n int := current_setting('hrdb_test.assert_count')::int;
BEGIN
  IF f = 0 THEN
    RAISE NOTICE 'VERDICT|all % assertions passed', n;
  ELSE
    RAISE EXCEPTION 'VERDICT|% of % assertion(s) failed', f, n;
  END IF;
END $$;

ROLLBACK;

SELECT 'RESULT|cleanup|no fixture rows remain|' ||
       CASE WHEN n = 0 THEN 'PASS' ELSE 'FAIL' END || '|count=' || n AS cleanup
FROM (SELECT (SELECT count(*) FROM public.users WHERE id::text LIKE 'aaaaaaaa-%')
           + (SELECT count(*) FROM public.teams WHERE id::text LIKE 'aaaaaaaa-%')
           + (SELECT count(*) FROM public.contacts WHERE id::text LIKE 'aaaaaaaa-%')
           + (SELECT count(*) FROM public.status_history WHERE id::text LIKE 'aaaaaaaa-%')
           + (SELECT count(*) FROM public.uploads WHERE id::text LIKE 'aaaaaaaa-%')
           + (SELECT count(*) FROM public.hr_pitch WHERE id::text LIKE 'aaaaaaaa-%') AS n) s;
