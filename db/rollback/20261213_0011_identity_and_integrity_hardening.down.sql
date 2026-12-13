\set ON_ERROR_STOP on
-- =============================================================================
-- HRDB - rollback of migration 0011 (verified identity, trigger search paths, ownership integrity,
-- shared rate limit).
--   psql -X -w -U postgres -d <db> --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/rollback/20261213_0011_identity_and_integrity_hardening.down.sql
-- Only with approval. 0011 is the latest migration, so it is the first one to roll back.
-- Stop the backend first: a backend started against 0011 asks the database for verified identity
-- (hrdb_auth.begin_request), which no longer exists afterwards; restart it after the rollback.
--
-- WARNING: rolling back RE-OPENS the weaknesses 0011 closed. hrdb_app can again act as any user by
-- setting app.user_id and can again mint sessions with login_google; the team triggers again
-- resolve users/teams through the search path. Roll back only to recover from a broken 0011.
--
-- REFUSES (and changes nothing) when:
--   - any audit_log row records a session_id, unless -v allow_session_id_drop=yes: dropping the
--     column loses which session performed those actions (actor_id stays);
--   - any contact is owned by an admin, or a deleted contact has an inactive owner: not possible
--     under 0011 unless the data was changed by hand, so it is reported, not hidden.
-- REMOVES exactly what 0011 added and restores the 0010 bodies, policies, settings and privileges (checked
-- by checksum at the end). The rate-limit counters are dropped (they are short-lived by design);
-- the identity key is dropped (it protects only transactions in flight).
-- =============================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

\if :{?allow_session_id_drop}
SELECT set_config('hrdb.rollback_allow_session_id_drop', :'allow_session_id_drop', true);
\else
SELECT set_config('hrdb.rollback_allow_session_id_drop', 'no', true);
\endif

DO $guard$
DECLARE
  n bigint;
BEGIN
  IF statement_timestamp() = transaction_timestamp() THEN
    RAISE EXCEPTION 'run this rollback inside one transaction: psql --single-transaction';
  END IF;
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'run as postgres, not %', current_user;
  END IF;
  IF pg_catalog.to_regprocedure('hrdb_auth.begin_request(bytea)') IS NULL
     OR pg_catalog.to_regclass('hrdb_auth.identity_key') IS NULL
     OR pg_catalog.to_regclass('hrdb_auth.rate_limit_hits') IS NULL
     OR pg_catalog.to_regprocedure('public.contact_restore(uuid, uuid)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                     WHERE attrelid = 'public.audit_log'::regclass AND attname = 'session_id' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'migration 0011 is not (wholly) applied; nothing to roll back';
  END IF;
  LOCK TABLE public.audit_log IN ACCESS EXCLUSIVE MODE;
  SELECT count(*) INTO n FROM public.audit_log a WHERE a.session_id IS NOT NULL;
  IF n > 0 AND pg_catalog.current_setting('hrdb.rollback_allow_session_id_drop', true) IS DISTINCT FROM 'yes' THEN
    RAISE EXCEPTION 'audit_log: % row(s) record a session_id; export them and re-run with -v allow_session_id_drop=yes; nothing was changed', n;
  END IF;
END
$guard$;

-- The RLS policies without the per-statement sub-selects (0011 section 5), checked against the
-- reviewed fingerprints before and after.
DO $pol$
DECLARE
  c_unwrap constant text := '\( SELECT (public\.current_app_(user_id|user_role|team_id))\(\) AS current_app_(user_id|user_role|team_id)\)';
  r record;
  v_q text;
  v_w text;
  v_fp text;
BEGIN
  SELECT pg_catalog.md5(pg_catalog.string_agg(c.relname || '|' || p.polname || '|' || coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '-')
           || '|' || coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '-'), E'\n' ORDER BY c.relname, p.polname))
    INTO v_fp
    FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid WHERE c.relnamespace = 'public'::regnamespace;
  IF v_fp IS DISTINCT FROM '73185b7d4044e0ad8fa931fb4b079934' THEN
    RAISE EXCEPTION 'the RLS policies are not the ones 0011 left (fingerprint %); nothing was changed', v_fp;
  END IF;
  FOR r IN SELECT c.relname, p.polname, pg_catalog.pg_get_expr(p.polqual, p.polrelid) AS q, pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) AS w
             FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
            WHERE c.relnamespace = 'public'::regnamespace ORDER BY 1, 2 LOOP
    v_q := pg_catalog.regexp_replace(r.q, c_unwrap, '\1()', 'g');
    v_w := pg_catalog.regexp_replace(r.w, c_unwrap, '\1()', 'g');
    IF v_q IS DISTINCT FROM r.q THEN
      EXECUTE pg_catalog.format('ALTER POLICY %I ON public.%I USING (%s)', r.polname, r.relname, v_q);
    END IF;
    IF v_w IS DISTINCT FROM r.w THEN
      EXECUTE pg_catalog.format('ALTER POLICY %I ON public.%I WITH CHECK (%s)', r.polname, r.relname, v_w);
    END IF;
  END LOOP;
  SELECT pg_catalog.md5(pg_catalog.string_agg(c.relname || '|' || p.polname || '|' || coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '-')
           || '|' || coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '-'), E'\n' ORDER BY c.relname, p.polname))
    INTO v_fp
    FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid WHERE c.relnamespace = 'public'::regnamespace;
  IF v_fp IS DISTINCT FROM '0790ba92515720d8b01235e5a612010b' THEN
    RAISE EXCEPTION 'rollback of 0011: the restored policies are not the reviewed 0010 ones (fingerprint %)', v_fp;
  END IF;
END
$pol$;

-- Triggers and functions 0011 added.
DROP TRIGGER trg_users_admin_owns_no_contacts ON public.users;
DROP TRIGGER trg_contacts_owner_eligible ON public.contacts;
DROP TRIGGER trg_contacts_restore_owner ON public.contacts;
DROP FUNCTION public.users_admin_owns_no_contacts();
DROP FUNCTION public.contacts_owner_eligible_guard();
DROP FUNCTION public.contacts_restore_owner_guard();
DROP FUNCTION public.contact_restore(uuid, uuid);
DROP FUNCTION public.take_rate_limit(text, integer, integer);
DROP TABLE hrdb_auth.rate_limit_hits;
DROP FUNCTION hrdb_auth.record_sign_in_denied(text, text);

-- Sign-in back on hrdb_app (the 0010 privileges).
REVOKE EXECUTE ON FUNCTION hrdb_auth.login_google(text, text, bytea, interval, interval, text, inet) FROM hrdb_login;
REVOKE USAGE ON SCHEMA hrdb_auth FROM hrdb_login;
GRANT EXECUTE ON FUNCTION hrdb_auth.login_google(text, text, bytea, interval, interval, text, inet) TO hrdb_app;

-- The 0009 audit stamp (no session_id), then the column.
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
  ELSE
    NEW.actor_id := NULL;
    NEW.system_actor := pg_catalog.left(coalesce(
      NULLIF(pg_catalog.btrim(pg_catalog.current_setting('hrdb.system_actor', true)), ''),
      'db:' || session_user), 100);
  END IF;
  RETURN NEW;
END
$fn$;
ALTER TABLE public.audit_log DROP COLUMN session_id;

-- The pre-0011 identity function (setting only), then the verified-identity objects.
-- CREATE OR REPLACE cannot change SECURITY DEFINER back or drop SET clauses on its own: reset both.
CREATE OR REPLACE FUNCTION public.current_app_user_id()
 RETURNS uuid
 LANGUAGE sql
 STABLE
 SECURITY INVOKER
AS $function$
    SELECT NULLIF(
        current_setting('app.user_id', true),
        ''
    )::uuid;
$function$;
ALTER FUNCTION public.current_app_user_id() RESET ALL;
DROP FUNCTION public.current_app_session_id();
DROP FUNCTION hrdb_auth.begin_request(bytea);
DROP FUNCTION hrdb_auth.identity_mac(uuid, uuid);
DROP TABLE hrdb_auth.identity_key;

-- The pre-0011 team triggers (unqualified names, no search_path) and role/team helpers.
-- Their bodies name user_role without a schema, as the originals did: do not resolve them now
-- (this rollback's own search_path excludes public), exactly as pg_dump restores them.
SET LOCAL check_function_bodies = off;
CREATE OR REPLACE FUNCTION public.enforce_team_membership_rules()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
    member_count INTEGER;
    locked_team_id UUID;
BEGIN
    -- Lock old and new team rows in a consistent order.
    -- This serializes membership changes within each team.
    IF TG_OP = 'UPDATE' THEN
        FOR locked_team_id IN
            SELECT id
            FROM teams
            WHERE id = OLD.team_id OR id = NEW.team_id
            ORDER BY id
            FOR UPDATE
        LOOP
            NULL;
        END LOOP;
    ELSIF NEW.team_id IS NOT NULL THEN
        PERFORM 1
        FROM teams
        WHERE id = NEW.team_id
        FOR UPDATE;
    END IF;

    -- An assigned ED cannot be deactivated or changed to another role.
    IF EXISTS (
        SELECT 1
        FROM teams
        WHERE ed_id = NEW.id
    ) AND (
        NEW.role IS DISTINCT FROM 'ed'::user_role
        OR NEW.is_active IS NOT TRUE
    ) THEN
        RAISE EXCEPTION
            'An assigned team ED cannot be deactivated or have their role changed. Reassign the team ED first.';
    END IF;

    -- Enforce a maximum of 14 active members per team.
    IF NEW.role = 'member'::user_role
       AND NEW.is_active = TRUE
       AND NEW.team_id IS NOT NULL THEN

        SELECT COUNT(*)
        INTO member_count
        FROM users
        WHERE team_id = NEW.team_id
          AND role = 'member'::user_role
          AND is_active = TRUE
          AND id <> NEW.id;

        IF member_count >= 14 THEN
            RAISE EXCEPTION
                'This team already has 14 active members. Maximum is 14 members plus 1 ED.';
        END IF;
    END IF;

    RETURN NEW;
END;
$function$;
ALTER FUNCTION public.enforce_team_membership_rules() RESET ALL;

CREATE OR REPLACE FUNCTION public.validate_team_ed()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
    ed_role user_role;
    ed_active BOOLEAN;
BEGIN
    SELECT role, is_active
    INTO ed_role, ed_active
    FROM users
    WHERE id = NEW.ed_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'The assigned ED user does not exist.';
    END IF;

    IF ed_role IS DISTINCT FROM 'ed'::user_role
       OR ed_active IS NOT TRUE THEN
        RAISE EXCEPTION
            'A team must be assigned to an active user with the ED role.';
    END IF;

    RETURN NEW;
END;
$function$;
ALTER FUNCTION public.validate_team_ed() RESET ALL;

ALTER FUNCTION public.current_app_user_role() SET search_path = pg_catalog, public;
ALTER FUNCTION public.current_app_team_id() SET search_path = pg_catalog, public;

-- Post-check: the restored objects match the 0010 state byte for byte.
DO $post$
DECLARE
  v_got text;
  v_want constant text :=
    'audit_log_stamp|1fd4d9069946c675162989e23e9d8d1b|search_path=pg_catalog, pg_temp|true|v,'
    'current_app_team_id|e8640204a178e4de5c9a0fe4a772d1de|search_path=pg_catalog, public|true|s,'
    'current_app_user_id|c32209e52475bf5105f02a8a7740b96a|-|false|s,'
    'current_app_user_role|889d9d8cafe11124a1c3d9fe80437ed3|search_path=pg_catalog, public|true|s,'
    'enforce_team_membership_rules|aa69319c9a976b781a7f7d58041f9b73|-|false|v,'
    'validate_team_ed|444e7c2ab2823595995e187fb898eb17|-|false|v';
BEGIN
  SELECT pg_catalog.string_agg(p.proname || '|' || pg_catalog.md5(p.prosrc) || '|'
           || coalesce(pg_catalog.array_to_string(p.proconfig, ';'), '-') || '|' || p.prosecdef::text || '|' || p.provolatile::text,
           ',' ORDER BY p.proname)
    INTO v_got
    FROM pg_catalog.pg_proc p
   WHERE p.oid IN ('public.audit_log_stamp()'::regprocedure, 'public.current_app_team_id()'::regprocedure,
                   'public.current_app_user_id()'::regprocedure, 'public.current_app_user_role()'::regprocedure,
                   'public.enforce_team_membership_rules()'::regprocedure, 'public.validate_team_ed()'::regprocedure);
  IF v_got IS DISTINCT FROM v_want THEN
    RAISE EXCEPTION 'rollback post-check: restored functions differ from 0010: %', v_got;
  END IF;
  IF pg_catalog.to_regprocedure('hrdb_auth.begin_request(bytea)') IS NOT NULL
     OR pg_catalog.to_regclass('hrdb_auth.identity_key') IS NOT NULL
     OR pg_catalog.to_regclass('hrdb_auth.rate_limit_hits') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                 WHERE attrelid = 'public.audit_log'::regclass AND attname = 'session_id' AND NOT attisdropped)
     OR NOT pg_catalog.has_function_privilege('hrdb_app', 'hrdb_auth.login_google(text, text, bytea, interval, interval, text, inet)', 'EXECUTE')
     OR pg_catalog.has_schema_privilege('hrdb_login', 'hrdb_auth', 'USAGE') THEN
    RAISE EXCEPTION 'rollback post-check: 0011 objects or privileges remain';
  END IF;
  RAISE NOTICE 'rollback of 0011 complete';
END
$post$;
