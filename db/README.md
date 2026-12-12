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
