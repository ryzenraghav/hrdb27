\set ON_ERROR_STOP on
-- =============================================================================
-- HRDB live database (hrdb27) - migration 0008
-- Contact integrity (Stage 3, audit defects D-1, D-2 and D-3).
--
-- STATUS: written for review. NOT APPLIED to hrdb27.
-- Apply (as postgres), only after 0007, a backup and explicit approval:
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/migrations/20261213_0008_contact_integrity.sql
-- The first line of this file also sets ON_ERROR_STOP, so a failed guard stops the script even if
-- the flag is forgotten (Stage 2 review, F-3).
-- Roll back: db/rollback/20261213_0008_contact_integrity.down.sql
-- Tests:     tests/db/contact_integrity/run_contact_integrity_test.sh (throwaway clusters only)
--
-- CHANGES (only public.contacts; nothing else is touched):
--   1. D-1, Q-7 (phone cleaning) and Q-44 (global uniqueness): CHECK contacts_phone_canonical.
--      contacts.phone must hold the canonical form: exactly 10 digits, the first not 0. The backend
--      turns what a user types into that form (backend/src/lib/phone.ts) before validation, the
--      duplicate check and storage. The existing unique index contacts_unique_phone (on the
--      phone's digits) then compares canonical numbers, so "+91 98765 43210", "098765 43210" and
--      "98765-43210" can no longer be stored as three contacts.
--   2. D-2, Q-3 (only an Admin sets or clears Blacklisted): trigger trg_contacts_blacklist_guard,
--      BEFORE INSERT OR UPDATE OF status, function public.contacts_blacklist_guard()
--      (SECURITY DEFINER, owner postgres, search_path pg_catalog, pg_temp, PUBLIC EXECUTE
--      revoked). Inserting a Blacklisted contact, or changing a status to or from Blacklisted, is
--      refused with SQLSTATE 42501 unless the acting HRDB user (app.user_id) is an active Admin.
--      Sessions with no HRDB user are allowed only for superusers (owner maintenance); hrdb_app
--      without a user is refused here as well as by RLS.
--   3. D-3 (lost updates): column contacts.version integer NOT NULL DEFAULT 1 (CHECK >= 1) and
--      trigger trg_contacts_version, BEFORE UPDATE, function public.contacts_bump_version()
--      (SECURITY INVOKER, search_path pg_catalog, pg_temp, PUBLIC EXECUTE revoked), which sets
--      version = OLD.version + 1 on every update. hrdb_app is given NO column privilege on
--      version: only the trigger changes it. The backend's PATCH requires the version the
--      client read and answers 409 version_conflict when it is no longer current.
--
-- PRE-CHECKS: one transaction; postgres; 0007 applied (the migration order); 0008 not applied;
-- and every existing contact already has a canonical phone. If any does not, the migration
-- refuses and changes nothing. It reports only counts, never a number. Existing contacts are
-- never rewritten or merged here: fixing them is a separate, reviewed decision.
-- NOT CHANGED: other tables, policies, grants, existing functions and triggers, existing data.
-- Adding a column with a constant default does not rewrite the table.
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
DECLARE
  v_total bigint;
  v_bad bigint;
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'run as postgres, not %', current_user;
  END IF;
  IF pg_catalog.to_regprocedure('public.enforce_two_active_admins()') IS NULL THEN
    RAISE EXCEPTION 'migration 0007 must be applied first';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
              WHERE attrelid = 'public.contacts'::regclass AND attname = 'version' AND NOT attisdropped)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'contacts_phone_canonical')
     OR pg_catalog.to_regprocedure('public.contacts_blacklist_guard()') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.contacts_bump_version()') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_trigger
                 WHERE tgname IN ('trg_contacts_blacklist_guard', 'trg_contacts_version')) THEN
    RAISE EXCEPTION 'migration 0008 is applied already (or partly)';
  END IF;
  LOCK TABLE public.contacts IN SHARE ROW EXCLUSIVE MODE;
  SELECT count(*), count(*) FILTER (WHERE c.phone::text !~ '^[1-9][0-9]{9}$')
    INTO v_total, v_bad FROM public.contacts c;
  IF v_bad > 0 THEN
    RAISE EXCEPTION '% of % contact(s) have a phone that is not in the canonical 10-digit form; nothing was changed', v_bad, v_total
      USING HINT = 'Review and correct those contacts first (a separate, approved change), then run this migration again.';
  END IF;
END
$pre$;

-- -----------------------------------------------------------------------------
-- 1. Canonical phone numbers (Q-7)
-- -----------------------------------------------------------------------------
ALTER TABLE public.contacts
  ADD CONSTRAINT contacts_phone_canonical CHECK (phone::text ~ '^[1-9][0-9]{9}$');

-- -----------------------------------------------------------------------------
-- 2. Blacklisted is set and cleared by Admins only (Q-3)
-- -----------------------------------------------------------------------------
CREATE FUNCTION public.contacts_blacklist_guard()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_role public.user_role;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'Blacklisted'::public.contact_status THEN
      RETURN NEW;
    END IF;
  ELSIF (NEW.status = 'Blacklisted'::public.contact_status) = (OLD.status = 'Blacklisted'::public.contact_status) THEN
    RETURN NEW; -- neither sets nor clears Blacklisted
  END IF;
  v_role := public.current_app_user_role();
  IF v_role = 'admin' THEN
    RETURN NEW;
  END IF;
  IF v_role IS NULL
     AND (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = session_user) THEN
    RETURN NEW; -- the database owner's maintenance, outside the application
  END IF;
  RAISE EXCEPTION 'contacts: only an admin can set or clear Blacklisted' USING ERRCODE = '42501';
END
$fn$;

REVOKE ALL ON FUNCTION public.contacts_blacklist_guard() FROM PUBLIC;
COMMENT ON FUNCTION public.contacts_blacklist_guard() IS
  'HRDB migration 0008: only an active admin may insert a Blacklisted contact or change a status to or from Blacklisted (Q-3).';

CREATE TRIGGER trg_contacts_blacklist_guard
  BEFORE INSERT OR UPDATE OF status ON public.contacts
  FOR EACH ROW
  EXECUTE FUNCTION public.contacts_blacklist_guard();

-- -----------------------------------------------------------------------------
-- 3. Row version for optimistic concurrency
-- -----------------------------------------------------------------------------
ALTER TABLE public.contacts
  ADD COLUMN version integer NOT NULL DEFAULT 1 CONSTRAINT contacts_version_positive CHECK (version >= 1);

CREATE FUNCTION public.contacts_bump_version()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY INVOKER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  NEW.version := OLD.version + 1;
  RETURN NEW;
END
$fn$;

REVOKE ALL ON FUNCTION public.contacts_bump_version() FROM PUBLIC;
COMMENT ON FUNCTION public.contacts_bump_version() IS
  'HRDB migration 0008: every update of a contact increments contacts.version (optimistic concurrency).';

CREATE TRIGGER trg_contacts_version
  BEFORE UPDATE ON public.contacts
  FOR EACH ROW
  EXECUTE FUNCTION public.contacts_bump_version();

-- -----------------------------------------------------------------------------
-- Post-checks
-- -----------------------------------------------------------------------------
DO $post$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
                  WHERE conrelid = 'public.contacts'::regclass AND conname = 'contacts_phone_canonical'
                    AND contype = 'c' AND convalidated) THEN
    RAISE EXCEPTION 'post-check: contacts_phone_canonical is missing or not validated';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
                   JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                  WHERE a.attrelid = 'public.contacts'::regclass AND a.attname = 'version'
                    AND a.atttypid = 'integer'::regtype AND a.attnotnull
                    AND pg_catalog.pg_get_expr(d.adbin, d.adrelid) = '1') THEN
    RAISE EXCEPTION 'post-check: contacts.version is not integer NOT NULL DEFAULT 1';
  END IF;
  IF pg_catalog.has_column_privilege('hrdb_app', 'public.contacts', 'version', 'INSERT')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.contacts', 'version', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('hrdb_app', 'public.contacts', 'version', 'SELECT') THEN
    RAISE EXCEPTION 'post-check: hrdb_app must read contacts.version and never write it';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid IN ('public.contacts_blacklist_guard()'::regprocedure, 'public.contacts_bump_version()'::regprocedure)
       AND (p.proowner <> 'postgres'::regrole
            OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
            OR p.proacl IS NULL
            OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 OR a.grantee = 'hrdb_app'::regrole))) THEN
    RAISE EXCEPTION 'post-check: the 0008 functions are not locked down';
  END IF;
  IF NOT (SELECT p.prosecdef FROM pg_catalog.pg_proc p WHERE p.oid = 'public.contacts_blacklist_guard()'::regprocedure)
     OR (SELECT p.prosecdef FROM pg_catalog.pg_proc p WHERE p.oid = 'public.contacts_bump_version()'::regprocedure) THEN
    RAISE EXCEPTION 'post-check: contacts_blacklist_guard must be SECURITY DEFINER and contacts_bump_version SECURITY INVOKER';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_trigger t
       WHERE t.tgrelid = 'public.contacts'::regclass AND t.tgenabled = 'O' AND NOT t.tgisinternal
         AND ((t.tgname = 'trg_contacts_blacklist_guard' AND t.tgfoid = 'public.contacts_blacklist_guard()'::regprocedure)
           OR (t.tgname = 'trg_contacts_version' AND t.tgfoid = 'public.contacts_bump_version()'::regprocedure))) <> 2 THEN
    RAISE EXCEPTION 'post-check: expected the 2 enabled 0008 triggers';
  END IF;
  IF pg_catalog.pg_has_role('hrdb_app', 'postgres', 'MEMBER')
     OR pg_catalog.has_table_privilege('hrdb_app', 'public.contacts', 'TRIGGER') THEN
    RAISE EXCEPTION 'post-check: hrdb_app must not be able to alter the triggers';
  END IF;
  RAISE NOTICE 'migration 0008: canonical phones, admin-only Blacklisted and contact versions in place; post-checks passed';
END
$post$;
