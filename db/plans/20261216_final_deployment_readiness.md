# HRDB final deployment readiness (16 Dec 2026)

**Branch:** `hrdb/pre-review-baseline`. Starting point: `4002211`, the same as origin. Every result below comes from
**disposable** clusters and containers with **synthetic** data.

**Safety, during this work:**
- Ports 5432, 5433 and 5491 were never contacted, and no kept database, `.env` file or credential was read or changed.
- Nothing was pushed or deployed.

> **Update 2026-12-19 (Azure, systemd).** `deploy/rehearsal/linux_rehearsal.sh` passed **47/47 with systemd**
> (S5 included) on a disposable Azure for Students VM, release `e97ad1d`. The first run failed H1–H10, except H6.
> The rehearsal had validated the Caddyfile as root, and Caddy then could not open its log. The fix is committed
> locally. Blocker 7's rehearsal part is closed. Blockers 1 and 2 are met: a VM and the name
> `hrdb-pilot.indiasouthcentral.cloudapp.azure.com` exist, but the production VM is not built yet. Full record:
> `db/plans/20261219_azure_systemd_rehearsal.md`.

## Verdict: **READY AFTER EXTERNAL CONFIGURATION**

**What is ready.** The code, the migrations, the deployment tooling and the runbooks pass every test that can run
without the production accounts:
- the full release sequence on Windows and on Ubuntu 24.04;
- 383 end-to-end API tests at release level 0013;
- a 37-step deployment rehearsal: fresh database → seed → production build → workflows → backup → restore on a
  new cluster → restart.

**What is not.** The remaining items all need resources or approvals that only the owner has. They are listed in
section 8.

## 1. Baseline (before any change)

| Item | Previous record | Found 16 Dec |
|---|---|---|
| Git | 5 commits ahead of origin (14 Dec) | **0 ahead**: pushed to origin at `4002211` on 15 Dec (G4). Only the untracked `db/plans/proposals/` (kept as approved). |
| Migrations | 8 verified (earlier phase) | **13** (0001–0013) and 13 rollbacks. `sha256sum -c db/CHECKSUMS.sha256`: **26/26 OK**. 0007–0011 were pinned at G6. |
| Live `hrdb27` (laptop :5433) | 0006, empty, no `hrdb_login` | **Not contacted.** By the record it is unchanged: G1 has not been approved. |
| Backend unit | 607/607 | **628/628** |
| Frontend | 141/141 | **158/158**; 162/162 after the fixes |
| E2E | 327/330 (3 Q-51 differences) | **383 passed, 1 skipped, 0 failed**. The skip is a pre-0013 test that is skipped by design at 0013. |
| Stage 8 rehearsal | 27/27 → 48/48 | **48/48** |
| Seed rehearsal | 192 + 5 known differences | **197/197** at 0007 and **202/202** at 0013 |
| Linux rehearsal | not done → 45/45 (14 Dec) | **46/46**, adding new check B6 |
| Dependencies | — | `npm audit`: **0 vulnerabilities** in the backend and the frontend, production and development |

## 2. What was fixed or added on 16 Dec

| Area | Change | Verified by |
|---|---|---|
| **BV-01.** After a stale transfer, the dialog refreshed without explanation. | `TransferDialog.tsx`: the refreshed preview keeps the reason ("…Nothing was transferred… check the refreshed list, then confirm again"). | Browser: a stale handover was refused with the message shown, then confirmed. Rehearsal E2. |
| **BV-03.** The deactivate text was out of date since Q-15. | `Users.tsx`: the dialog now says that an owner of contacts, deleted ones included, cannot be deactivated there, and to use Hand over with "Also deactivate". | Browser |
| **BV-04.** The Q-15 refusal toast was hidden under the handover dialog. | `Users.tsx`: the refusal is shown **inside** the handover dialog. `Toast.tsx`: the toast list is a manual popover, so it joins the top layer above `<dialog>`. Error toasts stay 6–12 s (`lib/toastDuration.ts` and a test). Every toast has a Dismiss button. | Browser: `:popover-open` is true while a toast shows. Unit test 4/4. |
| **BV-05.** Restoring a contact whose owner is inactive offered no owner picker. | `DeletedContacts.tsx`: on `409 restore_owner_inactive` the dialog lists the active members and EDs and restores to the one chosen. The backend has supported `ownerId` since Stage 7. | Browser: restored to a new owner. |
| **Off-host backup pull could not work.** `offsite/` was `postgres`-only (0700), so no pull account could read it. | `hrdb-backup.sh` gains an opt-in `hrdbpull` group: the encrypted copies become `0640` in a `0750` folder; the parent folder is `0710` and cannot be listed; plain dumps stay `0600`. `sshd_hrdb.conf` limits `hrdbpull` to read-only SFTP. | Linux rehearsal **B6** (new). B2 is unchanged and still passes. |
| **Hosting.** The owner requires free hosting with no credit card. | `deploy/HOSTING.md`: options compared; recommendation **Azure for Students**, with VM settings, the `cloudapp.azure.com` name (no domain needed), Google OAuth and backups. | Research (section 7) |
| **Checklists** | `deploy/CHECKLISTS.md`: pre-release, deployment, daily, rollback and end-of-pilot checklists. `deploy/README.md`: update note, and step 5a corrected after G6. | Review |
| **Reproducibility** | `tests/rehearsal/run_deployment_rehearsal.sh` with `workflows.mjs`, and `tests/rehearsal/run_backend_e2e.sh` | Run from the repository (section 5) |

**BV-02 was not changed.** "Last edited by" on the HR pitch: the API has no `updatedBy`. The member-visible user
rules also mean an editor's name could not be shown to members. It remains a checklist expectation, not a defect.

## 3. Database

- **Migrations.** 0001–0013 are present and in order. Each refuses to run before its predecessor and refuses to
  run twice, and each runs in one transaction. Checksums: 26/26.
- **Clean build.** The release order is: restore the verified schema-only base (0001–0006, 0 rows), then 0007–0013,
  then `verify_release.sql`.
  - The rehearsal steps 2.x passed.
  - The `verify_release.sql` verdict was OK: 32 checks, or 42 with the seed checks.
  - Step 2.8: re-running a migration is refused.
- **Rollbacks.**
  - The release rehearsal K and F phases passed: the full chain 0013 → 0007 returns the exact pre-0007 schema, and
    re-applying works.
  - The 0009 archive rollback passed in Stage 7 (G1–G9).
  - **Known difference:** the Stage 4 runner fails M9–M12, 78/82. It predates the hardened 0009 rollback interface.
    This was recorded in Stage 7, and the same properties are re-tested by Stage 7.
- **Constraints, roles, least privilege.** Stage 7 passed 96/96, M-1/Q-15 116/116, Stage 6 56/56, contact
  integrity 57/57 and the admin invariant 42/42. Of roles, the runtime uses only `hrdb_app` and `hrdb_login`: no
  superuser, no BYPASSRLS. The temporary seed role is provisioned, used and removed (rehearsal steps 3.1–3.5).
- **Seed.**
  - The synthetic seed is deterministic. Its result is 6 teams, 6 EDs, 84 members and 2 Admins.
  - A second run is refused (3.7). Recovery refusal: 23/23.
  - The seed rehearsal passed 197/197 at 0007 and 202/202 at 0013.
- **Bulk upload and transfers.** Covered by e2e and by the rehearsal's workflows D1–D10 and E1–E11. They are atomic
  and refuse stale previews; replays are idempotent; duplicates and invalid rows are counted and never imported.
- **Backup and restore.**
  - `verify_backup.sh`: the verified live backup gives `VERIFY|OK`.
  - The rehearsal backup, taken while the app was running, restored to the same schema and table digests (11.2).
  - A restore onto a **new cluster** passed verification, with an identical data digest (12.1–12.3), and the app
    worked on it (13.x).
- **Production database.** **Not created.** No live write was made. This is gate G1.

## 4. Backend, frontend and security

- **API.** The rehearsal ran 63 workflow checks and 4 after-restore checks against the **production build**
  (`NODE_ENV=production`, `__Host-` cookie, API docs off). It covered:
  - sign-in for registered users, and refusal for unregistered ones;
  - 401 without a session and with a forged session;
  - 403 without CSRF and from a foreign Origin;
  - an SQL-injection-shaped search is handled as plain text;
  - Admin user management, including the 14-member team cap and refusal of duplicate or non-svce emails;
  - member and ED scoping (cross-team reads give 404);
  - refusal of privilege escalation and of pitch writes by members and EDs;
  - CSV import: preview without writing, commit, replay, wrong encoding, missing columns;
  - export neutralising formula cells, with Admin-only scope;
  - transfers, refusal of stale previews, Q-15 refusal and handover with deactivation;
  - delete and restore, dashboards, the audit log being Admin-only, and logout.
  Backend logs held no emails, phone numbers, cookies or tokens (6.2).
- **Frontend.**
  - The production build passes, with a chunk-size warning only.
  - The bundle calls only its own origin and holds only the public client id (5.2).
  - There is no mock data in production paths. "Mock Placements" is the event's name.
  - 15 Dec browser validation: 44 PASS, 0 FAIL. The four fixes were re-checked in the browser on 16 Dec.
- **Security.**
  - **Issues found:** one, the backup-pull permission gap, which is operational. It is **fixed**.
  - **No high or critical issue was found** in the code review or the tests.
  - Dependencies: 0 known vulnerabilities.
  - This is not a certification.
  - **Remaining risks:**
    - Google sign-in itself, the HttpOnly flag of a server-issued cookie, and the CSP header are verifiable only on
      the deployed site (pilot tests).
    - The CSP is report-only until checked.
    - Caddy's access log records query strings. It is root-only.
    - A superuser can bypass triggers. This is documented, not prevented.

## 5. Test results (exact)

| Suite | Result | Exit |
|---|---|---|
| Backend unit (`vitest run test/unit`) | 628/628 | 0 |
| Backend typecheck and build | clean | 0 / 0 |
| Frontend (`node --test`) | 162/162, after the fixes | 0 |
| Frontend build and lint | OK; lint has warnings only, all already present | 0 / 0 |
| Backend e2e at 0013 (`tests/rehearsal/run_backend_e2e.sh`) | 383 passed, 1 skipped, 0 failed | 0 |
| Release rehearsal (`tests/db/stage8`) | 48/48 | 0 |
| Stage 7 / M-1 and Q-15 / Stage 6 | 96/96, 116/116, 56/56 | 0 |
| Stage 4 | 78/82: M9–M12 are a **known difference** (section 3) | 1 |
| Contact integrity / admin invariant | 57/57, 42/42 | 0 |
| Seed rehearsal at 0007 / at 0013 / recovery refusal | 197/197, 202/202, 23/23 | 0 |
| `verify_backup.sh` on the verified live backup | `VERIFY\|OK` | 0 |
| Ubuntu 24.04 rehearsal (container, `--no-systemd`) | 46/46: PostgreSQL 19.0, Caddy HTTPS, permissions, logs, encrypted backup, restore, B6 | 0 |
| Deployment rehearsal (`tests/rehearsal/run_deployment_rehearsal.sh`) | 37/37 steps: 63 workflow checks and 4 after-restore checks | 0 |

**Runs 1 and 2 of the deployment rehearsal failed.** Run 1 passed 34 of 37 steps, and so did run 2. Every failure
was in the **new rehearsal script's own expectations**, fixed before run 3:
- an unquoted CSV quote, which the importer correctly refused;
- the export's JSON shape;
- the team cap of 14;
- the page-size limit of 100;
- the replay response;
- the post-seed count checks applied after the workflows.

None was a product defect, and no product code was changed to make a check pass.

**Not executable here:**
- systemd unit hardening (S5). Docker Desktop cannot boot systemd without privileges. *(Update 19 Dec: passed on
  an Azure VM, 47/47; see `20261219_azure_systemd_rehearsal.md`.)*
- Google sign-in, the firewall, and public HTTPS.

All of these are on the release checklist for the real VM.

## 6. Deployment preparation

- **Templates:**
  - backend `deploy/backend.env.production.example`;
  - frontend `deploy/frontend.env.production.example`;
  - `deploy/Caddyfile`;
  - systemd units `deploy/hrdb-backend.service` and `deploy/hrdb-backup.*`;
  - `deploy/sshd_hrdb.conf`.
- **Passwords:** only in `/etc/hrdb/pgpass` (0600). The backend refuses passwords in URLs and refuses `PGPASSWORD`.
- **Pooling:** `DB_POOL_MAX=10`, plus a login pool limited to 5 connections.
- **CORS:** none is needed, because the frontend and API share one origin. The Origin allowlist and CSRF protect
  writes.
- **Health:** `/health` and `/health/ready`, reached on the server over loopback only.
- **Build, start, migrations, seed, rollback, backup and restore:** `deploy/README.md` sections 3–5 and
  `deploy/CHECKLISTS.md`.

## 7. Hosting recommendation

**One Azure for Students VM** (`deploy/HOSTING.md`). It needs no credit card. The credit is US$100, and the
subscription is disabled, not billed, when the credit runs out. It runs exactly the rehearsed stack.

**Limits of this choice:**
- Eligibility depends on Microsoft accepting an `@svce.ac.in` address. Some Indian college domains are refused.
- The VM has 1 GiB of memory, so a swap file is needed.
- The static IP address and the disk use the credit.
- The subscription ends after 12 months or when the credit is used up.

**Fallbacks:**
1. an SVCE IT server;
2. a paid VM, which breaks the "free" requirement and needs the owner's decision;
3. re-platforming onto Neon or Supabase, which needs migration changes and a new decision.

## 8. Remaining blockers (all owner actions)

| # | Blocker | Exact action |
|---|---|---|
| 1 | No host yet | Sign up for Azure for Students with an svce.ac.in account. Create the VM as in `deploy/HOSTING.md` section 3. If you are not eligible, choose a fallback. |
| 2 | No public name | Set the public IP's DNS label, giving `<label>.<region>.cloudapp.azure.com`, or obtain a subdomain from SVCE IT. |
| 3 | No production Google OAuth client | In the svce.ac.in Google Cloud project, create a Web client whose only origin is `https://<name>`. Confirm that Google accepts the origin. |
| 4 | No offline backup key | `age-keygen -o hrdb-backup.key`. Store it offline. Put the public key on the server. |
| 5 | Gates G5, G1, G2, G3 (and G0, a copy of the verified base backup to the VM) | Approve each when its checklist step is reached (`deploy/CHECKLISTS.md` B). |
| 6 | Real roster CSV | Prepare it outside the repository. The seed dry run validates it before anything is written. |
| 7 | Checks that need the real server | Run `deploy/rehearsal/linux_rehearsal.sh` **with systemd** on the VM (S5). Run pilot tests 1–12 on the site: Google sign-in, HttpOnly cookie, CSP, Admin replacement. *(19 Dec: the rehearsal with systemd passed 47/47 on a disposable Azure VM. The pilot tests remain.)* |
| 8 | Push of the 16 Dec commits | Approve the push of `hrdb/pre-review-baseline`. Nothing has been pushed. |
