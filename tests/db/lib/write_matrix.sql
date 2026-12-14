-- HRDB write-permission matrix for migration 0004: 98 writes by member, ED, admin, inactive and
-- anonymous actors against fixtures/two_teams.sql. Each write is undone right after it runs.
-- Must run as hrdb_app (SET LOCAL ROLE hrdb_app, or a real hrdb_app login) after lib/write_helpers.sql.
-- With migration 0005 present (detected by its comment on contacts_write_guard) three rows change:
-- CI5 and CU25 (an ED can no longer own contacts) and CI8 (a member may create for themselves).
-- With migration 0012 (M-1, hr_pitch write policies without 'ed') HP1, HP3 and HP13 change: EDs can no
-- longer add, edit or delete pitch sections (HP11 and HP12 show admins still can).
-- With migration 0013 (Q-15, detected by its trigger function) US12 changes: m_a2 owns c_a2, so
-- deactivating them is refused (HRD10).

-- The write matrix: (label, actor, statement, RETURNING expression or NULL, expected).
DO $matrix$
DECLARE
  r record; got text; want text; lbl text; ret text; expected text;
  v0005 constant boolean := coalesce(obj_description('public.contacts_write_guard()'::regprocedure, 'pg_proc'), '')
                            LIKE 'HRDB migration 0005:%';
  v0012 constant boolean := EXISTS (SELECT 1 FROM pg_catalog.pg_policies WHERE schemaname = 'public' AND tablename = 'hr_pitch'
                                       AND policyname = 'hr_pitch_delete_policy' AND qual NOT LIKE '%''ed''::%');
  v0013 constant boolean := pg_catalog.to_regprocedure('public.users_deactivate_owns_no_contacts()') IS NOT NULL;
BEGIN
  FOR r IN SELECT * FROM (VALUES
  -- contacts: INSERT -------------------------------------------------------------------------------
  ('CI1 admin creates a contact for a team B member; created_by stamped', 'admin', $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_b1}, 'T:n', 'T Co', '8000000001')$q$, 'created_by', 'rows=1 val=<admin>'),
  ('CI2 admin cannot assign to an inactive member', 'admin', $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_a_off}, 'T:n', 'T Co', '8000000001')$q$, NULL, '42501'),
  ('CI3 admin cannot make an admin the owner', 'admin', $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({admin}, 'T:n', 'T Co', '8000000001')$q$, NULL, '42501'),
  ('CI4 ED creates a contact for a member of their team', 'ed_a', $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_a1}, 'T:n', 'T Co', '8000000001')$q$, 'created_by', 'rows=1 val=<ed_a>'),
  ('CI5 ED creates a contact for themselves', 'ed_a', $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({ed_a}, 'T:n', 'T Co', '8000000001')$q$, NULL, 'rows=1'),
  ('CI6 ED cannot create for another team''s member', 'ed_a', $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_b1}, 'T:n', 'T Co', '8000000001')$q$, NULL, '42501'),
  ('CI7 ED cannot create for an inactive team member', 'ed_a', $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_a_off}, 'T:n', 'T Co', '8000000001')$q$, NULL, '42501'),
  ('CI8 member cannot create contacts', 'm_a1', $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_a1}, 'T:n', 'T Co', '8000000001')$q$, NULL, '42501'),
  ('CI9 created_by cannot be supplied (forged attribution)', 'ed_a', $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone, created_by) VALUES ({m_a1}, 'T:n', 'T Co', '8000000001', {m_a2})$q$, NULL, '42501'),
  ('CI10 inactive admin cannot write', 'admin_off', $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_b1}, 'T:n', 'T Co', '8000000001')$q$, NULL, '42501'),
  ('CI11 no identity cannot write', NULL, $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_b1}, 'T:n', 'T Co', '8000000001')$q$, NULL, '42501'),
  ('CI12 id cannot be supplied', 'ed_a', $q$INSERT INTO public.contacts (id, owner_id, hr_name, company, phone) VALUES (gen_random_uuid(), {m_a1}, 'T:n', 'T Co', '8000000001')$q$, NULL, '42501'),
  ('CI13 duplicate phone (any team) is refused by the existing unique index', 'ed_a', $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_a1}, 'T:n', 'T Co', '9000000051')$q$, NULL, '23505'),
  ('CI14 inactive ED cannot write', 'ed_a_off', $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_a1}, 'T:n', 'T Co', '8000000001')$q$, NULL, '42501'),
  ('CI15 ED B cannot create for team A', 'ed_b', $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES ({m_a1}, 'T:n', 'T Co', '8000000001')$q$, NULL, '42501'),
  ('CI16 created_at cannot be supplied', 'admin', $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone, created_at) VALUES ({m_b1}, 'T:n', 'T Co', '8000000001', now() - interval '1 year')$q$, NULL, '42501'),
  -- contacts: UPDATE -------------------------------------------------------------------------------
  ('CU1 member updates their own contact', 'm_a1', $q$UPDATE public.contacts SET notes = 'x' WHERE id = {c_a1}$q$, NULL, 'rows=1'),
  ('CU2 member cannot update a colleague''s contact', 'm_a1', $q$UPDATE public.contacts SET notes = 'x' WHERE id = {c_a2}$q$, NULL, 'rows=0'),
  ('CU3 member updates the status of their own contact', 'm_a1', $q$UPDATE public.contacts SET status = 'Email sent' WHERE id = {c_a1y}$q$, NULL, 'rows=1'),
  ('CU4 member cannot reassign their own contact', 'm_a1', $q$UPDATE public.contacts SET owner_id = {m_a2} WHERE id = {c_a1}$q$, NULL, '42501'),
  ('CU5 member cannot update another team''s contact', 'm_a1', $q$UPDATE public.contacts SET notes = 'x' WHERE id = {c_b1}$q$, NULL, 'rows=0'),
  ('CU6 member cannot change created_by', 'm_a1', $q$UPDATE public.contacts SET created_by = {admin} WHERE id = {c_a1}$q$, NULL, '42501'),
  ('CU7 ED updates a team member''s contact', 'ed_a', $q$UPDATE public.contacts SET notes = 'x' WHERE id = {c_a2}$q$, NULL, 'rows=1'),
  ('CU8 ED updates a contact of an inactive team member', 'ed_a', $q$UPDATE public.contacts SET notes = 'x' WHERE id = {c_aoff}$q$, NULL, 'rows=1'),
  ('CU9 ED reassigns within the team', 'ed_a', $q$UPDATE public.contacts SET owner_id = {m_a1} WHERE id = {c_a2}$q$, NULL, 'rows=1'),
  ('CU10 ED moves an inactive member''s contact to an active member', 'ed_a', $q$UPDATE public.contacts SET owner_id = {m_a2} WHERE id = {c_aoff}$q$, NULL, 'rows=1'),
  ('CU11 ED cannot reassign to another team', 'ed_a', $q$UPDATE public.contacts SET owner_id = {m_b1} WHERE id = {c_a1}$q$, NULL, '42501'),
  ('CU12 ED cannot reassign to an inactive member', 'ed_a', $q$UPDATE public.contacts SET owner_id = {m_a_off} WHERE id = {c_a1}$q$, NULL, '42501'),
  ('CU13 ED cannot update another team''s contact', 'ed_a', $q$UPDATE public.contacts SET notes = 'x' WHERE id = {c_b1}$q$, NULL, 'rows=0'),
  ('CU14 ED B reassigns within team B', 'ed_b', $q$UPDATE public.contacts SET owner_id = {m_b2} WHERE id = {c_b1}$q$, NULL, 'rows=1'),
  ('CU15 admin reassigns across teams', 'admin', $q$UPDATE public.contacts SET owner_id = {m_b1} WHERE id = {c_a1}$q$, NULL, 'rows=1'),
  ('CU16 admin cannot assign to an inactive user', 'admin', $q$UPDATE public.contacts SET owner_id = {ed_a_off} WHERE id = {c_a1}$q$, NULL, '42501'),
  ('CU17 inactive member cannot update their old contact', 'm_a_off', $q$UPDATE public.contacts SET notes = 'x' WHERE id = {c_aoff}$q$, NULL, 'rows=0'),
  ('CU18 updated_at cannot be set', 'm_a1', $q$UPDATE public.contacts SET updated_at = now() - interval '1 year' WHERE id = {c_a1}$q$, NULL, '42501'),
  ('CU19 id cannot be changed', 'ed_a', $q$UPDATE public.contacts SET id = gen_random_uuid() WHERE id = {c_a2}$q$, NULL, '42501'),
  ('CU20 inactive ED cannot update', 'ed_a_off', $q$UPDATE public.contacts SET notes = 'x' WHERE id = {c_a1}$q$, NULL, 'rows=0'),
  ('CU21 no identity cannot update', NULL, $q$UPDATE public.contacts SET notes = 'x' WHERE id = {c_a1}$q$, NULL, 'rows=0'),
  ('CU22 ED bulk update touches only their team (5 contacts)', 'ed_a', $q$UPDATE public.contacts SET notes = 'x'$q$, NULL, 'rows=5'),
  ('CU23 member bulk update touches only their own (2 contacts)', 'm_a1', $q$UPDATE public.contacts SET notes = 'x'$q$, NULL, 'rows=2'),
  ('CU24 admin bulk update touches all (8 contacts)', 'admin', $q$UPDATE public.contacts SET notes = 'x'$q$, NULL, 'rows=8'),
  ('CU25 ED takes a contact themselves', 'ed_a', $q$UPDATE public.contacts SET owner_id = {ed_a} WHERE id = {c_a2}$q$, NULL, 'rows=1'),
  ('CU26 member cannot steal a contact by setting owner to self', 'm_a1', $q$UPDATE public.contacts SET owner_id = {m_a1} WHERE id = {c_a2}$q$, NULL, 'rows=0'),
  ('CD1 admin cannot delete contacts', 'admin', $q$DELETE FROM public.contacts WHERE id = {c_a1}$q$, NULL, '42501'),
  ('CD2 member cannot delete contacts', 'm_a1', $q$DELETE FROM public.contacts WHERE id = {c_a1}$q$, NULL, '42501'),
  -- status_history ---------------------------------------------------------------------------------
  ('SH1 admin cannot insert history directly', 'admin', $q$INSERT INTO public.status_history (contact_id, new_status) VALUES ({c_a1}, 'Email sent')$q$, NULL, '42501'),
  ('SH2 admin cannot update history', 'admin', $q$UPDATE public.status_history SET note = 'x' WHERE id = {h_a1}$q$, NULL, '42501'),
  ('SH3 admin cannot delete history', 'admin', $q$DELETE FROM public.status_history WHERE id = {h_a1}$q$, NULL, '42501'),
  ('SH4 member cannot forge history', 'm_a1', $q$INSERT INTO public.status_history (contact_id, new_status, changed_by) VALUES ({c_a1}, 'Accepted invite', {admin})$q$, NULL, '42501'),
  ('SH5 history cannot be truncated', 'admin', $q$TRUNCATE public.status_history$q$, NULL, '42501'),
  -- uploads ----------------------------------------------------------------------------------------
  ('UP1 ED records an upload for a team member; uploaded_by stamped', 'ed_a', $q$INSERT INTO public.uploads (for_member_id, file_name, rows_total, rows_added, rows_skipped) VALUES ({m_a1}, 'T:u.csv', 3, 2, 1)$q$, 'uploaded_by', 'rows=1 val=<ed_a>'),
  ('UP2 ED cannot upload for another team', 'ed_a', $q$INSERT INTO public.uploads (for_member_id, file_name) VALUES ({m_b1}, 'T:u.csv')$q$, NULL, '42501'),
  ('UP3 an upload must name a member', 'ed_a', $q$INSERT INTO public.uploads (for_member_id, file_name) VALUES (NULL, 'T:u.csv')$q$, NULL, '42501'),
  ('UP4 ED cannot upload for an inactive member', 'ed_a', $q$INSERT INTO public.uploads (for_member_id, file_name) VALUES ({m_a_off}, 'T:u.csv')$q$, NULL, '42501'),
  ('UP5 member cannot upload', 'm_a1', $q$INSERT INTO public.uploads (for_member_id, file_name) VALUES ({m_a1}, 'T:u.csv')$q$, NULL, '42501'),
  ('UP6 admin uploads for any active member', 'admin', $q$INSERT INTO public.uploads (for_member_id, file_name) VALUES ({m_b2}, 'T:u.csv')$q$, 'uploaded_by', 'rows=1 val=<admin>'),
  ('UP7 uploaded_by cannot be supplied', 'ed_a', $q$INSERT INTO public.uploads (for_member_id, file_name, uploaded_by) VALUES ({m_a1}, 'T:u.csv', {admin})$q$, NULL, '42501'),
  ('UP8 uploads cannot be edited', 'ed_a', $q$UPDATE public.uploads SET rows_added = 0 WHERE id = {up_a1}$q$, NULL, '42501'),
  ('UP9 uploads cannot be deleted', 'admin', $q$DELETE FROM public.uploads WHERE id = {up_a1}$q$, NULL, '42501'),
  ('UP10 ED uploads for themselves', 'ed_a', $q$INSERT INTO public.uploads (for_member_id, file_name) VALUES ({ed_a}, 'T:u.csv')$q$, NULL, 'rows=1'),
  ('UP11 ED B cannot upload for team A', 'ed_b', $q$INSERT INTO public.uploads (for_member_id, file_name) VALUES ({m_a1}, 'T:u.csv')$q$, NULL, '42501'),
  ('UP12 created_at cannot be supplied', 'ed_a', $q$INSERT INTO public.uploads (for_member_id, file_name, created_at) VALUES ({m_a1}, 'T:u.csv', now() - interval '1 year')$q$, NULL, '42501'),
  -- hr_pitch ---------------------------------------------------------------------------------------
  ('HP1 ED adds a pitch section; updated_by stamped', 'ed_a', $q$INSERT INTO public.hr_pitch (section_title, body, display_order) VALUES ('T:new', 'b', 3)$q$, 'updated_by', 'rows=1 val=<ed_a>'),
  ('HP2 member cannot add a pitch section', 'm_a1', $q$INSERT INTO public.hr_pitch (section_title, body, display_order) VALUES ('T:new', 'b', 3)$q$, NULL, '42501'),
  ('HP3 ED edits the pitch; updated_by stamped', 'ed_b', $q$UPDATE public.hr_pitch SET body = 'new' WHERE id = {p_1}$q$, 'updated_by', 'rows=1 val=<ed_b>'),
  ('HP4 member cannot edit the pitch', 'm_a1', $q$UPDATE public.hr_pitch SET body = 'new' WHERE id = {p_1}$q$, NULL, 'rows=0'),
  ('HP5 admin deletes a pitch section', 'admin', $q$DELETE FROM public.hr_pitch WHERE id = {p_2}$q$, NULL, 'rows=1'),
  ('HP6 member cannot delete a pitch section', 'm_a1', $q$DELETE FROM public.hr_pitch WHERE id = {p_2}$q$, NULL, 'rows=0'),
  ('HP7 updated_by cannot be supplied on insert', 'ed_a', $q$INSERT INTO public.hr_pitch (section_title, body, updated_by) VALUES ('T:new', 'b', {admin})$q$, NULL, '42501'),
  ('HP8 inactive ED cannot edit the pitch', 'ed_a_off', $q$INSERT INTO public.hr_pitch (section_title, body) VALUES ('T:new', 'b')$q$, NULL, '42501'),
  ('HP9 updated_by cannot be set on update', 'ed_a', $q$UPDATE public.hr_pitch SET updated_by = {admin} WHERE id = {p_1}$q$, NULL, '42501'),
  ('HP10 updated_at cannot be set', 'admin', $q$UPDATE public.hr_pitch SET updated_at = now() WHERE id = {p_1}$q$, NULL, '42501'),
  ('HP11 admin adds a pitch section; updated_by stamped', 'admin', $q$INSERT INTO public.hr_pitch (section_title, body, display_order) VALUES ('T:new', 'b', 3)$q$, 'updated_by', 'rows=1 val=<admin>'),
  ('HP12 admin edits the pitch; updated_by stamped', 'admin', $q$UPDATE public.hr_pitch SET body = 'new' WHERE id = {p_1}$q$, 'updated_by', 'rows=1 val=<admin>'),
  ('HP13 ED deletes a pitch section', 'ed_a', $q$DELETE FROM public.hr_pitch WHERE id = {p_2}$q$, NULL, 'rows=1'),
  -- users (admin only) -----------------------------------------------------------------------------
  ('US1 admin pre-registers a user', 'admin', $q$INSERT INTO public.users (name, email, role, team_id) VALUES ('T:new', 't-new@svce.ac.in', 'member', {team_a})$q$, NULL, 'rows=1'),
  ('US2 admin cannot register a non-svce email', 'admin', $q$INSERT INTO public.users (name, email, role) VALUES ('T:new', 't-new@gmail.com', 'member')$q$, NULL, '42501'),
  ('US3 emails must be lower case', 'admin', $q$INSERT INTO public.users (name, email, role) VALUES ('T:new', 'T-New@svce.ac.in', 'member')$q$, NULL, '42501'),
  ('US4 google_sub cannot be supplied', 'admin', $q$INSERT INTO public.users (name, email, role, google_sub) VALUES ('T:new', 't-new@svce.ac.in', 'member', 'x')$q$, NULL, '42501'),
  ('US5 ED cannot register users', 'ed_a', $q$INSERT INTO public.users (name, email, role, team_id) VALUES ('T:new', 't-new@svce.ac.in', 'member', {team_a})$q$, NULL, '42501'),
  ('US6 member cannot edit their own user row', 'm_a1', $q$UPDATE public.users SET name = 'x' WHERE id = {m_a1}$q$, NULL, 'rows=0'),
  ('US7 ED cannot promote a member', 'ed_a', $q$UPDATE public.users SET role = 'admin' WHERE id = {m_a1}$q$, NULL, 'rows=0'),
  ('US8 admin changes a role (team trigger runs as hrdb_app)', 'admin', $q$UPDATE public.users SET role = 'ed' WHERE id = {m_a1}$q$, NULL, 'rows=1'),
  ('US9 admin cannot demote themselves', 'admin', $q$UPDATE public.users SET role = 'member' WHERE id = {admin}$q$, NULL, '42501'),
  ('US10 admin cannot deactivate themselves', 'admin', $q$UPDATE public.users SET is_active = false WHERE id = {admin}$q$, NULL, '42501'),
  ('US11 google_sub cannot be changed', 'admin', $q$UPDATE public.users SET google_sub = NULL WHERE id = {m_a1}$q$, NULL, '42501'),
  ('US12 admin deactivates a member', 'admin', $q$UPDATE public.users SET is_active = false WHERE id = {m_a2}$q$, NULL, 'rows=1'),
  ('US13 existing rule: an assigned ED keeps the ED role', 'admin', $q$UPDATE public.users SET role = 'member' WHERE id = {ed_a}$q$, NULL, 'P0001'),
  ('US14 admin renames themselves', 'admin', $q$UPDATE public.users SET name = 'T:me' WHERE id = {admin}$q$, NULL, 'rows=1'),
  ('US15 admin moves a member to another team', 'admin', $q$UPDATE public.users SET team_id = {team_a} WHERE id = {m_b1}$q$, NULL, 'rows=1'),
  ('US16 inactive admin cannot edit users', 'admin_off', $q$UPDATE public.users SET name = 'x' WHERE id = {m_a1}$q$, NULL, 'rows=0'),
  ('US17 user id cannot be changed', 'admin', $q$UPDATE public.users SET id = gen_random_uuid() WHERE id = {m_a1}$q$, NULL, '42501'),
  ('US18 users cannot be deleted', 'admin', $q$DELETE FROM public.users WHERE id = {m_a1}$q$, NULL, '42501'),
  -- teams (admin only) -----------------------------------------------------------------------------
  ('TM1 admin renames a team', 'admin', $q$UPDATE public.teams SET name = 'T:renamed' WHERE id = {team_a}$q$, NULL, 'rows=1'),
  ('TM2 ED cannot rename their team', 'ed_a', $q$UPDATE public.teams SET name = 'T:renamed' WHERE id = {team_a}$q$, NULL, 'rows=0'),
  ('TM3 member cannot rename their team', 'm_a1', $q$UPDATE public.teams SET name = 'T:renamed' WHERE id = {team_a}$q$, NULL, 'rows=0'),
  ('TM4 teams cannot be deleted', 'admin', $q$DELETE FROM public.teams WHERE id = {team_b}$q$, NULL, '42501'),
  ('TM5 existing rule: a team needs an active ED (trigger runs as hrdb_app)', 'admin', $q$INSERT INTO public.teams (name, ed_id) VALUES ('T:new', {ed_a_off})$q$, NULL, 'P0001'),
  ('TM6 ED cannot create teams (the existing ED trigger refuses first)', 'ed_a', $q$INSERT INTO public.teams (name, ed_id) VALUES ('T:new', {ed_a})$q$, NULL, 'P0001')
  ) v(label, actor, stmt, ret, expected)
  LOOP
    lbl := r.label; ret := r.ret; expected := r.expected;
    IF v0005 THEN
      CASE split_part(r.label, ' ', 1)
        WHEN 'CI5' THEN lbl := 'CI5 (0005) ED cannot create a contact for themselves'; expected := '42501';
        WHEN 'CI8' THEN lbl := 'CI8 (0005) member creates a contact for themselves; created_by stamped';
                        ret := 'created_by'; expected := 'rows=1 val=<m_a1>';
        WHEN 'CU25' THEN lbl := 'CU25 (0005) ED cannot take a contact themselves'; expected := '42501';
        ELSE NULL;
      END CASE;
    END IF;
    IF v0012 THEN
      CASE split_part(r.label, ' ', 1)
        WHEN 'HP1' THEN lbl := 'HP1 (0012) ED cannot add a pitch section'; ret := NULL; expected := '42501';
        WHEN 'HP3' THEN lbl := 'HP3 (0012) ED cannot edit the pitch'; ret := NULL; expected := 'rows=0';
        WHEN 'HP13' THEN lbl := 'HP13 (0012) ED cannot delete a pitch section'; expected := 'rows=0';
        ELSE NULL;
      END CASE;
    END IF;
    IF v0013 AND split_part(r.label, ' ', 1) = 'US12' THEN
      lbl := 'US12 (0013) admin cannot deactivate a member who owns contacts (Q-15)'; expected := 'HRD10';
    END IF;
    got := pg_temp.attempt(r.actor, r.stmt, ret);
    want := pg_temp.x(expected);
    PERFORM pg_temp.chk(lbl, got = want, format('got %s, want %s', got, want));
  END LOOP;
END
$matrix$;

