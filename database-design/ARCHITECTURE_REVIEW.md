# HRDB — Second Architectural Review

**Date:** 2026-12-04 · **Scope:** the eight areas requested · **Inputs:** the full HRDB feature specification (re-read for this review) and the first design.
Nothing was implemented, migrated or connected to a database.

Each area lists: **what the spec says → what the design had → findings → changes made → decisions needed.**
Finding ids (T-, B-, U-, A-, C-, I-, S-) are referenced from the other documents.

---

## 1. Transfer workflow

**Spec:** the only reassignment rules are: Member *No*; ED *within own team only*; Admin *across any teams*; Admin *Handover* (member leaves → move all their contacts in one step); history stays attached. Reassignments are logged in `status_history`. **There is no request, approval or rejection step anywhere in the spec.** Reassignment is an immediate action by an ED or the Admin.

**Finding T-1: the current `transfers` table does not support approval/rejection.** That's by design, because the spec doesn't require it. It records completed operations only. If approvals were adopted, it would be missing:
- `state` (pending / approved / rejected / cancelled / expired / completed)
- `requested_by` (distinct from `decided_by`), `decided_by`, `decided_at`, `decision_note`
- `expires_at`
- `transfer_items (transfer_id, contact_id, from_owner_id)` — pending requests need their contact list *before* anything moves, so there are no history rows yet to point at
- a uniqueness rule so a contact can't sit in two pending requests
- RLS for who sees requests, and a rule for who approves whom

The spec also gives no requester: Members can't reassign, and the ED and Admin act directly. An approval flow would therefore be a **new business requirement**. It's documented as an option with its consequences (`TRANSFER_FLOW.md` §8, Q-12), not added.

**Finding T-2: no team snapshot.** History stored the previous and new *owner*, but not their *teams at the time*. Because team is derived from the owner's *current* team, a later team change would rewrite what "cross-team" meant. → Added `from_team_id` / `to_team_id` to `reassigned` history rows (historical facts, immutable, not a copy of current state) — Q-49.

**Finding T-3:** locking of the caller and source owners was mentioned only in the concurrency table, not in the main steps. → Folded into the main steps (`TRANSFER_FLOW.md` §3).

**Finding T-4:** contacts skipped as no-ops (already with the destination) are counted but not listed. Acceptable: nothing changed for them.

**Decisions:** Q-12 (approvals; expanded with full alternatives), Q-13 (reason required?), Q-14/14b, Q-15 (who may hand over), Q-49.

## 2. Bulk upload reliability

**Spec:** CSV / Excel / Sheets; preview of new, error and duplicate rows; summary "48 added, 2 skipped"; first come first served even at the same second; duplicates show only "already in HRDB"; Phase 1 "done when" a second member uploading the same 50 contacts sees "50 skipped".

What held up: staging → validate → preview → single-transaction commit; idempotency key; unique-index enforcement; no partial corruption.

| # | Finding | Change |
|---|---|---|
| B-1 | `stage`, `validate` and `cancel` did not lock the upload row. A validate running during a late chunk could produce wrong counts, and cancel could race with commit. | Every upload function now takes `uploads … FOR UPDATE` first |
| B-2 | **Deadlock risk:** two concurrent commits inserting overlapping HRs in different orders can deadlock on the two unique indexes (phone and email). | Commits serialized by a transaction-level advisory lock (Q-47), inserts ordered by `phone_normalized`, and deadlock/serialization errors retried automatically |
| B-3 | Any commit error marked the upload `failed`, even transient ones (timeout, deadlock), forcing a whole new upload. | Retryable errors leave the upload `validated` (commit can be retried). Only non-retryable errors → `failed` |
| B-4 | How inserted contacts are matched back to their staging rows was unspecified. | Specified: join `RETURNING` on `phone_normalized`, which is unique among an upload's valid rows after in-file de-duplication |
| B-5 | Caller/target could be deactivated mid-commit. | Commit locks caller and target `FOR SHARE` |
| B-6 | The expiry job could race a commit. | Job uses `FOR UPDATE SKIP LOCKED` |
| B-7 | No consistency check on preview counts. | CHECK: valid + invalid + duplicate + duplicate-in-file = total once validated |
| B-8 | Who cancelled an upload wasn't recorded. | `uploads.cancelled_by` |
| B-9 | "Undo an import" isn't in the spec. | Not added. Options in Q-48 |
| B-10 | If staging validation and `contacts` CHECKs ever disagree, a commit fails. | Validation reuses the same functions/limits. A CHECK failure at commit is non-retryable and logged as a bug |

**Rollback possibilities, stated plainly:** before commit, nothing exists to roll back. A commit is all-or-nothing. After a successful commit, the import is permanent unless Q-48 adds an "undo upload" (soft-delete the contacts it created).

## 3. Contact uniqueness

**Spec:** global ("unique across HRDB (first come, first served)"; phone **or** email; database blocks the second copy). This is a *decided* spec rule. The first design implemented it but didn't present alternatives.

**Finding C-1:** the policy was implemented without its alternatives being shown → `CONTACT_UNIQUENESS.md` now compares global (A1/A2/A3), per-team (B), shared contacts (C) and soft rule (D) with consequences. **No policy is changed.** A1 (the spec's rule) remains the recommendation, pending explicit approval (Q-44).

**Finding C-2:** a retried "add contact" whose first attempt actually committed returns "already in HRDB" for the user's *own* contact. → Optional message "already in your list" (Q-44b). It reveals no other owner.

## 4. User and team relationships

**Spec:** "each ED leads one team of 14 members"; "Team = one ED plus their 14 members"; `users.team_id`; `teams.ed_id` "points to a user with role ed"; one Admin who has no contacts (the count is superseded by Q-18 on 2026-12-12: two Admins); Admin changes role/team/deactivates users and changes a team's ED.

| # | Finding | Result |
|---|---|---|
| U-1 | One team per user matches the spec (`users.team_id`, one value). | ✔ No change |
| U-2 | Admin has no team (CHECK). The spec doesn't say so explicitly, but the Admin "sees every team" and owns no contacts. | ✔ No change (noted) |
| U-3 | At most one active ED per team: partial unique index. An ED belongs to (therefore leads) exactly one team. | ✔ No change |
| U-4 | **Gap:** role/team changes could break other rules. An ED promoted to Admin would leave contacts owned by an Admin. A member moved to another team silently drags their contacts along. Demoting an ED leaves the team without an ED. | New guard rules on `users`, with alternatives in Q-51; related Q-15, Q-16, Q-19 |
| U-5 | A team can temporarily have no active ED (after a deactivation). Members keep working; nobody has the ED view. | Allowed. The Admin assigns a new ED (Q-19) |
| U-6 | The first design removed `teams.ed_id` (circular reference). An alternative keeps it safely: a composite FK `(ed_id, id) → users(id, team_id)` guarantees the ED belongs to the team. | Both presented in Q-52. Derived approach still recommended |
| U-7 | **The Q-18 recommendation (allow a backup Admin) contradicted a decided spec item** ("Decided: one Admin"). | Recommendation revised to follow the spec, with a developer-run recovery procedure. **Superseded 2026-12-12:** exactly two active Admins, approved as a permanent invariant (migration 0007, atomic replacement only) |

## 5. Audit architecture

**Spec:** status changes and reassignments "only ever added, never overwritten". Nothing about auditing users, roles, exports or pitch edits.

| # | Finding | Change |
|---|---|---|
| A-1 | Contact history and audit log are correctly separate (different audiences, visibility and shapes; no overlap). | Kept. Rationale in `AUDIT_AND_HISTORY.md` §1 |
| A-2 | **"System" changes were anonymous** (`changed_by`/`actor_id` NULL). | `system_actor` column; exactly one of the user or system actor is required; triggers refuse unattributed writes (Q-54) |
| A-3 | Upload cancellations weren't attributed. | `uploads.cancelled_by` |
| A-4 | First-login account linking wasn't audited. | `audit_log` `user.linked` |
| A-5 | Team ED changes were only visible as two separate role changes. | Plus a `team.ed_changed` summary entry |
| A-6 | Reads aren't recorded. | Kept (exports only); Q-53 |
| A-7 | Superuser tampering remains possible (inherent). | Stated as residual risk; mitigations listed |

## 6. Concurrency

Covered in the new `CONCURRENCY_AND_TRANSACTIONS.md`.

| # | Finding | Change |
|---|---|---|
| K-1 | No global lock order was defined. | Defined: advisory → teams → users (by id) → uploads → contacts (by id) |
| K-2 | Status changes had no conflict protection (only detail edits had `version`). | `expected_status` check (Q-46) |
| K-3 | The team-capacity trigger takes locks in the reverse order (user, then team). | User-management functions lock the team row first |
| K-4 | Direct table UPDATEs could bypass the version check. | Contact writes now go through `api.*` functions only (see S-2) |
| K-5 | No timeouts or retry policy. | `lock_timeout`, `statement_timeout`, idle timeout; retry on 40001 / 40P01 / 55P03 |
| K-6 | Pooled connections could leak per-request settings. | Only `SET LOCAL` / transaction-scoped advisory locks |

## 7. Data integrity

| # | Finding | Change |
|---|---|---|
| I-1 | `contacts.email` could be an empty string (normalized to NULL, but stored as `''`). | CHECK `email IS NULL OR btrim(email) <> ''` |
| I-2 | A deletion reason was optional. | CHECK: required when deleted (Q-50) |
| I-3 | `transfer_id` / `upload_id` could appear on the wrong event types. | CHECK: `transfer_id` only on `reassigned`; `upload_id` only on `created` |
| I-4 | Unattributed history/audit rows were possible. | See A-2 |
| I-5 | Preview counts weren't checked for consistency. | See B-7 |
| I-6 | Upload terminal-state immutability was described in the flow doc but not in the schema. | Added `uploads_guard` trigger to the schema |
| I-7 | Role changes could leave an Admin owning contacts. | See U-4 |
| I-8 | Reviewed all 23 FKs: all RESTRICT except `upload_rows → uploads` (CASCADE, documented); every FK column indexed; no circular FK; all historical references resolvable because nothing referenced is ever hard-deleted. | ✔ |
| I-9 | Reviewed nullability: every NULL has a meaning (not-yet-logged-in, optional field, not-deleted, system actor, no team for Admin). | ✔ |

## 8. Security (ownership model)

**Question:** can one `owner_id` column enforce Member / ED / Admin without exposing other teams' data? **Answer: yes.** Every spec permission row maps to an enforced database rule (matrix in `SECURITY_AND_PERMISSIONS.md` §11). Findings:

| # | Finding | Change |
|---|---|---|
| S-1 | The role must be read from `users` on every request, never from JWT custom claims (claims stay stale after a role change until the token expires). | Explicit rule added |
| S-2 | Direct INSERT/UPDATE on `contacts` (via column grants) would return raw PostgreSQL errors and could skip the version/status checks. | **Clients get SELECT only on `contacts`; all writes via `api.*` functions.** RLS write policies are kept as a second line of defence |
| S-3 | Supabase Realtime and Storage, if switched on later, have their own access paths. | Rules added: no Realtime on contacts/history unless RLS-checked; raw files never stored (or private bucket with policies) |
| S-4 | `app.user_display_name` could, if exposed, list every user's name by id. | Confirmed not exposed (`app` schema isn't in the API); reachable only through RLS-filtered views |
| S-5 | Raw database error details must never reach the client. | `api.*` functions map errors to codes (`already_in_hrdb`, `stale_version`, …) |
| S-6 | Test matrix extended to roles × operations × "other team". | `SECURITY_AND_PERMISSIONS.md` §10 |

---

## 9. Summary of changes made in this review

| Document | Changes |
|---|---|
| `SCHEMA.md` | `system_actor` attribution; team snapshot columns; event-type CHECKs; email/blank and delete-reason CHECKs; `uploads.cancelled_by`, count CHECK, `uploads_guard`; users guard rules; contact writes via functions only; `expected_status`; changelog |
| `ER_DIAGRAM.md` | New columns and FKs; optional approval-workflow diagram (not adopted) |
| `RELATIONSHIPS.md` | New FKs (#24–#27); user/team model verification; role-constraint matrix |
| `BULK_UPLOAD_FLOW.md` | Locking on every step, advisory lock, retryable vs non-retryable failures, RETURNING mapping, expiry race, undo options |
| `TRANSFER_FLOW.md` | Spec gap analysis for approvals; full approval option with consequences; locking folded into steps; team snapshot |
| `SECURITY_AND_PERMISSIONS.md` | Spec-to-enforcement matrix; write path through functions; JWT/Realtime/Storage/error-detail rules; extended tests |
| `OPEN_QUESTIONS.md` | New Q-44…Q-56; Q-12, Q-18 revised; decision register |
| New | `CONTACT_UNIQUENESS.md`, `CONCURRENCY_AND_TRANSACTIONS.md`, `AUDIT_AND_HISTORY.md`, this file |

## 10. Verdict

The core architecture holds: owner-derived scope, database-enforced uniqueness, append-only history, staged uploads, and transactional transfers. This review found **no structural flaw**. It found gaps that the changes in §9 close:
- concurrency ordering and the upload deadlock;
- write paths that could bypass checks;
- unattributed system changes;
- missing team snapshot;
- role-change side effects.

The two areas you asked about where the spec is explicit, **approvals (none)** and **uniqueness (global)**, are left as the spec defines them. Their alternatives are now documented for your explicit decision.

The full list of decisions requiring approval is in `OPEN_QUESTIONS.md` §0 (Decision register).

## 11. Addendum: operational decisions (Revision 3, 2026-12-04)

You decided Q-1, Q-33, Q-38 and Q-41. Each was checked against the schema and the ER diagram.

| Decision | Schema / ER impact | Documentation |
|---|---|---|
| Q-1: 6 teams, 6 EDs, one ED per team | None. "Exactly one ED" is a seed rule and a health check, because a permanent constraint would block ED changes (Q-19, Q-51) | `USER_SEEDING.md`; size estimates in `INDEXING_AND_PERFORMANCE.md` |
| Q-41: validated CSV seed | None. Existing constraints back up the validation | `USER_SEEDING.md` |
| Q-38: clean start, archival-ready | None. One database per season; no `season` column | `BACKUP_AND_RECOVERY.md` §8 |
| Q-33: nightly `pg_dump`, private storage, restore tests | No table change. Found: a restore into a **new** project would leave every `auth_user_id` pointing at sign-in ids that no longer exist, and `users_guard` forbids changing them. Added a maintenance-only unlink rule and a `user.unlinked` audit action ⚠ Q-59. A backup login role ⚠ Q-57 | `BACKUP_AND_RECOVERY.md`; `SCHEMA.md` §14 |

New follow-up questions: **Q-57** (backup parameters), **Q-58** (seeding details) and **Q-59** (relinking sign-ins after a restore).
