\set ON_ERROR_STOP on
-- =============================================================================
-- HRDB - rollback of migration 0009 (audit log, contact soft deletion, import records).
-- Apply (as postgres) with --single-transaction -v ON_ERROR_STOP=1, only with approval.
--
-- REFUSES (and changes nothing) when:
--   - any contact is soft-deleted: dropping deleted_at would silently bring it back, and its phone
--     or email may now belong to another contact. Restore or resolve those contacts first;
--   - any upload has an import_key (an import was committed): the key is what makes a retried
--     commit safe; dropping it is a decision, not a rollback step;
--   - audit_log holds rows: they are the record of administrative actions, and dropping them is
--     irreversible. (Stage 7, F-06) Dropping a non-empty audit_log needs ALL of:
--       -v allow_audit_drop=yes          the approval;
--       -v audit_row_count=<N>           the exact number of rows being destroyed (acknowledgement);
--       -v audit_archive_path=<path>     an absolute path, ending in .csv, on the DATABASE SERVER,
--                                        that does not exist yet.
--     The rollback then writes every row to that file (COPY ... CSV HEADER), reads the file back
--     into a temporary table (HEADER MATCH), and refuses unless the copy equals the table row for
--     row in both directions; it reports the file's SHA-256. Only postgres can run it. A refusal
--     after the file was written leaves the file in place (harmless) and changes nothing else.
--     Copy the file off the server, check its SHA-256, and keep it with the backups.
-- RESTORES exactly the 0008 state: policies, the full unique indexes, the uploads policy.
-- =============================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog, pg_temp;

\if :{?allow_audit_drop}
SELECT set_config('hrdb.rollback_allow_audit_drop', :'allow_audit_drop', true);
\else
SELECT set_config('hrdb.rollback_allow_audit_drop', 'no', true);
\endif
\if :{?audit_row_count}
SELECT set_config('hrdb.rollback_audit_row_count', :'audit_row_count', true);
\else
SELECT set_config('hrdb.rollback_audit_row_count', '', true);
\endif
\if :{?audit_archive_path}
SELECT set_config('hrdb.rollback_audit_archive_path', :'audit_archive_path', true);
\else
SELECT set_config('hrdb.rollback_audit_archive_path', '', true);
\endif

DO $guard$
DECLARE
  v_rows bigint;
  v_path text;
  v_missing bigint;
  v_extra bigint;
  v_copied bigint;
BEGIN
  IF statement_timestamp() = transaction_timestamp() THEN
    RAISE EXCEPTION 'run this rollback inside one transaction: psql --single-transaction';
  END IF;
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'run as postgres, not %', current_user;
  END IF;
  -- Rollback order (Stage 6): refuse while a later migration that depends on this one is applied,
  -- naming the rollback to run first. Checked before anything changes, so a refusal changes nothing.
  IF
     pg_catalog.to_regprocedure('public.users_admin_actor_guard()') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.contacts_owner_active_guard()') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.contacts_handover_deleted(uuid, uuid)') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                 WHERE attrelid = 'public.uploads'::regclass AND attname = 'import_fingerprint' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'rollback of 0009 refused: migration 0010 is applied and depends on 0009; roll back 0010 first (db/rollback/20261213_0010_concurrency_and_ownership_guards.down.sql); nothing was changed';
  END IF;
  IF pg_catalog.to_regclass('public.audit_log') IS NULL
     OR pg_catalog.to_regprocedure('public.contact_soft_delete(uuid, integer, text)') IS NULL
     OR pg_catalog.to_regprocedure('public.contact_restore(uuid)') IS NULL
     OR pg_catalog.to_regprocedure('public.contacts_deleted_list(integer, integer)') IS NULL
     OR pg_catalog.to_regprocedure('public.audit_admin_change()') IS NULL
     OR pg_catalog.to_regprocedure('public.audit_contact_deletion()') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                     WHERE attrelid = 'public.uploads'::regclass AND attname = 'import_key' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'migration 0009 is not (wholly) applied; nothing to roll back';
  END IF;
  LOCK TABLE public.contacts, public.uploads, public.audit_log IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.contacts c WHERE c.deleted_at IS NOT NULL) THEN
    RAISE EXCEPTION '% contact(s) are soft-deleted; restore or resolve them first; nothing was changed',
      (SELECT count(*) FROM public.contacts c WHERE c.deleted_at IS NOT NULL);
  END IF;
  IF EXISTS (SELECT 1 FROM public.uploads x WHERE x.import_key IS NOT NULL) THEN
    RAISE EXCEPTION 'committed imports exist (uploads.import_key); nothing was changed';
  END IF;
  SELECT count(*) INTO v_rows FROM public.audit_log;
  IF v_rows > 0 THEN
    IF pg_catalog.current_setting('hrdb.rollback_allow_audit_drop', true) IS DISTINCT FROM 'yes' THEN
      RAISE EXCEPTION 'audit_log holds % row(s); dropping them is irreversible: re-run with -v allow_audit_drop=yes -v audit_row_count=% -v audit_archive_path=<new absolute .csv path on the server> once that is approved; nothing was changed',
        v_rows, v_rows;
    END IF;
    IF pg_catalog.current_setting('hrdb.rollback_audit_row_count', true) IS DISTINCT FROM v_rows::text THEN
      RAISE EXCEPTION 'audit_row_count must be exactly % (the rows that will be destroyed); nothing was changed', v_rows;
    END IF;
    v_path := pg_catalog.current_setting('hrdb.rollback_audit_archive_path', true);
    IF v_path IS NULL OR v_path !~ '^(/|[A-Za-z]:[/\\])[^''";\r\n]*\.csv$' OR v_path ~ '(^|[/\\])\.\.([/\\]|$)' THEN
      RAISE EXCEPTION 'audit_archive_path must be an absolute path on the database server ending in .csv (no quotes, no ..); nothing was changed';
    END IF;
    -- Test one field: a record IS NOT NULL only when EVERY field is (Windows leaves 'change' NULL).
    IF (pg_catalog.pg_stat_file(v_path, true)).size IS NOT NULL THEN
      RAISE EXCEPTION 'audit_archive_path already exists; choose a new file; nothing was changed';
    END IF;
    -- Archive, then prove the archive reads back as exactly the table.
    EXECUTE pg_catalog.format('COPY public.audit_log TO %L WITH (FORMAT csv, HEADER true)', v_path);
    CREATE TEMPORARY TABLE pg_temp.audit_archive_check (LIKE public.audit_log) ON COMMIT DROP;
    EXECUTE pg_catalog.format('COPY pg_temp.audit_archive_check FROM %L WITH (FORMAT csv, HEADER match)', v_path);
    SELECT count(*) INTO v_copied FROM pg_temp.audit_archive_check;
    SELECT count(*) INTO v_missing FROM (TABLE public.audit_log EXCEPT ALL TABLE pg_temp.audit_archive_check) d;
    SELECT count(*) INTO v_extra FROM (TABLE pg_temp.audit_archive_check EXCEPT ALL TABLE public.audit_log) d;
    IF v_copied <> v_rows OR v_missing <> 0 OR v_extra <> 0 THEN
      RAISE EXCEPTION 'audit archive verification failed (rows %, read back %, missing %, extra %); nothing was changed (the file % may be removed)',
        v_rows, v_copied, v_missing, v_extra, v_path;
    END IF;
    RAISE NOTICE 'audit_log archived and verified: % row(s) in % (sha256 %)', v_rows, v_path,
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.pg_read_binary_file(v_path)), 'hex');
  END IF;
END
$guard$;

-- 3. Import records
ALTER POLICY uploads_insert_policy ON public.uploads
  TO hrdb_app
  WITH CHECK (
    uploads.uploaded_by = public.current_app_user_id()
    AND uploads.for_member_id IS NOT NULL
    AND (
      (public.current_app_user_role() = 'admin'
       AND EXISTS (SELECT 1 FROM public.users u
                    WHERE u.id = uploads.for_member_id AND u.is_active AND u.role IN ('member', 'ed')))
      OR (public.current_app_user_role() = 'ed'
          AND EXISTS (SELECT 1 FROM public.users u
                       WHERE u.id = uploads.for_member_id AND u.is_active AND u.role IN ('member', 'ed')
                         AND u.team_id = public.current_app_team_id()))
    )
  );
REVOKE INSERT (import_key) ON public.uploads FROM hrdb_app;
ALTER TABLE public.uploads DROP COLUMN import_key;

-- 2. Contact soft deletion
DROP FUNCTION public.contacts_deleted_list(integer, integer);
DROP FUNCTION public.contact_restore(uuid);
DROP FUNCTION public.contact_soft_delete(uuid, integer, text);
DROP TRIGGER trg_contacts_deletion_audit ON public.contacts;
DROP FUNCTION public.audit_contact_deletion();

ALTER POLICY contacts_select_policy ON public.contacts
  TO hrdb_app
  USING (
    (public.current_app_user_role() = 'admin')
    OR ((public.current_app_user_role() = 'ed')
        AND EXISTS (SELECT 1 FROM public.users u
                     WHERE u.id = contacts.owner_id AND u.team_id = public.current_app_team_id()))
    OR ((public.current_app_user_role() = 'member') AND (contacts.owner_id = public.current_app_user_id()))
  );

ALTER POLICY contacts_update_policy ON public.contacts
  TO hrdb_app
  USING (
    public.current_app_user_role() = 'admin'
    OR (public.current_app_user_role() = 'ed'
        AND EXISTS (SELECT 1 FROM public.users u
                     WHERE u.id = contacts.owner_id AND u.team_id = public.current_app_team_id()))
    OR (public.current_app_user_role() = 'member' AND contacts.owner_id = public.current_app_user_id())
  )
  WITH CHECK (
    public.current_app_user_role() = 'admin'
    OR (public.current_app_user_role() = 'ed'
        AND EXISTS (SELECT 1 FROM public.users u
                     WHERE u.id = contacts.owner_id AND u.team_id = public.current_app_team_id()))
    OR (public.current_app_user_role() = 'member' AND contacts.owner_id = public.current_app_user_id())
  );

DROP INDEX public.contacts_unique_phone;
CREATE UNIQUE INDEX contacts_unique_phone ON public.contacts
  USING btree (regexp_replace((phone)::text, '[^0-9]'::text, ''::text, 'g'::text));
DROP INDEX public.contacts_unique_email;
CREATE UNIQUE INDEX contacts_unique_email ON public.contacts
  USING btree (lower(TRIM(BOTH FROM email)))
  WHERE email IS NOT NULL AND TRIM(BOTH FROM email) <> ''::text;

ALTER TABLE public.contacts
  DROP CONSTRAINT contacts_deletion_reason,
  DROP COLUMN delete_reason,
  DROP COLUMN deleted_by,
  DROP COLUMN deleted_at;

-- 1. Audit log
DROP TRIGGER trg_users_audit ON public.users;
DROP TRIGGER trg_teams_audit ON public.teams;
DROP TRIGGER trg_hr_pitch_audit ON public.hr_pitch;
DROP FUNCTION public.audit_admin_change();
DROP TABLE public.audit_log;
DROP FUNCTION public.audit_log_stamp();
DROP FUNCTION public.audit_log_append_only();

DO $post$
BEGIN
  IF pg_catalog.to_regclass('public.audit_log') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'public'::regnamespace
                  AND p.proname IN ('audit_log_stamp', 'audit_log_append_only', 'audit_admin_change', 'audit_contact_deletion',
                                    'contact_soft_delete', 'contact_restore', 'contacts_deleted_list'))
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                 WHERE attrelid IN ('public.contacts'::regclass, 'public.uploads'::regclass)
                   AND attname IN ('deleted_at', 'deleted_by', 'delete_reason', 'import_key') AND NOT attisdropped) THEN
    RAISE EXCEPTION 'rollback post-check: 0009 objects remain';
  END IF;
  RAISE NOTICE 'rollback of 0009 complete';
END
$post$;
