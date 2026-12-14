\set ON_ERROR_STOP on
-- =============================================================================
-- HRDB - rollback of migration 0013 (Q-15: a user who owns contacts cannot be deactivated).
--   psql -X -w -U postgres -d <db> --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/rollback/20261214_0013_deactivation_requires_handover.down.sql
-- Only with approval. 0013 is the latest migration, so it is the first one to roll back; the 0012
-- rollback refuses while 0013 is applied.
--
-- WARNING: rolling back lets a plain deactivation leave contacts with an inactive owner again at the
-- database level (a backend that knows Q-15 still refuses owners with visible contacts, but cannot
-- count deleted ones without contacts_owned_counts). Stop the backend first and restart it after.
-- REMOVES exactly what 0013 added (one trigger, two functions). No data changes.
-- =============================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $pre$
BEGIN
  IF statement_timestamp() = transaction_timestamp() THEN
    RAISE EXCEPTION 'run this rollback inside one transaction: psql --single-transaction';
  END IF;
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'run as postgres, not %', current_user;
  END IF;
  IF pg_catalog.to_regprocedure('public.users_deactivate_owns_no_contacts()') IS NULL
     OR pg_catalog.to_regprocedure('public.contacts_owned_counts(uuid)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.users'::regclass AND tgname = 'trg_users_deactivate_owns_no_contacts') THEN
    RAISE EXCEPTION 'migration 0013 is not (wholly) applied; nothing to roll back';
  END IF;
END
$pre$;

DROP TRIGGER trg_users_deactivate_owns_no_contacts ON public.users;
DROP FUNCTION public.users_deactivate_owns_no_contacts();
DROP FUNCTION public.contacts_owned_counts(uuid);

DO $post$
BEGIN
  IF pg_catalog.to_regprocedure('public.users_deactivate_owns_no_contacts()') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.contacts_owned_counts(uuid)') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.users'::regclass AND tgname = 'trg_users_deactivate_owns_no_contacts') THEN
    RAISE EXCEPTION 'rollback of 0013: something 0013 added is still present';
  END IF;
  RAISE NOTICE 'rollback of 0013 complete';
END
$post$;
