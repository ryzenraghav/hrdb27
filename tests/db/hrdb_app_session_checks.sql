-- HRDB: checks over a REAL hrdb_app login (no fixtures, no writes; run with a read-only session).
-- Confirms that the privileges seen here match those used by rls_select_policies.sql (SET ROLE hrdb_app),
-- that identity helpers return NULL without an identity, and that a transaction-local app.user_id
-- does not survive COMMIT or ROLLBACK (connection-pool identity isolation).
--
-- Run:
--   $env:PGOPTIONS='-c default_transaction_read_only=on'
--   psql -X -w -h localhost -p 5433 -U hrdb_app -d hrdb27 -f tests/db/hrdb_app_session_checks.sql

\set ON_ERROR_STOP on
\pset pager off
\pset tuples_only on
\pset format unaligned

SELECT 'RESULT|login|session is hrdb_app, not superuser, no BYPASSRLS|' ||
       CASE WHEN current_user = 'hrdb_app' AND session_user = 'hrdb_app'
                 AND current_setting('is_superuser') = 'off'
                 AND NOT r.rolbypassrls AND NOT r.rolsuper
            THEN 'PASS' ELSE 'FAIL' END ||
       '|session_user=' || session_user || ' is_superuser=' || current_setting('is_superuser')
FROM pg_roles r WHERE r.rolname = current_user;

-- Table privileges: SELECT on the six tables. Before migration 0004 nothing else; with 0004 also
-- DELETE on hr_pitch, and no other table-level write privilege (0004 writes are column-level).
SELECT 'RESULT|privileges|' || t || '|' ||
       CASE WHEN sel AND NOT (ins OR upd OR trn OR ref OR trg)
                 AND del = (t = 'hr_pitch' AND w4) THEN 'PASS' ELSE 'FAIL' END ||
       format('|select=%s insert=%s update=%s delete=%s truncate=%s references=%s trigger=%s',
              sel, ins, upd, del, trn, ref, trg)
FROM (SELECT t,
             has_table_privilege('public.' || t, 'SELECT') sel,  has_table_privilege('public.' || t, 'INSERT') ins,
             has_table_privilege('public.' || t, 'UPDATE') upd,  has_table_privilege('public.' || t, 'DELETE') del,
             has_table_privilege('public.' || t, 'TRUNCATE') trn, has_table_privilege('public.' || t, 'REFERENCES') ref,
             has_table_privilege('public.' || t, 'TRIGGER') trg,
             EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND cmd <> 'SELECT') w4
      FROM unnest(ARRAY['users','teams','contacts','status_history','uploads','hr_pitch']) t) p
ORDER BY t;

-- Column-level write privileges: none before 0004; with 0004 exactly this set.
WITH expected(t, c, priv) AS (
  SELECT * FROM (VALUES
    ('contacts','owner_id','INSERT'),('contacts','hr_name','INSERT'),('contacts','company','INSERT'),('contacts','phone','INSERT'),
    ('contacts','email','INSERT'),('contacts','interview_mode','INSERT'),('contacts','hr_count','INSERT'),('contacts','transport','INSERT'),
    ('contacts','internship','INSERT'),('contacts','address','INSERT'),('contacts','status','INSERT'),('contacts','follow_up_date','INSERT'),
    ('contacts','notes','INSERT'),
    ('contacts','owner_id','UPDATE'),('contacts','hr_name','UPDATE'),('contacts','company','UPDATE'),('contacts','phone','UPDATE'),
    ('contacts','email','UPDATE'),('contacts','interview_mode','UPDATE'),('contacts','hr_count','UPDATE'),('contacts','transport','UPDATE'),
    ('contacts','internship','UPDATE'),('contacts','address','UPDATE'),('contacts','status','UPDATE'),('contacts','follow_up_date','UPDATE'),
    ('contacts','notes','UPDATE'),
    ('uploads','for_member_id','INSERT'),('uploads','file_name','INSERT'),('uploads','rows_total','INSERT'),
    ('uploads','rows_added','INSERT'),('uploads','rows_skipped','INSERT'),
    ('hr_pitch','section_title','INSERT'),('hr_pitch','body','INSERT'),('hr_pitch','display_order','INSERT'),
    ('hr_pitch','section_title','UPDATE'),('hr_pitch','body','UPDATE'),('hr_pitch','display_order','UPDATE'),
    ('users','name','INSERT'),('users','email','INSERT'),('users','role','INSERT'),('users','team_id','INSERT'),('users','is_active','INSERT'),
    ('users','name','UPDATE'),('users','email','UPDATE'),('users','role','UPDATE'),('users','team_id','UPDATE'),('users','is_active','UPDATE'),
    ('teams','name','INSERT'),('teams','ed_id','INSERT'),('teams','name','UPDATE'),('teams','ed_id','UPDATE')) v
  WHERE EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND cmd <> 'SELECT')
), actual AS (
  SELECT c.relname::text AS t, a.attname::text AS c, p.priv
    FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
    CROSS JOIN (VALUES ('INSERT'), ('UPDATE')) p(priv)
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
     AND has_column_privilege(c.oid, a.attnum, p.priv)
)
SELECT 'RESULT|privileges|column write grants exactly as designed|' ||
       CASE WHEN NOT EXISTS (SELECT * FROM expected EXCEPT SELECT * FROM actual)
                 AND NOT EXISTS (SELECT * FROM actual EXCEPT SELECT * FROM expected) THEN 'PASS' ELSE 'FAIL' END ||
       '|writable columns=' || (SELECT count(*) FROM actual) ||
       ' unexpected=' || coalesce((SELECT string_agg(t || '.' || c || ':' || priv, ',') FROM (SELECT * FROM actual EXCEPT SELECT * FROM expected) x), 'none') ||
       ' missing=' || coalesce((SELECT string_agg(t || '.' || c || ':' || priv, ',') FROM (SELECT * FROM expected EXCEPT SELECT * FROM actual) y), 'none');

SELECT 'RESULT|privileges|no CREATE on schema public|' ||
       CASE WHEN NOT has_schema_privilege('public', 'CREATE') THEN 'PASS' ELSE 'FAIL' END || '|';
SELECT 'RESULT|privileges|TEMPORARY on database (hardening item)|INFO|temp=' ||
       has_database_privilege(current_database(), 'TEMPORARY');

-- No identity set: helpers return NULL and nothing is visible.
SELECT 'RESULT|no_identity|helpers return NULL|' ||
       CASE WHEN current_app_user_id() IS NULL AND current_app_user_role() IS NULL AND current_app_team_id() IS NULL
            THEN 'PASS' ELSE 'FAIL' END || '|';

-- Pool isolation: a transaction-local identity must vanish at COMMIT and at ROLLBACK.
BEGIN;
SELECT set_config('app.user_id', 'aaaaaaaa-0000-4000-8000-000000000001', true) \gset ignored_
SELECT 'RESULT|isolation|identity visible inside its transaction|' ||
       CASE WHEN current_app_user_id() = 'aaaaaaaa-0000-4000-8000-000000000001' THEN 'PASS' ELSE 'FAIL' END || '|';
COMMIT;
SELECT 'RESULT|isolation|identity gone after COMMIT|' ||
       CASE WHEN current_app_user_id() IS NULL THEN 'PASS' ELSE 'FAIL' END ||
       '|app.user_id=''' || coalesce(current_setting('app.user_id', true), '<null>') || '''';

BEGIN;
SELECT set_config('app.user_id', 'aaaaaaaa-0000-4000-8000-000000000001', true) \gset ignored_
ROLLBACK;
SELECT 'RESULT|isolation|identity gone after ROLLBACK|' ||
       CASE WHEN current_app_user_id() IS NULL THEN 'PASS' ELSE 'FAIL' END ||
       '|app.user_id=''' || coalesce(current_setting('app.user_id', true), '<null>') || '''';

-- Escalation attempt is refused.
DO $$
BEGIN
  SET ROLE postgres;
  RAISE NOTICE 'RESULT|escalation|SET ROLE postgres refused|FAIL|allowed';
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'RESULT|escalation|SET ROLE postgres refused|PASS|%', SQLERRM;
END $$;
