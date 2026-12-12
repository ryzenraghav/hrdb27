# HRDB: remaining work and production readiness audit (2026-12-12)

**This is an audit and plan, not an approval.** It was written from the repository as it stands on 2026-12-12 and from tests run during the audit. Earlier progress reports were re-checked against the files, not trusted.

**What this audit did:**
- read the code, migrations, scripts, tests and documents;
- ran the test suites that need no database, or only a throwaway one;
- ran both production builds, writing to a scratch folder, not `dist/`.

**What it did not do:**
- connect to the live database `hrdb27` (port 5433) at all;
- apply migrations, create roles, run the seed, sign in, or recover anything;
- change environment files, migrations or seed scripts;
- commit, push or deploy.

The only file written is this report.

**Evidence keys used below:**

| Key | Meaning |
|---|---|
| **V-today** | Verified during this audit, by a test run or by reading the code |
| **V-earlier** | Recorded as passing in an earlier report, and not re-run today |
| **Throwaway** | Exercised only on a disposable PostgreSQL cluster, never on `hrdb27` |
| **Mock** | Exercised only against a mock backend. This does not prove that real integration works. |
| **Not verified** | Written, but never exercised |

---

## 0. Executive summary

1. **What is genuinely complete:**
   - The database security model on `hrdb27`: RLS reads and writes, column grants, server-side sessions, and revoking sessions on deactivation (migrations 0001 to 0006, applied and tested).
   - A strict, well-tested backend API for contacts, users, teams, the HR pitch, upload records and the dashboard.
   - Google ID-token verification restricted to `@svce.ac.in`.
   - The two-Admin rule, in the backend and the frontend.
   - Migration 0007 and the initial-seed tooling, rehearsed on throwaway clusters.
   - A frontend that builds, with every source file type-checked.
2. **What remains:**
   - Every live operation: the security review, applying 0007, the seed, and the first real sign-ins.
   - Three spec features are missing end to end: **bulk CSV import, exports and bulk transfers**. Contact deletion and audit logging of Admin actions are also missing.
   - Two data-rule defects: phone normalisation, and Blacklisted being Admin-only.
   - Testing against the real backend in a browser.
   - **All of deployment:** there is no hosting target, HTTPS, reverse proxy, security headers, rate limiting, automated backups or monitoring.
   - All work since `4e67c52` is uncommitted.
3. **Biggest current blocker:**
   - The live database runs on a development laptop (`localhost:5433`), and **no production hosting target has been chosen**. HTTPS, cookies, OAuth origins, backups and monitoring all depend on that decision.
   - The nearest *gate* is the independent security review, which blocks 0007 and the seed.
4. **Next recommended task:**
   - Commit the current work to a branch (with your approval), so that what gets reviewed is fixed and recoverable.
   - Then run the independent security review (Phase A).
   - Meanwhile, decide the hosting target and the scope questions in §8 (bulk import, exports, transfers, deletion).
5. **What needs your explicit approval** (full list in §10):
   - committing;
   - the review's sign-off;
   - applying 0007 to `hrdb27`;
   - the seed window and its real CSV;
   - each Admin's first sign-in;
   - the hosting choice;
   - the production OAuth client;
   - any migration that fixes the defects;
   - every deployment.

**Estimates** (method in §6):

| Measure | Estimate |
|---|---|
| Development completion | **≈ 62 %** |
| Operational readiness | **≈ 20 %** |
| Production readiness | **≈ 20 %** |

---

## 1. Repository state (V-today)

| Item | Finding |
|---|---|
| Git | `main` at `4e67c52`. **Nothing since then is committed:** 65 modified, 4 deleted and 41 untracked entries. This includes all of B4/B5's frontend integration, 0007, the seed tooling and the Admin replacement work. The only copy is this OneDrive folder. |
| Migration checksums | `sha256sum -c db/CHECKSUMS.sha256`: **12/12 OK** (0001–0006 and their rollbacks). 0007 is not in the file, as intended until it is approved. Its SHA-256 on disk (`f3e5f6a5…5e64e08`, rollback `e9f4a30e…5d8b192413`) matches `db/README.md` and the remediation report. |
| Live database | **Not connected in this audit.** The last recorded read-only check (remediation report, 2026-12-12) found 0006 present, 0007 absent, no `hrdb_seed` role, and 0 rows in every table. The approved baseline fingerprint also records 0 rows, and no Google account linked. |
| Documentation drift | Several documents are out of date: <ul><li>The root `README.md` still says "There is no frontend here yet".</li><li>`frontend/README.md` says "frontend complete on mock data; backend (Supabase) integration pending".</li><li>`frontend/CONTRACT.md` and `GUIDE.md` describe the mock/Supabase era: tables that don't exist (`contact_transfers`, `upload_transfers`), and dropdown values the database refuses (`Hybrid`, `Provided`).</li><li>`backend/README.md` says "Not yet configured: … a frontend".</li></ul> |
| `frontend/.env.example` (untracked) | Holds a real-looking OAuth client ID, with a space after `=`, instead of an empty placeholder. A client ID is public, not a secret. But you asked that client IDs never be printed, and this file would be committed, so blank it before committing. |
| Dependencies | `npm audit --omit=dev`: **0 vulnerabilities** in both the backend and the frontend (V-today). |

---

## 2. Subsystem audit

### 2.1 Database and schema

| Aspect | Finding |
|---|---|
| Status | 6 public tables: `users`, `teams`, `contacts`, `status_history`, `uploads`, `hr_pitch`. Also `hrdb_auth.sessions`, 9 triggers, and RLS on every table. Migrations 0001–0006 are **applied to `hrdb27`**, with backups and fingerprints recorded. |
| Verified | <ul><li>Checksums (V-today).</li><li>Constraints and indexes as in the live inventory: global unique phone and email, 14 active members per team, one ED per team, append-only history (read today from `audit-output/objects-live-post-0004.txt`).</li><li>RLS matrices 72/72, isolation 17/17 and write matrix 113/113 (V-earlier, live and throwaway).</li></ul> |
| 0007 (exactly two active Admins) | <ul><li>Three deferred constraint triggers, a SECURITY DEFINER check with a fixed path, advisory lock 2026121207, and REPEATABLE READ refused.</li><li>Rollback file present.</li><li>Throwaway suite: see §5.</li><li>**Not applied.**</li></ul> |
| Missing, compared with the decision register | <ul><li>Contact soft delete and restore (Q-4, Q-5, Q-29, Q-50).</li><li>Transfer reason and bulk move (Q-13, Q-14b).</li><li>Team snapshot on reassignment (Q-49).</li><li>Stale-status check (`expected_status`, Q-46).</li><li>Upload staging and import (Q-22 to Q-28, Q-47).</li><li>An audit log for Admin, user and team changes and for exports (Q-35).</li><li>A migration-tracking table (`db/README.md` says so).</li></ul> |
| Known defects | <ul><li>**D-1, phone normalisation (Q-7).** `contacts_unique_phone` compares digits only, and nothing reduces a number to its 10 digits. `+91 98765 43210` and `98765 43210` are therefore *different* contacts. A duplicate gets through, which breaks the global uniqueness rule (Q-44). Fixing it after real data exists means a clean-up.</li><li>**I4 (known).** `enforce_team_membership_rules` and `validate_team_ed` depend on the caller's `search_path`.</li></ul> |
| Security risks | <ul><li>I4 above, limited because `hrdb_app` cannot create objects.</li><li>0007 refuses REPEATABLE READ, so future maintenance scripts must use READ COMMITTED or SERIALIZABLE.</li></ul> |
| Remaining work | Apply 0007. Fix D-1 and I4 with a new migration. Add the schema for whichever missing features you keep in scope. Add migration tracking. |
| Depends on | Phase A review (for 0007), your scope decisions (§8) |

### 2.2 Backend APIs

| Aspect | Finding |
|---|---|
| Status | Fastify 5, Zod 4, strict TypeScript. 24 data routes under `/api`, plus `/auth/*` and `/health*`. |
| Verified | <ul><li>Typecheck exit 0, including the build config (V-today).</li><li>All **74/74** `.ts` files under `src/` and `test/` are in the program, **including `test/unit/adminRule.test.ts`**. The backend lists explicit files, so the OneDrive placeholder problem doesn't affect it (V-today).</li><li>Unit tests **445/445** (V-today).</li><li>Integration 70/70 and e2e 257/257, on throwaway clusters (V-earlier). Not re-run today: they need a throwaway restored from a schema dump.</li></ul> |
| Validation and errors | <ul><li>Every route is Zod-validated, and unknown query parameters get 400.</li><li>There is one error envelope, `{error:{code,message,details}}`, and database text is never echoed.</li><li>The OpenAPI document covers every route (unit-tested) and is off by default in production.</li></ul> |
| Missing | <ul><li>**CSV/bulk import.** `POST /api/uploads` records totals only (D10).</li><li>A duplicate-check endpoint (Q-27).</li><li>Contact delete and restore.</li><li>Bulk reassign and deactivate-with-handover (Q-14b, Q-15).</li><li>A reason on reassignment (Q-13).</li><li>Any export endpoint.</li><li>Recording Admin actions.</li><li>Serving the built frontend: there is no static serving or proxy config.</li></ul> |
| Known defects | <ul><li>**D-2, Blacklisted is not Admin-only (Q-3).** Any member may set or clear `Blacklisted`. There is no check in the service, schema, RLS or frontend.</li><li>**D-3, lost updates on status (Q-46).** `PATCH /api/contacts/:id` takes no expected status, so two people editing the same contact overwrite each other silently.</li></ul> |
| Security risks | <ul><li>No rate limiting anywhere.</li><li>No security headers: no CSP, HSTS, `X-Frame-Options`/`frame-ancestors`, `nosniff` or Referrer-Policy.</li><li>`trustProxy: false`, so behind a reverse proxy the logged IP and `sessions.created_ip` would be the proxy's.</li></ul> |
| Depends on | Scope decisions; hosting decision (headers, proxy, rate limiting) |

### 2.3 Authentication and authorization

| Aspect | Finding |
|---|---|
| Status | <ul><li>Google ID token checks: signature, issuer, audience, expiry, `email_verified`, the `@svce.ac.in` suffix, `hd === svce.ac.in`, and `sub`.</li><li>256-bit session tokens, with only their SHA-256 stored.</li><li>Cookie: HttpOnly, SameSite=Strict, and `__Host-` plus Secure when secure.</li><li>Origin allow-list and an HMAC CSRF header.</li><li>Idle and absolute expiry, logout-all, sessions revoked on deactivation, and hourly clean-up.</li><li>Authorization rules C1–C11 in the service, with RLS enforcing them again.</li></ul> |
| Verified | <ul><li>Unit tests over the verifier, with locally signed test tokens (V-today, part of 445).</li><li>Auth e2e on a throwaway (V-earlier).</li><li>Environment validation (`env.test.ts`): production refuses insecure cookies, a missing `ALLOWED_ORIGINS`, non-HTTPS origins, a missing client ID, `postgres`, and a password in `DATABASE_URL`.</li></ul> |
| **Not verified** | **No real Google sign-in has ever completed against `hrdb27`.** `users` is empty and no `google_sub` is set. Real Google tokens, real hosted-domain behaviour, the consent screen and the first-sign-in linking are untested. |
| Missing | <ul><li>A production OAuth client: authorised origins for the production domain, and a consent screen of type *Internal* in the SVCE Workspace, or published.</li><li>Rate limiting on `POST /auth/google`.</li></ul> |
| Security risks | <ul><li>The design assumes the official FORESE Admin account is inside the `svce.ac.in` Workspace (Q-18 says both are `@svce.ac.in`). If it is not, it cannot sign in at all. Confirm this before the seed.</li><li>A lost Admin needs a manual `postgres` procedure (Q-18), which is not scripted.</li></ul> |
| Depends on | Seed (users must exist), hosting (origins, HTTPS) |

### 2.4 Frontend

| Aspect | Finding |
|---|---|
| Status | React 19, Vite, Tailwind. 14 pages covering the Member, ED and Admin dashboards, contacts, contact detail with history, users, teams, the HR pitch and its editor, upload, and login. The API client covers every backend route except `/auth/logout-all`. |
| Verified | <ul><li>Tests **121/121** (V-today). They are logic-only: API client, contract drift against the backend source, helpers, auth parsing, Admin replacement.</li><li>`scripts/check-ts-inputs.mjs`: **59/59** source files type-checked, and `tsc -b` exit 0 (V-today).</li><li>Production build succeeds (V-today); the main chunk is 811 kB (240 kB gzip), with a size warning.</li><li>Lint: exit 0, 9 warnings, none in the files changed for Admin replacement.</li><li>Admin replacement UI states (Mock).</li></ul> |
| **Not verified** | <ul><li>**Nothing has run against the real backend with a real session.**</li><li>There are no component-render or browser end-to-end tests.</li><li>Responsive layout was never checked on real devices. There is a mobile nav and tables scroll sideways, but at about 800 px the Users table cut off its Access column (seen during the mock check).</li></ul> |
| Error handling | One `ApiError` with a status and code. A 401 sends the app to login ("session ended"); this was seen with the mock. Loading, empty and error states are used on 8 of 14 pages. |
| Missing | <ul><li>**Bulk upload:** the page offers only a template download and says import is not available.</li><li>No export of any list.</li><li>No bulk transfer or handover UI (the user deleted `Handover.tsx`).</li><li>No contact deletion.</li><li>No logout-all.</li><li>The docs listed in §1 are out of date.</li></ul> |
| Security risks | <ul><li>No CSP; it must allow Google Identity Services.</li><li>CSV export does not exist yet. When it is added, it must neutralise formulas (remediation item I6).</li></ul> |

### 2.5 Admin management

| Aspect | Finding |
|---|---|
| Status | <ul><li>Backend: `POST /api/users` never creates an Admin, and `PATCH` never changes active-Admin status (409). Self-demotion gets 403.</li><li>`POST /api/admin-replacements` locks both rows in id order, then promotes and deactivates in one transaction, and the 0006 trigger revokes sessions.</li><li>Frontend: Admin rows are locked, and the Replace dialog asks for confirmation and blocks duplicate submits.</li><li>The database rule (0007) is ready but not applied.</li></ul> |
| Verified | <ul><li>Backend unit tests (V-today).</li><li>e2e: concurrent replacements give one 200 and one 409 (V-earlier, throwaway).</li><li>0007 suite including concurrency (§5).</li><li>UI (Mock, plus 26 unit tests, V-today).</li></ul> |
| Missing | <ul><li>**No audit record** of who replaced whom, or when. The only trace is the resulting `users` rows.</li><li>No scripted recovery if both Admins are lost.</li><li>A former Admin's row is fully locked in the UI, although the backend allows a role change while they stay inactive.</li></ul> |
| Depends on | Phase A, then 0007 on live; then a real two-Admin rehearsal after the seed |

### 2.6 User initialisation and seeding

| Aspect | Finding |
|---|---|
| Status | <ul><li>`db/seed/`: a runner with client-side prevalidation, a dry run, and a live run bound to SHA-256 hashes.</li><li>A temporary `hrdb_seed` role that expires after 2 hours, with one connection; provisioning checks `pg_hba`.</li><li>Race-safe removal.</li><li>Two recovery paths.</li><li>Backup verification (`scripts/db/verify_backup.sh`).</li><li>Plan: `db/plans/20261212_initial_user_seed.md`.</li></ul> |
| Verified | Rehearsal on a throwaway (§5). The PII scan of the server log is clean (V-earlier). |
| Not done | <ul><li>The real roster: 92 users (6 EDs, 84 members, 2 Admins) and 6 team names. Its availability outside OneDrive and the repository was not checked, by design.</li><li>The independent review.</li><li>0007 on live.</li><li>The seed window.</li><li>Role removal.</li><li>Both Admins' first sign-ins.</li></ul> |
| Residual risks | <ul><li>H1: one COPY error could log a single input line.</li><li>I1: the seed role's MAINTAIN power during its window.</li><li>L4: the email rule is stricter than sign-in's, so an apostrophe in an address is refused.</li><li>OneDrive syncs any file saved under it.</li></ul> |

### 2.7 Contact management

| Aspect | Finding |
|---|---|
| Status | <ul><li>Create, read, update, search, filters, sort and pagination.</li><li>Member, ED and Admin field rules (C2).</li><li>Owner rules (C1, C3).</li><li>Global duplicate refusal (C7).</li><li>Follow-up windows in Asia/Kolkata.</li></ul> |
| Verified | Unit tests (V-today), plus integration and e2e on a throwaway, and RLS matrices (V-earlier). |
| Defects | D-1 (phone normalisation), D-2 (Blacklisted), D-3 (lost updates) |
| Missing | Deletion and restore, and a deleted-contacts view for the Admin. Because there is no deletion, a mistaken contact keeps its phone and email forever. An ED or Admin can only correct it by editing. |

### 2.8 Bulk upload and CSV handling

| Aspect | Finding |
|---|---|
| Status | **Not implemented.** The backend stores upload *records* only (who, for whom, row counts). The frontend offers a template download and a notice. Note that the browser cannot even record an upload by importing row by row, because Members cannot create upload records. |
| Missing | <ul><li>Parsing on the server.</li><li>Column mapping and aliases (Q-23).</li><li>The 5,000-row cap, 24-hour staging and 30-day purge (Q-22).</li><li>Handling repeats inside a file (Q-24).</li><li>Invalid-row handling (Q-25).</li><li>A duplicate preview (Q-26, Q-27).</li><li>A Google Sheets fetch (Q-28).</li><li>Commit serialisation (Q-47).</li><li>Tests for all of it.</li></ul> |
| Risk | This is a stated requirement. Launching without it needs your explicit descoping. |

### 2.9 User transfers

| Aspect | Finding |
|---|---|
| Status | <ul><li>Reassigning one contact (`POST /api/contacts/:id/reassign`), for EDs within their team and for Admins.</li><li>Moving a member between teams: their contacts follow, because the team is derived (Q-16).</li><li>The history trigger records owner changes.</li></ul> |
| Missing | <ul><li>A transfer reason (Q-13).</li><li>Bulk move, with the whole move refused if any contact is stale (Q-14b).</li><li>Deactivate plus handover in one step (Q-15).</li><li>A team snapshot (Q-49).</li><li>A UI for any of these.</li></ul> Without bulk handover, a departing member's contacts must be reassigned one at a time. |

### 2.10 Status history and auditability

| Aspect | Finding |
|---|---|
| Status | `status_history` is written only by a trigger on status and owner changes. It is append-only (a trigger blocks UPDATE and DELETE), and the API only reads it (C6). The contact detail page shows a timeline. |
| Missing | <ul><li>An audit trail for user, role, team, Admin-replacement and pitch changes (Q-35, Q-36).</li><li>Recording denied sign-ins and exports (Q-35).</li><li>Without these, there is no answer to "who deactivated X?" or "who made Y an Admin?".</li></ul> |

### 2.11 Reports and exports

| Aspect | Finding |
|---|---|
| Status | Role-scoped dashboard: totals, counts by status, follow-up windows, added in a period, per-member and per-team breakdowns, and charts. RLS does the counting. |
| Missing | **No export of any kind** (CSV/XLSX). `xlsx` was removed from the frontend. There are no saved or printable reports. Exports also need formula neutralisation and audit logging (Q-35, I6). |

### 2.12 Testing and security

| Area | State |
|---|---|
| Strong | <ul><li>DB policy matrices.</li><li>Throwaway rehearsals for 0007 and the seed.</li><li>445 backend unit tests, plus integration and e2e.</li><li>Contract drift test between the frontend and the backend.</li><li>Startup refusal of an unsafe role.</li><li>Secret redaction in logs.</li></ul> |
| Weak or missing | <ul><li>No browser end-to-end tests.</li><li>No component tests.</li><li>No test against real Google.</li><li>No load or concurrency test of the HTTP API beyond the admin race.</li><li>No CI: every run is by hand on one laptop.</li><li>No independent security review yet. **This is the approval gate.**</li><li>No dependency or update policy.</li></ul> |

### 2.13 Backups and recovery

| Aspect | Finding |
|---|---|
| Status | <ul><li>Manual `pg_dump -Fc` before each migration, with SHA-256 and a TOC, in `C:\Users\Raghav\hrdb27-backups` on the **same laptop** as the database (V-today).</li><li>`verify_backup.sh` restores into a throwaway and compares fingerprints and data digests.</li><li>The seed recovery script is rehearsed.</li><li>The design (`database-design/BACKUP_AND_RECOVERY.md`) specifies a nightly job, retention, encryption and freshness alerts.</li></ul> |
| Missing | <ul><li>**Q-57 is undecided:** retention, storage, encryption, credentials, alerts and restore cadence.</li><li>No scheduled backup.</li><li>No off-machine copy.</li><li>No freshness alert.</li><li>No restore drill of a *production* backup.</li><li>No recorded RPO/RTO.</li></ul> A disk or laptop loss today loses the database and every backup together. |

### 2.14 Deployment and production operations

| Aspect | Finding |
|---|---|
| Status | **Nothing exists.** There is no hosting decision, Dockerfile, service definition, reverse proxy, TLS, domain, CI/CD, process manager, log shipping or alerting. The backend refuses unsafe production configuration, and has health and readiness endpoints and graceful shutdown. |
| Architectural constraint | <ul><li>The cookie is SameSite=Strict and the backend deliberately has no CORS, so the SPA and the API must be served from **one origin**, with a proxy routing `/api` and `/auth` to the backend.</li><li>`trustProxy` must then be set for exactly that proxy.</li><li>The database password comes only from a pgpass file, so the host needs one.</li><li>`DATABASE_URL` takes no query parameters, so there is no `sslmode`. The database must be on the same host or a private network, or TLS needs a code change.</li></ul> |

---

## 3. Mandatory production blockers

None of these is met today. The score after each is used in §6. Scale: 0 not started · 0.25 designed or partly built · 0.5 built and tested on a throwaway, awaiting execution · 1 done and verified in the target environment.

| # | Blocker | Score |
|---|---|---|
| P-1 | All current work committed and reviewable; secrets and IDs kept out (`frontend/.env.example`) | 0 |
| P-2 | Independent security review of 0007, the seed tooling and the backend Admin changes, signed off | 0.25 |
| P-3 | 0007 applied to `hrdb27` after a verified backup | 0.5 |
| P-4 | 6 teams and 92 users seeded and verified; seed role removed | 0.5 |
| P-5 | Both Admins sign in for real with their own Google accounts; refusals verified (outside the domain, not registered, inactive) | 0.25 |
| P-6 | Hosting target chosen; the database off the development laptop, or the laptop formally accepted as the server | 0 |
| P-7 | HTTPS on a real domain; one-origin reverse proxy; `trustProxy` configured; `__Host-` Secure cookie verified | 0.25 |
| P-8 | Production OAuth client: origins, consent screen (Internal or published) | 0.25 |
| P-9 | Production environment: `NODE_ENV=production`, HTTPS `ALLOWED_ORIGINS`, docs off, pgpass on the host, log level | 0.5 |
| P-10 | Security headers: CSP compatible with Google Identity Services, HSTS, `frame-ancestors`, `nosniff`, Referrer-Policy | 0 |
| P-11 | Rate limiting: `/auth/google`, and writes per session | 0 |
| P-12 | D-1 phone normalisation fixed before any real contact is entered | 0.25 |
| P-13 | D-2 Blacklisted made Admin-only (backend, plus a database guard) | 0 |
| P-14 | Bulk CSV import built **or** formally descoped by you | 0 |
| P-15 | Automated, encrypted, off-machine nightly backups with a freshness alert (Q-33, Q-57) | 0.25 |
| P-16 | Restore drill of a production backup, with RPO/RTO recorded | 0.25 |
| P-17 | Monitoring: external uptime check on `/health/ready`; error alerting; log retention | 0.25 |
| P-18 | Browser end-to-end check of every role's workflows against the real backend | 0 |
| P-19 | Production smoke-test checklist run after deployment | 0 |

**Deferrable improvements** (they can follow launch with your agreement):
- D-3 stale-status check;
- contact deletion and restore;
- bulk transfer and handover;
- transfer reasons;
- exports (unless you need them at launch);
- an audit log of Admin actions (strongly recommended soon after launch);
- the I4 search-path fix;
- a migration-tracking table;
- CI;
- component and browser test suites;
- splitting the 811 kB bundle;
- the former-Admin role edit in the UI;
- `logout-all` in the UI;
- the stale documents;
- the 9 lint warnings.

---

## 4. Requirements check

| Requirement | State |
|---|---|
| 6 teams, one ED each | The schema enforces it (`teams_ed_id_key`, ED triggers). No live data. |
| 14 members per team | The database trigger caps active members at 14. No live data. |
| Exactly 2 active Admins | Backend and UI: done. Database: 0007 not applied. Live: no users yet. |
| 92 initial users | Tooling ready and rehearsed with synthetic data. Not run. |
| Official FORESE and personal SVCE Admin accounts | Documented. Both must be `@svce.ac.in` in the SVCE Workspace (unconfirmed for the FORESE account). |
| Google sign-in restricted to verified `@svce.ac.in` | Implemented and unit-tested. Never exercised with a real token. |
| Atomic Admin replacement | Done (backend, UI); the database guard is pending 0007. |
| Contact management | Core done; D-1, D-2 and D-3 open; no deletion. |
| Bulk uploads | **Missing** |
| Transfers | Single reassign only |
| Status history | Done (status and owner changes) |
| Reports | Dashboard only; **no exports** |

---

## 5. Test results from this audit

| Suite | Result | Notes |
|---|---|---|
| Migration checksums | 12/12 OK | V-today |
| Backend typecheck (`tsconfig.json`, `tsconfig.build.json`) | exit 0, exit 0 | 74/74 files in the program |
| Backend unit (`vitest run test/unit`) | **445/445** | With `DATABASE_URL` pointed at a dead port and an empty pgpass, so nothing could reach `hrdb27` |
| Backend integration and e2e | not re-run | V-earlier: 70/70 (also with 0007), 257/257, throwaway |
| Frontend tests | **121/121** | Logic only |
| Frontend type coverage | 59/59 files; `tsc -b` exit 0 | |
| Frontend production build | succeeds | Output to a scratch folder; 811 kB chunk warning |
| Frontend lint | exit 0, 9 warnings | |
| `npm audit --omit=dev` | 0 vulnerabilities, both | |
| 0007 suite (`run_admin_invariant_test.sh`, throwaway, port 5495) | **42 passed, 0 failed**, exit 0 | V-today. Includes 0007 pre/applied tests, concurrency K-tests, and the 0005/0006/write-policy suites on 0007. Cluster stopped and deleted. |
| Seed rehearsal (`run_seed_rehearsal.sh`, throwaway, ports 5499/5497) | **197 passed, 0 failed**, exit 0 | V-today. H1: 0 of 1,100 server-log lines hold synthetic PII. Clusters stopped and deleted. |

---

## 6. Completion estimates and how they were calculated

Each area is scored from its deliverables:
- **1** for done and verified in a real environment;
- **0.5** for built and verified only on a throwaway, a mock or unit tests;
- **0** for missing.

Each area's figure is the weighted share of its deliverables, rounded. Code existing without a test earns little; anything never run against the real system earns at most half.

| Area | Estimate | Basis |
|---|---|---|
| Database | **70 %** | Core schema, RLS and sessions are live and verified (most of the weight). 0007 is throwaway-only (half). Soft delete, transfers, audit log, upload staging and the D-1 fix are missing. |
| Backend | **60 %** | 24 routes, strict validation and tests. About a third of the spec's features (import, exports, bulk transfer, deletion, audit) have no endpoint, and D-2 and D-3 are open. |
| Authentication | **70 %** | Code complete and unit- and e2e-tested with synthetic tokens. A real Google sign-in, the production OAuth client and HTTPS cookie behaviour are all unverified, so they get half credit at most. |
| Frontend | **55 %** | Pages and API integration exist and build cleanly. They have never run against the real backend (half credit), and bulk upload, exports and transfers are missing. |
| Security | **45 %** | Strong design and the database guards. The review gate isn't passed, there are no headers, rate limiting or HTTPS, and D-2 is open. |
| Testing | **55 %** | Deep database and backend coverage. No browser end-to-end tests, no real-auth test, no CI, and no tests for the missing features. |
| Data initialisation | **35 %** | Tooling built and rehearsed (half credit). The review, 0007, the seed and the first sign-ins are not done (zero). |
| Deployment | **5 %** | Only the in-code production configuration checks and the health endpoints exist. |

**Development completion ≈ 62 %.** The weighted mean of the development areas:

| Area | Weight | Score |
|---|---|---|
| Database | 20 | 70 |
| Backend | 25 | 60 |
| Authentication | 15 | 70 |
| Frontend | 25 | 55 |
| Testing | 15 | 55 |

That is 6,175 out of 10,000.

**Operational readiness ≈ 20 %.** Things needed to run the system:

| Area | Weight | Score |
|---|---|---|
| Data initialisation | 30 | 35 |
| Backups and restore | 25 | 25 |
| Monitoring and logging | 15 | 15 |
| Deployment | 30 | 5 |

That is 1,950 out of 10,000, about 20 %.

**Production readiness ≈ 20 %.** The mean score of the 19 mandatory blockers in §3:
- Scores: 0 + 0.25 + 0.5 + 0.5 + 0.25 + 0 + 0.25 + 0.25 + 0.5 + 0 + 0 + 0.25 + 0 + 0 + 0.25 + 0.25 + 0.25 + 0 + 0 = 3.75.
- 3.75 ÷ 19 = 19.7 %, about 20 %. Each blocker counts equally, so the figure says nothing about effort: P-14 (bulk import) alone is likely more work than several others combined.

None of the 19 blockers is fully met.

---

## 7. Phased roadmap

Approval column: **Yes** means your explicit approval is needed before the task starts or its result is used.

### Phase A: security review and approval

| # | Task | Priority | Files / subsystems | Depends on | Acceptance criteria | Verification | Approval |
|---|---|---|---|---|---|---|---|
| A1 | Commit current work to a feature branch, after blanking `frontend/.env.example`'s client ID | P0 | whole repository | none | A clean tree on a branch; `git status` empty; no secret, ID or roster file tracked | `git status`, `git ls-files`, secret grep | **Yes** |
| A2 | Update `db/CHECKSUMS.sha256` procedure: add 0007 only when it is approved | P0 | `db/CHECKSUMS.sha256` | A3 | 14/14 OK after approval | `sha256sum -c` | **Yes** (with A3) |
| A3 | Independent security review of 0007 and its rollback, `db/seed/*`, `scripts/db/verify_backup.sh`, `users.service.ts`, `pgErrors.ts` and the routes | P0 | as listed | A1 | A written review with no open High findings; reruns of 0007 42/0, seed 197/0, backend unit, integration (with 0007) and e2e on throwaways | Reviewer's own reruns | **Yes** (sign-off) |
| A4 | Confirm the official FORESE Admin account is an `@svce.ac.in` account inside the SVCE Workspace (`hd`) | P0 | Q-18 | none | Written confirmation | Organisers or Workspace admin | **Yes** |
| A5 | Decide scope for launch: bulk import, exports, bulk transfer and handover, contact deletion, audit log | P0 | §8 | none | A `**Decision:**` line per item in `OPEN_QUESTIONS.md` | Register | **Yes** |
| A6 | Decide the hosting target and backups (Q-57) | P0 | ops | none | A recorded decision: host, database location, domain, backup storage, encryption, retention | Register | **Yes** |

**Can start now, in parallel:** A1, A4, A5 and A6. A3 waits for A1, so the reviewed code is fixed.

### Phase B: migration 0007 and initial user initialisation

| # | Task | Priority | Files | Depends on | Acceptance criteria | Verification | Approval |
|---|---|---|---|---|---|---|---|
| B0 | Fix D-1 (phone to 10 digits; the unique index on the normalised value) and D-2 (Blacklisted Admin-only), as migration 0008 plus backend and frontend changes, *before any contact exists* | P0 | new `db/migrations/…0008…`, `contacts.schemas.ts`, `contacts.service.ts`, `ContactFormModal.tsx`, tests | A3 (review it too) | `+91 98765 43210` and `9876543210` collide; a member setting `Blacklisted` gets 403 and the database refuses it | Throwaway suites, unit, e2e | **Yes** (apply) |
| B1 | Verified backup of `hrdb27` | P0 | `verify_backup.sh` | A3 | SHA-256 recorded, throwaway restore matches the live fingerprint | Script output | **Yes** |
| B2 | Apply 0007 (plan step 5) | P0 | `20261212_0007…sql` | B1, A3 | Function and 3 triggers present; fingerprint changes only where predicted; `HRDB_EXPECTED_MIGRATION=0007` integration passes read-only | Plan steps, fingerprint | **Yes** |
| B3 | Prepare the real roster outside OneDrive and the repository; organisers approve its content | P0 | roster CSV, teams file | A4 | 92 rows: 2 admins, 6 EDs and 84 members, 14 per team; a dry run passes | `run_seed.py dry-run` | **Yes** (content) |
| B4 | Seed window: provision `hrdb_seed`, run live with the dry run's hashes, remove the role | P0 | `db/seed/*` | B2, B3 | Counts 92/6; exactly 2 active admins; no `hrdb_seed`; fingerprint as predicted | Plan steps 7–12 | **Yes** |
| B5 | Apply 0008 (B0), if approved, before any contact is created | P0 | 0008 | B0, B2 | As in B0 | As in B0 | **Yes** |

### Phase C: real authentication testing

| # | Task | Priority | Files | Depends on | Acceptance criteria | Verification | Approval |
|---|---|---|---|---|---|---|---|
| C1 | Each Admin's first sign-in, by that person, on their own device | P0 | `/auth/google`, `login_google` | B4 | `google_sub` linked for exactly those two; sessions created | Read-only query, as `hrdb_app` | **Yes** (each) |
| C2 | Negative checks with real accounts: a non-SVCE account, an unregistered SVCE account, and an inactive user | P0 | auth | C1 | 403 with the right code each time; no row changed | Browser plus read-only query | **Yes** |
| C3 | Session behaviour: idle and absolute expiry, logout, logout-all, deactivation revoking a live session, and the replacement signing out the outgoing Admin | P1 | sessions, 0006 | C1 | Each behaves as documented | Browser plus read-only query | **Yes** (uses real accounts) |
| C4 | Real Admin replacement rehearsal (and back), only if you want it on live | P2 | Q-18 | C1, B2 | 200; the outgoing Admin is signed out; still 2 active | Browser | **Yes** |

### Phase D: end-to-end functional verification

| # | Task | Priority | Files | Depends on | Acceptance criteria | Verification | Approval |
|---|---|---|---|---|---|---|---|
| D1 | Browser walkthrough of every page per role (Member, ED, Admin) against the real backend | P0 | frontend, backend | C1 | A checklist signed off: create, edit, status, follow-up, reassign, duplicates, dashboard figures checked against SQL | Checklist plus read-only SQL | **Yes** (real data) |
| D2 | Bulk import, if kept in scope (A5): server-side parse, preview, commit under the Q-47 lock, record | P0 or descoped | new backend module, `Upload.tsx`, migration for staging | A5, B5 | Q-22 to Q-28 behaviours; 5,000 rows within the time limit; duplicates reported | Unit, e2e, browser | **Yes** (scope, migration) |
| D3 | Exports, if in scope: CSV with formula neutralisation, audit-logged | P1 | new route, `csv.ts` | A5 | `=`, `+`, `-`, `@` neutralised; the export is recorded | Unit, e2e | **Yes** (scope) |
| D4 | Bulk transfer and handover, transfer reason, D-3 stale-status check | P1 | contacts service, migration | A5 | Q-13, Q-14b, Q-15, Q-46 behaviours | Unit, e2e | **Yes** (migration) |
| D5 | Audit log for user, role, team, Admin-replacement and export events | P1 | migration, services | A5 | Every Admin action leaves an append-only record | Tests | **Yes** (migration) |
| D6 | Browser end-to-end suite (e.g. Playwright) against a throwaway backend | P1 | `frontend/` | D1 | It runs the D1 checklist automatically | CI or a local run | Dependency approval |
| D7 | Responsive check at 360, 768 and 1280 px; fix the Users table cut-off | P2 | pages | D1 | No clipped controls | Browser | No |
| D8 | Update the stale documents: root README, frontend README, CONTRACT, GUIDE | P2 | docs | none | They match the code | Review | No |

### Phase E: production hardening

| # | Task | Priority | Files | Depends on | Acceptance criteria | Verification | Approval |
|---|---|---|---|---|---|---|---|
| E1 | Reverse proxy design: one origin, TLS, `/api` and `/auth` to the backend, static `dist/` | P0 | new deploy config, `app.ts` (`trustProxy`) | A6 | `__Host-` cookie set over HTTPS; the logged IP is the client's | curl and the browser | **Yes** |
| E2 | Security headers (at the proxy or in Fastify) with a CSP allowing `accounts.google.com` | P0 | proxy or `app.ts` | E1 | Mozilla Observatory grade B+ or better; Google sign-in still works | Header scan plus sign-in | **Yes** (dependency, if Fastify) |
| E3 | Rate limiting: `/auth/google` per IP, writes per session | P0 | proxy or `app.ts` | E1 | Bursts get 429; normal use is unaffected | Load script | **Yes** |
| E4 | Production OAuth client, its origins, and the consent screen | P0 | Google Cloud console | A6 | Sign-in works only from the production origin | Browser | **Yes** (yours to do) |
| E5 | Automated backups per Q-57: nightly, encrypted, off-machine, freshness alert | P0 | new script and scheduler | A6 | 7 consecutive nightly dumps; an alert fires when one is stopped | Logs, alert test | **Yes** |
| E6 | Restore drill of a production backup into scratch; record RPO and RTO | P0 | `verify_backup.sh` | E5 | Fingerprint and data digest equal; time recorded | Script | **Yes** |
| E7 | Monitoring: uptime on `/health/ready`, error-rate alert, log retention | P0 | ops | A6 | Alerts reach two people | Fire a test alert | **Yes** |
| E8 | Operational runbooks: deploy, roll back, restore, lost Admin (Q-18), rotate the `hrdb_app` password | P1 | `db/`, `backend/README.md` | E1–E7 | A second person can follow each one | Dry run | No |
| E9 | I4: pin `search_path` in the two invoker triggers (migration) | P2 | migration | A3 | The throwaway suites pass | Suites | **Yes** |

### Phase F: deployment and post-deployment verification

| # | Task | Priority | Files | Depends on | Acceptance criteria | Verification | Approval |
|---|---|---|---|---|---|---|---|
| F1 | Provision the host, pgpass, the environment (`NODE_ENV=production` and the rest) | P0 | host | A6, E1 | The backend starts; the startup role check passes; `/health/ready` 200 | Logs | **Yes** |
| F2 | Deploy the frontend `dist/` and the backend build from a tagged commit | P0 | CI or manual | F1, D1 | The deployed version equals the tag | Checksums | **Yes** |
| F3 | Production smoke test: sign-in for each role, create, edit, reassign, dashboard, logout, an origin-refusal check, headers, cookie flags | P0 | all | F2 | Every item passes | Checklist | **Yes** (real accounts) |
| F4 | First-week watch: errors, backups, the session clean-up job, and slow queries | P1 | ops | F3 | No unexplained errors; 7 backups | Monitoring | No |

**What waits on what:**
- A3 → B1–B5 → C → D1 → F.
- E1–E7 need only A6, so they can run in parallel with B–D.
- D2–D5 need A5. Their migrations should land before real contacts exist (ideally before Phase D's walkthrough), so they don't need data clean-ups later.

---

## 8. Decisions you need to make

1. **Hosting.** Where the database and the app run in production. The laptop at `localhost:5433` is not a production host unless you formally accept it, with its backup and availability limits.
2. **Launch scope.** Bulk CSV import (a stated requirement), exports, bulk transfer and handover, contact deletion, and the Admin audit log: build each before launch, or descope it in writing.
3. **Q-57 backups.** Storage, encryption, retention, alert recipients and restore cadence.
4. **The FORESE Admin account.** Confirm it is in the `svce.ac.in` Workspace.
5. **The D-1 and D-2 fixes.** Approve migration 0008 before any contact is entered.

---

## 9. Known limits of this audit

- `hrdb27` was not connected. Its current state comes from the last read-only check recorded today, before this audit.
- Backend integration and e2e were not re-run. They need a throwaway restored from a schema dump; their last recorded results are given.
- Nothing about Google's real behaviour could be verified without a real sign-in, which was out of bounds.
- Responsive behaviour was seen only in the mock check, at 800 and 1280 px.

---

## 10. Actions that need your explicit approval

- Committing (A1).
- The security review's sign-off (A3).
- The scope and hosting decisions (A5, A6).
- Confirming the FORESE account (A4).
- Every live database step: the backup procedure, applying 0007, migration 0008, the roster content, the seed window, and any migrations for features or I4.
- Each Admin's first sign-in, and any test using real accounts.
- Real Admin replacement on live.
- New dependencies: Playwright, a rate limiter, a headers plugin.
- The production OAuth client.
- Provisioning the host, deploying, and the production smoke test.
