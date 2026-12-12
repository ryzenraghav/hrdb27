-- HRDB: read-only digest of every row in the application tables, one line per table:
--   data|<schema.table>|<row count>|<md5 of all rows, in primary-key order>
-- Prints no row contents. Run as postgres in a read-only session (RLS would hide rows from
-- hrdb_app), on the live database right after a backup and on the throwaway restore of that
-- backup, then diff the two outputs (db/plans/20261212_initial_user_seed.md, step 2).
\set ON_ERROR_STOP on
SET search_path = pg_catalog, pg_temp;
SELECT 'data|public.users|' || count(*) || '|' || coalesce(md5(string_agg(t::text, E'\n' ORDER BY t.id)), '-') FROM public.users t;
SELECT 'data|public.teams|' || count(*) || '|' || coalesce(md5(string_agg(t::text, E'\n' ORDER BY t.id)), '-') FROM public.teams t;
SELECT 'data|public.contacts|' || count(*) || '|' || coalesce(md5(string_agg(t::text, E'\n' ORDER BY t.id)), '-') FROM public.contacts t;
SELECT 'data|public.status_history|' || count(*) || '|' || coalesce(md5(string_agg(t::text, E'\n' ORDER BY t.id)), '-') FROM public.status_history t;
SELECT 'data|public.uploads|' || count(*) || '|' || coalesce(md5(string_agg(t::text, E'\n' ORDER BY t.id)), '-') FROM public.uploads t;
SELECT 'data|public.hr_pitch|' || count(*) || '|' || coalesce(md5(string_agg(t::text, E'\n' ORDER BY t.id)), '-') FROM public.hr_pitch t;
SELECT 'data|hrdb_auth.sessions|' || count(*) || '|' || coalesce(md5(string_agg(t::text, E'\n' ORDER BY t.id)), '-') FROM hrdb_auth.sessions t;
