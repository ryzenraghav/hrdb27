-- HRDB Phase 0 · 08 · User seeding procedure (B-03)
-- Design: database-design/USER_SEEDING.md (Q-1, Q-17, Q-18, Q-41, Q-58)
--
-- app.seed_users validates the whole input first and writes nothing if any rule
-- fails. Only the database owner can run it (developer machine or CI); it is not
-- executable by app users. Use supabase/seed/seed_users.psql to load the CSV.
--
-- Inputs
--   p_team_names : the fixed team list (initial seed). Later runs: optional;
--                  names must already exist (teams are otherwise created by the Admin).
--   p_rows       : jsonb array of [line_no, c1, c2, c3, c4], the raw CSV lines
--                  including the header line (any column order).
--   p_dry_run    : true = validate and report only.
--   p_expected_teams : number of teams the initial seed must create (Q-1: 6).
--   p_actor      : recorded as hrdb.system_actor (e.g. 'seed-script:RG').
-- Output: one row per problem (line_no, message); or one summary row with line_no 0.

CREATE FUNCTION app.seed_users(
  p_team_names     text[],
  p_rows           jsonb,
  p_dry_run        boolean DEFAULT true,
  p_expected_teams integer DEFAULT 6,
  p_actor          text    DEFAULT 'seed-script'
)
RETURNS TABLE (line_no integer, message text)
LANGUAGE plpgsql VOLATILE
SET search_path = ''
SET client_min_messages = warning
AS $$
#variable_conflict use_column
DECLARE
  v_initial  boolean;
  v_header   text[];
  v_pos      jsonb := '{}'::jsonb;
  v_errors   integer;
  v_created  integer;
  r          record;
BEGIN
  DROP TABLE IF EXISTS pg_temp._seed_errors, pg_temp._seed_teams, pg_temp._seed_users;
  CREATE TEMP TABLE _seed_errors (line_no integer, message text) ON COMMIT DROP;
  CREATE TEMP TABLE _seed_teams (name text, key text) ON COMMIT DROP;
  CREATE TEMP TABLE _seed_users (
    line_no integer, email text, name text, role text, team_raw text, team_key text
  ) ON COMMIT DROP;

  -- Lock order (CONCURRENCY_AND_TRANSACTIONS.md §2): teams, then users.
  PERFORM 1 FROM public.teams t ORDER BY t.id FOR UPDATE;
  v_initial := NOT EXISTS (SELECT 1 FROM public.teams);

  -- ---- team list ---------------------------------------------------------
  INSERT INTO _seed_teams (name, key)
  SELECT DISTINCT ON (lower(btrim(n))) regexp_replace(btrim(n), '\s+', ' ', 'g'), lower(btrim(n))
  FROM unnest(coalesce(p_team_names, '{}')) AS n
  WHERE n IS NOT NULL AND btrim(n) <> '';

  IF v_initial THEN
    IF (SELECT count(*) FROM _seed_teams) <> p_expected_teams THEN
      INSERT INTO _seed_errors VALUES (0, format('V12: team list must have %s teams (found %s)',
        p_expected_teams, (SELECT count(*) FROM _seed_teams)));
    END IF;
    IF (SELECT count(*) FROM unnest(coalesce(p_team_names, '{}')) n WHERE n IS NOT NULL AND btrim(n) <> '')
       <> (SELECT count(*) FROM _seed_teams) THEN
      INSERT INTO _seed_errors VALUES (0, 'V12: team list repeats a name');
    END IF;
    INSERT INTO _seed_errors
    SELECT 0, format('V12: team name "%s" is longer than 100 characters', name)
    FROM _seed_teams WHERE char_length(name) > 100;
  ELSE
    INSERT INTO _seed_errors
    SELECT 0, format('Team "%s" does not exist; new teams are created only by the initial seed or the Admin', s.name)
    FROM _seed_teams s
    WHERE NOT EXISTS (SELECT 1 FROM public.teams t WHERE lower(t.name) = s.key);
    -- On later runs, the valid team list is the existing teams.
    DELETE FROM _seed_teams;
    INSERT INTO _seed_teams (name, key) SELECT t.name, lower(t.name) FROM public.teams t;
  END IF;

  -- ---- header (V1) -------------------------------------------------------
  SELECT ARRAY[lower(btrim(e ->> 1)), lower(btrim(e ->> 2)), lower(btrim(e ->> 3)), lower(btrim(e ->> 4))]
  INTO v_header
  FROM jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) e
  ORDER BY (e ->> 0)::integer
  LIMIT 1;

  IF v_header IS NULL
     OR (SELECT array_agg(h ORDER BY h) FROM unnest(v_header) h) IS DISTINCT FROM ARRAY['email', 'name', 'role', 'team'] THEN
    INSERT INTO _seed_errors VALUES (1, 'V1: header must be exactly: email, name, role, team');
    RETURN QUERY SELECT * FROM _seed_errors ORDER BY 1, 2;
    RETURN;
  END IF;

  FOR i IN 1..4 LOOP
    v_pos := v_pos || jsonb_build_object(v_header[i], i);
  END LOOP;

  -- ---- normalize rows (USER_SEEDING.md §2) --------------------------------
  INSERT INTO _seed_users (line_no, email, name, role, team_raw, team_key)
  SELECT (e ->> 0)::integer,
         app.normalize_email(e ->> (v_pos ->> 'email')::integer),
         nullif(regexp_replace(btrim(coalesce(e ->> (v_pos ->> 'name')::integer, '')), '\s+', ' ', 'g'), ''),
         nullif(lower(btrim(coalesce(e ->> (v_pos ->> 'role')::integer, ''))), ''),
         nullif(btrim(coalesce(e ->> (v_pos ->> 'team')::integer, '')), ''),
         nullif(lower(btrim(coalesce(e ->> (v_pos ->> 'team')::integer, ''))), '')
  FROM jsonb_array_elements(p_rows) e
  WHERE (e ->> 0)::integer > (SELECT min((x ->> 0)::integer) FROM jsonb_array_elements(p_rows) x);

  -- V2
  IF NOT EXISTS (SELECT 1 FROM _seed_users) THEN
    INSERT INTO _seed_errors VALUES (0, 'V2: file has no users');
  END IF;

  -- V3 email format
  INSERT INTO _seed_errors
  SELECT u.line_no, 'V3: invalid email'
  FROM _seed_users u
  WHERE u.email IS NULL OR u.email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$';

  -- V4 unique within file
  INSERT INTO _seed_errors
  SELECT u.line_no, format('V4: email repeats line %s', f.first_line)
  FROM _seed_users u
  JOIN (SELECT email, min(line_no) AS first_line FROM _seed_users WHERE email IS NOT NULL GROUP BY email) f
    ON f.email = u.email AND u.line_no > f.first_line;

  -- V5 not already registered (Q-58: later runs contain only new users)
  INSERT INTO _seed_errors
  SELECT u.line_no, 'V5: email already registered'
  FROM _seed_users u
  WHERE EXISTS (SELECT 1 FROM public.users x WHERE x.email = u.email);

  -- V6 name required (Q-58)
  INSERT INTO _seed_errors
  SELECT u.line_no, CASE WHEN u.name IS NULL THEN 'V6: name required'
                         ELSE 'V6: name longer than 150 characters' END
  FROM _seed_users u
  WHERE u.name IS NULL OR char_length(u.name) > 150;

  -- V7 role
  INSERT INTO _seed_errors
  SELECT u.line_no, format('V7: unknown role "%s"', coalesce(u.role, ''))
  FROM _seed_users u
  WHERE u.role IS NULL OR u.role NOT IN ('member', 'ed', 'admin');

  -- V8 team shape
  INSERT INTO _seed_errors
  SELECT u.line_no,
         CASE WHEN u.role = 'admin' THEN 'V8: admin can''t have a team'
              WHEN u.team_key IS NULL THEN 'V8: team required'
              ELSE format('V8: unknown team "%s"', u.team_raw) END
  FROM _seed_users u
  WHERE (u.role = 'admin' AND u.team_key IS NOT NULL)
     OR (u.role IN ('member', 'ed')
         AND (u.team_key IS NULL OR NOT EXISTS (SELECT 1 FROM _seed_teams t WHERE t.key = u.team_key)));

  -- V9 exactly one active Admin (file + database)
  IF (SELECT count(*) FROM _seed_users WHERE role = 'admin')
     + (SELECT count(*) FROM public.users WHERE role = 'admin' AND is_active) <> 1 THEN
    INSERT INTO _seed_errors VALUES (0, format('V9: exactly one admin required (found %s)',
      (SELECT count(*) FROM _seed_users WHERE role = 'admin')
      + (SELECT count(*) FROM public.users WHERE role = 'admin' AND is_active)));
  END IF;

  -- V10 EDs per team (file + database); initial seed: exactly one per team (Q-1)
  FOR r IN
    SELECT t.name, t.key,
           (SELECT count(*) FROM _seed_users u WHERE u.role = 'ed' AND u.team_key = t.key)
           + (SELECT count(*) FROM public.users x JOIN public.teams xt ON xt.id = x.team_id
              WHERE x.role = 'ed' AND x.is_active AND lower(xt.name) = t.key) AS eds
    FROM _seed_teams t
  LOOP
    IF r.eds > 1 THEN
      INSERT INTO _seed_errors VALUES (0, format('V10: team "%s" has %s EDs', r.name, r.eds));
    ELSIF v_initial AND r.eds = 0 THEN
      INSERT INTO _seed_errors VALUES (0, format('V10: team "%s" has no ED', r.name));
    END IF;
  END LOOP;

  -- V11 at most 14 active members per team (file + database, Q-17)
  FOR r IN
    SELECT t.name,
           (SELECT count(*) FROM _seed_users u WHERE u.role = 'member' AND u.team_key = t.key)
           + (SELECT count(*) FROM public.users x JOIN public.teams xt ON xt.id = x.team_id
              WHERE x.role = 'member' AND x.is_active AND lower(xt.name) = t.key) AS members
    FROM _seed_teams t
  LOOP
    IF r.members > 14 THEN
      INSERT INTO _seed_errors VALUES (0, format('V11: team "%s" would have %s members (max 14)', r.name, r.members));
    END IF;
  END LOOP;

  SELECT count(*) INTO v_errors FROM _seed_errors;
  IF v_errors > 0 THEN
    RETURN QUERY SELECT e.line_no, e.message FROM _seed_errors e ORDER BY 1, 2;
    RETURN;
  END IF;

  IF p_dry_run THEN
    RETURN QUERY SELECT 0, format('DRY RUN OK: %s users would be created%s (nothing written)',
      (SELECT count(*) FROM _seed_users),
      CASE WHEN v_initial THEN format(' in %s new teams', (SELECT count(*) FROM _seed_teams)) ELSE '' END);
    RETURN;
  END IF;

  -- ---- write (one transaction; constraints and triggers check everything again)
  PERFORM set_config('hrdb.system_actor', coalesce(nullif(btrim(p_actor), ''), 'seed-script'), true);

  IF v_initial THEN
    INSERT INTO public.teams (name) SELECT s.name FROM _seed_teams s ORDER BY s.key;
  END IF;

  INSERT INTO public.users (email, name, role, team_id)
  SELECT u.email, u.name, u.role, t.id
  FROM _seed_users u
  LEFT JOIN public.teams t ON lower(t.name) = u.team_key
  ORDER BY CASE u.role WHEN 'admin' THEN 1 WHEN 'ed' THEN 2 ELSE 3 END, u.line_no;
  GET DIAGNOSTICS v_created = ROW_COUNT;

  RETURN QUERY SELECT 0, format('OK: created %s users%s', v_created,
    CASE WHEN v_initial THEN format(' and %s teams', (SELECT count(*) FROM _seed_teams)) ELSE '' END);
END
$$;

REVOKE ALL ON FUNCTION app.seed_users(text[], jsonb, boolean, integer, text) FROM PUBLIC;
