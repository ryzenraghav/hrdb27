-- =============================================================================
-- HRDB live database (hrdb27) - migration 0007
-- Permanent invariant: exactly two active Admins (decision Q-18, approved 2026-12-12).
--
-- STATUS: written for review. NOT APPLIED to hrdb27.
-- Apply (as postgres), only after a backup and explicit approval:
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/migrations/20261212_0007_two_active_admins.sql
-- Roll back: db/rollback/20261212_0007_two_active_admins.down.sql
-- Tests:     tests/db/admin_invariant/run_admin_invariant_test.sh (throwaway clusters only)
--
-- RULE: every transaction that inserts a user, or that creates, removes, promotes, demotes,
-- activates or deactivates an admin, must COMMIT with exactly two active admins - or with no users
-- at all (the empty database before the initial seed, or after a whole-database recovery).
--
-- HOW:
--   * Three constraint triggers on public.users, DEFERRABLE INITIALLY DEFERRED, so the rule is
--     checked once the transaction's own changes are complete. Replacing an admin (appoint the new
--     one, deactivate or demote the old one) therefore works in ONE transaction, and any other
--     combination fails at COMMIT and rolls back everything, leaving the original two admins.
--       AFTER INSERT                       every new user (no user can be added while the rule fails)
--       AFTER UPDATE OF role, is_active    only when an admin is involved and role or is_active changes
--       AFTER DELETE                       only when the deleted row was an admin
--   * Concurrency: the check takes a transaction-level advisory lock before counting, so checks
--     run one at a time; under READ COMMITTED each count then sees every transaction that
--     committed before it, and two transactions can never both pass on stale counts (for example
--     two first-time seeds of an empty table). REPEATABLE READ is refused for these changes,
--     because its snapshot cannot see a concurrent commit; SERIALIZABLE is protected by SSI.
--     The backend uses READ COMMITTED (the server default).
--   * The function is SECURITY DEFINER (owner postgres, search_path pg_catalog, pg_temp, every name
--     schema-qualified), so the count is the same for every caller and is never narrowed by RLS.
--     PUBLIC's EXECUTE is revoked (trigger functions need none; this stops it being attached to a
--     temporary table). hrdb_app does not own public.users, so it can neither drop nor disable the
--     triggers, and cannot set session_replication_role.
--
-- PRE-CHECKS: run as postgres in one transaction; 0006 applied (the migration order); 0007 not yet
-- applied; and the CURRENT data already satisfies the rule (no users, or exactly two active admins).
-- NOT CHANGED: tables, columns, constraints other than the three new trigger constraints, policies,
-- grants, existing functions and triggers. No data is changed.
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
  v_users bigint;
  v_admins bigint;
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'run as postgres, not %', current_user;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgname = 'trg_users_revoke_sessions_on_deactivation') THEN
    RAISE EXCEPTION 'migration 0006 must be applied first';
  END IF;
  IF pg_catalog.to_regprocedure('public.enforce_two_active_admins()') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgname LIKE 'trg_users_two_active_admins%') THEN
    RAISE EXCEPTION 'migration 0007 is applied already';
  END IF;
  LOCK TABLE public.users IN SHARE ROW EXCLUSIVE MODE;
  SELECT count(*), count(*) FILTER (WHERE u.role = 'admin' AND u.is_active)
    INTO v_users, v_admins FROM public.users u;
  IF v_users > 0 AND v_admins <> 2 THEN
    RAISE EXCEPTION 'the current data breaks the rule: % active admin(s) among % user(s); fix that first', v_admins, v_users;
  END IF;
END
$pre$;

CREATE FUNCTION public.enforce_two_active_admins()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_users bigint;
  v_admins bigint;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') = 'repeatable read' THEN
    RAISE EXCEPTION 'HRDB admin rule: changes to users must run at READ COMMITTED or SERIALIZABLE isolation'
      USING ERRCODE = '55000';
  END IF;
  -- One check at a time, cluster-wide key 2026121207 (documented in db/README.md). Under READ
  -- COMMITTED the count below takes a new snapshot after the lock is granted.
  PERFORM pg_catalog.pg_advisory_xact_lock(2026121207);
  SELECT count(*), count(*) FILTER (WHERE u.role = 'admin' AND u.is_active)
    INTO v_users, v_admins
    FROM public.users u;
  IF v_users > 0 AND v_admins <> 2 THEN
    RAISE EXCEPTION 'HRDB requires exactly two active admins (this change leaves %)', v_admins
      USING ERRCODE = 'P0001',
            HINT = 'Replace an admin in one transaction: appoint the replacement and deactivate the outgoing admin together.';
  END IF;
  RETURN NULL;
END
$fn$;

REVOKE ALL ON FUNCTION public.enforce_two_active_admins() FROM PUBLIC;

COMMENT ON FUNCTION public.enforce_two_active_admins() IS
  'HRDB migration 0007: at commit, users must be empty or have exactly two active admins.';

CREATE CONSTRAINT TRIGGER trg_users_two_active_admins_ins
  AFTER INSERT ON public.users
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_two_active_admins();

CREATE CONSTRAINT TRIGGER trg_users_two_active_admins_upd
  AFTER UPDATE OF role, is_active ON public.users
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN ((OLD.role = 'admin' OR NEW.role = 'admin')
        AND (OLD.role IS DISTINCT FROM NEW.role OR OLD.is_active IS DISTINCT FROM NEW.is_active))
  EXECUTE FUNCTION public.enforce_two_active_admins();

CREATE CONSTRAINT TRIGGER trg_users_two_active_admins_del
  AFTER DELETE ON public.users
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (OLD.role = 'admin')
  EXECUTE FUNCTION public.enforce_two_active_admins();

DO $post$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid = 'public.enforce_two_active_admins()'::regprocedure
       AND (NOT p.prosecdef OR p.proowner <> 'postgres'::regrole
            OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
            OR p.proacl IS NULL
            OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 OR a.grantee = 'hrdb_app'::regrole))) THEN
    RAISE EXCEPTION 'post-check: enforce_two_active_admins is not locked down';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_trigger t
       WHERE t.tgrelid = 'public.users'::regclass AND t.tgname LIKE 'trg_users_two_active_admins%'
         AND t.tgenabled = 'O' AND t.tgdeferrable AND t.tginitdeferred AND t.tgconstraint <> 0
         AND t.tgfoid = 'public.enforce_two_active_admins()'::regprocedure) <> 3 THEN
    RAISE EXCEPTION 'post-check: expected 3 enabled, deferred constraint triggers';
  END IF;
  IF pg_catalog.pg_has_role('hrdb_app', 'postgres', 'MEMBER')
     OR pg_catalog.has_table_privilege('hrdb_app', 'public.users', 'TRIGGER') THEN
    RAISE EXCEPTION 'post-check: hrdb_app must not be able to alter the triggers';
  END IF;
  RAISE NOTICE 'migration 0007: exactly two active admins are required at commit; post-checks passed';
END
$post$;
