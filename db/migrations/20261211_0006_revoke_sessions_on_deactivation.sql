-- =============================================================================
-- HRDB live database (hrdb27) - migration 0006
-- Deactivating a user ends their sessions at once (decision C8, 2026-12-11).
--
-- STATUS: written for review. NOT APPLIED to hrdb27.
-- Apply (as postgres), only after a backup and explicit approval:
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/migrations/20261211_0006_revoke_sessions_on_deactivation.sql
-- Roll back: db/rollback/20261211_0006_revoke_sessions_on_deactivation.down.sql
-- Tests:     tests/db/session_revocation_0006_test.sql (throwaway database only)
--
-- PROBLEM: hrdb_auth.resolve_session refuses an inactive user's session and revokes it, but only
-- when that session is next used. A user deactivated and reactivated before their next request
-- would find their old sessions valid again. hrdb_app cannot revoke another user's sessions (it
-- has no privileges on hrdb_auth.sessions, by design).
--
-- FIX: an AFTER UPDATE OF is_active trigger on public.users. When is_active goes from true to
-- anything else, every active session of that user is revoked in the same transaction, with the
-- existing reason 'user_inactive'. It does not matter who deactivates (an admin through the
-- backend, or postgres directly). Revoked sessions are never un-revoked, so reactivation needs
-- a new sign-in. If the deactivating transaction rolls back, so does the revocation.
--
-- NEW OBJECTS:
--   hrdb_auth.revoke_sessions_on_deactivation()  trigger function; SECURITY DEFINER (hrdb_app has
--       no rights on hrdb_auth.sessions); owner postgres; search_path pg_catalog, pg_temp; all
--       names schema-qualified; PUBLIC's EXECUTE revoked (so it cannot be attached to a temporary
--       table by hrdb_app).
--   Trigger trg_users_revoke_sessions_on_deactivation on public.users.
-- NOT CHANGED: tables, constraints (revoked_reason 'user_inactive' is already allowed), policies,
-- grants, the existing functions and triggers.
-- =============================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $guard$
BEGIN
  IF statement_timestamp() = transaction_timestamp() THEN
    RAISE EXCEPTION 'run this migration inside one transaction: psql --single-transaction';
  END IF;
END
$guard$;

DO $pre$
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'run as postgres, not %', current_user;
  END IF;
  IF pg_catalog.to_regclass('hrdb_auth.sessions') IS NULL
     OR pg_catalog.to_regprocedure('hrdb_auth.resolve_session(bytea)') IS NULL THEN
    RAISE EXCEPTION 'migration 0003 (hrdb_auth) must be applied first';
  END IF;
  IF pg_catalog.to_regprocedure('hrdb_auth.revoke_sessions_on_deactivation()') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgname = 'trg_users_revoke_sessions_on_deactivation') THEN
    RAISE EXCEPTION 'migration 0006 is applied already';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
                  WHERE conrelid = 'hrdb_auth.sessions'::regclass AND conname = 'sessions_revoked_reason_known'
                    AND pg_catalog.pg_get_constraintdef(oid) LIKE '%''user_inactive''%') THEN
    RAISE EXCEPTION 'expected revoked_reason ''user_inactive'' to be allowed (migration 0003)';
  END IF;
END
$pre$;

CREATE FUNCTION hrdb_auth.revoke_sessions_on_deactivation()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  UPDATE hrdb_auth.sessions s
     SET revoked_at = pg_catalog.now(), revoked_reason = 'user_inactive'
   WHERE s.user_id = NEW.id
     AND s.revoked_at IS NULL;
  RETURN NULL;
END
$fn$;

REVOKE ALL ON FUNCTION hrdb_auth.revoke_sessions_on_deactivation() FROM PUBLIC;

COMMENT ON FUNCTION hrdb_auth.revoke_sessions_on_deactivation() IS
  'HRDB migration 0006: revokes every active session of a user whose is_active changes from true.';

CREATE TRIGGER trg_users_revoke_sessions_on_deactivation
  AFTER UPDATE OF is_active ON public.users
  FOR EACH ROW
  WHEN (OLD.is_active IS TRUE AND NEW.is_active IS NOT TRUE)
  EXECUTE FUNCTION hrdb_auth.revoke_sessions_on_deactivation();

DO $post$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = 'hrdb_auth.revoke_sessions_on_deactivation()'::regprocedure
       AND (NOT p.prosecdef OR p.proowner <> 'postgres'::regrole
            OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
            OR p.proacl IS NULL
            OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 OR a.grantee = 'hrdb_app'::regrole))) THEN
    RAISE EXCEPTION 'post-check: revoke_sessions_on_deactivation is not locked down';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgname = 'trg_users_revoke_sessions_on_deactivation'
                  AND tgrelid = 'public.users'::regclass AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'post-check: trigger missing or disabled';
  END IF;
  IF pg_catalog.has_table_privilege('hrdb_app', 'hrdb_auth.sessions', 'SELECT, INSERT, UPDATE, DELETE') THEN
    RAISE EXCEPTION 'post-check: hrdb_app must have no privileges on hrdb_auth.sessions';
  END IF;
  RAISE NOTICE 'migration 0006: sessions are revoked when a user is deactivated; post-checks passed';
END
$post$;
