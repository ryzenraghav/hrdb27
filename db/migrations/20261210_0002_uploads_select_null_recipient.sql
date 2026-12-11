-- =============================================================================
-- HRDB live database (hrdb27) - migration 0002
-- uploads_select_policy: an ED sees their team's upload records even when for_member_id IS NULL.
--
-- STATUS: written for review. NOT APPLIED.
-- Apply (as the table owner, postgres), after migration 0001, a backup and approval:
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 \
--        -f db/migrations/20261210_0002_uploads_select_null_recipient.sql
-- Roll back: db/rollback/20261210_0002_uploads_select_null_recipient.down.sql
-- Tests:     tests/db/rls_fix_migrations_test.sql
--
-- PROBLEM (found by tests/db/rls_select_policies.sql, 2026-12-10)
--   The ED branch only matches on the recipient:  EXISTS (users u WHERE u.id = uploads.for_member_id
--   AND u.team_id = current_app_team_id()). for_member_id is nullable (FK ON DELETE SET NULL), and
--   when it is NULL no ED can see the record - not even the ED who made the upload.
--
-- UPLOAD WORKFLOW THIS RULE IS BASED ON (backend handoff section 7)
--   An ED (or the admin) uploads a CSV and picks ONE member of the uploader's team to receive every
--   row. So an upload record belongs to a team through its recipient, and - when there is no
--   recipient - through the person who uploaded it.
--
-- CHANGE (one new alternative inside the ED branch; everything else unchanged)
--   ED may also read an upload when
--     for_member_id IS NULL
--     AND the uploader (uploaded_by) currently belongs to the ED's own team.
--   That covers: the ED's own uploads, and uploads by a previous (now inactive) ED or member of the
--   same team. The uploader lookup runs under the users policy, which already limits an ED to their
--   own team's rows, so no other team's users can be matched.
--
-- DELIBERATELY NOT GRANTED
--   * Admin uploads with no recipient: the admin has no team, so no ED sees them (admin still does).
--   * "Uploader always sees own uploads": rejected. If a recipient later moves to another team, the
--     record follows the recipient's team; letting the original uploader keep reading it would be
--     cross-team access. Test fixture T:up_a_to_b1 guards this.
--   * Members: unchanged (only uploads addressed to them; the handoff does not grant more).
--   * Anything for inactive or unknown identities: every branch still requires an active role.
--
-- WHAT IS NOT CHANGED
--   Policy name, command (SELECT), roles (hrdb_app), permissive mode, the admin and member branches,
--   the existing recipient-based ED rule, every other policy, grant, function, trigger, constraint,
--   column and table. for_member_id stays nullable (a schema change was not requested).
--
-- LOCKING
--   ALTER POLICY takes an ACCESS EXCLUSIVE lock on public.uploads for the transaction (milliseconds).
-- =============================================================================

SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = public;

DO $guard$
BEGIN
  IF statement_timestamp() = transaction_timestamp() THEN
    RAISE EXCEPTION 'run this migration inside one transaction: psql --single-transaction';
  END IF;
END
$guard$;

-- The live policy must be exactly the audited one.
DO $pre$
DECLARE
  p record;
  expected_qual constant text :=
    '((current_app_user_role() = ''admin''::user_role) OR ((current_app_user_role() = ''member''::user_role) AND (for_member_id = current_app_user_id())) OR ((current_app_user_role() = ''ed''::user_role) AND (EXISTS ( SELECT 1 FROM users u WHERE ((u.id = uploads.for_member_id) AND (u.team_id = current_app_team_id()))))))';
BEGIN
  SELECT * INTO p FROM pg_catalog.pg_policies
   WHERE schemaname = 'public' AND tablename = 'uploads' AND policyname = 'uploads_select_policy';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'uploads_select_policy not found; aborting';
  END IF;
  IF p.cmd <> 'SELECT' OR p.permissive <> 'PERMISSIVE' OR p.roles <> ARRAY['hrdb_app']::name[]
     OR p.with_check IS NOT NULL THEN
    RAISE EXCEPTION 'uploads_select_policy shape changed (cmd=%, permissive=%, roles=%); aborting',
      p.cmd, p.permissive, p.roles;
  END IF;
  IF regexp_replace(p.qual, '\s+', ' ', 'g') <> expected_qual THEN
    RAISE EXCEPTION 'uploads_select_policy differs from the audited definition; aborting. Live: %', p.qual;
  END IF;
END
$pre$;

ALTER POLICY uploads_select_policy ON public.uploads
  TO hrdb_app
  USING (
    -- Admin: every upload record. (unchanged)
    (public.current_app_user_role() = 'admin'::public.user_role)
    -- Member: uploads addressed to them. (unchanged)
    OR (public.current_app_user_role() = 'member'::public.user_role
        AND for_member_id = public.current_app_user_id())
    -- ED: (unchanged rule) the recipient is in the ED's team,
    --     (new rule)       or there is no recipient and the uploader is in the ED's team.
    OR (public.current_app_user_role() = 'ed'::public.user_role
        AND (
          EXISTS (SELECT 1 FROM public.users u
                   WHERE u.id = uploads.for_member_id
                     AND u.team_id = public.current_app_team_id())
          OR (uploads.for_member_id IS NULL
              AND EXISTS (SELECT 1 FROM public.users up
                           WHERE up.id = uploads.uploaded_by
                             AND up.team_id = public.current_app_team_id()))
        ))
  );

DO $post$
DECLARE
  p record;
  q text;
BEGIN
  SELECT * INTO p FROM pg_catalog.pg_policies
   WHERE schemaname = 'public' AND tablename = 'uploads' AND policyname = 'uploads_select_policy';
  q := regexp_replace(p.qual, '\s+', ' ', 'g');
  IF p.cmd <> 'SELECT' OR p.permissive <> 'PERMISSIVE' OR p.roles <> ARRAY['hrdb_app']::name[]
     OR p.with_check IS NOT NULL
     OR position('for_member_id IS NULL' IN q) = 0
     OR position('uploads.uploaded_by' IN q) = 0
     OR (SELECT count(*) FROM pg_catalog.pg_policies WHERE schemaname = 'public') <> 6 THEN
    RAISE EXCEPTION 'post-check failed; transaction will roll back. Policy now: %', p.qual;
  END IF;
  RAISE NOTICE 'migration 0002 ok: uploads_select_policy = %', q;
END
$post$;
