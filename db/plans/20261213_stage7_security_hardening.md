# HRDB Stage 7: security hardening and remaining integrity issues

Date: 2026-12-13. Branch `hrdb/pre-review-baseline` (HEAD `2234c9f`). Nothing committed, pushed, deployed or applied to live.

> **Update 2026-12-14 (Q-15).** The product decision this report waited for has been made: Q-15 option (a), as
> recommended in section 11, was **approved for implementation** on 2026-12-14 and **implemented** (backend 409
> `owner_has_contacts`, deleted-only handover, frontend handover shortcut) together with migration **0013**
> (`trg_users_deactivate_owns_no_contacts`, HRD10), pinned in `db/CHECKSUMS.sha256` and verified on disposable
> clusters only. **Implementation approval is not application approval:** 0013 (like 0007–0012) is **not applied**
> to live or to any kept database; applying it is Stage 8 gate G1 and needs its own approval. The "BLOCKED BY
> PRODUCT DECISION" entries below are kept as the 2026-12-13 record. See `db/plans/20261214_m1_q15_proposal.md`
> (section 4) and `database-design/OPEN_QUESTIONS.md` (Q-15).

---

## 1. Executive verdict

Stage 7 closes the highest-priority finding, **F-03 (forgeable audit identity)**, as far as the current architecture allows. It does this in a new forward-only migration, **0011**, together with backend changes. Since that migration:

- The database gives a transaction a user identity only through a verified session.
- A hand-set `app.user_id` gives nothing.
- The `hrdb_app` login on its own can no longer mint sessions.

F-05, F-06, F-09 and F-13 are also corrected, along with the Stage 6 leftovers (restore to an inactive owner, Q-51 and lock waits). All of these are tested on disposable clusters only.

**What is not done:**

- **Q-15 (plain deactivation of a contact owner) is BLOCKED BY PRODUCT DECISION.** Section 11 sets out the options and a recommendation; no behaviour was changed.
- **One residual identity risk remains by design.** Whoever holds **both** database logins (`hrdb_app` and the new `hrdb_login`) can still create a session for any registered user. A complete fix needs an architectural change (section 8.4).
- **0007–0011 are still unpinned** (no approval to add checksums).

**HRDB is not production-ready.** The blockers are in section 17.

## 2. Safety confirmation

| Rule | Status |
|---|---|
| Live `hrdb27` (port 5433) connected to or written | **No.** Every database test ran on disposable clusters on 127.0.0.1, ports 5478, 5479, 5480, 5486, 5492, 5494, 5495, 5496 and 5499/5497. `tc_guard` refuses port 5433 and any folder in the repository or OneDrive, and each runner checks the server's port and data directory before doing anything. |
| Any migration (0007–0011) applied to live | No |
| Live roles created, changed or removed | No. `hrdb_login` was created only on throwaway clusters. |
| Seed or recovery run against live | No (the rehearsal used synthetic inputs on a throwaway) |
| Real Google sign-in | No (tests use locally signed test tokens) |
| Commit, amend, push, deploy | None |
| Historical migrations edited | None. 0001–0010 migration bodies are untouched; `sha256sum -c db/CHECKSUMS.sha256` passes 12/12. |
| Existing uncommitted work | Preserved. Only files listed in section 6 were changed; there was no reset, clean or checkout. |
| Secrets printed or stored | None. Throwaway passwords live only in per-run password files in the session scratchpad. No migration or source file contains a secret: the HMAC key is generated inside the database. |
| `backend/.env` | Not changed. Every backend test set `DATABASE_URL` explicitly to a throwaway, or to an unreachable placeholder for unit tests. |

## 3. Findings reviewed

| Finding | Severity (Stage 5) | Stage 7 outcome |
|---|---|---|
| F-03 audit actor forgeable by any `hrdb_app` session | MEDIUM (highest priority here) | **Corrected** (0011 + backend), with a residual two-credential risk (8.4) |
| F-05 temp-table shadowing of `enforce_team_membership_rules()` / `validate_team_ed()` | MEDIUM | **Reproduced at 0010, corrected in 0011** |
| F-06 `allow_audit_drop=yes` destroys the audit log without proof of export | MEDIUM | **Corrected** (verified-archive safeguard in the 0009 rollback) |
| F-09 import rate limit per process, in memory | LOW | **Corrected** (shared, in the database) |
| F-10 0007 lacks `\set ON_ERROR_STOP on` | LOW | **Documented only.** The brief forbids editing 0007; the documented apply command passes `-v ON_ERROR_STOP=1 --single-transaction`. |
| F-11 0007's SERIALIZABLE comment inaccurate | LOW | **Documented only** (same reason). 0007's behaviour is unaffected: the advisory lock and the re-count protect it. |
| F-12 0007–0009 not pinned | LOW | **Not done (approval required).** SHA-256 values for 0011 and the changed rollbacks are recorded in `db/README.md` and section 7. |
| F-13 NUL character gives 500 | LOW | **Corrected** (422 `invalid_value`; import row error `invalid_character`) |
| F-14 audit coverage gaps | LOW | **Reviewed** (section 10): denied sign-ins added; single reassignment is in `status_history` by design |
| F-15 outdated docs, unused papaparse | LOW | **Docs corrected**; papaparse removal recommended, not done (dependency change needs approval) |
| Stage 6: Q-15 plain deactivation | — | **BLOCKED BY PRODUCT DECISION** (2026-12-13). *Update 2026-12-14: decided (option a) and implemented with migration 0013; not applied.* |
| Stage 6: restore to an inactive owner | — | **Corrected** (HRD09 + restore with a new owner) |
| Stage 6: Q-51 replacement admin owning contacts | — | **Corrected** (backend 409 + HRD07 trigger) |
| Stage 6: lock waits return 500 | — | **Corrected** (`lock_timeout`, 503 `database_busy`, `Retry-After`) |
| New in Stage 7: per-row identity verification in RLS | — | **Found and corrected inside 0011** (section 8.5) |

## 4. Root causes

- **F-03.** Identity was a custom setting (`app.user_id`) that any session may set. `current_app_user_id()` trusted it without proof. `hrdb_app` could also call `login_google` directly and so create a session for any registered email.
- **F-05.** Two invoker trigger functions named `users` and `teams` without a schema and had no pinned `search_path`. `hrdb_app` has TEMP privilege, and `pg_temp` is searched first by default.
- **F-06.** The 0009 rollback's only safeguard against destroying the append-only audit log was one flag, with no proof that the rows had been preserved.
- **F-09.** The rate-limit state lived in one Node process's memory.
- **F-13.** PostgreSQL rejects NUL in text (`22021`), and that SQLSTATE had no mapping.
- **Restore to an inactive owner.** 0010's owner-active trigger fires on insert or owner change, not when `deleted_at` is cleared.
- **Q-51.** `replaceAdmin` did not check contact ownership, and no database rule prevented an owner from becoming an admin.
- **Lock waits.** There was no `lock_timeout`. Waits ended at `statement_timeout` (`57014`), which mapped to 500.

## 5. Corrections

1. **Verified identity** (0011 §1; `backend/src/db/transaction.ts`, `plugins/db.ts`, `modules/auth/*`, `auth/sessionStore.ts`). See section 8.
2. **Sign-in role separation.** `login_google` is revoked from `hrdb_app` and granted to the new role `hrdb_login`, which the operator creates beforehand; the migration refuses unless that role is plain. The backend uses a separate small pool (`LOGIN_DATABASE_URL`, at most 3 connections). Without it, sign-in fails closed with 503 `auth_not_configured`.
3. **Denied sign-ins (Q-35)** are recorded through `hrdb_auth.record_sign_in_denied`. The function is executable by `hrdb_login` only, records system actor `auth:google-sign-in`, and keeps at most one row per email and reason per 10 minutes.
4. **F-05.** Both trigger functions are rewritten schema-qualified with `search_path = pg_catalog, pg_temp`. The role and team helpers also get `pg_temp` pinned last (section 9).
5. **F-06.** The 0009 rollback now needs three things to drop a non-empty audit log:
   - an exact row count;
   - a new absolute `.csv` path on the server, which must not already exist;
   - a successful archive round trip, described in section 10.
6. **Ownership integrity:**
   - **HRD07 (Q-51):** a user who owns contacts, deleted ones included, cannot become an admin.
   - **HRD08:** an owner must be a member or ED, checked under the owner's row lock.
   - **HRD09:** a restore needs an active member or ED owner.
   - **New overload `contact_restore(contact, new_owner)`:** admin only, reassigns and restores in one statement.
   - **API:** `POST /api/contacts/:id/restore` accepts an optional `{ ownerId }`.
   - **Backend Q-51 check in `replaceAdmin`:** 409 `replacement_owns_contacts`.
7. **Shared rate limit (F-09):** `public.take_rate_limit` over `hrdb_auth.rate_limit_hits` (section 12).
8. **Lock timeout:** `lock_timeout` 5 s (`DB_LOCK_TIMEOUT_MS`). The SQLSTATEs `55P03`, `57014`, `40P01` and `40001` map to 503 `database_busy` with `Retry-After: 2` (section 13).
9. **NUL characters:** `22021` maps to 422 `invalid_value`, and an import cell containing NUL becomes a row error `invalid_character`.
10. **RLS per-statement identity:** every helper call in a policy is wrapped in a sub-select (section 8.5).
11. **Rollback order:** the 0010 rollback refuses while 0011 is applied.

## 6. Files changed

New (untracked):

- `db/migrations/20261213_0011_identity_and_integrity_hardening.sql`
- `db/rollback/20261213_0011_identity_and_integrity_hardening.down.sql`
- `tests/db/stage7/run_stage7_test.sh`
- `backend/test/unit/stage7.test.ts`
- `db/plans/20261213_stage7_security_hardening.md` (this report)

Modified in Stage 7 (several were already modified or untracked from earlier stages; only the Stage 7 parts are listed):

| File | Change |
|---|---|
| `db/rollback/20261213_0009_audit_and_contact_lifecycle.down.sql` (untracked) | F-06 verified-archive safeguard |
| `db/rollback/20261213_0010_concurrency_and_ownership_guards.down.sql` (untracked) | Refuses while 0011 is applied |
| `backend/src/db/transaction.ts` | Verified-identity path (`tokenHash`), `SessionNotVerifiedError`, leak and mismatch checks, per-pool 0011 probe |
| `backend/src/plugins/db.ts`, `plugins/auth.ts` | Pass the session token hash; export `sessionTokenHashOf` |
| `backend/src/modules/auth/profile.ts`, `auth.routes.ts` | Profile load under the session; denied sign-ins recorded |
| `backend/src/auth/sessionStore.ts` | Login pool, `SignInNotConfiguredError`, `recordSignInDenied` |
| `backend/src/config/env.ts`, `db/pool.ts`, `app.ts`, `server.ts` | `DB_LOCK_TIMEOUT_MS`, `LOGIN_DATABASE_URL`, `DB_LOGIN_ROLE`, login pool, role check |
| `backend/src/lib/httpErrors.ts`, `db/pgErrors.ts`, `plugins/errors.ts` | `DatabaseBusyError`, `RateLimitedHttpError`, HRD07–09, `22021`, busy codes, `Retry-After` |
| `backend/src/modules/contacts/import.service.ts` (untracked) | Shared limiter with in-memory fallback before 0011; NUL row error |
| `backend/src/modules/contacts/lifecycle.service.ts` (untracked), `modules/api.routes.ts` | Restore with `ownerId`; limiter call in the import routes |
| `backend/src/modules/users/users.service.ts` | Q-51 check |
| `backend/test/unit/pgErrors.test.ts` | Busy codes now 503 (EXPECTED DIFFERENCE, commented); new mappings |
| `backend/test/helpers/config.ts`, `test/e2e/authz.e2e.test.ts`, `test/e2e/auth.e2e.test.ts` | Optional `HRDB_E2E_LOGIN_URL` (throwaway-checked); session-aware dashboard helper; Stage 7 e2e block |
| `frontend/src/lib/types.ts`, `frontend/src/api/contacts.ts` | New error codes; `restoreContact(id, ownerId?)` |
| `tests/db/lib/state_pins.sql`, `tests/db/contact_ownership_0005_test.sql`, `tests/db/session_revocation_0006_test.sql` | `has0011`, plus reviewed 0011 pins for functions, grants and policies, next to the earlier pins (not replacing them) |
| `db/README.md`, `backend/README.md`, `backend/.env.example` | 0011, the runner, identity, sign-in role, lock timeout, rate limit (template only, no values) |
| `frontend/README.md`, `frontend/GUIDE.md`, `frontend/CONTRACT.md`, `database-design/AUDIT_AND_HISTORY.md` | F-15 factual corrections |

## 7. New migrations and dependencies

| File | SHA-256 |
|---|---|
| `db/migrations/20261213_0011_identity_and_integrity_hardening.sql` | `996459fb4af9cf775898a25a77ced3f1a0d7ae60d02828ca5d33ac1c49d219e4` |
| `db/rollback/20261213_0011_identity_and_integrity_hardening.down.sql` | `533a255076cce2f276cc5fcb426d36a17daa3550431a9f691dd87fe8110eb5c1` |
| `db/rollback/20261213_0010_concurrency_and_ownership_guards.down.sql` (changed) | `a0cc06d2153e8338554b0ac55109c833ea7c911b710cdec03806b726773b626f` |
| `db/rollback/20261213_0009_audit_and_contact_lifecycle.down.sql` (changed) | `5371f3bd8a41cfafb3b768853d3cf786d12f2653b9d33a29dedf213c257272e7` |

None of these is in `db/CHECKSUMS.sha256` (no approval to pin).

**0011 requires:**

- 0001–0010 applied;
- `pgcrypto` in schema `public` (present in hrdb27);
- the role `hrdb_login`, created by the operator beforehand: `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT`, no memberships, password set out of band;
- no contact currently owned by an admin.

**What the pre-checks refuse:** each missing dependency, a second apply, and RLS policies that differ from the reviewed 0010 fingerprint `0790ba92515720d8b01235e5a612010b`. Each refusal changes nothing. The post-checks pin 10 new definer functions, 4 re-pathed functions, the privilege matrix, 3 triggers, the key row and the policy fingerprint (`73185b7d4044e0ad8fa931fb4b079934`).

**Rollback implications:**

- Rolling back 0011 **re-opens F-03 and F-05**; the file says so in a WARNING header.
- It refuses while audit rows carry a `session_id`, unless `-v allow_session_id_drop=yes`.
- It restores every 0010 body, setting, privilege and policy, and checks them by md5 and fingerprint.
- Order is enforced: 0011 must be rolled back before 0010 (the 0010 rollback refuses otherwise), and so on down to 0007.

**Operator order (when approved, not done):**

1. Verified backup.
2. Create `hrdb_login` and its password-file entry.
3. Stop the backend.
4. Apply 0007, 0008, 0009, 0010 and 0011 in order, each with `--single-transaction -v ON_ERROR_STOP=1`.
5. Set `LOGIN_DATABASE_URL`.
6. Restart the backend.

**Tested on throwaways:** clean apply → rollback → re-apply → rollback → 0010 rollback. The schema after rollback is identical to 0010 (`pg_dump --schema-only` diff, runner M group).

## 8. Audit identity design and threat analysis

### 8.1 Design

1. For each user transaction, the backend calls `hrdb_auth.begin_request(sha256(session token))`. This SECURITY DEFINER function, owned by postgres with a pinned path, does three things:
   - finds a session that is not revoked, expired or idle, whose user is active;
   - sets transaction-local `app.user_id`, `app.session_id` and `app.identity_mac`;
   - returns the user id, or NULL.
2. The MAC is HMAC-SHA256 over:
   - the backend process id;
   - the transaction start time (UTC, microseconds);
   - the user;
   - the session.

   Its key is 32 bytes from `gen_random_bytes`, stored in `hrdb_auth.identity_key`, which only postgres can read.
3. `current_app_user_id()`, which RLS, the audit stamp and every guard use, returns the user only if the MAC verifies. There is one exception: when the **login** (`session_user`) is a superuser, the identity is trusted as before. That covers maintenance and the SQL suites; a superuser can bypass everything anyway.
4. The backend refuses to proceed in two cases:
   - the connection already carries an identity: the connection is discarded (`IdentityLeakError`);
   - the database returns a different user from the one the request authenticated: the connection is discarded.

   A NULL identity (the session ended) gives 401.
5. Audit rows written by the application get both `actor_id` and the new `session_id`, inside the same transaction as the change (the existing triggers). Background and system work stays distinguishable through the existing `system_actor`; denied sign-ins use `auth:google-sign-in`.
6. The backend detects 0011 by probing for `begin_request` and caching the result per pool. Before 0011 it uses the legacy path unchanged, so the code is safe to deploy first.

### 8.2 Threats and outcomes (tests in brackets)

| Threat | Outcome |
|---|---|
| `hrdb_app` session sets `app.user_id` to an admin | No identity: no rows, no role, writes refused [I1, I2, e2e "hrdb_app login itself"] |
| Forges `app.session_id` and `app.identity_mac` too | Refused: the MAC does not verify without the key [I3–I5] |
| Copies a valid MAC from another connection or an earlier transaction | Refused: the MAC is bound to the backend pid and the transaction start [I6–I8] |
| Calls `identity_mac`, reads the key, or calls `login_google` / `record_sign_in_denied` as `hrdb_app` | Permission denied [I10–I12, X group] |
| Calls `begin_request` with a revoked, expired, idle or inactive-user session | NULL; no identity [I13, e2e revoked mid-request → 401] |
| Session-level `SET app.user_id` on a pooled connection | No identity; `begin_request` refuses and the backend discards the connection [I14, unit tests] |
| Identity leaking across pooled connections or transactions | None: transaction-local settings and a MAC bound to the transaction; the backend checks for leftovers [I9, unit tests] |
| Concurrent users on two backend instances | Each sees only its own identity and rows (30 parallel requests) [e2e] |
| Public API body, query, URL, header or cookie user ids | Ignored, as before (existing suites) |
| Spending another user's rate allowance with a forged identity | Refused [R2] |

### 8.3 Fail-closed behaviour

| Case | Result |
|---|---|
| No or invalid identity | RLS returns nothing; audited writes fail |
| Session ended | 401 |
| 0011 applied but `LOGIN_DATABASE_URL` missing | Sign-in 503, no session |
| Leftover identity on a connection | Connection discarded |

### 8.4 Residual risk (not solved, by architecture)

The backend still holds credentials for both roles. An attacker with both `hrdb_app` and `hrdb_login` (full backend compromise) can call `login_google` with any registered email and then act as that user. The database cannot tell this apart from a real sign-in, because Google tokens are verified in Node, not in the database.

**Architectural change required for a complete fix:**

- either verify the Google ID token inside the database (a definer function that checks the JWT signature against Google's keys, which needs an HTTP/JWKS extension or a key-rotation job);
- or move sign-in to a separate, isolated service that alone holds `hrdb_login`.

Until then, protect `hrdb_login`'s password like a signing key: separate password-file entry, rotate on compromise.

### 8.5 Performance (found and fixed in Stage 7)

**The problem.** The first version of 0011 verified the MAC in every helper call, and RLS called the helpers per row (the contacts policy calls the role helper 3 times and the id helper once per row). On a throwaway with 20,000 contacts, a member's `SELECT count(*) FROM contacts` took:

| State | Time |
|---|---|
| 0010 | ≈ 0.62 s |
| First version of 0011 | ≈ 4.8–6.1 s (80,010 HMACs) |
| Final 0011 | **≈ 6–8 ms** |

**The fix.** 0011 §5 wraps each helper call in every public policy in a scalar sub-select. PostgreSQL then evaluates it once per statement as an InitPlan. The helpers are STABLE and read the statement snapshot, so the rules are unchanged. The migration enforces this in four ways:

- it refuses unless the policies equal the reviewed 0010 fingerprint;
- it checks that unwrapping the new policies gives back the old text exactly;
- it checks that no helper call is left unwrapped;
- it pins the result.

**Evidence the rules are unchanged at 0011:**

- the 95-write RLS matrix and the 72-cell visibility matrix pass (`write_policies_applied_test.sql`, 113 assertions);
- the 0005 suite passes (138 assertions);
- the e2e suite passes;
- runner check P1 asserts the structure.

**Trigger functions** that call the helpers still do so per written row. That is acceptable for single writes but adds cost to bulk transfers and imports (NOT VERIFIED at scale).

## 9. Temp-table protection (F-05)

- **Reproduced at 0010** (runner F2 and F3): an `hrdb_app` session with `pg_temp.users` and `pg_temp.teams`
  - added a 15th member to a full team;
  - made member M3 a team's ED (`validate_team_ed` accepted it).
- **Fixed at 0011** (F4–F6): the same attacks are refused, because the functions name `public.users` and `public.teams` and pin `search_path = pg_catalog, pg_temp`.
- **Every SECURITY DEFINER function 0011 creates** has `search_path = pg_catalog, pg_temp`, is owned by postgres and has PUBLIC EXECUTE revoked (post-check). `current_app_user_role()` and `current_app_team_id()` move from `pg_catalog, public` to `pg_catalog, pg_temp`.
- **Untrusted roles cannot create objects in trusted schemas:** `hrdb_app` and `hrdb_login` have no CREATE on `public` or `hrdb_auth` (X group). TEMP remains, as the application needs it to work. pg_temp is listed last in every pinned path, and the trigger bodies qualify every table.
- **The 0011 rollback restores the original unqualified bodies byte for byte**, re-opening F-05, as the WARNING header states.

## 10. Audit coverage and retention

**Same transaction.** Audit rows are written by triggers or definer functions inside the mutating transaction. A rolled-back change leaves no audit row: this is tested for the lock-timeout case (503, nothing changed) and in the A group.

**Coverage:**

| Action | Where it is recorded |
|---|---|
| User, team and pitch changes; exports; imports; admin replacement | `audit_log` (unchanged; now with `session_id`) |
| Contact create, edit, status, reassignment (single or bulk), handover | `status_history`. This is a design decision ("no overlap"), not a gap. |
| Contact delete and restore | Both `status_history` and `audit_log` (0009). The design doc now says so. |
| Restore with a new owner | One `contact.restored` audit row and one `Reassigned…` history row, same transaction [e2e] |
| Denied sign-ins (Q-35) | **New**: refused `@svce.ac.in` sign-ins (not registered, inactive), deduplicated per email and reason per 10 minutes |
| Wrong-domain tokens | Rejected before the database and not recorded (spam and noise risk) |
| Reads | Not recorded (Q-53) |

**Retention.** `audit_log` stays append-only for every role. The only removal path is the 0009 rollback. Its F-06 safeguard works as follows:

1. It requires `-v allow_audit_drop=yes`, `-v audit_row_count=<exact N>` and `-v audit_archive_path=<absolute server path ending .csv that does not exist>`. The path must contain no quotes, `;`, CR/LF or `..`.
2. It runs `COPY audit_log TO` the path.
3. It reads the file back with `COPY … FROM (HEADER match)` into a temp table.
4. It compares the count and runs `EXCEPT ALL` in both directions.
5. It reports `sha256(pg_read_binary_file(path))`.
6. Only then does it drop.

Any mismatch aborts the transaction and changes nothing. The archive is written by the database server, as the server's OS account, so the operator must copy it to safe storage afterwards. Alternatives that were evaluated and rejected:

- **A client-side export**, because the rollback cannot verify it.
- **A privileged role**, because postgres already is one.

**Tests** (G1–G13):

| Path | Result |
|---|---|
| No approval | Refused |
| Approval without the count; wrong count; no path; relative path; non-.csv; `..`; quote | Each refused |
| Existing file | Refused, and not overwritten. This caught a Windows bug in `pg_stat_file`, now fixed. |
| `hrdb_app` using the server-file functions | Refused |
| Allowed path | Archive written, read back, SHA matches the file, header plus every row |
| After rollback | Schema equals 0008's |
| Second rollback | Refused |
| Re-apply of 0009 | Succeeds |

## 11. Contact ownership decisions

| Item | Status |
|---|---|
| (A) Q-15: plain deactivation (`PATCH /api/users/:id {isActive:false}`) of someone who owns contacts | **BLOCKED BY PRODUCT DECISION. Not implemented; behaviour unchanged.** |
| (B) Restore to an inactive owner | **Corrected:** HRD09 refuses (409 `restore_owner_inactive`); an admin restores with `{ ownerId }` (an active member or ED; else 422 `invalid_owner`; EDs 403) in one recorded step |
| (C) Q-51 (approved 2026-12-05: "→ admin only through an Admin replacement … and only if the user owns no contacts") | **Corrected:** backend 409 `replacement_owns_contacts` before any change, plus HRD07 in the database. Handover remains the atomic, audited way to move contacts first. |
| Owner must be a member or ED | **Enforced** (HRD08, under the owner's row lock) |

**Q-15 options:**

| Option | Effect |
|---|---|
| (a) Refuse plain deactivation while the user owns any contact, deleted ones included: 409, pointing to "handover and deactivate" | Safe; one extra step for admins |
| (b) Deactivation always goes through handover-with-deactivation (already exists, atomic and audited) | Same as (a) in practice |
| (c) Keep the current behaviour: contacts stay with the inactive user | Nobody works them until noticed. Restoring them is now refused (HRD09), so they are at least not revived silently. |

**Recommendation:** (a). It is the "Baseline" in `OPEN_QUESTIONS.md` and matches Q-51's "no orphaned contacts". Several existing e2e tests deactivate owners and would change, so this needs a product decision.

**Not done:** a person who owns only deleted contacts still cannot be handed over (`nothing_to_transfer`, Stage 6 risk). The frontend has no owner picker yet for restore with a new owner: the API exists, and `DeletedContacts.tsx` still calls `restoreContact(id)`.

## 12. Rate-limit architecture

**Function.** `public.take_rate_limit(bucket, limit, window_seconds)` is SECURITY DEFINER with a pinned path. It counts against the **verified** user only, so a forged identity cannot spend or reset anyone's allowance. For each call it:

1. takes a transaction advisory lock on hash(bucket, user), which makes concurrent calls exact;
2. deletes that user's hits older than the window, and all hits older than one day;
3. counts;
4. inserts a hit and returns true while under the limit, or false.

**Backend behaviour:**

- The import preview and commit routes call it **before** any work, in its own committed transaction. Failed attempts (for example an invalid CSV) therefore still count.
- The limit is 30 per user per 10 minutes. Over the limit, the answer is 429 `rate_limited` with `Retry-After: 60`.
- No permanent blocking: the window slides, as tested by aging the hits by 11 minutes.
- Before 0011 the backend falls back to the old in-memory limiter.

**Tests:**

| Test | Result |
|---|---|
| e2e: 30 calls across **two backend instances**, including one failure | All allowed; the 31st on either instance is 429 |
| Another user | Unaffected |
| DB R group | Concurrent exactness, the forged identity |

**Not verified:** behaviour under database unavailability. The limiter call fails, and the request fails with it (fail closed, 503 or 500 depending on the error).

## 13. Lock-timeout behaviour

**Behaviour.** Every pooled session gets `lock_timeout` = `DB_LOCK_TIMEOUT_MS` (default 5000; must be below the statement timeout). The SQLSTATEs `55P03` (lock timeout), `57014` (statement timeout), `40P01` (deadlock) and `40001` (serialization) become:

- HTTP 503;
- `{ "error": { "code": "database_busy", "message": "The database is busy right now; nothing was changed. Try again in a moment." } }`;
- `Retry-After: 2`.

The transaction is rolled back by the existing transaction helper. No SQL, table name or lock detail is exposed. Other errors keep their mappings: `08006`, `42P01` and `XX000` are still 500, as the unit test asserts.

**e2e test.** A postgres session holds a row lock. A contact PATCH on a second instance (800 ms lock timeout) is answered as above, the body contains no internals, and the contact is unchanged. After the lock is released, the same request is retried and succeeds.

**EXPECTED DIFFERENCE.** `pgErrors.test.ts` previously asserted that `40001` and `57014` stay 500. The brief requires a retryable response, so the assertion now lists only `08006`, `42P01` and `XX000`; the change is commented in the test.

## 14. Test results

All database runs used disposable clusters.

| Suite | Result | Label |
|---|---|---|
| Stage 7 DB runner (`tests/db/stage7`, port 5478): M, G, I, P, F, O, R, A, X, T | **90/90** (final run, including P1: 17 policies wrapped, 0 unwrapped) | PASS |
| Stage 6 DB runner (port 5492) | 56/56. Two earlier runs each had one failure (A1 in a parallel run, H9 in a solo run): the timing detector did not see the second session waiting on a lock. The outcomes themselves (first commits, second refused) were correct in both. | PASS (lock-wait detector is timing-sensitive under load) |
| Stage 4 DB runner (port 5494) | 78/82. M9–M12 fail because the 0009 rollback now requires the F-06 count and archive. The same properties are re-tested under the new interface by Stage 7 G8, G11, G12 and G13. | EXPECTED DIFFERENCE |
| Contact integrity (0008, port 5496) | 57/57 | PASS |
| Admin invariant (0007, port 5495) | 42/42 | PASS |
| Recovery refusal (port 5486) | 23/23 | PASS |
| Seed rehearsal (ports 5499/5497) | 197/197 | PASS |
| 0005, 0006, 0007 SQL suites and write matrix at 0011 (runner T) | 138, 23, 23 and 113 assertions, all pass | PASS |
| Backend unit (25 files) | 601/601 | PASS |
| Backend integration at 0010, 0009, 0008 | 73/73 each | PASS |
| Backend integration at 0011 | 12 of 73 fail: the suite sets `app.user_id` without a session, which 0011 refuses by design | EXPECTED DIFFERENCE / NOT VERIFIED at 0011 |
| Backend e2e at 0011, with `hrdb_login` (port 5480; after the policy change) | 327/330 | PASS |
| Backend e2e at 0011: 3 tests | Admin replacement with replacements who own contacts (Q-51, approved rule); two later tests depend on that replacement | EXPECTED DIFFERENCE |
| Backend e2e at 0010 | 316 pass, 11 skipped (Stage 7 block); the same 3 Q-51 differences | PASS / EXPECTED DIFFERENCE |
| Backend `tsc --noEmit` | Clean | PASS |
| Frontend tests (`node --test`) | 141/141 | PASS |
| Frontend `check-ts-inputs`, `tsc -b`, `vite build` | OK (chunk-size warning only) | PASS |
| oxlint | Backend 0 errors, 2 warnings; frontend 0 errors, 9 warnings. All are in code from before Stage 7. | PASS |
| `sha256sum -c db/CHECKSUMS.sha256` | 12/12 OK (0001–0006; 0007–0011 not pinned) | PASS |
| Clean apply → rollback → re-apply of 0011, then 0010 rollback | OK; post-checks and the schema diff equal | PASS |
| 0011 at scale (bulk transfer and import trigger cost); real Google sign-in; live-like load | Not run | NOT VERIFIED |

Tests were changed only to cover Stage 7 behaviour or to add reviewed 0011 pins next to the existing ones. The Q-51 and Stage 4 tests that fail were **not** edited.

## 15. Remaining findings

1. **Two-credential sign-in risk** (8.4): architectural.
2. **F-10 and F-11** (0007): documented only, because historical bodies must not be edited. The documented apply command mitigates F-10.
3. **F-12:** 0007–0011 are unpinned, and 0008–0011 are untracked.
4. **Q-15:** product decision (section 11).
5. **Handover of someone who owns only deleted contacts** (`nothing_to_transfer`).
6. **No frontend owner picker** for restore with a new owner.
7. **Trigger-side identity checks are per row:** the bulk cost is not measured.
8. **papaparse** is unused but still in `frontend/package.json` and the lockfile; removal needs approval.
9. **The integration suite cannot run at 0011** without being rewritten to use sessions.
10. **The Stage 6 lock-wait detectors (A1, H9) are timing-sensitive** under machine load.
11. **Superuser trust:** a superuser login is trusted with any `app.user_id`. This is by design (it can bypass RLS anyway), but maintenance scripts must still set `system_actor`.

## 16. Product decisions still required

| Decision | Recommendation |
|---|---|
| Q-15: plain deactivation of a contact owner | Option (a), refuse with 409 |
| Approval to pin 0007–0011 and the changed rollbacks in `CHECKSUMS.sha256` and to commit them | — |
| Approval to create `hrdb_login` on live and to apply 0007–0011 (each separately, after a verified backup) | — |
| Whether to remove `papaparse` | — |
| Q-35 retention: keep denied-sign-in emails, or only counts | — |
| Whether to invest in the architectural fix for 8.4 | — |

## 17. Production-readiness blockers

1. 0007–0011 are not applied to live, not approved for live, and not pinned or committed.
2. `hrdb_login` does not exist on live; the backend has no `LOGIN_DATABASE_URL` configured.
3. Q-15 is undecided. *(Update 2026-12-14: decided and implemented; migration 0013 awaits application approval with G1.)*
4. The residual two-credential risk is accepted only implicitly; it needs an explicit decision.
5. The integration suite has not been adapted to 0011.
6. There has been no test with real Google sign-in, no production deployment configuration review, and no load test at 0011.
7. No restore owner picker in the UI.

**HRDB is not production-ready.**

## 18. Exact git status

`git status --short` after all Stage 7 changes (99 entries; nothing staged, nothing committed; branch `hrdb/pre-review-baseline`, HEAD `2234c9f`). This report file itself is the `??` entry for `db/plans/20261213_stage7_security_hardening.md`.

```
 M backend/.env.example
 M backend/README.md
 M backend/src/app.ts
 M backend/src/auth/sessionStore.ts
 M backend/src/authz/policy.ts
 M backend/src/config/env.ts
 M backend/src/db/pgErrors.ts
 M backend/src/db/pool.ts
 M backend/src/db/transaction.ts
 M backend/src/lib/httpErrors.ts
 M backend/src/modules/api.routes.ts
 M backend/src/modules/auth/auth.routes.ts
 M backend/src/modules/auth/profile.ts
 M backend/src/modules/contacts/contacts.query.ts
 M backend/src/modules/contacts/contacts.schemas.ts
 M backend/src/modules/contacts/contacts.service.ts
 M backend/src/modules/users/users.service.ts
 M backend/src/plugins/auth.ts
 M backend/src/plugins/db.ts
 M backend/src/plugins/errors.ts
 M backend/src/plugins/swagger.ts
 M backend/src/server.ts
 M backend/test/e2e/auth.e2e.test.ts
 M backend/test/e2e/authz.e2e.test.ts
 M backend/test/helpers/config.ts
 M backend/test/integration/authz.test.ts
 M backend/test/unit/adminRule.test.ts
 M backend/test/unit/contactsQuery.test.ts
 M backend/test/unit/openapiDocument.test.ts
 M backend/test/unit/pgErrors.test.ts
 M backend/test/unit/policy.test.ts
 M database-design/AUDIT_AND_HISTORY.md
 M db/README.md
 M db/rollback/20261212_0007_two_active_admins.down.sql
 M db/seed/recover_initial_seed.sql
 M frontend/CONTRACT.md
 M frontend/GUIDE.md
 M frontend/README.md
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
?? backend/test/unit/stage7.test.ts
?? db/migrations/20261213_0008_contact_integrity.sql
?? db/migrations/20261213_0009_audit_and_contact_lifecycle.sql
?? db/migrations/20261213_0010_concurrency_and_ownership_guards.sql
?? db/migrations/20261213_0011_identity_and_integrity_hardening.sql
?? db/plans/20261212_security_review_stage2.md
?? db/plans/20261213_stage3_backend_correctness.md
?? db/plans/20261213_stage4_missing_features.md
?? db/plans/20261213_stage5_independent_review.md
?? db/plans/20261213_stage6_critical_fixes.md
?? db/plans/20261213_stage7_security_hardening.md
?? db/rollback/20261213_0008_contact_integrity.down.sql
?? db/rollback/20261213_0009_audit_and_contact_lifecycle.down.sql
?? db/rollback/20261213_0010_concurrency_and_ownership_guards.down.sql
?? db/rollback/20261213_0011_identity_and_integrity_hardening.down.sql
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
?? tests/db/stage7/
```
