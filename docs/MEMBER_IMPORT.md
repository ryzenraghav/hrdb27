# Importing members from a CSV file

Admins only: **Users → Import members**. One file adds the members of one team.

**Status (24 December 2026):** built and tested locally. Not deployed, and nobody has been imported.

## The file

```
name,email
Asha K,2024cs0001@svce.ac.in
```

- Save it as **CSV UTF-8**. UTF-8 and UTF-16 with a byte-order mark and Excel's Windows-1252 are also read.
- Headers such as `Full Name`, `Mail ID` and `Email Address` work, so a Google Forms export can be used. Other
  columns are ignored and listed on the page.
- An optional `team` column must name the team chosen on the page.
- At most 5,000 rows are read; the team's free places (14 active members at most) are the real limit.

## Rules

| Blocks the whole file | Only a warning |
|---|---|
| Missing name, or a name that is a number, an email or a formula, or has hidden characters | The same name twice in the file |
| Missing or invalid email, or not `@svce.ac.in` | A name already in HRDB under another email |
| The same email twice in the file | An email not in the usual form (`2024cs0001@svce.ac.in`) |
| Someone already in HRDB, with any role, active or not | |
| A `team` cell naming another team | |
| A `role` cell saying anything but `member` | |
| More people than the team has places for | |

A mistyped email that still looks normal cannot be detected. Check the list against the college's own.

## How it stays safe

- **All or nothing.** One INSERT in one transaction. Any refusal removes every row and its audit events.
- **Members only.** The role is fixed in the SQL and never read from the file.
- **Existing people and teams are not changed.** The import only inserts.
- **Nothing is bypassed.** It runs as `hrdb_app` with the signed-in admin's identity, so RLS, column grants, the
  14-member trigger, the unique email index and the audit trigger all apply. No migration was needed.
- **Preview cannot write.** It runs in a read-only transaction.
- **Commit checks again** with the team locked, so two admins cannot overfill a team.
- **Sending it twice adds nobody twice.** The emails are then already in HRDB.
- **Audit.** Each member gets a `user.created` event with the admin's id. There is no single "import" event: the
  database's audit policy does not list one, and adding it would need a migration.
- **Limit.** 30 checks or imports per person per 10 minutes, shared with the contact import.

There is no undo, and HRDB cannot delete people. A wrong person is deactivated on the Users page. A wrong email can
be changed only before that person's first sign-in, and only through the API.

## Tests

| Suite | Command |
|---|---|
| Backend unit | `cd backend && npx vitest run test/unit` |
| End to end, on a throwaway PostgreSQL 19 cluster | `WORK=<new folder> bash tests/rehearsal/run_backend_e2e.sh` |
| Frontend | `cd frontend && node --experimental-strip-types --test "test/*.test.ts"` |

## Deployment plan (each step marked APPROVAL needs the owner's yes at the time)

The release changes backend and frontend code only: no migration, no new dependency, and no change to settings,
Azure or Google sign-in.

1. **APPROVAL.** Commit and push. Record the commit hash.
2. **APPROVAL.** Production backup; pull it off the server; the restore test must print `VERIFY|OK`.
3. **APPROVAL.** Deploy as in `deploy/README.md`, steps 11 and 12: build that commit as the unprivileged build user, keep
   the previous backend and frontend copies, install, restart `hrdb-backend`. Expect a few seconds of downtime.
   Put the backend in first: the new page needs the new routes.
4. Check, without writing: `/health/ready` is 200; `verify_release.sql` is OK; still 2 admins, 6 EDs, 6 teams and 0
   members; an admin sees the new page; `/api/users/import/template` without a session is 401.
5. **Roll back** if any check fails: put the previous copies back and restart. The database is not involved.

## Importing the 84 members (separate approval, after the deployment)

1. Prepare six files, one per team. Keep them outside Git and OneDrive: they hold real names.
2. Take a backup.
3. Preview all six files. Fix every error and look at every warning. A preview saves nothing.
4. Import **one** team, then check it: 14 members, 14 new audit events, EDs and other teams unchanged. Ask one member to
   sign in.
5. Import the other five. Expect 92 users: 2 admins, 6 EDs and 84 members.
6. Run `verify_release.sql`, then take a second backup and restore-test it.
