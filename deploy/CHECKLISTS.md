# HRDB release-day checklists

Tick each box in order. The detail for every line is in `deploy/README.md` (the runbook; "step N" means its section 3).
The host is chosen in `deploy/HOSTING.md`. Lines marked **GATE** need the owner's explicit approval at the time,
because earlier approvals do not carry over.

## A. Before release day (owner)

- [ ] A host exists. Azure for Students VM (`deploy/HOSTING.md` section 3) or a fallback from its section 5.
- [ ] Its DNS name resolves to the VM, for example `<label>.<region>.cloudapp.azure.com`.
- [ ] A production Google OAuth **Web** client exists:
  - its only JavaScript origin is `https://<that name>`;
  - it has no redirect URIs.
- [ ] An offline `age` key pair exists: `age-keygen -o hrdb-backup.key`. The private key is on USB and in a password
      manager. Only the `age1…` public key goes to the server.
- [ ] The real roster CSV (6 teams, 6 EDs, members, 2 Admins) is ready **outside** the repository, in the
      `db/seed/README.md` format.
- [ ] The release commit is chosen. Record its hash.
- [ ] On that commit, `sha256sum -c db/CHECKSUMS.sha256` prints 26 OK lines.

## B. Deployment

| ☐ | Step | Check |
|---|---|---|
| ☐ | **Linux rehearsal with systemd on a separate, disposable VM** of the same size and image, hardened first (runbook sections 7 and 8; HOSTING section 3). **Never on the production VM:** it removes the SSH hardening and leaves rehearsal users, units and a cluster behind. | Every line PASS, including S5 and B6. Then detach the public IP and delete that VM. The IP and DNS name are kept. |
| ☐ | **GATE G5.** On a **fresh** production VM: hardening, then PostgreSQL 19, Node 22 and Caddy (runbook section 7, step 1). Add swap (HOSTING section 3). | `psql --version` shows 19.x stable; `node --version` shows 22.x; `sshd -T` shows `permitrootlogin no` and `passwordauthentication no` |
| ☐ | **GATE G1.** Steps 2–5: database, `hrdb_app`, empty schema (backup restore), `hrdb_login` | NOTICE `hrdb_login created` |
| ☐ | Step 5a: `sha256sum -c db/CHECKSUMS.sha256` | 26/26 OK. Any mismatch stops everything. |
| ☐ | Step 6: 0007 → 0013, one file at a time | Each file prints its post-check NOTICE. On an error, **stop**. |
| ☐ | Step 7: `verify_release.sql` (read-only) | `RELEASE\|VERDICT\|OK` |
| ☐ | Step 8: first backup; pull it off-host | SHA-256 recorded |
| ☐ | Steps 11–12: code, build, `/etc/hrdb/backend.env`, `/etc/hrdb/pgpass`, Caddyfile with the real name, `systemctl enable --now hrdb-backend caddy` | `curl -s 127.0.0.1:3000/health/ready` returns 200 with `"status":"ready"`. `https://<name>` loads with a valid certificate. |
| ☐ | `hrdb-backup.timer` enabled; `/etc/hrdb/backup-age-recipients` holds the public key | `systemctl list-timers hrdb-backup.timer` shows a next run |
| ☐ | **GATE G2.** Step 9: seed with the real roster (dry run first) | `verify_release.sql -v expect_seed=on` reports `RELEASE\|VERDICT\|OK` (6 teams, 6 EDs, 2 Admins) |
| ☐ | Step 10: backup after the seed; pull it off-host | — |
| ☐ | **GATE G3.** Step 13: each Admin signs in | Each lands on the Admin dashboard; `audit_log` shows `user.linked` |
| ☐ | Step 14: pilot tests 1–12 with **synthetic** contacts (`docs/pilot/PILOT_TEST_PLAN.md`), then delete them. Include the items the local runs could not cover: Google sign-in, HttpOnly cookie, CSP report-only header, Admin replacement. | All pass |
| ☐ | Step 15: send `docs/pilot/ED_PILOT_GUIDE.md` to the EDs | — |

## C. Daily during the pilot

- [ ] The off-host pull ran. The newest `*.age` file is less than 26 hours old.
- [ ] `curl -s 127.0.0.1:3000/health/ready` over SSH returns 200.
- [ ] Disk use is below 70%: `df -h /`.
- [ ] **Weekly:** a restore test of the latest backup on the laptop (`scripts/db/verify_backup.sh`) prints `VERIFY|OK`.
- [ ] **Weekly:** the Azure credit balance is checked in the sponsorship portal.

## D. Rollback

Pick the **first** row that matches. Keep every log, and never retry a failed migration by hand.

| Situation | Action |
|---|---|
| A migration failed in step 6 | Nothing from that file was applied, because each file runs in one transaction. Stop the release and keep the output. The database is at the previous level; verify it with `verify_release.sql`, which reports that level. |
| The release must be undone **before the seed** | The database is empty. `systemctl stop hrdb-backend`, drop `hrdb27` (**needs approval**) and rebuild from step 2. Alternatively, roll back 0013 → 0007 in that order with `db/rollback/*.down.sql` (each one refuses if a later migration is still applied). |
| The seed was wrong, and no real data has been added since | `db/seed/recover_initial_seed.sql` (path A in `db/seed/README.md`), or restore the step-8 backup. |
| A bad code release, with the database fine | `git checkout <previous approved commit>`, rebuild the backend and frontend (step 12), copy them in, `systemctl restart hrdb-backend`. No database change is needed: every release since 0013 uses the same schema. |
| Data damage or loss **after real data** | (1) `systemctl stop hrdb-backend`. (2) Restore the newest verified backup **into a new database** after creating `hrdb_app` and `hrdb_login` (runbook section 4). (3) Run `verify_release.sql`. (4) Point `DATABASE_URL` and `LOGIN_DATABASE_URL` at it, then restart. (5) Keep the damaged database until the owner approves dropping it. |
| The VM or subscription is lost | Create a new VM with HOSTING section 3, then follow the previous row using the newest **off-host** backup. Decrypt it on the laptop with the offline key: `age -d -i hrdb-backup.key`. |

## E. End of the pilot

- [ ] Final backup. Pull it off-host, decrypt it and run `verify_backup.sh`: `VERIFY|OK`.
- [ ] Decide the data-retention period, and who keeps the backups and the offline key.
- [ ] **Only with the owner's approval:** delete the VM and the subscription's resources.
