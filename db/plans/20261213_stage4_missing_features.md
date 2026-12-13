# HRDB — Stage 4: Missing Product Features

Date: 2026-12-13. Branch `hrdb/pre-review-baseline` (HEAD `2234c9f`); **nothing committed, pushed or deployed.**
Live database `hrdb27` on port 5433: **not written to**. Migrations 0008 and 0009: **not applied to live**.

All five features are implemented end to end: database (migration 0009), backend routes and services, frontend screens, and tests at every level.
Each feature works through the backend API and the database's own rules, not only through the UI.

| # | Feature | Database | Backend | Frontend | Tested |
|---|---|---|---|---|---|
| 1 | Admin action audit log | 0009: `audit_log`, triggers, RLS | `GET /api/audit-log`, application events | Admin › Audit log | DB A1–A26, X; e2e; unit |
| 2 | Contact deletion | 0009: soft delete, definer functions | delete, restore, deleted list | Delete on a contact; Admin › Deleted contacts | DB D1–D26; e2e; unit |
| 3 | Bulk transfers and handover | no schema change | preview + commit | Select and transfer (ED, admin); Hand over (Users) | e2e; unit |
| 4 | CSV exports | audit event only | `POST /api/contacts/export` | Export buttons (ED, admin) | e2e; unit |
| 5 | Bulk CSV import | 0009: `uploads.import_key`, member upload branch | template, preview, commit | Upload page | DB U1–U5; e2e; unit |

---

## 0. What was inspected first

- **Requirements and decision register** (the R- and Q- items cited below): R14 (delete and export: EDs and admins), Q-4 (Blacklisted is never deleted), Q-5 (soft deletion; an admin restores; phone and email freed), Q-13 (reason required across teams and for handover), Q-14/Q-14b (transfers keep status and follow-up; stale previews move nothing), Q-15 (handover can deactivate), Q-25 (partial import with a report), Q-27 (import rate limit), Q-29 (admin list of deleted contacts), Q-35 (login-denied audit), Q-36 (pitch edits audited), Q-48 (no undo-import), Q-49 (team snapshot on transfers), Q-50 (deletion reason).
- **Schema** at 0008: `contacts` (with `version`), `contact_status_history`, `users`, `teams`, `hr_pitch`, `uploads`, RLS policies from 0001–0008, the 51 writable columns of `hrdb_app`.
- **Backend**: Fastify routes in `modules/api.routes.ts`, `withActor` transactions (RLS context set per request), `authz/policy.ts`, `db/pgErrors.ts`, swagger route-error table.
- **Frontend**: `api/*`, `lib/permissions.ts` (mirrors `policy.ts`, checked by `test/contract.test.ts`), contact table and dialogs, Users page, Upload page (template only, "not available yet").

## 1. Migration 0009 (`db/migrations/20261213_0009_audit_and_contact_lifecycle.sql`)

- SHA-256 `c9764b80eb7798cb92125e08b56d83f88c12f0be40ce3a23de0ca353141e3c88`.
- Rollback `db/rollback/20261213_0009_audit_and_contact_lifecycle.down.sql`, SHA-256 `85696a2c2ba46f7b24175036fb98a5dc749558ee3d740b1a1544b89500bbcfe5`.
- Pre-checks: run as `postgres`, inside one transaction, with 0008 present and 0009 absent. Each refusal creates nothing (M1, M2, M5).
- Post-checks run inside the migration.
- The rollback refuses in three cases (M7, M8, M13):
  - while any contact is soft-deleted;
  - while any import key exists;
  - while `audit_log` has rows, unless `-v allow_audit_drop=yes` is passed.
- After rollback, `pg_dump --schema-only` is identical to 0008's (M10), and 0009 re-applies (M12).
- Applied, existing contacts keep all their data (M4).
- **Not in `db/CHECKSUMS.sha256`**: add it when approved, as with 0008.
- **Order:** 0007 → 0008 → 0009, each needing its own approval.

---

## Feature 1 — Admin action audit log

### Design
- **One append-only table, `public.audit_log`.** Columns: id, `occurred_at`, `actor_id`, `system_actor`, `action`, `entity_type`, `entity_id`, `before`, `after`, `details`, all with CHECK constraints.
- **Two kinds of writer:**
  - *Database triggers* record admin changes no matter which code path makes them. On `users`: `user.created/updated/deleted/linked/unlinked`. On `teams`: `team.*`. On `hr_pitch`: `pitch.section_*` (Q-36). On `contacts`: `contact.deleted` / `contact.restored`. They run as SECURITY DEFINER with a pinned `search_path`.
  - *The application* records five events, each restricted by role in the RLS INSERT policy:
    - `contacts.imported`: any role;
    - `contacts.exported` and `contacts.transferred`: ED, admin;
    - `contacts.handed_over` and `user.admin_replaced`: admin.
    It writes them in the same transaction as the change, so an audited action and its record commit or roll back together.
- **The application cannot forge or edit a row:**
  - A BEFORE INSERT trigger stamps the actor and time. The actor comes from `app.user_id`, else `hrdb.system_actor`, else `db:<login>`.
  - `hrdb_app` has column privilege only on `action, entity_type, entity_id, details` (A20, A21).
  - UPDATE, DELETE and TRUNCATE are refused by triggers for every role, the owner included (A8–A13). `hrdb_app` cannot disable them (X4).
  - Only a superuser could bypass this, by dropping or disabling triggers.
- **Only admins read it** (RLS SELECT, A22–A24). Even RETURNING on an ED's own export insert is refused (A14b).
- **No secrets or unnecessary personal data:**
  - Users: only role, team and active state are kept with values. A changed name or email is *listed* as changed, without its value (A2, A3).
  - `google_sub`, sessions, tokens and passwords are never recorded; sign-in linking records `user.linked` without the subject (A7; e2e).
  - Contact events hold ids, status, team and the reason, but no HR name, phone or email (D9).
  - Export and import events hold counts and column names only.
- **Reading:** `GET /api/audit-log` (admin) filters by action, entity type, entity id, actor, and from/to as IST days. It is paginated (max 200) and returns newest first.

### Files and schema
- 0009: `audit_log`, its indexes, `audit_log_stamp()`, `audit_log_append_only()`, `audit_admin_change()`, the triggers, RLS, and grants.
- Backend:
  - `modules/audit/audit.service.ts` (`recordAuditEvent`, `listAuditEvents`);
  - `users.service.ts` (`replaceAdmin` → `user.admin_replaced`);
  - `api.routes.ts`, `plugins/swagger.ts` (`audit` tag), `authz/policy.ts` (`audit.read`).
- Frontend: `api/audit.ts`, `pages/admin/AuditLog.tsx` (filters, summary, JSON details), nav and route `/admin/audit`.

### Acceptance criteria
| Criterion | Evidence |
|---|---|
| Actor, action, record, timestamp, before/after | A1, A3–A6, A14; e2e "an admin change is recorded by the database…" |
| Not editable by application users | A8–A10, A18–A21, X2–X4; e2e "the application cannot change, remove or forge audit rows, even skipping the backend" |
| Not editable by the table owner either | A11–A13 |
| Only admins read it | A22–A24, A14b; e2e "only admins read the audit log" |
| No passwords, tokens, secrets or unneeded PII | A2, A3, A7, D9; e2e sign-in `user.linked` test |
| Admin replacement recorded once, by the acting admin | e2e "the earlier admin replacement left one user.admin_replaced event…" |

### Remaining risks
- **Q-35 (login-denied attempts) is not audited.** A denied sign-in has no `app.user_id`, and the policy has no branch for it. A later, small change would add one.
- `actor_id` has no foreign key, so events survive the deletion of a user. The list shows "Former user".
- `user.linked` from sign-in is attributed to `db:hrdb_app` (a system actor), because the session does not exist yet.
- A superuser can still alter history. This is inherent to PostgreSQL, so restrict who holds `postgres`.

---

## Feature 2 — Contact deletion

### Design
- **Soft deletion only.** The brief says "never permanently delete data without an approved retention policy". There is none, so nothing is hard-deleted.
  - `hrdb_app` has no DELETE on `contacts` (D14, X2; e2e "nothing in the application can hard-delete a contact").
- **Columns:** `deleted_at`, `deleted_by`, `delete_reason`, with a CHECK of 3–500 characters (Q-50).
- **Who:** an ED deletes in their own team; an admin deletes any contact (R14). Members never delete (D1).
  - Another team's contact is answered as *not found*, revealing nothing (D3).
- **Blacklisted contacts are never deleted**, not even by an admin (Q-4, D7).
- **Optimistic concurrency:** the caller sends the `version` they read. A stale version changes nothing (D4, HRD02 → 409 `version_conflict`).
- **Referential integrity and history:** the row stays, so status history, uploads and the audit log keep pointing at it (D11).
  - Every SELECT and UPDATE policy hides deleted contacts from everyone (D12).
  - The phone and email unique indexes become partial, so the number can be added again (Q-5, D16).
- **Restore:** admin only (D17). It is refused while another contact uses the phone or email (D18, HRD04 → 409 `restore_conflict`). A restored contact returns with its history (D22, D23).
- **Audit:** a trigger writes `contact.deleted` (reason, status, owner, team) and `contact.restored` (D9, D24).
- **Implementation:** three SECURITY DEFINER functions (`contact_soft_delete`, `contact_restore`, `contacts_deleted_list`) with a pinned `search_path` and EXECUTE for `hrdb_app` only. They check the role from `app.user_id` themselves (D26), because the SELECT policy hides deleted rows and RLS alone cannot express "restore what you cannot see".
  - The backend pre-checks as the caller (404, 409 `version_conflict`, 409 `blacklisted_not_deletable`), then calls the function.

### Files and schema
- 0009: columns, CHECK, partial unique indexes, policy changes, three functions, `trg_contacts_deletion_audit`.
- Backend:
  - `modules/contacts/lifecycle.service.ts`;
  - routes `POST /api/contacts/:id/delete`, `POST /api/contacts/:id/restore`, `GET /api/contacts/deleted`;
  - `pgErrors.ts` (HRD01–HRD04, 22023);
  - policy actions `contact.delete`, `contact.restore`.
- Frontend:
  - `components/contacts/DeleteContactDialog.tsx` (reason, confirmation, version);
  - Delete button on `ContactDetail.tsx` (ED, admin; hidden for Blacklisted);
  - `pages/admin/DeletedContacts.tsx` (list, restore with confirmation), nav and route `/admin/deleted`.

### Acceptance criteria
| Criterion | Evidence |
|---|---|
| Authorization (role and team) | D1–D3, D17, D20; e2e "members cannot delete; an ED cannot delete another team's…" |
| Confirmation | UI dialog requires a 3–500 character reason; DB D5, D6 |
| Referential integrity | Row kept; D11, D22–D23 |
| Status history preserved | D11, D23; e2e "the team ED deletes: hidden everywhere, history kept, phone free again, audited; only an admin restores" |
| Audit event | D9, D24 |
| Recovery | D18, D22, D24 |
| No permanent deletion | D14, X2; e2e "nothing in the application can hard-delete a contact" |

### Remaining risks
- A restored contact may belong to an owner who has since been deactivated. Reassign it after restoring.
- There is no retention policy, so deleted contacts are kept indefinitely. That is deliberate until a policy is approved.

---

## Feature 3 — Bulk transfers and handover

### Design (no schema change)
- **Two kinds:**
  - `selected`: chosen contacts. An ED moves within their team; an admin moves anywhere.
  - `handover`: *all* of one person's contacts. Admin only (Q-15).
- **Preview** (`POST /api/contacts/transfers/preview`) changes nothing.
  - It validates every selection: the target must be an active member or ED the caller may assign to, and every contact must exist and be visible.
  - One bad id refuses the whole request (404 `contacts_not_found`).
  - It returns the contacts, whether any move crosses teams, whether a reason is required, and a token.
  - The token is the SHA-256 of the kind, from, to, and each contact's `id:version:owner`.
- **Commit** (`POST /api/contacts/transfers`) runs in one transaction:
  - It re-reads the contacts `FOR UPDATE` in id order (no deadlocks between two transfers) and recomputes the token.
  - If anything changed, it returns 409 `transfer_stale` and nothing moves (Q-14b).
  - Otherwise it updates the owner of each contact. Status and follow-up dates are kept (Q-14).
  - The existing history trigger writes "Reassigned from X to Y" for each contact.
  - A reason is required for a handover and for any move across teams (Q-13, 422 `reason_required`).
  - `deactivateFrom` (handover only) deactivates the previous owner through the normal user update, in the same transaction. If that is refused (for example, a team's ED), nothing moves.
- **Audit:** one `contacts.transferred` or `contacts.handed_over` event per transfer, holding:
  - the kind, reason and count;
  - the target, source and their teams;
  - whether the source was deactivated;
  - the contacts' teams before the move (Q-49 snapshot);
  - the cross-team flag and the contact ids.
- Limit: 2,000 contacts per transfer.

### Files
- Backend: `modules/contacts/transfers.service.ts`, routes, policy actions `contact.transfer` and `contact.handover`.
- Frontend:
  - `components/contacts/TransferDialog.tsx`: choose the owner, see the preview, give a reason, confirm, and re-preview on a stale result;
  - checkbox selection across pages in `ContactTable.tsx` / `ManageContacts.tsx` (ED team view, admin all-contacts view);
  - Hand over button and dialog with a deactivate option on `pages/admin/Users.tsx`.

### Acceptance criteria
| Criterion | Evidence (e2e) |
|---|---|
| Preview, validate all, confirm, atomic | "an ED previews and moves selected contacts within the team; status and follow-up kept; history and one audit event" |
| Validation failure rolls back everything | "every selection is validated: members refused, other teams refused, the whole request refused" |
| Stale preview moves nothing | "Q-14b: if any contact changed after the preview, nothing is transferred" |
| Ownership and status history preserved; audit | the tests above, plus "an admin moves contacts across teams only with a reason (Q-13); team snapshot recorded (Q-49)" |
| Handover with optional deactivation | "handover (admin): all of a person's…" |

### Remaining risks
- The transfer reason is kept in the audit log only. The per-contact history note is the trigger's standard "Reassigned from X to Y".
- The token is a plain SHA-256, not an HMAC. It detects staleness but does not prove that a preview happened. That is acceptable: the commit validates everything again anyway.

---

## Feature 4 — CSV exports

### Design
- `POST /api/contacts/export {scope, teamId?}` returns JSON `{fileName, csv, rowCount}`.
- **Scope:**
  - An ED exports their own team only. Any other scope gets 403 `export_scope`.
  - An admin exports everything, or one team (`scope:'team'` without `teamId` gets 422 `team_required`).
  - Members get 403.
- The query runs as the caller under RLS, so deleted contacts and contacts outside the scope are never included.
- **Field access:**
  - An ED's file has the contact fields and the owner's *name*.
  - An admin's file adds `Owner email` and `Team`.
  - The audit event records whether owner emails were included.
- **Formula-injection protection:** a cell that starts with `= + - @`, tab or CR gets a `'` prefix.
- **Encoding:** UTF-8 with a BOM, so Excel shows Tamil and other non-ASCII names correctly. CRLF line endings. RFC 4180 quoting: commas, quotes and line breaks are quoted, and quotes are doubled.
- Dates are in IST; the file name carries the IST date. Limit: 50,000 rows.
- **Audit:** `contacts.exported` with the scope, team, row count, column list and `owner_emails_included`.
- A dependency-free writer was added in `backend/src/lib/csv.ts`; no new package.

### Files
- Backend: `lib/csv.ts`, `modules/contacts/export.service.ts`, route, policy `contact.export`.
- Frontend: Export button in `ManageContacts.tsx` (ED: "Export team"; admin: "Export all", or the team chosen in the filter), `downloadCsv` in `lib/csv.ts`.

### Acceptance criteria
| Criterion | Evidence |
|---|---|
| Role-based field access and clear scope | e2e "members cannot export; an ED exports only their own team", "an admin exports all contacts or one team, with owner email and team" |
| Formula injection, UTF-8, escaping | unit tests for `lib/csv.ts` (`neutraliseFormula`, quoting, BOM, CRLF); e2e "an ED export: own team only, no owner emails, formulas neutralised, deleted contacts left out, audited with the count" |
| Audit event | same e2e test; DB A14 |

### Remaining risks
- The reply is JSON-wrapped CSV, not a streamed `text/csv` download. This is simpler with the CSRF-protected POST, and it is bounded by the 50,000-row limit.
- An export is a copy outside HRDB; the audit log records who took it and how many rows.

---

## Feature 5 — Bulk CSV import

### Design
- **Template:** `GET /api/contacts/import/template` returns the header row `hr_name,phone,email,company,interview_mode,hr_count,transport,internship,address`. Common header spellings are accepted as aliases.
- **Preview:** `POST /api/contacts/import/preview` runs the whole import inside a transaction that is always **rolled back** (`withActor(..., {rollback: true})`). The database's own rules (RLS, triggers, unique indexes, phone CHECK) give the exact outcome, and nothing is saved.
  - Each row gets one of four results: `new`, `invalid` (with field and code), `duplicate_in_file` (the first row wins, and the earlier line is named), or `already_in_hrdb`.
  - Errors never echo a value. `already_in_hrdb` says nothing about the other contact or its owner.
  - The preview returns a token: a hash of the file, the recipient and the row outcomes.
- **Commit:** `POST /api/contacts/import` with `{csv, fileName, forMemberId?, token, importKey}`.
  - It takes an advisory lock, then re-runs the validation. If the outcome differs from the preview, it returns 409 `import_changed` and imports nothing.
  - It inserts the new rows in one statement (`INSERT … SELECT FROM unnest(…) ON CONFLICT DO NOTHING`). A row that became a duplicate meanwhile is skipped as `already_in_hrdb`.
  - It writes the `uploads` record with the counts and `import_key`, plus a `contacts.imported` audit event.
- **Partial import is explicit and documented (Q-25).** Valid new rows are added and the others are skipped and listed. The commit itself is atomic: either all of the previewed new rows are added with their upload record and audit event, or nothing is.
- **Safe retries:** the client makes one `importKey` (a UUID) per confirmed preview. If the same key was already committed, the result is `replayed: true`, nothing is imported again, and the first result is returned (U4; e2e). `uploads.import_key` is UNIQUE.
- **Who:**
  - A member imports for themselves only (`recipient_not_allowed` otherwise; DB U1–U3 via the new member branch of the uploads INSERT policy).
  - An ED imports for an active member of their team; an admin for an active member or ED.
- **Limits:** 5,000 rows, 3,000,000 characters, and an 8 MiB request body. Rate limit: 30 previews or commits per user per 10 minutes (Q-27, 429 `rate_limited`).
- **Formats:** CSV (UTF-8, BOM accepted). Excel and Google Sheets users save as CSV; the page says so.

### Files and schema
- 0009: `uploads.import_key` (UNIQUE), `GRANT INSERT(import_key)`, a member branch in `uploads_insert_policy`.
- Backend: `lib/csv.ts` (`parseCsv`), `modules/contacts/import.service.ts`, three routes with an 8 MiB body limit, `db/transaction.ts` (`rollback` option), `pgErrors.ts` (`import_key_used`), policy `contact.import` and `assertImportRecipient`.
- Frontend: `pages/Upload.tsx`, rewritten: template from the API, recipient choice for ED and admin, file check, preview table (problem rows first, with per-field errors), confirm with an import key, and a result view. Also `api/contacts.ts` (`getImportTemplate`, `previewImport`, `commitImport`, `newImportKey`). The old client-side template, with its example person, is removed.

### Acceptance criteria
| Criterion | Evidence |
|---|---|
| Downloadable template | e2e "the template is downloadable"; frontend contract test: columns equal the backend's |
| Header and row validation, preview before import | e2e "preview: row outcomes without saving anything; "Already in HRDB" says nothing about the other contact"; unit (`parseImportFile`, aliases, errors) |
| Duplicate detection (in file and in HRDB) | same e2e test; unit |
| Row errors do not leak sensitive data | errors carry field and code only; e2e asserts no other-contact details |
| Explicit partial import, atomic commit | e2e "commit: imports the valid new rows in one go, records the upload and audit…" |
| Safe retries | same e2e test ("a retry with the same key imports nothing again"); DB U4 |
| Changed file, wrong recipient or bad file refused | e2e "a changed file, another recipient, or a bad file is refused, and nothing is imported"; "an ED imports for a member of their team" |
| Import audit records | e2e commit test; DB A16 |

### Remaining risks
- A preview or commit reveals whether a phone number or email already exists in HRDB. That is inherent to duplicate detection; it is rate-limited, never says whose it is, and is audited on commit.
- The rate limiter is in memory, per backend process. Several instances would each allow 30.
- The import token is a plain hash, like the transfer token: it detects change but does not prove a preview happened. The commit validates everything again.
- No undo-import (Q-48). Imported contacts are removed individually with soft deletion.
- No Excel (`.xlsx`) or Google Sheets import. `papaparse` is no longer used by the frontend source but is still listed in `package.json`; removing it is a dependency change, left for your approval.

---

## Changes across the codebase

**New files**
- `db/migrations/20261213_0009_audit_and_contact_lifecycle.sql`, `db/rollback/20261213_0009_audit_and_contact_lifecycle.down.sql`.
- `tests/db/stage4/run_stage4_test.sh`: 82 checks, port 5494.
- Backend:
  - `src/lib/csv.ts`;
  - `src/modules/audit/audit.service.ts`;
  - `src/modules/contacts/{lifecycle,transfers,export,import}.service.ts`;
  - `test/unit/stage4.test.ts` (50 tests).
- Frontend:
  - `src/api/audit.ts`;
  - `src/components/contacts/{DeleteContactDialog,TransferDialog}.tsx`;
  - `src/pages/admin/{AuditLog,DeletedContacts}.tsx`.
- This report.

**Modified files**
- Backend:
  - `db/transaction.ts`, `db/pgErrors.ts`, `authz/policy.ts`;
  - `modules/api.routes.ts` (10 new routes; existing routes unchanged);
  - `modules/contacts/contacts.schemas.ts` (`FIELD` exported);
  - `modules/users/users.service.ts`, `plugins/swagger.ts`.
- Backend tests:
  - `test/unit/{openapiDocument,adminRule}.test.ts`;
  - `test/integration/authz.test.ts` (migration level 0009 with pinned functions, triggers, policies, checks and indexes);
  - `test/e2e/authz.e2e.test.ts` (Stage 4 block).
- DB tests:
  - `tests/db/seed/run_seed_rehearsal.sh` (C6 fixture phone, F-S4-1);
  - `tests/db/lib/state_pins.sql` (`has0009` pin; 0009 objects excluded from "other");
  - `tests/db/{contact_ownership_0005,session_revocation_0006,write_policies_applied}_test.sql` (accept the 0009 policy, grant and column pins as well as the earlier ones).
- Frontend:
  - `src/api/{contacts,uploads}.ts`, `src/lib/{types,permissions,csv}.ts`;
  - `src/components/contacts/{ContactTable,ManageContacts}.tsx`;
  - `src/pages/{ContactDetail,Upload}.tsx`, `src/pages/admin/Users.tsx`;
  - `src/components/nav.ts`, `src/App.tsx`.
- Frontend tests: `test/{api,contract}.test.ts`. The contract parser now ignores `//` comments in `policy.ts`.
- `db/README.md`: 0009 row (NOT APPLIED) and the Stage 4 runner row.

**API contracts.** All existing routes keep their request and response shapes. The only additions are new routes, new error codes on those routes, and new policy actions.
- One observable change: a soft-deleted contact is now *not found* on every existing route. That is the intended meaning of deletion.

---

## Test results (all on throwaway clusters; the live server was not touched)

| Check | Result | Stage 3 baseline |
|---|---|---|
| `tests/db/stage4/run_stage4_test.sh` (M, A, D, U, X, T on 0009) | **82 passed, 0 failed** | new |
| `tests/db/contact_integrity/run_contact_integrity_test.sh` | **57 / 0** | 57 / 0 |
| `tests/db/admin_invariant/run_admin_invariant_test.sh` | **42 / 0** | 42 / 0 |
| Seed rehearsal (0005–0007), after the fixture fix below | **197 / 0** | 197 / 0 |
| Seed rehearsal with 0008 and 0009 applied first (scratch copy of the runner) | **196 / 1**: only S1, which compares the schema to the live 0007 baseline and must differ once 0008/0009 exist | new |
| Backend `tsc --noEmit` | clean | clean |
| Backend unit | **565 / 565** (+50) | 515 |
| Backend integration at 0009 | **72 / 72** | — |
| Backend integration at 0008 (database named `hrdb27`) | **72 / 72** | 71 |
| Backend e2e (both files) | **309 / 309** (+32: 22 Stage 4 scenarios, 10 new routes in the unauthenticated check) | 277 |
| Frontend tests | **141 / 141** (+12) | 129 |
| Frontend `tsc -b` and `npm run build` | clean (the existing >500 kB chunk warning only) | clean |
| oxlint | 9 warnings, all in files Stage 4 did not add; the committed HEAD gives the same 9 | reported as 4 in Stage 3, which was a miscount |
| `sha256sum -c db/CHECKSUMS.sha256` | **12 / 12 OK** | 12 / 12 |

---

## Deviations from the brief, and decisions to confirm

1. **Stateless import preview with a token and an idempotency key**, instead of storing uploaded rows in a staging table. No contact PII is kept at rest between preview and commit.
2. **Deletion and restore go through SECURITY DEFINER functions.** RLS hides deleted rows, so a plain UPDATE cannot restore them. The functions check the caller's role and team themselves, with a pinned `search_path` (D26).
3. **Transfer reason only in the audit log** (see Feature 3).
4. **Q-35 login-denied auditing is not implemented** (see Feature 1).
5. **Export and template replies are JSON-wrapped CSV.**
6. **Tokens are plain SHA-256**, not HMAC; the in-memory rate limiter is per process.
7. **The backend's Stage 4 routes need 0009.** Every other route keeps working at 0008, as integration at 0008 shows (72/72). Apply order: 0007 → 0008 → 0009, each with its own approval.
8. **Seed after 0009 works.** The seed, its role checks and recovery all pass with 0008 and 0009 applied (only the S1 schema-baseline check differs, as designed). With 0009, seeding writes `user.created` / `team.created` audit rows attributed to `db:hrdb_seed`, and a seed recovery writes `user.deleted` / `team.deleted`. Those rows stay (the log is append-only), and they make the 0009 rollback require `-v allow_audit_drop=yes`.

## Findings outside Stage 4's scope

- **F-S4-1 (test fixture, fixed).** `tests/db/seed/run_seed_rehearsal.sh` check C6 inserted a contact with phone `'1'`. Once 0008 is applied, its canonical-phone CHECK refuses that insert. Recovery then found nothing blocking and *emptied users and teams on the throwaway* (C7–C13 failed). The fixture now uses `9000000001`, which is valid at every level; the rehearsal still passes 197/0 at 0005–0007.
- **F-S4-2 (pre-existing bug, NOT fixed: seed scripts are off-limits).** In `db/seed/recover_initial_seed.sql`, each refusal reason is added with `problems := problems || '…'`. PostgreSQL reads an untyped literal concatenated to an array as an array literal, so every refusal raises `malformed array literal: "<reason>"` instead of `RECOVER|REFUSED|<reason>`.
  - It still **fails closed**: the error aborts the transaction and nothing is deleted.
  - The rehearsal's checks pass only because the reason text appears inside the error. Seen directly in the 0009 rehearsal: `malformed array literal: "there are no users or teams; nothing to recover"`.
  - Fix, with your approval: `problems := pg_catalog.array_append(problems, '…')` (or cast each literal `::text`), then make the rehearsal grep for `RECOVER|REFUSED|`.

## Not done (by the rules of this stage)
- No migration applied to `hrdb27`. No live writes, deployment, commit or push. Nothing added to `CHECKSUMS.sha256`.
- Excel and Google Sheets import, undo-import, and the login-denied audit are left for later stages.
