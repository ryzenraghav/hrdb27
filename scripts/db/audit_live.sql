-- HRDB live database audit. Read-only: run it with scripts/db/audit-live.ps1, which forces
-- default_transaction_read_only=on for the whole session, so every statement runs read-only.
-- Statements are independent: a failing one (for example a table that does not exist) does not stop the rest.
\pset pager off
\pset footer off

\echo '== Server, database, caller'
SELECT version(), current_database(), current_user, now(), current_setting('default_transaction_read_only') AS read_only;

\echo '== Schemas (non-system)'
SELECT nspname, pg_get_userbyid(nspowner) AS owner FROM pg_namespace
WHERE nspname !~ '^pg_' AND nspname <> 'information_schema' ORDER BY 1;

\echo '== Extensions'
SELECT extname, extversion, extnamespace::regnamespace FROM pg_extension ORDER BY 1;

\echo '== Roles of interest'
SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolcanlogin, rolinherit, rolconnlimit
FROM pg_roles WHERE rolname !~ '^pg_' ORDER BY 1;
SELECT r.rolname AS member, g.rolname AS member_of FROM pg_auth_members m
JOIN pg_roles r ON r.oid = m.member JOIN pg_roles g ON g.oid = m.roleid
WHERE r.rolname !~ '^pg_' ORDER BY 1, 2;

\echo '== Tables: owner, RLS, FORCE RLS, estimated rows'
SELECT n.nspname, c.relname, c.relkind, pg_get_userbyid(c.relowner) AS owner,
       c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls, c.reltuples::bigint AS est_rows
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r','p','v','m','f') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
ORDER BY 1, 2;

\echo '== Exact row counts (postgres only; hrdb_app sees RLS-filtered counts)'
SELECT 'users' t, count(*) FROM public.users UNION ALL
SELECT 'teams', count(*) FROM public.teams UNION ALL
SELECT 'contacts', count(*) FROM public.contacts UNION ALL
SELECT 'status_history', count(*) FROM public.status_history UNION ALL
SELECT 'uploads', count(*) FROM public.uploads UNION ALL
SELECT 'hr_pitch', count(*) FROM public.hr_pitch;

\echo '== Columns'
SELECT table_name, ordinal_position AS pos, column_name, data_type, udt_name, is_nullable,
       column_default, is_identity, is_generated, generation_expression
FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position;

\echo '== Enum types'
SELECT t.typnamespace::regnamespace AS schema, t.typname, string_agg(e.enumlabel, ', ' ORDER BY e.enumsortorder) AS labels
FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid GROUP BY 1, 2 ORDER BY 1, 2;

\echo '== Domains'
SELECT n.nspname, t.typname, format_type(t.typbasetype, t.typtypmod) AS base, pg_get_constraintdef(c.oid) AS check_def
FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace LEFT JOIN pg_constraint c ON c.contypid = t.oid
WHERE t.typtype = 'd' AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema';

\echo '== Constraints (PK, FK, UNIQUE, CHECK, EXCLUDE)'
SELECT conrelid::regclass AS tbl, conname, contype, condeferrable, condeferred, pg_get_constraintdef(oid) AS def
FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND conrelid <> 0 ORDER BY 1, 3, 2;

\echo '== Indexes'
SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1, 2;

\echo '== Triggers'
SELECT tgrelid::regclass AS tbl, tgname, tgenabled, pg_get_triggerdef(oid) AS def
FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1, 2;

\echo '== RLS policies'
SELECT tablename, policyname, permissive, roles, cmd, qual, with_check
FROM pg_policies WHERE schemaname = 'public' ORDER BY 1, 2;

\echo '== Table privileges'
SELECT c.relname, a.grantee::regrole, a.privilege_type, a.is_grantable
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace,
     aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
WHERE n.nspname = 'public' AND c.relkind IN ('r','v','m','p') ORDER BY 1, 2, 3;

\echo '== Column privileges'
SELECT table_name, column_name, grantee, privilege_type FROM information_schema.column_privileges
WHERE table_schema = 'public' AND grantee NOT IN ('postgres') ORDER BY 1, 2, 3, 4;

\echo '== Sequence privileges'
SELECT c.relname, a.grantee::regrole, a.privilege_type
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace,
     aclexplode(coalesce(c.relacl, acldefault('S', c.relowner))) a
WHERE n.nspname = 'public' AND c.relkind = 'S' ORDER BY 1, 2, 3;

\echo '== Schema privileges'
SELECT n.nspname, a.grantee::regrole, a.privilege_type
FROM pg_namespace n, aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' ORDER BY 1, 2, 3;

\echo '== Database privileges'
SELECT a.grantee::regrole, a.privilege_type
FROM pg_database d, aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
WHERE d.datname = current_database() ORDER BY 1, 2;

\echo '== Default privileges'
SELECT pg_get_userbyid(defaclrole) AS for_role, defaclnamespace::regnamespace AS schema, defaclobjtype, defaclacl
FROM pg_default_acl;

\echo '== Functions (non-system): security, search_path, owner, EXECUTE grants'
SELECT p.oid::regprocedure AS func, pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS security_definer,
       p.provolatile, p.proconfig, p.proacl
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
ORDER BY 1::text;

\echo '== Function definitions'
SELECT p.oid::regprocedure AS func, pg_get_functiondef(p.oid) AS def
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND p.prokind IN ('f','p')
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
ORDER BY 1::text;

\echo '== View definitions'
SELECT c.oid::regclass AS view, c.reloptions, pg_get_viewdef(c.oid, true) AS def
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('v','m') AND n.nspname = 'public';

\echo '== Role-level settings'
SELECT coalesce(r.rolname, '(all)') AS role, coalesce(d.datname, '(all)') AS db, s.setconfig
FROM pg_db_role_setting s LEFT JOIN pg_roles r ON r.oid = s.setrole LEFT JOIN pg_database d ON d.oid = s.setdatabase;

\echo '== Data shape (postgres only): roles, team sizes, status values'
SELECT role, is_active, count(*), count(google_sub) AS linked FROM public.users GROUP BY 1, 2 ORDER BY 1, 2;
SELECT t.name, count(u.*) FILTER (WHERE u.role = 'member' AND u.is_active) AS active_members
FROM public.teams t LEFT JOIN public.users u ON u.team_id = t.id GROUP BY t.name ORDER BY 1;
SELECT status, count(*) FROM public.contacts GROUP BY 1 ORDER BY 1;

\echo '== Migration tracking tables, if any'
SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'r' AND c.relname ~* '(migration|schema_version|flyway|knex|prisma|drizzle)';

