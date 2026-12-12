# HRDB — Contact Transfer (Reassignment) Workflow

**Revision 2.** Changes from the second review are marked **[R2]** (see `ARCHITECTURE_REVIEW.md` §1).

The spec calls this **reassign**. Four variants, one mechanism:

| Variant | Who (spec) | Scope | Function |
|---|---|---|---|
| Reassign one contact | ED, Admin | ED: within own team · Admin: any | `api.reassign_contacts([id], to, reason)` |
| Bulk reassign selected contacts | ED ("move one or many selected contacts"), Admin | same | `api.reassign_contacts(ids, to, reason)` |
| Cross-team reassign | Admin only | any team → any team | `api.reassign_contacts` (sets `is_cross_team`) |
| Handover (member leaving) | Admin (ED too? ⚠ Q-15) | all non-deleted contacts of one owner | `api.handover_contacts(from, to, reason)` |

Members can never reassign (spec: "A member cannot … reassign contacts").

---

## 0. [R2] Does the design support approval/rejection? Spec gap analysis

**What the spec requires:** an ED reassigns within their own team, and the Admin reassigns across any teams or hands over a leaving member's contacts. Each is a direct action that takes effect immediately ("it disappears from the old member's list and appears in the new one's"). The spec contains **no request, approval, rejection, pending state or approver role** for transfers.

**What the current design supports:** exactly that: immediate, atomic, fully logged transfers. The `transfers` table records **completed** operations only.

**Therefore:** the current `transfers` table does **not** support an approval/rejection workflow, and the spec doesn't require one. Adding it would be a new business requirement, so it's offered as an option (§8, Q-12), not built. What would be missing if it were wanted:

| Needed for approvals | Present now? |
|---|---|
| `state` (pending / approved / rejected / cancelled / expired / completed) | No |
| `requested_by` separate from `decided_by` | No (only `initiated_by`) |
| `decided_by`, `decided_at`, `decision_note` (rejection reason) | No |
| `expires_at` for stale requests | No |
| `transfer_items (transfer_id, contact_id, from_owner_id, outcome)`, because pending requests have no history rows yet | No |
| One open request per contact (partial unique index on pending items) | No |
| Who may request, who may approve, whether the destination member must accept | Not defined by spec |
| RLS for viewing requests | No |

## 1. Data touched

| Table | Change |
|---|---|
| `transfers` | 1 new row: who, to whom, from whom (if single source), reason, counts, cross-team flag |
| `contacts` | `owner_id` changes on each moved contact; `updated_at`, `version` bump |
| `contact_history` | 1 `reassigned` row per moved contact: `from_owner_id`, `to_owner_id`, **[R2]** `from_team_id`, `to_team_id`, `transfer_id`, `changed_by`, `note = reason` |

Current owner = `contacts.owner_id`. Previous/new owner = `contact_history.from_owner_id` / `to_owner_id`. Teams at the time = `from_team_id` / `to_team_id` **[R2]**. Initiator = `transfers.initiated_by` (= `contact_history.changed_by`). Timestamps = `transfers.created_at` / `contact_history.changed_at` (same transaction, so the same `now()`).

## 2. Sequence

```mermaid
sequenceDiagram
    autonumber
    actor E as ED / Admin
    participant API as api.reassign_contacts
    participant DB as PostgreSQL

    E->>API: contact_ids[], to_owner_id, reason
    API->>DB: BEGIN (lock_timeout 5s)
    API->>DB: read current owners of the requested contacts
    API->>DB: lock users (caller, destination, current owners) FOR SHARE, sorted by id
    Note over API,DB: caller must be an active ed or admin<br/>destination must be an active member or ed in scope
    API->>DB: SELECT contacts WHERE id = ANY(ids) ORDER BY id FOR UPDATE
    Note over API,DB: re-check every locked contact after locking<br/>any failure aborts the whole operation
    API->>DB: INSERT transfers (header)
    API->>DB: SET LOCAL hrdb.transfer_id, hrdb.note, hrdb.reassign_ok
    API->>DB: UPDATE contacts SET owner_id = destination WHERE locked AND owner differs
    Note over DB: guard trigger allows the owner change<br/>history trigger writes one reassigned row each with team snapshot
    API->>DB: UPDATE transfers SET counts
    API->>DB: COMMIT
    API-->>E: moved N, skipped M (already with destination)
```

## 3. Step-by-step rules (lock order per `CONCURRENCY_AND_TRANSACTIONS.md` §2)

1. **Identify participants.** Read (without locking) the current `owner_id`s of the requested contacts.
2. **[R2] Lock the people involved** in one statement, `FOR SHARE`, sorted by id: the caller, the destination, and every distinct current owner. While the transfer runs, nobody can deactivate, demote or move any of them to another team. Then check:
   - caller: active, role `ed` or `admin` (Members are refused);
   - destination: active, role `member` or `ed` (never the Admin, never deactivated);
   - ED caller: destination **and** every current owner have `team_id = caller.team_id`.
3. **Lock source contacts** `FOR UPDATE`, ordered by `id`. Because every transfer locks in the same order, overlapping operations wait instead of deadlocking.
4. **Re-check after locking.** If any requested id is missing, soft-deleted, or now owned by someone outside the caller's scope (it changed while waiting) → **abort the whole operation** (no partial bulk transfers) ⚠ Q-14b. If an owner changed to someone not locked in step 2, abort with `busy_retry`, and the backend retries from step 1.
5. **Skip no-ops.** Contacts already owned by the destination count as `contacts_skipped`, with no history row.
6. **Header row.** `INSERT transfers` with `transfer_type`, `is_cross_team` (true if any source owner's team ≠ destination team; Admin only), `from_owner_id` (if all sources share one owner), `contacts_requested`.
7. **Transaction-local context.** `SET LOCAL hrdb.transfer_id`, `hrdb.note = reason`, `hrdb.reassign_ok = 'on'`. These vanish at COMMIT/ROLLBACK and can't leak through pooled connections.
8. **Update owners.** One `UPDATE contacts SET owner_id = $to …`. Per row:
   - `contacts_a_guard` (BEFORE): permits the `owner_id` change only because `hrdb.reassign_ok` is set; re-checks destination eligibility; bumps `version`, `updated_at`.
   - `contacts_z_history` (AFTER): inserts the `reassigned` row with both owners and **[R2]** both owners' current teams (locked in step 2, so accurate).
9. **Finalize counts** on the header; COMMIT.

Status and follow-up date are **kept** by a transfer ⚠ Q-14.
Bumping `version` means any edit form open on the old owner's screen fails with `stale_version` instead of overwriting.

## 4. Handover (`api.handover_contacts(from, to, reason)`)

Same steps, with the contact set = "all non-deleted contacts whose `owner_id = from`". `transfer_type = 'handover'`, `from_owner_id = from`. Baseline (Q-15 b): `api.deactivate_user(user, handover_to)` performs the handover and the deactivation in **one** transaction. It locks the leaving user `FOR UPDATE` instead of `FOR SHARE`, so no contact can be assigned to them in between.

## 5. Atomicity

Everything in §3 is **one transaction**. Exactly two outcomes are possible:
- **Committed:** every requested in-scope contact has the new owner; each has exactly one new `reassigned` history row pointing to one `transfers` row; counts match.
- **Rolled back:** nothing changed: no owner changes, no history rows, no transfer header.

There's no code path where `owner_id` changes without a history row. The guard trigger rejects owner changes made outside these functions. The history row is written by a trigger in the same transaction. And the `reassigned` row CHECK requires a `transfer_id`.

## 6. Concurrency analysis

| Scenario | What happens |
|---|---|
| ED and Admin reassign the same contact at the same time | The second waits on the contact lock, then re-checks: if the contact left the ED's team, the ED's operation aborts ("contact no longer in your team"); otherwise it proceeds and history shows both moves in order. |
| Two bulk reassigns with overlapping sets | Both lock users then contacts in id order → no deadlock; the later one waits, then re-checks. |
| Member updates status while ED reassigns | The row lock serializes them. If the reassign wins, the member's update finds no row (RLS: no longer owner) → "this contact was reassigned". If the status update wins, the reassign follows and the new owner sees the new status. |
| Destination or source user deactivated/moved during transfer | **[R2]** All participants are locked `FOR SHARE` in step 2: the Admin's change waits until the transfer commits. If the Admin's change went first, step 2's checks fail. |
| Contact soft-deleted during transfer | Soft delete waits on the row lock. If the delete went first, step 4 finds `deleted_at IS NOT NULL` and aborts. |
| Upload commits a contact while being reassigned | Impossible: an uncommitted contact isn't visible to the transfer. |
| Edit form open on a contact that gets reassigned | `version` changed → save fails `stale_version` (and RLS hides it from a member who lost it). |

## 7. History & reporting queries this supports

- Contact timeline: `contact_history WHERE contact_id = … ORDER BY changed_at, id`.
- "Who owned contact X on date D": last `created`/`reassigned` row with `changed_at <= D` → `to_owner_id`; **[R2]** "which team had it": → `to_team_id`.
- "Where did member M's contacts go": `contact_history WHERE from_owner_id = M AND event_type = 'reassigned'`.
- **[R2]** "Contacts moved out of Team 1": `from_team_id = T1 AND to_team_id <> T1`, correct even after members later change teams.
- Transfer report: `transfers` + its history rows.
- Old owner's view: after a move, the old owner no longer sees the contact or its history (RLS follows the current owner). The new owner sees the full history ⚠ Q-30.

## 8. [R2] Approval workflow: alternatives and consequences (Q-12)

| Option | Description | Consequences |
|---|---|---|
| **A. No approvals** *(spec; recommended)* | ED/Admin reassign immediately, as today | Matches the spec. Fast ED rebalancing. Nothing to build. Every move is still fully traceable (who, when, why, from, to) |
| B. Member requests, ED approves | Members (who can't reassign) ask their ED to move a contact away | New permission for Members. Needs request UI, an ED inbox, notifications (not in spec), `state`/`decided_*` fields, `transfer_items`, and a pending-request uniqueness rule. Contacts in a pending request still belong to the old owner |
| C. ED requests cross-team moves, Admin approves | EDs gain a path to move contacts to other teams, gated by the Admin | Widens ED scope beyond the spec's "within own team only". Needs the same structures as B, and the Admin must monitor a queue |
| D. Destination must accept | The receiving member/ED accepts or rejects | Moves can stall; needs expiry. Conflicts with the spec's "disappears … and appears in the new one's" immediacy |
| E. Two-person rule for bulk/handover | A second person confirms large moves | Not in the spec and not built. Since Q-18 was revised on 2026-12-12 there are two Admins, so a second approver would now exist |

**If any of B–E is chosen**, the additional structures are in `ER_DIAGRAM.md` ("Option not adopted"). Approval would run exactly the §3 transaction at approval time, re-validating scope and ownership then, because contacts may have changed while the request was pending. Requests touching contacts that changed in the meantime would be marked `stale` instead of applied.

## 9. Spec rule vs design

| Spec says | Design |
|---|---|
| "Reassignments are logged in status_history with a note such as 'reassigned from A to B', so no extra table is needed." | Logged in `contact_history` with structured `from_owner_id`/`to_owner_id` (and **[R2]** team snapshot), names derived at display time, **plus** a small `transfers` header for bulk operations. The UI can still render "Reassigned from A to B". Approval needed ⚠ Q-43. |
| No approval workflow | None built; alternatives in §8 ⚠ Q-12 |
