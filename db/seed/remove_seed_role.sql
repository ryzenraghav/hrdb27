-- Remove the temporary seed role hrdb_seed and every privilege it was given.
-- Run by the database OWNER as the cluster superuser straight after the seed (successful or not).
-- Proposal only: NOT run on live hrdb27. Plan: db/plans/20261212_initial_user_seed.md.
--
--   psql -X -w -h <host> -p <port> -U <superuser> -d <database> \
--        -v confirm_target=<database>@<port> -v confirm_sysid=<system identifier> -f db/seed/remove_seed_role.sql
--
-- Race-safe order:
--   1. Its own transaction, COMMITTED: ALTER ROLE hrdb_seed NOLOGIN. From then on no new session
--      can start (sign-in checks rolcanlogin), whatever happens next.
--   2. Refuse if any hrdb_seed session is still open (anywhere in the cluster). The role stays
--      NOLOGIN, which is safe. End the session (the seed's own psql normally has already exited),
--      for example: SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'hrdb_seed';
--      then run this script again.
--   3. One transaction: refuse if it owns anything, revoke every grant, DROP OWNED (this database),
--      DROP ROLE (fails if anything remains in any other database), verify it is gone.
-- Afterwards also delete the hrdb_seed line from the password file (pgpass.conf); the plan gives
-- the command, which honours PGPASSFILE.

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

SET search_path = pg_catalog, pg_temp;

SELECT (pg_catalog.inet_server_port() IS NOT NULL
        AND :'confirm_target' = pg_catalog.format('%s@%s', pg_catalog.current_database(), pg_catalog.inet_server_port())
        AND :'confirm_sysid' = (SELECT s.system_identifier::text FROM pg_catalog.pg_control_system() s)) AS seedrole_target_ok,
       EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'hrdb_seed') AS seedrole_exists
\gset
\if :seedrole_target_ok
\else
  DO $r$ BEGIN RAISE EXCEPTION 'SEEDROLE|REFUSED|give -v confirm_target=<database>@<port> and -v confirm_sysid=<system identifier> naming this exact server'; END $r$;
\endif
\if :seedrole_exists
\else
  DO $r$ BEGIN RAISE EXCEPTION 'SEEDROLE|NOTHING TO DO|role hrdb_seed does not exist'; END $r$;
\endif

-- 1. No new sign-in, committed before anything else.
BEGIN;
ALTER ROLE hrdb_seed NOLOGIN;
COMMIT;
\echo 'SEEDROLE|NOLOGIN|hrdb_seed can no longer start a session'

-- 2. No open session may remain.
DO $sessions$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM pg_catalog.pg_stat_activity WHERE usename = 'hrdb_seed';
  IF n > 0 THEN
    RAISE EXCEPTION 'SEEDROLE|REFUSED|hrdb_seed still has % open session(s); it is NOLOGIN now. End them, then run this again', n;
  END IF;
END
$sessions$;

-- 3. Take everything back and drop the role.
BEGIN;
DO $pre$
BEGIN
  -- It must own nothing anywhere in the cluster (its temporary objects vanish with its session).
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_shdepend d JOIN pg_catalog.pg_roles r ON r.oid = d.refobjid
             WHERE r.rolname = 'hrdb_seed' AND d.deptype = 'o') THEN
    RAISE EXCEPTION 'SEEDROLE|REFUSED|hrdb_seed owns objects; inspect them before removing the role';
  END IF;
END
$pre$;
REVOKE UPDATE (name) ON public.teams FROM hrdb_seed;
REVOKE INSERT (name, ed_id) ON public.teams FROM hrdb_seed;
REVOKE UPDATE (team_id) ON public.users FROM hrdb_seed;
REVOKE INSERT (name, email, role, team_id) ON public.users FROM hrdb_seed;
REVOKE SELECT, MAINTAIN ON public.users, public.teams FROM hrdb_seed;
REVOKE USAGE ON SCHEMA public FROM hrdb_seed;
-- Anything granted by hand in this database since then (none is expected), and default privileges.
DROP OWNED BY hrdb_seed;
-- DROP ROLE also removes any role memberships, and fails if a privilege or dependency remains in
-- any other database of the cluster.
DROP ROLE hrdb_seed;

DO $post$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'hrdb_seed') THEN
    RAISE EXCEPTION 'SEEDROLE|POST-CHECK FAILED|hrdb_seed still exists';
  END IF;
END
$post$;
COMMIT;

SELECT pg_catalog.format('SEEDROLE|REMOVED|hrdb_seed no longer exists on %s@%s',
                         pg_catalog.current_database(), pg_catalog.inet_server_port());
