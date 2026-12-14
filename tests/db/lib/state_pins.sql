-- HRDB schema state pins for migrations 0005 and 0006: one row of checksums (and one trigger
-- definition), read-only, under a fixed search_path so the printed SQL text is stable. Sets psql
-- variables pin_<column>. Include inside a transaction:   \ir lib/state_pins.sql
-- ACLs are compared as effective privileges: a NULL ACL counts as the owner default (acldefault),
-- so an explicit ACL equal to the default (as on live hrdb_auth.sessions) matches a restored copy.
-- The expected values live in the tests (contact_ownership_0005_test.sql,
-- session_revocation_0006_test.sql), not here. Migration 0007's own function and triggers are
-- excluded from the "everything else" pins, so the 0005/0006 tests stay valid once 0007 is applied;
-- 0007 is pinned and tested by admin_invariant_0007_test.sql. 0008's and 0009's own functions and
-- triggers are excluded the same way (tested by tests/db/contact_integrity/ and tests/db/stage4/).
-- 0009 also changes three policies and adds audit_log with its grants: has0009 lets a test accept
-- exactly the reviewed pre-0009 pins or exactly the reviewed 0009 pins, nothing else. 0010's own
-- functions and triggers are excluded too (tested by tests/db/stage6/); its one grant (INSERT on
-- uploads.import_fingerprint) makes has0010 select exactly the reviewed 0010 grants pin.
-- 0011 (Stage 7): its new functions and triggers are excluded the same way (tested by tests/db/stage7/);
-- it also REPLACES existing functions on purpose (current_app_user_id, the two team triggers, the role
-- and team helpers' search_path, login_google's ACL) and adds tables with grants, so has0011 selects
-- exactly the reviewed 0011 pins for "every other function" and for the grants.
-- 0012 (M-1) changes exactly the three hr_pitch write policies, so has0012 selects exactly the reviewed
-- 0012 pin for "every other policy". 0013 (Q-15) adds one trigger and two functions, excluded the same
-- way (tested by tests/db/m1_q15/); it changes no grant on a table.

SET LOCAL search_path = pg_catalog, pg_temp;
SELECT
  -- 0005's own objects
  (SELECT md5(p.prosrc) FROM pg_proc p WHERE p.oid = 'public.contacts_write_guard()'::regprocedure) AS guard_src,
  coalesce(obj_description('public.contacts_write_guard()'::regprocedure, 'pg_proc'), '') AS guard_comment,
  (SELECT md5(with_check) FROM pg_policies WHERE schemaname = 'public' AND policyname = 'contacts_insert_policy') AS insert_policy,
  -- 0006's own objects ('' when absent)
  coalesce((SELECT md5(p.prosrc) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'hrdb_auth' AND p.proname = 'revoke_sessions_on_deactivation'), '') AS revoke_src,
  coalesce((SELECT obj_description(p.oid, 'pg_proc') FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'hrdb_auth' AND p.proname = 'revoke_sessions_on_deactivation'), '') AS revoke_comment,
  coalesce((SELECT pg_get_triggerdef(t.oid) || ' [' || t.tgenabled::text || ']' FROM pg_trigger t
             WHERE t.tgname = 'trg_users_revoke_sessions_on_deactivation'), '') AS revoke_trigger,
  -- Is 0009 applied? ('t' or 'f')
  (pg_catalog.to_regclass('public.audit_log') IS NOT NULL) AS has0009,
  -- Is 0010 applied? ('t' or 'f')
  (pg_catalog.to_regprocedure('public.users_admin_actor_guard()') IS NOT NULL) AS has0010,
  -- Is 0011 applied? ('t' or 'f')
  (pg_catalog.to_regprocedure('hrdb_auth.begin_request(bytea)') IS NOT NULL) AS has0011,
  -- Is 0012 applied? ('t' or 'f': no hr_pitch write policy names the ED role)
  (EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'hr_pitch')
   AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'hr_pitch'
                    AND cmd IN ('INSERT', 'UPDATE', 'DELETE') AND coalesce(qual, '') || coalesce(with_check, '') LIKE '%''ed''::%')) AS has0012,
  -- Is 0013 applied? ('t' or 'f')
  (pg_catalog.to_regprocedure('public.users_deactivate_owns_no_contacts()') IS NOT NULL) AS has0013,
  -- Everything the two migrations must NOT change
  (SELECT count(*) FROM pg_policies WHERE schemaname = 'public') AS policy_count,
  (SELECT md5(string_agg(policyname || '|' || cmd || '|' || array_to_string(roles, ',') || '|' || permissive
                         || '|' || coalesce(qual, '') || '|' || coalesce(with_check, ''), ',' ORDER BY tablename, policyname))
     FROM pg_policies WHERE schemaname = 'public' AND policyname <> 'contacts_insert_policy') AS other_policies,
  (SELECT md5(string_agg(n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')|'
                         || md5(p.prosrc) || '|' || p.prosecdef || '|' || coalesce(array_to_string(p.proconfig, ';'), '')
                         || '|' || coalesce(p.proacl, acldefault('f'::"char", p.proowner))::text || '|' || pg_get_userbyid(p.proowner),
                         ',' ORDER BY n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)))
     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname IN ('public', 'hrdb_auth')
      AND p.proname NOT IN ('contacts_write_guard', 'revoke_sessions_on_deactivation',
                            'enforce_two_active_admins',  -- 0007's own, tested by admin_invariant_0007_test.sql
                            'contacts_blacklist_guard', 'contacts_bump_version',  -- 0008's own, tested by contact_integrity/
                            'audit_log_stamp', 'audit_log_append_only', 'audit_admin_change', 'audit_contact_deletion',
                            'contact_soft_delete', 'contact_restore', 'contacts_deleted_list',  -- 0009's own, tested by stage4/
                            'users_admin_actor_guard', 'contacts_owner_active_guard', 'contacts_handover_deleted',  -- 0010's own, tested by stage6/
                            'identity_mac', 'begin_request', 'current_app_session_id', 'record_sign_in_denied', 'take_rate_limit',
                            'users_admin_owns_no_contacts', 'contacts_owner_eligible_guard', 'contacts_restore_owner_guard',  -- 0011's own, tested by stage7/
                            'users_deactivate_owns_no_contacts', 'contacts_owned_counts')) AS other_functions,  -- 0013's own, tested by m1_q15/
  (SELECT md5(string_agg(t.tgrelid::regclass::text || '|' || pg_get_triggerdef(t.oid) || '|' || t.tgenabled::text,
                         ',' ORDER BY t.tgrelid::regclass::text, t.tgname))
     FROM pg_trigger t JOIN pg_class tc ON tc.oid = t.tgrelid
    WHERE NOT t.tgisinternal AND t.tgname <> 'trg_users_revoke_sessions_on_deactivation'
      AND t.tgname NOT LIKE 'trg\_users\_two\_active\_admins\_%'  -- 0007's own three triggers
      AND t.tgname NOT IN ('trg_contacts_blacklist_guard', 'trg_contacts_version')  -- 0008's own two triggers
      AND t.tgname NOT IN ('trg_audit_log_stamp', 'trg_audit_log_append_only', 'trg_audit_log_no_truncate', 'trg_users_audit',
                           'trg_teams_audit', 'trg_hr_pitch_audit', 'trg_contacts_deletion_audit')  -- 0009's own seven triggers
      AND t.tgname NOT IN ('trg_users_admin_actor_ins', 'trg_users_admin_actor_upd', 'trg_contacts_owner_active')  -- 0010's own three
      AND t.tgname NOT IN ('trg_users_admin_owns_no_contacts', 'trg_contacts_owner_eligible', 'trg_contacts_restore_owner')  -- 0011's own three
      AND t.tgname <> 'trg_users_deactivate_owns_no_contacts'  -- 0013's own
      AND tc.relpersistence <> 't') AS other_triggers,  -- temporary tables (the test's commit lock) excluded
  (SELECT md5(string_agg(n.nspname || '.' || c.relname || '|' || coalesce(c.relacl, acldefault((CASE c.relkind WHEN 'S' THEN 's' ELSE 'r' END)::"char", c.relowner))::text
                         || '|' || c.relrowsecurity
                         || '|' || coalesce((SELECT string_agg(a.attname || '=' || a.attacl::text, ';' ORDER BY a.attnum)
                                               FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attacl IS NOT NULL), ''),
                         ',' ORDER BY n.nspname, c.relname))
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'hrdb_auth') AND c.relkind IN ('r', 'v', 'S')) AS grants
\gset pin_
RESET search_path;
