-- HRDB Phase 0 · 05 · Row-level security, views, grants (B-07)
-- Design: SECURITY_AND_PERMISSIONS.md §4, §7, §11; SCHEMA.md §11
--
-- Policies for `authenticated` decide what a signed-in user can see.
-- Policies for `hrdb_api` let the api.* SECURITY DEFINER functions reach every
-- row; those functions check the caller's scope explicitly with the same app.*
-- helpers (SECURITY_AND_PERMISSIONS.md §6). Helpers are wrapped in (SELECT ...)
-- so they run once per statement, not once per row.

-- ---------------------------------------------------------------------------
-- Enable RLS on every table
-- ---------------------------------------------------------------------------
ALTER TABLE public.contact_statuses  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.teams             ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.users             ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.uploads           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.transfers         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contacts          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contact_history   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.upload_rows       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hr_pitch_sections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_log         ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- contact_statuses: any active user reads
-- ---------------------------------------------------------------------------
CREATE POLICY contact_statuses_select ON public.contact_statuses
  FOR SELECT TO authenticated
  USING ((SELECT app.current_user_id()) IS NOT NULL);

-- ---------------------------------------------------------------------------
-- teams: own team (member, ED); all (Admin). Writes: Admin.
-- ---------------------------------------------------------------------------
CREATE POLICY teams_select ON public.teams
  FOR SELECT TO authenticated
  USING (id = (SELECT app.current_user_team_id())
         OR (SELECT app.current_user_role()) = 'admin');
CREATE POLICY teams_insert_admin ON public.teams
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT app.current_user_role()) = 'admin');
CREATE POLICY teams_update_admin ON public.teams
  FOR UPDATE TO authenticated
  USING ((SELECT app.current_user_role()) = 'admin')
  WITH CHECK ((SELECT app.current_user_role()) = 'admin');

-- ---------------------------------------------------------------------------
-- users: member sees self + own team's ED; ED sees own team; Admin sees all.
-- Writes only through api.* (no client grant); admin policy kept as second layer.
-- ---------------------------------------------------------------------------
CREATE POLICY users_select ON public.users
  FOR SELECT TO authenticated
  USING (
    id = (SELECT app.current_user_id())
    OR (SELECT app.current_user_role()) = 'admin'
    OR (team_id = (SELECT app.current_user_team_id())
        AND ((SELECT app.current_user_role()) = 'ed' OR role = 'ed'))
  );
CREATE POLICY users_write_admin ON public.users
  FOR UPDATE TO authenticated
  USING ((SELECT app.current_user_role()) = 'admin')
  WITH CHECK ((SELECT app.current_user_role()) = 'admin');

-- ---------------------------------------------------------------------------
-- contacts: visible owners (non-deleted) or Admin (incl. soft-deleted, Q-29)
-- ---------------------------------------------------------------------------
CREATE POLICY contacts_select ON public.contacts
  FOR SELECT TO authenticated
  USING (
    (deleted_at IS NULL AND owner_id = ANY ((SELECT app.visible_owner_ids())::uuid[]))
    OR (SELECT app.current_user_role()) = 'admin'
  );
-- Second line of defence only: clients have no INSERT/UPDATE grant on contacts.
CREATE POLICY contacts_insert ON public.contacts
  FOR INSERT TO authenticated
  WITH CHECK (app.can_assign_to(owner_id) AND created_by = (SELECT app.current_user_id()));
CREATE POLICY contacts_update ON public.contacts
  FOR UPDATE TO authenticated
  USING (
    (deleted_at IS NULL AND owner_id = ANY ((SELECT app.visible_owner_ids())::uuid[]))
    OR (SELECT app.current_user_role()) = 'admin'
  )
  WITH CHECK (app.can_assign_to(owner_id));

-- ---------------------------------------------------------------------------
-- contact_history: visible iff the caller can currently see the contact
-- (the subquery is itself filtered by the contacts policy).
-- ---------------------------------------------------------------------------
CREATE POLICY contact_history_select ON public.contact_history
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.contacts c WHERE c.id = contact_history.contact_id));

-- ---------------------------------------------------------------------------
-- uploads / upload_rows: uploader; ED for targets in own team; Admin
-- ---------------------------------------------------------------------------
CREATE POLICY uploads_select ON public.uploads
  FOR SELECT TO authenticated
  USING (
    uploaded_by = (SELECT app.current_user_id())
    OR (SELECT app.current_user_role()) = 'admin'
    OR ((SELECT app.current_user_role()) = 'ed'
        AND target_owner_id = ANY ((SELECT app.visible_owner_ids())::uuid[]))
  );
CREATE POLICY upload_rows_select ON public.upload_rows
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.uploads up WHERE up.id = upload_rows.upload_id));

-- ---------------------------------------------------------------------------
-- transfers: Admin all; ED own or touching own team; Member none
-- ---------------------------------------------------------------------------
CREATE POLICY transfers_select ON public.transfers
  FOR SELECT TO authenticated
  USING (
    (SELECT app.current_user_role()) = 'admin'
    OR ((SELECT app.current_user_role()) = 'ed'
        AND (initiated_by = (SELECT app.current_user_id())
             OR to_owner_id = ANY ((SELECT app.visible_owner_ids())::uuid[])
             OR from_owner_id = ANY ((SELECT app.visible_owner_ids())::uuid[])))
  );

-- ---------------------------------------------------------------------------
-- hr_pitch_sections: any active user reads; Admin writes
-- ---------------------------------------------------------------------------
CREATE POLICY hr_pitch_sections_select ON public.hr_pitch_sections
  FOR SELECT TO authenticated
  USING ((SELECT app.current_user_id()) IS NOT NULL);
CREATE POLICY hr_pitch_sections_insert_admin ON public.hr_pitch_sections
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT app.current_user_role()) = 'admin');
CREATE POLICY hr_pitch_sections_update_admin ON public.hr_pitch_sections
  FOR UPDATE TO authenticated
  USING ((SELECT app.current_user_role()) = 'admin')
  WITH CHECK ((SELECT app.current_user_role()) = 'admin');
CREATE POLICY hr_pitch_sections_delete_admin ON public.hr_pitch_sections
  FOR DELETE TO authenticated
  USING ((SELECT app.current_user_role()) = 'admin');

-- ---------------------------------------------------------------------------
-- audit_log: Admin reads
-- ---------------------------------------------------------------------------
CREATE POLICY audit_log_select_admin ON public.audit_log
  FOR SELECT TO authenticated
  USING ((SELECT app.current_user_role()) = 'admin');

-- ---------------------------------------------------------------------------
-- hrdb_api: full row access; api.* functions enforce scope explicitly
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['contact_statuses', 'teams', 'users', 'uploads', 'transfers', 'contacts',
                           'contact_history', 'upload_rows', 'hr_pitch_sections', 'audit_log']
  LOOP
    EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO hrdb_api USING (true) WITH CHECK (true)',
                   t || '_hrdb_api', t);
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------------
-- Views (security_invoker: the caller's RLS applies)
-- ---------------------------------------------------------------------------
CREATE VIEW public.contacts_view WITH (security_invoker = true) AS
SELECT
  c.id, c.owner_id, c.hr_name, c.company, c.phone, c.phone_normalized, c.email, c.email_normalized,
  c.interview_mode, c.hr_count, c.transport, c.internship, c.address,
  c.status, c.follow_up_date, c.notes, c.created_by, c.created_at, c.updated_at, c.version,
  o.name       AS owner_name,
  o.email      AS owner_email,
  o.team_id    AS team_id,
  t.name       AS team_name,
  ed.name      AS ed_name,
  ed.email     AS ed_email,
  s.label      AS status_label,
  s.status_group,
  s.sort_order AS status_sort_order,
  (c.status = 'blacklisted') AS is_blacklisted
FROM public.contacts c
JOIN public.contact_statuses s ON s.code = c.status
LEFT JOIN public.users o ON o.id = c.owner_id
LEFT JOIN public.teams t ON t.id = o.team_id
LEFT JOIN LATERAL (
  SELECT u.name, u.email FROM public.users u
  WHERE u.team_id = o.team_id AND u.role = 'ed' AND u.is_active
) ed ON true
WHERE c.deleted_at IS NULL;

CREATE VIEW public.contact_status_counts WITH (security_invoker = true) AS
SELECT
  c.owner_id,
  o.team_id,
  c.status,
  s.status_group,
  count(*)::integer AS contact_count
FROM public.contacts c
JOIN public.contact_statuses s ON s.code = c.status
LEFT JOIN public.users o ON o.id = c.owner_id
WHERE c.deleted_at IS NULL
GROUP BY c.owner_id, o.team_id, c.status, s.status_group;

CREATE VIEW public.contact_history_view WITH (security_invoker = true) AS
SELECT
  h.*,
  coalesce(app.user_display_name(h.changed_by), h.system_actor) AS changed_by_name,
  app.user_display_name(h.from_owner_id) AS from_owner_name,
  app.user_display_name(h.to_owner_id)   AS to_owner_name,
  os.label AS old_status_label,
  ns.label AS new_status_label
FROM public.contact_history h
LEFT JOIN public.contact_statuses os ON os.code = h.old_status
LEFT JOIN public.contact_statuses ns ON ns.code = h.new_status;

CREATE VIEW public.follow_ups_due WITH (security_invoker = true) AS
SELECT v.*
FROM public.contacts_view v
WHERE v.follow_up_date IS NOT NULL
  AND v.follow_up_date <= (now() AT TIME ZONE 'Asia/Kolkata')::date;

-- ---------------------------------------------------------------------------
-- Grants (SECURITY_AND_PERMISSIONS.md §7)
-- Supabase grants ALL on new public tables to anon/authenticated by default;
-- start from nothing and grant only what is listed in the design.
-- ---------------------------------------------------------------------------
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;

GRANT SELECT ON public.contact_statuses, public.teams, public.users, public.uploads, public.transfers,
                public.contacts, public.contact_history, public.upload_rows, public.hr_pitch_sections,
                public.audit_log
  TO authenticated;
GRANT SELECT ON public.contacts_view, public.contact_status_counts, public.contact_history_view,
                public.follow_ups_due
  TO authenticated;
-- Direct client writes: Admin-only tables (RLS lets only the Admin through).
GRANT INSERT, UPDATE ON public.teams TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.hr_pitch_sections TO authenticated;

-- hrdb_api: what the api.* functions need (scope checked inside each function).
GRANT SELECT ON ALL TABLES IN SCHEMA public TO hrdb_api;
GRANT INSERT, UPDATE ON public.contacts, public.users, public.uploads, public.upload_rows TO hrdb_api;
GRANT INSERT ON public.transfers, public.contact_history, public.audit_log TO hrdb_api;

-- Helpers used inside policies and views run with the caller's privileges.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA app FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  app.normalize_phone(text), app.normalize_email(text), app.fail(text, text),
  app.jwt_claims(), app.auth_subject(), app.current_user_id(), app.current_user_role(),
  app.current_user_team_id(), app.visible_owner_ids(), app.can_access_owner(uuid),
  app.can_assign_to(uuid), app.user_display_name(uuid), app.current_actor(),
  app.status_is_admin_only(text)
  TO authenticated, hrdb_api;

-- Future tables in public are not granted to clients automatically.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated;
