-- HRDB Phase 0 · 01 · Roles, schemas, extensions, generic helpers
-- Design: database-design/SECURITY_AND_PERMISSIONS.md §3, §6; SCHEMA.md §0
-- Runs on Supabase (roles anon/authenticated/service_role already exist)
-- and on plain PostgreSQL 15+ (roles are created here if missing).

-- ---------------------------------------------------------------------------
-- Roles
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN NOINHERIT;
  END IF;
  -- Owner of the api.* SECURITY DEFINER functions. Never logs in.
  -- Holds only the table privileges those functions need (see grants migration).
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hrdb_api') THEN
    CREATE ROLE hrdb_api NOLOGIN NOINHERIT;
  END IF;
END
$$;

-- The migration role must be able to make hrdb_api the owner of functions
-- (ALTER FUNCTION ... OWNER TO needs SET ROLE rights on hrdb_api; on PG16+ the
-- role's creator only holds ADMIN OPTION, so grant the membership explicitly).
DO $$
BEGIN
  EXECUTE format('GRANT hrdb_api TO %I', current_user);
END
$$;

-- Timeouts for requests made by signed-in users
-- (CONCURRENCY_AND_TRANSACTIONS.md §5; Q-47 / K2).
ALTER ROLE authenticated SET statement_timeout = '8s';
ALTER ROLE authenticated SET lock_timeout = '5s';
ALTER ROLE authenticated SET idle_in_transaction_session_timeout = '30s';

-- ---------------------------------------------------------------------------
-- Schemas
--   public : tables and views (exposed through the API, protected by RLS)
--   api    : write/workflow functions called by the app (expose this schema)
--   app    : internal helpers and triggers (never exposed)
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS app;
CREATE SCHEMA IF NOT EXISTS api;
CREATE SCHEMA IF NOT EXISTS extensions;

REVOKE ALL ON SCHEMA app FROM PUBLIC;
REVOKE ALL ON SCHEMA api FROM PUBLIC;
GRANT USAGE ON SCHEMA app TO authenticated, hrdb_api;
GRANT USAGE ON SCHEMA api TO authenticated;
-- Owning functions in api requires CREATE there; hrdb_api never logs in.
GRANT USAGE, CREATE ON SCHEMA api TO hrdb_api;
GRANT USAGE ON SCHEMA public TO hrdb_api;

-- New functions in app/api are not executable by everyone by default.
ALTER DEFAULT PRIVILEGES IN SCHEMA app REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA api REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;

-- ---------------------------------------------------------------------------
-- Generic helpers (no table dependencies)
-- ---------------------------------------------------------------------------

-- Phone cleaning rule (Q-7): strip non-digits; 12 digits starting 91 -> drop 91;
-- 11 digits starting 0 -> drop 0; result must be exactly 10 digits, else NULL.
CREATE FUNCTION app.normalize_phone(p text)
RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = ''
AS $$
  SELECT CASE WHEN char_length(d2) = 10 THEN d2 END
  FROM (
    SELECT CASE
             WHEN char_length(d1) = 12 AND left(d1, 2) = '91' THEN substr(d1, 3)
             WHEN char_length(d1) = 11 AND left(d1, 1) = '0'  THEN substr(d1, 2)
             ELSE d1
           END AS d2
    FROM (SELECT regexp_replace(coalesce(p, ''), '[^0-9]', '', 'g') AS d1) a
  ) b
$$;

-- Email cleaning rule (Q-8): trim + lowercase; empty -> NULL.
CREATE FUNCTION app.normalize_email(p text)
RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = ''
AS $$
  SELECT nullif(lower(btrim(p)), '')
$$;

-- Raise an error with a stable code (error contract, SCHEMA.md §12).
-- The message is the code; the hint is human-readable text.
CREATE FUNCTION app.fail(p_code text, p_hint text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = p_code, HINT = coalesce(p_hint, p_code);
END
$$;

CREATE FUNCTION app.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;

-- Attached to append-only tables (history, audit, transfers).
CREATE FUNCTION app.forbid_modification()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  PERFORM app.fail('append_only', format('%s rows can never be changed or deleted (%s)', TG_TABLE_NAME, TG_OP));
  RETURN NULL;
END
$$;
