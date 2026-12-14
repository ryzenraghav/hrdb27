\set ON_ERROR_STOP on
-- =============================================================================
-- HRDB migration 0013 (Q-15): a user who owns contacts cannot be deactivated; hand them over first.
-- STATUS: approved for implementation 2026-12-14 (db/plans/20261214_m1_q15_proposal.md). Pinned in
-- db/CHECKSUMS.sha256. NOT applied to any kept database; applying it needs its own approval.
--
-- Apply (as postgres) with:  psql -X --single-transaction -v ON_ERROR_STOP=1 -f <this file>
-- Requires: migration 0012 exactly as reviewed (checked by the RLS policy fingerprint).
-- Roll back: db/rollback/20261214_0013_deactivation_requires_handover.down.sql
-- Tests:     tests/db/m1_q15/run_m1_q15_test.sh
--
-- Q-15 decision (2026-12-14), option (a): deactivating a user who still owns ANY contact, soft-deleted
-- ones included, is refused. The one way to deactivate an owner is the Admin's handover with
-- "deactivate", which moves every contact (deleted ones too, 0010's contacts_handover_deleted) and
-- deactivates the person in the same transaction. Together with 0010 (a contact's new owner must be
-- active, HRD06) and 0011 (a restored contact needs an active owner, HRD09), an inactive user never
-- owns a contact.
--
-- 1. Trigger trg_users_deactivate_owns_no_contacts: BEFORE UPDATE OF is_active ON users, when a user
--    goes from active to inactive. It refuses with SQLSTATE HRD10 if any contact (deleted ones
--    included) is owned by that user. It binds EVERY writer, ordinary direct updates made as postgres
--    included (unlike 0010's actor guard, which binds application identities only), as 0011's HRD07
--    does for promotion to admin. REPEATABLE READ is refused (as 0007 does for user changes): under
--    READ COMMITTED the check runs after the user row is locked, with a fresh snapshot, so a contact
--    committed for this user by a concurrent transaction (which holds this row FOR SHARE, 0010/0011)
--    is seen; SERIALIZABLE detects the conflict itself.
--    LIMITATION: a superuser can bypass any trigger (ALTER TABLE ... DISABLE TRIGGER, or
--    session_replication_role = replica). That is not prevented here; release verification checks that
--    no application trigger is disabled.
-- 2. public.contacts_owned_counts(user): (active, deleted) contact counts for one user, for an Admin
--    only (verified identity; others get 42501). Soft-deleted contacts are hidden from hrdb_app by RLS,
--    so the backend uses it to explain a refusal (409 owner_has_contacts) and to hand over a person
--    who owns only deleted contacts.
--
-- PRE-CHECKS: one transaction; postgres; 0012 applied exactly; 0013 not applied; no inactive user
-- already owns a contact (counts only; hand those over first). The users and contacts tables are
-- locked for the check and the trigger creation, so no deactivation can slip in between.
-- NOT CHANGED: policies (fingerprint checked), grants other than EXECUTE on the new function,
-- existing functions and triggers, data.
-- =============================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $pre$
DECLARE
  v_fp text;
BEGIN
  IF statement_timestamp() = transaction_timestamp() THEN
    RAISE EXCEPTION 'run this migration inside one transaction: psql --single-transaction';
  END IF;
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'run as postgres, not %', current_user;
  END IF;
  IF pg_catalog.to_regprocedure('public.users_deactivate_owns_no_contacts()') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.contacts_owned_counts(uuid)') IS NOT NULL THEN
    RAISE EXCEPTION 'migration 0013 is applied already (or partly); nothing was changed';
  END IF;
  IF pg_catalog.to_regprocedure('hrdb_auth.begin_request(bytea)') IS NULL THEN
    RAISE EXCEPTION 'migration 0012 must be applied first; nothing was changed';
  END IF;
  SELECT pg_catalog.md5(pg_catalog.string_agg(c.relname || '|' || p.polname || '|' || coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '-')
           || '|' || coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '-'), E'\n' ORDER BY c.relname, p.polname))
    INTO v_fp
    FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid WHERE c.relnamespace = 'public'::regnamespace;
  IF v_fp IS DISTINCT FROM '9419917d12b348a80154f512f0712d42' THEN
    RAISE EXCEPTION 'migration 0012 must be applied first (the RLS policies are not the reviewed 0012 ones, fingerprint %); nothing was changed', v_fp;
  END IF;
END
$pre$;

-- No deactivation or ownership change may happen between the check and the trigger.
LOCK TABLE public.users IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.contacts IN SHARE MODE;

DO $data$
DECLARE
  n bigint;
BEGIN
  SELECT count(DISTINCT u.id) INTO n FROM public.users u JOIN public.contacts c ON c.owner_id = u.id WHERE NOT u.is_active;
  IF n > 0 THEN
    RAISE EXCEPTION '% inactive user(s) own contacts; hand their contacts over first (Q-15); nothing was changed', n;
  END IF;
END
$data$;

-- =============================================================================
-- 1. The rule
-- =============================================================================
CREATE FUNCTION public.users_deactivate_owns_no_contacts()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_active bigint;
  v_deleted bigint;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'HRDB ownership rule: deactivating a user must run at READ COMMITTED or SERIALIZABLE isolation'
      USING ERRCODE = '55000';
  END IF;
  SELECT count(*) FILTER (WHERE c.deleted_at IS NULL), count(*) FILTER (WHERE c.deleted_at IS NOT NULL)
    INTO v_active, v_deleted
    FROM public.contacts c WHERE c.owner_id = NEW.id;
  IF v_active + v_deleted > 0 THEN
    RAISE EXCEPTION 'HRDB ownership rule: a user who owns contacts (% active, % deleted) cannot be deactivated; hand them over first (Q-15)',
      v_active, v_deleted USING ERRCODE = 'HRD10';
  END IF;
  RETURN NEW;
END
$fn$;

CREATE TRIGGER trg_users_deactivate_owns_no_contacts
  BEFORE UPDATE OF is_active ON public.users
  FOR EACH ROW WHEN (OLD.is_active AND NOT NEW.is_active)
  EXECUTE FUNCTION public.users_deactivate_owns_no_contacts();

-- =============================================================================
-- 2. Counts for an Admin (deleted contacts are hidden from hrdb_app by RLS)
-- =============================================================================
CREATE FUNCTION public.contacts_owned_counts(p_user uuid)
  RETURNS TABLE (active_count bigint, deleted_count bigint)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF public.current_app_user_role() IS DISTINCT FROM 'admin'::public.user_role THEN
    RAISE EXCEPTION 'contacts_owned_counts: only an admin may count a user''s contacts' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT count(*) FILTER (WHERE c.deleted_at IS NULL), count(*) FILTER (WHERE c.deleted_at IS NOT NULL)
      FROM public.contacts c WHERE c.owner_id = p_user;
END
$fn$;

REVOKE ALL ON FUNCTION public.users_deactivate_owns_no_contacts() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.contacts_owned_counts(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.contacts_owned_counts(uuid) TO hrdb_app;

COMMENT ON FUNCTION public.users_deactivate_owns_no_contacts() IS
  'HRDB migration 0013: a user who owns contacts (deleted ones included) cannot be deactivated (Q-15, HRD10).';
COMMENT ON FUNCTION public.contacts_owned_counts(uuid) IS
  'HRDB migration 0013: active and deleted contact counts of one user, for an admin only.';

-- =============================================================================
-- Post-checks
-- =============================================================================
DO $post$
DECLARE
  n integer;
  v_fp text;
BEGIN
  SELECT count(*) INTO n FROM pg_catalog.pg_proc p
   WHERE p.oid IN ('public.users_deactivate_owns_no_contacts()'::regprocedure, 'public.contacts_owned_counts(uuid)'::regprocedure)
     AND p.prosecdef AND p.proowner = 'postgres'::regrole AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp'];
  IF n <> 2 THEN RAISE EXCEPTION '0013 post-check: % of 2 functions are definer, owned by postgres, with the pinned path', n; END IF;
  IF NOT pg_catalog.has_function_privilege('hrdb_app', 'public.contacts_owned_counts(uuid)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('hrdb_login', 'public.contacts_owned_counts(uuid)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('hrdb_app', 'public.users_deactivate_owns_no_contacts()', 'EXECUTE')
     OR pg_catalog.has_function_privilege('hrdb_login', 'public.users_deactivate_owns_no_contacts()', 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc p, LATERAL pg_catalog.aclexplode(p.proacl) a
                 WHERE p.oid IN ('public.users_deactivate_owns_no_contacts()'::regprocedure, 'public.contacts_owned_counts(uuid)'::regprocedure)
                   AND a.grantee = 0) THEN
    RAISE EXCEPTION '0013 post-check: privileges are not as designed';
  END IF;
  SELECT count(*) INTO n FROM pg_catalog.pg_trigger
   WHERE tgrelid = 'public.users'::regclass AND tgname = 'trg_users_deactivate_owns_no_contacts' AND tgenabled = 'O';
  IF n <> 1 THEN RAISE EXCEPTION '0013 post-check: the trigger is missing or not enabled'; END IF;
  SELECT pg_catalog.md5(pg_catalog.string_agg(c.relname || '|' || p.polname || '|' || coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '-')
           || '|' || coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '-'), E'\n' ORDER BY c.relname, p.polname))
    INTO v_fp
    FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid WHERE c.relnamespace = 'public'::regnamespace;
  IF v_fp IS DISTINCT FROM '9419917d12b348a80154f512f0712d42' THEN
    RAISE EXCEPTION '0013 post-check: the RLS policies changed (fingerprint %)', v_fp;
  END IF;
  RAISE NOTICE 'migration 0013: deactivation requires handover; post-checks passed';
END
$post$;
