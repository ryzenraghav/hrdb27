-- HRDB write-test helpers (temporary functions; they vanish with the session). Include once per
-- session, inside the test transaction:  \ir lib/write_helpers.sql
-- Uses the settings hrdb_test.assert_count / hrdb_test.assert_failures (set them to '0' first).

CREATE FUNCTION pg_temp.chk(p_name text, p_ok boolean, p_detail text DEFAULT '') RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('hrdb_test.assert_count', (current_setting('hrdb_test.assert_count')::int + 1)::text, true);
  IF coalesce(p_ok, false) THEN
    RAISE NOTICE 'ASSERT|%|PASS|%', p_name, coalesce(p_detail, '');
  ELSE
    RAISE NOTICE 'ASSERT|%|FAIL|%', p_name, coalesce(p_detail, '');
    PERFORM set_config('hrdb_test.assert_failures', (current_setting('hrdb_test.assert_failures')::int + 1)::text, true);
  END IF;
END $$;

CREATE FUNCTION pg_temp.sqlstate_of(p_sql text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE p_sql;
  RETURN 'no error';
EXCEPTION WHEN OTHERS THEN
  RETURN SQLSTATE;
END $$;

-- {name} -> quoted fixture id (see fixtures/two_teams.sql).
CREATE FUNCTION pg_temp.x(p text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  k text; v text;
  m constant text[][] := ARRAY[
    ['admin','0001'],['admin_off','0002'],['ed_a','0011'],['m_a1','0012'],['m_a2','0013'],['m_a_off','0014'],
    ['ed_a_off','0015'],['ed_b','0021'],['m_b1','0022'],['m_b2','0023'],['team_a','0031'],['team_b','0032'],
    ['c_a1','0041'],['c_a1y','0042'],['c_a2','0043'],['c_eda','0044'],['c_aoff','0045'],['c_b1','0051'],
    ['c_b2','0052'],['c_edb','0053'],['h_a1','0061'],['up_a1','0071'],['p_1','0081'],['p_2','0082']];
BEGIN
  FOR i IN 1 .. array_length(m, 1) LOOP
    k := m[i][1]; v := 'aaaaaaaa-0000-4000-8000-00000000' || m[i][2];
    p := replace(p, '{' || k || '}', quote_literal(v));
    p := replace(p, '<' || k || '>', v);           -- unquoted, for expected values
  END LOOP;
  RETURN p;
END $$;

-- Runs one write as p_actor (NULL: no identity), returns 'rows=N[ val=...]' or the SQLSTATE,
-- and always undoes it.
CREATE FUNCTION pg_temp.attempt(p_actor text, p_sql text, p_ret text DEFAULT NULL) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  n bigint; v text; result text;
BEGIN
  PERFORM set_config('app.user_id', coalesce(pg_temp.x('<' || p_actor || '>'), ''), true);
  BEGIN
    IF p_ret IS NULL THEN
      EXECUTE pg_temp.x(p_sql);
      GET DIAGNOSTICS n = ROW_COUNT;
      result := 'rows=' || n;
    ELSE
      EXECUTE format('WITH w(x) AS (%s RETURNING %s) SELECT count(*), string_agg(x::text, '','') FROM w', pg_temp.x(p_sql), p_ret)
        INTO n, v;
      result := 'rows=' || n || coalesce(' val=' || v, '');
    END IF;
    RAISE EXCEPTION USING ERRCODE = 'P0099';
  EXCEPTION
    WHEN SQLSTATE 'P0099' THEN NULL;
    WHEN OTHERS THEN result := SQLSTATE;
  END;
  PERFORM set_config('app.user_id', '', true);
  RETURN result;
END $$;

