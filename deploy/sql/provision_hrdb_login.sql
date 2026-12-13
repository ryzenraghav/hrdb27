\set ON_ERROR_STOP on
-- =============================================================================
-- HRDB (Stage 8): create the sign-in role hrdb_login, BEFORE migration 0011.
-- Run once, as postgres, on the target database's cluster, only with approval:
--   psql -X -w -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 -f deploy/sql/provision_hrdb_login.sql
-- Then set its password interactively (never on a command line, in a file or in this script):
--   psql -X -w -U postgres -d hrdb27 -c "\password hrdb_login"
-- and add the matching line to the backend host's password file (mode 0600):
--   <db host>:<port>:hrdb27:hrdb_login:<password>
--
-- The role gets NO privileges here. Migration 0011 grants exactly: USAGE on schema hrdb_auth,
-- EXECUTE on hrdb_auth.login_google(...) and hrdb_auth.record_sign_in_denied(text, text).
-- Undo (only before 0011 is applied): DROP ROLE hrdb_login;
-- =============================================================================

DO $pre$
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'run as postgres, not %', current_user;
  END IF;
  IF statement_timestamp() = transaction_timestamp() THEN
    RAISE EXCEPTION 'run inside one transaction: psql --single-transaction';
  END IF;
  IF current_database() <> 'hrdb27' THEN
    RAISE EXCEPTION 'connected to %, expected hrdb27; nothing was changed', current_database();
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'hrdb_login') THEN
    RAISE EXCEPTION 'hrdb_login exists already; nothing was changed';
  END IF;
END
$pre$;

-- LOGIN without a password (sign-in impossible until \password is run), no extra power, few connections.
CREATE ROLE hrdb_login LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT NOREPLICATION CONNECTION LIMIT 5;
COMMENT ON ROLE hrdb_login IS 'HRDB: sign-in only (migration 0011 grants login_google and record_sign_in_denied). Used by the backend''s small login pool.';

DO $post$
DECLARE r record;
BEGIN
  SELECT * INTO r FROM pg_catalog.pg_roles WHERE rolname = 'hrdb_login';
  IF r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls OR r.rolreplication OR NOT r.rolcanlogin OR r.rolinherit
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid OR m.roleid = r.oid) THEN
    RAISE EXCEPTION 'post-check: hrdb_login is not a plain login role';
  END IF;
  RAISE NOTICE 'hrdb_login created (no password yet, no privileges until 0011)';
END
$post$;
