\set ON_ERROR_STOP on
-- =============================================================================
-- HRDB migration 0012 (M-1): HR pitch writes are Admin-only in the database too.
-- STATUS: approved for implementation 2026-12-14 (db/plans/20261214_m1_q15_proposal.md). Pinned in
-- db/CHECKSUMS.sha256. NOT applied to any kept database; applying it needs its own approval.
--
-- Why: the Phase 2 decision (14 Dec 2026) is that only Admins create, edit and delete HR pitch
-- sections; EDs and Members read. The backend enforces this (policy.ts: pitch.write = admin), but
-- the 0004 RLS policies (wrapped by 0011) still admit role 'ed' for INSERT, UPDATE and DELETE, so
-- a direct hrdb_app connection carrying an ED's verified session could write.
--
-- Apply (as postgres) with:  psql -X --single-transaction -v ON_ERROR_STOP=1 -f <this file>
-- Requires: migration 0011 exactly as reviewed (checked by the RLS policy fingerprint).
-- Roll back: db/rollback/20261214_0012_hr_pitch_admin_writes.down.sql (restores the 0011 text; refuses
-- while 0013 is applied). Tests: tests/db/m1_q15/run_m1_q15_test.sh.
--
-- CHANGES (three ALTER POLICY statements; nothing else):
--   hr_pitch_insert_policy  WITH CHECK  role = admin AND updated_by = current identity
--   hr_pitch_update_policy  USING       role = admin
--                           WITH CHECK  role = admin AND updated_by = current identity
--   hr_pitch_delete_policy  USING       role = admin
-- Helper calls stay wrapped in a scalar sub-select (evaluated once per statement, as 0011 does).
--
-- NOT CHANGED: hr_pitch_select_policy (every active, verified user still reads the pitch: Members,
-- EDs and Admins); the policy names and their role (hrdb_app); hrdb_app's column grants and DELETE
-- grant (Admins still need them); hrdb_login (no privilege on hr_pitch); the triggers
-- trg_hr_pitch_stamp_actor (0004) and trg_hr_pitch_audit (0009); every function; every other
-- table's policies (checked by fingerprint).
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
  IF pg_catalog.to_regprocedure('hrdb_auth.begin_request(bytea)') IS NULL THEN
    RAISE EXCEPTION 'migration 0011 must be applied first; nothing was changed';
  END IF;
  -- Exactly the policies 0011 left (the same fingerprint the 0011 rollback and verify_release check).
  SELECT pg_catalog.md5(pg_catalog.string_agg(c.relname || '|' || p.polname || '|' || coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '-')
           || '|' || coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '-'), E'\n' ORDER BY c.relname, p.polname))
    INTO v_fp
    FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid WHERE c.relnamespace = 'public'::regnamespace;
  IF v_fp = '9419917d12b348a80154f512f0712d42' THEN
    RAISE EXCEPTION 'migration 0012 is applied already; nothing was changed';
  END IF;
  IF v_fp IS DISTINCT FROM '73185b7d4044e0ad8fa931fb4b079934' THEN
    RAISE EXCEPTION 'the RLS policies are not the reviewed 0011 ones (fingerprint %); nothing was changed', v_fp;
  END IF;
END
$pre$;

-- Everything except the three pitch write policies, to prove below that nothing else moved.
CREATE TEMP TABLE hrdb_0012_others ON COMMIT DROP AS
  SELECT c.relname, p.polname, p.polcmd, p.polroles, p.polpermissive,
         pg_catalog.pg_get_expr(p.polqual, p.polrelid) AS q, pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) AS w
    FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
   WHERE c.relnamespace = 'public'::regnamespace
     AND p.polname NOT IN ('hr_pitch_insert_policy', 'hr_pitch_update_policy', 'hr_pitch_delete_policy');

ALTER POLICY hr_pitch_insert_policy ON public.hr_pitch
  WITH CHECK ((SELECT public.current_app_user_role()) = 'admin'::public.user_role
              AND hr_pitch.updated_by = (SELECT public.current_app_user_id()));

ALTER POLICY hr_pitch_update_policy ON public.hr_pitch
  USING ((SELECT public.current_app_user_role()) = 'admin'::public.user_role)
  WITH CHECK ((SELECT public.current_app_user_role()) = 'admin'::public.user_role
              AND hr_pitch.updated_by = (SELECT public.current_app_user_id()));

ALTER POLICY hr_pitch_delete_policy ON public.hr_pitch
  USING ((SELECT public.current_app_user_role()) = 'admin'::public.user_role);

COMMENT ON POLICY hr_pitch_insert_policy ON public.hr_pitch IS 'HRDB 0012 (M-1): Admins only add pitch sections.';
COMMENT ON POLICY hr_pitch_update_policy ON public.hr_pitch IS 'HRDB 0012 (M-1): Admins only edit pitch sections.';
COMMENT ON POLICY hr_pitch_delete_policy ON public.hr_pitch IS 'HRDB 0012 (M-1): Admins only delete pitch sections.';

-- =============================================================================
-- Post-checks
-- =============================================================================
DO $post$
DECLARE
  n integer;
  v_fp text;
BEGIN
  -- No pitch write policy admits anyone but an admin.
  SELECT count(*) INTO n FROM pg_catalog.pg_policy p
   WHERE p.polrelid = 'public.hr_pitch'::regclass AND p.polcmd IN ('a', 'w', 'd')
     AND p.polroles = ARRAY['hrdb_app'::regrole]::oid[] AND p.polpermissive
     AND coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '') !~ '''ed''::'
     AND coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '') !~ '''ed''::';
  IF n <> 3 THEN RAISE EXCEPTION '0012 post-check: % of 3 pitch write policies are admin-only', n; END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_policy WHERE polrelid = 'public.hr_pitch'::regclass) <> 4 THEN
    RAISE EXCEPTION '0012 post-check: hr_pitch must keep exactly its 4 policies';
  END IF;
  -- Every other policy (including hr_pitch_select_policy) is exactly as before.
  IF EXISTS (
       (SELECT c.relname, p.polname, p.polcmd, p.polroles, p.polpermissive,
               pg_catalog.pg_get_expr(p.polqual, p.polrelid), pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid)
          FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
         WHERE c.relnamespace = 'public'::regnamespace
           AND p.polname NOT IN ('hr_pitch_insert_policy', 'hr_pitch_update_policy', 'hr_pitch_delete_policy')
        EXCEPT SELECT * FROM pg_temp.hrdb_0012_others)
       UNION ALL
       (SELECT * FROM pg_temp.hrdb_0012_others
        EXCEPT SELECT c.relname, p.polname, p.polcmd, p.polroles, p.polpermissive,
               pg_catalog.pg_get_expr(p.polqual, p.polrelid), pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid)
          FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
         WHERE c.relnamespace = 'public'::regnamespace
           AND p.polname NOT IN ('hr_pitch_insert_policy', 'hr_pitch_update_policy', 'hr_pitch_delete_policy'))) THEN
    RAISE EXCEPTION '0012 post-check: a policy other than the three pitch write policies changed';
  END IF;
  -- The whole set is exactly the reviewed 0012 one.
  SELECT pg_catalog.md5(pg_catalog.string_agg(c.relname || '|' || p.polname || '|' || coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '-')
           || '|' || coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '-'), E'\n' ORDER BY c.relname, p.polname))
    INTO v_fp
    FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid WHERE c.relnamespace = 'public'::regnamespace;
  IF v_fp IS DISTINCT FROM '9419917d12b348a80154f512f0712d42' THEN
    RAISE EXCEPTION '0012 post-check: the policies are not the reviewed 0012 ones (fingerprint %)', v_fp;
  END IF;
  -- Privileges and triggers untouched: Admins still need hrdb_app's grants; hrdb_login has none.
  IF NOT pg_catalog.has_table_privilege('hrdb_app', 'public.hr_pitch', 'SELECT, DELETE')
     OR NOT pg_catalog.has_column_privilege('hrdb_app', 'public.hr_pitch', 'body', 'INSERT, UPDATE')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.hr_pitch', 'updated_by', 'INSERT')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.hr_pitch', 'updated_by', 'UPDATE')
     OR pg_catalog.has_table_privilege('hrdb_login', 'public.hr_pitch', 'SELECT, INSERT, UPDATE, DELETE')
     OR pg_catalog.has_any_column_privilege('hrdb_login', 'public.hr_pitch', 'SELECT, INSERT, UPDATE') THEN
    RAISE EXCEPTION '0012 post-check: hr_pitch privileges are not as before';
  END IF;
  SELECT count(*) INTO n FROM pg_catalog.pg_trigger
   WHERE tgrelid = 'public.hr_pitch'::regclass AND tgname IN ('trg_hr_pitch_stamp_actor', 'trg_hr_pitch_audit') AND tgenabled = 'O';
  IF n <> 2 THEN RAISE EXCEPTION '0012 post-check: % of 2 hr_pitch triggers enabled', n; END IF;
  IF NOT (SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = 'public.hr_pitch'::regclass) THEN
    RAISE EXCEPTION '0012 post-check: row-level security is off on hr_pitch';
  END IF;
  RAISE NOTICE 'migration 0012: pitch writes are admin-only; post-checks passed';
END
$post$;
