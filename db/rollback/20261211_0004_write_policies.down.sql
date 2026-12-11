-- =============================================================================
-- HRDB live database (hrdb27) - ROLLBACK of migration 0004 (write policies).
-- Returns hrdb_app to SELECT-only and record_contact_history to its original form.
-- Data written through the application while 0004 was live is KEPT (no data is deleted).
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/rollback/20261211_0004_write_policies.down.sql
-- Roll back 0004 BEFORE 0003 (0003's rollback expects exactly 6 policies in public).
-- =============================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $guard$
BEGIN
  IF statement_timestamp() = transaction_timestamp() THEN
    RAISE EXCEPTION 'run this rollback inside one transaction: psql --single-transaction';
  END IF;
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'run as postgres, not %', current_user;
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_policies WHERE schemaname = 'public') <> 16
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc WHERE oid = 'public.record_contact_history()'::regprocedure AND prosecdef) THEN
    RAISE EXCEPTION 'migration 0004 does not appear to be applied (expected 16 policies and a SECURITY DEFINER history trigger)';
  END IF;
END
$guard$;

DROP POLICY contacts_insert_policy ON public.contacts;
DROP POLICY contacts_update_policy ON public.contacts;
DROP POLICY uploads_insert_policy ON public.uploads;
DROP POLICY hr_pitch_insert_policy ON public.hr_pitch;
DROP POLICY hr_pitch_update_policy ON public.hr_pitch;
DROP POLICY hr_pitch_delete_policy ON public.hr_pitch;
DROP POLICY users_insert_policy ON public.users;
DROP POLICY users_update_policy ON public.users;
DROP POLICY teams_insert_policy ON public.teams;
DROP POLICY teams_update_policy ON public.teams;

-- Revoking a table privilege also revokes the matching column privileges.
REVOKE INSERT, UPDATE ON public.contacts FROM hrdb_app;
REVOKE INSERT ON public.uploads FROM hrdb_app;
REVOKE INSERT, UPDATE, DELETE ON public.hr_pitch FROM hrdb_app;
REVOKE INSERT, UPDATE ON public.users FROM hrdb_app;
REVOKE INSERT, UPDATE ON public.teams FROM hrdb_app;

DROP TRIGGER trg_contacts_write_guard ON public.contacts;
DROP TRIGGER trg_uploads_stamp_actor ON public.uploads;
DROP TRIGGER trg_hr_pitch_stamp_actor ON public.hr_pitch;
DROP TRIGGER trg_status_history_append_only ON public.status_history;

DROP FUNCTION public.contacts_write_guard();
DROP FUNCTION public.stamp_upload_actor();
DROP FUNCTION public.stamp_hr_pitch_actor();
DROP FUNCTION public.status_history_append_only();

ALTER FUNCTION public.record_contact_history() SECURITY INVOKER;
ALTER FUNCTION public.record_contact_history() RESET search_path;
-- Restores the default privilege (PUBLIC may execute). PostgreSQL then stores it as an explicit
-- list {=X/postgres,postgres=X/postgres} instead of NULL: same effective privileges.
GRANT EXECUTE ON FUNCTION public.record_contact_history() TO PUBLIC;

DO $post$
DECLARE
  t text;
BEGIN
  IF (SELECT count(*) FROM pg_catalog.pg_policies WHERE schemaname = 'public') <> 6
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_policies WHERE schemaname = 'public' AND cmd <> 'SELECT') THEN
    RAISE EXCEPTION 'rollback post-check: expected the 6 SELECT policies only';
  END IF;
  FOREACH t IN ARRAY ARRAY['users', 'teams', 'contacts', 'status_history', 'uploads', 'hr_pitch'] LOOP
    IF pg_catalog.has_table_privilege('hrdb_app', 'public.' || t, 'INSERT, UPDATE, DELETE, TRUNCATE')
       OR pg_catalog.has_any_column_privilege('hrdb_app', 'public.' || t, 'INSERT, UPDATE')
       OR NOT pg_catalog.has_table_privilege('hrdb_app', 'public.' || t, 'SELECT') THEN
      RAISE EXCEPTION 'rollback post-check: hrdb_app is not SELECT-only on public.%', t;
    END IF;
  END LOOP;
  IF (SELECT prosecdef OR proconfig IS NOT NULL FROM pg_catalog.pg_proc WHERE oid = 'public.record_contact_history()'::regprocedure) THEN
    RAISE EXCEPTION 'rollback post-check: record_contact_history not restored';
  END IF;
  RAISE NOTICE 'rollback 0004: write policies, grants and trigger functions removed; hrdb_app is SELECT-only again';
END
$post$;
