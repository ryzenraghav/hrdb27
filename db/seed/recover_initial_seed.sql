-- Undo a COMMITTED initial seed, ONLY while nothing else has happened in the database since.
-- Run by the database OWNER as the cluster superuser. Proposal only: never run on live hrdb27
-- without the owner's explicit decision. Rehearsed on throwaway copies only
-- (tests/db/seed/run_seed_rehearsal.sh). Full procedure: db/plans/20261212_initial_user_seed.md,
-- section "Recovery".
--
--   check only (default, read-only, changes nothing):
--     psql -X -w -h <host> -p <port> -U <superuser> -d <database> \
--          -v confirm_target=<database>@<port> -v confirm_sysid=<system identifier> -f db/seed/recover_initial_seed.sql
--   delete the seeded users and teams (one transaction):
--     ... -v confirm_target=<database>@<port> -v confirm_sysid=<system identifier> -v mode=delete -f db/seed/recover_initial_seed.sql
--
-- When to use which recovery:
--   * A failed seed needs no recovery: it runs in one transaction and rolls back completely.
--   * A seed that committed but must be redone (wrong file, wrong people): mode=delete here, then
--     dry-run and seed again. Nothing but users and teams is touched.
--   * Anything worse (schema damage, a wrong database): restore the pre-seed backup with exactly
--       pg_restore -d hrdb27 --clean --if-exists --single-transaction --exit-on-error <backup.dump>
--     (connection settings through PGHOST/PGPORT/PGUSER, never -C) after this script's check mode
--     passes, as the plan describes.
--
-- Refuses (and changes nothing) unless ALL of these hold:
--   - confirm_target names this exact database and port, and the caller is a superuser;
--   - the temporary seed role hrdb_seed no longer exists (remove it first);
--   - no other session is connected to this database (stop the backend first);
--   - there are users to remove, at most 92 users and 6 teams, and every user is still exactly as
--     the seed left it: active, no Google identity linked (nobody has signed in);
--   - no contacts, status history, uploads or sign-in sessions exist, and no HR pitch section
--     records an editor.

\set ON_ERROR_STOP on
\set VERBOSITY terse
\set SHOW_CONTEXT never
\pset pager off
\pset format unaligned
\pset tuples_only on
\if :{?confirm_target}
\else
  \set confirm_target ''
\endif
\if :{?confirm_sysid}
\else
  \set confirm_sysid ''
\endif
\if :{?mode}
\else
  \set mode check
\endif

SET search_path = pg_catalog, pg_temp;

SELECT (pg_catalog.inet_server_port() IS NOT NULL
        AND :'confirm_target' = pg_catalog.format('%s@%s', pg_catalog.current_database(), pg_catalog.inet_server_port())
        AND :'confirm_sysid' = (SELECT s.system_identifier::text FROM pg_catalog.pg_control_system() s)) AS recover_target_ok,
       (:'mode' IN ('check', 'delete')) AS recover_mode_ok,
       (:'mode' = 'delete') AS recover_delete,
       coalesce((SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user), false) AS recover_is_superuser
\gset
\if :recover_is_superuser
\else
  DO $r$ BEGIN RAISE EXCEPTION 'RECOVER|REFUSED|run as the cluster superuser (the database owner''s account)'; END $r$;
\endif
\if :recover_target_ok
\else
  DO $r$ BEGIN RAISE EXCEPTION 'RECOVER|REFUSED|give -v confirm_target=<database>@<port> and -v confirm_sysid=<system identifier> naming this exact server'; END $r$;
\endif
\if :recover_mode_ok
\else
  DO $r$ BEGIN RAISE EXCEPTION 'RECOVER|REFUSED|mode must be check or delete'; END $r$;
\endif

\if :recover_delete
  BEGIN;
\else
  BEGIN READ ONLY;
\endif
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path = pg_catalog, pg_temp;

-- In delete mode, hold every table the conditions read until COMMIT, so nothing can change between
-- the check and the delete. ACCESS EXCLUSIVE also blocks readers, for a moment.
\if :recover_delete
  LOCK TABLE public.users, public.teams, public.contacts, public.status_history, public.uploads,
             public.hr_pitch, hrdb_auth.sessions IN ACCESS EXCLUSIVE MODE;
\endif

DO $check$
DECLARE
  v_users bigint; v_teams bigint;
  -- Each reason is appended with array_append(..., '...'::text). Written as problems || '...', the
  -- untyped literal is read as an ARRAY literal and every refusal failed with "malformed array
  -- literal" instead of its reason (Stage 5 F-01; fixed in Stage 6).
  problems text[] := '{}';
BEGIN
  IF NOT (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) THEN
    RAISE EXCEPTION 'RECOVER|REFUSED|run as the cluster superuser (the database owner''s account)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'hrdb_seed') THEN
    problems := pg_catalog.array_append(problems, 'the seed role hrdb_seed still exists; remove it first (db/seed/remove_seed_role.sql)'::text);
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity a
             WHERE a.datname = pg_catalog.current_database() AND a.pid <> pg_catalog.pg_backend_pid()
               AND a.backend_type = 'client backend') THEN
    problems := pg_catalog.array_append(problems, 'other sessions are connected to this database; stop the backend and close them'::text);
  END IF;
  SELECT count(*) INTO v_users FROM public.users;
  SELECT count(*) INTO v_teams FROM public.teams;
  IF v_users = 0 AND v_teams = 0 THEN
    problems := pg_catalog.array_append(problems, 'there are no users or teams; nothing to recover'::text);
  END IF;
  IF v_users > 92 OR v_teams > 6 THEN
    problems := pg_catalog.array_append(problems, pg_catalog.format('%s users and %s teams is more than the initial seed creates', v_users, v_teams));
  END IF;
  IF EXISTS (SELECT 1 FROM public.users WHERE google_sub IS NOT NULL) THEN
    problems := pg_catalog.array_append(problems, 'a user has linked a Google identity (someone has signed in)'::text);
  END IF;
  IF EXISTS (SELECT 1 FROM public.users WHERE NOT is_active) THEN
    problems := pg_catalog.array_append(problems, 'a user was deactivated after the seed'::text);
  END IF;
  IF EXISTS (SELECT 1 FROM hrdb_auth.sessions) THEN
    problems := pg_catalog.array_append(problems, 'sign-in sessions exist'::text);
  END IF;
  IF EXISTS (SELECT 1 FROM public.contacts) THEN
    problems := pg_catalog.array_append(problems, 'contacts exist'::text);
  END IF;
  IF EXISTS (SELECT 1 FROM public.status_history) THEN
    problems := pg_catalog.array_append(problems, 'status history exists'::text);
  END IF;
  IF EXISTS (SELECT 1 FROM public.uploads) THEN
    problems := pg_catalog.array_append(problems, 'uploads exist'::text);
  END IF;
  IF EXISTS (SELECT 1 FROM public.hr_pitch WHERE updated_by IS NOT NULL) THEN
    problems := pg_catalog.array_append(problems, 'an HR pitch section records an editor'::text);
  END IF;
  IF pg_catalog.cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'RECOVER|REFUSED|%', pg_catalog.array_to_string(problems, '; ');
  END IF;
  RAISE NOTICE 'RECOVER|CHECK PASSED|% users and % teams can be removed; nothing else exists', v_users, v_teams;
END
$check$;

\if :recover_delete
  -- Teams first: teams_ed_fk is ON DELETE RESTRICT, which is checked at once even though the
  -- constraint is deferrable, so no ED may be deleted while a team names them. Deleting a team
  -- sets its users' team_id to NULL (users_team_fk ON DELETE SET NULL); then the users go.
  -- With migration 0007 applied, the two-active-admins rule is checked at COMMIT and allows an
  -- empty users table.
  -- The existing trigger function enforce_team_membership_rules (it runs for the SET NULL) names
  -- teams and users without a schema, so public must be on the path for these two statements, as
  -- in the seed; pg_catalog stays first so nothing in public can stand in for a built-in.
  SET LOCAL search_path = pg_catalog, public, pg_temp;
  DELETE FROM public.teams;
  DELETE FROM public.users;
  SET LOCAL search_path = pg_catalog, pg_temp;
  DO $post$
  BEGIN
    IF EXISTS (SELECT 1 FROM public.users) OR EXISTS (SELECT 1 FROM public.teams) THEN
      RAISE EXCEPTION 'RECOVER|POST-CHECK FAILED|users or teams remain';
    END IF;
  END
  $post$;
  COMMIT;
  SELECT pg_catalog.format('RECOVER|DONE|users and teams are empty on %s@%s; dry-run and seed again',
                           pg_catalog.current_database(), pg_catalog.inet_server_port());
\else
  ROLLBACK;
  \echo 'RECOVER|CHECK ONLY|nothing was changed'
\endif
