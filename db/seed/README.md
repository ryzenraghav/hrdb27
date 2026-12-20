# Initial user seed for `hrdb27`

This folder holds the files that load the first 92 users and 6 teams into the empty live database. **Nothing here has been run on `hrdb27`.** The live procedure, with its approvals, is in [`db/plans/20261212_initial_user_seed.md`](../plans/20261212_initial_user_seed.md).

| File | Run by | Purpose |
|---|---|---|
| `run_seed.py` | the owner, connecting as `hrdb_seed` | **The only supported entry point.** It checks both files' structure on the client, prints their SHA-256 values, and binds a live run to the dry run's values. Then it runs `seed_initial_users.psql` on a private copy of the files. |
| `seed_initial_users.psql` | `hrdb_seed`, through `run_seed.py` | Validates every rule and, on a live run, inserts everything in one transaction. Refuses to run without the runner. |
| `provision_seed_role.sql` | the database owner, as the cluster superuser | Creates the temporary role `hrdb_seed` with only the privileges below, then checks them, `pg_hba.conf` and the role's reach |
| `remove_seed_role.sql` | the database owner, as the cluster superuser | Race-safe removal: `NOLOGIN` first, then revoke, `DROP OWNED`, `DROP ROLE` and a post-check |
| `recover_initial_seed.sql` | the database owner, as the cluster superuser | Recovery path A: checks (default) or deletes the seeded users and teams, and only if nothing else exists |

Tests: `tests/db/seed/run_seed_rehearsal.sh` builds a throwaway copy of `hrdb27` (PostgreSQL 19, UTF8, `English_India.1252`, SCRAM only, migrations 0005–0007) and runs every check below against it. `tests/db/seed/make_seed_inputs.py` writes the synthetic inputs it uses.

This replaces the Supabase-era `supabase/seed/seed_users.psql`, which can't be used: it depends on an `app.seed_users` function and an `app` schema that `hrdb27` does not have.

## Prerequisite: migration 0007 (Q-18)

Q-18 was revised and approved on 2026-12-12: HRDB must **always have exactly two active Admins**. This is permanent and enforced by `db/migrations/20261212_0007_two_active_admins.sql`, which is applied before the seed under its own approval. At COMMIT it accepts only "no users" or "exactly two active Admins". The seed inserts both Admins in its single transaction, so it satisfies the rule, and its post-check verifies it too. After the seed, Admins can only be changed through an atomic replacement (`POST /api/admin-replacements`). There is no shared login: each Admin signs in with their own Google account.

## Inputs

Keep both files **outside the repository and outside OneDrive**, for example in `C:/Users/Raghav/hrdb-seed/`. They contain personal data.
- `.gitignore` only stops a commit. OneDrive still uploads every file saved under `Desktop/hrdb27`.
- Give the paths with forward slashes.

**Team list** (`--teams`): the 6 team names, one per line, UTF-8.
- Each name can be up to 100 characters.
- Names must be unique, ignoring case.
- Spaces are trimmed, Unicode space characters (no-break space and others) become a plain space, and runs of spaces are collapsed to one.
- The spelling in this file is the spelling stored in the database.

**Users** (`--users`): a UTF-8 CSV.
- The header must be exactly `email,name,role,team`. Any column order and any letter case is accepted.
- There must be 92 data rows:

| role | team | count |
|---|---|---|
| `admin` | empty | exactly 2 |
| `ed` | a name on the team list | exactly 1 per team (6) |
| `member` | a name on the team list | exactly 14 per team (84) |

**Structure, checked by `run_seed.py` before anything reaches the database:**
- Each file is at most 1 MiB and at most 1,000 records.
- Strict UTF-8, with a BOM allowed only at the very start.
- No NUL byte and no bare CR.
- Line endings are either all LF or all CRLF.
- No blank line and no `\.` line.
- RFC 4180 quoting: a field containing a comma must be in double quotes, and a doubled quote is a literal quote. A quoted field may **not** span lines, so a stray quote or text after a closing quote is refused.
- 4 fields per users row and 1 per team line.

Errors name only the file, the line number and a category, never the content.

**Rules, checked by the database script:**
- **Email** is lowercased and trimmed. It must match `^[a-z0-9._%+-]+@svce\.ac\.in$`, be at most 255 characters, and be unique. Non-ASCII, spaces, a second `@` or another domain are all refused.
- **Name** is cleaned like team names. It is required and can be up to 150 characters.
- **Name and team values** may not contain control characters (tab, CR, LF and C1 included), a soft hyphen, zero-width characters, bidirectional controls, line or paragraph separators, the word joiner or invisible operators, or a BOM. Tamil and other scripts are accepted.
- **Role** is lowercased and must be `admin`, `ed` or `member`.
- **Team** is matched to the list ignoring case and extra spaces. Admins have none.

These rules reflect Q-1 (6 teams, 6 EDs), Q-17 (14 members per team) and Q-18 as revised on 2026-12-12 (exactly 2 Admins).

## What the run does

```bash
python db/seed/run_seed.py dry-run --users C:/Users/Raghav/hrdb-seed/users.csv --teams C:/Users/Raghav/hrdb-seed/teams.txt \
  --psql "C:/Program Files/PostgreSQL/19/bin/psql.exe" --host localhost --port 5433 --dbname hrdb27
python db/seed/run_seed.py live    ...same arguments... \
  --confirm-target hrdb27@5433 --confirm-sysid <system identifier> --users-sha256 <from the dry run> --teams-sha256 <from the dry run>
```

1. **Runner (`run_seed.py`).**
   - Reads each file once and checks its structure.
   - Prints `PREVALIDATE|SHA256|users <hex>|teams <hex>`.
   - **A live run is refused** unless `--users-sha256` and `--teams-sha256` equal the files' current hashes, which binds it to what the dry run checked. It also needs `--confirm-target` and a numeric `--confirm-sysid`.
   - Writes the checked bytes to a new private temporary folder, re-hashes them, and runs psql on those copies.
   - Runs psql with an argument list, never a shell: `-X -w -U hrdb_seed`.
   - Removes every `PG*` and `PSQLRC` variable from psql's environment except `PGPASSFILE`.
   - Deletes the temporary folder whatever happens.
   - Exit codes: 0 when the run succeeds, 2 when refused, and psql's own code otherwise.
2. **Refuse early (database script).** The run stops unless:
   - both the session user and the current user are `hrdb_seed`;
   - the role is not a superuser and has BYPASSRLS;
   - the runner's `prevalidated=yes` and both 64-hex hashes are present;
   - `dry_run` is exactly `true` or `false`;
   - for a live run, `confirm_target` equals `<database>@<port>` of the actual connection **and** `confirm_sysid` equals the cluster's system identifier. A copy answering on the same name and port is refused.
3. **Lock.** `users` and `teams` are locked in `SHARE ROW EXCLUSIVE` mode with `lock_timeout` 10 s. If either table already has rows, the run is refused: this seed only works on an empty database.
4. **Validate everything.** Every error is collected with its line number, in the form `SEED|ERROR|row 6|email repeats row 5`, and teams appear as "team list line N". If there is any error, the transaction is aborted.
5. **Dry run** (the default). Reports `SEED|DRY RUN|VALID|…` and rolls back. Nothing is inserted, not even temporarily.
6. **Live run.** Inserts in this order:
   1. admins (no team);
   2. EDs (no team yet);
   3. teams, each with its ED;
   4. each ED's `team_id`;
   5. members.

   This is the order the live triggers need:
   - `validate_team_ed` requires an existing, active ED before a team can name it;
   - the backend's C4 invariant expects `users[team.ed_id].team_id = team.id`;
   - `enforce_team_membership_rules` caps a team at 14 active members;
   - migration 0007 checks for exactly two active Admins at COMMIT.
7. **Post-check before COMMIT.** The run verifies all of the following:
   - 92 users and 6 teams;
   - every stored email, name, role and team equals the file;
   - the teams equal the list;
   - 2 active Admins with no team;
   - each ED leads exactly the team they belong to;
   - 14 active members per team;
   - no `google_sub`;
   - every email matches the strict rule;
   - every user is active.

   Any difference rolls everything back. Team names are printed (`SEED|TEAM|…`) only after the commit.

`google_sub` is never set. Each person's Google identity is linked the first time they sign in, by `hrdb_auth.login_google`.

### What is printed, and what the server log can hold (H1)

- **Client output** has no emails, names or team names, except the `SEED|TEAM` lines after a successful commit.
  - psql runs with `VERBOSITY terse` and `SHOW_CONTEXT never`, so a database error shows only its first line.
  - The rehearsal checks 41 invalid inputs and finds no synthetic personal data in any output (V20).
- **The server log.** Live `hrdb27` runs with `log_statement=none`, `log_min_error_statement=error` and `log_error_verbosity=default`. Under those settings:
  - **A failed statement's text is logged.** The seed's statements carry no file content: values reach the server only through `\copy` data and temporary tables. Error messages contain only line numbers and categories.
  - The rehearsal runs with these settings, scans the whole server log for synthetic emails, names and the domain, and finds none (H1).
  - **Not covered:** a `COPY` data error. The prevalidator makes one very unlikely. If one did occur, PostgreSQL logs a CONTEXT line naming the COPY line, which can include that line's content. If any error is logged during the live window, inspect the server log for that time, and remove the entry if it holds personal data.
- **PostgreSQL 19 warning.** Because `hrdb_seed` expires within two hours, every sign-in as it prints `WARNING: role password will expire soon`, followed by a DETAIL line. This is expected and harmless. It does not change the exit code.

## Why a temporary role, and why BYPASSRLS

Every policy on `users` and `teams` is `TO hrdb_app`, and RLS is enabled. Any other role that is not the owner is therefore refused every row. `hrdb_app` itself can only write as a signed-in Admin, and the database has no users yet. So the first write needs a role that is not bound by those policies.

| Option | Why not |
|---|---|
| `postgres` | Ruled out: a superuser can do anything, including things the seed must never do |
| Elevating `hrdb_app` | Ruled out: the running application's role would keep, or could misuse, the extra power |
| Temporary policies for a seed role | Changes RLS on the live database, even if only briefly |
| A SECURITY DEFINER seed function | A schema change: a new migration in the live database |
| **Temporary `hrdb_seed` role** (chosen) | No schema, policy or grant to `hrdb_app` changes. It exists for one session and is dropped afterwards. |

### What `hrdb_seed` can do

`hrdb_seed` is created with:
- `LOGIN`, `CONNECTION LIMIT 1`, and `VALID UNTIL` two hours after creation;
- `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT`;
- `BYPASSRLS`;
- membership of no role.

It is granted:

| Privilege | Why |
|---|---|
| `USAGE ON SCHEMA public` | To name the tables |
| `SELECT ON users, teams` | Validation, the emptiness check and the post-checks. The team triggers also read these tables. |
| `MAINTAIN ON users, teams` | Only so it can `LOCK TABLE`. MAINTAIN gives no data access. |
| `INSERT (name, email, role, team_id) ON users` | Inserting users. `id`, `is_active`, `created_at` and `google_sub` are excluded. |
| `UPDATE (team_id) ON users` | Step 6.4, setting each ED's team. It also lets `validate_team_ed` lock the ED's row. |
| `INSERT (name, ed_id) ON teams` | Step 6.3 |
| `UPDATE (name) ON teams` | Never used by the seed. It is required because the member-cap trigger locks team rows `FOR UPDATE`. The post-check confirms the team names. |

BYPASSRLS only matters where the role also has table privileges, which is `users` and `teams`.

`hrdb_seed` has no privileges on any of the following:
- `contacts`, `status_history`, `uploads` or `hr_pitch`;
- the schema `hrdb_auth`, which holds sessions;
- DELETE, TRUNCATE, TRIGGER or REFERENCES;
- CREATE in `public` or on any database;
- setting `google_sub`, `is_active` or `role` on existing rows, or changing a team's ED.

The rehearsal confirms each of these refusals (X1–X18).

### Provisioning checks and residual reach (M3, L2)

Before it commits, `provision_seed_role.sql` refuses unless every one of these holds:
- **Sign-in is password-only.** Every `pg_hba.conf` rule that could match `hrdb_seed` uses `scram-sha-256` or `reject`. This covers rules for user `all`, for `hrdb_seed`, or a `/regex`, on any non-replication database. `pg_hba.conf` itself must have no error lines. `VALID UNTIL` is enforced only for password sign-in, so a `trust`, `peer` or `md5` path would defeat the expiry or weaken it.
- **Databases.** The role could connect to no database other than the target and the allowed list, `postgres,template1`. Those two come from PUBLIC's default CONNECT, as on live; the list is set by `-v allowed_other_databases=`. It has CREATE on no database.
- **Functions.** It can execute no function outside `pg_catalog` that is SECURITY DEFINER or not part of an extension. Trigger functions are excluded, because they can't be called directly.

It prints the residual reach as `SEEDROLE|REACH|…`.
- On live, that is CONNECT to `postgres` and `template1` (no tables of ours) and EXECUTE on the 37 pgcrypto functions.
- It also keeps PUBLIC's default TEMP.

This reach is accepted for a two-hour, one-connection role. Its remaining powers until removal (I1) are:
- MAINTAIN, which also allows `VACUUM FULL`, `CLUSTER` and `REINDEX` on `users` and `teams`. That is an availability risk, not a data risk.
- `UPDATE (team_id)` on `users` and `UPDATE (name)` on `teams`.

Keep the window short.

### Password and removal

- **Setting the password.** The provisioning file sets **no password**. The owner then runs `scripts/db/set-hrdb-app-password.ps1 -AppRole hrdb_seed`, which accepts only `hrdb_app` or `hrdb_seed`. The script:
  - prompts with masked input;
  - sends only a SCRAM verifier over stdin, with `log_statement=none` and `log_min_error_statement=panic` for that session, so that even a failed `ALTER ROLE` doesn't write the verifier to the server log (I3);
  - stores the password in the password file and verifies the login.
- **Removal is race-safe (L3).** `remove_seed_role.sql` first commits `ALTER ROLE hrdb_seed NOLOGIN`, so no new session can start. It then refuses while any session remains. Finally, in one transaction, it refuses if the role owns anything, then revokes every grant, runs `DROP OWNED BY` and `DROP ROLE`, and checks that the role is gone.
- **The password-file entry.** Afterwards, the owner deletes the `hrdb_seed` line from the password file that was actually used: `$env:PGPASSFILE` if set, otherwise `%APPDATA%\postgresql\pgpass.conf`. The plan's command honours both.
- **What the rehearsal checks:**
  - provisioning changes only the fingerprint's grant lines, so `postgres` and `hrdb_app` are untouched (P12);
  - seeding changes only the data line (L4);
  - removal works with a session still open (Z1–Z3);
  - after removal, the only fingerprint change since before provisioning is the seeded data (Z5);
  - the cluster's role list is exactly what it was before (C19).

## Target confirmation (I2)

Every script that writes to the live database needs both values below. The value is checked inside the database against the actual connection.
- `confirm_target=<database>@<port>`
- `confirm_sysid=<cluster system identifier>`

The scripts are the provisioning, the live seed, the removal and recovery. Read the identifier beforehand with this read-only query:
```sql
SELECT system_identifier FROM pg_control_system();
```

## Recovery

- **Path A, `recover_initial_seed.sql`.** In `-v mode=check`, the default, it only reports. `-v mode=delete` deletes the seeded users and teams in one transaction. It runs as the superuser and needs the target confirmation. It refuses if any of these holds:
  - `hrdb_seed` still exists, or another client is connected;
  - there are no users or teams, more than 92 users, or more than 6 teams;
  - any `google_sub` is set, or any user is inactive;
  - any session, contact, history row or upload exists;
  - any HR pitch row names a user.

  Deleting every user is allowed by 0007, because an empty `users` table is the bootstrap state.
- **Path B, restore the pre-seed backup** with exactly this command, never with `-C`:
  ```
  pg_restore -d hrdb27 --clean --if-exists --single-transaction --exit-on-error <backup.dump>
  ```
  Pass the connection through `PGHOST`, `PGPORT` and `PGUSER`. Recheck the backup's SHA-256 immediately before running it.
- Both paths are rehearsed on the throwaway, never on live:
  - every refusal (C1–C19);
  - path A, followed by a fresh seed;
  - path B, verbatim: a damaged archive leaves the data unchanged, and a good one restores the pre-seed fingerprint.

## Rehearsal

```bash
bash tests/db/seed/run_seed_rehearsal.sh   # Git Bash; needs PostgreSQL 19 and the approved pre-0005/0006 backup
```

Guards (L8): before it does anything, the rehearsal refuses
- a port that is not a number from 1024 to 65535, is 5433, or is already in use;
- a work folder that already has files in it, is inside the repository (compared ignoring case), or is under OneDrive.

It then:
- creates a new SCRAM-only cluster on `127.0.0.1:5499` with a random superuser password kept in a private password file;
- restores the approved backup, checking its SHA-256, and applies 0005, 0006 and 0007, checking their SHA-256s;
- compares the result with the live baseline fingerprint;
- runs the checks;
- stops the cluster and deletes its data and the synthetic inputs (`KEEP=1` keeps them).

It exits 0 only if every check passes.

## Two-admin seed: local testing only

`run_admin_seed.py` with `seed_admins_only.psql` loads **only the two admins** into an empty copy of `hrdb27` used for local testing. **Never use it on production.** Production uses the full seed above, which is unchanged.

```bash
python -I db/seed/run_admin_seed.py check   --users C:/Users/Raghav/hrdb-seed/users.csv
python -I db/seed/run_admin_seed.py dry-run --users C:/Users/Raghav/hrdb-seed/users.csv --host localhost --port 5433 --dbname hrdb27
python -I db/seed/run_admin_seed.py live    --users C:/Users/Raghav/hrdb-seed/users.csv --host localhost --port 5433 --dbname hrdb27 \
  --confirm-target hrdb27@5433 --confirm-sysid <id> --users-sha256 <hex from the dry run>
```

**Input:** the users CSV only, header `email,name,role,team`, with exactly 2 rows. Both rows must have role `admin`, a name, an `@svce.ac.in` email that differs from the other row's, and an empty team. The email, name and character rules are the full seed's. A third row, an ED or member row, a duplicate, a missing name or a team is refused.

**Kept from the full seed:**
- The runner reuses `run_seed.py`'s structural check, SHA-256 binding, private copy and cleaned environment, loading it from the file without changing it.
- The script runs only as the temporary `hrdb_seed` role, provisioned and removed with the same `provision_seed_role.sql` and `remove_seed_role.sql`.
- It works on an empty database only, in one transaction, and a dry run comes first.
- A live run must confirm the database, port and system identifier.
- Errors never print an email or a name.

**Added for this mode:**
- **Local-target marker.** The script refuses unless the database carries the setting `hrdb.admin_seed_target = '<database>@<port>:<system id>'` for this exact server, set with `ALTER DATABASE … SET`. A session `SET`, `PGOPTIONS` or `ALTER ROLE` does not count. Production is never marked. Remove the marker after use with `ALTER DATABASE … RESET hrdb.admin_seed_target`.
- **Production port.** Both the runner and the script refuse port 5432, the pilot VM's port.
- **Invariant and audit required.** The script refuses unless the 0007 two-active-admins triggers and the 0009 users audit trigger are present and enabled. The commit is therefore still checked by 0007 and recorded in `audit_log` as `db:hrdb_seed`.

**Test:** `bash tests/db/seed/run_admin_seed_test.sh` runs on a throwaway cluster (default port 5495) at release level 0013, with synthetic inputs. It never uses ports 5432, 5433 or 5491.

## Production admin bootstrap, then the full roster

Added 2026-12-20. It lets the two approved admins sign in on production before the other 90 users exist. It is separate from the local-testing two-admin seed above: it shares no code with it, needs no marker, and does refuse a different admin pair.

**1. Bootstrap** (`run_bootstrap_admins.py` + `bootstrap_admins.psql`) adds exactly the two approved admins to an **empty** `hrdb27`.

```bash
python -I db/seed/run_bootstrap_admins.py pin   < approved-emails.txt     # two lines; prints the pin
python -I db/seed/run_bootstrap_admins.py check --users admins.csv
python -I db/seed/run_bootstrap_admins.py dry-run --users admins.csv --host 127.0.0.1 --port <port> --dbname hrdb27 \
  --approved-admins-sha256 <pin>
python -I db/seed/run_bootstrap_admins.py live    --users admins.csv --host 127.0.0.1 --port <port> --dbname hrdb27 \
  --approved-admins-sha256 <pin> --users-sha256 <hex from the dry run> --confirm-target hrdb27@<port> --confirm-sysid <id>
```

- **Input:** the users CSV with exactly 2 rows, both `admin`, a name, an empty team; the full seed's email and name rules.
- **The pin** is the SHA-256 of the two approved emails, lowercased, trimmed, sorted bytewise and joined by one newline.
  - **It is an identity-pair consistency check. It is not a secret, a password, or an authentication or authorisation mechanism**: anyone who knows the two emails can compute it.
  - It only ties a run to the pair recorded in the owner's approval, so a file naming any other pair is refused, as is a missing or mismatched pin.
  - Who may write is decided elsewhere: by the superuser-provisioned seed role, the server's SCRAM sign-in, and the database, port and system identifier confirmation.
  - The `pin` mode reads the emails from stdin, so they never appear on a command line.
  - Keep the pin outside Git only because it is derived from two email addresses (personal data), not because it protects anything.
- **Kept from the full seed:** structural prevalidation, SHA-256 binding, a private copy of the file, the temporary `hrdb_seed` role, one transaction, dry run first, target and system identifier confirmation, no email or name in any message.
- **Added:**
  - The runners refuse a connection string, URI or host list in `--host` or `--dbname`. psql also runs without `PGHOSTADDR`, `PGSERVICEFILE` or `PGSYSCONFDIR`, in addition to the variables the full seed already removed. The database script still confirms the server it actually reached.
  - It refuses unless triggers fire (`session_replication_role = origin`).
  - It refuses unless the 0007–0013 safeguards are present and enabled: the two-active-admins invariant, users and teams audit, admin actor guard, admins own no contacts, deactivation handover. It also refuses if any trigger on `users` or `teams` is disabled. It checks this again after it locks `users` and `teams`, and a trigger cannot be disabled while that lock is held.
- **Repeat:** a database that already holds exactly the approved pair and nothing else is refused as `ALREADY BOOTSTRAPPED`, with nothing written. Any other non-empty database is refused.
- **Audit rows:** `hrdb_seed` cannot read `audit_log`, so the script does not re-read the audit rows. They are guaranteed by the required, firing `trg_users_audit`, and the owner checks them afterwards, read-only: 2 `user.created` rows by `db:hrdb_seed`.

**2. The full roster later** is `run_seed.py` with `--after-bootstrap --approved-admins-sha256 <pin>`, on both `dry-run` and `live`.

The seed role is removed after the bootstrap. Provision it again for this step with `provision_seed_role.sql -v after_bootstrap=yes`. Default provisioning refuses once `users` has rows. With `after_bootstrap=yes` it accepts only the bootstrapped state: no teams, and exactly 2 users, both active admins without a team. Its privilege post-check is unchanged. The input is the same full 92-user roster and team list as before, and every rule of the full seed still applies.

- **Required state:** exactly 0 teams and exactly 2 users. Both must be active admins without a team, equal (email and name) to the file's two admin rows, and the approved pair.
- **What a live run does:** it inserts only the 6 EDs, 6 teams and 84 members. At the end the two admin rows must be byte-for-byte unchanged; their Google link, timestamps and sessions from signing in are kept.
- **Safeguards:** the same trigger checks as the bootstrap apply.
- **Without `--after-bootstrap`:** nothing changes, and an empty database is required. `--approved-admins-sha256` alone is refused.

**Recovery:**
- **A failed run:** both steps run in one transaction, so a failure leaves nothing behind.
- **A wrong bootstrap that committed, before anyone signed in:** remove the role, stop the backend, then run `recover_initial_seed.sql` in check mode and then `mode=delete`. This empties `users`; provision again and re-run the bootstrap.
- **After any sign-in:** `recover_initial_seed.sql` refuses (Google identity linked, sessions exist). Restore the backup taken just before the step, with the backend stopped:

  ```
  pg_restore --clean --if-exists --single-transaction --exit-on-error
  ```

  The test rehearses each of these paths.

**Test:** `bash tests/db/seed/run_bootstrap_test.sh` runs on a throwaway cluster (default port 5494) at release level 0013, with synthetic inputs. It covers:
- the pinned checksums (`db/seed/CHECKSUMS.sha256`) and the pin mode;
- what `hrdb_seed` cannot do: create objects, read the audit log or `hrdb_auth`, extend its validity, stop triggers, change roles, write `is_active` or `google_sub`, delete, or grant itself more;
- runner refusals of connection strings, and the stripped environment;
- refusals: wrong role, no runner, no pin, wrong target or system identifier, triggers not firing, any disabled trigger;
- invalid identities;
- rollback after the inserts (an injected failure);
- the bootstrap, its repeat, and the invariant;
- the production role lifecycle (removed after the bootstrap, provisioned with `after_bootstrap=yes` for the roster);
- recovery before sign-in;
- both admins signing in, then the post-sign-in refusal of recovery;
- continuation refusals, then the continuation's dry run, rollback, live run and repeat;
- `verify_release.sql` with `expect_seed=on`;
- one creation audit row per user and per team;
- sessions kept exactly;
- restoring the pre-continuation backup;
- no personal data in output or the server log.

## Pinned seed files

`db/seed/CHECKSUMS.sha256` pins the reviewed bytes of every seed script that can write users: the full seed, its role scripts, the recovery script, and the bootstrap. Verify with `sha256sum -c db/seed/CHECKSUMS.sha256` from the repository root. `.gitattributes` keeps these files byte-exact.

Any change to one of these files must update its line in the same reviewed change. The tests (`run_admin_seed_test.sh` S3, `run_bootstrap_test.sh` S0) fail on any file that does not match its pin.

The table in `db/plans/20261212_initial_user_seed.md` records the values reviewed on 2026-12-12, and is kept as history.
