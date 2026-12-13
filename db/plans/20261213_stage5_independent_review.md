# HRDB Stage 5: independent security, migration and production-readiness review

- **Date:** 2026-12-13
- **Branch:** `hrdb/pre-review-baseline`, HEAD `2234c9f`, with the 65 uncommitted Stage 3 and Stage 4 changes in the working tree
- **Kind:** audit only. This report is the only project file this stage writes.
- **Scope:** migrations 0007, 0008 and 0009 and their rollbacks; the audit log; deletion and restore; transfers and handover; export; import; the admin invariant and authentication; the seed and recovery tooling; the test suites; dependencies and documentation.

---

## 1. Executive verdict

**NOT APPROVED** for production, and none of 0007, 0008 or 0009 is approved for the live database in its current form.

The feature work is well built and well tested. Every suite passes on throwaway clusters, and the authentication, CSRF, RLS and per-row checks hold up to direct review. The verdict is driven by these blockers:

1. **The recovery script cannot report a refusal** (F-01, HIGH). Every refusal raises `malformed array literal` instead of its `RECOVER|REFUSED|…` message. It fails closed, so nothing is deleted. But the seed runbook depends on this script, and the rehearsal accepted the wrong failure as a pass.
2. **Rollback order is not enforced** (F-02, HIGH). On a throwaway cluster:
   - the 0008 rollback succeeded while 0009 was applied and silently broke `contact_soft_delete` (`column c.version does not exist`);
   - the 0007 rollback then also succeeded, leaving a schema that 0008 refuses to re-apply on.
3. **Mutual admin replacement is still possible** (F-04, MEDIUM; Stage 2 F-1, still open). Reproduced at the SQL level: the two admins replaced each other at the same time, both commits succeeded, and neither original admin remains.
4. **Temp-table shadowing of two invoker triggers is still open** (F-05, MEDIUM; Stage 2 F-2). Its preconditions were confirmed. It was planned for "0008" but no migration addresses it.
5. **The audit actor can be forged by any session that holds `hrdb_app`** (F-03, MEDIUM). It is stamped from `app.user_id`, which every `hrdb_app` session can set.
6. **Open hygiene items on the migrations** (F-10, F-11, F-12, LOW):
   - 0007 has no `ON_ERROR_STOP` (Stage 2 F-3);
   - its SERIALIZABLE comment is still inaccurate (Stage 2 F-4);
   - 0007, 0008 and 0009 are not pinned in `CHECKSUMS.sha256`, and 0008 and 0009 are not even tracked by git.

The live behaviours were not exercised. Google sign-in, the browser flows against a running server, and any live migration are listed in section 11. A passing throwaway run does not establish that they work in production.

---

## 2. Scope and safety confirmation

| Rule | Held? | How |
|---|---|---|
| No connection to the live `hrdb27` (port 5433) | Yes | Every psql and test run named a throwaway port (5487, 5493, 5494, 5495, 5496, 5497, 5499, 5488/5489). Backend unit tests ran with `DATABASE_URL=postgresql://hrdb_app@127.0.0.1:1/none` and an empty `PGPASSFILE`. `tc_guard` refuses 5433 and any folder inside the repository or OneDrive. |
| 0007, 0008 or 0009 not applied to any live database | Yes | Applied only inside throwaway clusters, which were deleted afterwards. |
| No role created, changed or removed on a live server | Yes | `hrdb_app` and `hrdb_seed` were created only inside throwaway clusters. |
| No seed, recovery or sign-in against a live database | Yes | Seed and recovery ran only in the throwaway rehearsals. There was no Google sign-in. |
| No project file modified, created, deleted or regenerated, except this report | Yes, with one note | `git status` before writing this report showed the same 65 entries as at the start of Stage 5. The frontend `tsc -b` writes its incremental cache to `frontend/node_modules/.tmp/*.tsbuildinfo`, which is git-ignored, and the Stage 4 checks wrote the same files. `vite build` wrote to a scratch `--outDir`, not to `frontend/dist`. |
| No dependency installed, removed or updated | Yes | |
| No commit, amend, push or deploy | Yes | |
| No environment file or credential changed; `postgres` not used for the application or the seed | Yes | `postgres` was used only as the superuser of throwaway clusters, to restore the backup copy and apply migrations, as the migrations require. Application probes ran as `hrdb_app`. |
| Throwaway identity verified before use | Yes | The probe script checks `inet_server_port()` and `data_directory` against the cluster it just started, and checks the backup's SHA-256 (`4a095193…`) before restoring it. |

All probe scripts and logs are outside the repository, in the session scratchpad (`…/scratchpad/s5/`).

---

## 3. Actual test results (Stage 5 runs, 2026-12-13)

| Suite | Environment | Result | Status |
|---|---|---|---|
| `sha256sum -c db/CHECKSUMS.sha256` | repository | 12/12 OK (0001-0006 and rollbacks) | PASS |
| 0007-0009 and their rollbacks against the SHA-256 values in the plans | repository | all 6 match (0007 `f3e5f6a5…`/`e9f4a30e…`, 0008 `c78543f3…`/`9c482d70…`, 0009 `c9764b80…`/`85696a2c…`) | PASS (not pinned, see F-12) |
| `tests/db/stage4/run_stage4_test.sh` (0009) | throwaway :5494 | 82 passed, 0 failed | PASS |
| `tests/db/contact_integrity/run_contact_integrity_test.sh` (0008) | throwaway :5496 | 57 passed, 0 failed | PASS |
| `tests/db/admin_invariant/run_admin_invariant_test.sh` (0007) | throwaway :5495 | 42 passed, 0 failed | PASS |
| `tests/db/seed/run_seed_rehearsal.sh` (at 0007) | throwaway :5499 | 197 passed, 0 failed | PASS, but see F-01: it accepts a broken refusal path |
| Seed rehearsal with 0008 and 0009 applied (scratch copy of the runner) | throwaway :5497 | 196 passed, 1 failed (S1) | EXPECTED DIFFERENCE: S1 compares the schema with the pre-0009 live baseline, and 0009 changes it by design |
| Backend integration at 0009 | throwaway :5493 | 5 files, 72 tests passed | PASS |
| Backend integration at 0008 | throwaway :5493 | 5 files, 72 tests passed | PASS |
| Backend e2e | throwaway :5493 | 2 files, 309 tests passed | PASS |
| Backend unit (`vitest run test/unit`) | dead `DATABASE_URL` | 23 files, 565 tests passed | PASS |
| Backend `tsc --noEmit` | — | exit 0 | PASS |
| Frontend `node scripts/check-ts-inputs.mjs` | — | exit 0 | PASS |
| Frontend `tsc -b` | — | exit 0 | PASS |
| Frontend `vite build --outDir <scratch>` | — | built; chunk-size warning only | PASS |
| Frontend tests (`node --test test/*.test.ts`) | — | 141 passed, 0 failed | PASS |
| Frontend `oxlint` | — | exit 0, 9 warnings (the same count as at HEAD) | PASS |
| Stage 5 probes (section 4 and the findings) | throwaway :5487 | see each finding | informational |
| Google sign-in, browser flows, live migration | — | not run | NOT VERIFIED |

---

## 4. Migration-by-migration review

### 0007: `20261212_0007_two_active_admins.sql` (156 lines; rollback 39)

| Point | Assessment |
|---|---|
| Pre/postconditions | Good. It checks for postgres, one transaction, 0006 present, 0007 absent, and data that is either empty or exactly two active admins. It post-checks the objects it creates. |
| Objects | Three DEFERRABLE INITIALLY DEFERRED constraint triggers on `users`: INSERT; UPDATE OF role, is_active (only when an admin is involved); DELETE (of an admin). One SECURITY DEFINER function, owned by postgres, with `search_path = pg_catalog, pg_temp` and PUBLIC EXECUTE revoked. Advisory lock `2026121207`; REPEATABLE READ is refused (55000). |
| Transaction safety | It runs in one transaction **only if the operator passes `--single-transaction`**. **The file has no `\set ON_ERROR_STOP on`** (line 1; Stage 2 F-3, still open). Without it, a failed pre-check aborts the transaction but psql carries on and exits 0, so the run looks successful. |
| Idempotency | A second run is refused by "0007 absent". |
| Permissions and ownership | Correct. `hrdb_app` cannot call the function or disable the triggers (the H tests in the invariant suite). |
| Compatibility | `UPDATE OF role, is_active` would not fire if a BEFORE trigger changed those columns. No current BEFORE trigger on `users` does: `enforce_team_membership_rules` only reads them. TRUNCATE is not covered, which is acceptable because an empty table is an allowed state. The line-28 comment "SERIALIZABLE is protected by SSI" is inaccurate when isolation levels are mixed (Stage 2 F-4, still open). |
| Rollback | Drops only 0007 objects; no data is lost. **It does not check that 0008 and 0009 are absent** (F-02). |
| Rollback destroying data or audit | No. |
| Ordering | Forward order is enforced (0006 must be present). Rollback order is not (F-02). |
| Checksums | They match the documented values, but are not pinned in `CHECKSUMS.sha256` (F-12). The file is committed in HEAD. |

**Readiness:** not ready. It needs the F-10 and F-11 edits, a re-pinned checksum and its own approval.

### 0008: `20261213_0008_contact_integrity.sql` (205 lines; rollback 57)

| Point | Assessment |
|---|---|
| Pre/postconditions | Good: `ON_ERROR_STOP`, postgres, one transaction, 0007 present, 0008 absent. The canonical-phone pre-check reports counts only, never values. |
| Objects | CHECK `contacts_phone_canonical`. BEFORE trigger `trg_contacts_blacklist_guard` (definer, pinned search_path; a superuser session with a null role is allowed). Column `version` with CHECK; invoker bump trigger with pinned search_path; `hrdb_app` may read `version` but not write it. |
| Transaction safety and idempotency | Good. |
| Compatibility | The backend since Stage 3 reads `contacts.version`, so the backend needs 0008. **Stage 2 F-2 (temp-table shadowing) was meant for 0008 and is not in it** (F-05). |
| Rollback | Drops the CHECK, the guard and the `version` column. The version values are lost, which is acceptable because they are derived. **It does not refuse while 0009 is applied.** Probe P2a: the rollback ran and reported "done", 0009's objects remained, and `contact_soft_delete` then failed with `column c.version does not exist` (F-02). |
| Ordering | Forward order is enforced; rollback order is not. |
| Checksums | They match; not pinned. The file is untracked in git (F-12). |

**Readiness:** not ready. It needs the F-02 rollback guard, then a pinned checksum and its own approval, after 0007 and the F-2 fix.

### 0009: `20261213_0009_audit_and_contact_lifecycle.sql` (615 lines; rollback 148)

| Point | Assessment |
|---|---|
| Pre/postconditions | Good: `ON_ERROR_STOP`, postgres, one transaction, 0008 present, 0009 absent. |
| Audit table | CHECKs on action and entity; details at most 262,144 bytes; actor and time stamped by a SECURITY DEFINER BEFORE INSERT trigger. BEFORE UPDATE, DELETE and TRUNCATE triggers refuse changes for every role. RLS: SELECT for admins only; INSERT for five application actions, each limited by role. Grants: SELECT and INSERT (action, entity_type, entity_id, details) only. `actor_id` deliberately has no foreign key, so deleting a user keeps its history. |
| Admin-change triggers | `audit_admin_change` (definer) on `users`, `teams` and `hr_pitch` records changes as "changed", never their values, and never `google_sub`. A first sign-in is recorded as `user.linked`. |
| Soft deletion | Columns plus CHECK; the phone and email unique indexes become partial (rebuilt inside the transaction, so the table lock is held only for the migration). The SELECT and UPDATE policies hide deleted rows. `contact_soft_delete`, `contact_restore` and `contacts_deleted_list` are definer functions with pinned search_path and EXECUTE for `hrdb_app` only; each checks role and team itself. An AFTER UPDATE OF `deleted_at` trigger writes the audit row. `deleted_by` is ON DELETE RESTRICT. |
| Uploads | `import_key` UNIQUE; a member branch in the INSERT policy. |
| Idempotency | A second run is refused. |
| Compatibility | The backend's Stage 4 routes need 0009; everything else runs at 0008 (integration passes at both). Seeding after 0009 works and writes `user.created` and `team.created` audit rows (seed rehearsal at 0009: 196/1, the expected S1 difference). |
| Rollback | It refuses while any contact is soft-deleted, any import key exists, or audit rows exist, unless `-v allow_audit_drop=yes`, which must match exactly (probe P6: `YES`, `true`, `1` and `y` all refused). With the flag it runs `DROP TABLE public.audit_log` (rollback line 131): **every audit row is destroyed irreversibly**, and the append-only triggers do not apply to DROP. Nothing requires an export or a backup first (F-06). After any real activity (seed audit rows, one deletion, one import) the rollback is effectively one-way. |
| Ordering | Forward order is enforced. 0009 is the last migration, so there is nothing to check after it. Its rollback is safe to run only first, and the other rollbacks do not check for it (F-02). |
| Checksums | They match; not pinned; the file is untracked in git (F-12). |

**Readiness:** not ready. It needs F-02 (the guards belong in the 0008 and 0007 rollbacks), the F-06 runbook, F-03 accepted or mitigated, a pinned checksum and its own approval, after 0008.

---

## 5. Findings

Severity is the combined impact and likelihood for this deployment: an internal Google Workspace application, one backend, one PostgreSQL cluster, and an operator who runs migrations by hand.

### F-01 (HIGH): the recovery script raises `malformed array literal` instead of its refusal

- **Files:**
  - `db/seed/recover_initial_seed.sql:96,101,106,109,112,115,118,121,124,127,130` (every `problems := problems || …` line);
  - the declaration `problems text[] := '{}'` at line 90;
  - the assertions in `tests/db/seed/run_seed_rehearsal.sh`.
- **Reproduction:**
  - Probe P5a (throwaway): `DECLARE p text[] := '{}'; … p := p || 'contacts exist';` gives `ERROR: malformed array literal: "contacts exist"` (SQLSTATE 22P02).
  - P5b (`'…'::text`), P5c (`array_append`) and P5d (`format(…)`, which already returns text) all work.
  - Stage 4 saw the same error in the seed rehearsal's refusal cases.
- **Detailed analysis:** section 7.
- **Impact:** in check mode and in delete mode, every refusal ends in a generic error with no reason. The operator cannot tell which precondition failed and may be tempted to delete data by hand. The rehearsal passes today because it treats any failure as a refusal.
- **Likelihood:** certain, whenever any refusal condition other than the `format()` one at line 109 is true.
- **Fail-closed:** yes. The exception aborts the transaction and psql stops (`ON_ERROR_STOP`). Nothing is deleted (section 7).
- **Correction:** given in section 7.
- **Regression tests:** given in section 7.

### F-02 (HIGH): rollbacks do not refuse while a later migration is applied

- **Files:**
  - `db/rollback/20261213_0008_contact_integrity.down.sql:29` checks only that 0008 is applied, then line 38 runs `DROP COLUMN version`;
  - `db/rollback/20261212_0007_two_active_admins.down.sql:21` checks only that 0007 is applied.
- **Reproduction** (probe P2, throwaway with 0005-0009 applied and one contact):
  1. P2a: the 0008 rollback ends with `NOTICE: rollback of 0008: done`. Afterwards `audit_log` and `contact_soft_delete` still exist, and `contacts.version` does not.
  2. P2b: `contact_soft_delete(…)` as an admin gives `ERROR: column c.version does not exist`. Through the API, deletion, restore and every versioned edit would fail with 500 (`42703` is unmapped).
  3. P2c: the 0007 rollback then also succeeds.
  4. P2d: re-applying 0008 is refused with `migration 0007 must be applied first`, so recovery requires undoing steps by hand.
- **Impact:** a silently broken schema; plpgsql bodies have no dependency tracking, so the server cannot catch this.
- **Likelihood:** low, but the scenario is an operator rolling back under pressure, which is when it matters.
- **Correction:**
  - In the 0008 rollback's pre-check, refuse when any 0009 object exists: `public.audit_log`, `contacts.deleted_at`, `public.contact_soft_delete(uuid,integer,text)` or `uploads.import_key`.
  - In the 0007 rollback, refuse when any 0008 object exists (`contacts_phone_canonical`, `contacts.version`, `trg_contacts_blacklist_guard`) or any 0009 object exists.
  - Each message should name the rollback to run first.
  - 0007 is committed and its checksum is documented, so changing its rollback means re-pinning that checksum. Do this before the first live apply, while nothing has been applied yet.
- **Regression tests:**
  - In `run_contact_integrity_test.sh` M-group (or a new cross-migration group): apply 0005-0009, run the 0008 rollback, expect it refused and every object unchanged (fingerprint equal).
  - Same for the 0007 rollback with 0008 applied, and with 0008 and 0009 applied.
  - Then the correct order (0009, 0008, 0007) succeeds and the final schema equals the 0006 baseline.

### F-03 (MEDIUM): the audit actor is forgeable by any `hrdb_app` session

- **Files:**
  - `backend/src/db/transaction.ts:97` sets `set_config('app.user_id', …, true)`;
  - the identity functions `current_app_user_id()` / `current_app_user_role()` (pre-0009 schema);
  - the 0009 stamp trigger and `audit_log_insert_policy`;
  - `backend/src/modules/audit/audit.service.ts:16-18` and `db/README.md` row 0009 both say actor and time "cannot be supplied".
- **Reproduction** (probe P3, as `hrdb_app` on a throwaway):
  1. `BEGIN; SELECT set_config('app.user_id', '<an admin's id>', true); INSERT INTO public.audit_log (action, entity_type, entity_id, details) VALUES ('contacts.exported','export',NULL,'{"row_count": 999, "note": "forged"}'); COMMIT;`
  2. The row was stored with `actor_id` = that admin's id.
  3. Without `app.user_id` the insert is refused by RLS (P3b), and a member identity sees 0 audit rows (P3c).
- **Impact:**
  - Whoever holds the `hrdb_app` credential, or achieves SQL injection or code execution in the backend, can act as any user, under RLS and in the audit log. They can also write application events with fabricated details (counts, reasons, ids).
  - The HTTP API cannot do this; the claim holds only for HTTP clients.
  - This is the same trust model as all of RLS here (Stage 2 F-2 threat model). The audit log adds no independent evidence against a compromised backend.
- **Likelihood:** low; it needs a backend or credential compromise first.
- **Correction (choose one, by design decision):**
  - (a) Document it plainly. Change "cannot be supplied" to "is stamped from the session identity the backend sets; a compromised backend or `hrdb_app` credential can forge it". Keep server logs (sign-in and request logs with user ids) in a separate store as corroboration.
  - (b) Stronger: bind the identity to the session token. Have the backend call a SECURITY DEFINER `hrdb_auth.assume_session(token_hash)` that validates an active session and sets a definer-only setting, and make the identity functions read that instead of a GUC that `hrdb_app` can write. This is a larger change and needs its own migration and review.
- **Regression tests:**
  - (a) A DB test that documents the behaviour, so a change to it is noticed.
  - (b) As `hrdb_app`, `set_config('app.user_id', …)` without a session must give no identity and no audit insert.

### F-04 (MEDIUM): two admins can replace each other at the same time (Stage 2 F-1, still open)

- **File:** `backend/src/modules/users/users.service.ts:291-295` locks only the outgoing and the replacement rows (`FOR UPDATE`), not the actor's own row, and does not re-check that the actor is still an active admin.
- **Reproduction** (probe P1, SQL equivalent of `replaceAdmin`, two parallel `hrdb_app` sessions):
  - A1 replaces A2 with M1, holding its transaction open for 3 s; A2 replaces A1 with M2 meanwhile.
  - Both committed with no error.
  - Final state: A1 and A2 inactive admins, M1 and M2 active admins.
  - The 0007 invariant holds (2 active admins), so the database is consistent, but each admin removed the other. Under the policy, an admin who has just been deactivated should not be able to complete an admin action.
- **Note:** the probe ran the service's SQL directly, not through HTTP, so the request path (session resolution) was not part of the race. A session is resolved at the start of the request, so the HTTP race window is the same.
- **Impact:** both original admins are locked out, and control passes to two people each chosen by a now-removed admin.
- **Likelihood:** low; it needs both admins acting within the same second or so.
- **Correction:**
  - In `replaceAdmin`, lock all three rows (actor, outgoing, replacement) in id order with `FOR UPDATE`.
  - After the lock, require the actor to be an active admin (`403 not_an_active_admin`).
  - The second transaction then waits, sees the actor inactive and is refused.
- **Regression tests:**
  - Add a parallel-connection case to `run_admin_invariant_test.sh` K-group.
  - Add a backend integration test with two `replaceAdmin` calls in parallel.
  - In both, exactly one succeeds and one original admin remains.

### F-05 (MEDIUM): temp-table shadowing of invoker triggers (Stage 2 F-2, still open)

- **Objects:** `public.enforce_team_membership_rules()` and `public.validate_team_ed()`. Probe P7: `secdef=false`, `proconfig=<none>`. Both name `teams` and `users` without a schema. `hrdb_app` has TEMP on the database (P7: `t`). No migration 0007-0009 touches either function (`grep` finds no reference).
- **Reproduction:** see Stage 2 report F-2. Its preconditions are confirmed here; the exploit itself was not re-run in Stage 5.
- **Impact:** a session with `hrdb_app` can create `pg_temp.teams` and `pg_temp.users`. These come first in the default search path, so they can make the membership and ED checks read fake data, for example to exceed 14 members or to make a non-ED a team ED.
- **Likelihood:** low; it needs SQL as `hrdb_app`.
- **Correction:** a new migration 0010 (do not edit applied ones):
  - `ALTER FUNCTION … SET search_path = pg_catalog, public, pg_temp`, putting pg_temp explicitly last;
  - schema-qualify every table in both bodies with `CREATE OR REPLACE`;
  - optionally, `REVOKE TEMP ON DATABASE … FROM PUBLIC` and grant it back only where it is needed.
- **Regression tests:**
  - An X-group test modelled on 0008's B and X tests: as `hrdb_app`, create temp `teams` and `users` and attempt a 15th member and a non-ED team ED. Both must be refused.
  - The function's `proconfig` must contain the pinned path.

### F-06 (MEDIUM): `allow_audit_drop=yes` destroys the audit log without proof of export

- **File:** `db/rollback/20261213_0009_audit_and_contact_lifecycle.down.sql:19-22,52-53,131`.
- **Reproduction:** read the file. Probe P6 confirms the flag must be exactly `yes`. Probe P4 confirms that `postgres` can also delete audit rows with `session_replication_role = replica` or `DISABLE TRIGGER`, and can `DROP TABLE` it (all rolled back in the probe). `hrdb_app` cannot set `session_replication_role` (P4d).
- **Impact:**
  - Once real activity exists, rolling back 0009 means losing the audit history, unless the operator exports it by hand first.
  - The superuser bypass is inherent and is already documented in `db/README.md`.
- **Likelihood:** low.
- **Correction:**
  - Document 0009 as one-way once any audit row exists. The rollback is for the window right after applying, and a full backup must be taken immediately before applying 0009.
  - Optionally, have the rollback refuse unless `audit_export_sha256` is also given, and matches a `\copy` export made by a companion script.
- **Regression tests:** the existing M-group rollback guards; add one that the export check is enforced, if adopted.

### F-07 (LOW): handover can leave a contact on a deactivated owner

- **File:** `backend/src/modules/contacts/transfers.service.ts:125` (`FOR UPDATE OF c` locks only the contacts that exist) and 203-207 (deactivation in the same transaction).
- **Reproduction** (probe P11):
  1. An admin session locks M3's contacts (1 row) and sleeps 3 s.
  2. Meanwhile M3 inserts a new contact and commits; the insert is not blocked.
  3. The admin session then moves the locked contact and deactivates M3.
  4. Result: M3 is inactive and still owns 1 contact; M4 owns 1.
- **Note:** this was SQL-equivalent, not through HTTP. The real service would detect the new contact only if it arrived before the commit's lock, through the token recompute.
- **Impact:** an active contact owned by an inactive user, which the handover promised could not happen. An admin can still see and reassign it, and no data is lost.
- **Likelihood:** low.
- **Correction:**
  - Before locking the contacts, lock the from-owner's `users` row `FOR UPDATE`, or `FOR NO KEY UPDATE`, which is enough to conflict with the FK `KEY SHARE` lock a contact insert takes on its owner.
  - Then a concurrent insert for that owner waits until the handover commits. After that, the owner is inactive. `current_app_user_role()` returns NULL for an inactive user, so the member's own insert fails the insert policy. Whether an admin or ED may still insert for an inactive owner, under 0005's ownership rules, was not re-checked here.
  - Also add a final check before commit: `SELECT count(*) FROM contacts WHERE owner_id = from AND deleted_at IS NULL` must be 0 when deactivating.
- **Regression test:** two parallel sessions as above in a backend integration test; the insert waits and is then refused, or the handover fails as stale.

### F-08 (LOW): import replay is checked before the file and token, and the key is not bound to its user or file

- **File:** `backend/src/modules/contacts/import.service.ts:396-404`.
- **Behaviour:**
  - A commit whose `importKey` is already in `uploads` returns `replayed: true` with the earlier upload's totals, before the file is parsed and the token checked.
  - The same key with a different file therefore reports success and imports nothing.
  - Under RLS, an admin's lookup can see another user's upload, so an admin reusing a key gets that upload reported as their replay.
  - A key used by another member is invisible, and the insert gets 409 `import_key_used`.
- **Note:** found by reading the code; not probed through HTTP.
- **Impact:** misleading UI result. No data is imported twice and none is lost, and keys come from `crypto.randomUUID()` in the client.
- **Correction:**
  - Store the token, or a SHA-256 of the file, plus the actor, on `uploads`, through a new column in a later migration.
  - On replay, require the same actor and token; otherwise return 409 `import_key_used`.
  - Until then, check the token before the replay lookup.
- **Regression tests:**
  - Same key with a different file gives 409.
  - Same key from a different admin gives 409.
  - The same request repeated is still `replayed: true`.

### F-09 (LOW): the import rate limit is per process and in memory

- **File:** `backend/src/modules/contacts/import.service.ts:147-170` (30 previews or commits per user per 10 minutes).
- **Production implications:**
  - It resets on every restart or deploy.
  - With N backend processes the effective limit is N × 30.
  - Replays are not counted (line 403 returns before `take`).
  - It is not a security boundary, but it is the only brake on the most expensive endpoint (8 MiB bodies, 5,000 rows, a rolled-back insert per preview).
- **Correction:**
  - For a single process, document it.
  - For more than one process, store the hits in PostgreSQL (one row per user per window), or put a limit at the reverse proxy.
- **Regression test:** the existing unit tests cover the limiter. Add one for the chosen shared store, if adopted.

### F-10 (LOW): 0007 lacks `\set ON_ERROR_STOP on` (Stage 2 F-3, still open)

- **File:** `db/migrations/20261212_0007_two_active_admins.sql:1`. The file starts with a comment block; there is no `\set ON_ERROR_STOP` anywhere.
- **Impact:** run as documented (`psql --single-transaction`), a failed pre-check aborts the transaction and the final COMMIT becomes a ROLLBACK, so nothing changes. But psql exits 0 and the remaining statements print errors that are easy to misread as success. Run without `--single-transaction`, statements after a failure would run individually.
- **Correction:** add `\set ON_ERROR_STOP on` as the first non-comment line, matching 0008 and 0009, and re-pin the checksum. This is allowed because 0007 has never been applied.
- **Regression test:** M-group, which runs 0007 with a failing pre-check without `-v ON_ERROR_STOP=1` and expects a non-zero exit.

### F-11 (LOW): 0007's SERIALIZABLE comment is inaccurate (Stage 2 F-4, still open)

- **File:** `db/migrations/20261212_0007_two_active_admins.sql:28`.
- **Problem:** SSI protects only transactions that all run at SERIALIZABLE. A SERIALIZABLE transaction racing a READ COMMITTED one is still protected here, by the advisory lock and the re-count, not by SSI.
- **Correction:** correct the comment, or refuse SERIALIZABLE as well, so that only READ COMMITTED is allowed.
- **Regression test:** the K-group runs parallel transactions at mixed isolation levels.

### F-12 (LOW): 0007-0009 are not pinned, and 0008 and 0009 are untracked

- **Files:** `db/CHECKSUMS.sha256` (12 entries, 0001-0006 only); `git status` (0008, 0009 and their rollbacks are `??`).
- **Impact:** nothing stops a migration from being edited after review. The values documented in `db/README.md` and the plans are the only reference.
- **Correction:** after F-02, F-10 and F-11, add all six files to `CHECKSUMS.sha256` and commit them with it, so the approved bytes are what gets applied.
- **Regression test:** the checksum check, before any apply.

### F-13 (LOW): a NUL character in any text field gives a 500

- **Files:**
  - `backend/src/modules/contacts/contacts.schemas.ts:38,41-54`: zod strings allow `\u0000`;
  - `backend/src/db/pgErrors.ts:66-104` has no case for `22021`;
  - `import.service.ts`: only the file name is cleaned (line 86).
- **Reproduction:** probe P8: PostgreSQL refuses `'HR\u0000Name'` with `22021 invalid byte sequence for encoding "UTF8": 0x00`. That code is unmapped, so the API answers `500 internal_error` with no details (`plugins/errors.ts:47-50`). The same applies to a CSV cell containing NUL.
- **Impact:** a noisy 500 and a warning log line instead of a 422. Nothing is leaked or stored.
- **Correction:**
  - Refuse control characters other than tab and newline in the zod field schemas (`.refine(s => !/[\u0000]/.test(s))` at minimum).
  - Map `22021` to 422 `invalid_value`.
- **Regression tests:** unit tests for the schema; an e2e test where a create with `\u0000` gets 422; an import preview with a NUL cell reports that row invalid.

### F-14 (LOW): gaps in audit coverage

- **Not in `audit_log`:**
  - single-contact reassignment (`PATCH /contacts/:id` owner change);
  - contact create and edit;
  - status changes (only `status_history`);
  - manual upload records (`POST /api/uploads`);
  - denied sign-ins (Q-35);
  - TRUNCATE on `users`, `teams` and `hr_pitch` (superuser only).
- **Status:** Q-35 is documented as not implemented (Stage 4 report, lines 86 and 339). Sign-in refusals reach the application log only (`auth.routes.ts:127`).
- **Impact:** the admin "activity" view is not a complete record of who changed what. Contact changes are partly in `status_history`.
- **Correction:** decide per item. The cheapest are an AFTER UPDATE OF `owner_id` trigger on `contacts` (audit `contact.reassigned`) and a Q-35 branch in the insert policy for a definer `hrdb_auth` function.
- **Regression tests:** one per added event, modelled on the stage4 A-group.

### F-15 (LOW): outdated documentation and an unused dependency

- **Outdated documentation:**
  - `frontend/README.md:7` says the frontend runs "on mock data; backend (Supabase) integration pending".
  - `frontend/GUIDE.md:23-24,49-55` describes `src/mocks/`, `api/mockDb.ts` and "Connecting Supabase". Those files no longer exist, and following the steps would add a Supabase client.
  - `frontend/CONTRACT.md:3-4,70` describes mock data and `TODO Supabase` bodies.
  - `database-design/AUDIT_AND_HISTORY.md:21,38` says a contact change is never written to `audit_log`, and that deletion goes to `contact_history`. 0009 writes `contact.deleted` and `contact.restored` to `audit_log`, and there is no `contact_history` table.
  - `supabase/` is correctly marked historical in the root `README.md:27`.
- **Unused dependency:** `papaparse` and `@types/papaparse` remain in `frontend/package.json:14,23` and the lockfile (5.7.1). Nothing under `frontend/src` or `frontend/test` imports it. `package.json` and the lockfile have no uncommitted changes, and no dependency was added in Stages 3-4.
- **Impact:** misleading setup instructions for a new maintainer, and an unused package in the supply chain.
- **Correction:** rewrite the three frontend docs for the real backend (cookie sessions, CSRF header, `/api` routes from the OpenAPI document); align the design docs with 0009; remove papaparse with approval.
- **Regression test:** none; `npm ls` and a grep in CI.

### Informational

- **I-1:** `contact_restore` does not check that the owner is still active. A restored contact may belong to an inactive user; the admin can reassign it.
- **I-2:** Export formula escaping prefixes `= + - @ tab CR` with an apostrophe. It does not cover leading spaces or full-width variants (`＝`), and it changes the cell value. This is acceptable for spreadsheet safety, but it is not a perfect round trip.
- **I-3:** The export Owner column falls back to the owner's email when the name is null, including in ED exports. EDs can already see their team's emails.
- **I-4:** Deletion has no separate server-side "confirm" flag; the reason (3-500 characters) and `version` are the confirmation. This is acceptable.
- **I-5:** The Stage 2 F-5 items are unchanged, including the recovery usage example at `recover_initial_seed.sql:11`, which omits `confirm_sysid` for delete mode. The script itself requires it (line 54), so the example would be refused.
- **I-6:** The superuser can bypass every database control (P4). This is documented, and it is why the operator account must not be used by the application.
- **I-7:** Authentication reviewed and found sound:
  - `backend/src/auth/google.ts:122-158` checks the signature through the official library; issuer from an explicit list; audience; 60 s clock tolerance; `email_verified === true`; the email's domain and `hd` both `svce.ac.in`.
  - `hrdb_auth.login_google` (`0003:159-262`) links `google_sub` only on first sign-in, by an exact single email match, and only to an active, unlinked user. It refuses an ambiguous email, a different linked subject, and an email changed after linking. UNIQUE (`google_sub`) closes the race. Every refusal returns before any write.
  - Cookie: HttpOnly, SameSite=Strict, and Secure is forced in production (`config/env.ts:189-191`).
  - CSRF: an Origin allowlist on every unsafe method, including `/auth/google`, plus an HMAC token bound to the session and compared in constant time (`plugins/auth.ts:81-116`, `auth/sessionToken.ts:35-44`).
  - Remaining risk, by design: whoever first signs in with a pre-registered `@svce.ac.in` address owns that HRDB account. That is the Workspace's control.
- **I-8:** Equal admin permissions hold: `policy.ts` has no admin-to-admin distinction, and the contract tests check the 20 actions.

---

## 6. Per-area conclusions (the brief's checklist)

| Area | Conclusion |
|---|---|
| Audit: who inserts, triggers | DB triggers for users, teams, pitch and contact deletion; the backend for five application events, limited by role in RLS. Good. |
| Forgery of actor or time | Not possible over HTTP. Possible with `hrdb_app` SQL (F-03). |
| Update or delete by roles; owner bypass | Refused for every role, including `hrdb_app`. The superuser can bypass (P4, I-6). |
| Same-transaction writes; failed operations | Application events are inserted in the same transaction as the action (`audit.service.ts:36-46`), so a failed action leaves no row. Export writes its row only after the query succeeds; a too-large export is refused before. |
| Sensitive data | Only ids, roles, counts, reasons and "changed" markers. No HR values, `google_sub` or tokens (stage4 A-group). |
| Admin-only read | RLS SELECT for admins only; members and EDs see 0 rows (P3c). |
| Coverage | Gaps in F-14. |
| Deletion and restore by direct API call | Role and team checks are inside the definer functions, not only in the route. A member's direct call, a Blacklisted contact, a stale version and a cross-team ED are all refused (stage4 D-group, e2e). |
| Transfers and handover | All or nothing, locked in id order, stale-token refusal, reason rules. Race: F-07. Concurrent selected-transfer commits are serialised by the row locks; covered by integration tests, not re-probed here. |
| Export | ED limited to their own team; admin chooses all or one team; deleted rows excluded by RLS; 50,000 cap; audited; formula escaping (I-2). |
| Import | Strict parser and limits; every row validated with the same schema as the API; preview in a rolled-back transaction; commits serialised; idempotent key (F-08); NUL (F-13); rate limit (F-09). |
| Admin invariant | Exactly two active admins at COMMIT (0007). Atomic replacement. Concurrent replacement of the same admin is serialised. Mutual replacement is not (F-04). |
| Google identity and first-login linking | Sound (I-7). |
| Session and CSRF | Sound (I-7). |
| Failed sign-in creates nothing | Confirmed by reading `login_google`: every refusal returns before the session INSERT and the link UPDATE. |
| Q-35 omission | Documented (Stage 4 report lines 86, 339). |

---

## 7. Recovery defect analysis (F-01)

**Exact cause.**
- `problems` is declared `text[]` (line 90). Each refusal appends with `problems := problems || '<text>'`.
- The right-hand literal has type `unknown`. For `text[] || unknown`, PostgreSQL's operator resolution prefers `anyarray || anyarray` (`array_cat`), because an unknown literal can be coerced to the left operand's type. So it tries to parse `'the seed role …'` as a `text[]` literal.
- That fails because the value does not start with `{`, giving `22P02 malformed array literal`. P5e shows the other side: a literal that does start with `{` (`'{a,b}'`) is silently parsed as an array of two elements.
- The one `format(…)` branch (line 109) works, because `format` returns `text`, which resolves to `array_append`.

**Fail-closed?** Yes.
- The error is raised inside the `DO $check$` block before any DELETE.
- `\set ON_ERROR_STOP on` (line 31) makes psql stop.
- The transaction (`BEGIN` or `BEGIN READ ONLY`) is never committed; psql exits non-zero at the error.
- In delete mode, the `ACCESS EXCLUSIVE` locks taken at lines 82-85 are released when the session ends.

**Unexpected deletion?** No.
- The deletes (lines 149-150) can only run if the check block completes, which requires `cardinality(problems) = 0`.
- Delete-mode recovery when no condition fails is unaffected by the defect. The Stage 4 rehearsals ran that path: users and teams were emptied and the post-check passed.

**Database identity and migration state.**
- The identity guard is correct: superuser; `confirm_target = <database>@<port>`; `confirm_sysid` equal to `pg_control_system().system_identifier` (lines 52-70, outside the transaction).
- No migration-state check. The script does not check which of 0007-0009 are applied:
  - With 0007: an empty `users` is allowed at COMMIT (comment lines 143-144).
  - With 0008: no effect.
  - With 0009: the deletes fire `audit_admin_change`, writing `user.deleted` and `team.deleted` rows, which remain. `audit_log.actor_id` has no FK, so this works. `contacts.deleted_by` is RESTRICT, but contacts must be absent anyway (line 121).
  - The seed's own audit rows (`user.created`) also remain.
  - The resulting audit trail (created, then deleted) is accurate. The recovery is still possible after 0009 is applied, because none of the script's conditions look at `audit_log`.

**Role permissions.**
- Recovery runs as the superuser by design (lines 59-62, 92-94) and refuses while `hrdb_seed` exists (line 95).
- The seed role (`provision_seed_role.sql:88-98`) has BYPASSRLS. It has only SELECT and MAINTAIN on users and teams, plus column-limited INSERT and UPDATE. It has no DELETE, `CONNECTION LIMIT 1` and `VALID UNTIL` +2 h.
- It cannot run recovery.

**Proposed correction (not applied).**
1. In `db/seed/recover_initial_seed.sql`, replace each `problems := problems || '<text>';` with `problems := pg_catalog.array_append(problems, '<text>'::text);`. Also change the `format()` line to `array_append` for consistency. This changes 11 lines plus 1, and nothing else.
2. In `tests/db/seed/run_seed_rehearsal.sh`, make every recovery-refusal case assert that the output contains `RECOVER|REFUSED|` and the specific reason, and that it does **not** contain `malformed array literal`. Assert the exact reason text for each refusal case:
   - seed role exists;
   - another session connected;
   - empty;
   - too many;
   - linked identity;
   - deactivated;
   - sessions;
   - contacts;
   - status history;
   - uploads;
   - pitch editor.
3. Add a case with two simultaneous problems, expecting both reasons joined by `; `.
4. Add a 0009 variant: seed at 0009, recover, expect `RECOVER|DONE`, users and teams empty, and `audit_log` holding the `user.created` and `user.deleted` rows.
5. Fix the usage example at line 11 to include `confirm_sysid` (I-5).

---

## 8. Production blockers

These must be done before any live change. Each is a separate change needing its own approval.

1. F-01: fix the recovery refusal path and tighten the rehearsal assertions. This is required before the live seed.
2. F-02: rollback guards in the 0007 and 0008 rollbacks.
3. F-10 and F-11: the 0007 edits. Then F-12: pin 0007-0009 and their rollbacks, and commit them.
4. F-04: lock the actor in `replaceAdmin`.
5. F-05: migration 0010 for the invoker triggers.
6. A recorded decision on F-03 (document, or redesign the identity binding), and the F-06 runbook: a backup immediately before 0009, and 0009 treated as one-way.
7. The live items in section 11 verified by the owner: a Google sign-in for each admin independently, and a backup taken and verified before each migration.

The following should be done before go-live, but are not blockers: F-07, F-08, F-13, F-15 (the docs), F-09 if more than one process will run, and F-14 as product decisions.

---

## 9. Readiness and order of 0007, 0008, 0009

| Migration | Ready to apply live now? | Conditions |
|---|---|---|
| 0007 | **No** | F-10 and F-11 edits; rollback guards (F-02); checksum re-pinned and committed (F-12); verified backup; explicit approval. Must come before the initial seed. |
| 0010 (new, F-05) | Does not exist yet | Write it, test it on a throwaway, approve it. Apply after 0007 and before 0008, or immediately after 0008. It touches no 0008 object, so either order works, as long as it is applied before the backend goes live. |
| 0008 | **No** | Rollback guard (F-02); checksum pinned and committed; verified backup; explicit approval; after 0007. The Stage 3+ backend requires it. |
| 0009 | **No** | Pinned and committed; F-06 runbook (backup immediately before; one-way after the first audit row); explicit approval; after 0008. The Stage 4 routes require it. |

**Recommended order:**
1. Verified backup.
2. 0007, corrected.
3. 0010.
4. 0008.
5. 0009.
6. Verified backup.
7. The initial seed, with the fixed recovery script and a backup before it.
8. Deploy the backend.

Seeding after 0009 is supported; the rehearsal passed, apart from the expected S1 schema-baseline difference.

The roll-back order is the reverse (0009, 0008, 0010, 0007), and only while the 0009 rollback's own guards allow it.

---

## 10. Prioritized remediation plan

| # | Item | Size | Proves it |
|---|---|---|---|
| 1 | F-01: `array_append` in the recovery script; exact-reason assertions in the rehearsal | small | the seed rehearsal, with new refusal-reason checks and a 0009 variant |
| 2 | F-02: forward-dependency guards in the 0007 and 0008 rollbacks | small | a cross-migration rollback group: wrong order refused, fingerprint unchanged; right order returns to the 0006 baseline |
| 3 | F-10, F-11: 0007 `ON_ERROR_STOP` and the comment (or refuse SERIALIZABLE) | small | invariant M-group without `-v ON_ERROR_STOP` |
| 4 | F-12: add 0007-0009 and their rollbacks to `CHECKSUMS.sha256` and commit them | small | `sha256sum -c` gives 18/18 |
| 5 | F-04: lock the actor in `replaceAdmin` and re-check it | small | parallel mutual replacement: exactly one succeeds |
| 6 | F-05: migration 0010 pinning search_path and schema-qualifying the two invoker trigger functions | medium | temp-table shadowing X-group; existing suites at 0010 |
| 7 | F-03 decision, plus the doc wording in `audit.service.ts` and `db/README.md` | small (document) or large (session-bound identity) | a DB test documenting the behaviour, or the new identity test |
| 8 | F-06 runbook: backup before 0009, one-way after the first audit row | small | runbook review |
| 9 | F-07: lock the from-owner in handover; zero-remaining check before deactivating | small | a parallel insert-during-handover integration test |
| 10 | F-13: refuse NUL in field schemas; map `22021` | small | unit and e2e tests |
| 11 | F-08: bind the import key to actor and token; check the token before replay | medium (needs a column) | replay tests |
| 12 | F-15: rewrite the frontend docs, align the design docs, remove papaparse (approval needed) | small | grep for Supabase and mock terms; `npm ls` |
| 13 | F-09, F-14: product decisions | — | — |

---

## 11. Not verified

| Item | Why not |
|---|---|
| Real Google sign-in (token verification against Google's keys, `hd`, first-login linking with a real account) | Forbidden in this stage (no sign-in, no credentials). Covered only by unit tests with signed test tokens and by the DB function tests. |
| Any behaviour on the live `hrdb27` (data shape, existing phones against the 0008 CHECK, lock times on the real table size) | The live database must not be touched. The pre-checks are designed to refuse, but they were not run against it. |
| F-04 and F-07 through the HTTP API | Reproduced with the service's SQL in parallel `hrdb_app` sessions, not through two HTTP requests. The SQL race is the same; the request-level timing is not measured. |
| F-05 exploit re-run | Only its preconditions were re-checked (P7). The exploit is in the Stage 2 report. |
| F-08 through the API | Found by code reading. |
| Concurrent selected-transfer commits through HTTP | Covered by the existing integration tests (row locks); not re-probed. |
| Browser behaviour of the Stage 4 pages (delete, deleted list, audit log, transfer, export download, import) against a running backend | No live server was started for this audit. Covered by the frontend contract and API tests (141). |
| Behaviour with more than one backend process (rate limit, session store) | Single-process test environment. |
| Restore of the pre-seed backup on a live server (`pg_restore --clean --single-transaction`) | Live operation; not permitted. |
| Production configuration: `NODE_ENV`, `ALLOWED_ORIGINS`, TLS, reverse proxy, log retention | Not in the repository and not inspected (environment files are out of bounds). |
| The 8 MiB body limit's memory behaviour under concurrent imports | No load test was run. |
