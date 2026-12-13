# HRDB — Stage 3: backend correctness and authorization fixes

- Date: 2026-12-13.
- Branch: `hrdb/pre-review-baseline`, based on commit `2234c9f`.
- Nothing was committed, pushed or deployed.
- Migration 0008 is **not applied** to the live database `hrdb27` (localhost:5433). That database was not written to at any point.
- Every database test ran on a throwaway PostgreSQL 19 cluster that the test created and then deleted (ports 5491 and 5495–5499; never 5433).

| Defect | Problem | Result |
|---|---|---|
| D-1 | The same phone number in different formats could be stored as separate contacts | Fixed: one canonical form, enforced by the backend and by the database (0008) |
| D-2 | Members (and EDs) could set Blacklisted, against Q-3 | Fixed: admin-only in the backend and in the database (0008), for both setting and clearing |
| D-3 | Concurrent edits silently overwrote each other | Fixed: optimistic concurrency with a `version` number; a stale save is 409 and saves nothing |

---

## 1. What was there before (architecture notes)

- **Request path:** Fastify with zod schemas (`fastify-type-provider-zod`).
  - Each request runs in one transaction as `hrdb_app`, under RLS (`withActor`).
  - The policy layer in `authz/policy.ts` runs before the database. RLS, column grants and the 0004/0005 triggers run in the database.
  - Errors take the form `{ error: { code, message } }`.
- **Phone storage:** `contacts.phone` was stored exactly as typed.
  - The unique index `contacts_unique_phone` is on `regexp_replace(phone, '[^0-9]', '', 'g')`. So `+91 98765 43210` (digits `919876543210`) and `98765 43210` (`9876543210`) did not collide.
  - The index is global, as decision Q-44 A1 requires. 0008 keeps it unchanged.
- **Status:**
  - The backend let every role change `status`.
  - In the database, the 0004 write guard and RLS limited *which contacts* a role may write, not *which status values*. So the backend and the database both allowed a member to set Blacklisted.
- **Concurrency:** `PATCH /api/contacts/:id` was last-writer-wins, with no version and no conditional update.

## 2. Decisions applied

### D-1: phone numbers (decision Q-7(a), with refinements approved 2026-12-13, §6 R-1)

The canonical form is **exactly 10 digits, the first not 0**: `^[1-9][0-9]{9}$`. This is what the database stores.

| Input | Result |
|---|---|
| `9876543210`, `98765 43210`, `98765-43210`, `(98765) 43210` | `9876543210` |
| `+91 98765 43210`, `+919876543210`, `(+91) 98765-43210` | `9876543210` |
| `91 98765 43210` (12 digits starting 91, no `+`) | `9876543210` |
| `098765 43210` (11 digits starting 0) | `9876543210` |
| `044 2345 6789` (a landline with its trunk 0) | `4423456789` |
| `9123456789` (a mobile that itself starts 91) | `9123456789`, kept as is (10 digits) |
| empty or whitespace only | refused: "Enter a phone number" |
| letters, `ext`, `/`, `#`, full-width or zero-width characters, more than 30 characters | refused: "Use only digits, spaces and + ( ) - ." |
| `+` anywhere other than the start (or just after `(`), or used twice | refused: "A '+' may only start the number, as +91" |
| `+1 …`, `+44 …`, `+98765 43210` | refused: "Only Indian numbers (+91) are accepted" |
| `0091 98765 43210`, `+91 098765 43210`, `0987654321` | refused (ambiguous or leading 0) |
| 9 digits, 11 digits not starting 0, 12 digits not starting 91, 13 or more digits | refused: "Enter a 10-digit Indian number, optionally with +91 or a leading 0" |

**Where it is enforced:**

1. `backend/src/lib/phone.ts` holds one pure function, `normalizeIndianPhone`. The zod `phone` field normalises **before** validation, the uniqueness check and storage.
   - A refused number is `400 validation_failed`, and `details` names the field with the reason.
   - This applies to `POST /api/contacts` and to the staff `PATCH`.
2. Migration 0008 adds CHECK `contacts_phone_canonical`. Any path that skips the backend is refused. Through the API this is `422 invalid_phone`, and the constraint name is never shown.
3. Uniqueness: the existing global index now compares canonical values, so every spelling of one number is `409 duplicate_contact`. The message stays generic, for every team (C7).
4. Search: a complete number typed in any spelling is normalised before matching. A partial number still matches on its digits.
5. Display: the stored value is canonical, and the frontend formats it on screen.
   - A mobile number shows as `+91 98765 43210`; other numbers show as `+91 4423456789`.
   - `tel:` links dial `+91…`.
   - No second display column was added. Rationale: one source of truth and no new column, and the display form follows from the canonical value.

**Existing contacts are never rewritten or merged.**
- 0008 refuses to apply (and changes nothing) if any existing contact has a non-canonical phone.
- In that case it reports only counts, never values.
- Cleaning up such rows would be a separate, reviewed step. See §5.

### D-2: Blacklisted is admin-only (decision Q-3)

- **Backend:** `assertStatusChangeAllowed` (`authz/policy.ts`) runs for create and update.
  - A non-admin who creates a contact as Blacklisted, sets Blacklisted, or moves a contact *out of* Blacklisted gets `403 blacklist_admin_only` ("Only an admin can set or clear Blacklisted").
  - This uses the established `ForbiddenError` format.
  - In an update, the check runs after the row is locked, so it uses the current status rather than a stale one.
- **Database (0008):** `trg_contacts_blacklist_guard` (BEFORE INSERT OR UPDATE OF status) and the locked-down `public.contacts_blacklist_guard()`.
  - The function is SECURITY DEFINER, owned by postgres, with a pinned search_path and no PUBLIC EXECUTE.
  - It raises 42501 unless `current_app_user_role()` is `admin`.
  - Direct SQL as `hrdb_app` is therefore refused for members and EDs, including through a test-only route that skips the policy layer (an e2e test covers this).
  - A superuser maintenance session with no app user is allowed, matching the existing write guard.
- **Unchanged:** every other transition between the 13 statuses, for every role. Members may still edit notes and the follow-up date of a Blacklisted contact.
- **RLS:** no policy was changed or loosened. The new trigger adds a refusal and never grants anything.

### D-3: optimistic concurrency

- **Database (0008):** column `contacts.version integer NOT NULL DEFAULT 1`, with CHECK `version >= 1`.
  - The BEFORE UPDATE trigger `trg_contacts_version` sets `NEW.version = OLD.version + 1` on every update, so a client cannot choose the version.
  - `hrdb_app` can SELECT `version` but has no INSERT or UPDATE grant on it. Its writable columns are still the same 51.
  - Existing rows start at 1.
- **API:**
  - Every contact response includes `version`.
  - `PATCH /api/contacts/:id` **requires** `version` (an integer ≥ 1), plus at least one other field.
- **Service order:**
  1. Lock the row (`SELECT … FOR UPDATE`). A missing or invisible contact is 404 first, so nothing leaks.
  2. Compare the versions.
  3. Check the status rule.
  4. `UPDATE … WHERE id = $1 AND version = $2`.
- **Result of a stale or future version:** `409 version_conflict`, with the message "This contact was changed by someone else after you opened it. Reload it to see the latest version, then make your change again."
  - Nothing is written, and the latest saved data is untouched.
  - Two simultaneous saves of the same version: the second waits on the row lock, then sees the new version and gets 409. Exactly one wins (tested with real parallel sessions).
- **Reassignment and history:** `POST /reassign` also moves the version on, so an edit based on the old owner is refused.
- **Frontend:**
  - The edit form and the status dialog send the version they read.
  - On `version_conflict` they reload the contact, show the latest values in the still-open dialog, and ask the user to make their change again. Nothing of the user's is saved silently.
  - The dialog keeps the reloaded copy, so a list page that still holds the old row cannot cause a loop of 409s.

## 3. Changed files

**New (untracked):**

| File | Purpose |
|---|---|
| `db/migrations/20261213_0008_contact_integrity.sql` | Migration 0008. SHA-256 `c78543f3eed3f66cd28fbc3a7822bc8088b7361667620fd2528f259d73b86513` |
| `db/rollback/20261213_0008_contact_integrity.down.sql` | Rollback of 0008. SHA-256 `9c482d70e873e74df4d1bbdd1d0312809cadd4a795832c4dd1fade9986046563` |
| `backend/src/lib/phone.ts` | Canonical phone rules (dependency-free) |
| `frontend/src/lib/phone.ts` | The same rules for early form errors, plus display and `tel:` helpers; a contract test keeps it identical to the backend |
| `backend/test/unit/contactIntegrity.test.ts` | Unit tests for D-1, D-2 and D-3 |
| `tests/db/contact_integrity/run_contact_integrity_test.sh` | Throwaway-cluster suite for 0008 |
| `db/plans/20261213_stage3_backend_correctness.md` | This report |

**Modified, backend:**

| File | Change |
|---|---|
| `src/modules/contacts/contacts.schemas.ts` | Phone normalised in the schema; `version` required in both PATCH bodies; `version` in the response |
| `src/modules/contacts/contacts.service.ts` | Locked compare-and-update with 409; status rule on create and update; `version` mapped |
| `src/authz/policy.ts` | `ADMIN_ONLY_STATUSES`, `assertStatusChangeAllowed` |
| `src/modules/contacts/contacts.query.ts` | `version` selected; canonical phone search |
| `src/db/pgErrors.ts` | `contacts_phone_canonical` → 422 `invalid_phone` |
| `src/plugins/swagger.ts`, `src/modules/api.routes.ts` | Documented the new error codes and the `version` field |
| `test/unit/policy.test.ts`, `test/unit/contactsQuery.test.ts` | Fixtures updated for `version` |
| `test/integration/authz.test.ts` | New migration level `0008`, with pinned definitions, comments and constraints for 0008 |
| `test/e2e/authz.e2e.test.ts` | Every contact PATCH sends its version. New Stage 3 block (20 tests). Requires 0005–0008 on the throwaway. A Blacklisted fixture is now created by the admin. The duplicate-phone test uses `+91 …` |

**Modified, frontend:**

| File | Change |
|---|---|
| `src/lib/types.ts` | `Contact.version`; phone documented as canonical |
| `src/api/contacts.ts` | `updateContact(id, version, patch)`; `isVersionConflict`; `newestContact` |
| `src/lib/permissions.ts` | `ADMIN_ONLY_STATUSES`, `canChangeStatus`, `statusChoices` |
| `src/components/contacts/StatusDialog.tsx` | Sends the version; non-admins are not offered Blacklisted and cannot move a contact out of it; reloads on conflict |
| `src/components/contacts/ContactFormModal.tsx` | Phone checked with the shared rule; a respelling of the same number is not a change; sends the version; reloads on conflict |
| `src/components/contacts/ContactTable.tsx`, `src/pages/ContactDetail.tsx`, `src/pages/member/Dashboard.tsx` | Formatted phone display and `tel:+91…` links |
| `test/api.test.ts`, `test/contract.test.ts` | Version-aware API tests. Contract tests: the frontend and backend phone rules give the same result on 26 inputs, and the shared source text is identical; admin-only statuses equal the backend's; the pattern equals 0008's CHECK |

**Modified, database tests:**
- `tests/db/lib/state_pins.sql`: the "other functions/triggers" fingerprints exclude 0008's objects, the same way they already exclude 0007's.
- Existing fixtures changed from formatted phones (`'+91 XXXXX YYYYY'`) to canonical ones (`'XXXXXYYYYY'`): `tests/db/fixtures/two_teams.sql`, `tests/db/lib/write_matrix.sql`, `tests/db/contact_ownership_0005_test.sql`, `tests/db/write_policies_live_login_checks.sql` (45 literals).
  - **Why:** these fixtures would violate 0008's CHECK. The canonical values are equally valid before 0008, and no fixture is pinned by hash.

**Modified, documentation:** `db/README.md` has a 0008 status row (**NOT APPLIED**) and a row for the new test runner.

**Not modified:**
- Applied or committed migrations and rollbacks (0001–0007).
- `db/CHECKSUMS.sha256` (it still checks: 12/12 OK).
- Seed scripts, environment files and credentials.
- No dependency was added or upgraded.

## 4. Tests run (all passed)

| Suite | Where | Result |
|---|---|---|
| Backend unit (`vitest run test/unit`) | no database (`DATABASE_URL` pointed at a dead port) | **515/515** (22 files) |
| Backend TypeScript (`tsc --noEmit`, including tests) | no database | clean |
| Backend integration, level 0008 (`HRDB_EXPECTED_MIGRATION=0008`) | throwaway: backup + 0005–0008 | **71/71** |
| Backend integration, level 0007 | throwaway: backup + 0005–0007 (shows the 0007 pins still hold and 0008 is absent) | **71/71** |
| Backend E2E (`vitest run test/e2e`) | throwaway `hrdb_e2e` with 0005–0008 | **277/277**, none skipped |
| `tests/db/contact_integrity/run_contact_integrity_test.sh` | own throwaway, port 5496 | **57 passed, 0 failed** (includes the 0005 (138), 0006 (23), 0007 (23) and write-policy (113) suites on 0008) |
| `tests/db/admin_invariant/run_admin_invariant_test.sh` (re-run because shared fixtures changed) | own throwaway, port 5495 | **42 passed, 0 failed** |
| `tests/db/seed/run_seed_rehearsal.sh` (re-run because shared fixtures changed) | own throwaway, port 5499 | **197 passed, 0 failed** |
| Frontend tests (`node --test`, including contract) | none | **129/129** |
| Frontend `tsc -b`, `check-ts-inputs`, `vite build` | none | clean (all 60 source files type-checked) |
| Frontend `oxlint` | none | 0 errors; 4 existing `set-state-in-effect` warnings (an existing pattern; no new kind) |
| Migration checksums (`sha256sum -c db/CHECKSUMS.sha256`) | none | **12/12 OK**; 0001–0007 unchanged against `HEAD` |

**What the new tests cover:**

| Area | Coverage |
|---|---|
| Equivalent phone spellings | Unit, contract, e2e and database (P). Every accepted spelling stores the same canonical value; every spelling of an existing number is `409 duplicate_contact`, across teams, with nothing added |
| Invalid, ambiguous and empty phones | Unit and e2e: 400 with a reason, nothing stored. Database: the CHECK refuses formatted values, as `422 invalid_phone` through a route that skips validation |
| Blacklisted for Admin, ED and Member | Unit (policy matrix and service), e2e (API and direct-SQL route) and database (B1–B18) |
| Blacklisted, negative cases | Member and ED: create, set and clear → 403, nothing changed |
| Blacklisted, positive cases | Admin: create, set and clear; other transitions still allowed for members and EDs; notes still editable on a Blacklisted contact |
| Concurrency | Unit (409 writes nothing; the UPDATE is conditional; the lock comes first; 404 before 409). E2E (stale 409 keeps the latest data; `Promise.all` of two edits gives exactly one 200 and one 409; reload and retry succeeds; reassignment moves the version on; `version` required and not settable). Database (V1–V11, including two real concurrent sessions where the second waits, then finds the version stale) |
| 0008 itself | Refuses when not postgres, without a single transaction, without 0007, when already applied, or when any phone is not canonical (counts only, nothing changed). Rollback and re-apply. A run without `--single-transaction`/`ON_ERROR_STOP` flags stops at its guard. Lockdown: owner, search_path, no PUBLIC or `hrdb_app` EXECUTE, `version` not writable, still 51 writable columns. A temp-table shadowing attempt (the Stage 2 F-2 technique) does not fool the new guard. All earlier suites (0005, 0006, 0007, write policies) pass with 0008 applied |

## 5. Migration requirements

1. **Order:** 0007 must be applied first, because 0008's pre-check refuses without it. Then 0008. Both still need your explicit approval, each separately.
2. **Before applying 0008 to `hrdb27`:**
   - Take and verify a backup, as for 0005–0007.
   - Run 0008's own pre-check, or this read-only query, which counts and never prints phones:
     ```sql
     SELECT count(*) FILTER (WHERE phone !~ '^[1-9][0-9]{9}$') AS not_canonical, count(*) AS total FROM public.contacts;
     ```
   - If `not_canonical > 0`, 0008 refuses and changes nothing. Those rows then need a separate, reviewed clean-up, contact by contact. Two rows that turn out to be the same number must be resolved by a person; they are never merged automatically.
   - As far as I know the live database has no users yet, so it should have no contacts. I did **not** query the live database to confirm this.
3. **Apply exactly like the earlier migrations:**
   ```
   psql -X -w -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 -f db/migrations/20261213_0008_contact_integrity.sql
   ```
   - It also sets `ON_ERROR_STOP` itself (lesson F-3 from Stage 2).
   - It takes `SHARE ROW EXCLUSIVE` on `contacts`, with a 5-second `lock_timeout`.
4. **Deployment dependency:** the Stage 3 backend reads and writes `contacts.version`, so it **must not be deployed before 0008**. Otherwise every contact read fails. The reverse also holds: after a rollback of 0008, the previous backend is needed.
   - The integration suite's level gate (`HRDB_EXPECTED_MIGRATION`) and the e2e precondition check both detect a mismatch.
   - The frontend must ship with the backend, because `PATCH` now requires `version`.
5. **After approval:**
   - Add the 0008 and rollback lines to `db/CHECKSUMS.sha256`.
   - Change the README status row to "Applied", with the date and backup.
   - Raise `HRDB_EXPECTED_MIGRATION` to `0008` wherever integration runs.
6. **Rollback:** `db/rollback/20261213_0008_contact_integrity.down.sql` (same flags).
   - It removes the guard, the version column and the phone CHECK.
   - Phones stay canonical; nothing is reformatted back.

## 6. Unresolved risks and items for your decision

| # | Risk or item | Note |
|---|---|---|
| R-1 | **Resolved: phone refinements beyond Q-7(a) approved by the user on 2026-12-13.** | The approved additions: a `+` only at the start (or after `(`) and only as `+91`; a 10-digit result starting with 0 is refused; `0091…` and `+91 0…` are refused as ambiguous; at most 30 input characters. Each is tested and easy to relax, but the backend, frontend and CHECK must change together |
| R-2 | **Foreign numbers are refused.** | Q-7 covers Indian numbers only. An overseas HR contact cannot be stored until there is a decision, which would need a new format (for example E.164) and a new migration |
| R-3 | Existing data in the live database is not verified. | 0008 refuses safely, but the count query in §5 has not been run against live |
| R-4 | **Stage 2 findings F-1 to F-4 are still open.** | None was in Stage 3's scope. The Stage 2 report proposed F-2's fix as "0008"; that number is now taken, so it becomes **0009**. The new 0008 objects do not repeat F-2: the guard is SECURITY DEFINER with a pinned search_path, the version function is SECURITY INVOKER with a pinned search_path, and a test shows temp-table shadowing does not fool them |
| R-5 | `POST /reassign` and the history/upload paths do not take a `version`. | Reassignment does move the version on, so concurrent field edits are protected. Two simultaneous reassignments are still last-writer-wins. Adding `version` to reassign is a small follow-up if wanted |
| R-6 | A list-page status change uses the version from when the list was loaded. | That is correct (a stale list is refused with 409 and the dialog reloads), but a busy list may show more conflicts. Consider refreshing the row when the dialog opens |
| R-7 | Display format. | The UI shows `+91 98765 43210` for mobiles and `+91 4423456789` for landlines. STD codes vary in length, so landlines are not grouped. Change it if you prefer another style |
| R-8 | The browser UI was not exercised. | The frontend changes are covered by type-checks, contract and API tests, and a production build, but not by a manual click-through. In particular, the conflict toast and refill were not checked by hand |
| R-9 | Error-code compatibility. | New codes: `blacklist_admin_only` (403), `version_conflict` (409), `invalid_phone` (422). An old client that omits `version` now gets 400. All three are documented in OpenAPI |
| R-10 | Superuser maintenance bypass. | The Blacklisted guard allows a session with no app user only if `session_user` is a superuser, as the existing write guard does. `hrdb_app` and `hrdb_seed` are not superusers |
