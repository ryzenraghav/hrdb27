-- HRDB: test migration 0004 (write policies) and its rollback, inside ONE transaction that is
-- ALWAYS rolled back. Nothing is committed.
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 -f tests/db/write_policies_migration_test.sql
-- Fixtures are inserted as postgres; every permission check runs as the restricted role
-- (SET LOCAL ROLE hrdb_app: no superuser, no BYPASSRLS), with app.user_id set per check.
-- Each write attempt runs in its own subtransaction that is undone, so checks are independent.
-- Exit status: 0 when every assertion passes; non-zero (transaction aborted) otherwise.

\set ON_ERROR_STOP on
\pset pager off
SET client_min_messages = notice;

BEGIN;
SET LOCAL statement_timeout = '120s';
SET LOCAL lock_timeout = '5s';
SET LOCAL hrdb_test.assert_failures = '0';
SET LOCAL hrdb_test.assert_count = '0';

\ir lib/write_helpers.sql

-- Structure of schema public. Function ACLs are compared as effective privileges (a NULL ACL is
-- the default {=X/owner,owner=X/owner}), because PostgreSQL cannot store NULL again after a GRANT.
CREATE FUNCTION pg_temp.public_fingerprint() RETURNS text LANGUAGE sql AS $$
  SELECT md5(string_agg(x, E'\n' ORDER BY x COLLATE "C")) FROM (
    SELECT 'pol|' || tablename || '|' || policyname || '|' || cmd || '|' || roles::text || '|' ||
           coalesce(qual, '') || '|' || coalesce(with_check, '') FROM pg_policies WHERE schemaname = 'public'
    UNION ALL SELECT 'con|' || conrelid::regclass::text || '|' || conname || '|' || pg_get_constraintdef(oid)
      FROM pg_constraint WHERE connamespace = 'public'::regnamespace
    UNION ALL SELECT 'trg|' || tgrelid::regclass::text || '|' || pg_get_triggerdef(oid)
      FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'public'::regnamespace)
    UNION ALL SELECT 'idx|' || indexdef FROM pg_indexes WHERE schemaname = 'public'
    UNION ALL SELECT 'rel|' || relname || '|' || relkind::text || '|' || coalesce(relacl::text, '') || '|' ||
           relrowsecurity::text || relforcerowsecurity::text FROM pg_class WHERE relnamespace = 'public'::regnamespace
    UNION ALL SELECT 'col|' || attrelid::regclass::text || '|' || attname || '|' || coalesce(attacl::text, '')
      FROM pg_attribute WHERE attacl IS NOT NULL AND attrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'public'::regnamespace)
    UNION ALL SELECT 'fn|' || p.oid::regprocedure::text || '|' || md5(pg_get_functiondef(p.oid)) || '|' ||
           (SELECT string_agg(a::text, ',' ORDER BY a::text) FROM unnest(coalesce(p.proacl, acldefault('f', p.proowner))) a)
      FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'
    UNION ALL SELECT 'nsp|' || nspname || '|' || coalesce(nspacl::text, '') FROM pg_namespace WHERE nspname IN ('public', 'hrdb_auth')
  ) s(x)
$$;

\ir fixtures/two_teams.sql
-- Name the constraint (not ALL): with migration 0007 applied, ALL would also make the two-admins
-- rule immediate, and these fixtures deliberately hold one active and one inactive admin. The
-- rule is checked at COMMIT, which this rolled-back test never reaches; 0007 has its own tests.
SET CONSTRAINTS public.teams_ed_fk IMMEDIATE;

SELECT set_config('hrdb_test.fp_before', pg_temp.public_fingerprint(), true) IS NOT NULL AS fingerprint_taken;
SELECT set_config('hrdb_test.select_policies_before',
  (SELECT md5(string_agg(policyname || qual, '|' ORDER BY policyname)) FROM pg_policies WHERE schemaname = 'public'), true) IS NOT NULL;
SELECT set_config('hrdb_test.data_before',
  (SELECT md5(string_agg(t, '|' ORDER BY t)) FROM (
     SELECT 'u' || u::text FROM public.users u UNION ALL SELECT 't' || t::text FROM public.teams t
     UNION ALL SELECT 'c' || c::text FROM public.contacts c UNION ALL SELECT 'h' || h::text FROM public.status_history h
     UNION ALL SELECT 'p' || p::text FROM public.uploads p UNION ALL SELECT 'q' || q::text FROM public.hr_pitch q) s(t)), true) IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Apply migration 0004 (as postgres).
-- ---------------------------------------------------------------------------
\ir ../../db/migrations/20261211_0004_write_policies.sql
SET LOCAL search_path TO DEFAULT;

SELECT pg_temp.chk('M1 the six SELECT policies are unchanged',
  (SELECT md5(string_agg(policyname || qual, '|' ORDER BY policyname)) FROM pg_policies
    WHERE schemaname = 'public' AND cmd = 'SELECT') = current_setting('hrdb_test.select_policies_before'));
SELECT pg_temp.chk('M2 16 policies, all TO hrdb_app',
  (SELECT count(*) FROM pg_policies WHERE schemaname = 'public') = 16
  AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND roles <> '{hrdb_app}'));
SELECT pg_temp.chk('M3 hrdb_app has no write privilege of any kind on status_history',
  NOT has_table_privilege('hrdb_app', 'public.status_history', 'INSERT, UPDATE, DELETE, TRUNCATE')
  AND NOT has_any_column_privilege('hrdb_app', 'public.status_history', 'INSERT, UPDATE'));
SELECT pg_temp.chk('M4 actor and timestamp columns are not writable by hrdb_app',
  NOT EXISTS (SELECT 1 FROM (VALUES ('contacts','created_by'),('contacts','created_at'),('contacts','updated_at'),('contacts','id'),
                                    ('uploads','uploaded_by'),('uploads','created_at'),('uploads','id'),
                                    ('hr_pitch','updated_by'),('hr_pitch','updated_at'),('hr_pitch','id'),
                                    ('users','google_sub'),('users','id'),('users','created_at'),('teams','id')) v(t, c)
               WHERE has_column_privilege('hrdb_app', 'public.' || t, c, 'INSERT')
                  OR has_column_privilege('hrdb_app', 'public.' || t, c, 'UPDATE')));
SELECT pg_temp.chk('M5 no DELETE except hr_pitch; no TRUNCATE/REFERENCES/TRIGGER anywhere',
  NOT EXISTS (SELECT 1 FROM unnest(ARRAY['users','teams','contacts','status_history','uploads','hr_pitch']) t
               WHERE has_table_privilege('hrdb_app', 'public.' || t, 'TRUNCATE, REFERENCES, TRIGGER')
                  OR (t <> 'hr_pitch' AND has_table_privilege('hrdb_app', 'public.' || t, 'DELETE')))
  AND has_table_privilege('hrdb_app', 'public.hr_pitch', 'DELETE'));
SELECT pg_temp.chk('M6 no new function is executable by PUBLIC or hrdb_app',
  NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid IN ('public.contacts_write_guard()'::regprocedure, 'public.stamp_upload_actor()'::regprocedure,
                     'public.stamp_hr_pitch_actor()'::regprocedure, 'public.status_history_append_only()'::regprocedure,
                     'public.record_contact_history()'::regprocedure)
                 AND (has_function_privilege('hrdb_app', p.oid, 'EXECUTE') OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0))));
SELECT pg_temp.chk('M7 RLS still enabled on all six tables, no table forced off',
  (SELECT bool_and(relrowsecurity) FROM pg_class WHERE oid IN ('public.users'::regclass, 'public.teams'::regclass,
     'public.contacts'::regclass, 'public.status_history'::regclass, 'public.uploads'::regclass, 'public.hr_pitch'::regclass)));
SELECT pg_temp.chk('M8 no data changed by the migration',
  (SELECT md5(string_agg(t, '|' ORDER BY t)) FROM (
     SELECT 'u' || u::text FROM public.users u UNION ALL SELECT 't' || t::text FROM public.teams t
     UNION ALL SELECT 'c' || c::text FROM public.contacts c UNION ALL SELECT 'h' || h::text FROM public.status_history h
     UNION ALL SELECT 'p' || p::text FROM public.uploads p UNION ALL SELECT 'q' || q::text FROM public.hr_pitch q) s(t))
  = current_setting('hrdb_test.data_before'));

-- ---------------------------------------------------------------------------
-- Everything below runs as hrdb_app.
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- Rollback file.
-- ---------------------------------------------------------------------------
\ir ../../db/rollback/20261211_0004_write_policies.down.sql
SET LOCAL search_path TO DEFAULT;
SELECT pg_temp.chk('R1 public structure identical to before 0004 (effective function privileges)',
  pg_temp.public_fingerprint() = current_setting('hrdb_test.fp_before'));
SET LOCAL ROLE hrdb_app;
SET LOCAL hrdb_test.phase = 'after_rollback';
\ir lib/visibility_matrix.sql
\ir lib/isolation_write_checks.sql
SELECT pg_temp.chk('R2 after rollback: matrix 72/72, isolation 17/17 and all 9 legacy writes refused again',
  current_setting('hrdb_test.matrix_failures') = '' AND current_setting('hrdb_test.iso_write_failures') = ''
  AND current_setting('hrdb_test.iso_write_summary') LIKE '%write pass=9 fail=0%',
  current_setting('hrdb_test.matrix_summary') || '; ' || current_setting('hrdb_test.iso_write_summary'));
RESET ROLE;
SELECT pg_temp.chk('R3 fixture data unchanged by all of the above',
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

SELECT 'RESULT|cleanup|nothing remains (fixtures, 0004 objects)|' ||
       CASE WHEN n = 0 THEN 'PASS' ELSE 'FAIL' END || '|count=' || n AS cleanup
FROM (SELECT (SELECT count(*) FROM public.users WHERE id::text LIKE 'aaaaaaaa-%')
           + (SELECT count(*) FROM public.contacts WHERE id::text LIKE 'aaaaaaaa-%')
           + (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND cmd <> 'SELECT')
           + (SELECT count(*) FROM pg_proc WHERE proname = 'contacts_write_guard') AS n) s;
