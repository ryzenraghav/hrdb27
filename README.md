# HRDB

HRDB is the HR contact database for FORESE, SVCE. Members, EDs (team leads) and an admin record the HR contacts they reach out to, track each contact's status and follow-ups, and see role-scoped statistics.

This repository holds the **backend API** and the **database work** for the local PostgreSQL database `hrdb27`. There is no frontend here yet.

## Architecture

- **Backend:** Node.js 22, TypeScript (strict), Fastify 5, Zod 4, `pg`. The REST API serves `/health`, `/auth/*` and the data routes under `/api` (contacts, users, teams, HR pitch, uploads, dashboard), plus a generated OpenAPI document at `/docs` outside production.
- **Database:** PostgreSQL 19, database `hrdb27`. The backend connects only as the restricted role `hrdb_app`; row-level security and column grants decide what each user can see and change. Each request runs in a transaction that carries the signed-in user's id (`app.user_id`).
- **Sign-in:** Google ID tokens for pre-registered `@svce.ac.in` users; server-side sessions (only token hashes are stored) in an HttpOnly cookie, with an Origin check and a CSRF header on every state-changing request.

Details: [`backend/README.md`](backend/README.md) (API, security model, endpoints) and [`db/README.md`](db/README.md) (migrations and their history).

## Directory structure

| Path | What it is | Status |
|---|---|---|
| `backend/` | The API: `src/`, `test/` (unit, integration, e2e), configuration | **Current** |
| `db/migrations/`, `db/rollback/` | Migrations 0001-0006 applied to hrdb27, and their rollbacks | **Current** |
| `db/CHECKSUMS.sha256` | SHA-256 of every migration and rollback file | **Current** |
| `db/plans/` | The reviewed application plan for migrations 0005 and 0006 | **Current** (record) |
| `db/evidence/baseline/` | Tracked reference copy of the approved database fingerprint and the query that reproduces it | **Current** |
| `tests/db/` | SQL verification: RLS matrices, isolation, write policies, auth functions, migration tests | **Current** |
| `scripts/db/` | Operational scripts: password-file setup, live audit, schema fingerprint | **Current** |
| `audit-output/` | Full evidence from every audit, migration and verification run (git-ignored, kept locally) | **Evidence** |
| `supabase/` | Earlier Supabase-based design (Phase 0 migrations, seed, tests). Never applied to hrdb27 | **Historical reference** |
| `database-design/` | Earlier design documents (revision 3). The live hrdb27 database is the source of truth where they differ | **Historical reference** |

## Run the backend

In `backend/`:

```powershell
npm install
```

```powershell
Copy-Item .env.example .env
```

The database password is never put in `.env`: it is read from the PostgreSQL password file, which `scripts/db/set-pgpass.ps1` writes. See `backend/README.md`, "Setup".

```powershell
npm run dev
```

`npm run build` compiles to `backend/dist/`, and `npm start` runs the compiled server.

## Tests

In `backend/`:

| Command | What it runs |
|---|---|
| `npm test` | Unit and integration tests. Integration tests read hrdb27 as `hrdb_app` and write nothing. The e2e files are skipped. |
| `npm run test:unit` | Unit tests only (no database) |
| `npm run typecheck` | Strict type check of `src/` and `test/` |

The **e2e suites** (`backend/test/e2e/`) write data, so they run only against a disposable PostgreSQL cluster built from a schema-only dump of hrdb27, never against hrdb27 itself. The steps are in `backend/README.md`, "Auth tests".

The **SQL verification scripts** in `tests/db/` are described in `db/README.md`, "Tests". Scripts that use fixtures run inside one transaction that ends in `ROLLBACK`. The 0005/0006 tests also refuse to run against hrdb27 unless explicitly opted in (`tests/db/lib/target_guard.sql`). The checks over a real `hrdb_app` login write nothing and are run in a read-only session.

## Database migrations and verification

- Migrations are applied only with explicit approval, after a backup and a rolled-back test; `db/README.md` records each one with its date, backup checksum and results.
- Check the migration files against their recorded checksums, from the repository root:

  ```bash
  sha256sum -c db/CHECKSUMS.sha256
  ```

- The database fingerprint (schema, policies, grants, functions, triggers, row counts) is produced by `scripts/db/schema_fingerprint.sql` together with `db/evidence/baseline/inventory.sql`. Compare it with `db/evidence/baseline/fingerprint-post-0005-0006.txt`; see `db/evidence/baseline/README.md`.

## Evidence

- `db/evidence/baseline/` (tracked): the approved post-0005/0006 fingerprint and the query needed to reproduce it.
- `audit-output/` (local, git-ignored): the original, complete evidence: every fingerprint, apply log, test output and transaction-safety run, referenced by `db/README.md` and `db/plans/`. Do not delete it.
- Database backups are kept outside this repository and are never committed.
