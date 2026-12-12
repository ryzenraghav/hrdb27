-- =============================================================================
-- HRDB live database (hrdb27) - ROLLBACK of migration 0007.
-- Removes the two-active-admins constraint triggers and their function. No data changes.
-- Afterwards the rule is enforced only by the backend (users.service.ts), not by the database.
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/rollback/20261212_0007_two_active_admins.down.sql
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
  IF pg_catalog.to_regprocedure('public.enforce_two_active_admins()') IS NULL THEN
    RAISE EXCEPTION 'migration 0007 is not applied';
  END IF;
END
$guard$;

DROP TRIGGER trg_users_two_active_admins_ins ON public.users;
DROP TRIGGER trg_users_two_active_admins_upd ON public.users;
DROP TRIGGER trg_users_two_active_admins_del ON public.users;
DROP FUNCTION public.enforce_two_active_admins();

DO $post$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgname LIKE 'trg_users_two_active_admins%')
     OR pg_catalog.to_regprocedure('public.enforce_two_active_admins()') IS NOT NULL THEN
    RAISE EXCEPTION 'post-check: 0007 objects remain';
  END IF;
  RAISE NOTICE 'rollback 0007: two-active-admins triggers removed; post-checks passed';
END
$post$;
