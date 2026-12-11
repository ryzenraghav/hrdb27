-- =============================================================================
-- HRDB live database (hrdb27) - ROLLBACK of migration 0006.
-- Removes the deactivation trigger and its function. Sessions already revoked stay revoked
-- (nothing is un-revoked). Afterwards an inactive user's session is again refused and revoked
-- only when next used (hrdb_auth.resolve_session, unchanged).
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/rollback/20261211_0006_revoke_sessions_on_deactivation.down.sql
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
  IF pg_catalog.to_regprocedure('hrdb_auth.revoke_sessions_on_deactivation()') IS NULL THEN
    RAISE EXCEPTION 'migration 0006 is not applied';
  END IF;
END
$guard$;

DROP TRIGGER trg_users_revoke_sessions_on_deactivation ON public.users;
DROP FUNCTION hrdb_auth.revoke_sessions_on_deactivation();

DO $post$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgname = 'trg_users_revoke_sessions_on_deactivation')
     OR pg_catalog.to_regprocedure('hrdb_auth.revoke_sessions_on_deactivation()') IS NOT NULL THEN
    RAISE EXCEPTION 'post-check: 0006 objects remain';
  END IF;
  RAISE NOTICE 'rollback 0006: deactivation trigger removed; post-checks passed';
END
$post$;
