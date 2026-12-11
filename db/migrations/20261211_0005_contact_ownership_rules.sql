-- =============================================================================
-- HRDB live database (hrdb27) - migration 0005
-- Contact ownership rules decided for B4 (decisions C1 and C3, 2026-12-11).
--
-- STATUS: written for review. NOT APPLIED to hrdb27.
-- Apply (as postgres), only after a backup and explicit approval:
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/migrations/20261211_0005_contact_ownership_rules.sql
-- Roll back: db/rollback/20261211_0005_contact_ownership_rules.down.sql (before rolling back 0004)
-- Tests:     tests/db/contact_ownership_0005_test.sql (throwaway database only)
--
-- BEFORE (0004, as applied 2026-12-11):
--   contacts INSERT  admin: owner = any active member/ED.  ED: owner = active member or ED of the
--                    ED's team (including the ED).  member: never.
--   owner changes    ED: to any active member or ED of the ED's team (including the ED).
--
-- AFTER:
--   C1  A member may create a contact, but only with themselves as the owner. A member still can
--       never assign or reassign a contact (unchanged).
--   C3  An ED may assign and reassign contacts only to ACTIVE MEMBERS of the ED's own team: never
--       to themselves, and never to another ED.
--       Admins are unchanged: any active member or ED.
--       Contacts an ED already owns stay valid; the ED can still edit them, but cannot reassign
--       one to themselves again.
--
-- CHANGES (exactly two objects; nothing else is touched):
--   1. public.contacts_write_guard(): body replaced (CREATE OR REPLACE keeps the owner, postgres,
--      and the ACL, which has no PUBLIC or hrdb_app EXECUTE). It stays SECURITY DEFINER with
--      search_path pg_catalog, pg_temp. A COMMENT marks the 0005 version.
--   2. Policy contacts_insert_policy: WITH CHECK gains the member-for-themselves case, and the ED
--      case requires an active member (not an ED) of the ED's team.
--   contacts_update_policy is unchanged: owner changes are decided by the trigger, which runs
--   before the policy check, and an ED must keep being able to edit contacts an ED already owns.
-- =============================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;
-- Policy checksums below are of the text PostgreSQL prints under THIS search_path (names come out
-- schema-qualified); the same policy reads e4f4c9536e811ce023b5cb7033e8c188 under the default path.

DO $guard$
BEGIN
  IF statement_timestamp() = transaction_timestamp() THEN
    RAISE EXCEPTION 'run this migration inside one transaction: psql --single-transaction';
  END IF;
END
$guard$;

-- Preconditions: migration 0004 exactly as applied, and 0005 not yet applied.
DO $pre$
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'run as postgres (owner of the public tables), not %', current_user;
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_policies WHERE schemaname = 'public') <> 16 THEN
    RAISE EXCEPTION 'expected the 16 policies of migration 0004';
  END IF;
  IF (SELECT pg_catalog.md5(prosrc) FROM pg_catalog.pg_proc
       WHERE oid = 'public.contacts_write_guard()'::regprocedure) IS DISTINCT FROM 'e71af3f5fde463a2b2ebe74716a2eb2b' THEN
    RAISE EXCEPTION 'contacts_write_guard is not the 0004 version (0005 applied already, or drift)';
  END IF;
  IF (SELECT pg_catalog.md5(with_check) FROM pg_catalog.pg_policies
       WHERE schemaname = 'public' AND policyname = 'contacts_insert_policy') IS DISTINCT FROM 'ddb8d0681fdd9a2a0552a5c195a28ed3' THEN
    RAISE EXCEPTION 'contacts_insert_policy is not the 0004 version (0005 applied already, or drift)';
  END IF;
END
$pre$;

-- -----------------------------------------------------------------------------
-- 1. Owner validation (trigger function; BEFORE INSERT OR UPDATE on contacts)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.contacts_write_guard()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_actor uuid := public.current_app_user_id();
  v_role  public.user_role := public.current_app_user_role();
  v_team  uuid := public.current_app_team_id();
  o_role  public.user_role;
  o_team  uuid;
  o_active boolean;
BEGIN
  IF v_role IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.created_by := v_actor;
  ELSIF NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'contacts: created_by and created_at cannot be changed' USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'INSERT' OR NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
    IF v_role = 'member' THEN
      -- C1: a member creates contacts only for themselves, and never reassigns.
      IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION 'contacts: members cannot assign contacts' USING ERRCODE = '42501';
      END IF;
      IF NEW.owner_id IS DISTINCT FROM v_actor THEN
        RAISE EXCEPTION 'contacts: a member can create contacts only for themselves' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    SELECT u.role, u.team_id, u.is_active INTO o_role, o_team, o_active
      FROM public.users u WHERE u.id = NEW.owner_id;
    IF NOT FOUND OR o_active IS NOT TRUE OR o_role NOT IN ('member', 'ed') THEN
      RAISE EXCEPTION 'contacts: the owner must be an active member or ED' USING ERRCODE = '42501';
    END IF;
    IF v_role = 'ed' THEN
      -- C3: an ED assigns only to active members of their own team (not to themselves or an ED).
      IF o_role <> 'member' THEN
        RAISE EXCEPTION 'contacts: an ED can assign contacts only to members of their own team' USING ERRCODE = '42501';
      END IF;
      IF v_team IS NULL OR o_team IS DISTINCT FROM v_team THEN
        RAISE EXCEPTION 'contacts: an ED can assign contacts only within their own team' USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

COMMENT ON FUNCTION public.contacts_write_guard() IS
  'HRDB migration 0005: stamps created_by; members create only for themselves and never reassign; '
  'EDs assign only to active members of their own team; admins to any active member or ED.';

-- -----------------------------------------------------------------------------
-- 2. Who may create contacts
-- -----------------------------------------------------------------------------
ALTER POLICY contacts_insert_policy ON public.contacts
  WITH CHECK (
    public.current_app_user_role() = 'admin'
    OR (public.current_app_user_role() = 'ed'
        AND EXISTS (SELECT 1 FROM public.users u
                     WHERE u.id = contacts.owner_id
                       AND u.team_id = public.current_app_team_id()
                       AND u.role = 'member'
                       AND u.is_active))
    OR (public.current_app_user_role() = 'member'
        AND contacts.owner_id = public.current_app_user_id())
  );

-- -----------------------------------------------------------------------------
-- Post-checks
-- -----------------------------------------------------------------------------
DO $post$
DECLARE
  chk text;
BEGIN
  IF (SELECT count(*) FROM pg_catalog.pg_policies WHERE schemaname = 'public') <> 16 THEN
    RAISE EXCEPTION 'post-check: expected 16 policies';
  END IF;
  SELECT with_check INTO chk FROM pg_catalog.pg_policies WHERE schemaname = 'public' AND policyname = 'contacts_insert_policy';
  IF chk NOT LIKE '%''member''::%user_role%current_app_user_id()%' THEN
    RAISE EXCEPTION 'post-check: contacts_insert_policy does not have the member rule';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = 'public.contacts_write_guard()'::regprocedure
       AND (NOT p.prosecdef OR p.proowner <> 'postgres'::regrole
            OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
            OR p.proacl IS NULL
            OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 OR a.grantee = 'hrdb_app'::regrole))) THEN
    RAISE EXCEPTION 'post-check: contacts_write_guard is not locked down';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgname = 'trg_contacts_write_guard'
                  AND tgrelid = 'public.contacts'::regclass AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'post-check: trigger trg_contacts_write_guard is missing or disabled';
  END IF;
  RAISE NOTICE 'migration 0005: member self-creation and ED member-only assignment in place; post-checks passed';
END
$post$;
