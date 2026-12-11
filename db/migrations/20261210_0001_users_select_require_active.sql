-- =============================================================================
-- HRDB live database (hrdb27) - migration 0001
-- users_select_policy: an inactive user must not read their own users row.
--
-- STATUS: written for review. NOT APPLIED.
-- Apply (as the table owner, postgres), only after a backup and approval:
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/migrations/20261210_0001_users_select_require_active.sql
-- Roll back: db/rollback/20261210_0001_users_select_require_active.down.sql
-- Tests:     tests/db/rls_fix_migrations_test.sql (reproduces the failure, applies, verifies, rolls back)
--
-- PROBLEM (found by tests/db/rls_select_policies.sql, 2026-12-10)
--   The policy branch  (id = current_app_user_id())  lets any identity read the users row whose id
--   equals app.user_id. current_app_user_id() only parses the setting; it does not check that the
--   user exists or is active. So a deactivated member, ED or admin could still read their own row
--   (name, email, role, team_id, is_active, google_sub, created_at).
--
-- CHANGE (one branch only; the admin and ED branches are unchanged)
--   before:  OR (id = current_app_user_id())
--   after:   OR (id = current_app_user_id() AND current_app_user_role() IS NOT NULL)
--   current_app_user_role() is SECURITY DEFINER and returns a role only when the users row for
--   app.user_id exists AND is_active = true. Requiring it to be non-NULL makes the self branch
--   fail closed for inactive and unknown identities.
--
-- WHY THE POLICY AND NOT THE HELPER
--   Changing current_app_user_id() itself would also fix this, but it changes a function every other
--   policy and the backend depend on. This migration keeps the blast radius to one policy, as
--   requested. Every other policy already gates on the role or team helper, which check is_active
--   (verified by the visibility matrix: inactive identities see nothing in the other five tables).
--
-- WHAT IS NOT CHANGED
--   Policy name, command (SELECT), roles (hrdb_app), permissive mode, every other policy, every
--   grant, function, trigger, constraint and table. No data is read or written.
--
-- LOCKING
--   ALTER POLICY takes an ACCESS EXCLUSIVE lock on public.users for the duration of the transaction
--   (milliseconds). lock_timeout makes it give up instead of queueing behind long readers.
-- =============================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = public;   -- pg_catalog is always searched first; deparsed policy text is
                                  -- compared below with public on the path, as in the audit.

-- Guard 1: must run inside one transaction (psql --single-transaction), so a failed check undoes
-- everything. In autocommit mode the first statement of a transaction has
-- statement_timestamp() = transaction_timestamp().
DO $guard$
BEGIN
  IF statement_timestamp() = transaction_timestamp() THEN
    RAISE EXCEPTION 'run this migration inside one transaction: psql --single-transaction';
  END IF;
END
$guard$;

-- Guard 2: the live policy must be exactly the audited one (no drift since 2026-12-10).
DO $pre$
DECLARE
  p record;
  expected_qual constant text :=
    '((current_app_user_role() = ''admin''::user_role) OR (id = current_app_user_id()) OR ((current_app_user_role() = ''ed''::user_role) AND (team_id = current_app_team_id())))';
BEGIN
  SELECT * INTO p FROM pg_catalog.pg_policies
   WHERE schemaname = 'public' AND tablename = 'users' AND policyname = 'users_select_policy';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'users_select_policy not found; aborting';
  END IF;
  IF p.cmd <> 'SELECT' OR p.permissive <> 'PERMISSIVE' OR p.roles <> ARRAY['hrdb_app']::name[]
     OR p.with_check IS NOT NULL THEN
    RAISE EXCEPTION 'users_select_policy shape changed (cmd=%, permissive=%, roles=%); aborting',
      p.cmd, p.permissive, p.roles;
  END IF;
  IF regexp_replace(p.qual, '\s+', ' ', 'g') <> expected_qual THEN
    RAISE EXCEPTION 'users_select_policy differs from the audited definition; aborting. Live: %', p.qual;
  END IF;
  IF to_regprocedure('public.current_app_user_role()') IS NULL
     OR to_regprocedure('public.current_app_user_id()') IS NULL
     OR to_regprocedure('public.current_app_team_id()') IS NULL THEN
    RAISE EXCEPTION 'identity helper functions missing; aborting';
  END IF;
END
$pre$;

-- The change. ALTER POLICY keeps the policy's name, command and permissive mode; TO restates the
-- existing role list so it cannot change.
ALTER POLICY users_select_policy ON public.users
  TO hrdb_app
  USING (
    -- Admin: every user row. (unchanged)
    (public.current_app_user_role() = 'admin'::public.user_role)
    -- Self: own row, ONLY while the caller is an existing, active user. (changed)
    OR (id = public.current_app_user_id() AND public.current_app_user_role() IS NOT NULL)
    -- ED: rows of their own team. (unchanged)
    OR (public.current_app_user_role() = 'ed'::public.user_role
        AND team_id = public.current_app_team_id())
  );

-- Guard 3: verify the result before the transaction can commit.
DO $post$
DECLARE
  p record;
  q text;
BEGIN
  SELECT * INTO p FROM pg_catalog.pg_policies
   WHERE schemaname = 'public' AND tablename = 'users' AND policyname = 'users_select_policy';
  q := regexp_replace(p.qual, '\s+', ' ', 'g');
  IF p.cmd <> 'SELECT' OR p.permissive <> 'PERMISSIVE' OR p.roles <> ARRAY['hrdb_app']::name[]
     OR p.with_check IS NOT NULL
     OR position('current_app_user_role() IS NOT NULL' IN q) = 0
     OR (SELECT count(*) FROM pg_catalog.pg_policies WHERE schemaname = 'public') <> 6 THEN
    RAISE EXCEPTION 'post-check failed; transaction will roll back. Policy now: %', p.qual;
  END IF;
  RAISE NOTICE 'migration 0001 ok: users_select_policy = %', q;
END
$post$;
