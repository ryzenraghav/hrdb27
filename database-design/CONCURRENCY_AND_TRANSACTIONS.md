# HRDB — Concurrency, Transactions and Locking

How simultaneous edits, transfers, uploads and admin changes stay consistent. This applies to every `api.*` function in `SCHEMA.md` §12.

## 1. Principles

1. **One function call = one transaction.** Every multi-step change (status + history, reassign + history + header, upload commit + outcomes + summary) commits completely or not at all.
2. **Isolation level: READ COMMITTED** (PostgreSQL default) **plus explicit row locks** where a decision depends on data that another transaction could change. SERIALIZABLE is not used: at this scale it adds retry storms and gives no extra protection over targeted locks.
3. **The database is the final referee.** Unique indexes, CHECKs, FKs and guard triggers hold even if two requests pass the application's pre-checks at the same moment.
4. **A fixed lock order** in every function makes deadlocks practically impossible.
5. **Re-check after locking.** Permission and state checks are repeated *after* the relevant rows are locked, because the data may have changed while waiting.
6. **Short transactions.** No user think-time inside a transaction. Preview and confirm are separate calls; each is short.

## 2. Global lock order

Every function acquires locks in this order (skipping what it doesn't need):

| Order | Resource | Mode | Why |
|---|---|---|---|
| 1 | Advisory lock `hrdb:upload_commit` | transaction-scoped (`pg_advisory_xact_lock`) | Serializes upload commits (Q-47) |
| 2 | `teams` rows | `FOR UPDATE` (capacity checks, ED change) | Team member count, one ED |
| 3 | `users` rows (caller, destination, sources, target), **sorted by id** | `FOR SHARE` (reading role/team/active) or `FOR UPDATE` (changing them) | Role/team/active can't change while an operation depends on them |
| 4 | `uploads` row | `FOR UPDATE` | One state change at a time per upload |
| 5 | `contacts` rows, **sorted by id** | `FOR UPDATE` | Owner/status/deletion changes |

**Trigger subtlety:** a `BEFORE UPDATE` trigger on `users` (the team-capacity check) runs after the user row is already locked, then locks the team row. That would invert steps 2 and 3. So `api.update_user` / `api.set_team_ed` lock the affected team row(s) **first**, explicitly, before updating users. The trigger's lock is then already held.

## 3. Per-operation strategy

| Operation | Locks | Concurrency control | Conflict outcome |
|---|---|---|---|
| Edit contact details | contact row (implicit by UPDATE) | **Optimistic:** `expected_version` must equal `contacts.version` | Mismatch → error `stale_version`, so the UI reloads and shows the current values |
| Change status (+ note, follow-up) | contact row | **Optimistic:** `expected_status` must equal the current status (Q-46) | Mismatch → error `status_changed`, so the UI shows the new status |
| Add note only | none on contacts (insert into history) | none needed; append-only | — |
| Create contact (form) | unique index entries | Unique index | Second writer gets `already_in_hrdb` |
| Soft delete / restore | contact row `FOR UPDATE`; caller user row `FOR SHARE` | Re-check scope after lock | Out of scope after lock → error |
| Reassign / bulk reassign | users (caller, destination, distinct current owners) `FOR SHARE` sorted by id → contacts `FOR UPDATE` sorted by id | Re-check scope after lock, all-or-nothing | Any contact no longer movable → whole operation rejected (Q-14b) |
| Handover | users (from `FOR UPDATE` if also deactivating, to `FOR SHARE`) → contacts of `from` `FOR UPDATE` | Same | Same |
| Upload create | none (unique `idempotency_key`) | Idempotent insert | Same key → same upload |
| Upload stage chunk | uploads `FOR UPDATE` | State must be `staging` | Wrong state → error |
| Upload validate | uploads `FOR UPDATE` | State `staging`/`validated` | Concurrent stage/validate serialize |
| Upload commit | advisory lock → users (caller, target) `FOR SHARE` → uploads `FOR UPDATE` → insert contacts | State `validated`; `committed` → return stored summary | See `BULK_UPLOAD_FLOW.md` §5 |
| Upload cancel / expiry job | uploads `FOR UPDATE` (job uses `SKIP LOCKED`) | State check | Expiry never interrupts an in-progress commit |
| User role/team/active change | teams `FOR UPDATE` → user `FOR UPDATE` | Capacity + one-ED index + guard rules (Q-51) | Violations → error, nothing changed |
| Change team ED | teams `FOR UPDATE` → old ED and new ED `FOR UPDATE` (sorted) | Demote old before promoting new (index can't be deferred) | — |
| HR Pitch reorder | section rows (implicit) | Deferrable unique `display_order` | Two simultaneous reorders: last commit wins (Admin-only; there are two Admins, Q-18) |

### Why optimistic for edits, pessimistic for transfers
- Edits are made by a person looking at a form for seconds or minutes. Holding a lock that long would block everyone else. The `version` / `expected_status` check catches the conflict at save time instead.
- Transfers and uploads are machine operations that last milliseconds and touch many rows. Locking up front is cheap and makes the outcome deterministic.

## 4. Scenario matrix

| A | B (at the same time) | Result |
|---|---|---|
| Member edits phone | ED edits address of the same contact | Second save fails `stale_version`, gets reloaded and re-applied by the user. Both edits end up in history; none silently lost. |
| Member sets "Email sent" | ED sets "Called declined" | With Q-46 (b): second fails `status_changed`. With (a) last-write-wins: final status is the later one; history shows both. |
| Member changes status | ED reassigns the contact away | Row lock serializes them. If the reassign commits first, the member's update finds 0 rows (RLS: no longer owner) → "this contact was reassigned". Otherwise the reassign follows and the new owner sees the updated status. |
| ED reassigns contact X | Admin reassigns X | Serialized on X's row lock; the second re-checks scope against the new owner. History shows both moves in order. |
| Bulk reassign {1..50} | Bulk reassign {40..90} | Both lock in id order → no deadlock. The second waits, then re-checks contacts 40–50 (now with a new owner). For an ED that's still in-team → proceeds. |
| Upload 1 commits HR X | Upload 2 commits HR X | Serialized by the advisory lock (Q-47). The first inserts X; the second skips X as "already in HRDB". |
| Upload commits HR X | Member adds X by hand | Unique index: one waits for the other; exactly one succeeds. The other gets `already_in_hrdb` (form) or "skipped" (upload). |
| Upload commit for member M | Admin deactivates M | Commit holds M's row `FOR SHARE`, so deactivation waits (or, if it went first, the commit's re-check fails and nothing is inserted). |
| Upload commit | Expiry job | Job uses `SKIP LOCKED` and doesn't touch a locked upload. Commit re-checks `expires_at` itself. |
| Same user double-clicks Commit | — | Second call waits on the upload row lock, then sees `committed` and returns the same summary. |
| Admin moves member M to Team 2 | Team 1 ED reassigns M's contact | The ED's function holds M's user row `FOR SHARE`, so the team move waits until the reassign commits (or the reassign's re-check fails if the move went first). |
| ED is demoted | That ED is mid-reassign | The demotion (`users FOR UPDATE`) waits for the ED's `FOR SHARE` lock. Subsequent ED requests see the new role. |
| Two admin sessions add the same user email | — | Unique `users.email`: the second fails. |

## 5. Deadlocks, retries and timeouts

| Setting | Value (proposed) | Purpose |
|---|---|---|
| `lock_timeout` inside `api.*` functions | 5 s | Never hang behind a stuck lock; fail fast with a retryable error |
| `statement_timeout` for `authenticated` | 8 s | Runaway queries can't exhaust the database |
| `statement_timeout` inside `api.commit_upload` | 60 s | Allows a 5,000-row commit with history triggers |
| `idle_in_transaction_session_timeout` | 30 s | A crashed client can't hold locks |

**Retryable errors:** `40001` serialization failure, `40P01` deadlock detected, `55P03` lock not available. All of these mean **the transaction was rolled back**, so retrying is safe. The backend retries up to 3 times with jittered back-off, then shows "busy, try again".

**Not retryable:** CHECK/FK violations, `already_in_hrdb`, `stale_version`, `status_changed`, permission errors. These are user-visible outcomes.

**Lost responses** (the transaction committed but the network dropped): upload calls are idempotent by design. Reassign is safe to repeat (already-moved contacts count as "skipped"). Creating a contact by hand, if repeated, returns `already_in_hrdb` (or "already in your list" if Q-44b is approved).

## 6. Connection pooling

Supabase's pooler (transaction mode) and serverless functions reuse connections between users. So:
- Per-request settings (`request.jwt.claims` on non-Supabase stacks, `hrdb.note`, `hrdb.transfer_id`, `hrdb.upload_id`, `hrdb.reassign_ok`, `hrdb.system_actor`, `hrdb.relink_ok` [R3, Q-59]) are **always** set with `SET LOCAL` / `set_config(…, true)`. They vanish at COMMIT/ROLLBACK and can't leak to the next request.
- Session-level advisory locks are **never** used, only transaction-level ones (`pg_advisory_xact_lock`).
- No prepared state is kept between calls.

## 7. Decisions needed

- **Q-46:** status-change conflict handling: (a) last-write-wins, both in history; (b) `expected_status` check *(recommended)*; (c) full `version` check like detail edits.
- **Q-47:** serialize upload commits with one advisory lock *(recommended)*, or allow parallel commits with deadlock-retry.
