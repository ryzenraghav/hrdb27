# Initial user seed: security corrections, for the second review (2026-12-12)

**This is the implementer's report, not an approval.** Every item below is for the reviewer to verify independently. Nothing was run against live `hrdb27` except read-only checks:
- no migration applied;
- no role created or removed;
- no seed, recovery or sign-in;
- nothing committed or pushed.

Status keys used below:
- **Implemented**: the code or document is written.
- **Tested (throwaway)**: exercised on a throwaway cluster, never port 5433.
- **Live read-only**: checked on `hrdb27` in a read-only session.
- **Not yet verified**: written but not exercised.
- **Needs live approval**: only meaningful once you approve the live step.

## 1. The two-Admin invariant (Q-18, approved 2026-12-12)

| Part | Status | Where |
|---|---|---|
| Q-18 rewritten: exactly two active Admins, permanent; capacity 92; "exactly one" and 91 removed | Implemented | `database-design/OPEN_QUESTIONS.md` (register, Q-1 capacity, Q-41, Q-58, Q-12, Q-18, Q-51), `USER_SEEDING.md`, `SCHEMA.md`, `RELATIONSHIPS.md`, `INDEXING_AND_PERFORMANCE.md`, `ARCHITECTURE_REVIEW.md`, `DATABASE_OVERVIEW.md`, `CONCURRENCY_AND_TRANSACTIONS.md`, `TRANSFER_FLOW.md` |
| Database rule: migration 0007. Three DEFERRABLE INITIALLY DEFERRED constraint triggers; a SECURITY DEFINER check with a fixed search_path; advisory lock 2026121207; REPEATABLE READ refused; empty table allowed for bootstrap | Implemented, Tested (throwaway); **NOT applied**; Needs live approval | `db/migrations/20261212_0007_two_active_admins.sql` (SHA-256 `f3e5f6a5…5e64e08`), rollback `db/rollback/20261212_0007_two_active_admins.down.sql` |
| Backend: `POST /api/users` never creates an admin; `PATCH /api/users/:id` never changes active-admin status (409 `admin_replacement_required`); self-demotion 403 `cannot_demote_self` | Implemented, Tested (unit + e2e on a throwaway) | `backend/src/modules/users/users.service.ts` |
| Atomic replacement `POST /api/admin-replacements`: the other admin only; `FOR UPDATE` in id order; promote, then deactivate, in one transaction; sessions revoked (0006) | Implemented, Tested (unit + e2e + DB suite R1–R5) | `users.service.ts`, `api.routes.ts`, `plugins/swagger.ts` |
| A database refusal maps to 409 `admin_invariant`, without echoing the database text | Implemented, Tested | `backend/src/db/pgErrors.ts` |
| Concurrency (two replacements of the same admin; a lone demotion racing a lone promotion; simultaneous bootstrap commits) | Tested (throwaway, real parallel connections: K1–K8; e2e: one 200 and one 409) | `tests/db/admin_invariant/run_admin_invariant_test.sh` |
| A failed replacement leaves both original admins unchanged | Tested (S-tests mid-way failure, e2e: refusals leave `[admin, admin2]`) | same |
| No shared Google login; domain restriction unchanged | Implemented (no auth code changed) | `backend/src/auth/*` untouched |
| Admin UI for replacement | **Done 2026-12-12 (follow-up task).** Admin rows have no role or active controls, `admin` is never offered as a role, and the other admin gets "Replace…": a dialog with explicit confirmation, a no-double-submit guard, and a message per outcome. Tested by `frontend/test/adminReplacement.test.ts` and in the browser against a mock backend. | `frontend/src/pages/admin/Users.tsx`, `src/components/users/ReplaceAdminDialog.tsx`, `src/lib/adminReplacement.ts` |

## 2. Remediation matrix

| ID | Applies | Files changed | Correction | Evidence | Remaining limitation |
|---|---|---|---|---|---|
| **H1** PII in output and logs | Yes | `db/seed/run_seed.py`, `seed_initial_users.psql`, `tests/db/seed/*`, `db/seed/README.md` | Client-side prevalidation prints only line numbers and categories. psql uses `VERBOSITY terse` and `SHOW_CONTEXT never`. Data reaches the server only through `\copy` and temporary tables, never statement text. V19 expanded; README claims corrected. | Rehearsal V20: 41 invalid runs, no PII in any output. H1: 0 of 1,100 server-log lines hold synthetic PII. W1–W16 structural refusals. | A `COPY` data error would make PostgreSQL log a CONTEXT line with that line's content. The prevalidator makes this very unlikely, but it is not impossible. The plan says to inspect the server log if any error occurs. |
| **M1** Backup validation | Yes | `scripts/db/verify_backup.sh`, `scripts/db/data_digest.sql`, plan step 3 | `.sha256` beside the dump; full archive read; SHA rechecked just before the restore; restore into a throwaway; fingerprint, inventory and per-table data digest compared with a live read-only EXPECT. | B1–B4 (B4 proves `pg_restore -l` alone misses truncation); C16. | Allowed differences are `constraints`, `database_acl` and `roles`, all known restore artefacts. A defect confined to those lines would not be caught. |
| **M2** Recovery | Yes | `db/seed/recover_initial_seed.sql`, plan "Recovery" | Target confirmation (name, port and system identifier). Refuses if `hrdb_seed` exists, other clients are connected, or contacts, sessions, uploads, Google links or pitch editors exist. Path B uses exactly `pg_restore -d hrdb27 --clean --if-exists --single-transaction --exit-on-error`, never `-C`. | C1–C19, C3b: every refusal; delete then reseed (L7, L8); damaged archive leaves data unchanged (C15); good archive restores the pre-seed fingerprint (C17, C18). | Never run against live (by instruction). Path B on live also removes 0007, so step 5 must be repeated. |
| **M3** Password and expiry | Yes | `provision_seed_role.sql`, `tests/db/lib/throwaway_cluster.sh` | Throwaway is SCRAM-only. Provisioning checks `pg_hba_file_rules`: every rule that could match is SCRAM or reject, and there are no error lines. | M1 SCRAM sign-in (`system_user` = `scram-sha-256:hrdb_seed`); M2 120-minute validity; M3 expired password refused; M4 connection limit; P3 and P4 (trust, md5) refused. | `pg_hba_file_rules` reflects the file on disk, not necessarily the loaded rules if a reload is pending. PG19 prints an "expire soon" WARNING on every sign-in (documented). |
| **M4** Locale and CSV edge cases | Yes | `throwaway_cluster.sh` (`English_India.1252`, libc, UTF8), `make_seed_inputs.py` | Throwaway built with live's locale. Valid inputs include a BOM, LF and CRLF, a quoted comma, a doubled quote, Tamil, NBSP and a `+` email. Zero-width, bidi, tab and soft hyphen are refused. | S0 equal to live (Live read-only check, earlier this task); D1, D2, L2, L8 byte-exact rosters; V-series refusals; W8 quoted newline refused. | Normalisation is by code point, not by Unicode normalisation (NFC/NFD). Two visually identical names in different forms are stored as given. |
| **L1** search_path | Yes | seed (`pg_catalog, public, pg_temp`), provisioning and removal (`pg_catalog, pg_temp`), 0007 function (`SET search_path = pg_catalog, pg_temp`), recovery (`SET LOCAL`) | Every script pins its path; `public` is kept only where the existing invoker triggers need it. | All suites pass with the pinned paths. | See I4: two existing invoker triggers still depend on the caller's path. |
| **L2** Role reach | Yes | `provision_seed_role.sql` | Refuses extra connectable databases, CREATE on any database, and executable SECURITY DEFINER or non-extension functions outside `pg_catalog`. Prints the residual reach. | P6, P7 refusals; P10 reach `postgres, template1`; X16, X17. | Residual and accepted: CONNECT to `postgres` and `template1` (PUBLIC default), EXECUTE on 37 pgcrypto functions, TEMP. |
| **L3** Race-safe removal | Yes | `remove_seed_role.sql` | Commits `NOLOGIN` first, refuses while any session remains, then revokes, `DROP OWNED`, `DROP ROLE` and post-checks in one transaction. | Z1–Z7. | An already-open session keeps its grants until it ends (Z2). Removal refuses until then. |
| **L4** Email and characters | Yes | `seed_initial_users.psql` | Email `^[a-z0-9._%+-]+@svce\.ac\.in$`. Control (C0, C1), zero-width, bidi, separator, soft-hyphen and BOM characters refused in names and teams. | V-series (domain suffix, non-ASCII, space, two `@`, zero-width, bidi, tab, soft hyphen). | The rule is stricter than `login_google`'s. Any address the organisers need outside it, such as an apostrophe, is refused and needs a decision. |
| **L5** Dry-run and live binding | Yes | `run_seed.py`, `seed_initial_users.psql` | A live run requires the dry run's SHA-256 values. Bytes are copied to a private folder and re-hashed, and psql reads only that copy. | R5, R6, R3 (direct psql refused). | The binding is to file bytes, not to who prepared them. The organisers' approval of the content is outside the tooling. |
| **L6** Plan inaccuracies | Yes | `db/plans/20261212_initial_user_seed.md` (rewritten) | 0007 first, under its own approval; fingerprint references per stage, with predicted lines measured; pgpass cleanup honours `$PGPASSFILE`; a "Who does what" table (the `postgres` responsibilities); system identifier throughout. | Fingerprint effect of 0007 measured on a restored copy: `constraints`, `triggers`, `functions`. | Step 6's `constraints` value can't be predicted, because restored copies print constraints differently. |
| **L7** Two-Admin docs and enforcement | Yes | see section 1 | All documents updated; permanent enforcement in 0007 and the backend. | grep for "one Admin" and "91" finds only historical or spec quotes, marked superseded. | The frontend docs (`frontend/CONTRACT.md`, mock-era) were not edited. |
| **L8** Rehearsal guards | Yes | `tests/db/lib/throwaway_cluster.sh` (`tc_guard`) | Port must be numeric, 1024–65535, not 5433 and not in use. WORK must be new or empty, outside the repository (case-insensitive) and outside OneDrive. | Direct guard test: 8 bad inputs refused, a new empty folder accepted. | The guards are not in the rehearsal's own count. They were exercised once, by hand. |
| **L9** `.gitignore` | Yes | `.gitignore`, `db/seed/README.md`, plan | Ignores seed `*.csv` and `*.txt` under `db/seed` and `tests/db/seed`, plus any `hrdb-seed/` folder, with `!*.example.*` exceptions. Documented that OneDrive syncs regardless; recommends `C:/Users/Raghav/hrdb-seed/`. | `git check-ignore`: 4 data paths ignored; examples, scripts, README and `CHECKSUMS.sha256` not ignored. | Nothing stops a file being saved under OneDrive; that is procedural. |
| **I1** Extra powers until removal | Yes, accepted | `db/seed/README.md` | Documented: MAINTAIN (`VACUUM FULL`, `CLUSTER`, `REINDEX`), `UPDATE (team_id)`, `UPDATE (name)`. Two-hour expiry and one connection. | P9 post-check of exact privileges. | Not removed: it is the least privilege that allows the table lock. Keep the window short. |
| **I2** Target check | Yes | all four live-target scripts, runner, rehearsal | Added `confirm_sysid`, checked inside the database against `pg_control_system()`. | P2b, R7b, R7c, C3b. | The identifier is readable by any role (verified). It identifies the cluster; it is not a secret. |
| **I3** Password handling | Yes | `scripts/db/set-hrdb-app-password.ps1`, `throwaway_cluster.sh` | `SET log_min_error_statement = 'panic'` for the session, so a failed `ALTER ROLE` no longer logs the verifier. `-AppRole` is limited to `hrdb_app` and `hrdb_seed`. Wording updated. | Throwaway: a failed `ALTER ROLE` logged the fake verifier once without the setting and 0 times with it. Script parses (0 errors). | The script's interactive path was not run (it needs your masked input). |
| **I4** Invoker triggers' search path | Yes, existing | none (documented) | `enforce_team_membership_rules` and `validate_team_ed` are pre-existing. Fixing them needs a new migration, so they are out of this task's scope. The seed and recovery keep `public` on their path. | C13 needed `public` on the path. | Remains: a caller with a hostile path could shadow `teams` or `users` for those triggers. `hrdb_app` can't create objects, so the exposure is limited to roles that can. |
| **I5** Confirmed-correct items | Yes | none | No change needed. | Unchanged checks still pass (L1–L6, X1–X18). | none |
| **I6** CSV formula injection | Partly | none (your frontend file) | `frontend/src/lib/csv.ts` currently exports only the static upload template, through `Papa.unparse`. No user data is exported yet. | Code read: the only `downloadFile` call is the template. | When a user-data export is added, use `Papa.unparse(..., { escapeFormulae: true })`, or prefix `= + - @` with `'`. |

## 3. Test results (this task's final runs)

| Suite | Where | Result |
|---|---|---|
| `tests/db/seed/run_seed_rehearsal.sh` | throwaway, port 5499 (+5497 verify) | **197 passed, 0 failed**, exit 0, cluster deleted |
| `tests/db/admin_invariant/run_admin_invariant_test.sh` | throwaway, port 5495 | **42 passed, 0 failed**, exit 0. Includes `admin_invariant_0007_test.sql` (pre 25/25, applied 23/23) and, on a clean copy with 0007 applied, `contact_ownership_0005_test.sql` 138/138, `session_revocation_0006_test.sql` 23/23, `write_policies_applied_test.sql` 113/113 |
| Backend unit (`npm run test:unit`) | no database | **445/445** |
| Backend integration, 0006 level | throwaway copy named hrdb27, port 5498 | **70/70** |
| Backend integration, `HRDB_EXPECTED_MIGRATION=0007` | same copy, 0007 applied | **70/70**. The 0006-level pin correctly fails once 0007 is present. |
| Backend e2e (`auth.e2e`, `authz.e2e`) | throwaway `hrdb_e2e` with 0005–0007, port 5498 | **257/257**, including the 5 Q-18 tests |
| Backend typecheck, build | n/a | exit 0, exit 0 |
| Frontend tests (`node --experimental-strip-types --test test/*.test.ts`) | n/a | **95/95** after adding `replaceAdmin()` to `src/api/users.ts` and the route to `test/contract.test.ts` |
| Frontend typecheck | n/a | exit 0 with an explicit file list. `npm run build` (`tsc -b`) then failed with TS18003 on this OneDrive path. **Fixed in the follow-up task:** TypeScript 7 skips OneDrive placeholder files when expanding `include`, so the tsconfigs now also name their entry files, and `scripts/check-ts-inputs.mjs` fails the build if any source is left out. |
| Frontend lint (oxlint) | n/a | warnings only, in your existing files |
| Migration checksums | `sha256sum -c db/CHECKSUMS.sha256` | 12/12 OK; `CHECKSUMS.sha256` and migrations 0001–0006 unchanged |
| Live read-only (`hrdb_app`, `default_transaction_read_only=on`) | `hrdb27@5433` | system identifier 7716962089085607476; 0006 present; **0007 absent** (no function, 0 triggers); **no `hrdb_seed`** |

Notes for the reviewer:
- `scripts/db/verify_backup.sh` had a comment-only edit (a plan step number) after the final rehearsal run. Its SHA-256 in the plan is of the edited file.
- An unscoped `npx vitest run` was started once without a database override. Its integration tests read `backend/.env`, which points at `localhost:5433/hrdb27`. They stopped before connecting, because the password file in use (the throwaway's) had no entry for that server: `PasswordFileError`, 38 failures, no connection. All later runs set `DATABASE_URL` to the throwaway explicitly.

## 4. Changed files

- **New:**
  - `db/migrations/20261212_0007_two_active_admins.sql`
  - `db/rollback/20261212_0007_two_active_admins.down.sql`
  - `db/seed/{README.md, run_seed.py, seed_initial_users.psql, provision_seed_role.sql, remove_seed_role.sql, recover_initial_seed.sql}`
  - `db/plans/20261212_initial_user_seed.md`
  - this file
  - `scripts/db/{verify_backup.sh, data_digest.sql}`
  - `tests/db/lib/throwaway_cluster.sh`
  - `tests/db/admin_invariant_0007_test.sql`
  - `tests/db/admin_invariant/run_admin_invariant_test.sh`
  - `tests/db/seed/{make_seed_inputs.py, run_seed_rehearsal.sh}`
  - `backend/test/unit/adminRule.test.ts`
- **Modified:**
  - `.gitignore`
  - backend:
    - `src/db/pgErrors.ts`
    - `src/modules/api.routes.ts`
    - `src/modules/users/users.service.ts`
    - `src/plugins/swagger.ts`
    - `README.md`
  - backend tests:
    - `e2e/auth.e2e.test.ts`
    - `e2e/authz.e2e.test.ts`
    - `integration/authz.test.ts`
    - `unit/openapi.test.ts`
    - `unit/openapiDocument.test.ts`
    - `unit/pgErrors.test.ts`
  - `database-design/` (9 documents)
  - `db/README.md`
  - `scripts/db/set-hrdb-app-password.ps1`
  - DB tests:
    - `tests/db/lib/state_pins.sql` (excludes 0007's objects)
    - `tests/db/write_policies_applied_test.sql` and `tests/db/write_policies_migration_test.sql`: `SET CONSTRAINTS ALL IMMEDIATE` became `SET CONSTRAINTS public.teams_ed_fk IMMEDIATE`, so 0007's deferred triggers still run at COMMIT.
- **Frontend (additive, in your untracked files):**
  - `frontend/src/api/users.ts`: new `replaceAdmin()`;
  - `frontend/test/contract.test.ts`: one route added to the expected list.

  No other frontend file was touched.

## 5. Remaining risks

1. 0007 refuses changes to `users` at REPEATABLE READ. The backend uses READ COMMITTED, but any future maintenance script at REPEATABLE READ will get SQLSTATE 55000 and must use READ COMMITTED or SERIALIZABLE.
2. If both Admin accounts are lost at once, recovery is a `postgres` task in one transaction that still ends with two active Admins. It is documented in Q-18, not scripted.
3. (Resolved in the follow-up task: the Users page now has the replacement screen.)
4. The residual items listed in the matrix: H1 (COPY context), I1, I4 and L2.
5. (Resolved in the follow-up task: `npm run build` passes, and all 59 frontend sources are type-checked.)

## 6. Next steps for the reviewer

1. Review `db/migrations/20261212_0007_two_active_admins.sql` and its rollback. Rerun `bash tests/db/admin_invariant/run_admin_invariant_test.sh` (expect 42/0).
2. Review the seed files and rerun `bash tests/db/seed/run_seed_rehearsal.sh` (expect 197/0).
3. Review the backend diff. Rerun unit, integration and e2e on a throwaway, with `HRDB_EXPECTED_MIGRATION=0007` for the 0007 copy.
4. Check the plan's checksum table against the files as reviewed.
5. Then decide separately whether to: approve applying 0007 (plan step 5); approve the seed window (steps 7–12); and, later, each Admin's first sign-in.
