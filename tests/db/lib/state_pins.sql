-- HRDB schema state pins for migrations 0005 and 0006: one row of checksums (and one trigger
-- definition), read-only, under a fixed search_path so the printed SQL text is stable. Sets psql
-- variables pin_<column>. Include inside a transaction:   \ir lib/state_pins.sql
-- ACLs are compared as effective privileges: a NULL ACL counts as the owner default (acldefault),
-- so an explicit ACL equal to the default (as on live hrdb_auth.sessions) matches a restored copy.
-- The expected values live in the tests (contact_ownership_0005_test.sql,
-- session_revocation_0006_test.sql), not here. Migration 0007's own function and triggers are
-- excluded from the "everything else" pins, so the 0005/0006 tests stay valid once 0007 is applied;
-- 0007 is pinned and tested by admin_invariant_0007_test.sql.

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
                            'enforce_two_active_admins')) AS other_functions,  -- 0007's own, tested by admin_invariant_0007_test.sql
  (SELECT md5(string_agg(t.tgrelid::regclass::text || '|' || pg_get_triggerdef(t.oid) || '|' || t.tgenabled::text,
                         ',' ORDER BY t.tgrelid::regclass::text, t.tgname))
     FROM pg_trigger t JOIN pg_class tc ON tc.oid = t.tgrelid
    WHERE NOT t.tgisinternal AND t.tgname <> 'trg_users_revoke_sessions_on_deactivation'
      AND t.tgname NOT LIKE 'trg\_users\_two\_active\_admins\_%'  -- 0007's own three triggers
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
