\set ON_ERROR_STOP on
-- =============================================================================
-- HRDB migration 0011: verified actor identity, trigger search paths, ownership integrity and a
-- shared import rate limit (Stage 7: db/plans/20261213_stage7_security_hardening.md).
-- Forward-only: no earlier migration file is edited; functions created by earlier migrations are
-- replaced here with CREATE OR REPLACE and restored exactly by the rollback.
--
-- Apply (as postgres) with:  psql --single-transaction -v ON_ERROR_STOP=1 -f <this file>
-- Requires: migrations 0001-0010; the pgcrypto extension (present in hrdb27); and the login role
-- hrdb_login, created BEFORE this migration by the operator (LOGIN, no superuser, no CREATEDB,
-- CREATEROLE or BYPASSRLS, member of no role), with its password set out of band. This file
-- creates no role and contains no secret.
--
-- 1. Verified identity (Stage 5 F-03). Until now current_app_user_id() returned whatever the
--    caller put in the setting app.user_id, so anyone with the hrdb_app login could act, under RLS
--    and in the audit log, as any user. Now:
--    - hrdb_auth.begin_request(token_hash) checks an active session (not revoked, not expired, not
--      idle, user active) and stamps the transaction with app.user_id, app.session_id and
--      app.identity_mac = HMAC-SHA256(key, backend pid | transaction start | user | session).
--      The key lives in hrdb_auth.identity_key, readable by postgres only, generated here from
--      pgcrypto's strong random bytes.
--    - current_app_user_id() returns the user only when that MAC verifies. A hand-set app.user_id
--      (or a MAC copied from another connection or transaction) gives no identity: RLS denies and
--      audited writes fail closed. A session whose LOGIN is a superuser is trusted as before
--      (maintenance and the SQL test suites; a superuser can bypass everything anyway).
--    - hrdb_auth.login_google is no longer executable by hrdb_app, only by hrdb_login: whoever
--      holds just the hrdb_app login can no longer mint a session for someone else.
--    - audit_log.session_id records the session behind each application-attributed row.
--    - hrdb_auth.record_sign_in_denied(email, reason) records refused sign-ins (Q-35) for
--      hrdb_login, as system actor 'auth:google-sign-in'.
-- 2. Trigger search paths (Stage 5 F-05). enforce_team_membership_rules() and validate_team_ed()
--    named users and teams without a schema and had no search_path, so a session's temporary
--    tables could stand in for them. Both are replaced with schema-qualified bodies and a pinned
--    search_path; current_app_user_role() and current_app_team_id() get pg_temp pinned last.
-- 3. Ownership integrity (Stage 6 remaining risks):
--    - Q-51: a user who owns contacts (deleted ones included) cannot become an admin (HRD07);
--    - a contact's owner must be a member or an ED (HRD08), checked under the owner's row lock;
--    - restoring a deleted contact requires an active member or ED owner (HRD09);
--      public.contact_restore(contact, new_owner) reassigns and restores in one step (admin only).
-- 4. Shared rate limit (Stage 5 F-09): hrdb_auth.rate_limit_hits and public.take_rate_limit(),
--    counted per verified user under an advisory lock, shared by every backend process.
-- 5. RLS policies check the identity once per statement: every helper call in a public policy is
--    wrapped in a scalar sub-select (an InitPlan). The rules are unchanged (the helpers are STABLE);
--    without this, verifying the identity per row made a 20,000-contact read ~8x slower.
--
-- New SQLSTATEs: HRD07 (owns contacts), HRD08 (owner not a member or ED), HRD09 (restore owner).
-- Rollback: db/rollback/20261213_0011_identity_and_integrity_hardening.down.sql.
-- =============================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

DO $pre$
DECLARE
  r record;
  n bigint;
BEGIN
  IF statement_timestamp() = transaction_timestamp() THEN
    RAISE EXCEPTION 'run this migration inside one transaction: psql --single-transaction';
  END IF;
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'run as postgres, not %', current_user;
  END IF;
  -- 0010 (and so 0009, 0008, 0007) must be applied.
  IF pg_catalog.to_regprocedure('public.users_admin_actor_guard()') IS NULL
     OR pg_catalog.to_regprocedure('public.contacts_handover_deleted(uuid, uuid)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                     WHERE attrelid = 'public.uploads'::regclass AND attname = 'import_fingerprint' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'migration 0010 must be applied first; nothing was changed';
  END IF;
  IF pg_catalog.to_regprocedure('hrdb_auth.begin_request(bytea)') IS NOT NULL
     OR pg_catalog.to_regclass('hrdb_auth.identity_key') IS NOT NULL
     OR pg_catalog.to_regclass('hrdb_auth.rate_limit_hits') IS NOT NULL THEN
    RAISE EXCEPTION 'migration 0011 is applied already (or partly); nothing was changed';
  END IF;
  -- pgcrypto (HMAC and strong random bytes), installed in public.
  IF pg_catalog.to_regprocedure('public.hmac(bytea, bytea, text)') IS NULL
     OR pg_catalog.to_regprocedure('public.gen_random_bytes(integer)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'pgcrypto' AND extnamespace = 'public'::regnamespace) THEN
    RAISE EXCEPTION 'the pgcrypto extension (in schema public) is required; nothing was changed';
  END IF;
  -- The login role, provisioned by the operator beforehand, with no extra power.
  SELECT * INTO r FROM pg_catalog.pg_roles WHERE rolname = 'hrdb_login';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'create the login role hrdb_login first (LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT, password set out of band); nothing was changed';
  END IF;
  IF r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolbypassrls OR r.rolreplication OR NOT r.rolcanlogin
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid OR m.roleid = r.oid) THEN
    RAISE EXCEPTION 'hrdb_login must be a plain LOGIN role (no superuser, CREATEDB, CREATEROLE, BYPASSRLS, REPLICATION or role memberships); nothing was changed';
  END IF;
  -- Q-51: no admin may own contacts already (counts only).
  SELECT count(*) INTO n FROM public.contacts c JOIN public.users u ON u.id = c.owner_id WHERE u.role = 'admin';
  IF n > 0 THEN
    RAISE EXCEPTION '% contact(s) are owned by an admin; hand them over first (Q-51); nothing was changed', n;
  END IF;
END
$pre$;

-- =============================================================================
-- 1. Verified identity
-- =============================================================================
CREATE TABLE hrdb_auth.identity_key (
  singleton boolean PRIMARY KEY DEFAULT true CONSTRAINT identity_key_singleton CHECK (singleton),
  key bytea NOT NULL CONSTRAINT identity_key_length CHECK (pg_catalog.octet_length(key) = 32),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);
REVOKE ALL ON TABLE hrdb_auth.identity_key FROM PUBLIC;
INSERT INTO hrdb_auth.identity_key (key) VALUES (public.gen_random_bytes(32));
COMMENT ON TABLE hrdb_auth.identity_key IS
  'HRDB migration 0011: the HMAC key that binds a transaction''s identity to a verified session. Readable by postgres only; rotate with UPDATE (open transactions then lose their identity).';

-- Internal: the MAC of an identity in THIS transaction on THIS connection. Not executable by any
-- application role.
CREATE FUNCTION hrdb_auth.identity_mac(p_user uuid, p_session uuid)
  RETURNS text
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
  SELECT pg_catalog.encode(public.hmac(
           pg_catalog.convert_to(pg_catalog.concat_ws('|', 'hrdb-identity-v1', pg_catalog.pg_backend_pid(),
             pg_catalog.to_char(pg_catalog.transaction_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'), p_user, p_session), 'UTF8'),
           (SELECT k.key FROM hrdb_auth.identity_key k WHERE k.singleton), 'sha256'), 'hex')
   WHERE p_user IS NOT NULL AND p_session IS NOT NULL;
$fn$;

CREATE OR REPLACE FUNCTION public.current_app_user_id()
  RETURNS uuid
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_text text := NULLIF(pg_catalog.current_setting('app.user_id', true), '');
  v_user uuid;
BEGIN
  IF v_text IS NULL THEN
    RETURN NULL;
  END IF;
  v_user := v_text::uuid;
  -- A session whose login is a superuser (maintenance, the SQL test suites) is trusted as before.
  IF (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = session_user) THEN
    RETURN v_user;
  END IF;
  -- Everyone else: only the identity hrdb_auth.begin_request stamped in this transaction.
  IF hrdb_auth.identity_mac(v_user, NULLIF(pg_catalog.current_setting('app.session_id', true), '')::uuid)
     = NULLIF(pg_catalog.current_setting('app.identity_mac', true), '') THEN
    RETURN v_user;
  END IF;
  RETURN NULL;
END
$fn$;

CREATE FUNCTION public.current_app_session_id()
  RETURNS uuid
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_session uuid := NULLIF(pg_catalog.current_setting('app.session_id', true), '')::uuid;
BEGIN
  IF v_session IS NULL OR public.current_app_user_id() IS NULL THEN
    RETURN NULL;
  END IF;
  -- A verified identity (not the superuser path) carries its session.
  IF hrdb_auth.identity_mac(NULLIF(pg_catalog.current_setting('app.user_id', true), '')::uuid, v_session)
     = NULLIF(pg_catalog.current_setting('app.identity_mac', true), '') THEN
    RETURN v_session;
  END IF;
  RETURN NULL;
END
$fn$;

CREATE FUNCTION hrdb_auth.begin_request(p_token_hash bytea)
  RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_user uuid;
  v_session uuid;
BEGIN
  IF NULLIF(pg_catalog.current_setting('app.user_id', true), '') IS NOT NULL
     OR NULLIF(pg_catalog.current_setting('app.identity_mac', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'begin_request: this transaction already carries an identity' USING ERRCODE = '55000';
  END IF;
  IF p_token_hash IS NULL OR pg_catalog.octet_length(p_token_hash) <> 32 THEN
    RETURN NULL;
  END IF;
  -- Read-only (works in READ ONLY transactions): the same validity rules as resolve_session.
  SELECT s.user_id, s.id INTO v_user, v_session
    FROM hrdb_auth.sessions s
    JOIN public.users u ON u.id = s.user_id
   WHERE s.token_hash = p_token_hash
     AND s.revoked_at IS NULL
     AND s.expires_at > pg_catalog.now()
     AND s.last_seen_at + s.idle_timeout > pg_catalog.now()
     AND u.is_active;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  PERFORM pg_catalog.set_config('app.user_id', v_user::text, true);
  PERFORM pg_catalog.set_config('app.session_id', v_session::text, true);
  PERFORM pg_catalog.set_config('app.identity_mac', hrdb_auth.identity_mac(v_user, v_session), true);
  RETURN v_user;
END
$fn$;

-- Sign-in moves to its own login role (the backend's second, sign-in-only connection).
REVOKE EXECUTE ON FUNCTION hrdb_auth.login_google(text, text, bytea, interval, interval, text, inet) FROM hrdb_app;
GRANT USAGE ON SCHEMA hrdb_auth TO hrdb_login;
GRANT EXECUTE ON FUNCTION hrdb_auth.login_google(text, text, bytea, interval, interval, text, inet) TO hrdb_login;

-- Audit rows remember the session behind an application identity.
ALTER TABLE public.audit_log ADD COLUMN session_id uuid;
COMMENT ON COLUMN public.audit_log.session_id IS
  'HRDB migration 0011: the verified session (hrdb_auth.begin_request) behind actor_id; NULL for system and maintenance rows. Stamped by the database; not insertable by hrdb_app.';

CREATE OR REPLACE FUNCTION public.audit_log_stamp()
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
    NEW.session_id := public.current_app_session_id();
  ELSE
    NEW.actor_id := NULL;
    NEW.session_id := NULL;
    NEW.system_actor := pg_catalog.left(coalesce(
      NULLIF(pg_catalog.btrim(pg_catalog.current_setting('hrdb.system_actor', true)), ''),
      'db:' || session_user), 100);
  END IF;
  RETURN NEW;
END
$fn$;

-- Q-35: refused sign-ins (outcomes of login_google), at most one row per email and reason per
-- 10 minutes so a flood of refusals cannot flood the log.
CREATE FUNCTION hrdb_auth.record_sign_in_denied(p_email text, p_reason text)
  RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_email text := pg_catalog.lower(pg_catalog.btrim(p_email));
BEGIN
  IF p_reason IS NULL OR p_reason NOT IN ('not_registered', 'ambiguous_email', 'inactive', 'identity_conflict', 'email_mismatch') THEN
    RAISE EXCEPTION 'record_sign_in_denied: unknown reason' USING ERRCODE = '22023';
  END IF;
  IF v_email IS NULL OR v_email !~ '^[[:print:]]{3,254}$' OR pg_catalog.strpos(v_email, '@') = 0 THEN
    RAISE EXCEPTION 'record_sign_in_denied: invalid email' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM public.audit_log a
              WHERE a.action = 'auth.login_denied' AND a.occurred_at > pg_catalog.now() - interval '10 minutes'
                AND a.details ->> 'email' = v_email AND a.details ->> 'reason' = p_reason) THEN
    RETURN false;
  END IF;
  PERFORM pg_catalog.set_config('hrdb.system_actor', 'auth:google-sign-in', true);
  INSERT INTO public.audit_log (action, entity_type, entity_id, details)
  VALUES ('auth.login_denied', 'user', NULL, pg_catalog.jsonb_build_object('email', v_email, 'reason', p_reason));
  RETURN true;
END
$fn$;

-- =============================================================================
-- 2. Trigger search paths (F-05): the same rules, every table schema-qualified, path pinned.
-- =============================================================================
CREATE OR REPLACE FUNCTION public.enforce_team_membership_rules()
  RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    member_count INTEGER;
    locked_team_id UUID;
BEGIN
    -- Lock old and new team rows in a consistent order.
    -- This serializes membership changes within each team.
    IF TG_OP = 'UPDATE' THEN
        FOR locked_team_id IN
            SELECT t.id
            FROM public.teams t
            WHERE t.id = OLD.team_id OR t.id = NEW.team_id
            ORDER BY t.id
            FOR UPDATE
        LOOP
            NULL;
        END LOOP;
    ELSIF NEW.team_id IS NOT NULL THEN
        PERFORM 1
        FROM public.teams t
        WHERE t.id = NEW.team_id
        FOR UPDATE;
    END IF;

    -- An assigned ED cannot be deactivated or changed to another role.
    IF EXISTS (
        SELECT 1
        FROM public.teams t
        WHERE t.ed_id = NEW.id
    ) AND (
        NEW.role IS DISTINCT FROM 'ed'::public.user_role
        OR NEW.is_active IS NOT TRUE
    ) THEN
        RAISE EXCEPTION
            'An assigned team ED cannot be deactivated or have their role changed. Reassign the team ED first.';
    END IF;

    -- Enforce a maximum of 14 active members per team.
    IF NEW.role = 'member'::public.user_role
       AND NEW.is_active = TRUE
       AND NEW.team_id IS NOT NULL THEN

        SELECT COUNT(*)
        INTO member_count
        FROM public.users u
        WHERE u.team_id = NEW.team_id
          AND u.role = 'member'::public.user_role
          AND u.is_active = TRUE
          AND u.id <> NEW.id;

        IF member_count >= 14 THEN
            RAISE EXCEPTION
                'This team already has 14 active members. Maximum is 14 members plus 1 ED.';
        END IF;
    END IF;

    RETURN NEW;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.validate_team_ed()
  RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
    ed_role public.user_role;
    ed_active BOOLEAN;
BEGIN
    SELECT u.role, u.is_active
    INTO ed_role, ed_active
    FROM public.users u
    WHERE u.id = NEW.ed_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'The assigned ED user does not exist.';
    END IF;

    IF ed_role IS DISTINCT FROM 'ed'::public.user_role
       OR ed_active IS NOT TRUE THEN
        RAISE EXCEPTION
            'A team must be assigned to an active user with the ED role.';
    END IF;

    RETURN NEW;
END;
$fn$;

ALTER FUNCTION public.current_app_user_role() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION public.current_app_team_id() SET search_path = pg_catalog, pg_temp;

-- =============================================================================
-- 3. Ownership integrity
-- =============================================================================
-- Q-51: a user becomes an admin only if they own no contacts (deleted ones included).
CREATE FUNCTION public.users_admin_owns_no_contacts()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF EXISTS (SELECT 1 FROM public.contacts c WHERE c.owner_id = NEW.id) THEN
    RAISE EXCEPTION 'HRDB admin rule: a user who owns contacts cannot become an admin; hand the contacts over first'
      USING ERRCODE = 'HRD07';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER trg_users_admin_owns_no_contacts
  BEFORE UPDATE OF role ON public.users
  FOR EACH ROW WHEN (NEW.role = 'admin' AND OLD.role IS DISTINCT FROM 'admin')
  EXECUTE FUNCTION public.users_admin_owns_no_contacts();

-- A contact's owner is a member or an ED, checked under the owner's row lock, so a promotion to
-- admin committed meanwhile is seen (the counterpart of the trigger above).
CREATE FUNCTION public.contacts_owner_eligible_guard()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.owner_id IS NOT DISTINCT FROM OLD.owner_id THEN
    RETURN NULL;
  END IF;
  PERFORM 1 FROM public.users u WHERE u.id = NEW.owner_id AND u.role IN ('member', 'ed') FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'contacts: the owner must be a member or an ED' USING ERRCODE = 'HRD08';
  END IF;
  RETURN NULL;
END
$fn$;
CREATE TRIGGER trg_contacts_owner_eligible
  AFTER INSERT OR UPDATE OF owner_id ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION public.contacts_owner_eligible_guard();

-- Restoring a deleted contact requires an active member or ED owner.
CREATE FUNCTION public.contacts_restore_owner_guard()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  PERFORM 1 FROM public.users u WHERE u.id = NEW.owner_id AND u.is_active AND u.role IN ('member', 'ed') FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'contacts: a restored contact needs an active member or ED as its owner' USING ERRCODE = 'HRD09';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER trg_contacts_restore_owner
  BEFORE UPDATE OF deleted_at ON public.contacts
  FOR EACH ROW WHEN (OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL)
  EXECUTE FUNCTION public.contacts_restore_owner_guard();

-- Restore to a new owner in one step (admin only): the reassignment is written to the contact's
-- history by the existing trigger, the restore to the audit log by 0009's trigger.
CREATE FUNCTION public.contact_restore(p_contact_id uuid, p_new_owner uuid)
  RETURNS integer
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF public.current_app_user_role() IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'contacts: only an admin can restore contacts' USING ERRCODE = '42501';
  END IF;
  IF p_new_owner IS NULL THEN
    RAISE EXCEPTION 'contacts: choose the new owner' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.contacts c WHERE c.id = p_contact_id AND c.deleted_at IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'contacts: deleted contact not found' USING ERRCODE = 'HRD01';
  END IF;
  UPDATE public.contacts c SET owner_id = p_new_owner WHERE c.id = p_contact_id AND c.owner_id IS DISTINCT FROM p_new_owner;
  RETURN public.contact_restore(p_contact_id);
END
$fn$;

-- =============================================================================
-- 4. Shared rate limit (F-09)
-- =============================================================================
CREATE TABLE hrdb_auth.rate_limit_hits (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bucket text NOT NULL CONSTRAINT rate_limit_hits_bucket CHECK (bucket ~ '^[a-z][a-z0-9_.]{0,39}$'),
  user_id uuid NOT NULL,
  hit_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);
CREATE INDEX rate_limit_hits_key_idx ON hrdb_auth.rate_limit_hits (bucket, user_id, hit_at);
CREATE INDEX rate_limit_hits_time_idx ON hrdb_auth.rate_limit_hits (hit_at);
REVOKE ALL ON TABLE hrdb_auth.rate_limit_hits FROM PUBLIC;
COMMENT ON TABLE hrdb_auth.rate_limit_hits IS
  'HRDB migration 0011: one row per counted request (bucket, verified user), shared by every backend process. Written only by public.take_rate_limit; rows older than a day are purged by it.';

CREATE FUNCTION public.take_rate_limit(p_bucket text, p_limit integer, p_window_seconds integer)
  RETURNS boolean
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_user uuid := public.current_app_user_id();
  v_used bigint;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'take_rate_limit: no verified identity' USING ERRCODE = '42501';
  END IF;
  IF p_bucket IS NULL OR p_bucket !~ '^[a-z][a-z0-9_.]{0,39}$'
     OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 10000
     OR p_window_seconds IS NULL OR p_window_seconds NOT BETWEEN 1 AND 86400 THEN
    RAISE EXCEPTION 'take_rate_limit: bucket, limit (1-10000) or window (1-86400 s) out of range' USING ERRCODE = '22023';
  END IF;
  -- One counter per (bucket, user): concurrent requests of the same user count one at a time.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('hrdb:rate:' || p_bucket || ':' || v_user::text, 0));
  DELETE FROM hrdb_auth.rate_limit_hits h
   WHERE h.bucket = p_bucket AND h.user_id = v_user
     AND h.hit_at <= pg_catalog.now() - pg_catalog.make_interval(secs => p_window_seconds);
  DELETE FROM hrdb_auth.rate_limit_hits h WHERE h.hit_at < pg_catalog.now() - interval '1 day';
  SELECT count(*) INTO v_used FROM hrdb_auth.rate_limit_hits h WHERE h.bucket = p_bucket AND h.user_id = v_user;
  IF v_used >= p_limit THEN
    RETURN false;
  END IF;
  INSERT INTO hrdb_auth.rate_limit_hits (bucket, user_id) VALUES (p_bucket, v_user);
  RETURN true;
END
$fn$;

-- =============================================================================
-- 5. RLS policies: the identity is checked once per statement, not once per row
-- =============================================================================
-- current_app_user_id() now verifies an HMAC. Called per row (the contacts policy calls
-- current_app_user_role() three times and current_app_user_id() once per row), a member's count of
-- 20,000 contacts took about 5 s instead of 0.6 s. Each helper call in a public policy is wrapped
-- in a scalar sub-select, which PostgreSQL evaluates once per statement (an InitPlan). The helpers
-- are STABLE and read the statement's snapshot, so every row sees the same value as before: the
-- rules do not change. The block refuses unless the policies are exactly the reviewed 0010 ones,
-- and checks that unwrapping the new policies gives back exactly the old text.
DO $pol$
DECLARE
  c_wrap   constant text := '\m(public\.current_app_(user_id|user_role|team_id))\(\)';
  c_unwrap constant text := '\( SELECT (public\.current_app_(user_id|user_role|team_id))\(\) AS current_app_(user_id|user_role|team_id)\)';
  c_before constant text := '0790ba92515720d8b01235e5a612010b';
  c_after  constant text := '73185b7d4044e0ad8fa931fb4b079934';
  r record;
  v_q text;
  v_w text;
  n integer := 0;
  v_fp text;
BEGIN
  SELECT pg_catalog.md5(pg_catalog.string_agg(c.relname || '|' || p.polname || '|' || coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '-')
           || '|' || coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '-'), E'\n' ORDER BY c.relname, p.polname))
    INTO v_fp
    FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid WHERE c.relnamespace = 'public'::regnamespace;
  IF v_fp IS DISTINCT FROM c_before THEN
    RAISE EXCEPTION 'the RLS policies are not the reviewed 0010 ones (fingerprint %); nothing was changed', v_fp;
  END IF;
  CREATE TEMP TABLE hrdb_0011_policies ON COMMIT DROP AS
    SELECT c.relname, p.polname, pg_catalog.pg_get_expr(p.polqual, p.polrelid) AS q, pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) AS w
      FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid WHERE c.relnamespace = 'public'::regnamespace;
  FOR r IN SELECT * FROM pg_temp.hrdb_0011_policies ORDER BY relname, polname LOOP
    v_q := pg_catalog.regexp_replace(r.q, c_wrap, '(SELECT \1())', 'g');
    v_w := pg_catalog.regexp_replace(r.w, c_wrap, '(SELECT \1())', 'g');
    IF v_q IS DISTINCT FROM r.q THEN
      EXECUTE pg_catalog.format('ALTER POLICY %I ON public.%I USING (%s)', r.polname, r.relname, v_q);
    END IF;
    IF v_w IS DISTINCT FROM r.w THEN
      EXECUTE pg_catalog.format('ALTER POLICY %I ON public.%I WITH CHECK (%s)', r.polname, r.relname, v_w);
    END IF;
    IF v_q IS DISTINCT FROM r.q OR v_w IS DISTINCT FROM r.w THEN n := n + 1; END IF;
  END LOOP;
  -- Unwrapping gives back exactly the old text, and no helper call is left unwrapped.
  SELECT count(*) INTO n FROM pg_temp.hrdb_0011_policies o
    JOIN pg_catalog.pg_class c ON c.relname = o.relname AND c.relnamespace = 'public'::regnamespace
    JOIN pg_catalog.pg_policy p ON p.polrelid = c.oid AND p.polname = o.polname
   WHERE pg_catalog.regexp_replace(pg_catalog.pg_get_expr(p.polqual, p.polrelid), c_unwrap, '\1()', 'g') IS NOT DISTINCT FROM o.q
     AND pg_catalog.regexp_replace(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), c_unwrap, '\1()', 'g') IS NOT DISTINCT FROM o.w
     AND coalesce(pg_catalog.regexp_replace(pg_catalog.pg_get_expr(p.polqual, p.polrelid), c_unwrap, '', 'g'), '') !~ 'current_app_'
     AND coalesce(pg_catalog.regexp_replace(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), c_unwrap, '', 'g'), '') !~ 'current_app_';
  IF n <> (SELECT count(*) FROM pg_temp.hrdb_0011_policies) THEN
    RAISE EXCEPTION '0011: % of % policies round-trip exactly; nothing was changed', n, (SELECT count(*) FROM pg_temp.hrdb_0011_policies);
  END IF;
  SELECT pg_catalog.md5(pg_catalog.string_agg(c.relname || '|' || p.polname || '|' || coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '-')
           || '|' || coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '-'), E'\n' ORDER BY c.relname, p.polname))
    INTO v_fp
    FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid WHERE c.relnamespace = 'public'::regnamespace;
  IF v_fp IS DISTINCT FROM c_after THEN
    RAISE EXCEPTION '0011: the rewritten policies are not the reviewed ones (fingerprint %); nothing was changed', v_fp;
  END IF;
END
$pol$;

-- =============================================================================
-- Privileges and comments
-- =============================================================================
REVOKE ALL ON FUNCTION hrdb_auth.identity_mac(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION hrdb_auth.begin_request(bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION hrdb_auth.record_sign_in_denied(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.current_app_session_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.users_admin_owns_no_contacts() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.contacts_owner_eligible_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.contacts_restore_owner_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.contact_restore(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.take_rate_limit(text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION hrdb_auth.begin_request(bytea) TO hrdb_app;
GRANT EXECUTE ON FUNCTION public.contact_restore(uuid, uuid) TO hrdb_app;
GRANT EXECUTE ON FUNCTION public.take_rate_limit(text, integer, integer) TO hrdb_app;
GRANT EXECUTE ON FUNCTION hrdb_auth.record_sign_in_denied(text, text) TO hrdb_login;

COMMENT ON FUNCTION hrdb_auth.identity_mac(uuid, uuid) IS
  'HRDB migration 0011: HMAC-SHA256 of an identity bound to this connection and transaction. Internal; no application role may execute it.';
COMMENT ON FUNCTION hrdb_auth.begin_request(bytea) IS
  'HRDB migration 0011: gives this transaction the identity of an active session (by token hash), or returns NULL. The only way an application login obtains an identity.';
COMMENT ON FUNCTION public.current_app_session_id() IS
  'HRDB migration 0011: the verified session behind current_app_user_id(), or NULL.';
COMMENT ON FUNCTION hrdb_auth.record_sign_in_denied(text, text) IS
  'HRDB migration 0011: records a refused sign-in (Q-35) as auth.login_denied, system actor auth:google-sign-in; at most one row per email and reason per 10 minutes.';
COMMENT ON FUNCTION public.users_admin_owns_no_contacts() IS
  'HRDB migration 0011: Q-51, a user who owns contacts (deleted ones included) cannot become an admin (HRD07).';
COMMENT ON FUNCTION public.contacts_owner_eligible_guard() IS
  'HRDB migration 0011: a contact''s owner must be a member or an ED, checked under the owner''s row lock (HRD08).';
COMMENT ON FUNCTION public.contacts_restore_owner_guard() IS
  'HRDB migration 0011: a restored contact needs an active member or ED owner (HRD09).';
COMMENT ON FUNCTION public.contact_restore(uuid, uuid) IS
  'HRDB migration 0011: admin only; gives a deleted contact a new owner and restores it, in one step.';
COMMENT ON FUNCTION public.take_rate_limit(text, integer, integer) IS
  'HRDB migration 0011: counts one request of the verified user in a bucket; false once the limit for the window is used. Shared by every backend process.';

-- =============================================================================
-- Post-checks
-- =============================================================================
DO $post$
DECLARE
  n integer;
BEGIN
  SELECT count(*) INTO n FROM pg_catalog.pg_proc p
   WHERE p.oid IN ('hrdb_auth.identity_mac(uuid, uuid)'::regprocedure, 'hrdb_auth.begin_request(bytea)'::regprocedure,
                   'hrdb_auth.record_sign_in_denied(text, text)'::regprocedure, 'public.current_app_user_id()'::regprocedure,
                   'public.current_app_session_id()'::regprocedure, 'public.users_admin_owns_no_contacts()'::regprocedure,
                   'public.contacts_owner_eligible_guard()'::regprocedure, 'public.contacts_restore_owner_guard()'::regprocedure,
                   'public.contact_restore(uuid, uuid)'::regprocedure, 'public.take_rate_limit(text, integer, integer)'::regprocedure)
     AND p.prosecdef AND p.proowner = 'postgres'::regrole AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp'];
  IF n <> 10 THEN RAISE EXCEPTION '0011 post-check: % of 10 functions are definer, owned by postgres, with the pinned path', n; END IF;
  SELECT count(*) INTO n FROM pg_catalog.pg_proc p
   WHERE p.oid IN ('public.enforce_team_membership_rules()'::regprocedure, 'public.validate_team_ed()'::regprocedure,
                   'public.current_app_user_role()'::regprocedure, 'public.current_app_team_id()'::regprocedure)
     AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp'];
  IF n <> 4 THEN RAISE EXCEPTION '0011 post-check: % of 4 existing functions have the pinned path', n; END IF;
  IF pg_catalog.has_function_privilege('hrdb_app', 'hrdb_auth.login_google(text, text, bytea, interval, interval, text, inet)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('hrdb_login', 'hrdb_auth.login_google(text, text, bytea, interval, interval, text, inet)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('hrdb_app', 'hrdb_auth.identity_mac(uuid, uuid)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('hrdb_login', 'hrdb_auth.identity_mac(uuid, uuid)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('hrdb_app', 'hrdb_auth.record_sign_in_denied(text, text)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('hrdb_app', 'hrdb_auth.begin_request(bytea)', 'EXECUTE')
     OR pg_catalog.has_function_privilege('hrdb_login', 'hrdb_auth.begin_request(bytea)', 'EXECUTE')
     OR pg_catalog.has_table_privilege('hrdb_app', 'hrdb_auth.identity_key', 'SELECT')
     OR pg_catalog.has_table_privilege('hrdb_login', 'hrdb_auth.identity_key', 'SELECT')
     OR pg_catalog.has_table_privilege('hrdb_app', 'hrdb_auth.rate_limit_hits', 'SELECT')
     OR pg_catalog.has_column_privilege('hrdb_app', 'public.audit_log', 'session_id', 'INSERT') THEN
    RAISE EXCEPTION '0011 post-check: privileges are not as designed';
  END IF;
  SELECT count(*) INTO n FROM pg_catalog.pg_trigger
   WHERE tgname IN ('trg_users_admin_owns_no_contacts', 'trg_contacts_owner_eligible', 'trg_contacts_restore_owner') AND tgenabled = 'O';
  IF n <> 3 THEN RAISE EXCEPTION '0011 post-check: % of 3 triggers enabled', n; END IF;
  IF (SELECT count(*) FROM hrdb_auth.identity_key) <> 1 THEN RAISE EXCEPTION '0011 post-check: identity key missing'; END IF;
  RAISE NOTICE 'migration 0011: post-checks passed';
END
$post$;
