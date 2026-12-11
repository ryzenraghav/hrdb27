-- HRDB test transaction lock: include IMMEDIATELY after BEGIN, after lib/target_guard.sql.
--   BEGIN;
--   \ir lib/never_commit.sql
--
-- 1. Confirms the session is inside a transaction block, and is still connected to the target
--    the guard identified (same database, port and system identifier).
-- 2. Makes the transaction impossible to commit: a deferred constraint trigger on a temporary
--    table raises an error at COMMIT time, which aborts the commit and rolls everything back. So
--    even a COMMIT added by mistake (or "END", or psql --single-transaction) cannot keep anything.
--    The temporary objects disappear with the rollback.
-- Tests that include this must not run SET CONSTRAINTS ALL IMMEDIATE (it would fire the lock
-- early, which also aborts the run); name the constraint instead, e.g. public.teams_ed_fk.

SELECT pg_catalog.pg_sleep(0.01);

DO $never_commit$
DECLARE
  v_sysid text;
BEGIN
  IF pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp() THEN
    RAISE EXCEPTION 'SAFETY|not inside a transaction block; include lib/never_commit.sql right after BEGIN';
  END IF;
  IF coalesce(pg_catalog.current_setting('hrdb_test.identity', true), '') = '' THEN
    RAISE EXCEPTION 'SAFETY|lib/target_guard.sql did not run first';
  END IF;
  SELECT s.system_identifier::text INTO v_sysid FROM pg_catalog.pg_control_system() s;
  IF pg_catalog.current_database() || '@' || pg_catalog.inet_server_port() || '#' || v_sysid
     <> pg_catalog.current_setting('hrdb_test.identity') THEN
    RAISE EXCEPTION 'SAFETY|the connection is no longer the target the guard identified';
  END IF;
END
$never_commit$;

CREATE TEMPORARY TABLE hrdb_test_never_commit (armed boolean NOT NULL);
CREATE FUNCTION pg_temp.hrdb_test_refuse_commit() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
  RAISE EXCEPTION 'SAFETY|this test transaction must never commit (a COMMIT, or SET CONSTRAINTS ALL IMMEDIATE, reached the commit lock); everything was rolled back'
    USING ERRCODE = 'P0098';
END
$f$;
CREATE CONSTRAINT TRIGGER hrdb_test_refuse_commit
  AFTER INSERT ON pg_temp.hrdb_test_never_commit
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION pg_temp.hrdb_test_refuse_commit();
INSERT INTO pg_temp.hrdb_test_never_commit VALUES (true);

DO $armed$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_temp.hrdb_test_never_commit WHERE armed) THEN
    RAISE EXCEPTION 'SAFETY|commit lock not armed';
  END IF;
  RAISE NOTICE 'SAFETY|commit lock armed: this transaction can only roll back';
END
$armed$;
