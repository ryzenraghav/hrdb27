\set ON_ERROR_STOP on
-- =============================================================================
-- HRDB live database (hrdb27) - migration 0010
-- Concurrency and ownership guards (Stage 6: fixes for Stage 5 findings F-04, F-07 and F-08).
--
-- STATUS: written for review. NOT APPLIED to hrdb27.
-- Apply (as postgres), only after 0009, a backup and explicit approval:
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/migrations/20261213_0010_concurrency_and_ownership_guards.sql
-- Roll back: db/rollback/20261213_0010_concurrency_and_ownership_guards.down.sql
-- Tests:     tests/db/stage6/run_stage6_test.sh (throwaway clusters only)
--
-- 1. ADMIN CHANGES NEED A STILL-ACTIVE ADMIN (F-04)
--    Two admins could replace each other at the same moment: each transaction locked only the
--    rows it changed, both committed, and 0007's count (two active admins) was still satisfied.
--    New BEFORE triggers on users, for a change that makes someone an admin or changes an admin's
--    role or is_active, while an application identity (app.user_id) is set: they lock the ACTING
--    user's row (FOR SHARE) and refuse (SQLSTATE 42501) unless that user is, at that moment, an
--    active admin. A concurrent transaction that has just deactivated the actor holds that row,
--    so the check waits for it and then sees the actor inactive. Work without an application
--    identity (the seed, maintenance as postgres) is unaffected; 0007 still applies to it.
-- 2. NO CONTACT IS GIVEN TO AN INACTIVE OWNER (F-07)
--    New AFTER INSERT / UPDATE OF owner_id trigger on contacts: with an application identity, the
--    new owner's row is locked (FOR SHARE) and must be active (SQLSTATE HRD06). 0005's guard
--    already requires an active owner, but it reads the owner without a lock, so a contact could
--    be created for someone a concurrent handover was deactivating. With this lock the insert
--    waits for the handover and is then refused.
--    New function contacts_handover_deleted(from, to): an admin's handover also moves the
--    person's SOFT-DELETED contacts (hidden by RLS), so a later restore goes to the new owner,
--    not to a deactivated one. Their history is kept (the existing history trigger records the
--    reassignment).
-- 3. IMPORT KEYS ARE BOUND TO THE FILE (F-08)
--    uploads.import_fingerprint: the SHA-256 (hex) the server computes over the recipient and the
--    exact CSV text. Required for every new row with an import_key (CHECK ... NOT VALID: rows
--    written before 0010 keep NULL and can never count as a replay). The backend treats the same
--    key with the same fingerprint (and uploader) as a replay, anything else as a conflict.
--
-- PRE-CHECKS: one transaction; postgres; 0009 applied; 0010 not applied.
-- NOT CHANGED: existing data, policies, grants (apart from INSERT on the new column), and every
-- existing function and trigger. Rollback order is 0010 first; the 0009, 0008 and 0007
-- rollbacks refuse while 0010 is applied.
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
  IF pg_catalog.to_regclass('public.audit_log') IS NULL
     OR pg_catalog.to_regprocedure('public.contact_soft_delete(uuid, integer, text)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                     WHERE attrelid = 'public.uploads'::regclass AND attname = 'import_key' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'migration 0009 must be applied first';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
              WHERE attrelid = 'public.uploads'::regclass AND attname = 'import_fingerprint' AND NOT attisdropped)
     OR pg_catalog.to_regprocedure('public.users_admin_actor_guard()') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.contacts_owner_active_guard()') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.contacts_handover_deleted(uuid, uuid)') IS NOT NULL THEN
    RAISE EXCEPTION 'migration 0010 is applied already (or partly)';
  END IF;
END
$pre$;

-- =============================================================================
-- 1. Admin changes need a still-active admin
-- =============================================================================
CREATE FUNCTION public.users_admin_actor_guard()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_actor uuid := public.current_app_user_id();
BEGIN
  -- No application identity: the seed or maintenance. 0007's count still applies at COMMIT.
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;
  -- Lock the actor's row and re-read it. If a concurrent transaction is changing it (for example
  -- deactivating this admin), this waits for that transaction, then sees its result. (No shortcut
  -- through current_app_user_role(): inside a trigger it may read a newer snapshot than the
  -- statement's RLS check, which is exactly the window this closes.)
  PERFORM 1 FROM public.users u
   WHERE u.id = v_actor AND u.role = 'admin'::public.user_role AND u.is_active
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'HRDB admin rule: only an active admin can change who the admins are' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$fn$;

COMMENT ON FUNCTION public.users_admin_actor_guard() IS
  'HRDB migration 0010: a change to who the admins are needs an acting user who is, under a row lock, still an active admin.';

CREATE TRIGGER trg_users_admin_actor_ins
  BEFORE INSERT ON public.users
  FOR EACH ROW
  WHEN (NEW.role = 'admin'::public.user_role)
  EXECUTE FUNCTION public.users_admin_actor_guard();

CREATE TRIGGER trg_users_admin_actor_upd
  BEFORE UPDATE OF role, is_active ON public.users
  FOR EACH ROW
  WHEN ((OLD.role = 'admin'::public.user_role OR NEW.role = 'admin'::public.user_role)
        AND (OLD.role IS DISTINCT FROM NEW.role OR OLD.is_active IS DISTINCT FROM NEW.is_active))
  EXECUTE FUNCTION public.users_admin_actor_guard();

-- =============================================================================
-- 2. No contact is given to an inactive owner; handover moves deleted contacts too
-- =============================================================================
CREATE FUNCTION public.contacts_owner_active_guard()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF public.current_app_user_id() IS NULL THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.owner_id IS NOT DISTINCT FROM OLD.owner_id THEN
    RETURN NULL;
  END IF;
  -- Waits for a transaction that is changing the owner (a handover deactivating them), then
  -- re-reads the row.
  PERFORM 1 FROM public.users u WHERE u.id = NEW.owner_id AND u.is_active FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'contacts: the owner is not an active user' USING ERRCODE = 'HRD06';
  END IF;
  RETURN NULL;
END
$fn$;

COMMENT ON FUNCTION public.contacts_owner_active_guard() IS
  'HRDB migration 0010: a contact is created for, or reassigned to, only an owner who is active under a row lock.';

-- AFTER, so that 0005's write guard and RLS refuse first with their own errors; this one only
-- adds the locked re-check.
CREATE TRIGGER trg_contacts_owner_active
  AFTER INSERT OR UPDATE OF owner_id ON public.contacts
  FOR EACH ROW
  EXECUTE FUNCTION public.contacts_owner_active_guard();

CREATE FUNCTION public.contacts_handover_deleted(p_from uuid, p_to uuid)
  RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_count integer;
BEGIN
  IF public.current_app_user_role() IS DISTINCT FROM 'admin'::public.user_role THEN
    RAISE EXCEPTION 'contacts: only an admin can hand over contacts' USING ERRCODE = '42501';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_from = p_to THEN
    RAISE EXCEPTION 'contacts: a handover needs two different people' USING ERRCODE = '22023';
  END IF;
  -- Lock in id order (the order every transfer locks in), then move. The existing triggers apply:
  -- 0005's write guard (the new owner must be an active member or ED), the version bump, the
  -- history row and trg_contacts_owner_active.
  PERFORM 1 FROM public.contacts c
   WHERE c.owner_id = p_from AND c.deleted_at IS NOT NULL
   ORDER BY c.id
   FOR UPDATE;
  UPDATE public.contacts c SET owner_id = p_to
   WHERE c.owner_id = p_from AND c.deleted_at IS NOT NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END
$fn$;

COMMENT ON FUNCTION public.contacts_handover_deleted(uuid, uuid) IS
  'HRDB migration 0010: an admin''s handover also moves the person''s soft-deleted contacts, so none is left with a deactivated owner.';

REVOKE ALL ON FUNCTION public.users_admin_actor_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.contacts_owner_active_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.contacts_handover_deleted(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.contacts_handover_deleted(uuid, uuid) TO hrdb_app;

-- =============================================================================
-- 3. Import keys are bound to the file
-- =============================================================================
ALTER TABLE public.uploads
  ADD COLUMN import_fingerprint text
    CONSTRAINT uploads_import_fingerprint_format CHECK (import_fingerprint ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT uploads_import_fingerprint_needs_key CHECK (import_fingerprint IS NULL OR import_key IS NOT NULL);
-- NOT VALID: enforced for every new or changed row; rows from before 0010 keep a NULL fingerprint.
ALTER TABLE public.uploads
  ADD CONSTRAINT uploads_import_fingerprint_required CHECK (import_key IS NULL OR import_fingerprint IS NOT NULL) NOT VALID;
COMMENT ON COLUMN public.uploads.import_fingerprint IS
  'HRDB migration 0010: SHA-256 (hex) of the recipient and the exact CSV text, computed by the server; a retry with the same import_key must match it.';
GRANT INSERT (import_fingerprint) ON public.uploads TO hrdb_app;

-- =============================================================================
-- Post-checks
-- =============================================================================
DO $post$
DECLARE
  v_fn regprocedure;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY['public.users_admin_actor_guard()'::regprocedure,
                              'public.contacts_owner_active_guard()'::regprocedure,
                              'public.contacts_handover_deleted(uuid, uuid)'::regprocedure] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
                WHERE p.oid = v_fn
                  AND (NOT p.prosecdef OR p.proowner <> 'postgres'::regrole
                       OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
                       OR p.proacl IS NULL
                       OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0))) THEN
      RAISE EXCEPTION 'post-check: % is not locked down', v_fn;
    END IF;
  END LOOP;
  IF pg_catalog.has_function_privilege('hrdb_app', 'public.users_admin_actor_guard()', 'EXECUTE')
     OR pg_catalog.has_function_privilege('hrdb_app', 'public.contacts_owner_active_guard()', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('hrdb_app', 'public.contacts_handover_deleted(uuid, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'post-check: hrdb_app EXECUTE privileges are not as intended';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_trigger t
       WHERE NOT t.tgisinternal AND t.tgenabled = 'O'
         AND t.tgname IN ('trg_users_admin_actor_ins', 'trg_users_admin_actor_upd', 'trg_contacts_owner_active')) <> 3 THEN
    RAISE EXCEPTION 'post-check: expected the 3 enabled 0010 triggers';
  END IF;
  IF NOT pg_catalog.has_column_privilege('hrdb_app', 'public.uploads', 'import_fingerprint', 'INSERT')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.uploads', 'import_fingerprint', 'UPDATE') THEN
    RAISE EXCEPTION 'post-check: hrdb_app must be able to insert, and not update, uploads.import_fingerprint';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_constraint
       WHERE conrelid = 'public.uploads'::regclass
         AND conname IN ('uploads_import_fingerprint_format', 'uploads_import_fingerprint_needs_key',
                         'uploads_import_fingerprint_required')) <> 3 THEN
    RAISE EXCEPTION 'post-check: expected the 3 uploads fingerprint constraints';
  END IF;
  RAISE NOTICE 'migration 0010: admin-actor, owner-active and import-fingerprint guards in place; post-checks passed';
END
$post$;
