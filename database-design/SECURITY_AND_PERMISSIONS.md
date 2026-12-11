# HRDB — Security and Permissions

Spec requirement: *"Each role sees one fixed slice of the data, and the database itself enforces that slice. Hiding buttons in the UI is not enough."* This document shows how the database enforces it, independently of the frontend and of whichever backend framework is chosen.

---

## 1. Threat model (what we defend against)

| Threat | Example | Defence |
|---|---|---|
| Curious member | Opens `/contacts/<id>` of a teammate | RLS: zero rows → "not found" |
| Crafted API call | Calls the REST API directly with another team's filter | RLS applies to every query, whatever the filter |
| Member escalating | PATCHes `owner_id`, `deleted_at`, or `role` | Guard triggers + grants (SELECT-only on contacts/users, writes via `api.*`) + RLS `WITH CHECK` |
| ED overreach | Reassigns into / reads from another team | RLS scope = own team; `can_assign_to` checks destination |
| Deactivated user with a live session | Keeps using an open tab | Every RLS helper requires `is_active` → empty results on the next request |
| Stranger with a Google account | Signs in | Not in `users` → refused at sign-in ("access not granted"); even if a session existed, `current_user_id()` is NULL → no rows |
| Duplicate probing | Learns who owns an HR | Duplicate check returns only a boolean; owner never stored or returned |
| Tampering with history | Edits/deletes a status change | No UPDATE/DELETE grants + trigger that raises |
| Leaked service key | Full DB access | Key only on the server, never in the browser; rotate on suspicion |
| Bulk data theft by an insider | Exports everything | Exports limited by role and every export written to `audit_log` |
| CSV formula injection | A cell `=HYPERLINK(...)` in an export | Export escapes leading `= + - @` |

## 2. Authentication & the allowed-users list

1. **Google sign-in only**; no passwords stored by HRDB.
2. **No self sign-up.** On Supabase, a *before-user-created* auth hook checks `lower(email)` against `users` where `is_active`; unknown → sign-in refused → frontend shows "access not granted". On any other stack, the backend performs the same check before issuing a session. The refusal is written to `audit_log` (`auth.login_denied`, email in metadata) — optional ⚠ Q-35.
3. **Linking.** After the first successful sign-in, `api.claim_profile()` sets `users.auth_user_id` to the identity-provider id, fills `name` from the Google profile if empty, and sets `first_login_at`. It only links when the verified Google email equals `users.email` and `auth_user_id` is still NULL. Once linked, the link can't be changed by the app (guard trigger).
4. **Identity in the database.** `app.current_user_id()` resolves the caller *on every statement*:
   ```sql
   -- Supabase version (STABLE, SECURITY DEFINER, search_path pinned)
   SELECT id FROM public.users
   WHERE auth_user_id = auth.uid() AND is_active;
   ```
   Returns NULL for unknown or deactivated users, which makes every policy below evaluate to false.
5. **Deactivation is instant** because of (4): the JWT may still be valid for up to an hour, but it maps to no active user. The app should also revoke the user's sessions for a clean logout.

## 3. Roles and database roles

| Application role | Stored in | Database login role used |
|---|---|---|
| Member / ED / Admin | `users.role` | `authenticated` (Supabase) or `hrdb_app` (elsewhere) — **one** DB role for all; the application role is looked up per request, never taken from the client |
| Backend jobs (expiry, purge) | — | Separate role with only the grants the job needs |
| Migrations / seed | — | Owner role, used only by developers/CI. Seeding follows `USER_SEEDING.md` (Q-41) |
| **[R3]** Nightly backup | — | Dedicated read-only login role with `BYPASSRLS` and SELECT on the HRDB schemas, if the host allows it; otherwise the owner credential, held only as a CI secret ⚠ Q-57. `BACKUP_AND_RECOVERY.md` |

The service-role key / owner credentials **bypass RLS** and must never reach the browser or be used to serve user requests. A custom backend must connect as a non-owner role *without* `BYPASSRLS` and set the user identity per transaction (`SET LOCAL request.jwt.claims`, the setting Supabase itself uses).

## 4. Row-level security — per table

RLS is enabled on **every** table in `public`. Anything not explicitly allowed is denied. (Database functions apply the same rules explicitly — see §6.)

### Helper semantics

| Helper | Member | ED | Admin |
|---|---|---|---|
| `app.visible_owner_ids()` | `{self}` | all active+inactive users with `team_id = own team` (includes self) | n/a |
| `app.can_access_owner(o)` | `o = self` | `o = ANY(visible_owner_ids())` | true |
| `app.can_assign_to(o)` | `o = self` | `o` active member/ed in own team | `o` any active member/ed |

All helpers are `STABLE SECURITY DEFINER SET search_path = ''`, live in the non-exposed `app` schema, and read `users` directly — which is why policies on `users` itself don't recurse. Policies call them as `(SELECT app.fn())` so Postgres evaluates them once per statement, not per row.

### 4.1 `contacts`

| Operation | Policy |
|---|---|
| SELECT | `deleted_at IS NULL AND owner_id = ANY((SELECT app.visible_owner_ids()))` **OR** `(SELECT app.current_user_role()) = 'admin'` (Admin also sees soft-deleted ⚠ Q-29) |
| INSERT | `WITH CHECK app.can_assign_to(owner_id) AND created_by = app.current_user_id()` |
| UPDATE | `USING` same visibility as SELECT (non-deleted for ED/Member) · `WITH CHECK app.can_assign_to(owner_id)` |
| DELETE | **No policy, no grant.** Soft delete only. |

Spec rule check:
- Member views/updates/edits/notes **own only** ✔ (visible set = self).
- Member can't reassign ✔ (`WITH CHECK` only allows self as owner).
- ED views/edits own + team ✔; reassigns within team ✔ (`can_assign_to` = own team).
- Admin all ✔, across teams ✔.
- Direct link to another's contact → 0 rows → 404 ✔.

### 4.2 `contact_history`

| Operation | Policy |
|---|---|
| SELECT | `EXISTS (SELECT 1 FROM contacts c WHERE c.id = contact_id)` — i.e. visible iff the caller can currently see the contact (the subquery itself is RLS-filtered). Admin: all. |
| INSERT / UPDATE / DELETE | None for clients. Written only by triggers / `api.add_contact_note` (SECURITY DEFINER). |

### 4.3 `users`

| Caller | SELECT |
|---|---|
| Member | own row; own team's ED row (to show "incharge") |
| ED | all rows with own `team_id` |
| Admin | all |

INSERT/UPDATE: Admin only, **[R2] through `api.update_user` / `api.deactivate_user` / `api.reactivate_user`**. These enforce lock order and the role-change rules (Q-15, Q-16, Q-51). Plus `api.claim_profile()` (SECURITY DEFINER) for the first-login link. DELETE: none. An RLS policy (admin only) stays as a second layer.
Members can't update their own row (role/team/active must never be self-editable). Name display for history uses `app.user_display_name(id)`, which returns a name and nothing else ⚠ Q-31.

### 4.4 `teams`
SELECT: own team (Member, ED); all (Admin). INSERT/UPDATE: Admin. DELETE: none.

### 4.5 `uploads` and `upload_rows`
SELECT: `uploaded_by = me` OR (ED and `target_owner_id` in own team) OR Admin. `upload_rows`: visible iff its upload is visible. All writes via `api.*upload*` functions only.

### 4.6 `transfers`
SELECT: Admin all; ED where `initiated_by = me` or `to_owner_id`/`from_owner_id` in own team; Member: none (they see moves in their contacts' history). Writes via functions only.

### 4.7 `hr_pitch_sections`
SELECT: any active user (`app.current_user_id() IS NOT NULL`). INSERT/UPDATE/DELETE: Admin.

### 4.8 `contact_statuses`
SELECT: any active user. No writes (migration only).

### 4.9 `audit_log`
SELECT: Admin only. INSERT: triggers/functions only. No UPDATE/DELETE for anyone.

## 5. Guard triggers — "which changes are allowed"

RLS decides *which rows*; it can't say "you may update this row but not this column". `contacts_a_guard` (BEFORE INSERT/UPDATE) does:

| Rule | Member | ED | Admin |
|---|---|---|---|
| Change `owner_id` | ✗ | only inside `api.reassign_contacts` (flag `hrdb.reassign_ok`) | same, incl. cross-team / handover |
| Set or clear `deleted_at` | ✗ | soft delete own/team ✔ · restore ✗ ⚠ Q-5 | ✔ |
| Set or clear status `blacklisted` (`admin_only`) | ✗ ⚠ Q-3 | ✗ ⚠ Q-3 | ✔ |
| Delete a blacklisted contact | ✗ | ✗ ⚠ Q-4 | ✗ ⚠ Q-4 |
| Change `created_by`, `created_at`, `id`, `version` directly | ✗ | ✗ | ✗ |
| Assign to inactive user / Admin | ✗ | ✗ | ✗ |
| Edit details, status, notes, follow-up | own ✔ | own + team ✔ | all ✔ |

Also on `users` (`users_guard`): `auth_user_id` and `email` immutable after first login; Admin cannot deactivate or demote themselves if they are the last active Admin (prevents lock-out).

**[R2] Grants back this up:** clients have **no** INSERT or UPDATE privilege on `contacts` at all (SELECT only). Every contact write goes through an `api.*` function (§6). The first design granted UPDATE on the editable columns. That was withdrawn because a direct UPDATE would skip the `expected_version` / `expected_status` checks and could return raw database error text (finding S-2). The guard trigger and RLS write policies remain as further layers.

## 6. Where writes go: tables vs. functions

| Write | Path | Why |
|---|---|---|
| Edit details | `api.update_contact_details` **[R2] only** | Version check for safe concurrent edits |
| Status + note + follow-up | `api.update_contact_status` | Note travels with the status change in one transaction |
| Add contact | `api.create_contact` | Clean "already in HRDB" error, no owner leakage |
| Upload | `api.*upload*` | Multi-step, transactional |
| Reassign / handover | `api.reassign_contacts`, `api.handover_contacts` | Multi-row, transactional, locking |
| Soft delete / restore | `api.soft_delete_contact`, `api.restore_contact` | Reason captured, history written |
| Users | `api.update_user`, `api.deactivate_user`, `api.reactivate_user`, `api.set_team_ed` **[R2]** | Lock order, role-change rules; audit triggers capture every change |
| Teams / pitch | Admin direct writes (RLS: admin) | Audit triggers capture every change |

**One rule for functions:** every `api.*` write function is `SECURITY DEFINER`, owned by a dedicated non-login role (`hrdb_api`) that holds the privileges clients lack (UPDATE of `owner_id`/`deleted_*`, writes to upload/transfer tables, reading all contacts for duplicate checks). Because definer functions are not filtered by the caller's RLS, **each one starts with an explicit authorization check using the same `app.*` helpers the RLS policies use** (`current_user_id`, `current_user_role`, `can_access_owner`, `can_assign_to`) — so the permission logic exists once, in the helpers, and is applied identically to direct queries (via RLS) and to functions (via explicit calls). The caller's identity is still available inside the function (`request.jwt.claims` is a session value), so triggers record the real `changed_by`. `hrdb_api` reaches rows through explicit `FOR ALL TO hrdb_api` policies, so it needs no `BYPASSRLS` (which a hosted platform may not let you grant).

Every SECURITY DEFINER function pins `search_path = ''` and fully qualifies names (prevents search-path hijacking); `EXECUTE` is revoked from `PUBLIC`/`anon` and granted only to `authenticated`. **[R2]** Direct client writes are limited to Admin writes on `teams` and `hr_pitch_sections` (RLS: admin only; audited by triggers). Contacts and users are written only through `api.*` functions. `FORCE ROW LEVEL SECURITY` is not used, because the owner roles are only used by migrations and by these audited functions.

## 7. Grants summary

| Object | `anon` | `authenticated` |
|---|---|---|
| All tables/views | nothing | SELECT (filtered by RLS) |
| `contacts` | — | **[R2] SELECT only** (writes via `api.*`); **no DELETE** |
| `users` | — | **[R2] SELECT only** (writes via `api.*`) |
| `teams`, `hr_pitch_sections` | — | INSERT/UPDATE (RLS lets only Admin through) |
| `contact_history`, `audit_log`, `transfers`, `uploads`, `upload_rows`, `contact_statuses` | — | SELECT only |
| `api.*` functions | — | EXECUTE |
| `app.*` functions | — | EXECUTE only where used by policies (helpers); not exposed via API schema |

## 8. Soft deletion & archival strategy

| Entity | Strategy | Reason |
|---|---|---|
| Contacts | Soft delete (`deleted_at`, `deleted_by`, `delete_reason`) + history event; hidden from Member/ED; Admin can view/restore ⚠ Q-5, Q-29 | History must stay attached; mistakes must be reversible |
| Users | `is_active = false` + `deactivated_at`; never deleted | Referenced by ownership and all history |
| Teams | Never deleted; archiving ⚠ Q-20 | Referenced by users and audit |
| HR Pitch sections | Hard delete allowed (Admin) | Text preserved in `audit_log.old_data` |
| History, audit, transfers | Never modified or deleted | Permanence requirement |
| Upload staging rows | Purged after N days ⚠ Q-22 | They duplicate PII already in `contacts` |
| End of season | Whole-database archive (dump), restore-tested, then a new database for the next season (Q-38 decided; `BACKUP_AND_RECOVERY.md` §8) | The app is per placement season ("hrdb27") |

## 9. Privacy specifics

- **Duplicate oracle.** "Already in HRDB" inherently tells a member that *some* HRDB user has this phone/email. That's the spec's intended behaviour; the design ensures nothing more (no owner, team, date). `api.check_duplicates` should be rate-limited by the backend (e.g. ≤ N lookups per minute) to stop systematic probing ⚠ Q-27.
- **History holds old phone/email values** (`details_updated.changed_fields`). Visible only to those who can see the contact ⚠ Q-34.
- **Exports** are generated server-side from RLS-filtered data; Members are refused by the export function. Note honestly: a Member can always *read* their own contacts through the API (they see them on screen) — "Members can't export" is a product restriction, not a confidentiality boundary.
- **Names across teams.** After an Admin cross-team move, the new owner's history shows the previous owner's name (via `app.user_display_name`) ⚠ Q-31.
- **Logs.** Never log phone/email values in application logs; log ids.
- **[R3] Backups and seed files.** Both hold personal data. Dumps are encrypted before upload to private storage, with access limited to the backend lead and a deputy ⚠ Q-57. Seed CSVs are never committed to the repository, and scratch restore databases are deleted after each test (`BACKUP_AND_RECOVERY.md` §9, `USER_SEEDING.md` §1).

## 10. Security tests to run before each phase is "done"

Matching the spec's "Done when" criteria and backend task B-43:
1. Member A cannot SELECT/UPDATE Member B's contact (same team and other team) — 0 rows.
2. Member cannot change `owner_id`, `deleted_at`, or set `blacklisted`.
3. ED of Team 1 sees exactly Team 1 contacts; 0 rows from Team 2; cannot reassign to Team 2.
4. Admin sees all; cross-team reassign works and writes history.
5. Deactivate a user while their session is valid → next request returns nothing.
6. Unknown Google email cannot obtain a profile.
7. UPDATE/DELETE on `contact_history` and `audit_log` fail for every role, including Admin.
8. Two concurrent commits of the same file → exactly one copy of each contact; the second sees "N skipped".
9. Duplicate response contains no owner/team information.
10. Views (`contacts_view`, `contact_status_counts`) return role-scoped results (security_invoker works).
11. **[R2]** Direct `INSERT`/`UPDATE` on `contacts` and `users` by `authenticated` is refused (grants), so writes only work through `api.*`.
12. **[R2]** Every `api.*` function, called by a Member against another member's contact id, returns `not_found` (not "forbidden"), so existence isn't revealed.
13. **[R2]** Changing a user's role in the database takes effect on the very next request, even with an unexpired token (role isn't taken from the JWT).
14. **[R2]** A script run without `hrdb.system_actor` can't modify contacts, users, teams or the pitch (attribution trigger raises).
15. **[R2]** An ED can't upload for, add for, or reassign to a user of another team; can't reassign *from* another team; can't soft-delete another team's contact.

## 11. [R2] Spec permission table → enforcement

Every row of the spec's role table, with the database mechanism that enforces it. "RLS" = row visibility; "fn" = explicit check at the top of the `api.*` function using the same `app.*` helper.

| Spec action | Member | ED | Admin | Enforced by |
|---|---|---|---|---|
| View contacts | own only | own + own team's | all | RLS on `contacts` (`visible_owner_ids` / admin branch); views are `security_invoker` |
| Update status | own | own + team | all | fn `can_access_owner(owner)` + RLS; `admin_only` status rule (Q-3) |
| Add notes | own | own team | all | fn `can_access_owner` on the contact |
| Add single contact | own list | any member in own team | anyone | fn `can_assign_to(owner)`; guard: owner active member/ed |
| Upload contacts | own list | any member in own team (or self) | anyone | fn `can_assign_to(target)` at create **and** commit |
| Reassign | **no** | within own team | across teams | fn: caller role; `can_assign_to(destination)`; every source owner in caller's team (ED) |
| Edit details | own | own + team | all | fn `can_access_owner`; version check; unique indexes re-check phone/email |
| Delete | **no** | own + team | yes | fn: role ed/admin + `can_access_owner`; guard on `deleted_*` |
| Team progress stats | own only | own team | all teams | `contact_status_counts` view over RLS-filtered contacts |
| Manage users/teams | no | no | yes | `api.update_user` etc. check role admin; RLS admin-only on `teams` |
| Edit HR Pitch | no | no (read) | yes | RLS on `hr_pitch_sections`: SELECT all active, write admin |
| Export CSV | **no** | own team | all / one team | `api.export_contacts` checks role and scope; audited |
| Direct link to another's contact → "not found" | ✔ | ✔ (other teams) | n/a | RLS returns 0 rows; fn returns `not_found` |
| Deactivation is instant | ✔ | ✔ | ✔ | `current_user_id()` requires `is_active` on every statement |
| No self sign-up | ✔ | ✔ | ✔ | auth hook + `claim_profile` requires a pre-existing active row |

**Conclusion:** the single `owner_id` column, combined with `users.team_id` and `users.role` looked up per request, is enough to enforce every permission in the spec. No team id on contacts and no per-contact permission lists are needed. Cross-team exposure is prevented because an ED's visible set is computed from `users.team_id` at query time, and nothing else grants visibility.

## 12. [R2] Additional rules found in the second review

| # | Rule | Why |
|---|---|---|
| S-1 | **Role, team and active state are read from `users` on every request.** Never trust role/team claims inside the JWT (no custom-claims hook as a source of truth). | Claims stay stale until the token expires (≈1 h), which would break "deactivation is instant" and role changes |
| S-2 | Clients have SELECT only on `contacts` and `users`; writes via `api.*`. | Version/status checks can't be skipped; consistent error codes |
| S-3 | **Supabase Realtime:** don't add `contacts`, `contact_history`, `users` or `audit_log` to the realtime publication unless a feature needs it. If it's ever enabled, use only RLS-checked channels and test with a Member account. | Realtime is a separate read path |
| S-4 | **Storage:** uploaded files are parsed in the browser and not stored. If files are ever stored, use a private bucket with per-uploader policies and the same retention as `upload_rows`. | Raw files contain the same personal data |
| S-5 | **Error mapping:** `api.*` functions catch database errors and return fixed codes (`already_in_hrdb`, `stale_version`, `status_changed`, `not_found`, `out_of_scope`, `invalid_field`, `busy_retry`). Raw `DETAIL`/constraint text is never sent to the browser. | Prevents accidental disclosure, keeps the "already in HRDB" wording exact |
| S-6 | `app.user_display_name` is in the non-exposed `app` schema; it's reachable only through RLS-filtered views, so it can't be used to list users. | Name enumeration |
| S-7 | SECURITY DEFINER functions that **return contact data** (only `api.export_contacts`) apply the caller's scope explicitly. Read screens use the RLS-protected views, never definer functions. | Definer functions bypass RLS |
| S-8 | `api.check_duplicates` and `create_contact` are rate-limited per user by the backend (Q-27). | Duplicate oracle |
| S-9 | Database owner / service-role credentials: held only by the backend server and the backend lead; every manual use sets `hrdb.system_actor` and writes `system.maintenance` to `audit_log`. | Tamper resistance (`AUDIT_AND_HISTORY.md` §4) |
