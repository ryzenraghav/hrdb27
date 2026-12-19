# HRDB hosting: free option (16 Dec 2026)

This file chooses **where** to run the tested stack. **How** to install it is in `deploy/README.md` (the runbook),
which is unchanged. The checklists for release day are in `deploy/CHECKLISTS.md`.

## 1. Requirements

**From the owner (16 Dec 2026):**

- completely free;
- no credit card;
- no billing that can surprise you, and nothing that turns into a paid plan by itself after a trial;
- about two months of use and about 1,500 contacts;
- PostgreSQL with persistent storage and reliable backups;
- HTTPS;
- production Google sign-in;
- a clear deploy and rollback procedure.

**From the code:**

- **PostgreSQL 19 with a real `postgres` superuser.** Migration 0011 refuses to run unless run by `postgres`, and
  the post-checks require objects owned by `postgres`. The 0009 rollback writes its audit archive with a server-side
  `COPY TO` file. Seed provisioning reads `pg_hba`. The fingerprints were recorded on PostgreSQL 19.
- **Frontend and API on one origin.** The session cookie is `__Host-`, `SameSite=Strict`, and there is no CORS.
- **Always on.** A sleeping service would break sign-in and sessions.

## 2. Options checked

| Option | Free, no card? | Runs the code as it is? | Verdict |
|---|---|---|---|
| **Azure for Students**: a small Linux VM paid from the US$100 student credit | **Yes.** Microsoft's student page says "no credit card required". The subscription is **disabled**, not billed, when the credit or the 12 months run out. | **Yes.** It is the exact stack the Ubuntu 24.04 rehearsal tested: PostgreSQL 19, a real superuser and Caddy. | **Recommended**, if an svce.ac.in account passes Microsoft's student check (section 3). |
| Supabase or Neon free Postgres, with a free app host | No card needed. Supabase pauses idle free projects; Neon limits compute hours. | **No.** There is no real superuser and no PostgreSQL 19, so migrations 0007–0013 would have to be rewritten. That is a schema and migration-history change, and it needs its own approval. | Not for this release. |
| Render free web service plus free Postgres | No card needed. | **No.** The service sleeps after 15 minutes idle, and the free database expires after 30 days. Superuser and PostgreSQL 19 are both missing. | No. |
| Oracle Cloud Always Free, Google Cloud, AWS, or the standard Azure free account | **A card is required** to sign up. | Yes | No: they fail the no-card rule. |
| The laptop, with a tunnel | Free | Yes | No. The laptop sleeps and is a residential host (`deploy/README.md` section 6). |
| A server from the SVCE IT department | Free if they agree | Yes, with the same runbook | A good fallback (section 5). |
| A paid VM, about US$5–8 a month (the earlier Stage 8 plan) | No: it needs a card or prepayment | Yes | A fallback only with the owner's approval of the cost. |

## 3. Recommended: one Azure for Students VM

**Eligibility, which only you can check.** Sign up at <https://azure.microsoft.com/free/students/> with an
`@svce.ac.in` address.

- Microsoft verifies the school email. Several Indian colleges' domains are reported as "not registered", and
  Microsoft offers no self-service upload of a student ID.
- If the domain is refused, try the GitHub Student Developer Pack route. If that also fails, go to section 5.
- Do **not** upgrade the subscription to pay-as-you-go. Upgrading is the only way it could start charging.

**What it costs against the credit.**

- Microsoft lists 750 free hours a month of a B1s, B2ats v2 or B2pts v2 VM for students.
- The static public IP address and the disk may be charged against the US$100 credit. The Azure portal shows the
  estimate before you create anything.
- Two months should use a small part of the credit. When the credit runs out, Microsoft **disables** the
  subscription. You are not billed.

**Settings for the VM.** Everything else follows the runbook.

| Setting | Value |
|---|---|
| Image | Ubuntu Server **24.04 LTS**, x64 (the rehearsed OS and architecture) |
| Size | **B2ats v2** (2 vCPU, 1 GiB) or **B1s** (1 vCPU, 1 GiB). Add a 2 GiB swap file (below). 1,500 contacts and about 92 users need little memory. |
| Region | The nearest one that the student subscription allows. Azure for Students has a region policy (`sys.regionrestriction`, in Policy → Assignments): check its list before creating anything. On the HRDB subscription it allows only Korea Central, Japan East, Indonesia Central, East Asia and **India South Central**. It refuses Central India and South India (`RequestDisallowedByAzure`). HRDB uses **India South Central** (`indiasouthcentral`). |
| Authentication | SSH public key only, user `hrdbadmin` (no password) |
| Disk | The default managed OS disk, 30–64 GB |
| Public IP | **Standard, static**. Set a **DNS name label**: the site becomes `https://<label>.<region>.cloudapp.azure.com`, so **no domain purchase is needed**. Caddy gets a Let's Encrypt certificate for that name. |
| Network security group | Inbound 22 from **your IP only**; 80 and 443 from anywhere; nothing else. PostgreSQL (5432) and the backend (3000) stay closed. |
| Auto-shutdown | **Off.** The site must stay up. |
| Budget alert | Cost Management → Budgets: US$25 with an email alert. This is a warning only; the subscription cannot be billed. |

**Swap**, as root, before installing the stack:

```bash
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
```

**Then follow `deploy/README.md`:**

1. Section 8, the Linux rehearsal **with systemd**, on a **separate, disposable VM** of the same size and image,
   hardened with section 7 first. Never run it on the production VM: it removes the SSH hardening and leaves
   rehearsal users, units and a cluster behind. Before deleting the rehearsal VM, detach the public IP from its NIC,
   so the IP and its DNS name are kept for the production VM.
2. Section 7 (hardening) on the fresh production VM.
3. Section 3, steps 1–15. Every GATE still needs your explicit approval.
4. Wherever the runbook says `<domain>`, use the `cloudapp.azure.com` name.

**Google OAuth.** In the svce.ac.in Google Cloud project:

1. Create a **Web** OAuth client.
2. Set its only Authorized JavaScript origin to `https://<label>.<region>.cloudapp.azure.com`. Add no redirect URI.
3. Use the same client id for the backend's `GOOGLE_CLIENT_ID` and the frontend's `VITE_GOOGLE_CLIENT_ID`.
4. Set the user type to **Internal** if the Workspace allows it.

**Not verified:** whether Google accepts a `cloudapp.azure.com` origin for an Internal client without domain
verification. Check this when you create the client. If Google refuses it, a subdomain from SVCE IT (section 5)
solves it.

## 4. Backups on this host

The runbook's model is unchanged: a nightly encrypted dump on the VM and a daily **off-host pull** (runbook
section 5). On Azure for Students the off-host copy matters even more. A disabled subscription stops the VM, and
the files on it may not be reachable afterwards.

**One-time setup on the VM**, as root: a pull account that can only read the **encrypted** copies over SFTP.

```bash
groupadd hrdbpull && useradd -m -g hrdbpull -s /usr/sbin/nologin hrdbpull && usermod -aG hrdbpull postgres
install -d -m 700 -o hrdbpull -g hrdbpull /home/hrdbpull/.ssh
# paste the PUBLIC key made on the laptop (ssh-keygen -t ed25519 -f $HOME\.ssh\hrdb_backup_pull) into:
install -m 600 -o hrdbpull -g hrdbpull /dev/null /home/hrdbpull/.ssh/authorized_keys
```

- `deploy/sshd_hrdb.conf` already limits `hrdbpull` to read-only SFTP.
- From the next nightly run, `hrdb-backup.sh` makes `offsite/` readable by the group. Plain dumps stay `0600`
  (rehearsal check B6).

**Daily pull to the laptop**, with Windows' built-in OpenSSH:

```powershell
scp -i $HOME\.ssh\hrdb_backup_pull "hrdbpull@<label>.<region>.cloudapp.azure.com:/var/backups/hrdb/offsite/*" "$HOME\hrdb27-backups\offsite\"
```

If you restrict port 22 to your IP address, the laptop must pull from that address.

- The files are `age`-encrypted. The private key stays offline, never on the VM.
- Test a restore weekly with `scripts/db/verify_backup.sh` (runbook section 5).
- **At the end of the pilot:** take a final backup, pull it off-host and verify it, before the subscription ends.

## 5. If Azure for Students is not available

In order of preference:

1. **A VM or server from SVCE IT.** Use the same runbook. Ask them for a DNS name under svce.ac.in as well.
2. **A paid VM**, about US$5–8 a month (`deploy/README.md` section 1). This breaks the "free" requirement, so it
   needs your decision.
3. **Re-platforming onto a free managed Postgres** (Neon or Supabase). This changes migrations 0007–0013, the
   verification tooling and the recorded fingerprints. It is a new design decision; do not do it under deadline.
