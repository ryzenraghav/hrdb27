# HRDB backend

The REST API for the HRDB contact database (FORESE, SVCE). It is built with Node.js 22, TypeScript (strict mode), Fastify 5 and the `pg` driver. It talks to the PostgreSQL database `hrdb27`.

**Status: build steps B1-B5 complete and verified; not yet deployed.** The backend has:
- the project structure, database connection and health endpoints (B1);
- the transaction-local identity helper (B2);
- Google sign-in and server-side sessions (B3);
- authorization and the data APIs for contacts, users, teams, the HR pitch and upload records (B4). B4 relies on migrations 0005 and 0006, which were **applied to hrdb27 on 2026-12-11** (see `db/README.md`), so the database enforces the same contact ownership rules (C1, C3) and session revocation on deactivation (C8) as the backend;
- the B5 API: data routes under `/api`; contact search, filters, sorting and pagination; paginated user and upload lists; the role-scoped dashboard; and a validated OpenAPI document (decisions D1-D10).

Not yet configured: the production Google OAuth client ID, production origins and HTTPS, and a frontend.

## Security model

- **Restricted runtime role.** The backend connects as `hrdb_app` only. That role has only the table and column privileges granted by migrations 0001-0006, and row-level security (RLS) applies to it. The app refuses to start if:
  - the connection role is `postgres` or any role other than `DB_EXPECTED_ROLE`;
  - the role is a superuser or can bypass RLS;
  - row security is off;
  - a pooled session already carries a user identity.
- **No database password in configuration.** The password is read from the PostgreSQL password file each time the pool opens a connection:
  - The file is `%APPDATA%\postgresql\pgpass.conf`, or the path in `PGPASSFILE`.
  - `scripts/db/set-pgpass.ps1` writes it.
  - The app refuses to start if `DATABASE_URL` contains a password or `PGPASSWORD` is set.
- **Limits on every pooled session:**
  - `statement_timeout`: 10 s
  - `idle_in_transaction_session_timeout`: 15 s
  - `application_name=hrdb-backend`
  - `lock_timeout`: 5 s (`DB_LOCK_TIMEOUT_MS`, below the statement timeout). A request that waits longer for a lock, or hits the statement timeout, a deadlock or a serialization failure, is rolled back and answered `503 database_busy` with `Retry-After: 2`; nothing was changed and the request can be retried.
- **Verified identity (migration 0011, Stage 7).** Once 0011 is applied, the database gives a transaction a user identity only through `hrdb_auth.begin_request(<hash of the session token>)`, which checks the session and stamps the transaction with an HMAC that `current_app_user_id()` verifies. A hand-set `app.user_id` gives no identity, so the `hrdb_app` login alone cannot act as another user. The backend detects 0011 on its own and passes the session's token hash with every user transaction; a session that ended mid-request gives `401`.
  - Sign-in (`login_google`) then runs only as the separate role `hrdb_login`: set `LOGIN_DATABASE_URL` (same host, port and database, role `DB_LOGIN_ROLE`, default `hrdb_login`, password in the password file). Without it, sign-in answers `503 auth_not_configured` and no session is created.
  - Residual risk: whoever holds **both** logins can still create sessions. Closing that needs Google token verification inside the database or a separate sign-in service (see `db/plans/20261213_stage7_security_hardening.md`).
- **Import rate limit.** 30 import previews or commits per user per 10 minutes, failed attempts included (`429 rate_limited`, `Retry-After: 60`). With 0011 the count lives in the database (`public.take_rate_limit`), shared by every backend process; before 0011 it is kept per process in memory.
- **Logs** remove secret fields such as authorization headers, cookies, tokens and passwords.
- **Database TLS (Stage 8).** `DB_SSL_MODE` is `disable`, `require` (encrypted, certificate not checked) or `verify-full`. It defaults to `disable` for a loopback host and `verify-full` otherwise. In production a database on another host must use `verify-full`; `DB_SSL_ROOT_CERT` names a CA file. Both pools (app and sign-in) use the same setting.
- **No caching of API answers (Stage 8).** Every `/api/*` and `/auth/*` response carries `Cache-Control: no-store` unless a route sets its own, so no proxy or browser cache keeps contact data or session answers.
- **Client address behind a proxy (Stage 8.1).** `TRUST_PROXY=loopback` believes `X-Forwarded-For` only from 127.0.0.1 or ::1 (Caddy on the same machine); the default `none` ignores it. The address is stored with each session.
- **Request logs (Stage 8.1)** show the method, the path without its query string, and the request id: searches (names, phone numbers, emails) never reach the log.
- **Production deployment:** see `../deploy/README.md`.
- **Error responses** never include stack traces, SQL or database messages.
- **Health endpoints** return no version strings, host names or role names.

## Authorization (B4)

Every data route runs in **one transaction as the signed-in user** (`request.withActor`): the session cookie (B3) gives the user id; the role and team are then read **in that transaction** through the same `current_app_*` helpers the RLS policies use. Nothing about the actor comes from the request. Three layers refuse, in order:

1. **Strict request schemas** (Zod `strictObject`): unknown keys are a 400. No body accepts `createdBy`, `uploadedBy`, `updatedBy`, `googleSub`, ids or timestamps; owners change only through `POST /contacts/:id/reassign`.
2. **The policy module** (`src/authz/policy.ts`): role capabilities, the fields each role may edit, and who may own a contact or receive an upload. Refusals are 403 or 422 with a clear code.
3. **PostgreSQL** (RLS, column grants and the HRDB triggers from migrations 0004-0006) enforces the same rules again, as `hrdb_app`. Its refusals are mapped to client-safe errors (`src/db/pgErrors.ts`): 42501 is 403 `forbidden`; known unique constraints are 409 (`duplicate_contact`, `email_taken`, `team_name_taken`, `ed_already_assigned`, `pitch_section_exists`); known trigger messages are 409/422 (`team_full`, `ed_locked`, `invalid_team_ed`); bad references or values are 422. Anything else is a 500 with no details. Database messages, DETAIL text and values never reach the client.

A record the user cannot see answers exactly like one that does not exist: **404**.

| Decision | Rule |
|---|---|
| C1 | A member creates contacts only for themselves (omitting `ownerId`, or naming themselves). Naming anyone else is 403 `owner_not_allowed`. |
| C2 | A member may change only `status`, `followUpDate`, `notes`, `interviewMode`, `hrCount`, `transport`, `internship` and `address`. `hrName`, `company`, `phone` and `email` are ED/admin only (403 `field_not_editable`). Enforced in the service and again by the role's own schema. |
| C3 | An ED creates for, and reassigns between, **active members of their own team** only: never themselves, another ED, another team or an inactive member (422 `invalid_owner`). Admins may assign to any active member or ED. |
| C4 | An ED belongs to a team only by leading it. `POST /api/teams` and `PATCH /api/teams/:id {edId}` change `teams.ed_id`, the new ED's `team_id` and the old ED's `team_id` in one transaction, check the result before commit (409 `ed_team_inconsistent` rolls everything back), and the users endpoint never puts an ED or admin on a team. A team's ED cannot be deactivated, demoted or moved (409 `ed_locked` / `ed_team_inconsistent`); give the team another ED first. Promoting a member to ED takes them off their team in the same change. |
| C5 | Upload records are create and read only, for everyone including admins. |
| C6 | History is written only by the database trigger, as before. The API only reads it. |
| C7 | Phone and email stay globally unique; a duplicate is always the same generic 409 `duplicate_contact`, whoever owns the existing contact. |
| C8 | Deactivating a user revokes all of their sessions in the same transaction (migration 0006), so reactivation never revives an old session. A user deactivated while a request is in flight gets 401 `account_inactive`. |
| C9 | The email of a user with a linked Google account cannot be changed through the API (409 `email_change_linked_account`). See "Changing a linked account's email" below. |
| C10 | History and team responses show a role label ("Team lead", "Team lead or admin", "Admin or another team") instead of a name the viewer may not read. |
| C11 | **Exactly two active admins, always** (Q-18, revised and approved 2026-12-12). Each admin signs in with their own Google account. There is no shared login, and the `@svce.ac.in` Workspace restriction is unchanged. `POST /api/users` never creates an admin, and `PATCH /api/users/:id` never changes whether someone is an active admin: neither promoting, demoting, deactivating nor reactivating one. Both return 409 `admin_replacement_required`, and an admin changing their own role or status still gets 403 `cannot_demote_self`. The only way to change who the admins are is `POST /api/admin-replacements` (below), which does both changes in one transaction. The database enforces the same rule at COMMIT, through migration 0007, which is **proposed and not yet applied to hrdb27**. A change that gets past the service is rolled back and reported as 409 `admin_invariant`, without echoing the database message. |

### Changing a linked account's email (C9)

A linked account (`users.google_sub` set) signs in by its Google subject, and the sign-in refuses a Google account whose email differs from the HRDB email (`account_link_conflict`). Changing the email therefore also needs a decision about the Google link, and is never done silently. The controlled process:

1. The user asks the administrator, giving the old and new `@svce.ac.in` address. The administrator confirms both belong to the same person (for example by college records).
2. The administrator takes a backup, then in **one transaction as `postgres`** (never through the app), and with the change recorded in the admin log:
   - updates `users.email` to the new lower-case address;
   - if the new address is a **different Google account**, sets `google_sub = NULL` so that the next sign-in with the new account links it again, and revokes the user's sessions (`UPDATE hrdb_auth.sessions SET revoked_at = now(), revoked_reason = 'admin' WHERE user_id = … AND revoked_at IS NULL`).
3. The user signs in with the new account; the administrator checks that `google_sub` is set again and that the user's sessions and records are as expected.

The API never clears `google_sub`, and no endpoint returns it (responses only say `googleLinked`).

## Database access as a user (B2)

Every database read or write made on behalf of a user goes through one helper. In a route it is called like this:

```ts
const contacts = await request.withUserTransaction(async (tx) => {
  const { rows } = await tx.query('SELECT ... WHERE id = $1', [id]);   // values are always parameters
  return rows;
}, { readOnly: true });
```

For each call, the helper ([src/db/transaction.ts](src/db/transaction.ts)):
1. Takes one connection from the pool.
2. Runs `BEGIN` (or `BEGIN READ ONLY`).
3. Runs `set_config('app.user_id', $1, true)`. The third argument makes the setting last only until the end of the transaction.
4. Runs the callback on that connection.
5. Runs `COMMIT`, or `ROLLBACK` if anything throws, then always releases the connection.

PostgreSQL itself discards the identity at the end of the transaction.

**Where the identity comes from:**
- The only source is `request.auth`. It is set once per request by `setRequestIdentity()`, which only the server-side session lookup will call (B3).
- There is no parameter for passing a user id.
- Unauthenticated requests get `401` before any connection is used.
- User ids are a branded type, `TrustedUserId`, which a plain string can't be passed as. They are also checked as canonical UUIDs at run time.

**Protection against an identity leaking between requests:**
- **Leftover identity.** The statement that sets the identity first reads the previous value. A connection that arrives carrying any identity is refused, and that connection is destroyed.
- **Restricted client.** The callback gets `tx.query(text, values)` only. It has no way to release the connection, and it stops working once the transaction ends.
- **One statement per call.** `tx.query` runs exactly one statement (PostgreSQL's extended protocol). It refuses transaction-control and session-changing statements: `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`, `SET`, `RESET`, `DISCARD`, `DO`, `CALL`, `COPY` and `set_config`.
- **Broken connections.** A connection whose `ROLLBACK` failed, or that reported an error while in use, is destroyed rather than reused.

## Sign-in and sessions (B3)

**Flow** (Sign in with Google, ID-token method):
1. The frontend shows the Google button (Google Identity Services) for the OAuth web client in `GOOGLE_CLIENT_ID`. Google returns an ID token (the "credential") to the browser.
2. The browser sends `POST /auth/google {"credential": "..."}` with `credentials: 'include'`.
3. The backend verifies the token (`src/auth/google.ts`):
   - the signature, against Google's published keys;
   - issuer `accounts.google.com`;
   - audience equal to our client ID;
   - expiry, with 60 s tolerance;
   - `email_verified === true`;
   - email domain exactly `svce.ac.in`;
   - hosted domain `hd === "svce.ac.in"`, so the account is managed by the SVCE Workspace;
   - Google's `sub` present and well formed. `sub` is the stable identity.
4. It generates a 256-bit random session token and calls `hrdb_auth.login_google(sub, email, sha256(token), …)` as `hrdb_app`. That function:
   - finds the pre-registered, active user;
   - links `google_sub` on first sign-in;
   - refuses `not_registered`, `inactive`, `identity_conflict`, `email_mismatch` and `ambiguous_email` (each answered with 403).
   Only the hash is stored.
5. The response sets the session cookie and returns `{user, session.expiresAt, csrfToken}`.
   - Cookie: `hrdb_session`, or `__Host-hrdb_session` when Secure. HttpOnly, SameSite=Strict, Path=/, and Secure in production.
   - The token never appears in a body, in logs or in localStorage.

**Every protected request** (`preHandler: app.requireAuth`):
- The cookie is hashed and passed to `hrdb_auth.resolve_session`, which checks revocation, absolute expiry, the idle timeout and that the user is still active, and revokes the session if not.
- On success the identity is set with `setRequestIdentity`, so `request.withUserTransaction` runs as that user under RLS.
- A dead session gets 401 and the cookie is cleared.

**CSRF.** Two layers:
1. Every POST/PUT/PATCH/DELETE must carry an `Origin` header listed in `ALLOWED_ORIGINS`. Otherwise it gets 403 `origin_not_allowed`, sign-in included.
2. Signed-in unsafe requests also need `X-CSRF-Token`. Its value is an HMAC of the session token: returned by sign-in and `GET /auth/session`, kept in memory by the frontend, never in a cookie or storage.

| Route | Purpose |
|---|---|
| `POST /auth/google` | Sign in. 200, or 400 / 401 `invalid_google_token` / 403 `email_not_verified`, `domain_not_allowed`, `not_registered`, `account_inactive`, `account_link_conflict` / 503 |
| `GET /auth/session` | Current user, session expiry and CSRF token; 401 when signed out |
| `POST /auth/logout` | Revokes this session and clears the cookie; always 204 (CSRF required if signed in) |
| `POST /auth/logout-all` | Revokes all of the user's sessions (CSRF required) |

**Settings:** `GOOGLE_CLIENT_ID` and `ALLOWED_ORIGINS` (both required in production), `SESSION_TTL_MINUTES` (720), `SESSION_IDLE_MINUTES` (120) and `COOKIE_SECURE`. See `.env.example`. Ended sessions are deleted after 7 days by an hourly cleanup.

**Frontend (not part of this step).**
- Load Google Identity Services and post its credential to `/auth/google`.
- Use `fetch(..., { credentials: 'include' })`. In development, proxy `/auth` and `/api` through Vite so cookies stay same-site.
- Send `X-CSRF-Token` on writes.

### Auth tests
- `test/unit/google.test.ts`: the verifier, using real RS256 tokens signed by a test key.
- `test/unit/authRoutes.test.ts`: HTTP behaviour, with an in-memory store.
- `test/integration/auth.test.ts`: hrdb27, using only calls that write nothing.
- `test/e2e/auth.e2e.test.ts`: real PostgreSQL. It is skipped unless pointed at a throwaway database. Never run it against hrdb27: it truncates tables, and it refuses port 5433. To run it:
  1. Create a disposable cluster on 127.0.0.1:5499 (`initdb -A trust`).
  2. Create the role `hrdb_app` and the database `hrdb_e2e`.
  3. Load a `pg_dump --schema-only` of hrdb27 into it (take the dump in a read-only session). hrdb27 already has migrations 0001-0006, so the dump contains them; apply nothing else. (`test/e2e/authz.e2e.test.ts` checks for 0005 and 0006 and stops if they are missing.)
  4. Run:
     ```bash
     HRDB_E2E_DATABASE_URL=postgresql://hrdb_app@127.0.0.1:5499/hrdb_e2e \
     HRDB_E2E_ADMIN_URL=postgresql://postgres@127.0.0.1:5499/hrdb_e2e npx vitest run test/e2e
     ```
  5. Delete the cluster.
  - With migration 0011 on the throwaway, also create the role `hrdb_login` and set `HRDB_E2E_LOGIN_URL=postgresql://hrdb_login@127.0.0.1:<port>/hrdb_e2e` (checked: 127.0.0.1, never 5433, database `hrdb_e2e`, role `hrdb_login`); this enables the Stage 7 block. The integration suite sets identities without a session, so it runs against 0010 or earlier only.
- `test/integration/authz.test.ts` also checks hrdb27's migration state, read-only: each of 0005 and 0006 must be exactly the reviewed version or wholly absent, and the level must equal `HRDB_EXPECTED_MIGRATION` (`0006` by default, hrdb27's recorded state since 2026-12-11; `0004` or `0005` only for a copy in an earlier state).

**Maintenance windows.** While a migration is applied to hrdb27, no backend process may be connected to it: stop `npm run dev`, `node dist/server.js` and any integration or e2e `vitest` run first, and start them again only after post-apply verification (`db/plans/20261211_apply_0005_0006.md`, step 0).

## Setup

Run these in `backend/`:

```powershell
npm install
```

```powershell
Copy-Item .env.example .env
```

`.env` is git-ignored and holds settings only. The defaults match the local database: `postgresql://hrdb_app@localhost:5433/hrdb27`.

The password file must contain this line, which `scripts/db/set-pgpass.ps1` can write:

```
localhost:5433:hrdb27:hrdb_app:<password>
```

## Run

| Command | What it does |
|---|---|
| `npm run dev` | Development server with reload on save (tsx) and readable logs |
| `npm run build` | Compiles to `dist/` |
| `npm start` | Runs the compiled server: `node dist/server.js` |
| `npm run typecheck` | Strict type check of `src/` and `test/` |
| `npm test` | All tests: unit and integration; the e2e files are skipped unless their throwaway-database variables are set |
| `npm run test:unit` | Tests that don't need a database |
| `npm run test:integration` | Tests against the real hrdb27 as `hrdb_app`; read-only |

By default the server listens on `http://127.0.0.1:3000`.

Startup sequence:
1. Validate the configuration.
2. Check the database role (refuses to start if it fails).
3. Start listening.

On Ctrl+C, SIGTERM or SIGBREAK, the server shuts down in this order:
1. Stop accepting connections.
2. Let in-flight requests finish. Their sockets are sent `Connection: close`.
3. Close the database pool.
4. Exit with code 0.

If shutdown takes longer than `SHUTDOWN_TIMEOUT_MS`, the process exits with code 1.

## Endpoints

| Method and path | Purpose | Responses |
|---|---|---|
| `GET /health` | Liveness check. Doesn't touch the database. | `200 {"status":"ok","uptimeSeconds":n}` |
| `GET /health/ready` | Readiness check. Makes a real round trip to hrdb27 and checks the role and database. | `200 {"status":"ready","checks":{"database":{"status":"up","latencyMs":n}}}`<br>`503 {"status":"not_ready","checks":{"database":{"status":"down","reason":…}}}` |
| `GET /docs`, `GET /docs/json` | OpenAPI 3.1 UI and JSON. On by default outside production (`ENABLE_API_DOCS`). | |

The `reason` field in a 503 is one of `unreachable`, `query_failed`, `wrong_database` or `unsafe_role`. Details go to the server log only.

Data routes (B4, extended in B5). Since B5 they are mounted under **`/api`** (decision D1); `/auth/*`, `/health*` and `/docs` stay at the root. All need a session cookie; POST, PATCH and DELETE also need `Origin` and `X-CSRF-Token`. Unauthenticated requests are 401 before the body is validated.

| Method and path | Who | Notes |
|---|---|---|
| `GET /api/contacts` | all | Search, filters, sorting and pagination (below). RLS decides which rows: member own, ED team, admin all |
| `GET /api/contacts/:id`, `GET /api/contacts/:id/history` | all | 404 if not visible |
| `POST /api/contacts` | all | C1/C3 owner rules; 201 |
| `PATCH /api/contacts/:id` | all | C2 field rules |
| `POST /api/contacts/:id/reassign` `{ownerId}` | ED, admin | C3 (kept as a POST action, D3) |
| `GET /api/users` | all | Filters and pagination (below). RLS: member self, ED team (inactive members included), admin all |
| `GET /api/users/:id` | all | 404 if not visible |
| `POST /api/users`, `PATCH /api/users/:id` | admin | C4, C9, C11; an admin cannot remove their own admin access, and no single change adds or removes an active admin (409 `admin_replacement_required`) |
| `GET /api/users/import/template`, `POST /api/users/import/preview`, `POST /api/users/import` | admin | Bulk member import for one team, all or nothing; creates members only and never changes an existing user (`docs/MEMBER_IMPORT.md`). Shares the import rate limit |
| `POST /api/admin-replacements` `{outgoingAdminId, replacementUserId}` | admin | C11. Called by the *other* admin. It locks both users (`FOR UPDATE`, in id order), promotes the replacement (an active member, or an active ED who leads no team) to admin with no team, and deactivates the outgoing admin, whose sessions are revoked (0006). Both changes are one transaction. Errors: 403 `cannot_demote_self` (the caller is the outgoing admin), 404 (an id is not visible), 409 `not_an_active_admin`, 409 `invalid_replacement` (already an admin, inactive, or leading a team), 422 (the same user twice), 409 `admin_invariant` (refused by the database). Two concurrent replacements of the same admin: one returns 200 and the other 409. Response `{outgoing, replacement}` |
| `GET /api/teams`, `GET /api/teams/:id` | all | Member and ED: own team only; 404 for any other. Members see the ED as a label and `activeMembers: null`. Not paginated (at most 6 teams) |
| `POST /api/teams`, `PATCH /api/teams/:id` | admin | C4, atomic |
| `GET /api/hr-pitch` | all | Renamed from `/pitch` (D2). `{items}` ordered by display order, then title |
| `POST /api/hr-pitch`, `PATCH /api/hr-pitch/:id`, `DELETE /api/hr-pitch/:id` | ED, admin | `updated_by` stamped by the database (not returned); DELETE is 204 with no body |
| `GET /api/uploads` | all | Filters and pagination (below). RLS: member uploads for them; ED uploads for their team, and unaddressed uploads by their team; admin all |
| `GET /api/uploads/:id` | all | 404 if not visible |
| `POST /api/uploads` | ED, admin | C5: no update or delete routes. Record only; CSV import is a later phase (D10) |
| `GET /api/dashboard?from=&to=` | all | Role-scoped counts (below) |

### Contact list (`GET /api/contacts`)

Every parameter is optional; an unknown parameter is a 400.

| Parameter | Meaning |
|---|---|
| `q` | 1 to 100 characters. Case-insensitive substring of HR name, company or email; if it has 3 or more digits, also the phone's digits in order. Notes and address are not searched (D4). `%`, `_` and `\` match themselves. |
| `status` | One status, or several separated by commas |
| `company` | Exact company name, ignoring case |
| `interviewMode` | `Online`, `Offline`, or `none` (not recorded) |
| `internship` | `true` or `false` |
| `followUp` | `overdue` (before today), `today`, `next7` (tomorrow to 7 days ahead) or `none` (no date). "Today" is the date in Asia/Kolkata; no status is excluded (D5). |
| `followUpFrom`, `followUpTo` | Inclusive dates, `YYYY-MM-DD`, at most 366 days apart |
| `ownerId`, `teamId` | Narrow the rows the caller can already see. They never widen visibility; naming another team gives an empty list. |
| `sort` | `updatedAt` (default), `createdAt`, `followUpDate`, `hrName`, `company`, `status` (workflow order). Blank values sort last; ties are broken by `id` ascending, so paging is deterministic. |
| `order` | `desc` (default) or `asc` |
| `page`, `pageSize` | Page from 1 (default 1); size 1 to 100 (default 50) |

Response: `{"items":[contact…],"page":{"page":1,"pageSize":50,"total":n,"totalPages":n}}`. The total and the page are read in one statement, so they always agree. A page past the end returns `items: []` with the real total.

Contact fields: `id, ownerId, owner {id, name}, hrName, company, phone, email, interviewMode, hrCount, transport, internship, address, status, followUpDate, notes, createdBy, creator, createdAt, updatedAt`. Responses are serialised through a response schema, so nothing else is ever sent.

People on a contact or its history (D6) are shown only as far as the caller may read them through RLS:
- `owner` is `{id, name}` (always readable today, since a contact's owner is in the caller's scope).
- `creator` and a history entry's `changedBy` are `{"kind":"you"|"user","id","label","role"}` for a user the caller may read, otherwise `{"kind":"restricted","id":null,"label":"Team lead or admin"}` (or "Admin or another team" for an ED) or `{"kind":"unknown","id":null,…}`. `createdBy` is the creator's id only in the first case, otherwise `null`.

### User list (`GET /api/users`)

| Parameter | Meaning |
|---|---|
| `q` | 1 to 100 characters; case-insensitive substring of name or email (`%`, `_`, `\` literal) |
| `role` | `member`, `ed` or `admin` |
| `teamId` | Users on that team. Only narrows what the caller can see; another team gives an empty list. |
| `isActive` | `true` or `false` |
| `page`, `pageSize` | Page from 1; size 1 to 200 (default 50) |

The order is fixed: role (member, ED, admin), then name, email and id. Response: `{"items":[user…],"page":{…}}`, the same page metadata as contacts.

User fields: `id, name, email, role, teamId, isActive, googleLinked, createdAt`. Team fields: `id, name, ed, activeMembers`, where `ed` is `{"kind":"user","id","label"}` for an ED the caller may read, otherwise `{"kind":"restricted","id":null,"label":"Team lead"}`. Both are serialised through response schemas, so the Google subject, session data and credential material can never be sent.

### Upload history (`GET /api/uploads`)

| Parameter | Meaning |
|---|---|
| `forMemberId` | Uploads for that user. Only narrows what the caller can see. |
| `from`, `to` | Inclusive calendar days in Asia/Kolkata, on the record's creation time |
| `page`, `pageSize` | Page from 1; size 1 to 100 (default 50) |

Newest first, ties by `id`. Response: `{"items":[upload…],"page":{…}}`. B4's silent 500-row cap is gone.

Upload fields: `id, fileName, rowsTotal, rowsAdded, rowsSkipped, createdAt, uploadedBy, uploader, forMemberId, forMember`. Who recorded the upload (`uploader`) and whom it is for (`forMember`) stay separate. Each uses the same C10 label as contact creators: an id and name only for a user the caller may read, otherwise a role label with `id: null`. `uploadedBy` and `forMemberId` are those ids, or `null`. `forMember` is `null` when no member was chosen.

HR pitch fields: `id, sectionTitle, body, displayOrder, updatedAt`.

### Dashboard (`GET /api/dashboard`)

`from` and `to` (both or neither; inclusive IST days, at most 366 days apart) set the period for `addedInPeriod`; the default is the last 7 days including today. Every number is counted by PostgreSQL over the rows the caller can read (RLS), in one statement; nothing is counted globally and filtered afterwards.

| Field | Definition |
|---|---|
| `scope` | `own` (member), `team` (ED), `all` (admin) |
| `asOf` | Today's date in Asia/Kolkata, read once per request from the database clock. Every metric uses this one date. |
| `contacts.total` | Contacts the caller can see |
| `contacts.byStatus` | Count per status; all ten statuses, zeros included |
| `followUps.overdue` | Follow-up date before `asOf`, whatever the status (D5) |
| `followUps.dueToday` | Follow-up date equal to `asOf` (never also overdue) |
| `followUps.next7Days` | Follow-up date after `asOf`, up to and including `asOf` + 7 |
| `followUps.unscheduled` | No follow-up date |
| `contacts.addedInPeriod` | Created from 00:00 IST on `from` to before 00:00 IST on the day after `to` |
| `team.members` (ED only) | Each user on the ED's team (inactive ones included, flagged): `id, name, role, isActive, total, overdue, byStatus`. Their totals add up to `contacts.total`. |
| `teams` (admin only) | Each team: `id, name, activeMembers, total, overdue, addedInPeriod`, counting contacts whose owner is on the team |
| `noTeam.total` (admin only) | Contacts whose owner is on no team. `teams` totals plus this equal `contacts.total`. |

Members never receive `team`, `teams` or `noTeam`; EDs never receive `teams` or `noTeam`.

**Changes from B4 (intentional):** data routes moved under `/api`; `/pitch` became `/api/hr-pitch`; the contact list takes `page`/`pageSize` instead of `limit`/`offset` and returns `page` metadata; contacts gain `owner` and `creator`; `createdBy` is `null` when the caller may not read the creator (B4 returned the raw id); history `changedBy` gains `id` (`null` when restricted); `GET /api/users` takes validated filters (an invalid one is a 400; B4 ignored unknown values) and returns `page` metadata; `GET /api/uploads` is paginated with `page` metadata, has no 500-row cap, gains `uploader` and `forMember`, and `uploadedBy` is `null` when the caller may not read the uploader (B4 returned the raw id).

Errors use one format: `{"error":{"code":"…","message":"…","details":…}}`.

### OpenAPI document (D8)

`GET /docs/json` is generated from the routes' Zod schemas. It documents 29 operations: every registered route except `HEAD` and the docs UI itself. It includes:

- **8 tags:** `health`, `auth`, `contacts`, `users`, `teams`, `pitch`, `uploads`, `dashboard`.
- **Two security schemes:**
  - `sessionCookie`: an apiKey in the session cookie;
  - `csrfToken`: an apiKey in the `X-CSRF-Token` header.
- **Per-operation security:**
  - GET routes need the session.
  - POST, PATCH and DELETE need the session and the CSRF header.
  - `/health*` and `POST /auth/google` need neither.
  - `POST /auth/logout` works with no session, or with a session plus the CSRF header.
- **Documented errors**, using the error envelope:
  - 400 on routes with input;
  - 401 on protected routes;
  - 403 on writes (`origin_not_allowed`, `csrf_failed` and each route's own codes);
  - 404 on `:id` routes;
  - each write's 409 and 422 codes;
  - 500 everywhere.
- **Empty 204 responses** for `DELETE /api/hr-pitch/:id` and `POST /auth/logout`.

The error responses are documentation only: `src/plugins/swagger.ts` adds them to the document, and runtime replies are unchanged.

`test/unit/openapiDocument.test.ts` validates the document with `@apidevtools/swagger-parser` (a pinned dev dependency, 13.0.0). It also checks that:

- every `$ref` resolves;
- the documented operations equal the registered routes (`app.registeredRoutes()`);
- tags, security requirements and error responses match each route's guard;
- no internal column name, auth internal or secret appears in the document.

## Layout

```
src/
  server.ts                 entry point: .env, config, role check, listen, signal handling, session cleanup
  app.ts                    buildApp(): plugins and routes; no listening (tests use inject); registered-route list
  config/env.ts             Zod-validated environment; refuses unsafe database settings
  types/pgpass.d.ts         type declarations for the pgpass package
  db/pool.ts                the hrdb_app pool, with session limits
  db/passwordFile.ts        password lookup in the PostgreSQL password file
  db/roleGuard.ts           restricted-role safety check
  db/transaction.ts         withUserTransaction: transaction-local identity (B2)
  db/pgErrors.ts            PostgreSQL refusals -> client-safe errors (B4)
  auth/identity.ts          TrustedUserId type and UUID validation
  auth/requestContext.ts    request.auth and setRequestIdentity()
  auth/google.ts            Google ID-token verification (B3)
  auth/sessionToken.ts      session tokens, their hashes and the derived CSRF token
  auth/sessionStore.ts      sessions through the hrdb_auth functions (hashes only)
  authz/actor.ts            the actor (id, role, team) loaded in the request transaction
  authz/policy.ts           role capabilities, editable fields, owner and recipient rules
  authz/lookups.ts          UUID checks; users as the actor can see them (RLS)
  authz/labels.ts           shared C10/D6 actor labels (contacts, history, uploads)
  lib/httpErrors.ts         client-safe HTTP errors (401, 403, 404, 409, 422)
  lib/listing.ts            shared page parameters, page metadata and LIKE escaping
  lib/istDate.ts            IST date helpers (today, day arithmetic)
  lib/logger.ts             pino options with secret fields removed
  lib/shutdown.ts           idempotent graceful shutdown with a timeout
  plugins/auth.ts           cookie parsing, Origin check, requireAuth/optionalAuth, CSRF check
  plugins/authz.ts          request.withActor
  plugins/db.ts             attaches the pool and request.withUserTransaction; closes the pool last
  plugins/draining.ts       Connection: close once shutdown starts
  plugins/errors.ts         one error format; no internal details in 5xx responses
  plugins/swagger.ts        OpenAPI generated from Zod schemas, with security and error documentation
  modules/health/           liveness and readiness routes and service
  modules/auth/             /auth routes (sign-in, session, logout) and the profile loader
  modules/api.routes.ts     data routes (mounted under /api)
  modules/contacts/         contact schemas, list query builder and service (C1-C3, C7, C10)
  modules/users/            users service (C4, C9)
  modules/teams/            teams service (C4 and its consistency check)
  modules/pitch/            HR pitch sections
  modules/uploads/          upload records (create/read only)
  modules/dashboard/        role-scoped dashboard aggregates
test/
  helpers/                  test config, Google test tokens, fixed ids, in-memory session store
  unit/                     no database: config, guards, transaction (fake client), auth, policy, schemas,
                            query builders, dashboard, OpenAPI document and its validation
  integration/              real hrdb27 as hrdb_app; reads only settings, catalogs and migration state; writes nothing
  e2e/                      sign-in and authorization against a throwaway database (skipped unless configured)
```

Each feature module holds its schemas and service; the services receive a `TxClient` from `request.withActor`, never the pool. Data routes are declared in `modules/api.routes.ts`.
