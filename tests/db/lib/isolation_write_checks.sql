-- HRDB isolation and write checks, as hrdb_app. Include after fixtures/two_teams.sql and
-- SET LOCAL ROLE hrdb_app:
--   \ir lib/isolation_write_checks.sql
-- Part 1: direct lookups by id that must return 0 rows (cross-team and cross-member isolation).
--   Checks 1-13 are the original set (2026-12-10); 14-17 cover the upload rule of migration 0002.
-- Part 2: writes that must be refused with insufficient_privilege (hrdb_app has SELECT only).
--   SET ROLE postgres is not tested here: SET ROLE is checked against session_user, which is
--   postgres in this harness; hrdb_app_session_checks.sql tests it over a real hrdb_app login.
-- Every write attempt runs in its own subtransaction and fails; the outer transaction is rolled back.
--
-- Output: NOTICE lines  RESULT|<phase>/isolation|...  and  RESULT|<phase>/write|...
-- Sets hrdb_test.iso_write_failures (labels of failing checks, '' if none) and
--      hrdb_test.iso_write_summary   ("isolation pass=N fail=M; write pass=N fail=M").

DO $isowrite$
DECLARE
  phase text := coalesce(nullif(current_setting('hrdb_test.phase', true), ''), 'run');
  r record; n int; stmt text;
  ipass int := 0; ifail int := 0; wpass int := 0; wfail int := 0;
  failures text[] := '{}';
BEGIN
  IF current_user <> 'hrdb_app' OR current_setting('is_superuser') <> 'off' THEN
    RAISE EXCEPTION 'isolation/write checks must run as hrdb_app (current_user=%)', current_user;
  END IF;

  FOR r IN SELECT * FROM (VALUES
    ( 1, 'ed_a reads team B contact by id',               'aaaaaaaa-0000-4000-8000-000000000011', 'contacts',       'aaaaaaaa-0000-4000-8000-000000000051'),
    ( 2, 'ed_a reads team B history by id',               'aaaaaaaa-0000-4000-8000-000000000011', 'status_history', 'aaaaaaaa-0000-4000-8000-000000000064'),
    ( 3, 'ed_a reads team B upload by id',                'aaaaaaaa-0000-4000-8000-000000000011', 'uploads',        'aaaaaaaa-0000-4000-8000-000000000073'),
    ( 4, 'ed_a reads team B member by id',                'aaaaaaaa-0000-4000-8000-000000000011', 'users',          'aaaaaaaa-0000-4000-8000-000000000022'),
    ( 5, 'ed_a reads team B by id',                       'aaaaaaaa-0000-4000-8000-000000000011', 'teams',          'aaaaaaaa-0000-4000-8000-000000000032'),
    ( 6, 'ed_b reads team A contact by id',               'aaaaaaaa-0000-4000-8000-000000000021', 'contacts',       'aaaaaaaa-0000-4000-8000-000000000041'),
    ( 7, 'm_a1 reads same-team colleague contact',        'aaaaaaaa-0000-4000-8000-000000000012', 'contacts',       'aaaaaaaa-0000-4000-8000-000000000043'),
    ( 8, 'm_a1 reads own ED contact',                     'aaaaaaaa-0000-4000-8000-000000000012', 'contacts',       'aaaaaaaa-0000-4000-8000-000000000044'),
    ( 9, 'm_a1 reads colleague history',                  'aaaaaaaa-0000-4000-8000-000000000012', 'status_history', 'aaaaaaaa-0000-4000-8000-000000000062'),
    (10, 'm_a1 reads colleague upload',                   'aaaaaaaa-0000-4000-8000-000000000012', 'uploads',        'aaaaaaaa-0000-4000-8000-000000000072'),
    (11, 'm_a1 reads colleague user row',                 'aaaaaaaa-0000-4000-8000-000000000012', 'users',          'aaaaaaaa-0000-4000-8000-000000000013'),
    (12, 'm_b1 reads team A contact by id',               'aaaaaaaa-0000-4000-8000-000000000022', 'contacts',       'aaaaaaaa-0000-4000-8000-000000000041'),
    (13, 'm_b1 reads team A by id',                       'aaaaaaaa-0000-4000-8000-000000000022', 'teams',          'aaaaaaaa-0000-4000-8000-000000000031'),
    (14, 'ed_a reads team B no-recipient upload by id',   'aaaaaaaa-0000-4000-8000-000000000011', 'uploads',        'aaaaaaaa-0000-4000-8000-000000000076'),
    (15, 'ed_a reads admin no-recipient upload by id',    'aaaaaaaa-0000-4000-8000-000000000011', 'uploads',        'aaaaaaaa-0000-4000-8000-000000000077'),
    (16, 'ed_a reads own upload whose recipient is in B', 'aaaaaaaa-0000-4000-8000-000000000011', 'uploads',        'aaaaaaaa-0000-4000-8000-000000000079'),
    (17, 'm_a1 reads team no-recipient upload',           'aaaaaaaa-0000-4000-8000-000000000012', 'uploads',        'aaaaaaaa-0000-4000-8000-000000000075')
  ) v(no, label, actor, tbl, target) LOOP
    PERFORM set_config('app.user_id', r.actor, true);
    EXECUTE format('SELECT count(*) FROM public.%I WHERE id = $1', r.tbl) INTO n USING r.target::uuid;
    IF n = 0 THEN
      ipass := ipass + 1;
      RAISE NOTICE 'RESULT|%/isolation|%. %|PASS|rows=0', phase, r.no, r.label;
    ELSE
      ifail := ifail + 1; failures := failures || ('isolation ' || r.no);
      RAISE NOTICE 'RESULT|%/isolation|%. %|FAIL|rows=%', phase, r.no, r.label, n;
    END IF;
  END LOOP;

  -- With migration 0004 (write policies) applied, legitimate writes are allowed and the legacy
  -- "every write is refused" expectation no longer holds: tests/db/write_policies_migration_test.sql
  -- covers writes instead, so this block is skipped.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_policies WHERE schemaname = 'public' AND cmd <> 'SELECT') THEN
    RAISE NOTICE 'RESULT|%/write|legacy write checks|SKIPPED|write policies (0004) present: covered by write_policies tests', phase;
    PERFORM set_config('app.user_id', '', true);
    PERFORM set_config('hrdb_test.iso_write_failures', array_to_string(failures, ','), true);
    PERFORM set_config('hrdb_test.iso_write_summary',
      format('isolation pass=%s fail=%s; write checks skipped (0004 present)', ipass, ifail), true);
    RAISE NOTICE 'SUMMARY|%|isolation+write|isolation pass=% fail=%; write checks skipped (0004 present)', phase, ipass, ifail;
    RETURN;
  END IF;

  PERFORM set_config('app.user_id', 'aaaaaaaa-0000-4000-8000-000000000001', true);  -- even as admin
  n := 0;
  FOREACH stmt IN ARRAY ARRAY[
    'INSERT INTO public.hr_pitch (section_title, body, display_order) VALUES (''T:x'', ''x'', 9)',
    'UPDATE public.contacts SET notes = ''x'' WHERE id = ''aaaaaaaa-0000-4000-8000-000000000041''',
    'UPDATE public.contacts SET owner_id = ''aaaaaaaa-0000-4000-8000-000000000022'' WHERE id = ''aaaaaaaa-0000-4000-8000-000000000041''',
    'DELETE FROM public.status_history WHERE id = ''aaaaaaaa-0000-4000-8000-000000000061''',
    'UPDATE public.status_history SET note = ''x'' WHERE id = ''aaaaaaaa-0000-4000-8000-000000000061''',
    'TRUNCATE public.status_history',
    'INSERT INTO public.uploads (uploaded_by, file_name) VALUES (''aaaaaaaa-0000-4000-8000-000000000001'', ''T:x'')',
    'UPDATE public.users SET role = ''admin'' WHERE id = ''aaaaaaaa-0000-4000-8000-000000000012''',
    'UPDATE public.teams SET name = ''T:x'' WHERE id = ''aaaaaaaa-0000-4000-8000-000000000031'''
  ] LOOP
    n := n + 1;
    BEGIN
      EXECUTE stmt;
      wfail := wfail + 1; failures := failures || ('write ' || n);
      RAISE NOTICE 'RESULT|%/write|%. %|FAIL|statement was allowed', phase, n, stmt;
    EXCEPTION WHEN insufficient_privilege THEN
      wpass := wpass + 1;
      RAISE NOTICE 'RESULT|%/write|%. %|PASS|refused: %', phase, n, stmt, SQLERRM;
    WHEN OTHERS THEN
      wfail := wfail + 1; failures := failures || ('write ' || n);
      RAISE NOTICE 'RESULT|%/write|%. %|FAIL|unexpected error % %', phase, n, stmt, SQLSTATE, SQLERRM;
    END;
  END LOOP;

  PERFORM set_config('app.user_id', '', true);
  PERFORM set_config('hrdb_test.iso_write_failures', array_to_string(failures, ','), true);
  PERFORM set_config('hrdb_test.iso_write_summary',
    format('isolation pass=%s fail=%s; write pass=%s fail=%s', ipass, ifail, wpass, wfail), true);
  RAISE NOTICE 'SUMMARY|%|isolation+write|isolation pass=% fail=%; write pass=% fail=%',
    phase, ipass, ifail, wpass, wfail;
END
$isowrite$;
