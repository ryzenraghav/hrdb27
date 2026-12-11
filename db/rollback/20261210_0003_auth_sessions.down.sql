-- =============================================================================
-- HRDB live database (hrdb27) - ROLLBACK of migration 0003 (server-side sessions).
--
-- Run as postgres, in one transaction:
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/rollback/20261210_0003_auth_sessions.down.sql
--
-- EFFECT
--   Drops the five hrdb_auth functions, hrdb_auth.sessions and the hrdb_auth schema.
--   Every signed-in user is signed out (their sessions no longer exist). Deploy a backend
--   without B3 first, or it will fail every sign-in and every authenticated request.
--
-- NOT UNDONE
--   public.users.google_sub values written by first sign-ins stay. They are harmless without
--   the functions (nothing else reads them) and are needed again if 0003 is re-applied. To clear
--   them as well, an admin would run a separate, reviewed UPDATE.
--
-- No CASCADE is used: if anything unexpected depends on these objects, the drop fails and the
-- whole rollback is undone instead of silently removing more than intended.
-- =============================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $guard$
BEGIN
  IF statement_timestamp() = transaction_timestamp() THEN
    RAISE EXCEPTION 'run this rollback inside one transaction: psql --single-transaction';
  END IF;
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'run as postgres, not %', current_user;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'hrdb_auth') THEN
    RAISE EXCEPTION 'schema hrdb_auth does not exist: migration 0003 is not applied';
  END IF;
  -- Only the objects 0003 created may be present; anything else means drift - stop.
  IF (SELECT count(*) FROM pg_catalog.pg_class WHERE relnamespace = 'hrdb_auth'::regnamespace
        AND relkind IN ('r', 'v', 'm', 'p', 'f')) <> 1
     OR (SELECT count(*) FROM pg_catalog.pg_proc WHERE pronamespace = 'hrdb_auth'::regnamespace) <> 5 THEN
    RAISE EXCEPTION 'hrdb_auth contains objects not created by migration 0003; inspect before rolling back';
  END IF;
  RAISE NOTICE 'rollback 0003: % session row(s) will be deleted (all users signed out)',
    (SELECT count(*) FROM hrdb_auth.sessions);
END
$guard$;

DROP FUNCTION hrdb_auth.cleanup_sessions();
DROP FUNCTION hrdb_auth.revoke_my_sessions();
DROP FUNCTION hrdb_auth.revoke_session(bytea);
DROP FUNCTION hrdb_auth.resolve_session(bytea);
DROP FUNCTION hrdb_auth.login_google(text, text, bytea, interval, interval, text, inet);
DROP TABLE hrdb_auth.sessions;          -- also drops its indexes, constraints and foreign key
DROP SCHEMA hrdb_auth;                  -- RESTRICT (default): fails if anything else is left in it

DO $post$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'hrdb_auth') THEN
    RAISE EXCEPTION 'post-check: schema hrdb_auth still exists';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_policies WHERE schemaname = 'public') <> 6
     OR (SELECT count(*) FROM pg_catalog.pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r') <> 6 THEN
    RAISE EXCEPTION 'post-check: public tables or policies changed';
  END IF;
  RAISE NOTICE 'rollback 0003: hrdb_auth removed; public schema unchanged';
END
$post$;
