-- Create the TEMPORARY seed role hrdb_seed with exactly the privileges the initial seed needs.
-- Run once, immediately before the seed, by the database OWNER as the cluster superuser (creating a
-- role with BYPASSRLS needs a superuser; Claude never runs this). Remove it straight after with
-- db/seed/remove_seed_role.sql. Proposal only: NOT run on live hrdb27.
-- Plan: db/plans/20261212_initial_user_seed.md.
--
--   psql -X -w -h <host> -p <port> -U <superuser> -d <database> \
--        -v confirm_target=<database>@<port> -v confirm_sysid=<system identifier> -f db/seed/provision_seed_role.sql
--
-- Why each privilege is needed (each tested on throwaway copies of hrdb27, with SCRAM sign-in;
-- see tests/db/seed/run_seed_rehearsal.sh):
--   LOGIN, CONNECTION LIMIT 1, VALID UNTIL now()+2h  one session at a time. VALID UNTIL is enforced
--                    only for PASSWORD sign-in, so the post-check below refuses unless every
--                    pg_hba.conf rule that could match hrdb_seed uses scram-sha-256 or reject.
--   NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT  nothing beyond the grants below
--                    (PUBLIC's own privileges always apply to every role).
--   BYPASSRLS        every users/teams policy is TO hrdb_app only, so any other role is refused
--                    by default (RLS is enabled, not forced). Without it the seed could neither
--                    insert nor see existing rows (its empty-database check would be blind).
--                    It only matters where the role has table privileges: users and teams.
--   USAGE ON SCHEMA public                         to name the tables.
--   SELECT ON users, teams                         validation, emptiness check, post-checks; the
--                                                  team triggers also read these tables.
--   MAINTAIN ON users, teams                       only so LOCK TABLE ... SHARE ROW EXCLUSIVE is
--                                                  allowed. It gives no data access; it also allows
--                                                  VACUUM/ANALYZE/REINDEX/CLUSTER on these two tables
--                                                  (availability, not data) - the narrowest grant
--                                                  that permits the lock.
--   INSERT (name, email, role, team_id) ON users   never id, is_active, created_at or google_sub.
--   UPDATE (team_id) ON users                      step d: each ED's team; also lets the
--                                                  validate_team_ed trigger lock the ED row.
--   INSERT (name, ed_id) ON teams                  step c.
--   UPDATE (name) ON teams                         never used by the seed: required only because
--                                                  the member-cap trigger locks the team row with
--                                                  SELECT ... FOR UPDATE. The post-check verifies
--                                                  the team names equal the list.
-- Not granted: DELETE, TRUNCATE, TRIGGER, REFERENCES; anything on contacts, status_history,
-- uploads, hr_pitch or schema hrdb_auth; any database-level privilege beyond PUBLIC's defaults.
-- Residual reach through PUBLIC's defaults (checked below, refused if wider): CONNECT to the other
-- databases PUBLIC may connect to (on live: postgres, template1), TEMP where PUBLIC has it, and
-- EXECUTE on functions PUBLIC may run (on live: pgcrypto's functions and three trigger functions,
-- which cannot be called directly).
-- After the production admin bootstrap (bootstrap_admins.psql), the role is needed once more for
-- the full roster (run_seed.py --after-bootstrap), but users then holds the two admins. Only for
-- that, pass -v after_bootstrap=yes: it then requires exactly the bootstrapped state (no teams;
-- exactly 2 users, both active admins without a team) instead of an empty database. The seed script
-- itself checks the rest (the approved pair, the file's admin rows). Default: no (unchanged).
-- No password is set here: the owner sets it with scripts/db/set-hrdb-app-password.ps1
-- -AppRole hrdb_seed (masked prompt, stored in the password file), never on a command line.

\set ON_ERROR_STOP on
\set VERBOSITY terse
\if :{?confirm_target}
\else
  \set confirm_target ''
\endif
\if :{?confirm_sysid}
\else
  \set confirm_sysid ''
\endif
-- Extra databases hrdb_seed may connect to through PUBLIC; anything else is refused.
\if :{?after_bootstrap}
\else
  \set after_bootstrap no
\endif
\if :{?allowed_other_databases}
\else
  \set allowed_other_databases 'postgres,template1'
\endif

SET search_path = pg_catalog, pg_temp;

SELECT (pg_catalog.inet_server_port() IS NOT NULL
        AND :'confirm_target' = pg_catalog.format('%s@%s', pg_catalog.current_database(), pg_catalog.inet_server_port())
        AND :'confirm_sysid' = (SELECT s.system_identifier::text FROM pg_catalog.pg_control_system() s)) AS seedrole_target_ok
\gset
\if :seedrole_target_ok
\else
  DO $r$ BEGIN RAISE EXCEPTION 'SEEDROLE|REFUSED|give -v confirm_target=<database>@<port> and -v confirm_sysid=<system identifier> naming this exact server'; END $r$;
\endif

BEGIN;
SELECT pg_catalog.set_config('hrdb_seed.allowed_dbs', :'allowed_other_databases', true) IS NOT NULL AS allowed_recorded \gset
SELECT pg_catalog.set_config('hrdb_seed.after_bootstrap', :'after_bootstrap', true) IS NOT NULL AS after_bootstrap_recorded \gset

DO $create$
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) THEN
    RAISE EXCEPTION 'SEEDROLE|REFUSED|run as the cluster superuser (creating a BYPASSRLS role needs one)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'hrdb_seed') THEN
    RAISE EXCEPTION 'SEEDROLE|REFUSED|role hrdb_seed already exists; remove it first (db/seed/remove_seed_role.sql)';
  END IF;
  IF pg_catalog.current_setting('hrdb_seed.after_bootstrap') NOT IN ('yes', 'no') THEN
    RAISE EXCEPTION 'SEEDROLE|REFUSED|after_bootstrap must be exactly yes or no';
  ELSIF pg_catalog.current_setting('hrdb_seed.after_bootstrap') = 'yes' THEN
    IF (SELECT count(*) FROM public.teams) <> 0 OR (SELECT count(*) FROM public.users) <> 2
       OR (SELECT count(*) FROM public.users WHERE role = 'admin' AND is_active AND team_id IS NULL) <> 2 THEN
      RAISE EXCEPTION 'SEEDROLE|REFUSED|after_bootstrap=yes needs exactly the bootstrapped state: no teams and exactly 2 users, both active admins without a team';
    END IF;
  ELSIF (SELECT count(*) FROM public.users) > 0 OR (SELECT count(*) FROM public.teams) > 0 THEN
    RAISE EXCEPTION 'SEEDROLE|REFUSED|users or teams already has rows; the initial seed is not applicable';
  END IF;
  EXECUTE pg_catalog.format(
    'CREATE ROLE hrdb_seed LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT BYPASSRLS '
    'CONNECTION LIMIT 1 VALID UNTIL %L', (pg_catalog.now() + interval '2 hours')::text);
END
$create$;

GRANT USAGE ON SCHEMA public TO hrdb_seed;
GRANT SELECT, MAINTAIN ON public.users, public.teams TO hrdb_seed;
GRANT INSERT (name, email, role, team_id) ON public.users TO hrdb_seed;
GRANT UPDATE (team_id) ON public.users TO hrdb_seed;
GRANT INSERT (name, ed_id) ON public.teams TO hrdb_seed;
GRANT UPDATE (name) ON public.teams TO hrdb_seed;

-- Post-check: the role has exactly these privileges and attributes, nothing else. Any failure
-- rolls back the whole transaction, so no role is left behind.
DO $check$
DECLARE
  r record;
  extra bigint;
  bad text;
BEGIN
  SELECT * INTO r FROM pg_catalog.pg_roles WHERE rolname = 'hrdb_seed';
  IF r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolinherit
     OR NOT r.rolbypassrls OR NOT r.rolcanlogin OR r.rolconnlimit <> 1 OR r.rolvaliduntil IS NULL
     OR r.rolvaliduntil > pg_catalog.now() + interval '2 hours 1 minute' THEN
    RAISE EXCEPTION 'SEEDROLE|POST-CHECK FAILED|role attributes are not as designed';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid OR m.roleid = r.oid) THEN
    RAISE EXCEPTION 'SEEDROLE|POST-CHECK FAILED|hrdb_seed must not be a member of any role';
  END IF;

  -- Sign-in: VALID UNTIL is only enforced for password sign-in. Every pg_hba.conf rule that could
  -- match hrdb_seed (user all, hrdb_seed or a /regular expression; any database except
  -- replication; hrdb_seed belongs to no group, so +group rules cannot match) must use
  -- scram-sha-256 or reject, and the file must have no unparsable lines.
  SELECT pg_catalog.string_agg(pg_catalog.format('line %s: %s', h.line_number, coalesce(h.auth_method, 'error')), '; ' ORDER BY h.line_number)
    INTO bad
    FROM pg_catalog.pg_hba_file_rules h
   WHERE h.error IS NOT NULL
      OR ((h.user_name && ARRAY['all', 'hrdb_seed']
           OR EXISTS (SELECT 1 FROM unnest(h.user_name) x(u) WHERE x.u LIKE '/%'))
          AND NOT (h.database <@ ARRAY['replication'])
          AND h.auth_method NOT IN ('scram-sha-256', 'reject'));
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'SEEDROLE|POST-CHECK FAILED|pg_hba.conf rules that could let hrdb_seed sign in without SCRAM: %', bad;
  END IF;

  -- Cluster-wide reach: databases it can connect to, and CREATE anywhere.
  SELECT pg_catalog.string_agg(d.datname, ', ' ORDER BY d.datname) INTO bad
    FROM pg_catalog.pg_database d
   WHERE d.datallowconn AND pg_catalog.has_database_privilege('hrdb_seed', d.oid, 'CONNECT')
     AND d.datname <> pg_catalog.current_database()
     AND NOT (d.datname = ANY (pg_catalog.string_to_array(pg_catalog.current_setting('hrdb_seed.allowed_dbs'), ',')));
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'SEEDROLE|POST-CHECK FAILED|hrdb_seed could connect to unexpected database(s): %', bad;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_database d WHERE pg_catalog.has_database_privilege('hrdb_seed', d.oid, 'CREATE')) THEN
    RAISE EXCEPTION 'SEEDROLE|POST-CHECK FAILED|hrdb_seed has CREATE on a database';
  END IF;

  -- Table-level privileges in this database: SELECT and MAINTAIN on users and teams only.
  SELECT count(*) INTO extra
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace,
       unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) p(priv)
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%'
    AND pg_catalog.has_table_privilege('hrdb_seed', c.oid, p.priv)
    AND NOT (n.nspname = 'public' AND c.relname IN ('users', 'teams') AND p.priv IN ('SELECT', 'MAINTAIN'));
  IF extra <> 0 THEN
    RAISE EXCEPTION 'SEEDROLE|POST-CHECK FAILED|% unexpected table-level privilege(s)', extra;
  END IF;
  -- Column-level write privileges: exactly the 8 granted above (users: 4 INSERT + 1 UPDATE; teams: 2 INSERT + 1 UPDATE).
  SELECT count(*) INTO extra
  FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace,
       unnest(ARRAY['INSERT','UPDATE','REFERENCES']) p(priv)
  WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_t%'
    AND c.relkind IN ('r', 'p', 'v', 'f') AND a.attnum > 0 AND NOT a.attisdropped
    AND pg_catalog.has_column_privilege('hrdb_seed', c.oid, a.attnum, p.priv);
  IF extra <> 8
     OR NOT pg_catalog.has_column_privilege('hrdb_seed', 'public.users', 'email', 'INSERT')
     OR pg_catalog.has_column_privilege('hrdb_seed', 'public.users', 'google_sub', 'INSERT')
     OR pg_catalog.has_column_privilege('hrdb_seed', 'public.users', 'google_sub', 'UPDATE')
     OR pg_catalog.has_column_privilege('hrdb_seed', 'public.users', 'is_active', 'UPDATE')
     OR pg_catalog.has_column_privilege('hrdb_seed', 'public.users', 'role', 'UPDATE')
     OR pg_catalog.has_column_privilege('hrdb_seed', 'public.teams', 'ed_id', 'UPDATE') THEN
    RAISE EXCEPTION 'SEEDROLE|POST-CHECK FAILED|column privileges are not exactly as designed (% found)', extra;
  END IF;
  -- Schemas: USAGE on public only; CREATE nowhere.
  SELECT pg_catalog.string_agg(n.nspname, ', ') INTO bad
    FROM pg_catalog.pg_namespace n
   WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_t%'
     AND (pg_catalog.has_schema_privilege('hrdb_seed', n.oid, 'CREATE')
          OR (n.nspname <> 'public' AND pg_catalog.has_schema_privilege('hrdb_seed', n.oid, 'USAGE')));
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'SEEDROLE|POST-CHECK FAILED|unexpected schema privilege on: %', bad;
  END IF;
  -- Functions it may execute outside pg_catalog: only extension members and trigger functions
  -- (which cannot be called directly), and none of them SECURITY DEFINER unless a trigger function.
  SELECT pg_catalog.string_agg(p.oid::regprocedure::text, ', ') INTO bad
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
     AND pg_catalog.has_function_privilege('hrdb_seed', p.oid, 'EXECUTE')
     AND p.prorettype <> 'pg_catalog.trigger'::pg_catalog.regtype
     AND (p.prosecdef OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                                      WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass
                                        AND d.objid = p.oid AND d.deptype = 'e'));
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'SEEDROLE|POST-CHECK FAILED|hrdb_seed could execute unexpected function(s): %', bad;
  END IF;
END
$check$;

COMMIT;

SELECT pg_catalog.format('SEEDROLE|CREATED|hrdb_seed on %s@%s (system identifier %s), valid until %s, connection limit 1',
              pg_catalog.current_database(), pg_catalog.inet_server_port(),
              (SELECT s.system_identifier FROM pg_catalog.pg_control_system() s), r.rolvaliduntil)
FROM pg_catalog.pg_roles r WHERE r.rolname = 'hrdb_seed';
SELECT pg_catalog.format('SEEDROLE|REACH|also connectable through PUBLIC: %s',
              coalesce(pg_catalog.string_agg(d.datname, ', ' ORDER BY d.datname), 'none'))
FROM pg_catalog.pg_database d
WHERE d.datallowconn AND pg_catalog.has_database_privilege('hrdb_seed', d.oid, 'CONNECT')
  AND d.datname <> pg_catalog.current_database();
