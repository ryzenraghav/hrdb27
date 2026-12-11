-- HRDB Phase 0 · 04 · Guard, history and audit triggers
-- Design: SCHEMA.md §2–§10 (triggers), SECURITY_AND_PERMISSIONS.md §5,
--         AUDIT_AND_HISTORY.md §3, CONCURRENCY_AND_TRANSACTIONS.md §2
-- Trigger functions are SECURITY DEFINER (owned by the migration role) so they
-- can write history/audit rows whoever caused the change. Each one decides what
-- is allowed from app.current_user_id() / hrdb.system_actor, never from the
-- database role.

-- ===========================================================================
-- teams
-- ===========================================================================
CREATE TRIGGER teams_set_updated_at
  BEFORE UPDATE ON public.teams
  FOR EACH ROW EXECUTE FUNCTION app.set_updated_at();

CREATE FUNCTION app.audit_teams()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  a record;
BEGIN
  SELECT * INTO a FROM app.current_actor();
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.audit_log (actor_id, system_actor, action, entity_type, entity_id, team_id, new_data)
    VALUES (a.actor_id, a.system_actor, 'team.created', 'team', NEW.id, NEW.id,
            jsonb_build_object('name', NEW.name));
  ELSIF NEW.name IS DISTINCT FROM OLD.name THEN
    INSERT INTO public.audit_log (actor_id, system_actor, action, entity_type, entity_id, team_id, old_data, new_data)
    VALUES (a.actor_id, a.system_actor, 'team.renamed', 'team', NEW.id, NEW.id,
            jsonb_build_object('name', OLD.name), jsonb_build_object('name', NEW.name));
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER teams_audit
  AFTER INSERT OR UPDATE ON public.teams
  FOR EACH ROW EXECUTE FUNCTION app.audit_teams();

-- ===========================================================================
-- users
-- ===========================================================================

-- BEFORE INSERT/UPDATE: which changes to a user are allowed (Q-15, Q-16, Q-18,
-- Q-37, Q-51, Q-59). Sorted first alphabetically among BEFORE triggers.
CREATE FUNCTION app.users_guard()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_app_user uuid := app.current_user_id();
  v_system   text := nullif(btrim(current_setting('hrdb.system_actor', true)), '');
BEGIN
  -- deactivated_at follows is_active (keeps users_active_ck simple for callers)
  IF NOT NEW.is_active THEN
    NEW.deactivated_at := coalesce(NEW.deactivated_at, now());
  ELSE
    NEW.deactivated_at := NULL;
  END IF;

  IF TG_OP = 'INSERT' THEN
    RETURN NEW;
  END IF;

  IF NEW.id <> OLD.id OR NEW.created_at <> OLD.created_at THEN
    PERFORM app.fail('immutable_field', 'users.id and users.created_at never change');
  END IF;

  -- Email and sign-in link are fixed after the first sign-in (Q-37).
  IF OLD.auth_user_id IS NOT NULL THEN
    IF NEW.email <> OLD.email THEN
      PERFORM app.fail('immutable_field', 'Email cannot change after first sign-in (Q-37: new user + handover)');
    END IF;
    IF NEW.auth_user_id IS DISTINCT FROM OLD.auth_user_id THEN
      -- Q-59: only clearing, only in a declared maintenance transaction, never by an app user.
      IF NOT (NEW.auth_user_id IS NULL
              AND v_app_user IS NULL
              AND v_system IS NOT NULL
              AND current_setting('hrdb.relink_ok', true) IS NOT DISTINCT FROM 'on') THEN
        PERFORM app.fail('immutable_field', 'The sign-in link cannot be changed');
      END IF;
    END IF;
  END IF;

  -- The Admin owns no contacts (Q-51).
  IF NEW.role = 'admin' AND OLD.role <> 'admin'
     AND EXISTS (SELECT 1 FROM public.contacts c WHERE c.owner_id = NEW.id AND c.deleted_at IS NULL) THEN
    PERFORM app.fail('handover_required', 'Hand over this user''s contacts before making them Admin');
  END IF;

  -- Deactivation only after the contacts are handed over (Q-15; api.deactivate_user
  -- does both in one transaction).
  IF OLD.is_active AND NOT NEW.is_active
     AND EXISTS (SELECT 1 FROM public.contacts c WHERE c.owner_id = NEW.id AND c.deleted_at IS NULL) THEN
    PERFORM app.fail('handover_required', 'Hand over this user''s contacts before deactivating them');
  END IF;

  -- The last active Admin can't be demoted or deactivated by an app user.
  -- (Admin replacement is a developer maintenance task, Q-18.)
  IF v_app_user IS NOT NULL
     AND OLD.role = 'admin' AND OLD.is_active
     AND (NEW.role <> 'admin' OR NOT NEW.is_active)
     AND NOT EXISTS (SELECT 1 FROM public.users u
                     WHERE u.role = 'admin' AND u.is_active AND u.id <> OLD.id) THEN
    PERFORM app.fail('last_admin', 'The only active Admin cannot be demoted or deactivated');
  END IF;

  -- Team change of a contact owner is allowed: contacts follow the owner (Q-16).
  RETURN NEW;
END
$$;

CREATE TRIGGER users_a_guard
  BEFORE INSERT OR UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION app.users_guard();

-- 14 active members per team, ED not counted (Q-17). Locks the team row first
-- so concurrent additions are counted correctly (lock order: teams -> users).
CREATE FUNCTION app.users_team_capacity()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_count integer;
BEGIN
  IF NEW.role = 'member' AND NEW.is_active AND NEW.team_id IS NOT NULL
     AND (TG_OP = 'INSERT'
          OR OLD.role IS DISTINCT FROM NEW.role
          OR OLD.team_id IS DISTINCT FROM NEW.team_id
          OR OLD.is_active IS DISTINCT FROM NEW.is_active) THEN
    PERFORM 1 FROM public.teams t WHERE t.id = NEW.team_id FOR UPDATE;
    SELECT count(*) INTO v_count
    FROM public.users u
    WHERE u.team_id = NEW.team_id AND u.role = 'member' AND u.is_active AND u.id <> NEW.id;
    IF v_count >= 14 THEN
      PERFORM app.fail('team_full', 'A team can have at most 14 active members');
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER users_b_team_capacity
  BEFORE INSERT OR UPDATE OF role, team_id, is_active ON public.users
  FOR EACH ROW EXECUTE FUNCTION app.users_team_capacity();

CREATE TRIGGER users_set_updated_at
  BEFORE UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION app.set_updated_at();

CREATE FUNCTION app.audit_users()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor  uuid;
  v_system text;
  v_team   uuid := coalesce(NEW.team_id, OLD.team_id);

BEGIN
  -- First sign-in: the user links themself (they are the actor).
  IF TG_OP = 'UPDATE' AND OLD.auth_user_id IS NULL AND NEW.auth_user_id IS NOT NULL
     AND app.auth_subject() = NEW.auth_user_id THEN
    v_actor := NEW.id;
  ELSE
    SELECT a.actor_id, a.system_actor INTO v_actor, v_system FROM app.current_actor() a;
  END IF;

  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.audit_log (actor_id, system_actor, action, entity_type, entity_id, team_id, new_data)
    VALUES (v_actor, v_system, 'user.created', 'user', NEW.id, NEW.team_id,
            jsonb_build_object('email', NEW.email, 'name', NEW.name, 'role', NEW.role,
                               'team_id', NEW.team_id, 'is_active', NEW.is_active));
    RETURN NULL;
  END IF;

  IF NEW.role IS DISTINCT FROM OLD.role THEN
    INSERT INTO public.audit_log (actor_id, system_actor, action, entity_type, entity_id, team_id, old_data, new_data)
    VALUES (v_actor, v_system, 'user.role_changed', 'user', NEW.id, v_team,
            jsonb_build_object('role', OLD.role), jsonb_build_object('role', NEW.role));
  END IF;
  IF NEW.team_id IS DISTINCT FROM OLD.team_id THEN
    INSERT INTO public.audit_log (actor_id, system_actor, action, entity_type, entity_id, team_id, old_data, new_data)
    VALUES (v_actor, v_system, 'user.team_changed', 'user', NEW.id, v_team,
            jsonb_build_object('team_id', OLD.team_id), jsonb_build_object('team_id', NEW.team_id));
  END IF;
  IF NEW.is_active IS DISTINCT FROM OLD.is_active THEN
    INSERT INTO public.audit_log (actor_id, system_actor, action, entity_type, entity_id, team_id, old_data, new_data)
    VALUES (v_actor, v_system,
            CASE WHEN NEW.is_active THEN 'user.reactivated' ELSE 'user.deactivated' END,
            'user', NEW.id, v_team,
            jsonb_build_object('is_active', OLD.is_active), jsonb_build_object('is_active', NEW.is_active));
  END IF;
  IF NEW.auth_user_id IS DISTINCT FROM OLD.auth_user_id THEN
    INSERT INTO public.audit_log (actor_id, system_actor, action, entity_type, entity_id, team_id, old_data, new_data)
    VALUES (v_actor, v_system,
            CASE WHEN NEW.auth_user_id IS NULL THEN 'user.unlinked' ELSE 'user.linked' END,
            'user', NEW.id, v_team,
            jsonb_build_object('auth_user_id', OLD.auth_user_id),
            jsonb_build_object('auth_user_id', NEW.auth_user_id));
  END IF;
  IF NEW.email IS DISTINCT FROM OLD.email OR NEW.name IS DISTINCT FROM OLD.name THEN
    INSERT INTO public.audit_log (actor_id, system_actor, action, entity_type, entity_id, team_id, old_data, new_data)
    VALUES (v_actor, v_system, 'user.profile_changed', 'user', NEW.id, v_team,
            jsonb_build_object('email', OLD.email, 'name', OLD.name),
            jsonb_build_object('email', NEW.email, 'name', NEW.name));
  END IF;
  -- last_login_at / first_login_at alone are not audited (noise).
  RETURN NULL;
END
$$;

CREATE TRIGGER users_audit
  AFTER INSERT OR UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION app.audit_users();

-- ===========================================================================
-- contacts
-- ===========================================================================

-- BEFORE INSERT/UPDATE: which changes are allowed (SECURITY_AND_PERMISSIONS.md §5).
-- Scope checks repeat the api.* functions' checks as a second line of defence.
CREATE FUNCTION app.contacts_guard()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid    uuid := app.current_user_id();
  v_role   text := app.current_user_role();
  v_system text := nullif(btrim(current_setting('hrdb.system_actor', true)), '');
BEGIN
  IF v_uid IS NULL AND v_system IS NULL THEN
    PERFORM app.fail('attribution_required',
      'No signed-in HRDB user: run SET LOCAL hrdb.system_actor = ''<who>:<why>'' first');
  END IF;

  -- Owner must be an active member or ED (the Admin owns no contacts).
  IF TG_OP = 'INSERT' OR NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
    IF NOT EXISTS (SELECT 1 FROM public.users u
                   WHERE u.id = NEW.owner_id AND u.is_active AND u.role IN ('member', 'ed')) THEN
      PERFORM app.fail('invalid_owner', 'The owner must be an active member or ED');
    END IF;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.deleted_at IS NOT NULL OR NEW.deleted_by IS NOT NULL OR NEW.delete_reason IS NOT NULL THEN
      PERFORM app.fail('invalid_field', 'A new contact cannot be deleted');
    END IF;
    IF v_uid IS NOT NULL THEN
      NEW.created_by := v_uid;
      IF NOT app.can_assign_to(NEW.owner_id) THEN
        PERFORM app.fail('out_of_scope', 'You cannot add contacts for this owner');
      END IF;
      IF app.status_is_admin_only(NEW.status) AND v_role <> 'admin' THEN
        PERFORM app.fail('admin_only_status', 'Only the Admin can use this status');
      END IF;
    END IF;
    NEW.created_at := now();
    NEW.updated_at := NEW.created_at;
    NEW.version := 1;
    RETURN NEW;
  END IF;

  -- UPDATE ------------------------------------------------------------------
  IF NEW.id <> OLD.id OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at THEN
    PERFORM app.fail('immutable_field', 'id, created_by and created_at never change');
  END IF;

  IF v_uid IS NOT NULL AND NOT app.can_access_owner(OLD.owner_id) THEN
    PERFORM app.fail('not_found');
  END IF;

  IF OLD.deleted_at IS NOT NULL THEN
    -- A deleted contact can only be restored (Admin, Q-5).
    IF NEW.deleted_at IS NOT NULL THEN
      PERFORM app.fail('contact_deleted', 'Restore the contact before changing it');
    END IF;
    IF v_uid IS NOT NULL AND v_role <> 'admin' THEN
      PERFORM app.fail('out_of_scope', 'Only the Admin can restore contacts');
    END IF;
  ELSIF NEW.deleted_at IS NOT NULL THEN
    -- Soft delete: ED or Admin (spec); never a blacklisted contact (Q-4).
    IF v_uid IS NOT NULL THEN
      IF v_role NOT IN ('ed', 'admin') THEN
        PERFORM app.fail('out_of_scope', 'Members cannot delete contacts');
      END IF;
      NEW.deleted_by := v_uid;
    END IF;
    IF app.status_is_admin_only(OLD.status) THEN
      PERFORM app.fail('blacklisted_cannot_be_deleted', 'Remove the blacklist before deleting');
    END IF;
  END IF;

  -- Owner changes only inside the reassign/handover functions.
  IF NEW.owner_id <> OLD.owner_id AND current_setting('hrdb.reassign_ok', true) IS DISTINCT FROM 'on' THEN
    PERFORM app.fail('reassign_not_allowed', 'Use api.reassign_contacts to change the owner');
  END IF;

  -- Admin-only statuses (Blacklisted, Q-3): only the Admin sets or clears them.
  IF NEW.status <> OLD.status AND v_uid IS NOT NULL AND v_role <> 'admin'
     AND (app.status_is_admin_only(OLD.status) OR app.status_is_admin_only(NEW.status)) THEN
    PERFORM app.fail('admin_only_status', 'Only the Admin can set or clear this status');
  END IF;

  -- Leaving "Call postponed" clears the follow-up date unless a new one is given (Q-11).
  IF OLD.status = 'call_postponed' AND NEW.status <> 'call_postponed'
     AND NEW.follow_up_date IS NOT DISTINCT FROM OLD.follow_up_date THEN
    NEW.follow_up_date := NULL;
  END IF;

  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

CREATE TRIGGER contacts_a_guard
  BEFORE INSERT OR UPDATE ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION app.contacts_guard();

-- AFTER INSERT/UPDATE: append the timeline rows (SCHEMA.md §5).
-- Optional context comes from transaction-local settings set by api.* functions:
--   hrdb.note, hrdb.transfer_id, hrdb.upload_id.
CREATE FUNCTION app.contacts_history()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  a          record;
  v_note     text := nullif(btrim(current_setting('hrdb.note', true)), '');
  v_transfer uuid := nullif(current_setting('hrdb.transfer_id', true), '')::uuid;
  v_upload   uuid := nullif(current_setting('hrdb.upload_id', true), '')::uuid;
  v_fields   jsonb := '{}'::jsonb;
BEGIN
  SELECT * INTO a FROM app.current_actor();

  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.contact_history
      (contact_id, event_type, new_status, to_owner_id, note, follow_up_date, upload_id, changed_by, system_actor)
    VALUES
      (NEW.id, 'created', NEW.status, NEW.owner_id, v_note, NEW.follow_up_date, v_upload, a.actor_id, a.system_actor);
    RETURN NULL;
  END IF;

  IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN
    INSERT INTO public.contact_history (contact_id, event_type, note, changed_by, system_actor)
    VALUES (NEW.id, 'deleted', NEW.delete_reason, a.actor_id, a.system_actor);
  ELSIF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN
    INSERT INTO public.contact_history (contact_id, event_type, note, changed_by, system_actor)
    VALUES (NEW.id, 'restored', v_note, a.actor_id, a.system_actor);
  END IF;

  IF NEW.owner_id <> OLD.owner_id THEN
    -- Team snapshot at the time of the move (Q-49).
    INSERT INTO public.contact_history
      (contact_id, event_type, from_owner_id, to_owner_id, from_team_id, to_team_id,
       transfer_id, note, changed_by, system_actor)
    VALUES
      (NEW.id, 'reassigned', OLD.owner_id, NEW.owner_id,
       (SELECT u.team_id FROM public.users u WHERE u.id = OLD.owner_id),
       (SELECT u.team_id FROM public.users u WHERE u.id = NEW.owner_id),
       v_transfer, v_note, a.actor_id, a.system_actor);
  END IF;

  IF NEW.status <> OLD.status THEN
    INSERT INTO public.contact_history
      (contact_id, event_type, old_status, new_status, note, follow_up_date, changed_by, system_actor)
    VALUES
      (NEW.id, 'status_changed', OLD.status, NEW.status, v_note, NEW.follow_up_date, a.actor_id, a.system_actor);
  END IF;

  -- Detail edits: only changed fields, old and new values (Q-34).
  IF NEW.hr_name IS DISTINCT FROM OLD.hr_name THEN
    v_fields := v_fields || jsonb_build_object('hr_name', jsonb_build_object('old', OLD.hr_name, 'new', NEW.hr_name)); END IF;
  IF NEW.company IS DISTINCT FROM OLD.company THEN
    v_fields := v_fields || jsonb_build_object('company', jsonb_build_object('old', OLD.company, 'new', NEW.company)); END IF;
  IF NEW.phone IS DISTINCT FROM OLD.phone THEN
    v_fields := v_fields || jsonb_build_object('phone', jsonb_build_object('old', OLD.phone, 'new', NEW.phone)); END IF;
  IF NEW.email IS DISTINCT FROM OLD.email THEN
    v_fields := v_fields || jsonb_build_object('email', jsonb_build_object('old', OLD.email, 'new', NEW.email)); END IF;
  IF NEW.interview_mode IS DISTINCT FROM OLD.interview_mode THEN
    v_fields := v_fields || jsonb_build_object('interview_mode', jsonb_build_object('old', OLD.interview_mode, 'new', NEW.interview_mode)); END IF;
  IF NEW.hr_count IS DISTINCT FROM OLD.hr_count THEN
    v_fields := v_fields || jsonb_build_object('hr_count', jsonb_build_object('old', OLD.hr_count, 'new', NEW.hr_count)); END IF;
  IF NEW.transport IS DISTINCT FROM OLD.transport THEN
    v_fields := v_fields || jsonb_build_object('transport', jsonb_build_object('old', OLD.transport, 'new', NEW.transport)); END IF;
  IF NEW.internship IS DISTINCT FROM OLD.internship THEN
    v_fields := v_fields || jsonb_build_object('internship', jsonb_build_object('old', OLD.internship, 'new', NEW.internship)); END IF;
  IF NEW.address IS DISTINCT FROM OLD.address THEN
    v_fields := v_fields || jsonb_build_object('address', jsonb_build_object('old', OLD.address, 'new', NEW.address)); END IF;
  IF NEW.notes IS DISTINCT FROM OLD.notes THEN
    v_fields := v_fields || jsonb_build_object('notes', jsonb_build_object('old', OLD.notes, 'new', NEW.notes)); END IF;
  -- A follow-up change without a status change is a detail edit.
  IF NEW.status = OLD.status AND NEW.follow_up_date IS DISTINCT FROM OLD.follow_up_date THEN
    v_fields := v_fields || jsonb_build_object('follow_up_date', jsonb_build_object('old', OLD.follow_up_date, 'new', NEW.follow_up_date)); END IF;

  IF v_fields <> '{}'::jsonb THEN
    INSERT INTO public.contact_history (contact_id, event_type, changed_fields, changed_by, system_actor)
    VALUES (NEW.id, 'details_updated', v_fields, a.actor_id, a.system_actor);
  END IF;

  RETURN NULL;
END
$$;

CREATE TRIGGER contacts_z_history
  AFTER INSERT OR UPDATE ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION app.contacts_history();

-- ===========================================================================
-- uploads: allowed state transitions and immutable columns (SCHEMA.md §7, K4)
-- ===========================================================================
CREATE FUNCTION app.uploads_guard()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.uploaded_by <> OLD.uploaded_by OR NEW.target_owner_id <> OLD.target_owner_id
     OR NEW.idempotency_key <> OLD.idempotency_key OR NEW.created_at <> OLD.created_at THEN
    PERFORM app.fail('immutable_field', 'uploaded_by, target_owner_id, idempotency_key and created_at never change');
  END IF;
  IF OLD.state IN ('committed', 'failed', 'cancelled', 'expired') THEN
    PERFORM app.fail('upload_closed', format('Upload is %s and can no longer change', OLD.state));
  END IF;
  IF NOT (
       (OLD.state = 'staging'   AND NEW.state IN ('staging', 'validated', 'cancelled', 'expired', 'failed'))
    OR (OLD.state = 'validated' AND NEW.state IN ('staging', 'validated', 'committed', 'cancelled', 'expired', 'failed'))
  ) THEN
    PERFORM app.fail('invalid_transition', format('Upload cannot go from %s to %s', OLD.state, NEW.state));
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

CREATE TRIGGER uploads_a_guard
  BEFORE UPDATE ON public.uploads
  FOR EACH ROW EXECUTE FUNCTION app.uploads_guard();

-- ===========================================================================
-- hr_pitch_sections: updated_at/updated_by and full audit (Q-36)
-- ===========================================================================
CREATE FUNCTION app.pitch_stamp()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at := now();
  NEW.updated_by := app.current_user_id();
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := NEW.updated_at;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER hr_pitch_sections_stamp
  BEFORE INSERT OR UPDATE ON public.hr_pitch_sections
  FOR EACH ROW EXECUTE FUNCTION app.pitch_stamp();

CREATE FUNCTION app.audit_pitch()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  a record;
BEGIN
  SELECT * INTO a FROM app.current_actor();
  INSERT INTO public.audit_log (actor_id, system_actor, action, entity_type, entity_id, old_data, new_data)
  VALUES (a.actor_id, a.system_actor,
          CASE TG_OP WHEN 'INSERT' THEN 'pitch.section_created'
                     WHEN 'UPDATE' THEN 'pitch.section_updated'
                     ELSE 'pitch.section_deleted' END,
          'hr_pitch_section',
          coalesce(NEW.id, OLD.id),
          CASE WHEN TG_OP <> 'INSERT' THEN jsonb_build_object(
            'section_title', OLD.section_title, 'body', OLD.body, 'display_order', OLD.display_order) END,
          CASE WHEN TG_OP <> 'DELETE' THEN jsonb_build_object(
            'section_title', NEW.section_title, 'body', NEW.body, 'display_order', NEW.display_order) END);
  RETURN NULL;
END
$$;

CREATE TRIGGER hr_pitch_sections_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.hr_pitch_sections
  FOR EACH ROW EXECUTE FUNCTION app.audit_pitch();

-- ===========================================================================
-- Append-only tables
-- ===========================================================================
CREATE TRIGGER contact_history_append_only
  BEFORE UPDATE OR DELETE ON public.contact_history
  FOR EACH ROW EXECUTE FUNCTION app.forbid_modification();
CREATE TRIGGER contact_history_no_truncate
  BEFORE TRUNCATE ON public.contact_history
  FOR EACH STATEMENT EXECUTE FUNCTION app.forbid_modification();

CREATE TRIGGER audit_log_append_only
  BEFORE UPDATE OR DELETE ON public.audit_log
  FOR EACH ROW EXECUTE FUNCTION app.forbid_modification();
CREATE TRIGGER audit_log_no_truncate
  BEFORE TRUNCATE ON public.audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION app.forbid_modification();

CREATE TRIGGER transfers_append_only
  BEFORE UPDATE OR DELETE ON public.transfers
  FOR EACH ROW EXECUTE FUNCTION app.forbid_modification();
CREATE TRIGGER transfers_no_truncate
  BEFORE TRUNCATE ON public.transfers
  FOR EACH STATEMENT EXECUTE FUNCTION app.forbid_modification();
