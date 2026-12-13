\set ON_ERROR_STOP on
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
  -- Rollback order (Stage 6): refuse while a later migration that depends on this one is applied,
  -- naming the rollback to run first. Checked before anything changes, so a refusal changes nothing.
  IF
     pg_catalog.to_regprocedure('public.users_admin_actor_guard()') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.contacts_owner_active_guard()') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.contacts_handover_deleted(uuid, uuid)') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                 WHERE attrelid = 'public.uploads'::regclass AND attname = 'import_fingerprint' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'rollback of 0007 refused: migration 0010 is applied and depends on 0007; roll back 0010 first (db/rollback/20261213_0010_concurrency_and_ownership_guards.down.sql); nothing was changed';
  END IF;
  IF
     pg_catalog.to_regclass('public.audit_log') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.contact_soft_delete(uuid, integer, text)') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.contact_restore(uuid)') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                 WHERE attrelid = 'public.contacts'::regclass AND attname = 'deleted_at' AND NOT attisdropped)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                 WHERE attrelid = 'public.uploads'::regclass AND attname = 'import_key' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'rollback of 0007 refused: migration 0009 is applied and depends on 0007; roll back 0009 first (db/rollback/20261213_0009_audit_and_contact_lifecycle.down.sql); nothing was changed';
  END IF;
  IF
     pg_catalog.to_regprocedure('public.contacts_blacklist_guard()') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.contacts_bump_version()') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                 WHERE attrelid = 'public.contacts'::regclass AND attname = 'version' AND NOT attisdropped)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'contacts_phone_canonical') THEN
    RAISE EXCEPTION 'rollback of 0007 refused: migration 0008 is applied and depends on 0007; roll back 0008 first (db/rollback/20261213_0008_contact_integrity.down.sql); nothing was changed';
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
