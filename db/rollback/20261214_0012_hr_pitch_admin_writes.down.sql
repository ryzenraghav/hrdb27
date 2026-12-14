\set ON_ERROR_STOP on
-- =============================================================================
-- HRDB - rollback of migration 0012 (M-1: HR pitch writes Admin-only).
--   psql -X -w -U postgres -d <db> --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/rollback/20261214_0012_hr_pitch_admin_writes.down.sql
-- Only with approval. Roll back in reverse order: 0013 first (this rollback refuses while 0013 is
-- applied); the 0011 rollback refuses while 0012 is applied (its policy fingerprint check).
--
-- WARNING: rolling back lets EDs write the pitch again AT THE DATABASE LEVEL (the backend still
-- refuses them). No data changes; audit rows are untouched.
-- REFUSES (and changes nothing) while 0013 is applied, or unless the policies are exactly the reviewed
-- 0012 ones.
-- RESTORES exactly the 0011 text (checked by the 0011 fingerprint at the end).
-- =============================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $pre$
DECLARE
  v_fp text;
BEGIN
  IF statement_timestamp() = transaction_timestamp() THEN
    RAISE EXCEPTION 'run this rollback inside one transaction: psql --single-transaction';
  END IF;
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'run as postgres, not %', current_user;
  END IF;
  IF pg_catalog.to_regprocedure('public.users_deactivate_owns_no_contacts()') IS NOT NULL THEN
    RAISE EXCEPTION 'migration 0013 is applied and depends on 0012: run db/rollback/20261214_0013_deactivation_requires_handover.down.sql first; nothing was changed';
  END IF;
  SELECT pg_catalog.md5(pg_catalog.string_agg(c.relname || '|' || p.polname || '|' || coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '-')
           || '|' || coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '-'), E'\n' ORDER BY c.relname, p.polname))
    INTO v_fp
    FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid WHERE c.relnamespace = 'public'::regnamespace;
  IF v_fp IS DISTINCT FROM '9419917d12b348a80154f512f0712d42' THEN
    RAISE EXCEPTION 'the RLS policies are not the ones 0012 left (fingerprint %); nothing was changed', v_fp;
  END IF;
END
$pre$;

ALTER POLICY hr_pitch_insert_policy ON public.hr_pitch
  WITH CHECK ((SELECT public.current_app_user_role()) = ANY (ARRAY['ed'::public.user_role, 'admin'::public.user_role])
              AND hr_pitch.updated_by = (SELECT public.current_app_user_id()));

ALTER POLICY hr_pitch_update_policy ON public.hr_pitch
  USING ((SELECT public.current_app_user_role()) = ANY (ARRAY['ed'::public.user_role, 'admin'::public.user_role]))
  WITH CHECK ((SELECT public.current_app_user_role()) = ANY (ARRAY['ed'::public.user_role, 'admin'::public.user_role])
              AND hr_pitch.updated_by = (SELECT public.current_app_user_id()));

ALTER POLICY hr_pitch_delete_policy ON public.hr_pitch
  USING ((SELECT public.current_app_user_role()) = ANY (ARRAY['ed'::public.user_role, 'admin'::public.user_role]));

COMMENT ON POLICY hr_pitch_insert_policy ON public.hr_pitch IS NULL;
COMMENT ON POLICY hr_pitch_update_policy ON public.hr_pitch IS NULL;
COMMENT ON POLICY hr_pitch_delete_policy ON public.hr_pitch IS NULL;

DO $post$
DECLARE
  v_fp text;
BEGIN
  SELECT pg_catalog.md5(pg_catalog.string_agg(c.relname || '|' || p.polname || '|' || coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '-')
           || '|' || coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '-'), E'\n' ORDER BY c.relname, p.polname))
    INTO v_fp
    FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid WHERE c.relnamespace = 'public'::regnamespace;
  IF v_fp IS DISTINCT FROM '73185b7d4044e0ad8fa931fb4b079934' THEN
    RAISE EXCEPTION 'rollback of 0012: the restored policies are not the reviewed 0011 ones (fingerprint %)', v_fp;
  END IF;
  RAISE NOTICE 'rollback of 0012: the 0011 pitch policies are restored';
END
$post$;
