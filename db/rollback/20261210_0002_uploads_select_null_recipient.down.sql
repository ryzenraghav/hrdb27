-- =============================================================================
-- HRDB live database (hrdb27) - ROLLBACK of migration 0002
-- Restores uploads_select_policy to the definition audited on 2026-12-10.
--
-- WARNING: restoring this re-opens the defect (EDs cannot see upload records with no recipient).
-- Roll back 0002 before 0001 (reverse order).
--
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/rollback/20261210_0002_uploads_select_null_recipient.down.sql
-- =============================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = public;

DO $guard$
BEGIN
  IF statement_timestamp() = transaction_timestamp() THEN
    RAISE EXCEPTION 'run this rollback inside one transaction: psql --single-transaction';
  END IF;
END
$guard$;

DO $pre$
DECLARE
  p record;
  q text;
BEGIN
  SELECT * INTO p FROM pg_catalog.pg_policies
   WHERE schemaname = 'public' AND tablename = 'uploads' AND policyname = 'uploads_select_policy';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'uploads_select_policy not found; aborting';
  END IF;
  q := regexp_replace(p.qual, '\s+', ' ', 'g');
  IF position('for_member_id IS NULL' IN q) = 0 OR position('uploads.uploaded_by' IN q) = 0 THEN
    RAISE EXCEPTION 'uploads_select_policy is not in the migration-0002 state; nothing to roll back. Live: %', p.qual;
  END IF;
END
$pre$;

-- Original definition (pg_policies.qual, audited 2026-12-10).
ALTER POLICY uploads_select_policy ON public.uploads
  TO hrdb_app
  USING (
    (public.current_app_user_role() = 'admin'::public.user_role)
    OR ((public.current_app_user_role() = 'member'::public.user_role)
        AND (for_member_id = public.current_app_user_id()))
    OR ((public.current_app_user_role() = 'ed'::public.user_role)
        AND (EXISTS (SELECT 1 FROM public.users u
                      WHERE (u.id = uploads.for_member_id)
                        AND (u.team_id = public.current_app_team_id()))))
  );

DO $post$
DECLARE
  p record;
  original constant text :=
    '((current_app_user_role() = ''admin''::user_role) OR ((current_app_user_role() = ''member''::user_role) AND (for_member_id = current_app_user_id())) OR ((current_app_user_role() = ''ed''::user_role) AND (EXISTS ( SELECT 1 FROM users u WHERE ((u.id = uploads.for_member_id) AND (u.team_id = current_app_team_id()))))))';
BEGIN
  SELECT * INTO p FROM pg_catalog.pg_policies
   WHERE schemaname = 'public' AND tablename = 'uploads' AND policyname = 'uploads_select_policy';
  IF regexp_replace(p.qual, '\s+', ' ', 'g') <> original
     OR p.roles <> ARRAY['hrdb_app']::name[] OR p.cmd <> 'SELECT' OR p.permissive <> 'PERMISSIVE' THEN
    RAISE EXCEPTION 'rollback post-check failed; transaction will roll back. Policy now: %', p.qual;
  END IF;
  RAISE NOTICE 'rollback 0002 ok: uploads_select_policy restored to the audited definition';
END
$post$;
