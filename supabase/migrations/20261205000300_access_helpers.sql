-- HRDB Phase 0 · 03 · Identity and access helpers (B-08)
-- Design: SECURITY_AND_PERMISSIONS.md §2, §4 (helper semantics); SCHEMA.md §0
--
-- Identity comes from the request's JWT claims, read the same way Supabase's
-- auth.uid() reads them (setting request.jwt.claims / request.jwt.claim.sub).
-- That keeps this file free of any dependency on Supabase's auth schema:
-- another backend sets request.jwt.claims with SET LOCAL per transaction.
-- Role, team and active state are always read from public.users (rule S-1),
-- never from the token.
--
-- All helpers are SECURITY DEFINER and owned by the migration role (the table
-- owner), so reading public.users inside them is not filtered by RLS. That is
-- what prevents policy recursion on users.

CREATE FUNCTION app.jwt_claims()
RETURNS jsonb
LANGUAGE sql STABLE
SET search_path = ''
AS $$
  SELECT coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb)
$$;

-- Identity-provider user id of the caller (NULL if absent or not a uuid).
CREATE FUNCTION app.auth_subject()
RETURNS uuid
LANGUAGE sql STABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN s ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              THEN s::uuid END
  FROM (SELECT coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''),
                        app.jwt_claims() ->> 'sub') AS s) a
$$;

-- users.id of the caller, only if the caller is an active HRDB user.
CREATE FUNCTION app.current_user_id()
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT u.id FROM public.users u
  WHERE u.auth_user_id = app.auth_subject() AND u.is_active
$$;

CREATE FUNCTION app.current_user_role()
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT u.role FROM public.users u
  WHERE u.auth_user_id = app.auth_subject() AND u.is_active
$$;

CREATE FUNCTION app.current_user_team_id()
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT u.team_id FROM public.users u
  WHERE u.auth_user_id = app.auth_subject() AND u.is_active
$$;

-- Owners whose contacts the caller may see.
--   Member: {self}. ED: every user of the own team (active or not, incl. self).
--   Admin: NULL (policies use a separate admin branch). Unknown/inactive: NULL.
CREATE FUNCTION app.visible_owner_ids()
RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE me.role
           WHEN 'member' THEN ARRAY[me.id]
           WHEN 'ed' THEN ARRAY(SELECT u.id FROM public.users u WHERE u.team_id = me.team_id)
         END
  FROM public.users me
  WHERE me.auth_user_id = app.auth_subject() AND me.is_active
$$;

CREATE FUNCTION app.can_access_owner(p_owner uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(
    app.current_user_role() = 'admin' OR p_owner = ANY (app.visible_owner_ids()),
    false)
$$;

-- May the caller make p_owner the owner of a contact?
-- Target must be an active member/ed. Member: only self. ED: own team. Admin: anyone eligible.
CREATE FUNCTION app.can_assign_to(p_owner uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce((
    SELECT CASE me.role
             WHEN 'member' THEN t.id = me.id
             WHEN 'ed'     THEN t.team_id = me.team_id
             WHEN 'admin'  THEN true
             ELSE false
           END
    FROM public.users me
    JOIN public.users t ON t.id = p_owner AND t.is_active AND t.role IN ('member', 'ed')
    WHERE me.auth_user_id = app.auth_subject() AND me.is_active
  ), false)
$$;

-- Returns only a user's display name (for history), never other columns.
CREATE FUNCTION app.user_display_name(p_user uuid)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(u.name, 'HRDB user') FROM public.users u WHERE u.id = p_user
$$;

-- The accountable actor of the current transaction (Q-54):
-- the signed-in HRDB user, else the declared hrdb.system_actor, else an error.
CREATE FUNCTION app.current_actor(OUT actor_id uuid, OUT system_actor text)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  actor_id := app.current_user_id();
  IF actor_id IS NULL THEN
    system_actor := nullif(btrim(current_setting('hrdb.system_actor', true)), '');
    IF system_actor IS NULL THEN
      PERFORM app.fail('attribution_required',
        'No signed-in HRDB user: run SET LOCAL hrdb.system_actor = ''<who>:<why>'' first');
    END IF;
  END IF;
END
$$;

CREATE FUNCTION app.status_is_admin_only(p_code text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce((SELECT s.admin_only FROM public.contact_statuses s WHERE s.code = p_code), false)
$$;
