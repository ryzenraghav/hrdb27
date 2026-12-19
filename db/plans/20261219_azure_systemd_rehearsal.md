# HRDB Linux rehearsal with systemd on Azure (19 Dec 2026)

**Branch:** `hrdb/pre-review-baseline`. The rehearsed release is **`e97ad1d`**, which is `9a7b181` plus the fix in
section 4.

**Result:** `deploy/rehearsal/linux_rehearsal.sh` **passed 47/47, exit 0**, on a disposable Azure VM **with systemd**.
This closes the check that the 14 and 16 Dec runs could not cover: **S5**, systemd unit hardening. It also closes the
rest of R4, "repeat the rehearsal on the server, with systemd, before G1".

**Data and safety:**
- Every result comes from disposable VMs and **synthetic** data: the verified schema-only base backup (0 rows).
- No kept database was contacted. Live `hrdb27` is unchanged at 0006.
- The production VM does not exist yet, and nothing is deployed.
- `hrdb-prod` (an older Azure PostgreSQL server outside this architecture) was not touched.

## 1. Hosting as built

| Item | Value |
|---|---|
| Subscription | Azure for Students. Its region policy allows only `koreacentral`, `japaneast`, `indonesiacentral`, `eastasia` and `indiasouthcentral`. **Central India and South India are refused**, so `deploy/HOSTING.md` needs updating (section 6). |
| Region | India South Central (`indiasouthcentral`) |
| Public name | Static Standard IPv4 `hrdb-pip`, `hrdb-pilot.indiasouthcentral.cloudapp.azure.com`. It is **kept** when a VM is deleted; see section 5. |
| Network | `hrdb-vnet` 10.20.0.0/16, `hrdb-subnet` 10.20.1.0/24. One NSG, whose only inbound rule is SSH from the owner's address. 80 and 443 are closed until deployment. |
| VM | `Standard_B2ats_v2` (2 vCPU, 836 MiB of memory), Ubuntu 24.04.5 LTS (`24.04.202612110`), Trusted Launch (Secure Boot and vTPM on), StandardSSD 30 GB. Password login is off, there are no extensions and no boot diagnostics. Disk and NIC are deleted with the VM. |
| Admin access | ED25519 key with a passphrase, held in the laptop's ssh-agent |

**Cost:** the billing meter for the B2ats v2 hours is **not yet confirmed** in Cost analysis. The student offer lists
750 free hours of B2ats v2. The static IP is billed at about ₹0.46 an hour (Retail Prices API).

## 2. G5 on the rehearsal VM (runbook section 7)

These steps ran the same way on `hrdb-vm1` and on `hrdb-vm1b`:

1. A `git -c core.autocrlf=false archive` of the commit, copied with its SHA-256, then extracted. The repository's
   checksums gave 26/26.
2. The base backup, its `.sha256` and `.expect` were installed in `/root`, owned by root, mode 0600, and the hashes
   were verified.
3. **Section 7:**
   - `full-upgrade`;
   - `unattended-upgrades`, `ufw` and `age`;
   - `sshd_hrdb.conf` installed, tested with `sshd -t`, then ssh reloaded;
   - ufw: deny incoming; allow 22, 80 and 443;
   - timezone Asia/Kolkata.

   The only additions were non-interactive apt options and a log file.
4. A 2 GiB swap file (`deploy/HOSTING.md` section 3).
5. **Checks:**
   - a key login works, and password and root logins are refused;
   - the effective `sshd -T` settings are `permitrootlogin no`, `passwordauthentication no` and
     `authenticationmethods publickey`;
   - ufw is active and only SSH listens;
   - unattended upgrades are enabled;
   - no reboot is required;
   - `/etc/hrdb` is absent.

## 3. Run 1 (`hrdb-vm1`, release `9a7b181`): 38 passed, 9 failed

**When:** 07:10:34 to 07:12:23 UTC.

**What passed:** everything except H1–H5 and H7–H10. That includes:
- A1, the nested release rehearsal, 48/48;
- D12, 32/32;
- S5;
- B1–B6.

**Cause:**
1. Line 171 ran `caddy validate` **as root**.
2. Validation opens the configured log writer, so it created `/var/log/caddy/hrdb-access.log` owned by
   **root:root 0600**.
3. The systemd Caddy, which runs as user `caddy`, then failed with `open /var/log/caddy/hrdb-access.log: permission
   denied` and exited. Nothing listened on 443.

**Why the earlier runs missed it:** the 14 and 16 Dec passes used `--no-systemd`. There Caddy runs as root, so the
root-owned file did no harm.

**Second defect:** H6 **passed although Caddy was down**. "Not a 5xx" was also true of a request that got no response
at all.

**Production:** the Caddy package's `postinst` creates `/var/log/caddy` owned by `caddy:caddy`, and runbook step 12 runs
no validation. So the documented production steps were not affected. An operator who validated the Caddyfile as root
on the server would have broken Caddy the same way.

**Diagnostic (approved, on the used VM, evidence only):**
- The log was chowned to `caddy`, Caddy was started, and H1–H10 were repeated exactly as the script runs them:
  **10/10 passed**. No second fault was hidden behind the first.
- `runuser -u caddy -- caddy validate …` and `sudo -H -u caddy caddy validate …` both give "Valid configuration",
  exit 0, and leave the log owned by `caddy`.

## 4. The fix (`e97ad1d`)

- `deploy/rehearsal/linux_rehearsal.sh`:
  - line 171 runs `caddy validate` as the `caddy` user;
  - H6 requires an HTTP 4xx refusal.
- `deploy/README.md`, step 12: validate the Caddyfile only as `caddy`, never as root, and why.

No migration, application or deployment configuration file changed. `db/CHECKSUMS.sha256` still gives 26/26.

## 5. VM replacement (the Phase D procedure, rehearsed)

The script refuses to run where `/etc/hrdb` exists, so run 2 needed a fresh VM. The steps:
1. The public IP was **detached** from VM1's NIC. Checked: same address and DNS name, no attachment.
2. VM1 was deleted. Its disk and NIC went with it. The IP, VNet and NSG remained.
3. `hrdb-vm1b` was created: `az vm create --validate` first, and it would create only a NIC and the VM. Then it was
   created with VM1's settings on the **same IP and name**. Its settings were checked afterwards.
4. The old host key was removed from the laptop's `known_hosts`. The new key was trusted on first use. Azure gives no
   independent copy of the host key: there are no boot diagnostics or run command.

cloud-init reported `degraded done` with `errors: []`. The only warnings were recoverable: 404s while polling the
IMDS `reprovisiondata` endpoint during first boot.

## 6. Run 2 (`hrdb-vm1b`, release `e97ad1d`): **47 passed, 0 failed**

**When:** 09:12:22 to 09:14:04 UTC, `systemd=yes`.

| Group | Result |
|---|---|
| I. Install | PostgreSQL **19.0** (`19.0-2.pgdg24.04+1`, stable), Node v22.24.0, Caddy v2.11.9, age 1.1.1 |
| A. Release rehearsal on Linux | A1: nested **48/48**. A2: the live backup restores, `VERIFY\|OK`. |
| D. Rehearsal database | D1–D13: loopback-only cluster, restore at `en_IN.UTF-8`, checksums, 0007–0013, `verify_release.sql` **32/32**, `hrdb_login` limited to 5 connections |
| S. Build and services | S1–S5, including **S5: `hrdb-backend` active with NoNewPrivileges and ProtectSystem=strict** |
| H. Through Caddy (HTTPS) | H1–H10 |
| N, P, L | loopback-only listening; `pgpass` and `backend.env` permissions; `PGPASSWORD` refused; no phone number or password in the logs |
| B. Backups | B1–B6: encrypted copy, private permissions, decryption, unreadable without the key, restore, pull-account access |
| X1 | `sshd_hrdb.conf` passes `sshd -t` |

**Expected notes:**
- Caddy's access log records query strings. It is root-only and rotated.
- The rehearsal does not enable the firewall.

**Extra evidence, collected separately:**
- **Firewall (C1):**
  - ufw is active: deny incoming; allow 22, 80 and 443.
  - Caddy listens on `*:80` and `*:443`.
  - Caddy's admin port (2019), the backend (3000) and PostgreSQL (5442) listen on 127.0.0.1 only.
  - From outside, only **22** is reachable. 80, 443, 2019, 3000, 5432 and 5442 are closed (the NSG allows SSH only).
- **SSH (C2):** check X1 deletes `/etc/ssh/sshd_config.d/10-hrdb.conf` after `sshd -t`. Afterwards the VM runs
  Ubuntu's defaults:
  - passwords still off;
  - root key login and forwarding allowed.

  **This is why the rehearsal VM must never become the production server.** Production gets a fresh VM, where
  section 7 is applied and not undone.

## 7. Documentation findings

*Both were fixed in the next commit:*
- `deploy/HOSTING.md`: the region row, and the order "rehearse on a separate VM, then build production fresh";
- `deploy/CHECKLISTS.md` B: the rehearsal row, moved ahead of G5.

- **`deploy/HOSTING.md`** recommends Central India or South India. Azure for Students refuses both
  (`RequestDisallowedByAzure`). The working region is India South Central.
- **`deploy/CHECKLISTS.md` line 26** says "Linux rehearsal with systemd **on this VM**". Two other places say the
  rehearsal must run on a disposable VM that is destroyed afterwards: `deploy/README.md` section 8, and the script's
  own guard. Section 6 above shows why: the rehearsal removes the SSH hardening and leaves rehearsal users, units and
  a cluster behind.

## 8. What remains (each needs the owner's approval)

- **Phase D:** delete `hrdb-vm1b`; create the production VM on the same IP; G5 on it, with section 7 kept.
- **G0:** an off-host copy of the base dump and its companion files.
- **G1:** restore, `hrdb_login`, checksums, 0007–0013 one at a time, `verify_release.sql`.
- **Application deployment:** production Google OAuth client, NSG opened for 80 and 443, HTTPS.
- **G2** (seed, dry run first) and **G3** (Admin sign-ins, pilot tests).
- **G4:** push of `e97ad1d` and this record. **Nothing from 19 Dec is pushed.**
- **Cost check:** the Cost analysis meter for the VM hours.
