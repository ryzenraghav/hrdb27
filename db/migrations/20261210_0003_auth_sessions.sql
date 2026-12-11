-- =============================================================================
-- HRDB live database (hrdb27) - migration 0003
-- Server-side sessions for Google Sign-In (backend step B3).
--
-- STATUS: written for review. NOT APPLIED.
-- Apply (as postgres), only after a backup and explicit approval:
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/migrations/20261210_0003_auth_sessions.sql
-- Roll back: db/rollback/20261210_0003_auth_sessions.down.sql
-- Tests:     tests/db/auth_sessions_migration_test.sql (applies, verifies, rolls back; never commits)
--
-- WHAT THIS ADDS (nothing existing is altered)
--   schema   hrdb_auth                      private schema for authentication state
--   table    hrdb_auth.sessions             one row per login; stores only a SHA-256 of the token
--   function hrdb_auth.login_google(...)    link a pre-registered user to a Google account (first
--                                           login only) and create a session
--   function hrdb_auth.resolve_session(..)  token hash -> user id, if the session and user are valid
--   function hrdb_auth.revoke_session(..)   logout (needs the token, so only its holder can call it)
--   function hrdb_auth.revoke_my_sessions() "log out everywhere" for the user in app.user_id
--   function hrdb_auth.cleanup_sessions()   delete sessions ended more than 7 days ago
--
-- HOW hrdb_app USES IT
--   hrdb_app gets USAGE on the schema and EXECUTE on the five functions, and NOTHING on the table:
--   no SELECT, INSERT, UPDATE or DELETE. It cannot list sessions, read token hashes, or create a
--   session except through login_google. PUBLIC gets nothing (PostgreSQL grants EXECUTE on new
--   functions to PUBLIC by default; that is revoked below).
--
--   The functions are SECURITY DEFINER (they run as their owner, postgres) because a login must
--   find the user BEFORE any identity exists, and RLS hides every users row from hrdb_app until
--   app.user_id is set. Each function does one narrow job, uses no dynamic SQL, and pins
--   search_path to pg_catalog, pg_temp (pg_temp last, so temporary objects cannot shadow
--   anything). Every table and function reference is schema-qualified.
--
-- WHAT IS NOT CHANGED
--   The six public tables, their policies, triggers, constraints and grants; the existing helper
--   functions; roles; default privileges. login_google writes exactly one column of existing data,
--   public.users.google_sub, and only when it is NULL (first sign-in links the account). No trigger
--   fires on that column (trg_enforce_team_membership is UPDATE OF team_id, role, is_active only).
--
-- LOCKING
--   CREATE SCHEMA/TABLE/FUNCTION take no lock on existing tables, except the foreign key to
--   public.users, which takes a SHARE ROW EXCLUSIVE lock on users for the transaction
--   (milliseconds; it blocks writes to users, not reads). lock_timeout gives up instead of queueing.
-- =============================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;   -- everything below is schema-qualified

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

-- Guard 2: preconditions as audited on 2026-12-10.
DO $pre$
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'run as postgres (owner of public.users), not %', current_user;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'hrdb_auth') THEN
    RAISE EXCEPTION 'schema hrdb_auth already exists: migration 0003 was applied already, or the database drifted';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'hrdb_app'
                                                    AND NOT rolsuper AND NOT rolbypassrls) THEN
    RAISE EXCEPTION 'role hrdb_app is missing or is not a restricted role';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
                  WHERE conrelid = 'public.users'::regclass
                    AND conname = 'users_google_sub_unique' AND contype = 'u') THEN
    RAISE EXCEPTION 'expected UNIQUE (google_sub) on public.users is missing';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_policies WHERE schemaname = 'public') <> 6 THEN
    RAISE EXCEPTION 'expected exactly 6 policies in schema public';
  END IF;
END
$pre$;

-- -----------------------------------------------------------------------------
-- Schema: private to postgres; hrdb_app may only resolve names in it (to call functions).
-- -----------------------------------------------------------------------------
CREATE SCHEMA hrdb_auth AUTHORIZATION postgres;
REVOKE ALL ON SCHEMA hrdb_auth FROM PUBLIC;
GRANT USAGE ON SCHEMA hrdb_auth TO hrdb_app;
COMMENT ON SCHEMA hrdb_auth IS
  'HRDB authentication state. hrdb_app has USAGE and EXECUTE on the functions only; no table access.';

-- -----------------------------------------------------------------------------
-- Table
-- -----------------------------------------------------------------------------
CREATE TABLE hrdb_auth.sessions (
  id             uuid        NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  token_hash     bytea       NOT NULL,
  user_id        uuid        NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT pg_catalog.now(),
  last_seen_at   timestamptz NOT NULL DEFAULT pg_catalog.now(),
  expires_at     timestamptz NOT NULL,
  idle_timeout   interval    NOT NULL,
  revoked_at     timestamptz,
  revoked_reason text,
  user_agent     text,
  created_ip     inet,

  CONSTRAINT sessions_pkey PRIMARY KEY (id),
  CONSTRAINT sessions_token_hash_unique UNIQUE (token_hash),
  CONSTRAINT sessions_user_fk FOREIGN KEY (user_id)
    REFERENCES public.users (id) ON DELETE CASCADE,
  -- A SHA-256 digest is exactly 32 bytes; anything else is not a hash and is refused.
  CONSTRAINT sessions_token_hash_is_sha256 CHECK (octet_length(token_hash) = 32),
  CONSTRAINT sessions_expires_after_created CHECK (expires_at > created_at),
  CONSTRAINT sessions_max_lifetime CHECK (expires_at <= created_at + interval '30 days'),
  CONSTRAINT sessions_idle_timeout_range
    CHECK (idle_timeout >= interval '5 minutes' AND idle_timeout <= interval '7 days'),
  CONSTRAINT sessions_last_seen_not_before_created CHECK (last_seen_at >= created_at),
  CONSTRAINT sessions_revocation_complete CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL)),
  CONSTRAINT sessions_revoked_reason_known
    CHECK (revoked_reason IN ('logout', 'logout_all', 'user_inactive', 'session_limit', 'admin')),
  CONSTRAINT sessions_user_agent_length CHECK (char_length(user_agent) <= 512)
);

COMMENT ON TABLE hrdb_auth.sessions IS
  'Server-side login sessions. The browser holds a random 256-bit token in an HttpOnly cookie; only its SHA-256 is stored here.';
COMMENT ON COLUMN hrdb_auth.sessions.token_hash IS 'SHA-256 of the session token (32 bytes). The token itself is never stored.';
COMMENT ON COLUMN hrdb_auth.sessions.expires_at IS 'Absolute expiry; the session ends then however active it is.';
COMMENT ON COLUMN hrdb_auth.sessions.idle_timeout IS 'The session ends if unused for this long (last_seen_at + idle_timeout).';
COMMENT ON COLUMN hrdb_auth.sessions.last_seen_at IS 'Last authenticated request; updated at most once a minute.';

-- Active sessions of one user, newest first: "log out everywhere" and the per-user session cap.
CREATE INDEX idx_sessions_user_active ON hrdb_auth.sessions (user_id, created_at DESC)
  WHERE revoked_at IS NULL;
-- Cleanup of old rows.
CREATE INDEX idx_sessions_expires_at ON hrdb_auth.sessions (expires_at);

-- No policies + FORCE: if the table ever lost its superuser owner or gained a grant by mistake,
-- it would still return no rows. (postgres, a superuser, bypasses RLS regardless.)
ALTER TABLE hrdb_auth.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE hrdb_auth.sessions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE hrdb_auth.sessions FROM PUBLIC;

-- -----------------------------------------------------------------------------
-- login_google: called by the backend ONLY after it has verified the Google ID token
-- (signature, issuer, audience, expiry, email_verified, domain). The database cannot verify a
-- Google token itself; it re-checks the inputs' shape and the domain as a second layer.
--
-- Outcomes (one row): 'ok' with ids, or a refusal with NULL ids:
--   not_registered     no HRDB user has this email
--   ambiguous_email    more than one HRDB user matches the email ignoring case (data problem)
--   inactive           the HRDB user exists but is deactivated
--   identity_conflict  the HRDB user is already linked to a DIFFERENT Google account, or this
--                      Google account is already linked to another HRDB user
--   email_mismatch     this Google account is linked to an HRDB user whose email is no longer the
--                      token's email (account reassigned or renamed: an admin must re-link it)
-- -----------------------------------------------------------------------------
CREATE FUNCTION hrdb_auth.login_google(
  p_google_sub   text,
  p_email        text,
  p_token_hash   bytea,
  p_lifetime     interval,
  p_idle_timeout interval,
  p_user_agent   text DEFAULT NULL,
  p_ip           inet DEFAULT NULL
)
RETURNS TABLE (outcome text, hrdb_user_id uuid, new_session_id uuid, session_expires_at timestamptz)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  c_max_sessions constant integer := 10;
  v_email   text := lower(btrim(p_email));
  v_user    public.users%ROWTYPE;
  v_matches integer;
  v_session uuid;
  v_expires timestamptz;
BEGIN
  -- Input shape (the backend validates first; a failure here is a backend bug, so it raises).
  IF p_google_sub IS NULL OR p_google_sub !~ '^[!-~]{1,255}$' THEN
    RAISE EXCEPTION 'login_google: invalid google subject' USING ERRCODE = '22023';
  END IF;
  IF v_email IS NULL OR char_length(v_email) > 255 OR v_email !~ '^[^@[:space:]]+@svce\.ac\.in$' THEN
    RAISE EXCEPTION 'login_google: email must be an @svce.ac.in address' USING ERRCODE = '22023';
  END IF;
  IF p_token_hash IS NULL OR octet_length(p_token_hash) <> 32 THEN
    RAISE EXCEPTION 'login_google: token hash must be 32 bytes' USING ERRCODE = '22023';
  END IF;
  IF p_lifetime IS NULL OR p_lifetime < interval '5 minutes' OR p_lifetime > interval '30 days'
     OR p_idle_timeout IS NULL OR p_idle_timeout < interval '5 minutes'
     OR p_idle_timeout > interval '7 days' OR p_idle_timeout > p_lifetime THEN
    RAISE EXCEPTION 'login_google: session lifetime or idle timeout out of range' USING ERRCODE = '22023';
  END IF;

  -- 1. Already linked: find by the stable Google subject. The email must still match, so that
  --    reassigning an HRDB account to another person cannot be inherited by the old Google account.
  SELECT u.* INTO v_user FROM public.users u WHERE u.google_sub = p_google_sub FOR UPDATE;
  IF FOUND THEN
    IF lower(btrim(v_user.email)) <> v_email THEN
      RETURN QUERY SELECT 'email_mismatch'::text, NULL::uuid, NULL::uuid, NULL::timestamptz;
      RETURN;
    END IF;
  ELSE
    -- 2. First sign-in: find the pre-registered user by email (ignoring case and spaces).
    SELECT count(*) INTO v_matches FROM public.users u WHERE lower(btrim(u.email)) = v_email;
    IF v_matches = 0 THEN
      RETURN QUERY SELECT 'not_registered'::text, NULL::uuid, NULL::uuid, NULL::timestamptz;
      RETURN;
    ELSIF v_matches > 1 THEN
      RETURN QUERY SELECT 'ambiguous_email'::text, NULL::uuid, NULL::uuid, NULL::timestamptz;
      RETURN;
    END IF;
    -- FOR UPDATE serialises concurrent first sign-ins; a waiting one re-reads the row and sees
    -- the google_sub the first one set.
    SELECT u.* INTO v_user FROM public.users u WHERE lower(btrim(u.email)) = v_email FOR UPDATE;
    IF v_user.google_sub IS NOT NULL THEN
      -- Linked to a different Google account (the same one would have matched in step 1).
      RETURN QUERY SELECT 'identity_conflict'::text, NULL::uuid, NULL::uuid, NULL::timestamptz;
      RETURN;
    END IF;
  END IF;

  IF NOT v_user.is_active THEN
    RETURN QUERY SELECT 'inactive'::text, NULL::uuid, NULL::uuid, NULL::timestamptz;
    RETURN;
  END IF;

  -- Link on first sign-in. UNIQUE (google_sub) makes it impossible for one Google account to be
  -- linked to two HRDB users, even under a race.
  IF v_user.google_sub IS NULL THEN
    BEGIN
      UPDATE public.users u SET google_sub = p_google_sub
       WHERE u.id = v_user.id AND u.google_sub IS NULL;
    EXCEPTION WHEN unique_violation THEN
      RETURN QUERY SELECT 'identity_conflict'::text, NULL::uuid, NULL::uuid, NULL::timestamptz;
      RETURN;
    END;
  END IF;

  INSERT INTO hrdb_auth.sessions AS s (token_hash, user_id, expires_at, idle_timeout, user_agent, created_ip)
  VALUES (p_token_hash, v_user.id, pg_catalog.now() + p_lifetime, p_idle_timeout,
          left(p_user_agent, 512), p_ip)
  RETURNING s.id, s.expires_at INTO v_session, v_expires;

  -- Keep at most c_max_sessions active sessions per user: the new session plus the newest
  -- (c_max_sessions - 1) others; older active ones are revoked. The new session is never revoked.
  UPDATE hrdb_auth.sessions s
     SET revoked_at = pg_catalog.now(), revoked_reason = 'session_limit'
   WHERE s.user_id = v_user.id
     AND s.id <> v_session
     AND s.revoked_at IS NULL
     AND s.expires_at > pg_catalog.now()
     AND s.id NOT IN (SELECT k.id FROM hrdb_auth.sessions k
                       WHERE k.user_id = v_user.id AND k.id <> v_session AND k.revoked_at IS NULL
                         AND k.expires_at > pg_catalog.now()
                       ORDER BY k.created_at DESC, k.id DESC
                       LIMIT c_max_sessions - 1);

  RETURN QUERY SELECT 'ok'::text, v_user.id, v_session, v_expires;
END
$fn$;

-- -----------------------------------------------------------------------------
-- resolve_session: called on every authenticated request (outside any user transaction).
-- Returns one row when the session exists, is not revoked, is within both its absolute expiry
-- and its idle timeout, and its user is active; otherwise no rows. A session whose user has been
-- deactivated is revoked on the spot. last_seen_at is refreshed at most once a minute.
-- -----------------------------------------------------------------------------
CREATE FUNCTION hrdb_auth.resolve_session(p_token_hash bytea)
RETURNS TABLE (session_user_id uuid, session_id uuid, session_expires_at timestamptz)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  r record;
BEGIN
  IF p_token_hash IS NULL OR octet_length(p_token_hash) <> 32 THEN
    RETURN;
  END IF;

  SELECT s.id, s.user_id, s.expires_at, s.last_seen_at, s.idle_timeout, u.is_active
    INTO r
    FROM hrdb_auth.sessions s
    JOIN public.users u ON u.id = s.user_id
   WHERE s.token_hash = p_token_hash
     AND s.revoked_at IS NULL;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF r.expires_at <= pg_catalog.now() OR r.last_seen_at + r.idle_timeout <= pg_catalog.now() THEN
    RETURN;
  END IF;

  IF NOT r.is_active THEN
    UPDATE hrdb_auth.sessions s SET revoked_at = pg_catalog.now(), revoked_reason = 'user_inactive'
     WHERE s.id = r.id AND s.revoked_at IS NULL;
    RETURN;
  END IF;

  IF r.last_seen_at < pg_catalog.now() - interval '1 minute' THEN
    UPDATE hrdb_auth.sessions s SET last_seen_at = pg_catalog.now() WHERE s.id = r.id;
  END IF;

  RETURN QUERY SELECT r.user_id, r.id, r.expires_at;
END
$fn$;

-- -----------------------------------------------------------------------------
-- revoke_session: logout. Requires the token's hash, so only the session's holder can end it.
-- Returns true if an active session was revoked.
-- -----------------------------------------------------------------------------
CREATE FUNCTION hrdb_auth.revoke_session(p_token_hash bytea)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  n integer;
BEGIN
  IF p_token_hash IS NULL OR octet_length(p_token_hash) <> 32 THEN
    RETURN false;
  END IF;
  UPDATE hrdb_auth.sessions s SET revoked_at = pg_catalog.now(), revoked_reason = 'logout'
   WHERE s.token_hash = p_token_hash AND s.revoked_at IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n > 0;
END
$fn$;

-- -----------------------------------------------------------------------------
-- revoke_my_sessions: "log out everywhere". Acts only on the user in app.user_id, so it must be
-- called inside the backend's user transaction (B2), never with a user id argument.
-- Returns the number of sessions revoked.
-- -----------------------------------------------------------------------------
CREATE FUNCTION hrdb_auth.revoke_my_sessions()
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_user uuid := public.current_app_user_id();
  n integer;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'revoke_my_sessions: no user identity in this transaction' USING ERRCODE = '42501';
  END IF;
  UPDATE hrdb_auth.sessions s SET revoked_at = pg_catalog.now(), revoked_reason = 'logout_all'
   WHERE s.user_id = v_user AND s.revoked_at IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$fn$;

-- -----------------------------------------------------------------------------
-- cleanup_sessions: deletes sessions that ended (expired, idled out or revoked) more than
-- 7 days ago. The 7 days keep recent sessions available for investigating a security incident.
-- The backend calls it at startup and hourly. Returns the number of rows deleted.
-- -----------------------------------------------------------------------------
CREATE FUNCTION hrdb_auth.cleanup_sessions()
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  c_retention constant interval := interval '7 days';
  n integer;
BEGIN
  DELETE FROM hrdb_auth.sessions s
   WHERE s.expires_at < pg_catalog.now() - c_retention
      OR s.revoked_at < pg_catalog.now() - c_retention
      OR s.last_seen_at + s.idle_timeout < pg_catalog.now() - c_retention;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$fn$;

-- -----------------------------------------------------------------------------
-- Function privileges: nobody but hrdb_app (and the owner) may call them.
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION hrdb_auth.login_google(text, text, bytea, interval, interval, text, inet) FROM PUBLIC;
REVOKE ALL ON FUNCTION hrdb_auth.resolve_session(bytea)  FROM PUBLIC;
REVOKE ALL ON FUNCTION hrdb_auth.revoke_session(bytea)   FROM PUBLIC;
REVOKE ALL ON FUNCTION hrdb_auth.revoke_my_sessions()    FROM PUBLIC;
REVOKE ALL ON FUNCTION hrdb_auth.cleanup_sessions()      FROM PUBLIC;
GRANT EXECUTE ON FUNCTION hrdb_auth.login_google(text, text, bytea, interval, interval, text, inet) TO hrdb_app;
GRANT EXECUTE ON FUNCTION hrdb_auth.resolve_session(bytea)  TO hrdb_app;
GRANT EXECUTE ON FUNCTION hrdb_auth.revoke_session(bytea)   TO hrdb_app;
GRANT EXECUTE ON FUNCTION hrdb_auth.revoke_my_sessions()    TO hrdb_app;
GRANT EXECUTE ON FUNCTION hrdb_auth.cleanup_sessions()      TO hrdb_app;

-- -----------------------------------------------------------------------------
-- Post-checks: fail (and undo everything) unless the result is exactly as designed.
-- -----------------------------------------------------------------------------
DO $post$
DECLARE
  n integer;
BEGIN
  -- hrdb_app has no privilege of any kind on the table.
  IF has_table_privilege('hrdb_app', 'hrdb_auth.sessions', 'SELECT')
     OR has_table_privilege('hrdb_app', 'hrdb_auth.sessions', 'INSERT')
     OR has_table_privilege('hrdb_app', 'hrdb_auth.sessions', 'UPDATE')
     OR has_table_privilege('hrdb_app', 'hrdb_auth.sessions', 'DELETE')
     OR has_table_privilege('hrdb_app', 'hrdb_auth.sessions', 'TRUNCATE')
     OR has_table_privilege('hrdb_app', 'hrdb_auth.sessions', 'REFERENCES')
     OR has_table_privilege('hrdb_app', 'hrdb_auth.sessions', 'TRIGGER') THEN
    RAISE EXCEPTION 'post-check: hrdb_app must have no privileges on hrdb_auth.sessions';
  END IF;
  IF has_schema_privilege('hrdb_app', 'hrdb_auth', 'CREATE')
     OR NOT has_schema_privilege('hrdb_app', 'hrdb_auth', 'USAGE') THEN
    RAISE EXCEPTION 'post-check: hrdb_app must have USAGE only on schema hrdb_auth';
  END IF;

  -- Exactly five functions, all SECURITY DEFINER, owned by postgres, with the pinned search_path,
  -- executable by hrdb_app, and NOT by PUBLIC.
  SELECT count(*) INTO n
    FROM pg_catalog.pg_proc p
   WHERE p.pronamespace = 'hrdb_auth'::regnamespace
     AND p.prosecdef
     AND pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
     AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']
     AND has_function_privilege('hrdb_app', p.oid, 'EXECUTE')
     AND p.proacl IS NOT NULL   -- NULL means the default ACL, which includes EXECUTE for PUBLIC
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) a WHERE a.grantee = 0);
  IF n <> 5 OR (SELECT count(*) FROM pg_catalog.pg_proc WHERE pronamespace = 'hrdb_auth'::regnamespace) <> 5 THEN
    RAISE EXCEPTION 'post-check: expected 5 locked-down SECURITY DEFINER functions in hrdb_auth, found %', n;
  END IF;

  IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_catalog.pg_class
           WHERE oid = 'hrdb_auth.sessions'::regclass) THEN
    RAISE EXCEPTION 'post-check: RLS must be enabled and forced on hrdb_auth.sessions';
  END IF;

  -- Nothing in public changed shape.
  IF (SELECT count(*) FROM pg_catalog.pg_policies WHERE schemaname = 'public') <> 6 THEN
    RAISE EXCEPTION 'post-check: public policies changed';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r') <> 6 THEN
    RAISE EXCEPTION 'post-check: public tables changed';
  END IF;

  RAISE NOTICE 'migration 0003: schema hrdb_auth, table sessions and 5 functions created; post-checks passed';
END
$post$;
