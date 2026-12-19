# Stage 8: HRDB live pilot release

**Date:** 2026-12-13. Branch `hrdb/pre-review-baseline`, HEAD `2234c9f`, plus the uncommitted work listed in section 10.

> **Update 2026-12-14 (M-1 and Q-15).** Two decisions were **approved for implementation** on 2026-12-14 and are
> **implemented**, verified on disposable clusters only:
> - **M-1** (decision Q-60, HR pitch writes Admin-only): migration **0012** `20261214_0012_hr_pitch_admin_writes.sql`.
> - **Q-15** option (a) (deactivating a contact owner is refused; handover with "deactivate" is the way): backend and
>   frontend changes, and migration **0013** `20261214_0013_deactivation_requires_handover.sql`.
>
> Both migrations and their rollbacks are **pinned** in `db/CHECKSUMS.sha256`. **Implementation approval is not
> application approval:** neither is applied to live, to `hrdb_local_test` (5491, which stays at 0011) or to any kept
> database. What changes in this plan:
> - **G1** now applies **0007 → 0013** (seven files, in order); `deploy/sql/verify_release.sql` requires 0013 (32 checks),
>   so a database stopped at 0011 fails verification by design. `deploy/README.md` step 6 and
>   `deploy/rehearsal/linux_rehearsal.sh` (part D) are updated to match. Applying 0012 and 0013 is part of the G1 approval.
> - **G6** still covers only 0007–0011 (0012 and 0013 are already pinned). G6 has not been approved.
> - **G7 (Q-15)** is decided and implemented; what remains is applying 0013 under G1. The pilot rule "Admins always
>   use handover" is now enforced by the application (and by the database once 0013 is applied).
> - The release rehearsal (`tests/db/stage8/run_release_rehearsal.sh`) covers 0012/0013 (48/48 on Windows); it must
>   still be repeated on the Linux server before G1 (R4).
>
> Sections below are kept as the 2026-12-13 record unless marked "Update 2026-12-14". See
> `db/plans/20261214_m1_q15_proposal.md` (section 4) and `db/plans/20261214_pre_release_review.md`.

> **Update 2026-12-14 (full Ubuntu 24.04 rehearsal).** `deploy/rehearsal/linux_rehearsal.sh` was run, unchanged
> apart from the fixes below, in a **disposable Docker container**: Ubuntu **24.04.5 LTS**, PostgreSQL **19.0**
> (PGDG `19.0-2.pgdg24.04+1`, a stable release), Node v22.24.0, Caddy v2.11.9. The container used Docker's bridge
> network with no published ports, no mounts and no privileges, received a `git archive` of the committed tree
> (no drafts, no `.env`) and the verified schema-only backup (0 rows). Ports 5432, 5433 and 5491 were never contacted
> and no kept database was used.
> - **Final result: 45/45, exit 0** (run 3). Nested release rehearsal (A1) **48/48**; release verification (D12)
>   **32/32** at release level 0013; backup verification (A2 and B5) **VERIFY|OK**; checksums (D4) **16/16**.
> - **Runs:** 1 = 40/45; 2 = 44/45; 3 = 45/45. Each failure was diagnosed and fixed with approval, never bypassed:
>   - A1, A2, B5 (run 1): `tests/db/lib/throwaway_cluster.sh` did not set `unix_socket_directories`, so an
>     unprivileged user could not start a throwaway cluster on Linux (lock file in `/var/run/postgresql`). Fixed:
>     on Linux only, the socket goes in the private `$WORK`.
>   - H3 (run 1): in `deploy/Caddyfile`, `header @index` matched the request path before `try_files`, so deep links
>     lacked `Cache-Control: no-cache`. Fixed: everything except `/assets/*` gets `no-cache`.
>   - P1 (run 1): a false positive. The check matched the word "password" in the template's comments. Fixed and
>     made stricter: settings must not mention a password, and no real password may appear anywhere in the file.
>   - A2 (run 2): `scripts/db/schema_fingerprint.sql` ordered four text sort keys (constraints, triggers, functions,
>     column grants) by the database collation, so the hashes differed between Windows (`English_India.1252`) and
>     Linux (`en_IN.UTF-8`): `pgp_pub_decrypt(...)` sorts differently from `pgp_pub_decrypt_bytea(...)`. The 48
>     functions were identical. Fixed with `COLLATE "C"` on exactly those four keys; `data_digest.sql` and
>     `inventory.sql` were already locale-independent and are unchanged. No allowed difference was added.
> - **Recorded fingerprints unchanged:** on a Windows throwaway, the fixed script's output is byte-identical to the
>   committed script's, both at 0006 (the backup as restored) and at 0013. The backup's `.expect` file and
>   `db/evidence/baseline/fingerprint-post-0005-0006.txt` were not regenerated and remain valid.
> - **Windows regression after the fixes:** `verify_backup.sh` on the approved backup `VERIFY|OK`; release
>   rehearsal 48/48 (both exit 0).
> - **Not covered:** **S5** (systemd unit hardening) was **NOT run**, because a container has no systemd
>   (`--no-systemd`); it must be run on a real VM or the server. The four fixes are **uncommitted**.
> - **Still separately gated or outstanding:** G0, G1 (now 0007–0013), G2 (seed), G3, G4 (push), G5, G6 (pin
>   0007–0011); browser UI checks; real roster validation; Stage 8 itself. Repeat the rehearsal on the provisioned
>   server, with systemd, before G1 (R4).

> **Update 2026-12-19 (R4 closed).** The rehearsal passed **47/47 with systemd**, S5 included, on a disposable Azure
> VM: Ubuntu 24.04.5, PostgreSQL 19.0, release `e97ad1d`. It ran there before the production VM, which will be
> built fresh, so the rehearsal leaves nothing on it. The first run exposed a Caddy log-ownership fault, now fixed.
> See `db/plans/20261219_azure_systemd_rehearsal.md`. G0, G1, G2 and G3 are unchanged and still gated.

## Verdict: **NOT READY**

Nothing is deployed, and live `hrdb27` is unchanged at migration 0006 with no users. The release has been **prepared and rehearsed**; every remaining step is behind an approval gate (section 9), and some steps need decisions or resources that only the owner can provide:

- a server or hosting account;
- a domain;
- the production Google OAuth client;
- an off-host backup location;
- a decision on Q-15. *(Update 2026-12-14: decided and implemented; migration 0013 awaits G1.)*

No step that needed approval was taken.

| Section | Contents |
|---|---|
| 1 | Release checklist and blockers |
| 2 | Live database: identity, state, backup |
| 3 | Migration order (verified, not guessed) |
| 4 | Roles and runtime privileges |
| 5 | Release rehearsal (throwaway, from the live backup) |
| 6 | Test results on the current tree |
| 7 | Hosting recommendation and production configuration |
| 8 | Code and file changes in Stage 8 |
| 9 | Approval gates |
| 10 | Git status |
| 11 | Remaining risks and known limitations |
| 12 | ED readiness |

---

## 1. Release checklist and blockers

| # | Item | State |
|---|---|---|
| C1 | Live database identified (host, port, system id, version) | **DONE** (read-only) |
| C2 | Verified backup of live | **DONE**: `VERIFY\|OK`, restore tested on a throwaway |
| C3 | Backup copied **off the database host** | **OPEN, needs decision (G0)**: the backup and the database are both on this laptop |
| C4 | Migration state and checksums recorded | **DONE** (section 3) |
| C5 | Safe migration order determined from the migrations' own checks | **DONE and rehearsed** |
| C6 | `hrdb_login` provisioning procedure | **DONE**: `deploy/sql/provision_hrdb_login.sql`, rehearsed |
| C7 | Runtime privileges verified | **DONE on the rehearsal** (`deploy/sql/verify_release.sql`, 27/27) |
| C8 | Backups of a 0011 database restore | **FIXED in Stage 8**: they failed before (section 5) |
| C9 | 0007–0011 checksums pinned in `db/CHECKSUMS.sha256` | **OPEN, needs approval (G6)**: only 0001–0006 are pinned |
| C10 | Hosting chosen and provisioned | **OPEN, needs decision and account (G5)** |
| C11 | Production Google OAuth client and origin | **OPEN, owner's action** |
| C12 | Migrations, roles and seed applied to the production database | **OPEN, gates G1 and G2** |
| C13 | First Admin sign-ins | **OPEN, gate G3** |
| C14 | Code pushed or delivered to the server | **OPEN, gate G4** (nothing committed yet) |
| C15 | Public deployment | **OPEN, gate G5** |
| C16 | Pilot tests 1–12 with synthetic data | **NOT RUN**: needs the deployed site (`docs/pilot/PILOT_TEST_PLAN.md`) |
| C17 | Q-15 (deactivating an owner of contacts) | **BLOCKED BY PRODUCT DECISION (G7)**. *Update 2026-12-14: decided (option a) and implemented; migration 0013 pinned, not applied (G1).* |
| C18 | ED guide, template instructions, feedback procedure | **DONE**: `docs/pilot/ED_PILOT_GUIDE.md` |

**Blockers to the pilot**, in order:

1. Hosting, domain and OAuth client (C10, C11).
2. Approved live writes (C12).
3. Admin sign-ins (C13).
4. The synthetic pilot tests (C16).

C3 (off-host backup) and C9 (checksum pins) must be closed before the live writes. Q-15 does not block the pilot if Admins follow the handover-only rule (section 11), but it remains open.

## 2. Live database (read-only checks, 2026-12-13)

| Item | Value |
|---|---|
| Server | `localhost:5433`, PostgreSQL **19.0**, data directory `C:/Program Files/PostgreSQL/19/data`, system identifier `7716962089085607476`, not in recovery |
| Database | `hrdb27`, collation `English_India.1252`, extensions plpgsql 1.0 and pgcrypto 1.4 |
| Network | `ssl=off`, `listen_addresses='*'`, but `pg_hba` accepts only local and 127.0.0.1/::1 (scram-sha-256); no remote access |
| Migrations | 0001–0006 applied; **0007, 0008, 0009, 0010 and 0011 absent** |
| Roles | `postgres` (superuser) and `hrdb_app` (login, plain). **No `hrdb_login`, no `hrdb_seed`.** |
| Rows | users, teams, contacts, uploads, status_history, hr_pitch and sessions: **all 0** |
| Other connections | none during the checks |

**Backup** (pg_dump `-Fc` as postgres in a read-only session: the documented Step 3 of `db/plans/20261212_initial_user_seed.md`):

| Item | Value |
|---|---|
| File | `C:/Users/Raghav/hrdb27-backups/hrdb27-pre-stage8-20261213-184330.dump`, 71,353 bytes |
| SHA-256 | `13156216dba0c38ebd5600dd7d7b0088377ec2b5fb9e1548dd7a487105eddcde`, with the `.sha256` and `.expect` files beside it |
| Restore test | `scripts/db/verify_backup.sh`: `VERIFY\|OK`. Restored into a throwaway on port 5497; schema fingerprint, inventory and data digest match. The only differences were the allowed `[constraints roles]` categories. |
| Off-host | **No.** It is on the same laptop as the database (gate G0). |

The older backup `hrdb27-pre-0005-0006-20261211-143940.dump` is untouched.

## 3. Migration order, verified

**How the order was established.** Each migration checks for its predecessor and refuses otherwise. The rehearsal (section 5) tried every migration **before** its predecessor, inside a rolled-back transaction. Each one refused and changed nothing (schema dump identical).

**The only valid order from live's state:**

1. `deploy/sql/provision_hrdb_login.sql`. This may run any time before 0011; 0011 itself refuses without `hrdb_login`.
2. 0007, then 0008, then 0009, then 0010, then 0011.

Each step runs as `postgres` with `psql -X --single-transaction -v ON_ERROR_STOP=1 -f <file>`.

**Re-applying 0011 is refused** ("applied already").

**The seed comes after 0011.** The Stage 8 seed rehearsal at 0011 passed every seed check (section 6). The seed runs as the temporary role `hrdb_seed`, never as `postgres`, following `db/seed/README.md`.

**Rollback** is the reverse order with the files in `db/rollback/`. Each rollback refuses while a later migration is applied. The 0011 rollback was rehearsed: it runs, then 0011 re-applies and verification passes again.

**Checksums (SHA-256):**

| File | SHA-256 | Pinned? |
|---|---|---|
| 0005 migration | `b385a216…7d12` | yes |
| 0006 migration | `6e7bec70…217c` | yes |
| 0007 `20261212_0007_two_active_admins.sql` | `f3e5f6a572e9aec108ab5a0f4334667f9811762d72e433759527ffa8e5e64e08` | **no** |
| 0008 `20261213_0008_contact_integrity.sql` | `c78543f3eed3f66cd28fbc3a7822bc8088b7361667620fd2528f259d73b86513` | **no** |
| 0009 `20261213_0009_audit_and_contact_lifecycle.sql` | `c9764b80eb7798cb92125e08b56d83f88c12f0be40ce3a23de0ca353141e3c88` | **no** |
| 0010 `20261213_0010_concurrency_and_ownership_guards.sql` | `e77b2882965482649bea2f280e3f2ab02d321e40e1e2a6c65e16ff37b190224c` | **no** |
| 0011 `20261213_0011_identity_and_integrity_hardening.sql` | `996459fb4af9cf775898a25a77ced3f1a0d7ae60d02828ca5d33ac1c49d219e4` | **no** |
| Rollback 0007 | `3b1488fb…11b9` | **no** |
| Rollback 0008 | `caac99d4…0498` | **no** |
| Rollback 0009 | `5371f3bd…72e7` | **no** |
| Rollback 0010 | `a0cc06d2…626f` | **no** |
| Rollback 0011 | `533a2550…eb5c1` | **no** |
| `deploy/sql/provision_hrdb_login.sql` | `998e2299…f9ac` | new |
| `deploy/sql/verify_release.sql` | `91853f89…b754` | new |

`sha256sum -c db/CHECKSUMS.sha256`: 12/12 OK (0001–0006 and their rollbacks). The 0007–0011 bodies are unchanged since Stage 7: the 0011 hash matches the Stage 7 report.

## 4. Roles and runtime privileges

| Role | Created by | Attributes | Privileges (after 0011) | Used by |
|---|---|---|---|---|
| `postgres` | the installer | superuser | everything | migrations and provisioning only, each behind a gate. **Never the app or the seed.** |
| `hrdb_app` | exists on live | LOGIN, plain, no memberships | table privileges under RLS; `hrdb_auth.begin_request`; **not** `login_google`, `identity_mac` or `identity_key` | the backend's main pool |
| `hrdb_login` | `provision_hrdb_login.sql` (gate G1) | LOGIN, plain, NOINHERIT, CONNECTION LIMIT 5, no password until `\password` | only USAGE on `hrdb_auth`, EXECUTE on `login_google` and `record_sign_in_denied`; no table access | the backend's sign-in pool (`LOGIN_DATABASE_URL`) |
| `hrdb_seed` | `db/seed/provision_seed_role.sql` (gate G2) | temporary | seed only | removed by `remove_seed_role.sql` after the seed |

**Verification.** `deploy/sql/verify_release.sql` is read-only and safe on live. It checks the following, and prints only counts and PASS/FAIL, no personal data:

- migration level, and the role set (exactly `hrdb_app`, `hrdb_login` and `postgres`);
- role attributes and memberships;
- each security-relevant privilege above;
- RLS on every table;
- that every SECURITY DEFINER function is owned by postgres and pins its search_path;
- the exact 0011 policy fingerprint (`73185b7d4044e0ad8fa931fb4b079934`);
- the identity key, the 0011 triggers, and that no trigger is disabled.

With `-v expect_seed=on` it adds the user-structure checks: 6 teams, 2/6/84 active admins, EDs and members, 1 ED and 14 members per team, admins without a team, and svce.ac.in emails.

## 5. Release rehearsal

`tests/db/stage8/run_release_rehearsal.sh` (new) restores **the verified live backup** into a throwaway cluster. It refuses port 5433 and live's system identifier. It then runs the live sequence with the same files and options. **Result: 27 passed, 0 failed**, 2026-12-13 19:05–19:07.

| Group | Checks |
|---|---|
| R | The restored copy is live's state: 0005 and 0006 applied, 0007–0011 absent, empty |
| P | Provisioning creates a plain role with no password and no privileges, changes no database object, and refuses to run twice |
| O | Every migration refuses to run before its predecessor and changes nothing; 0011 refuses before 0010 and `hrdb_login` |
| A | 0007, 0008, 0009, 0010 and 0011 apply in order; re-applying 0011 is refused |
| V | `verify_release.sql` 27/27 OK. With `expect_seed=on` it correctly fails before the seed. Over a real `hrdb_app` login a hand-set `app.user_id` gives no identity. Over a real `hrdb_login` login no table is readable. |
| B | A backup of the released (0011) database passes `verify_backup.sh`, restore included |
| S | The **production build** of the backend (`NODE_ENV=production`, both pools, no `.env`) starts against the released database: role checks pass, `/health/ready` is 200, an unauthenticated API call is 401 with `Cache-Control: no-store`, sign-in is configured (a bad Google token is refused as such), and a cross-origin POST is 403 |
| K | The 0011 rollback runs; 0011 re-applies; verification passes again |

**Defect found and fixed: backups of a 0011 database did not restore.**

- **Cause:** `pg_dump` does not include roles. A 0011 database grants to `hrdb_login`, so `pg_restore` fails with `role "hrdb_login" does not exist`. Reproduced: the seed rehearsal's B1 failed, and the reproduction's `restore.log` showed exactly that error.
- **Fix:** `scripts/db/verify_backup.sh` now creates `hrdb_login` (NOLOGIN, as it already did for `hrdb_app`) when the archive's schema grants to it. Rehearsal check B1 passes.
- **Operational rule** (in `deploy/README.md`): before restoring any backup taken at 0011, create `hrdb_app` and `hrdb_login` on the target.

## 6. Test results on the current tree

| Suite | Result | Notes |
|---|---|---|
| Backend unit (`vitest`) | **607/607** | 26 files, including the new `stage8.test.ts` (6) |
| Backend `tsc --noEmit` | clean | |
| Frontend `node --test` | **141/141** | |
| Frontend `npm run build` | OK | chunk-size warning only |
| Stage 7 DB runner (`tests/db/stage7/run_stage7_test.sh`) | **90/90** (run alone) | In a first run alongside other suites, O5 (a lock-timing race test) failed once. Rerun alone it passed. It is a timing flake under load, as seen in Stage 6, and is **not hidden**: it may fail again under heavy parallel load. |
| Release rehearsal (section 5) | **27/27** | |
| Seed rehearsal at 0011 (`s8` copy of `tests/db/seed/run_seed_rehearsal.sh` with 0011 and `hrdb_login`) | 192 passed, 5 failed | **All seed checks passed.** S1 failed because the 0007-era schema fingerprint differs at 0011 (expected). A2–A4 failed because the RLS checks set `app.user_id` by hand, which 0011 refuses by design; RLS at 0011 is covered by e2e and stage7 T. B1 was the backup restore defect, fixed above. The committed seed rehearsal itself still targets 0007 and has not been updated. |
| Backend e2e at 0011 | **327/330** (2026-12-13 19:12, after the Stage 8 changes) | Q-51: 3 admin-replacement tests use contact owners and are now refused with 409, as both replacement attempts show (`expected [409, 409] to equal [200, 409]`); the third test fails because the refused replacement wrote no audit event. These are the same 3 tests as in Stage 7. EXPECTED DIFFERENCE, deliberately not edited. |
| Backend integration at 0010, 0009, 0008 | 73/73 each (Stage 8 morning run) | |
| Backend integration at 0011 | 14 failures | **Expected.** The suite sets `app.user_id` directly and pins the pre-0011 policy text; it does not support 0011. e2e covers 0011. |
| Pilot tests 1–12 on a deployed site | **NOT RUN** | needs deployment |
| Linux locale (`en_IN.UTF-8` / `C.UTF-8`) | **NOT VERIFIED** | Every test ran on Windows (`English_India.1252`). The rehearsal must be repeated on the server before the live writes (gate G1 verification). *Update 2026-12-14: verified in a disposable Ubuntu 24.04 container at `en_IN.UTF-8` (45/45; see the update at the top). The run on the actual server, with systemd (S5), remains.* *Update 2026-12-19: verified with systemd on a disposable Azure VM at `en_IN.UTF-8`, 47/47.* |

## 7. Hosting recommendation and production configuration

**Recommendation:** one small Linux VM, as detailed in `deploy/README.md`.

| Part | Choice |
|---|---|
| OS | Ubuntu 24.04 |
| Database | PostgreSQL 19 from PGDG, on 127.0.0.1 only |
| Backend | Node 22 under systemd (`deploy/hrdb-backend.service`) as an unprivileged user |
| Web server | Caddy (`deploy/Caddyfile`): automatic HTTPS, serves `frontend/dist`, proxies `/api` and `/auth` to 127.0.0.1:3000 |
| Backups | nightly (`deploy/hrdb-backup.*`), plus a daily off-host copy |

It runs the same stack that was tested (PostgreSQL 19, a real `postgres` superuser, a loopback database) and is always on. Expected cost is about US$6–8 a month.

**Why not the alternatives** (checked 2026-12-13; prices from third-party sources, so confirm when ordering):

- **PostgreSQL 19:** GA on 2026-11-19 ([postgresql.org](https://www.postgresql.org/about/news/postgresql-19-released-3449/)). Managed offerings checked are not on 19: Railway's Postgres template image goes up to 18 ([railwayapp-templates/postgres-ssl](https://github.com/railwayapp-templates/postgres-ssl)), and an official `postgres:19` Docker tag was not confirmed ([Docker Hub](https://hub.docker.com/_/postgres/tags)).
- **No real superuser on managed providers.** Migration 0011 refuses unless run by `postgres`, the post-checks require postgres ownership, the 0009 rollback uses a server-side `COPY` to file, and seed provisioning checks `pg_hba`.
- **Render free tier:** web services spin down after 15 minutes idle, and free Postgres expires after 30 days ([gregale.dev](https://gregale.dev/articles/does-render-free-tier-sleep), [justinmckelvey.com](https://justinmckelvey.com/blog/is-render-free)).
- **Vercel** rewrites can proxy `/api` to an external backend ([docs](https://vercel.com/docs/routing/rewrites)). It is usable for the frontend, but passing `Set-Cookie` through the rewrite is **not verified**, and it adds a second provider. It is not recommended for the pilot.
- **PGDG packages:** the repository supports Ubuntu 24.04 ([postgresql.org](https://www.postgresql.org/download/linux/ubuntu/)). Only 19 *beta* packages were found in search, so a stable `postgresql-19` package **must be confirmed** before provisioning. Do not pilot on a beta. *Update 2026-12-14: PGDG offers stable `postgresql-19` `19.0-2.pgdg24.04+1` for Ubuntu 24.04 (rehearsal check I2).*
- **Hetzner** CX23 is about €5.49–5.99 a month after the June 2026 price change ([bitdoze](https://www.bitdoze.com/hetzner-cloud-cost-optimized-plans/)), with EU locations. An Indian region (for example DigitalOcean BLR1) has lower latency; its price is **not verified**.

**The laptop is not a host.** It sleeps, and it has no public address that should be used.

**Production configuration (no secrets in Git; templates in `deploy/`):**

| Setting | Value | Where |
|---|---|---|
| `NODE_ENV` | `production` (forces secure cookies, requires https origins and a client id) | `/etc/hrdb/backend.env` |
| `DATABASE_URL` / `LOGIN_DATABASE_URL` | `postgresql://hrdb_app@127.0.0.1:5432/hrdb27` and `…hrdb_login@…`, **no passwords** | same |
| Passwords | `/etc/hrdb/pgpass` (0600) via `PGPASSFILE`; the backend refuses `PGPASSWORD` and URL passwords | server only |
| `GOOGLE_CLIENT_ID` / `VITE_GOOGLE_CLIENT_ID` | the production web client id (public) | backend env; frontend `.env.production.local` (git-ignored) |
| Google Cloud | Authorized JavaScript origin `https://<domain>`; **no redirect URI** (GIS popup); user type Internal (svce.ac.in) | owner's Google Cloud console |
| `ALLOWED_ORIGINS` | `https://<domain>` (CSRF origin check) | backend env |
| Cookies | `__Host-` prefix, Secure, HttpOnly, SameSite=Strict (forced in production) | code |
| CSRF | `X-CSRF-Token` header plus the Origin allowlist | code |
| CORS | none needed (same origin) | — |
| Database TLS | `DB_SSL_MODE` (new): loopback defaults to `disable`; a remote database must use `verify-full` in production | code and env |
| Pooling | `DB_POOL_MAX=10` (app); the sign-in pool is small; `hrdb_login` has a connection limit of 5 | env, role |
| Health | `GET /health`, `GET /health/ready` on 127.0.0.1:3000; **not** exposed through Caddy | code, Caddyfile |
| Frontend API URL | none: relative `/api` and `/auth` on the same origin | code |
| Headers | HSTS, nosniff, frame DENY, Referrer-Policy; CSP **report-only** at first (Google Identity Services and Google Fonts) | Caddyfile |
| API caching | `Cache-Control: no-store` on every `/api` and `/auth` response (new) | code |

## 8. Code and file changes in Stage 8

None of these changes a business rule, RLS, authorization or validation.

| File | Change |
|---|---|
| `backend/src/config/env.ts` | `DB_SSL_MODE` and `DB_SSL_ROOT_CERT`; `isLoopbackHost()`; production refuses a remote database without `verify-full` |
| `backend/src/db/pool.ts` | `sslOptions()`, applied to both pools |
| `backend/src/app.ts` | `Cache-Control: no-store` on `/api` and `/auth` responses that set none |
| `backend/test/unit/stage8.test.ts` | new, 6 tests |
| `backend/.env.example`, `backend/README.md` | document the above |
| `scripts/db/verify_backup.sh` | creates `hrdb_login` when the archive grants to it (section 5) |
| `tests/db/stage8/run_release_rehearsal.sh` | new: the release rehearsal |
| `deploy/` | new: `README.md` (runbook), `Caddyfile`, `hrdb-backend.service`, `backend.env.production.example`, `frontend.env.production.example`, `hrdb-backup.sh/.service/.timer`, `sql/provision_hrdb_login.sql`, `sql/verify_release.sql` |
| `docs/pilot/` | new: `ED_PILOT_GUIDE.md`, `PILOT_TEST_PLAN.md`, `synthetic_contacts_valid.csv` (50 rows), `synthetic_contacts_mixed.csv` (11 rows; checked with the real import parser). All names are "Test HR nn", phones `90000 00nnn`, emails `@example.org`. |

## 9. Approval gates

**Nothing below has been done.** Each gate needs an explicit "yes" for that gate. G1 and G2 are on the **production database**: the chosen server's `hrdb27` (rebuilt from the verified backup), or, if you decide to keep the laptop database as the release target, the live `hrdb27` on port 5433. That choice is part of G5.

### G0: off-host copy of the backup

| Field | Detail |
|---|---|
| Operation | Copy `hrdb27-pre-stage8-20261213-184330.dump` and its `.sha256`/`.expect` files to a location **you** choose (not OneDrive's synced Desktop folder, not this laptop) |
| Impact | none on the database. The file holds the schema only (0 rows), no personal data. |
| Recovery | n/a |
| Verification | `sha256sum -c` at the destination |

### G5: hosting, domain, server build, public deployment

| Field | Detail |
|---|---|
| Operation | Choose the provider and region, create the VM (your account and payment), point DNS, then steps 1 and 12 of `deploy/README.md`: install PostgreSQL 19 (stable), Node 22 and Caddy; `npm ci` and build; install the units; `systemctl enable --now hrdb-backend caddy` |
| Files | `deploy/*` |
| Impact | the site becomes reachable on the internet. Sign-in is limited to approved svce.ac.in accounts. |
| Recovery | `systemctl stop hrdb-backend caddy`; DNS removal |
| Verification | `/health/ready` 200 on the host; `https://<domain>` loads; TLS certificate valid; response headers as in section 7 |

### G1: production database writes: roles, migrations

| Field | Detail |
|---|---|
| Operation | As `postgres` on the target: create the `hrdb27` database and `hrdb_app` (server only), and restore the verified backup (server only). Run `deploy/sql/provision_hrdb_login.sql`, then `\password hrdb_login` interactively. Then 0007 → 0008 → 0009 → 0010 → 0011, each `psql -X --single-transaction -v ON_ERROR_STOP=1 -f`. *Update 2026-12-14: then 0012 → 0013 the same way (`deploy/README.md` step 6); this approval covers applying them.* |
| Files | the migration files with the hashes in section 3 |
| Before | first **repeat the release rehearsal on the server** (Linux locale, section 6), then take and verify a fresh backup |
| Impact | schema only. The database holds 0 rows. The backend must be restarted with `LOGIN_DATABASE_URL` after 0011. |
| Recovery | a failed file rolls itself back. Applied files roll back in reverse order with `db/rollback/` (rehearsed for 0011). With 0 rows, drop and rebuild from the backup. |
| Verification | each post-check NOTICE; then `verify_release.sql -v expect_seed=off` gives `RELEASE\|VERDICT\|OK` (27/27; *update 2026-12-14: 32/32 at release level 0013*) |
| Also | **G6**: pin the 0007–0011 and rollback hashes (section 3) in `db/CHECKSUMS.sha256`, needed *before* G1 so that what is applied is what was reviewed |

### G2: the real seed

| Field | Detail |
|---|---|
| Operation | `db/seed/README.md` steps 7–12: provision `hrdb_seed`; dry run, then live run of `run_seed.py` **as `hrdb_seed`** with your private inputs (outside the repository, not read or changed by me); `remove_seed_role.sql` |
| Impact | inserts 6 teams and 92 users (2 admins, 6 EDs, 84 members). No contacts. |
| Recovery | `db/seed/recover_initial_seed.sql` (path A), or restore the backup taken after G1 |
| Verification | `verify_release.sql -v expect_seed=on`: exactly 6 teams, 6 active EDs (one per team), 84 active members (14 per team), 2 active admins, 92 users, all @svce.ac.in. Then a fresh backup, copied off-host. |

### G3: first real Google sign-in of each Admin

| Field | Detail |
|---|---|
| Operation | Each Admin, personally and on their own device, opens the site and signs in. I do not enter credentials or choose accounts. |
| Impact | links each Admin's Google account to their seeded row (`user.linked` audit entry) |
| Recovery | an Admin can be unlinked by the documented admin email change (C9 in `backend/README.md`) |
| Verification | each lands on the Admin dashboard; the audit log shows two `user.linked` entries; a non-approved account gets "Access not granted" |

### G4: push or deliver the code

| Field | Detail |
|---|---|
| Operation | Commit the current work (section 10) on a branch, then either push to `origin` (github.com/ryzenraghav/hrdb27) or copy a `git archive` of that commit to the server |
| Impact | publishes the code to the remote. No secrets are tracked: `.env` files are ignored, and the templates contain placeholders only. |
| Recovery | revert commits; a pushed branch can be deleted |
| Verification | the commit hash on the server matches |

### G7: Q-15

| Field | Detail |
|---|---|
| Operation | Decide the Q-15 option. The Stage 7 recommendation is (a): refuse plain deactivation of an owner with 409, so Admins use handover-with-deactivation. *Update 2026-12-14: option (a) approved for implementation and implemented (migration 0013, pinned). Applying 0013 is part of G1, not this gate.* |
| Impact | (a) changes backend behaviour and several e2e tests. Until decided, the pilot rule is "Admins always use handover". |
| Recovery | n/a |
| Verification | e2e plus pilot test 8 |

**Not a gate, but required before real data:** pilot tests 1–12 with the synthetic files, all PASS. Test 12, Admin replacement, needs a replacement account that you name. No people are invented.

## 10. Git status

- Branch `hrdb/pre-review-baseline`, HEAD `2234c9f`, **nothing committed in Stages 3–8**.
- 64 modified tracked files and 40 untracked entries (including `deploy/`, `docs/`, migrations 0008–0011, rollbacks, plans, and the new backend services and tests).
- **Nothing was reset, stashed, discarded or pushed.**
- No secrets, dumps or real data are in the working tree's new files. The backups are outside the repository in `C:/Users/Raghav/hrdb27-backups/`.

## 11. Remaining risks and known limitations

| # | Risk | Mitigation or state |
|---|---|---|
| R1 | Not deployed; no real sign-in or pilot test has run | gates G0–G5 |
| R2 | Q-15 undecided: plain deactivation leaves contacts with an inactive owner | pilot rule: handover only; restore to an inactive owner is refused (HRD09). *Update 2026-12-14: decided; the backend refuses it now, the database once 0013 is applied (G1).* |
| R3 | Whoever holds **both** database logins (`hrdb_app` and `hrdb_login`) can mint sessions | both passwords live only in the server's 0600 pgpass. Closing it fully needs Google token verification inside the database (Stage 7 residual). |
| R4 | Only Windows (`English_India.1252`) was tested | repeat the rehearsal on the Linux server before G1. *Update 2026-12-14: passed 45/45 in a disposable Ubuntu 24.04 container; S5 (systemd) and the run on the server remain.* *Update 2026-12-19: passed 47/47 with systemd on a disposable Azure VM (`20261219_azure_systemd_rehearsal.md`). Closed.* |
| R5 | Single server: database, app and backups on one machine | daily off-host copy and a weekly restore test (`deploy/README.md` section 5) |
| R6 | CSP is report-only at first | enforce it after the sign-in is checked in a browser |
| R7 | The O5 race test is timing-sensitive under load | passes alone (90/90) |
| R8 | No screen to restore a deleted contact to a new owner (API only) | documented in the ED guide |
| R9 | Dropdown values (interview mode, transport) not confirmed by the HR team | ED guide asks for feedback |
| R10 | The committed seed rehearsal and integration suite target pre-0011 behaviour | the Stage 8 seed-at-0011 rehearsal and e2e cover 0011; updating them is follow-up work |
| R11 | Export files contain personal data on EDs' devices | ED guide handling rules |
| R12 | A PostgreSQL 19 stable package must exist for the server OS | checked at G5; do not use beta |

## 12. Is ED access genuinely ready?

**No.** The application, database migrations, provisioning, verification, backup and restore procedure, deployment configuration and ED material are prepared, and rehearsed where they can be without a server. But:

- there is no deployed site or production database;
- no real Google sign-in has happened;
- none of the 12 pilot workflows has been run against a deployment.

The EDs should receive `docs/pilot/ED_PILOT_GUIDE.md` only after gates G0–G5 are done and every row of `docs/pilot/PILOT_TEST_PLAN.md` is PASS with synthetic data.
