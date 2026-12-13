\set ON_ERROR_STOP on
-- =============================================================================
-- HRDB - rollback of migration 0010 (concurrency and ownership guards).
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/rollback/20261213_0010_concurrency_and_ownership_guards.down.sql
-- Only with approval. Roll back 0011 first if it is applied (this file refuses otherwise).
--
-- REFUSES (and changes nothing) when:
--   - any upload records an import_fingerprint (an import was committed under 0010), unless
--     -v allow_fingerprint_drop=yes: without the fingerprint a retried import key can no longer be
--     told apart from a different file (the 0009 behaviour). Dropping it is a decision.
-- REMOVES exactly what 0010 added: the three triggers, the three functions, the column and its
-- three constraints, and hrdb_app's INSERT on that column. Contacts a handover moved stay where
-- they are (that is data, not schema).
-- Stop the Stage 6 backend first: its import commit writes uploads.import_fingerprint.
-- =============================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

\if :{?allow_fingerprint_drop}
SELECT set_config('hrdb.rollback_allow_fingerprint_drop', :'allow_fingerprint_drop', true);
\else
SELECT set_config('hrdb.rollback_allow_fingerprint_drop', 'no', true);
\endif

DO $guard$
BEGIN
  IF statement_timestamp() = transaction_timestamp() THEN
    RAISE EXCEPTION 'run this rollback inside one transaction: psql --single-transaction';
  END IF;
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'run as postgres, not %', current_user;
  END IF;
  IF pg_catalog.to_regprocedure('public.users_admin_actor_guard()') IS NULL
     OR pg_catalog.to_regprocedure('public.contacts_owner_active_guard()') IS NULL
     OR pg_catalog.to_regprocedure('public.contacts_handover_deleted(uuid, uuid)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                     WHERE attrelid = 'public.uploads'::regclass AND attname = 'import_fingerprint' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'migration 0010 is not (wholly) applied; nothing to roll back';
  END IF;
  -- Stage 7: 0011 builds on 0010 (its pre-check requires 0010's objects).
  IF pg_catalog.to_regprocedure('hrdb_auth.begin_request(bytea)') IS NOT NULL
     OR pg_catalog.to_regclass('hrdb_auth.identity_key') IS NOT NULL
     OR pg_catalog.to_regclass('hrdb_auth.rate_limit_hits') IS NOT NULL THEN
    RAISE EXCEPTION 'rollback of 0010 refused: migration 0011 is applied and depends on 0010; roll back 0011 first (db/rollback/20261213_0011_identity_and_integrity_hardening.down.sql); nothing was changed';
  END IF;
  LOCK TABLE public.users, public.contacts, public.uploads IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.uploads x WHERE x.import_fingerprint IS NOT NULL)
     AND pg_catalog.current_setting('hrdb.rollback_allow_fingerprint_drop', true) IS DISTINCT FROM 'yes' THEN
    RAISE EXCEPTION '% committed import(s) record a fingerprint; re-run with -v allow_fingerprint_drop=yes once that is approved; nothing was changed',
      (SELECT count(*) FROM public.uploads x WHERE x.import_fingerprint IS NOT NULL);
  END IF;
END
$guard$;

REVOKE INSERT (import_fingerprint) ON public.uploads FROM hrdb_app;
ALTER TABLE public.uploads
  DROP CONSTRAINT uploads_import_fingerprint_required,
  DROP CONSTRAINT uploads_import_fingerprint_needs_key,
  DROP COLUMN import_fingerprint;

DROP TRIGGER trg_contacts_owner_active ON public.contacts;
DROP TRIGGER trg_users_admin_actor_upd ON public.users;
DROP TRIGGER trg_users_admin_actor_ins ON public.users;
DROP FUNCTION public.contacts_handover_deleted(uuid, uuid);
DROP FUNCTION public.contacts_owner_active_guard();
DROP FUNCTION public.users_admin_actor_guard();

DO $post$
BEGIN
  IF pg_catalog.to_regprocedure('public.users_admin_actor_guard()') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.contacts_owner_active_guard()') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.contacts_handover_deleted(uuid, uuid)') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
                 WHERE tgname IN ('trg_users_admin_actor_ins', 'trg_users_admin_actor_upd', 'trg_contacts_owner_active'))
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                 WHERE attrelid = 'public.uploads'::regclass AND attname = 'import_fingerprint' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'post-check: 0010 objects remain';
  END IF;
  RAISE NOTICE 'rollback of 0010: done; post-checks passed';
END
$post$;
