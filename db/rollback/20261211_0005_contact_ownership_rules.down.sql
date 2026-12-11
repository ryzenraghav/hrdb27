-- =============================================================================
-- HRDB live database (hrdb27) - ROLLBACK of migration 0005 (contact ownership rules).
-- Restores the 0004 versions of public.contacts_write_guard() and contacts_insert_policy,
-- byte-for-byte (the post-check compares checksums with the 0004 definitions).
-- Order: roll back 0006 and 0005 before 0004. Data is not touched; contacts created by members
-- or reassigned under 0005 stay as they are.
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/rollback/20261211_0005_contact_ownership_rules.down.sql
-- =============================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;
-- Policy checksums below are of the text PostgreSQL prints under THIS search_path (names come out
-- schema-qualified); the same policy reads e4f4c9536e811ce023b5cb7033e8c188 under the default path.

DO $guard$
BEGIN
  IF statement_timestamp() = transaction_timestamp() THEN
    RAISE EXCEPTION 'run this rollback inside one transaction: psql --single-transaction';
  END IF;
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'run as postgres, not %', current_user;
  END IF;
  IF coalesce(pg_catalog.obj_description('public.contacts_write_guard()'::regprocedure, 'pg_proc'), '') NOT LIKE 'HRDB migration 0005:%' THEN
    RAISE EXCEPTION 'migration 0005 is not applied';
  END IF;
END
$guard$;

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
      RAISE EXCEPTION 'contacts: members cannot assign contacts' USING ERRCODE = '42501';
    END IF;
    SELECT u.role, u.team_id, u.is_active INTO o_role, o_team, o_active
      FROM public.users u WHERE u.id = NEW.owner_id;
    IF NOT FOUND OR o_active IS NOT TRUE OR o_role NOT IN ('member', 'ed') THEN
      RAISE EXCEPTION 'contacts: the owner must be an active member or ED' USING ERRCODE = '42501';
    END IF;
    IF v_role = 'ed' AND (v_team IS NULL OR o_team IS DISTINCT FROM v_team) THEN
      RAISE EXCEPTION 'contacts: an ED can assign contacts only within their own team' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END
$fn$;

COMMENT ON FUNCTION public.contacts_write_guard() IS NULL;

ALTER POLICY contacts_insert_policy ON public.contacts
  WITH CHECK (
    public.current_app_user_role() = 'admin'
    OR (public.current_app_user_role() = 'ed'
        AND EXISTS (SELECT 1 FROM public.users u
                     WHERE u.id = contacts.owner_id AND u.team_id = public.current_app_team_id()))
  );

DO $post$
BEGIN
  IF (SELECT pg_catalog.md5(prosrc) FROM pg_catalog.pg_proc
       WHERE oid = 'public.contacts_write_guard()'::regprocedure) IS DISTINCT FROM 'e71af3f5fde463a2b2ebe74716a2eb2b' THEN
    RAISE EXCEPTION 'post-check: contacts_write_guard is not the 0004 version';
  END IF;
  IF (SELECT pg_catalog.md5(with_check) FROM pg_catalog.pg_policies
       WHERE schemaname = 'public' AND policyname = 'contacts_insert_policy') IS DISTINCT FROM 'ddb8d0681fdd9a2a0552a5c195a28ed3' THEN
    RAISE EXCEPTION 'post-check: contacts_insert_policy is not the 0004 version';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = 'public.contacts_write_guard()'::regprocedure
              AND (NOT p.prosecdef OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0))) THEN
    RAISE EXCEPTION 'post-check: contacts_write_guard is not locked down';
  END IF;
  RAISE NOTICE 'rollback 0005: contact ownership rules restored to migration 0004; post-checks passed';
END
$post$;
