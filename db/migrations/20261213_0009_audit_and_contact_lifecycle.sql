\set ON_ERROR_STOP on
-- =============================================================================
-- HRDB live database (hrdb27) - migration 0009
-- Admin audit log, contact soft deletion and import records (Stage 4).
--
-- STATUS: written for review. NOT APPLIED to hrdb27.
-- Apply (as postgres), only after 0008, a backup and explicit approval:
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/migrations/20261213_0009_audit_and_contact_lifecycle.sql
-- Roll back: db/rollback/20261213_0009_audit_and_contact_lifecycle.down.sql
-- Tests:     tests/db/stage4/run_stage4_test.sh (throwaway clusters only)
--
-- 1. AUDIT LOG (Stage 4 feature 1; design AUDIT_AND_HISTORY.md, Q-35, Q-36, Q-54)
--    Table public.audit_log: who (actor_id, or system_actor for work outside the application),
--    when (occurred_at), what (action, entity_type, entity_id) and the relevant before/after
--    values. Never passwords, tokens, Google ids, emails or HR contact details.
--    - Append-only for everyone, the owner included: UPDATE, DELETE and TRUNCATE are refused by
--      triggers; hrdb_app has no UPDATE/DELETE/TRUNCATE privilege.
--    - The actor and the time are stamped by a trigger from the transaction's identity, never
--      taken from the inserting statement. Rows need exactly one of actor_id, system_actor.
--    - Written by triggers for changes to users, teams, hr_pitch and contact deletion/restore.
--      hrdb_app may insert only the application events that have no table change of their own
--      (exports, imports, bulk transfers, handovers, Admin replacement), as the signed-in user,
--      with a role that may perform them (RLS).
--    - Only admins can read it (RLS).
-- 2. CONTACT SOFT DELETION (feature 2; Q-4, Q-5, Q-29, Q-50; design SECURITY_AND_PERMISSIONS.md §8)
--    - contacts.deleted_at, deleted_by, delete_reason (required, 3-500 characters).
--    - Deleted contacts are hidden from everyone through the existing RLS policies (select and
--      update gain "deleted_at IS NULL"), so every existing read, dashboard and transfer ignores
--      them. Status history stays attached (contacts are never hard-deleted; history keeps its
--      ON DELETE RESTRICT foreign key) and becomes visible again on restore.
--    - The unique phone/email indexes become partial (deleted contacts free their phone and
--      email, Q-5); a restore that would collide is refused.
--    - Three locked-down SECURITY DEFINER functions, EXECUTE granted to hrdb_app only:
--        contact_soft_delete(id, version, reason): ED (own team) or admin; never a Blacklisted
--          contact (Q-4); the version must be current (D-3).
--        contact_restore(id): admin only (Q-5).
--        contacts_deleted_list(limit, offset): admin only (Q-29).
--    - hrdb_app gets no column privilege on the deleted_* columns.
-- 3. IMPORT RECORDS (feature 5)
--    - uploads.import_key uuid UNIQUE: one record per committed import; a retried commit finds it.
--    - A member may record an import for themselves (uploads_insert_policy gains that branch, and
--      only with an import_key); EDs and admins are unchanged.
--
-- PRE-CHECKS: one transaction; postgres; 0008 applied; 0009 not applied.
-- NOT CHANGED: existing data, the other policies and grants, existing functions and triggers.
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
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'run as postgres, not %', current_user;
  END IF;
  IF pg_catalog.to_regprocedure('public.contacts_bump_version()') IS NULL THEN
    RAISE EXCEPTION 'migration 0008 must be applied first';
  END IF;
  IF pg_catalog.to_regclass('public.audit_log') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                 WHERE attrelid = 'public.contacts'::regclass AND attname = 'deleted_at' AND NOT attisdropped)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                 WHERE attrelid = 'public.uploads'::regclass AND attname = 'import_key' AND NOT attisdropped)
     OR pg_catalog.to_regprocedure('public.audit_log_stamp()') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.audit_log_append_only()') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.audit_admin_change()') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.audit_contact_deletion()') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.contact_soft_delete(uuid, integer, text)') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.contact_restore(uuid)') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.contacts_deleted_list(integer, integer)') IS NOT NULL THEN
    RAISE EXCEPTION 'migration 0009 is applied already (or partly)';
  END IF;
END
$pre$;

-- =============================================================================
-- 1. Audit log
-- =============================================================================
CREATE TABLE public.audit_log (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  actor_id     uuid,
  system_actor text,
  action       text NOT NULL,
  entity_type  text NOT NULL,
  entity_id    uuid,
  before       jsonb,
  after        jsonb,
  details      jsonb,
  CONSTRAINT audit_log_attribution CHECK (num_nonnulls(actor_id, system_actor) = 1),
  CONSTRAINT audit_log_system_actor_text CHECK (system_actor IS NULL OR system_actor ~ '^[[:print:]]{1,100}$'),
  CONSTRAINT audit_log_action_format CHECK (action ~ '^[a-z_]{1,40}\.[a-z_]{1,40}$'),
  CONSTRAINT audit_log_entity_type CHECK (entity_type IN ('user', 'team', 'hr_pitch_section', 'contact', 'transfer', 'export', 'upload')),
  CONSTRAINT audit_log_json_objects CHECK (
    (before IS NULL OR jsonb_typeof(before) = 'object')
    AND (after IS NULL OR jsonb_typeof(after) = 'object')
    AND (details IS NULL OR jsonb_typeof(details) = 'object')),
  CONSTRAINT audit_log_size CHECK (
    octet_length(coalesce(before::text, '')) + octet_length(coalesce(after::text, ''))
      + octet_length(coalesce(details::text, '')) <= 262144)
);
-- actor_id deliberately has no foreign key: an audit row must never stop a user row from being
-- recovered, and it must never be updated by ON DELETE SET NULL. Users are never deleted by the
-- application, so the id stays resolvable.

COMMENT ON TABLE public.audit_log IS
  'HRDB migration 0009: append-only record of administrative actions (Stage 4). Admin read only; written by triggers and, for application events, by hrdb_app as the signed-in user.';

CREATE INDEX audit_log_occurred_idx ON public.audit_log (occurred_at DESC, id DESC);
CREATE INDEX audit_log_entity_idx ON public.audit_log (entity_type, entity_id, occurred_at DESC);
CREATE INDEX audit_log_actor_idx ON public.audit_log (actor_id, occurred_at DESC) WHERE actor_id IS NOT NULL;

-- Stamps who and when. Runs for every insert (from triggers and from hrdb_app alike), so the
-- values in the INSERT statement are ignored. Outside the application (no app.user_id) the
-- actor is the declared hrdb.system_actor, or else the database login itself (Q-54: never
-- anonymous).
CREATE FUNCTION public.audit_log_stamp()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_actor uuid := public.current_app_user_id();
BEGIN
  NEW.occurred_at := pg_catalog.now();
  IF v_actor IS NOT NULL THEN
    NEW.actor_id := v_actor;
    NEW.system_actor := NULL;
  ELSE
    NEW.actor_id := NULL;
    NEW.system_actor := pg_catalog.left(coalesce(
      NULLIF(pg_catalog.btrim(pg_catalog.current_setting('hrdb.system_actor', true)), ''),
      'db:' || session_user), 100);
  END IF;
  RETURN NEW;
END
$fn$;

REVOKE ALL ON FUNCTION public.audit_log_stamp() FROM PUBLIC;
COMMENT ON FUNCTION public.audit_log_stamp() IS
  'HRDB migration 0009: stamps audit_log.occurred_at and the actor (app.user_id, else hrdb.system_actor, else the login).';

CREATE TRIGGER trg_audit_log_stamp
  BEFORE INSERT ON public.audit_log
  FOR EACH ROW
  EXECUTE FUNCTION public.audit_log_stamp();

CREATE FUNCTION public.audit_log_append_only()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY INVOKER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only: % is not allowed', TG_OP USING ERRCODE = '42501';
END
$fn$;

REVOKE ALL ON FUNCTION public.audit_log_append_only() FROM PUBLIC;
COMMENT ON FUNCTION public.audit_log_append_only() IS
  'HRDB migration 0009: refuses UPDATE, DELETE and TRUNCATE on audit_log, for every role.';

CREATE TRIGGER trg_audit_log_append_only
  BEFORE UPDATE OR DELETE ON public.audit_log
  FOR EACH ROW
  EXECUTE FUNCTION public.audit_log_append_only();

CREATE TRIGGER trg_audit_log_no_truncate
  BEFORE TRUNCATE ON public.audit_log
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.audit_log_append_only();

-- Records changes to users, teams and the HR pitch (one function, three triggers). Only the
-- values an Admin needs: role, team and active flag for users (a name change is listed without
-- its values; email and the Google id never appear); name and ED for teams; title, order and
-- text for pitch sections (Q-36: earlier wording stays recoverable).
CREATE FUNCTION public.audit_admin_change()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_old jsonb;
  v_new jsonb;
  v_before jsonb := '{}'::jsonb;
  v_after jsonb := '{}'::jsonb;
  v_changed text[] := ARRAY[]::text[];
  v_key text;
  v_kind text;
  v_entity text;
  v_action text;
  v_id uuid;
  v_details jsonb := NULL;
BEGIN
  IF TG_TABLE_NAME = 'users' THEN
    v_kind := 'user'; v_entity := 'user';
    IF TG_OP <> 'INSERT' THEN
      v_old := pg_catalog.jsonb_build_object('role', OLD.role, 'team_id', OLD.team_id, 'is_active', OLD.is_active);
    END IF;
    IF TG_OP <> 'DELETE' THEN
      v_new := pg_catalog.jsonb_build_object('role', NEW.role, 'team_id', NEW.team_id, 'is_active', NEW.is_active);
    END IF;
  ELSIF TG_TABLE_NAME = 'teams' THEN
    v_kind := 'team'; v_entity := 'team';
    IF TG_OP <> 'INSERT' THEN v_old := pg_catalog.jsonb_build_object('name', OLD.name, 'ed_id', OLD.ed_id); END IF;
    IF TG_OP <> 'DELETE' THEN v_new := pg_catalog.jsonb_build_object('name', NEW.name, 'ed_id', NEW.ed_id); END IF;
  ELSIF TG_TABLE_NAME = 'hr_pitch' THEN
    v_kind := 'pitch'; v_entity := 'hr_pitch_section';
    IF TG_OP <> 'INSERT' THEN
      v_old := pg_catalog.jsonb_build_object('section_title', OLD.section_title, 'display_order', OLD.display_order, 'body', OLD.body);
    END IF;
    IF TG_OP <> 'DELETE' THEN
      v_new := pg_catalog.jsonb_build_object('section_title', NEW.section_title, 'display_order', NEW.display_order, 'body', NEW.body);
    END IF;
  ELSE
    RAISE EXCEPTION 'audit_admin_change: unexpected table %', TG_TABLE_NAME;
  END IF;

  IF TG_OP = 'INSERT' THEN
    v_id := NEW.id;
    v_action := CASE v_kind WHEN 'pitch' THEN 'pitch.section_created' ELSE v_kind || '.created' END;
    v_before := NULL; v_after := v_new;
  ELSIF TG_OP = 'DELETE' THEN
    v_id := OLD.id;
    v_action := CASE v_kind WHEN 'pitch' THEN 'pitch.section_deleted' ELSE v_kind || '.deleted' END;
    v_before := v_old; v_after := NULL;
  ELSE
    v_id := NEW.id;
    FOR v_key IN SELECT pg_catalog.jsonb_object_keys(v_new) LOOP
      IF (v_old -> v_key) IS DISTINCT FROM (v_new -> v_key) THEN
        v_changed := v_changed || v_key;
        v_before := v_before || pg_catalog.jsonb_build_object(v_key, v_old -> v_key);
        v_after := v_after || pg_catalog.jsonb_build_object(v_key, v_new -> v_key);
      END IF;
    END LOOP;
    IF v_kind = 'user' THEN
      IF OLD.name IS DISTINCT FROM NEW.name THEN v_changed := v_changed || 'name'::text; END IF;
      IF OLD.email IS DISTINCT FROM NEW.email THEN v_changed := v_changed || 'email'::text; END IF;
      IF OLD.google_sub IS DISTINCT FROM NEW.google_sub AND pg_catalog.cardinality(v_changed) = 0 THEN
        -- Sign-in linking (first login) or a maintenance unlink; the id itself is never logged.
        v_action := CASE WHEN NEW.google_sub IS NULL THEN 'user.unlinked' ELSE 'user.linked' END;
      END IF;
    END IF;
    IF v_action IS NULL THEN
      IF pg_catalog.cardinality(v_changed) = 0 THEN
        RETURN NULL; -- nothing an Admin needs changed (e.g. updated_at only)
      END IF;
      v_action := CASE v_kind WHEN 'pitch' THEN 'pitch.section_updated' ELSE v_kind || '.updated' END;
      v_details := pg_catalog.jsonb_build_object('changed', pg_catalog.to_jsonb(v_changed));
      IF v_before = '{}'::jsonb THEN v_before := NULL; END IF;
      IF v_after = '{}'::jsonb THEN v_after := NULL; END IF;
    ELSE
      v_before := NULL; v_after := NULL;
    END IF;
  END IF;

  INSERT INTO public.audit_log (action, entity_type, entity_id, before, after, details)
  VALUES (v_action, v_entity, v_id, v_before, v_after, v_details);
  RETURN NULL;
END
$fn$;

REVOKE ALL ON FUNCTION public.audit_admin_change() FROM PUBLIC;
COMMENT ON FUNCTION public.audit_admin_change() IS
  'HRDB migration 0009: writes audit_log rows for changes to users, teams and hr_pitch.';

CREATE TRIGGER trg_users_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.audit_admin_change();
CREATE TRIGGER trg_teams_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.teams
  FOR EACH ROW EXECUTE FUNCTION public.audit_admin_change();
CREATE TRIGGER trg_hr_pitch_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.hr_pitch
  FOR EACH ROW EXECUTE FUNCTION public.audit_admin_change();

ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;

CREATE POLICY audit_log_select_policy ON public.audit_log
  FOR SELECT TO hrdb_app
  USING (public.current_app_user_role() = 'admin');

-- Application events only; each needs a role that may perform it. The actor is stamped by
-- trg_audit_log_stamp, so a row can only ever name the signed-in user.
CREATE POLICY audit_log_insert_policy ON public.audit_log
  FOR INSERT TO hrdb_app
  WITH CHECK (
    (audit_log.action = 'contacts.imported' AND audit_log.entity_type = 'upload'
       AND public.current_app_user_role() IS NOT NULL)
    OR (audit_log.action = 'contacts.exported' AND audit_log.entity_type = 'export'
       AND public.current_app_user_role() IN ('ed', 'admin'))
    OR (audit_log.action = 'contacts.transferred' AND audit_log.entity_type = 'transfer'
       AND public.current_app_user_role() IN ('ed', 'admin'))
    OR (audit_log.action = 'contacts.handed_over' AND audit_log.entity_type = 'transfer'
       AND public.current_app_user_role() = 'admin')
    OR (audit_log.action = 'user.admin_replaced' AND audit_log.entity_type = 'user'
       AND public.current_app_user_role() = 'admin')
  );

GRANT SELECT ON public.audit_log TO hrdb_app;
GRANT INSERT (action, entity_type, entity_id, details) ON public.audit_log TO hrdb_app;

-- =============================================================================
-- 2. Contact soft deletion
-- =============================================================================
ALTER TABLE public.contacts
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN deleted_by uuid CONSTRAINT contacts_deleted_by_fk REFERENCES public.users (id) ON DELETE RESTRICT,
  ADD COLUMN delete_reason text,
  ADD CONSTRAINT contacts_deletion_reason CHECK (
    (deleted_at IS NULL) = (delete_reason IS NULL)
    AND (deleted_at IS NOT NULL OR deleted_by IS NULL)
    AND (delete_reason IS NULL OR char_length(btrim(delete_reason)) BETWEEN 3 AND 500));

-- Q-5: deleted contacts free their phone and email.
DROP INDEX public.contacts_unique_phone;
CREATE UNIQUE INDEX contacts_unique_phone ON public.contacts
  USING btree (regexp_replace((phone)::text, '[^0-9]'::text, ''::text, 'g'::text))
  WHERE deleted_at IS NULL;
DROP INDEX public.contacts_unique_email;
CREATE UNIQUE INDEX contacts_unique_email ON public.contacts
  USING btree (lower(TRIM(BOTH FROM email)))
  WHERE email IS NOT NULL AND TRIM(BOTH FROM email) <> ''::text AND deleted_at IS NULL;

-- Deleted contacts are hidden from every application user, admins included; admins reach them
-- only through contacts_deleted_list and contact_restore.
ALTER POLICY contacts_select_policy ON public.contacts
  TO hrdb_app
  USING (
    contacts.deleted_at IS NULL
    AND (public.current_app_user_role() = 'admin'
      OR (public.current_app_user_role() = 'ed'
          AND EXISTS (SELECT 1 FROM public.users u
                       WHERE u.id = contacts.owner_id AND u.team_id = public.current_app_team_id()))
      OR (public.current_app_user_role() = 'member' AND contacts.owner_id = public.current_app_user_id()))
  );

ALTER POLICY contacts_update_policy ON public.contacts
  TO hrdb_app
  USING (
    contacts.deleted_at IS NULL
    AND (public.current_app_user_role() = 'admin'
      OR (public.current_app_user_role() = 'ed'
          AND EXISTS (SELECT 1 FROM public.users u
                       WHERE u.id = contacts.owner_id AND u.team_id = public.current_app_team_id()))
      OR (public.current_app_user_role() = 'member' AND contacts.owner_id = public.current_app_user_id()))
  )
  WITH CHECK (
    contacts.deleted_at IS NULL
    AND (public.current_app_user_role() = 'admin'
      OR (public.current_app_user_role() = 'ed'
          AND EXISTS (SELECT 1 FROM public.users u
                       WHERE u.id = contacts.owner_id AND u.team_id = public.current_app_team_id()))
      OR (public.current_app_user_role() = 'member' AND contacts.owner_id = public.current_app_user_id()))
  );

-- Records deletion and restore, whoever does it (the functions below, or the owner by hand).
CREATE FUNCTION public.audit_contact_deletion()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_team uuid;
BEGIN
  IF (OLD.deleted_at IS NULL) = (NEW.deleted_at IS NULL) THEN
    RETURN NULL;
  END IF;
  SELECT u.team_id INTO v_team FROM public.users u WHERE u.id = NEW.owner_id;
  IF NEW.deleted_at IS NOT NULL THEN
    INSERT INTO public.audit_log (action, entity_type, entity_id, details)
    VALUES ('contact.deleted', 'contact', NEW.id, pg_catalog.jsonb_build_object(
      'reason', NEW.delete_reason, 'status', NEW.status, 'owner_id', NEW.owner_id, 'owner_team_id', v_team));
  ELSE
    INSERT INTO public.audit_log (action, entity_type, entity_id, details)
    VALUES ('contact.restored', 'contact', NEW.id, pg_catalog.jsonb_build_object(
      'deleted_reason', OLD.delete_reason, 'deleted_at', OLD.deleted_at, 'owner_id', NEW.owner_id, 'owner_team_id', v_team));
  END IF;
  RETURN NULL;
END
$fn$;

REVOKE ALL ON FUNCTION public.audit_contact_deletion() FROM PUBLIC;
COMMENT ON FUNCTION public.audit_contact_deletion() IS
  'HRDB migration 0009: writes contact.deleted / contact.restored audit rows.';

CREATE TRIGGER trg_contacts_deletion_audit
  AFTER UPDATE OF deleted_at ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION public.audit_contact_deletion();

-- SQLSTATEs raised by the functions (the backend maps them; messages carry no data):
--   42501 not allowed for this role          HRD01 contact not found / not visible
--   HRD02 version is not current (D-3)       HRD03 a Blacklisted contact cannot be deleted (Q-4)
--   HRD04 restore would duplicate an active contact's phone or email (Q-5)
--   22023 the reason is missing or not 3-500 characters (Q-50)
CREATE FUNCTION public.contact_soft_delete(p_contact_id uuid, p_version integer, p_reason text)
  RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_actor uuid := public.current_app_user_id();
  v_role public.user_role := public.current_app_user_role();
  v_team uuid := public.current_app_team_id();
  v_reason text := pg_catalog.btrim(p_reason);
  v_row record;
  v_version integer;
BEGIN
  IF v_role IS NULL OR v_role = 'member' THEN
    RAISE EXCEPTION 'contacts: only an ED or an admin can delete contacts' USING ERRCODE = '42501';
  END IF;
  IF v_reason IS NULL OR pg_catalog.char_length(v_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION 'contacts: a reason of 3 to 500 characters is required' USING ERRCODE = '22023';
  END IF;
  SELECT c.id, c.owner_id, c.status, c.version INTO v_row
    FROM public.contacts c
   WHERE c.id = p_contact_id AND c.deleted_at IS NULL
   FOR UPDATE;
  IF NOT FOUND OR (v_role = 'ed' AND NOT EXISTS (
       SELECT 1 FROM public.users u WHERE u.id = v_row.owner_id AND u.team_id = v_team)) THEN
    RAISE EXCEPTION 'contacts: contact not found' USING ERRCODE = 'HRD01';
  END IF;
  IF v_row.version IS DISTINCT FROM p_version THEN
    RAISE EXCEPTION 'contacts: the contact changed since it was read' USING ERRCODE = 'HRD02';
  END IF;
  IF v_row.status = 'Blacklisted'::public.contact_status THEN
    RAISE EXCEPTION 'contacts: a Blacklisted contact cannot be deleted' USING ERRCODE = 'HRD03';
  END IF;
  UPDATE public.contacts c
     SET deleted_at = pg_catalog.now(), deleted_by = v_actor, delete_reason = v_reason
   WHERE c.id = p_contact_id
  RETURNING c.version INTO v_version;
  RETURN v_version;
END
$fn$;

CREATE FUNCTION public.contact_restore(p_contact_id uuid)
  RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_version integer;
BEGIN
  IF public.current_app_user_role() IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'contacts: only an admin can restore contacts' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.contacts c WHERE c.id = p_contact_id AND c.deleted_at IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'contacts: deleted contact not found' USING ERRCODE = 'HRD01';
  END IF;
  BEGIN
    UPDATE public.contacts c
       SET deleted_at = NULL, deleted_by = NULL, delete_reason = NULL
     WHERE c.id = p_contact_id
    RETURNING c.version INTO v_version;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'contacts: an active contact already has this phone or email' USING ERRCODE = 'HRD04';
  END;
  RETURN v_version;
END
$fn$;

CREATE FUNCTION public.contacts_deleted_list(p_limit integer, p_offset integer)
  RETURNS TABLE (
    id uuid, hr_name text, company text, phone text, email text, status text, owner_id uuid,
    deleted_at timestamptz, deleted_by uuid, delete_reason text, version integer, total bigint)
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF public.current_app_user_role() IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'contacts: only an admin can list deleted contacts' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 200 OR p_offset IS NULL OR p_offset < 0 THEN
    RAISE EXCEPTION 'contacts: limit must be 1-200 and offset >= 0' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT c.id, c.hr_name::text, c.company::text, c.phone::text, c.email::text, c.status::text, c.owner_id,
           c.deleted_at, c.deleted_by, c.delete_reason, c.version, pg_catalog.count(*) OVER ()
      FROM public.contacts c
     WHERE c.deleted_at IS NOT NULL
     ORDER BY c.deleted_at DESC, c.id
     LIMIT p_limit OFFSET p_offset;
END
$fn$;

REVOKE ALL ON FUNCTION public.contact_soft_delete(uuid, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.contact_restore(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.contacts_deleted_list(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.contact_soft_delete(uuid, integer, text) TO hrdb_app;
GRANT EXECUTE ON FUNCTION public.contact_restore(uuid) TO hrdb_app;
GRANT EXECUTE ON FUNCTION public.contacts_deleted_list(integer, integer) TO hrdb_app;
COMMENT ON FUNCTION public.contact_soft_delete(uuid, integer, text) IS
  'HRDB migration 0009: soft-deletes one contact (ED own team, admin; reason required; never Blacklisted; current version).';
COMMENT ON FUNCTION public.contact_restore(uuid) IS
  'HRDB migration 0009: restores a soft-deleted contact (admin only); refused if its phone or email is in use again.';
COMMENT ON FUNCTION public.contacts_deleted_list(integer, integer) IS
  'HRDB migration 0009: soft-deleted contacts, newest first (admin only).';

-- =============================================================================
-- 3. Import records
-- =============================================================================
ALTER TABLE public.uploads
  ADD COLUMN import_key uuid CONSTRAINT uploads_import_key_key UNIQUE;

GRANT INSERT (import_key) ON public.uploads TO hrdb_app;

ALTER POLICY uploads_insert_policy ON public.uploads
  TO hrdb_app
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
      OR (public.current_app_user_role() = 'member'
          AND uploads.for_member_id = public.current_app_user_id()
          AND uploads.import_key IS NOT NULL)
    )
  );

-- =============================================================================
-- Post-checks
-- =============================================================================
DO $post$
DECLARE
  v_fn regprocedure;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
      'public.audit_log_stamp()', 'public.audit_log_append_only()', 'public.audit_admin_change()',
      'public.audit_contact_deletion()', 'public.contact_soft_delete(uuid, integer, text)',
      'public.contact_restore(uuid)', 'public.contacts_deleted_list(integer, integer)']::regprocedure[] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
                WHERE p.oid = v_fn
                  AND (p.proowner <> 'postgres'::regrole
                       OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
                       OR p.proacl IS NULL
                       OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0))) THEN
      RAISE EXCEPTION 'post-check: % is not locked down', v_fn;
    END IF;
  END LOOP;
  -- hrdb_app may execute exactly the three contact functions, and none of the trigger functions.
  IF (SELECT count(*) FROM pg_catalog.pg_proc p
       WHERE p.pronamespace = 'public'::regnamespace
         AND p.proname IN ('audit_log_stamp', 'audit_log_append_only', 'audit_admin_change', 'audit_contact_deletion',
                           'contact_soft_delete', 'contact_restore', 'contacts_deleted_list')
         AND pg_catalog.has_function_privilege('hrdb_app', p.oid, 'EXECUTE')) <> 3
     OR NOT pg_catalog.has_function_privilege('hrdb_app', 'public.contact_soft_delete(uuid, integer, text)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('hrdb_app', 'public.contact_restore(uuid)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('hrdb_app', 'public.contacts_deleted_list(integer, integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'post-check: hrdb_app EXECUTE privileges are not as intended';
  END IF;
  IF pg_catalog.has_table_privilege('hrdb_app', 'public.audit_log', 'UPDATE')
     OR pg_catalog.has_table_privilege('hrdb_app', 'public.audit_log', 'DELETE')
     OR pg_catalog.has_table_privilege('hrdb_app', 'public.audit_log', 'TRUNCATE')
     OR pg_catalog.has_table_privilege('hrdb_app', 'public.audit_log', 'TRIGGER')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.audit_log', 'actor_id', 'INSERT')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.audit_log', 'occurred_at', 'INSERT')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.audit_log', 'system_actor', 'INSERT')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.audit_log', 'before', 'INSERT')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.audit_log', 'after', 'INSERT') THEN
    RAISE EXCEPTION 'post-check: hrdb_app has more than SELECT and the 4 INSERT columns on audit_log';
  END IF;
  IF pg_catalog.has_column_privilege('hrdb_app', 'public.contacts', 'deleted_at', 'UPDATE')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.contacts', 'deleted_by', 'UPDATE')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.contacts', 'delete_reason', 'UPDATE')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.contacts', 'deleted_at', 'INSERT')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.contacts', 'deleted_by', 'INSERT')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.contacts', 'delete_reason', 'INSERT')
     OR pg_catalog.has_table_privilege('hrdb_app', 'public.contacts', 'DELETE') THEN
    RAISE EXCEPTION 'post-check: hrdb_app must not write the deleted_* columns or delete contacts';
  END IF;
  IF NOT (SELECT c.relrowsecurity FROM pg_catalog.pg_class c WHERE c.oid = 'public.audit_log'::regclass) THEN
    RAISE EXCEPTION 'post-check: RLS is not enabled on audit_log';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_trigger t
       WHERE NOT t.tgisinternal AND t.tgenabled = 'O'
         AND t.tgname IN ('trg_audit_log_stamp', 'trg_audit_log_append_only', 'trg_audit_log_no_truncate',
                          'trg_users_audit', 'trg_teams_audit', 'trg_hr_pitch_audit', 'trg_contacts_deletion_audit')) <> 7 THEN
    RAISE EXCEPTION 'post-check: expected the 7 enabled 0009 triggers';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_indexes
       WHERE schemaname = 'public' AND tablename = 'contacts'
         AND indexname IN ('contacts_unique_phone', 'contacts_unique_email')
         AND indexdef LIKE 'CREATE UNIQUE INDEX%' AND indexdef LIKE '%deleted_at IS NULL%') <> 2 THEN
    RAISE EXCEPTION 'post-check: the contact unique indexes are not partial on deleted_at IS NULL';
  END IF;
  IF pg_catalog.pg_has_role('hrdb_app', 'postgres', 'MEMBER') THEN
    RAISE EXCEPTION 'post-check: hrdb_app must not be a member of postgres';
  END IF;
  RAISE NOTICE 'migration 0009: audit log, contact soft deletion and import records in place; post-checks passed';
END
$post$;
