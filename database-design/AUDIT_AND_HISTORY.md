# HRDB — Audit and History Architecture

> **As built (migrations 0004–0011):** the contact log is the table `public.status_history` (this design calls it `contact_history`; no table of that name exists). Deletion and restore (0009) are written to **both** logs: `status_history` and `audit_log` (`contact.deleted`, `contact.restored`). From 0011, application-attributed `audit_log` rows also record `session_id`, and the actor comes only from a verified session.

## 1. Two logs, on purpose

| | `contact_history` | `audit_log` |
|---|---|---|
| Answers | "What happened to **this contact**?" | "Who changed **the system**, and who took data out?" |
| Spec basis | "Status history", "History is permanent", "Activity feed", contact detail "full status history" | Spec is silent. Added because user/role/team changes and exports are the most sensitive actions |
| Audience | Members, EDs, Admin (it's a product feature) | Admin only |
| Visibility rule | Follows the contact: you see the history of contacts you can currently see | Admin only |
| Shape | Fixed columns, FK to `contacts`, statuses and owners | Polymorphic (`entity_type`, `entity_id`, `old_data`/`new_data` jsonb) |
| Written by | `contacts` triggers + `api.add_contact_note` | Triggers on `users`, `teams`, `hr_pitch_sections` + export / auth / maintenance functions |
| Volume | ~5–10 rows per contact | Low (admin actions) |
| Retention | Permanent | Permanent |

### Should they be one table?
**Evaluated and rejected.** One generic event table would either:
- expose security events to members, because the RLS rule "visible if the contact is visible" doesn't fit user/role/export events; or
- need a per-row RLS branch on `entity_type`, which is slower and easier to get wrong.

It would also lose the real foreign keys (`contact_id`, `old_status`, `from_owner_id`, `transfer_id`) that keep contact history consistent. Separate tables with **no overlap** (a contact change is never written to `audit_log`; a user change is never written to `contact_history`) give clean rules with no redundancy. *(As built, one deliberate exception: deletion and restore are also written to `audit_log` as `contact.deleted` / `contact.restored`, so the Admin sees them in the audit view; see 0009.)* For the Admin, a read-only `admin_activity_view` can `UNION` both into one feed if wanted.

**Decision: keep them separate (no change from the first design).**

## 2. Traceability of sensitive operations

Every row below records **who**, **when**, **what changed (before → after)** and **why** where a reason exists.

| Operation | Where it is recorded | Before/after captured | Reason captured |
|---|---|---|---|
| Contact created (form) | `contact_history` `created` | initial status, owner | — |
| Contact created (upload) | `contact_history` `created` + `upload_id`; `upload_rows.outcome/contact_id` | initial status, owner, source row | — |
| Status change | `contact_history` `status_changed` | old/new status, follow-up | optional note |
| Blacklist set/cleared | `contact_history` `status_changed` (Admin only, Q-3) | old/new status | optional note |
| Note added | `contact_history` `note_added` | — | note |
| Detail edit (name, phone, email, company, …, notes) | `contact_history` `details_updated` | `changed_fields` old/new per field (Q-34) | — |
| Reassign / bulk / cross-team / handover | `contact_history` `reassigned` (per contact) + `transfers` (per operation) | from/to owner, from/to team snapshot (Q-49) | `transfers.reason` (Q-13) |
| Soft delete / restore | `contact_history` `deleted`/`restored` + `contacts.deleted_*`; as built also `audit_log` `contact.deleted` / `contact.restored` (0009) | — | `delete_reason` (Q-50) |
| Upload lifecycle | `uploads` (state, timestamps, counts, `cancelled_by`) + `upload_rows` | per-row validation and outcome | error message for failures |
| User added / role / team / active changed | `audit_log` (`users` trigger) | old/new role, team, is_active, name | — |
| First login linking | `audit_log` `user.linked` | `auth_user_id` set | — |
| Team created / renamed / ED changed | `audit_log` (`teams` trigger; ED change appears as `user.role_changed` rows plus a `team.ed_changed` summary) | old/new name, old/new ED | — |
| HR Pitch section created / edited / deleted / reordered | `audit_log` | full old/new text and order | — |
| Export | `audit_log` `export.contacts` | scope, team, row count (not the data) | — |
| Denied sign-in | `audit_log` `auth.login_denied` (Q-35) | attempted email | — |
| **[R3]** Initial and later user seeding | `audit_log` `team.created` / `user.created` with `system_actor 'seed-script:<initials>'` | new rows | — |
| **[R3]** Restore from backup | `audit_log` `system.maintenance` (`maintenance:<initials>:restore <dump date>`) | dump used | description |
| **[R3]** Sign-in unlink after a restore into a new project | `audit_log` `user.unlinked` per user ⚠ Q-59 | old `auth_user_id` → NULL | — |
| Maintenance by developers (outside the app) | `audit_log` `system.maintenance` + `system_actor` on every affected row | as above | description (required) |
| Reading/viewing contacts | **Not recorded** (Q-53) | — | — |
| Schema migrations | Migration files in git, plus Supabase platform logs (outside the DB) | — | commit message |

## 3. Attribution: no anonymous changes

The first design allowed `changed_by` / `actor_id` to be `NULL` for "system" actions, which made those actions untraceable. **Change made:**

- `contact_history` and `audit_log` gain `system_actor text NULL` (e.g. `seed-script`, `expiry-job`, `purge-job`, `maintenance:<initials>:<reason>`).
- CHECK: **exactly one** of (`changed_by`, `system_actor`) is set (`actor_id`/`system_actor` in `audit_log`).
- Triggers take the actor from `app.current_user_id()`. If there is none (a script, SQL editor, scheduled job), they read the transaction-local `hrdb.system_actor`. **If neither is present, the trigger raises an error.** Nobody, including a developer with database access, can change contacts, users, teams or the pitch without declaring who they are.

## 4. Immutability guarantees

| Layer | Protection |
|---|---|
| Grants | No UPDATE/DELETE on `contact_history`, `audit_log`, `transfers` for any app role |
| Trigger | `app.forbid_modification` raises on UPDATE/DELETE, even for the table owner |
| Foreign keys | `ON DELETE RESTRICT` to contacts/users/teams, so referenced rows can't disappear |
| Soft deletion | Contacts/users never hard-deleted, so every reference stays resolvable |
| Ids, not names | History stores user ids, so renames can't falsify the past |
| Governance | Only the database owner can disable triggers. Owner credentials are held by the backend lead only, and every use is logged as `system.maintenance` |

**Residual risk (stated honestly):** a database superuser or owner *can* disable triggers or truncate tables. That is inherent to any database, and is mitigated by restricting owner credentials, platform logs, and nightly encrypted backups kept outside the host (Q-33 decided; `BACKUP_AND_RECOVERY.md`). A tampered table can be compared with an earlier backup. For stronger tamper evidence, a hash-chain column (`row_hash` = hash of the previous hash plus this row) could be added later. It isn't recommended at this scale.

## 5. Retention and privacy

- History and audit are permanent for the season. At season end the whole database is archived and the next season starts with a new database (Q-38 decided; `BACKUP_AND_RECOVERY.md` §8). How long the archive is kept is decided at season end.
- `changed_fields` keeps old phone/email values (Q-34) and is visible only to people who can see the contact.
- `audit_log.auth.login_denied` stores emails of people who are *not* users. Keep it, or only count denials (Q-35). As built (0011): recorded for refused `@svce.ac.in` sign-ins (not registered, inactive), at most one row per email and reason per 10 minutes; sign-ins from other domains are not recorded.
- `audit_log` is append-only for every role. The only way to remove it is the 0009 rollback, which from Stage 7 refuses unless given the exact row count and a new server-side archive path, and drops nothing until the archive has been written, read back and compared row for row.
- Upload staging rows are purged (Q-22). The upload's summary and each contact's `created` event remain.

## 6. Decisions needed

- **Q-54:** require attribution (`system_actor`) for every non-app change *(recommended)*.
- **Q-53:** record reads (contact detail views, admin all-contacts views)? Recommend **no**. Exports only.
- **Q-59 [R3]:** maintenance-only unlink of sign-ins after a restore into a new project.
- Related: Q-13, Q-34, Q-35, Q-49, Q-50.
