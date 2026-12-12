# HRDB — Relationships

Every foreign key, what it means, its cardinality and what happens on delete/update.

**Global rule: `ON DELETE RESTRICT` and `ON UPDATE RESTRICT` everywhere**, with one documented exception (`upload_rows → uploads`). Primary keys are never updated. Since users, teams, contacts and logs are never hard-deleted, RESTRICT only ever fires if someone bypasses the app — and then it fails loudly instead of silently destroying history.

---

## 1. Foreign key catalogue

| # | Child column | → Parent | Cardinality | Nullable | On delete | Meaning |
|---|---|---|---|---|---|---|
| 1 | `users.team_id` | `teams.id` | many users → one team | Yes (Admin only) | RESTRICT | The team a Member/ED belongs to. |
| 2 | `contacts.owner_id` | `users.id` | many contacts → one owner | **No** | RESTRICT | The one person who works this contact. |
| 3 | `contacts.created_by` | `users.id` | many → one | No | RESTRICT | Who added it (uploader or form user). |
| 4 | `contacts.deleted_by` | `users.id` | many → one | Yes | RESTRICT | Who soft-deleted it. |
| 5 | `contacts.status` | `contact_statuses.code` | many → one | No | RESTRICT | Current status. |
| 6 | `contact_history.contact_id` | `contacts.id` | many events → one contact | No | RESTRICT | Timeline entry for this contact. |
| 7 | `contact_history.old_status` | `contact_statuses.code` | many → one | Yes | RESTRICT | Status before. |
| 8 | `contact_history.new_status` | `contact_statuses.code` | many → one | Yes | RESTRICT | Status after. |
| 9 | `contact_history.from_owner_id` | `users.id` | many → one | Yes | RESTRICT | Previous owner (reassignment). |
| 10 | `contact_history.to_owner_id` | `users.id` | many → one | Yes | RESTRICT | New owner (reassignment / creation). |
| 11 | `contact_history.changed_by` | `users.id` | many → one | Yes (system) | RESTRICT | Who made the change. |
| 12 | `contact_history.transfer_id` | `transfers.id` | many moves → one transfer | Yes | RESTRICT | The operation this move was part of. |
| 13 | `contact_history.upload_id` | `uploads.id` | many → one | Yes | RESTRICT | Upload that created the contact. |
| 14 | `transfers.from_owner_id` | `users.id` | many → one | Yes | RESTRICT | Source owner (handover / single-source reassign). |
| 15 | `transfers.to_owner_id` | `users.id` | many → one | No | RESTRICT | Destination owner. |
| 16 | `transfers.initiated_by` | `users.id` | many → one | No | RESTRICT | ED/Admin who did it. |
| 17 | `uploads.uploaded_by` | `users.id` | many → one | No | RESTRICT | Who uploaded. |
| 18 | `uploads.target_owner_id` | `users.id` | many → one | No | RESTRICT | Who will own the new contacts. |
| 19 | `upload_rows.upload_id` | `uploads.id` | many rows → one upload | No | **CASCADE** | Staged rows belong to their upload (uploads are never deleted in practice; CASCADE just states ownership). |
| 20 | `upload_rows.contact_id` | `contacts.id` | one row → zero/one contact | Yes | RESTRICT | Contact created from this row. |
| 21 | `hr_pitch_sections.updated_by` | `users.id` | many → one | Yes (seed) | RESTRICT | Last editor. |
| 22 | `audit_log.actor_id` | `users.id` | many → one | Yes (system) | RESTRICT | Who did it. |
| 23 | `audit_log.team_id` | `teams.id` | many → one | Yes | RESTRICT | Team concerned. |
| 24 | **[R2]** `contact_history.from_team_id` | `teams.id` | many → one | Yes (only on `reassigned`) | RESTRICT | Previous owner's team at the moment of the move. |
| 25 | **[R2]** `contact_history.to_team_id` | `teams.id` | many → one | Yes (only on `reassigned`) | RESTRICT | New owner's team at the moment of the move. |
| 26 | **[R2]** `uploads.cancelled_by` | `users.id` | many → one | Yes | RESTRICT | Who cancelled the upload. |

**[R2] Historical snapshots vs copies.** `from_team_id`/`to_team_id` don't break the "team is never copied" rule. They record *where the contact was at that moment*, a fact that never changes. A copy of the *current* team on `contacts` would have to change whenever a member moves, and could drift. The snapshot can't drift, because it is never updated.

`audit_log.entity_id` is intentionally **not** a foreign key: it can point at a user, a team or a pitch section. The log must survive even if (hypothetically) the referenced row were removed.

FK columns that need their own index (Postgres doesn't create them automatically) are listed in `INDEXING_AND_PERFORMANCE.md` §3.

---

## 2. Relationships explained

### 2.1 Teams ↔ Users
- A team has **0..1 active ED** and **0..14 active members** (cap ⚠ Q-17).
- A Member or ED has **exactly one** team (`users_role_team_ck`). The Admin has none.
- One active ED per team: unique partial index `users_one_active_ed_per_team`.
- An ED leads exactly one team (they belong to exactly one), matching "each ED leads one team".

**Why no `teams.ed_id`:** with both `users.team_id → teams` and `teams.ed_id → users`, you'd need to insert one of them with a NULL and back-fill (circular), and nothing stops `teams.ed_id` pointing at a user whose own `team_id` is a different team. Deriving the ED from `users` removes both problems; the unique index gives the same "one ED per team" guarantee.

### 2.2 Users ↔ Contacts (ownership)
- Every contact has **exactly one** owner (`owner_id NOT NULL`).
- An owner must be an **active Member or ED** at the moment they are assigned (guard trigger; a CHECK can't look at another table). The Admin never owns contacts (spec: "no contact list of their own").
- If an owner is later deactivated, their contacts **stay** owned by them until reassigned/handed over ⚠ Q-15.
- A contact's team changes automatically if its owner changes team ⚠ Q-16.

### 2.3 Contacts ↔ Contact history
- One contact has **1..n** history rows (the `created` row always exists).
- History is append-only. It's tied to the *contact*, not the owner, so it "stays attached to the contact" through any number of reassignments (spec rule 3).
- History refers to users by id (`changed_by`, `from_owner_id`, `to_owner_id`), so renaming a user later doesn't falsify history, and the UI shows today's name via `app.user_display_name`.

### 2.4 Transfers ↔ Contact history
- One transfer has **0..n** `reassigned` history rows (0 if every requested contact was already owned by the destination).
- Each `reassigned` row belongs to **exactly one** transfer (`transfer_id` NOT NULL for that event type — enforced in the history-row CHECK).
- There is no separate `transfer_items` table: the history rows *are* the items, which avoids storing every move twice.

### 2.5 Uploads ↔ Upload rows ↔ Contacts
- One upload has **0..n** staged rows (unique `row_number` per upload).
- A staged row creates **0 or 1** contact (`contact_id`). A contact is created by **at most one** staged row (only one row can win the unique phone/email; enforced in practice by the unique index on contacts, and optionally by a UNIQUE on `upload_rows.contact_id` — recommended).
- The contact's own `created` history row also carries `upload_id`, so "where did this contact come from?" is answerable even after staging rows are purged.

### 2.6 Statuses
- `contact_statuses` is a lookup table; contacts and history reference it by `code`. Adding a new status later is an INSERT, not a schema change. Removing one is blocked while any contact or history row uses it (RESTRICT), which is what you want.

### 2.7 HR Pitch and audit
- `hr_pitch_sections` has no relationship to teams: one pitch for everyone (decided in spec).
- `audit_log` references the actor and (optionally) the team; it is a sink — nothing references it.

---

## 3. Cardinality summary

| From | To | Cardinality |
|---|---|---|
| team | active ED | 0..1 |
| team | active members | 0..14 ⚠ |
| user (member/ed) | team | exactly 1 |
| user (admin) | team | 0 |
| contact | owner | exactly 1 |
| owner | contacts | 0..n |
| contact | history rows | 1..n |
| transfer | reassigned history rows | 0..n |
| upload | staged rows | 0..n |
| staged row | created contact | 0..1 |
| contact | staged row that created it | 0..1 |

---

## 4. Integrity rules that a foreign key alone can't express

| Rule | Enforced by |
|---|---|
| Admin has no team; Member/ED have one | CHECK `users_role_team_ck` |
| At most one active ED per team | Partial unique index |
| Exactly two active Admins, always (Q-18, 2026-12-12) | Deferred constraint triggers checked at COMMIT (migration 0007) |
| ≤ 14 active members per team ⚠ Q-17 | Trigger with team-row lock |
| Contact owner is an active Member/ED | `contacts_a_guard` trigger |
| ED can only assign within own team; Member only to self | RLS `WITH CHECK app.can_assign_to(owner_id)` |
| `owner_id` changes only via reassign/handover (always with history) | Guard trigger checks the transaction-local flag set by those functions |
| Same cleaned phone/email never twice | Partial unique indexes on generated columns |
| History and audit never change | No grants + `forbid_modification` trigger |
| Upload committed exactly once | Row lock + state check in `api.commit_upload` |
| `reassigned` history row has both owners and a transfer | CHECK on `contact_history` |

---

## 5. [R2] User and team model: verification against the spec

| Spec statement | Design | Verdict |
|---|---|---|
| "Each ED leads one team of 14 members" | ED has exactly one `team_id`; at most one active ED per team (partial unique index) | ✔ An ED can't lead two teams |
| "Team: one ED plus their 14 members" | Members and the ED share `team_id`; ≤ 14 active members (trigger, Q-17) | ✔ |
| `users.team_id` (spec data model) | `users.team_id` | ✔ One team per user; no many-to-many needed |
| `teams.ed_id` "points to a user with role ed" | Derived from `users` (J1); alternative with composite FK in Q-52 | ✔ Same guarantee, no cycle |
| "There is one Admin … do not … keep their own contacts" | Admin: `team_id IS NULL`; can't own contacts (guard); **two** active Admins (Q-18 revised and approved 2026-12-12; deferred triggers, migration 0007) | ✔ (deliberate change from the spec) |
| Admin "change their role or team, deactivate them" | `api.update_user`, `api.deactivate_user` with guard rules (Q-15, Q-16, Q-51) | ✔ Side effects now explicit |
| Admin "Manage teams: create or rename a team, change its ED" | `teams` insert/update; `api.set_team_ed` | ✔ |
| "If someone joins or leaves mid-way, the Admin updates the list" | Add user; deactivate (+ handover) | ✔ |

## 6. [R2] Role constraint matrix

| Rule | member | ed | admin | Enforced by |
|---|---|---|---|---|
| Must have a team | yes | yes | no (must be NULL) | CHECK `users_role_team_ck` |
| Per-team limit (active) | ≤ 14 ⚠ Q-17 | ≤ 1 | — | trigger / partial unique index |
| Global limit (active) | — | — | exactly 2 (Q-18) | deferred constraint triggers (0007) |
| May own contacts | yes | yes | **no** | guard on `contacts` + guard on `users` (role change) |
| May be upload target | yes (self, or by ED/Admin) | yes | no | `app.can_assign_to` |
| May be reassign destination | yes | yes | no | `app.can_assign_to` |
| Role change member → ed | allowed if the team has no active ED | — | — | partial unique index |
| Role change ed → member | allowed (team left without ED, Q-19) | — | — | — |
| Role change → admin | only if owning no contacts and no active Admin exists | same | — | `users_guard` ⚠ Q-51 |
| Role change admin → member/ed | needs a team; blocked if last active Admin | same | — | CHECK + `users_guard` |
| Team change | contacts follow the owner ⚠ Q-16 | same; can't enter a team that has an active ED | — | derived scope; unique index |
| Deactivation while owning contacts | via `api.deactivate_user` with handover ⚠ Q-15 | same | only through an Admin replacement (Q-18) | backend + 0007 triggers |

## 7. [R2] Is anything in the relationships still at risk?

| Risk | Status |
|---|---|
| A team's ED belongs to another team | Impossible (ED derived from team membership) |
| Two active EDs in a team | Impossible (unique index) |
| A contact owned by the Admin or by nobody | Impossible (NOT NULL + guards) |
| A contact's team disagreeing with its owner's team | Impossible (not stored) |
| History pointing at a deleted contact/user/team | Impossible (no hard deletes, RESTRICT) |
| A reassignment without a transfer header | Impossible (CHECK on `reassigned` rows) |
| A staged row linked to two contacts, or two rows to one contact | Impossible (single FK + unique `contact_id`) |
| Contacts silently changing team when their owner moves | **By design** (spec: team = owner's team). Flagged for decision in Q-16 |
