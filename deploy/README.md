# HRDB pilot deployment runbook (Stage 8)

This is the step-by-step procedure for the ED pilot. **Every step marked GATE needs the owner's explicit approval before it runs.** Nothing here has been run on a server or on live `hrdb27`. The release sequence has been rehearsed on throwaway clusters built from the verified backup of live (`tests/db/stage8/run_release_rehearsal.sh`, 27/27).

Report and evidence: `db/plans/20261213_stage8_live_pilot_release.md`.

> **Update 16 Dec 2026.** The owner now requires **free hosting with no credit card**.
> - **Where to run it:** `deploy/HOSTING.md`. The recommendation is one Azure for Students VM, paid from the student
>   credit, with no card. That is the same single-VM layout as below, so this runbook is unchanged.
> - **The cost line in section 1 and the table in section 6 are superseded** by that file.
> - **Release-day and rollback checklists:** `deploy/CHECKLISTS.md`.
> - **Off-host pull:** the pull account and its permissions are in `deploy/HOSTING.md` section 4 (rehearsal check B6).

## 1. Architecture (recommended)

One small Linux server holds everything:

| Part | Where | Why |
|---|---|---|
| PostgreSQL **19** (PGDG packages) | The server, listening on 127.0.0.1 only | The migrations and tools need a real `postgres` superuser and PostgreSQL 19. Managed providers do not offer both (section 6). |
| Backend (Node 22 LTS, `node dist/server.js`) | The server, 127.0.0.1:3000, systemd unit `hrdb-backend.service` | Same machine as the database, so no database TLS or exposure is needed. |
| Frontend (`frontend/dist`) | The server, served by Caddy | Same origin as the API. The session cookie is `__Host-`, `SameSite=Strict`, HttpOnly, and there is no CORS. |
| HTTPS | Caddy (automatic Let's Encrypt certificate) | Needs a DNS name pointing at the server. |
| Backups | `hrdb-backup.timer` nightly, plus a daily **off-host** copy | See section 5. |

**Size:** 2 vCPU, 4 GB RAM and 40 GB disk is ample for 92 users and tens of thousands of contacts.

**Cost:** about US$6–8 a month plus a domain, if one is needed. Prices were checked on 2026-12-13 from third-party sources; confirm with the provider when ordering.

**What you provide:**

- the provider and account (creating it, and paying, is yours);
- the DNS name (for example a subdomain from the college's IT team);
- the production Google OAuth client in the svce.ac.in Google Cloud project;
- an off-host place for backups.

## 2. Settings

| What | File | Secret? |
|---|---|---|
| Backend settings | `/etc/hrdb/backend.env` (from `deploy/backend.env.production.example`), owned root:hrdb, mode 0640 | No secrets in it |
| Database passwords | `/etc/hrdb/pgpass`, owned hrdb:hrdb, mode 0600, one line each for `hrdb_app` and `hrdb_login` | **Yes.** Never in Git, never in an env var: the backend refuses `PGPASSWORD` and passwords in URLs. |
| Frontend build | `frontend/.env.production.local` (from `deploy/frontend.env.production.example`): `VITE_GOOGLE_CLIENT_ID` only | No (public) |
| Web server | `/etc/caddy/Caddyfile` (from `deploy/Caddyfile`, with the domain filled in) | No |

**Google OAuth (production client, user type "Internal" in the svce.ac.in Workspace):**

- **Authorized JavaScript origins:** exactly `https://<domain>`.
- **Redirect URIs:** none. Sign-in uses the Google Identity Services popup.
- The same client id goes in the backend's `GOOGLE_CLIENT_ID` and the frontend's `VITE_GOOGLE_CLIENT_ID`.

**Other settings:**

- **Cookies:** `COOKIE_SECURE` is forced on in production, with the `__Host-` prefix.
- **CSRF:** the `X-CSRF-Token` header plus an Origin allowlist (`ALLOWED_ORIGINS=https://<domain>`).
- **Health:** `GET /health` and `GET /health/ready` on 127.0.0.1:3000. Caddy does not expose them publicly; monitor them over SSH.
- **Database TLS:** not needed with the database on the same host. For a database on another host, set `DB_SSL_MODE=verify-full` (enforced in production) and, if needed, `DB_SSL_ROOT_CERT`.

## 3. Release sequence

The order is fixed by the migrations' own dependency checks, which the rehearsal verified: each refuses to run before its predecessor.

| Step | What | Gate | Command (on the server, as the OS user `postgres`) | Verify |
|---|---|---|---|---|
| 0 | Backup of laptop `hrdb27` (done 2026-12-13, read-only) | — | `pg_dump -Fc` (see the report) | `verify_backup.sh` printed `VERIFY\|OK` |
| 1 | Server: OS updates, firewall (22, 80 and 443 only), PostgreSQL 19, Node 22, Caddy | **G5 (hosting)** | Provider console, `apt` | `psql --version` is 19.x **stable** (not beta), `node --version` is 22.x |
| 2 | Cluster and database | **G1** | `createdb -E UTF8 --locale=en_IN.UTF-8 -T template0 hrdb27` (or `C.UTF-8`) | `pg_hba.conf`: `local` and `127.0.0.1/32` only, `scram-sha-256` |
| 3 | Role `hrdb_app` | **G1** | `CREATE ROLE hrdb_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;` then `\password hrdb_app` | — |
| 4 | Restore the verified laptop backup (schema at 0006, no rows) | **G1** | `pg_restore -d hrdb27 --single-transaction --exit-on-error <backup>.dump`, after `sha256sum -c` | `deploy/sql/verify_release.sql` reports 0005/0006 only |
| 5 | Role `hrdb_login` | **G1** | `psql -X -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 -f deploy/sql/provision_hrdb_login.sql`, then `\password hrdb_login` | NOTICE `hrdb_login created` |
| 5a | Check the migration files before applying them | **G1** | From the repository root: `sha256sum -c db/CHECKSUMS.sha256` (pins 0001–0013 and their rollbacks, 26 files; 0007–0011 were pinned at gate G6 on 15 Dec 2026) | 26 lines `OK`; any mismatch stops the release |
| 6 | Migrations 0007, 0008, 0009, 0010, 0011, 0012, 0013, one at a time, in this order | **G1** | `psql -X -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 -f db/migrations/<file>` | Each prints its post-check NOTICE. Any error stops everything (nothing from that file is applied). Each refuses to run before its predecessor and refuses to run twice. 0012 (M-1) makes HR pitch writes Admin-only; 0013 (Q-15) refuses deactivating a user who owns contacts. |
| 7 | Release verification (read-only) | — | `PGOPTIONS='-c default_transaction_read_only=on' psql -X -d hrdb27 -At -v expect_seed=off -f deploy/sql/verify_release.sql` | `RELEASE\|VERDICT\|OK` (32 checks). It requires 0013: a database stopped at 0011 fails the 0012/0013 checks by design. |
| 8 | Backup after migrations | — | `hrdb-backup.sh`; copy off-host | SHA-256 recorded |
| 9 | Seed, with the real inputs (yours, outside the repository) | **G2** | `db/seed/README.md` steps 7–12 (`hrdb_seed` provision, dry run, live run, removal) | `verify_release.sql -v expect_seed=on`: 6 teams, 6 EDs, 84 members, 2 admins |
| 10 | Backup after the seed | — | as step 8 | — |
| 11 | Code onto the server (from a commit) | **G4** | `git clone`/`git pull` of the approved commit, or `scp` of a `git archive` | Commit hash recorded |
| 12 | Build and start | **G5** | Build as an unprivileged user: `cd backend && npm ci && npm run build`; `cd frontend && npm ci && VITE_GOOGLE_CLIENT_ID=<id> npm run build`. Install: copy `backend/dist`, `package.json` and `package-lock.json` to `/opt/hrdb/backend` and run `npm ci --omit=dev` there; copy `frontend/dist/.` to `/srv/hrdb/frontend`; `/etc/hrdb/backend.env` (root:hrdb 0640, `TRUST_PROXY=loopback`) and `/etc/hrdb/pgpass` (hrdb:hrdb 0600); `systemctl enable --now hrdb-backend caddy`. To check the Caddyfile on the server, run `sudo -H -u caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`. Never run it as root: as root it creates `/var/log/caddy/hrdb-access.log` owned by root, and Caddy then refuses to start. | `curl -s 127.0.0.1:3000/health/ready` is 200; `https://<domain>` loads |
| 13 | First Admin sign-ins (each Admin personally) | **G3** | Each Admin opens `https://<domain>` and signs in with Google | Each lands on the Admin dashboard. `audit_log` has `user.linked` for each. |
| 14 | Pilot tests with **synthetic** contacts | — | `docs/pilot/PILOT_TEST_PLAN.md` | Every test passes before any real contact data is loaded |
| 15 | ED access | — | `docs/pilot/ED_PILOT_GUIDE.md` sent to the EDs | — |

## 4. Recovery

**If a migration fails**, its transaction rolls back and nothing from that file is applied. Stop, keep the output, and do not retry by hand.

**To undo applied migrations**, roll back in reverse order with the files in `db/rollback/`:

- Each rollback refuses if a later migration is still applied. The order is 0013, 0012, 0011, 0010, 0009, 0008, 0007.
- The 0013 rollback re-allows deactivating a contact owner (Q-15); the 0012 rollback lets EDs write the HR pitch again (M-1).
- The 0011 rollback re-opens the identity weakness.
- The 0009 rollback needs the audit archive options (`db/README.md`).

**Simplest recovery before the seed:** the database holds no data, so it can be dropped and rebuilt from step 2.

**After the seed and before real data:** `db/seed/recover_initial_seed.sql` (path A), or restore the step-8 backup.

**After real data:** restore the latest verified backup into a new database:

1. Create `hrdb_app` and `hrdb_login` first. A backup taken at 0011 or later does not restore without `hrdb_login`, because `pg_dump` does not include roles.
2. Restore the backup.
3. Run `verify_release.sql`.
4. Point the backend at the restored database.

## 5. Backups

- **Nightly:** `deploy/hrdb-backup.sh` runs from `hrdb-backup.timer` and keeps 14 days.
- **Encrypted off-host copy (Stage 8.1):** the script also writes an `age`-encrypted copy to `/var/backups/hrdb/offsite/`, using the **public** key in `/etc/hrdb/backup-age-recipients`.
  - Make the key pair once, on your own machine: `age-keygen -o hrdb-backup.key`.
  - Keep `hrdb-backup.key` offline: on a USB drive, and printed or in a password manager. Losing it makes every backup unreadable.
  - Put only the printed `age1…` public key on the server.
- **Daily off-host copy:** **required**, and set up by you. Another machine *pulls* `/var/backups/hrdb/offsite/*` once a day, for example with `rsync -a --ignore-existing` over SSH using a dedicated read-only key, or the provider's object storage via `rclone`. The server never holds credentials for the off-host store. A backup that lives only on the server is not a backup.
- **Weekly restore test:** `BACKUP=<file> EXPECT=<expect file> bash scripts/db/verify_backup.sh` on a machine with PostgreSQL 19. Since Stage 8 it creates `hrdb_login` automatically when the archive needs it.
- **Provider snapshots:** optional extra, a few dollars a month.

## 6. Hosting options considered

| Option | Verdict |
|---|---|
| Keep the database on the laptop (port 5433) and expose it or tunnel to it | **No.** The service goes down whenever the laptop sleeps, and it would put the database on a residential connection. |
| Managed Postgres (Render, Neon, Supabase, Railway's template) | **No for now.** PostgreSQL 19 is not offered or not confirmed; Railway's image was at 18 as checked on 2026-12-13. The migrations and tools also need a real `postgres` superuser, for ownership checks, the `pg_hba` check in seed provisioning, the audit archive `COPY TO` file, and the maintenance path in `current_app_user_id()`. Render's free web services sleep after 15 minutes idle, and its free Postgres expires after 30 days. |
| Vercel for the frontend, with `/api` and `/auth` rewritten to the backend | **Possible, not recommended for the pilot.** It works only as a same-origin proxy (the cookie is `SameSite=Strict`). Passing `Set-Cookie` through the rewrite is **not verified**. It adds a second provider and changes nothing for the backend or database. |
| **One VM with PostgreSQL 19, Node and Caddy** | **Recommended.** It is identical to the tested stack (PostgreSQL 19, a real superuser, loopback database). It is cheap and always on. The trade-off is that you own OS updates, the firewall, backups and monitoring. |

**Before step 1:** confirm that the PGDG repository has a **stable** `postgresql-19` package for the chosen OS (`apt-cache policy postgresql-19`). If only beta builds exist, stop. Do not run the pilot on a beta.

## 7. Server hardening (step 1, before anything else is installed)

Run these as root on the new server, after confirming that SSH key login works for your admin user:

```bash
apt-get update && apt-get -y full-upgrade && apt-get install -y unattended-upgrades ufw age
dpkg-reconfigure -f noninteractive unattended-upgrades       # automatic security updates
cp deploy/sshd_hrdb.conf /etc/ssh/sshd_config.d/10-hrdb.conf && sshd -t && systemctl reload ssh   # keys only, no root
ufw default deny incoming && ufw default allow outgoing
ufw allow 22/tcp && ufw allow 80/tcp && ufw allow 443/tcp && ufw --force enable          # PostgreSQL and 3000 stay closed
timedatectl set-timezone Asia/Kolkata
```

**Notes:**

- If the provider has a cloud firewall, set the same three ports there as well.
- PostgreSQL keeps `listen_addresses = 'localhost'` (the Debian default). `pg_hba.conf` allows only `local`, `127.0.0.1/32` and `::1/128` with `scram-sha-256`.
- Database TLS is unnecessary on loopback (`DB_SSL_MODE` defaults to `disable` there). A database on another host must use `verify-full`.

## 8. Linux rehearsal (before the first live write)

`deploy/rehearsal/linux_rehearsal.sh` installs and checks this whole stack on a **disposable** Ubuntu 24.04 machine. Use a throwaway VM of the same provider and size, destroyed afterwards.

```bash
sudo HRDB_REHEARSAL_DISPOSABLE=yes BACKUP=/root/hrdb27-pre-stage8-20261213-184330.dump bash deploy/rehearsal/linux_rehearsal.sh
```

**What it checks:**

- that a stable PostgreSQL 19 package exists;
- the Linux locale;
- every migration and rollback;
- the read-only verification;
- the production backend and frontend behind Caddy;
- start, stop and restart;
- network exposure and file permissions;
- that logs hold no query strings or passwords;
- encrypted backup and restore;
- the SSH configuration.

**Rules:**

- It refuses to run where `/etc/hrdb` exists.
- It never contacts live `hrdb27`.
- **Every check must PASS before gate G1.**
- `--no-systemd` runs the same checks in a throwaway container, but cannot check the systemd units or the firewall.

