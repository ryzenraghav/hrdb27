# HRDB — Schema Specification

Complete table and column specification. This is a design, **not a migration** — SQL fragments below show intent precisely but are not meant to be run as-is.

Legend: **PK** primary key · **FK** foreign key · **UQ** unique · **NN** NOT NULL · `→` references.
Values marked ⚠ depend on an open question (see `OPEN_QUESTIONS.md`).

**Revision 2 (second review, 2026-12-04).** Changes are marked **[R2]** and summarized in §13; reasons are in `ARCHITECTURE_REVIEW.md`.

**Revision 3 (operational decisions Q-1, Q-33, Q-38, Q-41; 2026-12-04).** Checked against the schema: **no table or column changes.** One guard-trigger rule and one audit action were added for restores (Q-59), marked **[R3]** and summarized in §14.

Creation order (no circular dependencies): `contact_statuses` → `teams` → `users` → `uploads` → `transfers` → `contacts` → `contact_history` → `upload_rows` → `hr_pitch_sections` → `audit_log`.

---

## 0. Shared helper functions (schema `app`, not exposed to the API)

| Function | Volatility | Purpose |
|---|---|---|
| `app.normalize_phone(text) → text` | IMMUTABLE | Cleaning rule for duplicate detection. Spec rule: remove spaces, dashes and the `+91` prefix. Proposed full rule ⚠ Q-7: strip every non-digit; if 12 digits starting `91` drop the `91`; if 11 digits starting `0` drop the `0`; return the result, or `NULL` if it is not 10 digits. |
| `app.normalize_email(text) → text` | IMMUTABLE | `lower(btrim(x))`; `NULL` for empty string. No provider-specific tricks (Gmail dots) ⚠ Q-8. |
| `app.current_user_id() → uuid` | STABLE, SECURITY DEFINER | The `users.id` of the caller **only if active**; otherwise `NULL`. Reads the identity-provider user id from the `request.jwt.claims` setting (exactly how Supabase's `auth.uid()` works), so there is no dependency on Supabase's `auth` schema; another backend sets the same setting per transaction. |
| `app.current_user_role() → text` | STABLE, SECURITY DEFINER | `'member' / 'ed' / 'admin'` or `NULL` if inactive/unknown. |
| `app.current_user_team_id() → uuid` | STABLE, SECURITY DEFINER | Caller's team, `NULL` for Admin. |
| `app.visible_owner_ids() → uuid[]` | STABLE, SECURITY DEFINER | Member: `{self}`. ED: ids of all users in own team (incl. self). Admin: not used (Admin policy is a separate branch). Computed once per statement — see `INDEXING_AND_PERFORMANCE.md`. |
| `app.can_assign_to(owner uuid) → boolean` | STABLE, SECURITY DEFINER | May the caller make `owner` the owner of a contact? Owner must be active, role `member`/`ed`; Member: only self; ED: only users in own team; Admin: anyone eligible. |
| `app.user_display_name(uuid) → text` | STABLE, SECURITY DEFINER | Returns **only** the name of any user, so history ("reassigned from A") can be displayed without granting read access to other users' rows. |
| `app.set_updated_at()` | trigger | Sets `updated_at = now()` on UPDATE. |
| `app.forbid_modification()` | trigger | Raises an error on UPDATE/DELETE; attached to append-only tables. |

---

## 1. `contact_statuses` — reference data

**Purpose:** The canonical list of the 10 contact statuses and their 6 display groups. Loaded by migration, read-only for the application.

| Column | Type | Null | Default | Constraints / notes |
|---|---|---|---|---|
| `code` | `text` | NN | — | **PK**. Stable machine code, e.g. `call_postponed`. CHECK `code ~ '^[a-z_]+$'`. |
| `label` | `text` | NN | — | **UQ**. Display text, e.g. "Call postponed". |
| `status_group` | `text` | NN | — | CHECK IN (`start`, `in_progress`, `success`, `declined`, `unreachable`, `do_not_contact`). ⚠ Q-2 (spec says "5 groups" but lists 6). |
| `sort_order` | `smallint` | NN | — | **UQ**. Display order in dropdowns and charts. |
| `admin_only` | `boolean` | NN | `false` | If true, only the Admin may set a contact to or from this status. `true` for `blacklisted` ⚠ Q-3. |

**Seed rows**

| code | label | status_group | sort_order | admin_only |
|---|---|---|---|---|
| `not_contacted` | Not contacted | start | 1 | false |
| `email_sent` | Email sent | in_progress | 2 | false |
| `awaiting_response` | Awaiting response | in_progress | 3 | false |
| `call_postponed` | Call postponed | in_progress | 4 | false |
| `accepted_invite` | Accepted invite | success | 5 | false |
| `called_declined` | Called declined | declined | 6 | false |
| `emailed_declined` | Emailed declined | declined | 7 | false |
| `wrong_number` | Wrong number | unreachable | 8 | false |
| `not_reachable` | Not reachable | unreachable | 9 | false |
| `blacklisted` | Blacklisted | do_not_contact | 10 | true ⚠ |

**Indexes:** PK only (10 rows).
**Relationships:** referenced by `contacts.status`, `contact_history.old_status`, `contact_history.new_status`.

---

## 2. `teams`

**Purpose:** One row per team (one ED + up to 14 members). **[R3]** Launch has 6 teams with one ED each (Q-1). The number isn't fixed in the schema; the seed checks it (`USER_SEEDING.md`).

| Column | Type | Null | Default | Constraints / notes |
|---|---|---|---|---|
| `id` | `uuid` | NN | `gen_random_uuid()` | **PK** |
| `name` | `text` | NN | — | CHECK `char_length(btrim(name)) BETWEEN 1 AND 100`. Unique case-insensitively (index below). |
| `created_at` | `timestamptz` | NN | `now()` | |
| `updated_at` | `timestamptz` | NN | `now()` | Trigger `app.set_updated_at`. |

**No `ed_id` column** (spec deviation, see Overview §3). The ED of a team is:
```sql
SELECT id FROM users WHERE team_id = $team AND role = 'ed' AND is_active;
```
guaranteed to return at most one row by `users_one_active_ed_per_team`.

**Indexes**
- `teams_pkey` (id)
- `teams_name_key` UNIQUE on `lower(name)`

**Triggers:** `set_updated_at`; `audit_teams` (AFTER INSERT/UPDATE → `audit_log`).
**Delete behaviour:** never deleted by the app (no DELETE grant). Archiving ⚠ Q-20.

---

## 3. `users` — the allowed-users list

**Purpose:** Every person who may log in, seeded by Google email. Role and team decide what they see.

| Column | Type | Null | Default | Constraints / notes |
|---|---|---|---|---|
| `id` | `uuid` | NN | `gen_random_uuid()` | **PK**. HRDB's own id — exists *before* the person ever logs in. |
| `auth_user_id` | `uuid` | NULL | — | **UQ**. Identity-provider id (Supabase `auth.users.id`), linked on first successful login by matching email. `NULL` = never logged in. No hard FK into the `auth` schema (keeps portability; optional on Supabase). |
| `email` | `text` | NN | — | **UQ**. Google account email. CHECK `email = lower(btrim(email))` and CHECK `email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'`. |
| `name` | `text` | NULL | — | Filled from the Google profile on first login if not seeded. CHECK `char_length(name) <= 150`. |
| `role` | `text` | NN | — | CHECK IN (`member`, `ed`, `admin`). |
| `team_id` | `uuid` | NULL | — | **FK → teams(id)** ON DELETE RESTRICT. |
| `is_active` | `boolean` | NN | `true` | `false` = cannot log in; every RLS check fails on the next request. |
| `deactivated_at` | `timestamptz` | NULL | — | |
| `first_login_at` | `timestamptz` | NULL | — | Set when `auth_user_id` is linked. |
| `last_login_at` | `timestamptz` | NULL | — | |
| `created_at` | `timestamptz` | NN | `now()` | |
| `updated_at` | `timestamptz` | NN | `now()` | |

**Check constraints**
- `users_role_team_ck`: `(role = 'admin' AND team_id IS NULL) OR (role IN ('member','ed') AND team_id IS NOT NULL)` — Admin has no team; everyone else has exactly one.
- `users_active_ck`: `(is_active AND deactivated_at IS NULL) OR (NOT is_active AND deactivated_at IS NOT NULL)`.

**Indexes**
- `users_pkey` (id)
- `users_email_key` UNIQUE (email)
- `users_auth_user_id_key` UNIQUE (auth_user_id)
- `users_one_active_ed_per_team` UNIQUE (team_id) WHERE `role = 'ed' AND is_active`
- **Exactly two active Admins (Q-18, revised and approved 2026-12-12).** This replaces the earlier `users_one_active_admin` partial unique index, which was never created in `hrdb27`. Migration 0007 adds `public.enforce_two_active_admins()` (SECURITY DEFINER, fixed search_path) and three deferred constraint triggers on `users`: `trg_users_two_active_admins_ins`, `trg_users_two_active_admins_upd` (role, is_active) and `trg_users_two_active_admins_del`. At COMMIT they refuse any state other than "no users" or "exactly two active Admins". An advisory lock (key 2026121207) serialises the check, and changes at REPEATABLE READ are refused. Who the Admins are changes only through an atomic replacement (`POST /api/admin-replacements`).
- `users_team_role_idx` (team_id, role) WHERE `is_active` — team member lists, `visible_owner_ids()`

**Triggers**
- `set_updated_at`
- `users_team_capacity` (BEFORE INSERT/UPDATE OF role, team_id, is_active): locks the team row (`SELECT … FROM teams WHERE id = NEW.team_id FOR UPDATE`) then rejects if the team would exceed 14 active members ⚠ Q-17. Locking the team row makes the count safe under concurrency.
- `users_guard` (BEFORE UPDATE):
  - `email` and `auth_user_id` are immutable once `auth_user_id` is set (prevents re-pointing an account) ⚠ Q-37 for email changes.
  - **[R2]** A user who owns non-deleted contacts can't become `admin` (the Admin owns no contacts — spec). Their contacts must be handed over first ⚠ Q-51.
  - **[R2]** Changing `team_id` of a user who owns contacts follows Q-16 (baseline: allowed, contacts follow the owner; alternative: blocked until handover) ⚠ Q-16.
  - **[R2]** Deactivating a user who owns contacts follows Q-15 (baseline: only through `api.deactivate_user(user, handover_to)`, which hands over in the same transaction) ⚠ Q-15.
  - **[R2]** The last active Admin can't be deactivated or demoted (prevents lock-out).
  - **[R3]** Exception to the immutability of `auth_user_id`: it may be set to **NULL** (never to another value), and only when `hrdb.system_actor` is set, `hrdb.relink_ok = 'on'` and there is no app user in the session (`app.current_user_id()` is NULL). Clients have no UPDATE on `users` (R2), so only a developer's maintenance session can reach it. Used only after a restore into a new project, so users relink by email at their next sign-in (`BACKUP_AND_RECOVERY.md` §5.3). `audit_users` records it as `user.unlinked` ⚠ Q-59.
- `audit_users` (AFTER INSERT/UPDATE → `audit_log` with old/new role, team, is_active).

**Delete behaviour:** never deleted (referenced by history). Deactivate instead.

---

## 4. `contacts`

**Purpose:** One row per HR person. Current state only; the timeline lives in `contact_history`.

| Column | Type | Null | Default | Constraints / notes |
|---|---|---|---|---|
| `id` | `uuid` | NN | `gen_random_uuid()` | **PK** |
| `owner_id` | `uuid` | NN | — | **FK → users(id)** ON DELETE RESTRICT. Exactly one owner. Team = owner's team. |
| `hr_name` | `text` | NN | — | CHECK `char_length(btrim(hr_name)) BETWEEN 1 AND 200`. Required. |
| `company` | `text` | NN | — | CHECK `char_length(btrim(company)) BETWEEN 1 AND 200`. Required. |
| `phone` | `text` | NN | — | As entered (trimmed). CHECK `char_length(phone) BETWEEN 1 AND 40`. Required. |
| `phone_normalized` | `text` | NN* | **GENERATED ALWAYS AS (`app.normalize_phone(phone)`) STORED** | CHECK `phone_normalized IS NOT NULL` — i.e. an unparseable phone is rejected. Unique among non-deleted contacts. |
| `email` | `text` | NULL | — | As entered. CHECK `char_length(email) <= 254`. Optional. |
| `email_normalized` | `text` | NULL | **GENERATED ALWAYS AS (`app.normalize_email(email)`) STORED** | CHECK `email_normalized IS NULL OR email_normalized ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'`. Unique among non-deleted contacts. |
| `interview_mode` | `text` | NULL | — | CHECK IN (`online`, `offline`). |
| `hr_count` | `integer` | NN | `1` | CHECK `hr_count >= 1` ⚠ Q-39. |
| `transport` | `text` | NULL | — | CHECK IN (`none`, `own`, `required`). |
| `internship` | `boolean` | NN | `false` | |
| `address` | `text` | NULL | — | CHECK `char_length(address) <= 1000`. |
| `status` | `text` | NN | `'not_contacted'` | **FK → contact_statuses(code)**. |
| `follow_up_date` | `date` | NULL | — | Used with *Call postponed* ⚠ Q-11. |
| `notes` | `text` | NULL | — | General notes field from the spec. CHECK `char_length(notes) <= 2000`. Edits are traced in history (`details_updated`) ⚠ Q-10. |
| `created_by` | `uuid` | NN | — | **FK → users(id)**. Who added it (may differ from owner when an ED uploads for a member). Immutable. |
| `created_at` | `timestamptz` | NN | `now()` | Immutable. Earliest `created_at` wins = "first come". |
| `updated_at` | `timestamptz` | NN | `now()` | Shown as "Last updated". |
| `version` | `integer` | NN | `1` | Incremented on every update. Edit forms send the version they loaded; a mismatch means someone else changed it → "reload" instead of silently overwriting. |
| `deleted_at` | `timestamptz` | NULL | — | Soft delete. |
| `deleted_by` | `uuid` | NULL | — | **FK → users(id)**. |
| `delete_reason` | `text` | NULL | — | CHECK `char_length(delete_reason) <= 500`. |

\* Generated columns can't be declared NOT NULL directly in every PG version; the CHECK achieves the same.

**Check constraints**
- `contacts_deleted_ck`: `(deleted_at IS NULL AND deleted_by IS NULL AND delete_reason IS NULL) OR (deleted_at IS NOT NULL AND deleted_by IS NOT NULL AND delete_reason IS NOT NULL)` — **[R2]** reason required when deleted ⚠ Q-50.
- **[R2]** `contacts_email_blank_ck`: `email IS NULL OR btrim(email) <> ''` (empty string is stored as NULL, never as `''`).
- **[R2]** `contacts_phone_blank_ck`: `btrim(phone) <> ''`.

**Not stored on purpose:** `team_id`, member name/email, ED ("incharge") name/email. All derived from `owner_id` (spec rule; last year's bug).

**Indexes** (rationale in `INDEXING_AND_PERFORMANCE.md`)
- `contacts_pkey` (id)
- `contacts_phone_normalized_uq` UNIQUE (phone_normalized) WHERE `deleted_at IS NULL` ⚠ Q-5
- `contacts_email_normalized_uq` UNIQUE (email_normalized) WHERE `email_normalized IS NOT NULL AND deleted_at IS NULL`
- `contacts_owner_status_idx` (owner_id, status) WHERE `deleted_at IS NULL`
- `contacts_owner_updated_idx` (owner_id, updated_at DESC, id) WHERE `deleted_at IS NULL`
- `contacts_followup_idx` (owner_id, follow_up_date) WHERE `follow_up_date IS NOT NULL AND deleted_at IS NULL`
- `contacts_status_idx` (status) WHERE `deleted_at IS NULL`
- `contacts_updated_idx` (updated_at DESC, id) WHERE `deleted_at IS NULL` — Admin all-contacts list
- `contacts_hr_name_trgm` GIN (hr_name gin_trgm_ops); `contacts_company_trgm` GIN (company gin_trgm_ops); `contacts_phone_norm_trgm` GIN (phone_normalized gin_trgm_ops) — search (`pg_trgm`)
- `contacts_created_by_idx` (created_by); `contacts_deleted_by_idx` (deleted_by) WHERE NOT NULL — FK support

**Triggers** (order matters; BEFORE triggers fire alphabetically)
1. `contacts_a_guard` BEFORE INSERT/UPDATE — enforces *which changes* are allowed (see `SECURITY_AND_PERMISSIONS.md` §5): owner eligibility (active Member/ED), `owner_id` changes only inside the reassign functions, `created_by/created_at` immutable, only ED/Admin may set `deleted_*`, `admin_only` statuses, version bump, `updated_at`.
2. `contacts_z_history` AFTER INSERT/UPDATE — writes `contact_history` rows (created / status_changed / reassigned / details_updated / deleted / restored), reading the optional note, transfer id and upload id from transaction-local settings (`hrdb.note`, `hrdb.transfer_id`, `hrdb.upload_id`) set by the calling function. **[R2]** For `reassigned` it also records both owners' current `team_id` as `from_team_id`/`to_team_id`. The actor is `app.current_user_id()`, or else `hrdb.system_actor`, or else the trigger raises.

**Delete behaviour:** no DELETE grant; soft delete only.

**[R2] Write path:** clients have **SELECT only** on `contacts`. Every INSERT/UPDATE goes through an `api.*` function (§12), so that:
- duplicate errors are always mapped to `already_in_hrdb`, and no raw database detail reaches the client;
- the `expected_version` / `expected_status` checks can't be bypassed;
- note, transfer and upload context is always attached to the history row.

The RLS INSERT/UPDATE policies stay in place as a second line of defence.

---

## 5. `contact_history` (spec: `status_history`)

**Purpose:** Permanent, append-only timeline of everything that happened to a contact. Feeds the contact detail page, "Status history", "Recent activity" and the ED activity feed.

| Column | Type | Null | Default | Constraints / notes |
|---|---|---|---|---|
| `id` | `bigint` | NN | identity | **PK** (`GENERATED ALWAYS AS IDENTITY`) — also a tiebreaker for same-millisecond events. |
| `contact_id` | `uuid` | NN | — | **FK → contacts(id)** ON DELETE RESTRICT. |
| `event_type` | `text` | NN | — | CHECK IN (`created`, `status_changed`, `reassigned`, `details_updated`, `note_added`, `deleted`, `restored`). |
| `old_status` | `text` | NULL | — | **FK → contact_statuses(code)**. |
| `new_status` | `text` | NULL | — | **FK → contact_statuses(code)**. |
| `from_owner_id` | `uuid` | NULL | — | **FK → users(id)**. |
| `to_owner_id` | `uuid` | NULL | — | **FK → users(id)**. |
| `changed_fields` | `jsonb` | NULL | — | For `details_updated`: `{"phone": {"old": "...", "new": "..."}, ...}`. Only changed fields. |
| `note` | `text` | NULL | — | Optional note ("asked to call after 4 pm"). CHECK `char_length(note) <= 1000`. |
| `follow_up_date` | `date` | NULL | — | Follow-up date set with this change, if any (keeps the "why" with the "when"). |
| `transfer_id` | `uuid` | NULL | — | **FK → transfers(id)**, set for `reassigned` rows. |
| `upload_id` | `uuid` | NULL | — | **FK → uploads(id)**, set for `created` rows that came from an upload. |
| `from_team_id` | `uuid` | NULL | — | **[R2] FK → teams(id)**. Team of `from_owner_id` *at the time* of a `reassigned` event. A historical fact, never updated ⚠ Q-49. |
| `to_team_id` | `uuid` | NULL | — | **[R2] FK → teams(id)**. Team of `to_owner_id` at the time ⚠ Q-49. |
| `changed_by` | `uuid` | NULL | — | **FK → users(id)**. The person who made the change. |
| `system_actor` | `text` | NULL | — | **[R2]** Set instead of `changed_by` for non-app changes (`seed-script`, `maintenance:<who>:<why>`). CHECK `char_length <= 200` ⚠ Q-54. |
| `changed_at` | `timestamptz` | NN | `now()` | |

**Check constraints (shape per event type)**
- `created` → `new_status` and `to_owner_id` NOT NULL.
- `status_changed` → `old_status`, `new_status` NOT NULL and `old_status <> new_status`.
- `reassigned` → `from_owner_id`, `to_owner_id`, `transfer_id` NOT NULL and `from_owner_id <> to_owner_id`.
- `details_updated` → `changed_fields` NOT NULL.
- `note_added` → `note` NOT NULL ⚠ Q-40.
- **[R2]** `deleted` → `note` (the delete reason) NOT NULL ⚠ Q-50. `restored` → no extra fields.
- **[R2]** `transfer_id`, `from_team_id`, `to_team_id` only on `reassigned`; `upload_id` only on `created`.
- **[R2]** Attribution: `num_nonnulls(changed_by, system_actor) = 1`. Every row has exactly one accountable actor. The history trigger raises if neither the session user nor `hrdb.system_actor` is available.

**Indexes**
- `contact_history_pkey` (id)
- `contact_history_contact_idx` (contact_id, changed_at DESC, id DESC) — contact timeline
- `contact_history_changed_at_idx` (changed_at DESC, id DESC) — activity feeds
- `contact_history_changed_by_idx` (changed_by, changed_at DESC) — "my recent activity"
- `contact_history_transfer_idx` (transfer_id) WHERE NOT NULL
- `contact_history_upload_idx` (upload_id) WHERE NOT NULL
- `contact_history_from_owner_idx` (from_owner_id) WHERE NOT NULL; `contact_history_to_owner_idx` (to_owner_id) WHERE NOT NULL — FK support, "where did this member's contacts go"
- **[R2]** `contact_history_from_team_idx` (from_team_id) WHERE NOT NULL; `contact_history_to_team_idx` (to_team_id) WHERE NOT NULL — FK support, cross-team movement reports

**Append-only:** no UPDATE/DELETE grant + `forbid_modification` trigger. Rows are written by the `contacts_z_history` trigger (or `api.add_contact_note`), never directly by clients.

---

## 6. `transfers`

**Purpose:** One row per reassignment/handover operation. The individual moves are the `contact_history` rows with this `transfer_id`.

| Column | Type | Null | Default | Constraints / notes |
|---|---|---|---|---|
| `id` | `uuid` | NN | `gen_random_uuid()` | **PK** |
| `transfer_type` | `text` | NN | — | CHECK IN (`reassign`, `handover`). `handover` = all active contacts of one owner. |
| `is_cross_team` | `boolean` | NN | `false` | True if any moved contact changed team. Only the Admin can create these. |
| `from_owner_id` | `uuid` | NULL | — | **FK → users(id)**. Set for handover, or when every moved contact had the same previous owner. |
| `to_owner_id` | `uuid` | NN | — | **FK → users(id)**. |
| `initiated_by` | `uuid` | NN | — | **FK → users(id)**. |
| `reason` | `text` | NULL | — | CHECK `char_length(reason) <= 500` ⚠ Q-13 (required or optional). |
| `contacts_requested` | `integer` | NN | `0` | CHECK `>= 0`. |
| `contacts_moved` | `integer` | NN | `0` | CHECK `>= 0`. |
| `contacts_skipped` | `integer` | NN | `0` | CHECK `>= 0`. Already owned by the destination. |
| `created_at` | `timestamptz` | NN | `now()` | |

CHECK `contacts_moved + contacts_skipped = contacts_requested`.

**Indexes**
- `transfers_pkey` (id)
- `transfers_initiated_by_idx` (initiated_by, created_at DESC)
- `transfers_to_owner_idx` (to_owner_id); `transfers_from_owner_idx` (from_owner_id) WHERE NOT NULL

**Immutability:** written once by `api.reassign_contacts` / `api.handover_contacts` inside their transaction; clients have no INSERT/UPDATE/DELETE grant.

**Approvals:** not in the spec (EDs and Admin reassign directly). If wanted later, this table gains `state` (`pending/approved/rejected/cancelled/completed`), `decided_by`, `decided_at`, plus a `transfer_items` table for pending (not-yet-applied) contact ids ⚠ Q-12.

---

## 7. `uploads`

**Purpose:** One row per bulk upload: who, for whom, from where, what state it's in, and the final counts. Kept forever as upload history.

| Column | Type | Null | Default | Constraints / notes |
|---|---|---|---|---|
| `id` | `uuid` | NN | `gen_random_uuid()` | **PK** |
| `idempotency_key` | `uuid` | NN | — | **UQ**. Generated by the client per upload attempt; re-sending "create upload" returns the existing row. |
| `uploaded_by` | `uuid` | NN | — | **FK → users(id)**. |
| `target_owner_id` | `uuid` | NN | — | **FK → users(id)**. Owner of every contact created (spec `for_member_id`). Must pass `app.can_assign_to`. |
| `source_type` | `text` | NN | — | CHECK IN (`csv`, `xlsx`, `google_sheets`). |
| `file_name` | `text` | NULL | — | CHECK `char_length(file_name) <= 255`. |
| `source_url` | `text` | NULL | — | Google Sheets link. CHECK `char_length(source_url) <= 2000`. |
| `file_sha256` | `text` | NULL | — | Fingerprint of the parsed content; lets the UI warn "you uploaded this exact file on 2 Dec". Not unique (re-uploading is legitimate). |
| `column_mapping` | `jsonb` | NULL | — | `{"HR Name": "hr_name", "Phone": "phone", ...}` — spreadsheet header → HRDB field ⚠ Q-23. |
| `state` | `text` | NN | `'staging'` | CHECK IN (`staging`, `validated`, `committed`, `failed`, `cancelled`, `expired`). See state machine in `BULK_UPLOAD_FLOW.md`. |
| `rows_total` | `integer` | NN | `0` | CHECK `>= 0`. |
| `rows_valid` | `integer` | NN | `0` | Preview: new rows. |
| `rows_invalid` | `integer` | NN | `0` | Preview: rows with errors. |
| `rows_duplicate` | `integer` | NN | `0` | Preview: already in HRDB (incl. blacklisted). |
| `rows_duplicate_in_file` | `integer` | NN | `0` | Preview: repeats an earlier row of the same file. |
| `rows_added` | `integer` | NN | `0` | Final: contacts actually created. |
| `rows_skipped` | `integer` | NN | `0` | Final: everything not added. |
| `error_message` | `text` | NULL | — | For `failed`. CHECK `char_length <= 2000`. |
| `cancelled_by` | `uuid` | NULL | — | **[R2] FK → users(id)**. Who cancelled (uploader or Admin). |
| `created_at` | `timestamptz` | NN | `now()` | |
| `validated_at` | `timestamptz` | NULL | — | |
| `committed_at` | `timestamptz` | NULL | — | |
| `expires_at` | `timestamptz` | NN | `now() + interval '24 hours'` | Uncommitted uploads expire ⚠ Q-22. |
| `updated_at` | `timestamptz` | NN | `now()` | |

**Check constraints**
- `uploads_source_ck`: `(source_type = 'google_sheets' AND source_url IS NOT NULL) OR (source_type IN ('csv','xlsx') AND file_name IS NOT NULL)`.
- `uploads_committed_ck`: `state <> 'committed' OR (committed_at IS NOT NULL AND rows_added + rows_skipped = rows_total)`.
- `uploads_failed_ck`: `state <> 'failed' OR error_message IS NOT NULL`.
- **[R2]** `uploads_cancelled_ck`: `(state = 'cancelled') = (cancelled_by IS NOT NULL)`.
- **[R2]** `uploads_counts_ck`: `state IN ('staging','failed','cancelled','expired') OR rows_valid + rows_invalid + rows_duplicate + rows_duplicate_in_file = rows_total`.

**[R2] Trigger `uploads_guard`** (BEFORE UPDATE): only these state transitions are allowed:
- `staging → validated | cancelled | expired | failed`
- `validated → staging | validated | committed | cancelled | expired | failed`

Terminal states (`committed`, `failed`, `cancelled`, `expired`) are frozen. `uploaded_by`, `target_owner_id`, `idempotency_key` and `created_at` are immutable.

**Indexes**
- `uploads_pkey` (id); `uploads_idempotency_key_key` UNIQUE (idempotency_key)
- `uploads_uploaded_by_idx` (uploaded_by, created_at DESC)
- `uploads_target_owner_idx` (target_owner_id, created_at DESC)
- `uploads_open_idx` (expires_at) WHERE `state IN ('staging','validated')` — expiry job

**Writes:** only through `api.*upload*` functions. No DELETE.

---

## 8. `upload_rows` — staging

**Purpose:** One row per spreadsheet row of an upload: original cells, mapped values, validation result, and final outcome.

| Column | Type | Null | Default | Constraints / notes |
|---|---|---|---|---|
| `id` | `bigint` | NN | identity | **PK** |
| `upload_id` | `uuid` | NN | — | **FK → uploads(id)** ON DELETE CASCADE (uploads themselves are never deleted; cascade only documents ownership). |
| `row_number` | `integer` | NN | — | 1-based row in the file, excluding the header. CHECK `>= 1`. |
| `raw_data` | `jsonb` | NULL | — | Original cells keyed by header. Purged after retention period ⚠ Q-22. |
| `mapped_data` | `jsonb` | NULL | — | Canonical fields after mapping/trimming: `hr_name, company, phone, email, interview_mode, hr_count, transport, internship, address`. Purged with `raw_data`. |
| `phone_normalized` | `text` | NULL | — | Computed by `app.normalize_phone` during validation. |
| `email_normalized` | `text` | NULL | — | Computed by `app.normalize_email`. |
| `validation_status` | `text` | NN | `'pending'` | CHECK IN (`pending`, `valid`, `invalid`, `duplicate_in_hrdb`, `duplicate_in_file`). |
| `validation_errors` | `jsonb` | NULL | — | Array of `{"field": "phone", "code": "required", "message": "Phone is required"}`. |
| `outcome` | `text` | NULL | — | Set at commit. CHECK IN (`inserted`, `skipped_duplicate`, `skipped_invalid`). |
| `contact_id` | `uuid` | NULL | — | **FK → contacts(id)** ON DELETE RESTRICT. The contact this row created. |
| `created_at` | `timestamptz` | NN | `now()` | |

**Constraints**
- UNIQUE (`upload_id`, `row_number`) — re-sending a chunk cannot duplicate rows.
- CHECK `outcome <> 'inserted' OR contact_id IS NOT NULL`.

**Never stored:** the id or owner of the existing contact a duplicate matched (privacy rule R7).

**Indexes**
- `upload_rows_pkey` (id); `upload_rows_upload_row_key` UNIQUE (upload_id, row_number)
- `upload_rows_upload_status_idx` (upload_id, validation_status)
- `upload_rows_upload_phone_idx` (upload_id, phone_normalized); `upload_rows_upload_email_idx` (upload_id, email_normalized) — in-file duplicate detection
- `upload_rows_contact_key` UNIQUE (contact_id) WHERE NOT NULL — a contact is created by at most one staged row

**Retention:** rows may be physically deleted by a scheduled purge after N days; the `uploads` summary remains ⚠ Q-22.

---

## 9. `hr_pitch_sections` (spec: `hr_pitch`)

**Purpose:** The single shared HR Pitch, as ordered sections. Readable by every active user, editable by the Admin.

| Column | Type | Null | Default | Constraints / notes |
|---|---|---|---|---|
| `id` | `uuid` | NN | `gen_random_uuid()` | **PK** |
| `section_title` | `text` | NN | — | CHECK `char_length(btrim(section_title)) BETWEEN 1 AND 200`. |
| `body` | `text` | NN | — | Markdown/plain text. Placeholder `{{caller_name}}` is replaced by the UI with the viewer's name. CHECK `char_length(body) <= 20000`. |
| `display_order` | `integer` | NN | — | CHECK `>= 1`. **UQ, DEFERRABLE INITIALLY DEFERRED** so sections can be reordered in one transaction (swap 2 and 3). |
| `created_at` | `timestamptz` | NN | `now()` | |
| `updated_at` | `timestamptz` | NN | `now()` | |
| `updated_by` | `uuid` | NULL | — | **FK → users(id)**. `NULL` for seeded text. |

**Indexes:** PK; the deferrable unique constraint on `display_order`.
**History:** every insert/update/delete is copied to `audit_log` (old and new body), so earlier wording can always be recovered ⚠ Q-36. Deleting a section is allowed (Admin), because the audit log keeps its text.

---

## 10. `audit_log`

**Purpose:** Append-only record of sensitive actions that are **not** contact changes.

| Column | Type | Null | Default | Constraints / notes |
|---|---|---|---|---|
| `id` | `bigint` | NN | identity | **PK** |
| `occurred_at` | `timestamptz` | NN | `now()` | |
| `actor_id` | `uuid` | NULL | — | **FK → users(id)**. The person who acted. |
| `system_actor` | `text` | NULL | — | **[R2]** Set instead of `actor_id` for seed/jobs/maintenance. CHECK `num_nonnulls(actor_id, system_actor) = 1`, except for `auth.login_denied`, where both may be NULL (the person isn't a user) ⚠ Q-54. |
| `action` | `text` | NN | — | CHECK `action ~ '^[a-z_]+\.[a-z_]+$'`, e.g. `user.created`, `user.linked` [R2], `user.unlinked` [R3], `user.role_changed`, `user.team_changed`, `user.deactivated`, `user.reactivated`, `team.created`, `team.renamed`, `team.ed_changed` [R2], `pitch.section_created`, `pitch.section_updated`, `pitch.section_deleted`, `export.contacts`, `auth.login_denied`, `system.maintenance` [R2]. |
| `entity_type` | `text` | NN | — | CHECK IN (`user`, `team`, `hr_pitch_section`, `export`, `auth`, `system`). |
| `entity_id` | `uuid` | NULL | — | Id of the affected row (no FK: polymorphic). |
| `team_id` | `uuid` | NULL | — | **FK → teams(id)**. Team the action concerns, when there is one (lets an ED-scoped view exist later). |
| `old_data` | `jsonb` | NULL | — | Changed fields before. |
| `new_data` | `jsonb` | NULL | — | Changed fields after. |
| `metadata` | `jsonb` | NULL | — | E.g. for exports: `{"scope": "team", "team_id": "...", "row_count": 412}`. Never the exported data itself. |

**Indexes**
- `audit_log_pkey` (id)
- `audit_log_occurred_idx` (occurred_at DESC)
- `audit_log_actor_idx` (actor_id, occurred_at DESC)
- `audit_log_entity_idx` (entity_type, entity_id, occurred_at DESC)

**Append-only:** no UPDATE/DELETE grant + `forbid_modification` trigger. Written by triggers on `users`, `teams`, `hr_pitch_sections` and by `api.export_contacts`.

---

## 11. Views (all `WITH (security_invoker = true)` so RLS of the caller applies)

| View | Purpose | Shape |
|---|---|---|
| `contacts_view` | Contact lists and detail with derived owner/team/ED info | `contacts.*` (non-deleted) + `owner_name`, `owner_email`, `team_id`, `team_name`, `ed_name`, `ed_email`, `status_label`, `status_group`, `is_blacklisted` |
| `contact_status_counts` | Homepage counts, member graph, team graph, team totals | `owner_id`, `team_id`, `status`, `status_group`, `contact_count` (GROUP BY over visible contacts) |
| `contact_history_view` | Timeline/activity feed with display names | `contact_history.*` + `changed_by_name`, `from_owner_name`, `to_owner_name`, status labels (names via `app.user_display_name`) |
| `follow_ups_due` | Today's follow-ups | visible contacts where `follow_up_date <= (now() AT TIME ZONE 'Asia/Kolkata')::date` |

Because the views run with the caller's permissions, a Member querying `contact_status_counts` only ever counts their own contacts; an ED gets their team's rows grouped per member (the member graph); the Admin gets everything (the team graph groups by `team_id`).

---

## 12. Database functions (the write API)

Listed here so the schema is complete; behaviour is specified in the flow documents. All run as one transaction each. All are `SECURITY DEFINER` with an explicit authorization check at the top using the `app.*` helpers (see `SECURITY_AND_PERMISSIONS.md` §6).

| Function | Who | Purpose |
|---|---|---|
| `api.claim_profile()` | any newly signed-in user | Link `auth_user_id` by verified email; fill `name`; set login timestamps. With no active row it records `auth.login_denied` and returns `{"status": "access_not_granted"}` instead of raising, so the audit row is kept. Only a Google-provider token can claim a profile. |
| `api.create_contact(fields, owner_id)` | Member/ED/Admin | Insert one contact (RLS + guard enforce scope). Duplicate → error code `already_in_hrdb`, nothing else. |
| `api.update_contact_details(contact_id, fields, expected_version)` | Member/ED/Admin | Edit details with optimistic concurrency. |
| `api.update_contact_status(contact_id, new_status, note, follow_up_date, expected_status)` | Member/ED/Admin | Status + note + follow-up in one transaction. **[R2]** Rejects with `status_changed` if the current status ≠ `expected_status` ⚠ Q-46. |
| `api.add_contact_note(contact_id, note)` | Member/ED/Admin | Note without a status change ⚠ Q-40. |
| `api.soft_delete_contact(contact_id, reason)` / `api.restore_contact(contact_id)` | ED/Admin · Admin | Soft delete / restore ⚠ Q-5. |
| `api.check_duplicates(phones text[], emails text[])` | any | Returns one boolean per input: "already in HRDB". SECURITY DEFINER; reveals nothing else. |
| `api.create_upload(...)`, `api.stage_upload_rows(upload_id, rows jsonb)`, `api.validate_upload(upload_id)`, `api.commit_upload(upload_id)`, `api.cancel_upload(upload_id)`, `api.mark_upload_failed(upload_id, message)` | uploader | See `BULK_UPLOAD_FLOW.md`. |
| `api.reassign_contacts(contact_ids uuid[], to_owner_id, reason)` | ED/Admin | See `TRANSFER_FLOW.md`. |
| `api.handover_contacts(from_owner_id, to_owner_id, reason)` | Admin | See `TRANSFER_FLOW.md`. |
| `api.set_team_ed(team_id, new_ed_id, old_ed_action)` | Admin | Change a team's ED in one transaction ⚠ Q-19. |
| `api.export_contacts(scope, team_id)` | ED/Admin | Returns rows for CSV and writes an `audit_log` entry. |
| **[R2]** `api.update_user(user_id, role, team_id)` | Admin | Locks affected team row(s) first, then the user (lock order, `CONCURRENCY_AND_TRANSACTIONS.md` §2). |
| **[R2]** `api.deactivate_user(user_id, handover_to)` / `api.reactivate_user(user_id)` | Admin | Deactivation + handover in one transaction ⚠ Q-15. |

**[R2] Error contract:** functions never return raw database errors. They return stable codes: `already_in_hrdb`, `stale_version`, `status_changed`, `not_found` (also used for "not allowed", so existence isn't revealed), `out_of_scope`, `invalid_field` (+ field list), `busy_retry`.

---

## 13. Revision 2 changelog

| Change | Reason (review finding) |
|---|---|
| `contact_history.system_actor`, `audit_log.system_actor`, exactly-one-actor CHECKs | A-2: no anonymous changes |
| `contact_history.from_team_id`, `to_team_id` | T-2: team at the time of a move |
| Event-type CHECKs for `transfer_id`, `upload_id`, `deleted` | I-3 |
| `contacts` blank-email/phone CHECKs; delete reason required | I-1, I-2 |
| `uploads.cancelled_by`, counts CHECK, `uploads_guard` | B-7, B-8, I-6 |
| `users_guard` role/team/deactivation rules; last-Admin protection | U-4, I-7 |
| Contacts writable only through `api.*` | S-2, K-4 |
| `expected_status` on status changes | K-2 |
| `api.update_user`, `api.deactivate_user`, error contract | K-3, S-5 |

## 14. Revision 3 changelog (operational decisions, 2026-12-04)

| Decision | Schema impact |
|---|---|
| Q-1: 6 teams, 6 EDs, one ED per team | None. `users_one_active_ed_per_team` already allows at most one ED per team; "exactly one" is a seed and health check (`USER_SEEDING.md`), not a permanent constraint |
| Q-41: seed users from a validated CSV | None. Existing constraints back up the seed validation (`USER_SEEDING.md` §5) |
| Q-38: clean start, archival-ready | None. One database per season; no `season` column (`BACKUP_AND_RECOVERY.md` §8) |
| Q-33: nightly `pg_dump` to private storage | No table change. **[R3]** `users_guard` maintenance-only unlink of `auth_user_id` and the `user.unlinked` audit action ⚠ Q-59. A backup login role ⚠ Q-57 (`SECURITY_AND_PERMISSIONS.md` §3) |
