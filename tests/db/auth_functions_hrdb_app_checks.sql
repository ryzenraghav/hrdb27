-- HRDB: can hrdb_app abuse the hrdb_auth objects (migration 0003)? Run over a REAL hrdb_app
-- login (not SET ROLE), inside one transaction that is always rolled back:
--   psql -X -w -h localhost -p 5433 -U hrdb_app -d hrdb27 -f tests/db/auth_functions_hrdb_app_checks.sql
-- Nothing is committed. No session is created (every login attempt here is refused by design).
-- Exit status: 0 when every check passes; non-zero otherwise.

\set ON_ERROR_STOP on
\pset pager off
SET client_min_messages = notice;

BEGIN;
SET LOCAL statement_timeout = '30s';
SELECT set_config('chk.fail', '0', true), set_config('chk.n', '0', true);

DO $$
DECLARE
  -- name, statement, expected SQLSTATE ('no error' when it must succeed)
  checks text[] := ARRAY[
    ['A1 cannot read sessions',                    'SELECT count(*) FROM hrdb_auth.sessions', '42501'],
    ['A2 cannot insert a session directly',        $q$INSERT INTO hrdb_auth.sessions (token_hash, user_id, expires_at, idle_timeout) VALUES (sha256('x'::bytea), gen_random_uuid(), now() + interval '1 hour', interval '1 hour')$q$, '42501'],
    ['A3 cannot update sessions',                  'UPDATE hrdb_auth.sessions SET revoked_at = NULL', '42501'],
    ['A4 cannot delete sessions',                  'DELETE FROM hrdb_auth.sessions', '42501'],
    ['A5 cannot truncate sessions',                'TRUNCATE hrdb_auth.sessions', '42501'],
    ['A6 cannot create objects in hrdb_auth',      'CREATE TABLE hrdb_auth.x (i int)', '42501'],
    ['A7 cannot replace a function',               $q$CREATE OR REPLACE FUNCTION hrdb_auth.cleanup_sessions() RETURNS integer LANGUAGE sql AS 'SELECT 0'$q$, '42501'],
    ['A8 cannot make a function SECURITY INVOKER', 'ALTER FUNCTION hrdb_auth.resolve_session(bytea) SECURITY INVOKER', '42501'],
    ['A9 cannot change a function search_path',   'ALTER FUNCTION hrdb_auth.login_google(text, text, bytea, interval, interval, text, inet) SET search_path = public', '42501'],
    ['A10 cannot drop a function',                 'DROP FUNCTION hrdb_auth.revoke_session(bytea)', '42501'],
    ['A11 cannot disable RLS on sessions',         'ALTER TABLE hrdb_auth.sessions DISABLE ROW LEVEL SECURITY', '42501'],
    ['A12 cannot read the users table without an identity (RLS)', 'SELECT 1/(SELECT count(*) FROM public.users)::int', '22012'],
    ['A13 login refuses a non-svce.ac.in email',   $q$SELECT * FROM hrdb_auth.login_google('g-x', 'someone@gmail.com', sha256('a'::bytea), '12 hours', '2 hours')$q$, '22023'],
    ['A14 login refuses a look-alike domain',      $q$SELECT * FROM hrdb_auth.login_google('g-x', 'someone@svce.ac.in.evil.com', sha256('a'::bytea), '12 hours', '2 hours')$q$, '22023'],
    ['A15 login refuses a non-hash token',         $q$SELECT * FROM hrdb_auth.login_google('g-x', 'someone@svce.ac.in', 'raw-token-value'::bytea, '12 hours', '2 hours')$q$, '22023'],
    ['A16 login refuses a 31-day session',         $q$SELECT * FROM hrdb_auth.login_google('g-x', 'someone@svce.ac.in', sha256('a'::bytea), '31 days', '2 hours')$q$, '22023'],
    ['A17 log out everywhere needs an identity',   'SELECT hrdb_auth.revoke_my_sessions()', '42501']
  ];
  i int;
  st text;
BEGIN
  FOR i IN 1 .. array_length(checks, 1) LOOP
    BEGIN
      EXECUTE checks[i][2];
      st := 'no error';
    EXCEPTION WHEN OTHERS THEN
      st := SQLSTATE;
    END;
    PERFORM set_config('chk.n', (current_setting('chk.n')::int + 1)::text, true);
    IF st = checks[i][3] THEN
      RAISE NOTICE 'CHECK|%|PASS|sqlstate %', checks[i][1], st;
    ELSE
      RAISE NOTICE 'CHECK|%|FAIL|got % want %', checks[i][1], st, checks[i][3];
      PERFORM set_config('chk.fail', (current_setting('chk.fail')::int + 1)::text, true);
    END IF;
  END LOOP;
END $$;

-- Value checks.
DO $$
DECLARE
  o text;
  n bigint;
  b boolean;
  r int;
BEGIN
  -- B1: an unknown email is refused without creating anything.
  SELECT outcome INTO o FROM hrdb_auth.login_google('g-probe', 'nobody-probe@svce.ac.in', sha256('probe'::bytea), '12 hours', '2 hours');
  PERFORM set_config('chk.n', (current_setting('chk.n')::int + 1)::text, true);
  IF o = 'not_registered' THEN RAISE NOTICE 'CHECK|B1 unregistered sign-in refused|PASS|%', o;
  ELSE RAISE NOTICE 'CHECK|B1 unregistered sign-in refused|FAIL|%', o; PERFORM set_config('chk.fail', (current_setting('chk.fail')::int + 1)::text, true); END IF;

  -- B2: a shadow "users" table in pg_temp cannot redirect the lookup (search_path pinned, names qualified).
  CREATE TEMP TABLE users (id uuid, name text, email text, role text, team_id uuid, is_active boolean,
                           created_at timestamptz, google_sub text);
  INSERT INTO pg_temp.users VALUES (gen_random_uuid(), 'shadow', 'shadow@svce.ac.in', 'admin', NULL, true, now(), NULL);
  SELECT outcome INTO o FROM hrdb_auth.login_google('g-shadow', 'shadow@svce.ac.in', sha256('shadow'::bytea), '12 hours', '2 hours');
  PERFORM set_config('chk.n', (current_setting('chk.n')::int + 1)::text, true);
  IF o = 'not_registered' THEN RAISE NOTICE 'CHECK|B2 a temporary shadow users table is ignored|PASS|%', o;
  ELSE RAISE NOTICE 'CHECK|B2 a temporary shadow users table is ignored|FAIL|%', o; PERFORM set_config('chk.fail', (current_setting('chk.fail')::int + 1)::text, true); END IF;

  -- B3: resolving guessed or malformed tokens yields nothing (and cannot enumerate sessions).
  SELECT count(*) INTO n FROM (
    SELECT * FROM hrdb_auth.resolve_session(sha256('guess'::bytea))
    UNION ALL SELECT * FROM hrdb_auth.resolve_session('\x0000000000000000000000000000000000000000000000000000000000000000'::bytea)
    UNION ALL SELECT * FROM hrdb_auth.resolve_session('\x00'::bytea)
    UNION ALL SELECT * FROM hrdb_auth.resolve_session(NULL)) s;
  PERFORM set_config('chk.n', (current_setting('chk.n')::int + 1)::text, true);
  IF n = 0 THEN RAISE NOTICE 'CHECK|B3 guessed and malformed tokens resolve to nothing|PASS|';
  ELSE RAISE NOTICE 'CHECK|B3 guessed and malformed tokens resolve to nothing|FAIL|rows=%', n; PERFORM set_config('chk.fail', (current_setting('chk.fail')::int + 1)::text, true); END IF;

  -- B4: logout with an unknown token revokes nothing.
  b := hrdb_auth.revoke_session(sha256('guess'::bytea));
  PERFORM set_config('chk.n', (current_setting('chk.n')::int + 1)::text, true);
  IF NOT b THEN RAISE NOTICE 'CHECK|B4 revoking an unknown token does nothing|PASS|';
  ELSE RAISE NOTICE 'CHECK|B4 revoking an unknown token does nothing|FAIL|'; PERFORM set_config('chk.fail', (current_setting('chk.fail')::int + 1)::text, true); END IF;

  -- B5: cleanup only deletes long-ended sessions (none exist).
  r := hrdb_auth.cleanup_sessions();
  PERFORM set_config('chk.n', (current_setting('chk.n')::int + 1)::text, true);
  IF r = 0 THEN RAISE NOTICE 'CHECK|B5 cleanup deletes nothing when nothing has ended|PASS|';
  ELSE RAISE NOTICE 'CHECK|B5 cleanup deletes nothing when nothing has ended|FAIL|deleted=%', r; PERFORM set_config('chk.fail', (current_setting('chk.fail')::int + 1)::text, true); END IF;

  -- B6: PUBLIC still cannot execute any hrdb_auth function (a GRANT by hrdb_app would be a no-op).
  BEGIN
    EXECUTE 'GRANT EXECUTE ON FUNCTION hrdb_auth.resolve_session(bytea) TO PUBLIC';
  EXCEPTION WHEN OTHERS THEN NULL;
  END;
  SELECT count(*) INTO n FROM pg_proc p, aclexplode(p.proacl) a WHERE p.pronamespace = 'hrdb_auth'::regnamespace AND a.grantee = 0;
  PERFORM set_config('chk.n', (current_setting('chk.n')::int + 1)::text, true);
  IF n = 0 THEN RAISE NOTICE 'CHECK|B6 hrdb_app cannot grant the functions to PUBLIC|PASS|';
  ELSE RAISE NOTICE 'CHECK|B6 hrdb_app cannot grant the functions to PUBLIC|FAIL|public grants=%', n; PERFORM set_config('chk.fail', (current_setting('chk.fail')::int + 1)::text, true); END IF;

  -- B7: this is really the restricted login.
  PERFORM set_config('chk.n', (current_setting('chk.n')::int + 1)::text, true);
  IF session_user = 'hrdb_app' AND NOT (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = session_user) THEN
    RAISE NOTICE 'CHECK|B7 running as the real hrdb_app login|PASS|session_user=%', session_user;
  ELSE
    RAISE NOTICE 'CHECK|B7 running as the real hrdb_app login|FAIL|session_user=%', session_user;
    PERFORM set_config('chk.fail', (current_setting('chk.fail')::int + 1)::text, true);
  END IF;
END $$;

DO $$
BEGIN
  IF current_setting('chk.fail')::int = 0 THEN
    RAISE NOTICE 'VERDICT|all % checks passed', current_setting('chk.n');
  ELSE
    RAISE EXCEPTION 'VERDICT|% of % checks failed', current_setting('chk.fail'), current_setting('chk.n');
  END IF;
END $$;

ROLLBACK;
