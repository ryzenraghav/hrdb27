-- HRDB visibility matrix: every test identity x every table, as hrdb_app.
-- Include after fixtures/two_teams.sql and SET LOCAL ROLE hrdb_app:
--   \ir lib/visibility_matrix.sql
-- Expected sets are the REQUIRED behaviour (backend handoff section 7, plus the upload rule in
-- db/migrations/20261210_0002). Where the handoff is silent the current policy is used:
-- members see only their own users row and only uploads addressed to them.
--
-- Output: NOTICE lines  RESULT|<phase>/<identity>|<table>|PASS|FAIL|...
-- and two transaction-local settings for later assertions:
--   hrdb_test.matrix_failures  sorted "identity/table" list of failing cells ('' if none)
--   hrdb_test.matrix_summary   "pass=N fail=M"
-- The phase label comes from hrdb_test.phase (optional).

DO $matrix$
DECLARE
  phase text := coalesce(nullif(current_setting('hrdb_test.phase', true), ''), 'run');
  idents text[] := ARRAY['admin','ed_a','m_a1','m_a2','ed_b','m_b1','m_b2',
                         'm_a_off','ed_a_off','admin_off','unknown_uuid','no_identity'];
  ids jsonb := '{
    "admin":"aaaaaaaa-0000-4000-8000-000000000001", "admin_off":"aaaaaaaa-0000-4000-8000-000000000002",
    "ed_a":"aaaaaaaa-0000-4000-8000-000000000011",  "m_a1":"aaaaaaaa-0000-4000-8000-000000000012",
    "m_a2":"aaaaaaaa-0000-4000-8000-000000000013",  "m_a_off":"aaaaaaaa-0000-4000-8000-000000000014",
    "ed_a_off":"aaaaaaaa-0000-4000-8000-000000000015",
    "ed_b":"aaaaaaaa-0000-4000-8000-000000000021",  "m_b1":"aaaaaaaa-0000-4000-8000-000000000022",
    "m_b2":"aaaaaaaa-0000-4000-8000-000000000023",
    "unknown_uuid":"aaaaaaaa-0000-4000-8000-000000000099", "no_identity":""}';
  everyone jsonb := '{
    "users":["T:admin","T:admin_off","T:ed_a","T:m_a1","T:m_a2","T:m_a_off","T:ed_a_off","T:ed_b","T:m_b1","T:m_b2"],
    "teams":["T:team_a","T:team_b"],
    "contacts":["T:c_a1_x","T:c_a1_y","T:c_a2","T:c_eda","T:c_aoff","T:c_b1","T:c_b2","T:c_edb"],
    "status_history":["T:h_a1","T:h_a2","T:h_aoff","T:h_b1"],
    "uploads":["T:up_a1","T:up_a2","T:up_b1","T:up_admin_b2","T:up_a_null","T:up_b_null",
               "T:up_admin_null","T:up_aoff_null","T:up_a_to_b1"],
    "hr_pitch":["T:p_1","T:p_2"]}';
  nothing jsonb := '{"users":[],"teams":[],"contacts":[],"status_history":[],"uploads":[],"hr_pitch":[]}';
  pitch jsonb := '["T:p_1","T:p_2"]';
  expected jsonb;
  tables text[] := ARRAY['users','teams','contacts','status_history','uploads','hr_pitch'];
  label_col jsonb := '{"users":"name","teams":"name","contacts":"hr_name","status_history":"note",
                       "uploads":"file_name","hr_pitch":"section_title"}';
  who text; tbl text; act text[]; exp text[]; npass int := 0; nfail int := 0; err text;
  failures text[] := '{}';
BEGIN
  IF current_user <> 'hrdb_app' OR current_setting('is_superuser') <> 'off' THEN
    RAISE EXCEPTION 'visibility matrix must run as hrdb_app (current_user=%)', current_user;
  END IF;

  expected := jsonb_build_object(
    'admin', everyone,
    'ed_a', jsonb_build_object(
      'users', '["T:ed_a","T:m_a1","T:m_a2","T:m_a_off","T:ed_a_off"]'::jsonb,
      'teams', '["T:team_a"]'::jsonb,
      'contacts', '["T:c_a1_x","T:c_a1_y","T:c_a2","T:c_eda","T:c_aoff"]'::jsonb,
      'status_history', '["T:h_a1","T:h_a2","T:h_aoff"]'::jsonb,
      -- own-team recipients, plus no-recipient uploads by team A users (ed_a, former ED ed_a_off);
      -- NOT up_a_to_b1 (recipient is in team B) and NOT up_admin_null / up_b_null.
      'uploads', '["T:up_a1","T:up_a2","T:up_a_null","T:up_aoff_null"]'::jsonb,
      'hr_pitch', pitch),
    'm_a1', jsonb_build_object(
      'users', '["T:m_a1"]'::jsonb, 'teams', '["T:team_a"]'::jsonb,
      'contacts', '["T:c_a1_x","T:c_a1_y"]'::jsonb, 'status_history', '["T:h_a1"]'::jsonb,
      'uploads', '["T:up_a1"]'::jsonb, 'hr_pitch', pitch),
    'm_a2', jsonb_build_object(
      'users', '["T:m_a2"]'::jsonb, 'teams', '["T:team_a"]'::jsonb,
      'contacts', '["T:c_a2"]'::jsonb, 'status_history', '["T:h_a2"]'::jsonb,
      'uploads', '["T:up_a2"]'::jsonb, 'hr_pitch', pitch),
    'ed_b', jsonb_build_object(
      'users', '["T:ed_b","T:m_b1","T:m_b2"]'::jsonb, 'teams', '["T:team_b"]'::jsonb,
      'contacts', '["T:c_b1","T:c_b2","T:c_edb"]'::jsonb, 'status_history', '["T:h_b1"]'::jsonb,
      'uploads', '["T:up_b1","T:up_admin_b2","T:up_b_null","T:up_a_to_b1"]'::jsonb,
      'hr_pitch', pitch),
    'm_b1', jsonb_build_object(
      'users', '["T:m_b1"]'::jsonb, 'teams', '["T:team_b"]'::jsonb,
      'contacts', '["T:c_b1"]'::jsonb, 'status_history', '["T:h_b1"]'::jsonb,
      'uploads', '["T:up_b1","T:up_a_to_b1"]'::jsonb, 'hr_pitch', pitch),
    'm_b2', jsonb_build_object(
      'users', '["T:m_b2"]'::jsonb, 'teams', '["T:team_b"]'::jsonb,
      'contacts', '["T:c_b2"]'::jsonb, 'status_history', '[]'::jsonb,
      'uploads', '["T:up_admin_b2"]'::jsonb, 'hr_pitch', pitch),
    -- Inactive, unknown and missing identities: nothing at all, including their own users row.
    'm_a_off', nothing, 'ed_a_off', nothing, 'admin_off', nothing,
    'unknown_uuid', nothing, 'no_identity', nothing);

  FOREACH who IN ARRAY idents LOOP
    PERFORM set_config('app.user_id', ids ->> who, true);
    FOREACH tbl IN ARRAY tables LOOP
      BEGIN
        EXECUTE format('SELECT coalesce(array_agg(l ORDER BY l), ''{}'') FROM (SELECT %I::text AS l FROM public.%I) s WHERE l LIKE ''T:%%''',
                       label_col ->> tbl, tbl) INTO act;
        err := NULL;
      EXCEPTION WHEN OTHERS THEN
        act := NULL; err := SQLSTATE || ' ' || SQLERRM;
      END;
      SELECT coalesce(array_agg(x ORDER BY x), '{}') INTO exp
        FROM jsonb_array_elements_text(expected -> who -> tbl) x;
      IF err IS NULL AND act = exp THEN
        npass := npass + 1;
        RAISE NOTICE 'RESULT|%/%|%|PASS|%', phase, who, tbl, array_to_string(act, ',');
      ELSE
        nfail := nfail + 1;
        failures := failures || (who || '/' || tbl);
        RAISE NOTICE 'RESULT|%/%|%|FAIL|actual=% expected=% %', phase, who, tbl,
          array_to_string(act, ','), array_to_string(exp, ','), coalesce('error=' || err, '');
      END IF;
    END LOOP;
  END LOOP;

  PERFORM set_config('app.user_id', '', true);
  PERFORM set_config('hrdb_test.matrix_failures',
    array_to_string(ARRAY(SELECT f FROM unnest(failures) f ORDER BY f COLLATE "C"), ','), true);
  PERFORM set_config('hrdb_test.matrix_summary', format('pass=%s fail=%s', npass, nfail), true);
  RAISE NOTICE 'SUMMARY|%|matrix|pass=% fail=%|failing cells: %', phase, npass, nfail,
    coalesce(nullif(current_setting('hrdb_test.matrix_failures'), ''), 'none');
END
$matrix$;
