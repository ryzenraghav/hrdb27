# HRDB live database (`hrdb27`) — migrations

The live PostgreSQL database on `localhost:5433` is the source of truth (decided 2026-12-10).
`supabase/` holds the earlier Supabase design. It is reference only and is **not** applied to this database.

## Status

| Migration | What it changes | Status |
|---|---|---|
| `migrations/20261210_0001_users_select_require_active.sql` | `users_select_policy`: the "own row" branch also requires an active user | **Applied 2026-12-10** |
| `migrations/20261210_0002_uploads_select_null_recipient.sql` | `uploads_select_policy`: an ED also sees no-recipient uploads made by someone in their own team | **Applied 2026-12-10** |
| `migrations/20261210_0003_auth_sessions.sql` | New schema `hrdb_auth`: `sessions` table and 5 locked-down functions for Google Sign-In sessions (backend step B3). Nothing existing is altered. | **Applied 2026-12-10** |
| `migrations/20261211_0004_write_policies.sql` | Write permissions for `hrdb_app` (backend step B4): 10 write policies, column-level grants, 4 locked-down trigger functions (actor stamping, owner validation, append-only history); `record_contact_history` becomes SECURITY DEFINER. SELECT policies untouched. | **Applied 2026-12-11** |
| `migrations/20261211_0005_contact_ownership_rules.sql` | B4 decisions C1 and C3: a member may create contacts **for themselves only**; an ED may create for, or assign to, **only active members of their own team** (never themselves or another ED). Replaces `contacts_write_guard()` (still locked down) and the `contacts_insert_policy` WITH CHECK. Nothing else changes. | **Applied 2026-12-11** |
| `migrations/20261211_0006_revoke_sessions_on_deactivation.sql` | B4 decision C8: when a user is deactivated, all of their sessions are revoked in the same transaction (`revoked_reason = 'user_inactive'`), so reactivating the account cannot revive them. New locked-down function `hrdb_auth.revoke_sessions_on_deactivation()` and an AFTER UPDATE OF `is_active` trigger on `users`. | **Applied 2026-12-11** |
| `migrations/20261212_0007_two_active_admins.sql` | Q-18, revised and approved 2026-12-12: at COMMIT, `users` must be empty or have **exactly two active Admins**. New locked-down function `public.enforce_two_active_admins()` (SECURITY DEFINER, owner postgres, `search_path = pg_catalog, pg_temp`, PUBLIC EXECUTE revoked) and three DEFERRABLE INITIALLY DEFERRED constraint triggers on `users`. The check takes transaction advisory lock **2026121207** before counting, so concurrent transactions are serialised. A change to `users` at REPEATABLE READ is refused (SQLSTATE 55000), because its snapshot could miss a concurrent commit. Pre-checks: run as postgres in one transaction, 0006 present, 0007 absent, and data either empty or exactly two active Admins. SHA-256 `f3e5f6a572e9aec108ab5a0f4334667f9811762d72e433759527ffa8e5e64e08`; rollback SHA-256 `e9f4a30ea5d8b192413147b03d8989e2d1a989ef1e9bbfb1bc24c4705886d5de`. Not yet in `CHECKSUMS.sha256`: add it there when it is approved. | **NOT APPLIED. Proposed; needs its own approval, before the initial seed** |
| `migrations/20261213_0008_contact_integrity.sql` | Stage 3 (D-1, D-2, D-3). **D-1/Q-7:** CHECK `contacts_phone_canonical` (`phone ~ '^[1-9][0-9]{9}$'`): only the canonical 10-digit form is stored, so the existing unique index compares like with like; the pre-check refuses (and changes nothing) if any existing phone is not canonical, and reports counts only. **D-2/Q-3:** BEFORE trigger `trg_contacts_blacklist_guard` with locked-down `public.contacts_blacklist_guard()` (SECURITY DEFINER, owner postgres, `search_path = pg_catalog, pg_temp`, PUBLIC EXECUTE revoked): only an admin sets or clears Blacklisted (SQLSTATE 42501). **D-3:** column `version integer NOT NULL DEFAULT 1` (CHECK `contacts_version_positive`), raised by 1 on every UPDATE by `trg_contacts_version` / `public.contacts_bump_version()` (SECURITY INVOKER, pinned search_path); `hrdb_app` may read `version` but not write it. Pre-checks: postgres, one transaction, 0007 present, 0008 absent. The backend from Stage 3 reads `contacts.version`, so it needs 0008. SHA-256 `c78543f3eed3f66cd28fbc3a7822bc8088b7361667620fd2528f259d73b86513`; rollback SHA-256 `9c482d70e873e74df4d1bbdd1d0312809cadd4a795832c4dd1fade9986046563`. Not in `CHECKSUMS.sha256`: add it when approved. Report: `plans/20261213_stage3_backend_correctness.md` | **NOT APPLIED. Proposed; needs its own approval, after 0007** |
| `migrations/20261213_0009_audit_and_contact_lifecycle.sql` | Stage 4 (product features). **Audit log:** table `public.audit_log` (actor, time, action, entity, before/after, details); actor and time are stamped by a SECURITY DEFINER trigger from `app.user_id` and cannot be supplied; append-only (UPDATE, DELETE and TRUNCATE refused by triggers for every role; only a superuser such as `postgres` could bypass that, by dropping or disabling the triggers); only an admin reads it (RLS); `hrdb_app` may insert only five application actions (import, export, transfer, handover, admin replacement), each limited by role in the policy, and only the columns action, entity_type, entity_id, details. Triggers on `users`, `teams` and `hr_pitch` record every admin change (names and emails as "changed", never their values; never `google_sub`, sessions or tokens). **Soft deletion (Q-4, Q-5, Q-29, Q-50):** columns `deleted_at`, `deleted_by`, `delete_reason` (3-500 characters); the phone and email unique indexes become partial (`WHERE deleted_at IS NULL`); every SELECT and UPDATE policy hides deleted contacts; deletion and restore go through `contact_soft_delete`, `contact_restore` and `contacts_deleted_list` (SECURITY DEFINER, pinned search_path, EXECUTE for `hrdb_app` only), and a trigger writes `contact.deleted` / `contact.restored` to the audit log. Nothing is ever hard-deleted. **Imports:** `uploads.import_key` (UNIQUE, idempotent retries) and a member branch in the uploads INSERT policy (a member records only their own import, with an import key). The rollback refuses while any contact is deleted, any import key exists, or the audit log has rows (unless `-v allow_audit_drop=yes`). Pre-checks: postgres, one transaction, 0008 present, 0009 absent. The backend's Stage 4 routes need 0009; the rest of the API runs at 0008. SHA-256 `c9764b80eb7798cb92125e08b56d83f88c12f0be40ce3a23de0ca353141e3c88`; rollback SHA-256 `85696a2c2ba46f7b24175036fb98a5dc749558ee3d740b1a1544b89500bbcfe5`. Not in `CHECKSUMS.sha256`: add it when approved. Report: `plans/20261213_stage4_missing_features.md` | **NOT APPLIED. Proposed; needs its own approval, after 0008** |
| `migrations/20261213_0010_concurrency_and_ownership_guards.sql` | Stage 6 (critical correctness; forward-only, no earlier migration edited). **Admin changes (F-04):** BEFORE triggers `trg_users_admin_actor_ins`/`_upd` on `users` call locked-down `public.users_admin_actor_guard()`: whenever an application identity (`app.user_id`) adds, removes, promotes, demotes, deactivates or reactivates an admin, the acting user's own row is locked FOR SHARE and must still be an active admin (else SQLSTATE 42501), so two admins replacing each other at the same moment serialize and the second is refused. **Owners (F-07):** AFTER INSERT OR UPDATE OF `owner_id` trigger `trg_contacts_owner_active` (`public.contacts_owner_active_guard()`) locks the owner's row FOR SHARE and refuses an inactive owner (SQLSTATE HRD06), so no contact can be created for, or given to, someone being deactivated in a concurrent handover. New function `public.contacts_handover_deleted(from, to)` (admin only; EXECUTE granted to `hrdb_app`) moves a person's soft-deleted contacts in a handover. **Imports:** column `uploads.import_fingerprint` (server-computed SHA-256 of the owner and file; INSERT only for `hrdb_app`) with CHECKs: 64 lowercase hex; needs a key; a key needs a fingerprint (NOT VALID, so imports recorded before 0010 keep NULL). All functions SECURITY DEFINER, owner postgres, `search_path = pg_catalog, pg_temp`, PUBLIC EXECUTE revoked. Rollback: `rollback/20261213_0010_concurrency_and_ownership_guards.down.sql` (refuses while fingerprints exist unless `-v allow_fingerprint_drop=yes`). From Stage 6 the rollbacks of 0007, 0008 and 0009 refuse (naming the dependency, changing nothing) while a later migration is applied; roll back in reverse order. SHA-256: migration `e77b2882965482649bea2f280e3f2ab02d321e40e1e2a6c65e16ff37b190224c`, rollback `eb757ba1767661664770203f3a65d17c4cbb2b5a4664495ac0f3a70f21b60ef0`; changed rollbacks 0007 `3b1488fba0252394d6573bbfd72c7526ea662df378b76b5b85a22669a1c911b9`, 0008 `caac99d42b16e1b9b82ab1ffd68508cc43126a23700d02a15a78b3217a5e0498`, 0009 `c5ec66fe77b0e9863619c1f3c18feec5358b77a23e61fac52fc9b5f36dc170cf` (not in `CHECKSUMS.sha256`: not approved). See `plans/20261213_stage6_critical_fixes.md`. | **NOT APPLIED. Proposed; needs its own approval, after 0009** |
| `migrations/20261213_0011_identity_and_integrity_hardening.sql` | Stage 7 (security hardening; forward-only, no earlier migration edited). **Verified identity (F-03):** `hrdb_auth.begin_request(token_hash)` checks an active session and stamps the transaction with `app.user_id`, `app.session_id` and an HMAC (key in `hrdb_auth.identity_key`, readable by postgres only, generated in the migration); `current_app_user_id()` returns the user only when the HMAC verifies (or when the login itself is a superuser), so a hand-set `app.user_id` gives no identity. `login_google` moves from `hrdb_app` to the new login role `hrdb_login`, **which the operator creates beforehand** (plain LOGIN role, password set out of band; the migration refuses otherwise). `audit_log.session_id` added; `hrdb_auth.record_sign_in_denied` (Q-35) for `hrdb_login`. **Temp tables (F-05):** `enforce_team_membership_rules()` and `validate_team_ed()` schema-qualified with `search_path = pg_catalog, pg_temp`; the role and team helpers get the same path. **Ownership:** HRD07 (Q-51: a contact owner cannot become an admin), HRD08 (owner must be a member or ED), HRD09 (restore needs an active member or ED owner); `public.contact_restore(contact, new_owner)` (admin only). **Rate limit (F-09):** `hrdb_auth.rate_limit_hits` and `public.take_rate_limit()`, shared by every backend process. **RLS:** every identity helper call in a policy is wrapped in a sub-select (evaluated once per statement; same rules, checked by round trip and fingerprint). Requires 0010 and pgcrypto. The backend needs `LOGIN_DATABASE_URL` (role `hrdb_login`) and a restart after applying. Rollback: `rollback/20261213_0011_identity_and_integrity_hardening.down.sql` (re-opens the weaknesses; refuses while audit rows carry a session unless `-v allow_session_id_drop=yes`). From Stage 7 the 0010 rollback refuses while 0011 is applied, and the 0009 rollback that would destroy audit rows requires `-v allow_audit_drop=yes -v audit_row_count=<exact count> -v audit_archive_path=<new absolute .csv path on the server>`: it writes the archive, reads it back, compares it in both directions and prints its SHA-256 before dropping anything. SHA-256: migration `996459fb4af9cf775898a25a77ced3f1a0d7ae60d02828ca5d33ac1c49d219e4`, rollback `533a255076cce2f276cc5fcb426d36a17daa3550431a9f691dd87fe8110eb5c1`; changed rollbacks 0010 `a0cc06d2153e8338554b0ac55109c833ea7c911b710cdec03806b726773b626f`, 0009 `5371f3bd8a41cfafb3b768853d3cf786d12f2653b9d33a29dedf213c257272e7` (not in `CHECKSUMS.sha256`: not approved). See `plans/20261213_stage7_security_hardening.md`. | **NOT APPLIED. Proposed; needs its own approval, after 0010, with `hrdb_login` created first** |

The database has no migration-tracking table yet. Until one is added (a separate, approved migration), record each applied file and its date in the table above.

**Applied 2026-12-10.**
- Order: 0001, then 0002, each with `--single-transaction`.
- Backup taken just before: `C:\Users\Raghav\hrdb27-backups\hrdb27-pre-0001-0002-20261210-220440.dump`.
  - Format: custom (`-Fc`), made with pg_dump 19.0.
  - SHA-256 `ef4d7349b14458803edfa656f9df56055b5ffba4873b91d64b77e8ec5e318b16`.
  - Holds the original policies.
- Results afterwards:
  - Visibility matrix: 72/72.
  - Isolation: 17/17.
  - Write refusals: 9/9.
  - The before/after fingerprint differs only in the two migrated policies.

**0003 applied 2026-12-10.**
- Order:
  1. Backup.
  2. Rolled-back live test: 57/57 assertions; fingerprint unchanged afterwards.
  3. Applied with `--single-transaction`.
- Backup taken just before: `C:\Users\Raghav\hrdb27-backups\hrdb27-pre-0003-20261210-230524.dump`.
  - Format: custom (`-Fc`), made with pg_dump 19.0.
  - SHA-256 `eb4cdfc627de5b02f7b9d05b6d7aff1e51cc123eedb381f5e8e2551f7982d89a`.
  - Has no `hrdb_auth`.
- Verified after applying:
  - Table, all 4 indexes and all constraints are as reviewed.
  - All 5 functions are SECURITY DEFINER, owned by postgres, have `search_path=pg_catalog, pg_temp`, can be executed by hrdb_app only (not by PUBLIC), and their bodies are byte-identical to this file.
  - hrdb_app has no table privileges on `hrdb_auth.sessions`; the 24 abuse checks in `tests/db/auth_functions_hrdb_app_checks.sql` pass.
  - Public RLS: 72/72, 17/17, 9/9.
  - The fingerprint changed only in `schema_acl` (new schema).
- To undo: `db/rollback/20261210_0003_auth_sessions.down.sql`. This signs everyone out.

**0004 APPLIED to hrdb27 on 2026-12-11.**
- Backup taken immediately before applying: `C:\Users\Raghav\hrdb27-backups\hrdb27-pre-0004-apply-20261211-002202.dump`, SHA-256 `73cc7f77a9ace301e7b484bc1afe3e3f71719fedacf2a68ab640010563492386`. It contains 107 entries and reads fully with `pg_restore`.
- After applying:
  - Every database object matches the pre-apply backup restored with this migration file applied.
  - The 6 SELECT policies, the 0001–0003 objects, the `hrdb_auth` functions and sessions, the 5 existing triggers, constraints and data are all unchanged.
  - Tests: applied-state matrix 113/113; read matrix 72/0; isolation 17/0; auth functions 24/24; real-login write attempts 28/28; real-login privileges 14 PASS (51 writable columns, none unexpected).
- `backend/test/integration/database.test.ts` now checks the exact post-0004 privileges (including DELETE on `hr_pitch` only), the single ED/admin `hr_pitch` delete policy, and that unauthorised DELETE attempts are refused (always rolled back). Backend suite: 241 passed, 15 skipped.

Earlier testing, before applying:
- Throwaway cluster:
  - The migration test passes 123/123.
  - The 95-write matrix passes over a real `hrdb_app` login.
  - Deliberately breaking the migration 7 ways is caught every time.
  - The standalone rollback returns `hrdb_app` to SELECT-only.
- hrdb27: a rolled-back live test passes 123/123. The fingerprint is identical before and after.
- Backup taken before the live test: `C:\Users\Raghav\hrdb27-backups\hrdb27-pre-0004-20261210-235150.dump`, SHA-256 `9402a6dd2f2bb7557cf8d7733694c7c44cfa9616c1d690bf20689294cf29adf9`.
- Rollback order: 0004 before 0003.

**0005 and 0006 APPLIED to hrdb27 on 2026-12-11** (14:40:49–14:40:50 IST), with your approval, following `db/plans/20261211_apply_0005_0006.md` steps 0–8. Evidence: `audit-output/window-0005-0006/`, `audit-output/apply-0005.log`, `audit-output/apply-0006.log`.
- Backup taken immediately before: `C:\Users\Raghav\hrdb27-backups\hrdb27-pre-0005-0006-20261211-143940.dump`, SHA-256 `4a095193db7cdb325751e619b7b2a33ab7c0c0aa77a3de2e18981c1bbfe1d6e1`. It has 158 entries, identical entry for entry to the pre-0004-apply backup restored with 0004 applied. It reads fully with `pg_restore`, and restored into a throwaway cluster its fingerprint equals live apart from the restore artefacts (`roles`, `constraints`).
- Before applying: no backend process running, no `hrdb_app` connection (pgAdmin idle only). Fingerprint identical to `fingerprint-post-b4.txt`. All four file SHA-256s matched. Rolled-back live tests: 0005 241/241, 0006 28/28, no residue.
- Applied with the step 5 block: `STEP5|APPLIED|0005`, `STEP5|APPLIED|0006`, each in its own transaction (`--single-transaction`, `ON_ERROR_STOP`), post-checks passed, no errors or warnings.
- After applying: exactly the five predicted fingerprint lines changed, to the predicted values (`functions`, `policies_all`, `policy:contacts_insert_policy`, `triggers`, `procs_outside_public` 5→6): `audit-output/fingerprint-post-0005-0006.txt`. Applied-mode tests 138/138 and 23/23 (`STATE|OK`). `write_policies_applied_test.sql` 113/113 (CI5, CI8, CU25 in their 0005 form); `rls_select_policies.sql` 72/0 and 17/0; `write_policies_live_login_checks.sql` 28/28 and `auth_functions_hrdb_app_checks.sql` 24/24 over a real `hrdb_app` login; `hrdb_app_session_checks.sql` 14 PASS, 0 FAIL, 1 INFO. Backend with `HRDB_EXPECTED_MIGRATION=0006`: 353 passed, 100 skipped; e2e on a schema-only copy of post-apply hrdb27 (nothing applied there) 100/100; typecheck and build exit 0. 0 rows, 0 sessions.
- Rollback order, if ever needed (only with approval): 0006 before 0005, then 0004 before 0003.
- The notes below describe the two files as reviewed.
- Each file refuses to run unless the database is exactly in the expected state: run as `postgres`, inside one transaction, with the 0004 guard (prosrc md5 `e71af3f5fde463a2b2ebe74716a2eb2b`) and the 0004 insert policy (md5 `ddb8d0681fdd9a2a0552a5c195a28ed3` of the text printed under `search_path = pg_catalog, pg_temp`; `e4f4c9536e811ce023b5cb7033e8c188` under the default path) for 0005, and with 0003 present for 0006. Re-running either is refused. Each ends with post-checks.
- Rollbacks: `db/rollback/20261211_0005_contact_ownership_rules.down.sql` restores the 0004 guard byte for byte and the 0004 insert policy, then checks both checksums. `db/rollback/20261211_0006_revoke_sessions_on_deactivation.down.sql` drops the trigger and function. Sessions revoked while 0006 was in place stay revoked.
- Rollback order: 0006 and 0005 (either order) before 0004.
- Tested only on a disposable cluster (127.0.0.1:5499, schema-only copy of hrdb27 with 0001-0004), deleted afterwards:
  - `tests/db/contact_ownership_0005_test.sql`: 234/234 (structure, RLS matrix 72/72, isolation 17/17, write matrix with the 0005 rows, 25 ownership cases, history, tamper checks, rollback and re-check). Since P1/P2 (2026-12-11): 241/241 in `mode=pre` (adds exact-object and nothing-else-changed checks M0, I1-I5, R0) and 138/138 in `mode=applied`.
  - `tests/db/session_revocation_0006_test.sql`: 18/18 (deactivation revokes at once, reactivation does not revive, other users and already-revoked sessions untouched, rolled-back deactivations revoke nothing, `hrdb_app` cannot attach, drop, disable or call the function, rollback). Since P1/P2: 28/28 in `mode=pre` (adds M0, I1-I4, logout L1-L4, R5) and 23/23 in `mode=applied`.
- Application plan: `db/plans/20261211_apply_0005_0006.md`. Prerequisites P1-P3 are done and tested on throwaway copies only; P4 (stop and disconnect every backend process connected to hrdb27 for the whole maintenance window) is its step 0.
  - Mutation checks on broken copies: 0005 "member may create for anyone" (guard and policy) caught by N3-N6; the same with the policy check removed is refused by 0005's own post-check; "ED may assign to an ED" caught by CU25, N13, N14; 0006 "wrong trigger direction" caught by M2, V7, R4; "PUBLIC may execute" caught by M1, SEC1.
  - One mutant was NOT caught, and cannot be: deleting the guard's `members cannot assign contacts` line. It is redundant. A member can update only rows they own, so a new owner is always someone else, and the next line (`a member can create contacts only for themselves`) refuses it with the same 42501. It stays as defence in depth.
  - With 0005 and 0006 applied there: `write_policies_applied_test.sql` 113/113, `rls_select_policies.sql` 72/0 and 17/0, `write_policies_live_login_checks.sql` 28/28, `auth_functions_hrdb_app_checks.sql` 24/24, and the backend end-to-end suites 100/100.
- hrdb27 after B4 testing: fingerprint identical to post-0004 (`audit-output/fingerprint-post-b4.txt`), 0 rows, 0 sessions.

## Rules for every file

- Each file is **incremental**. Existing files are never edited after they are applied; a correction is a new file.
- Each file must run in **one transaction**. It refuses to run otherwise.
- **Pre-check.** Each file stops if the live object differs from what it expects. This catches drift since the audit.
- **Post-check.** Each file checks its own result before the transaction can commit.
- Each file has a matching rollback in `rollback/`. Roll back in **reverse order**.
- **Take a backup first.** Run the migrations as `postgres`, the table owner.

## Apply (only after approval)

```powershell
pg_dump -h localhost -p 5433 -U postgres -d hrdb27 -Fc -f "$env:USERPROFILE\hrdb27-backup-$(Get-Date -Format yyyyMMdd-HHmmss).dump"
```
```powershell
psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 -f db/migrations/20261210_0001_users_select_require_active.sql
```
```powershell
psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 -f db/migrations/20261210_0002_uploads_select_null_recipient.sql
```

Keep the backup outside the repo. `*.dump` files are git-ignored.

## Roll back

```powershell
psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 -f db/rollback/20261210_0002_uploads_select_null_recipient.down.sql
```
```powershell
psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 -f db/rollback/20261210_0001_users_select_require_active.down.sql
```

Each rollback restores the exact policy text audited on 2026-12-10, and checks it character for character, ignoring whitespace. Rolling back re-opens the defect that migration fixed.

**If a rollback file can't run** (for example because of later changes), restore the policy from the backup:
1. `pg_restore --list` the dump.
2. Pick the `POLICY` entry.
3. `pg_restore -L <list> -d hrdb27`. Policies restore as `CREATE POLICY`, so drop the current one first, in the same transaction.

## Tests

| File | What it does | Changes the database? |
|---|---|---|
| `tests/db/rls_select_policies.sql` | Six policies as they are now, as `hrdb_app`, with fixtures for two teams. Includes cross-team lookups and refused writes. | No: fixtures are inserted and then rolled back |
| `tests/db/hrdb_app_session_checks.sql` | A real `hrdb_app` login: permissions, no identity, connection-pool identity isolation, escalation refused | No: read-only session |
| `tests/db/rls_fix_migrations_test.sql` | Reproduces both defects, applies 0001 and 0002, checks 72 cells plus 22 targeted checks and 2 structural checks, applies both rollbacks, checks the original behaviour returns, then rolls everything back | No: everything is rolled back, **but it runs the migration SQL inside that transaction**, so it needs approval |
| `tests/db/auth_sessions_migration_test.sql` | Applies 0003, reruns the 72-cell matrix and the isolation and write checks, tests every function as `hrdb_app` (57 assertions), applies the rollback, then rolls everything back | No: everything is rolled back, **but it runs the migration SQL inside that transaction**, so it needs approval |
| `tests/db/write_policies_migration_test.sql` | Before 0004 only (it refuses to run once 0004 is applied): applies 0004, checks structure, reruns the 72-cell matrix and 17 isolation lookups, runs the 95-write permission matrix (`lib/write_matrix.sql`), history and append-only checks, then the rollback | No: one transaction, always rolled back |
| `tests/db/write_policies_hrdb_app_checks.sql` | The 95-write matrix over a real `hrdb_app` login | Throwaway database only: needs committed fixtures, and refuses to run on port 5433 |
| `tests/db/write_policies_applied_test.sql` | With 0004 applied: the 72-cell matrix, 17 isolation lookups, the 95-write matrix, trigger-hijack, history and append-only checks, all as `hrdb_app` with fixtures (113 assertions) | No: one transaction, always rolled back |
| `tests/db/write_policies_live_login_checks.sql` | With 0004 applied: 28 write, escalation and trigger-tampering attempts over a real `hrdb_app` login. Needs no fixtures. | No: each attempt is refused or matches no row, and everything is rolled back |
| `tests/db/contact_ownership_0005_test.sql` | `mode=pre` (default): requires 0005 absent, applies it inside one transaction, checks structure, the read and write matrices, C1/C3 ownership cases, history and tampering, then the rollback. `-v mode=applied`: requires 0005 present exactly as reviewed, applies nothing, runs the same checks. A wrong state stops with `STATE\|MISMATCH`; failed checks end with `VERDICT\|n of m failed` | No: one transaction that cannot commit (`lib/never_commit.sql`). **hrdb27 is refused by default**; a rolled-back run there needs `-v live_rolled_back=yes -v confirm_target=hrdb27@5433` and an approved plan (`lib/target_guard.sql`) |
| `tests/db/session_revocation_0006_test.sql` | Same two modes for 0006: deactivation revokes sessions, reactivation does not revive them, logout still works, `hrdb_app` cannot tamper; `mode=pre` also runs the rollback | Same as the 0005 test |
| `tests/db/admin_invariant_0007_test.sql` | Same two modes for 0007. Needs a database with no users; builds its own fixture (2 Admins, an ED, a team, 3 members, a session). Covers definition and lockdown (D, F), single changes refused (N), permitted changes (P), `hrdb_app` tampering (H), the bootstrap state (I) and, in `mode=pre`, the rollback (B) | Same as the 0005 test |
| `tests/db/admin_invariant/run_admin_invariant_test.sh` | The whole 0007 story on its own throwaway cluster (port 5495, never 5433): migration pre-checks, apply, rollback and re-apply with fingerprint equality (M); bootstrap (E); single changes (S); atomic replacement as `hrdb_app`, including session revocation (R); concurrency over real parallel connections (K); and every DB suite above on a clean copy with 0007 applied (T) | Throwaway cluster only; it creates and deletes its own |
| `tests/db/contact_integrity/run_contact_integrity_test.sh` | The whole 0008 story on its own throwaway cluster (port 5496, never 5433): migration refusals, apply, rollback and re-apply (M); canonical phones and uniqueness (P); admin-only Blacklisted under RLS, including temp-table shadowing (B, X); versions, including two real concurrent sessions (V); and the existing suites on a clean copy with 0005-0008 applied (T) | Throwaway cluster only; it creates and deletes its own |
| `tests/db/stage4/run_stage4_test.sh` | The whole 0009 story on its own throwaway cluster (port 5494, never 5433): migration pre-checks, refusals, apply, rollback guards, rollback with a schema diff against the pre-0009 dump, and re-apply (M); the audit log: stamping, append-only, RLS, column grants, per-action insert rules, no secrets recorded (A); soft deletion and restore: role and team checks, versions, Blacklisted, freed phone and email, hidden rows, restore conflicts (D); uploads import keys (U); `hrdb_app` privileges (X); and the existing suites on a clean copy with 0005-0009 applied (T) | Throwaway cluster only; it creates and deletes its own |
| `tests/db/stage6/run_stage6_test.sh` | The 0010 story and the rollback order on its own throwaway cluster (port 5492, never 5433): 0010's pre-checks and apply; every rollback of 0007-0010 refused while a later migration is applied, naming it, with schema and every table's data unchanged; the correct reverse order back to 0006's exact schema and re-apply (M); admin replacement over genuinely parallel sessions, with and without the backend's locks, a failure after taking locks, repeats, and no deadlock (A); handover of deleted contacts and the owner-active guard under concurrency, including the original defect reproduced at 0009 (H); import fingerprints (I); `hrdb_app` privileges (X); the existing suites on a clean copy with 0005-0010 (T) | Throwaway cluster only; it creates and deletes its own |
| `tests/db/stage7/run_stage7_test.sh` | The 0011 story on its own throwaway cluster (port 5478, never 5433): pre-checks and refusals, apply, rollback and re-apply with a schema diff (M); the 0009 audit-archive safeguard, every refused and allowed path (G); forged, copied, reused and concurrent identities, pooled-connection leaks, sign-in role separation, the per-statement policy check (I, P); F-05 reproduced at 0010 and closed at 0011 (F); ownership rules HRD07-09 and restore (O); the shared rate limit (R); audit stamping with the session (A); privileges (X); the 0005-0007 SQL suites and write matrix at 0011 (T) | Throwaway cluster only |
| `tests/db/seed/run_recovery_refusal_test.sh` | Every refusal of `db/seed/recover_initial_seed.sql` as its own test, in check and delete mode, on a throwaway at 0010 (port 5486): the reason printed after `RECOVER\|REFUSED\|` (never a malformed-array error), a failing exit, and users, teams, `audit_log` and the schema unchanged; two problems at once; then a successful recovery that keeps every earlier audit row | Throwaway cluster only; it creates and deletes its own |

Shared pieces: `tests/db/fixtures/two_teams.sql` (fixtures) and `tests/db/lib/visibility_matrix.sql` (the expected access rules). For the 0005/0006 tests: `tests/db/lib/target_guard.sql` (identifies the server by name, port and cluster system identifier before anything runs; refuses hrdb27 unless explicitly opted in, and refuses the opt-in anywhere else), `tests/db/lib/never_commit.sql` (makes the test transaction impossible to commit) and `tests/db/lib/state_pins.sql` (read-only checksums of the migration objects, compared with section 4 of the plan).

```powershell
psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 -f tests/db/rls_select_policies.sql
```
```powershell
$env:PGOPTIONS='-c default_transaction_read_only=on'; psql -X -w -h localhost -p 5433 -U hrdb_app -d hrdb27 -f tests/db/hrdb_app_session_checks.sql; Remove-Item Env:PGOPTIONS
```
```powershell
psql -X -w -h localhost -p 5433 -U postgres -d hrdb27 -f tests/db/rls_fix_migrations_test.sql
```

Passwords come from `%APPDATA%\postgresql\pgpass.conf` (see `scripts/db/set-pgpass.ps1`). Never pass them on the command line.

## Initial user seed (proposed, not run)

Nothing below has been run against `hrdb27`. Each write step needs its own approval and is run by the owner.

- **Plan:** `db/plans/20261212_initial_user_seed.md`. Its order is: approve and apply 0007, take a backup and verify it, provision `hrdb_seed`, dry run, live run, remove `hrdb_seed`, then the final fingerprint.
- **Files and design:** `db/seed/README.md`. The only entry point is `db/seed/run_seed.py`, which prevalidates the files and binds the live run to the dry run's SHA-256 values.
- **Backups:** `scripts/db/verify_backup.sh` checks a backup end to end. It compares the SHA-256, reads the whole archive, restores it into a throwaway cluster, checks the SHA-256 again just before the restore, and compares the restored copy's fingerprint, inventory and `scripts/db/data_digest.sql` digest with a read-only reading of the live database.
- **Recovery:** `db/seed/recover_initial_seed.sql` (check mode by default) and the exact `pg_restore` command in the plan. Neither has been run against `hrdb27`.
- **Live-target scripts:** each needs both `confirm_target=<database>@<port>` and `confirm_sysid=<cluster system identifier>`. This applies to the provisioning, the live seed, the removal and the recovery. A copy answering on the same name and port is refused.
