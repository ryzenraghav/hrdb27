-- HRDB: migration 0004 over a REAL hrdb_app login on hrdb27 (not SET ROLE). Needs no fixtures:
-- every attempt is one that must be refused, or that matches no row, so nothing can be written.
-- One transaction, always rolled back; each attempt runs in its own undone subtransaction.
--   psql -X -w -h localhost -p 5433 -U hrdb_app -d hrdb27 -f tests/db/write_policies_live_login_checks.sql
-- Exit status: 0 when every check passes.

\set ON_ERROR_STOP on
\pset pager off
SET client_min_messages = notice;

BEGIN;
SET LOCAL statement_timeout = '30s';
SELECT set_config('chk.fail', '0', true), set_config('chk.n', '0', true);

DO $$
DECLARE
  rnd constant text := '9e1f4c1a-6b3d-4c55-8e0f-2a7b1c9d0e11';   -- matches no user
  checks text[] := ARRAY[
    -- identity: '' = none, 'rnd' = an id that is no active user
    ['L1 no identity: contact insert refused',          '',    $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES (gen_random_uuid(), 'L', 'L', '+91 70000 00001')$q$, '42501'],
    ['L2 unknown identity: contact insert refused',     'rnd', $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone) VALUES (gen_random_uuid(), 'L', 'L', '+91 70000 00001')$q$, '42501'],
    ['L3 no identity: contact update matches nothing',  '',    $q$UPDATE public.contacts SET notes = 'x'$q$, 'rows=0'],
    ['L4 created_by is not writable',                   'rnd', $q$INSERT INTO public.contacts (owner_id, hr_name, company, phone, created_by) VALUES (gen_random_uuid(), 'L', 'L', '+91 70000 00001', gen_random_uuid())$q$, '42501'],
    ['L5 contacts cannot be deleted',                   'rnd', $q$DELETE FROM public.contacts$q$, '42501'],
    ['L6 history insert refused',                       'rnd', $q$INSERT INTO public.status_history (contact_id, new_status) VALUES (gen_random_uuid(), 'Email sent')$q$, '42501'],
    ['L7 history update refused',                       'rnd', $q$UPDATE public.status_history SET note = 'x'$q$, '42501'],
    ['L8 history delete refused',                       'rnd', $q$DELETE FROM public.status_history$q$, '42501'],
    ['L9 history truncate refused',                     'rnd', $q$TRUNCATE public.status_history$q$, '42501'],
    ['L10 upload insert refused',                       'rnd', $q$INSERT INTO public.uploads (for_member_id, file_name) VALUES (gen_random_uuid(), 'L.csv')$q$, '42501'],
    ['L11 uploaded_by is not writable',                 'rnd', $q$INSERT INTO public.uploads (for_member_id, file_name, uploaded_by) VALUES (gen_random_uuid(), 'L.csv', gen_random_uuid())$q$, '42501'],
    ['L12 uploads cannot be updated',                   'rnd', $q$UPDATE public.uploads SET rows_added = 0$q$, '42501'],
    ['L13 pitch insert refused',                        'rnd', $q$INSERT INTO public.hr_pitch (section_title, body) VALUES ('L', 'L')$q$, '42501'],
    ['L14 pitch delete matches nothing',                'rnd', $q$DELETE FROM public.hr_pitch$q$, 'rows=0'],
    ['L15 user insert refused',                         'rnd', $q$INSERT INTO public.users (email, role) VALUES ('l-probe@svce.ac.in', 'admin')$q$, '42501'],
    ['L16 user update matches nothing',                 'rnd', $q$UPDATE public.users SET role = 'admin'$q$, 'rows=0'],
    ['L17 google_sub is not writable',                  'rnd', $q$UPDATE public.users SET google_sub = 'x'$q$, '42501'],
    ['L18 users cannot be deleted',                     'rnd', $q$DELETE FROM public.users$q$, '42501'],
    ['L19 team insert refused (existing ED trigger)',   'rnd', $q$INSERT INTO public.teams (name, ed_id) VALUES ('L', gen_random_uuid())$q$, 'P0001'],
    ['L20 teams cannot be deleted',                     'rnd', $q$DELETE FROM public.teams$q$, '42501'],
    ['L21 temp table allowed (precondition)',           '',    $q$CREATE TEMP TABLE hijack (id uuid, owner_id uuid, status public.contact_status, created_by uuid, created_at timestamptz)$q$, 'rows=0'],
    ['L22 cannot attach record_contact_history',        '',    $q$CREATE TRIGGER t AFTER UPDATE ON pg_temp.hijack FOR EACH ROW EXECUTE FUNCTION public.record_contact_history()$q$, '42501'],
    ['L23 cannot attach contacts_write_guard',          '',    $q$CREATE TRIGGER t BEFORE INSERT ON pg_temp.hijack FOR EACH ROW EXECUTE FUNCTION public.contacts_write_guard()$q$, '42501'],
    ['L24 cannot disable the append-only trigger',      '',    $q$ALTER TABLE public.status_history DISABLE TRIGGER trg_status_history_append_only$q$, '42501'],
    ['L25 cannot drop a write policy',                  '',    $q$DROP POLICY contacts_update_policy ON public.contacts$q$, '42501'],
    ['L26 cannot weaken a write policy',                '',    $q$ALTER POLICY contacts_insert_policy ON public.contacts WITH CHECK (true)$q$, '42501'],
    ['L27 cannot make the history trigger run as caller', '',  $q$ALTER FUNCTION public.record_contact_history() SECURITY INVOKER$q$, '42501'],
    -- PostgreSQL: a role holding some privileges on an object but no grant option gets a WARNING
    -- ("no privileges were granted") and nothing changes; only a role with no privilege at all on
    -- the object gets an error. So: the GRANT completes, and the privilege must still be absent
    -- in the same (sub)transaction.
    ['L28 cannot grant itself more columns (warning, nothing granted)', '', $q$DO $g$ BEGIN
       GRANT UPDATE (created_by) ON public.contacts TO hrdb_app;
       IF has_column_privilege('public.contacts', 'created_by', 'UPDATE') THEN
         RAISE EXCEPTION 'hrdb_app granted itself UPDATE on created_by' USING ERRCODE = 'P0002';
       END IF; END $g$ $q$, 'rows=0']
  ];
  i int; got text; n bigint;
BEGIN
  IF session_user <> 'hrdb_app' OR current_setting('is_superuser') <> 'off' THEN
    RAISE EXCEPTION 'run over a real hrdb_app login (session_user=%)', session_user;
  END IF;
  FOR i IN 1 .. array_length(checks, 1) LOOP
    PERFORM set_config('app.user_id', CASE checks[i][2] WHEN 'rnd' THEN rnd ELSE '' END, true);
    BEGIN
      EXECUTE checks[i][3];
      GET DIAGNOSTICS n = ROW_COUNT;
      got := 'rows=' || n;
      IF checks[i][1] NOT LIKE 'L21 %' THEN RAISE EXCEPTION USING ERRCODE = 'P0099'; END IF;
    EXCEPTION
      WHEN SQLSTATE 'P0099' THEN NULL;
      WHEN OTHERS THEN got := SQLSTATE;
    END;
    PERFORM set_config('app.user_id', '', true);
    PERFORM set_config('chk.n', (current_setting('chk.n')::int + 1)::text, true);
    IF got = checks[i][4] THEN
      RAISE NOTICE 'CHECK|%|PASS|%', checks[i][1], got;
    ELSE
      RAISE NOTICE 'CHECK|%|FAIL|got % want %', checks[i][1], got, checks[i][4];
      PERFORM set_config('chk.fail', (current_setting('chk.fail')::int + 1)::text, true);
    END IF;
  END LOOP;
END $$;

DO $$
BEGIN
  IF current_setting('chk.fail')::int = 0 THEN
    RAISE NOTICE 'VERDICT|all % checks passed over a real hrdb_app login', current_setting('chk.n');
  ELSE
    RAISE EXCEPTION 'VERDICT|% of % checks failed', current_setting('chk.fail'), current_setting('chk.n');
  END IF;
END $$;

ROLLBACK;
