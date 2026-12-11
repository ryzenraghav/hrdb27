-- HRDB pre-deployment checks: READ-ONLY. Changes nothing.
-- Run against the hosted project before pushing the Phase 0 migrations
-- (Supabase SQL editor, Supabase MCP execute_sql, or psql).
-- Expected values for a fresh project are in the comments.

-- 1. Where am I? (expect database 'postgres', user 'postgres', PostgreSQL 15 or 17)
SELECT current_database() AS database, current_user AS connected_as, version() AS server_version;

-- 2. Objects already in the schemas HRDB uses (expect 0 rows: public empty, app/api absent)
SELECT n.nspname AS schema, c.relkind, c.relname
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname IN ('public', 'app', 'api') AND c.relkind IN ('r', 'v', 'm', 'p', 'f', 'S')
ORDER BY 1, 2, 3;

SELECT n.nspname AS schema, p.proname AS function
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname IN ('public', 'app', 'api')
ORDER BY 1, 2;

SELECT nspname AS existing_schema FROM pg_namespace
WHERE nspname IN ('app', 'api', 'extensions');            -- expect only 'extensions'

-- 3. Migration history (expect NULL table or 0 rows on a fresh project)
SELECT to_regclass('supabase_migrations.schema_migrations') AS history_table,
       CASE WHEN to_regclass('supabase_migrations.schema_migrations') IS NOT NULL THEN
         (xpath('/row/n/text()', query_to_xml(
           'SELECT count(*) AS n FROM supabase_migrations.schema_migrations', false, true, '')))[1]::text::int
       END AS applied_migrations;

-- 4. Roles and extensions the migrations touch
SELECT rolname, rolsuper, rolcreaterole, rolbypassrls, rolconfig
FROM pg_roles
WHERE rolname IN ('postgres', 'anon', 'authenticated', 'service_role', 'hrdb_api', 'supabase_auth_admin')
ORDER BY 1;                                                -- expect no 'hrdb_api' yet

SELECT e.extname, n.nspname AS installed_in, e.extversion
FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
WHERE e.extname IN ('pg_trgm', 'pgcrypto');                -- pg_trgm absent, or in 'extensions'

-- 5. Default privileges the grants migration will narrow (informational)
SELECT pg_get_userbyid(d.defaclrole) AS for_role, n.nspname AS schema, d.defaclobjtype AS type, d.defaclacl
FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
WHERE n.nspname = 'public' OR d.defaclnamespace = 0
ORDER BY 1, 2, 3;

-- 6. Existing sign-in users (informational; HRDB links them by email at first sign-in)
SELECT count(*) AS auth_users FROM auth.users;
