-- HRDB: test migration 0003 (server-side sessions) and its rollback - all inside ONE transaction
-- that is ALWAYS rolled back. Nothing in this file is committed; the database is left as it was.
--
-- Run only with approval to test the migration against this database (it applies the migration
-- inside the rolled-back transaction):
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 -f tests/db/auth_sessions_migration_test.sql
--
-- Function behaviour is tested as the real restricted role (SET LOCAL ROLE hrdb_app).
-- Exit status: 0 when every assertion passes; non-zero (transaction aborted) otherwise.

\set ON_ERROR_STOP on
\pset pager off
SET client_min_messages = notice;

BEGIN;
SET LOCAL statement_timeout = '120s';
SET LOCAL lock_timeout = '5s';
SET LOCAL hrdb_test.assert_failures = '0';
SET LOCAL hrdb_test.assert_count = '0';

-- Test helpers (temporary: they vanish with the session, and the transaction is rolled back).
CREATE FUNCTION pg_temp.chk(p_name text, p_ok boolean, p_detail text DEFAULT '') RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('hrdb_test.assert_count', (current_setting('hrdb_test.assert_count')::int + 1)::text, true);
  IF coalesce(p_ok, false) THEN
    RAISE NOTICE 'ASSERT|%|PASS|%', p_name, coalesce(p_detail, '');
  ELSE
    RAISE NOTICE 'ASSERT|%|FAIL|%', p_name, coalesce(p_detail, '');
    PERFORM set_config('hrdb_test.assert_failures',
      (current_setting('hrdb_test.assert_failures')::int + 1)::text, true);
  END IF;
END $$;

-- SQLSTATE raised by a statement, or 'no error' (runs as the current role).
CREATE FUNCTION pg_temp.sqlstate_of(p_sql text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE p_sql;
  RETURN 'no error';
EXCEPTION WHEN OTHERS THEN
  RETURN SQLSTATE;
END $$;

-- md5 of the structure of schema public: policies, constraints, triggers, indexes, table and
-- column grants, function definitions and ACLs. Must be identical before and after.
CREATE FUNCTION pg_temp.public_fingerprint() RETURNS text LANGUAGE sql AS $$
  SELECT md5(string_agg(x, E'\n' ORDER BY x COLLATE "C")) FROM (
    SELECT 'pol|' || tablename || '|' || policyname || '|' || cmd || '|' || roles::text || '|' ||
           coalesce(qual, '') || '|' || coalesce(with_check, '') FROM pg_policies WHERE schemaname = 'public'
    UNION ALL SELECT 'con|' || conrelid::regclass::text || '|' || conname || '|' || pg_get_constraintdef(oid)
      FROM pg_constraint WHERE connamespace = 'public'::regnamespace
    UNION ALL SELECT 'trg|' || tgrelid::regclass::text || '|' || pg_get_triggerdef(oid)
      FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'public'::regnamespace)
    UNION ALL SELECT 'idx|' || indexdef FROM pg_indexes WHERE schemaname = 'public'
    UNION ALL SELECT 'rel|' || relname || '|' || relkind::text || '|' || coalesce(relacl::text, '') || '|' ||
           relrowsecurity::text || relforcerowsecurity::text FROM pg_class WHERE relnamespace = 'public'::regnamespace
    UNION ALL SELECT 'col|' || attrelid::regclass::text || '|' || attname || '|' || coalesce(attacl::text, '')
      FROM pg_attribute WHERE attacl IS NOT NULL AND attrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'public'::regnamespace)
    UNION ALL SELECT 'fn|' || p.oid::regprocedure::text || '|' || md5(pg_get_functiondef(p.oid)) || '|' || coalesce(p.proacl::text, '')
      FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f'
    UNION ALL SELECT 'nsp|' || nspname || '|' || coalesce(nspacl::text, '') FROM pg_namespace WHERE nspname = 'public'
  ) s(x)
$$;

\ir fixtures/two_teams.sql

SELECT set_config('hrdb_test.fp_before', pg_temp.public_fingerprint(), true) IS NOT NULL AS fingerprint_taken;

-- ---------------------------------------------------------------------------
-- Apply migration 0003 (as postgres), then restore the default search_path.
-- ---------------------------------------------------------------------------
\ir ../../db/migrations/20261210_0003_auth_sessions.sql
SET LOCAL search_path TO DEFAULT;

SELECT pg_temp.chk('M1 public structure unchanged by the migration',
                   pg_temp.public_fingerprint() = current_setting('hrdb_test.fp_before'));
SELECT pg_temp.chk('M2 no function in hrdb_auth is executable by PUBLIC',
  NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
               WHERE p.pronamespace = 'hrdb_auth'::regnamespace AND a.grantee = 0)
  AND NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'hrdb_auth'::regnamespace AND p.proacl IS NULL));
SELECT pg_temp.chk('M3 no PUBLIC privilege on schema hrdb_auth',
  NOT EXISTS (SELECT 1 FROM pg_namespace n, aclexplode(n.nspacl) a WHERE n.nspname = 'hrdb_auth' AND a.grantee = 0));

-- ---------------------------------------------------------------------------
-- Existing RLS behaviour with the migration in place: 72 cells + 17 isolation + 9 writes.
-- ---------------------------------------------------------------------------
SET LOCAL ROLE hrdb_app;
SET LOCAL hrdb_test.phase = 'with_0003';
\ir lib/visibility_matrix.sql
SELECT pg_temp.chk('RLS1 visibility matrix 72/72', current_setting('hrdb_test.matrix_failures') = '',
                   current_setting('hrdb_test.matrix_summary'));
\ir lib/isolation_write_checks.sql
SELECT pg_temp.chk('RLS2 isolation 17/17 and writes 9/9 refused', current_setting('hrdb_test.iso_write_failures') = '',
                   current_setting('hrdb_test.iso_write_summary'));
SELECT set_config('app.user_id', '', true);

-- ---------------------------------------------------------------------------
-- Privileges of hrdb_app on the new objects (as hrdb_app).
-- ---------------------------------------------------------------------------
SELECT pg_temp.chk('P1 hrdb_app cannot SELECT sessions',
  pg_temp.sqlstate_of('SELECT count(*) FROM hrdb_auth.sessions') = '42501');
SELECT pg_temp.chk('P2 hrdb_app cannot INSERT sessions',
  pg_temp.sqlstate_of($q$INSERT INTO hrdb_auth.sessions (token_hash, user_id, expires_at, idle_timeout)
                         VALUES (sha256('x'::bytea), 'aaaaaaaa-0000-4000-8000-000000000012', now() + interval '1 hour', interval '1 hour')$q$) = '42501');
SELECT pg_temp.chk('P3 hrdb_app cannot UPDATE sessions',
  pg_temp.sqlstate_of('UPDATE hrdb_auth.sessions SET revoked_at = NULL') = '42501');
SELECT pg_temp.chk('P4 hrdb_app cannot DELETE sessions',
  pg_temp.sqlstate_of('DELETE FROM hrdb_auth.sessions') = '42501');
SELECT pg_temp.chk('P5 hrdb_app cannot create objects in hrdb_auth',
  pg_temp.sqlstate_of('CREATE TABLE hrdb_auth.x (i int)') = '42501');
SELECT pg_temp.chk('P6 hrdb_app still has SELECT only on the six public tables',
  (SELECT bool_and(has_table_privilege(t, 'SELECT') AND NOT has_table_privilege(t, 'INSERT')
                   AND NOT has_table_privilege(t, 'UPDATE') AND NOT has_table_privilege(t, 'DELETE'))
     FROM unnest(ARRAY['public.users','public.teams','public.contacts','public.status_history',
                       'public.uploads','public.hr_pitch']) t));

-- ---------------------------------------------------------------------------
-- login_google (as hrdb_app; no identity set).
-- ---------------------------------------------------------------------------
SELECT pg_temp.chk('L1 unregistered email is refused',
  (SELECT outcome FROM hrdb_auth.login_google('g-nobody', 'nobody@svce.ac.in', sha256('t:l1'::bytea), '12 hours', '2 hours')) = 'not_registered');

SELECT pg_temp.chk('L2 ' || d || ' is refused as invalid input',
  pg_temp.sqlstate_of(format($q$SELECT * FROM hrdb_auth.login_google('g-x', %L, sha256('t:l2'::bytea), '12 hours', '2 hours')$q$, e)) = '22023', e)
FROM (VALUES ('gmail address', 't-m-a1@gmail.com'),
             ('look-alike domain suffix', 't-m-a1@svce.ac.in.evil.com'),
             ('subdomain', 't-m-a1@mail.svce.ac.in'),
             ('look-alike domain prefix', 't-m-a1@notsvce.ac.in'),
             ('two @ signs', 'a@b@svce.ac.in'),
             ('empty local part', '@svce.ac.in'),
             ('empty string', '')) v(d, e);

SELECT pg_temp.chk('L3 bad subject / hash length / lifetime are refused',
      pg_temp.sqlstate_of($q$SELECT * FROM hrdb_auth.login_google('', 't-m-a1@svce.ac.in', sha256('t'::bytea), '12 hours', '2 hours')$q$) = '22023'
  AND pg_temp.sqlstate_of($q$SELECT * FROM hrdb_auth.login_google('has space', 't-m-a1@svce.ac.in', sha256('t'::bytea), '12 hours', '2 hours')$q$) = '22023'
  AND pg_temp.sqlstate_of($q$SELECT * FROM hrdb_auth.login_google('g', 't-m-a1@svce.ac.in', '\x00'::bytea, '12 hours', '2 hours')$q$) = '22023'
  AND pg_temp.sqlstate_of($q$SELECT * FROM hrdb_auth.login_google('g', 't-m-a1@svce.ac.in', sha256('t'::bytea), '31 days', '2 hours')$q$) = '22023'
  AND pg_temp.sqlstate_of($q$SELECT * FROM hrdb_auth.login_google('g', 't-m-a1@svce.ac.in', sha256('t'::bytea), '1 hour', '2 hours')$q$) = '22023');

SELECT pg_temp.chk('L4 inactive user is refused', outcome = 'inactive' AND hrdb_user_id IS NULL AND new_session_id IS NULL, outcome)
FROM hrdb_auth.login_google('g-m-a-off', 't-m-a-off@svce.ac.in', sha256('t:l4'::bytea), '12 hours', '2 hours');

SELECT pg_temp.chk('L5 first sign-in of a registered, active user links and creates a session',
  outcome = 'ok' AND hrdb_user_id = 'aaaaaaaa-0000-4000-8000-000000000012' AND new_session_id IS NOT NULL
  AND session_expires_at = now() + interval '12 hours', outcome)
FROM hrdb_auth.login_google('g-m-a1', 't-m-a1@svce.ac.in', sha256('t:m_a1:1'::bytea), '12 hours', '2 hours',
                            'Mozilla/5.0 test', '127.0.0.1');

SELECT pg_temp.chk('L6 signing in again with the same Google account works',
  outcome = 'ok' AND hrdb_user_id = 'aaaaaaaa-0000-4000-8000-000000000012', outcome)
FROM hrdb_auth.login_google('g-m-a1', 't-m-a1@svce.ac.in', sha256('t:m_a1:2'::bytea), '12 hours', '2 hours');

SELECT pg_temp.chk('L7 a different Google account cannot take over a linked HRDB user',
  outcome = 'identity_conflict' AND hrdb_user_id IS NULL, outcome)
FROM hrdb_auth.login_google('g-intruder', 't-m-a1@svce.ac.in', sha256('t:l7'::bytea), '12 hours', '2 hours');

SELECT pg_temp.chk('L8 one Google account cannot sign in to a second HRDB user',
  outcome = 'email_mismatch' AND hrdb_user_id IS NULL, outcome)
FROM hrdb_auth.login_google('g-m-a1', 't-m-a2@svce.ac.in', sha256('t:l8'::bytea), '12 hours', '2 hours');

SELECT pg_temp.chk('L9 email is matched ignoring case and surrounding spaces',
  outcome = 'ok' AND hrdb_user_id = 'aaaaaaaa-0000-4000-8000-000000000013', outcome)
FROM hrdb_auth.login_google('g-m-a2', '  T-M-A2@SVCE.AC.IN ', sha256('t:m_a2:1'::bytea), '12 hours', '2 hours');

SELECT pg_temp.chk('L10 user_agent is truncated to 512 characters',
  outcome = 'ok', outcome)
FROM hrdb_auth.login_google('g-m-b2', 't-m-b2@svce.ac.in', sha256('t:m_b2:1'::bytea), '12 hours', '2 hours', repeat('u', 5000));

RESET ROLE;
SELECT pg_temp.chk('L11 links were written only for the users who signed in successfully',
  (SELECT string_agg(name || '=' || coalesce(google_sub, '-'), ',' ORDER BY name COLLATE "C")
     FROM public.users WHERE id::text LIKE 'aaaaaaaa-%')
  = 'T:admin=-,T:admin_off=-,T:ed_a=-,T:ed_a_off=-,T:ed_b=-,T:m_a1=g-m-a1,T:m_a2=g-m-a2,T:m_a_off=-,T:m_b1=-,T:m_b2=g-m-b2',
  (SELECT string_agg(name || '=' || coalesce(google_sub, '-'), ',' ORDER BY name COLLATE "C") FROM public.users WHERE id::text LIKE 'aaaaaaaa-%'));
SELECT pg_temp.chk('L12 session rows store only 32-byte hashes, the truncated user agent and the IP',
  (SELECT bool_and(octet_length(token_hash) = 32) AND max(char_length(user_agent)) = 512
          AND count(*) FILTER (WHERE created_ip = '127.0.0.1'::inet) = 1 AND count(*) = 4 FROM hrdb_auth.sessions));
SELECT pg_temp.chk('L13 the database enforces one Google account per HRDB user (UNIQUE google_sub)',
  pg_temp.sqlstate_of($q$UPDATE public.users SET google_sub = 'g-m-a1' WHERE id = 'aaaaaaaa-0000-4000-8000-000000000022'$q$) = '23505');
-- Two HRDB rows whose emails differ only in case (allowed by the case-sensitive UNIQUE).
INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000024', 'T:m_b1_dup', 'T-M-B1@svce.ac.in', 'member', 'aaaaaaaa-0000-4000-8000-000000000032', true);
SET LOCAL ROLE hrdb_app;
SELECT pg_temp.chk('L14 an email matching two HRDB users ignoring case is refused',
  outcome = 'ambiguous_email' AND hrdb_user_id IS NULL, outcome)
FROM hrdb_auth.login_google('g-m-b1', 't-m-b1@svce.ac.in', sha256('t:l14'::bytea), '12 hours', '2 hours');
RESET ROLE;
DELETE FROM public.users WHERE id = 'aaaaaaaa-0000-4000-8000-000000000024';

-- ---------------------------------------------------------------------------
-- resolve_session, expiry, revocation (as hrdb_app; state is aged with UPDATEs as postgres).
-- ---------------------------------------------------------------------------
SET LOCAL ROLE hrdb_app;
SELECT pg_temp.chk('S1 a valid session resolves to its user',
  (SELECT session_user_id FROM hrdb_auth.resolve_session(sha256('t:m_a1:1'::bytea))) = 'aaaaaaaa-0000-4000-8000-000000000012');
SELECT pg_temp.chk('S2 unknown, malformed and NULL tokens resolve to nothing',
  (SELECT count(*) FROM hrdb_auth.resolve_session(sha256('t:never-issued'::bytea))) = 0
  AND (SELECT count(*) FROM hrdb_auth.resolve_session('\x0102'::bytea)) = 0
  AND (SELECT count(*) FROM hrdb_auth.resolve_session(NULL)) = 0);
SELECT pg_temp.chk('S3 the raw token is not accepted in place of its hash',
  (SELECT count(*) FROM hrdb_auth.resolve_session(sha256(sha256('t:m_a1:1'::bytea)))) = 0);
RESET ROLE;

-- Age session m_a1:1 past its absolute expiry; m_a1:2 past its idle timeout (2 h).
UPDATE hrdb_auth.sessions SET created_at = now() - interval '13 hours', last_seen_at = now() - interval '5 minutes',
                              expires_at = now() - interval '1 hour'
 WHERE token_hash = sha256('t:m_a1:1'::bytea);
UPDATE hrdb_auth.sessions SET created_at = now() - interval '3 hours', last_seen_at = now() - interval '2 hours 1 minute'
 WHERE token_hash = sha256('t:m_a1:2'::bytea);
-- m_a2:1 was last seen 10 minutes ago: still valid, and last_seen_at must be refreshed.
UPDATE hrdb_auth.sessions SET created_at = now() - interval '1 hour', last_seen_at = now() - interval '10 minutes'
 WHERE token_hash = sha256('t:m_a2:1'::bytea);

SET LOCAL ROLE hrdb_app;
SELECT pg_temp.chk('S4 a session past its absolute expiry no longer resolves',
  (SELECT count(*) FROM hrdb_auth.resolve_session(sha256('t:m_a1:1'::bytea))) = 0);
SELECT pg_temp.chk('S5 a session idle longer than its idle timeout no longer resolves',
  (SELECT count(*) FROM hrdb_auth.resolve_session(sha256('t:m_a1:2'::bytea))) = 0);
SELECT pg_temp.chk('S6 a recently used session still resolves',
  (SELECT session_user_id FROM hrdb_auth.resolve_session(sha256('t:m_a2:1'::bytea))) = 'aaaaaaaa-0000-4000-8000-000000000013');
RESET ROLE;
SELECT pg_temp.chk('S7 resolving refreshed last_seen_at (idle timer restarted)',
  (SELECT last_seen_at FROM hrdb_auth.sessions WHERE token_hash = sha256('t:m_a2:1'::bytea)) = now());

SET LOCAL ROLE hrdb_app;
SELECT pg_temp.chk('S8 logout revokes the session', hrdb_auth.revoke_session(sha256('t:m_a2:1'::bytea)));
SELECT pg_temp.chk('S9 a revoked session no longer resolves',
  (SELECT count(*) FROM hrdb_auth.resolve_session(sha256('t:m_a2:1'::bytea))) = 0);
SELECT pg_temp.chk('S10 revoking twice, or an unknown token, returns false',
  NOT hrdb_auth.revoke_session(sha256('t:m_a2:1'::bytea)) AND NOT hrdb_auth.revoke_session(sha256('t:unknown'::bytea)));

-- Deactivation: a session of a user who is then deactivated stops working at once.
SELECT pg_temp.chk('S11 m_b1 signs in', outcome = 'ok', outcome)
FROM hrdb_auth.login_google('g-m-b1', 't-m-b1@svce.ac.in', sha256('t:m_b1:1'::bytea), '12 hours', '2 hours');
SELECT pg_temp.chk('S12 m_b1 session resolves while active',
  (SELECT count(*) FROM hrdb_auth.resolve_session(sha256('t:m_b1:1'::bytea))) = 1);
RESET ROLE;
UPDATE public.users SET is_active = false WHERE id = 'aaaaaaaa-0000-4000-8000-000000000022';
SET LOCAL ROLE hrdb_app;
SELECT pg_temp.chk('S13 after deactivation the session no longer resolves',
  (SELECT count(*) FROM hrdb_auth.resolve_session(sha256('t:m_b1:1'::bytea))) = 0);
SELECT pg_temp.chk('S14 and a deactivated user cannot sign in again',
  (SELECT outcome FROM hrdb_auth.login_google('g-m-b1', 't-m-b1@svce.ac.in', sha256('t:m_b1:2'::bytea), '12 hours', '2 hours')) = 'inactive');
RESET ROLE;
SELECT pg_temp.chk('S15 the session was revoked with reason user_inactive',
  (SELECT revoked_reason FROM hrdb_auth.sessions WHERE token_hash = sha256('t:m_b1:1'::bytea)) = 'user_inactive');

-- Session cap: 12 sign-ins by the admin leave 10 active.
SET LOCAL ROLE hrdb_app;
SELECT count(*) AS admin_sign_ins FROM generate_series(1, 12) i,
  LATERAL hrdb_auth.login_google('g-admin', 't-admin@svce.ac.in', sha256(('t:admin:' || i)::bytea), '12 hours', '2 hours') r
 WHERE r.outcome = 'ok';
RESET ROLE;
SELECT pg_temp.chk('S16 at most 10 active sessions per user; the rest revoked as session_limit',
  (SELECT count(*) FILTER (WHERE revoked_at IS NULL) = 10 AND count(*) FILTER (WHERE revoked_reason = 'session_limit') = 2
     FROM hrdb_auth.sessions WHERE user_id = 'aaaaaaaa-0000-4000-8000-000000000001'),
  (SELECT count(*) FILTER (WHERE revoked_at IS NULL) || ' active' FROM hrdb_auth.sessions WHERE user_id = 'aaaaaaaa-0000-4000-8000-000000000001'));

-- "Log out everywhere" acts only on the identity in app.user_id.
SET LOCAL ROLE hrdb_app;
SELECT pg_temp.chk('S17 revoke_my_sessions needs an identity',
  pg_temp.sqlstate_of('SELECT hrdb_auth.revoke_my_sessions()') = '42501');
SELECT set_config('app.user_id', 'aaaaaaaa-0000-4000-8000-000000000001', true);
SELECT pg_temp.chk('S18 revoke_my_sessions revokes all 10 of the admin''s active sessions',
  hrdb_auth.revoke_my_sessions() = 10);
SELECT set_config('app.user_id', '', true);
SELECT pg_temp.chk('S19 none of the admin''s sessions resolve now',
  (SELECT count(*) FROM generate_series(1, 12) i, LATERAL hrdb_auth.resolve_session(sha256(('t:admin:' || i)::bytea))) = 0);
SELECT pg_temp.chk('S20 other users'' sessions were untouched',
  (SELECT count(*) FROM hrdb_auth.resolve_session(sha256('t:m_b2:1'::bytea))) = 1);
RESET ROLE;

-- Cleanup keeps 7 days of ended sessions.
UPDATE hrdb_auth.sessions SET revoked_at = now() - interval '8 days'
 WHERE token_hash = sha256('t:m_a2:1'::bytea);
SET LOCAL ROLE hrdb_app;
SELECT pg_temp.chk('S21 cleanup deletes only sessions that ended more than 7 days ago',
  hrdb_auth.cleanup_sessions() = 1);
RESET ROLE;
SELECT pg_temp.chk('S22 recently ended and active sessions remain',
  NOT EXISTS (SELECT 1 FROM hrdb_auth.sessions WHERE token_hash = sha256('t:m_a2:1'::bytea))
  AND EXISTS (SELECT 1 FROM hrdb_auth.sessions WHERE token_hash = sha256('t:m_a1:1'::bytea))
  AND EXISTS (SELECT 1 FROM hrdb_auth.sessions WHERE token_hash = sha256('t:m_b2:1'::bytea)));
-- A user with no other data, so deleting it touches only its sessions.
INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000025', 'T:cascade', 't-cascade@svce.ac.in', 'member', 'aaaaaaaa-0000-4000-8000-000000000032', true);
SET LOCAL ROLE hrdb_app;
SELECT pg_temp.chk('S23 cascade user signs in', outcome = 'ok', outcome)
FROM hrdb_auth.login_google('g-cascade', 't-cascade@svce.ac.in', sha256('t:cascade'::bytea), '12 hours', '2 hours');
RESET ROLE;
DELETE FROM public.users WHERE id = 'aaaaaaaa-0000-4000-8000-000000000025';
SELECT pg_temp.chk('S24 deleting a user deletes their sessions (ON DELETE CASCADE)',
  NOT EXISTS (SELECT 1 FROM hrdb_auth.sessions WHERE token_hash = sha256('t:cascade'::bytea)));

-- ---------------------------------------------------------------------------
-- Rollback file: everything 0003 created disappears; public is exactly as before.
-- ---------------------------------------------------------------------------
\ir ../../db/rollback/20261210_0003_auth_sessions.down.sql
SET LOCAL search_path TO DEFAULT;
SELECT pg_temp.chk('R1 rollback removes schema hrdb_auth',
  NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'hrdb_auth'));
SELECT pg_temp.chk('R2 public structure identical to before the migration',
  pg_temp.public_fingerprint() = current_setting('hrdb_test.fp_before'));

-- ---------------------------------------------------------------------------
-- Verdict, then ROLLBACK everything.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  f int := current_setting('hrdb_test.assert_failures')::int;
  n int := current_setting('hrdb_test.assert_count')::int;
BEGIN
  IF f = 0 THEN
    RAISE NOTICE 'VERDICT|all % assertions passed', n;
  ELSE
    RAISE EXCEPTION 'VERDICT|% of % assertion(s) failed', f, n;
  END IF;
END $$;

ROLLBACK;

SELECT 'RESULT|cleanup|nothing remains (fixtures, hrdb_auth)|' ||
       CASE WHEN n = 0 THEN 'PASS' ELSE 'FAIL' END || '|count=' || n AS cleanup
FROM (SELECT (SELECT count(*) FROM public.users WHERE id::text LIKE 'aaaaaaaa-%')
           + (SELECT count(*) FROM public.teams WHERE id::text LIKE 'aaaaaaaa-%')
           + (SELECT count(*) FROM pg_namespace WHERE nspname = 'hrdb_auth') AS n) s;
