\set ON_ERROR_STOP on
-- =============================================================================
-- HRDB live database (hrdb27) - ROLLBACK of migration 0008 (contact integrity)
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/rollback/20261213_0008_contact_integrity.down.sql
-- Removes exactly what 0008 added: the CHECK contacts_phone_canonical, the column
-- contacts.version (its values are lost; they mean nothing without 0008), and the two triggers
-- and their functions. Contact data is not otherwise changed: phones stay canonical.
-- The backend from Stage 3 reads contacts.version, so stop it (or deploy the earlier backend)
-- before rolling back.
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
    RAISE EXCEPTION 'rollback of 0008 refused: migration 0010 is applied and depends on 0008; roll back 0010 first (db/rollback/20261213_0010_concurrency_and_ownership_guards.down.sql); nothing was changed';
  END IF;
  IF
     pg_catalog.to_regclass('public.audit_log') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.contact_soft_delete(uuid, integer, text)') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.contact_restore(uuid)') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                 WHERE attrelid = 'public.contacts'::regclass AND attname = 'deleted_at' AND NOT attisdropped)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                 WHERE attrelid = 'public.uploads'::regclass AND attname = 'import_key' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'rollback of 0008 refused: migration 0009 is applied and depends on 0008; roll back 0009 first (db/rollback/20261213_0009_audit_and_contact_lifecycle.down.sql); nothing was changed';
  END IF;
  IF pg_catalog.to_regprocedure('public.contacts_blacklist_guard()') IS NULL
     OR pg_catalog.to_regprocedure('public.contacts_bump_version()') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                     WHERE attrelid = 'public.contacts'::regclass AND attname = 'version' AND NOT attisdropped)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'contacts_phone_canonical') THEN
    RAISE EXCEPTION 'migration 0008 is not (wholly) applied; nothing to roll back';
  END IF;
END
$guard$;

LOCK TABLE public.contacts IN ACCESS EXCLUSIVE MODE;

DROP TRIGGER trg_contacts_version ON public.contacts;
DROP FUNCTION public.contacts_bump_version();
ALTER TABLE public.contacts DROP COLUMN version;

DROP TRIGGER trg_contacts_blacklist_guard ON public.contacts;
DROP FUNCTION public.contacts_blacklist_guard();

ALTER TABLE public.contacts DROP CONSTRAINT contacts_phone_canonical;

DO $post$
BEGIN
  IF pg_catalog.to_regprocedure('public.contacts_blacklist_guard()') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.contacts_bump_version()') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                 WHERE attrelid = 'public.contacts'::regclass AND attname = 'version' AND NOT attisdropped)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'contacts_phone_canonical')
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgname IN ('trg_contacts_blacklist_guard', 'trg_contacts_version')) THEN
    RAISE EXCEPTION 'post-check: 0008 objects remain';
  END IF;
  RAISE NOTICE 'rollback of 0008: done';
END
$post$;
