# HRDB — Database Overview

**Status:** Draft for approval. Nothing here has been migrated or implemented.
**Sources read:** `HRDB — Feature Specification.pdf` (17 pages, Oct 19 2026, including the phase-wise plan and the spec's own data model) and the work-split workbooks `HRDB 27 SPLIT.xlsx` / `HRDB SPLIT 27.xlsx` (backend tasks B-01…B-43, integration contracts, shared decisions).
**Database:** PostgreSQL 15 or newer. Supabase is the planned host, but every Supabase-specific piece is isolated (see [Portability](#portability)).

---

## 1. What HRDB stores, in one paragraph

HRDB keeps a list of HR **contacts**. Every contact has exactly one **owner** (a Member or an ED). Every Member and ED belongs to one **team**; a contact's team is *always* its owner's team, looked up, never copied. Owners work through their contacts and change each one's **status** (10 fixed statuses). Every change is written to a **permanent history**. EDs can move contacts between members of their own team; an Admin can move them anywhere. There are always exactly two active Admins (Q-18, revised 2026-12-12). Contacts come in one at a time or in bulk from CSV / Excel / Google Sheets **uploads**. The same HR can never be in HRDB twice: phone and email are cleaned and the database itself refuses a second copy. An Admin-edited **HR Pitch** is shown to everyone.

## 2. Requirements summary (what the design must guarantee)

| # | Requirement (from the spec) | Where the design handles it |
|---|---|---|
| R1 | Three roles: Member, ED, one FORESE Admin | `users.role`, `SECURITY_AND_PERMISSIONS.md` |
| R2 | Each ED leads one team of (up to) 14 members | `users.team_id`, one-ED-per-team index, member-cap trigger |
| R3 | Member sees own contacts; ED sees own + team's; Admin sees all — **enforced by the database** | Row-level security (RLS) on every table |
| R4 | Every contact has exactly one owner; team is derived from the owner | `contacts.owner_id NOT NULL`; no `team_id` on contacts |
| R5 | A direct link to someone else's contact returns "not found" | RLS returns zero rows → API answers 404 |
| R6 | Duplicate = same cleaned phone **or** cleaned email; first come, first served, safe even at the same second | Generated normalized columns + unique indexes |
| R7 | Uploader learns only "already in HRDB", never the owner | Duplicate check returns booleans only; RLS hides other rows |
| R8 | Upload preview (new / errors / duplicates) and summary ("48 added, 2 skipped") | `uploads` + `upload_rows` staging |
| R9 | Status changes and reassignments are permanent, append-only history | `contact_history` (append-only, trigger-written) |
| R10 | ED reassigns within team; Admin across teams; Admin handover of all of a member's contacts | `transfers` + reassign functions, atomic |
| R11 | Allowed-users list; no self sign-up; deactivation effective on the next request | `users.email`, `users.is_active` checked inside every RLS check |
| R12 | Blacklisted contacts stay visible with a red flag and can never be re-added | `blacklisted` is a status; contact row is kept; its phone/email stay reserved |
| R13 | HR Pitch: one shared, Admin-editable, ordered sections | `hr_pitch_sections` |
| R14 | Exports: ED own team, Admin all/one team, Member none | Export function + `audit_log` |
| R15 | Counts by status / status group for member graph and team graph | `contact_statuses.status_group` + aggregate views |
| R16 | Follow-up date and "today's follow-ups" | `contacts.follow_up_date` + partial index |
| R17 | A few thousand contacts listed in < 2 s with pagination | Indexes in `INDEXING_AND_PERFORMANCE.md` |
| R18 | Daily backups | Operational: nightly `pg_dump` to private storage, restore-tested (Q-33 decided; `BACKUP_AND_RECOVERY.md`) |

## 3. Tables at a glance

The spec lists six tables. This design keeps all six (two renamed/extended) and adds three small tables plus one reference table. Each addition is justified below and can be dropped if you prefer the spec's minimal version.

| Table | In spec? | Purpose |
|---|---|---|
| `teams` | Yes | One row per team. |
| `users` | Yes | Allowed-users list: every Member, ED and the two Admins (Q-18), keyed by Google email. |
| `contacts` | Yes | One row per HR contact; carries `owner_id`, current status, follow-up date. |
| `contact_history` | Yes, as `status_history` (extended) | Append-only timeline per contact: created, status changes, reassignments, detail edits, deletes. |
| `uploads` | Yes (extended) | One row per bulk upload: who, for whom, source, state, counts. |
| `hr_pitch_sections` | Yes, as `hr_pitch` | Ordered HR Pitch sections. |
| `contact_statuses` | **Added (reference data)** | The 10 statuses, their labels, groups and display order — one canonical list for DB and UI. |
| `upload_rows` | **Added** | Staging area: one row per uploaded spreadsheet row, with its validation result and final outcome. |
| `transfers` | **Added** | One row per reassignment/handover *operation* (who, to whom, why, how many). |
| `audit_log` | **Added** | Append-only log of non-contact admin actions: user/team changes, HR Pitch edits, exports. |

### Why each addition earns its place

- **`contact_statuses`** — The member graph and team graph are "split by status group". Putting the 10 statuses and their 6 groups in a table means the grouping lives in one place, a foreign key guarantees no typo status can be stored, and the frontend reads the same list (work-split decision "Backend defines canonical stored values"). *Without it:* a CHECK constraint plus a hard-coded group mapping duplicated in SQL and in the UI.
- **`upload_rows`** — Your brief requires staging, previews, row-level validation results, partial imports and safe retries. Holding rows in staging means: the preview the user approves is exactly what gets committed; the server (not the browser) is the authority on validation; and each row's outcome ("row 17: already in HRDB") is kept for upload history. *Without it:* preview and commit are two unrelated calls, and the browser could commit different rows from those it previewed.
- **`transfers`** — A bulk reassignment of 200 contacts or a handover is *one* decision made by one person for one reason. Without a header row, that decision is smeared across 200 history rows with the reason repeated in each. The header also gives a natural home for a transfer-approval workflow if you ever want one (spec has none — see Q-12). The individual moves are **not** stored twice: the per-contact rows are the `contact_history` rows that point to the transfer.
- **`audit_log`** — The spec makes contact history permanent but says nothing about who changed a user's role, deactivated someone, edited the HR Pitch, or downloaded every HR's phone number. Those are the most sensitive actions in the system. One generic, append-only table covers them all. It deliberately does **not** repeat contact changes (those live in `contact_history`).

### Deviations from the spec's data model (need your approval — also in OPEN_QUESTIONS.md)

| Spec | This design | Reason |
|---|---|---|
| `teams.ed_id` | **Removed.** The ED is "the active user with `role = 'ed'` in that team", guaranteed unique by an index. | `users.team_id → teams` plus `teams.ed_id → users` is a circular reference, and the two can disagree (ED of team A whose own `team_id` says team B). Spec principle "stored once, looked up, never copied" applies. |
| `status_history` | Renamed **`contact_history`**, with `event_type`, structured `from_owner_id`/`to_owner_id`, and `changed_fields`. | Spec stores reassignments as note text "reassigned from A to B". Names in free text can't be queried ("who owned this on 1 Dec?") and go stale if a name changes. Detail edits (phone/email) also need a trace. |
| `uploads.for_member_id` | `uploads.target_owner_id` | An ED can upload for *themselves*, who is not a member. Name only. |
| `hr_pitch` | `hr_pitch_sections` | Name only — one row is one section. |
| Hard delete of contacts | **Soft delete** (`deleted_at`) | History is "never edited or deleted" and points at the contact. A hard delete would either destroy the history (cascade) or be impossible (restrict). |

## 4. Key architectural decisions (plain language)

1. **Ownership is the single source of truth for access.** A contact stores only `owner_id`. Its team, its ED ("incharge"), and who may see it are all worked out from the owner at read time. So moving a member to a new team, or changing a team's ED, can never leave stale copies behind — the bug last year's app had.

2. **The database, not the website, decides who sees what.** Every table has row-level security. A Member's query for "all contacts" silently returns only their own; a request for someone else's contact by id returns nothing, which the app shows as "not found". Even a bug in the frontend or a hand-crafted API call cannot leak another team's data.

3. **Three layers of protection on writes.**
   - *Row rules (RLS)* decide **which rows** you may touch.
   - *Guard triggers and grants* (clients may only read contacts and users; writes go through `api.*` functions) decide **which changes** are allowed on those rows (e.g. a Member cannot change the owner, cannot delete, only the Admin can blacklist).
   - *Database functions* bundle multi-step operations (status + history, bulk reassign + history, upload commit + summary) into **one transaction** so they either fully happen or don't happen at all.

4. **History is written by the database itself.** A trigger on `contacts` writes the `contact_history` row inside the same transaction as the change. No code path — app, admin script, future backend — can change a status or an owner without leaving a trace. History and audit tables reject UPDATE and DELETE.

5. **Duplicates are blocked by unique indexes on cleaned values.** The cleaned phone and email are computed by the database from what was typed (`phone_normalized`, `email_normalized`), and unique indexes make a second copy physically impossible, even if two uploads commit at the same instant. Application-level checks are only for nicer messages.

6. **Nothing that matters is ever hard-deleted.** Contacts are soft-deleted; users are deactivated; teams are kept. Foreign keys are `ON DELETE RESTRICT` throughout, so an accidental delete fails loudly instead of cascading.

7. **Uploads are staged, then committed in one transaction.** Rows land in `upload_rows`, are validated by the database, previewed, and only on confirmation inserted into `contacts`. A failure at any point leaves `contacts` untouched. Committing twice is harmless.

8. **Keep it small.** Expected size is a few hundred users and thousands to tens of thousands of contacts. Plain indexed tables handle this in milliseconds. No partitioning, no materialized views, no denormalized counters — they would add sync problems without a measurable gain.

## 5. Conventions

| Topic | Convention |
|---|---|
| Naming | `snake_case`, plural table names, `<table>_id` for foreign keys. |
| Primary keys | `uuid` (`gen_random_uuid()`) for entities that appear in URLs (users, teams, contacts, uploads, transfers, pitch sections) — not guessable or countable. `bigint GENERATED ALWAYS AS IDENTITY` for high-volume internal logs (`contact_history`, `upload_rows`, `audit_log`). |
| Time | `timestamptz` everywhere (stored UTC). `follow_up_date` is a `date`; "today" is computed in `Asia/Kolkata` (Q-32). |
| Small enumerations | `text` + `CHECK (... IN (...))` for role, interview mode, transport, upload state, etc. Easier to change than Postgres `ENUM` types and portable. Statuses use the `contact_statuses` reference table instead because they carry extra data (label, group, order). |
| Status codes | Stored as stable snake_case codes (`not_contacted`, `email_sent`, …); labels ("Not contacted") come from `contact_statuses.label`. |
| `created_at` / `updated_at` | On every mutable table; `updated_at` maintained by a shared trigger. |
| Deletes | Only `upload_rows` (retention purge) is ever physically deleted. Everything else is soft-deleted or deactivated. |
| Schemas | `public` — tables and views (readable through the API, filtered by RLS). `api` — the callable write functions (`api.update_contact_status`, `api.commit_upload`, …). `app` — internal helpers (normalization, current-user lookup, permission checks, triggers), **not** exposed to the API. |
| Text limits | Every free-text column has a `char_length` CHECK so a malicious or broken upload cannot store megabytes in a name. |

## 6. Portability

Only three things are Supabase-specific, and each has a plain-Postgres equivalent:

| Supabase feature | Used for | Plain Postgres equivalent |
|---|---|---|
| `auth.uid()` inside `app.current_user_id()` | Identify the logged-in user in RLS | No change needed: the helpers read the `request.jwt.claims` setting, as Supabase's `auth.uid()` does. Another backend sets it with `SET LOCAL` per transaction after verifying the Google token (Phase 0 implementation, `supabase/migrations`). |
| `authenticated` / `anon` database roles | Grants | Create equivalent `hrdb_app` login role (non-owner, `NOBYPASSRLS`). |
| Supabase Auth "before user created" hook | Refuse unknown Google emails | Backend checks `users` before issuing a session. |

Everything else — tables, constraints, triggers, RLS, functions — is standard PostgreSQL 15+.
Minimum version is **PostgreSQL 15** because views use `security_invoker = true` so they respect RLS.

## 7. Design review (Step 6 checklist)

| Check | Result |
|---|---|
| **Missing relationships** | Every FK listed in `RELATIONSHIPS.md`. Every actor column (`created_by`, `changed_by`, `initiated_by`, `uploaded_by`, `updated_by`, `deleted_by`, `actor_id`) references `users`. Upload rows link to the contact they created (`upload_rows.contact_id`). Transfer moves link to their header (`contact_history.transfer_id`). No orphan-able data. |
| **Redundant data** | Team is never stored on a contact; the ED is never stored on a team; per-contact transfer items are not duplicated outside `contact_history`; contact changes are not duplicated in `audit_log`. Counts in `uploads` and `transfers` are deliberate, immutable *snapshots* of a finished operation (cheap to keep, needed for "48 added, 2 skipped" after staging rows are purged). The normalized phone/email are *generated* by the database, so they cannot drift from the typed value. |
| **Circular dependencies** | The spec's `teams.ed_id ↔ users.team_id` cycle is removed. The only remaining self-referential pattern is `users` actor columns pointing at `users`, which is not a cycle in insert order (seed inserts teams → users → everything else). |
| **Inconsistent ownership logic** | One owner column, `NOT NULL`, FK-enforced. Owner must be an active Member or ED (trigger). Team derived. A guard trigger is the only path by which `owner_id` may change, and only through the reassign functions, which always write history. |
| **Duplicate records** | Unique indexes on `phone_normalized` and `email_normalized` among non-deleted contacts. Duplicates *inside one upload file* are caught in staging (first row wins). Near-duplicates (same person, different number) cannot be caught by a unique rule — that is the "Duplicate finder" (Could, Phase 4). Users: unique email, unique auth id. Teams: unique name (case-insensitive). |
| **Safe upload retries** | Creating an upload uses a client-supplied `idempotency_key` (unique) → re-sending the same request returns the same upload. Commit locks the upload row and only proceeds from state `validated`; a second commit returns the stored summary without inserting anything. Even if all that failed, the unique indexes would skip every row as "already in HRDB". See `BULK_UPLOAD_FLOW.md` §7. |
| **Concurrent transfers** | Reassign locks the affected contact rows (`FOR UPDATE`, in id order to avoid deadlocks) and the destination user row (`FOR SHARE`) and re-checks permission *after* locking. Two concurrent transfers of the same contact serialize; the second sees the new owner and either proceeds legitimately or is rejected. See `TRANSFER_FLOW.md` §6. |
| **Historical records stay intact** | History/audit tables: no UPDATE/DELETE grants + a trigger that raises on UPDATE/DELETE. Contacts are soft-deleted so history's FK always resolves. Users are deactivated, never deleted, so `changed_by` always resolves. History stores owner ids (not names), so later renames don't corrupt it. |

## 8. Document map

| File | Contents |
|---|---|
| `SCHEMA.md` | Every table, column, type, default, constraint and index. |
| `ER_DIAGRAM.md` | Mermaid entity-relationship diagram. |
| `RELATIONSHIPS.md` | Every foreign key, its cardinality, delete behaviour and the derived relationships. |
| `BULK_UPLOAD_FLOW.md` | Upload state machine, staging, validation, commit, failure and retry. |
| `TRANSFER_FLOW.md` | Reassign, bulk reassign, handover, cross-team, locking and concurrency. |
| `SECURITY_AND_PERMISSIONS.md` | Auth, RLS policy design per table, guard triggers, grants, privacy. |
| `INDEXING_AND_PERFORMANCE.md` | Index list with the query each one serves; scaling notes. |
| `OPEN_QUESTIONS.md` | Decision register; every open business rule with alternatives and consequences. |
| `ARCHITECTURE_REVIEW.md` | Second review (2026-12-04): findings in eight areas and the changes made. |
| `CONTACT_UNIQUENESS.md` | Uniqueness policy options (global / per team / shared / soft) and consequences. |
| `CONCURRENCY_AND_TRANSACTIONS.md` | Lock order, per-operation locking, conflict scenarios, retries and timeouts. |
| `AUDIT_AND_HISTORY.md` | Why history and audit are separate; traceability of every sensitive operation; attribution. |
| `USER_SEEDING.md` | **[R3]** Initial teams and users from the CSV: validation rules, procedure, health checks (Q-1, Q-41). |
| `BACKUP_AND_RECOVERY.md` | **[R3]** Nightly backups, retention, alerts, restore procedures and tests, season lifecycle (Q-33, Q-38). |

> **Revision 2:** the second review changed parts of this design (write path, attribution, team snapshot, locking, upload reliability). Where this overview and a later document differ, the later document (marked **[R2]**) is authoritative. See `ARCHITECTURE_REVIEW.md` §9.
