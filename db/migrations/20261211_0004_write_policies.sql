-- =============================================================================
-- HRDB live database (hrdb27) - migration 0004
-- Write permissions for the application role (backend step B4).
--
-- STATUS: written for review. NOT APPLIED.
-- Apply (as postgres), only after a backup and explicit approval:
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/migrations/20261211_0004_write_policies.sql
-- Roll back: db/rollback/20261211_0004_write_policies.down.sql
-- Tests:     tests/db/write_policies_migration_test.sql (applies, verifies, rolls back; never commits)
--
-- BEFORE (audited 2026-12-11): hrdb_app has SELECT on the six tables and nothing else; the six
-- policies are all SELECT policies. No write is possible.
--
-- WHO MAY WRITE WHAT (identity = public.current_app_user_id(), set per transaction by the backend
-- from the server-side session; role/team come from the users row, active users only)
--
--   contacts  INSERT  admin: owner = any active member/ED.  ED: owner = an active member of the ED's
--                     own team, or the ED.  member: never.
--             UPDATE  member: own contacts only, and owner_id cannot change (no assigning).
--                     ED: contacts owned by anyone in the ED's team; may reassign within the team.
--                     admin: any contact; may reassign to any active member/ED.
--             DELETE  nobody (history references contacts with ON DELETE RESTRICT).
--   status_history    nobody writes directly. Rows are added only by the existing trigger
--                     record_contact_history, which now runs as its owner. Append-only even for
--                     postgres: UPDATE and DELETE are refused by a new trigger (except the
--                     ON DELETE SET NULL of changed_by when a user row is deleted).
--   uploads   INSERT  ED: for an active member/ED of the ED's team.  admin: for any active member/ED.
--                     No UPDATE or DELETE: an upload row is an audit record.
--   hr_pitch  INSERT/UPDATE/DELETE  EDs and admins.
--   users     INSERT/UPDATE  admin only; @svce.ac.in lower-case emails; an admin cannot demote or
--                     deactivate themselves. google_sub, id, created_at are not writable.
--   teams     INSERT/UPDATE  admin only. No DELETE.
--
-- ACTOR ATTRIBUTION cannot come from the client:
--   contacts.created_by, uploads.uploaded_by, hr_pitch.updated_by and status_history.changed_by are
--   NOT in hrdb_app's column grants, and BEFORE triggers stamp them with current_app_user_id().
--   Timestamps (created_at, updated_at, changed_at) are not writable either.
--
-- PRIVILEGES: column-level grants, so hrdb_app can write only the listed columns. No DELETE except
-- hr_pitch. No TRUNCATE, REFERENCES or TRIGGER. RLS stays enabled; nothing bypasses it.
--
-- NEW FUNCTIONS (trigger functions, SECURITY DEFINER, owner postgres, search_path pinned to
-- pg_catalog, pg_temp, all names schema-qualified; PUBLIC's EXECUTE revoked):
--   public.contacts_write_guard()       stamps created_by; validates owner changes
--   public.stamp_upload_actor()         stamps uploaded_by and created_at
--   public.stamp_hr_pitch_actor()       stamps updated_by
--   public.status_history_append_only() refuses UPDATE/DELETE
-- CHANGED FUNCTION (body unchanged): public.record_contact_history becomes SECURITY DEFINER with
--   search_path = pg_catalog, public, pg_temp, so the history row is written even though hrdb_app
--   has no INSERT on status_history. The actor is still read from app.user_id.
--
-- NOT CHANGED: the six SELECT policies, the existing helper functions, constraints, indexes,
-- existing triggers, roles, hrdb_auth.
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

-- Preconditions as audited on 2026-12-11.
DO $pre$
DECLARE
  t text;
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'run as postgres (owner of the public tables), not %', current_user;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'hrdb_app' AND NOT rolsuper AND NOT rolbypassrls) THEN
    RAISE EXCEPTION 'role hrdb_app is missing or is not a restricted role';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'hrdb_auth') THEN
    RAISE EXCEPTION 'migration 0003 (hrdb_auth) must be applied first';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_policies WHERE schemaname = 'public') <> 6
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_policies WHERE schemaname = 'public' AND cmd <> 'SELECT') THEN
    RAISE EXCEPTION 'expected exactly the 6 SELECT policies in schema public: migration 0004 applied already, or drift';
  END IF;
  FOREACH t IN ARRAY ARRAY['users', 'teams', 'contacts', 'status_history', 'uploads', 'hr_pitch'] LOOP
    IF NOT pg_catalog.has_table_privilege('hrdb_app', 'public.' || t, 'SELECT')
       OR pg_catalog.has_table_privilege('hrdb_app', 'public.' || t, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
       OR pg_catalog.has_any_column_privilege('hrdb_app', 'public.' || t, 'INSERT, UPDATE, REFERENCES') THEN
      RAISE EXCEPTION 'hrdb_app privileges on public.% are not SELECT-only as audited', t;
    END IF;
    IF NOT (SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = ('public.' || t)::regclass) THEN
      RAISE EXCEPTION 'row level security is not enabled on public.%', t;
    END IF;
  END LOOP;
  IF (SELECT prosecdef FROM pg_catalog.pg_proc WHERE oid = 'public.record_contact_history()'::regprocedure) THEN
    RAISE EXCEPTION 'record_contact_history is already SECURITY DEFINER';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgname = 'trg_contact_history' AND tgrelid = 'public.contacts'::regclass) THEN
    RAISE EXCEPTION 'expected trigger trg_contact_history on public.contacts';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc WHERE pronamespace = 'public'::regnamespace
              AND proname IN ('contacts_write_guard', 'stamp_upload_actor', 'stamp_hr_pitch_actor', 'status_history_append_only')) THEN
    RAISE EXCEPTION 'a function this migration creates already exists';
  END IF;
END
$pre$;

-- -----------------------------------------------------------------------------
-- 1. Trigger functions
-- -----------------------------------------------------------------------------

-- Contacts: stamp the creator and validate every owner assignment made through the application.
-- Writes without an application identity (postgres maintenance, fixtures) are not checked here;
-- hrdb_app cannot write without one (every write policy requires an active role).
CREATE FUNCTION public.contacts_write_guard()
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

-- Uploads: the uploader and the time are always the server's.
CREATE FUNCTION public.stamp_upload_actor()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF public.current_app_user_role() IS NOT NULL THEN
    NEW.uploaded_by := public.current_app_user_id();
    NEW.created_at := pg_catalog.now();
  END IF;
  RETURN NEW;
END
$fn$;

-- HR pitch: the last editor is always the server's identity.
CREATE FUNCTION public.stamp_hr_pitch_actor()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF public.current_app_user_role() IS NOT NULL THEN
    NEW.updated_by := public.current_app_user_id();
  END IF;
  RETURN NEW;
END
$fn$;

-- status_history is append-only for everyone. The one UPDATE allowed is the foreign key action
-- ON DELETE SET NULL on changed_by (a user row deleted by an administrator).
CREATE FUNCTION public.status_history_append_only()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.changed_by IS NULL AND OLD.changed_by IS NOT NULL
     AND (NEW.id, NEW.contact_id, NEW.old_status, NEW.new_status, NEW.note, NEW.changed_at)
         IS NOT DISTINCT FROM (OLD.id, OLD.contact_id, OLD.old_status, OLD.new_status, OLD.note, OLD.changed_at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'status_history is append-only: % is not allowed', TG_OP USING ERRCODE = '42501';
END
$fn$;

REVOKE ALL ON FUNCTION public.contacts_write_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.stamp_upload_actor() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.stamp_hr_pitch_actor() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.status_history_append_only() FROM PUBLIC;

-- The history trigger must write status_history although hrdb_app cannot. Body unchanged; its
-- unqualified table name resolves through the pinned path (pg_temp last: no shadowing).
ALTER FUNCTION public.record_contact_history() SECURITY DEFINER;
ALTER FUNCTION public.record_contact_history() SET search_path = pg_catalog, public, pg_temp;
REVOKE ALL ON FUNCTION public.record_contact_history() FROM PUBLIC;

-- -----------------------------------------------------------------------------
-- 2. Triggers
-- -----------------------------------------------------------------------------
CREATE TRIGGER trg_contacts_write_guard
  BEFORE INSERT OR UPDATE ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION public.contacts_write_guard();

CREATE TRIGGER trg_uploads_stamp_actor
  BEFORE INSERT ON public.uploads
  FOR EACH ROW EXECUTE FUNCTION public.stamp_upload_actor();

CREATE TRIGGER trg_hr_pitch_stamp_actor
  BEFORE INSERT OR UPDATE ON public.hr_pitch
  FOR EACH ROW EXECUTE FUNCTION public.stamp_hr_pitch_actor();

CREATE TRIGGER trg_status_history_append_only
  BEFORE UPDATE OR DELETE ON public.status_history
  FOR EACH ROW EXECUTE FUNCTION public.status_history_append_only();

-- -----------------------------------------------------------------------------
-- 3. Column-level grants to hrdb_app (least privilege)
-- -----------------------------------------------------------------------------
GRANT INSERT (owner_id, hr_name, company, phone, email, interview_mode, hr_count, transport,
              internship, address, status, follow_up_date, notes)
  ON public.contacts TO hrdb_app;
GRANT UPDATE (owner_id, hr_name, company, phone, email, interview_mode, hr_count, transport,
              internship, address, status, follow_up_date, notes)
  ON public.contacts TO hrdb_app;

GRANT INSERT (for_member_id, file_name, rows_total, rows_added, rows_skipped) ON public.uploads TO hrdb_app;

GRANT INSERT (section_title, body, display_order) ON public.hr_pitch TO hrdb_app;
GRANT UPDATE (section_title, body, display_order) ON public.hr_pitch TO hrdb_app;
GRANT DELETE ON public.hr_pitch TO hrdb_app;

GRANT INSERT (name, email, role, team_id, is_active) ON public.users TO hrdb_app;
GRANT UPDATE (name, email, role, team_id, is_active) ON public.users TO hrdb_app;

GRANT INSERT (name, ed_id) ON public.teams TO hrdb_app;
GRANT UPDATE (name, ed_id) ON public.teams TO hrdb_app;

-- -----------------------------------------------------------------------------
-- 4. Write policies (the SELECT policies are untouched). All TO hrdb_app. Every one requires an
--    active role: current_app_user_role() is NULL for unknown and inactive users.
-- -----------------------------------------------------------------------------

-- contacts -------------------------------------------------------------------
CREATE POLICY contacts_insert_policy ON public.contacts
  FOR INSERT TO hrdb_app
  WITH CHECK (
    public.current_app_user_role() = 'admin'
    OR (public.current_app_user_role() = 'ed'
        AND EXISTS (SELECT 1 FROM public.users u
                     WHERE u.id = contacts.owner_id AND u.team_id = public.current_app_team_id()))
  );

CREATE POLICY contacts_update_policy ON public.contacts
  FOR UPDATE TO hrdb_app
  USING (
    public.current_app_user_role() = 'admin'
    OR (public.current_app_user_role() = 'ed'
        AND EXISTS (SELECT 1 FROM public.users u
                     WHERE u.id = contacts.owner_id AND u.team_id = public.current_app_team_id()))
    OR (public.current_app_user_role() = 'member' AND contacts.owner_id = public.current_app_user_id())
  )
  WITH CHECK (
    public.current_app_user_role() = 'admin'
    OR (public.current_app_user_role() = 'ed'
        AND EXISTS (SELECT 1 FROM public.users u
                     WHERE u.id = contacts.owner_id AND u.team_id = public.current_app_team_id()))
    OR (public.current_app_user_role() = 'member' AND contacts.owner_id = public.current_app_user_id())
  );

-- uploads --------------------------------------------------------------------
CREATE POLICY uploads_insert_policy ON public.uploads
  FOR INSERT TO hrdb_app
  WITH CHECK (
    uploads.uploaded_by = public.current_app_user_id()
    AND uploads.for_member_id IS NOT NULL
    AND (
      (public.current_app_user_role() = 'admin'
       AND EXISTS (SELECT 1 FROM public.users u
                    WHERE u.id = uploads.for_member_id AND u.is_active AND u.role IN ('member', 'ed')))
      OR (public.current_app_user_role() = 'ed'
          AND EXISTS (SELECT 1 FROM public.users u
                       WHERE u.id = uploads.for_member_id AND u.is_active AND u.role IN ('member', 'ed')
                         AND u.team_id = public.current_app_team_id()))
    )
  );

-- hr_pitch -------------------------------------------------------------------
CREATE POLICY hr_pitch_insert_policy ON public.hr_pitch
  FOR INSERT TO hrdb_app
  WITH CHECK (public.current_app_user_role() IN ('ed', 'admin')
              AND hr_pitch.updated_by = public.current_app_user_id());

CREATE POLICY hr_pitch_update_policy ON public.hr_pitch
  FOR UPDATE TO hrdb_app
  USING (public.current_app_user_role() IN ('ed', 'admin'))
  WITH CHECK (public.current_app_user_role() IN ('ed', 'admin')
              AND hr_pitch.updated_by = public.current_app_user_id());

CREATE POLICY hr_pitch_delete_policy ON public.hr_pitch
  FOR DELETE TO hrdb_app
  USING (public.current_app_user_role() IN ('ed', 'admin'));

-- users (admin) --------------------------------------------------------------
CREATE POLICY users_insert_policy ON public.users
  FOR INSERT TO hrdb_app
  WITH CHECK (
    public.current_app_user_role() = 'admin'
    AND users.email = lower(btrim(users.email))
    AND users.email ~ '^[^@[:space:]]+@svce\.ac\.in$'
    AND users.google_sub IS NULL
  );

CREATE POLICY users_update_policy ON public.users
  FOR UPDATE TO hrdb_app
  USING (public.current_app_user_role() = 'admin')
  WITH CHECK (
    public.current_app_user_role() = 'admin'
    AND users.email = lower(btrim(users.email))
    AND users.email ~ '^[^@[:space:]]+@svce\.ac\.in$'
    -- An admin cannot lock themselves out.
    AND (users.id <> public.current_app_user_id() OR (users.role = 'admin' AND users.is_active))
  );

-- teams (admin) --------------------------------------------------------------
CREATE POLICY teams_insert_policy ON public.teams
  FOR INSERT TO hrdb_app
  WITH CHECK (public.current_app_user_role() = 'admin');

CREATE POLICY teams_update_policy ON public.teams
  FOR UPDATE TO hrdb_app
  USING (public.current_app_user_role() = 'admin')
  WITH CHECK (public.current_app_user_role() = 'admin');

-- -----------------------------------------------------------------------------
-- 5. Post-checks
-- -----------------------------------------------------------------------------
DO $post$
DECLARE
  n int;
BEGIN
  SELECT count(*) INTO n FROM pg_catalog.pg_policies WHERE schemaname = 'public';
  IF n <> 16 THEN RAISE EXCEPTION 'post-check: expected 16 policies in public, found %', n; END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_policies WHERE schemaname = 'public' AND roles <> '{hrdb_app}') THEN
    RAISE EXCEPTION 'post-check: every policy must apply to hrdb_app only';
  END IF;

  -- No table-level write privilege except DELETE on hr_pitch; nothing on status_history.
  IF pg_catalog.has_table_privilege('hrdb_app', 'public.status_history', 'INSERT, UPDATE, DELETE, TRUNCATE')
     OR pg_catalog.has_any_column_privilege('hrdb_app', 'public.status_history', 'INSERT, UPDATE') THEN
    RAISE EXCEPTION 'post-check: hrdb_app must not be able to write status_history';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(ARRAY['users','teams','contacts','uploads']) t
              WHERE pg_catalog.has_table_privilege('hrdb_app', 'public.' || t, 'DELETE, TRUNCATE, REFERENCES, TRIGGER')) THEN
    RAISE EXCEPTION 'post-check: unexpected DELETE/TRUNCATE/REFERENCES/TRIGGER privilege';
  END IF;
  IF pg_catalog.has_column_privilege('hrdb_app', 'public.contacts', 'created_by', 'INSERT')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.contacts', 'created_by', 'UPDATE')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.uploads', 'uploaded_by', 'INSERT')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.hr_pitch', 'updated_by', 'INSERT')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.hr_pitch', 'updated_by', 'UPDATE')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.users', 'google_sub', 'UPDATE')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.users', 'id', 'UPDATE')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.contacts', 'id', 'UPDATE') THEN
    RAISE EXCEPTION 'post-check: an actor, identity or key column is writable by hrdb_app';
  END IF;

  -- New and altered functions: definer, owned by postgres, pinned path, no PUBLIC execute.
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
     WHERE p.oid IN ('public.contacts_write_guard()'::regprocedure, 'public.stamp_upload_actor()'::regprocedure,
                     'public.stamp_hr_pitch_actor()'::regprocedure, 'public.status_history_append_only()'::regprocedure,
                     'public.record_contact_history()'::regprocedure)
       AND (NOT p.prosecdef OR p.proowner <> 'postgres'::regrole OR p.proconfig IS NULL
            OR NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=pg_catalog,%pg_temp')
            OR p.proacl IS NULL
            OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0))) THEN
    RAISE EXCEPTION 'post-check: a trigger function is not locked down';
  END IF;

  SELECT count(*) INTO n FROM pg_catalog.pg_trigger
   WHERE NOT tgisinternal AND tgrelid IN ('public.contacts'::regclass, 'public.uploads'::regclass,
                                          'public.hr_pitch'::regclass, 'public.status_history'::regclass,
                                          'public.users'::regclass, 'public.teams'::regclass);
  IF n <> 9 THEN RAISE EXCEPTION 'post-check: expected 9 triggers on the public tables, found %', n; END IF;

  RAISE NOTICE 'migration 0004: 10 write policies, column grants and 4 trigger functions added; post-checks passed';
END
$post$;
