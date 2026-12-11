# HRDB database: Phase 0 setup

This folder implements the approved design in `../database-design` (revision 3, approved 2026-12-05) for **Phase 0**. That covers backend tasks:
- **B-02:** migrations
- **B-03:** seed
- **B-05 and B-06:** sign-in gate and profile
- **B-07 and B-08:** RLS and helpers
- **B-09 to B-12:** ownership, validation, uniqueness, statuses
- **B-41:** indexes

The layout works with the Supabase CLI (`supabase/migrations/<timestamp>_<name>.sql`). The SQL also runs on plain PostgreSQL 15 or later.

## What's here

| Path | Contents |
|---|---|
| `migrations/…0100_roles_schemas_extensions.sql` | Roles (`hrdb_api`; `anon`/`authenticated` if missing); schemas `app` and `api`; `pg_trgm`; request timeouts; cleaning rules for phone and email |
| `migrations/…0200_tables.sql` | All 10 tables with every constraint and index from `SCHEMA.md` |
| `migrations/…0300_access_helpers.sql` | `app.current_user_id()`, `current_user_role()`, `visible_owner_ids()`, `can_access_owner()`, `can_assign_to()`, `user_display_name()`, `current_actor()` |
| `migrations/…0400_triggers.sql` | Guards (contacts, users, uploads); team capacity; contact history; audit log; append-only protection |
| `migrations/…0500_rls_views_grants.sql` | RLS on every table, the 4 `security_invoker` views, grants |
| `migrations/…0600_auth_profile.sql` | `api.claim_profile()` and the Supabase "before user created" hook |
| `migrations/…0700_reference_data.sql` | The 10 statuses in 6 groups |
| `migrations/…0800_seed_users_function.sql` | `app.seed_users(...)`: the validated, all-or-nothing user seed |
| `seed/seed_users.psql` | Loads the teams list and the users CSV with `psql` and runs the seed |
| `seed/examples/` | Fictional example files showing the format |
| `tests/phase0_tests.sql` | 97 checks: cleaning rules, seeding, constraints, sign-in gate, RLS per role, refused writes, guards, history, audit, deactivation, uploads |
| `tests/run_local.ps1` | Builds a throwaway local cluster, applies all migrations as a non-superuser, runs the tests, deletes the cluster |

## Run the tests locally

You need the PostgreSQL 15+ binaries on PATH.

```powershell
$env:PATH = "C:\Program Files\PostgreSQL\18\bin;" + $env:PATH
```
```powershell
powershell -ExecutionPolicy Bypass -File supabase/tests/run_local.ps1
```

The script never touches a hosted database or your own Postgres server. It uses its own temporary cluster on port 55433.

## Apply to Supabase (not done yet; needs your project)

1. **Create the project (B-01).** You create it in the Supabase dashboard. Note the database password and the project ref. Never commit them.
2. **Apply the migrations.** Either:
   - with the Supabase CLI: `npx supabase init`, then `npx supabase link --project-ref <ref>`, then `npx supabase db push`; or
   - with `psql "<connection string>" -1 -f <file>` for each migration in name order.
3. **Dashboard settings:**
   - **API → Exposed schemas:** add `api`. Don't add `app`.
   - **Authentication → Providers:** enable Google only. Turn off email sign-up.
   - **Authentication → URL configuration:** the frontend's redirect URLs.
   - **Authentication → Hooks → Before user created:** a Postgres function, `app.auth_before_user_created`. Check its payload against the current Supabase hook documentation when you enable it.
   - **Realtime:** leave HRDB tables out of the publication (rule S-3).
4. **Seed.** Run a dry run first, then the real seed (`database-design/USER_SEEDING.md`):

   ```powershell
   psql "<connection string>" -v teams_file=teams.txt -v users_file=users.csv -v actor=seed-script:XX -f supabase/seed/seed_users.psql
   ```
   ```powershell
   psql "<connection string>" -v teams_file=teams.txt -v users_file=users.csv -v actor=seed-script:XX -v dry_run=false -f supabase/seed/seed_users.psql
   ```

   Keep the real CSV and team list out of git. `.gitignore` blocks `*.csv` and `*.txt` under `supabase/seed/` except the examples.
5. **Backups** (`database-design/BACKUP_AND_RECOVERY.md`): set up the nightly job before launch.

## For the frontend (Phase 0 contract)

- **After sign-in,** call `rpc('claim_profile')` on schema `api`. It returns `{status: "ok", profile: {id, email, name, role, team_id, team_name, is_active, first_login_at}}` or `{status: "access_not_granted"}`. Call it on every sign-in.
- **Reads:**
  - `contacts_view`
  - `contact_status_counts`
  - `contact_history_view`
  - `follow_ups_due`
  - `contact_statuses`
  - `teams`
  - `users`
  - `hr_pitch_sections`

  All are filtered by RLS for the signed-in user.
- **Errors** come back as a stable code in the message, such as `out_of_scope` or `not_found` (`SCHEMA.md` §12).

## Not in Phase 0 (next migrations, by phase)

| Phase | Functions |
|---|---|
| 1 | `api.create_contact`, `update_contact_details`, `update_contact_status`, `add_contact_note`, `check_duplicates`, and the upload functions (`create_upload` … `commit_upload`) |
| 2 | `api.reassign_contacts`, `soft_delete_contact`, `export_contacts` (team) |
| 3 | `api.handover_contacts`, `restore_contact`, `update_user`, `deactivate_user`, `reactivate_user`, `set_team_ed`; the upload expiry and purge jobs |

The tables, guards, history and RLS they rely on are already in place and tested.

## Implementation choices that refine the design

| Item | Design said | Implemented | Why |
|---|---|---|---|
| Caller identity | Supabase `auth.uid()`; elsewhere `SET LOCAL app.user_id` | Reads `request.jwt.claims`, which is what `auth.uid()` reads | No dependency on the `auth` schema; one code path everywhere |
| `hrdb_api` row access | Not specified | `FOR ALL TO hrdb_api` policies, no `BYPASSRLS` | Hosted Postgres may not allow granting `BYPASSRLS` |
| `claim_profile` when access is denied | "Fails" | Returns `{status: "access_not_granted"}` | Raising would roll back the `auth.login_denied` audit row (Q-35) |
| Who can claim a profile | Verified Google email | Also requires provider `google` when the token names one | Blocks claiming a seeded email through any other provider |
| Blank lines in the seed CSV | Ignored | Rejected with the line number | `COPY` can't skip them |
| Audit actions | List in `SCHEMA.md` §10 | Adds `user.profile_changed` (name or email edits) | The users trigger audits every column it changes |
| Extra safety | — | TRUNCATE blocked on history, audit and transfers; a delete reason can't be blank; `file_sha256` format check; an index on every foreign key | Same intent as the design, made explicit |
