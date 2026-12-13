# HRDB Stage 2: independent security review (2026-12-12)

**Verdict: Approved after specified corrections and another review.**

**Scope.** Reviewed at commit `2234c9f3e610d1b84d9a56a187d20773a6bf7118` on branch `hrdb/pre-review-baseline`. The working tree was clean (0 status lines).
- Migration 0007 and its rollback.
- The two-active-Admins invariant.
- The Admin replacement transaction.
- The initial seed scripts.
- Provisioning and removal of the temporary seed role.
- Backup validation and recovery.
- RLS and privilege boundaries.
- Concurrent Admin replacement.

The remediation report `db/plans/20261212_initial_user_seed_remediation.md` was used as the claim list. None of its test summaries was accepted as proof: every suite below was run again for this review.

**Safety.** Every database used was a new throwaway cluster on 127.0.0.1, on ports 5492–5499, restored from the approved pre-0005/0006 backup or built by the suites.
- Port 5433 (live `hrdb27`) was not contacted at all.
- No migration was applied to live, no role was provisioned or removed on live, no seed or recovery was run against live, and no Google sign-in took place.
- No commit and no push.
- Every throwaway cluster was stopped and its folder deleted (one `CLEANUP` line per run). No listener remains on ports 5490–5499.

---

## 1. What was run

| Check | Result |
|---|---|
| Commit and tree | HEAD `2234c9f`, clean tree. Migration 0007 and `run_seed.py` byte-identical between the working files and the commit |
| `sha256sum -c db/CHECKSUMS.sha256`, working tree | 12/12 OK |
| Same, on a `git archive` of HEAD (the committed bytes, not the checkout) | 12/12 OK |
| Pinned table in the seed plan | 10/10 OK. 0007 `f3e5f6a5…5e64e08` and the rollback `e9f4a30e…` match the documents |
| `tests/db/admin_invariant/run_admin_invariant_test.sh` (throwaway, 5495) | **42 passed, 0 failed**, exit 0, cluster deleted |
| `tests/db/seed/run_seed_rehearsal.sh` (throwaway, 5499 and 5497) | **197 passed, 0 failed**, exit 0, clusters deleted |
| Backend integration, `HRDB_EXPECTED_MIGRATION=0007` (throwaway copy named hrdb27 with 0005–0007, port 5498) | **70/70** |
| Backend e2e, `auth.e2e` and `authz.e2e` (throwaway `hrdb_e2e` with 0005–0007, port 5498) | **257/257** |
| Backend unit tests (`DATABASE_URL` set to a dead port, empty password file) | **445/445**, typecheck exit 0 |
| Independent probes P1–P7 (below; scripts kept in the session scratchpad) | 3 defects confirmed, 2 lower-severity issues confirmed; all other bypass attempts refused |

### Probe results (throwaway, 0005–0007 applied)

All identities were synthetic (`P:admin1`, `P:m1` and so on). Results P3–P4 were run as `hrdb_app` under RLS, with `app.user_id` set to an active Admin.

| ID | Attempt | Observed |
|---|---|---|
| P1 | Two Admins replace each other at once, replacements from **different** teams, both transactions finish their statements before either commits | **Both commit, in either commit order. Both original Admins deactivated; `P:m1` and `P:m2` are the Admins.** 0007 passes, because two remain active. → F-1 |
| P1 (variant) | Same, both replacements from the **same** team | Safe: the team-membership trigger locks the shared team row, so the second transaction waits, then RLS hides the rows (its actor is now inactive): `UPDATE 0`, then 0007 refuses with 3 active Admins |
| P1fix | Same as P1, but each transaction also locks the actor's own row FOR UPDATE and re-reads it | The second transaction waits, then finds its actor gone: no change. Original Admin plus the first replacement remain |
| P2 | Bootstrap on an empty `users` table: SERIALIZABLE and READ COMMITTED transactions each insert 2 Admins at once (as `postgres`) | **4 active Admins committed** → F-4 |
| P2 | Same, both SERIALIZABLE | SSI cancels one; 2 Admins remain (correct) |
| P3a–d | `ALTER TABLE … DISABLE TRIGGER`; `SET session_replication_role = replica`; call `enforce_two_active_admins()` directly; attach it to a temp table's trigger | All refused (not owner; permission denied ×3) |
| P3e–g, P3j | Promote a member alone; deactivate the other Admin alone; insert a third Admin; `SET CONSTRAINTS ALL IMMEDIATE` then a lone promotion | All refused by 0007 with P0001 (3, 1, 3 and 3 Admins respectively); nothing changed |
| P3h–i | `TRUNCATE users`; `DELETE FROM users` | Permission denied |
| P3l | A full replacement at REPEATABLE READ | Refused (the 0007 isolation guard) |
| P3m–n | `has_parameter_privilege('hrdb_app','session_replication_role','SET')`; BEFORE triggers that assign `NEW.role` or `NEW.is_active` | `f`; none |
| P4 | `hrdb_app` privilege inventory | NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION, NOBYPASSRLS, NOINHERIT; no memberships. **Database: CONNECT and TEMP.** Schemas: USAGE on `public` and `hrdb_auth`, CREATE nowhere. Tables: SELECT on all six; DELETE only on `hr_pitch`; 51 column-level INSERT/UPDATE grants. `users` owned by `postgres`, RLS enabled, not forced; every `public` table has RLS. All SECURITY DEFINER functions pin `search_path`. **Three invoker trigger functions do not** (`enforce_team_membership_rules`, `validate_team_ed`, `update_modified_timestamp`) |
| P5 | Apply 0007 and its rollback **without** `--single-transaction` and with `ON_ERROR_STOP` off | Each guard reports its error, then the rest of the script runs anyway: 0007 created the function and 3 triggers; the rollback dropped them → F-3 |
| P6 | Full `pg_restore --single-transaction` of a 0007 database that holds data | OK: 2 Admins, 3 enabled triggers, PUBLIC EXECUTE still revoked |
| P6 | Data-only restore into an empty 0007 database | Fails: `type "user_role" does not exist` (an invoker trigger under pg_restore's empty search_path). Pre-existing; not a documented recovery path |
| P7 | As `hrdb_app`, in one transaction: `CREATE TEMP TABLE users (LIKE public.users)` and `teams`, then insert a 15th member into a full team | **Committed: the team has 15 active members.** The cap trigger read the empty temp tables → F-2 |

---

## 2. Findings

Severity is for this system: about 92 users, one backend, a single database owner.

### F-1. Medium: two Admins replacing each other at once both succeed. Required correction

**Where.** `backend/src/modules/users/users.service.ts:279–330` (`replaceAdmin`).
- Lines 290–293 lock only the outgoing and replacement rows: `WHERE u.id = ANY($1) ORDER BY u.id FOR UPDATE`.
- The actor's authority is checked once, from the session, before the transaction (`assertCan(actor, 'user.manage')`, line 282).

**What happens.** Admin 1 replaces Admin 2 with M1 while Admin 2 replaces Admin 1 with M2.
- The two lock sets, {Admin 2, M1} and {Admin 1, M2}, do not overlap, so neither waits.
- RLS checks each actor per statement, but both actors are still active while the statements run.
- At COMMIT, 0007 counts two active Admins (M1, M2) for whichever commits second, so it allows it.
- Result: both original Admins are gone, and each new Admin was installed by someone who was no longer an Admin when their change committed (P1, both commit orders).

**Why it matters.**
- Q-18 says an Admin is replaced only by the other, active, Admin.
- More concretely, this breaks the purpose of replacement: removing a compromised Admin is not reliable. If Admin 1 removes a compromised Admin 2 while Admin 2 replaces Admin 1, both commit. Admin 1 loses access, and Admin 2's choice becomes an Admin.
- The window is the time between statements, milliseconds, so this is unlikely by accident but reachable on purpose.
- The existing e2e test covers only two replacements of the **same** Admin.

**Correction.**
1. In `replaceAdmin`, lock `{actor, outgoing, replacement}` FOR UPDATE in id order, in the same statement.
2. Then require the actor's row to be visible and an active Admin, otherwise 409 (for example `not_an_active_admin`) or 403.
3. Require both UPDATEs to affect exactly one row. A `rowCount` of 0, which RLS produces once the actor has been deactivated, must abort, not succeed silently.
4. P1fix shows that the lock alone makes the second transaction wait and then find its actor gone.
5. Add a DB-suite or e2e test for the mutual case, with replacements from **two different teams** (the same team is masked by the team-row lock).
6. Apply the same actor re-check to `updateUser` (lines 196–207), where an Admin's own deactivation could race with their edits.

### F-2. Medium (pre-existing; remediation I4 is wrong): `hrdb_app` can shadow `users` or `teams` and bypass the team rules. Required correction

**Where.**
- `public.enforce_team_membership_rules()` and `public.validate_team_ed()` are SECURITY INVOKER, have no `SET search_path`, and name `teams` and `users` without a schema.
- `hrdb_app` has TEMP on the database (from PUBLIC, the default).

**What happens.**
- `pg_temp` is searched first when it is not listed explicitly. A temp table named `users` or `teams` therefore replaces the real one inside these triggers for that session.
- P7 inserted a 15th active member into a full team as `hrdb_app`.
- The same technique should defeat the checks in `validate_team_ed` (not probed separately).
- 0007 itself is **not** affected: it is SECURITY DEFINER, has `search_path = pg_catalog, pg_temp`, and reads `public.users`.

**Why it matters.**
- These triggers are the database's defence when the backend is wrong or compromised.
- Remediation I4 accepted the risk because "`hrdb_app` can't create objects, so the exposure is limited to roles that can". That statement is false: `hrdb_app` creates temp objects. The accepted risk was misjudged.
- Exploiting it requires running arbitrary SQL as `hrdb_app` (SQL injection or a stolen backend credential), hence Medium, not High.

**Correction.**
- Add a new migration, 0008 (do not edit 0001–0006), to the two functions: `ALTER FUNCTION … SET search_path = public, pg_temp` with `pg_temp` explicitly last. Prefer also schema-qualifying `public.users` and `public.teams` in their bodies.
- Do the same for `update_modified_timestamp()` for consistency.
- Consider `REVOKE TEMPORARY ON DATABASE hrdb27 FROM PUBLIC` after confirming the backend never uses temp tables. The seed role needs TEMP for its `pg_temp.seed_*` tables, so grant it TEMP explicitly while provisioning.
- Correct I4 in the remediation report.
- The data-only restore failure in P6 is the same root cause and is fixed by the same change.

### F-3. Low: the guards in 0007 and its rollback stop nothing unless psql stops on the first error. Recommended

**Where.** `db/migrations/20261212_0007_two_active_admins.sql` and its rollback. The guards are DO blocks that raise. The safe command line, with `--single-transaction -v ON_ERROR_STOP=1`, appears only in comments (0007 line 7, rollback line 5).

**What happens.** Run as `psql -f` without those flags, each guard prints its error, and psql then runs the remaining statements in autocommit (P5):
- 0007 created the function and 3 triggers after the single-transaction guard had refused.
- On data that breaks the rule, this would leave 0007 installed in front of invalid data, and every later change to `users` would fail.
- The rollback dropped everything after its guard had refused.

**Correction.**
1. Add `\set ON_ERROR_STOP on` as the first line of both files. psql honours it whatever the command line says.
2. Add a `\if` check that refuses unless the script runs in one transaction. The existing `statement_timestamp()` guard does this only once errors stop the script.
3. These files are not applied anywhere, so editing them is safe. It changes their SHA-256: update `db/CHECKSUMS.sha256`, the plans' pinned table and the throwaway suites' expectations, then repeat this review's checksum step.

### F-4. Low: "SERIALIZABLE is protected by SSI" is not true when isolation levels are mixed. Recommended

**Where.** 0007, comment at line 28, and the function's isolation guard (line 89), which accepts SERIALIZABLE.

**What happens.**
- SSI only detects conflicts among SERIALIZABLE transactions.
- A SERIALIZABLE transaction's deferred check uses its transaction snapshot, which cannot see a READ COMMITTED transaction that committed after that snapshot.
- In the empty-table bootstrap, this committed **4 Admins** (P2).
- Outside the bootstrap, any change that keeps the count at two is additive over separate rows, so no violation was found.

**Who can do it.** Only a role that can insert Admins into an empty table: `postgres`, or the seed role.
- The seed is not exposed: its SHARE ROW EXCLUSIVE lock conflicts with any concurrent INSERT, and it re-checks that the table is empty after locking.
- `hrdb_app` cannot insert into an empty table under RLS.

**Correction.** Simplest: accept only READ COMMITTED in the function, as the backend and `CONCURRENCY_AND_TRANSACTIONS.md` already do. Otherwise, correct the comment and document that SERIALIZABLE is safe only when every concurrent writer is SERIALIZABLE.

### F-5. Informational

1. **Residual removal window (L3 confirmed).** A session that authenticated before `NOLOGIN` keeps its grants until it ends. Removal refuses while it exists, and the revocations happen before `DROP ROLE`. Acceptable.
2. **`pg_hba_file_rules` reads the file, not the loaded rules (M3 residual confirmed).** Run `SELECT pg_reload_conf()` (or confirm no reload is pending) before provisioning.
3. **Advisory lock key `2026121207`.** Q-47 will add another advisory lock. Keep a registry of keys in `CONCURRENCY_AND_TRANSACTIONS.md` so two features never share one.
4. **Message-prefix error mapping.** `translateDbError` maps P0001 by message prefix. This works because `RAISE` text is never translated. Adding a `DETAIL` code or a dedicated SQLSTATE in 0008 would be sturdier.
5. **Restore bypasses 0007.** pg_restore loads data before it creates triggers, so a dump whose data already breaks the rule restores without complaint. `verify_backup.sh`'s data digest would show it. Note this in the recovery plan.
6. **Recovery usage text.** The delete-mode example in `recover_initial_seed.sql` (line 11) omits `confirm_sysid`. Run as written, the script refuses, which is safe; correct the example.
7. **`verify_backup.sh` allowed differences.** `roles` is in `ALLOWED`, so a backup whose role definitions differ would still pass. Acceptable for throwaway restores, as the M1 residual already says.
8. **`hrdb_seed` keeps MAINTAIN** (VACUUM FULL, CLUSTER) for its two-hour life (I1). Accepted. Keep the window short.

---

## 3. Remediation matrix: independent verification

| ID | Verdict | Evidence from this review |
|---|---|---|
| Q-18 database rule (0007) | **Verified, sound** | Full read of 0007 and its rollback. 42/0 suite. P3 bypasses all refused; full restore keeps it locked down. Needs F-3 and F-4 corrections |
| Q-18 backend rules | Verified | e2e 257/257 including the 5 Q-18 tests; code read |
| Q-18 atomic replacement | **Not verified: F-1** | Concurrent replacement of the same Admin is safe; mutual replacement is not |
| Q-18 error mapping | Verified | `pgErrors.ts` read; e2e checks no database text is echoed |
| H1 PII | Verified, residual stands | Seed uses `VERBOSITY terse` and `SHOW_CONTEXT never`, data only via `\copy`; rehearsal V20 and H1 rerun inside 197/0 |
| M1 Backup validation | Verified, residual stands | `verify_backup.sh` read: SHA checked twice, full archive read, throwaway restore, compared with EXPECT; B1–B4 rerun |
| M2 Recovery | Verified | Script read: superuser, target and system identifier, `hrdb_seed` absent, no other sessions, ACCESS EXCLUSIVE locks before the check, dependent-data refusals. C1–C19 rerun. See F-5.6 |
| M3 Password and expiry | Verified, residual stands | Provisioning read (`pg_hba_file_rules` check, 2-hour expiry, 1 connection, no password set by the script); M1–M4, P3, P4 rerun |
| M4 Locale and CSV | Verified | Throwaway helper uses live's locale; rehearsal rerun |
| L1 search_path | Verified for the new scripts | Seed, provisioning, removal, recovery and 0007 pin their paths. The existing triggers do not: F-2 |
| L2 Role reach | Verified | Provisioning post-checks read; P-series rerun |
| L3 Race-safe removal | Verified | Script read: `NOLOGIN` committed first, refusal while sessions remain, revocations, `DROP OWNED`, `DROP ROLE`, post-check in one transaction; Z1–Z7 rerun |
| L4 Email and characters | Verified | Regex and forbidden-character function read; V-series rerun |
| L5 Dry-run and live binding | Verified | `run_seed.py` read: live needs both SHA-256 values; private copy re-hashed; `PGPASSWORD`, `PGOPTIONS`, `PGHOST`, `PSQLRC` and the rest removed from psql's environment; R3, R5, R6 rerun |
| L6 Plan | Verified (checksums) | Pinned table 10/10 |
| L7 Two-Admin docs | Verified | No live "exactly one admin" or "91 users" text found outside marked history |
| L8 Rehearsal guards | **Verified independently** | Port 5433, `abc`, 80, `5498x` and a WORK folder inside the repository were each refused by `tc_guard` |
| L9 `.gitignore` | Verified | `git check-ignore`: seed CSV and TXT files, `tests/db/seed/*.csv` and `hrdb-seed/` ignored; README, `CHECKSUMS.sha256` and `*.example.csv` not ignored |
| I1 Extra powers | Verified, accepted | Grants read; exactly 8 column privileges enforced by the post-check |
| I2 Target check | Verified | `confirm_sysid` compared with `pg_control_system()` in provisioning, removal, seed and recovery |
| I3 Password handling | Verified (code) | `set-hrdb-app-password.ps1`: `log_statement=none` and `log_min_error_statement=panic` per session, `-AppRole` restricted to two names, `PGPASSWORD` removed. Interactive path not run (needs your input) |
| I4 Invoker triggers | **Rationale refuted: F-2** | P7: `hrdb_app` bypassed the 14-member cap with temp tables |
| I5 | Verified | Suites pass |
| I6 CSV formula injection | Verified | The only `downloadFile` call exports the static template |

---

## 4. Newly introduced risks (by this baseline)

1. **F-1** is new. It comes with the replacement endpoint, which did not exist before Q-18.
2. **F-3 and F-4** are new with 0007, but neither is reachable through the backend.
3. 0007 makes every change to `users` take one advisory lock at COMMIT. That serialises all user changes, which is fine at this scale (92 users, low write rate). Any future bulk import of users should run as one transaction, not one per row.
4. 0007 refuses REPEATABLE READ (55000, shown as a 500 by the backend). Any maintenance script at that level will fail, which is safe but surprising. It is documented as remediation risk 1.
5. F-2 is **not** new, but the baseline wrongly records it as low-exposure. That matters before the seed, because the seed relies on the same triggers.

---

## 5. What must happen before another review

**Required:**
1. **F-1.** Lock the actor too and re-check it; require one affected row per UPDATE; add the mutual-replacement test across two teams; re-run the 0007 suite and the e2e tests.
2. **F-2.** Write migration 0008 to pin the search path of the invoker triggers (and decide on revoking TEMP). Run it on a throwaway with the existing suites plus a temp-table shadowing test. Correct I4 in the remediation report.

**Recommended in the same pass:**
3. **F-3.** `\set ON_ERROR_STOP on` in 0007 and its rollback, then re-pin the checksums.
4. **F-4.** Restrict the function to READ COMMITTED, or correct the comment and documents.
5. F-5 items 2, 3 and 6.

None of these touches live data. Do not apply 0007 to `hrdb27` until F-3 and F-4 are settled, because both edit the 0007 file, and its SHA-256 is what the apply plan pins.
