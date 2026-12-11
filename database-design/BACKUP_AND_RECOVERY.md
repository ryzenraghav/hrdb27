# HRDB — Backup, Recovery and Season Lifecycle

Operational design for backups, restores and the end of a season. This is a procedure description, not a script or a CI configuration. The scheduler and the storage provider are still to be chosen. Values marked ⚠ depend on Q-57 or Q-59.

**Decisions this follows**
- **Q-33 (decided):**
  - Free-tier hosting.
  - Nightly automated `pg_dump` to private storage.
  - Retention, failure notifications and restore procedures documented.
  - Periodic restore tests.
  - **No reliance on managed backups from the host.**
- **Q-38 (decided):** clean start, no previous-season contacts, and an architecture that can archive a season later.

---

## 1. Targets

| Target | Value | Meaning |
|---|---|---|
| **RPO** (data you can lose) | ≤ 24 h | Nightly dumps. Manual dumps before risky operations shrink this further (§3.3) |
| **RTO** (time to be back up) | ≤ 4 h (recommended) | Measured in every restore test (§7) |
| Backup frequency | Nightly, around 02:30 Asia/Kolkata (Q-32) | Lowest usage |

The spec requires daily backups (R18). The host may offer backups of its own, but this design neither counts on them nor needs them.

## 2. What is backed up

| Included | Not included, and how it is recovered instead |
|---|---|
| The HRDB schemas `public`, `app` and `api`: tables, data, constraints, indexes, triggers, functions, views, RLS policies and grants | **Database roles** (`hrdb_api`, the app and job roles). `pg_dump` doesn't dump roles; they are created by the first migration (§5, step 3) |
| | **Extensions** (`pg_trgm`, etc.). Created by migrations before a restore |
| | **The host's own schemas** (on Supabase: `auth`, `storage`). HRDB stores no files. Sign-in links are rebuilt by first login (Q-59) |
| | **Secrets and configuration** (API keys, OAuth client). Kept in the host and CI secret stores and documented in the runbook, never in dumps |
| | **Migration history.** Already in git |

- **Format:** `pg_dump` custom format (compressed, and restorable selectively).
- **Snapshot:** `pg_dump` reads everything in one consistent snapshot by default. A dump taken during the day is still internally consistent.
- **RLS:** `pg_dump` turns row security off for its session. If the backup role can't bypass RLS, the dump **fails** rather than producing an incomplete backup. A misconfigured credential therefore fails loudly ⚠ Q-57.
- **Connection:** a session-mode connection (direct, or the pooler's session mode). Transaction-mode pooling doesn't fit `pg_dump`. The `pg_dump` client's major version must be at least the server's.

## 3. Backup jobs

### 3.1 Nightly job (scheduled CI job, e.g. GitHub Actions)

```text
1. Connect with the backup credential (CI secret) ⚠ Q-57.
2. Run pg_dump for the HRDB schemas, in custom format.
3. Check the archive: pg_restore --list must read it without error,
   and its size must be above a floor (an empty dump is a failure).
4. Write a manifest: timestamp, server and client versions, file size,
   SHA-256. The manifest holds no personal data.
5. Encrypt the dump ⚠ Q-57.
6. Upload the dump and manifest to private storage under
   daily/YYYY-MM-DD/.
7. Apply the retention policy (§4).
8. Signal success to the freshness monitor (§6).
Any failing step fails the job and triggers an alert. No partial files are kept.
```

### 3.2 Season-end archive
See §8.

### 3.3 Manual dumps
Same steps, stored under `manual/` and labelled with the reason. **Required before:**
- every schema migration;
- launch-day data loading;
- any maintenance that writes data with `hrdb.system_actor`;
- any restore. Taking a dump of the broken state first keeps evidence and allows a second attempt.

## 4. Retention ⚠ Q-57

| Set | Kept | Deleted by |
|---|---|---|
| Nightly | 14 days | Nightly job |
| Weekly (Sunday's nightly) | 8 weeks | Nightly job |
| Monthly (1st of the month) | Until the season ends | Season-end procedure |
| Manual (§3.3) | Until the season ends | Season-end procedure |
| Season-end archive | Until a retention decision is made at season end (§8) | Manually, by decision |

At the expected size (≤ 50,000 contacts plus history), a compressed dump is a few MB, so this policy needs well under 1 GB.

**Why not keep everything:** backups hold students' and HRs' personal data. Keep only what recovery needs.

## 5. Restore procedures

### 5.1 Pick the right kind of recovery

| Situation | Approach |
|---|---|
| A few records are wrong (a bad bulk reassign, mistaken deletes) | **Don't restore over production.** Restore into a scratch database, read the correct values from there, and fix forward in production through the normal functions or a maintenance transaction with `hrdb.system_actor`. History stays append-only, so the correction appears as new events. |
| The database is corrupted or emptied, and the project still exists | Full restore into the same project (§5.2) |
| The host project is lost or deleted | Full restore into a new project (§5.2), plus sign-in relinking (§5.3) |

### 5.2 Full restore

```text
1. Stop writes: put the app in maintenance mode.
   Take a manual dump of the current state if anything is readable (§3.3).
2. Choose the dump. Check its SHA-256 against the manifest, then decrypt it.
3. Prepare an EMPTY target database: run the role and extension migrations
   (create hrdb_api, the app and job roles, and pg_trgm).
   Run no table migrations. The dump brings all of those.
4. pg_restore the full dump (schema and data).
   pg_dump writes triggers after the data, so guard and history triggers
   don't fire on restored rows. History isn't duplicated or rejected.
5. Verify (the checks are the same as in §7.2).
6. New project only: relink sign-ins (§5.3).
7. Record the restore: one audit_log row 'system.maintenance' with
   system_actor 'maintenance:<initials>:restore <dump date>'.
8. Reopen the app. Tell users the restore point: changes made after it
   must be redone, and uploads from that window can be repeated.
```

### 5.3 Sign-ins after a restore into a new project ⚠ Q-59
The new project's sign-in provider issues new user ids, so every `users.auth_user_id` is now wrong.
- **Recommended (Q-59a):** in one maintenance transaction with `hrdb.system_actor` set and `hrdb.relink_ok = 'on'`, set every `auth_user_id` to NULL. `users_guard` allows exactly this change and nothing else, and each row is audited as `user.unlinked`. At their next sign-in, users relink by email through the normal first-login path.
- No one needs to be re-seeded: roles, teams and contact ownership are all keyed on HRDB's own `users.id`, which the dump preserves.

## 6. Failure notifications

| Signal | Detects | Who is told |
|---|---|---|
| **Job failure**: the CI job's own failure notification | Dump, check, encryption or upload errors; the host paused or unreachable | Backend lead and the named deputy |
| **Freshness check**: separate from the backup job; alerts if the newest backup is older than 26 h | A schedule that stopped running. Some CI services disable schedules in inactive repositories, and a cancelled or never-started run sends no failure email | Same people |
| **Size anomaly**: alert if a dump is below 50% of the previous one | Accidental mass deletion, or a dump missing a schema | Same people |

**Response:** fix within one working day. After two consecutive missed nights, take a manual dump right away (§3.3) while the cause is investigated.

## 7. Restore testing

### 7.1 When
⚠ Q-57:
- before launch;
- after every schema migration;
- monthly during the season.

### 7.2 How
1. Restore the latest nightly dump into a **scratch database**, never the production project. A local PostgreSQL (e.g. Docker) or a separate free project both work. Follow §5.2 steps 2 to 5.
2. Checks:
   - `pg_restore` finished with no errors.
   - Row counts per table are plausible: `contact_statuses` = 10; `teams` = 6 (Q-1); `users` ≥ 7; contacts, history and audit rows are non-zero after launch.
   - Constraints are intact: no `NOT VALID` constraints; the unique indexes exist.
   - RLS is enabled on every table in `public`, and the policies exist.
   - The `api.*` functions are owned by `hrdb_api`.
   - The security tests from `SECURITY_AND_PERMISSIONS.md` §10 that can run without the app pass.
   - Time the whole restore. It must fit the RTO (§1).
3. Drop the scratch database. It contains personal data.
4. Record the result in a restore-test log in the repository: date, dump date, duration, pass or fail, issues. **The log holds no personal data.**

A failed restore test is treated like a failed backup: alert, fix, and re-test.

## 8. Season lifecycle and archival (Q-38)

### 8.1 Season start (this season)
- **Clean database:** schema from migrations; reference data (`contact_statuses`, HR Pitch text); teams and users from the seed (`USER_SEEDING.md`).
- **No import of previous-season contacts** (hr-database26).
- **Consequence:** last season's blacklisted HRs aren't known to HRDB27, so they can be added again until someone blacklists them again. Loading last season's blacklist would be a separate decision; it isn't planned.

### 8.2 Season end (future procedure; no schema change needed)

```text
1. Freeze: the Admin announces the end date. After it, put the app in
   read-only or maintenance mode (or deactivate all non-Admin users).
2. Final export, if the organisers want one (Admin export).
3. Season-end archive: manual dump (§3.3) stored under
   archive/hrdb<season>-final/ with its manifest.
4. Restore-test the archive (§7.2). An archive that was never restored
   isn't an archive.
5. Retention decision for the archive (keep for N months or years, or
   delete). It is personal data, so keep it no longer than needed.
   Decide this at season end; no default is assumed here.
6. Next season: a NEW database from the migrations, plus a new seed.
   Nothing is carried over unless a new decision says otherwise.
```

### 8.3 Why the architecture already supports archival
- **One database per season.** Nothing references another season, so a dump of the database is a complete archive.
- **Append-only history and audit, and soft-deleted contacts.** Everything that happened is still in the database at season end.
- **Attribution (Q-54).** Every row names who made it, so the archive is self-explanatory without the live sign-in provider.
- **Ids, not names, in history**, with user rows never deleted. An archive restored years later still resolves every reference.
- **What would need a schema change:** keeping several seasons in one database, for example to compare seasons in the app. That needs a `season` column on teams and contacts, plus season-scoped uniqueness. Not planned; this would be a new decision.

## 9. Security of backups

- Backups contain the same personal data as the database. The same privacy rules apply (`SECURITY_AND_PERMISSIONS.md` §9).
- **Encrypted before upload** ⚠ Q-57. The storage is private, with no public or shareable links. Access is limited to the backend lead and the named deputy.
- **The backup credential** is a CI secret, never in the repository ⚠ Q-57.
- **Restores and relinking** are maintenance operations. They are recorded as `system.maintenance` and `user.unlinked` in `audit_log` (Q-54, Q-59).
- **Scratch restores** are deleted after each test (§7.2).

## 10. Decisions needed

- **Q-57:** retention, storage location, encryption, backup credential, alerts and restore-test cadence (recommended values are shown above).
- **Q-59:** how sign-ins are relinked after a restore into a new project (recommended: maintenance-only unlink).
