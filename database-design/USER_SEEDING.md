# HRDB — Initial User Seeding

How the first teams and users get into HRDB before anyone can sign in. This is a design, not a script: the implementation (a standalone script, or a SQL function run by a developer) is still open, and no technology is locked in.

**Decisions this follows**
- **Q-41 (decided):** a CSV with the columns `email, name, role, team`. Every record is validated before any user is created. Duplicate emails and invalid team or role assignments are rejected.
- **Q-1 (decided):** 6 teams and 6 EDs, one ED per team.
- **Q-18 (revised and approved 2026-12-12):** exactly two active Admins, always: 2 Admins + 6 EDs + 84 members = 92 users. The seed inserts both Admins in its single transaction. After it, migration 0007 (once applied) keeps the count at exactly two.
- **Q-17:** at most 14 active members per team; the ED isn't counted.
- **Open details:** Q-58, marked ⚠ below.

---

## 1. Inputs

| Input | Contents | Source |
|---|---|---|
| **Team list** ⚠ Q-58 | The 6 team names, one per line | Organisers |
| **Users CSV** | One row per person: `email, name, role, team` | Organisers |

**CSV format**
- UTF-8.
- The first row is a header with exactly these four column names, matched case-insensitively. Column order is free. A missing column or any extra column is an error.
- Each Admin's `team` is empty.
- A row with the wrong number of fields, including a blank line in the middle of the file, stops the load with its line number. A trailing newline at the end is fine. (Changed in implementation: the CSV reader can't skip blank lines.)

Example (fictional data):
```csv
email,name,role,team
admin.person@example.org,Admin Person,admin,
ed.one@example.org,ED One,ed,Team Alpha
member.one@example.org,Member One,member,Team Alpha
```

The CSV contains personal data. Don't commit it to the code repository. Keep it in private storage, and delete local copies after seeding.

## 2. Normalization (before validation)

| Field | Rule | Why |
|---|---|---|
| `email` | Trim, then lowercase | Matches the `users.email` CHECK (`email = lower(btrim(email))`) and the sign-in match |
| `name` | Trim, then collapse repeated internal spaces | Consistent display |
| `role` | Trim, then lowercase | `Member` and `member` are the same role |
| `team` | Trim, then match the team list case-insensitively. The stored name is the team list's spelling | Matches the `teams_name_key` index on `lower(name)` |

## 3. Validation rules

Every rule runs on every row. **All errors are collected and reported together**, with row numbers. Each rule checks the file together with the users already in the database (for later runs, Q-58).

| # | Rule | Error shown |
|---|---|---|
| V1 | The header has exactly `email, name, role, team` | "Header must be: email, name, role, team" |
| V2 | The file has at least one data row | "File has no users" |
| V3 | `email` is present and has a valid format (same pattern as the `users` CHECK) | "Row N: invalid email" |
| V4 | `email` is unique within the file, after normalization | "Row N: email repeats row M" |
| V5 | `email` doesn't already exist in `users` ⚠ Q-58 (later runs) | "Row N: email already registered" |
| V6 | `name` is present and at most 150 characters ⚠ Q-58 | "Row N: name required" |
| V7 | `role` is one of `member`, `ed`, `admin` | "Row N: unknown role 'x'" |
| V8 | `admin` has an empty `team`. `ed` and `member` have a `team` that is on the team list | "Row N: admin can't have a team" / "Row N: team required" / "Row N: unknown team 'x'" |
| V9 | Exactly two active Admins in the file and database combined (Q-18, 2026-12-12) | "Exactly two admins required (found K)" |
| V10 | At most one active ED per team in the file and database combined. **On the initial seed, every team on the list has exactly one ED** (Q-1) ⚠ Q-58 | "Team X has K EDs" / "Team X has no ED" |
| V11 | At most 14 active members per team in the file and database combined (Q-17) | "Team X would have K members (max 14)" |
| V12 | The initial seed has exactly the teams on the list: 6, per Q-1 | "Team list must have 6 teams (found K)" |

**If any rule fails, nothing is written** ⚠ Q-58. The report is the only output.

## 4. Procedure

```text
1. Parse the team list and the CSV.
2. Normalize (§2).
3. Validate (§3) against the file alone. Collect all errors.
4. If there are errors: print the report and stop. Nothing has been written.
5. If this is a dry run ⚠ Q-58: print "valid, N users in K teams" and stop.
6. BEGIN one transaction:
   a. SET LOCAL hrdb.system_actor = 'seed-script:<initials>'
      (Q-54: without it, the audit triggers refuse the writes)
   b. Initial seed only: insert the teams. Later runs: lock the teams
      involved with SELECT ... FOR UPDATE, in id order (global lock order).
   c. Re-run V5 and V9 to V11 against the database inside this
      transaction, so users added since step 3 are taken into account.
      Any error: ROLLBACK and report.
   d. Insert the users: Admin first, then EDs, then members.
      The database constraints and triggers check everything again (§5).
   e. COMMIT.
7. Run the health checks (§7).
```

- **Where it runs:** on a developer machine or in CI, as the owner role (`SECURITY_AND_PERMISSIONS.md` §3). Never from the browser and never through the app's client role.
- **Audit trail:** the `audit_users` and `audit_teams` triggers write `user.created` and `team.created` rows with `system_actor = 'seed-script:<initials>'`. Every seeded record is therefore traceable to a seeding run.
- **No partial state:** everything happens in one transaction. Any error from a constraint or trigger rolls the whole seed back.

## 5. What the database guarantees on its own

The script's validation gives readable errors. The schema is the backstop if a script bug skips a check.

| Rule | Enforced by the schema? |
|---|---|
| V3 email format | Yes: the `users.email` CHECK |
| V4 and V5 unique email | Yes: `users_email_key` |
| V7 role | Yes: role CHECK |
| V8 role and team shape | Yes: `users_role_team_ck`. The team must also exist (FK) |
| V9 exactly two Admins | Yes, once migration 0007 is applied: deferred constraint triggers check at COMMIT that `users` is empty or has exactly two active Admins |
| V10 at most one ED per team | Yes: `users_one_active_ed_per_team` |
| V11 14-member cap | Yes: the `users_team_capacity` trigger |
| V8 team is on the agreed list (not merely existing) | **No.** Script only ⚠ Q-58 |
| V6 name required | **No.** `users.name` stays nullable so users added later can get their name from Google. Script only |
| V10 every team has exactly one ED | **No.** Not a permanent rule (see Q-1). Script and health check |
| V12 exactly 6 teams | **No.** The team count isn't fixed in the schema. Script only |

## 6. Schema impact

**None for the seed itself.** The `teams` and `users` tables, constraints and triggers in `SCHEMA.md` already support this procedure, and nothing was added for Q-1 or Q-41. The permanent two-Admin rule (Q-18, revised 2026-12-12) is a separate migration, `db/migrations/20261212_0007_two_active_admins.sql`. It is applied before the seed, under its own approval, and the seed satisfies it.

## 7. Health checks (after seeding, and any time later)

Read-only queries that a developer or the Admin dashboard can run:

```sql
-- Teams without exactly one active ED (expect no rows at launch)
SELECT t.name, count(u.id) AS active_eds
FROM teams t
LEFT JOIN users u ON u.team_id = t.id AND u.role = 'ed' AND u.is_active
GROUP BY t.name HAVING count(u.id) <> 1;

-- Active member count per team (expect at most 14)
SELECT t.name, count(u.id) FILTER (WHERE u.role = 'member' AND u.is_active) AS members
FROM teams t LEFT JOIN users u ON u.team_id = t.id GROUP BY t.name;

-- Exactly two active Admins (expect 2; Q-18, revised 2026-12-12)
SELECT count(*) FROM users WHERE role = 'admin' AND is_active;
```

(Illustrative queries, not a migration.)

## 8. After seeding

- People sign in with Google. On the first successful sign-in, `auth_user_id` is linked by matching email, and `audit_log` records `user.linked`.
- A person whose Google email differs from the seeded email is refused (`auth.login_denied`, Q-35). The fix is a corrected row, through a later run or the Phase 3 admin screen (Q-37).
- Before the Phase 3 admin screens exist, users are added with a later seed run that contains only the new people (Q-58).
