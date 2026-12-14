-- =============================================================================
-- HRDB (Stage 8): READ-ONLY release verification. Safe on live: it only reads catalogs and counts.
--   PGOPTIONS='-c default_transaction_read_only=on' psql -X -w -U postgres -d hrdb27 -At \
--     -v expect_seed=off -f deploy/sql/verify_release.sql
-- expect_seed=on adds the approved user structure: 6 teams, 6 active EDs (one per team), 84 active
-- members (14 per team), exactly 2 active admins. Prints RELEASE|PASS|... / RELEASE|FAIL|... lines and
-- a final RELEASE|VERDICT line. Prints no names, emails or other personal data (counts only).
-- The release level is 0013 (2026-12-14): 0012 makes HR pitch writes Admin-only (M-1) and 0013 refuses
-- deactivating a user who owns contacts (Q-15). A database still at 0011 fails the 0012/0013 checks.
-- =============================================================================
\set ON_ERROR_STOP on
\if :{?expect_seed}
\else
  \set expect_seed off
\endif
BEGIN READ ONLY;
-- The policy fingerprint is pinned as 0012's post-check computes it, under this search path.
SET LOCAL search_path = pg_catalog, pg_temp;
WITH base(ok, what) AS (VALUES
 (current_setting('transaction_read_only') = 'on', 'this check runs read-only'),
 (current_database() = 'hrdb27', 'database is hrdb27 (' || current_database() || ', server ' || current_setting('server_version') || ')'),
 (current_setting('server_version_num')::int >= 190000, 'PostgreSQL 19 (the tested major version)'),
 -- Migration level: 0005-0013 all present.
 (coalesce(obj_description('public.contacts_write_guard()'::regprocedure, 'pg_proc'), '') LIKE 'HRDB migration 0005:%', '0005 applied'),
 (to_regprocedure('hrdb_auth.revoke_sessions_on_deactivation()') IS NOT NULL, '0006 applied'),
 (to_regprocedure('public.enforce_two_active_admins()') IS NOT NULL, '0007 applied'),
 (coalesce(obj_description(to_regprocedure('public.contacts_bump_version()'), 'pg_proc'), '') LIKE 'HRDB migration 0008:%', '0008 applied'),
 (to_regclass('public.audit_log') IS NOT NULL, '0009 applied'),
 (to_regprocedure('public.users_admin_actor_guard()') IS NOT NULL, '0010 applied'),
 (to_regprocedure('hrdb_auth.begin_request(bytea)') IS NOT NULL, '0011 applied'),
 (NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = 'public.hr_pitch'::regclass AND p.polcmd IN ('a', 'w', 'd')
               AND (coalesce(pg_get_expr(p.polqual, p.polrelid), '') || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '')) LIKE '%''ed''::%')
  AND (SELECT count(*) FROM pg_policy p WHERE p.polrelid = 'public.hr_pitch'::regclass) = 4, '0012 applied (HR pitch writes are Admin-only)'),
 (to_regprocedure('public.users_deactivate_owns_no_contacts()') IS NOT NULL AND to_regprocedure('public.contacts_owned_counts(uuid)') IS NOT NULL,
  '0013 applied (deactivation requires handover)'),
 -- Roles.
 ((SELECT string_agg(rolname, ',' ORDER BY rolname) FROM pg_roles WHERE rolname !~ '^pg_') = 'hrdb_app,hrdb_login,postgres',
  'roles are exactly hrdb_app, hrdb_login, postgres (found ' || (SELECT string_agg(rolname, ',' ORDER BY rolname) FROM pg_roles WHERE rolname !~ '^pg_') || ')'),
 (NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('hrdb_app', 'hrdb_login')
              AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls OR rolreplication OR NOT rolcanlogin)),
  'hrdb_app and hrdb_login are plain login roles'),
 (NOT EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid IN (m.member, m.roleid) WHERE r.rolname IN ('hrdb_app', 'hrdb_login')),
  'neither app role is a member of any role'),
 -- Privileges that carry the security model.
 (NOT has_function_privilege('hrdb_app', 'hrdb_auth.login_google(text, text, bytea, interval, interval, text, inet)', 'EXECUTE'), 'hrdb_app cannot mint sessions (login_google)'),
 (has_function_privilege('hrdb_login', 'hrdb_auth.login_google(text, text, bytea, interval, interval, text, inet)', 'EXECUTE'), 'hrdb_login can sign in (login_google)'),
 (has_function_privilege('hrdb_app', 'hrdb_auth.begin_request(bytea)', 'EXECUTE')
  AND NOT has_function_privilege('hrdb_login', 'hrdb_auth.begin_request(bytea)', 'EXECUTE'), 'only hrdb_app starts verified requests'),
 (NOT has_table_privilege('hrdb_app', 'hrdb_auth.identity_key', 'SELECT') AND NOT has_table_privilege('hrdb_login', 'hrdb_auth.identity_key', 'SELECT'),
  'no app role can read the identity key'),
 (NOT has_function_privilege('hrdb_app', 'hrdb_auth.identity_mac(uuid, uuid)', 'EXECUTE')
  AND NOT has_function_privilege('hrdb_login', 'hrdb_auth.identity_mac(uuid, uuid)', 'EXECUTE'), 'no app role can compute identity MACs'),
 (NOT has_schema_privilege('hrdb_app', 'public', 'CREATE') AND NOT has_schema_privilege('hrdb_login', 'public', 'CREATE')
  AND NOT has_schema_privilege('hrdb_app', 'hrdb_auth', 'CREATE') AND NOT has_schema_privilege('hrdb_login', 'hrdb_auth', 'CREATE'),
  'no app role can create objects in public or hrdb_auth'),
 (NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
               AND c.relname IN ('users', 'teams', 'contacts', 'uploads', 'status_history', 'hr_pitch', 'audit_log') AND NOT c.relrowsecurity),
  'row-level security is on for every application table'),
 ((SELECT count(*) FROM pg_proc p WHERE p.prosecdef AND p.pronamespace IN ('public'::regnamespace, 'hrdb_auth'::regnamespace)
     AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c WHERE c LIKE 'search_path=%')) = 0,
  'every SECURITY DEFINER function pins its search_path'),
 ((SELECT count(*) FROM pg_proc p WHERE p.prosecdef AND p.pronamespace IN ('public'::regnamespace, 'hrdb_auth'::regnamespace)
     AND p.proowner <> 'postgres'::regrole) = 0, 'every SECURITY DEFINER function is owned by postgres'),
 ((SELECT md5(string_agg(c.relname || '|' || p.polname || '|' || coalesce(pg_get_expr(p.polqual, p.polrelid), '-')
           || '|' || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '-'), E'\n' ORDER BY c.relname, p.polname))
     FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid WHERE c.relnamespace = 'public'::regnamespace
   ) = '9419917d12b348a80154f512f0712d42', 'RLS policies are exactly the reviewed 0012 ones (fingerprint)'),
 ((SELECT count(*) FROM hrdb_auth.identity_key) = 1, 'one identity key'),
 ((SELECT count(*) FROM pg_trigger WHERE tgname IN ('trg_users_admin_owns_no_contacts', 'trg_contacts_owner_eligible', 'trg_contacts_restore_owner') AND tgenabled = 'O') = 3,
  '0011 ownership triggers enabled'),
 ((SELECT count(*) FROM pg_trigger WHERE tgrelid = 'public.users'::regclass AND tgname = 'trg_users_deactivate_owns_no_contacts' AND tgenabled = 'O') = 1,
  '0013 deactivation trigger enabled'),
 (coalesce(has_function_privilege('hrdb_app', to_regprocedure('public.contacts_owned_counts(uuid)'), 'EXECUTE'), false)
  AND NOT coalesce(has_function_privilege('hrdb_login', to_regprocedure('public.contacts_owned_counts(uuid)'), 'EXECUTE'), true)
  AND NOT coalesce(has_function_privilege('hrdb_app', to_regprocedure('public.users_deactivate_owns_no_contacts()'), 'EXECUTE'), true)
  AND NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                   WHERE p.oid IN (to_regprocedure('public.contacts_owned_counts(uuid)'), to_regprocedure('public.users_deactivate_owns_no_contacts()')) AND a.grantee = 0),
  '0013 function privileges (counts: hrdb_app only; trigger function: nobody)'),
 (NOT EXISTS (SELECT 1 FROM public.users u JOIN public.contacts c ON c.owner_id = u.id WHERE NOT u.is_active),
  'no inactive user owns a contact, deleted ones included (Q-15)'),
 ((SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE c.relnamespace IN ('public'::regnamespace, 'hrdb_auth'::regnamespace) AND NOT t.tgisinternal AND t.tgenabled <> 'O') = 0,
  'no application trigger is disabled'),
 ((SELECT count(*) FROM pg_extension WHERE extname = 'pgcrypto') = 1, 'pgcrypto installed')
), seed(ok, what) AS (
SELECT (SELECT count(*) FROM public.teams) = 6, 'exactly 6 teams (found ' || (SELECT count(*) FROM public.teams) || ')'
UNION ALL SELECT (SELECT count(*) FROM public.users WHERE role = 'admin' AND is_active) = 2,
  'exactly 2 active admins (found ' || (SELECT count(*) FROM public.users WHERE role = 'admin' AND is_active) || ')'
UNION ALL SELECT (SELECT count(*) FROM public.users WHERE role = 'ed' AND is_active) = 6,
  'exactly 6 active EDs (found ' || (SELECT count(*) FROM public.users WHERE role = 'ed' AND is_active) || ')'
UNION ALL SELECT (SELECT count(*) FROM public.users WHERE role = 'member' AND is_active) = 84,
  'exactly 84 active members (found ' || (SELECT count(*) FROM public.users WHERE role = 'member' AND is_active) || ')'
UNION ALL SELECT (SELECT count(*) FROM public.users) = 92, 'exactly 92 users (found ' || (SELECT count(*) FROM public.users) || ')'
UNION ALL SELECT NOT EXISTS (SELECT 1 FROM public.teams t
                    WHERE (SELECT count(*) FROM public.users u WHERE u.team_id = t.id AND u.role = 'ed' AND u.is_active) <> 1
                       OR (SELECT count(*) FROM public.users u WHERE u.team_id = t.id AND u.role = 'member' AND u.is_active) <> 14),
  'every team has exactly 1 active ED and 14 active members'
UNION ALL SELECT NOT EXISTS (SELECT 1 FROM public.users WHERE role = 'admin' AND team_id IS NOT NULL), 'admins belong to no team'
UNION ALL SELECT NOT EXISTS (SELECT 1 FROM public.users WHERE role <> 'admin' AND team_id IS NULL), 'every ED and member has a team'
UNION ALL SELECT (SELECT count(*) FROM public.users WHERE email !~ '^[a-z0-9._%+-]+@svce\.ac\.in$') = 0, 'every email is a lowercase @svce.ac.in address'
UNION ALL SELECT (SELECT count(*) FROM public.contacts) = 0, 'no contacts yet (synthetic tests come later)'
), allc AS (
  SELECT row_number() OVER () AS n, ok, what FROM base
  UNION ALL
  SELECT 1000 + row_number() OVER (), ok, what FROM seed WHERE :'expect_seed'::boolean
)
SELECT line FROM (
  SELECT n, 'RELEASE|' || CASE WHEN ok THEN 'PASS' ELSE 'FAIL' END || '|' || what AS line FROM allc
  UNION ALL
  SELECT 1000000, 'RELEASE|VERDICT|' || CASE WHEN bool_and(ok) THEN 'OK' ELSE 'FAILED' END || '|' || count(*) FILTER (WHERE ok) || ' of ' || count(*) || ' checks passed' FROM allc
) o ORDER BY n;
COMMIT;
