# Plan: migration 0007 and the initial user seed of `hrdb27` (92 users, 6 teams)

**Status: proposal. Nothing in this plan has been run on `hrdb27`.**
- Migration 0007 is not applied, no role has been created, and no seed, recovery or sign-in has been run there.
- Everything was rehearsed only on throwaway clusters (port 5495–5499, never 5433). See "Evidence".
- **Every step marked (write, you) needs your explicit approval, and you run it.** Applying 0007 (step 5) is a **separate approval** from the seed (steps 7–12).

**Decision this plan implements.** Q-18 was revised and approved on 2026-12-12: HRDB must **always have exactly two active Admins**. This is a permanent application and database invariant (`database-design/OPEN_QUESTIONS.md`, Q-18).
- 6 teams, each with 1 ED and 14 Members, plus 2 Admins with no team: 2 + 6 + 84 = **92 users**.
- One Admin is the official FORESE club Workspace account and one is a personal SVCE Workspace account, both `@svce.ac.in`.
- Each Admin signs in independently. There is no shared Google login, and the domain restriction is unchanged.

| File | Role in this plan |
|---|---|
| `db/migrations/20261212_0007_two_active_admins.sql` | The two-active-Admins invariant (step 5). Rollback: `db/rollback/20261212_0007_two_active_admins.down.sql` |
| `scripts/db/verify_backup.sh`, `scripts/db/data_digest.sql` | Full backup verification on a throwaway (step 3) |
| `db/seed/provision_seed_role.sql` | Creates the temporary role `hrdb_seed` (step 7) |
| `db/seed/run_seed.py` + `db/seed/seed_initial_users.psql` | Dry run (step 9) and live run (step 10). The runner is the only entry point. |
| `db/seed/remove_seed_role.sql` | Race-safe removal of `hrdb_seed` (step 12) |
| `db/seed/recover_initial_seed.sql` | Recovery path A (only if needed, separately approved) |
| `tests/db/seed/run_seed_rehearsal.sh`, `tests/db/admin_invariant/run_admin_invariant_test.sh` | Rehearsals on throwaway clusters (step 2) |

Design, input rules and the privilege rationale: `db/seed/README.md`.

---

## Who does what

| Who | Does | Never |
|---|---|---|
| **You, as `postgres`** (the cluster superuser, in your own terminal) | backup (step 3), applying 0007 (step 5), provisioning (step 7) and removing `hrdb_seed` (step 12), setting its password (step 8, through the script), any recovery | run the seed itself as `postgres`; paste a password anywhere; restore with `-C` |
| **You, as `hrdb_seed`** (through `run_seed.py`) | dry run (step 9) and live run (step 10) | any other statement |
| **Read-only checks** (`default_transaction_read_only=on`) | steps 1, 4, 6, 11 and 13 | write |
| **Claude** | nothing on `hrdb27` unless you approve a specific read-only check | any write, any role change, any sign-in |

All commands run in Git Bash from the repository root, unless they are marked PowerShell.
- `PGPASSWORD` stays unset. Logins come from the password file: `$PGPASSFILE` if set, otherwise `%APPDATA%\postgresql\pgpass.conf`.
- `PG="/c/Program Files/PostgreSQL/19/bin"`.
- `RO='-c default_transaction_read_only=on'`.

## Prerequisites (all required before step 1)

1. **Q-18 approved (done 2026-12-12)**, and the documents updated: `OPEN_QUESTIONS.md`, `USER_SEEDING.md`, `SCHEMA.md`, `RELATIONSHIPS.md`, `INDEXING_AND_PERFORMANCE.md`, `ARCHITECTURE_REVIEW.md`, `DATABASE_OVERVIEW.md`, `db/README.md`, `backend/README.md`.
2. **Approval to apply 0007** to `hrdb27`, separately from the seed.
3. **Approved input files, outside the repository and outside OneDrive.**
   - Use `C:/Users/Raghav/hrdb-seed/teams.txt` and `C:/Users/Raghav/hrdb-seed/users.csv`, prepared by the organisers.
   - `.gitignore` refuses seed inputs inside the repository, but OneDrive uploads every file under `Desktop/hrdb27` whatever `.gitignore` says. So never save them there.
   - Claude does not write or invent any team name or person, and the files are never committed or pasted into chat.
4. **Approval to provision `hrdb_seed`** on `hrdb27` for this window. That covers BYPASSRLS on `users` and `teams`, a residual reach of CONNECT to `postgres` and `template1` plus the pgcrypto functions, and its removal afterwards.
5. **Approval of the window.**
   - No backend or frontend running, and no other `hrdb_app` session. pgAdmin may stay idle.
   - Steps 7–12 must finish within **two hours**, because `hrdb_seed` expires on its own.
6. **The backend at this revision.** It refuses single Admin changes (409 `admin_replacement_required`), and its tests pass with `HRDB_EXPECTED_MIGRATION=0007` on a throwaway copy.

## Sequence

### Step 1: Stop the backend and confirm the window (read-only)
Stop the backend and the frontend dev server. Then confirm that no other client is connected:
```bash
PGOPTIONS="$RO" "$PG/psql" -X -w -h localhost -p 5433 -U postgres -d hrdb27 -At \
  -c "SELECT count(*) FROM pg_stat_activity WHERE datname = 'hrdb27' AND pid <> pg_backend_pid() AND backend_type = 'client backend'" \
  -c "SELECT system_identifier FROM pg_control_system()"
```
Expected: `0`, then `7716962089085607476`. That identifier is the `confirm_sysid` value for every write step below. If it differs, stop.

### Step 2: Fresh rehearsals and file checksums
```bash
bash tests/db/admin_invariant/run_admin_invariant_test.sh   # must end "42 passed, 0 failed", exit 0
bash tests/db/seed/run_seed_rehearsal.sh                    # must end "197 passed, 0 failed", exit 0
sha256sum -c db/CHECKSUMS.sha256                            # migrations 0001-0006 and their rollbacks unchanged
sha256sum db/migrations/20261212_0007_two_active_admins.sql db/rollback/20261212_0007_two_active_admins.down.sql \
  db/seed/run_seed.py db/seed/seed_initial_users.psql db/seed/provision_seed_role.sql db/seed/remove_seed_role.sql \
  db/seed/recover_initial_seed.sql scripts/db/verify_backup.sh scripts/db/data_digest.sql scripts/db/set-hrdb-app-password.ps1
```
Every value must equal the table in "Reviewed file checksums" below. Check them again right before steps 5, 7, 9, 10 and 12.

### Step 3 (you, as `postgres`): Fresh full backup, verified completely
```bash
B="C:/Users/Raghav/hrdb27-backups/hrdb27-pre-0007-seed-$(date +%Y%m%d-%H%M%S).dump"
"$PG/pg_dump" -Fc -w -h localhost -p 5433 -U postgres -d hrdb27 -f "$B"
(cd "$(dirname "$B")" && sha256sum "$(basename "$B")" > "$(basename "$B").sha256")
PGOPTIONS="$RO" "$PG/psql" -X -w -h localhost -p 5433 -U postgres -d hrdb27 -At \
  -f scripts/db/schema_fingerprint.sql -f db/evidence/baseline/inventory.sql -f scripts/db/data_digest.sql > "$B.expect"
BACKUP="$B" EXPECT="$B.expect" bash scripts/db/verify_backup.sh
```
The last command must print `VERIFY|OK|…`. It never touches port 5433. It:
1. compares the SHA-256;
2. reads every block of the archive;
3. restores it into a new throwaway cluster, after checking the SHA-256 again just before the restore;
4. compares the restored copy's fingerprint, inventory and per-table data digest with the live reading.

Only `constraints`, `database_acl` and `roles` may differ, all known restore artefacts. Record the path and SHA-256 in `db/README.md`.

### Step 4: Pre-0007 fingerprint (read-only)
```bash
PGOPTIONS="$RO" "$PG/psql" -X -w -h localhost -p 5433 -U postgres -d hrdb27 -At \
  -f scripts/db/schema_fingerprint.sql -f db/evidence/baseline/inventory.sql > audit-output/fingerprint-pre-0007.txt
diff db/evidence/baseline/fingerprint-post-0005-0006.txt audit-output/fingerprint-pre-0007.txt && echo IDENTICAL
PGOPTIONS="$RO" "$PG/psql" -X -w -h localhost -p 5433 -U postgres -d hrdb27 -At \
  -c "SELECT string_agg(rolname, ',' ORDER BY rolname) FROM pg_roles WHERE rolname !~ '^pg_'" > audit-output/roles-pre-seed.txt
```
This must print **IDENTICAL**: in particular `rows|0,0,0,0,0,0`, `google_sub_set=0` and `sessions=0`. Any difference: stop.

The fingerprint's `roles` line covers only `postgres` and `hrdb_app`, which is why the full role list is recorded separately.

### Step 5 (write, you, separate approval): Apply 0007
```bash
"$PG/psql" -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 \
  -f db/migrations/20261212_0007_two_active_admins.sql
```
Expected: exit 0, with exactly one line `NOTICE: migration 0007: exactly two active admins are required at commit; post-checks passed`, and no ERROR or WARNING.

The file refuses to run unless:
- it runs as `postgres` inside one transaction;
- 0006 is present and 0007 is absent;
- `users` is empty or has exactly two active Admins.

It takes `lock_timeout` 5 s on `users`, and its post-check verifies the lockdown and the three deferred triggers.

### Step 6: Post-0007 fingerprint (read-only)
Repeat step 4's first command into `audit-output/fingerprint-post-0007.txt`, then:
```bash
diff audit-output/fingerprint-pre-0007.txt audit-output/fingerprint-post-0007.txt
```
Exactly three lines may differ. This was measured on a restored copy:
- `triggers|06f89de40506b84e4ddd6f3a0d69b339`;
- `functions|accaa1391be7e86168519b1846900aef`;
- `constraints|…`, because the three constraint triggers add `pg_constraint` rows. On a restored copy this line differs anyway, so its live value can't be predicted.

Anything else: stop, and consider the rollback (below). `audit-output/fingerprint-post-0007.txt` is the reference for the seed steps.

After 0007 is live, the backend's default for `HRDB_EXPECTED_MIGRATION` (`backend/test/integration/authz.test.ts`) changes from `0006` to `0007`. That is a one-line code change, done after this step.

### Step 7 (write, you): Provision `hrdb_seed`
```bash
"$PG/psql" -X -w -h localhost -p 5433 -U postgres -d hrdb27 \
  -v confirm_target=hrdb27@5433 -v confirm_sysid=7716962089085607476 -f db/seed/provision_seed_role.sql
```
Expected:
- `SEEDROLE|CREATED|hrdb_seed on hrdb27@5433 (system identifier 7716962089085607476), valid until …, connection limit 1`;
- then `SEEDROLE|REACH|also connectable through PUBLIC: postgres, template1 …`.

Before creating anything, the script refuses if `hrdb_seed` exists, if `users` or `teams` has rows, or if the target or system identifier doesn't match.

Before committing, it verifies:
- the exact role attributes;
- the 8 column privileges, and no other table or schema privilege;
- every `pg_hba.conf` rule that could match `hrdb_seed` is `scram-sha-256` or `reject`, and the file has no error lines;
- no database beyond `postgres` and `template1` is connectable, and none allows CREATE;
- no SECURITY DEFINER or non-extension function outside `pg_catalog` is executable.

If any of these fails, nothing is left behind.

### Step 8 (write, you): Set its password
In your own PowerShell terminal:
```powershell
powershell -ExecutionPolicy Bypass -File scripts/db/set-hrdb-app-password.ps1 -AppRole hrdb_seed
```
- The prompt is masked. Use a fresh random password of at least 16 characters; it is never needed again.
- Only a SCRAM verifier reaches the server, over stdin. For that session, `log_statement=none` and `log_min_error_statement=panic`, so even a failed `ALTER ROLE` doesn't log the verifier.
- The entry is stored as `localhost:5433:hrdb27:hrdb_seed:…` in the password file in use.
- Expected: `VERIFIED: hrdb_seed authenticated successfully.`. PostgreSQL 19 may also print `WARNING: role password will expire soon`. That warning is expected, because the role expires in two hours.

### Step 9 (you, as `hrdb_seed`): Dry run (writes nothing)
```bash
python db/seed/run_seed.py dry-run --users C:/Users/Raghav/hrdb-seed/users.csv --teams C:/Users/Raghav/hrdb-seed/teams.txt \
  --psql "$PG/psql.exe" --host localhost --port 5433 --dbname hrdb27
```
Expected:
- `PREVALIDATE|OK|…`;
- `PREVALIDATE|SHA256|users <hex>|teams <hex>`. Record both values.
- `SEED|DRY RUN|VALID|92 users (2 admins, 6 EDs, 84 members) in 6 teams; nothing was written`.

If it reports `PREVALIDATE|…` or `SEED|ERROR|…` lines, those carry only line numbers and categories. The organisers correct the files, and you repeat this step. Never edit the scripts to make data pass.

### Step 10 (write, you, as `hrdb_seed`): Live run
Run this only with the **same** files. The runner refuses if either file's SHA-256 differs from the dry run's.
```bash
python db/seed/run_seed.py live --users C:/Users/Raghav/hrdb-seed/users.csv --teams C:/Users/Raghav/hrdb-seed/teams.txt \
  --psql "$PG/psql.exe" --host localhost --port 5433 --dbname hrdb27 \
  --confirm-target hrdb27@5433 --confirm-sysid 7716962089085607476 \
  --users-sha256 <users hex from step 9> --teams-sha256 <teams hex from step 9>
```
Expected:
- `SEED|COMMITTED|92 users (2 admins, 6 EDs, 84 members) in 6 teams`;
- six `SEED|TEAM|<name>|ED: 1|members: 14` lines.

Any other result means the transaction rolled back and nothing was stored. Confirm 0 rows with step 4's first command, then go to step 12.

### Step 11: Post-seed verification (read-only)
```bash
PGOPTIONS="$RO" "$PG/psql" -X -w -h localhost -p 5433 -U postgres -d hrdb27 -At \
  -f scripts/db/schema_fingerprint.sql -f db/evidence/baseline/inventory.sql > audit-output/fingerprint-post-seed.txt
diff audit-output/fingerprint-post-0007.txt audit-output/fingerprint-post-seed.txt
```
`hrdb_seed` still exists at this point, so exactly these lines may differ, as in rehearsal checks P12 and L4:
- `tables_owner_rls_acl`, `column_acl` and `schema_acl` (its grants);
- `rows|92,6,0,0,0,0`.

The relationship and health checks below must return `92|6|2|6|6|6|84|0|0` and then `0`:
```bash
PGOPTIONS="$RO" "$PG/psql" -X -w -h localhost -p 5433 -U postgres -d hrdb27 -At -F '|' -c "SELECT
  (SELECT count(*) FROM users), (SELECT count(*) FROM teams),
  (SELECT count(*) FROM users WHERE role = 'admin' AND team_id IS NULL AND is_active),
  (SELECT count(*) FROM teams t JOIN users u ON u.id = t.ed_id WHERE u.role = 'ed' AND u.is_active AND u.team_id = t.id),
  (SELECT count(*) FROM users WHERE role = 'ed'),
  (SELECT count(*) FROM (SELECT team_id FROM users WHERE role = 'member' AND is_active GROUP BY team_id HAVING count(*) = 14) x),
  (SELECT count(*) FROM users WHERE role = 'member'),
  (SELECT count(*) FROM users WHERE google_sub IS NOT NULL),
  (SELECT count(*) FROM users WHERE email !~ '^[a-z0-9._%+-]+@svce\.ac\.in\$')" \
  -c "SELECT count(*) FROM (SELECT t.id FROM teams t LEFT JOIN users u ON u.team_id = t.id AND u.role = 'ed' AND u.is_active
      GROUP BY t.id HAVING count(u.id) <> 1) x"
```
Also confirm 0 sessions.

### Step 12 (write, you): Remove `hrdb_seed`
Do this straight after step 11, and also after any failure from step 7 onwards.
```bash
"$PG/psql" -X -w -h localhost -p 5433 -U postgres -d hrdb27 \
  -v confirm_target=hrdb27@5433 -v confirm_sysid=7716962089085607476 -f db/seed/remove_seed_role.sql
```
Expected: `SEEDROLE|NOLOGIN|…`, then `SEEDROLE|REMOVED|hrdb_seed no longer exists on hrdb27@5433`.

The script first commits `NOLOGIN`, so no new session can start. If it reports `still has N open session(s)`, end that session (close the terminal or psql) and run it again.

Then remove the password-file entry, in PowerShell. This uses the same file that psql uses, and prints only the result, never the file's contents:
```powershell
$f = if ($env:PGPASSFILE) { $env:PGPASSFILE } else { Join-Path $env:APPDATA 'postgresql\pgpass.conf' }; $keep = @(Get-Content -LiteralPath $f -Encoding UTF8 | Where-Object { -not $_.StartsWith('localhost:5433:hrdb27:hrdb_seed:') }); [IO.File]::WriteAllLines($f, [string[]]$keep, (New-Object Text.UTF8Encoding($false))); if (Select-String -LiteralPath $f -SimpleMatch ':hrdb_seed:' -Quiet) { 'hrdb_seed entry STILL PRESENT' } else { "hrdb_seed entry removed from $f" }
```

### Step 13: Final fingerprint (read-only)
Repeat step 4's first command into `audit-output/fingerprint-final-seed.txt`, then:
```bash
diff audit-output/fingerprint-post-0007.txt audit-output/fingerprint-final-seed.txt
```
The **only** difference allowed is `rows|0,0,0,0,0,0` becoming `rows|92,6,0,0,0,0`. Every ACL line must be back to its post-0007 value, and the inventory must still read `google_sub_set=0|sessions=0`.

Then repeat step 4's role-list command into `audit-output/roles-final-seed.txt`. It must be identical to `audit-output/roles-pre-seed.txt`, with no `hrdb_seed`.

Record in `db/README.md`:
- the backup path and SHA-256;
- the file SHA-256s;
- the step 5 and step 10 output lines;
- the step 6, 11 and 13 results.

Record no emails or names.

### Step 14: Separately approved, afterwards
- Start the backend. **Each Admin's first sign-in is a new approval**, the F6.3 retest. Each Admin signs in with their own Google account.
- A sign-in writes one session and permanently links that account's Google identity.
- ED and Member sign-ins each need their own approval later.
- Remove the input files from `C:/Users/Raghav/hrdb-seed/`, or archive them as the organisers decide.

## Stop conditions
Stop and report, without improvising, if any of these happen:
- Step 1: another client is connected, or the system identifier differs.
- Step 2: a rehearsal fails, or a checksum differs.
- Step 3: `verify_backup.sh` does not print `VERIFY|OK`.
- Step 4: the fingerprint is not IDENTICAL.
- Step 5: 0007 refuses, or its output is anything but exit 0 with exactly one "post-checks passed" line.
- Step 6: any line other than the three predicted ones differs.
- Step 7: provisioning refuses, or a post-check fails. This includes a `pg_hba.conf` rule that would let `hrdb_seed` in without SCRAM: changing `pg_hba.conf` needs its own decision.
- Step 9: the dry run is not VALID.
- Step 10: anything other than COMMITTED.
- Step 11 or 13: any other line differs.
- Step 12: removal refuses twice.
- The two-hour window runs out. Run step 12, then start again from step 7. Never extend `VALID UNTIL`.

## Recovery (never during this task; each path needs your approval)

- **Steps 7–9, or step 10 fails.** Nothing was seeded, because the run is one transaction. Run step 12.
- **Step 10 committed, but step 11 finds a problem.** The post-check makes this very unlikely. First run step 12, removing `hrdb_seed`, which both paths require. Then choose one:
  - **Path A: delete the seeded rows.** Run as `postgres`, check mode first:
    ```bash
    "$PG/psql" -X -w -h localhost -p 5433 -U postgres -d hrdb27 \
      -v confirm_target=hrdb27@5433 -v confirm_sysid=7716962089085607476 -f db/seed/recover_initial_seed.sql
    "$PG/psql" -X -w -h localhost -p 5433 -U postgres -d hrdb27 \
      -v confirm_target=hrdb27@5433 -v confirm_sysid=7716962089085607476 -v mode=delete -f db/seed/recover_initial_seed.sql
    ```
    It refuses if any of these holds:
    - `hrdb_seed` exists, or another client is connected;
    - there are more than 92 users or 6 teams;
    - any user is inactive or linked to Google;
    - any session, contact, history row or upload exists;
    - any HR pitch row names a user.

    It deletes teams, then users, in one transaction, and checks they are empty. 0007 allows the empty state.
  - **Path B: restore the step 3 backup.** First check `sha256sum -c "$B.sha256"` again, then run exactly this command, **never with `-C`**:
    ```bash
    PGHOST=localhost PGPORT=5433 PGUSER=postgres "$PG/pg_restore" -d hrdb27 --clean --if-exists --single-transaction --exit-on-error "$B"
    ```
    Then repeat step 4. The fingerprint must equal `fingerprint-pre-0007.txt`, which means 0007 is gone too. Re-apply 0007 (step 5) before seeding again.

  Then fix the inputs and start again from step 7.

- **Rolling back 0007 itself** (separate approval):
  ```bash
  "$PG/psql" -X -w -h localhost -p 5433 -U postgres -d hrdb27 --single-transaction -v ON_ERROR_STOP=1 -f db/rollback/20261212_0007_two_active_admins.down.sql
  ```
  It drops the three triggers and the function, then checks they are gone. The Admin rule then exists only in the backend.

---

## Evidence (throwaway clusters only, 2026-12-12)

| Suite | Result |
|---|---|
| `tests/db/admin_invariant/run_admin_invariant_test.sh` | 42 passed, 0 failed |
| `tests/db/seed/run_seed_rehearsal.sh` | 197 passed, 0 failed (S0–S2, B1–B4, P0–P12 with P2b, M1–M4, R1–R9 with R7b and R7c, D1–D3, V1–V20 with W1–W16, L1–L9, X1–X18, A1–A4, C1–C19 with C3b, Z1–Z7, H1) |
| 0007 fingerprint effect, measured on a restored copy | `constraints`, `triggers`, `functions` only |

## Reviewed file checksums (SHA-256, 2026-12-12)

| File | SHA-256 |
|---|---|
| `db/migrations/20261212_0007_two_active_admins.sql` | `f3e5f6a572e9aec108ab5a0f4334667f9811762d72e433759527ffa8e5e64e08` |
| `db/rollback/20261212_0007_two_active_admins.down.sql` | `e9f4a30ea5d8b192413147b03d8989e2d1a989ef1e9bbfb1bc24c4705886d5de` |
| `db/seed/run_seed.py` | `c827760bb6c75e7c9cf90238ebd5c213368cc981312b078fe90ac8226e4b5537` |
| `db/seed/seed_initial_users.psql` | `73dc2dd3c22987c38c7f4122181b1e5401d5056161df3fd5f697b26832d128ea` |
| `db/seed/provision_seed_role.sql` | `322f71d21d91bdd4bc49dae64b117771d2ee081c2b739bf46b2f130c6f88b76a` |
| `db/seed/remove_seed_role.sql` | `2fee6841f6deb821d407ce1b02078397304328fd1175bbc6ca7ff7acd25bae07` |
| `db/seed/recover_initial_seed.sql` | `6c307ff3287b4ab8e998005ae2ec0182cb777eca7a86fa10dceb88faa0331ce5` |
| `scripts/db/verify_backup.sh` | `c64a99d175f12ba08f424e0fbddc5b67203a66002cca78705baf585db928e6c4` |
| `scripts/db/data_digest.sql` | `0f3bbb70d58b5b581349b146543f4d11b644950650b38f865af11719e4901239` |
| `scripts/db/set-hrdb-app-password.ps1` | `e078dd8267f2147b6701217bf2ddaaae46ff4ead86dd96e9565672455c5293ee` |

Any later edit to one of these files changes its value. The edited file then needs another review and a fresh step 2.
