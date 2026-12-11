-- HRDB Phase 0 database tests (SECURITY_AND_PERMISSIONS.md §10; USER_SEEDING.md)
--
-- Run as a superuser against a FRESHLY MIGRATED, EMPTY, NON-PRODUCTION database:
--   psql "<local database url>" -v ON_ERROR_STOP=1 -f supabase/tests/phase0_tests.sql
-- Everything runs in one transaction that is rolled back at the end.
-- Each check prints "ok ..."; the first failure stops the run with "FAIL ...".
-- Signed-in users are simulated the way Supabase does it: SET ROLE authenticated
-- plus request.jwt.claims.

\set ON_ERROR_STOP on
\set QUIET on
\pset tuples_only on
\pset format unaligned
BEGIN;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.users) THEN
    RAISE EXCEPTION 'Run these tests on a freshly migrated, empty database (users table is not empty)';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Test helpers (temporary, dropped at the end of the session)
-- ---------------------------------------------------------------------------
CREATE FUNCTION pg_temp.claims(p_email text, p_provider text DEFAULT 'google') RETURNS text
LANGUAGE sql AS $$
  SELECT json_build_object(
    'sub', md5(p_email)::uuid, 'email', p_email, 'role', 'authenticated',
    'app_metadata', json_build_object('provider', p_provider),
    'user_metadata', json_build_object('full_name', 'Google ' || p_email))::text
$$;
-- Act as a signed-in user (claims only; SET ROLE is done separately).
CREATE FUNCTION pg_temp.become(p_email text, p_provider text DEFAULT 'google') RETURNS text
LANGUAGE sql AS $$ SELECT left(set_config('request.jwt.claims', pg_temp.claims(p_email, p_provider), true), 0) $$;
-- Act as nobody (scripts / maintenance).
CREATE FUNCTION pg_temp.nobody(p_system_actor text DEFAULT '') RETURNS text
LANGUAGE sql AS $$
  SELECT left(set_config('request.jwt.claims', '', true) || set_config('hrdb.system_actor', p_system_actor, true), 0)
$$;
CREATE FUNCTION pg_temp.uid(p_email text) RETURNS uuid
LANGUAGE sql SECURITY DEFINER AS $$ SELECT id FROM public.users WHERE email = p_email $$;
-- Contact id by phone exactly as stored (bypasses RLS: owned by the test superuser).
CREATE FUNCTION pg_temp.cid(p_phone text) RETURNS uuid
LANGUAGE sql SECURITY DEFINER AS $$
  SELECT id FROM public.contacts WHERE phone = p_phone
$$;
CREATE FUNCTION pg_temp.check(p_ok boolean, p_label text) RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  IF p_ok IS TRUE THEN RETURN 'ok   ' || p_label; END IF;
  RAISE EXCEPTION 'FAIL %', p_label;
END $$;
CREATE FUNCTION pg_temp.expect_error(p_sql text, p_expected text, p_label text) RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = p_expected OR SQLSTATE = p_expected THEN
      RETURN format('ok   %s (%s)', p_label, p_expected);
    END IF;
    RAISE EXCEPTION 'FAIL %: expected %, got % %', p_label, p_expected, SQLSTATE, SQLERRM;
  END;
  RAISE EXCEPTION 'FAIL %: expected error %, but the statement succeeded', p_label, p_expected;
END $$;
-- Rows a statement affects, as the current role (for RLS-filtered UPDATEs).
CREATE FUNCTION pg_temp.affected(p_sql text) RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE n integer;
BEGIN
  EXECUTE p_sql; GET DIAGNOSTICS n = ROW_COUNT; RETURN n;
END $$;

-- ---------------------------------------------------------------------------
\echo '== 1. Cleaning rules and reference data'
-- ---------------------------------------------------------------------------
SELECT pg_temp.check(app.normalize_phone('+91 98765-43210') = '9876543210', 'phone: +91 prefix, spaces, dashes');
SELECT pg_temp.check(app.normalize_phone('09876543210') = '9876543210', 'phone: leading 0 dropped');
SELECT pg_temp.check(app.normalize_phone('919876543210') = '9876543210', 'phone: 12 digits starting 91');
SELECT pg_temp.check(app.normalize_phone('(044) 2345 6789') = '4423456789', 'phone: STD landline');
SELECT pg_temp.check(app.normalize_phone('12345') IS NULL, 'phone: too short is invalid');
SELECT pg_temp.check(app.normalize_email('  Some.One@Example.ORG ') = 'some.one@example.org', 'email: trim + lowercase');
SELECT pg_temp.check(app.normalize_email('   ') IS NULL, 'email: blank becomes NULL');
SELECT pg_temp.check((SELECT count(*) FROM public.contact_statuses) = 10, '10 statuses');
SELECT pg_temp.check((SELECT count(DISTINCT status_group) FROM public.contact_statuses) = 6, '6 status groups (Q-2)');
SELECT pg_temp.check((SELECT array_agg(code) FROM public.contact_statuses WHERE admin_only) = '{blacklisted}', 'only Blacklisted is Admin-only (Q-3)');

-- ---------------------------------------------------------------------------
\echo '== 2. Seeding (USER_SEEDING.md)'
-- ---------------------------------------------------------------------------
SELECT pg_temp.nobody();
CREATE TEMP TABLE fixture_rows AS
SELECT * FROM (VALUES
  (0, 'email', 'name', 'role', 'team'),
  (1, 'admin@example.org', 'The Admin', 'admin', NULL),
  (1, 'ed.alpha@example.org', 'ED Alpha', 'ed', 'Team Alpha'),
  (1, 'ed.bravo@example.org', 'ED Bravo', 'ed', 'Team Bravo'),
  (1, 'ed.charlie@example.org', 'ED Charlie', 'ed', 'Team Charlie'),
  (1, 'ed.delta@example.org', 'ED Delta', 'ed', 'Team Delta'),
  (1, 'ed.echo@example.org', 'ED Echo', 'ed', 'Team Echo'),
  (1, 'ed.foxtrot@example.org', 'ED Foxtrot', 'ed', 'Team Foxtrot'),
  (1, 'bravo1@example.org', 'Bravo One', 'member', 'Team Bravo'),
  (1, 'bravo2@example.org', 'Bravo Two', 'member', 'Team Bravo')
) v(ord, c1, c2, c3, c4)
UNION ALL
SELECT 2, 'alpha' || g || '@example.org', 'Alpha ' || g, 'member', 'Team Alpha' FROM generate_series(1, 14) g;

CREATE TEMP TABLE fixture_json AS
SELECT jsonb_agg(jsonb_build_array(n, c1, c2, c3, c4) ORDER BY n) AS rows
FROM (SELECT row_number() OVER (ORDER BY ord, c1) AS n, c1, c2, c3, c4 FROM fixture_rows) x;

SELECT pg_temp.check(
  (SELECT message FROM app.seed_users(
     ARRAY['Team Alpha','Team Bravo','Team Charlie','Team Delta','Team Echo','Team Foxtrot'],
     (SELECT rows FROM fixture_json), true, 6, 'seed-script:test')) LIKE 'DRY RUN OK%',
  'seed dry run passes');
SELECT pg_temp.check(NOT EXISTS (SELECT 1 FROM public.users), 'dry run writes nothing');
SELECT pg_temp.check(
  (SELECT count(*) FROM app.seed_users(ARRAY['Team Alpha'], (SELECT rows FROM fixture_json), false, 6, 'x')) > 0
  AND NOT EXISTS (SELECT 1 FROM public.users) AND NOT EXISTS (SELECT 1 FROM public.teams),
  'seed with errors writes nothing (all-or-nothing)');
SELECT pg_temp.check(
  (SELECT message FROM app.seed_users(
     ARRAY['Team Alpha','Team Bravo','Team Charlie','Team Delta','Team Echo','Team Foxtrot'],
     (SELECT rows FROM fixture_json), false, 6, 'seed-script:test')) = 'OK: created 23 users and 6 teams',
  'seed creates 23 users and 6 teams');
SELECT pg_temp.check((SELECT count(*) FROM public.audit_log WHERE action = 'user.created' AND system_actor = 'seed-script:test') = 23,
  'every seeded user is audited with the seed actor');
SELECT pg_temp.check(
  (SELECT count(*) FROM app.seed_users(NULL, (SELECT rows FROM fixture_json), true, 6, 'x') WHERE message LIKE 'V5:%') = 23,
  'rerun rejects already-registered emails (V5)');

-- ---------------------------------------------------------------------------
\echo '== 3. Users and teams constraints'
-- ---------------------------------------------------------------------------
SELECT pg_temp.nobody('test-fixture');
SELECT pg_temp.expect_error($$INSERT INTO public.users (email, name, role, team_id)
  VALUES ('alpha15@example.org', 'Alpha 15', 'member', (SELECT id FROM public.teams WHERE name = 'Team Alpha'))$$,
  'team_full', '15th member is refused (Q-17)');
SELECT pg_temp.expect_error($$INSERT INTO public.users (email, name, role) VALUES ('admin2@example.org', 'Admin 2', 'admin')$$,
  '23505', 'a second active Admin is refused (Q-18)');
SELECT pg_temp.expect_error($$INSERT INTO public.users (email, name, role, team_id)
  VALUES ('ed2@example.org', 'ED 2', 'ed', (SELECT id FROM public.teams WHERE name = 'Team Bravo'))$$,
  '23505', 'a second active ED in a team is refused (Q-1)');
SELECT pg_temp.expect_error($$INSERT INTO public.users (email, role, team_id) VALUES ('nobody@example.org', 'admin',
  (SELECT id FROM public.teams WHERE name = 'Team Bravo'))$$, '23514', 'Admin with a team is refused');
SELECT pg_temp.expect_error($$INSERT INTO public.users (email, role) VALUES ('Upper@Example.org', 'member')$$,
  '23514', 'non-normalized email is refused');
SELECT pg_temp.nobody();
SELECT pg_temp.expect_error($$INSERT INTO public.teams (name) VALUES ('Team Golf')$$,
  'attribution_required', 'a change with no user and no system actor is refused (Q-54)');

-- ---------------------------------------------------------------------------
\echo '== 4. Sign-in gate (api.claim_profile)'
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT pg_temp.become('ed.alpha@example.org');
SELECT pg_temp.check((api.claim_profile() ->> 'status') = 'ok', 'seeded user can claim a profile');
SELECT pg_temp.check((api.claim_profile() -> 'profile' ->> 'role') = 'ed', 'profile returns role from users (S-1)');
SELECT pg_temp.check((api.claim_profile() -> 'profile' ->> 'team_name') = 'Team Alpha', 'profile returns team');
SELECT pg_temp.become('stranger@example.org');
SELECT pg_temp.check((api.claim_profile() ->> 'status') = 'access_not_granted', 'unknown Google email is refused');
SELECT pg_temp.become('bravo1@example.org', 'email');
SELECT pg_temp.check((api.claim_profile() ->> 'status') = 'access_not_granted', 'non-Google provider cannot claim a seeded email');
RESET ROLE;
SELECT pg_temp.check((SELECT auth_user_id FROM public.users WHERE email = 'ed.alpha@example.org') = md5('ed.alpha@example.org')::uuid,
  'first sign-in links auth_user_id');
SELECT pg_temp.check(EXISTS (SELECT 1 FROM public.audit_log WHERE action = 'user.linked'
  AND actor_id = pg_temp.uid('ed.alpha@example.org')), 'link is audited with the user as actor');
SELECT pg_temp.check((SELECT count(*) FROM public.audit_log WHERE action = 'auth.login_denied') = 2,
  'denied sign-ins are audited (Q-35)');
SELECT pg_temp.check((SELECT name FROM public.users WHERE email = 'ed.alpha@example.org') = 'ED Alpha',
  'seeded name is not overwritten by the Google name');

-- Link every remaining fixture user.
DO $$
DECLARE e text;
BEGIN
  FOR e IN SELECT email FROM public.users WHERE auth_user_id IS NULL LOOP
    PERFORM pg_temp.become(e);
    IF api.claim_profile() ->> 'status' <> 'ok' THEN RAISE EXCEPTION 'FAIL linking %', e; END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
\echo '== 5. Contact fixtures and owner rules'
-- ---------------------------------------------------------------------------
SELECT pg_temp.nobody('test-fixture');
INSERT INTO public.contacts (owner_id, created_by, hr_name, company, phone, email) VALUES
  (pg_temp.uid('alpha1@example.org'), pg_temp.uid('alpha1@example.org'), 'HR A1', 'Acme', '9000000001', 'hr.a1@acme.test'),
  (pg_temp.uid('alpha2@example.org'), pg_temp.uid('alpha2@example.org'), 'HR A2', 'Acme', '9000000002', NULL),
  (pg_temp.uid('ed.alpha@example.org'), pg_temp.uid('ed.alpha@example.org'), 'HR EA', 'Beta', '9000000003', NULL),
  (pg_temp.uid('bravo1@example.org'), pg_temp.uid('bravo1@example.org'), 'HR B1', 'Gamma', '9000000004', NULL);
SELECT pg_temp.check((SELECT count(*) FROM public.contact_history WHERE event_type = 'created' AND system_actor = 'test-fixture') = 4,
  'created events written with the system actor');
SELECT pg_temp.expect_error($$INSERT INTO public.contacts (owner_id, created_by, hr_name, company, phone)
  VALUES (pg_temp.uid('admin@example.org'), pg_temp.uid('admin@example.org'), 'X', 'Y', '9000000099')$$,
  'invalid_owner', 'the Admin cannot own contacts');
SELECT pg_temp.expect_error($$INSERT INTO public.contacts (owner_id, created_by, hr_name, company, phone)
  VALUES (pg_temp.uid('bravo2@example.org'), pg_temp.uid('bravo2@example.org'), 'X', 'Y', '+91 90000-00001')$$,
  '23505', 'same phone in another format is a duplicate (Q-44)');
SELECT pg_temp.expect_error($$INSERT INTO public.contacts (owner_id, created_by, hr_name, company, phone, email)
  VALUES (pg_temp.uid('bravo2@example.org'), pg_temp.uid('bravo2@example.org'), 'X', 'Y', '9000000098', ' HR.A1@ACME.test ')$$,
  '23505', 'same email in another case is a duplicate (Q-9)');
SELECT pg_temp.expect_error($$INSERT INTO public.contacts (owner_id, created_by, hr_name, company, phone)
  VALUES (pg_temp.uid('bravo2@example.org'), pg_temp.uid('bravo2@example.org'), 'X', 'Y', '12345')$$,
  '23514', 'unparseable phone is refused');
SELECT pg_temp.expect_error($$INSERT INTO public.contacts (owner_id, created_by, hr_name, company, phone, email)
  VALUES (pg_temp.uid('bravo2@example.org'), pg_temp.uid('bravo2@example.org'), 'X', 'Y', '9000000097', '')$$,
  '23514', 'blank email string is refused');

-- ---------------------------------------------------------------------------
\echo '== 6. Visibility (RLS) per role'
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT pg_temp.become('alpha1@example.org');
SELECT pg_temp.check((SELECT count(*) FROM public.contacts) = 1, 'Member sees only own contacts');
SELECT pg_temp.check(NOT EXISTS (SELECT 1 FROM public.contacts WHERE id = pg_temp.cid('9000000002')),
  'Member cannot open a teammate''s contact by id');
SELECT pg_temp.check((SELECT count(*) FROM public.contacts_view) = 1
  AND (SELECT ed_name FROM public.contacts_view) = 'ED Alpha'
  AND (SELECT team_name FROM public.contacts_view) = 'Team Alpha', 'Member view shows own team and ED');
SELECT pg_temp.check((SELECT count(*) FROM public.users) = 2, 'Member sees own row and own ED only');
SELECT pg_temp.check((SELECT count(*) FROM public.teams) = 1, 'Member sees own team only');
SELECT pg_temp.check((SELECT count(*) FROM public.audit_log) = 0, 'Member cannot read the audit log');
SELECT pg_temp.check((SELECT count(DISTINCT contact_id) FROM public.contact_history) = 1, 'Member sees history of own contacts only');
SELECT pg_temp.check((SELECT count(*) FROM public.contact_status_counts) = 1, 'counts view is scoped (security_invoker)');
SELECT pg_temp.check((SELECT count(*) FROM public.contact_statuses) = 10, 'active user reads statuses');

SELECT pg_temp.become('ed.alpha@example.org');
SELECT pg_temp.check((SELECT count(*) FROM public.contacts) = 3, 'ED sees own + own team contacts');
SELECT pg_temp.check(NOT EXISTS (SELECT 1 FROM public.contacts WHERE id = pg_temp.cid('9000000004')),
  'ED cannot see another team''s contact');
SELECT pg_temp.check((SELECT count(*) FROM public.users) = 15, 'ED sees all users of own team');

SELECT pg_temp.become('admin@example.org');
SELECT pg_temp.check((SELECT count(*) FROM public.contacts) = 4, 'Admin sees all contacts');
SELECT pg_temp.check((SELECT count(*) FROM public.users) = 23, 'Admin sees all users');
SELECT pg_temp.check((SELECT count(*) FROM public.audit_log) > 0, 'Admin reads the audit log');

SELECT pg_temp.become('stranger@example.org');
SELECT pg_temp.check((SELECT count(*) FROM public.contacts) = 0 AND (SELECT count(*) FROM public.contact_statuses) = 0,
  'a token without an HRDB user sees nothing');
RESET ROLE;

-- ---------------------------------------------------------------------------
\echo '== 7. Direct client writes are refused (K1)'
-- ---------------------------------------------------------------------------
SET LOCAL ROLE authenticated;
SELECT pg_temp.become('admin@example.org');
SELECT pg_temp.expect_error($$UPDATE public.contacts SET hr_name = 'x'$$, '42501', 'no direct UPDATE on contacts, even for Admin');
SELECT pg_temp.expect_error($$INSERT INTO public.contacts (owner_id, created_by, hr_name, company, phone)
  VALUES (pg_temp.uid('alpha1@example.org'), pg_temp.uid('admin@example.org'), 'X', 'Y', '9000000050')$$,
  '42501', 'no direct INSERT on contacts');
SELECT pg_temp.expect_error($$UPDATE public.users SET role = 'admin'$$, '42501', 'no direct UPDATE on users');
SELECT pg_temp.expect_error($$INSERT INTO public.contact_history (contact_id, event_type, note, changed_by)
  VALUES (pg_temp.cid('9000000001'), 'note_added', 'x', pg_temp.uid('admin@example.org'))$$, '42501', 'no direct INSERT on history');
SELECT pg_temp.expect_error($$DELETE FROM public.audit_log$$, '42501', 'no DELETE on audit log');
SELECT pg_temp.become('alpha1@example.org');
SELECT pg_temp.expect_error($$INSERT INTO public.hr_pitch_sections (section_title, body, display_order) VALUES ('t', 'b', 1)$$,
  '42501', 'Member cannot write the HR Pitch');
SELECT pg_temp.become('ed.alpha@example.org');
SELECT pg_temp.check(pg_temp.affected($$UPDATE public.teams SET name = 'Renamed'$$) = 0, 'ED cannot rename teams (0 rows)');
SELECT pg_temp.become('admin@example.org');
SELECT pg_temp.check(pg_temp.affected($$INSERT INTO public.hr_pitch_sections (section_title, body, display_order)
  VALUES ('Opening', 'Hello {{caller_name}}', 1)$$) = 1, 'Admin writes the HR Pitch');
SELECT pg_temp.check(pg_temp.affected($$UPDATE public.teams SET name = 'Team Alpha Prime' WHERE name = 'Team Alpha'$$) = 1,
  'Admin renames a team');
RESET ROLE;
SELECT pg_temp.check(EXISTS (SELECT 1 FROM public.audit_log WHERE action = 'pitch.section_created')
  AND EXISTS (SELECT 1 FROM public.audit_log WHERE action = 'team.renamed' AND actor_id = pg_temp.uid('admin@example.org')),
  'pitch and team changes are audited');

-- ---------------------------------------------------------------------------
\echo '== 8. Contact guard rules (the path api.* functions will use)'
-- ---------------------------------------------------------------------------
SELECT pg_temp.nobody();
SELECT pg_temp.become('alpha1@example.org');
SELECT pg_temp.expect_error($$UPDATE public.contacts SET owner_id = pg_temp.uid('alpha2@example.org') WHERE id = pg_temp.cid('9000000001')$$,
  'reassign_not_allowed', 'owner cannot change outside reassign');
SELECT pg_temp.expect_error($$UPDATE public.contacts SET status = 'blacklisted' WHERE id = pg_temp.cid('9000000001')$$,
  'admin_only_status', 'Member cannot blacklist (Q-3)');
SELECT pg_temp.expect_error($$UPDATE public.contacts SET deleted_at = now(), deleted_by = pg_temp.uid('alpha1@example.org'),
  delete_reason = 'x' WHERE id = pg_temp.cid('9000000001')$$, 'out_of_scope', 'Member cannot delete');
SELECT pg_temp.expect_error($$UPDATE public.contacts SET hr_name = 'x' WHERE id = pg_temp.cid('9000000004')$$,
  'not_found', 'Member cannot change another team''s contact');
SELECT pg_temp.expect_error($$UPDATE public.contacts SET created_by = pg_temp.uid('alpha2@example.org') WHERE id = pg_temp.cid('9000000001')$$,
  'immutable_field', 'created_by is immutable');

SELECT FROM set_config('hrdb.note', 'asked to email the brochure', true);
UPDATE public.contacts SET status = 'email_sent' WHERE id = pg_temp.cid('9000000001');
SELECT FROM set_config('hrdb.note', '', true);
UPDATE public.contacts SET phone = '+91 90000 00011' WHERE id = pg_temp.cid('9000000001');
SELECT pg_temp.check(EXISTS (SELECT 1 FROM public.contact_history WHERE event_type = 'status_changed'
  AND old_status = 'not_contacted' AND new_status = 'email_sent' AND note = 'asked to email the brochure'
  AND changed_by = pg_temp.uid('alpha1@example.org')), 'status change writes history with note and actor');
SELECT pg_temp.check(EXISTS (SELECT 1 FROM public.contact_history WHERE event_type = 'details_updated'
  AND changed_fields -> 'phone' ->> 'old' = '9000000001'), 'detail edit records old and new values (Q-34)');
SELECT pg_temp.check((SELECT version FROM public.contacts WHERE id = pg_temp.cid('+91 90000 00011')) = 3, 'version increments on each update');

-- Follow-up auto-clear (Q-11)
UPDATE public.contacts SET status = 'call_postponed', follow_up_date = current_date + 2 WHERE id = pg_temp.cid('+91 90000 00011');
UPDATE public.contacts SET status = 'awaiting_response' WHERE id = pg_temp.cid('+91 90000 00011');
SELECT pg_temp.check((SELECT follow_up_date FROM public.contacts WHERE id = pg_temp.cid('+91 90000 00011')) IS NULL,
  'leaving Call postponed clears the follow-up date');

-- Reassignment with transfer and team snapshot (Q-49)
SELECT pg_temp.become('admin@example.org');
INSERT INTO public.transfers (transfer_type, is_cross_team, from_owner_id, to_owner_id, initiated_by, reason,
                              contacts_requested, contacts_moved)
VALUES ('reassign', true, pg_temp.uid('alpha2@example.org'), pg_temp.uid('bravo1@example.org'),
        pg_temp.uid('admin@example.org'), 'test move', 1, 1);
SELECT FROM set_config('hrdb.transfer_id', (SELECT id::text FROM public.transfers LIMIT 1), true);
SELECT FROM set_config('hrdb.reassign_ok', 'on', true);
UPDATE public.contacts SET owner_id = pg_temp.uid('bravo1@example.org') WHERE id = pg_temp.cid('9000000002');
SELECT FROM set_config('hrdb.reassign_ok', '', true);
SELECT FROM set_config('hrdb.transfer_id', '', true);
SELECT pg_temp.check(EXISTS (SELECT 1 FROM public.contact_history h
  JOIN public.teams ft ON ft.id = h.from_team_id JOIN public.teams tt ON tt.id = h.to_team_id
  WHERE h.event_type = 'reassigned' AND ft.name = 'Team Alpha Prime' AND tt.name = 'Team Bravo'),
  'reassignment records both teams at the time of the move');

-- Admin blacklists; nobody can delete a blacklisted contact (Q-4)
UPDATE public.contacts SET status = 'blacklisted' WHERE id = pg_temp.cid('+91 90000 00011');
SELECT pg_temp.become('ed.alpha@example.org');
SELECT pg_temp.expect_error($$UPDATE public.contacts SET deleted_at = now(), deleted_by = pg_temp.uid('ed.alpha@example.org'),
  delete_reason = 'x' WHERE id = pg_temp.cid('+91 90000 00011')$$, 'blacklisted_cannot_be_deleted', 'blacklisted contact cannot be deleted');
SELECT pg_temp.expect_error($$UPDATE public.contacts SET status = 'not_contacted' WHERE id = pg_temp.cid('+91 90000 00011')$$,
  'admin_only_status', 'ED cannot clear Blacklisted');

-- ED soft-deletes with a reason; the phone becomes free (Q-5, Q-50)
SELECT pg_temp.expect_error($$UPDATE public.contacts SET deleted_at = now(), deleted_by = pg_temp.uid('ed.alpha@example.org')
  WHERE id = pg_temp.cid('9000000003')$$, '23514', 'deleting without a reason is refused (Q-50)');
UPDATE public.contacts SET deleted_at = now(), deleted_by = pg_temp.uid('ed.alpha@example.org'), delete_reason = 'wrong company'
WHERE id = pg_temp.cid('9000000003');
SET LOCAL ROLE authenticated;
SELECT pg_temp.check((SELECT count(*) FROM public.contacts) = 1, 'deleted contact disappears for the ED');
RESET ROLE;
SELECT pg_temp.expect_error($$UPDATE public.contacts SET deleted_at = NULL, deleted_by = NULL, delete_reason = NULL
  WHERE id = pg_temp.cid('9000000003')$$, 'out_of_scope', 'ED cannot restore (Admin only, Q-5)');
SELECT pg_temp.nobody('test-fixture');
INSERT INTO public.contacts (owner_id, created_by, hr_name, company, phone)
VALUES (pg_temp.uid('alpha3@example.org'), pg_temp.uid('alpha3@example.org'), 'HR again', 'Beta', '09000000003');
SELECT pg_temp.check(EXISTS (SELECT 1 FROM public.contact_history WHERE event_type = 'deleted' AND note = 'wrong company'),
  'delete event keeps the reason; phone is free for a new contact');

-- ---------------------------------------------------------------------------
\echo '== 9. Append-only history and audit'
-- ---------------------------------------------------------------------------
SELECT pg_temp.expect_error($$UPDATE public.contact_history SET note = 'x'$$, 'append_only', 'history rows cannot be edited (even by the owner)');
SELECT pg_temp.expect_error($$DELETE FROM public.audit_log$$, 'append_only', 'audit rows cannot be deleted');
SELECT pg_temp.expect_error($$TRUNCATE public.contact_history$$, 'append_only', 'history cannot be truncated');
SELECT pg_temp.expect_error($$UPDATE public.transfers SET reason = 'x'$$, 'append_only', 'transfers cannot be edited');

-- ---------------------------------------------------------------------------
\echo '== 10. Deactivation, role changes, Admin and sign-in link rules'
-- ---------------------------------------------------------------------------
SELECT pg_temp.nobody('test-fixture');
SELECT pg_temp.expect_error($$UPDATE public.users SET is_active = false WHERE email = 'alpha1@example.org'$$,
  'handover_required', 'cannot deactivate a user who still owns contacts (Q-15)');
UPDATE public.users SET is_active = false WHERE email = 'alpha4@example.org';
SET LOCAL ROLE authenticated;
SELECT pg_temp.become('alpha4@example.org');
SELECT pg_temp.check(app.current_user_id() IS NULL AND (SELECT count(*) FROM public.contact_statuses) = 0,
  'deactivation takes effect on the next request (valid token, no access)');
SELECT pg_temp.check((api.claim_profile() ->> 'status') = 'access_not_granted', 'deactivated user cannot claim a profile');
RESET ROLE;

SELECT pg_temp.nobody('test-fixture');
UPDATE public.users SET role = 'member' WHERE email = 'ed.bravo@example.org';
SET LOCAL ROLE authenticated;
SELECT pg_temp.become('ed.bravo@example.org');
SELECT pg_temp.check(app.current_user_role() = 'member' AND (SELECT count(*) FROM public.contacts) = 0,
  'role change applies on the next request, not at token expiry (S-1)');
RESET ROLE;

SELECT pg_temp.nobody('test-fixture');
SELECT pg_temp.expect_error($$UPDATE public.users SET role = 'admin', team_id = NULL WHERE email = 'alpha1@example.org'$$,
  'handover_required', 'a contact owner cannot become Admin (Q-51)');
SELECT pg_temp.become('admin@example.org');
SELECT pg_temp.expect_error($$UPDATE public.users SET is_active = false WHERE email = 'admin@example.org'$$,
  'last_admin', 'the only Admin cannot be deactivated by an app user');
SELECT pg_temp.expect_error($$UPDATE public.users SET auth_user_id = NULL WHERE email = 'alpha2@example.org'$$,
  'immutable_field', 'an app user cannot clear a sign-in link');
SELECT pg_temp.expect_error($$UPDATE public.users SET email = 'new@example.org' WHERE email = 'alpha2@example.org'$$,
  'immutable_field', 'email is fixed after first sign-in (Q-37)');
SELECT pg_temp.nobody('maintenance:test:restore drill');
SELECT pg_temp.expect_error($$UPDATE public.users SET auth_user_id = NULL WHERE email = 'alpha2@example.org'$$,
  'immutable_field', 'maintenance cannot unlink without hrdb.relink_ok');
SELECT FROM set_config('hrdb.relink_ok', 'on', true);
SELECT pg_temp.expect_error($$UPDATE public.users SET auth_user_id = gen_random_uuid() WHERE email = 'alpha2@example.org'$$,
  'immutable_field', 'maintenance can never re-point a link');
UPDATE public.users SET auth_user_id = NULL WHERE email = 'alpha2@example.org';
SELECT FROM set_config('hrdb.relink_ok', '', true);
SELECT pg_temp.check(EXISTS (SELECT 1 FROM public.audit_log WHERE action = 'user.unlinked'
  AND system_actor = 'maintenance:test:restore drill'), 'maintenance unlink is allowed and audited (Q-59)');
SELECT pg_temp.become('alpha2@example.org');
SELECT pg_temp.check((api.claim_profile() ->> 'status') = 'ok', 'unlinked user relinks at next sign-in');

-- ---------------------------------------------------------------------------
\echo '== 11. Upload state machine (K4)'
-- ---------------------------------------------------------------------------
SELECT pg_temp.nobody('test-fixture');
INSERT INTO public.uploads (idempotency_key, uploaded_by, target_owner_id, source_type, file_name)
VALUES (gen_random_uuid(), pg_temp.uid('alpha1@example.org'), pg_temp.uid('alpha1@example.org'), 'csv', 'list.csv');
SELECT pg_temp.expect_error($$UPDATE public.uploads SET state = 'committed', committed_at = now()$$,
  'invalid_transition', 'staging cannot jump to committed');
UPDATE public.uploads SET state = 'cancelled', cancelled_by = pg_temp.uid('alpha1@example.org');
SELECT pg_temp.expect_error($$UPDATE public.uploads SET state = 'staging', cancelled_by = NULL$$,
  'upload_closed', 'a cancelled upload is frozen');

\echo ''
\echo 'ALL PHASE 0 TESTS PASSED (changes rolled back)'
ROLLBACK;
