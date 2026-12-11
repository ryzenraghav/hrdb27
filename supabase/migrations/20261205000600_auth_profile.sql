-- HRDB Phase 0 · 06 · Sign-in gate and profile (B-05, B-06)
-- Design: SECURITY_AND_PERMISSIONS.md §2; SCHEMA.md §12 (api.claim_profile)

-- ---------------------------------------------------------------------------
-- api.claim_profile(): call after every successful sign-in.
--   * Already linked: returns the profile and records last_login_at.
--   * First sign-in: links auth_user_id by the token's email, fills the name
--     from the Google profile if empty, sets first/last login.
--   * No active HRDB user for this identity: records auth.login_denied and
--     returns status 'access_not_granted' (no exception, so the audit row is kept).
-- Returns jsonb: {"status": "ok", "profile": {...}} or {"status": "access_not_granted"}.
-- ---------------------------------------------------------------------------
CREATE FUNCTION api.claim_profile()
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_claims   jsonb := app.jwt_claims();
  v_sub      uuid  := app.auth_subject();
  v_email    text  := app.normalize_email(v_claims ->> 'email');
  v_provider text  := v_claims -> 'app_metadata' ->> 'provider';
  v_name     text  := nullif(btrim(coalesce(v_claims -> 'user_metadata' ->> 'full_name',
                                            v_claims -> 'user_metadata' ->> 'name', '')), '');
  v_user     public.users%ROWTYPE;
BEGIN
  IF v_sub IS NULL THEN
    RETURN jsonb_build_object('status', 'access_not_granted');
  END IF;

  -- Lock order: users row only (no team lock needed).
  SELECT * INTO v_user FROM public.users u WHERE u.auth_user_id = v_sub FOR UPDATE;

  IF NOT FOUND THEN
    -- First sign-in. Google is the only sign-in method (spec); a token from any
    -- other provider can't claim a profile, even with a matching email.
    IF v_email IS NOT NULL AND (v_provider IS NULL OR v_provider = 'google') THEN
      SELECT * INTO v_user FROM public.users u
      WHERE u.email = v_email AND u.auth_user_id IS NULL AND u.is_active
      FOR UPDATE;
    END IF;

    IF v_user.id IS NULL THEN
      INSERT INTO public.audit_log (action, entity_type, metadata)
      VALUES ('auth.login_denied', 'auth',
              jsonb_build_object('email', v_email, 'provider', v_provider, 'reason', 'not_in_users'));
      RETURN jsonb_build_object('status', 'access_not_granted');
    END IF;

    UPDATE public.users u
    SET auth_user_id   = v_sub,
        name           = coalesce(u.name, left(v_name, 150)),
        first_login_at = now(),
        last_login_at  = now()
    WHERE u.id = v_user.id
    RETURNING * INTO v_user;
  ELSE
    IF NOT v_user.is_active THEN
      INSERT INTO public.audit_log (action, entity_type, entity_id, metadata)
      VALUES ('auth.login_denied', 'auth', v_user.id,
              jsonb_build_object('email', v_user.email, 'reason', 'deactivated'));
      RETURN jsonb_build_object('status', 'access_not_granted');
    END IF;
    UPDATE public.users u SET last_login_at = now() WHERE u.id = v_user.id
    RETURNING * INTO v_user;
  END IF;

  RETURN jsonb_build_object(
    'status', 'ok',
    'profile', jsonb_build_object(
      'id', v_user.id,
      'email', v_user.email,
      'name', v_user.name,
      'role', v_user.role,
      'team_id', v_user.team_id,
      'team_name', (SELECT t.name FROM public.teams t WHERE t.id = v_user.team_id),
      'is_active', v_user.is_active,
      'first_login_at', v_user.first_login_at));
END
$$;

ALTER FUNCTION api.claim_profile() OWNER TO hrdb_api;
REVOKE ALL ON FUNCTION api.claim_profile() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.claim_profile() TO authenticated;

-- ---------------------------------------------------------------------------
-- Supabase Auth "before user created" hook: no self sign-up.
-- Refuses to create an auth user whose email is not an active HRDB user.
-- Enable it in the Supabase dashboard (Authentication -> Hooks), pointing at
-- app.auth_before_user_created. Check the payload shape against the current
-- Supabase hook documentation when enabling it. The denial is also recorded by
-- api.claim_profile, so this hook writes no audit row of its own (Auth may roll
-- back the hook's transaction).
-- ---------------------------------------------------------------------------
CREATE FUNCTION app.auth_before_user_created(event jsonb)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_email text := app.normalize_email(event -> 'user' ->> 'email');
BEGIN
  IF v_email IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.users u WHERE u.email = v_email AND u.is_active) THEN
    RETURN '{}'::jsonb;
  END IF;
  RETURN jsonb_build_object('error', jsonb_build_object(
    'http_code', 403,
    'message', 'access_not_granted'));
END
$$;

REVOKE ALL ON FUNCTION app.auth_before_user_created(jsonb) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_auth_admin') THEN
    GRANT USAGE ON SCHEMA app TO supabase_auth_admin;
    GRANT EXECUTE ON FUNCTION app.auth_before_user_created(jsonb) TO supabase_auth_admin;
  END IF;
END
$$;
