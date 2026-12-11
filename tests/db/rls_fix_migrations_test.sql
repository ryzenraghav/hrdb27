-- HRDB: reproduce the two SELECT-policy defects, apply migrations 0001 + 0002, verify the fixes,
-- apply the rollback files, verify the original behaviour returns - all inside ONE transaction that
-- is ALWAYS rolled back. Nothing in this file is committed; the database is left as it was.
--
-- NOTE: this file runs the migration and rollback SQL (inside the rolled-back transaction).
-- Run it only when you have approved testing the migrations against this database, or point it at a
-- throwaway copy of the schema.
--
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 -f tests/db/rls_fix_migrations_test.sql
--
-- Exit status: 0 when every assertion passes; non-zero (and the transaction aborted) otherwise.
-- ALTER POLICY holds ACCESS EXCLUSIVE locks on users and uploads until the final ROLLBACK, so run it
-- when nothing else is using the database.

\set ON_ERROR_STOP on
\pset pager off
SET client_min_messages = notice;

BEGIN;
SET LOCAL statement_timeout = '120s';
SET LOCAL lock_timeout = '5s';
SET LOCAL hrdb_test.assert_failures = '0';

\ir fixtures/two_teams.sql

-- ---------------------------------------------------------------------------
-- Phase 1: BEFORE - the defects must reproduce on the audited policies.
-- ---------------------------------------------------------------------------
SET LOCAL ROLE hrdb_app;
SET LOCAL hrdb_test.phase = 'before';
\ir lib/visibility_matrix.sql

DO $$
DECLARE
  want constant text := 'admin_off/users,ed_a/uploads,ed_a_off/users,ed_b/uploads,m_a_off/users';
  got text := current_setting('hrdb_test.matrix_failures');
BEGIN
  IF got = want THEN
    RAISE NOTICE 'ASSERT|before|both defects reproduce, and nothing else fails|PASS|%', got;
  ELSE
    RAISE NOTICE 'ASSERT|before|both defects reproduce, and nothing else fails|FAIL|got=% want=%', got, want;
    PERFORM set_config('hrdb_test.assert_failures',
      (current_setting('hrdb_test.assert_failures')::int + 1)::text, true);
  END IF;
END $$;

\ir lib/isolation_write_checks.sql
DO $$
BEGIN
  IF current_setting('hrdb_test.iso_write_failures') = '' THEN
    RAISE NOTICE 'ASSERT|before|isolation and write checks all pass|PASS|%', current_setting('hrdb_test.iso_write_summary');
  ELSE
    RAISE NOTICE 'ASSERT|before|isolation and write checks all pass|FAIL|%', current_setting('hrdb_test.iso_write_failures');
    PERFORM set_config('hrdb_test.assert_failures',
      (current_setting('hrdb_test.assert_failures')::int + 1)::text, true);
  END IF;
END $$;
RESET ROLE;

-- Fingerprint everything the migrations must NOT touch (as postgres): the four unrelated policies,
-- table/column/function/schema privileges, triggers, constraints, functions, columns, RLS flags.
DO $$
BEGIN
  PERFORM set_config('hrdb_test.fp_other_policies', (
    SELECT md5(string_agg(policyname || '|' || permissive || '|' || roles::text || '|' || cmd || '|'
                          || coalesce(qual, '') || '|' || coalesce(with_check, ''), E'\n' ORDER BY policyname))
    FROM pg_policies WHERE schemaname = 'public'
      AND policyname NOT IN ('users_select_policy', 'uploads_select_policy')), true);
  PERFORM set_config('hrdb_test.fp_structure', md5(concat_ws(E'\n',
    (SELECT string_agg(c.relname || ':' || coalesce(c.relacl::text, '') || ':' || c.relrowsecurity || c.relforcerowsecurity, ',' ORDER BY c.relname)
       FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace),
    (SELECT string_agg(attrelid::regclass::text || '.' || attname || ':' || coalesce(attacl::text, ''), ',' ORDER BY attrelid::regclass::text, attnum)
       FROM pg_attribute WHERE attrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'public'::regnamespace) AND attnum > 0),
    (SELECT string_agg(pg_get_triggerdef(oid) || tgenabled::text, ',' ORDER BY tgname) FROM pg_trigger WHERE NOT tgisinternal),
    (SELECT string_agg(conname || pg_get_constraintdef(oid), ',' ORDER BY conname) FROM pg_constraint WHERE connamespace = 'public'::regnamespace),
    (SELECT string_agg(pg_get_functiondef(oid) || coalesce(proacl::text, ''), ',' ORDER BY proname) FROM pg_proc WHERE pronamespace = 'public'::regnamespace),
    (SELECT coalesce(nspacl::text, '') FROM pg_namespace WHERE nspname = 'public'))), true);
  RAISE NOTICE 'INFO|fingerprint before migrations|other_policies=% structure=%',
    current_setting('hrdb_test.fp_other_policies'), current_setting('hrdb_test.fp_structure');
END $$;

-- ---------------------------------------------------------------------------
-- Apply the migrations (as postgres, the table owner).
-- ---------------------------------------------------------------------------
\ir ../../db/migrations/20261210_0001_users_select_require_active.sql
\ir ../../db/migrations/20261210_0002_uploads_select_null_recipient.sql

-- ---------------------------------------------------------------------------
-- Phase 2: AFTER - the whole matrix must pass, plus targeted checks.
-- ---------------------------------------------------------------------------
SET LOCAL ROLE hrdb_app;
SET LOCAL hrdb_test.phase = 'after';
\ir lib/visibility_matrix.sql

DO $$
DECLARE
  got text := current_setting('hrdb_test.matrix_failures');
  r record; n int; nfail int := 0;
BEGIN
  IF got = '' THEN
    RAISE NOTICE 'ASSERT|after|full matrix passes (72 cells)|PASS|%', current_setting('hrdb_test.matrix_summary');
  ELSE
    RAISE NOTICE 'ASSERT|after|full matrix passes (72 cells)|FAIL|failing: %', got;
    nfail := nfail + 1;
  END IF;

  -- Targeted checks (actor, table, target row, expected row count).
  FOR r IN SELECT * FROM (VALUES
    -- Fix 1: inactive identities lose their own row; active identities keep theirs.
    ('inactive member reads own users row',           'aaaaaaaa-0000-4000-8000-000000000014', 'users',   'aaaaaaaa-0000-4000-8000-000000000014', 0),
    ('inactive ED reads own users row',               'aaaaaaaa-0000-4000-8000-000000000015', 'users',   'aaaaaaaa-0000-4000-8000-000000000015', 0),
    ('inactive admin reads own users row',            'aaaaaaaa-0000-4000-8000-000000000002', 'users',   'aaaaaaaa-0000-4000-8000-000000000002', 0),
    ('unknown id reads a users row with that id',     'aaaaaaaa-0000-4000-8000-000000000099', 'users',   'aaaaaaaa-0000-4000-8000-000000000099', 0),
    ('active member reads own users row',             'aaaaaaaa-0000-4000-8000-000000000012', 'users',   'aaaaaaaa-0000-4000-8000-000000000012', 1),
    ('active ED reads own users row',                 'aaaaaaaa-0000-4000-8000-000000000011', 'users',   'aaaaaaaa-0000-4000-8000-000000000011', 1),
    ('active admin reads own users row',              'aaaaaaaa-0000-4000-8000-000000000001', 'users',   'aaaaaaaa-0000-4000-8000-000000000001', 1),
    ('ED reads inactive team member row (unchanged)', 'aaaaaaaa-0000-4000-8000-000000000011', 'users',   'aaaaaaaa-0000-4000-8000-000000000014', 1),
    -- Fix 2: no-recipient uploads belong to the uploader's team.
    ('ed_a reads own no-recipient upload',            'aaaaaaaa-0000-4000-8000-000000000011', 'uploads', 'aaaaaaaa-0000-4000-8000-000000000075', 1),
    ('ed_a reads former team-A ED no-recipient upload','aaaaaaaa-0000-4000-8000-000000000011', 'uploads', 'aaaaaaaa-0000-4000-8000-000000000078', 1),
    ('ed_b reads own no-recipient upload',            'aaaaaaaa-0000-4000-8000-000000000021', 'uploads', 'aaaaaaaa-0000-4000-8000-000000000076', 1),
    ('ed_a reads team B no-recipient upload',         'aaaaaaaa-0000-4000-8000-000000000011', 'uploads', 'aaaaaaaa-0000-4000-8000-000000000076', 0),
    ('ed_b reads team A no-recipient upload',         'aaaaaaaa-0000-4000-8000-000000000021', 'uploads', 'aaaaaaaa-0000-4000-8000-000000000075', 0),
    ('ed_a reads admin no-recipient upload',          'aaaaaaaa-0000-4000-8000-000000000011', 'uploads', 'aaaaaaaa-0000-4000-8000-000000000077', 0),
    ('ed_a reads own upload whose recipient is in B', 'aaaaaaaa-0000-4000-8000-000000000011', 'uploads', 'aaaaaaaa-0000-4000-8000-000000000079', 0),
    ('ed_b reads that upload (recipient in B)',       'aaaaaaaa-0000-4000-8000-000000000021', 'uploads', 'aaaaaaaa-0000-4000-8000-000000000079', 1),
    ('member reads team no-recipient upload',         'aaaaaaaa-0000-4000-8000-000000000012', 'uploads', 'aaaaaaaa-0000-4000-8000-000000000075', 0),
    ('inactive former ED reads own upload',           'aaaaaaaa-0000-4000-8000-000000000015', 'uploads', 'aaaaaaaa-0000-4000-8000-000000000078', 0),
    ('admin reads admin no-recipient upload',         'aaaaaaaa-0000-4000-8000-000000000001', 'uploads', 'aaaaaaaa-0000-4000-8000-000000000077', 1),
    -- Unrelated policies unchanged: inactive identities still see nothing elsewhere.
    ('inactive member reads own contact',             'aaaaaaaa-0000-4000-8000-000000000014', 'contacts','aaaaaaaa-0000-4000-8000-000000000045', 0),
    ('inactive admin reads any team',                 'aaaaaaaa-0000-4000-8000-000000000002', 'teams',   'aaaaaaaa-0000-4000-8000-000000000031', 0)
  ) v(label, actor, tbl, target, want) LOOP
    PERFORM set_config('app.user_id', r.actor, true);
    EXECUTE format('SELECT count(*) FROM public.%I WHERE id = $1', r.tbl) INTO n USING r.target::uuid;
    IF n = r.want THEN
      RAISE NOTICE 'ASSERT|after|%|PASS|rows=%', r.label, n;
    ELSE
      RAISE NOTICE 'ASSERT|after|%|FAIL|rows=% want=%', r.label, n, r.want;
      nfail := nfail + 1;
    END IF;
  END LOOP;

  -- A malformed identity is still refused (not widened) by the new expressions.
  PERFORM set_config('app.user_id', 'not-a-uuid', true);
  BEGIN
    SELECT count(*) INTO n FROM public.users;
    IF n = 0 THEN
      RAISE NOTICE 'ASSERT|after|malformed app.user_id sees no users|PASS|rows=0';
    ELSE
      RAISE NOTICE 'ASSERT|after|malformed app.user_id sees no users|FAIL|rows=%', n;
      nfail := nfail + 1;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'ASSERT|after|malformed app.user_id sees no users|PASS|query refused: %', SQLSTATE;
  END;
  PERFORM set_config('app.user_id', '', true);

  PERFORM set_config('hrdb_test.assert_failures',
    (current_setting('hrdb_test.assert_failures')::int + nfail)::text, true);
END $$;

\ir lib/isolation_write_checks.sql
DO $$
BEGIN
  IF current_setting('hrdb_test.iso_write_failures') = '' THEN
    RAISE NOTICE 'ASSERT|after|isolation and write checks all pass|PASS|%', current_setting('hrdb_test.iso_write_summary');
  ELSE
    RAISE NOTICE 'ASSERT|after|isolation and write checks all pass|FAIL|%', current_setting('hrdb_test.iso_write_failures');
    PERFORM set_config('hrdb_test.assert_failures',
      (current_setting('hrdb_test.assert_failures')::int + 1)::text, true);
  END IF;
END $$;
RESET ROLE;

-- Nothing but the two policy expressions may have changed.
DO $$
DECLARE
  n_pol int; n_other_changed int; nfail int := 0;
  fp_other text; fp_struct text;
BEGIN
  SELECT md5(string_agg(policyname || '|' || permissive || '|' || roles::text || '|' || cmd || '|'
                        || coalesce(qual, '') || '|' || coalesce(with_check, ''), E'\n' ORDER BY policyname))
    INTO fp_other
    FROM pg_policies WHERE schemaname = 'public'
     AND policyname NOT IN ('users_select_policy', 'uploads_select_policy');
  SELECT md5(concat_ws(E'\n',
    (SELECT string_agg(c.relname || ':' || coalesce(c.relacl::text, '') || ':' || c.relrowsecurity || c.relforcerowsecurity, ',' ORDER BY c.relname)
       FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace),
    (SELECT string_agg(attrelid::regclass::text || '.' || attname || ':' || coalesce(attacl::text, ''), ',' ORDER BY attrelid::regclass::text, attnum)
       FROM pg_attribute WHERE attrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'public'::regnamespace) AND attnum > 0),
    (SELECT string_agg(pg_get_triggerdef(oid) || tgenabled::text, ',' ORDER BY tgname) FROM pg_trigger WHERE NOT tgisinternal),
    (SELECT string_agg(conname || pg_get_constraintdef(oid), ',' ORDER BY conname) FROM pg_constraint WHERE connamespace = 'public'::regnamespace),
    (SELECT string_agg(pg_get_functiondef(oid) || coalesce(proacl::text, ''), ',' ORDER BY proname) FROM pg_proc WHERE pronamespace = 'public'::regnamespace),
    (SELECT coalesce(nspacl::text, '') FROM pg_namespace WHERE nspname = 'public')))
    INTO fp_struct;
  IF fp_other = current_setting('hrdb_test.fp_other_policies') THEN
    RAISE NOTICE 'ASSERT|after|4 unrelated policies byte-identical|PASS|%', fp_other;
  ELSE
    RAISE NOTICE 'ASSERT|after|4 unrelated policies byte-identical|FAIL|% vs %', fp_other, current_setting('hrdb_test.fp_other_policies');
    nfail := nfail + 1;
  END IF;
  IF fp_struct = current_setting('hrdb_test.fp_structure') THEN
    RAISE NOTICE 'ASSERT|after|privileges, triggers, constraints, functions, columns unchanged|PASS|%', fp_struct;
  ELSE
    RAISE NOTICE 'ASSERT|after|privileges, triggers, constraints, functions, columns unchanged|FAIL|% vs %', fp_struct, current_setting('hrdb_test.fp_structure');
    nfail := nfail + 1;
  END IF;

  SELECT count(*) INTO n_pol FROM pg_policies WHERE schemaname = 'public';
  SELECT count(*) INTO n_other_changed FROM pg_policies
   WHERE schemaname = 'public'
     AND policyname NOT IN ('users_select_policy', 'uploads_select_policy')
     AND (cmd <> 'SELECT' OR roles <> ARRAY['hrdb_app']::name[] OR with_check IS NOT NULL);
  IF n_pol = 6 AND n_other_changed = 0 THEN
    RAISE NOTICE 'ASSERT|after|still exactly 6 SELECT policies for hrdb_app|PASS|';
  ELSE
    RAISE NOTICE 'ASSERT|after|still exactly 6 SELECT policies for hrdb_app|FAIL|policies=% changed=%', n_pol, n_other_changed;
    nfail := nfail + 1;
  END IF;
  IF has_table_privilege('hrdb_app', 'public.users', 'INSERT,UPDATE,DELETE')
     OR has_table_privilege('hrdb_app', 'public.uploads', 'INSERT,UPDATE,DELETE') THEN
    RAISE NOTICE 'ASSERT|after|hrdb_app still has no write privileges|FAIL|';
    nfail := nfail + 1;
  ELSE
    RAISE NOTICE 'ASSERT|after|hrdb_app still has no write privileges|PASS|';
  END IF;
  PERFORM set_config('hrdb_test.assert_failures',
    (current_setting('hrdb_test.assert_failures')::int + nfail)::text, true);
END $$;

-- ---------------------------------------------------------------------------
-- Phase 3: ROLLBACK FILES - reverse order; the original behaviour must return exactly.
-- ---------------------------------------------------------------------------
\ir ../../db/rollback/20261210_0002_uploads_select_null_recipient.down.sql
\ir ../../db/rollback/20261210_0001_users_select_require_active.down.sql

SET LOCAL ROLE hrdb_app;
SET LOCAL hrdb_test.phase = 'rolled_back';
\ir lib/visibility_matrix.sql

DO $$
DECLARE
  want constant text := 'admin_off/users,ed_a/uploads,ed_a_off/users,ed_b/uploads,m_a_off/users';
  got text := current_setting('hrdb_test.matrix_failures');
BEGIN
  IF got = want THEN
    RAISE NOTICE 'ASSERT|rolled_back|original behaviour restored exactly|PASS|%', got;
  ELSE
    RAISE NOTICE 'ASSERT|rolled_back|original behaviour restored exactly|FAIL|got=% want=%', got, want;
    PERFORM set_config('hrdb_test.assert_failures',
      (current_setting('hrdb_test.assert_failures')::int + 1)::text, true);
  END IF;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Verdict, then ROLLBACK everything (fixtures, migrations, rollbacks).
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  f int := current_setting('hrdb_test.assert_failures')::int;
BEGIN
  IF f = 0 THEN
    RAISE NOTICE 'VERDICT|all assertions passed';
  ELSE
    -- Raising aborts the transaction (nothing is committed) and makes psql exit non-zero.
    RAISE EXCEPTION 'VERDICT|% assertion(s) failed', f;
  END IF;
END $$;

ROLLBACK;

SELECT 'RESULT|cleanup|no fixture rows remain|' ||
       CASE WHEN n = 0 THEN 'PASS' ELSE 'FAIL' END || '|rows=' || n AS cleanup
FROM (SELECT (SELECT count(*) FROM public.users WHERE id::text LIKE 'aaaaaaaa-%')
           + (SELECT count(*) FROM public.teams WHERE id::text LIKE 'aaaaaaaa-%')
           + (SELECT count(*) FROM public.contacts WHERE id::text LIKE 'aaaaaaaa-%')
           + (SELECT count(*) FROM public.status_history WHERE id::text LIKE 'aaaaaaaa-%')
           + (SELECT count(*) FROM public.uploads WHERE id::text LIKE 'aaaaaaaa-%')
           + (SELECT count(*) FROM public.hr_pitch WHERE id::text LIKE 'aaaaaaaa-%') AS n) s;
