-- =============================================================================
-- HRDB live database (hrdb27) - ROLLBACK of migration 0001
-- Restores users_select_policy to the definition audited on 2026-12-10.
--
-- WARNING: restoring this re-opens the defect (an inactive user can read their own users row).
-- Use only to back out 0001. If 0002 is applied too, roll back 0002 first (reverse order).
--
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/rollback/20261210_0001_users_select_require_active.down.sql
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

-- Only roll back what migration 0001 produced.
DO $pre$
DECLARE
  p record;
BEGIN
  SELECT * INTO p FROM pg_catalog.pg_policies
   WHERE schemaname = 'public' AND tablename = 'users' AND policyname = 'users_select_policy';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'users_select_policy not found; aborting';
  END IF;
  IF position('current_app_user_role() IS NOT NULL' IN regexp_replace(p.qual, '\s+', ' ', 'g')) = 0 THEN
    RAISE EXCEPTION 'users_select_policy is not in the migration-0001 state; nothing to roll back. Live: %', p.qual;
  END IF;
END
$pre$;

-- Original definition (pg_policies.qual, audited 2026-12-10).
ALTER POLICY users_select_policy ON public.users
  TO hrdb_app
  USING (
    (public.current_app_user_role() = 'admin'::public.user_role)
    OR (id = public.current_app_user_id())
    OR ((public.current_app_user_role() = 'ed'::public.user_role)
        AND (team_id = public.current_app_team_id()))
  );

DO $post$
DECLARE
  p record;
  original constant text :=
    '((current_app_user_role() = ''admin''::user_role) OR (id = current_app_user_id()) OR ((current_app_user_role() = ''ed''::user_role) AND (team_id = current_app_team_id())))';
BEGIN
  SELECT * INTO p FROM pg_catalog.pg_policies
   WHERE schemaname = 'public' AND tablename = 'users' AND policyname = 'users_select_policy';
  IF regexp_replace(p.qual, '\s+', ' ', 'g') <> original
     OR p.roles <> ARRAY['hrdb_app']::name[] OR p.cmd <> 'SELECT' OR p.permissive <> 'PERMISSIVE' THEN
    RAISE EXCEPTION 'rollback post-check failed; transaction will roll back. Policy now: %', p.qual;
  END IF;
  RAISE NOTICE 'rollback 0001 ok: users_select_policy restored to the audited definition';
END
$post$;
