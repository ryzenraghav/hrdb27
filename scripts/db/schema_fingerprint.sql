-- HRDB: read-only fingerprint of everything that must not change unexpectedly.
-- One line per category: <category>|<md5>  (plus one line per policy and the row counts).
-- Run in a read-only session and diff two outputs:
--   $env:PGOPTIONS='-c default_transaction_read_only=on'
--   psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 -At -f scripts/db/schema_fingerprint.sql > before.txt
-- Sort keys cast to text use COLLATE "C", so the same schema gives the same hashes on Windows
-- (English_India.1252) and Linux (en_IN.UTF-8). Keys of type name already sort in C order.
\set ON_ERROR_STOP on
SET search_path = public;

SELECT 'roles|' || md5(string_agg(concat_ws(':', rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb,
         rolcanlogin, rolreplication, rolbypassrls, rolconnlimit, rolvaliduntil, md5(coalesce(rolpassword, ''))), ',' ORDER BY rolname))
FROM pg_authid WHERE rolname IN ('postgres', 'hrdb_app');
SELECT 'role_settings|' || md5(coalesce(string_agg(setrole::text || setdatabase::text || setconfig::text, ',' ORDER BY setrole, setdatabase), ''))
FROM pg_db_role_setting;
SELECT 'columns|' || md5(string_agg(concat_ws(':', table_name, ordinal_position, column_name, data_type, udt_name, is_nullable,
         column_default, is_generated), ',' ORDER BY table_name, ordinal_position))
FROM information_schema.columns WHERE table_schema = 'public';
SELECT 'enums|' || md5(string_agg(t.typname || ':' || e.enumlabel || ':' || e.enumsortorder, ',' ORDER BY t.typname, e.enumsortorder))
FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid WHERE t.typnamespace = 'public'::regnamespace;
SELECT 'constraints|' || md5(string_agg(conrelid::regclass::text || ':' || conname || ':' || pg_get_constraintdef(oid), ',' ORDER BY conrelid::regclass::text COLLATE "C", conname))
FROM pg_constraint WHERE connamespace = 'public'::regnamespace;
SELECT 'indexes|' || md5(string_agg(indexdef, ',' ORDER BY indexname)) FROM pg_indexes WHERE schemaname = 'public';
SELECT 'triggers|' || md5(string_agg(pg_get_triggerdef(oid) || ':' || tgenabled::text, ',' ORDER BY tgrelid::regclass::text COLLATE "C", tgname))
FROM pg_trigger WHERE NOT tgisinternal;
SELECT 'functions|' || md5(string_agg(pg_get_functiondef(oid) || ':' || prosecdef || ':' || coalesce(proconfig::text, '')
         || ':' || coalesce(proacl::text, '') || ':' || pg_get_userbyid(proowner), ',' ORDER BY oid::regprocedure::text COLLATE "C"))
FROM pg_proc WHERE pronamespace = 'public'::regnamespace;
SELECT 'tables_owner_rls_acl|' || md5(string_agg(relname || ':' || relkind::text || ':' || pg_get_userbyid(relowner) || ':'
         || relrowsecurity || relforcerowsecurity || ':' || coalesce(relacl::text, ''), ',' ORDER BY relname))
FROM pg_class WHERE relnamespace = 'public'::regnamespace;
SELECT 'column_acl|' || md5(coalesce(string_agg(attrelid::regclass::text || '.' || attname || ':' || attacl::text, ',' ORDER BY attrelid::regclass::text COLLATE "C", attnum), ''))
FROM pg_attribute WHERE attacl IS NOT NULL AND attrelid IN (SELECT oid FROM pg_class WHERE relnamespace = 'public'::regnamespace);
SELECT 'schema_acl|' || md5(string_agg(nspname || ':' || pg_get_userbyid(nspowner) || ':' || coalesce(nspacl::text, ''), ',' ORDER BY nspname))
FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema';
SELECT 'database_acl|' || md5(coalesce(datacl::text, '')) FROM pg_database WHERE datname = current_database();
SELECT 'default_acl|' || md5(coalesce(string_agg(defaclrole::text || defaclnamespace::text || defaclobjtype::text || defaclacl::text, ','), '')) FROM pg_default_acl;
SELECT 'extensions|' || md5(string_agg(extname || ':' || extversion, ',' ORDER BY extname)) FROM pg_extension;
SELECT 'policies_all|' || md5(string_agg(concat_ws('|', tablename, policyname, permissive, roles::text, cmd, qual, with_check), E'\n' ORDER BY tablename, policyname))
FROM pg_policies WHERE schemaname = 'public';
SELECT 'policy:' || policyname || '|' || md5(concat_ws('|', tablename, permissive, roles::text, cmd, qual, with_check))
FROM pg_policies WHERE schemaname = 'public' ORDER BY policyname;
SELECT 'rows|' || concat_ws(',', (SELECT count(*) FROM users), (SELECT count(*) FROM teams), (SELECT count(*) FROM contacts),
         (SELECT count(*) FROM status_history), (SELECT count(*) FROM uploads), (SELECT count(*) FROM hr_pitch));
SELECT 'fixture_rows|' || ((SELECT count(*) FROM users WHERE id::text LIKE 'aaaaaaaa-%' OR name LIKE 'T:%')
         + (SELECT count(*) FROM teams WHERE id::text LIKE 'aaaaaaaa-%') + (SELECT count(*) FROM contacts WHERE id::text LIKE 'aaaaaaaa-%')
         + (SELECT count(*) FROM status_history WHERE id::text LIKE 'aaaaaaaa-%') + (SELECT count(*) FROM uploads WHERE id::text LIKE 'aaaaaaaa-%')
         + (SELECT count(*) FROM hr_pitch WHERE id::text LIKE 'aaaaaaaa-%'));
SELECT 'open_transactions|' || (SELECT count(*) FROM pg_prepared_xacts) || ',' ||
       (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
          AND state LIKE 'idle in transaction%');
SELECT 'locks_on_public_tables|' || count(*) FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
WHERE c.relnamespace = 'public'::regnamespace AND l.pid <> pg_backend_pid();
