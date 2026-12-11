-- HRDB test target guard. Include FIRST, before BEGIN, from any test that writes (even inside a
-- rolled-back transaction):   \ir lib/target_guard.sql
--
-- It positively identifies the server and database before anything else runs, and refuses to
-- continue unless the target is acceptable:
--
--   * The connection must be TCP to a loopback address (127.0.0.0/8 or ::1), as postgres, with
--     ON_ERROR_STOP on. A Unix-socket connection, an unreadable system identifier or any other
--     doubt about the target is a refusal ("cannot be positively identified").
--   * The LIVE hrdb27 server is recognised by ANY of: database name hrdb27, port 5433, or its
--     cluster system identifier. By DEFAULT it is REFUSED.
--   * A rolled-back run on live hrdb27 needs BOTH psql variables, typed by the operator:
--         -v live_rolled_back=yes -v confirm_target=hrdb27@5433
--     and then ALL of name, port and system identifier must match the live server exactly.
--   * The opt-in is only for that one target: given against any other server (a throwaway copy,
--     even one named hrdb27) it is a refusal.
--
-- The guard only reads (current_database, inet_server_*, pg_control_system). It prints the
-- database name, port and whether the system identifier matched; never credentials.
-- What it does NOT do: it does not make the run safe by itself. Every test that includes it also
-- includes lib/never_commit.sql right after BEGIN, so its transaction cannot commit.

\if :ON_ERROR_STOP
\else
  \set ON_ERROR_STOP on
  DO $no_stop$ BEGIN RAISE EXCEPTION 'TARGET|REFUSED|ON_ERROR_STOP must be on (the test file sets it before including this guard)'; END $no_stop$;
\endif

\if :{?live_rolled_back}
\else
  \set live_rolled_back ''
\endif
\if :{?confirm_target}
\else
  \set confirm_target ''
\endif

SELECT set_config('hrdb_test.live_flag', :'live_rolled_back', false) IS NOT NULL AS guard_flag_recorded,
       set_config('hrdb_test.confirm_target', :'confirm_target', false) IS NOT NULL AS guard_confirm_recorded
\gset

DO $target_guard$
DECLARE
  -- The live server, as read (read-only) on 2026-12-11.
  live_db     constant text   := 'hrdb27';
  live_port   constant int    := 5433;
  live_sysid  constant text   := '7716962089085607476';
  live_token  constant text   := 'hrdb27@5433';

  v_db    text := pg_catalog.current_database();
  v_port  int  := pg_catalog.inet_server_port();
  v_addr  inet := pg_catalog.inet_server_addr();
  v_sysid text;
  v_flag  text := pg_catalog.current_setting('hrdb_test.live_flag');
  v_conf  text := pg_catalog.current_setting('hrdb_test.confirm_target');
  is_live boolean;
BEGIN
  IF v_addr IS NULL OR v_port IS NULL THEN
    RAISE EXCEPTION 'TARGET|REFUSED|the server cannot be positively identified (Unix-socket connection); connect with -h localhost or -h 127.0.0.1';
  END IF;
  IF NOT (v_addr <<= inet '127.0.0.0/8' OR v_addr = inet '::1') THEN
    RAISE EXCEPTION 'TARGET|REFUSED|the server is not on this machine (not a loopback address); tests run only against local servers';
  END IF;
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'TARGET|REFUSED|run as postgres (the test switches to hrdb_app itself), not %', current_user;
  END IF;
  BEGIN
    SELECT s.system_identifier::text INTO v_sysid FROM pg_catalog.pg_control_system() s;
  EXCEPTION WHEN OTHERS THEN
    v_sysid := NULL;
  END;
  IF v_sysid IS NULL OR v_sysid = '' THEN
    RAISE EXCEPTION 'TARGET|REFUSED|the server cannot be positively identified (system identifier unreadable)';
  END IF;

  is_live := v_db = live_db OR v_port = live_port OR v_sysid = live_sysid;

  IF is_live THEN
    IF v_flag <> 'yes' THEN
      RAISE EXCEPTION 'TARGET|REFUSED|this is (or looks like) the live hrdb27 server (database %, port %); refused by default',
        v_db, v_port
        USING HINT = 'A rolled-back run on hrdb27 needs an approved plan and: -v live_rolled_back=yes -v confirm_target=hrdb27@5433';
    END IF;
    IF v_conf <> live_token THEN
      RAISE EXCEPTION 'TARGET|REFUSED|live_rolled_back=yes also needs confirm_target=% exactly (got "%")', live_token, v_conf;
    END IF;
    IF v_db <> live_db OR v_port <> live_port OR v_sysid <> live_sysid THEN
      RAISE EXCEPTION 'TARGET|REFUSED|the opt-in is only for the live hrdb27 server; this target does not match it exactly (database %, port %, system identifier %)',
        v_db, v_port, CASE WHEN v_sysid = live_sysid THEN 'matches' ELSE 'differs' END;
    END IF;
    PERFORM pg_catalog.set_config('hrdb_test.target', 'live', false);
    RAISE NOTICE 'TARGET|ACCEPTED|live hrdb27 (database %, port %, system identifier matches); rolled-back run only', v_db, v_port;
  ELSE
    IF v_flag <> '' OR v_conf <> '' THEN
      RAISE EXCEPTION 'TARGET|REFUSED|live_rolled_back/confirm_target were given, but this is not the live hrdb27 server (database %, port %); the opt-in is only for hrdb27@5433',
        v_db, v_port;
    END IF;
    PERFORM pg_catalog.set_config('hrdb_test.target', 'throwaway', false);
    RAISE NOTICE 'TARGET|ACCEPTED|throwaway server (database %, port %, not the live system identifier)', v_db, v_port;
  END IF;
  -- Remember the identity, so it can be re-checked inside the test transaction.
  PERFORM pg_catalog.set_config('hrdb_test.identity', v_db || '@' || v_port || '#' || v_sysid, false);
END
$target_guard$;
