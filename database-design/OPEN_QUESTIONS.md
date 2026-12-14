# HRDB — Open Questions and Decision Register

Business rules the spec doesn't settle, plus every place where this design departs from or adds to the spec. Each question lists the **alternatives and their consequences**, and a **recommendation**. The other documents assume the recommendation (marked ⚠ there).

**Status on 2026-12-05: every question is settled.** On that date you approved every New and Revised recommendation (Q-12, Q-18, Q-44 to Q-59). Q-1, Q-33, Q-38 and Q-41 were decided on 2026-12-04, and everything else is Baseline. A ⚠ in the other documents now only marks where a decision applies. Any item can still be reopened by adding a `**Decision:**` line.

**Revised on 2026-12-12: Q-18 is now exactly two active Admins, a permanent rule** (approved 2026-12-12; see Q-18 below). This replaces "exactly one (spec)" everywhere, and the user capacity is now 92.

**How to decide:** write `**Decision:** …` under a question. Without that line, the status in the register applies.

**Blocks** = the latest point the answer is needed: **P0** before the first migration · **P1/P2/P3** before that phase · **Ops** before launch.

---

## 0. Decision register

**Status key**
- **Baseline**: you accepted the recommendation on 2026-12-04. Override it any time.
- **Revised**: changed by the second review; please re-confirm.
- **New**: raised by the second review; needs your approval.
- **Info**: needs a fact from you; there is no default.
- **Decided**: you gave the answer; it is recorded as a `**Decision:**` line under the question.
- **Approved**: a New or Revised recommendation you approved on 2026-12-05 ("Approve all").

| # | Topic | Recommendation / decision | Blocks | Status |
|---|---|---|---|---|
| Q-1 | Number of teams and EDs | 6 teams, 6 EDs, one ED per team | P0 seed | **Decided** 2026-12-04 |
| Q-2 | Status groups: 5 or 6 | 6, as listed | P0 | Baseline |
| Q-3 | Who sets/clears Blacklisted | Admin only | P0 | Baseline |
| Q-4 | Delete a blacklisted contact | Nobody | P2 | Baseline |
| Q-5 | Deleted contacts free phone/email | Yes; Admin restore | P0 | Baseline |
| Q-6 | Shared phones / generic emails | Strict rule | P0 | Baseline |
| Q-7 | Phone cleaning rule | 10-digit rule | P0 | Baseline |
| Q-8 | Email cleaning rule | trim + lowercase | P0 | Baseline |
| Q-9 | Duplicate = phone **or** email | Yes | P0 | Baseline |
| Q-10 | Notes model | Keep `contacts.notes` + timeline notes | P0 | Baseline |
| Q-11 | Follow-up date rules | UI-required for Call postponed; auto-clear | P1 | Baseline |
| Q-12 | Transfer approval workflow | **None** (spec has none) | P2 | **Approved** 2026-12-05 |
| Q-13 | Reason required for moves | Required for handover and cross-team | P2 | Baseline |
| Q-14 | Status kept on reassignment | Keep status and follow-up | P2 | Baseline |
| Q-14b | Bulk move with a stale contact | Reject whole operation | P2 | Baseline |
| Q-15 | Deactivating an owner of contacts | **Refuse (409 `owner_has_contacts`) until handed over; Handover with "deactivate" does both in one step** (deleted contacts count; database-enforced by 0013) | P3 | **Approved** 2026-12-14 (option a) |
| Q-16 | Member moves team | Contacts follow the owner | P3 | Baseline |
| Q-17 | 14-member cap | Hard limit, members only | P0 | Baseline |
| Q-18 | Number of Admins | **Exactly two active Admins, always** (permanent invariant) | P0 | **Approved** 2026-12-05 · **revised and approved** 2026-12-12 |
| Q-19 | Changing a team's ED | Admin chooses the old ED's fate | P3 | Baseline |
| Q-20 | Deleting/archiving teams | Never delete | P3 | Baseline |
| Q-21 | ED's own contacts in graphs | Yes, extra bar + totals | P2 | Baseline |
| Q-22 | Upload limits and retention | 5,000 rows; 24 h; purge 30 d | P1 | Baseline |
| Q-23 | Column mapping | Template + aliases | P1 | Baseline |
| Q-24 | Repeats inside one file | First row wins | P1 | Baseline |
| Q-25 | Fixing invalid rows | Import valid ones or re-upload | P1 | Baseline |
| Q-26 | Message for blacklisted duplicate | Same "already in HRDB" | P1 | Baseline |
| Q-27 | Duplicate-check rate limit | Yes | P1 | Baseline |
| Q-28 | Who fetches Sheets links | Server, Google URLs only | P1 | Baseline |
| Q-29 | Admin sees deleted contacts | Yes, separate filter | P3 | Baseline |
| Q-30 | Old owner loses history access | Accept | P2 | Baseline |
| Q-31 | Cross-team names in history | Accept | P3 | Baseline |
| Q-32 | Time zone | Asia/Kolkata | P1 | Baseline |
| Q-33 | Backups | Free tier; nightly `pg_dump` to private storage; no reliance on host backups | Ops | **Decided** 2026-12-04 |
| Q-34 | Old phone/email kept in history | Yes | P1 | Baseline |
| Q-35 | Log exports / denied logins | Yes / yes | P3 | Baseline |
| Q-36 | HR Pitch history | Audit log only | P3 | Baseline |
| Q-37 | Changing a user's email | New user + handover | P3 | Baseline |
| Q-38 | Season lifecycle, last year's data | Clean start; no previous-season import; archival-ready | Ops | **Decided** 2026-12-04 |
| Q-39 | HR count range | ≥ 1 | P0 | Baseline |
| Q-40 | Note without status change | Allowed | P1 | Baseline |
| Q-41 | Initial user seeding | CSV `email, name, role, team`; validate before creating users | P0 | **Decided** 2026-12-04 |
| Q-42 | "Recent activity" definition | Last 10 on own/team contacts | P1 | Baseline |
| Q-43 | Spec deviations J1–J8 | Approve | P0 | Baseline |
| Q-44 | **Contact uniqueness policy** | Global, phone and email (spec A1) | P0 | **Approved** 2026-12-05 |
| Q-44b | "Already in your list" message | Allow | P1 | **Approved** 2026-12-05 |
| Q-46 | Status-change conflicts | `expected_status` check | P1 | **Approved** 2026-12-05 |
| Q-47 | Upload commit serialization | One advisory lock | P1 | **Approved** 2026-12-05 |
| Q-48 | Undo an import | None | P2 | **Approved** 2026-12-05 |
| Q-49 | Team snapshot on reassignment | Add | P0 | **Approved** 2026-12-05 |
| Q-50 | Delete reason required | Yes | P0 | **Approved** 2026-12-05 |
| Q-51 | Role-change rules | Guarded (see Q-51) | P0 | **Approved** 2026-12-05 |
| Q-52 | ED link: derived vs `teams.ed_id` | Derived | P0 | **Approved** 2026-12-05 |
| Q-53 | Audit reads | No (exports only) | P3 | **Approved** 2026-12-05 |
| Q-54 | Mandatory attribution (`system_actor`) | Yes | P0 | **Approved** 2026-12-05 |
| Q-55 | Duplicate finder: merge semantics | Remove only; no merge | P4 | **Approved** 2026-12-05 |
| Q-56 | Approve second-review design changes | Approve | P0 | **Approved** 2026-12-05 |
| Q-57 | Backup operating parameters (retention, storage, encryption, alerts, restore tests) | See Q-57 | Ops | **Approved** 2026-12-05 |
| Q-58 | User-seeding details (team list, all-or-nothing, later runs) | See Q-58 | P0 | **Approved** 2026-12-05 |
| Q-59 | Relinking sign-ins after a restore into a new project | Maintenance-only unlink | P0 | **Approved** 2026-12-05 |
| Q-60 | Who writes the HR Pitch | **Admins only** (create, edit, delete); EDs and Members read. Enforced by the backend and, from migration 0012, by the database | P2 | **Approved** 2026-12-14 |

(Q-45 is unused; the approval question stays Q-12. Q-57 to Q-59 come from the Q-33 and Q-41 decisions. Q-60 comes from Phase 2 QA finding O-4.)

---

## A. Operational facts (decided 2026-12-04) and their follow-ups

These four were "Information needed". You answered them on 2026-12-04. Q-57 to Q-59 are new follow-ups that the answers raise.

**Q-1 · How many teams and EDs?** — *P0 (seed)* · **Decided**
**Decision:** 6 teams. 6 EDs. One ED per team.
Effect on the design:
- **No schema change.** The number of teams isn't hard-coded anywhere. `users_one_active_ed_per_team` already allows at most one active ED per team.
- "Exactly one ED per team" is checked by the seed (Q-58) and by a health-check query (`USER_SEEDING.md` §7). It is not a permanent constraint: requiring an ED at every moment would block changing a team's ED (Q-19) and ed → member (Q-51), which both pass through a moment with no ED.
- Capacity: at most 6 × (1 ED + 14 members) + 2 Admins = **92 active users** (Q-18, revised 2026-12-12). The Admin team graph has 6 bars.

**Q-41 · Initial user seeding** — *P0* · **Decided**
**Decision:** use a CSV with the columns `email, name, role, team`. The seed process validates every record before creating any user. It prevents duplicate emails and invalid team or role assignments.
(Not adopted: (b) emails only, with names filled in from Google at first login.)
Effect on the design:
- **No schema change.** Existing constraints back up the seed's own validation: `users_email_key`, the email format CHECK, `users_role_team_ck`, the FK to `teams`, the one-ED index, the team-capacity trigger and, once migration 0007 is applied, the two-active-Admins rule (Q-18).
- The validation rules, procedure and health checks are in `USER_SEEDING.md`. The remaining details are in Q-58.

**Q-58 · User-seeding details** — *P0* · **Approved** 2026-12-05. Each item lists the recommendation first.
- **Where team names come from**
  - (a) **The 6 team names are a fixed list, given separately from the user CSV. A user row whose team isn't on the list is an error.** A typo can't create a 7th team.
  - (b) Create teams from the distinct values in the CSV. One file instead of two, but a typo silently creates an extra team.
- **When any row fails**
  - (a) **Create nothing, and report every error with its row number.** This matches "validate before creating".
  - (b) Create the valid rows and skip the invalid ones. Teams are set up only partly.
- **Later runs**, for adding users before the Phase 3 admin screens exist
  - (a) **The file holds only new users. An email that already exists is an error.** Nothing is overwritten silently.
  - (b) Upsert. Re-running a file changes roles or teams without review.
- **Name**
  - (a) **Required.** Names show on profile pages and graphs from day one.
  - (b) Optional, filled in from Google at first login.
- **Completeness of the initial seed**
  - (a) **Each of the 6 teams has exactly one ED, and the file has exactly two Admins** (Q-1, Q-18 revised 2026-12-12).
  - (b) Allow gaps. Some teams launch without an ED.
- **Dry run**
  - (a) **Provide a validate-only mode** that produces the report without writing anything.
  - (b) No dry run. The all-or-nothing rule still protects the data, but every check is a real attempt.

**Q-38 · Season lifecycle and last year's data** — *Ops* · **Decided**
**Decision:** start with a clean database. Don't import previous-season contacts. Keep the architecture able to archive a season in the future.
(Not adopted: importing hr-database26 through the upload path, or carrying the data over at season end.)
Effect on the design:
- **No schema change.** No import path for last season's data is needed. Launch data comes only from the normal form and upload flows.
- **Consequence to be aware of:** HRs blacklisted last season are unknown to HRDB27, so they can be added again this season until someone blacklists them again. Loading only last season's blacklist would be a separate, new decision; it isn't planned.
- Archival is possible without schema changes because of these properties:
  - one database per season;
  - no references across seasons;
  - append-only history;
  - soft deletes, so nothing is lost before archiving;
  - the procedure in `BACKUP_AND_RECOVERY.md` §8.
- A `season` column is **not** added. It would only be needed if several seasons lived in one database, which isn't the plan.

**Q-33 · Backups** — *Ops* · **Decided**
**Decision:**
- Use free-tier hosting.
- Run nightly automated PostgreSQL backups with `pg_dump`, stored in private storage.
- Document backup retention, failure notifications and restore procedures.
- Test restores periodically.
- Don't assume free-tier hosting provides managed backups.

(Not adopted: (a) a paid plan with managed backups; (c) both.)
Effect on the design:
- **No table change.** The procedure is in `BACKUP_AND_RECOVERY.md`.
- Two design points follow, each with its own question: the database credential used for backups (Q-57) and restoring sign-ins after a restore into a new project (Q-59).

**Q-57 · Backup operating parameters** — *Ops* · **Approved** 2026-12-05. Each item lists the recommendation first.
- **Retention**
  - (a) **Keep:**
    - 14 nightly dumps;
    - 8 weekly dumps;
    - every monthly dump for the season;
    - manual dumps taken before migrations and before launch, until the season ends;
    - the season-end archive.

    Any day in the last two weeks can be recovered. A compressed dump of this size is only a few MB.
  - (b) 7 nightly only. Less personal data at rest, but a mistake noticed after a week can't be undone from backup.
  - (c) Keep everything. Simplest, but personal data is kept longest.
- **Storage location**
  - (a) **A private bucket or folder at a different provider from the database host.** One account problem can't lose both the database and its backups.
  - (b) The same host's storage. Same failure domain.
  - (c) A private Git repository. It isn't built for growing binary files, and personal data stays in its history for good.
- **Encryption**
  - (a) **Encrypt each dump before upload, with a key kept outside the storage account and held by the backend lead plus one named deputy.** A leaked storage account doesn't leak data. Losing the key means losing the backups.
  - (b) Rely only on the storage provider's encryption at rest.
- **Backup credential**
  - (a) **A dedicated read-only login role with `BYPASSRLS`, if the host allows creating one.** Least privilege. Without `BYPASSRLS`, `pg_dump` refuses tables with RLS rather than dumping only part of them.
  - (b) The owner credential, stored only as a CI secret. Works on any host, but a leaked secret can also write.
- **Alerts**
  - (a) **An alert when the job fails, plus a separate check that a backup newer than 26 h exists.** This also catches a schedule that silently stopped running.
  - (b) Job-failure alerts only.
- **Restore tests**
  - (a) **Before launch, after each schema migration, and monthly.**
  - (b) Once, before launch.

**Q-59 · Restoring sign-ins after a restore into a new project** — *P0* (it changes `users_guard`) · **Approved** 2026-12-05
Context: `users.auth_user_id` holds the sign-in provider's user id. `users_guard` makes it immutable once set, which stops an account being re-pointed at another identity.
- A restore into the **same** project keeps the provider's user records, so nothing breaks.
- A restore into a **new** project (the old one lost or deleted) creates new provider ids, so nobody could sign in.

Options:
- (a) **Allow `auth_user_id` to be set to NULL (never to another value), only in a declared maintenance transaction:** `hrdb.system_actor` set and `hrdb.relink_ok = 'on'`. Each one is audited as `user.unlinked`. Users then relink by email at their next sign-in, through the existing first-login path. The protection against re-pointing an account still holds.
- (b) No schema change: during recovery, developers disable the trigger as the table owner. This works, but every guard on `users` is off for that window, and less evidence is left.
- (c) Also back up the provider's own user table. This is provider-specific and includes authentication data. Not portable.
- **Recommendation: (a).**

## B. Uniqueness and data rules

**Q-44 · Contact uniqueness policy** — *P0* · Full analysis: `CONTACT_UNIQUENESS.md`.
- **A1: Global, phone and email (spec)** → no two students ever call the same HR; race-proof; blacklist automatic; generic emails/switchboards block a second HR.
- A2: global, phone only → generic emails don't block; weaker de-duplication.
- A3: A1 plus a generic-email exemption list → keeps A1's protection, needs a maintained list.
- B: per team → contradicts the spec; needs `team_id` copied onto contacts; cross-team moves can collide; blacklist needs its own table.
- C: shared contacts → contradicts first come, first served; large schema change; graphs need redefining.
- D: warn and allow override → the database no longer guarantees anything; needs an approval flow.
- **Recommendation: A1.**

**Q-44b · Duplicate message for the caller's own contact** — *P1*
- (a) **Say "already in your list" when the existing contact is visible to the caller** → helpful after a retried submit; reveals no other owner.
- (b) Always "already in HRDB" → simplest; confusing after retries.

**Q-5 · Deleted contacts and uniqueness** — *P0*
- (a) **Deleted contacts free their phone/email** → a typo-ed or wrong contact can be re-added correctly. Restoring fails if someone re-added it meanwhile.
- (b) Reserved forever → deleting doesn't fix a wrong entry; junk blocks real data.
Restore: (a) **Admin only** → controlled; (b) ED too → faster, more risk.

**Q-6 · Shared phones and generic emails** — *P0*. Same choice as Q-44 A1/A2/A3. **Keep the strict rule** unless your real data shows many generic emails.

**Q-7 · Phone cleaning rule** — *P0*. Spec: remove spaces, dashes, `+91`.
- (a) **Strip non-digits → drop a leading `91` from 12 digits → drop a leading `0` from 11 digits → must be exactly 10 digits** → accepts mobiles and STD landlines; rejects extensions and foreign numbers.
- (b) Spec-literal only (spaces, dashes, `+91`) → `(044) 2345…`, `091…`, `91…` slip past as "different", so duplicates get in.
- (c) (a) but also allow foreign numbers in E.164 → supports non-Indian HRs; mobile-format validation is weaker.

**Q-8 · Email cleaning** — *P0*
- (a) **Trim + lowercase** → predictable.
- (b) Also strip Gmail dots/`+tags` → catches more personal-email duplicates; wrong for non-Gmail domains.

**Q-9 · Phone OR email** — *P0*
- (a) **Either matching → duplicate (spec)**.
- (b) Both must match → many more duplicates get in.

**Q-24 · Repeats inside one file** — *P1*
- (a) **First row wins, later ones reported "repeated in this file"** → deterministic.
- (b) Reject the whole file → stricter, annoying for large files.

**Q-39 · HR count range** — *P0*
- (a) **≥ 1, default 1** → matches the spec default.
- (b) ≥ 0 → allows "unknown/none"; does 0 mean anything?

**Q-2 · Status groups: 5 or 6?** — *P0*. The spec caption says "5 groups" but lists 6 (Start, In progress, Success, Declined, Unreachable, Do not contact).
- (a) **6 as listed** → graphs show 6 segments.
- (b) 5, by merging Start into In progress → "Not contacted" is hidden inside progress.

## C. Statuses, notes, follow-ups

**Q-3 · Who can set or clear "Blacklisted"?** — *P0*
- (a) **Admin only** → matches "Admin looks after … the blacklist". Nobody can blacklist before Phase 3.
- (b) Anyone who can edit may set; only the Admin may clear → faster flagging; Members gain a global effect.
- (c) ED and Admin → team leads can act before Phase 3.

**Q-4 · Can a blacklisted contact be deleted?** — *P2*
- (a) **Nobody (un-blacklist first)** → the "never re-added" guarantee holds.
- (b) Admin only → risk of freeing the number.

**Q-26 · Message for a blacklisted duplicate** — *P1*
- (a) **"Already in HRDB"** → reveals nothing.
- (b) "Do not contact" → more useful; reveals the HR is blacklisted.

**Q-10 · Notes model** — *P0*
- (a) **Keep `contacts.notes` (general, editable, edits traced) + per-update notes in history** → matches spec fields.
- (b) Timeline notes only → one place for notes; the spec's `contacts.notes` is dropped.

**Q-40 · Note without status change** — *P1*
- (a) **Allowed (`note_added`)** → members log attempts without faking a status change.
- (b) Notes only with a status change → simpler; loses "called, no answer".

**Q-11 · Follow-up date rules** — *P1*
- Required for Call postponed: (a) **in the UI only** → flexible; (b) enforced by the database → the API can't skip it, but imports and admin edits must always supply one.
- When leaving Call postponed: (a) **auto-clear** → no stale follow-ups; (b) keep → can retain intent.
- On other statuses: (a) **allowed** → flexible; (b) blocked → stricter.
- Past dates: (a) **not when setting** → sensible; (b) allowed → backdating.

**Q-32 · Time zone** — *P1*. (a) **Asia/Kolkata** for "today" and export dates. (b) UTC → "today" is off by 5½ hours.

**Q-46 · Status-change conflicts** — *P1* · `CONCURRENCY_AND_TRANSACTIONS.md`
- (a) Last write wins → simplest. Both changes are in history, but one person's change is silently superseded.
- (b) **`expected_status`: reject if the status changed since the screen loaded** → nobody overwrites unknowingly; a rare "status changed, reload" message.
- (c) Full `version` check → any change (even an address edit) blocks a status update; too strict for a quick dropdown.

## D. Transfers

**Q-12 · Transfer approval workflow** — *P2* · Details: `TRANSFER_FLOW.md` §0, §8. **The spec has no approval step.**
- **A. None (spec)** → immediate moves, fully logged, nothing to build.
- B. Member requests, ED approves → new Member power, inbox, notifications, pending states, `transfer_items`.
- C. ED requests cross-team, Admin approves → widens ED scope beyond the spec.
- D. Destination accepts → moves can stall; needs expiry.
- E. Two-person rule → possible for Admin moves since Q-18 was revised (two Admins), but not in the spec and not built.
- **Recommendation: A.**

**Q-13 · Reason for a move** — *P2*
- (a) **Optional for single/bulk within team; required for handover and cross-team** → low friction where routine.
- (b) Always required → best audit; slows ED rebalancing.
- (c) Never required → fastest; weak audit.

**Q-14 · Status on reassignment** — *P2*
- (a) **Keep status and follow-up** → the new owner continues outreach.
- (b) Reset to Not contacted → the new owner restarts, so the HR may be contacted twice.

**Q-14b · Bulk move when a contact changed meanwhile** — *P2*
- (a) **Reject the whole operation** → no half-done moves; the user refreshes.
- (b) Move the rest, report the failures → faster; partial outcomes to explain.

**Q-49 · Team snapshot on reassignment** — *P0*
- (a) **Store `from_team_id` / `to_team_id` on `reassigned` history rows** → "moved out of Team 1" stays true after members change teams. Two nullable columns.
- (b) Derive from current teams → simpler; reports change retroactively when people move.

## E. Users and teams

**Q-15 · Deactivating a user who owns contacts** — *P3* — **Approved 2026-12-14: option (a).**
- (a) **Block until handed over** → safe; two steps. *Chosen.*
- (b) Deactivate + handover in one action → safe and quick.
- (c) Allow; contacts stay with the inactive user → no one works them until noticed.

*Decision (2026-12-14):* a plain deactivation of anyone who owns contacts (active **or** soft-deleted)
is refused with 409 `owner_has_contacts`. The Admin's **Handover** with "deactivate" moves every
contact, deleted ones included, and deactivates the person in one recorded step (so the one-action
path of (b) remains, as the only way). Enforced in the database by migration 0013
(`trg_users_deactivate_owns_no_contacts`, SQLSTATE HRD10, for every role including ordinary updates
made as `postgres`) and checked first by the backend. A superuser can still bypass triggers
(`session_replication_role = replica` or disabling the trigger); that is documented, not prevented.
The 2,000-contact handover limit stays: a larger owner is reduced by selected transfers first.
Implementation approved and done 2026-12-14 (backend, frontend, migration 0013 pinned in `db/CHECKSUMS.sha256`).
**Migration 0013 is not yet applied** to any kept database: applying it is part of Stage 8 gate G1 and needs
its own approval; until then the backend's check (visible contacts only) is the guard.
See `db/plans/20261214_m1_q15_proposal.md`.
Can an ED hand over within the team? It's just a bulk reassign the ED already has; "Handover" as a one-click function stays Admin-only (spec).

**Q-16 · Member moved to another team** — *P3*
- (a) **Contacts follow the owner (derived team)** → consistent with the spec's model; the old ED loses sight of them.
- (b) Block the move until contacts are handed over → old team keeps its contacts; extra step.

**Q-17 · Is 14 a hard limit?** — *P0*
- (a) **Hard: ≤ 14 active members (ED not counted)** → enforces the spec's team shape.
- (b) Soft guideline → flexible, unchecked.
- (c) Per-team limit column → flexible and enforced; one more column.

**Q-18 · Number of Admins (Revised twice)** — *P0*. The spec said "Decided: one Admin", and on 2026-12-05 the register followed it.

**Decision (approved 2026-12-12):** HRDB must **always have exactly two active Admins**. This is a permanent application and database invariant, not a seed-time check. Superseded: "exactly one (spec)" and the 91-user capacity.
- **Who.** One Admin is the official FORESE club Google Workspace account and one is a personal SVCE Workspace account, both `@svce.ac.in`. They have identical permissions, no team and no contacts.
- **Sign-in.** Each Admin signs in independently with their own Google account. There is no shared login, and the existing Workspace domain restriction (`@svce.ac.in`, `hd` claim) is unchanged.
- **What is refused.** No change may leave a number of active Admins other than two:
  - adding a third active Admin, or promoting a member or ED on their own;
  - deactivating, demoting or deleting an Admin on their own;
  - reactivating a replaced Admin.

  An Admin can never demote or deactivate themselves.
- **Replacement.** Replacement is the only way to change who the Admins are. It is one atomic operation, `POST /api/admin-replacements` with `{ outgoingAdminId, replacementUserId }`, which:
  - must be called by the *other* Admin;
  - promotes an active member, or an active ED who leads no team, to Admin with no team;
  - deactivates the outgoing Admin, whose sessions are revoked by migration 0006.

  Both changes happen in one transaction. If anything fails, both original Admins stay exactly as they were.
- **Enforcement in the database (migration 0007, proposed, not yet applied to `hrdb27`).**
  - Three deferred constraint triggers on `users` (insert; update of role or is_active; delete of an Admin) check at COMMIT that `users` is empty or has exactly two active Admins.
  - The check takes a transaction advisory lock (key 2026121207), so two concurrent transactions can't each see a stale count. Changes to `users` at REPEATABLE READ are refused because their snapshot could miss a concurrent commit; READ COMMITTED (the backend) and SERIALIZABLE are allowed.
  - The empty state is allowed so that the initial seed can insert both Admins in the same transaction as everyone else.
- **Enforcement in the backend.** `users.service.ts` refuses single changes with 409 `admin_replacement_required` before the database sees them. A change that slips past it is still refused at COMMIT and reported as 409 `admin_invariant`.
- **Lost account.** If one Admin's account is lost, the other Admin replaces it. If both are lost at once, a developer recovers in the database as `postgres`, under the backup and recovery procedure, within one transaction that still ends with two active Admins.

**Q-19 · Changing a team's ED** — *P3*. Old ED becomes:
- (a) **Admin's choice in the same action**: member of the team (needs a free slot), moved, or deactivated (with handover) → flexible, one transaction.
- (b) Always becomes a member → simple; may exceed the 14-member cap.
Their own contacts stay with them unless a handover is chosen.

**Q-20 · Deleting or archiving teams** — *P3*
- (a) **Never delete; rename allowed** → history always resolves.
- (b) Archive flag → hides old teams from pickers; one column.

**Q-21 · ED's own contacts in graphs** — *P2*
- (a) **An extra bar for the ED, included in team totals** → complete picture.
- (b) Members only → matches "one bar per member (all 14)" literally; totals understate.

**Q-37 · Changing a user's email** — *P3*
- (a) **New user + handover** → clean link to the Google identity.
- (b) Email editable before first login only → fixes typos; afterwards (a).

**Q-51 · Role-change rules** — *P0*
- (a) **Guarded:**
  - → admin only through an Admin replacement (Q-18, 2026-12-12), and only if the user owns no contacts;
  - member → ed only if the team has no active ED;
  - ed → member allowed (team left without an ED until reassigned);
  - an Admin is never demoted or deactivated on their own; there are always exactly two (Q-18).
  → no orphaned or Admin-owned contacts.
- (b) Free changes, cleaned up manually → risks breaking "Admin has no contacts" and "one ED per team" until fixed.

**Q-52 · How a team's ED is stored** — *P0* (re-raises J1)
- (a) **Derived: the active user with `role = 'ed'` in the team (unique index)** → no circular reference; can't disagree.
- (b) Spec's `teams.ed_id` plus a composite FK `(ed_id, id) → users(id, team_id)` and a role trigger → matches the spec literally and is also consistent. But it's a circular FK (deferrable constraints, two-step inserts), and changing an ED updates two tables.
- (c) Plain `teams.ed_id` (spec as written) → can point at an ED of another team.

## F. Uploads

**Q-22 · Limits and retention** — *P1*
- Rows per upload: (a) **5,000** → covers any member list, bounded commit time; (b) higher → longer commits.
- Expiry of unconfirmed uploads: (a) **24 h**; (b) 7 days → more stale previews.
- Staged personal data: (a) **purge 30 days after finishing** → summary kept; (b) keep forever → more personal data at rest.

**Q-23 · Column mapping**
- (a) **Template headers + fixed aliases; unknown columns ignored** → simple, matches "exact column names".
- (b) Manual mapping screen → handles any sheet; more UI work.

**Q-25 · Fixing invalid rows**
- (a) **Import the valid rows or fix the file and re-upload** → simple; re-upload skips already-imported rows.
- (b) Edit rows in the preview → convenient; a much bigger UI.

**Q-28 · Who fetches Sheets links**
- (a) **Server, only `docs.google.com/spreadsheets/…/export?format=csv`** → no CORS issues; no arbitrary URL fetching.
- (b) Browser → no server fetch; CORS failures likely.

**Q-47 · Upload commit concurrency** — *P1*
- (a) **One global advisory lock: commits run one at a time** → no deadlocks, deterministic first come first served; at launch, a short queue of sub-second commits.
- (b) Parallel commits with ordered inserts + deadlock retry → more throughput; rare retries and less predictable ordering.

**Q-48 · Undo an import** — *P2* (not in spec)
- (a) **None** → simple; mistakes are deleted contact by contact (or by bulk-select).
- (b) Admin "undo upload" of untouched contacts → fast recovery; new function and rules.
- (c) Uploader undo within 30 min → convenient; gives Members a bulk-delete power the spec withholds.

## G. Visibility, privacy, audit

**Q-27 · Duplicate-check rate limit** — (a) **Yes, per user** → limits probing; (b) no → simpler; numbers can be enumerated.

**Q-29 · Admin sees soft-deleted contacts** — (a) **Yes, separate filter + restore** → mistakes recoverable; (b) no → deletions final in practice.

**Q-30 · Old owner after reassignment** — (a) **Loses access to contact and history** → matches "disappears from the old member's list"; (b) keeps read-only access → needs a per-contact access list, contradicting the single-owner model.

**Q-31 · Names across teams in history** — (a) **Show the name** → clear history; (b) show "another member" → more private; less useful.

**Q-34 · Old phone/email in history** — (a) **Keep old and new values** → full traceability; old personal data retained. (b) Record only which fields changed → less data kept; can't see what a number was.

**Q-35 · Logging exports and denied sign-ins** — Exports: (a) **log scope and row count**; (b) don't. Denied sign-ins: (a) **log the attempted email** → spot wrong accounts, stores outsiders' emails; (b) count only.

**Q-36 · HR Pitch history** — (a) **Audit log only** → recoverable by the developers; (b) version history screen → more UI.

**Q-60 · Who writes the HR Pitch** — *P2* — **Approved 2026-12-14: Admins only.**
- (a) **Admins only; EDs and Members read** → one owner of the pitch's wording, matching the brief. *Chosen.*
- (b) EDs and Admins write (what migration 0004 and the backend allowed until Phase 2) → EDs can tailor it; the wording can drift between teams.

*Decision (2026-12-14, Phase 2 QA finding O-4, "decision 1"):* only Admins create, edit and delete pitch
sections; everyone signed in reads them.
- **Application approval (implemented):** the backend refuses EDs (`policy.ts`: `pitch.write` is Admin-only,
  403 `forbidden`), and the frontend shows no editing controls to EDs.
- **Database approval (M-1, implemented and pinned):** migration 0012 (`20261214_0012_hr_pitch_admin_writes.sql`)
  makes the three `hr_pitch` write policies Admin-only, so a direct `hrdb_app` connection with an ED's verified
  session is refused too. Reads are unchanged.
- **Not yet applied** to any kept database. Applying 0012 is part of Stage 8 gate G1 and needs its own approval;
  until then a database at 0011 still admits ED writes at the database level, and the backend is what refuses them.
See `db/plans/20261214_m1_q15_proposal.md` and `db/plans/20261213_phase2_qa_report.md` (O-4, H.4, H.9).

**Q-42 · "Recent activity"** — (a) **Last 10 events on contacts you own (Member) / your team's (ED)**; (b) only your own actions → misses ED edits to your contacts.

**Q-50 · Delete reason required** — *P0*
- (a) **Required** → every deletion explained.
- (b) Optional → faster; unexplained deletions.

**Q-53 · Recording reads** — *P3*
- (a) **No; exports only** → no extra volume. Viewing isn't traceable.
- (b) Log contact-detail views and Admin all-contacts views → strong insider-misuse evidence; large log volume and more personal data.

**Q-54 · Mandatory attribution** — *P0*
- (a) **Every history/audit row names a user or a `system_actor`; unattributed writes are refused** → no anonymous changes, even by developers.
- (b) Allow NULL = "system" → simpler scripts; untraceable maintenance.

## H. Later features

**Q-55 · Duplicate finder (Could, Phase 4): merge or remove?**
- (a) **Remove only (soft-delete the duplicate, with a reason pointing at the kept contact)** → fits the current model; history of the removed contact stays with it.
- (b) Merge (move history to the kept contact) → one combined timeline, but rewriting `contact_id` on history breaks "never edited". It would need a `merged_into_id` link and a merge event instead.
Decide before Phase 4. No schema impact now.

## J. Spec deviations (Q-43, baseline) and second-review changes (Q-56, new)

**Q-43: first design (accepted as baseline)**

| # | Spec | Design | Why |
|---|---|---|---|
| J1 | `teams.ed_id` | Derived ED (see Q-52) | No circular reference / disagreement |
| J2 | `status_history` + note text | `contact_history` with structured owners, events, changed fields | Queryable, can't go stale |
| J3 | 6 tables | + `contact_statuses`, `upload_rows`, `transfers`, `audit_log` | Preview = commit, retries, per-operation transfers, admin audit |
| J4 | Delete | Soft delete | History stays attached |
| J5 | `uploads.for_member_id` | `target_owner_id` + state, counts, mapping, idempotency key | ED can upload for self; staged workflow |
| J6 | `hr_pitch` | `hr_pitch_sections` | Naming |
| J7 | — | `contacts.version` | Safe concurrent edits |
| J8 | — | `users.auth_user_id` | Users exist before first login |

**Q-56: second-review changes (new; approve or reject each)**

| # | Change | Consequence if rejected |
|---|---|---|
| K1 | Clients get SELECT only on `contacts`/`users`; all writes via `api.*` functions | Direct updates could skip version/status checks and expose raw DB errors |
| K2 | Global lock order + `lock_timeout`/`statement_timeout`/idle timeouts + automatic retry of 40001/40P01/55P03 | Possible deadlocks and hung requests |
| K3 | Every upload function locks the upload row; expiry uses `SKIP LOCKED`; transient commit errors keep the upload committable | Count mismatches, cancel/commit races, needless re-uploads |
| K4 | `uploads.cancelled_by`, counts CHECK, `uploads_guard` | Untraceable cancellations; invalid state changes possible |
| K5 | Event-type CHECKs; blank-email/phone CHECKs | Malformed history rows and `''` emails possible |
| K6 | `users_guard` rules (Q-51) and the last-Admin rule | Admin-owned contacts, lock-out |
| K7 | `system_actor` attribution (Q-54) | Anonymous system changes |
| K8 | Team snapshot on reassignments (Q-49) | Retroactively changing reports |
| K9 | `expected_status` (Q-46) | Silent status overwrites |
| K10 | Fixed error-code contract | Inconsistent/leaky error messages |
