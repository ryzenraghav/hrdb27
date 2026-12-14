-- HRDB: tests for migration 0005 (contact ownership rules C1 and C3).
--
-- ONE TRANSACTION, ALWAYS ROLLED BACK: fixtures as postgres, every permission check as the
-- restricted role (SET LOCAL ROLE hrdb_app), each write undone right after it runs, and the
-- transaction cannot commit (lib/never_commit.sql). Needs migrations 0001-0004.
--
-- Modes (psql variable "mode"):
--   pre (default)  0005 must NOT be applied. Applies 0005 inside the transaction, verifies it,
--                  runs the rollback file, verifies 0004 behaviour is back.
--   applied        0005 must ALREADY be applied (post-apply verification). Applies nothing.
-- Migration-state problems stop the run with   STATE|MISMATCH|...   (nothing is verified);
-- verification problems are counted and end with   VERDICT|n of m assertion(s) failed.
--
-- Targets (lib/target_guard.sql): any local throwaway server by default. The live hrdb27 server
-- is REFUSED unless the operator adds  -v live_rolled_back=yes -v confirm_target=hrdb27@5433
-- (only with an approved plan), and then only if name, port and system identifier all match.
--   psql -X -h 127.0.0.1 -p 5499 -U postgres -d <throwaway> -f tests/db/contact_ownership_0005_test.sql
--   psql -X -h 127.0.0.1 -p 5499 -U postgres -d <throwaway> -v mode=applied -f tests/db/contact_ownership_0005_test.sql
-- Order: state -> [pre: apply 0005] -> structure -> 72-cell read matrix and 17 isolation lookups ->
-- 95-write matrix (0005 expectations) -> C1/C3 checks -> history -> [pre: rollback 0005 -> 0004
-- behaviour back] -> data unchanged.

\set ON_ERROR_STOP on
\pset pager off
SET client_min_messages = notice;

\if :{?mode}
\else
  \set mode pre
\endif
SELECT :'mode' IN ('pre', 'applied') AS mode_ok, :'mode' = 'applied' AS mode_applied \gset
\if :mode_ok
\else
  DO $usage$ BEGIN RAISE EXCEPTION 'USAGE|mode must be pre (default) or applied'; END $usage$;
\endif

\ir lib/target_guard.sql

BEGIN;
\ir lib/never_commit.sql
SET LOCAL statement_timeout = '120s';
SET LOCAL lock_timeout = '5s';
SET LOCAL hrdb_test.assert_failures = '0';
SET LOCAL hrdb_test.assert_count = '0';
SELECT set_config('hrdb_test.mode', :'mode', true) IS NOT NULL AS mode_recorded \gset

-- -----------------------------------------------------------------------------
-- Migration state (read-only). Expected values: section 4 of db/plans/20261211_apply_0005_0006.md.
-- -----------------------------------------------------------------------------
\ir lib/state_pins.sql
SELECT set_config('hrdb_test.state_mismatch', concat_ws('; ',
  CASE WHEN :'pin_policy_count' <> CASE :'pin_has0009' WHEN 't' THEN '18' ELSE '16' END THEN 'expected the 16 policies of 0004, or 18 with 0009 (found ' || :'pin_policy_count' || ')' END,
  CASE WHEN :'mode' = 'pre' AND :'pin_guard_comment' LIKE 'HRDB migration 0005:%' THEN '0005 is already applied (use -v mode=applied)' END,
  CASE WHEN :'mode' = 'pre' AND :'pin_guard_src' <> 'e71af3f5fde463a2b2ebe74716a2eb2b' THEN 'contacts_write_guard is not the 0004 version' END,
  CASE WHEN :'mode' = 'pre' AND :'pin_insert_policy' <> 'ddb8d0681fdd9a2a0552a5c195a28ed3' THEN 'contacts_insert_policy is not the 0004 version' END,
  CASE WHEN :'mode' = 'applied' AND :'pin_guard_comment' NOT LIKE 'HRDB migration 0005:%' THEN '0005 is not applied (no 0005 marker on contacts_write_guard)' END,
  CASE WHEN :'mode' = 'applied' AND :'pin_guard_src' <> 'b16dbdb0f80cb8d5ffa29c259f47e72f' THEN 'contacts_write_guard body is not the 0005 version (md5 ' || :'pin_guard_src' || ')' END,
  CASE WHEN :'mode' = 'applied' AND :'pin_guard_comment' <> 'HRDB migration 0005: stamps created_by; members create only for themselves and never reassign; EDs assign only to active members of their own team; admins to any active member or ED.' AND :'pin_guard_comment' LIKE 'HRDB migration 0005:%' THEN 'the 0005 marker comment differs' END,
  CASE WHEN :'mode' = 'applied' AND :'pin_insert_policy' <> CASE WHEN :'pin_has0011' THEN 'b4e7ddbab12a4141025142c56f8eda09' ELSE '7d6ca296602767bf833a69ea93209feb' END THEN 'contacts_insert_policy is not the 0005 version, or 0011''s rewrite of it (md5 ' || :'pin_insert_policy' || ')' END
), true) IS NOT NULL AS state_checked \gset
DO $state$
BEGIN
  IF current_setting('hrdb_test.state_mismatch') <> '' THEN
    RAISE EXCEPTION 'STATE|MISMATCH|mode %: %', current_setting('hrdb_test.mode'), current_setting('hrdb_test.state_mismatch')
      USING HINT = 'The database is not in the migration state this mode expects. Nothing was verified; nothing was changed.';
  END IF;
  RAISE NOTICE 'STATE|OK|mode %: %', current_setting('hrdb_test.mode'),
    CASE current_setting('hrdb_test.mode') WHEN 'pre' THEN '0004 in place, 0005 not applied' ELSE '0005 applied exactly as reviewed' END;
END
$state$;

\ir lib/write_helpers.sql

\ir fixtures/two_teams.sql
-- Check the deferred ED foreign key now. Named, not ALL: ALL would also fire the commit lock.
SET CONSTRAINTS public.teams_ed_fk IMMEDIATE;

SELECT set_config('hrdb_test.data_before',
  (SELECT md5(string_agg(t, '|' ORDER BY t)) FROM (
     SELECT 'u' || u::text FROM public.users u UNION ALL SELECT 't' || t::text FROM public.teams t
     UNION ALL SELECT 'c' || c::text FROM public.contacts c UNION ALL SELECT 'h' || h::text FROM public.status_history h
     UNION ALL SELECT 'p' || p::text FROM public.uploads p UNION ALL SELECT 'q' || q::text FROM public.hr_pitch q) s(t)), true) IS NOT NULL;
SELECT set_config('hrdb_test.update_policy_before',
  (SELECT md5(qual || '|' || with_check) FROM pg_policies WHERE policyname = 'contacts_update_policy'), true) IS NOT NULL;
SELECT set_config('hrdb_test.others_before',
  (SELECT md5(string_agg(p.proname || md5(p.prosrc) || coalesce(p.proacl::text, ''), ',' ORDER BY p.proname))
     FROM pg_proc p WHERE p.pronamespace IN ('public'::regnamespace, 'hrdb_auth'::regnamespace)
      AND p.proname <> 'contacts_write_guard'), true) IS NOT NULL;
SELECT set_config('hrdb_test.policies_before',
  (SELECT md5(string_agg(policyname || coalesce(qual, '') || coalesce(with_check, ''), ',' ORDER BY policyname))
     FROM pg_policies WHERE schemaname = 'public' AND policyname <> 'contacts_insert_policy'), true) IS NOT NULL;

-- -----------------------------------------------------------------------------
-- pre: apply 0005 inside this transaction.  applied: it is already there.
-- -----------------------------------------------------------------------------
\if :mode_applied
\else
\ir ../../db/migrations/20261211_0005_contact_ownership_rules.sql
RESET search_path;
\endif

-- The structure now must be exactly the reviewed 0005 state, and nothing else may differ from
-- hrdb27 as it was before 0005 (values read from hrdb27 and its copies, 2026-12-11).
\ir lib/state_pins.sql
SELECT pg_temp.chk('M0 guard body, marker and insert policy are exactly the reviewed 0005 versions (the policy: or 0011''s rewrite)',
  :'pin_guard_src' = 'b16dbdb0f80cb8d5ffa29c259f47e72f'
  AND :'pin_insert_policy' = CASE WHEN :'pin_has0011' THEN 'b4e7ddbab12a4141025142c56f8eda09' ELSE '7d6ca296602767bf833a69ea93209feb' END
  AND :'pin_guard_comment' LIKE 'HRDB migration 0005:%');
-- With 0009 applied (it changes three policies and adds audit_log's two), the pins must equal its reviewed state instead.
-- With 0011 applied (it wraps each identity helper call in the policies in a sub-select, nothing else; the
-- migration checks the round trip), they must equal the reviewed 0011 state.
SELECT pg_temp.chk('I1 16 policies (18 with 0009); the others identical to hrdb27 before 0005 (or to the reviewed 0009 or 0011 state)', :'pin_policy_count' = CASE :'pin_has0009' WHEN 't' THEN '18' ELSE '16' END
  AND :'pin_other_policies' = CASE WHEN :'pin_has0012' THEN '3d8731a3712fc5b57fc63250835f2c2b' WHEN :'pin_has0011' THEN '72ef2859b9bae4d900f42cbc86177652' WHEN :'pin_has0009' THEN '3c1eb3b8e0da54af034663cbf6b0e412' ELSE '354e048476487cdab317f9b57e9aa939' END, 'md5 ' || :'pin_other_policies');
SELECT pg_temp.chk('I2 every other function in public and hrdb_auth identical (body, definer, path, ACL, owner) (or the reviewed 0011 state)',
  :'pin_other_functions' = CASE WHEN :'pin_has0011' THEN '57df9d178a239afb875be85c57148ab8' ELSE '46f76cdd1ad31b2d80dfdff0aef0c5e1' END, 'md5 ' || :'pin_other_functions');
SELECT pg_temp.chk('I3 every other trigger identical, and enabled as before', :'pin_other_triggers' = 'e5fd8ea50dc0a50a72f0544999f5117b',
  'md5 ' || :'pin_other_triggers');
SELECT pg_temp.chk('I4 table and column grants identical (public and hrdb_auth; or the reviewed 0009, 0010 or 0011 state)', :'pin_grants' = CASE WHEN :'pin_has0011' THEN 'dde85a668311c88125f839aaafec3cd7' WHEN :'pin_has0010' THEN 'bfc852ac67f37e0badfb0201e4bf2db3' WHEN :'pin_has0009' THEN 'b289efb682a3280c6b06e0d4c805c2ae' ELSE '35bf4e1227873a7c09250a59dc697023' END,
  'md5 ' || :'pin_grants');
SELECT pg_temp.chk('I5 the guard trigger is attached to contacts and enabled',
  EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_contacts_write_guard' AND tgrelid = 'public.contacts'::regclass AND tgenabled = 'O'));

SELECT pg_temp.chk('M1 0005 marker comment on contacts_write_guard',
  obj_description('public.contacts_write_guard()'::regprocedure, 'pg_proc') LIKE 'HRDB migration 0005:%');
SELECT pg_temp.chk('M2 contacts_write_guard still SECURITY DEFINER, owned by postgres, pinned path, no PUBLIC/hrdb_app EXECUTE',
  EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'public.contacts_write_guard()'::regprocedure AND p.prosecdef
            AND p.proowner = 'postgres'::regrole AND p.proconfig = ARRAY['search_path=pg_catalog, pg_temp']
            AND NOT has_function_privilege('hrdb_app', p.oid, 'EXECUTE')
            AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0)));
\if :mode_applied
\else
SELECT pg_temp.chk('M3 still 16 policies; every other policy unchanged',
  (SELECT count(*) FROM pg_policies WHERE schemaname = 'public') = 16
  AND (SELECT md5(string_agg(policyname || coalesce(qual, '') || coalesce(with_check, ''), ',' ORDER BY policyname))
         FROM pg_policies WHERE schemaname = 'public' AND policyname <> 'contacts_insert_policy') = current_setting('hrdb_test.policies_before'));
SELECT pg_temp.chk('M4 contacts_update_policy unchanged',
  (SELECT md5(qual || '|' || with_check) FROM pg_policies WHERE policyname = 'contacts_update_policy') = current_setting('hrdb_test.update_policy_before'));
SELECT pg_temp.chk('M5 every other function unchanged (body and ACL)',
  (SELECT md5(string_agg(p.proname || md5(p.prosrc) || coalesce(p.proacl::text, ''), ',' ORDER BY p.proname))
     FROM pg_proc p WHERE p.pronamespace IN ('public'::regnamespace, 'hrdb_auth'::regnamespace)
      AND p.proname <> 'contacts_write_guard') = current_setting('hrdb_test.others_before'));
\endif
-- With 0009 applied: + uploads.import_key and the 4 audit_log columns hrdb_app may insert (56);
-- with 0010 also uploads.import_fingerprint (57).
SELECT pg_temp.chk('M6 hrdb_app privileges unchanged: 51 writable columns (56 with 0009, 57 with 0010), DELETE only on hr_pitch',
  (SELECT count(*) FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid CROSS JOIN (VALUES ('INSERT'), ('UPDATE')) p(priv)
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
      AND has_column_privilege('hrdb_app', c.oid, a.attnum, p.priv)
      AND NOT has_table_privilege('hrdb_app', c.oid, p.priv)) = CASE WHEN :'pin_has0010' THEN 57 WHEN :'pin_has0009' THEN 56 ELSE 51 END
  AND has_table_privilege('hrdb_app', 'public.hr_pitch', 'DELETE')
  AND NOT has_table_privilege('hrdb_app', 'public.contacts', 'DELETE'));

-- -----------------------------------------------------------------------------
-- As hrdb_app: reads unchanged, then the write matrix with 0005 expectations
-- -----------------------------------------------------------------------------
SET LOCAL ROLE hrdb_app;
SELECT pg_temp.chk('S0 running as restricted hrdb_app',
  current_user = 'hrdb_app' AND current_setting('is_superuser') = 'off' AND current_setting('row_security') = 'on');
SET LOCAL hrdb_test.phase = 'with_0005';
\ir lib/visibility_matrix.sql
SELECT pg_temp.chk('RLS1 visibility matrix 72/72 with 0005', current_setting('hrdb_test.matrix_failures') = '',
                   current_setting('hrdb_test.matrix_summary'));
\ir lib/isolation_write_checks.sql
SELECT pg_temp.chk('RLS2 isolation 17/17 with 0005', current_setting('hrdb_test.iso_write_failures') = '',
                   current_setting('hrdb_test.iso_write_summary'));
\ir lib/write_matrix.sql

-- A second, active ED in team A (after the read matrix, which counts users).
RESET ROLE;
INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000016', 'T:ed_a2', 't-ed-a2@svce.ac.in', 'ed', 'aaaaaaaa-0000-4000-8000-000000000031', true);
SET LOCAL ROLE hrdb_app;

-- C1 and C3 in detail: (label, actor, statement, RETURNING expression or NULL, expected).
DO $c$
DECLARE
  r record; got text; want text;
BEGIN
  FOR r IN SELECT * FROM (VALUES
  ('N1 C1 member creates a contact for themselves; created_by is the member', 'm_a1',
     $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_a1}, 'T:n', 'T Co', '8000000101')$q$, 'created_by', 'rows=1 val=<m_a1>'),
  ('N2 C1 the member owns the new contact', 'm_a1',
     $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_a1}, 'T:n', 'T Co', '8000000102')$q$, 'owner_id', 'rows=1 val=<m_a1>'),
  ('N3 C1 member cannot create for a teammate', 'm_a1',
     $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_a2}, 'T:n', 'T Co', '8000000103')$q$, NULL, '42501'),
  ('N4 C1 member cannot create for another team''s member', 'm_a1',
     $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_b1}, 'T:n', 'T Co', '8000000104')$q$, NULL, '42501'),
  ('N5 C1 member cannot create for their ED', 'm_a1',
     $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({ed_a}, 'T:n', 'T Co', '8000000105')$q$, NULL, '42501'),
  ('N6 C1 member cannot create for the admin', 'm_a1',
     $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({admin}, 'T:n', 'T Co', '8000000106')$q$, NULL, '42501'),
  ('N7 C1 inactive member cannot create, even for themselves', 'm_a_off',
     $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_a_off}, 'T:n', 'T Co', '8000000107')$q$, NULL, '42501'),
  ('N8 C1 member cannot forge created_by', 'm_a1',
     $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone, created_by) VALUES ({m_a1}, 'T:n', 'T Co', '8000000108', {ed_a})$q$, NULL, '42501'),
  ('N9 C1 member creating a duplicate phone (any team) is refused by the unique index', 'm_a1',
     $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_a1}, 'T:n', 'T Co', '9000000051')$q$, NULL, '23505'),
  ('N10 C1 member still cannot reassign their own contact', 'm_a1',
     $q$UPDATE public.contacts SET owner_id = {m_a2} WHERE id = {c_a1}$q$, NULL, '42501'),
  ('N11 C1 member still cannot pull a colleague''s contact to themselves', 'm_a1',
     $q$UPDATE public.contacts SET owner_id = {m_a1} WHERE id = {c_a2}$q$, NULL, 'rows=0'),
  ('N12 C3 ED cannot create a contact for another ED of their own team', 'ed_a',
     $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ('aaaaaaaa-0000-4000-8000-000000000016', 'T:n', 'T Co', '8000000112')$q$, NULL, '42501'),
  ('N13 C3 ED cannot reassign to another ED of their own team', 'ed_a',
     $q$UPDATE public.contacts SET owner_id = 'aaaaaaaa-0000-4000-8000-000000000016' WHERE id = {c_a1}$q$, NULL, '42501'),
  ('N14 C3 ED cannot reassign to themselves', 'ed_a',
     $q$UPDATE public.contacts SET owner_id = {ed_a} WHERE id = {c_a1}$q$, NULL, '42501'),
  ('N15 C3 ED cannot create for themselves', 'ed_a',
     $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({ed_a}, 'T:n', 'T Co', '8000000115')$q$, NULL, '42501'),
  ('N16 C3 ED still creates for an active member of their team', 'ed_a',
     $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_a2}, 'T:n', 'T Co', '8000000116')$q$, 'created_by', 'rows=1 val=<ed_a>'),
  ('N17 C3 ED still reassigns within the team to an active member', 'ed_a',
     $q$UPDATE public.contacts SET owner_id = {m_a2} WHERE id = {c_a1}$q$, NULL, 'rows=1'),
  ('N18 C3 ED can still edit a contact an ED already owns', 'ed_a',
     $q$UPDATE public.contacts SET notes = 'x' WHERE id = {c_eda}$q$, NULL, 'rows=1'),
  ('N19 C3 ED moves a contact they own to a member of their team', 'ed_a',
     $q$UPDATE public.contacts SET owner_id = {m_a1} WHERE id = {c_eda}$q$, NULL, 'rows=1'),
  ('N20 C3 ED cannot create for another team''s member', 'ed_a',
     $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_b1}, 'T:n', 'T Co', '8000000120')$q$, NULL, '42501'),
  ('N21 C3 ED cannot reassign to an inactive member', 'ed_a',
     $q$UPDATE public.contacts SET owner_id = {m_a_off} WHERE id = {c_a1}$q$, NULL, '42501'),
  ('N22 admin unchanged: may assign a contact to an ED', 'admin',
     $q$UPDATE public.contacts SET owner_id = {ed_b} WHERE id = {c_a1}$q$, NULL, 'rows=1'),
  ('N23 admin unchanged: may create a contact for an ED', 'admin',
     $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({ed_a}, 'T:n', 'T Co', '8000000123')$q$, 'created_by', 'rows=1 val=<admin>'),
  ('N24 admin cannot create for an inactive member', 'admin',
     $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_a_off}, 'T:n', 'T Co', '8000000124')$q$, NULL, '42501'),
  ('N25 no identity still cannot create', NULL,
     $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_a1}, 'T:n', 'T Co', '8000000125')$q$, NULL, '42501')
  ) v(label, actor, stmt, ret, expected)
  LOOP
    got := pg_temp.attempt(r.actor, r.stmt, r.ret);
    want := pg_temp.x(r.expected);
    PERFORM pg_temp.chk(r.label, got = want, format('got %s, want %s', got, want));
  END LOOP;
END
$c$;

-- History of a member-created contact (undone afterwards).
DO $hist$
DECLARE
  new_id uuid; h_member bigint; h_ed_a bigint; h_ed_b bigint; h_at_create bigint;
  m_a1 constant text := 'aaaaaaaa-0000-4000-8000-000000000012';
BEGIN
  BEGIN
    PERFORM set_config('app.user_id', m_a1, true);
    INSERT INTO public.contacts (owner_id, hr_name, company, phone)
    VALUES (m_a1::uuid, 'T:hist', 'T Co', '8000000199') RETURNING id INTO new_id;
    SELECT count(*) INTO h_at_create FROM public.status_history WHERE contact_id = new_id;
    UPDATE public.contacts SET status = 'Email sent' WHERE id = new_id;
    SELECT count(*) INTO h_member FROM public.status_history WHERE contact_id = new_id AND changed_by = m_a1::uuid;
    PERFORM set_config('app.user_id', 'aaaaaaaa-0000-4000-8000-000000000011', true);
    SELECT count(*) INTO h_ed_a FROM public.status_history WHERE contact_id = new_id;
    PERFORM set_config('app.user_id', 'aaaaaaaa-0000-4000-8000-000000000021', true);
    SELECT count(*) INTO h_ed_b FROM public.status_history WHERE contact_id = new_id;
    RAISE EXCEPTION USING ERRCODE = 'P0099';
  EXCEPTION WHEN SQLSTATE 'P0099' THEN NULL;
  END;
  PERFORM set_config('app.user_id', '', true);
  PERFORM pg_temp.chk('NH1 creating a contact writes no history row (existing behaviour kept, C6)', h_at_create = 0, 'rows=' || h_at_create);
  PERFORM pg_temp.chk('NH2 the member''s status change on their own new contact is attributed to them', h_member = 1, 'rows=' || h_member);
  PERFORM pg_temp.chk('NH3 their ED sees that history, the other team''s ED does not', h_ed_a = 1 AND h_ed_b = 0,
                      format('ed_a=%s ed_b=%s', h_ed_a, h_ed_b));
END
$hist$;

SELECT pg_temp.chk('SEC1 hrdb_app cannot replace contacts_write_guard',
  pg_temp.sqlstate_of($q$CREATE OR REPLACE FUNCTION public.contacts_write_guard() RETURNS trigger LANGUAGE plpgsql AS $f$BEGIN RETURN NEW; END$f$$q$) = '42501');
SELECT pg_temp.chk('SEC2 hrdb_app cannot change contacts_insert_policy',
  pg_temp.sqlstate_of('ALTER POLICY contacts_insert_policy ON public.contacts WITH CHECK (true)') = '42501');

-- -----------------------------------------------------------------------------
-- pre only: rollback 0005, and 0004 behaviour returns
-- -----------------------------------------------------------------------------
RESET ROLE;
\if :mode_applied
DELETE FROM public.users WHERE id = 'aaaaaaaa-0000-4000-8000-000000000016';
\else
\ir ../../db/rollback/20261211_0005_contact_ownership_rules.down.sql
RESET search_path;

\ir lib/state_pins.sql
SELECT pg_temp.chk('R0 after rollback: everything else still identical to hrdb27 before 0005',
  :'pin_other_policies' = '354e048476487cdab317f9b57e9aa939' AND :'pin_other_functions' = '46f76cdd1ad31b2d80dfdff0aef0c5e1'
  AND :'pin_other_triggers' = 'e5fd8ea50dc0a50a72f0544999f5117b' AND :'pin_grants' = '35bf4e1227873a7c09250a59dc697023'
  AND :'pin_guard_src' = 'e71af3f5fde463a2b2ebe74716a2eb2b' AND :'pin_insert_policy' = 'ddb8d0681fdd9a2a0552a5c195a28ed3' AND :'pin_guard_comment' = '');
SELECT pg_temp.chk('R1 after rollback: guard and insert policy are the 0004 versions (checksums), no 0005 comment',
  (SELECT md5(prosrc) FROM pg_proc WHERE oid = 'public.contacts_write_guard()'::regprocedure) = 'e71af3f5fde463a2b2ebe74716a2eb2b'
  AND (SELECT md5(with_check) FROM pg_policies WHERE policyname = 'contacts_insert_policy') = 'e4f4c9536e811ce023b5cb7033e8c188'
  AND obj_description('public.contacts_write_guard()'::regprocedure, 'pg_proc') IS NULL);
SELECT pg_temp.chk('R2 after rollback: other policies and functions unchanged',
  (SELECT md5(string_agg(policyname || coalesce(qual, '') || coalesce(with_check, ''), ',' ORDER BY policyname))
     FROM pg_policies WHERE schemaname = 'public' AND policyname <> 'contacts_insert_policy') = current_setting('hrdb_test.policies_before')
  AND (SELECT md5(string_agg(p.proname || md5(p.prosrc) || coalesce(p.proacl::text, ''), ',' ORDER BY p.proname))
     FROM pg_proc p WHERE p.pronamespace IN ('public'::regnamespace, 'hrdb_auth'::regnamespace)
      AND p.proname <> 'contacts_write_guard') = current_setting('hrdb_test.others_before'));
DELETE FROM public.users WHERE id = 'aaaaaaaa-0000-4000-8000-000000000016';

SET LOCAL ROLE hrdb_app;
SELECT pg_temp.chk('R3 after rollback: 0004 refuses member creation again',
  pg_temp.attempt('m_a1', $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_a1}, 'T:n', 'T Co', '8000000131')$q$) = '42501');
SELECT pg_temp.chk('R4 after rollback: 0004 lets an ED take a contact again',
  pg_temp.attempt('ed_a', $q$UPDATE public.contacts SET owner_id = {ed_a} WHERE id = {c_a2}$q$) = 'rows=1');
\ir lib/write_matrix.sql
RESET ROLE;
\endif

SELECT pg_temp.chk('D1 fixture data unchanged by all of the above (every write was undone)',
  (SELECT md5(string_agg(t, '|' ORDER BY t)) FROM (
     SELECT 'u' || u::text FROM public.users u UNION ALL SELECT 't' || t::text FROM public.teams t
     UNION ALL SELECT 'c' || c::text FROM public.contacts c UNION ALL SELECT 'h' || h::text FROM public.status_history h
     UNION ALL SELECT 'p' || p::text FROM public.uploads p UNION ALL SELECT 'q' || q::text FROM public.hr_pitch q) s(t))
  = current_setting('hrdb_test.data_before'));

DO $$
DECLARE
  f int := current_setting('hrdb_test.assert_failures')::int;
  n int := current_setting('hrdb_test.assert_count')::int;
BEGIN
  IF f = 0 THEN
    RAISE NOTICE 'VERDICT|all % assertions passed (mode %, target %)', n, current_setting('hrdb_test.mode'), current_setting('hrdb_test.target');
  ELSE
    RAISE EXCEPTION 'VERDICT|% of % assertion(s) failed (mode %); the migration state was as expected, but the checks above marked FAIL did not hold', f, n, current_setting('hrdb_test.mode');
  END IF;
END $$;

ROLLBACK;
