# HRDB Stage 6: critical correctness remediation

Date: 2026-12-13. Branch `hrdb/pre-review-baseline`, HEAD `2234c9f`. Nothing has been committed, pushed or deployed.

**Not production ready.** This stage fixes five defects from the Stage 5 review (`20261213_stage5_independent_review.md`) and tests the fixes on throwaway databases only. Migrations 0007–0010 are still **not applied** to `hrdb27`. Several Stage 5 findings remain open (section 12).

Live safety:
- `hrdb27` (port 5433) was never connected to.
- No live roles were created or changed. No live seed or recovery was run.
- No real sign-in was performed. `postgres` was used only to build and inspect throwaway clusters.
- Every database test ran on a new cluster under a temporary folder. Before connecting, each runner checks the port and `data_directory`. `tc_guard` refuses port 5433 and any folder in the repository or OneDrive.
- Every runner verifies the approved backup's SHA-256 before it restores the backup.

## 1. The five issues

| # | Issue (Stage 5) | Fix |
|---|---|---|
| 1 | **F-04:** two admins could replace each other at the same moment. Each request locked only the outgoing and replacement rows, so both could commit, leaving neither original admin active. | The backend now locks the acting admin's row as well, and checks that the acting admin is still an active admin. New migration 0010 adds a database trigger that makes the same check on every admin change made under an application identity, so direct SQL cannot bypass it either. |
| 2 | **F-02:** the rollback of an earlier migration ran while a later migration that depends on it was still applied. | The rollbacks of 0007, 0008 and 0009 now refuse while any later migration is detected. The refusal names that migration and changes nothing. 0010 has its own rollback with the same guard. |
| 3 | **F-01:** `recover_initial_seed.sql` failed with `malformed array literal` instead of printing its refusal. The rehearsal checks passed anyway, because the error text happened to contain the reason. | `problems := problems \|\| '…'` became `pg_catalog.array_append(problems, '…'::text)` in all 12 places. The rehearsal checks were tightened, and a new runner tests every refusal separately. |
| 4 | **F-07:** a handover could leave a contact with an owner who had been deactivated. Two causes: a contact created for, or given to, the person during the handover; and soft-deleted contacts, which the handover never moved. | The handover locks the person's user row first. It moves deleted contacts through a new admin-only function, and refuses as a whole if anything is left with the person. A 0010 trigger refuses an inactive owner on insert or owner change, after waiting for that owner's row lock. |
| 5 | **F-08:** an import key was not bound to its file or uploader. The same key with a different file was answered as a "replay" of the first import. | The server now computes a fingerprint: SHA-256 over a version tag, the recipient and the CSV text. It is stored as `uploads.import_fingerprint`. A reused key is a replay only when the fingerprint and the uploader both match; otherwise the request gets 409 `import_key_conflict` and nothing is imported. |

## 2. Root causes

1. **Admin replacement.**
   - The check that "the actor is an admin" came from `current_app_user_role()` at the start of the transaction, and that row was never locked.
   - Under READ COMMITTED, request B waits only on the rows it locks. Once A committed, B re-checked those rows, which were still valid, and went ahead.
   - 0007's commit-time count saw two active admins: A's replacement and B's replacement. So it accepted.
   - Two further facts shaped the fix:
     - Inside a trigger, plpgsql takes a fresh snapshot, so a shortcut through `current_app_user_role()` would have reopened the race. The guard therefore always takes the locked check.
     - RLS evaluates against the statement snapshot.
2. **Rollback order.** Each rollback checked only that its own migration was fully present. The project has no migration ledger, so nothing recorded what depended on what.
3. **Recovery.** In PL/pgSQL, `text[] || 'literal'` resolves the unknown-typed literal as `text[]`, which fails to parse. Rehearsal checks C5–C10 matched the reason inside that error message, so they passed falsely.
4. **Handover.**
   - The contact list was read and locked, but the person's user row was not. A concurrent INSERT or reassignment checked "owner is active" (0005's guard) without a lock, before the deactivation committed.
   - Separately, RLS hides soft-deleted contacts from the handover's query, so they stayed with the old owner. A later restore then returned them to an inactive owner.
5. **Import.** The replay lookup matched on `import_key` alone, and `uploads` stored nothing about the file.

## 3. Files changed in Stage 6

New:
- `db/migrations/20261213_0010_concurrency_and_ownership_guards.sql`
- `db/rollback/20261213_0010_concurrency_and_ownership_guards.down.sql`
- `tests/db/stage6/run_stage6_test.sh`
- `tests/db/seed/run_recovery_refusal_test.sh`
- `backend/test/unit/stage6.test.ts`
- `db/plans/20261213_stage6_critical_fixes.md` (this report)

Modified:

| File | Change |
|---|---|
| `db/seed/recover_initial_seed.sql` | `array_append` fix; the delete-mode usage example now includes `confirm_sysid`. |
| `db/rollback/20261212_0007_two_active_admins.down.sql` | Refuses while 0008, 0009 or 0010 is applied. Gains `\set ON_ERROR_STOP on`. |
| `db/rollback/20261213_0008_contact_integrity.down.sql` | Refuses while 0009 or 0010 is applied. |
| `db/rollback/20261213_0009_audit_and_contact_lifecycle.down.sql` | Refuses while 0010 is applied. |
| `backend/src/modules/users/users.service.ts` | `replaceAdmin` locks the actor, outgoing and replacement rows in one `ORDER BY id FOR UPDATE` statement. An actor who is not an active admin gets 403 `actor_not_active_admin`. |
| `backend/src/modules/contacts/transfers.service.ts` | The handover locks the previous owner's user row and moves deleted contacts. It refuses (409 `transfer_stale`) if any contact would remain. The audit details gain `deleted_contacts_moved`. |
| `backend/src/modules/contacts/import.service.ts` | `importFingerprint()`; the replay requires the same fingerprint and uploader; 409 `import_key_conflict`; the fingerprint is stored on insert. |
| `backend/src/db/pgErrors.ts` | `HRD06` → 409 `owner_inactive`, without the database's message. |
| `backend/src/modules/api.routes.ts` | OpenAPI descriptions of the import commit and the transfer commit. |
| `frontend/src/lib/types.ts` | Error codes `import_key_conflict`, `owner_inactive` and `actor_not_active_admin`. |
| `backend/test/unit/adminRule.test.ts` | The fake database now returns the acting admin's row, as the database does. Every expected outcome is unchanged (see section 11, note b). |
| `backend/test/integration/authz.test.ts` | New level `HRDB_EXPECTED_MIGRATION=0010`, with pins for 0010's functions, triggers, constraints and column, read from a throwaway. |
| `backend/test/e2e/authz.e2e.test.ts` | New "Stage 6" block (10 tests). |
| `tests/db/lib/state_pins.sql` | Excludes 0010's own objects, as for 0007–0009. Adds `has0010`. |
| `tests/db/contact_ownership_0005_test.sql` | Grants pin: accepts exactly the reviewed 0010 state (one added grant, INSERT on `uploads.import_fingerprint`). Writable columns: 57 with 0010. |
| `tests/db/session_revocation_0006_test.sql` | Grants pin, as above. |
| `tests/db/seed/run_seed_rehearsal.sh` | C5–C10 require `RECOVER\|REFUSED\|<reason>` and no `malformed array literal`. This tightens the checks. |
| `db/README.md` | 0010 row with SHA-256s; rows for the two new runners. |

The grants pin was proven on a throwaway. Between 0009 and 0010, the only difference in the grants text is `import_fingerprint={hrdb_app=a/postgres}` on `uploads`.

## 4. Database changes

**Migration 0010** (forward-only; 0001–0009 are not edited):
- Functions. All three are SECURITY DEFINER, owned by postgres, with `search_path = pg_catalog, pg_temp`, and PUBLIC EXECUTE revoked.
  - `public.users_admin_actor_guard()`.
  - `public.contacts_owner_active_guard()`.
  - `public.contacts_handover_deleted(uuid, uuid)`: admin only; EXECUTE granted to `hrdb_app`. It refuses a NULL or identical pair of people.
- Triggers on `users`:
  - `trg_users_admin_actor_ins`: BEFORE INSERT, WHEN the new role is admin.
  - `trg_users_admin_actor_upd`: BEFORE UPDATE OF role, is_active, when an admin's role or active flag changes.
- Trigger on `contacts`:
  - `trg_contacts_owner_active`: AFTER INSERT OR UPDATE OF owner_id. Because it runs AFTER, 0005's guard and RLS still refuse first, with their own errors.
- New column `uploads.import_fingerprint text`, with three constraints:
  - `uploads_import_fingerprint_format`: 64 lowercase hex characters.
  - `uploads_import_fingerprint_needs_key`: a fingerprint needs a key.
  - `uploads_import_fingerprint_required` (NOT VALID): a key needs a fingerprint.
  - `hrdb_app` may INSERT the column but not UPDATE it.
- Pre-checks refuse:
  - a run without one transaction;
  - a role other than postgres;
  - 0009 absent;
  - 0010 already applied.
- Post-checks verify:
  - function ownership, paths and grants;
  - three enabled triggers;
  - the column privilege;
  - the three constraints.
- New SQLSTATE `HRD06`.
- The admin-actor guard deliberately raises `42501` (already mapped to 403), so existing callers and tests that expect 42501 for a non-admin are unchanged.

**0010 rollback:**
- Runs as postgres in one transaction, and only when 0010 is wholly applied.
- Takes `LOCK users, contacts, uploads`.
- Refuses while any committed import records a fingerprint, unless `-v allow_fingerprint_drop=yes`. Its message reports a count only.
- Then removes everything 0010 added, and post-checks that it is gone.

**Rollbacks of 0007, 0008 and 0009:** new refusal guards only; their other steps are unchanged. Detected markers:

| Migration | Markers |
|---|---|
| 0010 | Its three functions, or the column. |
| 0009 | `audit_log`, `contact_soft_delete(uuid, integer, text)`, `contact_restore(uuid)`, `contacts.deleted_at`, `uploads.import_key`. |
| 0008 | `contacts_blacklist_guard()`, `contacts_bump_version()`, `contacts.version`, `contacts_phone_canonical`. |

## 5. Was a new migration required?

Yes. Without new database objects there was no way to:
- stop direct SQL from bypassing the admin rule;
- stop a contact from being given to an owner being deactivated;
- move deleted contacts without bypassing RLS;
- store a file fingerprint.

0007 and 0009 (not applied live) were left untouched; the fix was designed forward-only. The rollback files were changed, but only to add refusal guards; their undo steps are unchanged, and none has been run against live.

## 6. Locking and concurrency strategy

All of this applies under READ COMMITTED, the backend's isolation level.

**Admin replacement:**
- The backend runs one statement: `SELECT … WHERE id = ANY(actor, outgoing, replacement) ORDER BY id FOR UPDATE`. Locks are taken in one global order (id), so two replacements cannot deadlock.
- The second request waits, then re-reads the rows. It finds that the actor (or the outgoing admin) is no longer an active admin, and stops with 403 `actor_not_active_admin` or 409 `not_an_active_admin`. It writes nothing.
- The 0010 trigger locks the actor's row FOR SHARE and checks it again on every admin change, so SQL that skips the backend serializes the same way.
- 0007's commit-time count is unchanged and still guarantees exactly two active admins.
- In 6 of 6 simultaneous mutual replacements, exactly one committed and there was no deadlock. The server log showed no `deadlock detected`.

**Handover:**
- Lock order: the person's user row (FOR UPDATE), then their contacts in id order (FOR UPDATE), then the update.
- A concurrent INSERT or reassignment to that person blocks at the FK check or at 0010's FOR SHARE on the same user row. Once the handover commits, the 0010 trigger re-reads the row, sees the person is inactive, and refuses with HRD06.
- If the other change commits first, the handover's token no longer matches and it is refused with `transfer_stale`.
- A deleted contact restored during the handover is caught by the final "nothing left with this person" count, which refuses the whole handover.

**Import:**
- The existing transaction-level advisory lock serializes commits.
- The second of two identical requests sees the first's row and returns it as a replay.

**Lock waits:** a wait longer than the backend's `statement_timeout` (10 s by default) cancels the transaction. Nothing is committed, but the response is a 500 (see section 12).

## 7. Rollback safeguards (tested in `run_stage6_test.sh` M1–M20)

At level 0010:
- The 0009, 0008 and 0007 rollbacks each refuse, name 0010, and change nothing. "Nothing" is measured as a hash of the full schema dump plus every row of every table, taken before and after.
- The 0010 rollback refuses while fingerprints exist, and also changes nothing.
- With `allow_fingerprint_drop=yes`, the 0010 rollback succeeds, and the schema then equals 0009's dump exactly.

At level 0009:
- 0008 and 0007 refuse, naming 0009.
- The 0009 rollback, now the latest, succeeds; the schema then equals 0008's.

At level 0008:
- 0007 refuses, naming 0008.
- 0008's rollback, then 0007's, each return to the earlier schema exactly.

After the full round trip:
- Re-applying 0007–0010 gives exactly the first 0010 schema.
- All eight contacts survived.

Also tested: 0010 refuses without 0009, refuses without a single transaction, and refuses a second run. Each time it creates nothing.

## 8. Recovery refusal coverage

The new `tests/db/seed/run_recovery_refusal_test.sh` (23 checks) runs at level 0010, so the audit log exists and holds the seed's rows.

Each refusal runs in **check mode and in delete mode**. Each run requires:
1. the reason after `RECOVER|REFUSED|`, and never `malformed array literal`;
2. a non-zero exit, and no `RECOVER|DONE`;
3. users and teams unchanged (every row hashed);
4. `audit_log` unchanged (count and every row hashed);
5. the schema unchanged (pg_dump hash).

The project has no migration ledger, so its schema stands in for its migration records.

Refusal conditions covered:

| Group | Conditions |
|---|---|
| Identity, privilege, mode (R1–R5) | No confirm_target or confirm_sysid; confirm_target naming port 5433; a wrong system identifier; an unknown mode; not a superuser. |
| State (R6–R16) | `hrdb_seed` still exists; another session connected; no users or teams; more users than the seed creates; a linked Google identity; a deactivated user; sessions; contacts; status history; uploads; an HR pitch editor. |
| Combined (R17) | Two problems at once: both reasons, in order. |

Then the recovery itself:
- check mode passes and changes nothing (S1);
- delete mode removes exactly the users and teams (S2);
- every earlier audit row is unchanged (S3);
- the recovery is recorded as 5 `user.deleted` rows and 1 `team.deleted` row by a system actor (S4);
- the schema is unchanged (S5).

The full seed rehearsal was also run twice:
- at its own level, using the repository runner;
- at 0010, using a scratch copy with only the migration list and ports changed.

The tightened C5–C10 pass in both runs.

## 9. Handover guarantees

Tested in `run_stage6_test.sh` H1–H11 and in the e2e Stage 6 block.

- A handover moves **all** of the person's contacts: active, Blacklisted (status kept) and soft-deleted (they stay deleted, with a history row each).
- A later restore goes to the new, active owner.
- The person owns nothing afterwards, deleted contacts included, whether they are deactivated in the same step or by a later `PATCH`.
- **All or nothing:**
  - a contact added after the preview, or restored during the handover, refuses the whole handover;
  - the owners of active and deleted contacts, and the person's active flag, are then all unchanged;
  - no audit event is written.
- **Concurrent changes:**
  - a contact created for the person during their handover waits, then is refused (HRD06 → 409 `owner_inactive`);
  - so is a contact reassigned to them;
  - over HTTP, exactly one of "handover" or "reassignment" wins, and a deactivated person never keeps a contact.
  - The same race at level 0009 reproduces the original defect: the contact stays with the deactivated person (H11, the expected defect without 0010).
- Handing over **to** an inactive person is refused, and the database refuses a contact for an inactive owner even through raw SQL.
- `contacts_handover_deleted` is admin-only: a member and an ED are refused.
- **Audit:** `contacts.handed_over` records the visible count, `deleted_contacts_moved`, the contact ids, and whether the person was deactivated.

## 10. Import idempotency guarantees

Tested in unit tests (`stage6.test.ts`), in the e2e Stage 6 block, and in `run_stage6_test.sh` I1–I6.

- **Same key, identical file and uploader:** the first result is replayed. Nothing is inserted, no upload record or audit event is added, and the stored fingerprint equals the server's own SHA-256.
- **Same key, different file:** 409 `import_key_conflict`. Contacts, uploads and audit counts are unchanged. A different uploader, or an import recorded before 0010 (NULL fingerprint), is also a conflict.
- **New key:** a normal import.
- **Two identical requests at the same moment:** one gets `replayed:false` and the other `replayed:true`, with the same `uploadId`. Exactly +2 contacts, +1 upload and +1 audit event.
- **A failed commit** (bad token) leaves no rows, and the key can then be used for that file.
- **The fingerprint is server-computed only:**
  - a body with `importFingerprint` is rejected (400, strict schema);
  - `hrdb_app` cannot UPDATE the column;
  - the database rejects a key without a fingerprint, a fingerprint without a key, or a malformed fingerprint.

## 11. Test results

| Check | Result |
|---|---|
| `tests/db/stage6/run_stage6_test.sh` | **PASS** 56/0 (M 20, A 10, H 11, I 6, X 4, T 5). The first run was 54/2: the 0005 and 0006 suites' grants pins did not yet know 0010 (fixed in `state_pins.sql` and the two tests, as described in section 3). |
| `tests/db/seed/run_recovery_refusal_test.sh` | **PASS** 23/0 (two runs) |
| `tests/db/seed/run_seed_rehearsal.sh` | **PASS** 197/0 |
| Seed rehearsal at 0010 (scratch copy of the runner, migrations 0005–0010) | 196/1. **EXPECTED DIFFERENCE:** S1 compares against the live baseline, which has no 0008–0010. Same as Stage 5 at 0009. All C and R checks pass. |
| `tests/db/stage4/run_stage4_test.sh` | **PASS** 82/0 |
| `tests/db/contact_integrity/run_contact_integrity_test.sh` | **PASS** 57/0 when run alone. Run in parallel with four other clusters, it stopped at a timing precondition ("T2 did not wait for T1's row lock"; note a). |
| `tests/db/admin_invariant/run_admin_invariant_test.sh` | **PASS** 42/0 |
| Existing DB suites at 0010 (stage6 T group) | **PASS**: 0005 138/138, 0006 23/23, 0007 23/23, write policies 113/113 |
| Concurrent admin replacement (DB, parallel sessions) | **PASS**: A1–A10, 6 of 6 simultaneous pairs, no deadlock |
| Concurrent admin replacement (HTTP, e2e) | **PASS**: one 200, one 403 `actor_not_active_admin`, two active admins |
| `sha256sum -c db/CHECKSUMS.sha256` | **PASS** 12/12. 0007–0010 are not pinned (F-12, open). |
| Backend unit | **PASS** 575/575 (24 files; 10 new). `adminRule.test.ts` fixture corrected (note b). |
| Backend integration at 0010 / 0009 / 0008 | **PASS** 73 / 73 / 73 |
| Backend e2e at 0010 | **PASS** 319/319 (2 files; 10 new). The Stage 6 block also passed in a separate filtered run. |
| Backend e2e at 0009 or 0008 | **NOT VERIFIED**: the backend now needs 0010 for handover and import commit (section 12). |
| Backend `tsc --noEmit` (src and test), `tsconfig.build.json` | **PASS** |
| Frontend tests | **PASS** 141/141 |
| Frontend `check-ts-inputs`, `tsc -b`, `vite build` (to scratch) | **PASS** |
| oxlint | **PASS**, 0 errors. Backend 2 warnings (`import.service.ts:88` file-name regex, `swagger.ts:213`, both Stage 4 lines); frontend 9 warnings (unchanged from Stage 5). |
| Anything on live `hrdb27` | **NOT VERIFIED** by design. Nothing was run against live. |

Notes:
- **(a)** The integrity runner's "T2 waits for T1" precondition polls for a lock wait within a fixed window. Under the load of five clusters at once the window was missed, and the runner stops instead of reporting a false result. Run alone, all 57 checks pass, including that one.
- **(b)** Stage 6 makes `replaceAdmin` lock and check the acting admin's own row. The old fake database returned only the outgoing and replacement rows, which no real database would do. The fixture now includes the acting admin (A1, active), and every expected status and code is unchanged.
- **(c)** For the backend, `npx oxlint` fetched oxlint 1.97.0 into the npm cache, because `backend/` has no local copy. No `package.json` or lockfile changed.

## 12. Remaining risks

1. **Q-15 is not enforced for a plain deactivation.**
   - `PATCH /api/users/:id {isActive:false}` still deactivates someone who owns contacts, and the contacts stay with them. An e2e test records this as current behaviour, not as a guarantee.
   - A rule against it would change existing product behaviour (several existing tests deactivate owners), so it needs a product decision.
2. **Restore to an inactive owner.**
   - The owner-active trigger fires only on insert or owner change, not on restore.
   - So a contact deleted before a plain deactivation can later be restored to an inactive owner.
   - A person who owns only deleted contacts cannot be handed over (`nothing_to_transfer`).
3. **Q-51.** `replaceAdmin` does not check that the replacement owns no contacts.
4. **Lock waits longer than `statement_timeout` (10 s) return 500 `internal_error`.** The work is rolled back. This existed before Stage 6.
5. **Isolation levels.**
   - The new guards were tested at READ COMMITTED only.
   - Under REPEATABLE READ or SERIALIZABLE, a FOR SHARE on a concurrently changed row raises a serialization error, a safe refusal. This was not tested (NOT VERIFIED).
   - 0007 already refuses REPEATABLE READ for admin changes.
6. **Superuser bypass.** The 0010 triggers act only under an application identity (`app.user_id`). Work done as postgres without an identity (fixtures, the seed, recovery) is not guarded, by design.
7. **Rollback guards depend on marker objects.** There is no migration ledger. A hand-edited schema could hide a later migration from them.
8. **Import replay timing.** A replay is answered before the preview token is checked. It is bound to the same file and uploader, imports nothing, and reveals only that uploader's own earlier result.
9. **Still open from Stage 5:**
   - F-03: the audit actor is forgeable by `hrdb_app`.
   - F-05: temp-table shadowing of invoker triggers.
   - F-06: `allow_audit_drop` without proof of export.
   - F-09: an in-memory import rate limit.
   - F-10: 0007 lacks `ON_ERROR_STOP`. 0007's rollback now has it; the migration was not edited.
   - F-11: 0007's SERIALIZABLE comment.
   - F-12: 0007–0010 are unpinned and 0008–0010 untracked.
   - F-13: a NUL character gives a 500.
   - F-14: audit gaps.
   - F-15: outdated documentation.

## 13. New migration dependencies

- **0010 requires 0009** (and therefore 0005–0008).
- **Rollback order** is now enforced: 0010 → 0009 → 0008 → 0007.
- **Backend:** from Stage 6, the handover (`contacts_handover_deleted`) and the import commit (`uploads.import_fingerprint`) need 0010. Integration passes at 0010, 0009 and 0008 for the rest of the API.
- **Deployment order:** 0008, 0009, 0010, then the backend. Each migration needs its own approval and a fresh backup. `db/CHECKSUMS.sha256` was deliberately left unchanged; pinning 0007–0010 needs approval.

| File | SHA-256 |
|---|---|
| `db/migrations/20261213_0010_concurrency_and_ownership_guards.sql` | `e77b2882965482649bea2f280e3f2ab02d321e40e1e2a6c65e16ff37b190224c` |
| `db/rollback/20261213_0010_concurrency_and_ownership_guards.down.sql` | `eb757ba1767661664770203f3a65d17c4cbb2b5a4664495ac0f3a70f21b60ef0` |
| `db/rollback/20261212_0007_two_active_admins.down.sql` | `3b1488fba0252394d6573bbfd72c7526ea662df378b76b5b85a22669a1c911b9` |
| `db/rollback/20261213_0008_contact_integrity.down.sql` | `caac99d42b16e1b9b82ab1ffd68508cc43126a23700d02a15a78b3217a5e0498` |
| `db/rollback/20261213_0009_audit_and_contact_lifecycle.down.sql` | `c5ec66fe77b0e9863619c1f3c18feec5358b77a23e61fac52fc9b5f36dc170cf` |
| `db/seed/recover_initial_seed.sql` | `d04a0de344777f8b218f23d6b5e4521cad7ece27daa5434758d64c6a681b9e90` |

## 14. Git working tree

HEAD `2234c9f`; no commits, stashes, resets or checkouts in this stage. `git status --short` gave 73 lines, taken before this report was written. The report itself adds `?? db/plans/20261213_stage6_critical_fixes.md`.

Compared with the Stage 6 start (66 lines), the new lines are:
- `M db/rollback/20261212_0007_two_active_admins.down.sql`
- `M db/seed/recover_initial_seed.sql`
- `?? backend/test/unit/stage6.test.ts`
- `?? db/migrations/20261213_0010_concurrency_and_ownership_guards.sql`
- `?? db/rollback/20261213_0010_concurrency_and_ownership_guards.down.sql`
- `?? tests/db/seed/run_recovery_refusal_test.sh`
- `?? tests/db/stage6/`

The other Stage 6 edits are to files that were already modified or untracked (section 3).

```
 M backend/src/authz/policy.ts
 M backend/src/db/pgErrors.ts
 M backend/src/db/transaction.ts
 M backend/src/modules/api.routes.ts
 M backend/src/modules/contacts/contacts.query.ts
 M backend/src/modules/contacts/contacts.schemas.ts
 M backend/src/modules/contacts/contacts.service.ts
 M backend/src/modules/users/users.service.ts
 M backend/src/plugins/swagger.ts
 M backend/test/e2e/authz.e2e.test.ts
 M backend/test/integration/authz.test.ts
 M backend/test/unit/adminRule.test.ts
 M backend/test/unit/contactsQuery.test.ts
 M backend/test/unit/openapiDocument.test.ts
 M backend/test/unit/policy.test.ts
 M db/README.md
 M db/rollback/20261212_0007_two_active_admins.down.sql
 M db/seed/recover_initial_seed.sql
 M frontend/src/App.tsx
 M frontend/src/api/contacts.ts
 M frontend/src/api/uploads.ts
 M frontend/src/components/contacts/ContactFormModal.tsx
 M frontend/src/components/contacts/ContactTable.tsx
 M frontend/src/components/contacts/ManageContacts.tsx
 M frontend/src/components/contacts/StatusDialog.tsx
 M frontend/src/components/nav.ts
 M frontend/src/lib/csv.ts
 M frontend/src/lib/permissions.ts
 M frontend/src/lib/types.ts
 M frontend/src/pages/ContactDetail.tsx
 M frontend/src/pages/Upload.tsx
 M frontend/src/pages/admin/Users.tsx
 M frontend/src/pages/member/Dashboard.tsx
 M frontend/test/api.test.ts
 M frontend/test/contract.test.ts
 M tests/db/contact_ownership_0005_test.sql
 M tests/db/fixtures/two_teams.sql
 M tests/db/lib/state_pins.sql
 M tests/db/lib/write_matrix.sql
 M tests/db/seed/run_seed_rehearsal.sh
 M tests/db/session_revocation_0006_test.sql
 M tests/db/write_policies_applied_test.sql
 M tests/db/write_policies_live_login_checks.sql
?? backend/src/lib/csv.ts
?? backend/src/lib/phone.ts
?? backend/src/modules/audit/
?? backend/src/modules/contacts/export.service.ts
?? backend/src/modules/contacts/import.service.ts
?? backend/src/modules/contacts/lifecycle.service.ts
?? backend/src/modules/contacts/transfers.service.ts
?? backend/test/unit/contactIntegrity.test.ts
?? backend/test/unit/stage4.test.ts
?? backend/test/unit/stage6.test.ts
?? db/migrations/20261213_0008_contact_integrity.sql
?? db/migrations/20261213_0009_audit_and_contact_lifecycle.sql
?? db/migrations/20261213_0010_concurrency_and_ownership_guards.sql
?? db/plans/20261212_security_review_stage2.md
?? db/plans/20261213_stage3_backend_correctness.md
?? db/plans/20261213_stage4_missing_features.md
?? db/plans/20261213_stage5_independent_review.md
?? db/rollback/20261213_0008_contact_integrity.down.sql
?? db/rollback/20261213_0009_audit_and_contact_lifecycle.down.sql
?? db/rollback/20261213_0010_concurrency_and_ownership_guards.down.sql
?? frontend/src/api/audit.ts
?? frontend/src/components/contacts/DeleteContactDialog.tsx
?? frontend/src/components/contacts/TransferDialog.tsx
?? frontend/src/lib/phone.ts
?? frontend/src/pages/admin/AuditLog.tsx
?? frontend/src/pages/admin/DeletedContacts.tsx
?? tests/db/contact_integrity/
?? tests/db/seed/run_recovery_refusal_test.sh
?? tests/db/stage4/
?? tests/db/stage6/
```
