# HRDB — Phase 2: Complete Application QA Report

**Date:** 13 Dec 2026, updated 14 Dec 2026 with the approved fixes (section H) and the M-1/Q-15 implementation (H.9) · **Branch:** `hrdb/pre-review-baseline` @ `83e3706` · **Target:** `127.0.0.1:5491/hrdb_local_test` (PG 19.0, system identifier `7718800093974607588`)

Every database write in this pass went to throwaway clusters on ports 5475, 5478, 5480, 5481 and 5499. Each was created from a verified backup and deleted afterwards. `hrdb_local_test` (5491) was only read, through `postgres` with `default_transaction_read_only=on`, after its identity was confirmed. The two servers that are not authorised for this work, live `hrdb27` on 5433 and PG 18 on 5432, were never connected to.

---

## A. Executive summary

> **Status after the fixes (14 Dec 2026), detailed in section H.** QA-01 and QA-02 are **fixed** in application code with no schema change. HR pitch writes are now **Admin-only** in the backend authorization layer. The integration suite and the seed rehearsal are updated for 0011 without loosening any check. Every suite passes with exit code 0:
> - backend unit 618/618, frontend 154/154;
> - E2E at 0011 366/366, E2E at 0010 319 passed and 47 skipped (0011-only);
> - integration 75/75 at each of 0008, 0009, 0010 and 0011;
> - Stage 7 90/90, seed rehearsal 197/197 at 0007 and 200/200 at 0011, release rehearsal 35/35.
>
> QA-03 is deferred. H-1 is documented, not implemented. **Later on 14 Dec, M-1 (0012) and Q-15 (0013) were approved, implemented and verified on throwaways (H.9); they are not applied to any kept database**, so a database at 0011 (5491) still admits ED pitch writes (H.4). **Phase 2 QA: GO** for the 92-user, 6-team synthetic-format seed rehearsal path, with the conditions in H.8. Nothing is committed, pushed or deployed.
>
> **Update 15 Dec 2026:** the browser UI pass was re-run after the fixes and Q-15, on a throwaway stack at 0013 with synthetic data (H.10). QA-01 and QA-02 are confirmed fixed in the UI. The Q-15 handover flow was browser-tested for the first time. 5 new Low-severity UI findings (BV-01 to BV-05) are open, none fixed. (The fixes and docs were committed on 14 Dec, last commit `fdd68f9`, not pushed.)

The rest of this section, and sections B–E, record the original QA run of 13 Dec.

- **Automated suites:**
  - Backend unit: **610/610**
  - Frontend: **141/141**
  - Backend E2E at migration 0011: **330/330**
  - Stage 7 database runner: **90/90**
  - Release rehearsal: **35/35** and `verify_release` **27/27**
  - Typecheck and both builds: **pass**
- **Integration suite at 0011:** 14 tests fail. All of them are out of date: they set `app.user_id` directly, sign in as `hrdb_app`, or pin pre-0011 catalog text, all of which 0011 deliberately refuses. The same suite passes **73/73** at 0008, 0009 and 0010. This is test debt, not a defect in the application.
- **New gap tests:** `backend/test/e2e/qa_phase2.e2e.test.ts` covers phases C–J and passes **33 of 34**. The single failure is defect **QA-02**.
- **Browser pass:** run on an isolated stack with synthetic users and sessions minted through `login_google`; no Google was involved.
  - Admin, ED and Member views all behave as specified, including role routing, delete with a reason, restore, the audit view and dashboards.
  - It confirmed QA-01 and QA-02 in the UI, and found one cosmetic issue (QA-03).
- **Defects:** no Critical or High defects were found.
  - **QA-01 (Medium):** a CSV that isn't UTF-8 is silently corrupted and stored.
  - **QA-02 (Low–Medium):** team names that differ only by case or spacing are both accepted.
  - **QA-03 (Low):** the Users table is cramped at narrow widths.
- **Security:** authorization held in every test. No forged identity was accepted, and every role × endpoint combination was enforced on the server. `user.linked` attribution is consistent but uninformative (recommendation H-1). Ports 5432 and 5433 listen on all interfaces.
- **Baseline:** both Admins are intact, Admin 1's Google link is intact, and the migration checksums are verified. No application code, migrations or `.env` were changed.

---

## B. Test results

These tables are the **original run (13 Dec)**. Rows marked FAIL were re-tested after the fixes; see H.3. Only PASS, FAIL, BLOCKED and NOT TESTED are used. "QA" means `qa_phase2.e2e.test.ts`, run at 0011 on a throwaway cluster on port 5480. "UI" means the isolated browser stack on ports 5481/3981/5174.

### B.1 Automated suites (Phase B)

| Feature | Test performed | Result | Evidence | Outstanding issues |
|---|---|---|---|---|
| Backend unit | `vitest` with `DATABASE_URL` pointing at an unreachable `:1` and an empty pgpass | PASS | 610/610, 26 files | — |
| Backend typecheck | `tsc --noEmit`, including the new QA file | PASS | clean | — |
| Backend lint | oxlint on `src` and `test` (the backend has no lint script) | PASS | 0 errors, 2 warnings (`swagger.ts:213`; `import.service.ts:88` no-control-regex, intentional) | Add a lint script |
| Backend build | `tsc` build | PASS | `dist/` built | — |
| Frontend tests | `node --test` | PASS | 141/141 | — |
| Frontend lint | oxlint | PASS | 0 errors, 4 set-state-in-effect warnings (ContactTable, StatusDialog, ContactFormModal, PitchEditor) | Review the warnings |
| Frontend build | `vite build` | PASS | built; one 819 kB chunk | Code-split (Low) |
| Backend E2E at 0011 | `stage7_backend_suites.sh`, throwaway on 5480 | PASS | 330/330 | — |
| Backend E2E at 0010 | same | PASS | 319 passed, 11 skipped (0011-only) | — |
| Integration at 0008, 0009, 0010 | same | PASS | 73/73 each | — |
| Integration at 0011 | same | FAIL | 14 failures, all tests that 0011 makes outdated (list in summary §5) | Fixed 14 Dec: 75/75 at 0011, H.2 |
| Stage 7 database runner | `run_stage7_test.sh`, port 5478 | PASS | 90/90 | — |
| Seed rehearsal at 0011 | `seed_rehearsal_0011.sh`, port 5499 | FAIL | 193/197. S1 expects the 0007 fingerprint; A2–A4 set `app.user_id` manually, which 0011 now refuses. All 4 are known and by design. | Fixed 14 Dec: `LEVEL=0011` mode, 200/200, H.2 |
| Release rehearsal | with the verified pre-Stage 8 backup, port 5475 | PASS | 35/35, `verify_release` 27/27 | Needs `BACKUP=` set; the first run failed without it |

### B.2 Authentication and authorization (Phase C)

| Feature | Test performed | Result | Evidence | Outstanding issues |
|---|---|---|---|---|
| Real Google sign-in | Not repeated (the brief forbids triggering it unnecessarily) | PASS (observed) | The user's own sign-in at 23:00:15 produced a `user.linked` row and 1 active session on 5491 | Not re-run by QA |
| Unknown or inactive account | E2E plus QA | PASS | Inactive account: 403 `account_inactive`. Unregistered account: denied and audited as `auth.login_denied`. | — |
| Session tokens | QA: no cookie, empty, garbage, tampered | PASS | All 401 | — |
| Expired, idle and logged-out sessions | E2E `auth.e2e` | PASS | Expired gives 401 and clears the cookie; idle gives 401; logout and logout-all revoke the session in the database | — |
| CSRF and Origin | E2E | PASS | Missing or wrong token and a foreign origin are refused; from the browser, a POST without a session gets 401 with no details leaked | — |
| Role × admin endpoints | QA: Member and ED on every admin-only route | PASS | All 403 `forbidden`; database unchanged | — |
| Forged identity | QA: `?userId=`, `createdBy` in the body, another member's `ownerId` | PASS | 400, 400, 403 `owner_not_allowed`; the session still shows the caller | — |
| Frontend route guard | UI: Member opens `/admin/users` | PASS | "Page not found" shown; the server enforces the restriction independently | — |
| Admin replacement | E2E `admin replacement (F-04)`, including a concurrent replacement | PASS | Exactly one of two concurrent replacements wins; the outgoing Admin is signed out; one `user.admin_replaced` row is written | No real replacement was run, as the brief requires |
| Import rate limit | E2E (F-09) | PASS | 30 per 10 minutes per user, shared | — |

### B.3 Users (Phase D)

| Feature | Test performed | Result | Evidence | Outstanding issues |
|---|---|---|---|---|
| Email validation | QA: 8 bad variants; mixed case; duplicates | PASS | 400 ×8; stored lowercased and trimmed; 409 `email_taken` | — |
| Email validation in the UI | UI: `someone@gmail.com`, then `QA-UI-New@SVCE.ac.in` | PASS | Inline "must be an @svce.ac.in address"; the valid one is saved and shown lowercased | — |
| Name validation | QA: blank, over 150 characters, null | PASS | Blank and over-150 give 400. A null name is accepted (by design: the name is optional) | Observation O-1 |
| Role rules | QA | PASS | role=admin gives 409 `admin_replacement_required`; an ED with a team gives 409 `ed_team_inconsistent`; a Member with no team is accepted | Observation O-2 |
| Admin protection | QA: an Admin deactivating or demoting themselves or the other Admin, or being given a team | PASS | 403 `cannot_demote_self`, 409 `admin_replacement_required`, 409 `ed_team_inconsistent`; still 2 Admins | — |
| Deactivate and reactivate | QA | PASS | Sessions get 401 at once and are revoked with a reason; sign-in gives 403; after reactivation the old session stays 401 and a new sign-in works | — |
| Scope | QA: out-of-scope `GET /users/:id` | PASS | 404 | — |
| Users list UI | UI | PASS | Roles, teams, Active, "not signed in yet"; Admin is never offered as a role | QA-03 (layout) |

### B.4 Teams (Phase E)

| Feature | Test performed | Result | Evidence | Outstanding issues |
|---|---|---|---|---|
| Name validation | QA: blank, over 100 characters | PASS | 400 | — |
| Duplicate names | QA: exact, differing in case, double space | **FAIL** | Exact duplicate gives 409 `team_name_taken`. `qa team x` and `QA  Team X` both give **201**. | **QA-02**: fixed, H.1 |
| Duplicate names in the UI | UI: created `ui team alpha` next to `UI Team Alpha` | **FAIL** | Saved ("Team created"). The contacts team filter now lists two nearly identical teams. | **QA-02**: fixed, H.1 (API re-tested; UI not re-run) |
| ED eligibility | QA: inactive ED, Member, Admin, unknown id, an ED who already has a team | PASS | 422 `invalid_team_ed` ×4; 409 `ed_already_assigned`; no team created | — |
| ED eligibility in the UI | UI: New team ED picker | PASS | Lists only the active ED with no team | — |
| ED reassignment and locking | QA | PASS | Reassignment frees the old ED; deactivating or demoting a team's ED gives 409 `ed_locked` | — |
| Team deletion | QA: `DELETE /api/teams/:id` | PASS | 404 (no such route, by design) | — |
| Member cap | QA: 15th member | PASS | 14 accepted; the 15th gets 409 `team_full` | — |

### B.5 Contacts (Phase F)

| Feature | Test performed | Result | Evidence | Outstanding issues |
|---|---|---|---|---|
| Status transitions | QA: all 9 non-Admin statuses in any order | PASS | 11 changes produced 11 history rows | — |
| Blacklist | QA | PASS | Member sets it: 403 `blacklist_admin_only`. Admin can set it. Member can't remove it. | — |
| Field validation | QA: 14 bad payloads | PASS | All 400; nothing stored | — |
| Team follows owner | QA: Admin reassigns a contact to another team | PASS | 200; visible to the new team's ED; `teamId` filters agree | — |
| Delete and restore | UI: delete with a reason, Deleted list, Restore | PASS | Reason, actor and time shown; restored; `contact.deleted` and `contact.restored` audited with the reason | — |
| Lists and filters | UI: team filter on All contacts | PASS | Filtering to Beta shows exactly its 2 contacts | — |
| ED view | UI `/ed/contacts` | PASS | Only Team Alpha contacts; per-member filter; Export team | — |

### B.6 CSV import and export (Phase G)

| Feature | Test performed | Result | Evidence | Outstanding issues |
|---|---|---|---|---|
| File-level errors | QA | PASS | Empty: 400. Header only: 422 `no_rows`. Missing a column: `missing_columns`. Duplicate column: `duplicate_column`. Malformed quoting: `malformed_csv`. Blank lines only: `empty_file`. | — |
| Row rules | QA | PASS | Every rule enforced; error messages do not repeat the input values | — |
| Duplicates | QA plus UI | PASS | In-file duplicates by phone and email point back to the first row; matches already in HRDB detected; the UI shows "same as line 2" | — |
| Row limit | QA: 5000 and 5001 rows | PASS | 200 all new / 422 `too_many_rows` | — |
| Preview saves nothing | QA | PASS | Row counts unchanged after preview | — |
| Commit | QA plus UI | PASS | Imported 2, skipped 2; an upload record; `contacts.imported` with actor and session (UI: `rows_added=2`, `invalid=1`) | — |
| UTF-8, BOM and Tamil | QA | PASS | Imported intact | — |
| Non-UTF-8 (Excel ANSI) | QA plus UI with cp1252 `René`, `Société` | **FAIL** | Preview shows `Ren� Synthetic` as "Will be added". After commit the database holds U+FFFD (`has_replacement_char = t`). | **QA-01**: fixed, H.1 |
| Export | E2E plus QA | PASS | ED limited to their team; `scope:all` gives 403 `export_scope`; formulas neutralised; deleted contacts left out; audited with `row_count` and `owner_emails_included` | — |

### B.7 Audit (Phase H)

| Feature | Test performed | Result | Evidence | Outstanding issues |
|---|---|---|---|---|
| Attribution of application actions | QA census | PASS | Every row from the application has an actor and session | — |
| No personal data in the audit log | QA census | PASS | No email address and no Google subject in before, after or details | — |
| Audit log UI | UI | PASS | Read-only list, type filter, details dialog | — |
| `user.linked` | Read-only on 5491 plus UI | PASS (works as designed) | Actor `db:hrdb_login`; before, after, details and session all null. The UI shows the same, with no summary. | Recommendation H-1 |
| Contact create, update and status changes | QA census | PASS (by design) | Not in `audit_log`; recorded in `status_history` and `created_by` | Observation O-3 |

### B.8 HR pitch (Phase I) and dashboard (Phase J)

| Feature | Test performed | Result | Evidence | Outstanding issues |
|---|---|---|---|---|
| Pitch validation and ordering | QA | PASS | 400 ×8; sorted by order, then title; duplicate gives 409 `pitch_section_exists` | — |
| Pitch writers | QA | PASS (implementation) | Member 403; **ED 201**; Admin 201 | O-4 decided 14 Dec: Admins only; enforced, H.1 |
| Pitch audit | QA | PASS | Created, updated and deleted, each with actor and session | — |
| Admin dashboard | QA (compared with SQL) plus UI | PASS | Totals, by-status, teams compared and follow-ups match the 8 synthetic contacts | — |
| Member dashboard | UI | PASS | Own 6 contacts; one follow-up overdue since 10 Dec and one due today | — |
| ED dashboard | UI | PASS | Team totals, per-member bars and table, follow-ups | — |

### B.9 Security and integrity (Phase K)

| Feature | Test performed | Result | Evidence | Outstanding issues |
|---|---|---|---|---|
| Triggers and constraints | Read-only catalog on 5491 | PASS | All enabled. One constraint is NOT VALID (`uploads_import_fingerprint_required`, by design in 0010). | — |
| Row-level security | Read-only catalog | PASS | Enabled on every public table; `hrdb_auth.sessions` enabled and forced; policies `TO hrdb_app` only | — |
| Role privileges | Read-only catalog | PASS | `hrdb_app`: SELECT, plus column-level writes, plus DELETE on `hr_pitch`. `hrdb_login`: no table access; can execute only the 2 sign-in functions. `hrdb_seed` removed. | — |
| Two-active-Admin invariant | Read-only | PASS | 2 active Admins; Admins own 0 contacts | — |
| Server settings | Read-only | PASS | `listen_addresses` 127.0.0.1, scram-sha-256, `log_statement` none | — |
| Other local servers | `netstat` only | FAIL | 5432 and 5433 listen on `0.0.0.0` and `[::]` | Security finding S-1 |
| UI on a phone-sized screen | — | NOT TESTED | Time; only the 1024 px layout was reviewed | — |
| Load and performance | — | NOT TESTED | Out of scope; the concurrency E2E tests cover correctness only | — |

---

## C. Defect register

**No Critical or High defects were found.**

### QA-01 (Medium): a CSV that isn't UTF-8 is silently corrupted and stored

**Status: FIXED (14 Dec 2026), see H.1.**

- **Where:**
  - `frontend/src/pages/Upload.tsx`, the file `onChange` handler (about line 90): `const csv = await f.text()`.
  - Backend `backend/src/modules/contacts/import.service.ts` `validateRow`: accepts U+FFFD.
- **Reproduction:**
  1. In Excel, save a sheet containing `René` / `Société` as "CSV (Comma delimited)" (Windows-1252).
  2. Upload it.
- **Expected:** the file is refused with "Save as CSV UTF-8", or the affected rows are marked as errors.
- **Actual:** `File.text()` always decodes as UTF-8 and turns every invalid byte into U+FFFD. The preview says "Will be added" and the import stores `Ren� Synthetic` / `Soci�t� G�n�rale Synthetic`. Confirmed in the database: `has_replacement_char = t`.
- **Impact:** company and HR names are permanently mangled. Excel's default CSV format is not UTF-8, so this is likely during the real HR import.
- **Recommended fix:** do both.
  1. Frontend: decode with `new TextDecoder('utf-8', { fatal: true }).decode(await f.arrayBuffer())`. On failure, show "This file isn't UTF-8. In Excel use *CSV UTF-8 (Comma delimited)*."
  2. Backend: reject any row containing U+FFFD with a row error (`encoding: file is not UTF-8`), or reject the whole file with `422 invalid_encoding`.
- **Regression tests:**
  - Frontend unit test: a decoder helper rejects cp1252 bytes.
  - E2E: a preview containing U+FFFD gives a row or file error, and a commit stores nothing with U+FFFD. Extend the existing QA encoding test.

### QA-02 (Low–Medium): team names that differ only by case or spacing are accepted

**Status: FIXED in the application (14 Dec 2026), see H.1.** The optional database index is proposed in H.5, not applied.

- **Where:**
  - `backend/src/modules/teams/teams.service.ts` `createTeam` / `updateTeam`, and the `TeamCreateBody` / `TeamUpdateBody` schemas (name: trimmed, 1–100 characters only).
  - Database: `teams_name_key UNIQUE(name)` is an exact match.
- **Reproduction:** with `QA Team X` already present, `POST /api/teams` with `qa team x`, or with `QA  Team X` (two spaces).
- **Expected:** 409 `team_name_taken`. The seed tooling already treats names as unique ignoring case, with repeated spaces collapsed.
- **Actual:** 201. In the UI, the team filter then lists both "ui team alpha" and "UI Team Alpha".
- **Recommended fix:**
  - Service: collapse internal whitespace, then check case-insensitively with `lower(name) = lower($1)`, returning 409.
  - Optionally, a migration adding `UNIQUE (lower(name))`. That needs approval and a new migration with its checksum; it is not a change to existing migrations.
- **Regression test:** `qa_phase2.e2e.test.ts` › Phase E duplicate names. It currently fails and should pass after the fix.

### QA-03 (Low, cosmetic): the Users table is cramped at narrow widths

**Status: DEFERRED (decision 5, 14 Dec 2026).**

- **Where:** `frontend/src/pages/admin/Users.tsx` table layout.
- **Reproduction:** open `/admin/users` in a viewport about 1024 px wide (sidebar open).
- **Actual:** the role select is clipped to "Membe", the team to "UI Team Alp", and "Hand over" wraps.
- **Expected:** readable controls, or a horizontally scrolling table.
- **Recommended fix:** set `min-w` on the selects, or `overflow-x-auto` with a minimum table width.
- **Regression test:** a visual check, or a Playwright test at 1024 px if one is added later.
- *Update 15 Dec 2026 (H.10):* still present. At 1280 × 800 the table fits, but the role select reads "Membe". At 1024 × 768 the table (719 px) scrolls inside its 687 px card, Hand over is clipped and emails wrap. Still DEFERRED.

### Observations (not defects; decisions or test debt)

| ID | Observation | Recommendation |
|---|---|---|
| O-1 | A user can be created with no name (null) | Fine if intended; the UI marks it "Optional" |
| O-2 | A Member can exist with no team | Fine for onboarding; the UI default is "No team yet" |
| O-3 | Contact create, update and status changes aren't in `audit_log` | By design (`status_history`). Write it down for reviewers. |
| O-4 | EDs can edit the HR pitch; the brief says Admins only | **Decided 14 Dec: Admins only.** Enforced in the backend (H.1). The database policies still admit EDs: see H.4 and proposal M-1. |
| O-5 | Integration suite: 14 failures at 0011; seed rehearsal: 4 | **Done 14 Dec** (H.2). |
| O-6 | 821 kB frontend chunk; lint warnings (2 backend, 9 frontend, 0 errors; none new from the fixes) | Low priority |

---

## D. Security findings

| ID | Severity | Finding | Recommendation |
|---|---|---|---|
| S-1 | Medium (host) | PG 18 (5432) and live `hrdb27` (5433) listen on `0.0.0.0` and `[::]`. Only `netstat` was used; no connection was made. | Set `listen_addresses = '127.0.0.1'` on both, or firewall them. The user should do this on those servers. |
| S-2 | Low | `backend/.env` points `DATABASE_URL` at live 5433, and some test helpers fall back to `.env` | Keep setting `DATABASE_URL` explicitly. Consider making test helpers refuse to start without `HRDB_E2E_*`. |
| H-1 | Low (auditability) | `user.linked` is attributed to `db:hrdb_login` with no details. `login_google` doesn't set `hrdb.system_actor`, unlike `record_sign_in_denied` (`auth:google-sign-in`). | **Not implemented (decision 4, 14 Dec): recommendation only; the existing row is unchanged.** In a new migration, set `hrdb.system_actor = 'auth:google-sign-in'` (transaction-local) inside `login_google`, and optionally add details `{"provider":"google"}`. Keep the raw Google subject out. Stage 7 check A7 would need updating. The existing row must not be changed. |
| S-3 | Info | Caddy's access log records full URIs (Stage 8.1 note) | Strip query strings before going live |
| S-4 | Info | `forese@svce.ac.in` is a shared account, accepted for local testing only | A rule decision is needed before live use |
| — | Pass | Authorization, forged identity, CSRF/Origin, session revocation, no personal data in the audit log, export formula neutralisation, database role separation | — |

---

## E. Database findings (`hrdb_local_test`, read-only)

- **Identity:** `hrdb_local_test`, 127.0.0.1:5491, system identifier `7718800093974607588`, PG 19.0, data directory `C:/hrdb-local-test/pgdata`.
- **Row counts:** users 2, teams 0, contacts 0, uploads 0, pitch 0, audit_log 4, sessions 1 (active). The same counts as before Phase 2: **nothing was written**.
- **The 4 audit rows:**
  - `auth.login_denied` by `auth:google-sign-in`
  - 2 × `user.created` by `local-bootstrap:two-admins`
  - `user.linked` by `db:hrdb_login`
- **Triggers:** all enabled.
- **Constraints:** one NOT VALID constraint, by design.
- **Row-level security:** forced on sessions.
- **Roles:** `hrdb_seed` is absent.
- **Settings:** local-only listening, scram-sha-256.
- **Migrations:** 0001–0011 applied. `db/CHECKSUMS.sha256` was verified from the repository root (**OK**), and git shows no change under `db/`.

---

## F. Remaining work (updated 14 Dec 2026)

The original list of 13 Dec is superseded. Items 1–3 of "before the 92-user seed" and item 1 of "before the real HR import" are done (section H). What remains is in H.8.

---

## G. Final state (updated 14 Dec 2026)

| Question | Answer |
|---|---|
| Both Admins intact? | **Yes, as of the last read-only check (13 Dec, after the QA run).** This round (14 Dec) was not allowed to connect to 5491, so it was **not re-checked**. Nothing in this round connected to 5491, 5432 or 5433, so nothing in it could change them. |
| Admin 1's Google link intact? | Same as above: intact at the 13 Dec check, not re-checked on 14 Dec, not reachable by this round. |
| Migrations or checksums changed? | **No.** `sha256sum -c db/CHECKSUMS.sha256` passes from the repository root (14 Dec). `git status` shows no change under `db/migrations`, `db/rollback` or `db/CHECKSUMS.sha256`. 0008–0011 were also checked against the SHA-256 values recorded in `db/plans` before every throwaway apply. |
| Schema or policies changed? | **No.** The fixes are application code only. Two migrations are proposed for approval and not written (H.5). |
| Live database accessed? | **No.** All database work ran on throwaway clusters on ports 5475, 5478, 5480, 5483, 5497 and 5499, each deleted afterwards. |
| `.env` or credentials changed? | **No.** Every run set `DATABASE_URL` (and `LOGIN_DATABASE_URL` where needed) explicitly to a throwaway. |
| Real data imported? | **No.** All fixtures are synthetic. |
| Application code modified? | **Yes, as approved (QA-01, QA-02, pitch Admin-only).** Every changed file is listed in H.6. Nothing is committed, pushed or deployed. |
| Fixtures cleaned up? | **Yes.** See H.3: every throwaway cluster stopped and deleted, no throwaway `postgres.exe` and no leftover data folder. Still running and not started by QA: the user's own dev servers (`npm run dev`, backend and frontend) and the 5491 service. |

---

## H. Fixes round (14 Dec 2026)

Approved on 14 Dec: fix QA-01 and QA-02 in application code; HR pitch Admin-only (decision 1); keep the QA test file and this report (2); update the 0011-outdated integration tests and seed-rehearsal checks without weakening protections (3); H-1 documented only (4); QA-03 deferred (5).

### H.1 Fixes

**QA-01: CSV encoding.**
- **Frontend (`frontend/src/lib/csvEncoding.ts`, new; `Upload.tsx`).** The file is read as bytes (`arrayBuffer()`), no longer with `File.text()`. Decoding order:
  1. UTF-8 BOM: strict UTF-8 (invalid bytes are refused, not replaced).
  2. UTF-16 LE or BE BOM: strict UTF-16.
  3. Valid UTF-8 (and not UTF-16 without a BOM): UTF-8.
  4. UTF-16 without a BOM: refused.
  5. Otherwise: Windows-1252, via an explicit table. The five bytes 1252 leaves undefined (0x81, 0x8D, 0x8F, 0x90, 0x9D) are refused. Node's and browsers' `TextDecoder('windows-1252')` is not used, because it maps 0x80–0x9F like Latin-1.
  6. Text that already contains U+FFFD is refused.

  A refusal clears the file and shows: save as **CSV UTF-8 (Comma delimited)** and upload again. A Windows-1252 file is accepted with a notice that Excel's ANSI CSV replaces Tamil and other non-Western letters with "?", so the preview should be checked. The help text names the Excel and Google Sheets save options.
- **Backend (`import.service.ts`).** Defence in depth for clients that bypass the page: before parsing, any U+FFFD or C1 control character (U+0080–U+009F, the signature of mis-decoded 1252) refuses the whole file with **422 `invalid_encoding`**. The message names the first line and the fix, and does not echo the value.
- **Unchanged:** every other validation, the preview, duplicate detection, commit and limits (the existing QA and E2E tests for them pass unchanged).

**QA-02: team names.**
- `teams.service.ts`: `createTeam` and a renaming `updateTeam` call `assertTeamNameFree` inside the request's transaction. It takes `pg_advisory_xact_lock(hashtext('hrdb:team_name'))`, then checks `lower(btrim(regexp_replace(name, '\s+', ' ', 'g')))` against every other team, and refuses with **409 `team_name_taken`**. A rename excludes the team itself, so `"  QA Team A  "` → `"QA Team A"` is allowed.
- The stored name is the trimmed display name (capitals kept). The existing zod schema already trims.
- **Concurrency:** the advisory lock serializes name checks until commit, so two simultaneous requests can't both pass. Proven by the E2E race test (one created, one 409, and only one ED consumed). The same pattern is already used by the import commit.
- **No schema change.** The lock covers writes through the API only. Writes by the seed or psql are not covered: the seed tooling already refuses names equal after case-folding and space-collapsing, and index M-2 (H.5) would close it at the database.

**HR pitch: Admin-only (decision 1).**
- `backend/src/authz/policy.ts`: `pitch.write` removed from the ED role. `pitch.service.ts` calls `assertCan(actor, 'pitch.write')` before any SQL in create, update and delete, so EDs and Members get **403 `forbidden`** and no statement runs. EDs keep `pitch.read`.
- The frontend permission table (`permissions.ts`) mirrors it, so EDs no longer see edit controls. The backend check is the enforcement.
- OpenAPI text and route summaries now say "admins only".

### H.2 Tests added or updated (no protection weakened)

| Area | Change |
|---|---|
| QA-01 | `frontend/test/csvEncoding.test.ts` (new, 12 tests): UTF-8; BOM; Tamil and Hindi; 1252 `René`, `Société`, `€`, curly quotes, dashes; UTF-16 LE and BE; refusals for undefined 1252 bytes, a BOM file with bad UTF-8, UTF-16 without a BOM, and pre-existing U+FFFD. `backend/test/unit/stage4.test.ts`: René, Société, Zoë, Tamil and Hindi kept exactly (with and without BOM); U+FFFD and C1 refused with 422 naming the line, without echoing the value. `qa_phase2.e2e.test.ts`: preview with BOM plus Tamil and accents gives 200; U+FFFD and C1 give 422 `invalid_encoding`; a commit of four accented and non-Latin names stores them byte-exact with no U+FFFD or C1 in the database. |
| QA-02 | `backend/test/unit/usersTeams.test.ts`: key normalization; lock taken before the check; taken name gives 409 with no INSERT or UPDATE; rename excludes itself. `qa_phase2.e2e.test.ts`: six variants (`qa team x`, `QA TEAM X`, `"  QA Team X  "`, `QA  Team X`, tab/newline) all 409 and the stored name unchanged; rename onto another team's name 409; self-rename with spaces 200; **concurrent** create of `QA Race Team` and `" qa RACE   team "`: exactly one 201 and one 409. |
| Pitch | `policy.test.ts` (ED `pitch.write` now false), `frontend/test/helpers.test.ts` (Member and ED can't write, Admin can). `authz.e2e.test.ts` and `qa_phase2.e2e.test.ts`: Member, ED of team A and ED of team B each get 403 on POST, PATCH and DELETE, and the pitch rows and pitch audit count are unchanged; Admin can do all three. |
| 0011 integration (14 tests) | `transaction.test.ts`, `requestTransaction.test.ts`: at 0011 a hand-set `app.user_id` must resolve to **no** identity (it previously asserted the opposite); before 0011 unchanged. `auth.test.ts`: uses the login pool; at 0011 a hand-set identity is refused, an unknown token gives `SessionNotVerifiedError` without running the callback, and an app-only store refuses sign-in. `authz.test.ts`: catalog pins for the 0011 versions of functions, policies and grants (read from checksum-verified throwaways; the 0010 pins are unchanged), and a new test that the 0011 security functions and grants are exactly the reviewed ones. `database.test.ts`: level-aware pitch-policy text. New helper `backend/test/helpers/migration.ts`. A test that left a rejected promise unawaited (one Vitest "unhandled error" per run) was fixed by probing before creating the promise. |
| Seed rehearsal (S1, A2–A4) | `tests/db/seed/run_seed_rehearsal.sh` gains `LEVEL=0011` (default 0007 unchanged). S1 still compares the copy with the live baseline before later migrations; **S1b** applies 0008–0011 only if each file's SHA-256 equals the reviewed value. **A2–A4** now read through a real session: sign-in as `hrdb_login` (`login_google`), then reads as `hrdb_app` with `begin_request`, which must return the expected user, all in one rolled-back transaction. **A5** (new): a hand-set identity sees 0/0. **A6** (new): nothing is left behind (0 sessions, 0 Google links, 0 `user.linked`). |

### H.3 Final results (14 Dec 2026)

All database work ran on throwaway clusters built from verified backups and migrations; none touched 5432, 5433 or 5491.

| Suite | Where | Result | Exit code |
|---|---|---|---|
| Backend unit | `vitest test/unit`, `DATABASE_URL` pointing at an unreachable `:1` | **618/618** (26 files) | 0 |
| Backend typecheck | `tsc --noEmit` | clean | 0 |
| Backend lint | `oxlint src test` | 0 errors, 2 warnings, **both unchanged from HEAD** (`swagger.ts:213`, `import.service.ts:88`) | 0 |
| Backend build | `npm run build` | built | 0 |
| Frontend tests | `node --test` | **154/154** | 0 |
| Frontend typecheck | `tsc --noEmit -p tsconfig.app.json` | clean | 0 |
| Frontend lint | `oxlint` | 0 errors, 9 warnings, **identical to HEAD** | 0 |
| Frontend build | `vite build` | built; 821 kB chunk (O-6) | 0 |
| Backend E2E at 0011 | throwaway 5480, 3 files | **366/366** | 0 |
| Backend E2E at 0010 | same | **319 passed, 47 skipped** (0011-only) | 0 |
| Integration at 0011 | same, with `LOGIN_DATABASE_URL` | **75/75**, 5 files, no unhandled errors | 0 |
| Integration at 0010 / 0009 / 0008 | same | **75/75** each, no unhandled errors | 0 / 0 / 0 |
| Stage 7 database runner | `run_stage7_test.sh`, throwaway 5478 | **90/90** (4 SQL suites on 0011: 23, 138, 23 and 113 assertions) | 0 |
| Seed rehearsal, default (0007) | throwaway 5499 / 5497 | **197/197** | 0 |
| Seed rehearsal, `LEVEL=0011` | throwaway 5499 / 5497 | **200/200** (S1, S1b, A1–A6 included) | 0 |
| Release rehearsal | pre-Stage 8 backup, throwaway 5475 / 3975 | **35/35**; `verify_release` **27/27** | 0 |
| ED pitch database probe (H.4) | throwaway 5483, rolled back | see H.4 | 0 |

Observed in the 0011 E2E run: the six duplicate-name variants all `409 team_name_taken`; concurrent create `["409 team_name_taken", "created"]`; U+FFFD and C1 both `422 invalid_encoding`; Member, ED A and ED B pitch writes all `403 forbidden` (3 × 3).

**Cleanup.** After the runs: no listener on any throwaway port, no `postgres.exe` running from a temporary data folder, no leftover cluster folder. The only `postgres.exe` with `-D` is the 5491 service (not touched). The remaining Node processes are the user's own dev servers.

**Not re-run after the fixes:** the browser UI pass. The Upload notice and error are covered by unit tests and a clean build, and the API behaviour by E2E, but the page itself was not looked at again. *Update 15 Dec 2026: re-run in a browser, see H.10.*

### H.4 Can an ED write the HR pitch at the database level?

Investigated on a throwaway cluster at 0011 (port 5483) with synthetic users; every write was inside a transaction that was rolled back. No policy was changed.

**Catalog.**
- `hrdb_app` (the API's connection) holds DELETE and column-level INSERT and UPDATE on `hr_pitch`.
- `hrdb_login` (the sign-in connection) and PUBLIC hold nothing on it.
- RLS policies (from 0004, wrapped at 0011) for INSERT, UPDATE and DELETE admit `current_app_user_role() IN ('ed','admin')`.
- The only SECURITY DEFINER function that mentions `hr_pitch` is the 0009 audit trigger function, which writes `audit_log` only. No other application code writes `hr_pitch`: every write is in `pitch.service.ts`, after `assertCan(actor, 'pitch.write')`.

**Probe.** Direct SQL as `hrdb_app` with a verified session (sign-in through `login_google` as `hrdb_login`, then `begin_request`):

| Identity | INSERT | UPDATE | DELETE |
|---|---|---|---|
| ED (verified session) | allowed | 1 row | 1 row |
| Member (verified session) | refused by RLS | (not reached) | (not reached) |
| Admin (verified session) | allowed | 1 row | 1 row |
| ED identity hand-set without a session (real `hrdb_app` login) | refused by RLS | — | — |
| `hrdb_login` directly | permission denied | — | — |

Afterwards: 1 pitch section (the fixture), 0 sessions, 0 Google links, 0 probe audit rows.

**Conclusion.**
- **Not reachable through the application.** The API refuses EDs (403) before any SQL. `hrdb_login` can't touch the table. A forged identity gets nothing at 0011.
- **Reachable only outside the application.** Someone would need both `hrdb_app`'s database password and a live ED session token, and would have to connect to PostgreSQL directly. Database credentials already allow much more than this, so the residual risk is **Low**.
- The database rule and the application rule now **differ**. M-1 (H.5) aligns them.

### H.5 Proposed migrations: for approval, NOT written or applied

**M-1: `0012_hr_pitch_admin_only` (aligns the database with decision 1).**
```sql
ALTER POLICY hr_pitch_insert_policy ON public.hr_pitch
  WITH CHECK ((SELECT public.current_app_user_role()) = 'admin' AND updated_by = (SELECT public.current_app_user_id()));
ALTER POLICY hr_pitch_update_policy ON public.hr_pitch
  USING ((SELECT public.current_app_user_role()) = 'admin')
  WITH CHECK ((SELECT public.current_app_user_role()) = 'admin' AND updated_by = (SELECT public.current_app_user_id()));
ALTER POLICY hr_pitch_delete_policy ON public.hr_pitch
  USING ((SELECT public.current_app_user_role()) = 'admin');
```
- Also needs: a rollback file restoring the 0011 text; new checksum entries; updates to the policy pins in `authz.test.ts` and `database.test.ts`; and the SQL write matrix, which today asserts that an ED may add and edit a pitch section (`tests/db/lib/write_matrix.sql` HP1, HP3, used by the `write_policies_*` suites and the Stage 7 runner).
- The probe in H.4 becomes the acceptance test (ED refused, Admin allowed).

**M-2 (optional): normalized team-name index (defence in depth for QA-02).**
```sql
CREATE UNIQUE INDEX teams_name_normalized_key
  ON public.teams (lower(btrim(regexp_replace(name, '\s+', ' ', 'g'))));
```
- This protects seed and psql writes too.
- Before applying, check for existing collisions with the same expression. Live and `hrdb_local_test` both have 0 teams.
- Add a `pgErrors.ts` mapping so the index violation also returns `team_name_taken`.

**H-1** stays a recommendation only (D). The existing `user.linked` row is not to be changed.

### H.6 Changed files (all uncommitted)

| File | Purpose |
|---|---|
| `backend/src/modules/contacts/import.service.ts` | QA-01: refuse U+FFFD or C1 text with 422 `invalid_encoding` before parsing |
| `backend/src/modules/teams/teams.service.ts` | QA-02: locked, normalized name check on create and rename |
| `backend/src/authz/policy.ts` | Pitch: `pitch.write` removed from ED |
| `backend/src/modules/pitch/pitch.service.ts` | Pitch: header comment (Admin-only; database policies still admit EDs, see M-1) |
| `backend/src/modules/api.routes.ts` | Pitch: route summaries say "(admin)" |
| `backend/src/plugins/swagger.ts` | OpenAPI: `invalid_encoding` 422, pitch "admins only" |
| `frontend/src/lib/csvEncoding.ts` (new) | QA-01: byte-level decoder (UTF-8, BOM, UTF-16 BOM, Windows-1252) that refuses rather than replaces |
| `frontend/src/pages/Upload.tsx` | QA-01: uses the decoder; error, 1252 notice, help text |
| `frontend/src/lib/permissions.ts` | Pitch: mirror Admin-only |
| `frontend/test/csvEncoding.test.ts` (new) | QA-01 regression tests |
| `frontend/test/helpers.test.ts` | Pitch permission test |
| `backend/test/unit/stage4.test.ts` | QA-01 backend tests |
| `backend/test/unit/usersTeams.test.ts` | QA-02 unit tests |
| `backend/test/unit/policy.test.ts` | Pitch matrix row |
| `backend/test/e2e/qa_phase2.e2e.test.ts` (new) | Phase 2 gap tests, now asserting the fixed behaviour (35 tests) |
| `backend/test/e2e/authz.e2e.test.ts` | Pitch tests for Admin-only |
| `backend/test/helpers/migration.ts` (new) | Detects 0011 verified identity for level-aware tests |
| `backend/test/integration/transaction.test.ts` | 0011: hand-set identity resolves to none |
| `backend/test/integration/requestTransaction.test.ts` | same |
| `backend/test/integration/auth.test.ts` | 0011: login pool; hand-set identity and unknown token refused |
| `backend/test/integration/authz.test.ts` | 0011 pins and identity checks; unhandled-promise fix |
| `backend/test/integration/database.test.ts` | Level-aware pitch policy text; login URL in the unreachable test |
| `tests/db/seed/run_seed_rehearsal.sh` | `LEVEL=0011`: checksum-checked 0008–0011, session-based A2–A4, new A5, A6 |
| `db/plans/20261213_phase2_qa_report.md` (new) | This report |

### H.7 Residual risks

- **QA-01.**
  - A file in another 8-bit code page (for example Mac Roman) that is not valid UTF-8 is read as Windows-1252. The notice and the preview are the safeguard.
  - Text that Excel already replaced with "?" before the upload can't be recovered; the notice warns about it.
  - The backend guard catches replacement characters and C1 controls, not every possible mis-decoding by a non-browser client.
- **QA-02.** Writes outside the API are covered only by the seed's own check until M-2.
- **Pitch.** The database still admits ED writes for a direct `hrdb_app` connection with a live ED session token (H.4). Low risk; M-1 closes it.

### H.8 Phase 2 QA verdict and blockers for the 92-user, 6-team seed

**Phase 2 QA: GO.** The application is fit to proceed to the seed gate. All suites pass with exit code 0 (H.3; each database runner was re-run on 14 Dec with its own exit code captured), QA-01 and QA-02 are fixed and tested, and pitch writes are Admin-only in the backend. No Critical, High or Medium defect is open.

Conditions and blockers for the seed itself. **None of these is cleared by this report.**
1. **Approval of Stage 8 gate G2 (the seed) and G1** (roles `hrdb_login` and migrations 0007–0011 on the target). The seed rehearsal at 0011 assumes them. Live `hrdb27` is still at 0006.
   *Clarification (14 Dec 2026): the text above is the 13 Dec record. The current G1 release gate covers migrations **0007–0013**, applied in order (0012 and 0013 were added by H.9), and `deploy/sql/verify_release.sql` requires 0013. See `deploy/README.md` step 6 and the Stage 8 plan's 14 Dec update. G1 has not been approved, and no migration has been applied to any kept database.*
2. **Commit the fixes before the seed**, so the backend that serves the seeded data is a reviewed, reproducible revision. Nothing is committed (no approval to commit was given).
3. ~~Decide M-1~~ **Decided and implemented as 0012 (H.9); not applied.** (database Admin-only pitch). This is not strictly a seed blocker (the pitch is empty and the API refuses EDs), but the seed creates the 6 ED accounts it concerns.
4. ~~Q-15~~ **Decided (option a) and implemented as 0013 (H.9); not applied.** (deactivating a user who owns contacts; Stage 8 gate G7).
5. **The real roster file** has not been through the seed tooling in this round; only the synthetic 92/6 roster has. Run the rehearsal with the real file's format (synthetic values) and its dry-run before the real seed.
6. **Not verified in this round:** both Admins on 5491 (not re-checked; off-limits), and the browser UI after the fixes.
   *Update 15 Dec 2026: the browser UI after the fixes is now verified on a throwaway stack (H.10). Both Admins on 5491 are still not re-checked.*

### H.9 M-1 and Q-15 implemented (14 Dec 2026, later)

Approved on 14 Dec: M-1 (migration 0012, HR pitch writes Admin-only in the database) and Q-15 option (a) (migration 0013, a plain deactivation of anyone who owns contacts, deleted ones included, is refused with 409 `owner_has_contacts`). Both are implemented, pinned in `db/CHECKSUMS.sha256`, and verified on disposable clusters only. **Neither is applied** to 5491, live or any kept database. The full record, including every fix made during verification, is in `db/plans/20261214_m1_q15_proposal.md`, section 4.

All runs used throwaway clusters on 127.0.0.1, built from the approved backups and the checksum-verified migrations, and deleted afterwards. Nothing connected to 5432, 5433 or 5491. Every backend run set `DATABASE_URL` (and `LOGIN_DATABASE_URL` from 0011) explicitly.

| Suite | Level | Result | Exit |
|---|---|---|---|
| M-1/Q-15 database runner `tests/db/m1_q15/run_m1_q15_test.sh` (port 5486) | 0011 → 0012 → 0013, rollbacks, re-apply | **116/116**, final version, 3 consecutive runs | 0, 0, 0 |
| Backend unit | n/a | **628/628** | 0 |
| Frontend (`node --experimental-strip-types --test`) | n/a | **158/158** | 0 |
| Backend E2E (port 5480) | 0013 | **383 passed, 1 skipped** (E3-before-0013) | 0 |
| Backend E2E | 0011 | **379 passed, 5 skipped** (0013-only Q-15 tests) | 0 |
| Backend E2E | 0010 | **331 passed, 53 skipped** (0011-only tests, `qa_phase2` included) | 0 |
| Backend integration, with `HRDB_EXPECTED_MIGRATION` | 0013, 0012, 0011, 0010, 0009, 0008 | **77/77** at each level | 0 at each |
| Stage 7 runner (port 5478), including T13 (the 4 SQL suites at 0013) | 0005–0013 | **96/96** | 0 |
| Seed rehearsal (synthetic inputs; not the 92-user seed) | `LEVEL=0013` | **202/202** (S1c, A7 included) | 0 |
| Seed rehearsal (regression) | `LEVEL=0007` / `LEVEL=0011` | **197/197** / **200/200** | 0 / 0 |
| Release rehearsal (port 5475/3975, backup `hrdb27-pre-stage8-20261213-184330.dump`) | 0006 → 0013 | **48/48** | 0 |
| `deploy/sql/verify_release.sql` | 0013 | **32/32** (in the runner and the release rehearsal) | n/a |
| SQL suites (scratch, port 5487) | 0011 / 0012 / 0013 | admin_invariant 23, contact_ownership 141, write_policies 116 at each; session_revocation 23 / 23 / **24** | all pass |
| Backend `tsc --noEmit`, build | n/a | clean | 0, 0 |
| Frontend `tsc -b`, `npm run build` | n/a | clean | 0, 0 |
| oxlint | backend / frontend | 2 / 9 warnings, all pre-existing; none in a changed line | 0 / 0 |
| `sha256sum -c db/CHECKSUMS.sha256` | n/a | every line OK, 0 failures | 0 |

**What the release rehearsal covers:**
- **Steps 12–13:** O11/O12, so each later migration refuses first; A12/A13 apply.
- **Re-application:** AR11–AR13, so re-applying 0011, 0012 or 0013 is refused; the schema is unchanged.
- **Rollback order:** K1/K2, so the 0011 and 0012 rollbacks refuse while a later migration is applied.
- **Exact schemas:** K3/K4, so the 0013↓ and 0012↓ rollbacks return exactly the 0012 and 0011 schemas (`pg_dump`).
- **Re-apply:** K6, so 0011–0013 re-apply to the identical schema and verify OK.
- **Full rollback chain:** F2–F8 run 0013↓ → 0007↓; F9 checks the schema is identical to the pre-0007 state; F10 re-applies 0007–0013 to the identical schema, verified OK.
- **Backup and app:** B1 checks that a backup of the 0013 database restores; S1–S4 check that the production backend starts at 0013.

**The 21 Q-15 edge cases, at the database level (runner):**
- **E1–E21 all pass.**
- **E14 races, each order forced:** with a held row lock and a confirmed lock wait, 8 orders: create, import, transfer and restore, each first and second. Plus a SERIALIZABLE variant.
- **REPEATABLE READ:** E18 is refused with 55000.
- **Superuser:** an ordinary `UPDATE` as postgres is refused with HRD10 (E19). The bypass via `session_replication_role = replica` and via a disabled trigger is shown and documented (E19b, E19c).
- **Pre-existing violations:** E20 is refused on apply with counts only.

**At the API level (E2E at 0013):**
- **Edge cases:** E1–E19.
- **Races:** E14 (create, import, transfer, restore; both orders), E15, E16 and E17.


**Effect on this report:**
- **H.4/H.5 and O-4:** closed by 0012 once applied. On a database at 0012 or later, an ED's pitch insert is refused (42501) and their update or delete changes 0 rows (write matrix HP1, HP3, HP13; runner groups W and A13f).
- **H.7 "Pitch"** stays true for any database still at 0011, including 5491.
- **H.8 item 3 (decide M-1)** and **item 4 (Q-15)** are decided and implemented. Applying them needs approval (Stage 8 G1 path, then 0012 and 0013).
- **5491 stays at 0011.** The updated `deploy/sql/verify_release.sql` now expects 0013, so it would fail there. That is expected, and it was not run against 5491.

### H.10 Browser UI pass after the fixes and Q-15 (15 Dec 2026)

Run with approval on a throwaway stack at **0013**: database on 127.0.0.1:5489, backend 3989 and Vite 5174 from a copy of HEAD `fdd68f9` with no `.env`. Data was synthetic only (`bv-*` users). Sessions were minted through `login_google` as `hrdb_login`, and the desktop app's built-in browser was used. Ports 5432, 5433 and 5491 were not contacted. Everything was deleted afterwards, and the repository state was identical before and after. The full record (setup, per-area results, findings) is in `db/plans/20261214_pre_release_review.md` section 13.

**Result: 50 checks. 44 PASS, 2 PARTIAL, 4 NOT TESTED, 0 FAIL.**

**Re-tests of this report's defects in the UI:**

| Defect | 13 Dec | 15 Dec |
|---|---|---|
| QA-01 non-UTF-8 CSV | FAIL | **PASS.** A Windows-1252 file shows the amber "Read as a Windows (Excel …) file" notice with é, ñ, ë and ’ correct. Files containing U+FFFD, UTF-16 without a BOM, or byte 0x81 are refused with the "CSV UTF-8" advice and **0 requests sent**. A UTF-8 file with a BOM is accepted. Tamil, Hindi and accented names are stored byte-identical. Checked as Member and as ED. |
| QA-02 duplicate team names | FAIL (UI) | **PASS.** Create " qa  team x " and rename to " qa  team x " or "QA TEAM X" give 409 "A team with this name already exists". |
| QA-03 narrow Users table | cosmetic | **Still present**, also at 1280 px (see QA-03). DEFERRED. |
| Pitch Admin-only (H.1) | n/a | **PASS.** Member and ED see `/pitch` read-only, `/admin/pitch` is "Page not found", and `POST /api/hr-pitch` gives 403. |

**Also re-checked:**
- the rows of B.2–B.8: role routing, delete and restore, filters, the ED view, import duplicates and commit, the audit view, and the dashboards;
- the Q-15 handover flow: refused deactivation, handover with active, deleted and deleted-only contacts, "Also deactivate", and session revocation in an open tab.

**New findings, all Low or Low–Medium UX or copy, none fixed** (details in review section 13):
- **BV-01:** a stale transfer's message is cleared at once.
- **BV-02:** there is no "Last edited by" for the pitch.
- **BV-03:** the deactivate confirmation text has been out of date since Q-15.
- **BV-04:** the Q-15 toast is short-lived and sits under the modal.
- **BV-05:** restoring a contact whose owner is inactive has no owner picker; this was already a known limitation, and a workaround was found.

**Not tested:** Google sign-in, Admin replacement, the 2,000-contact limit, and the report-only CSP (it needs the Caddy-served build). The HttpOnly flag of a server-issued cookie also needs Google sign-in.
