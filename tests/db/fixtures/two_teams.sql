-- HRDB test fixtures: two teams, EDs, members, an admin, inactive users, contacts, history, uploads, pitch.
-- Include from a test that is already inside BEGIN ... ROLLBACK, connected as postgres:
--   \ir fixtures/two_teams.sql
-- Labels start with 'T:' and ids with 'aaaaaaaa-', so leftovers are easy to detect.
--
-- users  (ids ...0001-0023)        teams (0031 A, 0032 B)
--   T:admin      admin  active      T:ed_a     ed     A active (team A's ED)
--   T:admin_off  admin  inactive    T:m_a1     member A active
--   T:ed_b       ed     B active    T:m_a2     member A active
--   T:m_b1       member B active    T:m_a_off  member A inactive
--   T:m_b2       member B active    T:ed_a_off ed     A inactive (former ED, not assigned)
--
-- uploads (0071-0079): uploader -> recipient
--   T:up_a1 ed_a->m_a1   T:up_a2 ed_a->m_a2   T:up_b1 ed_b->m_b1   T:up_admin_b2 admin->m_b2
--   T:up_a_null ed_a->NULL        T:up_b_null ed_b->NULL         T:up_admin_null admin->NULL
--   T:up_aoff_null ed_a_off->NULL (former ED of team A)
--   T:up_a_to_b1 ed_a->m_b1 (recipient now in team B: the record belongs to team B)

DO $$
BEGIN
  IF current_user <> 'postgres' THEN RAISE EXCEPTION 'fixtures must be inserted as postgres, not %', current_user; END IF;
  IF statement_timestamp() = transaction_timestamp() THEN
    RAISE EXCEPTION 'fixtures must be loaded inside BEGIN ... ROLLBACK';
  END IF;
  IF EXISTS (SELECT 1 FROM public.users WHERE id::text LIKE 'aaaaaaaa-%' OR name LIKE 'T:%') THEN
    RAISE EXCEPTION 'fixture rows already exist; refusing to run';
  END IF;
END $$;

-- EDs first without a team (teams.ed_id needs an active ED; users.team_id needs the team).
INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000011', 'T:ed_a', 't-ed-a@svce.ac.in', 'ed', NULL, true),
  ('aaaaaaaa-0000-4000-8000-000000000021', 'T:ed_b', 't-ed-b@svce.ac.in', 'ed', NULL, true);
INSERT INTO public.teams (id, name, ed_id) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000031', 'T:team_a', 'aaaaaaaa-0000-4000-8000-000000000011'),
  ('aaaaaaaa-0000-4000-8000-000000000032', 'T:team_b', 'aaaaaaaa-0000-4000-8000-000000000021');
UPDATE public.users SET team_id = 'aaaaaaaa-0000-4000-8000-000000000031' WHERE id = 'aaaaaaaa-0000-4000-8000-000000000011';
UPDATE public.users SET team_id = 'aaaaaaaa-0000-4000-8000-000000000032' WHERE id = 'aaaaaaaa-0000-4000-8000-000000000021';

INSERT INTO public.users (id, name, email, role, team_id, is_active) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000001', 'T:admin',     't-admin@svce.ac.in',     'admin',  NULL, true),
  ('aaaaaaaa-0000-4000-8000-000000000002', 'T:admin_off', 't-admin-off@svce.ac.in', 'admin',  NULL, false),
  ('aaaaaaaa-0000-4000-8000-000000000012', 'T:m_a1',      't-m-a1@svce.ac.in',      'member', 'aaaaaaaa-0000-4000-8000-000000000031', true),
  ('aaaaaaaa-0000-4000-8000-000000000013', 'T:m_a2',      't-m-a2@svce.ac.in',      'member', 'aaaaaaaa-0000-4000-8000-000000000031', true),
  ('aaaaaaaa-0000-4000-8000-000000000014', 'T:m_a_off',   't-m-a-off@svce.ac.in',   'member', 'aaaaaaaa-0000-4000-8000-000000000031', false),
  ('aaaaaaaa-0000-4000-8000-000000000015', 'T:ed_a_off',  't-ed-a-off@svce.ac.in',  'ed',     'aaaaaaaa-0000-4000-8000-000000000031', false),
  ('aaaaaaaa-0000-4000-8000-000000000022', 'T:m_b1',      't-m-b1@svce.ac.in',      'member', 'aaaaaaaa-0000-4000-8000-000000000032', true),
  ('aaaaaaaa-0000-4000-8000-000000000023', 'T:m_b2',      't-m-b2@svce.ac.in',      'member', 'aaaaaaaa-0000-4000-8000-000000000032', true);

INSERT INTO public.contacts (id, owner_id, created_by, hr_name, company, phone, email, interview_mode) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000041', 'aaaaaaaa-0000-4000-8000-000000000012', 'aaaaaaaa-0000-4000-8000-000000000012', 'T:c_a1_x', 'T Co 1', '+91 90000 00041', 't-41@example.test', 'Online'),
  ('aaaaaaaa-0000-4000-8000-000000000042', 'aaaaaaaa-0000-4000-8000-000000000012', 'aaaaaaaa-0000-4000-8000-000000000011', 'T:c_a1_y', 'T Co 2', '+91 90000 00042', 't-42@example.test', 'Offline'),
  ('aaaaaaaa-0000-4000-8000-000000000043', 'aaaaaaaa-0000-4000-8000-000000000013', 'aaaaaaaa-0000-4000-8000-000000000013', 'T:c_a2',   'T Co 3', '+91 90000 00043', 't-43@example.test', 'Online'),
  ('aaaaaaaa-0000-4000-8000-000000000044', 'aaaaaaaa-0000-4000-8000-000000000011', 'aaaaaaaa-0000-4000-8000-000000000011', 'T:c_eda',  'T Co 4', '+91 90000 00044', NULL,                'Online'),
  ('aaaaaaaa-0000-4000-8000-000000000045', 'aaaaaaaa-0000-4000-8000-000000000014', 'aaaaaaaa-0000-4000-8000-000000000014', 'T:c_aoff', 'T Co 5', '+91 90000 00045', 't-45@example.test', 'Online'),
  ('aaaaaaaa-0000-4000-8000-000000000051', 'aaaaaaaa-0000-4000-8000-000000000022', 'aaaaaaaa-0000-4000-8000-000000000022', 'T:c_b1',   'T Co 6', '+91 90000 00051', 't-51@example.test', 'Online'),
  ('aaaaaaaa-0000-4000-8000-000000000052', 'aaaaaaaa-0000-4000-8000-000000000023', 'aaaaaaaa-0000-4000-8000-000000000021', 'T:c_b2',   'T Co 7', '+91 90000 00052', 't-52@example.test', 'Offline'),
  ('aaaaaaaa-0000-4000-8000-000000000053', 'aaaaaaaa-0000-4000-8000-000000000021', 'aaaaaaaa-0000-4000-8000-000000000021', 'T:c_edb',  'T Co 8', '+91 90000 00053', NULL,                'Online');

INSERT INTO public.status_history (id, contact_id, old_status, new_status, note, changed_by) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000061', 'aaaaaaaa-0000-4000-8000-000000000041', 'Not contacted', 'Email sent',        'T:h_a1',   'aaaaaaaa-0000-4000-8000-000000000012'),
  ('aaaaaaaa-0000-4000-8000-000000000062', 'aaaaaaaa-0000-4000-8000-000000000043', 'Not contacted', 'Awaiting response', 'T:h_a2',   'aaaaaaaa-0000-4000-8000-000000000013'),
  ('aaaaaaaa-0000-4000-8000-000000000063', 'aaaaaaaa-0000-4000-8000-000000000045', 'Not contacted', 'Wrong number',      'T:h_aoff', 'aaaaaaaa-0000-4000-8000-000000000014'),
  ('aaaaaaaa-0000-4000-8000-000000000064', 'aaaaaaaa-0000-4000-8000-000000000051', 'Not contacted', 'Accepted invite',   'T:h_b1',   'aaaaaaaa-0000-4000-8000-000000000022');

INSERT INTO public.uploads (id, uploaded_by, for_member_id, file_name, rows_total, rows_added, rows_skipped) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000071', 'aaaaaaaa-0000-4000-8000-000000000011', 'aaaaaaaa-0000-4000-8000-000000000012', 'T:up_a1',        10, 8, 2),
  ('aaaaaaaa-0000-4000-8000-000000000072', 'aaaaaaaa-0000-4000-8000-000000000011', 'aaaaaaaa-0000-4000-8000-000000000013', 'T:up_a2',         5, 5, 0),
  ('aaaaaaaa-0000-4000-8000-000000000073', 'aaaaaaaa-0000-4000-8000-000000000021', 'aaaaaaaa-0000-4000-8000-000000000022', 'T:up_b1',         4, 3, 1),
  ('aaaaaaaa-0000-4000-8000-000000000074', 'aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000023', 'T:up_admin_b2',   3, 3, 0),
  ('aaaaaaaa-0000-4000-8000-000000000075', 'aaaaaaaa-0000-4000-8000-000000000011', NULL,                                   'T:up_a_null',     2, 0, 2),
  ('aaaaaaaa-0000-4000-8000-000000000076', 'aaaaaaaa-0000-4000-8000-000000000021', NULL,                                   'T:up_b_null',     2, 0, 2),
  ('aaaaaaaa-0000-4000-8000-000000000077', 'aaaaaaaa-0000-4000-8000-000000000001', NULL,                                   'T:up_admin_null', 1, 0, 1),
  ('aaaaaaaa-0000-4000-8000-000000000078', 'aaaaaaaa-0000-4000-8000-000000000015', NULL,                                   'T:up_aoff_null',  1, 0, 1),
  ('aaaaaaaa-0000-4000-8000-000000000079', 'aaaaaaaa-0000-4000-8000-000000000011', 'aaaaaaaa-0000-4000-8000-000000000022', 'T:up_a_to_b1',    6, 6, 0);

INSERT INTO public.hr_pitch (id, section_title, body, display_order, updated_by) VALUES
  ('aaaaaaaa-0000-4000-8000-000000000081', 'T:p_1', 'Test pitch section one', 1, 'aaaaaaaa-0000-4000-8000-000000000001'),
  ('aaaaaaaa-0000-4000-8000-000000000082', 'T:p_2', 'Test pitch section two', 2, 'aaaaaaaa-0000-4000-8000-000000000011');
